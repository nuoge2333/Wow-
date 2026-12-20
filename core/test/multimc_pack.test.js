/**
 * MultiMC / Prism 整合包解析与安装回归（V3.9.2+ 未发版）
 *   1. 根级 mmc-pack.json + instance.cfg + .minecraft/mods 结构
 *   2. 子目录实例包（Prism 常见「实例名/mmc-pack.json」）+ minecraft/mods
 *   3. Forge / Fabric / NeoForge / Quilt 加载器 uid 映射
 *   4. 缺 net.minecraft 版本组件时抛错
 *   5. _parseManifest 优先识别 MultiMC，且不破坏 CurseForge / Modrinth 回归
 *   6. install() 核心类型映射覆盖四种加载器 + 随包内容目录（资源包/光影包）复制
 *
 * 解析方法不依赖实例状态，用 Object.create(prototype) 绕过构造函数，
 * 避免真实安装核心 / 联网。
 *
 * 运行：cd core && node test/multimc_pack.test.js
 */
const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..', '..');
const SRC = path.join(ROOT, 'core', 'src');
const PackGenerator = require('../src/pack_generator');

let passed = 0, failed = 0;
function check(name, fn) {
    try { fn(); passed++; console.log(`  ✅ ${name}`); }
    catch (e) { failed++; console.log(`  ❌ ${name}\n     ${e.message}`); }
}
async function checkAsync(name, fn) {
    try { await fn(); passed++; console.log(`  ✅ ${name}`); }
    catch (e) { failed++; console.log(`  ❌ ${name}\n     ${e.message}`); }
}

// 只借用解析方法，不触发构造函数里的目录/核心安装
const pg = Object.create(PackGenerator.prototype);

const WORK = path.join(os.tmpdir(), 'multimc_pack_test_' + Date.now());
fs.emptyDirSync(WORK);

function writeMMC(dir, components, extra = {}) {
    fs.ensureDirSync(dir);
    fs.writeFileSync(path.join(dir, 'mmc-pack.json'), JSON.stringify({
        components, formatVersion: 1
    }, null, 2));
    if (extra.instanceCfg !== false) {
        fs.writeFileSync(path.join(dir, 'instance.cfg'),
            'InstanceType=OneSix\nname=TestPack\n' + (extra.mcVersion ? `MCVersion=${extra.mcVersion}\n` : ''));
    }
}

const MC_COMP = { uid: 'net.minecraft', version: '1.20.1', cachedName: 'Minecraft' };

console.log('\n=== MultiMC / Prism 整合包解析回归 ===\n');

