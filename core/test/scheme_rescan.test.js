#!/usr/bin/env node
/**
 * scheme.yaml 目录自动扫描回写回归（V3.9.x）
 * ----------------------------------------------------------------
 * 现象：mod_manager.install() 与 Web 下载只把 jar 复制进方案目录和 pool，
 * 从不回写 scheme.yaml；用户手动塞 jar 更完全绕过元数据。导致瘦身漏归档、
 * Web 展示数量不准、sync push 执行端装配缺件。
 *
 * 本用例钉死 rescanScheme() 的契约：
 *   1. 磁盘新增 jar → 写进 meta.resources.mods/plugins，字段齐全（file/hash/in_pool/pool_path）；
 *   2. 幂等：重复扫描不重复登记、不重复引用计数；
 *   3. hash 变化（同名文件被替换）→ 更新 hash 与入池；
 *   4. 磁盘文件消失 → 默认不删（保护瘦身态），pruneMissing=true 才删未瘦身的；
 *   5. 入池后 pool/index.yaml 有 hash 记录，_materializeScheme 能补回；
 *   6. 不存在的方案抛错。
 *
 * 运行：cd core && node test/scheme_rescan.test.js
 */
const fs = require('fs-extra');
const path = require('path');
const os = require('os');
const assert = require('assert');

const WORK = path.join(os.tmpdir(), `scheme_rescan_${process.pid}`);
fs.emptyDirSync(WORK);

process.env.WOW_CONFIG_FILE = path.join(WORK, 'wow.yaml');
fs.writeFileSync(process.env.WOW_CONFIG_FILE, 'server:\n  scheme: null\n  dir: ../server\n', 'utf8');

const utils = require('../src/utils');
const config = require('../src/config');
const SchemeManager = require('../src/scheme_manager');
const yaml = require('js-yaml');

let passed = 0, failed = 0;
async function check(title, fn) {
    try {
        await fn();
        console.log(`  ✅ ${title}`);
        passed++;
    } catch (e) {
        console.log(`  ❌ ${title}\n     ${e.stack || e.message}`);
        failed++;
    }
}

