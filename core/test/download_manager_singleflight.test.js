/**
 * 单例下载任务管理器回归（P0 中央集权 · singleflight）
 *   1. 并发同 key：taskFn 只执行一次，所有调用拿到同一结果（绝不第二次网络请求）；
 *   2. done 状态：后续调用直接复用，不再执行 taskFn；
 *   3. failed 状态：清锁，允许重试；
 *   4. 不同 key 互不影响；
 *   5. 参数校验（缺 key / 非函数）明确拒绝。
 *
 * 运行：cd core && node test/download_manager_singleflight.test.js
 */
const assert = require('assert');
const dl = require('../src/download_manager');

let passed = 0, failed = 0;
function check(title, fn) {
    return Promise.resolve()
        .then(fn)
        .then(() => { console.log(`  ✅ ${title}`); passed++; })
        .catch(e => { console.log(`  ❌ ${title}\n     ${e.message}`); failed++; });
}

(async () => {
    console.log('\n— singleflight —');
    await check('并发 5 次同 key：taskFn 只调用 1 次', async () => {
        dl.reset();
        let calls = 0;
        const task = () => new Promise(res => setTimeout(() => { calls++; res('jar'); }, 20));
        const results = await Promise.all(Array.from({ length: 5 }, () => dl.runOnce('/pool/a.jar', task)));
        assert.strictEqual(calls, 1, `taskFn 被调用了 ${calls} 次`);
        assert.ok(results.every(r => r === 'jar'), '结果不一致');
    });

    await check('downloading 状态可被观测', async () => {
        dl.reset();
        let release;
        const gate = new Promise(r => { release = r; });
        const task = () => gate.then(() => 'ok');
        const p = dl.runOnce('/pool/b.jar', task);
        assert.strictEqual(dl.getState('/pool/b.jar'), 'downloading');
        assert.strictEqual(dl.isDownloading('/pool/b.jar'), true);
        release();
        await p;
        assert.strictEqual(dl.getState('/pool/b.jar'), 'done');
    });

    await check('done 后复用：不再执行 taskFn', async () => {
        dl.reset();
        let calls = 0;
        const task = async () => { calls++; return 'v'; };
        await dl.runOnce('/pool/c.jar', task);
        const again = await dl.runOnce('/pool/c.jar', task);
        assert.strictEqual(calls, 1);
        assert.strictEqual(again, 'v');
    });

    await check('failed 后清锁并允许重试', async () => {
        dl.reset();
        let calls = 0;
        const bad = async () => { calls++; throw new Error('network down'); };
        await dl.runOnce('/pool/d.jar', bad).then(
            () => assert.fail('应当 reject'),
            e => assert.strictEqual(e.message, 'network down')
        );
        assert.strictEqual(dl.getState('/pool/d.jar'), 'idle', '失败后应清锁');
        const ok = async () => { calls++; return 'recovered'; };
        assert.strictEqual(await dl.runOnce('/pool/d.jar', ok), 'recovered');
        assert.strictEqual(calls, 2);
    });

    await check('不同 key 并行执行、互不阻塞', async () => {
        dl.reset();
        let calls = 0;
        const task = async () => { calls++; return 'x'; };
        await Promise.all([dl.runOnce('k1', task), dl.runOnce('k2', task), dl.runOnce('k3', task)]);
        assert.strictEqual(calls, 3);
        assert.strictEqual(dl.size(), 3);
    });

    await check('缺 key / 非函数明确拒绝', async () => {
        dl.reset();
        await dl.runOnce('', async () => 1).then(
            () => assert.fail('空 key 应拒绝'), e => assert.ok(/key/.test(e.message))
        );
        await dl.runOnce('k', null).then(
            () => assert.fail('非函数应拒绝'), e => assert.ok(/taskFn/.test(e.message))
        );
    });

    console.log(`\n结果：通过 ${passed}，失败 ${failed}`);
    process.exit(failed === 0 ? 0 : 1);
})();
