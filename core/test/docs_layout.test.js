#!/usr/bin/env node
/**
 * 帮助文档抽屉：桌面拖拽调宽 + 手机收起目录 回归测试
 * ----------------------------------------------------------------
 * 锁定：
 *   1. index.html：抽屉内含目录切换按钮 + 目录/正文之间的拖拽手柄；
 *   2. docs.css：手柄样式、收起样式、body 拖拽禁选中、移动端媒体查询；
 *   3. docs_viewer.js：桌面拖拽（localStorage 持久化 + 触摸兼容）、
 *      手机收起/展开、点目录后自动收起、打开时默认展开、窗口变化适配；
 *   4. web/ 与 themes/default/ 三文件逐字节一致。
 *
 * 运行：cd core && node test/docs_layout.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const WEB = path.join(__dirname, '..', '..', 'web');
const THEMES = path.join(__dirname, '..', '..', 'themes', 'default');
const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(WEB, 'css', 'docs.css'), 'utf8');
const js = fs.readFileSync(path.join(WEB, 'js', 'docs_viewer.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, fn) {
    try { fn(); pass++; console.log(`  ✅ ${name}`); }
    catch (e) { fail++; console.log(`  ❌ ${name}\n     ${e.message}`); }
}

console.log('\n📖 帮助文档抽屉布局（拖拽调宽 + 手机收起目录）\n');

check('index.html：抽屉头部有目录收起/展开按钮', () => {
    assert.ok(/id="docs-nav-toggle"[^>]*class="docs-nav-toggle"/.test(html), '缺目录切换按钮');
    assert.ok(/docs-nav-toggle[\s\S]{0,160}aria-expanded="true"/.test(html), '切换按钮缺 aria-expanded');
});

check('index.html：目录与正文之间有拖拽手柄', () => {
    assert.ok(/id="docs-resizer"[^>]*class="docs-resizer"/.test(html), '缺拖拽手柄');
    assert.ok(/role="separator"/.test(html), '手柄缺 separator 语义');
    const order = html.indexOf('id="docs-nav"');
    const resizer = html.indexOf('id="docs-resizer"');
    const content = html.indexOf('id="docs-content"');
    assert.ok(order < resizer && resizer < content, '手柄不在目录与正文之间');
});

check('docs.css：拖拽手柄有 col-resize 光标与悬停高亮', () => {
    assert.ok(/\.docs-resizer\s*\{[\s\S]{0,300}?cursor:\s*col-resize/.test(css), '手柄缺 col-resize');
    assert.ok(/\.docs-resizer\.dragging/.test(css), '缺拖拽中状态样式');
    assert.ok(/body\.docs-resizing[\s\S]{0,160}?user-select:\s*none/.test(css), '拖拽时未禁选中');
});

check('docs.css：目录收起样式 + 移动端媒体查询', () => {
    assert.ok(/\.docs-sidebar\.docs-collapsed\s*\{\s*display:\s*none/.test(css), '缺目录收起样式');
    const mobile = css.slice(css.indexOf('@media (max-width: 768px)'));
    assert.ok(/\.docs-resizer\s*\{\s*display:\s*none/.test(mobile), '手机端手柄未隐藏');
    assert.ok(/\.docs-nav-toggle[\s\S]{0,120}?display:\s*inline-flex/.test(mobile), '手机端切换按钮未显示');
    assert.ok(/\.docs-sidebar\s*\{\s*width:[^}]*!important/.test(mobile), '手机端侧栏宽度未覆盖内联值');
});

check('docs_viewer.js：桌面拖拽 + localStorage 持久化 + 触摸兼容', () => {
    assert.ok(/function bindResizer\(\)/.test(js), '缺 bindResizer');
    assert.ok(/localStorage\.setItem\(NAV_WIDTH_KEY/.test(js), '拖拽宽度未持久化');
    assert.ok(/localStorage\.getItem\(NAV_WIDTH_KEY/.test(js), '未恢复已保存宽度');
    assert.ok(/mousedown/.test(js) && /mousemove/.test(js) && /mouseup/.test(js), '鼠标拖拽事件不全');
    assert.ok(/touchstart/.test(js) && /touchmove/.test(js) && /touchend/.test(js), '触摸拖拽事件不全');
    assert.ok(/NAV_MIN[\s\S]{0,400}?NAV_MAX/.test(js), '缺宽度上下限钳制');
});

check('docs_viewer.js：手机端目录收起/展开与点目录后自动收起', () => {
    assert.ok(/function setNavCollapsed\(collapsed\)/.test(js), '缺 setNavCollapsed');
    assert.ok(/docs-collapsed/.test(js), '未切换收起类名');
    assert.ok(/navToggle\.addEventListener\('click'/.test(js), '切换按钮未绑定事件');
    assert.ok(/if \(isMobile\(\)\) setNavCollapsed\(true\)/.test(js), '点目录后未自动收起');
    assert.ok(/if \(isMobile\(\)\) setNavCollapsed\(false\)/.test(js), '打开抽屉时未默认展开目录');
});

check('docs_viewer.js：窗口尺寸变化适配（桌面↔手机）', () => {
    assert.ok(/function restoreNavWidth\(\)/.test(js), '缺 restoreNavWidth');
    assert.ok(/window\.addEventListener\('resize'/.test(js), '未监听 resize');
    assert.ok(/function isMobile\(\)/.test(js) && /innerWidth\s*<=\s*768/.test(js), '缺移动端判定');
});

check('docs_viewer.js：open 函数声明完整（未被误删）', () => {
    assert.ok(/async function open\(\) \{/.test(js), 'open 函数声明缺失');
    assert.ok(/window\.wowDocs = \{[^}]*setNavCollapsed/.test(js), '全局未暴露 setNavCollapsed');
    // 大括号粗平衡检查，防止编辑过程中结构损坏
    const opens = (js.match(/\{/g) || []).length;
    const closes = (js.match(/\}/g) || []).length;
    assert.strictEqual(opens, closes, '大括号不平衡');
});

check('web/ 与 themes/default/ 三文件逐字节一致', () => {
    const pairs = [
        ['index.html', html],
        ['css/docs.css', css],
        ['js/docs_viewer.js', js]
    ];
    for (const [rel, mine] of pairs) {
        const other = fs.readFileSync(path.join(THEMES, rel), 'utf8');
        assert.strictEqual(other, mine, `${rel} 双副本不一致`);
    }
});

console.log(`\n📊 结果: ${pass} 通过, ${fail} 失败\n`);
if (fail) process.exit(1);
