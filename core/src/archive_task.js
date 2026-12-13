'use strict';

/**
 * Web 端「压缩包处理」异步任务（V3.9.1+ 未发版）
 *
 * 背景：
 *   工具箱页原来的「解压 / 打包」走 /api/exec 同步调用，压缩/解压本身耗时，
 *   浏览器会一直等待；进度条是前端 setTimeout 假进度，且任务不进下载队列。
 *
 * 本模块把压缩/解压改造成与「方案创建 / 核心下载」一致的异步队列任务：
 *   1. 立即写入 download_queue 并返回 task_id（HTTP 毫秒级响应）；
 *   2. 按阶段更新进度（受理 → 校验 → 扫描/读取 → 处理 → 完成），
 *      每次变化经 WebTask.bus 广播，WebSocket 客户端实时刷新进度条；
 *   3. 复用 file_manager 的 compress / extract（含 Zip Slip 四道防线）。
 *
 * 说明：adm-zip 的压缩/解压是一次性同步操作，没有字节级进度回调，
 *   因此采用「阶段式进度 + 结果摘要」，与现有任务队列的进度口径一致。
 *   真正耗时的文件上传在前端用 XHR upload.onprogress 给出真实百分比。
 */
const fs = require('fs');
const path = require('path');
const Queue = require('./download_queue');
const WebTask = require('./web_task');

/** 统一广播：任何一次队列更新都推给所有 WebSocket 客户端 */
function emit(task) {
    if (task) WebTask.bus.emit('update', task);
}

/**
 * 清洗用户输入的文件名 / 相对路径，防路径穿越。
 * - 压缩：取 basename + 允许的字符，补 .zip
 * - 解压：调用方传的是 /api/upload 返回的相对路径，这里只做 \ → / 与 .. 防御
 */
function safeArchiveName(raw, fallback) {
    let s = String(raw == null ? '' : raw).trim().replace(/\\/g, '/');
    s = path.basename(s);
    s = s.replace(/[^\w\u4e00-\u9fa5.\-]/g, '_');
    if (!s || s === '.' || s === '..') s = fallback;
    return s;
}

function safeZipRel(raw) {
    let s = String(raw == null ? '' : raw).trim().replace(/\\/g, '/');
    const parts = s.split('/').filter(p => p && p !== '.' && p !== '..');
    if (!parts.length) return '';
    return parts.join('/');
}

/**
 * 提交一个压缩/解压异步任务。
 * @param {object} opts
 * @param {'pack'|'extract'} opts.op 操作类型
 * @param {string} opts.name pack=压缩包名；extract=上传后的 zip 相对路径
 * @param {string} [opts.scheme] 方案名（留空 = 当前激活方案）
 * @param {string} [opts.label] 任务显示名
 * @param {string} [opts.type] 任务分类
 * @param {string} [opts.rootAbs] 仅测试用：覆盖方案根目录
 * @returns {{ok:true, task:object} | {ok:false, reason:string}}
 */
function runArchiveTask(opts = {}) {
    const op = opts.op === 'extract' ? 'extract' : 'pack';
    const scheme = String(opts.scheme || '').trim();
    const rawName = String(opts.name || '').trim();
    const label = String(opts.label || '').trim() ||
        (op === 'pack' ? `压缩 ${rawName || '当前方案'}` : `解压 ${rawName || '压缩包'}`);
    const type = String(opts.type || '').trim() || '压缩包';

    const FM = require('./file_manager');
    let rootAbs = opts.rootAbs;
    if (!rootAbs) {
        try {
            rootAbs = FM.getRoot(scheme || undefined);
        } catch (e) {
            return { ok: false, reason: `方案目录无效: ${e.message}` };
        }
    }

    const name = op === 'pack' ? safeArchiveName(rawName, 'scheme_backup') : safeZipRel(rawName);
    if (op === 'extract' && !name) {
        return { ok: false, reason: '缺少压缩包路径' };
    }

    const command = `archive ${op} ${name}`;
    const dup = Queue.list().find(i => i.command === command && i.status === '运行中');
    if (dup) return { ok: true, task: dup, reused: true };

    const task = Queue.add({
        name: label,
        type,
        status: '运行中',
        progress: 2,
        stage: '已受理',
        command
    });
    emit(task);

    // 进程内异步执行：让 HTTP 先返回，再分阶段推进度
    setImmediate(async () => {
        let maxProgress = 2;
        const step = (pct, stage, extra) => {
            // 取消闸门：一旦任务被标记「已取消」，立即停止推进度/写状态，
            // 避免取消后又被后续阶段覆盖回「完成」。
            const cur = Queue.get(task.id);
            if (!cur || cur.status === '已取消') return false;
            maxProgress = Math.max(maxProgress, pct);
            const patch = Object.assign({ progress: maxProgress, stage }, extra || {});
            emit(Queue.update(task.id, patch));
            return true;
        };
        // 实际压缩/解压前的最后一道闸门
        const stillActive = () => {
            const cur = Queue.get(task.id);
            return !!cur && cur.status !== '已取消';
        };

        // 终态写入也走闸门：取消后不再覆盖为完成/失败
        const finish = (patch) => {
            if (!stillActive()) return;
            emit(Queue.update(task.id, patch));
        };

        try {
            if (!step(15, op === 'pack' ? '扫描方案文件' : '校验压缩包')) return;

            if (op === 'extract') {
                if (!/\.zip$/i.test(name)) {
                    throw new Error('仅支持 .zip 压缩包');
                }
                const zipAbs = path.join(rootAbs, name);
                if (!fs.existsSync(zipAbs)) throw new Error(`压缩包不存在: ${name}`);
                step(40, '读取压缩包');
                const r = await FM.extract(name, '', rootAbs);
                if (!stillActive()) return;  // 解压期间被取消：不写终态
                step(85, '写入文件');
                const skipped = r.skipped && r.skipped.length
                    ? `（跳过 ${r.skipped.length} 个不安全条目）` : '';
                finish({
                    status: '完成',
                    progress: 100,
                    stage: '完成',
                    message: `已解压 ${r.extracted} 个文件${skipped}`
                });
            } else {
                const zipName = name.endsWith('.zip') ? name : `${name}.zip`;
                const entries = fs.readdirSync(rootAbs).filter(n => n !== zipName);
                if (!entries.length) throw new Error('方案目录为空，没有可压缩的内容');
                step(40, `扫描到 ${entries.length} 个条目`);
                const r = await FM.compress(entries, zipName, rootAbs);
                if (!stillActive()) return;  // 压缩期间被取消：不写终态
                const sizeMB = (r.size / 1024 / 1024).toFixed(2);
                finish({
                    status: '完成',
                    progress: 100,
                    stage: '完成',
                    message: `已打包 ${r.entries} 个条目 → ${r.path}（${sizeMB} MB）`
                });
            }
        } catch (e) {
            finish({
                status: '失败',
                progress: 100,
                stage: '失败',
                message: e.message
            });
        }
    });

    return { ok: true, task };
}

module.exports = { runArchiveTask, safeArchiveName, safeZipRel };
