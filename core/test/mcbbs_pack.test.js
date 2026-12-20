/**
 * MCBBS 裸包解析回归（V3.9.2 之后未发版）
 *   1. 根级裸包（mods/ 直接在解压根）识别
 *   2. 外面套一层整合包名子目录的裸包识别
 *   3. .minecraft/ 内容根识别
 *   4. 加载器推断：fabric-api / neoforge / forge / quilt 关键词取众数
 *   5. MC 版本推断：version.json / 目录名 / jar 名众数 / 说明文本 / 兜底
 *   6. 无 mods/*.jar 的普通压缩包返回 null（避免误判）
 *   7. 与 MultiMC / CurseForge / Modrinth 格式优先级不冲突
 *   8. 静态接线：_parseManifest 兜底调用裸包检测；错误提示与类型标签
 *
 * 解析方法不依赖实例状态，用 Object.create(prototype) 绕过构造函数。
 *
 * 运行：cd core && node test/mcbbs_pack.test.js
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

const pg = Object.create(PackGenerator.prototype);
const WORK = path.join(os.tmpdir(), 'mcbbs_pack_test_' + Date.now());
fs.emptyDirSync(WORK);

function makeMods(dir, jars) {
    fs.ensureDirSync(path.join(dir, 'mods'));
    for (const jar of jars) fs.writeFileSync(path.join(dir, 'mods', jar), 'fake');
}

console.log('\n=== MCBBS / 裸包整合包解析回归 ===\n');

(async () => {
    // ---------- 1. 根级裸包 ----------
    const rootPack = path.join(WORK, 'root_bare');
    makeMods(rootPack, ['jei-1.20.1-forge-15.2.0.jar', 'forge-47.2.0.jar']);
    await checkAsync('根级裸包：识别为 mcbbs + forge + 1.20.1', async () => {
        const m = await pg._parseManifest(rootPack);
        assert.strictEqual(m.packType, 'mcbbs');
        assert.strictEqual(m.loader, 'forge');
        assert.strictEqual(m.minecraft, '1.20.1');
        assert.strictEqual(m.overrides, '.');
    });

    // ---------- 2. 套一层子目录 ----------
    const wrapped = path.join(WORK, 'wrapped', '我的整合包');
    makeMods(wrapped, ['fabric-api-0.16.10.jar', 'sodium-fabric-1.20.4.jar']);
    await checkAsync('套一层整合包名子目录：识别 fabric + 1.20.4', async () => {
        const m = await pg._parseManifest(path.join(WORK, 'wrapped'));
        assert.strictEqual(m.packType, 'mcbbs');
        assert.strictEqual(m.loader, 'fabric');
        assert.strictEqual(m.minecraft, '1.20.4');
        assert.strictEqual(m.overrides, '我的整合包');
    });

    // ---------- 3. .minecraft 内容根 ----------
    const mcRoot = path.join(WORK, 'mcroot', '.minecraft');
    makeMods(mcRoot, ['jei-1.19.2-forge-12.0.jar']);
    await checkAsync('.minecraft 内容根：识别 + overrides 指向 .minecraft', async () => {
        const m = await pg._parseManifest(path.join(WORK, 'mcroot'));
        assert.strictEqual(m.packType, 'mcbbs');
        assert.strictEqual(m.overrides, '.minecraft');
        assert.strictEqual(m.minecraft, '1.19.2');
    });

    // ---------- 4. 加载器推断 ----------
    const loaderCases = [
        ['neoforge', ['neoforge-20.6.115.jar', 'mod-neoforge-1.21.0.jar']],
        ['fabric', ['fabric-api-0.16.10.jar', 'fabric-loader.jar']],
        ['quilt', ['quilt-loader-0.25.0.jar', 'mod-quilt.jar']],
        ['forge', ['forge-47.2.0.jar', 'jei-1.20.1-forge.jar']]
    ];
    for (const [expected, jars] of loaderCases) {
        const d = path.join(WORK, 'loader_' + expected);
        makeMods(d, jars);
        await checkAsync(`加载器推断 ${expected}`, async () => {
            const m = await pg._parseManifest(d);
            assert.strictEqual(m.loader, expected);
        });
    }

    await checkAsync('neoforge 关键词不被 forge 抢走（优先级）', async () => {
        const d = path.join(WORK, 'loader_priority');
        makeMods(d, ['neoforge-20.6.jar', 'some-forge-mod.jar']);
        const m = await pg._parseManifest(d);
        assert.strictEqual(m.loader, 'neoforge');
    });

    // ---------- 5. 版本推断 ----------
    await checkAsync('version.json 提供版本（最高置信度）', async () => {
        const d = path.join(WORK, 'ver_json');
        makeMods(d, ['somemod-1.18.2.jar']);
        fs.writeFileSync(path.join(d, 'version.json'), JSON.stringify({ version: '1.20.1' }));
        const m = await pg._parseManifest(d);
        assert.strictEqual(m.minecraft, '1.20.1');
    });

    await checkAsync('jar 名众数版本（多个 mod 指向同一版本）', async () => {
        const d = path.join(WORK, 'ver_mode');
        makeMods(d, ['mod-a-1.20.1.jar', 'mod-b-1.20.1.jar', 'mod-c-1.19.2.jar']);
        const m = await pg._parseManifest(d);
        assert.strictEqual(m.minecraft, '1.20.1');
    });

    await checkAsync('说明文本提供版本', async () => {
        const d = path.join(WORK, 'ver_txt');
        makeMods(d, ['mod-a.jar']); // jar 名无版本
        fs.writeFileSync(path.join(d, '说明.txt'), ' Minecraft 1.20.1 整合包\n');
        const m = await pg._parseManifest(d);
        assert.strictEqual(m.minecraft, '1.20.1');
    });

    await checkAsync('无任何版本线索时兜底 1.20.1', async () => {
        const d = path.join(WORK, 'ver_default');
        makeMods(d, ['mod-a.jar']);
        const m = await pg._parseManifest(d);
        assert.strictEqual(m.minecraft, '1.20.1');
    });

    // ---------- 6. 避免误判 ----------
    await checkAsync('无 mods/*.jar 的普通目录返回 null', async () => {
        const d = path.join(WORK, 'not_a_pack');
        fs.ensureDirSync(path.join(d, 'mods'));
        fs.writeFileSync(path.join(d, 'mods', 'README.txt'), '放模组到这里');
        const m = await pg._parseManifest(d);
        assert.strictEqual(m, null);
    });

    await checkAsync('完全空目录返回 null', async () => {
        const d = path.join(WORK, 'empty_dir');
        fs.ensureDirSync(d);
        const m = await pg._parseManifest(d);
        assert.strictEqual(m, null);
    });

    // ---------- 7. 格式优先级 ----------
    await checkAsync('MultiMC 清单优先于裸包检测', async () => {
        const d = path.join(WORK, 'prio_mmc');
        makeMods(d, ['forge-47.2.0.jar']);
        fs.writeFileSync(path.join(d, 'mmc-pack.json'), JSON.stringify({
            components: [{ uid: 'net.minecraft', version: '1.20.1' }]
        }));
        const m = await pg._parseManifest(d);
        assert.strictEqual(m.packType, 'multimc');
    });

    await checkAsync('标准 manifest 优先于裸包检测', async () => {
        const d = path.join(WORK, 'prio_cf');
        makeMods(d, ['forge-47.2.0.jar']);
        fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({
            minecraft: { version: '1.16.5', modLoaders: [{ id: 'forge-36.0' }] }
        }));
        const m = await pg._parseManifest(d);
        assert.strictEqual(m.minecraft, '1.16.5');
        assert.notStrictEqual(m.packType, 'mcbbs');
    });

    // ---------- 8. 静态接线 ----------
    check('_parseManifest 末尾兜底调用 _detectAndParseBarePack', () => {
        const s = fs.readFileSync(path.join(SRC, 'pack_generator.js'), 'utf8');
        const parseIdx = s.indexOf('async _parseManifest');
        const bareCall = s.indexOf('return this._detectAndParseBarePack(extractDir)', parseIdx);
        assert(bareCall > parseIdx, '未在清单解析后兜底调用裸包检测');
    });

    check('错误提示列出裸包形态，且含类型标签映射', () => {
        const s = fs.readFileSync(path.join(SRC, 'pack_generator.js'), 'utf8');
        assert(/含 mods\/\*\.jar 的裸包/.test(s), '错误提示未提裸包');
        assert(/mcbbs:\s*'MCBBS\/裸包'/.test(s), '缺 MCBBS 类型标签');
    });

    fs.removeSync(WORK);
    console.log(`\n结果：✅ ${passed} 通过，❌ ${failed} 失败\n`);
    process.exit(failed ? 1 : 0);
})().catch(e => {
    console.error('测试执行异常:', e);
    process.exit(1);
});
