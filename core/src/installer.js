/**
 * 服务端安装模块
 * - 下载服务端核心（vanilla, paper, purpur, spigot, bukkit, mohist, catserver, leaves...）
 * - 模组加载器（forge / fabric / neoforge / quilt）通过官方安装器安装：
 *   下载 installer.jar → java -jar 运行安装器 → 生成服务端核心
 * - 支持多种下载源；vanilla 版本清单支持镜像源轮换（默认镜像 → mojang → bangbang93）
 * - 安装后自动创建基础目录、记录配置、共享核心到 pool/cores/
 */

const fs = require('fs-extra');
const path = require('path');
const { spawn } = require('child_process');
const axios = require('axios');
const AdmZip = require('adm-zip');
const ProgressBar = require('progress');
const yaml = require('js-yaml');
const utils = require('./utils');
const config = require('./config');
const JreManager = require('./jre_manager');
// V3.5.0：事件日志
const { logger } = require('./log');

// 模组加载器安装器下载的镜像源（按优先级尝试）：
// 1) 配置默认镜像（通常 bmclapi2.bangbang93.com）
// 2) 各加载器官方 Maven
// 3) BMCLAPI2 镜像加速
const BMCLAPI2 = 'https://bmclapi2.bangbang93.com';
const MOJANG_META = 'https://launchermeta.mojang.com';

// ==================== P0：安装阶段错误分类 ====================
//
// 安装器（java -jar forge-installer.jar）运行期输出的特征行。
// 服务端模式必须带 --installServer；若误用客户端模式，安装器会打印
// "Patching net/minecraft/client/..." 之类的行，随后往往退出码 1。
// 旧实现用 stdio:'inherit' 直接透传，既捕获不到这些行，也无法在失败时
// 区分「安装阶段」与「服务器运行阶段」，导致上层把安装失败误判为服务器崩溃。
const CLIENT_MODE_PATTERNS = [
    /Patching\s+net[\/\\.]minecraft[\/\\.]client\b/i,
    /patching.*client/i,
    /net[\/\\.]minecraft[\/\\.]client\./i,
    /client\.jar\b/i,
    /MinecraftClient\b/i,
    /Downloading client/i
];

/**
 * 结构化安装错误：携带阶段标记、安装器尾部输出与日志路径，
 * 供上层（pack_generator / server）区分「核心安装失败」与「服务器崩溃」。
 */
class CoreInstallError extends Error {
    constructor(message, meta = {}) {
        super(message);
        this.name = 'CoreInstallError';
        this.phase = 'core-install';
        this.clientMode = meta.clientMode === true;
        this.tail = Array.isArray(meta.tail) ? meta.tail : [];
        this.installLogPath = meta.installLogPath || null;
        this.exitCode = meta.exitCode;
        this.cause = meta.cause || null;
    }
}

/** 检测一行安装器输出是否为「误用客户端安装模式」特征 */
function looksLikeClientMode(line) {
    const s = String(line == null ? '' : line);
    return CLIENT_MODE_PATTERNS.some(re => re.test(s));
}

// vanilla 版本清单镜像源轮换顺序：默认配置 → mojang 官方 → bangbang93
function vanillaManifestMirrors(defaultMirror) {
    return [defaultMirror, MOJANG_META, BMCLAPI2].filter(Boolean);
}

// 服务端核心下载配置
const SERVER_SOURCES = {
    vanilla: {
        type: 'vanilla', kind: 'direct',
        fileName: (version) => `vanilla-${version}.jar`,
        needsManifest: true
    },
    forge: {
        type: 'forge', kind: 'installer',
        // 安装器下载候选（按优先级）：官方 Maven → BMCLAPI2
        installerCandidates: (mc, loader) => [
            `https://maven.minecraftforge.net/net/minecraftforge/forge/${mc}-${loader}/forge-${mc}-${loader}-installer.jar`,
            `${BMCLAPI2}/forge/download?mcversion=${mc}&version=${loader}&category=installer&format=jar`
        ],
        // 启动器安装参数（在服务器目录下运行）
        installArgs: () => ['--installServer'],
        // 安装后生成的服务端核心名匹配
        serverJarPattern: /^forge-.+-server\.jar$/,
        installerJarName: (mc, loader) => `forge-${mc}-${loader}-installer.jar`,
        resolveLoader: 'forge'
    },
    fabric: {
        type: 'fabric', kind: 'installer',
        installerCandidates: (mc, loader) => [
            `https://maven.fabricmc.net/net/fabricmc/fabric-installer/${loader}/fabric-installer-${loader}.jar`,
            `${BMCLAPI2}/maven/net/fabricmc/fabric-installer/${loader}/fabric-installer-${loader}.jar`
        ],
        // Fabric 服务端安装：server 子命令需指定 -mcversion，并自动下载 Minecraft
        installArgs: (mc) => ['server', '-mcversion', mc, '-downloadMinecraft'],
        serverJarPattern: /^fabric-server-launch\.jar$/,
        installerJarName: (mc, loader) => `fabric-installer-${loader}.jar`,
        resolveLoader: 'fabric'
    },
    neoforge: {
        type: 'neoforge', kind: 'installer',
        installerCandidates: (mc, loader) => [
            `https://maven.neoforged.net/releases/net/neoforged/neoforge/${loader}/neoforge-${loader}-installer.jar`,
            `${BMCLAPI2}/maven/net/neoforged/neoforge/${loader}/neoforge-${loader}-installer.jar`
        ],
        installArgs: () => ['--installServer'],
        serverJarPattern: /^neoforge-.+-server\.jar$/,
        installerJarName: (mc, loader) => `neoforge-${loader}-installer.jar`,
        resolveLoader: 'neoforge'
    },
    quilt: {
        type: 'quilt', kind: 'installer',
        installerCandidates: (mc, loader) => [
            `https://maven.quiltmc.org/repository/release/org/quiltmc/quilt-installer/${loader}/quilt-installer-${loader}.jar`
        ],
        // Quilt 服务端安装：install server <mc 版本>
        installArgs: (mc) => ['install', 'server', mc],
        serverJarPattern: /^quilt-server-launch\.jar$/,
        installerJarName: (mc, loader) => `quilt-installer-${loader}.jar`,
        resolveLoader: 'quilt'
    },
    // Paper（V3.5.6 修复）
    // 旧接口 ${mirror}/paper/<ver>/latest/download 全部 404：
    // BMCLAPI 仅镜像 Forge / MC 官方资源，不提供 Paper 分发；
    // PaperMC 自身也已从 api.papermc.io/v2 迁移到 fill.papermc.io/v3。
    // kind: 'papermc' → 走 _resolvePaperBuild() 解析真实下载直链。
    paper: {
        type: 'paper', kind: 'papermc',
        fileName: (version) => `paper-${version}.jar`
    },
    purpur: {
        type: 'purpur', kind: 'direct',
        url: (version) => `https://api.purpurmc.org/v2/purpur/${version}/latest/download`,
        fileName: (version) => `purpur-${version}.jar`
    },
    // Spigot / CraftBukkit（V3.5.6 修复）
    // 二者官方不提供预编译 jar，必须用 BuildTools 现场构建（需 JDK + 联网 + 数分钟）。
    // 旧 URL ${mirror}/spigot/... 同样 404，此处改为给出明确指引而非静默失败。
    spigot: {
        type: 'spigot', kind: 'unsupported',
        reason: 'Spigot 官方不提供预编译服务端，需用 BuildTools 现场构建。',
        suggestion: '推荐改用 Paper（完全兼容 Spigot 插件，性能更好）：wow install paper <版本>'
    },
    bukkit: {
        type: 'bukkit', kind: 'unsupported',
        reason: 'CraftBukkit 官方不提供预编译服务端，需用 BuildTools 现场构建。',
        suggestion: '推荐改用 Paper（完全兼容 Bukkit 插件）：wow install paper <版本>'
    },
    // 中文社区核心（Mohist / 墨端）
    // 下载源变迁史：
    //   1) dl.mohistmc.cn:41211 —— 2025 年停用（域名无 DNS 解析）
    //   2) mohistmc.com/api/v2 —— 2026-11 起返回 410 Gone（API 已整体移除）
    //   3) api.mohistmc.com  —— 现行官方 API（文档 https://api.mohistmc.com/docs-ui）
    // 现行 API 构建标识为「数字构建号」（非 v2 时代的 git sha），
    // 未显式指定 -b 时通过 /builds/latest 解析；响应还带 file_sha256 可供校验。
    mohist: {
        type: 'mohist', kind: 'direct',
        apiBase: 'https://api.mohistmc.com',
        // 解析某 MC 版本的最新可用构建，返回 { id, sha256, urls:[API源, latest源, CDN直链] }
        resolveBuild: async (version) => {
            const base = 'https://api.mohistmc.com';
            const { data } = await axios.get(
                `${base}/project/mohist/${version}/builds/latest`,
                { timeout: 30000, headers: { 'User-Agent': 'wow-mc-manager' } }
            );
            if (data && data.id != null) {
                const id = data.id;
                const urls = [
                    `${base}/project/mohist/${version}/builds/${id}/download`,
                    `${base}/project/mohist/${version}/builds/latest/download`
                ];
                if (data.commit && data.commit.hash) {
                    // 官方 CDN 直链（API 端点 302 的落点），作第三备用源
                    const sha8 = String(data.commit.hash).slice(0, 8);
                    urls.push(`https://mohistmc.com/builds-raw/builds/mohist/${version}/${id}/mohist-${version}-${sha8}-server.jar`);
                }
                return { id, sha256: data.file_sha256, urls: [...new Set(urls)] };
            }
            throw new Error('无法从 Mohist API 解析最新构建');
        },
        url: (version, buildId) => `https://api.mohistmc.com/project/mohist/${version}/builds/${buildId}/download`,
        fileName: (version, buildId) => `mohist-${version}-${buildId}.jar`,
        needsBuild: false,
        // 与官方 /project/mohist/versions 保持一致（动态查询失败时回落此列表）
        supportedVersions: ['1.7.10', '1.12.2', '1.16.5', '1.18.2', '1.19.2', '1.19.4', '1.20.1', '1.20.2', '1.21.1', '1.21.4']
    },
    catserver: {
        type: 'catserver', kind: 'direct',
        url: (version) => {
            const urls = {
                '1.12.2': 'https://catserver.moe/download/universal',
                '1.16.5': 'https://catmc.org/download/catserver_1_16_5',
                '1.18.2': 'https://catmc.org/download/catserver_1_18_2'
            };
            return urls[version] || null;
        },
        fileName: (version) => `catserver-${version}.jar`
    },
    // 其他
    // Leaves（V3.5.6 修复）：旧 ${mirror}/leaves/... 已 404，改走 GitHub Releases 解析。
    leaves: {
        type: 'leaves', kind: 'github-release',
        repo: 'LeavesMC/Leaves',
        // 在 release 资产中挑与该 MC 版本匹配的 jar
        assetPattern: (version) => new RegExp(`leaves.*${version.replace(/\./g, '\\.')}.*\\.jar$`, 'i'),
        fileName: (version) => `leaves-${version}.jar`
    }
};

