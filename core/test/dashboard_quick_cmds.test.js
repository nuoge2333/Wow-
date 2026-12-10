#!/usr/bin/env node
/**
 * 仪表盘「MC 快捷指令面板」回归测试
 * ----------------------------------------------------------------
 * 锁定紧急补丁指令的全部要点：
 *   1. 网格面板含 7 个按钮：4 个无参数（list/save-all/time set day/weather clear）
 *      + 3 个带参数（say/op/kick）；旧的危险 stop 标签已移除；
 *   2. 无参数按钮点击直接走 /api/console（sendConsoleCommand），弹绿色 Toast；
 *   3. 带参数按钮点击弹极简输入框（openQuickModal），输入后拼成完整指令发送；
 *   4. op 二次确认弹窗文案「⚠️ 你确定要把管理员权限交给 xxx 吗？」；
 *   5. Toast 用 textContent 写入（防 XSS）、短暂显示后自动消失、绿色样式；
 *   6. web/ 与 themes/default/ 双副本逐字节一致；内联脚本语法可被 node --check。
 *
 * 运行：cd core && node test/dashboard_quick_cmds.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const webHtml = fs.readFileSync(path.join(ROOT, 'web', 'dashboard.html'), 'utf8');
const themeHtml = fs.readFileSync(path.join(ROOT, 'themes', 'default', 'dashboard.html'), 'utf8');

let pass = 0, fail = 0;
function check(name, fn) {
    try { fn(); pass++; console.log(`  ✅ ${name}`); }
    catch (e) { fail++; console.log(`  ❌ ${name}\n     ${e.message}`); }
}

console.log('\n⚡ 仪表盘 MC 快捷指令面板\n');

check('面板标题为「MC 快捷指令」，使用网格布局 quick-grid', () => {
    assert.ok(/MC 快捷指令/.test(webHtml), '缺面板标题');
    assert.ok(/class="quick-grid"/.test(webHtml), '缺 quick-grid 容器');
    assert.ok(/grid-template-columns:\s*repeat\(auto-fill/.test(webHtml), '未用网格布局');
});

check('4 个无参数指令按钮齐全且无 data-arg', () => {
    for (const cmd of ['list', 'save-all', 'time set day', 'weather clear']) {
        const re = new RegExp('data-cmd="' + cmd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"');
        assert.ok(re.test(webHtml), `缺无参数指令按钮: ${cmd}`);
    }
    // 无参数按钮不带 data-arg="1"
    const noarg = webHtml.match(/<button[^>]*data-cmd="(list|save-all|time set day|weather clear)"[^>]*>/g) || [];
    assert.strictEqual(noarg.length, 4, '无参数按钮数量不为 4');
    for (const tag of noarg) assert.ok(!/data-arg="1"/.test(tag), `无参数按钮误带 data-arg: ${tag}`);
});

check('3 个带参数指令按钮 say/op/kick 均带 data-arg="1"', () => {
    for (const cmd of ['say', 'op', 'kick']) {
        const re = new RegExp('<button[^>]*data-cmd="' + cmd + '"[^>]*data-arg="1"[^>]*>');
        assert.ok(re.test(webHtml), `缺带参数指令按钮: ${cmd}`);
    }
});

check('旧危险 stop 标签与 cmd-tag 已移除', () => {
    assert.ok(!/class="cmd-tag"/.test(webHtml), '仍残留 cmd-tag');
    assert.ok(!/data-cmd="stop"/.test(webHtml), '仍残留危险 stop 按钮');
    assert.ok(!/querySelectorAll\('\.cmd-tag'\)/.test(webHtml), '仍残留 cmd-tag 事件绑定');
});

check('无参数点击直接 sendConsoleCommand → POST /api/console', () => {
    const seg = webHtml.slice(webHtml.indexOf('// ==================== MC 快捷指令面板'));
    assert.ok(/else runQuickCommand\(cmd\);[\s\S]{0,80}无参数：直接发送/.test(seg), '无参数未直接发送');
    assert.ok(/async function runQuickCommand\(cmd\)/.test(seg), '缺 runQuickCommand');
    assert.ok(/sendConsoleCommand\(cmd\)/.test(seg), 'runQuickCommand 未调用 sendConsoleCommand');
    // sendConsoleCommand 内部走 /api/console
    assert.ok(/apiPost\('\/api\/console', \{ line: cmd \}\)/.test(webHtml), 'sendConsoleCommand 未走 /api/console');
});

check('带参数点击弹极简输入框，输入后拼完整指令', () => {
    const seg = webHtml.slice(webHtml.indexOf('// ==================== MC 快捷指令面板'));
    assert.ok(/function openQuickModal\(cmd\)/.test(seg), '缺 openQuickModal');
    assert.ok(/if \(hasArg\) openQuickModal\(cmd\)/.test(seg), '带参数未弹输入框');
    assert.ok(/const full = cmd \+ ' ' \+ arg;/.test(seg), '未把参数拼到指令');
    assert.ok(/ARG_HINTS/.test(seg) && /say:/.test(seg) && /op:/.test(seg) && /kick:/.test(seg), '缺参数提示映射');
});

check('op 二次确认文案「⚠️ 你确定要把管理员权限交给 xxx 吗？」', () => {
    const seg = webHtml.slice(webHtml.indexOf('// ==================== MC 快捷指令面板'));
    assert.ok(/if \(cmd === 'op'\)/.test(seg), 'op 未单独处理');
    assert.ok(/window\.confirm\('⚠️ 你确定要把管理员权限交给 ' \+ arg \+ ' 吗？'\)/.test(seg), '二次确认文案不符');
});

check('成功反馈：绿色 Toast + textContent + 1800ms 自动消失', () => {
    const seg = webHtml.slice(webHtml.indexOf('// ==================== MC 快捷指令面板'));
    assert.ok(/function showQuickToast\(msg\)/.test(seg), '缺 showQuickToast');
    assert.ok(/quickToast\.textContent = msg/.test(seg), 'Toast 未用 textContent（XSS 风险）');
    assert.ok(/setTimeout\(\(\) => quickToast\.classList\.remove\('show'\), 1800\)/.test(seg), 'Toast 未定时消失');
    assert.ok(/if \(ok\) showQuickToast\('✅ 指令已发送：' \+ cmd\)/.test(seg), '未成功才弹 Toast');
    // 绿色样式
    assert.ok(/\.quick-toast\.show[\s\S]{0,120}?opacity:\s*1/.test(webHtml), 'Toast show 态未显示');
    assert.ok(/background:\s*#1b3a24/.test(webHtml), 'Toast 非绿色底');
});

check('/api/console 接口仍是既定 { line } 契约（后端不变）', () => {
    const ws = fs.readFileSync(path.join(ROOT, 'core', 'src', 'web_service.js'), 'utf8');
    assert.ok(/app\.post\('\/api\/console'/.test(ws), '/api/console 路由缺失');
    assert.ok(/req\.body && req\.body\.line/.test(ws), '后端仍读 body.line');
});

check('双副本逐字节一致', () => {
    assert.strictEqual(themeHtml, webHtml, 'themes/default/dashboard.html 与 web 不一致');
});

check('内联脚本语法通过 node --check', () => {
    const blocks = [...webHtml.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)]
        .map(m => m[1]).filter(s => s.trim());
    const code = blocks.join('\n');
    const tmp = path.join(require('os').tmpdir(), `dash_quick_${process.pid}.js`);
    fs.writeFileSync(tmp, code, 'utf8');
    try {
        execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' });
    } finally {
        try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
    }
});

console.log(`\n📊 结果: ${pass} 通过, ${fail} 失败\n`);
if (fail) process.exit(1);
