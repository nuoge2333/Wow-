/**
 * Modrinth 镜像加速回归（V3.9.1）
 *   1. modrinth_proxy 模块：默认空不改变任何 URL；配镜像后 API/CDN 域名改写、第三方不碰；
 *      WOW_MODRINTH_BASE / WOW_MODRINTH_PROXY 优先级；/v2 不重复追加。
 *   2. 接线：sync_modrinth.js 用 apiBase() 与 rewriteUrl()；mod_search.js 全部 API 拼接与 CDN 直链走代理。
 *   3. 配置：config.js 有 download.modrinth_proxy 默认空；schema 有配置项与指定提示语；文档已记。
 *
 * 运行：cd core && node test/modrinth_proxy.test.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..', '..');
const SRC = path.join(ROOT, 'core', 'src');
const DOC = path.join(ROOT, 'docs');

let passed = 0, failed = 0;
function check(name, fn) {
    try { fn(); passed++; console.log(`  ✅ ${name}`); }
    catch (e) { failed++; console.log(`  ❌ ${name}\n     ${e.message}`); }
}
async function checkAsync(name, fn) {
    try { await fn(); passed++; console.log(`  ✅ ${name}`); }
    catch (e) { failed++; console.log(`  ❌ ${name}\n     ${e.message}`); }
}
function read(p) { return fs.readFileSync(p, 'utf8'); }

console.log('\n=== Modrinth 镜像加速回归 ===\n');

// 用隔离配置，避免污染用户 wow.yaml
const os = require('os');
const WORK = path.join(os.tmpdir(), 'modrinth_proxy_test');
fs.mkdirSync(WORK, { recursive: true });
process.env.WOW_CONFIG_FILE = path.join(WORK, 'wow.yaml');
const config = require('../src/config');
const mp = require('../src/modrinth_proxy');

// 清环境变量 + 重置持久化配置，保证测试基线干净（上一次运行写过的镜像值不残留）
delete process.env.WOW_MODRINTH_PROXY;
delete process.env.WOW_MODRINTH_BASE;
config.setConfig('download.modrinth_proxy', '');

check('默认（无配置）apiBase 为官方地址', () => {
    assert.strictEqual(mp.apiBase(), 'https://api.modrinth.com/v2');
});

check('默认（无配置）rewriteUrl 原样返回', () => {
    const u = 'https://cdn.modrinth.com/data/abc/mod.jar';
    assert.strictEqual(mp.rewriteUrl(u), u);
});

check('配置镜像根：apiBase 自动追加 /v2', async () => {
    config.setConfig('download.modrinth_proxy', 'https://mod.mcimirror.top');
    assert.strictEqual(mp.apiBase(), 'https://mod.mcimirror.top/v2');
});

check('配置镜像根：API URL 正确改写（保留 /v2 之后路径）', () => {
    assert.strictEqual(
        mp.rewriteUrl('https://api.modrinth.com/v2/search'),
        'https://mod.mcimirror.top/v2/search'
    );
});

check('配置镜像根：CDN URL 正确改写（保留 /data 路径）', () => {
    assert.strictEqual(
        mp.rewriteUrl('https://cdn.modrinth.com/data/abc/mod.jar'),
        'https://mod.mcimirror.top/data/abc/mod.jar'
    );
});

check('配置镜像根：第三方域名不改写', () => {
    const u = 'https://mediafilez.forgecdn.net/other.jar';
    assert.strictEqual(mp.rewriteUrl(u), u);
});

check('镜像根已含 /v2 时不重复追加', () => {
    config.setConfig('download.modrinth_proxy', 'https://mirror.example.com/v2');
    assert.strictEqual(mp.apiBase(), 'https://mirror.example.com/v2');
});

check('环境变量 WOW_MODRINTH_PROXY 优先级高于配置', () => {
    config.setConfig('download.modrinth_proxy', 'https://config.example.com');
    process.env.WOW_MODRINTH_PROXY = 'https://env.example.com';
    assert.strictEqual(mp.apiBase(), 'https://env.example.com/v2');
    delete process.env.WOW_MODRINTH_PROXY;
});

check('环境变量 WOW_MODRINTH_BASE 优先级最高（历史兼容）', () => {
    config.setConfig('download.modrinth_proxy', 'https://config.example.com');
    process.env.WOW_MODRINTH_BASE = 'https://custom.example.com/api/v2';
    assert.strictEqual(mp.apiBase(), 'https://custom.example.com/api/v2');
    delete process.env.WOW_MODRINTH_BASE;
});

check('尾斜杠被规范化', () => {
    config.setConfig('download.modrinth_proxy', 'https://mod.mcimirror.top///');
    assert.strictEqual(mp.apiBase(), 'https://mod.mcimirror.top/v2');
});

// ---------- 接线 ----------
check('sync_modrinth.js 用 apiBase() 请求 version_files', () => {
    const s = read(path.join(SRC, 'sync_modrinth.js'));
    assert(/\$\{modrinthProxy\.apiBase\(\)\}\/version_files/.test(s), '未用 apiBase 请求');
});

check('sync_modrinth.js 下载直链走 rewriteUrl()', () => {
    const s = read(path.join(SRC, 'sync_modrinth.js'));
    assert(/downloadToTemp\(modrinthProxy\.rewriteUrl\(file\.url\)/.test(s), '下载未走 rewriteUrl');
});

check('mod_search.js 所有 API 拼接走 api()（无残留 ${MODRINTH_API}/）', () => {
    const s = read(path.join(SRC, 'mod_search.js'));
    assert(!/\$\{MODRINTH_API\}\//.test(s), '仍有 ${MODRINTH_API}/ 硬编码拼接');
    const calls = s.match(/\$\{api\(\)\}\//g) || [];
    assert(calls.length >= 9, `期望 >=9 处 api() 拼接，实际 ${calls.length}`);
});

check('mod_search.js 返回给前端的 CDN 直链走 rw()', () => {
    const s = read(path.join(SRC, 'mod_search.js'));
    const rwCalls = s.match(/rw\(/g) || [];
    assert(rwCalls.length >= 9, `期望 >=9 处 rw() 包裹，实际 ${rwCalls.length}`);
    assert(/download_url: file \? rw\(/.test(s), 'download_url 未包裹');
});

// ---------- 配置与文档 ----------
check('config.js 有 download.modrinth_proxy 默认空', () => {
    const s = read(path.join(SRC, 'config.js'));
    assert(/modrinth_proxy:\s*''/.test(s), 'config.js 缺 modrinth_proxy 空默认值');
});

check('config_schema.js 有配置项与指定提示语', () => {
    const s = read(path.join(SRC, 'config_schema.js'));
    assert(/key: 'download\.modrinth_proxy'/.test(s), 'schema 缺配置项');
    assert(/由于 Modrinth 官方限制国内 IP 速度/.test(s), 'schema 缺指定提示语');
});

check('CONFIG.md 记录 modrinth_proxy 字段与用法', () => {
    const s = read(path.join(DOC, 'CONFIG.md'));
    assert(/modrinth_proxy/.test(s), 'CONFIG.md 未记录');
    assert(/mcimirror/.test(s), 'CONFIG.md 未给镜像示例');
});

console.log(`\n结果：✅ ${passed} 通过，❌ ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
