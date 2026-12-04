/**
 * 方案管理模块 - 模板模式实现
 * - 方案创建（自动判定资源重合状态）
 * - 方案切换（自动补齐/瘦身）
 * - 方案状态管理（minimal/partial/full）
 * - 资源池引用计数
 * - 自动清理未被引用的pool资源
 */

const fs = require('fs-extra');
const path = require('path');
const crypto = require('crypto');
const yaml = require('js-yaml');
const utils = require('./utils');
const config = require('./config');
const Installer = require('./installer');
const ModManager = require('./mod_manager');
const ServerManager = require('./server');
const tarGz = require('./tar_gz');

// 资源状态常量
const STATE = {
    MINIMAL: 'minimal',   // 所有资源都在pool中
    PARTIAL: 'partial',   // 部分资源在pool中
    FULL: 'full'          // 所有资源都在方案目录中（无pool引用）
};

/**
 * 安装器型加载器：核心由官方 installer 生成，依赖 libraries/ 与启动脚本，
 * 不能只靠 pool 里的单个核心文件启动。创建方案时必须仍走安装器流程。
 */
const MOD_LOADER_TYPES = new Set(['forge', 'neoforge', 'fabric', 'quilt']);

/**
 * Bukkit 系核心：只有这些类型才需要 bukkit.yml / spigot.yml。
 * V3.9.x 修复祖传 bug：纯净端（vanilla/forge/neoforge/fabric/quilt）过去也被无条件
 * 生成这两份文件，会让 Fabric/Forge 误判运行环境、引发插件加载器冲突。
 */
const BUKKIT_CONFIG_TYPES = new Set(['paper', 'purpur', 'leaves', 'spigot', 'bukkit', 'mohist', 'catserver']);

class SchemeManager {
    constructor() {
        this.schemesDir = utils.resolvePath('../scheme');
        this.poolDir = utils.getPoolPath();
        this.poolIndexPath = path.join(this.poolDir, 'index.yaml');
        this.serverDir = utils.getServerDir();
        this.installer = new Installer();
        this.modManager = new ModManager();
        this.serverManager = new ServerManager();
        this.autoScheme = config.getConfig('auto_scheme', true);

        // 确保目录存在
        fs.ensureDirSync(this.schemesDir);
        fs.ensureDirSync(this.poolDir);
        fs.ensureDirSync(path.join(this.poolDir, 'cores'));
        fs.ensureDirSync(path.join(this.poolDir, 'mods'));
        fs.ensureDirSync(path.join(this.poolDir, 'plugins'));
        fs.ensureDirSync(this.serverDir);

        // 初始化pool索引
        this.poolIndex = this._loadPoolIndex();
        this.currentScheme = this._getCurrentScheme();
    }

    // ==================== 核心方法 ====================

    /**
     * 创建新方案（自动判定资源重合状态）
     */
    async create(name, options = {}) {
        const {
            version = '1.20.1',
            loader = 'forge',
            type = 'vanilla',
            build = null,
            fromPack = null  // 从整合包导入
        } = options;

        // 0. 方案名安全校验（必须在建任何目录之前）
        //    空名会让 path.join 落到 scheme 根、`..` 会逃到项目根，
        //    两者都会造成「方案目录不在 scheme/<名字>」的经典事故。
        const schemePath = this._getSchemePath(name);
        if (fs.existsSync(schemePath)) {
            throw new Error(`方案 ${name} 已存在（目录: ${schemePath}）`);
        }

        console.log(`📦 创建方案: ${name}`);
        console.log(`  版本: ${version}`);
        console.log(`  加载器: ${loader}`);
        console.log(`  核心类型: ${type}`);

        // 1. 创建方案目录（严格隔离在 scheme/<名字>/ 内）
        fs.ensureDirSync(schemePath);
        fs.ensureDirSync(path.join(schemePath, 'world'));
        fs.ensureDirSync(path.join(schemePath, 'config'));
        fs.ensureDirSync(path.join(schemePath, 'logs'));
        fs.ensureDirSync(path.join(schemePath, 'mods'));
        fs.ensureDirSync(path.join(schemePath, 'plugins'));

        // 2. 安装/获取服务端核心
        // V3.5.6：核心安装失败时必须回滚已创建的目录，否则会留下一个没有
        // scheme.yaml、没有核心 jar 的残缺方案，在 scheme list 中显示为「已损坏」。
        let corePath;
        let coreHash;
        let reusedPoolCore = null;
        // V3.5.8：核心的「方案内相对路径」。现代 Forge/NeoForge 的核心不在方案根目录，
        // 而在 libraries/net/minecraftforge/forge/<mc>-<ver>/ 里，甚至只有 args.txt。
        // 旧实现只存 path.basename(corePath)，瘦身后从 pool 补回会落到根目录，
        // 于是「切换方案后核心路径找错」。这里记录相对安装目录的完整相对路径。
        let coreRel;
        try {
            if (fromPack) {
                // 从整合包复制核心
                corePath = await this._installCoreFromPack(fromPack, schemePath);
                coreRel = path.relative(schemePath, corePath).split(path.sep).join('/');
            } else {
                // V3.6.2：优先复用 pool——同 type/version 的核心已经在池里，
                // 就不再下载一遍（直连类型的核心是单文件，复制即可用）。
                // 安装器型（forge 等）由 materializePoolCore 内部拒绝，
                // 仍走安装器流程（其会复用 pool 中的原版核心，见 installer）。
                reusedPoolCore = this.materializePoolCore(type, version, schemePath);
                if (reusedPoolCore) {
                    corePath = reusedPoolCore.corePath;
                    coreRel = reusedPoolCore.coreRel;
                    console.log(`♻️  复用 pool 中的核心: ${coreRel}` +
                        `（${(reusedPoolCore.size / 1024 / 1024).toFixed(1)} MB，跳过下载）`);
                } else {
                    corePath = await this.installer.install(type, version, build, schemePath);
                    coreRel = path.relative(schemePath, corePath).split(path.sep).join('/');
                }
            }
            coreHash = reusedPoolCore ? reusedPoolCore.hash : await this._computeHash(corePath);
        } catch (e) {
            try {
                if (fs.existsSync(schemePath)) fs.removeSync(schemePath);
                console.log(`⚠️ 核心安装失败，已回滚方案目录: ${schemePath}`);
            } catch (cleanErr) {
                console.log(`⚠️ 回滚方案目录失败，请手动删除: ${schemePath}（${cleanErr.message}）`);
            }
            throw new Error(`创建方案 ${name} 失败: ${e.message}`);
        }

        // 3. 检查核心是否在pool中
        //    注意：必须把「原本就在池中」和「刚刚入池」区分开再合并成最终状态，
        //    旧实现只记录入池前的判断，导致新建方案明明已共享核心、元数据却写
        //    in_pool: false，后续 prune/cleanPool 的引用计数对不上。
        const coreWasInPool = this._isResourceInPool(coreHash);

        // 4. 复制核心到pool（如果不在）
        if (!coreWasInPool) {
            await this._addToPool(corePath, 'cores', `${type}/${version}`, coreHash, coreRel);
        }
        const coreInPool = true; // 执行到这里，核心一定已在池中
        const corePoolRel = this.poolIndex.resources[coreHash] || null;

        // 5. 收集模组列表（初始为空）
        const mods = [];
        const plugins = [];

        // 5.1 Fabric 方案自动装配 Fabric API（V3.5.11）
        // 绝大多数 Fabric 模组硬依赖 Fabric API，空方案启动即缺依赖。
        // 整合包导入（fromPack）通常自带 Fabric API，不重复装配。
        // 解析/下载失败只警告不阻断建方案（与「自更新失败不阻断启动」同一原则）。
        if (!fromPack && String(loader).toLowerCase() === 'fabric') {
            const fabricApi = await this._autoInstallFabricApi(schemePath, version);
            if (fabricApi) mods.push(fabricApi);
        }

        // 6. 生成默认配置文件（按核心类型白名单：纯净端不生成 bukkit.yml/spigot.yml）
        this._generateDefaultFiles(schemePath, version, type);

        // 7. 判定方案状态（模组端一律 FULL，不做拆分入池）
        const state = this._determineInitialState(mods, plugins, type);

        // 8. 保存方案元数据
        const meta = {
            name,
            version,
            loader,
            type,
            build: build || null,
            state,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            compatibility: {
                java: this._getRequiredJava(version),
                loaders: [loader]
            },
            resources: {
                core: {
                    // file 记录「相对方案根目录」的完整路径（V3.5.8）。老方案里是纯文件名，
                    // 读取端兼容处理（见 _resolveCoreTarget）。
                    file: coreRel || path.basename(corePath),
                    hash: coreHash,
                    in_pool: coreInPool,
                    pool_path: corePoolRel
                },
                mods: [],
                plugins: []
            },
            unique_resources: [],  // 方案独有资源列表
            world: {
                exists: false,
                size: 0
            }
        };

        // 记录模组资源
        for (const mod of mods) {
            const modHash = await this._computeHash(mod.path);
            const inPool = this._isResourceInPool(modHash);
            meta.resources.mods.push({
                file: path.basename(mod.path),
                hash: modHash,
                in_pool: inPool,
                pool_path: inPool ? this._getPoolPathByHash(modHash) : null,
                mod_name: mod.name || path.basename(mod.path),
                version: mod.version || 'unknown'
            });
        }

        // 记录插件资源
        for (const plugin of plugins) {
            const pluginHash = await this._computeHash(plugin.path);
            const inPool = this._isResourceInPool(pluginHash);
            meta.resources.plugins.push({
                file: path.basename(plugin.path),
                hash: pluginHash,
                in_pool: inPool,
                pool_path: inPool ? this._getPoolPathByHash(pluginHash) : null,
                extension_name: plugin.name || path.basename(plugin.path)
            });
        }

        this._saveSchemeMeta(name, meta);

        console.log(`✅ 方案 ${name} 创建完成`);
        console.log(`  状态: ${state}`);
        console.log(`  核心: ${meta.resources.core.file} (${coreInPool ? '共享' : '独有'})`);
        console.log(`  模组: ${mods.length} 个`);
        console.log(`  插件: ${plugins.length} 个`);

        // 自动切换到新方案（如果auto_scheme启用）
        if (this.autoScheme) {
            await this.switch(name);
        } else if (!config.getConfig('server.scheme', null)) {
            // 没开自动接管、但当前压根没有激活方案（首次使用）。
            // 此时若不登记，server start 会因为没有方案而落到回退目录，
            // 用户看到的就是「刚建好的方案没生效、核心找不到」。
            // 只写指向关系，不做补齐/瘦身（那是 auto_scheme 的职责）。
            this.currentScheme = name;
            config.setConfig('server.scheme', name);
            config.setConfig('server.version', version);
            console.log(`📌 已登记为当前方案（auto_scheme 关闭，未做资源补齐）: ${name}`);
        }

        return name;
    }

