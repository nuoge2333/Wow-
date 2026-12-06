#!/usr/bin/env node
/**
 * Windows 跨进程日志跟踪「假死」修复回归
 * ----------------------------------------------------------------
 * Bug：Web 面板启服、CLI 自动进入 :mc 跟随日志后，一旦 Windows tasklist
 *      单次超时/异常（MC 刚输出 Done 时负载最高，极易发生），旧逻辑
 *      `catch → false → stopFollow` 立刻把仍在运行的服务器误判为已停止，
 *      踢回 :wow。且日志静默时无任何状态提示。
 *
 * 本测试锁定四件事：
 *   1. process_alive 三态探活：确证存活/确证死亡/不确定，超时一律 null 不判死；
 *   2. alive_probe：PID 说死但 Web /api/status 说在跑 → 以面板为准（不判停）；
 *      无 PID / 探测异常 → 保守视为存活，永不判停；
 *   3. 静态源码：cli / mc_console 日志静默保持静默（不刷屏不退出）、退出提示仅在
 *      确证死亡分支且带清屏重绘、interactive 的 Windows 跟踪用 setInterval + fs.stat；
 *   4. deathThreshold=1（三态底层已区分确证/不确定，确证死亡即瞬退且不被超时误踢）。
 *
 * 运行：node test/cross_process_alive.test.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const aliveProbe = require('../src/alive_probe');
const processAlive = require('../src/process_alive');
const cliSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
const mcSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'mc_console.js'), 'utf8');
const intSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'interactive.js'), 'utf8');

let passed = 0, failed = 0;
async function check(name, fn) {
    try { await fn(); passed++; console.log(`  ✅ ${name}`); }
    catch (e) { failed++; console.log(`  ❌ ${name}\n     ${e.message}`); }
}

/** 构造一个「PID 固定存在」的假 ServerManager；pidProbe/httpGet 由用例注入。 */
function fakeManager(pid = 4242) {
    return { _readPid: () => pid, _isProcessAlive: () => true };
}

