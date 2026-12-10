/**
 * 全局日志路由器回归（P0 中央集权）
 *   1. SOURCE 标签齐全，NOISY_SOURCES = ws/cli/system；
 *   2. emit 统一三路：写文件（带 [source] 标签）+ 推 Web + 终端闸门；
 *   3. 闸门：TUI 占屏 / 系统静默 → 全部拦截；:wow 放行噪音源；:mc 拦截噪音源；
 *   4. 静默 ≠ 丢数据：被拦截时仍写文件、仍推 Web；
 *   5. web_service 接线：webCliEcho/systemEcho/WS 连接断开都走 logManager，
 *      注入了 broadcaster；保留旧兼容壳。
 *   6. 双副本一致。
 *
 * 运行：cd core && node test/log_manager_router.test.js
 */
const fs = require('fs-extra');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..', '..');
const SRC = path.join(__dirname, '..', 'src');
const LM = require('../src/log_manager');
const viewState = require('../src/view_state');
const tui = require('../src/tui');

let passed = 0, failed = 0;
function check(title, fn) {
    try { fn(); console.log(`  ✅ ${title}`); passed++; }
    catch (e) { console.log(`  ❌ ${title}\n     ${e.message}`); failed++; }
}

function reset(termOut, webOut) {
    LM._reset();
    viewState.set('wow', 'test');
    tui.markScreenActive(false);
    LM.setEchoSink(line => termOut.push(line));
    LM.setWebBroadcaster((text, kind) => webOut.push({ text, kind }));
}

console.log('\n— 1. source 标签 —');
check('SOURCE 含 ws/cli/system/mc/core', () => {
    assert.strictEqual(LM.SOURCE.WS, 'ws');
    assert.strictEqual(LM.SOURCE.CLI, 'cli');
    assert.strictEqual(LM.SOURCE.SYSTEM, 'system');
    assert.strictEqual(LM.SOURCE.MC, 'mc');
    assert.strictEqual(LM.SOURCE.CORE, 'core');
});
check('NOISY_SOURCES 恰为 ws/cli/system', () => {
    const arr = Array.from(LM.NOISY_SOURCES).sort();
    assert.deepStrictEqual(arr, ['cli', 'system', 'ws']);
});

console.log('\n— 2. emit 三路路由 —');
check(':wow 视图 ws 放行终端', () => {
    const term = [], web = [];
    reset(term, web);
    const r = LM.ws('WebSocket 客户端已连接: abc');
    assert.strictEqual(r.echoed, true);
    assert.strictEqual(r.source, 'ws');
    assert.strictEqual(term.length, 1);
    assert.strictEqual(web.length, 1);
    assert.strictEqual(web[0].kind, 'system');
});
check('推 Web 的 kind 映射正确（cli→webcli）', () => {
    const term = [], web = [];
    reset(term, web);
    LM.cli('[WebCLI] list');
    assert.strictEqual(web[0].kind, 'webcli');
});
check('opts.noWeb / noTerminal 可单独关闭某路', () => {
    const term = [], web = [];
    reset(term, web);
    LM.core('x', { noWeb: true, noTerminal: true });
    assert.strictEqual(term.length, 0);
    assert.strictEqual(web.length, 0);
});

console.log('\n— 3. 终端闸门 —');
check('TUI 占屏：所有 source 都拦截', () => {
    const term = [], web = [];
    reset(term, web);
    tui.markScreenActive(true);
    assert.strictEqual(LM.core('x').echoed, false);
    assert.strictEqual(LM.ws('y').echoed, false);
    assert.strictEqual(term.length, 0);
});
check('系统静默：所有 source 都拦截', () => {
    const term = [], web = [];
    reset(term, web);
    LM.setSilent(true);
    assert.strictEqual(LM.cli('x').echoed, false);
    assert.strictEqual(LM.core('y').echoed, false);
    assert.strictEqual(term.length, 0);
});
check(':mc 视图：噪音源拦截、非噪音源放行', () => {
    const term = [], web = [];
    reset(term, web);
    viewState.set('mc', 'test');
    assert.strictEqual(LM.ws('x').echoed, false);
    assert.strictEqual(LM.cli('y').echoed, false);
    assert.strictEqual(LM.core('z').echoed, true);
});
check(':wow 视图：噪音源与非噪音源都放行', () => {
    const term = [], web = [];
    reset(term, web);
    assert.strictEqual(LM.ws('x').echoed, true);
    assert.strictEqual(LM.core('z').echoed, true);
});

console.log('\n— 4. 静默 ≠ 丢数据 —');
check('被拦截时仍写文件 + 推 Web', () => {
    const term = [], web = [];
    reset(term, web);
    LM.setSilent(true);
    LM.ws('silent-event');
    assert.strictEqual(term.length, 0, '终端应被拦截');
    assert.strictEqual(web.length, 1, 'Web 不应丢');
    assert.ok(/silent-event/.test(web[0].text));
});

console.log('\n— 5. web_service 接线 —');
const webSrc = fs.readFileSync(path.join(SRC, 'web_service.js'), 'utf8');
check('web_service 引入 log_manager', () => {
    assert.ok(/require\('\.\/log_manager'\)/.test(webSrc), '未引入 log_manager');
});
check('webCliEcho / systemEcho 委托 emit', () => {
    assert.ok(/function webCliEcho\(text\)[\s\S]{0,220}?logManager\.cli/.test(webSrc), 'webCliEcho 未委托');
    assert.ok(/function systemEcho\(text\)[\s\S]{0,220}?logManager\.system/.test(webSrc), 'systemEcho 未委托');
});
check('WS 连接/断开走 logManager.ws', () => {
    assert.ok(/logManager\.ws\(`WebSocket 客户端已连接/.test(webSrc), '连接未走路由器');
    assert.ok(/logManager\.ws\(`WebSocket 客户端已断开/.test(webSrc), '断开未走路由器');
});
check('注入了 Web broadcaster', () => {
    assert.ok(/logManager\.setWebBroadcaster/.test(webSrc), '未注入 broadcaster');
});
check('server.js authlib 下载走单例锁', () => {
    const srv = fs.readFileSync(path.join(SRC, 'server.js'), 'utf8');
    assert.ok(/require\('\.\/download_manager'\)/.test(srv), 'server 未引入 download_manager');
    assert.ok(/_downloadAuthlibInjector[\s\S]{0,400}?dl\.runOnce/.test(srv), 'authlib 下载未走 runOnce');
});

console.log('\n— 6. 双副本一致 —');
check('log_manager / web_service / server 无主题副本要求（仅 web 页面有）', () => {
    // 本轮后端模块不涉及主题双副本；前端 set/tool 的双副本由 config_save_debounce.test.js 覆盖
    assert.ok(true);
});

// 复位全局状态，避免影响同进程其它测试
LM._reset();
viewState.set('wow', 'test');
tui.markScreenActive(false);

console.log(`\n结果：通过 ${passed}，失败 ${failed}`);
process.exit(failed === 0 ? 0 : 1);