    /**
     * V3.5.11：Fabric 方案自动装配 Fabric API。
     * 绝大多数 Fabric 模组硬依赖 Fabric API，空方案启动即缺依赖。
     * 这里按 MC 版本从 Modrinth（项目 P7dR8mSH = fabric-api）解析最新兼容版本，
     * 装入方案 mods/ 并同步入资源池（与模组安装路径一致，切换方案时可补齐/瘦身）。
     * 解析或下载失败只警告、返回 null，绝不阻断方案创建。
     *
     * @param {string} schemePath 新方案目录
     * @param {string} mcVersion  Minecraft 版本
     * @returns {Promise<{path:string,name:string,version:string}|null>}
     */
    async _autoInstallFabricApi(schemePath, mcVersion) {
        const FABRIC_API_PROJECT = 'P7dR8mSH'; // Modrinth: fabric-api
        const modsDir = path.join(schemePath, 'mods');
        fs.ensureDirSync(modsDir);
        try {
            const modSearch = require('./mod_search');
            const file = await modSearch.pickModrinthFile(FABRIC_API_PROJECT, 'fabric', mcVersion);
            if (!file || !file.url) {
                console.log('  ⚠️ 未找到适配当前版本的 Fabric API，跳过自动装配');
                return null;
            }
            const dest = path.join(modsDir, file.filename);
            if (fs.existsSync(dest)) {
                console.log(`  Fabric API 已存在: ${file.filename}`);
            } else {
                console.log(`  🧩 正在获取 Fabric API (${file.version_number})...`);
                await this.modManager._downloadMod(file.url, dest);
            }
            // 入池共享，供切换方案时补齐/瘦身（与 create() 中核心入池同一机制；
            // 池内布局与 ModManager.getModStoragePath 一致：mods/<loader>/<版本>/<文件名>）
            const modHash = await this._computeHash(dest);
            if (!this._isResourceInPool(modHash)) {
                await this._addToPool(dest, 'mods', `fabric/${mcVersion}`, modHash, file.filename);
            }
            console.log(`  ✅ Fabric API 已自动装配: ${file.filename}`);
            return { path: dest, name: 'Fabric API', version: file.version_number };
        } catch (e) {
            console.log(`  ⚠️ Fabric API 自动装配失败（不影响方案创建）: ${e.message}`);
            return null;
        }
    }

    /**
     * 切换方案（自动补齐/瘦身）
     */
    async switch(name) {
        if (!this._schemeExists(name)) {
            throw new Error(`方案 ${name} 不存在`);
        }

        if (this.currentScheme === name) {
            // 幂等：内存说是当前方案，但 wow.yaml 可能被手改/回滚过。
            // 旧实现直接 return，配置与磁盘就此长期不一致，start 时按配置走会找错目录。
            if (config.getConfig('server.scheme', null) !== name) {
                config.setConfig('server.scheme', name);
                config.setConfig('server.version', this._loadSchemeMeta(name).version);
                console.log(`已修正 wow.yaml: server.scheme => ${name}`);
            }
            console.log(`已是当前方案: ${name}`);
            return;
        }

        console.log(`🔄 切换到方案: ${name}`);

        // 1. 如果auto_scheme启用，先补齐目标方案
        if (this.autoScheme) {
            const meta = this._loadSchemeMeta(name);
            if (meta.state !== STATE.FULL) {
                await this._materializeScheme(name);
            }
        }

        // 2. V3.4.x 起：服务器直接在方案目录内运行（见 utils.getServerDir），
        //    不再把方案复制到 server/ 目录，因此切换方案无需备份/清空/复制 server 目录。
        //    step 1 已确保目标方案补齐为可运行的完整实例（FULL）。

        // 3. 更新当前方案记录
        const oldScheme = this.currentScheme;
        this.currentScheme = name;
        config.setConfig('server.scheme', name);
        config.setConfig('server.version', this._loadSchemeMeta(name).version);

        console.log(`✅ 已切换到方案: ${name}`);

        // 4. 如果auto_scheme启用，瘦身旧方案
        //    旧方案可能已经被手工删掉 / 目录被挪走，而 wow.yaml 仍指向它。
        //    这种情况绝不能让 switch 抛错——切换的目标是「能用新方案」，
        //    清理旧方案只是副作用。
        if (this.autoScheme && oldScheme && oldScheme !== name) {
            if (!this._schemeExists(oldScheme)) {
                console.log(`⚠️  旧方案 ${oldScheme} 已不存在，跳过瘦身`);
            } else {
                try {
                    await this._pruneScheme(oldScheme);
                } catch (e) {
                    console.log(`⚠️  旧方案 ${oldScheme} 瘦身失败（不影响切换）: ${e.message}`);
                }
            }
        }

        // 5. 自动清理pool中未被引用的资源
        if (this.autoScheme) {
            await this._cleanPool();
        }
    }

    /**
     * 删除方案（清理pool中未被引用的资源）
     */
    /**
     * 删除方案。
     *
     * 公测前加固：默认**不真删**，而是把整个方案目录（含 world/）移动到
     * `scheme/.trash/<方案名>-<时间戳>/`。移动是 rename，不复制字节，
     * 几个 GB 的存档也是瞬间完成；后悔了把它移回 `scheme/<方案名>` 即可。
     *
     * @param {string} name 方案名
     * @param {{purge?: boolean}} [options] purge=true 时彻底删除（不可恢复）
     */
    async delete(name, options = {}) {
        if (!this._schemeExists(name)) {
            throw new Error(`方案 ${name} 不存在`);
        }

        if (this.currentScheme === name) {
            // 不静默返回：静默会让调用方以为删掉了，而 wow.yaml 仍指向它，
            // 下一次 start 就落到回退目录（曾经表现为「方案目录跑到 scheme 根」）。
            throw new Error(`方案 ${name} 正在使用中，请先切换到其它方案再删除`);
        }

        // 1. 删除方案目录（默认进回收站）
        const schemePath = this._getSchemePath(name);
        if (options.purge) {
            console.log(`🗑️ 彻底删除方案: ${name}`);
            fs.removeSync(schemePath);
            console.log(`✅ 方案 ${name} 已彻底删除（不可恢复）`);
        } else {
            const trashDir = path.join(this.schemesDir, '.trash');
            fs.ensureDirSync(trashDir);
            const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            const dest = path.join(trashDir, `${name}-${stamp}`);
            fs.moveSync(schemePath, dest);
            console.log(`🗑️ 方案 ${name} 已移入回收站`);
            const rootDir = path.dirname(this.schemesDir);
            console.log(`   位置: ${path.relative(rootDir, dest) || dest}`);
            console.log(`   恢复: 把它移回 scheme/${name}/ 即可`);
            console.log(`   提示: 池中的核心/模组可能已被清理，恢复后可用 wow scheme pull 补齐`);
            console.log(`   确认不要了: 删除该目录，或下次用 --purge 直接彻底删除`);
        }

        // 2. 如果auto_scheme启用，清理pool资源（回收站里的方案仍被统计引用，
        //    所以恢复后核心/模组通常还在池里）
        if (this.autoScheme) {
            await this._cleanPool();
        }
    }

