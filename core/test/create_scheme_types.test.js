#!/usr/bin/env node
/**
 * 创建方案类型清单一致性回归
 * ---------------------------------------------------------------
 * 权威源是 core/src/installer.js 的 SERVER_SOURCES：
 *   - kind === 'unsupported'（spigot / bukkit）官方无预编译 jar，装不上核心；
 *   - 其余 10 种为可安装类型。
 * 创建方案清单 = 可安装清单 + 用户明确保留的 arclight（installer 暂无其安装源，
 * 但用户要求保留在创建入口，选中后需自备核心）= 11 种。
 * 三处「创建方案」入口必须与该清单完全一致，不得出现装不上的类型，
 * 也不得遗漏 installer 已支持的类型：
 *   1. TUI 菜单  interactive.js 的 sTypes
 *   2. CLI 命令  cli.js  scheme create -t 帮助枚举
 *   3. Web 页面  web/scheme.html 的 new-type 下拉（other 为自定义逃生舱，单列不计入）
 *
 * 运行：cd core && node test/create_scheme_types.test.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '../..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const installerSrc = read('core/src/installer.js');
const interactiveSrc = read('core/src/interactive.js');
const cliSrc = read('core/src/cli.js');
const schemeHtml = read('web/scheme.html');
const themeHtml = read('themes/default/scheme.html');

let passed = 0, failed = 0;
function check(name, fn) {
    try { fn(); console.log('  ✅ ' + name); passed++; }
    catch (e) { console.error('  ❌ ' + name + ' — ' + e.message); failed++; }
}

console.log('\n=== 一、installer 权威清单 ===\n');

// 从 SERVER_SOURCES 提取每个条目的 type 与 kind：形如 "type: 'paper', kind: 'papermc',"
// kind 允许连字符（leaves 的 kind 是 github-release）。
const entries = [];
const entryRe = /\btype: '(\w+)', kind: '([\w-]+)'/g;
let m;
while ((m = entryRe.exec(installerSrc))) entries.push({ type: m[1], kind: m[2] });

const INSTALLABLE = entries.filter(e => e.kind !== 'unsupported').map(e => e.type);
const UNSUPPORTED = entries.filter(e => e.kind === 'unsupported').map(e => e.type);
// 创建方案期望清单：可安装清单，在 catserver 后插入用户明确保留的 arclight。
const CREATE_TYPES = INSTALLABLE.slice();
CREATE_TYPES.splice(CREATE_TYPES.indexOf('catserver') + 1, 0, 'arclight');

check('解析到 12 个 SERVER_SOURCES 条目', () => {
    assert.strictEqual(entries.length, 12, '实际 ' + entries.length + ' 个');
});
check('权威可安装清单为 10 种', () => {
    assert.strictEqual(INSTALLABLE.length, 10, '实际: ' + INSTALLABLE.join(','));
});
check('unsupported 恰为 spigot / bukkit', () => {
    assert.deepStrictEqual(UNSUPPORTED.slice().sort(), ['bukkit', 'spigot']);
});
check('arclight 不在 SERVER_SOURCES（用户明确保留，需自备核心）', () => {
    assert.ok(!entries.some(e => e.type === 'arclight'), 'arclight 竟有安装源');
});
check('创建方案期望清单为 11 种（含 arclight）', () => {
    assert.strictEqual(CREATE_TYPES.length, 11, '实际: ' + CREATE_TYPES.join(','));
    assert.ok(CREATE_TYPES.includes('arclight'));
});

console.log('\n=== 二、三处入口与创建方案清单一致 ===\n');

// TUI sTypes
const tuiMatch = interactiveSrc.match(/const sTypes = \[([^\]]+)\]/);
const TUI_TYPES = tuiMatch ? (tuiMatch[1].match(/'[^']+'/g) || []).map(s => s.slice(1, -1)) : [];
check('TUI sTypes = 创建方案清单（顺序一致）', () => {
    assert.deepStrictEqual(TUI_TYPES, CREATE_TYPES, 'TUI: ' + TUI_TYPES.join(','));
});

// CLI scheme create -t 帮助枚举
const cliMatch = cliSrc.match(/核心类型 \(([^)]+)\)，模组加载器随类型自动确定/);
const CLI_TYPES = cliMatch ? cliMatch[1].split('/') : [];
check('CLI scheme create -t 帮助 = 创建方案清单（顺序一致）', () => {
    assert.deepStrictEqual(CLI_TYPES, CREATE_TYPES, 'CLI: ' + CLI_TYPES.join(','));
});

// Web new-type 下拉（排除 other）
function parseNewTypeOptions(html) {
    const block = html.match(/<select id="new-type">([\s\S]*?)<\/select>/);
    if (!block) return [];
    const vals = [];
    const re = /<option value="([^"]+)"/g;
    let mm;
    while ((mm = re.exec(block[1]))) if (mm[1] !== 'other') vals.push(mm[1]);
    return vals;
}
const WEB_TYPES = parseNewTypeOptions(schemeHtml);
check('Web new-type 下拉 = 创建方案清单（顺序一致，other 除外）', () => {
    assert.deepStrictEqual(WEB_TYPES, CREATE_TYPES, 'Web: ' + WEB_TYPES.join(','));
});

console.log('\n=== 三、装不上的类型不得出现 / 保留项必须在 ===\n');

const BAD = ['spigot', 'bukkit'];
for (const bad of BAD) {
    check(`${bad} 不在 TUI / CLI / Web 三处创建清单`, () => {
        assert.ok(!TUI_TYPES.includes(bad), 'TUI 仍含 ' + bad);
        assert.ok(!CLI_TYPES.includes(bad), 'CLI 仍含 ' + bad);
        assert.ok(!WEB_TYPES.includes(bad), 'Web 仍含 ' + bad);
    });
}
check('arclight 在三处创建清单均保留', () => {
    assert.ok(TUI_TYPES.includes('arclight'), 'TUI 缺 arclight');
    assert.ok(CLI_TYPES.includes('arclight'), 'CLI 缺 arclight');
    assert.ok(WEB_TYPES.includes('arclight'), 'Web 缺 arclight');
});

console.log('\n=== 四、Web 双副本一致 ===\n');

check('web/scheme.html 与 themes/default/scheme.html 逐字节一致', () => {
    assert.strictEqual(schemeHtml, themeHtml, '双副本不一致');
});
check('Web 保留 other 自定义逃生舱', () => {
    assert.ok(/<option value="other">/.test(schemeHtml), 'other 被删');
});

console.log(`\n${failed === 0 ? '✅ 全部通过' : '❌ 存在失败'}：${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
