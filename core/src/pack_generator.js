/**
 * 整合包管理模块
 * - 安装客户端整合包（解析 manifest，安装核心+模组+配置）
 * - 生成客户端整合包（导出当前服务器的模组和配置）
 * - 测试安装后的服务器，自动移除不兼容模组
 */

const fs = require('fs-extra');
const path = require('path');
const { spawn } = require('child_process');
const utils = require('./utils');
const config = require('./config');
const Installer = require('./installer');
const ModManager = require('./mod_manager');
const SchemeManager = require('./scheme_manager');
const ServerManager = require('./server');
const stdinSession = require('./stdin_session');

// ==================== 整合包格式常量 ====================

// MultiMC / Prism 实例的加载器组件 uid → wow 内部加载器名。
// 不同启动器对同一加载器用的 uid 不同，这里统一收口。
// 参考：MultiMC 的 net.minecraftforge；Prism 的 net.fabricmc.fabric-loader 等。
const MMC_LOADER_UIDS = {
    'net.minecraftforge': 'forge',
    'forge': 'forge',
    'net.fabricmc.fabric-loader': 'fabric',
    'fabric': 'fabric',
    'fabric-loader': 'fabric',
    'org.quiltmc.quilt-loader': 'quilt',
    'quilt': 'quilt',
    'quilt-loader': 'quilt',
    'net.neoforged': 'neoforge',
    'neoforged': 'neoforge',
    'neoforge': 'neoforge'
};

// 加载器 → 服务端核心类型。installer.install() 只认这四种 + vanilla。
const LOADER_TO_CORE_TYPE = {
    forge: 'forge', fabric: 'fabric', quilt: 'quilt', neoforge: 'neoforge'
};

/**
 * 问一行，优先复用调用方传进来的 readline。
 *
 * 不复用就必须保证「唯一消费者」——所以走 stdin_session 的临时租约，
 * 而不是再 `createInterface` 一个。后者会在 REPL / 菜单已经持有 stdin 时
 * 造成双读（用户输入 `world` 变成 `wwoorrlldd`）。
 *
 * @param {string} prompt
 * @param {object} [existingRl]
 * @returns {Promise<string>}
 */
async function askOnce(prompt, existingRl) {
    if (existingRl) {
        return new Promise(resolve => {
            existingRl.question(prompt, ans => resolve(String(ans == null ? '' : ans)));
        });
    }
    return stdinSession.ask(prompt);
}

class PackGenerator {
    constructor() {
        this.installer = new Installer();
        this.modManager = new ModManager();
        this.schemeManager = new SchemeManager();
        this.serverManager = new ServerManager();
        this.tempDir = utils.resolvePath('temp/packs');
        this.serverDir = utils.getServerDir();
        fs.ensureDirSync(this.tempDir);
    }

    /**
     * 解析整合包加载器标识（CurseForge manifest 的 minecraft.modLoaders[].id
     * 形如 fabric-0.16.10 / forge-47.3.0）。
     *
     * wow 不精确追踪加载器版本，这里按「默认版本表 → 已安装 jar 文件名推断」兜底，
     * 客户端启动器（Prism / GDLauncher / 官方）导入时会按 MC 版本再校正，
     * 关键是把 manifestType / modLoaders 字段补齐，让整合包能被正确识别。
     *
     * @param {string} loader 加载器名（forge/fabric/quilt/neoforge）
     * @param {string} serverDir 方案目录（用于扫描已安装 jar）
     * @returns {string} 形如 `fabric-0.16.10`
     */
    _resolveLoaderId(loader, serverDir) {
        const base = String(loader || 'forge').toLowerCase();
        const DEFAULT_LOADER_VERSION = {
            fabric: '0.16.10', quilt: '0.25.0', neoforge: '20.6.115', forge: '47.3.0'
        };
        let ver = DEFAULT_LOADER_VERSION[base] || 'latest';
        try {
            const files = fs.readdirSync(serverDir);
            const re = new RegExp(base + '[\\-. _](\\d[\\d.]+)', 'i');
            for (const f of files) {
                const m = f.match(re);
                if (m) { ver = m[1]; break; }
            }
        } catch (e) { /* 读不到就用默认版本 */ }
        return `${base}-${ver}`;
    }