    /**
     * 查看方案详情（完整显示scheme.yaml）
     */
    info(name) {
        const target = name || this.currentScheme;
        if (!target) {
            console.log('未指定方案且无当前方案');
            return;
        }

        if (!this._schemeExists(target)) {
            console.log(`方案 ${target} 不存在`);
            return;
        }

        const meta = this._loadSchemeMeta(target);
        console.log(`📋 方案详情: ${target}`);
        console.log('='.repeat(60));
        console.log(yaml.dump(meta, { indent: 2, lineWidth: -1 }));
        console.log('='.repeat(60));
        return meta;
    }

    /**
     * 查看方案状态
     */
    status(name) {
        const target = name || this.currentScheme;
        if (!target) {
            console.log('未指定方案且无当前方案');
            return;
        }

        if (!this._schemeExists(target)) {
            console.log(`方案 ${target} 不存在`);
            return;
        }

        const meta = this._loadSchemeMeta(target);
        const stats = {
            name: target,
            state: meta.state,
            version: meta.version,
            loader: meta.loader,
            type: meta.type,
            core: {
                file: meta.resources.core.file,
                in_pool: meta.resources.core.in_pool
            },
            mods: {
                count: meta.resources.mods.length,
                shared: meta.resources.mods.filter(m => m.in_pool).length,
                unique: meta.resources.mods.filter(m => !m.in_pool).length
            },
            plugins: {
                count: meta.resources.plugins.length,
                shared: meta.resources.plugins.filter(p => p.in_pool).length,
                unique: meta.resources.plugins.filter(p => !p.in_pool).length
            },
            unique_resources: meta.unique_resources || [],
            world: meta.world || { exists: false }
        };

        console.log(`📊 方案状态: ${target}`);
        console.log('='.repeat(60));
        console.log(`  状态: ${stats.state}`);
        console.log(`  版本: ${stats.version}`);
        console.log(`  加载器: ${stats.loader}`);
        console.log(`  核心: ${stats.core.file} (${stats.core.in_pool ? '🔄 共享' : '🔒 独有'})`);
        console.log(`  模组: ${stats.mods.count} 个 (共享: ${stats.mods.shared}, 独有: ${stats.mods.unique})`);
        console.log(`  插件: ${stats.plugins.count} 个 (共享: ${stats.plugins.shared}, 独有: ${stats.plugins.unique})`);
        console.log(`  世界: ${stats.world.exists ? '✅ 存在' : '❌ 不存在'}`);
        if (stats.unique_resources.length > 0) {
            console.log(`  独有资源: ${stats.unique_resources.length} 个`);
            for (const ur of stats.unique_resources) {
                console.log(`    - ${ur}`);
            }
        }
        console.log('='.repeat(60));

        return stats;
    }

    /**
     * 强制补齐方案（pull模式）
     */
    async pull(name) {
        if (!this._schemeExists(name)) {
            throw new Error(`方案 ${name} 不存在`);
        }

        console.log(`📥 拉取资源补齐方案: ${name}`);
        await this._materializeScheme(name);

        // 模组端方案拉取后同样清理历史残留的安装器 jar / 冗余原版核心。
        // 注意：模组端已不做瘦身拆分（见 _pruneScheme），补齐全量资源就在方案目录内。
        try {
            const pullMeta = this._loadSchemeMeta(name);
            if (this._isModLoaderScheme(pullMeta)) {
                const schemePath = this._getSchemePath(name);
                let coreAbs = null;
                try { coreAbs = this._resolveCoreTarget(schemePath, pullMeta.resources.core); } catch (e) {}
                this.installer.cleanupInstallerArtifacts(schemePath, pullMeta.type || pullMeta.loader, { serverJarAbs: coreAbs });
            }
        } catch (e) { /* 清理是收尾动作，失败不影响补齐结果 */ }

        // 禁用auto_scheme（手动控制）
        if (this.autoScheme) {
            this.autoScheme = false;
            config.setConfig('auto_scheme', false);
            console.log('⚠️ auto_scheme 已自动设为 false（手动管理模式）');
        }
    }

    /**
     * 强制瘦身方案
     */
    async prune(name) {
        // V3.8.2：回车 = 当前方案 —— 空名时回退到当前激活方案，避免「方案 undefined 不存在」。
        if (!name) {
            name = this.currentScheme;
        }
        if (!name) {
            throw new Error('未指定方案且无当前激活方案（请先 scheme switch 或显式给出方案名）');
        }
        if (!this._schemeExists(name)) {
            throw new Error(`方案 ${name} 不存在`);
        }

        console.log(`🧹 瘦身方案: ${name}`);
        await this._pruneScheme(name);

        // 禁用auto_scheme（手动控制）
        if (this.autoScheme) {
            this.autoScheme = false;
            config.setConfig('auto_scheme', false);
            console.log('⚠️ auto_scheme 已自动设为 false（手动管理模式）');
        }
    }

    /**
     * 修改方案元数据
     */
    async edit(name, key, value) {
        if (!this._schemeExists(name)) {
            throw new Error(`方案 ${name} 不存在`);
        }

        const meta = this._loadSchemeMeta(name);

        // 检查是否正在修改核心相关字段
        const coreFields = ['type', 'version', 'loader'];
        const isCoreChange = coreFields.includes(key);

        // 记录旧值
        const oldValue = meta[key];

        // 更新值
        if (key === 'name') {
            // 重命名方案
            const oldPath = this._getSchemePath(name);
            const newPath = this._getSchemePath(value);
            if (fs.existsSync(newPath)) {
                throw new Error(`方案 ${value} 已存在`);
            }
            fs.renameSync(oldPath, newPath);
            meta.name = value;
        } else if (key === 'state') {
            console.warn('⚠️ 状态由系统自动管理，不建议手动修改');
            meta.state = value;
        } else if (key === 'engine') {
            meta.type = value;
            // 检查是否兼容
            if (isCoreChange && this._isEcoIncompatible(meta)) {
                console.warn(`⚠️ 核心类型从 ${oldValue} 变为 ${value}，生态可能不兼容`);
                console.warn('已清空 mods 和 plugins 列表，请重新安装');
                meta.resources.mods = [];
                meta.resources.plugins = [];
                meta.unique_resources = [];
            }
        } else if (key === 'version') {
            meta.version = value;
            if (isCoreChange && this._isEcoIncompatible(meta)) {
                console.warn(`⚠️ 核心版本从 ${oldValue} 变为 ${value}，模组可能不兼容`);
                console.warn('已清空 mods 和 plugins 列表，请重新安装');
                meta.resources.mods = [];
                meta.resources.plugins = [];
                meta.unique_resources = [];
            }
        } else {
            // 其他字段直接设置
            meta[key] = value;
        }

        meta.updated_at = new Date().toISOString();
        this._saveSchemeMeta(name, meta);

        console.log(`✅ 方案 ${name} 已更新: ${key} = ${value}`);
        return meta;
    }

    /**
     * 注册未知来源核心（other字段）
     */
    register(otherType, ecoList) {
        // 存储到配置中，供后续创建方案使用
        const registered = config.getConfig('registered_engines', {});
        registered[otherType] = {
            eco: ecoList.split(',').map(e => e.trim()),
            registered_at: new Date().toISOString()
        };
        config.setConfig('registered_engines', registered);
        console.log(`✅ 已注册自定义核心: ${otherType}`);
        console.log(`  兼容生态: ${ecoList}`);
        console.log('  现在可以使用: scheme create --engine other --other-type ' + otherType);
    }

    // ==================== 列表方法 ====================

    /**
     * 列出所有方案
     */
    list() {
        if (!fs.existsSync(this.schemesDir)) {
            console.log('没有方案');
            return [];
        }

        const schemes = fs.readdirSync(this.schemesDir);
        const result = [];
        for (const name of schemes) {
            // 公测加固：.trash/ 是删除方案后的回收站，不是方案，不参与枚举
            if (name.startsWith('.')) continue;
            const schemePath = path.join(this.schemesDir, name);
            if (fs.statSync(schemePath).isDirectory()) {
                try {
                    const meta = this._loadSchemeMeta(name);
                    const isActive = this.currentScheme === name;
                    result.push({
                        name,
                        version: meta.version,
                        loader: meta.loader,
                        type: meta.type,
                        state: meta.state,
                        active: isActive,
                        created_at: meta.created_at
                    });
                } catch (e) {
                    result.push({
                        name,
                        version: 'unknown',
                        loader: 'unknown',
                        type: 'unknown',
                        state: 'unknown',
                        active: this.currentScheme === name,
                        created_at: null
                    });
                }
            }
        }
        return result;
    }

    // ==================== 内部方法 ====================

