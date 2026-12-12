/**
 * 陶瓦联机页「已加入房间的玩家」回归
 *   1. computeOnlineFromLines 纯函数：joined 加入、left/lost connection 移除、重复 join 幂等；
 *   2. listOnlinePlayers 流式读日志（不整文件 readFileSync），日志缺失安全返回空；
 *   3. /api/lan/players 路由接线，返回 { success, scheme, players }；
 *   4. lan.html 有玩家列表 UI、调用 /api/lan/players、textContent 防 XSS、5s 轮询；
 *   5. web/ 与 themes/default/ 双副本逐字节一致；内联 JS 语法正确。
 *
 * 运行：cd core && node test/lan_online_players.test.js
 */
const fs = require('fs-extra');
const path = require('path');
const os = require('os');
const assert = require('assert');
const yaml = require('js-yaml');

const ROOT = path.join(__dirname, '..', '..');
const tracker = require('../src/player_tracker');
const { PlayerManager } = require('../src/player_manager');

let passed = 0, failed = 0;
function check(title, fn) {
    try { fn(); console.log(`  ✅ ${title}`); passed++; }
    catch (e) { console.log(`  ❌ ${title}\n     ${e.message}`); failed++; }
}
async function checkAsync(title, fn) {
    try { await fn(); console.log(`  ✅ ${title}`); passed++; }
    catch (e) { console.log(`  ❌ ${title}\n     ${e.message}`); failed++; }
}