class Installer {
    constructor() {
        this.config = config;
        this.mirror = this.config.getConfig('download.mirror', BMCLAPI2);
        this.serverDir = utils.getServerDir();
        this.jreManager = new JreManager();
    }

    /**
     * 获取服务端核心信息
     */
    getServerInfo(type) {
        return SERVER_SOURCES[type] || null;
    }

    /**
     * 获取支持的版本列表
     */
    async getAvailableVersions(type) {
        const source = SERVER_SOURCES[type];
        if (!source) throw new Error(`不支持的服务端类型: ${type}`);

        if (type === 'vanilla') {
            return this._getVanillaVersions();
        }
        if (type === 'paper') {
            return this._getPaperVersions();
        }
        if (type === 'purpur') {
            return this._getPurpurVersions();
        }
        if (type === 'mohist') {
            return this._getMohistVersions();
        }
        if (type === 'catserver') {
            return Object.keys(SERVER_SOURCES.catserver.url({}));
        }
        // 模组加载器：返回常见 MC 版本供选择（具体加载器版本会自动解析）
        if (source.kind === 'installer') {
            return ['1.12.2', '1.16.5', '1.18.2', '1.19.2', '1.20.1', '1.20.4', '1.21.1', '1.21.4'];
        }

        // 其他类型返回预定义列表或空
        return ['1.12.2', '1.16.5', '1.18.2', '1.19.2', '1.20.1', '1.20.4', '1.21'];
    }

    /**
     * Mohist 版本列表：动态查官方 API（/project/mohist/versions），
     * 网络/接口异常时回落硬编码列表，保证离线也有可用版本可选。
     */
    async _getMohistVersions() {
        try {
            const { data } = await axios.get(
                'https://api.mohistmc.com/project/mohist/versions',
                { timeout: 15000, headers: { 'User-Agent': 'wow-mc-manager' } }
            );
            if (Array.isArray(data) && data.length) {
                const names = data.map(v => v && v.name).filter(Boolean);
                if (names.length) return names;
            }
        } catch (e) {
            logger.warn(`Mohist 版本列表查询失败，回落内置列表: ${e.message}`);
        }
        return SERVER_SOURCES.mohist.supportedVersions || [];
    }

    /**
     * 安装入口：根据类型分支（直连下载 / 安装器安装）
     */
    async install(type, version, build = null, targetDir = null) {
        const source = SERVER_SOURCES[type];
        if (!source) {
            throw new Error(`不支持的服务端类型: ${type}`);
        }

        const installDir = targetDir || this.serverDir;
        fs.ensureDirSync(installDir);

        logger.impt(`安装服务端核心: ${type} ${version}${build ? ' (构建 ' + build + ')' : ''}`);

        if (source.kind === 'installer') {
            try {
                const p = await this._installModLoader(type, version, build, installDir);
                logger.info(`安装完成(加载器): ${type} ${version}`);
                return p;
            } catch (e) {
                logger.erro(`安装失败(加载器): ${type} ${version} -> ${e.message}`);
                throw e;
            }
        }

        // ---- 直连下载型 ----
        // 先拦截明确不支持的类型，避免在计算 fileName 时抛出无关错误
        if (source.kind === 'unsupported') {
            throw new Error(`${source.reason}\n  → ${source.suggestion}`);
        }

        // Mohist：构建号未显式指定（-b）时先经 API 解析最新构建，再计算文件名。
        // 修复旧时序缺陷：fileName 在构建号解析之前计算，落盘名成了
        // mohist-<ver>-undefined.jar，已存在检查与版本隔离清理也随之失配。
        let fallbackUrls = [];
        if (type === 'mohist' && !build) {
            console.log('正在查询 Mohist 最新构建...');
            const resolved = await source.resolveBuild(version);
            build = resolved.id;
            fallbackUrls = (resolved.urls || []).filter(u => u !== source.url(version, build));
        }

        const fileName = source.fileName(version, build || source.knownBuilds?.[version]);
        const targetPath = path.join(installDir, fileName);

        // 版本隔离：安装前清理目标目录下其它服务端核心，避免多个核心堆在根目录
        this._cleanupOtherCores(installDir, fileName);

        if (fs.existsSync(targetPath)) {
            console.log(`服务端核心已存在: ${fileName}`);
            this._recordConfig(type, version);
            return targetPath;
        }

        let downloadUrl;
        if (type === 'vanilla') {
            // V3.6.4：恢复 BMCLAPI 国内镜像最高优先级（-v 直装原版也走镜像）
            const vCandidates = await this._vanillaDownloadCandidates(version);
            downloadUrl = vCandidates[0];
            fallbackUrls = vCandidates.slice(1);
        } else if (type === 'mohist') {
            // 构建号已在上方解析（或由 -b 显式指定），直接取下载直链
            downloadUrl = source.url(version, build);
        } else if (source.kind === 'papermc') {
            // V3.5.6：PaperMC 迁移至 fill.papermc.io/v3，需先解析 build 再取直链
            console.log('正在查询 PaperMC 最新构建...');
            downloadUrl = await this._resolvePaperBuild(version);
        } else if (source.kind === 'github-release') {
            console.log('正在查询 GitHub Releases...');
            downloadUrl = await this._resolveGithubReleaseAsset(source, version);
        } else if (typeof source.url === 'function') {
            downloadUrl = source.url(version, this.mirror);
        } else {
            downloadUrl = source.url;
        }

        if (!downloadUrl) {
            throw new Error(`无法获取 ${type} ${version} 的下载链接`);
        }

        console.log(`下载 ${type} ${version}...`);
        console.log(`URL: ${downloadUrl}`);

        const tempPath = path.join(installDir, `${fileName}.tmp`);
        try {
            await this._downloadWithFallbacks(downloadUrl, tempPath, fallbackUrls);
            fs.renameSync(tempPath, targetPath);
            console.log(`下载完成: ${targetPath}`);

            this._recordConfig(type, version);
            await this._copyToPool(type, version, targetPath);
            logger.info(`安装完成: ${type} ${version} -> ${targetPath}`);
            return targetPath;
        } catch (e) {
            if (fs.existsSync(tempPath)) fs.removeSync(tempPath);
            logger.erro(`安装失败: ${type} ${version} -> ${e.message}`);
            throw new Error(`下载失败: ${e.message}`);
        }
    }

