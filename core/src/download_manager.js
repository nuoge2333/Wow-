/**
 * download_manager.js —— 全局单例下载任务管理器（P0「中央集权」· singleflight）
 * ============================================================================
 *
 * ## 为什么需要
 *
 * authlib-injector.jar 的下载散落在 ServerManager 的两处：
 *   - constructor 里 `this._ensureAuthlibJar()`（fire-and-forget）
 *   - start() 里 `await this._ensureAuthlibJar()`
 * 多个 ServerManager 实例 / 多次并发启动时，会同时命中「文件不存在」分支，
 * 各自发起一次 axios 下载，写到同一个 jarPath——轻则重复流量，重则两个流
 * 同时写同一文件导致 jar 损坏。
 *
 * 借鉴 stdin_session「全局唯一 readline」的经验：这里为下载建立**进程内唯一**
 * 的状态锁。同一个 key 的任务：
 *
 *   - 状态 = downloading：后续调用直接挂起等待同一个 Promise，**绝不发第二次请求**；
 *   - 状态 = done：直接返回已缓存的结果（文件已在磁盘，无需重下）；
 *   - 状态 = failed：清除锁，允许下一次调用重试（避免一次网络抖动永久卡死）。
 *
 * ## 语义边界
 *
 * - 只做「同一进程内、同一 key 的并发去重」，不跨进程（跨进程由文件存在性 + 原子写保障）；
 * - taskFn 必须返回「下载产物的绝对路径」或任意可序列化结果，由调用方决定含义；
 * - 锁的生命周期跟随 Promise，不引入定时器，不干扰进程退出。
 */
'use strict';

/** key -> { state: 'downloading'|'done'|'failed', promise: Promise, result: *, error: * } */
const tasks = new Map();

/**
 * 执行一个「只需成功一次」的下载任务（singleflight）。
 *
 * @param {string} key        任务唯一键（建议用目标文件绝对路径，便于跨实例复用）
 * @param {() => Promise<*>} taskFn 真正的下载逻辑，仅在需要发起请求时被调用一次
 * @returns {Promise<*>} 下载结果（所有并发调用拿到同一份）
 */
function runOnce(key, taskFn) {
    const k = String(key == null ? '' : key);
    if (!k) return Promise.reject(new Error('[download_manager] 缺少任务 key'));
    if (typeof taskFn !== 'function') {
        return Promise.reject(new Error('[download_manager] taskFn 必须是函数'));
    }

    const existing = tasks.get(k);
    if (existing) {
        if (existing.state === 'downloading') {
            // 挂起等待当前下载；这是本模块的核心承诺：不发第二次网络请求
            return existing.promise;
        }
        if (existing.state === 'done') {
            // 产物已就绪，直接复用，不再触碰网络
            return Promise.resolve(existing.result);
        }
        // failed：落到下面重新发起（先把旧锁清掉）
        tasks.delete(k);
    }

    const entry = { state: 'downloading', promise: null, result: null, error: null };
    // 先建条目再启动 promise，确保并发调用在 taskFn 真正 await 之前就能看到 downloading 状态。
    entry.promise = (async () => {
        try {
            const result = await taskFn();
            entry.state = 'done';
            entry.result = result;
            return result;
        } catch (e) {
            entry.state = 'failed';
            entry.error = e;
            // 失败后立即清锁：下一次调用可重试（关键：不能让一次抖动永久卡死）
            if (tasks.get(k) === entry) tasks.delete(k);
            throw e;
        }
    })();
    tasks.set(k, entry);
    return entry.promise;
}

/** 查询某个 key 的当前状态：'idle' | 'downloading' | 'done' | 'failed' */
function getState(key) {
    const e = tasks.get(String(key == null ? '' : key));
    return e ? e.state : 'idle';
}

/** 某个 key 是否正在下载中（供诊断/测试） */
function isDownloading(key) {
    return getState(key) === 'downloading';
}

/** 清除某个 key 的锁；不传 key 则全清（供测试与「文件被外部删除后强制重下」使用） */
function reset(key) {
    if (key === undefined) { tasks.clear(); return; }
    tasks.delete(String(key));
}

/** 当前登记的任务数（诊断用） */
function size() { return tasks.size; }

module.exports = { runOnce, getState, isDownloading, reset, size };
