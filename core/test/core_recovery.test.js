#!/usr/bin/env node
/**
 * 启动找不到核心时的扫描/选择/补齐回归（V3.9.x）
 * ----------------------------------------------------------------
 * 需求：Server start / TUI Q1 / Web 启动服务器时，如果找不到核心：
 *   1. 先扫方案根目录（含 libraries/ 深层）是否有 .jar 文件；
 *   2. 让用户选择正确的 jar（唯一候选自动选，多个候选返回列表让用户挑）；
 *   3. 磁盘确实没有 jar → 根据 scheme.yaml 从资源池自动补齐。
 *
 * 本测试覆盖：
 *   - scanCoreCandidates：递归扫描、排除 installer/authlib、matchesMeta 标记、排序稳定；
 *   - recoverCore 分支1：用户选定 jar → 写 meta + wow.yaml；
 *   - recoverCore 分支2：scheme.yaml 记录的核心实体已在 → 直接认；
 *   - recoverCore 分支3：唯一候选自动采用；
 *   - recoverCore 分支3：多候选返回列表让用户选；
 *   - recoverCore 分支4：磁盘无 jar → 从 pool 补齐；
 *   - 三入口接线：CLI --jar / TUI onNeedPickJar / Web jars+pick-jar API。
 *
 * 运行：cd core && node test/core_recovery.test.js
 */
const fs = require('fs-extra');
const path = require('path');
const os = require('os');
const assert = require('assert');

const WORK = path.join(os.tmpdir(), `core_recovery_${process.pid}`);
fs.emptyDirSync(WORK);

process.env.WOW_CONFIG_FILE = path.join(WORK, 'wow.yaml');
fs.writeFileSync(process.env.WOW_CONFIG_FILE, 'server:\n  scheme: null\n  dir: ../server\n', 'utf8');

const utils = require('../src/utils');
const config = require('../src/config');
const SchemeManager = require('../src/scheme_manager');
const yaml = require('js-yaml');

let passed = 0, failed = 0;
async function check(title, fn) {
    try { await fn(); passed++; console.log(`  ✅ ${title}`); }
    catch (e) { failed++; console.log(`  ❌ ${title}\n     ${e.stack || e.message}`); }
}

// 造一个隔离的 SchemeManager
function makeSm() {
    const sm = new SchemeManager();
    sm.schemesDir = path.join(WORK, 'scheme');
    sm.poolDir = path.join(WORK, 'pool');
    sm.poolIndexPath = path.join(sm.poolDir, 'index.yaml');
    fs.ensureDirSync(sm.schemesDir);
    fs.ensureDirSync(sm.poolDir);
    sm.poolIndex = { resources: {}, ref_count: {} };
    sm._savePoolIndex = () => {};
    sm.autoScheme = false;
    return sm;
}

function makeScheme(sm, name, metaPatch = {}) {
    const dir = path.join(sm.schemesDir, name);
    fs.ensureDirSync(path.join(dir, 'mods'));
    fs.ensureDirSync(path.join(dir, 'plugins'));
    const meta = Object.assign({
        name, version: '1.20.1', loader: 'forge', type: 'forge', state: 'full',
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
        compatibility: { java: 17, loaders: ['forge'] },
        resources: { core: { file: 'forge-server.jar', hash: 'a'.repeat(64), in_pool: true, pool_path: null }, mods: [], plugins: [] },
        unique_resources: [], world: { exists: false, size: 0 }
    }, metaPatch);
    fs.writeFileSync(path.join(dir, 'scheme.yaml'), yaml.dump(meta), 'utf8');
    return dir;
}