(async () => {
    console.log('\n— 1. computeOnlineFromLines 纯函数 —');
    check('joined 加入 / left 移除', () => {
        const lines = [
            '[12:00] Steve joined the game',
            '[12:01] Alex joined the game',
            '[12:02] Steve left the game'
        ];
        assert.deepStrictEqual(tracker.computeOnlineFromLines(lines), ['Alex']);
    });
    check('lost connection 也视为离开', () => {
        const lines = [
            '[12:00] Notch joined the game',
            '[12:05] Notch lost connection'
        ];
        assert.deepStrictEqual(tracker.computeOnlineFromLines(lines), []);
    });
    check('重复 join 幂等，并以最后一次加入更新顺序', () => {
        const lines = [
            '[12:00] Steve joined the game',
            '[12:01] Alex joined the game',
            '[12:02] Steve joined the game'
        ];
        assert.deepStrictEqual(tracker.computeOnlineFromLines(lines), ['Alex', 'Steve']);
    });
    check('非法 ID（<3 位）被忽略', () => {
        const lines = ['[12:00] ab joined the game', '[12:01] Valid_01 joined the game'];
        assert.deepStrictEqual(tracker.computeOnlineFromLines(lines), ['Valid_01']);
    });
    check('导出 LEAVE_RE / computeOnlineFromLines / listOnlinePlayers', () => {
        assert.ok(tracker.LEAVE_RE instanceof RegExp);
        assert.strictEqual(typeof tracker.computeOnlineFromLines, 'function');
        assert.strictEqual(typeof tracker.listOnlinePlayers, 'function');
    });

    console.log('\n— 2. listOnlinePlayers 流式读取 —');
    const WORK = path.join(os.tmpdir(), `lan_online_${process.pid}`);
    fs.emptyDirSync(WORK);
    const SCHEME_DIR = path.join(WORK, 'scheme', 'alpha');
    const LOG_DIR = path.join(SCHEME_DIR, 'logs');
    fs.ensureDirSync(LOG_DIR);
    const LOG_PATH = path.join(LOG_DIR, 'latest.log');
    const META_PATH = path.join(SCHEME_DIR, 'scheme.yaml');
    function writeMeta(meta) { fs.writeFileSync(META_PATH, yaml.dump(meta, { indent: 2 }), 'utf8'); }
    const smStub = {
        _schemeExists: n => n === 'alpha',
        _getSchemePath: n => path.join(WORK, 'scheme', n),
        getActiveScheme: () => 'alpha',
        getMeta: () => yaml.load(fs.readFileSync(META_PATH, 'utf8')) || {},
        saveMeta: (n, meta) => writeMeta(meta)
    };
    const pm = new PlayerManager({ schemeManager: smStub, server: { isRunning: () => true } });

    await checkAsync('从 latest.log 尾部读出在线玩家', async () => {
        writeMeta({ name: 'alpha', version: '1.20.1' });
        fs.writeFileSync(LOG_PATH, [
            '[12:00] Steve joined the game',
            '[12:01] Alex joined the game',
            '[12:02] Steve left the game',
            '[12:03] Alex left the game',
            '[12:04] Notch joined the game'
        ].join('\n') + '\n', 'utf8');
        const list = await tracker.listOnlinePlayers('alpha', { playerManager: pm });
        assert.deepStrictEqual(list, ['Notch']);
    });
    await checkAsync('日志不存在安全返回空数组', async () => {
        fs.removeSync(LOG_PATH);
        const list = await tracker.listOnlinePlayers('alpha', { playerManager: pm });
        assert.deepStrictEqual(list, []);
    });
    check('静态守卫：新增代码未引入 readFileSync', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'player_tracker.js'), 'utf8');
        assert.ok(!/readFileSync\s*\(/.test(src), 'player_tracker.js 不得调用 readFileSync');
    });

    console.log('\n— 3. 后端路由接线 —');
    const ws = fs.readFileSync(path.join(ROOT, 'core', 'src', 'web_service.js'), 'utf8');
    check('/api/lan/players 路由存在', () => {
        assert.ok(/app\.get\('\/api\/lan\/players'/.test(ws), '缺 /api/lan/players 路由');
    });
    check('路由调用 tracker.listOnlinePlayers 且返回 players', () => {
        const m = ws.match(/app\.get\('\/api\/lan\/players'[\s\S]{0,600}?\n    \}\);/);
        assert.ok(m, '未找到路由体');
        assert.ok(/tracker\.listOnlinePlayers\(/.test(m[0]), '未调用 listOnlinePlayers');
        assert.ok(/players/.test(m[0]), '未返回 players');
    });

    console.log('\n— 4. 前端 lan.html —');
    const web = fs.readFileSync(path.join(ROOT, 'web', 'lan.html'), 'utf8');
    check('有玩家列表 UI 与计数元素', () => {
        assert.ok(/id="playerList"/.test(web), '缺 playerList');
        assert.ok(/id="playerCount"/.test(web), '缺 playerCount');
        assert.ok(/已加入房间的玩家/.test(web), '缺标题');
    });
    check('请求 /api/lan/players', () => {
        assert.ok(/api\('\/lan\/players'\)/.test(web), '未请求玩家接口');
    });
    check('玩家名用 textContent 写入（防 XSS）', () => {
        const m = web.match(/async function refreshPlayers\(\)[\s\S]{0,1600}?\n            \}/);
        assert.ok(m, '未找到 refreshPlayers');
        assert.ok(/chip\.textContent = String\(name\)/.test(m[0]), '未用 textContent 防 XSS');
    });
    check('5 秒轮询玩家列表', () => {
        assert.ok(/setInterval\(refreshPlayers, 5000\)/.test(web), '缺 5s 轮询');
    });
    check('内联 JS 语法正确', () => {
        const re = /<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/gi;
        let m, n = 0;
        while ((m = re.exec(web))) { if (!m[1].trim()) continue; n++; new Function(m[1]); }
        assert.ok(n > 0);
    });

    console.log('\n— 5. 双副本一致 —');
    check('web/ 与 themes/default/ lan.html 逐字节一致', () => {
        const a = fs.readFileSync(path.join(ROOT, 'web', 'lan.html'));
        const b = fs.readFileSync(path.join(ROOT, 'themes', 'default', 'lan.html'));
        assert.strictEqual(Buffer.compare(a, b), 0);
    });

    fs.removeSync(WORK);
    console.log(`\n结果：通过 ${passed}，失败 ${failed}`);
    process.exit(failed === 0 ? 0 : 1);
})();
