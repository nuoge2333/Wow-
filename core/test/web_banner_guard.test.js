/**
 * Web 启动横幅拦截回归（P0 紧急修复：TUI 撕裂与 Web 启动日志复读）
 *   1. `Web 图形化面板已启动！` 框线只能由用户主动 `wow web start` 打印一次；
 *   2. 系统初始化 / 自动启动（web.run_startup）时横幅作为普通日志交给
 *      log_manager 路由（写文件 + 推 Web，TUI 静默），绝不 console.log 硬塞；
 *   3. startWeb 内部 server.listen 回调的所有启动信息统一走 bannerLine；
 *   4. bannerViaLog=true → logManager.core(noTerminal)；false → console.log；
 *   5. 运行时：noTerminal 横幅不写终端但仍推 Web。
 *
 * 运行：cd core && node test/web_banner_guard.test.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const SRC = path.join(__dirname, '..', 'src');
const LM = require('../src/log_manager');
const viewState = require('../src/view_state');
const tui = require('../src/tui');

let passed = 0, failed = 0;
function check(title, fn) {
    try { fn(); console.log(`  ✅ ${title}`); passed++; }
    catch (e) { console.log(`  ❌ ${title}\n     ${e.message}`); failed++; }
}

const webSrc = fs.readFileSync(path.join(SRC, 'web_service.js'), 'utf8');
const cliSrc = fs.readFileSync(path.join(SRC, 'cli.js'), 'utf8');
const interSrc = fs.readFileSync(path.join(SRC, 'interactive.js'), 'utf8');

console.log('\n— 1. startWeb 横幅输出分流机制 —');
check('startWeb 读取 options.bannerViaLog 开关', () => {
    assert.ok(/const bannerViaLog = options\.bannerViaLog === true/.test(webSrc), '未读取 bannerViaLog');
});
check('bannerLine 分流：true→logManager.core(noTerminal)，false→console.log', () => {
    assert.ok(/logManager\.core\(line, \{ noTerminal: true \}\);\s*else console\.log\(line\);/.test(webSrc),
        'bannerLine 缺少 true→log_manager / else→console.log 分流');
});
check('server.listen 回调的启动信息统一走 bannerLine（无裸 console.log 横幅）', () => {
    const listenBlock = webSrc.match(/server\.listen\(port, host, \(\) => \{[\s\S]*?\n    \}\);/);
    assert.ok(listenBlock, '未找到 server.listen 回调');
    const body = listenBlock[0];
    assert.ok(/bannerLine\(`Web 服务已启动/.test(body), '启动行未走 bannerLine');
    assert.ok(/bannerLine\(`  主题:/.test(body), '主题行未走 bannerLine');
    assert.ok(/bannerLine\(`  静态目录:/.test(body), '静态目录行未走 bannerLine');
    const bareLogs = body.match(/console\.log\(/g) || [];
    assert.strictEqual(bareLogs.length, 0, `server.listen 回调内仍有 ${bareLogs.length} 处裸 console.log`);
});
check('bannerLine 在 listen 回调之前定义（闭包可见）', () => {
    const defPos = webSrc.indexOf('const bannerLine');
    const listenPos = webSrc.indexOf('server.listen(port, host');
    assert.ok(defPos > 0 && listenPos > defPos, 'bannerLine 定义位置不正确');
});

console.log('\n— 2. 自动启动 / 菜单启动不复读 —');
check('cli autoStart 用 Web.startWeb({ bannerViaLog: true })', () => {
    assert.ok(/Web\.startWeb\(\{ bannerViaLog: true \}\)/.test(cliSrc), 'autoStart 未走 bannerViaLog');
});
check('cli 非 TTY 分支不再 console.log 复读横幅，改走 log_manager', () => {
    const block = cliSrc.match(/const lines = interactive\.webBannerLines\(host, port\);[\s\S]{0,700}?\n    \} catch/);
    assert.ok(block, '未找到 autoStart 横幅处理块');
    assert.ok(!/console\.log\(l\)/.test(block[0]), '仍存在 console.log(l) 复读');
    assert.ok(/lm\.core\(l, \{ noTerminal: true \}\)/.test(block[0]), '未走 log_manager.core');
    assert.ok(/interactive\.setWebBanner\(lines\)/.test(block[0]), '横幅未注入 TUI 常驻层');
});
check('interactive Q10 菜单启动 Web 横幅不 console.log，走 log_manager', () => {
    const m = interSrc.match(/const lines = webBannerLines\(host, port\);[\s\S]{0,400}?setWebBanner\(lines\)/);
    assert.ok(m, '未找到 Q10 横幅处理块');
    // 剥离行注释后再检查，避免注释里「横幅不 console.log」这类说明被误判
    const codeOnly = m[0].replace(/^\s*\/\/.*$/gm, '');
    assert.ok(!/console\.log/.test(codeOnly), 'Q10 仍有实际 console.log 横幅');
    assert.ok(/lm\.core\(l, \{ noTerminal: true \}\)/.test(codeOnly), 'Q10 未走 log_manager.core');
});
check('web_service.js 中 require(open) 仍存在（自动打开浏览器走可选依赖）', () => {
    assert.ok(/require\('open'\)/.test(webSrc), '未找到 open 依赖调用点');
});

console.log('\n— 运行时：log_manager 对横幅的路由 —');
check('noTerminal 选项：横幅不写终端但仍推 Web', () => {
    const term = [], web = [];
    LM._reset();
    viewState.set('wow', 'test');
    tui.markScreenActive(false);
    LM.setEchoSink(l => term.push(l));
    LM.setWebBroadcaster((text, kind) => web.push({ text, kind }));
    LM.core('Web 图形化面板已启动！', { noTerminal: true });
    assert.strictEqual(term.length, 0, '终端不应有输出');
    assert.strictEqual(web.length, 1, 'Web 仍应收到');
});

LM._reset();
viewState.set('wow', 'test');
tui.markScreenActive(false);

console.log(`\n结果：通过 ${passed}，失败 ${failed}`);
process.exit(failed === 0 ? 0 : 1);
