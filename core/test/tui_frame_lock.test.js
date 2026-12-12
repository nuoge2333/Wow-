/**
 * TUI 帧渲染保护锁回归（P0 紧急修复：TUI 撕裂）
 *   1. tui.js 导出 isFrameRendering()，frameActive 或 screenActive 任一为真即为真；
 *   2. beginFrame() → isFrameRendering() 为 true，endFrame() 后恢复；
 *   3. log_manager.js 的闸门用 isFrameRendering() 拦截所有 source（含非噪音 core/mc）；
 *   4. 帧中异步日志不写终端，但仍写文件 + 推 Web（静默 ≠ 丢数据）；
 *   5. 帧结束后非噪音源恢复放行。
 *
 * 运行：cd core && node test/tui_frame_lock.test.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const SRC = path.join(__dirname, '..', 'src');
const LM = require('../src/log_manager');
const tui = require('../src/tui');
const viewState = require('../src/view_state');

let passed = 0, failed = 0;
function check(title, fn) {
    try { fn(); console.log(`  ✅ ${title}`); passed++; }
    catch (e) { console.log(`  ❌ ${title}\n     ${e.message}`); failed++; }
}

function reset(termOut, webOut) {
    LM._reset();
    tui.markScreenActive(false);
    viewState.set('wow', 'test');
    LM.setEchoSink(line => termOut.push(line));
    LM.setWebBroadcaster((text, kind) => webOut.push({ text, kind }));
}

console.log('\n— 1. tui 导出帧锁 —');
check('tui 导出 isFrameRendering 函数', () => {
    assert.strictEqual(typeof tui.isFrameRendering, 'function');
});
check('tui 导出 beginFrame / endFrame', () => {
    assert.strictEqual(typeof tui.beginFrame, 'function');
    assert.strictEqual(typeof tui.endFrame, 'function');
});

console.log('\n— 2. screenActive 与帧锁 —');
check('markScreenActive(true) → isFrameRendering() 为 true', () => {
    tui.markScreenActive(true);
    assert.strictEqual(tui.isFrameRendering(), true);
    tui.markScreenActive(false);
    assert.strictEqual(tui.isFrameRendering(), false);
});

console.log('\n— 3. log_manager 闸门接线 —');
const lmSrc = fs.readFileSync(path.join(SRC, 'log_manager.js'), 'utf8');
check('log_manager 定义本地 isFrameRendering 并委托 tui', () => {
    assert.ok(/function isFrameRendering\(\)[\s\S]{0,160}?require\('\.\/tui'\)\.isFrameRendering\(\)/.test(lmSrc),
        '未委托 tui.isFrameRendering');
});
check('shouldEchoToTerminal 首闸门用 isFrameRendering 拦截', () => {
    const m = lmSrc.match(/function shouldEchoToTerminal\(source\) \{[\s\S]{0,300}?\n\}/);
    assert.ok(m, '未找到 shouldEchoToTerminal');
    assert.ok(/if \(isFrameRendering\(\)\) return false;/.test(m[0]), '未用帧锁拦截');
});
check('log_manager 导出 isFrameRendering', () => {
    assert.strictEqual(typeof LM.isFrameRendering, 'function');
});

console.log('\n— 4. 帧中异步日志不撕裂终端 —');
check('screenActive：core / mc 都不写终端，但仍推 Web', () => {
    const term = [], web = [];
    reset(term, web);
    tui.markScreenActive(true);
    assert.strictEqual(LM.core('core-during-frame').echoed, false);
    assert.strictEqual(LM.mc('mc-during-frame').echoed, false);
    assert.strictEqual(term.length, 0, '帧中终端必须纯净');
    assert.strictEqual(web.length, 2, 'Web 不应丢日志');
    tui.markScreenActive(false);
});
check('isFrameRendering() 为 true 时，shouldEchoToTerminal 对 core 也返回 false', () => {
    const term = [], web = [];
    reset(term, web);
    tui.markScreenActive(true);
    assert.strictEqual(LM.shouldEchoToTerminal('core'), false);
    assert.strictEqual(LM.shouldEchoToTerminal('mc'), false);
    assert.strictEqual(LM.shouldEchoToTerminal('ws'), false);
    tui.markScreenActive(false);
});
check('帧结束后：非噪音源 core 恢复放行', () => {
    const term = [], web = [];
    reset(term, web);
    tui.markScreenActive(false);
    assert.strictEqual(LM.core('after-frame').echoed, true);
    assert.strictEqual(term.length, 1);
});

LM._reset();
tui.markScreenActive(false);
viewState.set('wow', 'test');

console.log(`\n结果：通过 ${passed}，失败 ${failed}`);
process.exit(failed === 0 ? 0 : 1);
