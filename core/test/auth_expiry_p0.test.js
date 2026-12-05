/**
 * P0 鉴权过期修复回归（V3.9.1）
 *   1. web.session_timeout 默认 604800（7 天）——代码两处签发点 + config 默认值 + schema/doc
 *   2. 新增 /api/auth/refresh 静默刷新端点（需有效 token，不放 publicPaths）
 *   3. 「记住我」：auth_guard.js 提供 wowToken.save(token, remember)，勾选落 localStorage
 *   4. 活跃保活：页面可见 + 近期有操作时调 refresh，且只在顶层窗口安装（避免 iframe 并发）
 *   5. 服务器启停绝不清除 Web token：静态守卫 server.js / shutdown.js 不含 wow_token 清除
 *   6. web/ 与 themes/default/ 双副本逐字节一致
 *
 * 运行：cd core && node test/auth_expiry_p0.test.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..', '..');
const WEB = path.join(ROOT, 'web');
const THEME = path.join(ROOT, 'themes', 'default');
const SRC = path.join(ROOT, 'core', 'src');
const DOC = path.join(ROOT, 'docs');

let passed = 0, failed = 0;
function check(name, fn) {
    try { fn(); passed++; console.log(`  ✅ ${name}`); }
    catch (e) { failed++; console.log(`  ❌ ${name}\n     ${e.message}`); }
}
function read(p) { return fs.readFileSync(p, 'utf8'); }

console.log('\n=== P0 鉴权过期修复回归 ===\n');

// ---------- 1. session_timeout 默认 7 天 ----------
check('config.js 默认 session_timeout 为 604800', () => {
    const s = read(path.join(SRC, 'config.js'));
    assert(/session_timeout:\s*604800/.test(s), 'config.js 缺少 session_timeout: 604800 默认值');
});

check('web_service.js 两处签发 token 均用 604800 默认值', () => {
    const s = read(path.join(SRC, 'web_service.js'));
    const matches = s.match(/getConfig\('web\.session_timeout',\s*604800\)/g) || [];
    assert(matches.length >= 2, `期望 >=2 处 604800 默认值，实际 ${matches.length}`);
    assert(!/getConfig\('web\.session_timeout',\s*86400\)/.test(s), '仍有 86400 旧默认值');
});

check('config_schema.js 描述已更新为 7 天 + 活跃保活', () => {
    const s = read(path.join(SRC, 'config_schema.js'));
    assert(/604800/.test(s), 'schema 缺少 604800');
    assert(/活跃保活|静默续期/.test(s), 'schema 未提及活跃保活');
});

check('文档默认值为 604800（无残留 86400 session_timeout）', () => {
    const c = read(path.join(DOC, 'CONFIG.md'));
    const w = read(path.join(DOC, 'net', 'WEB_PANEL.md'));
    assert(/session_timeout[\s\S]{0,120}604800/.test(c), 'CONFIG.md session_timeout 非 604800');
    assert(/session_timeout[\s\S]{0,120}604800/.test(w), 'WEB_PANEL.md session_timeout 非 604800');
    assert(!/session_timeout[^\n]*86400/.test(c) && !/session_timeout[^\n]*86400/.test(w), '文档残留 86400');
});

// ---------- 2. refresh 端点 ----------
check('web_service.js 定义 POST /api/auth/refresh', () => {
    const s = read(path.join(SRC, 'web_service.js'));
    assert(/app\.post\('\/api\/auth\/refresh'/.test(s), '缺少 refresh 端点');
});

check('/api/auth/refresh 不在 publicPaths 白名单（需有效 token）', () => {
    const s = read(path.join(SRC, 'web_service.js'));
    const block = s.slice(s.indexOf('const publicPaths'), s.indexOf('];', s.indexOf('const publicPaths')));
    assert(!/auth\/refresh/.test(block), 'refresh 不应列在 publicPaths');
});

check('refresh 端点复用 session_timeout 默认值并签发新 token', () => {
    const s = read(path.join(SRC, 'web_service.js'));
    const i = s.indexOf("app.post('/api/auth/refresh'");
    const seg = s.slice(i, i + 900);
    assert(/getConfig\('web\.session_timeout',\s*604800\)/.test(seg), 'refresh 未用 604800');
    assert(/jwt\.sign/.test(seg), 'refresh 未签发新 token');
});

// ---------- 3. 记住我 + 活跃保活 ----------
check('auth_guard.js 提供 wowToken.save(token, remember) 与 localStorage 持久化', () => {
    const s = read(path.join(WEB, 'js', 'auth_guard.js'));
    assert(/save\(token,\s*remember\)/.test(s), '缺 save(token, remember)');
    assert(/localStorage\.setItem\(this\.KEY, token\)/.test(s), '记住我未写 localStorage');
});

check('auth_guard.js 的 wowToken.get() 优先 session、回退 localStorage', () => {
    const s = read(path.join(WEB, 'js', 'auth_guard.js'));
    const seg = s.slice(s.indexOf('get()'), s.indexOf('save(token'));
    assert(/sessionStorage\.getItem/.test(seg) && /localStorage\.getItem/.test(seg), 'get() 未双读');
});

check('auth_guard.js 有会话回填（旧页面直接读 sessionStorage 也能用记住我）', () => {
    const s = read(path.join(WEB, 'js', 'auth_guard.js'));
    assert(/backfillSession/.test(s), '缺 backfillSession');
});

check('活跃保活：仅在顶层窗口安装，避免 iframe 并发刷新', () => {
    const s = read(path.join(WEB, 'js', 'auth_guard.js'));
    assert(/window\.top\s*!==\s*window/.test(s), '未限制顶层窗口');
    assert(/installKeepAlive/.test(s), '缺 installKeepAlive');
});

check('活跃保活：调用 /api/auth/refresh 且判断活跃窗口', () => {
    const s = read(path.join(WEB, 'js', 'auth_guard.js'));
    assert(/\/api\/auth\/refresh/.test(s), '未调 refresh');
    assert(/ACTIVE_WINDOW_MS/.test(s) && /lastActive/.test(s), '未判断活跃窗口');
});

check('login.html 有「记住我」复选框并用 wowToken.save 保存', () => {
    const s = read(path.join(WEB, 'login.html'));
    assert(/id="remember-me"/.test(s), '缺记住我复选框');
    assert(/wowToken\.save\(data\.token, rememberEl\.checked\)/.test(s), '登录未用 remember 保存');
});

check('退出登录同时清除 session 与 localStorage token', () => {
    const s = read(path.join(WEB, 'left.html'));
    const seg = s.slice(s.indexOf('logout-btn'));
    assert(/sessionStorage\.removeItem\('wow_token'\)/.test(seg), '未清 session token');
    assert(/localStorage\.removeItem\('wow_token'\)/.test(seg), '未清 localStorage token');
});

// ---------- 4. 服务器启停不误清 token（静态守卫） ----------
check('server.js / shutdown.js / cli.js 启停链路不含 wow_token 清除', () => {
    for (const f of ['server.js', 'shutdown.js', 'cli.js']) {
        const s = read(path.join(SRC, f));
        assert(!/removeItem\(['"]wow_token/.test(s), `${f} 竟含 wow_token 清除`);
    }
});

check('JWT 密钥来自持久化的 web.auth_token（启停不重置）', () => {
    const s = read(path.join(SRC, 'web_service.js'));
    const seg = s.slice(s.indexOf('function getJwtSecret'), s.indexOf('function getJwtSecret') + 500);
    assert(/getConfig\('web\.auth_token'\)/.test(seg), 'getJwtSecret 未读持久化配置');
});

// ---------- 5. 双副本一致 ----------
check('鉴权相关 web/ 与 themes/default/ 逐字节一致', () => {
    for (const f of ['js/auth_guard.js', 'login.html', 'set.html', 'left.html']) {
        assert.strictEqual(
            read(path.join(WEB, f)), read(path.join(THEME, f)),
            `双副本不一致: ${f}`
        );
    }
});

console.log(`\n结果：✅ ${passed} 通过，❌ ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