// ---------- 1. 根级结构 ----------
(async () => {
    const rootPack = path.join(WORK, 'root_pack');
    const mcDir = path.join(rootPack, '.minecraft');
    writeMMC(rootPack, [MC_COMP, { uid: 'net.minecraftforge', version: '47.2.0' }]);
    fs.ensureDirSync(path.join(mcDir, 'mods'));
    fs.writeFileSync(path.join(mcDir, 'mods', 'jei.jar'), 'fake');
    fs.ensureDirSync(path.join(mcDir, 'config'));

    await checkAsync('根级 mmc-pack.json：识别为 MultiMC + Forge + 1.20.1', async () => {
        const m = await pg._parseManifest(rootPack);
        assert.strictEqual(m.packType, 'multimc');
        assert.strictEqual(m.minecraft, '1.20.1');
        assert.strictEqual(m.loader, 'forge');
    });

    await checkAsync('根级结构：overrides 指向 .minecraft（相对 extractDir）', async () => {
        const m = await pg._parseManifest(rootPack);
        assert.strictEqual(m.overrides, '.minecraft');
    });

    // ---------- 2. 子目录实例包 ----------
    const subRoot = path.join(WORK, 'sub_pack');
    const inst = path.join(subRoot, 'MyInstance');
    const instMc = path.join(inst, 'minecraft');
    writeMMC(inst, [MC_COMP, { uid: 'net.fabricmc.fabric-loader', version: '0.16.10' }]);
    fs.ensureDirSync(path.join(instMc, 'mods'));
    fs.writeFileSync(path.join(instMc, 'mods', 'fabric-api.jar'), 'fake');

    await checkAsync('子目录实例包：识别 Fabric + overrides 含实例子目录', async () => {
        const m = await pg._parseManifest(subRoot);
        assert.strictEqual(m.packType, 'multimc');
        assert.strictEqual(m.loader, 'fabric');
        assert.strictEqual(m.overrides, 'MyInstance/minecraft');
    });

    // ---------- 3. 加载器 uid 映射 ----------
    const uidCases = [
        ['net.minecraftforge', 'forge'],
        ['net.fabricmc.fabric-loader', 'fabric'],
        ['org.quiltmc.quilt-loader', 'quilt'],
        ['net.neoforged', 'neoforge']
    ];
    for (const [uid, expected] of uidCases) {
        const d = path.join(WORK, 'uid_' + uid.replace(/[.]/g, '_'));
        writeMMC(d, [MC_COMP, { uid, version: '1.0.0' }]);
        await checkAsync(`uid ${uid} → loader ${expected}`, async () => {
            const m = await pg._parseManifest(d);
            assert.strictEqual(m.loader, expected);
        });
    }

    await checkAsync('无加载器组件时按 forge 兜底', async () => {
        const d = path.join(WORK, 'uid_only_mc');
        writeMMC(d, [MC_COMP]);
        const m = await pg._parseManifest(d);
        assert.strictEqual(m.loader, 'forge');
    });

    // ---------- 4. 缺 net.minecraft 版本 ----------
    await checkAsync('缺 net.minecraft 版本组件时抛错', async () => {
        const d = path.join(WORK, 'no_mc');
        writeMMC(d, [{ uid: 'net.minecraftforge', version: '47.2.0' }], { instanceCfg: false });
        let threw = false;
        try { await pg._parseManifest(d); } catch (e) { threw = /Minecraft 版本/.test(e.message); }
        assert.strictEqual(threw, true, '未抛出版本识别错误');
    });

    await checkAsync('instance.cfg 的 MCVersion 作为兜底版本源', async () => {
        const d = path.join(WORK, 'mc_from_cfg');
        writeMMC(d, [{ uid: 'net.minecraft', cachedVersion: '1.19.2' }], { mcVersion: '1.19.2' });
        const m = await pg._parseManifest(d);
        assert.strictEqual(m.minecraft, '1.19.2');
    });

    // ---------- 5. 优先级与回归 ----------
    await checkAsync('_parseManifest 优先识别 MultiMC（即使同目录有 manifest.json）', async () => {
        const d = path.join(WORK, 'both');
        writeMMC(d, [MC_COMP, { uid: 'net.minecraftforge', version: '47.0' }]);
        fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({
            minecraft: { version: '1.16.5', modLoaders: [{ id: 'forge-36.0' }] }
        }));
        const m = await pg._parseManifest(d);
        assert.strictEqual(m.packType, 'multimc');
        assert.strictEqual(m.minecraft, '1.20.1'); // 取 mmc-pack 的版本，而非 manifest.json
    });

    await checkAsync('CurseForge manifest.json 回归：仍能解析', async () => {
        const d = path.join(WORK, 'cf_pack');
        fs.ensureDirSync(d);
        fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({
            minecraft: { version: '1.18.2', modLoaders: [{ id: 'fabric-0.14.0' }] },
            files: [], overrides: 'overrides'
        }));
        const m = await pg._parseManifest(d);
        assert.strictEqual(m.minecraft, '1.18.2');
        assert.strictEqual(m.loader, 'fabric');
        assert.strictEqual(m.overrides, 'overrides');
        assert.notStrictEqual(m.packType, 'multimc');
    });

    await checkAsync('Modrinth modrinth.index.json 回归：仍能解析', async () => {
        const d = path.join(WORK, 'mr_pack');
        fs.ensureDirSync(d);
        fs.writeFileSync(path.join(d, 'modrinth.index.json'), JSON.stringify({
            formatVersion: 1, game: 'minecraft',
            dependencies: { minecraft: '1.20.4', fabric: '0.16.0' },
            files: []
        }));
        const m = await pg._parseManifest(d);
        assert.strictEqual(m.minecraft, '1.20.4');
        assert.strictEqual(m.loader, 'fabric');
        assert.notStrictEqual(m.packType, 'multimc');
    });

    await checkAsync('无清单目录返回 null', async () => {
        const d = path.join(WORK, 'empty');
        fs.ensureDirSync(d);
        const m = await pg._parseManifest(d);
        assert.strictEqual(m, null);
    });

    // ---------- 6. 静态接线断言 ----------
    check('install() 核心类型映射覆盖 forge/fabric/quilt/neoforge', () => {
        const s = fs.readFileSync(path.join(SRC, 'pack_generator.js'), 'utf8');
        assert(/LOADER_TO_CORE_TYPE\s*=\s*\{[^}]*fabric:\s*'fabric'[^}]*quilt:\s*'quilt'[^}]*neoforge:\s*'neoforge'/s.test(s),
            '缺加载器→核心类型映射表');
        assert(/LOADER_TO_CORE_TYPE\[String\(manifest\.loader\s*\|\|\s*''\)\.toLowerCase\(\)\]/.test(s),
            'install 未用映射表选择核心类型');
    });

    check('install() 复制随包内容目录（resourcepacks/shaderpacks/defaultconfigs）', () => {
        const s = fs.readFileSync(path.join(SRC, 'pack_generator.js'), 'utf8');
        for (const dir of ['resourcepacks', 'shaderpacks', 'defaultconfigs']) {
            assert(s.includes(`'${dir}'`), `未包含内容目录 ${dir}`);
        }
    });

    check('_parseManifest 优先调用 _detectAndParseMultiMC', () => {
        const s = fs.readFileSync(path.join(SRC, 'pack_generator.js'), 'utf8');
        const parseIdx = s.indexOf('async _parseManifest');
        const detectIdx = s.indexOf('const mmc = this._detectAndParseMultiMC(extractDir)');
        assert(parseIdx >= 0 && detectIdx > parseIdx, '未在多清单解析前检测 MultiMC');
    });

    fs.removeSync(WORK);
    console.log(`\n结果：✅ ${passed} 通过，❌ ${failed} 失败\n`);
    process.exit(failed ? 1 : 0);
})().catch(e => {
    console.error('测试执行异常:', e);
    process.exit(1);
});
