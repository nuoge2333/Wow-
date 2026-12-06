#!/usr/bin/env node
/**
 * :mc 静默化与跨平台死亡瞬退 · 运行时 E2E（P0）
 * ----------------------------------------------------------------
 * 静态断言之外，真正跑起来验证：
 *   1. process_alive 三态探活能捕获一个真实子进程的存活 → 死亡翻转；
 *   2. alive_probe.createLivenessTracker 在 deathThreshold=1 下，确证死亡
 *      一次即 certainDead（配合三态探活，超时/不确定不会误触发）；
 *   3. PID 说死但 Web /api/status 说在跑 → 不判停（防误踢）；
 *   4. 探测超时（抛异常）→ 保守存活，永不判停。
 *
 * 运行：node test/mc_silence_death_e2e.test.js
 */
const assert = require('assert');
const { spawn } = require('child_process');
const aliveProbe = require('../src/alive_probe');
const processAlive = require('../src/process_alive');

let passed = 0, failed = 0;
async function check(name, fn) {
    try { await fn(); passed++; console.log(`  ✅ ${name}`); }
    catch (e) { failed++; console.log(`  ❌ ${name}\n     ${e.message}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
    console.log('\n— :mc 静默化与跨平台死亡瞬退（运行时 E2E）—');

    await check('真实子进程：存活时 isProcessDead=false，退出后瞬时=true', async () => {
        const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
        await sleep(120);
        assert.equal(processAlive.isProcessAlive(child.pid), true, '存活子进程未判存活');
        assert.equal(processAlive.isProcessDead(child.pid), false, '存活子进程被误判死亡');
        child.kill('SIGKILL');
        await new Promise(r => child.once('exit', r));
        // 退出后立刻探测（三态探活在 POSIX 下应返回 false）
        assert.equal(processAlive.isProcessDead(child.pid), true, '已退出子进程未判确证死亡');
    });

    await check('deathThreshold=1：注入三态探活，确证死亡一次即 certainDead', async () => {
        const mgr = { _readPid: () => 424242 };
        const tracker = aliveProbe.createLivenessTracker(mgr, {
            pidProbe: () => false,       // 确证死亡（模拟 ESRCH）
            httpGet: async () => null,   // Web 无证据
            deathThreshold: 1
        });
        await tracker.refresh();
        assert.equal(tracker.snapshot().certainDead, true, '确证死亡未瞬退判停');
    });

    await check('deathThreshold=1：不确定(null) 不会触发瞬退', async () => {
        const mgr = { _readPid: () => 424242 };
        const tracker = aliveProbe.createLivenessTracker(mgr, {
            pidProbe: () => null,        // 不确定（模拟 tasklist 超时）
            httpGet: async () => null,
            deathThreshold: 1
        });
        for (let i = 0; i < 6; i++) await tracker.refresh();
        assert.equal(tracker.snapshot().certainDead, false, '不确定被误判死亡（会误踢）');
        assert.equal(tracker.snapshot().alive, true, '不确定未保守视为存活');
    });

    await check('deathThreshold=1：PID 说死但 Web 说在跑 → 不判停', async () => {
        const mgr = { _readPid: () => 424242 };
        const tracker = aliveProbe.createLivenessTracker(mgr, {
            pidProbe: () => false,
            httpGet: async () => true,   // Web 面板权威：在跑
            deathThreshold: 1
        });
        for (let i = 0; i < 5; i++) await tracker.refresh();
        assert.equal(tracker.snapshot().certainDead, false, '面板说在跑却判停');
        assert.equal(tracker.snapshot().source, 'http', '未采用 HTTP 证据');
    });

    console.log(`\n结果：通过 ${passed}，失败 ${failed}`);
    process.exit(failed === 0 ? 0 : 1);
})();