    /**
     * 安装客户端整合包
     * @param {string} source - 整合包文件路径或 URL
     */
    async install(source, existingRl) {
        console.log(`📦 安装整合包: ${source}`);

        // 1. 下载或复制到临时目录
        const packPath = await this._preparePack(source);
        const extractDir = path.join(this.tempDir, `extract_${Date.now()}`);
        fs.ensureDirSync(extractDir);

        // 2. 解压整合包
        await this._extractZip(packPath, extractDir);
        console.log('✅ 整合包已解压');

        // 3. 解析 manifest
        const manifest = await this._parseManifest(extractDir);
        if (!manifest) {
            throw new Error('未找到可识别的整合包（需含 manifest.json / modrinth.index.json / mmc-pack.json，或含 mods/*.jar 的裸包）');
        }

        const PACK_TYPE_LABEL = {
            multimc: 'MultiMC/Prism', mcbbs: 'MCBBS/裸包', modrinth: 'Modrinth', curseforge: 'CurseForge'
        };
        console.log(`   整合包类型: ${PACK_TYPE_LABEL[manifest.packType] || '标准清单'}`);
        console.log(`   Minecraft 版本: ${manifest.minecraft}`);
        console.log(`   模组加载器: ${manifest.loader}`);
        console.log(`   远程模组: ${manifest.mods?.length || 0}${manifest.packType === 'mcbbs' ? '（随包模组安装时从 mods/ 复制）' : ''}`);

        // 4. 询问用户使用哪个存档
        const worldOption = await this._askWorldOption(existingRl);
        let worldSource = null;
        if (worldOption === 'new') {
            console.log('将创建新世界');
        } else if (worldOption === 'existing') {
            // 列出可用的存档
            const worlds = this._listWorlds();
            if (worlds.length === 0) {
                console.log('没有现有存档，将创建新世界');
            } else {
                const selected = await this._selectWorld(worlds, existingRl);
                if (selected) {
                    // V3.5.2 起方案目录已迁至项目根 scheme/，存档直接在方案目录的 world/ 下
                    worldSource = path.join(this.serverDir, 'world');
                    if (!fs.existsSync(worldSource)) {
                        worldSource = null;
                        console.log('⚠️ 存档不存在，将创建新世界');
                    }
                }
            }
        } else {
            console.log('未选择存档，将创建新世界');
        }

        // 5. 创建临时方案
        //    核心类型按加载器映射：fabric/quilt/neoforge 必须装对应服务端核心，
        //    早期只有 forge 特判、其余一律 vanilla，会让 Fabric 整合包装出纯原版核心。
        const schemeName = `pack_install_${Date.now()}`;
        const coreType = LOADER_TO_CORE_TYPE[String(manifest.loader || '').toLowerCase()] || 'vanilla';
        try {
            await this.schemeManager.create(schemeName, {
                version: manifest.minecraft,
                loader: manifest.loader,
                type: coreType
            });
        } catch (e) {
            // P0：核心安装/装配失败（含 Forge 客户端模式误用）必须报「核心安装失败」，
            // 附安装器最后 N 行与日志路径，绝不进入服务器崩溃诊断 / 删模组 / 删方案询问。
            this._reportCoreInstallFailure(e, schemeName, existingRl);
            return;
        }

        // 6. 安装模组
        // 6a. 可远程下载的模组（第三方 manifest 的 files/mods[] 带 url）
        if (manifest.mods && manifest.mods.length > 0) {
            console.log(`📥 安装 ${manifest.mods.length} 个模组...`);
            for (const mod of manifest.mods) {
                try {
                    await this.modManager.install(mod.url || mod.file, {
                        loader: manifest.loader,
                        version: manifest.minecraft,
                        deps: true
                    });
                } catch (e) {
                    console.warn(`⚠️ 模组 ${mod.name} 安装失败: ${e.message}`);
                    // 记录失败模组，稍后可能重试或跳过
                }
            }
        }
        // 6b. 随包分发（overrides/mods）的模组：直接复制进当前方案 mods/
        const overridesModsSrc = manifest.overrides
            ? path.join(extractDir, manifest.overrides, 'mods')
            : path.join(extractDir, 'mods');
        if (fs.existsSync(overridesModsSrc)) {
            const schemeModsDir = path.join(this.serverDir, 'mods');
            fs.ensureDirSync(schemeModsDir);
            fs.copySync(overridesModsSrc, schemeModsDir);
            console.log('✅ 随包模组已复制到方案 mods/');
        }

        // 6c. Modrinth 索引里「非模组」的远程文件（config / 资源包 / 脚本等）：
        // 随包文件已由 6b/7 从解压目录复制，这里只补下载链接型文件。
        if (manifest.extraFiles && manifest.extraFiles.length) {
            console.log(`📥 下载 ${manifest.extraFiles.length} 个整合包附加文件（config / 资源包等）...`);
            for (const ef of manifest.extraFiles) {
                try {
                    const dest = path.join(this.serverDir, ef.relPath);
                    fs.ensureDirSync(path.dirname(dest));
                    await this.installer.downloadFile(ef.url, dest);
                } catch (e) {
                    console.warn(`⚠️ 文件 ${ef.relPath} 下载失败: ${e.message}`);
                }
            }
        }

        // 7. 复制配置文件（优先 overrides/config，其次顶层 config）
        const contentBase = manifest.overrides
            ? path.join(extractDir, manifest.overrides)
            : extractDir;
        const configSrc = path.join(contentBase, 'config');
        if (fs.existsSync(configSrc)) {
            const configDest = path.join(this.serverDir, 'config');
            fs.copySync(configSrc, configDest);
            console.log('✅ 配置文件已复制');
        }

        // 7b. 复制其余随包内容目录（MultiMC/Prism 的 .minecraft 下常见）。
        //     CurseForge/Modrinth 的 overrides 里也可能带这些，统一处理。
        //     这些目录在方案根 / 内容根下平铺，直接同名复制到方案目录即可。
        const PACK_CONTENT_DIRS = ['resourcepacks', 'shaderpacks', 'defaultconfigs'];
        for (const dir of PACK_CONTENT_DIRS) {
            const src = path.join(contentBase, dir);
            if (!fs.existsSync(src)) continue;
            fs.copySync(src, path.join(this.serverDir, dir));
            console.log(`✅ 随包内容已复制: ${dir}`);
        }

        // 8. 复制世界（如果用户选择了现有存档）
        if (worldSource) {
            const worldDest = path.join(this.serverDir, 'world');
            if (fs.existsSync(worldDest)) fs.removeSync(worldDest);
            fs.copySync(worldSource, worldDest);
            console.log(`✅ 已使用存档: ${path.basename(worldSource)}`);
        }

        // 9. 测试启动
        console.log('🧪 正在测试服务器启动...');
        const testResult = await this._testServer();

        if (testResult.success) {
            console.log('✅ 整合包安装成功！服务器可正常启动');
            // 询问是否保留该方案
            const keep = await this._askConfirm('是否保留此方案？ (y/N): ', existingRl);
            if (keep.toLowerCase() !== 'y') {
                await this.schemeManager.delete(schemeName);
                console.log('方案已删除');
            }
            return;
        }

        // 10. 测试启动失败 = 核心安装/装配阶段失败，不是运行中崩溃。
        //     P0：模组尚未加载，删模组无效；禁止触发崩溃诊断 / 删模组 / 删方案询问。
        console.log('❌ 核心安装失败：服务端核心装配完成后测试启动未通过。');
        console.log('   当前处于安装阶段，模组尚未加载，删除模组无效。');
        console.log('   请查看安装器日志或核心装配日志定位问题: logs/latest.log');
        console.log(`安装失败。方案已保留，可查看日志后重试；如需删除请手动执行 scheme delete ${schemeName}`);
    }

