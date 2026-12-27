/**
 * 陶瓦联机「好友如何加入」表述统一测试
 *
 * 约束：纯静态断言 + 纯函数运行时验证，不连真陶瓦二进制、不启守护进程。
 * 覆盖：CLI 统一文案源、CLI / 菜单接线、Web 双副本、文档口径一致。
 *
 * 运行：cd core && node test/terracotta_join_guide.test.js
 */
'use strict';

const fs = require('fs-extra');
const path = require('path');
const assert = require('assert');

const SRC = path.join(__dirname, '..', 'src');
const ROOT = path.join(__dirname, '..', '..');
const Terra = require(path.join(SRC, 'terracotta'));

const LINE1 = 'wow 作为房主端启动陶瓦开房并生成房间号；好友需使用支持陶瓦房间协议的启动器（如 HMCL、FCL、PCL CE 等）输入房间号加入。';
const LINE2 = '不同启动器对协议的实现可能略有差异；若加入失败或兼容性不佳，可前往 https://gitee.com/burningtnt/Terracotta/releases 下载陶瓦原版工具后手动加入。';
const OLD = /PCL\s*\/\s*HMCL\s*\/\s*BakaXL\s*\/\s*FCL|PCL\s*\/\s*HMCL\s*\/\s*BakaXL/;

const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let passed = 0, failed = 0;
function check(title, fn) {
    try { fn(); console.log(`  ✅ ${title}`); passed++; }
    catch (e) { console.log(`  ❌ ${title}  → ${e.message}`); failed++; }
}

console.log('\n[1] 统一文案源');

check('导出 getJoinGuideLines / printJoinGuide', () => {
    assert.strictEqual(typeof Terra.getJoinGuideLines, 'function');
    assert.strictEqual(typeof Terra.printJoinGuide, 'function');
});

check('getJoinGuideLines 与规定表述逐字一致', () => {
    assert.deepStrictEqual(Terra.getJoinGuideLines(), [LINE1, LINE2]);
});

check('printJoinGuide 按缩进输出两行且不含旧启动器列举', () => {
    const lines = [];
    const orig = console.log;
    console.log = (s) => lines.push(s);
    try { Terra.printJoinGuide('  '); } finally { console.log = orig; }
    assert.deepStrictEqual(lines, [`  ${LINE1}`, `  ${LINE2}`]);
    assert.ok(!OLD.test(lines.join('\n')));
});

console.log('\n[2] CLI / 菜单接线');

check('terracotta.js / cli.js / interactive.js / config.js 均无旧启动器列举', () => {
    for (const f of ['core/src/terracotta.js', 'core/src/cli.js', 'core/src/interactive.js', 'core/src/config.js']) {
        assert.ok(!OLD.test(read(f)), `${f} 仍含旧表述`);
    }
});

check('terracotta.js 的开房与降级路径均调用 printJoinGuide', () => {
    const src = read('core/src/terracotta.js');
    const calls = (src.match(/printJoinGuide\(/g) || []).length;
    assert.ok(calls >= 4, `printJoinGuide 调用仅 ${calls} 处（开房 + 两处降级 + 定义）`);
});

check('cli.js lan status 与 interactive.js terracottaStatus 复用 printJoinGuide', () => {
    const cli = read('core/src/cli.js');
    const itv = read('core/src/interactive.js');
    assert.ok(/Terracotta\.printJoinGuide\('  '\)/.test(cli), 'cli.js 未接线');
    assert.ok(/Terracotta\.printJoinGuide\(\)/.test(itv), 'interactive.js 未接线');
});

console.log('\n[3] Web 面板双副本');

check('web/lan.html 与 themes/default/lan.html 逐字节一致', () => {
    assert.strictEqual(
        fs.readFileSync(path.join(ROOT, 'web/lan.html'), 'utf8'),
        fs.readFileSync(path.join(ROOT, 'themes/default/lan.html'), 'utf8')
    );
});

check('Web 联机页含新表述两句与 Gitee 原版工具链接', () => {
    const html = read('web/lan.html');
    assert.ok(html.includes(LINE1), '缺第一句');
    assert.ok(html.includes('不同启动器对协议的实现可能略有差异'), '缺第二句前半');
    assert.ok(html.includes('https://gitee.com/burningtnt/Terracotta/releases'), '缺原版工具下载链接');
    assert.ok(html.includes('下载陶瓦原版工具后手动加入'), '缺手动加入提示');
    assert.ok(!OLD.test(html), '仍含旧启动器列举');
});

console.log('\n[4] 文档口径');

check('docs/net/LAN_TERRACOTTA.md 与 docs/COMMANDS.md 含统一表述', () => {
    for (const f of ['docs/net/LAN_TERRACOTTA.md', 'docs/COMMANDS.md']) {
        const md = read(f);
        assert.ok(md.includes(LINE1), `${f} 缺第一句`);
        assert.ok(md.includes('不同启动器对协议的实现可能略有差异'), `${f} 缺第二句前半`);
        assert.ok(md.includes('https://gitee.com/burningtnt/Terracotta/releases'), `${f} 缺链接`);
        assert.ok(!OLD.test(md), `${f} 仍含旧启动器列举`);
    }
});

console.log(`\n结果: ${passed} 通过, ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