    /**
     * 带备份源的下载：依次尝试主 URL 与各 fallback，任一成功即可；
     * 并对「空文件」（如被 CDN 拦截返回 0 字节）做校验，避免静默写入假成功。
     */
    async _downloadWithFallbacks(url, destPath, fallbacks = []) {
        const candidates = [url, ...fallbacks].filter(Boolean);
        let lastErr = null;
        for (let i = 0; i < candidates.length; i++) {
            const u = candidates[i];
            const hasFallback = i < candidates.length - 1;
            try {
                // 与 _downloadFirst 同一套熔断策略：有备用源才限制速度
                await this._downloadFile(u, destPath, hasFallback
                    ? { minSpeedBps: 80 * 1024, probeMs: 15000, stallMs: 20000 }
                    : { stallMs: 30000 });
                if (fs.existsSync(destPath) && fs.statSync(destPath).size > 0) {
                    return;
                }
                // 下载到 0 字节：清理后尝试下一个源
                if (fs.existsSync(destPath)) fs.removeSync(destPath);
                lastErr = new Error('下载内容为 0 字节（可能被 CDN 拦截）');
            } catch (e) {
                lastErr = e;
                if (fs.existsSync(destPath)) fs.removeSync(destPath);
            }
        }
        throw new Error(lastErr ? lastErr.message : '所有下载源均失败');
    }

    /**
     * 记录安装结果到配置
     */
    _recordConfig(type, version) {
        this.config.setConfig('server.version', version);
        this.config.setConfig('server.type', type);
    }

    /**
     * 模组加载器安装：下载安装器 → java 运行安装器 → 生成服务端核心
     */
    async _installModLoader(type, mc, loader, installDir) {
        const source = SERVER_SOURCES[type];
        // 解析加载器版本（未提供则自动查询）
        if (!loader) {
            loader = await this._resolveLoader(type, mc);
            console.log(`自动选择 ${type} 加载器版本: ${loader}`);
        }

        const installerName = source.installerJarName(mc, loader);
        const installerPath = path.join(installDir, installerName);

        // 清理旧安装器
        for (const f of fs.readdirSync(installDir)) {
            if (f.endsWith('-installer.jar')) {
                try { fs.removeSync(path.join(installDir, f)); } catch (e) {}
            }
        }

        // 下载安装器（多镜像源轮换）
        const candidates = source.installerCandidates(mc, loader);
        console.log(`下载 ${type} 安装器（MC ${mc}，加载器 ${loader}）...`);
        await this._downloadFirst(candidates, installerPath);

        // 预下载原版核心，并放到安装器「期望的位置」，使其跳过「自行下载原版核心」这一步。
        // 关键：现代 Forge/NeoForge 安装器仅在目标文件已存在时才跳过下载，
        // 而该目标路径写在安装器 jar 内 install_profile.json 的 serverJarPath（含 {LIBRARY_DIR} 等占位符），
        // 并非固定放在根目录的 minecraft_server.<mc>.jar（放错位置安装器仍会自行下载并卡在慢速 mojang）。
        const vanillaInfo = this._resolveInstallerVanillaTarget(installerPath, mc, installDir);
        if (vanillaInfo) {
            try {
                // V3.6.4：统一走 _vanillaDownloadCandidates，保证 BMCLAPI 镜像优先于 mojang
                const vanillaCandidates = await this._vanillaDownloadCandidates(vanillaInfo.mc);

                // 仅对缺失的目标下载（避免重复），下载一次后复制到其余目标以省流量
                const missing = vanillaInfo.targetPaths.filter(p => !fs.existsSync(p));
                if (missing.length === 0) {
                    console.log(`原版核心已存在于安装器期望位置，安装器将直接复用`);
                } else {
                    // V3.6.2：先找 pool。原版核心是大文件（几十 MB），
                    // 若池里已有同版本的 vanilla 核心，直接复制，不必再经历
                    // 「bmclapi 7% / ETA 2669s」那种下载。
                    const pooledVanilla = this._findPooledVanilla(vanillaInfo.mc);
                    if (pooledVanilla) {
                        for (const p of missing) {
                            fs.ensureDirSync(path.dirname(p));
                            fs.copyFileSync(pooledVanilla.path, p);
                        }
                        console.log(`♻️  复用 pool 中的原版核心（${vanillaInfo.mc}）：` +
                            `${path.basename(pooledVanilla.path)}，跳过下载`);
                    } else {
                        console.log(`预下载原版核心（${vanillaInfo.mc}），供 ${type} 安装器复用，避免其自行下载...`);
                        const firstTarget = missing[0];
                        fs.ensureDirSync(path.dirname(firstTarget));
                        await this._downloadFirst(vanillaCandidates, firstTarget);
                        const sz = fs.statSync(firstTarget).size;
                        // 完整性校验：原版服务端核心至少数十 MB，过小说明下载被截断
                        if (sz < 10 * 1024 * 1024) {
                            try { fs.removeSync(firstTarget); } catch (e) {}
                            throw new Error(`原版核心下载不完整（${Math.round(sz / 1024 / 1024)}MB），疑似被截断`);
                        }
                        for (const p of missing.slice(1)) {
                            fs.ensureDirSync(path.dirname(p));
                            fs.copyFileSync(firstTarget, p);
                        }
                        console.log(`✅ 原版核心已就绪: ${path.basename(firstTarget)} (${Math.round(sz / 1024 / 1024)}MB)，放置于 ${missing.length} 个安装器期望位置`);
                    }
                }
            } catch (e) {
                console.warn(`⚠️ 预下载原版核心失败，将交由 ${type} 安装器自行下载: ${e.message}`);
            }
        } else {
            console.log(`该 ${type} 安装器无 serverJarPath 声明，跳过原版核心预下载（由其自行处理）`);
        }

        // 解析 java（与 server 启动一致：版本管理器环境下也能拿到真实 Java）
        const java = await this._resolveJava(mc);
        const args = [].concat(['-jar', installerName], source.installArgs(mc));
        console.log(`运行安装器: ${java} ${args.join(' ')}`);
        console.log(`   （工作目录: ${installDir}）`);

        await this._runInstaller(java, args, installDir);

        // 检测生成的服务端核心（现代 Forge/NeoForge 会把核心生成在 libraries/ 子目录，需递归扫描）
        // V3.5.8：Forge/NeoForge 的产物布局随版本变化极大（老版根目录 forge-<mc>-<ver>.jar、
        // 1.17+ libraries/.../forge-<mc>-<ver>-server.jar、1.21+ 只剩 args 文件），
        // 旧的单一 pattern 会把「路径找错」，统一走 _detectForgeJar 多策略探测。
        const isForgeFamily = (type === 'forge' || type === 'neoforge');
        const serverJarAbs = isForgeFamily
            ? this._detectForgeJar(installDir, type)
            : this._detectServerJar(installDir, source.serverJarPattern);
        if (!serverJarAbs) {
            throw new Error(`安装器执行完成，但未在 ${installDir} 找到匹配的服务端核心（${source.serverJarPattern}）。请检查 java 输出。`);
        }
        const serverJar = path.relative(installDir, serverJarAbs);
        console.log(`✅ 已生成服务端核心: ${serverJar}`);

        // 记录配置 & 共享核心
        this._recordConfig(type, mc);
        this.config.setConfig('server.jar', serverJar);

        // 现代 Forge / NeoForge 用 args.txt 启动（不再能用 java -jar），记录启动参数文件
        const argsFileAbs = this._detectForgeArgsFile(serverJarAbs);
        this.config.setConfig('server.launchArgsFile', argsFileAbs ? path.relative(installDir, argsFileAbs) : '');
        if (argsFileAbs) console.log(`🔧 检测到启动参数文件（用 @args 方式启动）: ${path.relative(installDir, argsFileAbs)}`);

        // 预拉原版核心到根目录：Fabric/Quilt 的运行启动器会复用它，避免运行时再连慢速 mojang；
        // Forge/NeoForge 上方已按 serverJarPath 预置，这里兜底确保根目录也有完整副本。
        await this._ensureVanillaAtRoot(installDir, mc, type);

        // Quilt/Fabric 启动器生成的 *-server-launcher.properties 默认写 serverJar=server.jar，
        // 但上方预拉的原版核心命名为 minecraft_server.<mc>.jar，导致开服时报缺少 server.jar。
        // 这里把属性里的 serverJar 指向真实文件名，使其能找到游戏核心（不改名、不重复占 46MB）。
        await this._patchLauncherServerJar(installDir, mc);

        await this._copyToPool(type, mc, serverJarAbs);

        // 安装完成后的废弃文件清理（installer jar + Forge/NeoForge 不再需要的根目录原版核心）
        this.cleanupInstallerArtifacts(installDir, type, { serverJarAbs });
        return serverJarAbs;
    }