    /**
     * P0：统一报告「核心安装失败」。
     *
     * 与服务器崩溃诊断严格隔离：只打印核心安装失败结论、安装器最后 N 行输出
     * 与日志路径，绝不调用 error_scanner / 建议删模组 / 询问删除方案。
     *
     * @param {Error} err 安装阶段抛出的异常（可能是 Installer.CoreInstallError）
     * @param {string} schemeName 安装中的方案名（仅供排查，不自动删除）
     * @param {object} [existingRl] 复用 readline（此处不再交互询问，保留参数兼容）
     */
    _reportCoreInstallFailure(err, schemeName, existingRl) {
        const isClientMode = !!(err && err.clientMode === true);
        const tail = (err && Array.isArray(err.tail)) ? err.tail : [];
        const logPath = (err && err.installLogPath) || path.join(this.serverDir, 'logs', 'latest.log');

        console.log('');
        if (isClientMode) {
            console.log('❌ 核心安装失败：检测到误用了客户端安装模式 / 客户端核心。');
            console.log('   服务端安装必须使用服务端模式（--installServer 或对应版本等效参数），请检查安装参数。');
        } else {
            console.log(`❌ 核心安装失败：${err && err.message ? err.message : '未知错误'}`);
        }
        if (tail.length) {
            console.log('   —— 安装器最后输出 ——');
            for (const line of tail.slice(-20)) console.log(`   ${line}`);
        }
        console.log(`   安装日志路径: ${logPath}`);
        console.log(`安装失败。方案已保留，可查看日志后重试；如需删除请手动执行 scheme delete ${schemeName}`);
    }

