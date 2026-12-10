#!/usr/bin/env node
/**
 * TUI 覆盖式重绘（消除切页频闪）回归测试
 * ----------------------------------------------------------------
 * Bug：drawPage 每帧调用 clear()，输出 \x1Bc（RIS 整屏复位），
 *      Q/W/E/R/T/Y 高频切页时整屏黑一下，非常刺眼。
 *
 * 修复要点（全部锁定）：
 *   1. 源码中不再有实际执行的 \x1Bc / \x1B[2J / \x1b[0J / console.clear()；
 *   2. 帧首 \x1B[?25l（隐藏光标）+ \x1B[H（归位左上）；
 *   3. 每行正文带 \x1B[K（擦本行残字），其他行不受影响；
 *   4. 帧尾 \x1B[?25h 恢复光标；旧帧比新帧长时补 \x1B[K\n 擦残行；
 *   5. throttle：80ms 窗口内最多一次重绘（≈12.5 次/秒，落在 10~15 区间），
 *      leading 立即 + trailing 合并，且有 cancel() 供退出时清理；
 *   6. interactive.js 的 render 接入节流，退出路径 cancel() 挂起重绘。
 *
 * 运行：cd core && node test/tui_repaint.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src');
const tui = require(path.join(SRC, 'tui'));
const tuiSrc = fs.readFileSync(path.join(SRC, 'tui.js'), 'utf8');
const interSrc = fs.readFileSync(path.join(SRC, 'interactive.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, fn) {
    try { fn(); pass++; console.log(`  ✅ ${name}`); }
    catch (e) { fail++; console.log(`  ❌ ${name}\n     ${e.message}`); }
}

/** 截取一次 drawPage 的原始 stdout 字节 */
function captureDraw(ctx) {
    const writes = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = (c) => { writes.push(String(c)); return true; };
    try { tui.drawPage(ctx); }
    finally { process.stdout.write = orig; }
    return writes.join('');
}
const STATUS = { render() {} };
const DEF = {
    key: 'Q', label: '服务器', title: '测试页',
    items: [{ id: '1', label: '启动', hint: 'x' }]
};

console.log('\n🖥️ TUI 覆盖式重绘（消除切页频闪）\n');