    /**
     * 模组端安装/拉取完成后的废弃文件清理。
     *
     * 1) 安装器 jar（*-installer.jar）：下载完就没用了，一律删除，避免混淆与误选核心。
     * 2) 根目录原版核心 minecraft_server.*.jar：
     *    - Forge/NeoForge 用 @args 方式启动、原版核心已在 libraries/ 内，根目录副本不再需要 → 删除。
     *    - Fabric/Quilt 的运行启动器需要复用根目录原版核心（见 _ensureVanillaAtRoot）→ 保留。
     *    - 仅当确认模组核心已成功生成（serverJarAbs 存在）才删，避免安装异常时误删兜底核心。
     *
     * 全流程幂等、吞掉单文件删除异常，绝不影响主安装流程。
     * @param {string} installDir 方案/安装目录
     * @param {string} type       核心类型（forge/neoforge/fabric/quilt）
     * @param {{serverJarAbs?:string}} opts
     * @returns {{removed:string[], kept:string[]}}
     */
    cleanupInstallerArtifacts(installDir, type, opts = {}) {
        const result = { removed: [], kept: [] };
        try {
            if (!installDir || !fs.existsSync(installDir)) return result;
            const isForgeFamily = type === 'forge' || type === 'neoforge';
            const coreReady = Boolean(opts.serverJarAbs && fs.existsSync(opts.serverJarAbs));

            for (const name of fs.readdirSync(installDir)) {
                const full = path.join(installDir, name);
                let isFile = false;
                try { isFile = fs.statSync(full).isFile(); } catch (e) { continue; }
                if (!isFile) continue;

                // 安装器 jar：所有类型都删（forge-/neoforge-/fabric-/quilt- installer）
                if (/-installer(?:-[^\\/]*)?\.jar$/i.test(name)) {
                    try { fs.removeSync(full); result.removed.push(name); } catch (e) { result.kept.push(name); }
                    continue;
                }

                // 根目录原版核心：仅 Forge/NeoForge 且确认核心已就位时删除
                if (isForgeFamily && coreReady && /^minecraft_server\..*\.jar$/i.test(name)) {
                    try { fs.removeSync(full); result.removed.push(name); } catch (e) { result.kept.push(name); }
                }
            }
        } catch (e) { /* 清理是收尾动作，失败不影响主流程 */ }
        return result;
    }

    /**
     * 从模组安装器 jar 内读取 install_profile.json，解析 Forge/NeoForge 期望的原版核心路径。
     * 安装器的 downloadVanilla 仅在「目标文件已存在」时跳过下载，而该目标路径写在 serverJarPath，
     * 形如 {LIBRARY_DIR}/net/minecraft/server/{MINECRAFT_VERSION}/server-{MINECRAFT_VERSION}.jar。
     * 把官方原版核心预置到该路径，安装器即复用、不再连慢速 mojang 下载。
     * 返回 { targetPaths: [绝对路径...], mc } 或 null（无 install_profile.json / 无 serverJarPath）。
     */
    _resolveInstallerVanillaTarget(installerPath, mc, installDir) {
        try {
            const zip = new AdmZip(installerPath);
            const entry = zip.getEntry('install_profile.json');
            if (!entry) return null;
            const profile = JSON.parse(entry.getData().toString('utf8'));
            const serverJarPath = profile.serverJarPath;
            if (!serverJarPath || typeof serverJarPath !== 'string') return null;
            const mcVersion = profile.minecraft || mc;
            const tokens = {
                ROOT: installDir,
                LIBRARY_DIR: path.join(installDir, 'libraries'),
                MINECRAFT_VERSION: mcVersion
            };
            const substituted = serverJarPath.replace(/\{([A-Z_]+)\}/g, (m, k) => (k in tokens ? tokens[k] : m));
            const primary = path.isAbsolute(substituted) ? substituted : path.resolve(installDir, substituted);
            // 保险：部分安装器也会读根目录的 minecraft_server.<mc>.jar
            const fallbackRoot = path.join(installDir, `minecraft_server.${mcVersion}.jar`);
            const targetPaths = [primary];
            if (path.resolve(fallbackRoot) !== path.resolve(primary)) targetPaths.push(fallbackRoot);
            return { targetPaths, mc: mcVersion };
        } catch (e) {
            return null;
        }
    }

    /**
     * 安装完成后，把官方原版核心预置到安装目录根 minecraft_server.<mc>.jar。
     * 用途：Fabric / Quilt 的运行启动器（fabric-server-launch.jar / quilt-server-launch.jar）
     * 启动时会优先复用目录里已存在的 minecraft_server.<mc>.jar，跳过从 mojang 拉取
     * （它们的安装器本身不复用预置文件、安装阶段仍会自行下载，故只能帮到运行时）。
     * Forge / NeoForge 已在上方按 serverJarPath 预置，这里兜底确保根目录也有完整副本。
     * 下载源优先 BMCLAPI2 按 SHA1 精确寻址（快且字节一致），失败则回退 mojang。
     */
    async _ensureVanillaAtRoot(installDir, mc, type) {
        const target = path.join(installDir, `minecraft_server.${mc}.jar`);
        if (fs.existsSync(target) && fs.statSync(target).size >= 10 * 1024 * 1024) {
            return; // 已存在且完整，运行启动器会直接复用
        }
        try {
            // V3.6.4：统一走 _vanillaDownloadCandidates，保证 BMCLAPI 镜像优先于 mojang
            const candidates = await this._vanillaDownloadCandidates(mc);
            console.log(`预拉原版核心到根目录（${mc}），供 ${type} 运行时启动器复用，避免其从 mojang 拉取...`);
            fs.ensureDirSync(installDir);
            await this._downloadFirst(candidates, target);
            const sz = fs.statSync(target).size;
            if (sz < 10 * 1024 * 1024) {
                try { fs.removeSync(target); } catch (e) {}
                throw new Error(`原版核心下载不完整（${Math.round(sz / 1024 / 1024)}MB）`);
            }
            console.log(`✅ 根目录原版核心已就绪: minecraft_server.${mc}.jar (${Math.round(sz / 1024 / 1024)}MB)`);
        } catch (e) {
            console.warn(`⚠️ 预拉根目录原版核心失败，${type} 运行时启动器将自行从 mojang 下载: ${e.message}`);
        }
    }

    /**
     * 修正 Quilt / Fabric 启动器的 *-server-launcher.properties：
     * 其默认 serverJar=server.jar，但本工具预拉的原版核心命名为 minecraft_server.<mc>.jar，
     * 二者不一致会导致开服时启动器报「The Minecraft server .JAR is missing (.../server.jar)」。
     * 这里把属性里的 serverJar 指向真实文件名（前提是该文件确实存在，避免指向不存在的路径）。
     * @param {string} installDir 安装目录（启动器工作目录）
     * @param {string} mc Minecraft 版本
     */
    async _patchLauncherServerJar(installDir, mc) {
        const vanillaName = `minecraft_server.${mc}.jar`;
        const vanillaPath = path.join(installDir, vanillaName);
        if (!fs.existsSync(vanillaPath)) return; // 原版核心未就绪，交给启动器自行下载
        let patched = 0;
        try {
            const files = fs.readdirSync(installDir);
            for (const f of files) {
                if (!f.endsWith('-server-launcher.properties')) continue;
                const full = path.join(installDir, f);
                const text = fs.readFileSync(full, 'utf8');
                if (!/^\s*serverJar\s*=/m.test(text)) continue;
                const updated = text.replace(/^\s*serverJar\s*=.*$/m, `serverJar=${vanillaName}`);
                if (updated !== text) {
                    fs.writeFileSync(full, updated, 'utf8');
                    patched++;
                    console.log(`🔧 已修正启动器属性 ${f} 的 serverJar -> ${vanillaName}`);
                }
            }
        } catch (e) {
            console.warn(`⚠️ 修正启动器属性失败（不影响安装）: ${e.message}`);
        }
        if (patched > 0) {
            // 同时保留 server.jar 软链/副本，最大化兼容：部分旧版启动器只读 server.jar
            try {
                const legacy = path.join(installDir, 'server.jar');
                if (!fs.existsSync(legacy)) {
                    if (typeof fs.symlinkSync === 'function') {
                        try { fs.symlinkSync(vanillaName, legacy); console.log('🔗 已建立 server.jar 软链 -> ' + vanillaName); }
                        catch (e) { /* 软链失败（如 Windows）则复制 */ fs.copySync(vanillaPath, legacy); console.log('📄 已复制 server.jar（兼容旧版启动器）'); }
                    } else {
                        fs.copySync(vanillaPath, legacy);
                    }
                }
            } catch (e) {
                console.warn(`⚠️ 建立 server.jar 兼容文件失败（不影响安装）: ${e.message}`);
            }
        }
    }

