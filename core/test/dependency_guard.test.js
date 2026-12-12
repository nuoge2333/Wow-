/**
 * 依赖缺失检测回归（P0 紧急修复）
 *   1. package.json 显式声明 form-data 与 open（open 用 8.x CommonJS 兼容版）；
 *   2. dependency_guard 仅用内置模块，listDeclared 能读出全部依赖；
 *   3. findMissing 正确区分必需（缺失致命）与可选 open（缺失只警告）；
 *   4. formatMessage 给出「cd core && npm install」人话提示；
 *   5. assert 对必需缺失走 exit(1)、对可选缺失不阻断（noExit 测试）；
 *   6. cli.js 主入口在所有第三方 require 之前调用检测。
 *
 * 运行：cd core && node test/dependency_guard.test.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const dg = require('../src/dependency_guard');

let passed = 0, failed = 0;
function check(title, fn) {
    try { fn(); console.log(`  ✅ ${title}`); passed++; }
    catch (e) { console.log(`  ❌ ${title}\n     ${e.message}`); failed++; }
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

console.log('\n— 1. package.json 依赖声明 —');
check('form-data 已显式声明', () => {
    assert.ok(pkg.dependencies['form-data'], 'form-data 未声明');
});
check('open 已显式声明且为 8.x（CommonJS require 兼容）', () => {
    assert.ok(pkg.dependencies.open, 'open 未声明');
    assert.ok(/^\^8\./.test(pkg.dependencies.open) || /^8\./.test(pkg.dependencies.open),
        `open 版本非 8.x: ${pkg.dependencies.open}`);
});
check('sync_client.js 直接 require(form-data)', () => {
    const s = fs.readFileSync(path.join(SRC, 'sync_client.js'), 'utf8');
    assert.ok(/require\('form-data'\)/.test(s));
});
check('web_service.js 直接 require(open)', () => {
    const w = fs.readFileSync(path.join(SRC, 'web_service.js'), 'utf8');
    assert.ok(/require\('open'\)/.test(w));
});
check('当前环境 form-data / open 均可 require.resolve', () => {
    assert.strictEqual(dg.resolveOk('form-data'), true, 'form-data 未安装');
    assert.strictEqual(dg.resolveOk('open'), true, 'open 未安装');
});

console.log('\n— 2. dependency_guard 逻辑 —');
check('listDeclared 读出全部依赖（含 form-data/open）', () => {
    const list = dg.listDeclared();
    assert.ok(list.includes('form-data'), '缺 form-data');
    assert.ok(list.includes('open'), '缺 open');
    assert.strictEqual(list.length, Object.keys(pkg.dependencies).length);
});
check('findMissing：全齐全时 required/optional 均为空', () => {
    const m = dg.findMissing();
    assert.deepStrictEqual(m.required, []);
    assert.deepStrictEqual(m.optional, []);
});
check('findMissing：注入缺失解析器，必需缺失进 required、open 进 optional', () => {
    const m = dg.findMissing(['open'], (n) => n !== 'commander' && n !== 'open');
    assert.ok(m.required.includes('commander'), 'commander 应判为必需缺失');
    assert.ok(m.optional.includes('open'), 'open 应判为可选缺失');
    assert.ok(!m.required.includes('open'), 'open 不应进必需缺失');
});
check('formatMessage 含人话提示 cd core && npm install', () => {
    const msg = dg.formatMessage({ required: ['commander'], optional: ['open'] });
    assert.ok(/cd core && npm install/.test(msg), '缺少安装命令提示');
    assert.ok(/无法启动/.test(msg), '缺少致命提示');
    assert.ok(/可选依赖/.test(msg), '缺少可选依赖说明');
});

console.log('\n— 3. assert 行为 —');
check('assert：仅可选缺失时不 exit，ok=true 但给出警告', () => {
    let out = '';
    const r = dg.assert({
        resolver: (n) => n !== 'open',
        noExit: true,
        write: (m) => { out = m; }
    });
    assert.strictEqual(r.ok, true, '仅可选缺失不应致命');
    assert.ok(/可选依赖/.test(out), '应有可选依赖警告');
    assert.ok(!/无法启动/.test(out), '不应报致命错误');
});
check('assert：必需缺失时 ok=false（noExit 下不真退出）', () => {
    let out = '';
    const r = dg.assert({
        resolver: (n) => n !== 'commander',
        noExit: true,
        write: (m) => { out = m; }
    });
    assert.strictEqual(r.ok, false, '必需缺失应致命');
    assert.ok(r.missing.required.includes('commander'));
    assert.ok(/cd core && npm install/.test(out));
});
check('assert：全齐全时不输出、ok=true', () => {
    let out = null;
    const r = dg.assert({ resolver: () => true, noExit: true, write: (m) => { out = m; } });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(out, null, '不该有任何输出');
});

console.log('\n— 4. 主入口接线 —');
const cliSrc = fs.readFileSync(path.join(SRC, 'cli.js'), 'utf8');
check('cli.js 顶部调用 dependency_guard.assert()', () => {
    assert.ok(/require\('\.\/dependency_guard'\)\.assert\(\)/.test(cliSrc), '未调用依赖检测');
});
check('检测调用位于 require(commander) 之前', () => {
    const guardPos = cliSrc.indexOf("require('./dependency_guard').assert()");
    const cmdPos = cliSrc.indexOf("require('commander')");
    assert.ok(guardPos > 0 && guardPos < cmdPos, '检测必须在 commander 之前');
});
check('dependency_guard.js 只用 Node 内置模块（fs/path）', () => {
    const g = fs.readFileSync(path.join(SRC, 'dependency_guard.js'), 'utf8');
    assert.ok(/require\('fs'\)/.test(g) && /require\('path'\)/.test(g));
    assert.ok(!/require\('commander'\)|require\('express'\)/.test(g), '不应引入第三方模块');
});

console.log(`\n结果：通过 ${passed}，失败 ${failed}`);
process.exit(failed === 0 ? 0 : 1);