(async () => {
    console.log('\n=== 启动核心扫描/选择/补齐 ===\n');

    // ── scanCoreCandidates ──
    let sm = makeSm();
    let dir = makeScheme(sm, 'scan');
    fs.writeFileSync(path.join(dir, 'forge-1.20.1-server.jar'), 'FORGE');
    fs.writeFileSync(path.join(dir, 'minecraft_server.jar'), 'VANILLA');
    fs.writeFileSync(path.join(dir, 'forge-installer.jar'), 'INSTALLER');
    fs.writeFileSync(path.join(dir, 'authlib-injector.jar'), 'AUTHLIB');
    fs.ensureDirSync(path.join(dir, 'libraries', 'net', 'minecraftforge', 'forge'));
    fs.writeFileSync(path.join(dir, 'libraries', 'net', 'minecraftforge', 'forge', 'deep-core.jar'), 'DEEP');
    fs.ensureDirSync(path.join(dir, 'logs'));
    fs.writeFileSync(path.join(dir, 'logs', 'old.jar'), 'OLD');

    await check('1 scanCoreCandidates 递归扫描、排除安装器/注入器/logs', () => {
        const list = sm.scanCoreCandidates('scan');
        const files = list.map(c => c.file);
        assert.ok(files.includes('forge-1.20.1-server.jar'), '根目录核心未扫到');
        assert.ok(files.includes('minecraft_server.jar'), '原版核心未扫到');
        assert.ok(files.includes('libraries/net/minecraftforge/forge/deep-core.jar'), '深层核心未扫到');
        assert.ok(!files.some(f => f.includes('installer')), 'installer 未排除');
        assert.ok(!files.some(f => f.includes('authlib')), 'authlib 未排除');
        assert.ok(!files.some(f => f.includes('logs/')), 'logs 里的 jar 未排除');
    });

    await check('2 scanCoreCandidates 用 scheme.yaml 记录标记 matchesMeta', () => {
        const list = sm.scanCoreCandidates('scan');
        // scheme.yaml 里 core.file = forge-server.jar（不存在），没有匹配
        assert.ok(list.every(c => !c.matchesMeta), '不该有 matchesMeta');
        // 改 meta 指向真实文件
        const meta = sm._loadSchemeMeta('scan');
        meta.resources.core.file = 'forge-1.20.1-server.jar';
        fs.writeFileSync(path.join(dir, 'scheme.yaml'), yaml.dump(meta), 'utf8');
        const list2 = sm.scanCoreCandidates('scan');
        const hit = list2.find(c => c.file === 'forge-1.20.1-server.jar');
        assert.ok(hit.matchesMeta, 'matchesMeta 未标记');
        assert.strictEqual(list2[0].matchesMeta, true, '匹配项未排最前');
    });

    // ── recoverCore 分支 ──
    sm = makeSm();

    await check('3 recoverCore 分支1：用户选定 jar 写入 meta + wow.yaml', async () => {
        const d = makeScheme(sm, 'pick');
        fs.writeFileSync(path.join(d, 'my-core.jar'), 'PICKED');
        const r = await sm.recoverCore('pick', { jar: 'my-core.jar' });
        assert.strictEqual(r.ok, true, '选定失败');
        assert.strictEqual(r.action, 'selected');
        assert.strictEqual(r.jar, 'my-core.jar');
        const meta = sm._loadSchemeMeta('pick');
        assert.strictEqual(meta.resources.core.file, 'my-core.jar', 'meta 未更新');
        assert.strictEqual(meta.resources.core.in_pool, false);
        assert.strictEqual(config.getConfig('server.jar'), 'my-core.jar', 'wow.yaml 未更新');
    });

    await check('4 recoverCore 分支2：scheme.yaml 记录的核心实体已在 → 直接认', async () => {
        const d = makeScheme(sm, 'present', {
            resources: { core: { file: 'here.jar', hash: 'b'.repeat(64), in_pool: false, pool_path: null }, mods: [], plugins: [] }
        });
        fs.writeFileSync(path.join(d, 'here.jar'), 'HERE');
        const r = await sm.recoverCore('present');
        assert.strictEqual(r.ok, true);
        assert.strictEqual(r.action, 'already-present');
        assert.strictEqual(r.jar, 'here.jar');
    });

    await check('5 recoverCore 分支3：唯一候选自动采用', async () => {
        const d = makeScheme(sm, 'only', {
            resources: { core: { file: 'missing.jar', hash: 'c'.repeat(64), in_pool: true, pool_path: null }, mods: [], plugins: [] }
        });
        fs.writeFileSync(path.join(d, 'the-one.jar'), 'ONLY');
        const r = await sm.recoverCore('only');
        assert.strictEqual(r.ok, true);
        assert.strictEqual(r.action, 'auto-selected-only');
        assert.strictEqual(r.jar, 'the-one.jar');
        const meta = sm._loadSchemeMeta('only');
        assert.strictEqual(meta.resources.core.file, 'the-one.jar');
    });

    await check('6 recoverCore 分支3：多候选返回列表让用户选（不自动选）', async () => {
        const d = makeScheme(sm, 'multi', {
            resources: { core: { file: 'missing.jar', hash: 'd'.repeat(64), in_pool: true, pool_path: null }, mods: [], plugins: [] }
        });
        fs.writeFileSync(path.join(d, 'a.jar'), 'A');
        fs.writeFileSync(path.join(d, 'b.jar'), 'B');
        const r = await sm.recoverCore('multi');
        assert.strictEqual(r.ok, false, '多候选不该自动成功');
        assert.ok(Array.isArray(r.candidates) && r.candidates.length === 2, '未返回候选列表');
        assert.ok(/让用户选择/.test(r.reason), '原因未提示让用户选');
        // 用户选定后成功
        const r2 = await sm.recoverCore('multi', { jar: 'b.jar' });
        assert.strictEqual(r2.ok, true);
        assert.strictEqual(r2.jar, 'b.jar');
    });

    await check('7 recoverCore 分支4：磁盘无 jar → 从 pool 按 scheme.yaml 补齐', async () => {
        // 先把核心 hash 放进 pool
        const hash = 'e'.repeat(64);
        const poolRel = path.join('cores', 'forge', '1.20.1', 'pooled-server.jar');
        const poolAbs = path.join(sm.poolDir, poolRel);
        fs.ensureDirSync(path.dirname(poolAbs));
        fs.writeFileSync(poolAbs, 'POOLED-CORE');
        sm.poolIndex.resources[hash] = poolRel.split(path.sep).join('/');
        sm.poolIndex.ref_count[hash] = 0;

        const d = makeScheme(sm, 'pooled', {
            resources: { core: { file: 'forge-1.20.1-server.jar', hash, in_pool: true, pool_path: poolRel }, mods: [], plugins: [] }
        });
        // 磁盘上不放任何 jar
        const r = await sm.recoverCore('pooled');
        assert.strictEqual(r.ok, true, 'pool 补齐失败');
        assert.strictEqual(r.action, 'restored-from-pool');
        assert.ok(fs.existsSync(path.join(d, 'forge-1.20.1-server.jar')), '核心未落盘');
        const meta = sm._loadSchemeMeta('pooled');
        assert.strictEqual(meta.resources.core.in_pool, false, 'meta.in_pool 未更新');
        assert.strictEqual(sm.poolIndex.ref_count[hash], 1, '引用计数未增加');
    });

    await check('8 recoverCore：选定不存在的 jar 返回失败', async () => {
        makeScheme(sm, 'bad');
        const r = await sm.recoverCore('bad', { jar: 'nope.jar' });
        assert.strictEqual(r.ok, false);
        assert.ok(/不存在/.test(r.reason));
    });

    await check('9 三入口接线静态守卫', async () => {
        const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
        const server = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
        const itv = fs.readFileSync(path.join(__dirname, '../src/interactive.js'), 'utf8');
        const ws = fs.readFileSync(path.join(__dirname, '../src/web_service.js'), 'utf8');
        // CLI
        assert.ok(/\.option\('--jar <path>'/.test(cli), 'CLI server start 缺 --jar');
        assert.ok(/\.command\('pick-jar <name> <jar>'\)/.test(cli), 'CLI 缺 pick-jar');
        assert.ok(/\.command\('list-jars \[name\]'\)/.test(cli), 'CLI 缺 list-jars');
        // server.js 恢复钩子
        assert.ok(/sm\.recoverCore\(activeScheme/.test(server), 'server 缺 recoverCore 调用');
        assert.ok(/onNeedPickJar/.test(server), 'server 缺选择回调');
        assert.ok(/preferredJar/.test(server), 'server 缺 preferredJar');
        // TUI
        assert.ok(/onNeedPickJar/.test(itv), 'TUI 缺选择回调');
        assert.ok(/serverManager\.start\(memory, '', \{ onNeedPickJar \}\)/.test(itv), 'TUI Q1 未注入回调');
        // Web
        assert.ok(/api\/scheme\/:name\/jars/.test(ws), 'Web 缺 jars API');
        assert.ok(/api\/scheme\/:name\/pick-jar/.test(ws), 'Web 缺 pick-jar API');
    });

    fs.removeSync(WORK);
    console.log(`\n结果: ${passed} 通过, ${failed} 失败\n`);
    process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
