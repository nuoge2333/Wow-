/**
 * 混合服（Mohist / CatServer）兼容识别回归
 * ---------------------------------------------------------------
 * 现象：模组下载页与插件下载页在「自动选择合适实例安装」时无法识别混合服——
 *   混合端本应同时跑 Forge 模组与 Bukkit 插件（mods/ 与 plugins/ 均有效），
 *   但旧 isSchemeCompatible 的模组白名单不含 mohist/catserver，导致：
 *     - 模组页：混合服 mods=false（错误），用户无法直装模组到混合服
 *     - 前端目录提示用方案 type 判断，命中 plugins 端正则，模组页误提示装进 plugins/
 *
 * 钉死：
 *   1. pool_installer.isSchemeCompatible：混合端对 mods/plugins 都返回 true；
 *   2. 纯模组端(forge/fabric/neoforge/quilt)只兼容 mods；
 *   3. 纯插件端(paper/purpur/spigot/bukkit/leaves)只兼容 plugins；
 *   4. vanilla 两端都不兼容；
 *   5. 前端目录提示按当前资源类别(pendingInstall.kind)判断，而非方案 type；
 *   6. web/down.html 与 themes/default/down.html 双副本逐字节一致。
 *
 * 运行：cd core && node test/hybrid_compatibility.test.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..', '..');
const SRC = path.join(__dirname, '..', 'src');
const WEB = path.join(ROOT, 'web', 'down.html');
const THEME = path.join(ROOT, 'themes', 'default', 'down.html');
const PI = require(path.join(SRC, 'pool_installer'));

let passed = 0, failed = 0;
function check(title, fn) {
    try { fn(); console.log(`  ✅ ${title}`); passed++; }
    catch (e) { console.log(`  ❌ ${title}\n     ${e.message}`); failed++; }
}

console.log('\n=== 后端：混合服双端兼容 ===\n');

check('Mohist 同时兼容 mods 与 plugins', () => {
    for (const meta of [{ loader: 'mohist', type: 'mohist' }, { type: 'mohist' }, { loader: 'mohist' }]) {
        assert.strictEqual(PI.isSchemeCompatible(meta, 'mods'), true, 'mohist mods');
        assert.strictEqual(PI.isSchemeCompatible(meta, 'plugins'), true, 'mohist plugins');
    }
});

check('CatServer 同时兼容 mods 与 plugins', () => {
    for (const meta of [{ loader: 'catserver', type: 'catserver' }, { type: 'catserver' }, { loader: 'catserver' }]) {
        assert.strictEqual(PI.isSchemeCompatible(meta, 'mods'), true, 'catserver mods');
        assert.strictEqual(PI.isSchemeCompatible(meta, 'plugins'), true, 'catserver plugins');
    }
});

check('混合端大小写不敏感（MOHIST / CatServer）', () => {
    assert.strictEqual(PI.isSchemeCompatible({ loader: 'MOHIST', type: 'MOHIST' }, 'mods'), true);
    assert.strictEqual(PI.isSchemeCompatible({ type: 'CatServer' }, 'plugins'), true);
});

check('纯模组端只兼容 mods', () => {
    for (const l of ['forge', 'fabric', 'neoforge', 'quilt']) {
        assert.strictEqual(PI.isSchemeCompatible({ loader: l, type: 'vanilla' }, 'mods'), true, l + ' mods');
        assert.strictEqual(PI.isSchemeCompatible({ loader: l, type: 'vanilla' }, 'plugins'), false, l + ' plugins');
    }
});

check('纯插件端只兼容 plugins', () => {
    for (const t of ['paper', 'purpur', 'spigot', 'bukkit', 'leaves']) {
        assert.strictEqual(PI.isSchemeCompatible({ loader: t, type: t }, 'plugins'), true, t + ' plugins');
        assert.strictEqual(PI.isSchemeCompatible({ loader: t, type: t }, 'mods'), false, t + ' mods');
    }
});

check('vanilla 两端都不兼容', () => {
    assert.strictEqual(PI.isSchemeCompatible({ loader: 'vanilla', type: 'vanilla' }, 'mods'), false);
    assert.strictEqual(PI.isSchemeCompatible({ loader: 'vanilla', type: 'vanilla' }, 'plugins'), false);
});

check('空 meta 安全返回 false', () => {
    assert.strictEqual(PI.isSchemeCompatible(null, 'mods'), false);
    assert.strictEqual(PI.isSchemeCompatible({}, 'plugins'), false);
});

console.log('\n=== 前端：目录提示按资源类别判断 ===\n');

const html = fs.readFileSync(WEB, 'utf8');

check('renderInstallSchemes 用 pendingInstall.kind 判断目标目录', () => {
    const m = html.match(/function renderInstallSchemes\(\)[\s\S]{0,1400}?\n            \}/);
    assert.ok(m, '未找到 renderInstallSchemes 函数体');
    assert.ok(/const targetDir = \(pendingInstall && pendingInstall\.kind === 'plugins'\) \? 'plugins' : 'mods'/.test(m[0]),
        '目标目录未按 pendingInstall.kind 判断');
    assert.ok(/\$\{targetDir\} 目录/.test(m[0]), '提示文案未使用 targetDir');
});

check('旧的错误判断（按 sorted[0].type 匹配 plugins 正则）已移除', () => {
    assert.ok(!/sorted\[0\]\.type[\s\S]{0,120}?mohist\|catserver\|leaves/.test(html),
        '仍残留按方案 type 判断目录的旧逻辑');
});

check('安装目录实际按 category 决定（后端 installToSchemes）', () => {
    const src = fs.readFileSync(path.join(SRC, 'pool_installer.js'), 'utf8');
    const m = src.match(/function installToSchemes[\s\S]{0,4000}?\n\}/);
    assert.ok(m, '未找到 installToSchemes');
    assert.ok(/path\.join\(sm\._getSchemePath\(scheme\), cat\)/.test(m[0]),
        '安装目录未按 category 决定');
});

console.log('\n=== 双副本一致性 ===\n');

check('web/down.html 与 themes/default/down.html 逐字节一致', () => {
    const theme = fs.readFileSync(THEME, 'utf8');
    assert.strictEqual(html, theme, '双副本不一致');
});

console.log(`\n结果: ${passed} 通过, ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