(async () => {
    console.log('\n— Windows 跨进程判活（假死修复）回归 —');

    // ---- 三态探活（P0 死亡瞬退底座）----
    await check('isProcessAlive：自身存活=真实进程、无效 PID=null', () => {
        assert.equal(processAlive.isProcessAlive(process.pid), true, '自身 PID 未判存活');
        assert.equal(processAlive.isProcessAlive(0), null, 'PID 0 应判不确定');
        assert.equal(processAlive.isProcessAlive(null), null, '空 PID 应判不确定');
        assert.equal(processAlive.isProcessAlive(-1), null, '负 PID 应判不确定');
    });

    await check('isProcessAlive：不存在的 PID=确证死亡 false', () => {
        const dead = processAlive.isProcessAlive(99999999);
        // Linux/macOS 下 ESRCH 必为 false；Windows 下 tasklist 明确无任务也为 false
        if (process.platform !== 'win32') {
            assert.equal(dead, false, '不存在的 PID 未判确证死亡');
            assert.equal(processAlive.isProcessDead(99999999), true);
        }
    });

    await check('isProcessDead：存活 PID 不误判死亡', () => {
        assert.equal(processAlive.isProcessDead(process.pid), false, '存活进程被误判死亡');
    });

    await check('单次 PID 误判不退出；连续 3 次确证死亡才判停（tracker 机制保留）', async () => {
        const tracker = aliveProbe.createLivenessTracker(fakeManager(), {
            pidProbe: () => false, httpGet: async () => null, deathThreshold: 3
        });
        await tracker.refresh();
        assert.equal(tracker.snapshot().certainDead, false, '第 1 次误判就判停了');
        assert.equal(tracker.snapshot().deathCount, 1);
        await tracker.refresh();
        assert.equal(tracker.snapshot().certainDead, false, '第 2 次误判就判停了');
        await tracker.refresh();
        assert.equal(tracker.snapshot().certainDead, true, '第 3 次确证死亡未判停');
    });

    await check('PID 探测一次失败后恢复存活 → 死亡计数清零', async () => {
        let n = 0;
        const tracker = aliveProbe.createLivenessTracker(fakeManager(), {
            pidProbe: () => (++n === 1 ? false : true),
            httpGet: async () => null,
            deathThreshold: 3
        });
        for (let i = 0; i < 5; i++) await tracker.refresh();
        const s = tracker.snapshot();
        assert.equal(s.certainDead, false, '恢复存活后仍被判停');
        assert.equal(s.deathCount, 0, '死亡计数未清零');
    });

    await check('PID 说死但 Web /api/status 说在跑 → 以面板为准，不判停', async () => {
        const tracker = aliveProbe.createLivenessTracker(fakeManager(), {
            pidProbe: () => false, httpGet: async () => true, deathThreshold: 3
        });
        for (let i = 0; i < 5; i++) await tracker.refresh();
        const s = tracker.snapshot();
        assert.equal(s.certainDead, false, '面板说在跑却仍被判停');
        assert.equal(s.source, 'http', '未采用 HTTP 证据');
    });

    await check('无 PID 文件且 HTTP 无证据 → 保守视为存活，永不判停', async () => {
        const tracker = aliveProbe.createLivenessTracker(fakeManager(null), {
            pidProbe: () => null, httpGet: async () => null, deathThreshold: 3
        });
        for (let i = 0; i < 6; i++) await tracker.refresh();
        const s = tracker.snapshot();
        assert.equal(s.alive, true, '无法确证时未保守视为存活');
        assert.equal(s.certainDead, false, '无法确证时误判停');
    });

    await check('PID 探测抛异常（如 tasklist 超时）→ 保守视为存活', async () => {
        const tracker = aliveProbe.createLivenessTracker(fakeManager(), {
            pidProbe: () => { throw new Error('tasklist timeout'); },
            httpGet: async () => null,
            deathThreshold: 3
        });
        for (let i = 0; i < 5; i++) await tracker.refresh();
        assert.equal(tracker.snapshot().certainDead, false, '探测异常导致误判停');
    });

    await check('probeOnce：PID 存活时直判活，无需 HTTP', async () => {
        const r = await aliveProbe.probeOnce(fakeManager(), {
            pidProbe: () => true, httpGet: async () => { throw new Error('不该被调用'); }
        });
        assert.equal(r.alive, true);
        assert.equal(r.certain, true);
        assert.equal(r.source, 'pid');
    });

    // ---- 静态源码断言 ----

    await check('cli.js：判停条件是三态确证死亡（deathThreshold=1），非单次探测失败', () => {
        assert.ok(/liveness\.tick\(\)\.certainDead/.test(cliSrc), '未按确证死亡结果判停');
        assert.ok(!/if \(!alive\) \{\s*stopFollow/.test(cliSrc), '仍存在单次探测失败即判停的旧逻辑');
        assert.ok(/createLivenessTracker\(sm, \{ deathThreshold: 1 \}\)/.test(cliSrc), '未接入 deathThreshold=1 跟踪器');
        assert.ok(/process_alive/.test(cliSrc), '降级兜底未接入三态探活原语');
    });

    await check('cli.js：日志静默保持静默，既不刷提示也不退出跟踪', () => {
        const m = cliSrc.match(/if \(st\.size <= followOffset\) \{[\s\S]{0,420}?\n            \}/);
        assert.ok(m, '未找到日志静默分支');
        // 静默分支只能有注释 + return，不得有任何实际打印语句（排除注释后判定）
        const body = m[0].replace(/\/\/[^\n]*/g, '');
        assert.ok(!/printLine\(|console\.log\(|process\.stdout\.write\(/.test(body), '静默分支仍在刷提示');
        assert.ok(!/stopFollow/.test(body), '静默分支不得退出 :mc 跟踪');
    });

    await check('cli.js：确证死亡时退出提示带清屏重绘 :wow', () => {
        // 匹配「确证死亡分支」到 stopFollow 的 serverDead 标记（文案在两者之间）
        const m = cliSrc.match(/if \(liveness\.tick\(\)\.certainDead\) \{[\s\S]{0,500}?serverDead: true/);
        assert.ok(m, '退出不在「确证死亡」分支内或未标记 serverDead');
        assert.ok(/⏹ 服务器已停止（或崩溃），已返回主视图。/.test(m[0]), '缺统一退出文案');
        assert.ok(/clearScreen/.test(cliSrc), 'stopFollow 未做清屏重绘');
    });

    await check('mc_console.js：顶层 :mc 三态确证死亡 + 静默化 + 清屏', () => {
        assert.ok(/this\._liveness\.tick\(\)\.certainDead/.test(mcSrc), '未按确证死亡判停');
        assert.ok(!/暂无新日志|进程存活中/.test(mcSrc), '顶层 :mc 仍在刷静默提示');
        assert.ok(/createLivenessTracker\(this\.server, \{ deathThreshold: 1 \}\)/.test(mcSrc), '未接入 deathThreshold=1 跟踪器');
        assert.ok(/clearScreen/.test(mcSrc) && /已返回主视图/.test(mcSrc), '死亡未清屏重绘 :wow');
    });

    await check('interactive.js：Windows 日志跟踪改用轮询，不再用 fs.watch', () => {
        const start = intSrc.indexOf("if (process.platform === 'win32')");
        const end = intSrc.indexOf('} else {', start);
        assert.ok(start > 0 && end > start, '未找到 Windows 分支');
        const win = intSrc.slice(start, end);
        assert.ok(/setInterval/.test(win), '未使用 setInterval 轮询');
        assert.ok(/fs\.statSync\(file\)\.size/.test(win), '未用 fs.stat 检查文件大小');
        assert.ok(!/fs\.watch\(/.test(win), '仍在使用 fs.watch（Windows 会漏事件）');
        assert.ok(/clearInterval\(pollTimer\)/.test(intSrc), '收尾未清理轮询定时器');
    });

    console.log(`\n结果：通过 ${passed}，失败 ${failed}`);
    process.exit(failed === 0 ? 0 : 1);
})();