(async () => {
    console.log('\n=== scheme.yaml 目录自动扫描回写 ===\n');

    const sm = new SchemeManager();
    sm.schemesDir = path.join(WORK, 'scheme');
    sm.poolDir = path.join(WORK, 'pool');
    sm.poolIndexPath = path.join(sm.poolDir, 'index.yaml');
    fs.ensureDirSync(sm.schemesDir);
    fs.ensureDirSync(sm.poolDir);
    sm.poolIndex = { resources: {}, ref_count: {} };
    sm._savePoolIndex = () => {};
    sm.autoScheme = false;

    // 造一个干净方案目录（绕过 create 的网络下载）
    const schemeName = 'scan-test';
    const schemePath = path.join(sm.schemesDir, schemeName);
    fs.ensureDirSync(path.join(schemePath, 'mods'));
    fs.ensureDirSync(path.join(schemePath, 'plugins'));
    const baseMeta = {
        name: schemeName, version: '1.20.1', loader: 'forge', type: 'forge',
        state: 'full', created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
        compatibility: { java: 17, loaders: ['forge'] },
        resources: { core: { file: 'server.jar', hash: 'abc', in_pool: true, pool_path: null }, mods: [], plugins: [] },
        unique_resources: [], world: { exists: false, size: 0 }
    };
    fs.writeFileSync(path.join(schemePath, 'scheme.yaml'), yaml.dump(baseMeta), 'utf8');

    await check('1 磁盘新增 jar → 写进 meta（字段齐全 + 入池）', async () => {
        fs.writeFileSync(path.join(schemePath, 'mods', 'jei.jar'), Buffer.from('JEI-CONTENT-v1'), 'utf8');
        fs.writeFileSync(path.join(schemePath, 'plugins', 'essentials.jar'), Buffer.from('ESS-CONTENT-v1'), 'utf8');
        const r = await sm.rescanScheme(schemeName);
        assert.strictEqual(r.added.mods, 1, `新增模组数不对: ${r.added.mods}`);
        assert.strictEqual(r.added.plugins, 1, `新增插件数不对: ${r.added.plugins}`);
        const meta = sm._loadSchemeMeta(schemeName);
        const mod = meta.resources.mods.find(m => m.file === 'jei.jar');
        const plug = meta.resources.plugins.find(p => p.file === 'essentials.jar');
        assert.ok(mod, 'mods 里没有 jei.jar');
        assert.ok(plug, 'plugins 里没有 essentials.jar');
        for (const k of ['hash', 'in_pool', 'pool_path', 'mod_name', 'version']) {
            assert.ok(Object.prototype.hasOwnProperty.call(mod, k), `mod 缺字段 ${k}`);
        }
        assert.ok(mod.hash && mod.hash.length === 64, `hash 不像 sha256: ${mod.hash}`);
        assert.ok(plug.hash && plug.hash.length === 64, `插件 hash 不像 sha256: ${plug.hash}`);
        assert.ok(sm.poolIndex.resources[mod.hash], '模组 hash 未入池');
        assert.ok(sm.poolIndex.resources[plug.hash], '插件 hash 未入池');
    });

    await check('2 幂等：重复扫描不重复登记、不改 updated hash', async () => {
        const before = sm._loadSchemeMeta(schemeName);
        const modHashBefore = before.resources.mods.find(m => m.file === 'jei.jar').hash;
        const refBefore = sm.poolIndex.ref_count[modHashBefore];
        const r = await sm.rescanScheme(schemeName);
        assert.strictEqual(r.added.mods, 0, '重复扫描不应新增模组');
        assert.strictEqual(r.added.plugins, 0, '重复扫描不应新增插件');
        const after = sm._loadSchemeMeta(schemeName);
        assert.strictEqual(after.resources.mods.length, before.resources.mods.length, '模组被重复登记');
        assert.strictEqual(after.resources.plugins.length, before.resources.plugins.length, '插件被重复登记');
        assert.strictEqual(sm.poolIndex.ref_count[modHashBefore], refBefore, '引用计数被重复增加');
    });

    await check('3 hash 变化（同名文件被替换）→ 更新 hash 并重新入池', async () => {
        fs.writeFileSync(path.join(schemePath, 'mods', 'jei.jar'), Buffer.from('JEI-CONTENT-v2-DIFFERENT'), 'utf8');
        const oldHash = sm._loadSchemeMeta(schemeName).resources.mods.find(m => m.file === 'jei.jar').hash;
        const r = await sm.rescanScheme(schemeName);
        assert.strictEqual(r.hashChanged, 1, `hashChanged 应为 1，实际 ${r.hashChanged}`);
        const mod = sm._loadSchemeMeta(schemeName).resources.mods.find(m => m.file === 'jei.jar');
        assert.notStrictEqual(mod.hash, oldHash, 'hash 未更新');
        assert.ok(sm.poolIndex.resources[mod.hash], '新 hash 未入池');
    });

    await check('4 磁盘文件消失 → 默认不删（保护瘦身态）', async () => {
        fs.removeSync(path.join(schemePath, 'mods', 'jei.jar'));
        const r = await sm.rescanScheme(schemeName);
        assert.strictEqual(r.removed, 0, '默认不应删除');
        const meta = sm._loadSchemeMeta(schemeName);
        assert.ok(meta.resources.mods.find(m => m.file === 'jei.jar'), '默认删除了失效条目');
    });

    await check('5 pruneMissing=true 只删 in_pool=false 且磁盘已消失的死条目', async () => {
        // 造一个明确不在池中(in_pool=false)、磁盘上也没有的死条目
        const meta = sm._loadSchemeMeta(schemeName);
        meta.resources.plugins.push({
            file: 'dead-plugin.jar', hash: 'd'.repeat(64),
            in_pool: false, pool_path: null, extension_name: 'dead-plugin'
        });
        // jei.jar 已删磁盘文件但 in_pool=true（在池中可补回），应保留
        fs.writeFileSync(path.join(schemePath, 'scheme.yaml'), yaml.dump(meta), 'utf8');
        const r = await sm.rescanScheme(schemeName, { pruneMissing: true });
        assert.strictEqual(r.removed, 1, `应删 1 个死条目(dead-plugin)，实际 ${r.removed}`);
        const after = sm._loadSchemeMeta(schemeName);
        assert.ok(!after.resources.plugins.find(p => p.file === 'dead-plugin.jar'), '死条目未被删除');
        assert.ok(after.resources.mods.find(m => m.file === 'jei.jar'), '池中可补回的 jei.jar 被误删');
        assert.ok(after.resources.plugins.find(p => p.file === 'essentials.jar'), '磁盘还在的插件被误删');
    });

    await check('6 pruneMissing 不删 in_pool=true 的瘦身条目', async () => {
        const meta = sm._loadSchemeMeta(schemeName);
        meta.resources.mods.push({
            file: 'slim-mod.jar', hash: 'f'.repeat(64),
            in_pool: true, pool_path: 'mods/forge/1.20.1/slim-mod.jar',
            mod_name: 'slim-mod', version: '1.20.1'
        });
        fs.writeFileSync(path.join(schemePath, 'scheme.yaml'), yaml.dump(meta), 'utf8');
        // 磁盘上没有 slim-mod.jar（瘦身态本就不该有）
        const r = await sm.rescanScheme(schemeName, { pruneMissing: true });
        const after = sm._loadSchemeMeta(schemeName);
        assert.ok(after.resources.mods.find(m => m.file === 'slim-mod.jar'), '瘦身条目被误删');
    });

    await check('7 不存在的方案抛错', async () => {
        let threw = false;
        try { await sm.rescanScheme('no-such-scheme'); } catch (e) { threw = true; }
        assert.ok(threw, '不存在的方案未抛错');
    });

    await check('8 静态守卫：CLI 命令 / Web API / 启动自动扫描均已接入', async () => {
        const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
        const ws = fs.readFileSync(path.join(__dirname, '../src/web_service.js'), 'utf8');
        const server = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
        assert.ok(/\.command\('rescan \[name\]'\)/.test(cli), 'CLI 缺 scheme rescan');
        assert.ok(/api\/scheme\/:name\/rescan/.test(ws), 'Web 缺 rescan API');
        assert.ok(/sm\.rescanScheme\(activeScheme\)/.test(server), '启动路径缺自动 rescan');
        assert.ok(/auto_rescan_scheme/.test(server), '启动自动扫描缺开关');
    });

    fs.removeSync(WORK);
    console.log(`\n结果: ${passed} 通过, ${failed} 失败\n`);
    process.exit(failed ? 1 : 0);
})().catch(e => {
    console.error(e);
    process.exit(1);
});
