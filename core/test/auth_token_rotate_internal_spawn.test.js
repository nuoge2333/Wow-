#!/usr/bin/env node
/**
 * 启服掉登录修复回归（2026-12-15）
 * ----------------------------------------------------------------
 * 根因：cli.js 顶层 IIFE 无条件 rotateWebAuthTokenOnStart() 轮换 JWT 密钥。
 *   Web 面板点「启动服务器」→ /api/exec → execCommand spawn 一个全新 cli.js
 *   子进程执行 `server start` → 子进程启动即轮换 web.auth_token → 常驻 Web
 *   服务用新密钥校验 → 浏览器旧 token 全部失效 → 前端跳登录页。
 *
 * 修复：只有用户主动启动 wow 才轮换；Web / 任务队列 / 控制台内部派生的
 *   单命令子进程统一带 WOW_INTERNAL_SPAWN=1，rotate 函数检测到即跳过。
 *
 * 覆盖：
 *   一、动态（隔离配置）：
 *     1. 顶层启动仍轮换（保留原安全语义，兼容 auth_token_rotate.test.js）
 *     2. 内部 spawn（带标记）不轮换 token
 *     3. 连续多次内部 spawn token 保持不变
 *     4. 内部 spawn 后用旧密钥签的 JWT 仍可校验（= Web 会话不掉线）
 *     5. 内部 spawn 之后的下一次顶层启动恢复轮换
 *   二、静态：cli.js 闸门 + 三处内部 spawn 均注入标记
 *
 * 运行：cd core && node test/auth_token_rotate_internal_spawn.test.js
 */
const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawnSync } = require('child_process');
const jwt = require('jsonwebtoken');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'src', 'cli.js');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let passed = 0, failed = 0;
function check(name, fn) {
    try { fn(); passed++; console.log('  ✅ ' + name); }
    catch (e) { failed++; console.error('  ❌ ' + name + '\n     ' + e.message); }
}

(async () => {
    console.log('\n=== 一、动态：隔离配置验证轮换闸门 ===\n');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wow-token-rotate-'));
    const cfg = path.join(tmp, 'wow.yaml');
    fs.writeFileSync(cfg, 'web:\n  theme: default\n  auth_token: initial-token-value\n', 'utf8');

    // 去掉 WOW_WEB_AUTH_TOKEN，避免固定密钥环境变量干扰对 wow.yaml 的观察
    const baseEnv = { ...process.env };
    delete baseEnv.WOW_WEB_AUTH_TOKEN;

    function runCli(envExtra) {
        return spawnSync(process.execPath, [CLI, 'config', 'get', 'language'], {
            cwd: ROOT, encoding: 'utf8', timeout: 60000,
            env: {
                ...baseEnv,
                NO_COLOR: '1',
                WOW_CONFIG_FILE: cfg,
                ...(envExtra || {})
            }
        });
    }
    function readToken() {
        const m = fs.readFileSync(cfg, 'utf8').match(/^\s+auth_token:\s*(\S+)\s*$/m);
        return m ? m[1] : null;
    }
    const INTERNAL = { WOW_INTERNAL_SPAWN: '1' };

    try {
        let t1, t2, t3, t4;
        check('顶层启动 #1 轮换为 64 位小写 hex', () => {
            runCli();
            t1 = readToken();
            assert.ok(/^[0-9a-f]{64}$/.test(t1 || ''), `token 格式异常: ${t1}`);
        });
        check('顶层启动 #2 再次轮换（真轮换，非写一次）', () => {
            runCli();
            t2 = readToken();
            assert.ok(/^[0-9a-f]{64}$/.test(t2 || ''), `token 格式异常: ${t2}`);
            assert.notStrictEqual(t2, t1, '两次顶层启动 token 未变化');
        });
        check('内部 spawn（带标记）不轮换 token', () => {
            runCli(INTERNAL);
            t3 = readToken();
            assert.strictEqual(t3, t2, '内部 spawn 竟然轮换 token，Web 会话会掉线');
        });
        check('连续 3 次内部 spawn token 保持不变', () => {
            for (let i = 0; i < 3; i++) {
                runCli(INTERNAL);
                assert.strictEqual(readToken(), t2, `第 ${i + 1} 次内部 spawn 改变了 token`);
            }
        });
        check('内部 spawn 后用旧密钥签的 JWT 仍可校验（= 不掉登录）', () => {
            runCli(INTERNAL);
            const currentKey = readToken();
            const token = jwt.sign({ email: 'user@local' }, t2, { expiresIn: '1h' });
            const decoded = jwt.verify(token, currentKey);
            assert.strictEqual(decoded.email, 'user@local', '旧 token 校验失败，会话会掉线');
        });
        check('内部 spawn 之后的下一次顶层启动恢复轮换', () => {
            runCli();
            t4 = readToken();
            assert.ok(/^[0-9a-f]{64}$/.test(t4 || ''), `token 格式异常: ${t4}`);
            assert.notStrictEqual(t4, t3, '顶层启动未恢复轮换');
        });
    } finally {
        fs.removeSync(tmp);
    }

    console.log('\n=== 二、静态：闸门与三处内部 spawn 接线 ===\n');

    check('cli.js rotate 函数在内部 spawn 标记下跳过', () => {
        const CLI_SRC = read('src/cli.js');
        const i = CLI_SRC.indexOf('function rotateWebAuthTokenOnStart()');
        assert.ok(i >= 0, '未找到 rotateWebAuthTokenOnStart');
        const body = CLI_SRC.slice(i, i + 900);
        assert.ok(/process\.env\.WOW_INTERNAL_SPAWN\s*===\s*'1'/.test(body), '缺 WOW_INTERNAL_SPAWN 闸门');
        assert.ok(/if \(process\.env\.WOW_INTERNAL_SPAWN[^\n]*\)\s*return;/.test(body), '闸门未 return');
    });

    check('web_service.js execCommand spawn 注入 WOW_INTERNAL_SPAWN=1', () => {
        const s = read('src/web_service.js');
        const i = s.indexOf('function execCommand(');
        const seg = s.slice(i, i + 1600);
        assert.ok(/spawn\(process\.execPath, fullArgs/.test(seg), '未找到 execCommand 的 spawn');
        assert.ok(/WOW_INTERNAL_SPAWN:\s*'1'/.test(seg), 'execCommand spawn 未注入标记');
    });

    check('web_task.js 任务 spawn 注入 WOW_INTERNAL_SPAWN=1', () => {
        const s = read('src/web_task.js');
        const i = s.indexOf('spawn(process.execPath, [cliPath');
        assert.ok(i >= 0, '未找到 web_task 的 spawn');
        const seg = s.slice(i, i + 400);
        assert.ok(/WOW_INTERNAL_SPAWN:\s*'1'/.test(seg), 'web_task spawn 未注入标记');
    });

    check('server.js runWowSubcommand spawn 注入 WOW_INTERNAL_SPAWN=1', () => {
        const s = read('src/server.js');
        const i = s.indexOf("spawn(process.execPath, [path.join(__dirname, 'cli.js')");
        assert.ok(i >= 0, '未找到 runWowSubcommand 的 spawn');
        const seg = s.slice(i, i + 500);
        assert.ok(/WOW_INTERNAL_SPAWN:\s*'1'/.test(seg), 'server runWowSubcommand spawn 未注入标记');
    });

    console.log(`\n${failed === 0 ? '✅ 全部通过' : '❌ 存在失败'}：${passed} passed, ${failed} failed\n`);
    process.exit(failed === 0 ? 0 : 1);
})();