    /**
     * 方案名 → 绝对目录。
     *
     * ⚠️ 这里曾经是最隐蔽的「方案目录跑偏」入口：
     *   - `create('')`：`path.join(schemesDir, '')` === schemesDir，
     *     于是 scheme.yaml / 核心 / 世界全被写进 scheme 根目录，
     *     用户看到的就是「新建方案后 server start 找不到核心」；
     *   - `create('..')`：直接逃到项目根，更糟。
     * 现在两道闸：名字本身必须是安全单段，且解析结果必须是 schemesDir 的直接子目录。
     *
     * @param {string} name
     * @returns {string} 绝对路径
     */
    _getSchemePath(name) {
        const base = path.resolve(this.schemesDir);
        const raw = String(name == null ? '' : name);

        if (!utils.isSafeSchemeName(raw)) {
            throw new Error(
                `方案名「${raw}」不合法：不能为空、不能是 . 或 ..、` +
                '不能包含 / \\ 或盘符，也不能以空白开头/结尾'
            );
        }

        const abs = path.resolve(base, raw);
        // 二次防御：`path.resolve` 已吃掉 ..，但保留这一层以防未来改实现时静默失守
        if (path.dirname(abs) !== base) {
            throw new Error(`方案名「${raw}」不合法：会逃出方案根目录 ${base}`);
        }
        return abs;
    }

