/**
 * server start 不再踢掉 Web 登录 E2E（2026-12-15）
 * ---------------------------------------------------------------
 * 真实起 Web 服务 + 固定 JWT 密钥，模拟「已登录用户点启动服务器」：
 *   1. 登录拿 token（用 wow.yaml 里持久化的 auth_token 签发）
 *   2. token 通过 /api/auth/verify
 *   3. 触发 /api/exec 执行一条命令（走 execCommand → spawn cli.js，
 *      与 server start 完全同一条进程链），并确保内部子进程不轮换密钥
 *   4. 再次用同一个 token 调 /api/auth/verify → 仍 200（不再被踢登录）
 *
 * 修复前：execCommand spawn 的 cli.js 启动即轮换 auth_token，常驻 Web 服务
 *         下次校验用新密钥，旧 token 立即 401 → 前端跳登录页。
 * 修复后：内部 spawn 带 WOW_INTERNAL_SPAWN=1，跳过轮换，token 持续有效。
 *
 * 说明：不真的启 Java（那会拉起 Minecraft），用 `config get language` 作为
 *       exec 命令——它同样经过 execCommand 的 spawn 链，足以验证根因。
 *
 * 运行：cd core && node test/server_start_no_logout_e2e.test.js
 */
'use strict';

const fs = require('fs-extra');
const path = require('path');
const assert = require('assert');
const jwt = require('jsonwebtoken');

const SRC = path.join(__dirname, '..', 'src');
const ROOT = path.join(__dirname, '..', '..');
const CLI = path.join(SRC, 'cli.js');
const PORT = 18119;
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0, failed = 0;
function check(title, fn) {
    try { fn(); console.log(`  ✅ ${title}`); passed++; }
    catch (e) { console.error(`  ❌ ${title}\n     ${e.message}`); failed++; }
}
async function req(url, opts = {}) {
    const r = await fetch(BASE + url, opts);
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { /* 非 JSON */ }
    return { status: r.status, data, text };
}

(async () => {
    console.log('\n═══ server start 不掉登录 E2E ═══\n');

    // 隔离配置：临时 wow.yaml，auth_token 用固定值；强制 require_login=true
    const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'wow-no-logout-'));
    const cfg = path.join(tmp, 'wow.yaml');
    const SECRET = 'no-logout-e2e-secret-20261215';
    fs.writeFileSync(cfg,
        `web:\n  theme: default\n  auth_token: ${SECRET}\n  require_login: true\n  port: ${PORT}\n  host: 127.0.0.1\n  session_timeout: 604800\n`,
        'utf8');
    process.env.WOW_CONFIG_FILE = cfg;
    delete process.env.WOW_WEB_AUTH_TOKEN; // 让 getJwtSecret 读 wow.yaml 的 auth_token

    // 打桩 host/port（startWeb 参数已有的话以参数为准，这里保险）
    const webService = require(path.join(SRC, 'web_service.js'));

    const token = jwt.sign({ email: 'user@local' }, SECRET, { expiresIn: 604800 });
    const authHeaders = { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' };

    let server;
    try {
        server = await webService.startWeb({ port: PORT, host: '127.0.0.1' });
        await new Promise(r => setTimeout(r, 600));

        // 1. 登录态 token 有效
        let r = await req('/api/auth/verify', { headers: authHeaders });
        check('登录 token 通过 verify', () => {
            assert.strictEqual(r.status, 200, `verify 状态 ${r.status}: ${r.text}`);
        });

        // 2. 触发 /api/exec（走 execCommand → spawn cli.js），等价于点「启动服务器」
        //    用一个无需 Java、会被策略放行的无害命令；关键是 spawn 链会复现轮换 bug
        r = await req('/api/exec', {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ command: 'config', args: ['get', 'language'] })
        });
        check('/api/exec 子进程执行成功', () => {
            assert.strictEqual(r.status, 200, `exec 状态 ${r.status}: ${r.text}`);
        });

        // 3. wow.yaml 里的 auth_token 未被内部 spawn 轮换
        const after = fs.readFileSync(cfg, 'utf8').match(/^\s+auth_token:\s*(\S+)\s*$/m);
        check('内部 exec 未轮换持久化 auth_token', () => {
            assert.ok(after, '未读到 auth_token');
            assert.strictEqual(after[1], SECRET, `auth_token 被改成 ${after[1]}`);
        });

        // 4. 同一个旧 token 仍可 verify —— 核心：不再掉登录
        r = await req('/api/auth/verify', { headers: authHeaders });
        check('exec 之后旧 token 仍通过 verify（不掉登录）', () => {
            assert.strictEqual(r.status, 200, `verify 状态 ${r.status}: ${r.text}`);
            assert.ok(r.data && r.data.valid === true, `valid=${r.data && r.data.valid}`);
        });

        // 5. 连续多次 exec 后再验一次
        for (let i = 0; i < 3; i++) {
            await req('/api/exec', {
                method: 'POST', headers: authHeaders,
                body: JSON.stringify({ command: 'config', args: ['get', 'language'] })
            });
        }
        r = await req('/api/auth/verify', { headers: authHeaders });
        check('连续多次 exec 后 token 仍有效', () => {
            assert.strictEqual(r.status, 200, `verify 状态 ${r.status}`);
        });
    } finally {
        try { if (server && server.close) await new Promise(res => server.close(res)); } catch (e) {}
        delete process.env.WOW_CONFIG_FILE;
        fs.removeSync(tmp);
    }

    console.log(`\n${failed === 0 ? '✅ 全部通过' : '❌ 存在失败'}：${passed} passed, ${failed} failed\n`);
    process.exit(failed === 0 ? 0 : 1);
})();
