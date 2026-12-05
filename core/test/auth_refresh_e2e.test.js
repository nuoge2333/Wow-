/**
 * /api/auth/refresh 静默刷新运行时 E2E（V3.9.1）
 *   启动真实 Web 服务，强制 require_login=true，验证：
 *     - 无 token 调 refresh → 401（不放 publicPaths，无有效 token 无法续期）
 *     - 伪造 token → 401
 *     - 有效 token 调 refresh → 200 + 新 token，新 token 有效期 7 天（exp-iat=604800）
 *     - 新 token 仍可用于 /api/auth/verify
 *     - 免登录模式下 refresh 也返回 token（无副作用）
 *
 * 运行：cd core && node test/auth_refresh_e2e.test.js
 */
'use strict';

const path = require('path');
const assert = require('assert');
const jwt = require('jsonwebtoken');

const SECRET = 'auth-refresh-e2e-secret';
process.env.WOW_WEB_AUTH_TOKEN = SECRET;

const PORT = 18107;
const BASE = `http://127.0.0.1:${PORT}`;
const SRC = path.join(__dirname, '..', 'src');

let passed = 0, failed = 0;
function check(title, fn) {
    try { fn(); console.log(`  ✅ ${title}`); passed++; }
    catch (e) { console.log(`  ❌ ${title}\n     ${e.message}`); failed++; }
}
async function req(url, opts = {}) {
    const r = await fetch(BASE + url, opts);
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { /* 非 JSON */ }
    return { status: r.status, data, text };
}

const webService = require(path.join(SRC, 'web_service.js'));
const config = require(path.join(SRC, 'config.js'));

(async () => {
    console.log('\n═══ /api/auth/refresh 运行时 E2E ═══\n');

    // 打桩：强制登录 + 指定 session_timeout
    const orig = config.getConfig;
    let requireLogin = true;
    config.getConfig = function (key, def) {
        if (key === 'web.require_login') return requireLogin;
        if (key === 'web.host') return '127.0.0.1';
        if (key === 'web.session_timeout') return 604800;
        if (key === 'web.auth_token') return SECRET;
        return orig.call(this, key, def);
    };

    await webService.startWeb({ port: PORT, host: '127.0.0.1' });
    await new Promise(r => setTimeout(r, 600));

    try {
        // 1. 无 token → 401
        let r = await req('/api/auth/refresh', { method: 'POST' });
        check('无 token 调 refresh → 401（未绕过鉴权）', () => {
            assert.strictEqual(r.status, 401, `实际 ${r.status}`);
        });

        // 2. 伪造 token → 401
        r = await req('/api/auth/refresh', {
            method: 'POST',
            headers: { 'Authorization': 'Bearer ' + jwt.sign({ email: 'x' }, 'wrong-secret') }
        });
        check('伪造 token 调 refresh → 401', () => {
            assert.strictEqual(r.status, 401, `实际 ${r.status}`);
        });

        // 3. 有效 token → 200 + 新 token
        const valid = jwt.sign({ email: 'admin@local', iat: Math.floor(Date.now() / 1000) }, SECRET, { expiresIn: 604800 });
        r = await req('/api/auth/refresh', {
            method: 'POST',
            headers: { 'Authorization': 'Bearer ' + valid }
        });
        check('有效 token 调 refresh → 200 + success', () => {
            assert.strictEqual(r.status, 200, `实际 ${r.status}`);
            assert.strictEqual(r.data.success, true);
            assert.ok(r.data.token, '未返回新 token');
        });

        // 4. 新 token 有效期 7 天
        let decoded = null;
        check('新 token 有效期 exp-iat = 604800（7 天）', () => {
            decoded = jwt.verify(r.data.token, SECRET);
            assert.strictEqual(decoded.exp - decoded.iat, 604800, `实际 ${decoded.exp - decoded.iat}`);
        });

        // 5. 新 token 可用于 verify
        const rv = await req('/api/auth/verify', {
            headers: { 'Authorization': 'Bearer ' + r.data.token }
        });
        check('新 token 通过 /api/auth/verify', () => {
            assert.strictEqual(rv.data.valid, true);
        });

        // 6. 免登录模式：refresh 仍返回 token
        requireLogin = false;
        r = await req('/api/auth/refresh', { method: 'POST' });
        check('免登录模式下 refresh 仍返回 token（无副作用）', () => {
            assert.strictEqual(r.status, 200, `实际 ${r.status}`);
            assert.ok(r.data.token);
        });
    } finally {
        config.getConfig = orig;
        await webService.stopWeb();
    }

    console.log(`\n结果：✅ ${passed} 通过，❌ ${failed} 失败\n`);
    process.exit(failed ? 1 : 0);
})().catch(e => {
    console.error('E2E 异常:', e);
    process.exit(1);
});
