/**
 * Web 压缩/解压任务队列回归（V3.9.1+ 未发版）
 *   1. archive_task.js：文件名清洗（路径穿越防御）、runArchiveTask 写队列 + 广播进度；
 *   2. 真实压缩/解压往返（进程内 FileManager），任务终态为「完成」；
 *   3. command_policy 放行 archive；web_service /api/tasks/run 分流；
 *   4. 前端 down.html 进度条 UI + tool.html 外置登录配置 + 双副本一致。
 *
 * 运行：cd core && node test/archive_queue.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..', '..');
const SRC = path.join(ROOT, 'core', 'src');
const WEB = path.join(ROOT, 'web');
const THEME = path.join(ROOT, 'themes', 'default');

let passed = 0, failed = 0;
function check(name, fn) {
    try { fn(); passed++; console.log(`  ✅ ${name}`); }
    catch (e) { failed++; console.log(`  ❌ ${name}\n     ${e.message}`); }
}
async function checkAsync(name, fn) {
    try { await fn(); passed++; console.log(`  ✅ ${name}`); }
    catch (e) { failed++; console.log(`  ❌ ${name}\n     ${e.message}`); }
}
function read(p) { return fs.readFileSync(p, 'utf8'); }
function wait(ms) { return new Promise(r => setTimeout(r, ms)); }

console.log('\n=== Web 压缩/解压任务队列回归 ===\n');

const ArchiveTask = require(path.join(SRC, 'archive_task'));
const Queue = require(path.join(SRC, 'download_queue'));

// ---------- 文件名清洗 ----------
check('safeArchiveName 去掉路径穿越并补合法字符', () => {
    assert.strictEqual(ArchiveTask.safeArchiveName('../../etc/passwd', 'x'), 'passwd');
    assert.strictEqual(ArchiveTask.safeArchiveName('a/b/c.zip', 'x'), 'c.zip');
    assert.strictEqual(ArchiveTask.safeArchiveName('../..', 'fallback'), 'fallback');
    assert.strictEqual(ArchiveTask.safeArchiveName('   ', 'fallback'), 'fallback');
});

check('safeZipRel 过滤 .. 与绝对路径', () => {
    assert.strictEqual(ArchiveTask.safeZipRel('..\\..\\evil.zip'), 'evil.zip');
    assert.strictEqual(ArchiveTask.safeZipRel('/abs/path.zip'), 'abs/path.zip');
    assert.strictEqual(ArchiveTask.safeZipRel('backup.zip'), 'backup.zip');
    assert.strictEqual(ArchiveTask.safeZipRel('../..'), '');
});

// ---------- 后端接线（静态） ----------
check('command_policy 放行 archive 命名空间', () => {
    const s = read(path.join(SRC, 'command_policy.js'));
    assert(/'archive'/.test(s), 'WOW_NAMESPACES 未含 archive');
    const cp = require(path.join(SRC, 'command_policy'));
    assert.strictEqual(cp.isWebCommandAllowed('archive pack foo').allowed, true);
    assert.strictEqual(cp.isWebCommandAllowed('archive extract backup.zip').allowed, true);
});

check('web_service /api/tasks/run 分流 archive 到 ArchiveTask', () => {
    const s = read(path.join(SRC, 'web_service.js'));
    assert(/require\('\.\/archive_task'\)/.test(s), '未引入 archive_task');
    assert(/command === 'archive pack' \|\| command === 'archive extract'/.test(s), '未分流 archive 命令');
    assert(/ArchiveTask\.runArchiveTask\(/.test(s), '未调用 runArchiveTask');
});

check('archive_task 写入 download_queue 并经 WebTask.bus 广播', () => {
    const s = read(path.join(SRC, 'archive_task.js'));
    assert(/require\('\.\/download_queue'\)/.test(s), '未引入 download_queue');
    assert(/Queue\.add\(/.test(s), '未写入队列');
    assert(/WebTask\.bus\.emit\('update'/.test(s), '未广播进度');
});

// ---------- 真实压缩/解压往返 ----------
(async () => {
    const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'wow-arc-'));
    const schemeDir = path.join(WORK, 'scheme-test');
    fs.mkdirSync(path.join(schemeDir, 'mods'), { recursive: true });
    fs.writeFileSync(path.join(schemeDir, 'server.properties'), 'motd=hi\n');
    fs.writeFileSync(path.join(schemeDir, 'mods', 'a.jar'), 'jar-content');

    await checkAsync('runArchiveTask(pack) 压缩当前方案 → 任务完成', async () => {
        const r = ArchiveTask.runArchiveTask({
            op: 'pack', name: 'backup', rootAbs: schemeDir, type: '压缩包'
        });
        assert.strictEqual(r.ok, true, r.reason);
        assert.strictEqual(r.task.status, '运行中');
        assert.strictEqual(r.task.type, '压缩包');
        await wait(250);
        const done = Queue.get(r.task.id);
        assert.strictEqual(done.status, '完成', `终态=${done.status}, msg=${done.message}`);
        assert.strictEqual(done.progress, 100);
        assert(fs.existsSync(path.join(schemeDir, 'backup.zip')), '未生成 backup.zip');
    });

    await checkAsync('runArchiveTask(extract) 解压 zip → 任务完成且文件还原', async () => {
        // 先把原文件删掉，再从 zip 解压还原
        fs.unlinkSync(path.join(schemeDir, 'server.properties'));
        fs.unlinkSync(path.join(schemeDir, 'mods', 'a.jar'));
        const r = ArchiveTask.runArchiveTask({
            op: 'extract', name: 'backup.zip', rootAbs: schemeDir, type: '压缩包'
        });
        assert.strictEqual(r.ok, true, r.reason);
        await wait(250);
        const done = Queue.get(r.task.id);
        assert.strictEqual(done.status, '完成', `终态=${done.status}, msg=${done.message}`);
        assert.strictEqual(done.progress, 100);
        assert(fs.existsSync(path.join(schemeDir, 'server.properties')), 'server.properties 未还原');
        assert.strictEqual(fs.readFileSync(path.join(schemeDir, 'mods', 'a.jar'), 'utf8'), 'jar-content');
    });

    await checkAsync('解压不存在的 zip → 任务失败', async () => {
        const r = ArchiveTask.runArchiveTask({
            op: 'extract', name: 'none.zip', rootAbs: schemeDir
        });
        assert.strictEqual(r.ok, true);
        await wait(200);
        const done = Queue.get(r.task.id);
        assert.strictEqual(done.status, '失败');
        assert(/不存在/.test(done.message));
    });

    try { fs.rmSync(WORK, { recursive: true, force: true }); } catch (e) {}

    // ---------- 前端 ----------
    check('down.html 压缩包 Tab + 队列进度条复用', () => {
        const s = read(path.join(WEB, 'down.html'));
        assert(/data-tab="archive"/.test(s), '缺压缩包 Tab');
        assert(/apiTask\('archive extract'/.test(s), '解压未走任务队列');
        assert(/apiTask\('archive pack'/.test(s), '打包未走任务队列');
        assert(/activateTab\('queue'\)/.test(s), '提交后未跳队列页');
    });

    check('tool.html 外置登录配置 + 双副本一致', () => {
        const s = read(path.join(WEB, 'tool.html'));
        assert(/外置登录配置/.test(s), '缺外置登录配置');
        for (const f of ['down.html', 'tool.html']) {
            assert.strictEqual(read(path.join(WEB, f)), read(path.join(THEME, f)), `双副本不一致: ${f}`);
        }
    });

    console.log(`\n结果：✅ ${passed} 通过，❌ ${failed} 失败\n`);
    process.exit(failed ? 1 : 0);
})();