    /**
     * 生成客户端整合包
     */
    async generate(name, options = {}) {
        const version = options.version || config.getConfig('server.version', '1.20.1');
        const loader = (options.loader || 'forge').toLowerCase();
        const outputDir = options.output || path.join(this.tempDir, 'packs');

        console.log(`📦 生成整合包: ${name}`);
        console.log(`  版本: ${version}`);
        console.log(`  加载器: ${loader}`);

        const packDir = path.join(outputDir, name);
        fs.emptyDirSync(packDir);

        // 1. 收集模组列表，原样打进 overrides/mods（随包分发，客户端导入即可识别）
        const mods = this.modManager.listMods(loader, version);
        const overridesMods = path.join(packDir, 'overrides', 'mods');
        fs.ensureDirSync(overridesMods);
        for (const mod of mods) {
            const destPath = path.join(overridesMods, path.basename(mod.path));
            if (!fs.existsSync(destPath)) fs.copyFileSync(mod.path, destPath);
        }

        // 2. 复制配置文件到 overrides/config
        const configSrc = path.join(this.serverDir, 'config');
        if (fs.existsSync(configSrc)) {
            fs.copySync(configSrc, path.join(packDir, 'overrides', 'config'));
        }

        // 3. 生成符合 CurseForge 规范的 manifest.json
        //    manifestType / manifestVersion / minecraft.modLoaders / overrides
        //    为客户端启动器（Prism / GDLauncher / 官方）识别整合包的必备字段。
        //    模组走 overrides/mods 随包分发，故 files（CurseForge 远程解析项）留空。
        const loaderId = this._resolveLoaderId(loader, this.serverDir);
        const manifest = {
            manifestType: 'minecraftModpack',
            manifestVersion: 1,
            name,
            version: '1.0.0',
            author: 'wow',
            minecraft: {
                version,
                modLoaders: [{ id: loaderId, primary: true }]
            },
            files: [],
            overrides: 'overrides'
        };
        fs.writeFileSync(path.join(packDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

        // 4. 打包成 ZIP
        const zipPath = path.join(outputDir, `${name}.zip`);
        if (fs.existsSync(zipPath)) fs.removeSync(zipPath);
        await this._zipDirectory(packDir, zipPath);

        console.log(`✅ 整合包已生成: ${zipPath}`);
        console.log(`   模组 ${mods.length} 个已随包打包（overrides/mods），客户端导入即可识别`);
        return zipPath;
    }

    // ==================== 辅助方法 ====================

    /**
     * 准备整合包（下载或复制到临时目录）
     */
    async _preparePack(source) {
        if (source.startsWith('http://') || source.startsWith('https://')) {
            const fileName = path.basename(source);
            const destPath = path.join(this.tempDir, fileName);
            await this.installer.downloadFile(source, destPath);
            return destPath;
        } else {
            if (!fs.existsSync(source)) {
                throw new Error(`文件不存在: ${source}`);
            }
            return source;
        }
    }

    /**
     * 解压 ZIP
     */
    _extractZip(zipPath, destDir) {
        return new Promise((resolve, reject) => {
            const AdmZip = require('adm-zip');
            try {
                const zip = new AdmZip(zipPath);
                zip.extractAllTo(destDir, true);
                resolve();
            } catch (e) {
                reject(new Error(`解压 ZIP 失败: ${e.message}`));
            }
        });
    }

    /**
     * 解析 manifest（CurseForge manifest.json / Modrinth modrinth.index.json /
     * MultiMC·Prism mmc-pack.json）。
     *
     * 检测顺序：MultiMC/Prism 优先——因为它的 mmc-pack.json 可能藏在子目录，
     * 且不会与 CF/MR 的清单文件共存，先判定它可避免误落在顶层 config 上。
     * MCBBS 裸包（无清单、模组直接塞在 mods/）作为最后兜底。
     */
    async _parseManifest(extractDir) {
        const mmc = this._detectAndParseMultiMC(extractDir);
        if (mmc) return mmc;

        const possibleFiles = ['manifest.json', 'modpack.json', 'pack.json', 'modrinth.index.json'];
        for (const file of possibleFiles) {
            const manifestPath = path.join(extractDir, file);
            if (!fs.existsSync(manifestPath)) continue;
            const data = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

            // —— Modrinth mrpack 格式（modrinth.index.json）——
            if (this._isModrinthIndex(data)) {
                return this._parseModrinthIndex(data);
            }

            // —— CurseForge 规范：minecraft.version + minecraft.modLoaders[].id ——
            const mc = data.minecraft || data.version || '1.20.1';
            const mcVersion = (typeof mc === 'string') ? mc : (mc.version || '1.20.1');
            // modLoaders id 形如 fabric-0.16.10 / forge-47.3.0 → 取前缀作为加载器名。
            // 标准 CF 清单把加载器写在 minecraft.modLoaders[]，旧格式/第三方在顶层 modLoaders，
            // 两处都兼容（早期只读顶层，导致标准 fabric 包被误判为 forge）。
            const cfLoaders = (mc && Array.isArray(mc.modLoaders) && mc.modLoaders) ||
                (Array.isArray(data.modLoaders) && data.modLoaders) || [];
            const rawLoader = data.loader || (cfLoaders[0] && cfLoaders[0].id) || data.modLoader || 'forge';
            const loader = String(rawLoader).split('-')[0] || 'forge';
            // 随包分发的模组/配置目录（CF 规范用 overrides；旧格式平铺在顶层）
            const overrides = data.overrides || null;
            // 可远程下载的模组（第三方 manifest 可能带 url；wow 生成的包 files 留空）
            const mods = (data.mods || data.files || []).filter(m => m && (m.url || m.file || m.projectID));
            return { minecraft: mcVersion, loader, mods, overrides, config: data.config || {}, extraFiles: [] };
        }

        // 兜底：MCBBS / 无清单裸包（模组直接塞在 mods/ 里）
        return this._detectAndParseBarePack(extractDir);
    }

    // ==================== MultiMC / Prism 整合包 ====================

    /**
     * 检测并解析 MultiMC / Prism 实例包。
     *
     * 判定特征：压缩包内存在 `mmc-pack.json`（可位于根目录，也可位于一层子目录，
     * 甚至更深——Prism 导出包常见「实例名/mmc-pack.json」结构），且 JSON 顶层
     * 带 `components[]`。兼容伴随的 `instance.cfg`（仅用于取实例名，不做强依赖）。
     *
     * 内容目录：MultiMC/Prism 把 mods/config/resourcepacks 等放在 `.minecraft/`
     * 或 `minecraft/` 下（相对实例根）；部分导出包直接平铺在实例根。这里把
     * 内容根归一化为「相对 extractDir 的路径」，作为 overrides 返回，让 install()
     * 现有的 `overrides/mods`、`overrides/config` 复制逻辑直接复用。
     *
     * @param {string} extractDir 整合包解压根目录
     * @returns {object|null} 归一化内部结构；非 MultiMC 包返回 null
     */
    _detectAndParseMultiMC(extractDir) {
        const root = this._findMultiMCRoot(extractDir, 0);
        if (!root) return null;

        let data;
        try {
            data = JSON.parse(fs.readFileSync(root.packFile, 'utf8'));
        } catch (e) {
            throw new Error(`MultiMC/Prism mmc-pack.json 解析失败: ${e.message}`);
        }
        if (!data || !Array.isArray(data.components)) return null;

        // 版本：优先 net.minecraft 组件的 version，其次 cachedVersion。
        const components = data.components;
        const mcComp = components.find(c => c && c.uid === 'net.minecraft');
        let mcVersion = mcComp && (mcComp.version || mcComp.cachedVersion);
        if (!mcVersion) {
            // 兜底：从 instance.cfg 或任意组件的 cachedRequires 里找 net.minecraft 版本
            const cfg = this._readInstanceCfg(root.instanceDir);
            mcVersion = cfg.MCVersion || null;
        }
        if (!mcVersion) {
            throw new Error('MultiMC/Prism 整合包缺少 net.minecraft 版本，无法识别 Minecraft 版本');
        }

        // 加载器：按 uid 映射；跳过 net.minecraft 及未知 uid。
        let loader = null;
        for (const c of components) {
            if (!c || !c.uid || c.uid === 'net.minecraft') continue;
            const mapped = MMC_LOADER_UIDS[String(c.uid).toLowerCase()];
            if (mapped) { loader = mapped; break; }
        }
        if (!loader) loader = 'forge'; // 无加载器组件时按 forge 兜底（与其余格式一致性）

        // 内容根：优先实例根下的 .minecraft / minecraft 子目录（含 mods/config 者）。
        const contentRoot = this._findMMCContentRoot(root.instanceDir);
        const overrides = this._toRelPath(extractDir, contentRoot);

        return {
            minecraft: String(mcVersion),
            loader,
            mods: [],
            overrides,
            config: {},
            extraFiles: [],
            inZipFiles: [],
            packType: 'multimc'
        };
    }

    /**
     * 在目录树中查找 mmc-pack.json（限制深度，避免误扫整个临时目录）。
     * @returns {{packFile: string, instanceDir: string}|null}
     */
    _findMultiMCRoot(dir, depth) {
        if (depth > 2) return null;
        let entries;
        try { entries = fs.readdirSync(dir); } catch (e) { return null; }
        if (entries.includes('mmc-pack.json')) {
            return { packFile: path.join(dir, 'mmc-pack.json'), instanceDir: dir };
        }
        for (const name of entries) {
            const sub = path.join(dir, name);
            try {
                if (!fs.statSync(sub).isDirectory()) continue;
            } catch (e) { continue; }
            const found = this._findMultiMCRoot(sub, depth + 1);
            if (found) return found;
        }
        return null;
    }

    /**
     * 找 MultiMC/Prism 实例的内容目录（.minecraft / minecraft），
     * 都不存在则回退到实例根本身。
     */
    _findMMCContentRoot(instanceDir) {
        for (const name of ['.minecraft', 'minecraft']) {
            const candidate = path.join(instanceDir, name);
            if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
                return candidate;
            }
        }
        return instanceDir;
    }

    /**
     * 读取 instance.cfg（INI 风格 key=value），失败返回空对象。
     */
    _readInstanceCfg(instanceDir) {
        const cfgPath = path.join(instanceDir, 'instance.cfg');
        const out = {};
        if (!fs.existsSync(cfgPath)) return out;
        try {
            const lines = fs.readFileSync(cfgPath, 'utf8').split(/\r?\n/);
            for (const line of lines) {
                const m = line.match(/^\s*([A-Za-z0-9_.-]+)\s*=\s*(.*)$/);
                if (m) out[m[1]] = m[2].trim();
            }
        } catch (e) { /* 读不到就算了 */ }
        return out;
    }

    /** 绝对路径 → 相对 extractDir 的正斜杠路径（用于 overrides 语义）。 */
    _toRelPath(baseDir, target) {
        const rel = path.relative(baseDir, target).split(path.sep).join('/');
        return rel || '.';
    }

    // ==================== MCBBS / 裸包（无清单，模组直接塞在包内） ====================

    /**
     * 检测并解析「裸包」整合包（MCBBS 常见形态）。
     *
     * 这类包没有 manifest.json / mmc-pack.json 等任何清单，作者只是把客户端
     * 的 mods / config / resourcepacks 等目录直接打包进 ZIP，甚至外面再套一层
     * 以整合包命名的子目录。旧版 _parseManifest 找不到清单就返回 null，
     * 导致「wow 不能识别」。这里作为最后兜底：只要找到含 .jar 的 mods 目录，
     * 就认定是裸包，并从文件名 / 目录名推断 MC 版本与加载器。
     *
     * 判定优先级（避免误判普通压缩包）：
     *   1. 必须存在含 .jar 的 mods 目录（可能位于多级子目录）；
     *   2. MC 版本从 version.json / 目录名 / jar 名 / 说明文本 里提取；
     *   3. 加载器从 jar 名关键词（fabric-api / forge / neoforge 等）推断，
     *      取出现次数最多的，兜底 forge。
     *
     * @returns {object|null} 归一化内部结构；找不到 mods/*.jar 返回 null
     */
    _detectAndParseBarePack(extractDir) {
        const found = this._findBareModsDir(extractDir, 0);
        if (!found) return null;

        const { modsDir, contentRoot, jarFiles } = found;
        const loader = this._inferBareLoader(jarFiles, contentRoot);
        const mcVersion = this._inferBareVersion(extractDir, contentRoot, jarFiles);
        const overrides = this._toRelPath(extractDir, contentRoot);

        return {
            minecraft: mcVersion,
            loader,
            mods: [],               // 随包 jar 由 install() 6b 从 overrides/mods 复制
            overrides,
            config: {},
            extraFiles: [],
            inZipFiles: [],
            packType: 'mcbbs'
        };
    }

    /**
     * 递归查找含 .jar 的 mods 目录（限深 3），返回内容根与 mods 绝对路径。
     * 内容根 = mods 目录的父目录，作为 overrides 语义使用。
     */
    _findBareModsDir(dir, depth) {
        if (depth > 3) return null;
        let entries;
        try { entries = fs.readdirSync(dir); } catch (e) { return null; }

        // 本层直接有 mods/ 且里面是 jar → 命中
        if (entries.includes('mods')) {
            const modsDir = path.join(dir, 'mods');
            try {
                if (fs.statSync(modsDir).isDirectory()) {
                    const jars = fs.readdirSync(modsDir).filter(f => /\.jar$/i.test(f));
                    if (jars.length) {
                        return { modsDir, contentRoot: dir, jarFiles: jars };
                    }
                }
            } catch (e) { /* 继续深入 */ }
        }
        // 向下递归：.minecraft / minecraft / 其它子目录（兼容外面套一层整合包名）
        for (const name of entries) {
            const sub = path.join(dir, name);
            try {
                if (!fs.statSync(sub).isDirectory()) continue;
            } catch (e) { continue; }
            const found = this._findBareModsDir(sub, depth + 1);
            if (found) return found;
        }
        return null;
    }

    /**
     * 从 jar 文件名推断加载器，取关键词出现次数最多的；兜底 forge。
     * 关键词顺序体现优先级：neoforge 含 forge，须先判定，否则会被 forge 抢走。
     */
    _inferBareLoader(jarFiles, contentRoot) {
        const KEYWORDS = [
            ['neoforge', /neoforge/i],
            ['fabric', /fabric/i],
            ['quilt', /quilt/i],
            ['forge', /forge/i]
        ];
        const score = { neoforge: 0, fabric: 0, quilt: 0, forge: 0 };
        for (const jar of jarFiles) {
            // 一个 jar 只归给「第一个」命中的关键词：neoforge 含 forge 子串，
            // 若重复计分会让 forge 反超 neoforge。KEYWORDS 已按具体度降序排列。
            for (const [name, re] of KEYWORDS) {
                if (re.test(jar)) { score[name] += 1; break; }
            }
        }
        // 兜底信号：内容根下若有明确加载器 jar（如 fabric-server-launch.jar）
        try {
            const top = fs.readdirSync(contentRoot);
            for (const f of top) {
                if (/fabric-server-launch\.jar$/i.test(f)) score.fabric += 3;
                if (/quilt-server-launch\.jar$/i.test(f)) score.quilt += 3;
                if (/^forge-[\d.]+-[\d.]+\.jar$/i.test(f)) score.forge += 3;
            }
        } catch (e) { /* 忽略 */ }

        let best = 'forge', bestScore = 0;
        for (const [name] of KEYWORDS) {
            if (score[name] > bestScore) { best = name; bestScore = score[name]; }
        }
        return best;
    }

    /**
     * 推断 MC 版本，按置信度递减：
     *   1. 内容根或解压根的 version.json / versions.json / *.json 里的 "version"/"id"；
     *   2. 目录名中的 1.x.x（如 1.20.1-forge、整合包名_1.20.1）；
     *   3. jar 名中的 1.x.x（取出现次数最多）；
     *   4. 说明文本（README*.txt / 说明*.txt）中的 1.x.x；
     *   5. 兜底 config 的 server.version，再兜底 1.20.1。
     */
    _inferBareVersion(extractDir, contentRoot, jarFiles) {
        const MC_RE = /\b1\.\d{1,2}(?:\.\d{1,2})?\b/;
        const pick = (text) => {
            const m = String(text || '').match(MC_RE);
            return m ? m[0] : null;
        };

        // 1. 版本描述 json
        const versionFiles = ['version.json', 'versions.json', 'mcmod.info', 'pack.json'];
        for (const base of [contentRoot, extractDir]) {
            for (const vf of versionFiles) {
                const p = path.join(base, vf);
                if (!fs.existsSync(p)) continue;
                try {
                    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
                    const v = pick(data.version || data.id || data.mcVersion || data.gameVersion);
                    if (v) return v;
                } catch (e) { /* 非法 json 跳过 */ }
            }
        }

        // 2. 目录名（解压根第一层 + 内容根第一层）
        for (const base of [extractDir, contentRoot]) {
            try {
                for (const name of fs.readdirSync(base)) {
                    const v = pick(name);
                    if (v) return v;
                }
            } catch (e) { /* 忽略 */ }
        }

        // 3. jar 名，取众数
        const counts = {};
        for (const jar of jarFiles) {
            const v = pick(jar);
            if (v) counts[v] = (counts[v] || 0) + 1;
        }
        const ranked = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
        if (ranked.length) return ranked[0];

        // 4. 说明文本
        try {
            for (const f of fs.readdirSync(extractDir)) {
                if (!/\.(txt|md)$/i.test(f)) continue;
                const v = pick(fs.readFileSync(path.join(extractDir, f), 'utf8'));
                if (v) return v;
            }
        } catch (e) { /* 忽略 */ }

        // 5. 兜底
        try {
            const v = pick(config.getConfig('server.version', '1.20.1'));
            if (v) return v;
        } catch (e) { /* 忽略 */ }
        return '1.20.1';
    }

    /**
     * 判定是否为 Modrinth mrpack 索引（modrinth.index.json）。
     * 特征：含 formatVersion 且 game === 'minecraft'，依赖写在 dependencies 里。
     */
    _isModrinthIndex(data) {
        return !!(data && typeof data.formatVersion !== 'undefined' &&
            data.game === 'minecraft' && data.dependencies && typeof data.dependencies === 'object');
    }

    /**
     * 解析 Modrinth mrpack 索引（modrinth.index.json）为内部统一结构。
     *
     * Modrinth 与 CurseForge 关键差异：
     *   - 版本/加载器写在 `dependencies`（minecraft + fabric/forge/quilt/neoforge），
     *     而非 minecraft.modLoaders[]。
     *   - 文件在 `files[]`，每条带 `path`（相对方案根，如 mods/a.jar）与
     *     `downloads[]`（远程直链）；无下载链接的文件随包内嵌于解压目录，
     *     由 install() 的 6b/7 兜底复制，本解析器只处理远程链接型文件。
     *
     * 归一化结果：`mods` = 带下载链接的模组（交给 install 6a 远程安装）；
     * `extraFiles` = 其余带下载链接的文件（config / 资源包等，install 6c 下载）。
     *
     * @param {object} data 已解析的 modrinth.index.json
     * @returns {object} 与 CurseForge 解析一致的内部结构
     */
    _parseModrinthIndex(data) {
        const deps = data.dependencies || {};
        const mcVersion = deps.minecraft ||
            (typeof data.version === 'string' ? data.version : '1.20.1');
        // 加载器：dependencies 里除 minecraft 外的已知加载器键（按优先级取第一个命中的）
        const LOADER_KEYS = ['neoforge', 'forge', 'fabric', 'quilt'];
        let loader = 'forge';
        for (const k of LOADER_KEYS) {
            if (deps[k]) { loader = k; break; }
        }

        const files = Array.isArray(data.files) ? data.files : [];
        const isModPath = (p) => /^mods[\\/][^\\/]+$/i.test(p) || /\.jar$/i.test(p);
        const mods = [];
        const extraFiles = [];
        for (const f of files) {
            if (!f || !f.path) continue;
            const rel = String(f.path).replace(/\\/g, '/');
            const dl = Array.isArray(f.downloads) ? f.downloads : [];
            if (!dl.length) continue; // 无下载链接的随包文件由 6b/7 从解压目录复制
            if (isModPath(rel)) {
                mods.push({ name: path.basename(rel), url: dl[0], file: rel });
            } else {
                extraFiles.push({ relPath: rel, url: dl[0], size: f.fileSize || 0 });
            }
        }
        return { minecraft: mcVersion, loader, mods, overrides: null, config: {}, extraFiles, inZipFiles: [] };
    }

    /**
     * 询问存档选项
     */
    async _askWorldOption(existingRl) {
        // existingRl 由调用方（交互菜单 / TUI）传入时直接复用；
        // 否则走 stdin_session 的临时租约，保证不会与已有消费者并存。
        const answer = await askOnce('选择存档: (1) 新建 (2) 使用现有存档 (默认: 新建): ', existingRl);
        return answer.trim() === '2' ? 'existing' : 'new';
    }

    /**
     * 列出可用的存档
     */
    _listWorlds() {
        const worldsDir = path.join(this.serverDir, 'worlds');
        if (!fs.existsSync(worldsDir)) return [];
        return fs.readdirSync(worldsDir).filter(f => fs.statSync(path.join(worldsDir, f)).isDirectory());
    }

    /**
     * 选择存档
     */
    async _selectWorld(worlds, existingRl) {
        console.log('可用存档:');
        for (let i = 0; i < worlds.length; i++) {
            console.log(`  ${i + 1}. ${worlds[i]}`);
        }
        const answer = await askOnce('请输入编号 (默认: 1): ', existingRl);
        const idx = parseInt(answer) - 1;
        if (idx >= 0 && idx < worlds.length) return worlds[idx];
        return worlds[0];
    }

    /**
     * 测试服务器启动
     */
    _testServer() {
        return new Promise((resolve) => {
            const server = new ServerManager();
            // P0：这次启动属于「核心安装/装配阶段的测试启动」，退出码非 0 是
            // 核心安装失败，不是运行中崩溃。置抑制标记，避免 server.js 的 exit
            // 状态机触发 error_scanner 误报（未匹配错误 / 建议删模组 / 询问删方案）。
            server._suppressCrashDiagnosis = true;
            // 启动服务器，等待一段时间检测是否崩溃
            server.start('1G').then(() => {
                // 等待10秒，检测进程是否存在
                setTimeout(() => {
                    const running = server.isRunning();
                    if (running) {
                        // 停止服务器
                        server.stop().then(() => {
                            resolve({ success: true });
                        }).catch(() => {
                            server.kill();
                            resolve({ success: true });
                        });
                    } else {
                        resolve({ success: false });
                    }
                }, 10000);
            }).catch(() => {
                resolve({ success: false });
            });
        });
    }

    /**
     * 分析日志找出不兼容模组
     */
    async _analyzeLogAndFindIncompatible() {
        const logFile = path.join(this.serverDir, 'logs', 'latest.log');
        if (!fs.existsSync(logFile)) {
            return [];
        }
        const content = fs.readFileSync(logFile, 'utf8');
        const lines = content.split('\n');
        const incompatible = [];
        // 常见的模组不兼容错误模式
        const patterns = [
            /Caused by: java.lang.ClassNotFoundException: (\w+)/,
            /Error loading mod: (\w+)/,
            /Mod (\w+) requires/,
            /Conflict with mod (\w+)/
        ];
        for (const line of lines) {
            for (const pattern of patterns) {
                const match = line.match(pattern);
                if (match && match[1]) {
                    const modName = match[1];
                    if (!incompatible.includes(modName)) {
                        incompatible.push(modName);
                    }
                }
            }
        }
        return incompatible;
    }

    /**
     * 询问确认
     */
    async _askConfirm(prompt, existingRl) {
        return askOnce(prompt, existingRl);
    }

    /**
     * 打包目录为 ZIP
     */
    _zipDirectory(dirPath, zipPath) {
        return new Promise((resolve, reject) => {
            const AdmZip = require('adm-zip');
            try {
                const zip = new AdmZip();
                zip.addLocalFolder(dirPath);
                zip.writeZip(zipPath);
                resolve();
            } catch (e) {
                reject(e);
            }
        });
    }
}

module.exports = PackGenerator;