    /**
     * 解析加载器版本（各加载器实现不同）
     */
    async _resolveLoader(type, mc) {
        const resolver = SERVER_SOURCES[type].resolveLoader;
        if (resolver === 'forge') return this._resolveForgeLoader(mc);
        if (resolver === 'fabric') return this._resolveFabricInstaller();
        if (resolver === 'neoforge') return this._resolveNeoForgeLoader(mc);
        if (resolver === 'quilt') return this._resolveQuiltInstaller();
        throw new Error(`无法自动解析 ${type} 的加载器版本，请用 -b 参数手动指定`);
    }

    async _resolveForgeLoader(mc) {
        try {
            const data = await axios.get(`${BMCLAPI2}/forge/minecraft/${mc}`, { timeout: 10000 });
            const list = Array.isArray(data.data) ? data.data : [];
            // BMCLAPI 返回形如 [{version:"1.20.1-47.3.0",...}] 或字符串数组
            const versions = list.map(v => (typeof v === 'string' ? v : (v.version || v.raw || '')))
                .filter(v => /^\d+\.\d+\.\d+-\d+/.test(v) || /^\d+(\.\d+)*$/.test(v));
            if (versions.length === 0) throw new Error('无可用构建');
            // 取最后一个（通常最新）；拼出 installer 需要的 mc-loader 形式
            const v = versions[versions.length - 1];
            // 形如 1.20.1-47.3.0 → loader = 47.3.0
            const loader = v.includes('-') ? v.split('-').pop() : v;
            return loader;
        } catch (e) {
            throw new Error(`解析 Forge 版本失败: ${e.message}`);
        }
    }

    async _resolveFabricInstaller() {
        try {
            const data = await axios.get('https://meta.fabricmc.net/v2/versions/installer', { timeout: 10000 });
            const list = Array.isArray(data.data) ? data.data : [];
            const stable = list.filter(v => v && !v.version.includes('beta') && !v.version.includes('alpha'));
            const pick = (stable.length ? stable : list);
            if (!pick.length) throw new Error('无可用安装器版本');
            // meta.fabricmc.net 返回的版本是降序（最新在前），取最新稳定版安装器。
            // 做语义化排序兜底，避免依赖接口排序顺序变化。
            const semver = (s) => String(s.version).split('.').map(n => parseInt(n, 10) || 0);
            pick.sort((a, b) => {
                const A = semver(a), B = semver(b);
                for (let i = 0; i < Math.max(A.length, B.length); i++) {
                    if ((A[i] || 0) !== (B[i] || 0)) return (B[i] || 0) - (A[i] || 0);
                }
                return 0;
            });
            return pick[0].version;
        } catch (e) {
            throw new Error(`解析 Fabric 安装器版本失败: ${e.message}`);
        }
    }

    async _resolveNeoForgeLoader(mc) {
        try {
            const data = await axios.get('https://maven.neoforged.net/releases/net/neoforged/neoforge/maven-metadata.xml', { timeout: 10000 });
            const xml = data.data || '';
            const versions = [...xml.matchAll(/<version>([^<]+)<\/version>/g)].map(m => m[1]);
            if (!versions.length) throw new Error('无可用版本');
            // NeoForge 版本形如 21.4.111-beta ↔ MC 1.21.4；由 MC 版本推导前缀
            const parts = mc.split('.');
            const prefix = parts.length >= 2 ? `${parts[1]}.${parts[2] || '0'}` : '';
            const matched = versions.filter(v => v.startsWith(prefix + '.'));
            const pool = matched.length ? matched : versions;
            // 取最高版本（按点分数字比较）
            pool.sort((a, b) => a.split('.').map(Number).reduce((x, y) => x * 1000 + y, 0) - b.split('.').map(Number).reduce((x, y) => x * 1000 + y, 0));
            return pool[pool.length - 1];
        } catch (e) {
            throw new Error(`解析 NeoForge 版本失败: ${e.message}`);
        }
    }

    async _resolveQuiltInstaller() {
        try {
            const data = await axios.get('https://maven.quiltmc.org/repository/release/org/quiltmc/quilt-installer/maven-metadata.xml', { timeout: 10000 });
            const xml = data.data || '';
            const versions = [...xml.matchAll(/<version>([^<]+)<\/version>/g)].map(m => m[1]);
            if (!versions.length) throw new Error('无可用版本');
            versions.sort((a, b) => a.split('.').map(Number).reduce((x, y) => x * 1000 + y, 0) - b.split('.').map(Number).reduce((x, y) => x * 1000 + y, 0));
            return versions[versions.length - 1];
        } catch (e) {
            throw new Error(`解析 Quilt 安装器版本失败: ${e.message}`);
        }
    }

    /**
     * 按顺序尝试多个下载 URL，任一成功即返回。
     *
     * V3.6.2：对「还有备用源」的候选启用速度熔断——慢于 80KB/s 持续到观察期
     * 结束就换下一个源；最后一个源不限制速度（避免把慢速但可用的网络误杀），
     * 但仍检测 30s 停滞。
     */
    async _downloadFirst(urls, destPath) {
        let lastErr;
        const list = (urls || []).filter(Boolean);
        for (let i = 0; i < list.length; i++) {
            const url = list[i];
            const hasFallback = i < list.length - 1;
            try {
                console.log(`  ├─ 尝试: ${url}`);
                await this._downloadFile(url, destPath, hasFallback
                    ? { minSpeedBps: 80 * 1024, probeMs: 15000, stallMs: 20000 }
                    : { stallMs: 30000 });
                if (fs.existsSync(destPath) && fs.statSync(destPath).size > 0) {
                    console.log(`  └─ ✅ 下载成功`);
                    return destPath;
                }
            } catch (e) {
                lastErr = e;
                console.log(`  ├─ ❌ 失败: ${e.message}`);
            }
        }
        throw new Error(`所有镜像源均下载失败: ${lastErr ? lastErr.message : '未知错误'}`);
    }

    /**
     * 解析可用的 java 可执行文件（异步）。
     * 与 server 启动逻辑保持一致：优先用户显式配置 → JreManager（已下载 JRE / 系统 Java / 自动下载 Temurin JRE）
     * → 兜底系统 java → 裸 'java'。这样在 mise/rtx 等版本管理器导致裸 'java' 不可用（如 简幻欢）时，
     * 安装器也能拿到真实可执行的 Java 路径，而不会因 "No version is set for shim: java" 直接失败。
     * @param {string} [mc] Minecraft 版本，用于选择对应 Java 大版本
     */
    async _resolveJava(mc) {
        const cfg = this.config.getConfig('server.java');
        if (cfg && fs.existsSync(cfg)) return cfg;
        const required = (this.jreManager && this.jreManager.getRequiredJavaVersion)
            ? this.jreManager.getRequiredJavaVersion(mc || '1.20.1')
            : '17';
        try {
            const javaPath = await this.jreManager.ensureJavaForMinecraft(mc || '1.20.1');
            if (javaPath) return javaPath;
        } catch (e) {
            console.warn(`⚠️ 自动解析/下载 Java 失败，回退系统 java: ${e.message}`);
        }
        // V3.5.7：优先严格按版本匹配。detectJava(required) 现在匹配不到会返回 null
        // （旧实现会随便返回一个能跑的 java，例如需要 8 却给了 20，安装器直接崩）。
        const sys = utils.detectJava(required);
        if (sys) return sys;
        // 严格匹配失败时才退让：至少给一个能跑的（并明确告警），否则连报错都跑不出来
        const loose = utils.detectJava(null, { allowMismatch: true });
        if (loose) {
            console.warn(`⚠️ 未找到 Java ${required}，暂时使用 ${loose}（可能导致安装失败）`);
            return loose;
        }
        return 'java';
    }