check('源码移除了实际执行的全屏清屏命令（\x1Bc / \x1B[2J / \x1b[0J / console.clear）', () => {
    // 去掉注释后再检查，避免文档说明里的字面量误判
    const code = tuiSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    assert.ok(!/\\x1Bc/.test(code), '仍有 \x1Bc（RIS 整屏复位）');
    assert.ok(!/\\x1[bB]\[2J/.test(code), '仍有 \x1B[2J（全屏清除）');
    assert.ok(!/\\x1[bB]\[0J/.test(code), '仍有 \x1B[0J（清到屏末）');
    assert.ok(!/console\.clear\s*\(/.test(code), '仍有 console.clear()');
});

check('帧首：隐藏光标 \x1B[?25l + 归位 \x1B[H', () => {
    const buf = captureDraw({ page: 'Q', def: DEF, status: STATUS });
    assert.ok(buf.startsWith('\x1B[?25l\x1B[H'), `帧首不对: ${JSON.stringify(buf.slice(0, 20))}`);
});

check('每行正文行尾带 \x1B[K（擦本行残字）', () => {
    const buf = captureDraw({ page: 'Q', def: DEF, status: STATUS });
    const lines = buf.split('\n');
    // 除首段（含帧首序列）与末尾空段外，每个物理行都以 \x1B[K 收尾
    const bodyLines = lines.slice(0, -1);
    let withK = 0;
    for (const l of bodyLines) if (l.endsWith('\x1B[K')) withK++;
    assert.ok(withK >= 5, `带 \\x1B[K 的行太少: ${withK}`);
});

check('帧尾：恢复光标 \x1B[?25h', () => {
    const buf = captureDraw({ page: 'Q', def: DEF, status: STATUS });
    assert.ok(buf.endsWith('\x1B[?25h'), `帧尾不对: ${JSON.stringify(buf.slice(-20))}`);
});

check('渲染输出中不含任何全屏清除序列', () => {
    const buf = captureDraw({ page: 'Q', def: DEF, status: STATUS });
    assert.ok(!buf.includes('\x1Bc'));
    assert.ok(!buf.includes('\x1B[2J'));
    assert.ok(!buf.includes('\x1b[0J'));
});

check('旧帧比新帧长时：帧尾补 \x1B[K\n 擦掉多余旧行', () => {
    const long = { ...DEF, items: Array.from({ length: 10 }, (_, i) => ({ id: String(i + 1), label: '项' + i })) };
    captureDraw({ page: 'Q', def: long, status: STATUS });       // 先画 10 项长帧
    const short = captureDraw({ page: 'Q', def: DEF, status: STATUS }); // 再画 1 项短帧
    assert.ok(/(\x1B\[K\n){2,}/.test(short), '短帧未补连续擦行序列');
    assert.ok(short.endsWith('\x1B[?25h'), '擦行后未恢复光标');
});

check('plain 兼容模式：不输出任何控制字符（纯文本追加）', () => {
    const buf = captureDraw({ page: 'Q', def: DEF, status: STATUS, plain: true });
    assert.ok(!buf.includes('\x1B['), 'plain 模式混入了 ANSI 控制序列');
    assert.ok(!buf.includes('\x1B[?25l'));
});

check('clear() 改为覆盖式软清屏（归位 + \x1B[K，无 RIS）', () => {
    const writes = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = (c) => { writes.push(String(c)); return true; };
    try { tui.clear(); }
    finally { process.stdout.write = orig; }
    const buf = writes.join('');
    assert.ok(buf.includes('\x1B[H'), '未归位');
    assert.ok(buf.includes('\x1B[K'), '未逐行擦除');
    assert.ok(!buf.includes('\x1Bc'), '仍有 RIS');
});

check('throttle 默认 80ms（≈12.5 次/秒，落在 10~15 区间）', () => {
    const m = tuiSrc.match(/function throttle\(fn, waitMs = (\d+)\)/);
    assert.ok(m, '未找到 throttle 定义');
    const ms = parseInt(m[1], 10);
    const perSec = 1000 / ms;
    assert.ok(perSec >= 10 && perSec <= 15, `节流频率 ${perSec.toFixed(1)} 次/秒 不在 10~15 区间`);
});

check('throttle 运行时：leading 立即 + trailing 合并 + cancel 可取消', (done) => {
    let count = 0;
    const f = tui.throttle(() => count++, 60);
    f(); f(); f(); f();
    assert.strictEqual(count, 1, 'leading 应立即执行一次');
    f.cancel();  // 取消 trailing
    // 取消后等一个窗口，count 不应增加
    setTimeout(() => {
        try { assert.strictEqual(count, 1, 'cancel 后仍发生了 trailing 重绘'); }
        catch (e) { fail++; console.log(`  ❌ throttle cancel 未生效\n     ${e.message}`); return; }
        // 再验证 trailing 合并：新节流器，冷却期内两次调用 → 末尾补一次
        let c2 = 0;
        const g = tui.throttle(() => c2++, 60);
        g(); g();
        setTimeout(() => {
            try {
                assert.strictEqual(c2, 2, 'trailing 未补画');
                pass++; console.log('  ✅ throttle 运行时 leading/trailing/cancel 全部正确');
            } catch (e) { fail++; console.log(`  ❌ trailing 合并失败\n     ${e.message}`); }
            done && done();
        }, 90);
    }, 90);
});

check('interactive.js：render 接入 tui.throttle，退出路径调用 cancel', () => {
    assert.ok(/tui\.throttle\(paint,\s*\d+\)/.test(interSrc), 'render 未接入节流');
    assert.ok(/paintThrottled\.cancel\s*\(/.test(interSrc), '退出路径未 cancel 挂起重绘');
});

console.log(`\n📊 结果: ${pass} 通过, ${fail} 失败（异步用例在退出前完成）\n`);
setTimeout(() => {
    if (fail) process.exit(1);
}, 250);