    /**
     * 解析一个方案内核心资源对应的落盘位置。
     * V3.5.8：Forge/NeoForge 的核心位于 libraries/ 深层，必须按记录里的相对路径还原，
     * 否则会平铺到方案根目录，导致 server._getServerJar 找不到（「核心路径找错」）。
     * 兼容三种历史数据形态：
     *   1. 'libraries/net/minecraftforge/forge/1.20.1-47.2.0/forge-...-server.jar'（新格式）
     *   2. 'forge-1.16.5-36.2.39.jar'（老格式，纯文件名 → 根目录）
     *   3. Windows 上误存的反斜杠相对路径
     */
    _resolveCoreTarget(schemePath, coreMeta) {
        const raw = (coreMeta && coreMeta.file) || '';
        const norm = String(raw).replace(/\\/g, '/').replace(/^\.\//, '');
        return path.join(schemePath, norm.split('/').filter(Boolean).join(path.sep));
    }

    _schemeExists(name) {
        let schemePath;
        try {
            schemePath = this._getSchemePath(name);
        } catch (e) {
            return false; // 名字非法 = 一定不存在；由 create/switch 各自给出明确报错
        }
        return fs.existsSync(schemePath) && fs.existsSync(path.join(schemePath, 'scheme.yaml'));
    }

    _getCurrentScheme() {
        const current = config.getConfig('server.scheme', null);
        if (current && this._schemeExists(current)) {
            return current;
        }
        return null;
    }

    _loadSchemeMeta(name) {
        const metaPath = path.join(this._getSchemePath(name), 'scheme.yaml');
        if (!fs.existsSync(metaPath)) {
            throw new Error(`方案 ${name} 的元数据文件不存在`);
        }
        const content = fs.readFileSync(metaPath, 'utf8');
        return yaml.load(content);
    }

    _saveSchemeMeta(name, meta) {
        const metaPath = path.join(this._getSchemePath(name), 'scheme.yaml');
        fs.writeFileSync(metaPath, yaml.dump(meta, { indent: 2, lineWidth: -1 }), 'utf8');
    }

    // ==================== 元数据公开接口（V3.8.0 P1 玩家管理） ====================

    /**
     * 读取方案元数据（公开入口）。方案不存在 / 文件缺失时抛错，由调用方决定降级。
     * @param {string} name 方案名
     * @returns {object} scheme.yaml 解析后的对象
     */
    getMeta(name) {
        return this._loadSchemeMeta(name);
    }

    /**
     * 写回方案元数据（公开入口）。
     * @param {string} name 方案名
     * @param {object} meta 完整元数据对象（整体覆盖写回）
     */
    saveMeta(name, meta) {
        return this._saveSchemeMeta(name, meta);
    }

    /**
     * 扫描方案 mods/ 与 plugins/ 目录，把磁盘上实际存在、但 scheme.yaml 尚未登记的
     * jar/zip 补写进元数据（算 hash、入资源池、补 pool_path / mod_name 等字段）。
     *
     * 背景（V3.9.x）：mod_manager.install() 与 Web 下载弹窗只把 jar 复制进方案目录和
     * pool，从不回写 scheme.yaml；用户手动往方案目录塞 jar 更是完全绕过元数据。
     * 结果 meta.resources.mods/plugins 与磁盘长期不一致——瘦身漏归档、Web 展示数量
     * 不准、sync push 执行端装配缺件。本方法把「磁盘目录」作为事实源补写元数据。
     *
     * 设计原则（绝不破坏现有瘦身/补齐引用计数）：
     *   1. 幂等：磁盘文件已在 meta 且 hash 一致 → 完全不动；重复调用无副作用。
     *   2. 只增不删（默认）：磁盘新文件补写；磁盘上消失的条目**默认不删**，因为
     *      瘦身态（in_pool=true）的资源本来就不在方案目录里，删了会误伤。
     *      只有 opts.pruneMissing=true 时才删除「in_pool=false 且磁盘已无」的条目。
     *   3. 入池语义与 create() 完全一致：算 hash → 不在池则 _addToPool → 记录
     *      in_pool / pool_path，与创建方案时写出的结构逐字段对齐。
     *   4. hash 变化（同名文件被替换）→ 更新 hash、重新入池、递减旧 hash 引用。
     *
     * @param {string} name 方案名
     * @param {object} [opts]
     * @param {boolean} [opts.pruneMissing=false] 是否删除磁盘上已消失的条目（默认否）
     * @returns {Promise<{name,added:{mods:number,plugins:number},updated:number,
     *                    hashChanged:number,removed:number,errors:string[]}>}
     */
    async rescanScheme(name, opts = {}) {
        if (!this._schemeExists(name)) throw new Error(`方案 ${name} 不存在`);
        const schemePath = this._getSchemePath(name);
        const meta = this._loadSchemeMeta(name);
        if (!meta.resources || typeof meta.resources !== 'object') meta.resources = {};
        if (!Array.isArray(meta.resources.mods)) meta.resources.mods = [];
        if (!Array.isArray(meta.resources.plugins)) meta.resources.plugins = [];

        const result = {
            name,
            added: { mods: 0, plugins: 0 },
            updated: 0,
            hashChanged: 0,
            removed: 0,
            errors: []
        };

        // 池内子路径：与 pool 既有布局一致（mods/<loader>/<version>、plugins/<loader>）
        const subPathFor = (category) => {
            const loader = String(meta.loader || meta.type || 'vanilla').toLowerCase();
            if (category === 'mods') return `${loader}/${meta.version || 'unknown'}`;
            return loader;
        };

        const scan = async (category) => {
            const dir = path.join(schemePath, category);
            if (!fs.existsSync(dir)) return;
            let files;
            try {
                files = fs.readdirSync(dir).filter(f => /\.(jar|zip)$/i.test(f));
            } catch (e) {
                result.errors.push(`${category}: 读取目录失败 ${e.message}`);
                return;
            }

            const list = meta.resources[category];
            const byFile = new Map();
            for (const item of list) {
                if (item && item.file) byFile.set(path.basename(String(item.file)), item);
            }

            for (const file of files) {
                const full = path.join(dir, file);
                try {
                    const st = fs.statSync(full);
                    if (!st.isFile()) continue;
                } catch (e) { continue; }

                let hash;
                try {
                    hash = await this._computeHash(full);
                } catch (e) {
                    result.errors.push(`${category}/${file}: 计算 hash 失败 ${e.message}`);
                    continue;
                }

                const existing = byFile.get(file);
                if (existing) {
                    // 同名文件 hash 变化 → 被替换，更新记录并重新入池
                    if (existing.hash && existing.hash !== hash) {
                        const oldHash = existing.hash;
                        if (!this._isResourceInPool(hash)) {
                            try {
                                await this._addToPool(full, category, subPathFor(category), hash, file);
                            } catch (e) {
                                result.errors.push(`${category}/${file}: 重新入池失败 ${e.message}`);
                            }
                        }
                        existing.hash = hash;
                        existing.in_pool = this._isResourceInPool(hash);
                        existing.pool_path = this._getPoolPathByHash(hash) || null;
                        if (oldHash && oldHash !== hash) this._decrementRefCount(oldHash);
                        result.hashChanged++;
                    }
                    // 已登记且 hash 一致 → 幂等，不动
                    continue;
                }

                // 磁盘新文件 → 入池 + 登记（与 create() 语义逐字段对齐）
                if (!this._isResourceInPool(hash)) {
                    try {
                        await this._addToPool(full, category, subPathFor(category), hash, file);
                    } catch (e) {
                        result.errors.push(`${category}/${file}: 入池失败 ${e.message}`);
                    }
                }
                const entry = {
                    file,
                    hash,
                    in_pool: this._isResourceInPool(hash),
                    pool_path: this._getPoolPathByHash(hash) || null
                };
                if (category === 'mods') {
                    let modName = null;
                    try { modName = this.modManager._readJarModId(full, 'mods'); } catch (e) { /* 读不到用文件名 */ }
                    entry.mod_name = modName || file;
                    entry.version = meta.version || 'unknown';
                } else {
                    let extName = null;
                    try { extName = this.modManager._readJarModId(full, 'plugins'); } catch (e) { /* 读不到用文件名 */ }
                    entry.extension_name = extName || file;
                }
                list.push(entry);
                byFile.set(file, entry);
                result.added[category]++;
            }

            // 可选：删除磁盘上已消失、且确实在方案目录里的条目（in_pool=false）。
            // 注意：磁盘上「真实存在的文件名集合」= files（本轮 readdir 的结果），
            // 不能用 byFile——那是 meta 列表本身，永远包含待删条目，会漏删。
            if (opts.pruneMissing === true) {
                const onDisk = new Set(files);
                for (let i = list.length - 1; i >= 0; i--) {
                    const item = list[i];
                    if (!item || !item.file) continue;
                    const base = path.basename(String(item.file));
                    if (item.in_pool) continue;       // 瘦身态资源本就不在方案目录，跳过
                    if (onDisk.has(base)) continue;    // 磁盘上还在，保留
                    if (fs.existsSync(path.join(schemePath, category, base))) continue;
                    if (item.hash) this._decrementRefCount(item.hash);
                    list.splice(i, 1);
                    result.removed++;
                }
            }
        };

        await scan('mods');
        await scan('plugins');

        meta.updated_at = new Date().toISOString();
        this._saveSchemeMeta(name, meta);
        return result;
    }

    /**
     * 扫描方案目录下所有可运行的 .jar 候选（含 libraries/ 深层，排除安装器/注入器）。
     * 供「启动找不到核心时让用户挑选」使用。
     *
     * @param {string} name 方案名
     * @param {object} [opts]
     * @param {number} [opts.maxDepth=8] 递归深度上限
     * @returns {Array<{file:string, abs:string, size:number, matchesMeta:boolean}>}
     *          file 为相对方案根目录、用 / 分隔的路径
     */
    scanCoreCandidates(name, opts = {}) {
        if (!this._schemeExists(name)) throw new Error(`方案 ${name} 不存在`);
        const schemePath = this._getSchemePath(name);
        const maxDepth = opts.maxDepth || 8;
        let meta = null;
        try { meta = this._loadSchemeMeta(name); } catch (e) { /* 没 meta 也能扫 */ }
        const metaFile = meta && meta.resources && meta.resources.core
            ? String(meta.resources.core.file || '').replace(/\\/g, '/').replace(/^\.\//, '')
            : '';

        const out = [];
        const isBad = (f) => {
            const lf = f.toLowerCase();
            return lf.includes('installer') || lf.includes('authlib-injector');
        };
        const walk = (dir, rel, depth) => {
            if (depth > maxDepth) return;
            let entries;
            try { entries = fs.readdirSync(dir); } catch (e) { return; }
            for (const entry of entries) {
                const abs = path.join(dir, entry);
                const relPath = rel ? `${rel}/${entry}` : entry;
                let st;
                try { st = fs.statSync(abs); } catch (e) { continue; }
                if (st.isDirectory()) {
                    // 只递归与服务端运行相关的目录，避免把logs/里偶尔的jar也算进来
                    const lf = entry.toLowerCase();
                    if (lf === 'logs' || lf === 'world' || lf === 'world_nether'
                        || lf === 'world_the_end' || lf === 'mods' || lf === 'plugins'
                        || lf === 'mods-disabled' || lf === 'crash-reports') continue;
                    walk(abs, relPath, depth + 1);
                } else if (st.isFile() && /\.jar$/i.test(entry) && !isBad(entry)) {
                    out.push({
                        file: relPath,
                        abs,
                        size: st.size,
                        matchesMeta: !!metaFile && relPath === metaFile
                    });
                }
            }
        };
        walk(schemePath, '', 0);
        // 匹配的排最前，其余按路径排序，保证输出稳定
        out.sort((a, b) => {
            if (a.matchesMeta !== b.matchesMeta) return a.matchesMeta ? -1 : 1;
            return a.file.localeCompare(b.file);
        });
        return out;
    }

    /**
     * 核心恢复：启动找不到核心时调用。
     *   - opts.jar：用户选定的 jar（相对方案根路径）→ 采用并写回 meta + wow.yaml；
     *   - 否则：按 scheme.yaml 记录的核心信息从资源池补齐；
     *   - 都没有：返回 ok:false，并附上磁盘候选列表供上层让用户选。
     *
     * 绝不抛错给调用方（除非方案不存在），失败全部以 {ok:false,reason} 返回。
     *
     * @param {string} name 方案名
     * @param {object} [opts]
     * @param {string} [opts.jar] 用户选定的 jar 相对路径
     * @returns {Promise<{ok:boolean, action?:string, jar?:string, reason?:string,
     *                    candidates?:Array, diagnostics?:string[]}>}
     */
    async recoverCore(name, opts = {}) {
        if (!this._schemeExists(name)) throw new Error(`方案 ${name} 不存在`);
        const schemePath = this._getSchemePath(name);
        const meta = this._loadSchemeMeta(name);
        const diagnostics = [];
        const coreMeta = (meta.resources && meta.resources.core) || {};

        // 分支 1：用户已指定 jar（来自交互选择 / Web API）
        if (opts.jar) {
            const rel = String(opts.jar).replace(/\\/g, '/').replace(/^\.\//, '');
            const abs = path.join(schemePath, rel.split('/').join(path.sep));
            if (!fs.existsSync(abs)) {
                return { ok: false, reason: `选定的核心文件不存在: ${rel}`, diagnostics };
            }
            let hash = '';
            try { hash = this._computeHash(abs); } catch (e) { /* 无 hash 也能用 */ }
            coreMeta.file = rel;
            if (hash) coreMeta.hash = hash;
            coreMeta.in_pool = false;
            coreMeta.pool_path = null;
            meta.resources.core = coreMeta;
            meta.updated_at = new Date().toISOString();
            this._saveSchemeMeta(name, meta);
            // 同步 wow.yaml：启动解析优先读 server.jar
            try { config.setConfig('server.jar', rel); } catch (e) { /* 配置只读环境 */ }
            try { config.setConfig('server.type', meta.type || meta.loader || ''); } catch (e) { /* 忽略 */ }
            return { ok: true, action: 'selected', jar: rel, diagnostics };
        }

        // 分支 2：scheme.yaml 记录的核心实体已在方案目录 → 直接认
        const recordedRel = String(coreMeta.file || '').replace(/\\/g, '/').replace(/^\.\//, '');
        if (recordedRel) {
            const recordedAbs = path.join(schemePath, recordedRel.split('/').join(path.sep));
            if (fs.existsSync(recordedAbs)) {
                try { config.setConfig('server.jar', recordedRel); } catch (e) { /* 忽略 */ }
                return { ok: true, action: 'already-present', jar: recordedRel, diagnostics };
            }
        }

        // 分支 3：先递归扫方案目录（含 libraries/ 深层）的 jar 候选。
        //   resolveServerJar 只扫根目录，深层核心（如新式 Forge 在 libraries/ 里）
        //   会漏掉，这里递归补齐扫描。
        //   - 唯一候选：自动采用（少打扰用户）；
        //   - 多候选：返回候选列表，交给上层让用户选正确的（CLI/TUI 交互 / Web API）；
        //   - 无候选：进入分支 4 从 pool 补齐。
        const candidates = this.scanCoreCandidates(name);
        if (candidates.length === 1 && !opts.requirePick) {
            const only = candidates[0];
            let hash = '';
            try { hash = this._computeHash(only.abs); } catch (e) { /* 无 hash 也能用 */ }
            coreMeta.file = only.file;
            if (hash) coreMeta.hash = hash;
            coreMeta.in_pool = false;
            coreMeta.pool_path = null;
            meta.resources.core = coreMeta;
            meta.updated_at = new Date().toISOString();
            this._saveSchemeMeta(name, meta);
            try { config.setConfig('server.jar', only.file); } catch (e) { /* 忽略 */ }
            try { config.setConfig('server.type', meta.type || meta.loader || ''); } catch (e) { /* 忽略 */ }
            return { ok: true, action: 'auto-selected-only', jar: only.file, diagnostics };
        }
        if (candidates.length > 1) {
            return {
                ok: false,
                reason: `方案目录内找到 ${candidates.length} 个可运行 jar，请让用户选择正确的核心`,
                candidates,
                diagnostics
            };
        }

        // 分支 4：磁盘确实没有 jar → 按 scheme.yaml 记录从资源池补齐
        if (coreMeta.hash && this._isResourceInPool(coreMeta.hash)) {
            const relInPool = this.poolIndex.resources[coreMeta.hash];
            const poolFull = relInPool ? path.join(this.poolDir, relInPool) : null;
            if (poolFull && fs.existsSync(poolFull)) {
                const targetAbs = recordedRel
                    ? path.join(schemePath, recordedRel.split('/').join(path.sep))
                    : path.join(schemePath, path.basename(poolFull));
                try {
                    fs.ensureDirSync(path.dirname(targetAbs));
                    fs.copyFileSync(poolFull, targetAbs);
                    coreMeta.in_pool = false;
                    this._incrementRefCount(coreMeta.hash);
                    const rel = path.relative(schemePath, targetAbs).split(path.sep).join('/');
                    coreMeta.file = rel;
                    meta.resources.core = coreMeta;
                    meta.updated_at = new Date().toISOString();
                    this._saveSchemeMeta(name, meta);
                    try { config.setConfig('server.jar', rel); } catch (e) { /* 忽略 */ }
                    return { ok: true, action: 'restored-from-pool', jar: rel, diagnostics };
                } catch (e) {
                    diagnostics.push(`从资源池补齐失败: ${e.message}`);
                }
            } else {
                diagnostics.push('scheme.yaml 记录的核心 hash 在资源池中找不到对应文件');
            }
        } else if (coreMeta.hash) {
            diagnostics.push('scheme.yaml 记录了核心 hash，但资源池索引中没有该资源');
        } else {
            diagnostics.push('scheme.yaml 未记录核心 hash，无法自动补齐');
        }

        return {
            ok: false,
            reason: '方案目录内没有可运行 jar，且资源池无法补齐核心',
            candidates: [],
            diagnostics
        };
    }

    /**
     * 当前激活方案名；无激活方案时返回 null。
     * 每次实时读配置，避免运行中切换方案后拿到过期值。
     * @returns {string|null}
     */
    getActiveScheme() {
        const cur = config.getConfig('server.scheme', null);
        return cur && this._schemeExists(cur) ? cur : null;
    }

    // ==================== Pool 管理 ====================

    _loadPoolIndex() {
        if (fs.existsSync(this.poolIndexPath)) {
            try {
                const content = fs.readFileSync(this.poolIndexPath, 'utf8');
                return yaml.load(content) || { resources: {}, ref_count: {} };
            } catch (e) {
                return { resources: {}, ref_count: {} };
            }
        }
        return { resources: {}, ref_count: {} };
    }

    _savePoolIndex() {
        fs.writeFileSync(this.poolIndexPath, yaml.dump(this.poolIndex, { indent: 2, lineWidth: -1 }), 'utf8');
    }

    _computeHash(filePath) {
        const data = fs.readFileSync(filePath);
        return crypto.createHash('sha256').update(data).digest('hex');
    }

    _isResourceInPool(hash) {
        return !!this.poolIndex.resources[hash];
    }

    _getPoolPathByHash(hash) {
        return this.poolIndex.resources[hash] || null;
    }

    /**
     * V3.6.2：在 pool 中查找可复用的核心。
     *
     * pool 的核心布局是 `cores/<type>/<version>/<相对方案根的路径>`，索引里
     * 记录的是相对 pool 根的路径。同一 type/version 下可能有多条（不同构建），
     * 这里挑「最像服务端核心」的那一个：文件名含 server 的 jar 优先，
     * installer 次之，其余按体积降序。
     *
     * @param {string} type    核心类型（vanilla / paper / forge …）
     * @param {string} version Minecraft 版本
     * @returns {{hash:string, rel:string, abs:string, size:number, base:string}|null}
     */
    findPoolCore(type, version) {
        const prefix = ['cores', String(type), String(version)].join('/');
        const found = [];
        for (const [hash, rel] of Object.entries(this.poolIndex.resources || {})) {
            if (!rel) continue;
            const norm = String(rel).split(path.sep).join('/');
            if (!norm.startsWith(prefix + '/')) continue;
            const abs = path.join(this.poolDir, rel);
            if (!fs.existsSync(abs)) continue;
            let size = 0;
            try { size = fs.statSync(abs).size; } catch (e) { continue; }
            found.push({
                hash,
                // 相对方案根的路径（去掉 cores/<type>/<version>/ 前缀）
                rel: norm.slice(prefix.length + 1),
                abs,
                size,
                base: path.basename(abs).toLowerCase()
            });
        }
        if (!found.length) return null;

        const score = (c) => {
            let s = 0;
            if (c.base.endsWith('.jar')) s += 100;
            if (c.base.includes('server')) s += 1000;
            if (c.base.includes('installer')) s -= 500;
            return s;
        };
        found.sort((a, b) => score(b) - score(a) || b.size - a.size);
        return found[0];
    }

    /**
     * V3.6.2：把 pool 里的核心复制进方案目录（创建方案时优先复用，避免重新下载）。
     *
     * 注意：只适用于「单文件核心」（vanilla / paper 等直连类型）。
     * Forge/NeoForge 这类安装器型核心依赖 libraries/ 与启动脚本，仅复制核心
     * 文件无法启动，必须仍走安装器流程（其内部会复用 pool 中的原版核心）。
     *
     * @param {string} type
     * @param {string} version
     * @param {string} schemePath
     * @returns {{corePath:string, coreRel:string, hash:string, size:number}|null}
     */
    materializePoolCore(type, version, schemePath) {
        const hit = this.findPoolCore(type, version);
        if (!hit) return null;
        // 安装器型（forge/neoforge/fabric/quilt）不能只靠单文件核心启动
        if (MOD_LOADER_TYPES.has(String(type).toLowerCase())) return null;

        const coreRel = hit.rel;
        const target = path.join(schemePath, coreRel.split('/').join(path.sep));
        fs.ensureDirSync(path.dirname(target));
        if (!fs.existsSync(target)) {
            fs.copyFileSync(hit.abs, target);
        }
        this._incrementRefCount(hit.hash);
        return { corePath: target, coreRel, hash: hit.hash, size: hit.size };
    }

    /**
     * 把文件加入资源池。
     * V3.5.8：新增 relPath 参数——Forge/NeoForge 的核心位于 libraries/ 深层，
     * 若池内只按 basename 平铺存放，补回方案时就会落到方案根目录（路径找错）。
     * 这里按原始相对路径落盘，pool_path 记录该相对路径，_materializeScheme 原样还原。
     */
    async _addToPool(filePath, category, subPath, hash, relPath = null) {
        // 复制文件到pool
        const poolSubDir = path.join(this.poolDir, category, subPath);
        fs.ensureDirSync(poolSubDir);
        const rel = relPath && typeof relPath === 'string' && relPath.length
            ? relPath.split('/').filter(Boolean).join(path.sep)
            : path.basename(filePath);
        const poolFilePath = path.join(poolSubDir, rel);
        fs.ensureDirSync(path.dirname(poolFilePath));

        if (!fs.existsSync(poolFilePath)) {
            fs.copyFileSync(filePath, poolFilePath);
        }

        // 更新索引（存相对 pool 根的路径，便于回溯）
        this.poolIndex.resources[hash] = path.join(category, subPath, rel);
        this.poolIndex.ref_count[hash] = (this.poolIndex.ref_count[hash] || 0) + 1;
        this._savePoolIndex();

        return poolFilePath;
    }

    _incrementRefCount(hash) {
        if (this.poolIndex.ref_count[hash]) {
            this.poolIndex.ref_count[hash]++;
        } else {
            this.poolIndex.ref_count[hash] = 1;
        }
        this._savePoolIndex();
    }

    _decrementRefCount(hash) {
        if (this.poolIndex.ref_count[hash]) {
            this.poolIndex.ref_count[hash]--;
            if (this.poolIndex.ref_count[hash] <= 0) {
                delete this.poolIndex.ref_count[hash];
                // 标记为可清理
            }
        }
        this._savePoolIndex();
    }

    async _cleanPool() {
        console.log('🧹 清理 pool 中未被引用的资源...');

        // 收集所有方案引用的哈希
        const usedHashes = new Set();
        const schemes = fs.readdirSync(this.schemesDir);
        for (const name of schemes) {
            const schemePath = path.join(this.schemesDir, name);
            if (fs.statSync(schemePath).isDirectory()) {
                try {
                    const meta = this._loadSchemeMeta(name);
                    // 核心
                    if (meta.resources?.core?.hash) {
                        usedHashes.add(meta.resources.core.hash);
                    }
                    // 模组
                    if (meta.resources?.mods) {
                        for (const mod of meta.resources.mods) {
                            if (mod.hash) usedHashes.add(mod.hash);
                        }
                    }
                    // 插件
                    if (meta.resources?.plugins) {
                        for (const plugin of meta.resources.plugins) {
                            if (plugin.hash) usedHashes.add(plugin.hash);
                        }
                    }
                } catch (e) {
                    // 跳过损坏的方案
                }
            }
        }

        // 删除未被引用的资源
        // 白名单：图标素材库（pool/icons/）与模组端整体压缩包（pool/modlibs/）
        // 只做物理复制、不进哈希系统，绝不能被清理误删。
        // 即便历史数据曾误把这些路径登记进 index.yaml，也在这里豁免。
        const POOL_KEEP_DIRS = new Set(['icons', 'modlibs']);
        let removed = 0;
        for (const [hash, pathStr] of Object.entries(this.poolIndex.resources)) {
            const topDir = String(pathStr).replace(/\\/g, '/').split('/')[0];
            if (POOL_KEEP_DIRS.has(topDir)) continue; // 素材库白名单，防误删
            if (!usedHashes.has(hash)) {
                const fullPath = path.join(this.poolDir, pathStr);
                if (fs.existsSync(fullPath)) {
                    fs.removeSync(fullPath);
                    removed++;
                }
                delete this.poolIndex.resources[hash];
                delete this.poolIndex.ref_count[hash];
            }
        }

        this._savePoolIndex();
        if (removed > 0) {
            console.log(`✅ 已清理 ${removed} 个未被引用的资源`);
        } else {
            console.log('✅ 没有需要清理的资源');
        }
    }

    // ==================== 状态管理 ====================

    _determineInitialState(mods, plugins, type) {
        // 模组端方案（forge/neoforge/fabric/quilt）核心依赖 libraries/ 整体结构，
        // 不做拆分入池，自始至终保持完整实例，避免切换后核心路径丢失。
        if (MOD_LOADER_TYPES.has(String(type || '').toLowerCase())) {
            return STATE.FULL;
        }
        // 新方案初始状态由资源的共享情况决定
        let sharedCount = 0;
        let totalCount = 1; // 核心

        // 检查模组
        for (const mod of mods) {
            totalCount++;
            if (mod.in_pool) sharedCount++;
        }

        // 检查插件
        for (const plugin of plugins) {
            totalCount++;
            if (plugin.in_pool) sharedCount++;
        }

        if (sharedCount === totalCount) {
            return STATE.MINIMAL;
        } else if (sharedCount === 0) {
            return STATE.FULL;
        } else {
            return STATE.PARTIAL;
        }
    }

    async _materializeScheme(name) {
        const meta = this._loadSchemeMeta(name);
        const schemePath = this._getSchemePath(name);

        console.log(`  补齐方案: ${name} (当前状态: ${meta.state})`);

        // 模组端整体压缩包：整包解压还原，绝不逐文件增量；处理后直接落盘返回。
        if (meta.libBundle) {
            const handled = this._materializeModLibrariesBundle(meta, schemePath);
            if (handled) {
                this._saveSchemeMeta(name, meta);
                return;
            }
        }

        let copied = 0;

        // 检查核心
        if (meta.resources.core.in_pool && meta.resources.core.hash) {
            // 从索引获取实际路径（poolIndex 里存的是相对 pool 根的路径）
            const relInPool = this.poolIndex.resources[meta.resources.core.hash];
            const poolFullPath = relInPool ? path.join(this.poolDir, relInPool) : null;
            if (poolFullPath && fs.existsSync(poolFullPath)) {
                // V3.5.8：按记录的相对路径还原（Forge 核心在 libraries/ 深层）
                const targetPath = this._resolveCoreTarget(schemePath, meta.resources.core);
                if (!fs.existsSync(targetPath)) {
                    fs.ensureDirSync(path.dirname(targetPath));
                    fs.copyFileSync(poolFullPath, targetPath);
                    copied++;
                }
                meta.resources.core.in_pool = false;
                // 增加引用计数
                this._incrementRefCount(meta.resources.core.hash);
            } else {
                // V3.5.8：pool 里找不到核心（被手动删除 / 索引漂移）。不要静默跳过——
                // 跳过会让状态被强行标成 FULL，而实际缺核心，启动时才报「找不到核心」。
                console.warn(`  ⚠️ 方案 ${name} 的核心在资源池中缺失（hash=${String(meta.resources.core.hash).slice(0, 12)}…），方案可能无法启动`);
            }
        }

        // 检查模组
        for (const mod of meta.resources.mods) {
            if (mod.in_pool && mod.hash) {
                const poolFullPath = path.join(this.poolDir, this.poolIndex.resources[mod.hash]);
                if (fs.existsSync(poolFullPath)) {
                    const targetPath = path.join(schemePath, 'mods', mod.file);
                    if (!fs.existsSync(targetPath)) {
                        fs.copyFileSync(poolFullPath, targetPath);
                        copied++;
                    }
                    mod.in_pool = false;
                    this._incrementRefCount(mod.hash);
                }
            }
        }

        // 检查插件
        for (const plugin of meta.resources.plugins) {
            if (plugin.in_pool && plugin.hash) {
                const poolFullPath = path.join(this.poolDir, this.poolIndex.resources[plugin.hash]);
                if (fs.existsSync(poolFullPath)) {
                    const targetPath = path.join(schemePath, 'plugins', plugin.file);
                    if (!fs.existsSync(targetPath)) {
                        fs.copyFileSync(poolFullPath, targetPath);
                        copied++;
                    }
                    plugin.in_pool = false;
                    this._incrementRefCount(plugin.hash);
                }
            }
        }

        meta.state = STATE.FULL;
        meta.updated_at = new Date().toISOString();
        this._saveSchemeMeta(name, meta);

        console.log(`  已从 pool 复制 ${copied} 个资源到方案目录`);
        console.log(`  方案 ${name} 已转为完整实例 (FULL)`);
    }

    async _pruneScheme(name) {
        const meta = this._loadSchemeMeta(name);
        const schemePath = this._getSchemePath(name);

        // 模组端（forge/neoforge/fabric/quilt）的依赖库结构复杂：核心位于 libraries/ 深层，
        // 还依赖启动脚本与整棵 libraries 目录。严禁把它逐文件拆分入池，否则切换后无法启动。
        // 默认策略：标记为完整实例 (FULL)，不做任何瘦身拆分。
        // 仅当 compress_mod_libraries 显式开启时，才走「整体压缩 libraries」——整包入池、
        // 切换时整包解压（见 _materializeScheme），绝不逐文件增量。
        if (this._isModLoaderScheme(meta)) {
            if (config.getConfig('compress_mod_libraries', false) === true) {
                await this._pruneModLibrariesAsBundle(name, meta, schemePath);
            } else {
                console.log(`  方案 ${name} 是模组端（${meta.type || meta.loader}），依赖库结构复杂，为保障稳定默认不拆分瘦身`);
                meta.state = STATE.FULL;
                meta.updated_at = new Date().toISOString();
                this._saveSchemeMeta(name, meta);
            }
            return;
        }

        if (meta.state === STATE.MINIMAL) {
            console.log(`  方案 ${name} 已是最小实例 (MINIMAL)`);
            return;
        }

        console.log(`  瘦身方案: ${name} (当前状态: ${meta.state})`);

        let removed = 0;

        // 检查核心
        if (meta.resources.core.hash && this._isResourceInPool(meta.resources.core.hash)) {
            // V3.5.8：按记录的相对路径删除（Forge 核心在 libraries/ 深层，不能只看方案根目录）
            const corePath = this._resolveCoreTarget(schemePath, meta.resources.core);
            if (fs.existsSync(corePath)) {
                fs.removeSync(corePath);
                removed++;
                meta.resources.core.in_pool = true;
                this._decrementRefCount(meta.resources.core.hash);
            }
        }

        // 检查模组
        for (const mod of meta.resources.mods) {
            if (mod.hash && this._isResourceInPool(mod.hash)) {
                const modPath = path.join(schemePath, 'mods', mod.file);
                if (fs.existsSync(modPath)) {
                    fs.removeSync(modPath);
                    removed++;
                    mod.in_pool = true;
                    this._decrementRefCount(mod.hash);
                }
            }
        }

        // 检查插件
        for (const plugin of meta.resources.plugins) {
            if (plugin.hash && this._isResourceInPool(plugin.hash)) {
                const pluginPath = path.join(schemePath, 'plugins', plugin.file);
                if (fs.existsSync(pluginPath)) {
                    fs.removeSync(pluginPath);
                    removed++;
                    plugin.in_pool = true;
                    this._decrementRefCount(plugin.hash);
                }
            }
        }

        // 重新判定状态
        let allShared = true;
        let allUnique = true;

        if (!meta.resources.core.in_pool) allUnique = false;
        if (meta.resources.core.in_pool) allShared = allShared && true;

        for (const mod of meta.resources.mods) {
            if (mod.in_pool) {
                allUnique = false;
            } else {
                allShared = false;
            }
        }
        for (const plugin of meta.resources.plugins) {
            if (plugin.in_pool) {
                allUnique = false;
            } else {
                allShared = false;
            }
        }

        if (allShared) {
            meta.state = STATE.MINIMAL;
        } else if (allUnique) {
            meta.state = STATE.FULL;
        } else {
            meta.state = STATE.PARTIAL;
        }

        meta.updated_at = new Date().toISOString();
        this._saveSchemeMeta(name, meta);

        console.log(`  已从方案目录移除 ${removed} 个可共享资源`);
        console.log(`  方案 ${name} 已转为 ${meta.state} 状态`);
    }

    /**
     * 模组端「整体压缩 libraries」：把整棵 libraries/ 打成单个 tar.gz 存入 pool/modlibs/，
     * 然后删除方案目录里的 libraries/。这是可选项（compress_mod_libraries 开启才走），
     * 与逐文件拆分入池完全不同——切换时整包解压还原（见 _materializeModLibrariesBundle）。
     */
    async _pruneModLibrariesAsBundle(name, meta, schemePath) {
        const libsDir = path.join(schemePath, 'libraries');
        if (!fs.existsSync(libsDir)) {
            console.log(`  方案 ${name} 无 libraries/ 目录，无需压缩`);
            meta.state = STATE.FULL;
            this._saveSchemeMeta(name, meta);
            return;
        }
        const bundleDir = path.join(this.poolDir, 'modlibs');
        fs.ensureDirSync(bundleDir);
        // 用核心 hash 前 12 位做包名：同版本模组端共享同一份压缩包
        const coreHash = String(meta.resources?.core?.hash || name);
        const fileName = `${coreHash.slice(0, 12)}-${meta.version || 'v'}.tar.gz`;
        const bundlePath = path.join(bundleDir, fileName);

        try {
            const size = tarGz.packDirToFile(libsDir, bundlePath);
            fs.removeSync(libsDir);
            meta.libBundle = { file: `modlibs/${fileName}`, size, packed_at: new Date().toISOString() };
            meta.state = STATE.MINIMAL;
            meta.updated_at = new Date().toISOString();
            this._saveSchemeMeta(name, meta);
            console.log(`  方案 ${name} 的 libraries/ 已整体压缩 (${(size / 1024 / 1024).toFixed(1)}MB)，切换时整包解压还原`);
        } catch (e) {
            // 打包失败绝不删原目录：保持 FULL，方案仍可正常启动
            console.warn(`  ⚠️ 方案 ${name} libraries 整体压缩失败（已跳过，方案保持完整）: ${e.message}`);
            meta.state = STATE.FULL;
            this._saveSchemeMeta(name, meta);
        }
    }

    /**
     * 模组端整包解压还原：materialize 时若发现 libBundle 记录，整包解压回 libraries/，
     * 绝不逐文件增量。解压成功后清除 libBundle 标记、状态转 FULL。
     * @returns {boolean} 是否处理了整包（true 时调用方应跳过常规逐文件补齐）
     */
    _materializeModLibrariesBundle(meta, schemePath) {
        if (!meta.libBundle || !meta.libBundle.file) return false;
        const bundlePath = path.join(this.poolDir, meta.libBundle.file);
        const libsDir = path.join(schemePath, 'libraries');
        if (!fs.existsSync(bundlePath)) {
            console.warn(`  ⚠️ 方案 ${meta.name} 的 libraries 整体压缩包缺失（${meta.libBundle.file}），方案可能无法启动`);
            return false;
        }
        try {
            // 整包解压（覆盖同名文件；不清空 libraries，避免误删用户手动加的文件）
            const r = tarGz.unpackFileTo(bundlePath, libsDir);
            delete meta.libBundle;
            meta.state = STATE.FULL;
            meta.updated_at = new Date().toISOString();
            console.log(`  已从整体压缩包还原 libraries/（${r.files} 个文件，整包解压非增量）`);
            return true;
        } catch (e) {
            console.warn(`  ⚠️ 方案 ${meta.name} libraries 整包解压失败: ${e.message}`);
            return false;
        }
    }

    // ==================== 辅助方法 ====================

    _getRequiredJava(version) {
        // V3.5.7：改为复用 JreManager 的映射。旧实现用 parseFloat 比较，
        // parseFloat('1.8.9')=1.8 被当成 1.80 > 1.16，导致 1.8/1.9 等版本
        // 被误判为需要 Java 21，写进 scheme.yaml 的 compatibility.java 也是错的。
        try {
            if (!this._jreManagerForJava) {
                const JreManager = require('./jre_manager');
                this._jreManagerForJava = new JreManager();
            }
            return this._jreManagerForJava.getRequiredJavaVersion(version);
        } catch (e) {
            // 兜底：即使 JreManager 不可用也不能再退回 parseFloat 的老逻辑
            return '17';
        }
    }

    _isEcoIncompatible(meta) {
        // 检查核心类型/版本变更是否导致生态不兼容
        // 简单实现：核心类型或版本变更视为不兼容
        return true;
    }

    /**
     * 是否为模组端方案（forge / neoforge / fabric / quilt）。
     * 这类方案的核心依赖 libraries/ 与启动脚本的整体结构，不能按单文件拆分入池瘦身。
     */
    _isModLoaderScheme(meta) {
        if (!meta) return false;
        const type = String(meta.type || '').toLowerCase();
        const loader = String(meta.loader || '').toLowerCase();
        return MOD_LOADER_TYPES.has(type) || MOD_LOADER_TYPES.has(loader);
    }

    _generateDefaultFiles(schemePath, version, type = 'vanilla') {
        // server.properties
        const propsPath = path.join(schemePath, 'server.properties');
        if (!fs.existsSync(propsPath)) {
            const props = this._generateDefaultProperties(version);
            fs.writeFileSync(propsPath, props, 'utf8');
        }

        // eula.txt
        const eulaPath = path.join(schemePath, 'eula.txt');
        if (!fs.existsSync(eulaPath)) {
            fs.writeFileSync(eulaPath, this._generateEula(), 'utf8');
        }

        // bukkit.yml / spigot.yml：仅 Bukkit 系核心需要。
        // 纯净端（vanilla/forge/neoforge/fabric/quilt）绝不生成；
        // 老方案若已存在这两份文件，静默保留（不主动删除，避免破坏用户手改内容）。
        const engineType = String(type || 'vanilla').toLowerCase();
        if (BUKKIT_CONFIG_TYPES.has(engineType)) {
            const bukkitPath = path.join(schemePath, 'bukkit.yml');
            if (!fs.existsSync(bukkitPath)) {
                fs.writeFileSync(bukkitPath, this._generateBukkitYml(), 'utf8');
            }

            const spigotPath = path.join(schemePath, 'spigot.yml');
            if (!fs.existsSync(spigotPath)) {
                fs.writeFileSync(spigotPath, this._generateSpigotYml(), 'utf8');
            }
        }
    }

    _generateDefaultProperties(version) {
        const port = 25565;
        return `# Minecraft server properties
# Generated by wow
# Version: ${version}
# Date: ${new Date().toISOString()}

server-port=${port}
motd=A Minecraft Server
gamemode=survival
difficulty=easy
max-players=20
online-mode=true
view-distance=10
allow-flight=false
spawn-protection=16
pvp=true
enable-command-block=false
`;
    }

    _generateEula() {
        return `# By changing the setting below to TRUE you are indicating your agreement to our EULA (https://aka.ms/MinecraftEULA).
# Auto-generated by wow~ (agreed by default)
eula=true
`;
    }

    _generateBukkitYml() {
        return `# Bukkit configuration
# Generated by wow
settings:
  allow-end: true
  warn-on-overload: true
  permissions-file: permissions.yml
  update-folder: update
  plugin-profiling: false
  connection-throttle: 4000
  query-plugins: true
  deprecated-verbose: default
  shutdown-message: Server closed
spawn-limits:
  monsters: 70
  animals: 10
  water-animals: 5
  water-ambient: 20
  water-underground-creature: 5
  axolotls: 5
  ambient: 15
`;
    }

    _generateSpigotYml() {
        return `# Spigot configuration
# Generated by wow
config-version: 12
settings:
  debug: false
  save-user-cache-on-stop-only: false
  bungeecord: false
  late-bind: false
  sample-count: 12
  player-shuffle: 0
  user-cache-size: 1000
  moved-wrongly-threshold: 0.0625
  moved-too-quickly-multiplier: 10.0
  timeout-time: 60
  restart-on-crash: true
  restart-script: ./wow.sh
  netty-threads: 4
  attribute:
    maxHealth:
      max: 2048.0
    movementSpeed:
      max: 2048.0
    attackDamage:
      max: 2048.0
messages:
  whitelist: You are not whitelisted on this server!
  unknown-command: Unknown command. Type "/help" for help.
  server-full: The server is full!
  outdated-client: Outdated client! Please use {0}
  outdated-server: Outdated server! I\'m still on {0}
  restart: Server is restarting
commands:
  silent-commandblock-console: false
  replace-commands:
    - setblock
    - summon
    - testforblock
    - tellraw
  tab-complete: 0
  send-namespaced: true
  log: true
  spam-exclusions:
    - /skill
`;
    }

    _installCoreFromPack(fromPack, targetDir) {
        // TODO: 从整合包安装核心
        console.log('从整合包安装核心功能待实现');
        return null;
    }
}

module.exports = SchemeManager;