    /**
     * 运行安装器（java -jar），实时输出安装日志。
     *
     * P0：从 stdio:'inherit' 改为 pipe——
     *   1. 实时检测客户端安装模式特征（Patching net/minecraft/client/…），
     *      命中立即 kill 安装器并抛「客户端模式误用」错误，服务端必须 --installServer；
     *   2. 环形缓冲最后 MAX 行输出，安装失败时随错误附上，供上层报「核心安装失败」；
     *   3. 捕获的输出仍逐行透传到终端，保持原有实时可见性。
     *
     * @returns {Promise<void>} 失败时抛 CoreInstallError
     */
    _runInstaller(java, args, cwd) {
        return new Promise((resolve, reject) => {
            const MAX = 40;
            const tail = [];
            let clientMode = false;
            let clientModeLine = '';
            let settled = false;
            let child;

            const pushLine = (chunk) => {
                const text = String(chunk == null ? '' : chunk);
                // 逐行透传，保持实时可见
                process.stdout.write(text);
                for (const line of text.split(/\r?\n/)) {
                    if (!line) continue;
                    tail.push(line);
                    if (tail.length > MAX) tail.shift();
                    if (!clientMode && looksLikeClientMode(line)) {
                        clientMode = true;
                        clientModeLine = line.trim();
                        // 立即中止误用客户端模式的安装器
                        try { if (child && !child.killed) child.kill(); } catch (e) { /* 忽略 */ }
                    }
                }
            };

            const rejectCore = (message, meta) => {
                if (settled) return;
                settled = true;
                reject(new CoreInstallError(message, {
                    tail: tail.slice(-MAX),
                    installLogPath: path.join(cwd, 'logs', 'latest.log'),
                    ...meta
                }));
            };

            try {
                child = spawn(java, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
            } catch (e) {
                rejectCore(`启动 java 失败: ${e.message}`, { cause: e });
                return;
            }

            if (child.stdout) child.stdout.on('data', pushLine);
            if (child.stderr) child.stderr.on('data', pushLine);
            child.on('error', e => rejectCore(
                `启动 java 失败: ${e.message}（请确认已安装 Java 并可在 PATH 中调用）`,
                { cause: e }
            ));
            child.on('close', code => {
                if (clientMode) {
                    rejectCore('检测到客户端安装模式（客户端核心），服务端安装必须使用服务端模式（--installServer 或对应版本等效参数）', {
                        clientMode: true,
                        exitCode: code,
                        clientModeLine
                    });
                    return;
                }
                if (code === 0) {
                    if (!settled) { settled = true; resolve(); }
                } else {
                    rejectCore(`安装器退出码 ${code}，安装未成功完成`, { exitCode: code });
                }
            });
        });
    }

    /**
     * 在安装目录中检测生成的服务端核心
     */
    _detectServerJar(dir, pattern) {
        let found = null;
        // 现代 Forge/NeoForge 会把服务端核心生成在 libraries/ 子目录，必须递归扫描；
        // 跳过运行时数据目录，避免无谓遍历 world/logs/backups
        const skip = new Set(['world', 'logs', 'backups', 'node_modules']);
        const walk = (d) => {
            if (found) return;
            let entries;
            try { entries = fs.readdirSync(d, { withFileTypes: true }); }
            catch (e) { return; }
            for (const e of entries) {
                if (found) return;
                const p = path.join(d, e.name);
                if (e.isDirectory()) {
                    if (skip.has(e.name)) continue;
                    walk(p);
                } else if (e.isFile()
                    && e.name.endsWith('.jar')
                    && !e.name.includes('installer')
                    && !e.name.includes('authlib-injector')
                    && pattern.test(e.name)) {
                    found = p;
                    return;
                }
            }
        };
        walk(dir);
        return found;
    }

    /**
     * Forge / NeoForge 专用核心探测（V3.5.8 修复「安装后核心路径找错」）。
     *
     * 背景：`serverJarPattern: /forge-.+-server\.jar$/` 只在少数老版本成立。真实产物随版本漂移：
     *   - 1.12.2 / 1.16.5：根目录 forge-<mc>-<loader>.jar            （无 -server 后缀）
     *   - 1.17 ~ 1.20.x ：libraries/net/minecraftforge/forge/<mc>-<loader>/
     *                       forge-<mc>-<loader>-server.jar + {unix,win}_args.txt（本项目原本唯一命中的形态）
     *   - 1.21+         ：同目录，但核心文件叫 win_args.txt/.jar 或 forge-<mc>-<loader>-shim.jar，仅剩 args 文件
     * 旧实现一旦 pattern 不命中就抛「未找到匹配的服务端核心」，或退到根目录选中原版
     * minecraft_server.<mc>.jar，于是「安装成功但启动的是原版 / 路径找错」。
     *
     * 新策略（按优先级）：
     *   1. 全目录搜索 *args.txt（unix_args.txt 优先）→ 其所在目录即 Forge 安装根，
     *      同目录内的 jar（含 -server/-shim 变体）就是真实核心；找不到 jar 也会返回 args 文件，
     *      由调用方记录「用 @args 启动」，这才是现代 Forge 的正确启动方式。
     *   2. 递归搜 forge-/neoforge- 前缀的 jar。显式排除安装器与 **原版核心**
     *      （minecraft_server.<mc>.jar / server-<mc>.jar），避免误把原版当成加载器核心。
     *   3. 退回旧的 pattern 匹配（兼容老版本）。
     * 返回值与 _detectServerJar 一致：绝对路径，或 null。
     */
    _detectForgeJar(dir, type) {
        const prefix = type === 'neoforge' ? 'neoforge-' : 'forge-';
        const isVanilla = (name) => {
            const lf = name.toLowerCase();
            return lf.startsWith('minecraft_server.') || /^server-[\d.]+\.jar$/.test(lf);
        };
        const isGoodJar = (name) => {
            const lf = name.toLowerCase();
            return lf.endsWith('.jar')
                && lf.startsWith(prefix)
                && !lf.includes('installer')
                && !lf.includes('shim')
                && !isVanilla(name);
        };

        const skip = new Set(['world', 'logs', 'backups', 'node_modules', 'mods', 'config', 'crash-reports']);
        const hits = { args: [], jars: [] };
        const walk = (d) => {
            let entries;
            try { entries = fs.readdirSync(d, { withFileTypes: true }); }
            catch (e) { return; }
            for (const e of entries) {
                const p = path.join(d, e.name);
                if (e.isDirectory()) {
                    if (skip.has(e.name)) continue;
                    walk(p);
                } else if (e.isFile()) {
                    const lf = e.name.toLowerCase();
                    if (lf === 'unix_args.txt' || lf === 'win_args.txt' || lf === 'args.txt') {
                        hits.args.push(p);
                    } else if (isGoodJar(e.name)) {
                        hits.jars.push(p);
                    }
                }
            }
        };
        walk(dir);

        // 1) args 文件优先：同目录的 jar 是核心；没 jar 也认（现代 Forge 只用 @args 启动）
        if (hits.args.length) {
            const pick = hits.args.find(p => path.basename(p) === 'unix_args.txt')
                || hits.args.find(p => path.basename(p) === 'win_args.txt')
                || hits.args[0];
            const sibDir = path.dirname(pick);
            let sib = [];
            try {
                sib = fs.readdirSync(sibDir).filter(f => isGoodJar(f)).map(f => path.join(sibDir, f));
            } catch (e) { /* 读不到同级目录就当只有 args */ }
            // 同目录里 -server.jar 最像传统核心，优先；否则取首个
            const jar = sib.find(f => /-server\.jar$/i.test(f)) || sib[0];
            return jar || pick;
        }

        // 2) 递归搜构造器 jar
        //    注意：libraries/ 深层里还有 *-universal.jar / *-client.jar 等**库文件，不是可启动核心**，
        //    不能因为「在 libraries 里」就优先。正确判据是文件名形态：
        //      forge-<mc>-<ver>.jar        根目录启动核心（1.12.2 / 1.16.5）
        //      forge-<mc>-<ver>-server.jar 1.17+ 的 libraries 产物
        //    其余带 -universal / -client / -shim / -installer 后缀的一律降级。
        if (hits.jars.length) {
            const isServerJar = (p) => /-server\.jar$/i.test(p);
            // 老版本根目录的启动核心形如 forge-1.16.5-36.2.39.jar：
            // 去掉前缀后是两段点分数字，且不带 -universal/-client 等修饰后缀
            const isPlainCore = (p) => {
                const base = path.basename(p).replace(/\.jar$/i, '');
                return /^[a-z]+-\d+\.\d+(?:\.\d+)?-\d+\.\d+(?:\.\d+)?$/i.test(base);
            };
            // 先找 -server.jar（现代 Forge 的 libraries 产物）
            const srv = hits.jars.find(isServerJar);
            if (srv) return srv;
            // 再找不带修饰后缀的普通核心（老版本放根目录）
            const plain = hits.jars.find(isPlainCore);
            if (plain) return plain;
            // 最后才退回首个（带上 -universal 等，至少能让用户看到装了东西）
            return hits.jars[0];
        }

        // 3) 老版本兜底
        const legacy = type === 'neoforge'
            ? /^neoforge-.+-server\.jar$/
            : /^forge-.+-server\.jar$/;
        return this._detectServerJar(dir, legacy);
    }

    /**
     * 现代 Forge / NeoForge 用 unix_args.txt / win_args.txt 提供完整 classpath 与模块参数，
     * 无法用 java -jar 直接启动。在 server jar 同目录查找该启动参数文件。
     */
    _detectForgeArgsFile(serverJarAbs) {
        const dir = path.dirname(serverJarAbs);
        for (const name of ['unix_args.txt', 'win_args.txt', 'args.txt']) {
            const p = path.join(dir, name);
            if (fs.existsSync(p)) return p;
        }
        return null;
    }

    // ==================== vanilla 镜像源轮换 ====================

    async _getVanillaVersions() {
        try {
            const manifest = await this._getVanillaManifest();
            return manifest.versions.map(v => v.id);
        } catch (e) {
            console.error('获取原版版本列表失败:', e.message);
            return ['1.20.1', '1.20.4', '1.21'];
        }
    }

    async _getVanillaManifest() {
        const mirrors = vanillaManifestMirrors(this.mirror);
        let lastErr;
        for (const m of mirrors) {
            try {
                const response = await axios.get(`${m}/mc/game/version_manifest.json`, { timeout: 10000 });
                if (response.data && Array.isArray(response.data.versions)) {
                    return response.data;
                }
            } catch (e) {
                lastErr = e;
            }
        }
        throw new Error(`获取原版版本清单失败（已尝试 ${mirrors.length} 个镜像源）: ${lastErr ? lastErr.message : '未知'}`);
    }

    async _getVanillaDownloadUrl(version) {
        const manifest = await this._getVanillaManifest();
        const versionInfo = manifest.versions.find(v => v.id === version);
        if (!versionInfo) {
            throw new Error(`版本 ${version} 不存在`);
        }
        const detailResponse = await axios.get(versionInfo.url, { timeout: 10000 });
        return detailResponse.data.downloads.server.url;
    }

    /**
     * 原版核心下载候选源列表（V3.8.2 修复）：
     * **国内 BMCLAPI 镜像最高优先级**，mojang 官方兜底。
     *   1. BMCLAPI 按 SHA1 精确寻址（与官方字节一致、国内最快）——若能从 mojang 直链解析出 sha1；
     *   2. BMCLAPI 按版本直链（无需 sha1，国内直连）；
     *   3. mojang 官方直链（海外 / 镜像全挂时最后兜底）。
     * 此前顺序把 mojang 排在最前，导致国内用户直接走官方慢源。
     *
     * @param {string} version MC 版本
     * @returns {Promise<string[]>}
     */
    async _vanillaDownloadCandidates(version) {
        const mojangUrl = await this._getVanillaDownloadUrl(version);
        let sha1 = null;
        const m = mojangUrl.match(/v1\/objects\/([0-9a-f]+)\//);
        if (m) sha1 = m[1];
        const candidates = [];
        if (sha1) candidates.push(`${BMCLAPI2}/v1/objects/${sha1}/server.jar`);
        candidates.push(`${BMCLAPI2}/version/${version}/server`);
        candidates.push(mojangUrl);
        return candidates;
    }

    /**
     * 解析 PaperMC 最新构建的下载直链（V3.5.6）
     * PaperMC 已从 api.papermc.io/v2 迁移到 fill.papermc.io/v3：
     *   GET /v3/projects/paper/versions/<ver>/builds/latest
     *   → { downloads: { "server:default": { url, name } } }
     * @param {string} version MC 版本
     * @returns {Promise<string>} jar 直链
     */
    async _resolvePaperBuild(version) {
        const api = `https://fill.papermc.io/v3/projects/paper/versions/${encodeURIComponent(version)}/builds/latest`;
        let data;
        try {
            const resp = await axios.get(api, {
                timeout: 30000,
                headers: { 'User-Agent': 'wow-mc-manager/3.5.6' }
            });
            data = resp.data;
        } catch (e) {
            if (e.response && e.response.status === 404) {
                throw new Error(`PaperMC 没有 ${version} 版本（或该版本尚无构建）`);
            }
            throw new Error(`查询 PaperMC 构建失败: ${e.message}`);
        }

        const downloads = (data && data.downloads) || {};
        // 优先取 server:default（非 mojang 重映射版，体积略大但更通用）
        const entry = downloads['server:default'] || downloads['server:mojang'] ||
            Object.values(downloads)[0];
        if (!entry || !entry.url) {
            throw new Error('PaperMC 返回的构建信息中未找到下载直链');
        }
        console.log(`   PaperMC 构建: ${entry.name || data.id || 'latest'}`);
        return entry.url;
    }

    /**
     * 从 GitHub Releases 解析匹配 MC 版本的资产直链（V3.5.6）
     * @param {object} source SERVER_SOURCES 中的源定义（需含 repo、assetPattern）
     * @param {string} version MC 版本
     * @returns {Promise<string>} 资产直链
     */
    async _resolveGithubReleaseAsset(source, version) {
        const api = `https://api.github.com/repos/${source.repo}/releases`;
        let releases;
        try {
            const resp = await axios.get(api, {
                timeout: 30000,
                headers: { 'User-Agent': 'wow-mc-manager/3.5.6', 'Accept': 'application/vnd.github+json' }
            });
            releases = resp.data;
        } catch (e) {
            throw new Error(`查询 GitHub Releases 失败: ${e.message}`);
        }
        if (!Array.isArray(releases) || !releases.length) {
            throw new Error(`${source.repo} 没有发布任何 Release`);
        }

        const pattern = source.assetPattern(version);
        for (const rel of releases) {
            for (const asset of (rel.assets || [])) {
                if (pattern.test(asset.name)) return asset.browser_download_url;
            }
        }
        throw new Error(`${source.repo} 的 Release 中未找到匹配 ${version} 的构建资产（该版本可能尚未发布）`);
    }

    // ==================== 其它辅助 ====================

    /**
     * 清理目录下其它服务端核心，保持单核心隔离（避免多个核心堆在根目录）
     */
    _cleanupOtherCores(dir, keepFileName) {
        if (!fs.existsSync(dir)) return 0;
        const WHITE_LIST = ['authlib-injector'];
        const patterns = [];
        for (const key of Object.keys(SERVER_SOURCES)) {
            const src = SERVER_SOURCES[key];
            if (src.kind !== 'direct' || typeof src.fileName !== 'function') continue;
            let tmpl;
            try {
                tmpl = src.fileName('__V__', '__B__');
            } catch (e) {
                continue;
            }
            const re = tmpl
                .replace(/[.+*?^${}()|[\]\\]/g, '\\$&')
                .replace('__V__', '[^/]+')
                .replace('__B__', '[^/]+');
            patterns.push(new RegExp('^' + re + '$'));
        }
        // 额外清理旧的安装器 jar
        patterns.push(/^.+installer\.jar$/);
        let removed = 0;
        for (const item of fs.readdirSync(dir)) {
            if (!item.endsWith('.jar')) continue;
            if (item === keepFileName) continue;
            if (WHITE_LIST.some(w => item.includes(w))) continue;
            const full = path.join(dir, item);
            if (!fs.statSync(full).isFile()) continue;
            if (patterns.some(p => p.test(item))) {
                try {
                    fs.removeSync(full);
                    removed++;
                    console.log(`🧹 已清理旧核心: ${item}`);
                } catch (e) { /* 忽略 */ }
            }
        }
        return removed;
    }

    /**
     * V3.6.2：在 pool 中查找某个 MC 版本的原版服务端核心（供安装器复用）。
     *
     * 目录布局有两种来源：
     *   - installer 自己复制：pool/cores/vanilla/<mc>/<文件名>.jar
     *   - scheme_manager 入池：pool/cores/vanilla/<mc>/<相对方案根的路径>
     * 所以递归找 jar，取体积最大的那个（原版核心通常几十 MB，
     * 而 installer / 其它小 jar 会被排除），避免误拿安装器。
     *
     * @param {string} mc
     * @returns {{path:string, size:number}|null}
     */
    _findPooledVanilla(mc) {
        const dir = utils.getCoreStoragePath('vanilla', mc);
        if (!dir || !fs.existsSync(dir)) return null;

        const found = [];
        const walk = (d) => {
            let entries = [];
            try { entries = fs.readdirSync(d); } catch (e) { return; }
            for (const name of entries) {
                const p = path.join(d, name);
                let st;
                try { st = fs.statSync(p); } catch (e) { continue; }
                if (st.isDirectory()) { walk(p); continue; }
                if (!st.isFile()) continue;
                if (!/\.jar$/i.test(name)) continue;
                if (/installer/i.test(name)) continue;
                found.push({ path: p, size: st.size });
            }
        };
        walk(dir);
        if (!found.length) return null;
        found.sort((a, b) => b.size - a.size);
        return found[0];
    }

    /**
     * 复制核心到 pool/cores 供多方案共享
     */
    async _copyToPool(type, version, sourcePath) {
        // V3.5.8：新型 Forge/NeoForge 只有 args 文件、没有独立核心 jar，
        // 此时 sourcePath 指向 args.txt，不能当核心复制到 pool（会污染共享池）。
        if (!sourcePath || !/\.jar$/i.test(sourcePath)) return null;
        const coreStorage = utils.getCoreStoragePath(type, version);
        fs.ensureDirSync(coreStorage);
        const targetPath = path.join(coreStorage, path.basename(sourcePath));
        if (!fs.existsSync(targetPath)) {
            fs.copyFileSync(sourcePath, targetPath);
            console.log(`核心已共享到: ${targetPath}`);
        }
        return targetPath;
    }

    /**
     * 下载文件（带进度条）
     *
     * V3.6.2：新增可选的「速度熔断」。此前 BMCLAPI 某个对象地址可能只给
     * 几十 KB/s 甚至长时间挂住，进度条显示 ETA 2669s（实测），用户只能干等
     * 十几分钟。现在：
     *   - stallMs 内没有任何数据 → 判定停滞，中止当前源；
     *   - probeMs 观察期后平均速度低于 minSpeedBps → 判定过慢，中止并换源。
     * 只有存在备用源时才会启用（见 _downloadFirst），最后一个源不熔断速度，
     * 避免「慢但能用」的网络被误杀。
     *
     * @param {string} url
     * @param {string} destPath
     * @param {{minSpeedBps?:number, stallMs?:number, probeMs?:number}} [opts]
     */
    _downloadFile(url, destPath, opts = {}) {
        const minSpeedBps = opts.minSpeedBps || 0;
        const stallMs = opts.stallMs || 0;
        const probeMs = opts.probeMs || 15000;

        return new Promise((resolve, reject) => {
            let settled = false;
            let response = null;
            let writer = null;
            let timer = null;
            let received = 0;
            let lastProgressAt = Date.now();
            const startedAt = Date.now();

            const finish = (err) => {
                if (settled) return;
                settled = true;
                if (timer) { clearInterval(timer); timer = null; }
                try { if (response && response.data) response.data.destroy(); } catch (e) { /* 忽略 */ }
                try { if (writer) writer.destroy(); } catch (e) { /* 忽略 */ }
                if (err) {
                    try { if (fs.existsSync(destPath)) fs.removeSync(destPath); } catch (e) { /* 忽略 */ }
                    reject(err);
                } else {
                    resolve();
                }
            };

            axios({
                method: 'get',
                url: url,
                responseType: 'stream',
                timeout: 600000,
                maxRedirects: 10
            }).then(res => {
                response = res;
                const totalLength = parseInt(res.headers['content-length'] || '0', 10);
                const progress = new ProgressBar(`  下载中 [:bar] :percent :etas`, {
                    width: 40,
                    complete: '=',
                    incomplete: ' ',
                    renderThrottle: 100,
                    total: totalLength || 1
                });

                writer = fs.createWriteStream(destPath);
                res.data.on('data', (chunk) => {
                    received += chunk.length;
                    lastProgressAt = Date.now();
                    if (totalLength > 0) progress.tick(chunk.length);
                });

                if (minSpeedBps > 0 || stallMs > 0) {
                    let lastSampleAt = Date.now();
                    let lastSampleBytes = 0;
                    timer = setInterval(() => {
                        const now = Date.now();
                        if (stallMs > 0 && now - lastProgressAt > stallMs) {
                            return finish(new Error(`下载停滞（${Math.round(stallMs / 1000)}s 未收到数据），切换下载源`));
                        }
                        if (minSpeedBps > 0 && now - startedAt >= probeMs) {
                            const dt = (now - lastSampleAt) / 1000;
                            const speed = dt > 0 ? (received - lastSampleBytes) / dt : 0;
                            if (speed < minSpeedBps) {
                                return finish(new Error(
                                    `下载过慢（${Math.max(0, Math.round(speed / 1024))} KB/s < ${Math.round(minSpeedBps / 1024)} KB/s），切换下载源`
                                ));
                            }
                            lastSampleAt = now;
                            lastSampleBytes = received;
                        }
                    }, 5000);
                    if (timer.unref) timer.unref();
                }

                res.data.on('error', (err) => finish(err));
                writer.on('finish', () => finish(null));
                writer.on('error', (err) => finish(err));
                res.data.pipe(writer);
            }).catch(err => finish(err));
        });
    }

    /**
     * 安装必要的目录结构
     */
    setupDirectories(targetDir = null) {
        const dir = targetDir || this.serverDir;
        const dirs = ['mods', 'plugins', 'config', 'logs', 'world', 'backups'];
        for (const d of dirs) {
            fs.ensureDirSync(path.join(dir, d));
        }
        console.log(`目录结构已创建: ${dir}`);
    }

    /**
     * 下载任意 URL 文件到指定路径
     */
    async downloadFile(url, destPath) {
        fs.ensureDirSync(path.dirname(destPath));

        console.log(`下载文件: ${url}`);
        console.log(`  保存到: ${destPath}`);
        logger.impt(`下载文件: ${url} -> ${destPath}`);

        try {
            const response = await axios({
                method: 'get',
                url: url,
                responseType: 'stream',
                timeout: 300000,
                maxRedirects: 10
            });

            const total = parseInt(response.headers['content-length'] || '0', 10);
            const progress = new ProgressBar(`  下载 [:bar] :percent :etas`, {
                width: 40,
                complete: '=',
                incomplete: ' ',
                total: total || 1
            });

            const writer = fs.createWriteStream(destPath);
            response.data.on('data', (chunk) => {
                if (total > 0) progress.tick(chunk.length);
            });
            response.data.pipe(writer);

            await new Promise((resolve, reject) => {
                // A2：网络流断开必须销毁写入流并 reject，防止残留损坏文件
                response.data.on('error', (e) => {
                    try { writer.destroy(); } catch (_) {}
                    try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch (_) {}
                    reject(e);
                });
                writer.on('finish', resolve);
                writer.on('error', reject);
            });

            console.log(`✅ 下载完成: ${destPath}`);
            logger.info(`下载完成: ${destPath}`);
            return destPath;
        } catch (e) {
            logger.erro(`下载失败: ${url} -> ${e.message}`);
            throw new Error(`下载失败: ${e.message}`);
        }
    }
}

// P0：把安装阶段错误分类挂到类上，供上层与测试判用（避免改坏既有 new Installer() 契约）
Installer.CoreInstallError = CoreInstallError;
Installer.looksLikeClientMode = looksLikeClientMode;
Installer.CLIENT_MODE_PATTERNS = CLIENT_MODE_PATTERNS;

module.exports = Installer;
