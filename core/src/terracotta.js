/**
 * terracotta.js — 陶瓦 (Terracotta) 内网穿透 / 联机 管理器 (V3.3.17)
 *
 * ┌─────────────────────────────────────────────────────────────────────────┐
 * │ 版权与许可声明（AGPL 例外条款要求：通过 HTTP API 驱动陶瓦时，              │
 * │ 必须在用户界面显著处标识其版权信息。wow~ 已在 CLI / Web 面板 / 菜单中展示。）│
 * └─────────────────────────────────────────────────────────────────────────┘
 *
 * 陶瓦 (Terracotta) 是一个基于 EasyTier 的 Minecraft: Java Edition 联机工具，
 * 提供开箱即用的内网 / 局域网穿透能力。wow~ 作为房主端启动陶瓦开房并生成房间号；
 * 好友需使用支持陶瓦房间协议的启动器（如 HMCL、FCL、PCL CE 等）输入房间号加入。
 * 不同启动器对协议的实现可能略有差异；若加入失败或兼容性不佳，可前往陶瓦国内镜像
 * 下载陶瓦原版工具后手动加入。
 *
 *   项目地址: https://github.com/burningtnt/Terracotta
 *   国内镜像: https://gitee.com/burningtnt/Terracotta/releases
 *
 * 许可证: GNU Affero General Public License v3.0 or later，并附以下例外条款：
 *   「作为特例，如果您的程序通过以下方式利用本作品，则相应的行为不会导致
 *    您的作品被 AGPL 协议涵盖：
 *    1. 您的程序通过打包的方式包含本作品未经修改的二进制形式……；或
 *    2. 您的程序通过本作品提供的进程间通信接口（如 HTTP API）与未经修改的
 *       本作品应用程序进行交互，且在您的程序用户界面明显处标识了本作品的
 *       版权信息。」
 *
 * wow~ 采用第 2 种方式（HTTP API 驱动未经修改的陶瓦二进制），并据此在
 * CLI / Web 面板 / 交互菜单中显著标注陶瓦版权。wow~ 自身以 MPL2.0 发布，
 * 与陶瓦的 AGPLv3 相互独立（未修改、未静态链接）。
 *
 * ───────────────────────────────────────────────────────────────────────────
 * 本地 HTTP API（陶瓦二进制在本地启动的 Web 服务，依据陶瓦源码
 * src/server、src/controller 整理；二进制启动后监听 127.0.0.1:<动态端口>，
 * 端口由操作系统分配，陶瓦在 --hmcl 模式下把端口写入指定文件 {"port": N}。
 * 最终端口以运行时实际读取为准。）
 *
 *   GET  /meta                 -> 版本 / 编译信息（用于健康检查）
 *   GET  /state                -> 当前状态机 {state, room, ...}
 *   GET  /state/ide            -> 复位为空闲 (waiting)
 *   GET  /state/scanning[?room=<code>&player=<p>&public_nodes=...]
 *                              -> 开始「当房主 / 开房」（room 留空=自动生成）
 *   GET  /state/guesting?room=<code>&player=<p>
 *                              -> 加入房间（房客端；wow 3.7.0 起支持 joinRoom）
 *   GET  /panic?peaceful=true  -> 优雅退出陶瓦进程
 *   GET  /log                  -> 下载陶瓦日志
 *   /                         -> 陶瓦自带 Web UI
 *
 * 状态机 state 取值：
 *   waiting | host-scanning | host-starting | host-ok |
 *   guest-connecting | guest-starting | guest-ok | exception
 * 开房成功后 GET /state 返回 room.code —— 即好友在支持陶瓦房间协议的启动器中
 * 输入以加入联机的「房间号」。
 *
 * 注意：陶瓦通过扫描本机正在运行的 Minecraft 服务端来自动发现 server-port，
 * 因此 HTTP API 没有独立的端口 / 密码参数；房间号本身就是加入凭证。
 * ───────────────────────────────────────────────────────────────────────────
 */

const fs = require('fs-extra');
const path = require('path');
const os = require('os');
const { spawn, execSync } = require('child_process');
const axios = require('axios');
const ProgressBar = require('progress');
const net = require('net');

const utils = require('./utils');
const config = require('./config');
const logSink = require('./log_sink');
const { LanBeacon } = require('./lan_beacon');

// 运行时状态文件（端口 / pid / 房间号 / 二进制路径等），跨进程共享
const STATE_FILE = path.join(__dirname, '../.lan.json');
// 陶瓦 HTTP API 调用流水（JSON Lines）。V3.4.0 的「陶瓦控制台」视图从这里
// 读取最后若干条 API 返回；同时也便于排查开房卡住时陶瓦到底回了什么。
// 落盘而非只存内存，是因为 `lan host` 常以子进程运行，父进程（开服控制台）
// 需要跨进程看到这些记录。
const API_LOG_FILE = path.join(__dirname, '../.lan-api.log');
// API 流水保留条数上限（超出后裁剪，避免无限增长）
const API_LOG_MAX_LINES = 200;
// 陶瓦二进制与临时文件所在目录
const LAN_DIR = path.join(__dirname, '../lan');
// 传给陶瓦 --hmcl 的端口文件（陶瓦会把 {"port": N} 写入此处）
const PORT_FILE = path.join(LAN_DIR, 'wow_terracotta_port.json');

// 默认值
const TERRA_VERSION_DEFAULT = '0.4.2';
const TERRA_MIRROR_DEFAULT = 'https://gitee.com/burningtnt/Terracotta/releases';

// 必须在 UI 显著处展示的陶瓦版权（AGPL 例外条款要求）
const TERRA_COPYRIGHT =
    'Powered by Terracotta | 陶瓦联机 — https://github.com/burningtnt/Terracotta (AGPLv3)';

// 好友加入指引的统一表述：CLI / Web 面板 / 文档保持同一口径
const TERRA_JOIN_GUIDE_LINES = Object.freeze([
    'wow 作为房主端启动陶瓦开房并生成房间号；好友需使用支持陶瓦房间协议的启动器（如 HMCL、FCL、PCL CE 等）输入房间号加入。',
    `不同启动器对协议的实现可能略有差异；若加入失败或兼容性不佳，可前往 ${TERRA_MIRROR_DEFAULT} 下载陶瓦原版工具后手动加入。`
]);

// 内存缓存的运行时状态
let _state = null;

// ==================== 工具函数 ====================

/**
 * 取得 AGPL 要求的陶瓦版权声明（供 CLI / Web / 菜单展示）
 */
function getCopyright() {
    return TERRA_COPYRIGHT;
}

/**
 * 取得好友加入指引的统一文案（两行，供 CLI / 测试复用）
 */
function getJoinGuideLines() {
    return TERRA_JOIN_GUIDE_LINES.slice();
}

/**
 * 按统一口径打印好友加入指引
 * @param {string} [indent='   '] 每行前缀缩进
 */
function printJoinGuide(indent = '   ') {
    for (const line of TERRA_JOIN_GUIDE_LINES) {
        console.log(`${indent}${line}`);
    }
}

/**
 * 读取运行时状态（带内存缓存）
 */
function readState() {
    // 陶瓦状态可被多个进程写入：Web 面板(/api/lan/host)、CLI(wow lan host)、
    // 以及 server start 里 auto_room 的子进程。旧实现在进程内缓存 _state 后
    // 永不重读，某个进程会一直看到自己第一次读到的旧值，看不到别的进程刚写入
    // 的房间号——表现为 Web 面板开房成功后 refresh() 又变回「未开房」。
    // 状态文件很小、调用也不频繁，每次都从磁盘重读，彻底消除跨进程陈旧缓存。
    try {
        if (fs.existsSync(STATE_FILE)) {
            _state = fs.readJsonSync(STATE_FILE);
        } else {
            _state = {};
        }
    } catch (e) {
        _state = {};
    }
    return _state;
}

/**
 * 写入运行时状态
 */
function writeState(patch) {
    const s = Object.assign(readState(), patch);
    _state = s;
    try {
        fs.ensureDirSync(path.dirname(STATE_FILE));
        fs.writeJsonSync(STATE_FILE, s, { spaces: 2 });
    } catch (e) {
        // 状态文件写失败不致命
    }
    return s;
}

/**
 * 清空运行时状态（保留场景：仅移除 pid/port/roomCode/binaryPath 等运行时字段）
 */
function clearRuntimeState() {
    _state = {};
    try {
        if (fs.existsSync(STATE_FILE)) fs.unlinkSync(STATE_FILE);
    } catch (e) {}
}

/**
 * 检测当前平台对应的陶瓦候选资产列表（按优先级排序）。
 *
 * 普通平台（Windows / macOS / Linux）：只有一个候选。
 *
 * Android（Termux 下 process.platform === 'android'，并非 'linux'）：
 *   1) 优先尝试 android 的 .so（JNI 共享库，供 FCL / HMCL 等安卓启动器加载）；
 *   2) 若 .so 下载 404 / 网络错误 / 实际作为 CLI 无法 spawn，则回退到
 *      linux/arm64 的 musl 静态二进制（可在 Termux 中直接 spawn 运行）。
 *
 * @returns {Array<{osName:string, archName:string, ext:string}>}
 */
function detectTerraAssets() {
    const p = process.platform; // 'win32' | 'darwin' | 'linux' | 'android' | ...
    const a = process.arch;     // 'x64' | 'arm64' | 'ia32' | 'arm' | ...

    // 单个平台资产构造；archName 为 null 表示当前架构无可用构建
    function build(osName, ext) {
        let archName;
        if (a === 'x64') archName = 'x86_64';
        // 桌面端 arm64 命名为 arm64；Android 端（.so）命名为 arm64v8a
        else if (a === 'arm64') archName = (osName === 'android') ? 'arm64v8a' : 'arm64';
        else if (a === 'ia32') archName = 'x86';
        // 32 位：桌面端无对应构建，Android 端命名为 armv7
        else if (a === 'arm') archName = (osName === 'android') ? 'armv7' : null;
        else archName = null;
        if (!archName) return null;
        return { osName, archName, ext };
    }

    if (p === 'win32') return [build('windows', '.exe')].filter(Boolean);
    if (p === 'darwin') return [build('macos', '')].filter(Boolean);
    if (p === 'linux')  return [build('linux', '')].filter(Boolean);

    if (p === 'android') {
        // 优先：android .so（JNI 共享库）；回退：linux/arm64 musl 静态二进制（Termux 可运行）
        const androidSo = build('android', '.so');
        const linuxArm64 = { osName: 'linux', archName: 'arm64', ext: '' };
        return (androidSo ? [androidSo] : []).concat(linuxArm64);
    }

    return [];
}

/**
 * 解析陶瓦二进制下载地址
 * 默认按 lan.mirror（Gitee 镜像）/ lan.version / 给定资产自动拼装：
 *   <mirror>/download/v<version>/terracotta-<version>-<os>-<arch>[-pkg.tar.gz|.so]
 * 若配置了 lan.binary_url 则直接使用它。
 * @param {{osName:string, archName:string, ext:string}} [asset] 目标资产（缺省取第一个候选）
 */
function resolveDownloadUrl(asset) {
    const override = config.getConfig('lan.binary_url', '');
    if (override && override.trim()) return override.trim();

    const version = config.getConfig('lan.version', TERRA_VERSION_DEFAULT);
    const mirror = (config.getConfig('lan.mirror', TERRA_MIRROR_DEFAULT) || '').replace(/\/+$/, '');
    if (!asset) asset = detectTerraAssets()[0];
    if (!asset) {
        throw new Error('当前平台不支持自动下载陶瓦二进制（仅支持 Windows / macOS / Linux 的 x64 / arm64，以及 Android 的 arm64v8a / armv7 / x86_64 / x86）');
    }
    // Android 的 .so 直接发布（无 -pkg.tar.gz 包裹）；其余平台为 -pkg.tar.gz 压缩包
    const suffix = (asset.ext === '.so') ? asset.ext : '-pkg.tar.gz';
    const assetName = `terracotta-${version}-${asset.osName}-${asset.archName}${suffix}`;
    return `${mirror}/download/v${version}/${assetName}`;
}

/**
 * 计算陶瓦二进制最终路径（解压并重命名后的稳定文件名）。
 * 使用固定文件名，避免不同扩展名 / 候选资产导致的路径漂移：
 *   - Windows 需要 .exe；
 *   - 其余平台（含 Android 回退的 linux/arm64 静态二进制）无扩展名。
 */
function binaryPath() {
    const winExt = (process.platform === 'win32') ? '.exe' : '';
    return path.join(LAN_DIR, 'terracotta' + winExt);
}

// ==================== 下载与解压 ====================

/**
 * 确保陶瓦二进制存在：若已存在则直接返回路径；否则从镜像下载并解压。
 * @returns {Promise<string>} 二进制绝对路径
 */
/**
 * 流式下载文件并带进度条。
 * 对 HTTP >= 400（含 404）显式 reject 并带上 status，便于上层回退到下一个候选。
 */
function downloadFile(url, destPath) {
    return new Promise((resolve, reject) => {
        axios({ method: 'get', url, responseType: 'stream', timeout: 300000 })
            .then(response => {
                if (response.status >= 400) {
                    const err = new Error(`HTTP ${response.status}`);
                    err.response = { status: response.status };
                    return reject(err);
                }
                const total = parseInt(response.headers['content-length'] || '0', 10);
                const bar = new ProgressBar('   下载 [:bar] :percent :etas', {
                    width: 40, complete: '=', incomplete: ' ', total: total || 1
                });
                const writer = fs.createWriteStream(destPath);
                response.data.on('data', chunk => bar.tick(chunk.length));
                // A2：网络流断开必须销毁写入流并 reject（catch 中会清理临时文件）
                response.data.on('error', (err) => {
                    try { writer.destroy(); } catch (_) {}
                    reject(err);
                });
                response.data.pipe(writer);
                writer.on('finish', resolve);
                writer.on('error', reject);
            })
            .catch(reject);
    });
}

/**
 * 确保陶瓦二进制存在：若已存在则直接返回路径；否则按候选顺序下载。
 * Android 场景：优先下载 .so，若 404 / 网络错误 / 无法作为 CLI 启动，则回退到
 * linux/arm64 的 musl 静态二进制（Termux 可直接运行）。所有候选耗尽才抛错。
 * @returns {Promise<string>} 二进制绝对路径
 */
async function ensureBinary() {
    const target = binaryPath();
    if (fs.existsSync(target) && fs.statSync(target).size > 0) {
        return target;
    }

    const candidates = detectTerraAssets();
    if (!candidates.length) {
        throw new Error('当前平台不支持自动下载陶瓦二进制（仅支持 Windows / macOS / Linux 的 x64 / arm64，以及 Android 的 arm64v8a / armv7 / x86_64 / x86）');
    }
    fs.ensureDirSync(LAN_DIR);

    let lastErr = null;
    for (let i = 0; i < candidates.length; i++) {
        const asset = candidates[i];
        const isAndroidSo = asset.ext === '.so';
        const url = resolveDownloadUrl(asset);
        // .so 是 JNI 共享库，不可作为 CLI 直接 spawn；下载到临时名，避免污染最终二进制。
        const tmpPath = isAndroidSo
            ? path.join(LAN_DIR, `terracotta-android-${Date.now()}.so`)
            : path.join(LAN_DIR, `terracotta-${Date.now()}.tar.gz`);

        console.log(`\n🌐 [${i + 1}/${candidates.length}] 正在下载陶瓦 (Terracotta) 二进制（首次使用需联网）`);
        console.log(`   来源(${asset.osName}-${asset.archName}): ${url}`);
        console.log(`   ${TERRA_COPYRIGHT}`);

        try {
            await downloadFile(url, tmpPath);

            // .so 下载成功，但它是 JNI 共享库（供 FCL / HMCL 加载），不可作为命令行
            // 进程直接启动。在 Termux（process.platform === 'android'）场景下，回退到
            // 可独立运行的 linux/arm64 二进制。
            if (isAndroidSo) {
                console.log('⚠️ 已下载 android .so（JNI 共享库），不可作为命令行进程直接启动，回退到 linux/arm64 二进制…');
                try { fs.unlinkSync(tmpPath); } catch (e) {}
                lastErr = new Error('android .so 为 JNI 共享库，已回退到可运行二进制');
                continue;
            }

            // 可运行二进制：解压并重命名为稳定文件名
            console.log('   解压中...');
            await extractTar(tmpPath, LAN_DIR);
            const found = locateBinary(LAN_DIR, asset);
            if (!found) {
                throw new Error('解压后未找到陶瓦可执行文件，请联系开发者或手动配置 lan.binary_url');
            }
            fs.copySync(found, target);
            fs.chmodSync(target, 0o755);
            try { fs.unlinkSync(tmpPath); } catch (e) {}
            console.log(`✅ 陶瓦二进制就绪: ${target}`);
            return target;
        } catch (e) {
            try { fs.unlinkSync(tmpPath); } catch (e2) {}
            lastErr = e;
            const status = (e.response && e.response.status) ? ` (HTTP ${e.response.status})` : '';
            console.log(`❌ 候选 ${asset.osName}-${asset.archName} 下载/解压失败${status}，回退到下一个候选…`);
        }
    }

    // 所有候选耗尽
    const msg = (lastErr && lastErr.response && lastErr.response.status)
        ? `下载陶瓦二进制失败（HTTP ${lastErr.response.status}）`
        : `下载 / 解压陶瓦二进制失败: ${lastErr ? lastErr.message : '未知错误'}`;
    throw new Error(`${msg}。请检查网络或镜像地址；也可手动下载后配置 lan.binary_url。`);
}

/**
 * 使用系统 tar 解压 .tar.gz（Windows 10+ 自带 tar.exe，Linux/macOS 自带）
 */
function extractTar(tarPath, destDir) {
    return new Promise((resolve, reject) => {
        const proc = spawn('tar', ['-xzf', tarPath, '-C', destDir], { windowsHide: true });
        let err = '';
        proc.stderr.on('data', d => { err += d.toString(); });
        proc.on('error', reject);
        proc.on('close', code => {
            if (code === 0) resolve();
            else reject(new Error(`解压失败 (tar 退出码 ${code}): ${err || '未知错误'}`));
        });
    });
}

/**
 * 在解压目录中定位陶瓦可执行文件（按版本/平台命名前缀匹配）
 * @param {string} dir 解压目录
 * @param {{osName:string, archName:string, ext:string}} [asset] 目标资产（缺省取第一个候选）
 */
function locateBinary(dir, asset) {
    if (!asset) asset = detectTerraAssets()[0];
    if (!asset) return null;
    const version = config.getConfig('lan.version', TERRA_VERSION_DEFAULT);
    const prefix = `terracotta-${version}-${asset.osName}-${asset.archName}`;
    // 解压目录里常见的非二进制残留：压缩包、日志、文档等
    const NON_BIN = ['.tar.gz', '.tar', '.zip', '.gz', '.so', '.dll', '.json', '.txt', '.md', '.yaml', '.yml', '.log'];
    const candidates = [];
    try {
        for (const f of fs.readdirSync(dir)) {
            if (f === path.basename(binaryPath())) continue;
            if (!f.startsWith(prefix)) continue;
            const lower = f.toLowerCase();
            // 排除临时/压缩/文档文件；.exe 是 windows 可执行文件，必须保留
            if (NON_BIN.some(ext => lower.endsWith(ext))) continue;
            const full = path.join(dir, f);
            try { if (fs.statSync(full).isFile()) candidates.push(full); } catch (e) {}
        }
    } catch (e) {}
    // 优先无 .exe（linux/mac），其次 .exe（windows），再按文件名短优先
    candidates.sort((a, b) => {
        const na = path.basename(a), nb = path.basename(b);
        const ea = na.endsWith('.exe') ? 1 : 0;
        const eb = nb.endsWith('.exe') ? 1 : 0;
        if (ea !== eb) return ea - eb;
        if (na.length !== nb.length) return na.length - nb.length;
        return na.localeCompare(nb);
    });
    return candidates[0] || null;
}

// ==================== 本地 HTTP API 客户端 ====================

/**
 * 追加一条陶瓦 HTTP API 流水记录（JSON Lines）。
 * 供「陶瓦控制台」视图显示最近的 API 返回；写入失败静默忽略（不能影响开房）。
 */
function appendApiLog(entry) {
    try {
        const line = JSON.stringify(Object.assign({ t: new Date().toISOString() }, entry));
        // log.disabled=true：wow 不产生任何硬盘日志，只进内存环形缓冲。
        if (!logSink.shouldPersist()) {
            logSink.pushMemory('lan-api', line);
            return;
        }
        fs.appendFileSync(API_LOG_FILE, line + '\n', 'utf8');
        // 简易裁剪：超过上限的 1.5 倍时重写为最后 API_LOG_MAX_LINES 行
        const stat = fs.statSync(API_LOG_FILE);
        if (stat.size > 256 * 1024) {
            const lines = fs.readFileSync(API_LOG_FILE, 'utf8').split('\n').filter(Boolean);
            fs.writeFileSync(API_LOG_FILE, lines.slice(-API_LOG_MAX_LINES).join('\n') + '\n', 'utf8');
        }
    } catch (e) {
        // 忽略
    }
}

/**
 * 读取最近 n 条陶瓦 HTTP API 流水（最旧在前）。供控制台「陶瓦」视图使用。
 * @returns {Array<object>}
 */
function readApiLog(n = 10) {
    try {
        // log.disabled=true：改读内存环形缓冲（与 appendApiLog 对应）
        const lines = logSink.shouldPersist()
            ? (fs.existsSync(API_LOG_FILE)
                ? fs.readFileSync(API_LOG_FILE, 'utf8').split('\n').filter(Boolean)
                : [])
            : logSink.recent('lan-api', n);
        return lines.slice(-n).map(l => {
            try { return JSON.parse(l); } catch (e) { return { t: '', raw: l }; }
        });
    } catch (e) {
        return [];
    }
}

/**
 * 构建指向陶瓦本地 HTTP API 的 axios 实例。
 * 所有请求与响应都会记入 API 流水（API_LOG_FILE），便于控制台查看与排障。
 */
function apiClient(port) {
    const inst = axios.create({
        baseURL: `http://127.0.0.1:${port}`,
        timeout: 5000,
        // 陶瓦返回的是紧凑 JSON，axios 默认即可解析
    });
    inst.interceptors.response.use(
        res => {
            appendApiLog({
                method: (res.config.method || 'get').toUpperCase(),
                url: res.config.url,
                params: res.config.params || undefined,
                status: res.status,
                body: res.data
            });
            return res;
        },
        err => {
            const cfg = err.config || {};
            appendApiLog({
                method: (cfg.method || 'get').toUpperCase(),
                url: cfg.url,
                params: cfg.params || undefined,
                status: err.response ? err.response.status : null,
                error: err.message
            });
            return Promise.reject(err);
        }
    );
    return inst;
}

/**
 * 健康检查：GET /meta
 */
async function apiMeta(port) {
    const r = await apiClient(port).get('/meta');
    return r.data;
}

/**
 * 读取状态机：GET /state
 */
async function apiState(port) {
    const r = await apiClient(port).get('/state');
    return r.data;
}

/**
 * 复位陶瓦状态机为空闲：GET /state/ide
 *
 * 这一步在开房前是**必须**的：陶瓦的 set_scanning 开头有
 * `if !matches!(state, AppState::Waiting) { return; }`，
 * 也就是说当陶瓦当前不在 waiting（例如上一次开房卡在 host-scanning、
 * 或已经 host-ok）时，再调 /state/scanning 会被**静默忽略**，
 * 既不报错也不生效，表现为「开房毫无反应然后超时」。
 */
async function apiIde(port) {
    try {
        await apiClient(port).get('/state/ide');
        return true;
    } catch (e) {
        return false;
    }
}

/**
 * 开始开房：GET /state/scanning（room 留空则陶瓦自动生成房间号）
 */
async function apiScanning(port, roomCode) {
    const params = {};
    if (roomCode && roomCode.trim()) params.room = roomCode.trim();
    const r = await apiClient(port).get('/state/scanning', { params });
    return r.data;
}

/**
 * 加入房间（我要当房客）：GET /state/guesting?room=<code>&player=<p>
 *
 * 与开房相对：房客不需要本机有 Minecraft 服务端在跑，也不发局域网广播，
 * 陶瓦会自行连到房间号对应的公共节点 / 房主。房间号与玩家名都是必填。
 * @returns {Promise<object|string>} 陶瓦状态机响应
 */
async function apiGuesting(port, roomCode, player) {
    const params = {
        room: String(roomCode || '').trim(),
        player: String(player || '').trim()
    };
    const r = await apiClient(port).get('/state/guesting', { params });
    return r.data;
}

/**
 * 判定「当前陶瓦二进制不支持 guesting」的运行时信号。
 * 老版本（3.3.x 前后）没有 /state/guesting 路由，会返回 404 / 405，
 * 或返回一个非 guest-* 的未知状态；这里统一识别，交给 joinRoom 降级。
 */
function isGuestingUnsupported(err, state) {
    if (err) {
        const status = err && err.response ? err.response.status : null;
        if (status === 404 || status === 405) return true;
        const msg = String((err && err.message) || '');
        if (/404|not\s*found|unknown\s*(state|route)|unsupported/i.test(msg)) return true;
    }
    // 少数实现不报错，但把状态机留在 waiting（说明指令被静默忽略）
    if (state && typeof state.state === 'string' && state.state === 'waiting') return true;
    return false;
}

/** 从 /meta 响应里提取可读版本串，供不支持时的升级提示使用 */
function metaVersion(meta) {
    if (!meta) return '未知';
    if (typeof meta === 'string') return meta;
    return String(meta.version || meta.ver || meta.app_version || meta.tag || '未知');
}

/**
 * 优雅退出陶瓦：GET /panic?peaceful=true
 */
async function apiPanic(port) {
    try {
        await apiClient(port).get('/panic', { params: { peaceful: true } });
    } catch (e) {
        // 进程退出后连接会断开，忽略错误
    }
}

// ==================== 进程生命周期 ====================

/**
 * 启动陶瓦守护进程（--hmcl 模式，便于读取动态端口），并等待端口就绪。
 * 若已在运行则直接返回当前端口。
 * @returns {Promise<number>} 本地 HTTP API 端口
 */
async function startDaemon() {
    const st = readState();
    if (st.pid && st.port) {
        // 校验是否仍然存活
        if (isAlive(st.pid)) {
            try { await apiMeta(st.port); return st.port; }
            catch (e) { /* 端口失效，重建 */ }
        }
        // 进程已死，清理后重启
        clearRuntimeState();
    }

    const bin = await ensureBinary();
    // 注：Android 场景下 ensureBinary() 已优先尝试 .so，并在其不可作为 CLI 启动
    // （JNI 共享库）时自动回退到 linux/arm64 的 musl 静态二进制，因此此处无需再拦截。
    fs.ensureDirSync(LAN_DIR);
    // 清空旧的端口文件，避免读到上一次的端口
    try { if (fs.existsSync(PORT_FILE)) fs.unlinkSync(PORT_FILE); } catch (e) {}

    const child = spawn(bin, ['--hmcl', PORT_FILE], {
        cwd: LAN_DIR,
        windowsHide: true,
        // V3.5.15：陶瓦是长驻守护进程，必须脱离 wow 的进程组。
        // 否则终端把 Ctrl+C（SIGINT）发给整个前台进程组时，陶瓦会被一并杀掉——
        // 实际表现为日志里「Rocket has launched from ...」之后紧跟
        // 「Warning: Received SIGINT. Requesting shutdown.」，而 wow 侧只看到
        // 「未能读取本地 API 端口」，完全误导。
        // detached 后陶瓦自成会话/进程组，不再接收终端的控制信号；
        // 关房仍由 stopHost 依据 .lan.json 中的 pid 显式清理。
        detached: true,
        // V3.5.14：此前为 'ignore'，陶瓦崩溃时的真实原因被完全丢弃，
        // 用户只能看到「请检查网络 / 防火墙」这种无从下手的提示。
        // 现改为 pipe 并留存输出，失败时原样回显给用户。
        stdio: ['ignore', 'pipe', 'pipe']
    });
    // 收集子进程输出（上限 20KB，防止异常刷屏撑爆内存）
    let childOut = '';
    const collect = d => {
        childOut += d.toString();
        if (childOut.length > 20000) childOut = childOut.slice(-20000);
    };
    if (child.stdout) child.stdout.on('data', collect);
    if (child.stderr) child.stderr.on('data', collect);
    // spawn 失败的信号（ENOENT / EACCES / noexec 挂载等）
    let spawnError = null;
    child.on('error', e => {
        spawnError = e;
        console.error(`[lan] 启动陶瓦失败: ${e.message}`);
    });
    // 进程提前退出（崩溃 / 架构不匹配 / 缺少依赖）
    let exitInfo = null;
    child.on('exit', (code, signal) => { exitInfo = { code, signal }; });
    // 守护进程是长驻服务：unref 使其不阻止本 Node 进程退出（如 lan host 子进程、
    // 或 auto_host 所在的 server start 主进程）。父进程退出时陶瓦会被托管继续运行，
    // 关房时由 stopHost 依据 .lan.json 中的 pid 显式清理。
    if (typeof child.unref === 'function') child.unref();

    // 轮询端口文件，等待陶瓦写入 {"port": N}
    const deadline = Date.now() + 20000;
    let port = 0;
    while (Date.now() < deadline) {
        try {
            if (fs.existsSync(PORT_FILE)) {
                const txt = fs.readFileSync(PORT_FILE, 'utf8').trim();
                const obj = JSON.parse(txt);
                if (obj && obj.port && Number.isInteger(obj.port)) {
                    port = obj.port;
                    break;
                }
            }
        } catch (e) { /* 文件尚未写好，继续等 */ }
        // V3.5.14：先读端口再判断退出——进程可能「写完端口文件后立即退出」（如某个
        // 中间版本的行为），若先检查 exitInfo 会漏掉已写好的有效端口。
        if (spawnError || exitInfo) break;
        await sleep(200);
    }

    if (!port) {
        try { child.kill(); } catch (e) {}
        // V3.5.14：给出可执行的诊断，而不是笼统地「请检查网络 / 防火墙」
        const lines = ['启动陶瓦失败：未能读取本地 API 端口'];
        if (spawnError) {
            lines.push(`  无法执行陶瓦二进制：${spawnError.message}`);
            if (spawnError.code === 'EACCES') {
                lines.push('  常见原因：所在分区挂载了 noexec（无法执行程序），或文件缺少执行权限。');
                lines.push(`  可将 wow 放到允许执行的分区（如用户主目录下的普通目录）后重试。`);
            } else if (spawnError.code === 'ENOENT') {
                lines.push('  二进制文件不存在或已被清理，可删除 core/lan/terracotta 后重试。');
            }
        } else if (exitInfo) {
            const how = exitInfo.signal
                ? `被信号 ${exitInfo.signal} 终止`
                : `退出码 ${exitInfo.code}`;
            lines.push(`  陶瓦进程启动后立即退出（${how}）。`);
            lines.push('  常见原因：二进制与当前系统架构不符、依赖库缺失、临时目录不可写或磁盘已满。');
        } else {
            lines.push('  陶瓦进程已启动，但 20 秒内未写入端口文件。');
            lines.push('  常见原因：杀毒软件 / 安全策略拦截、临时目录（$TMPDIR）不可写、磁盘已满。');
        }
        const out = childOut.trim();
        if (out) {
            lines.push('  ── 陶瓦输出 ──');
            lines.push(out.split('\n').slice(-12).join('\n'));
        } else {
            lines.push('  （陶瓦没有任何输出，通常是进程未能真正执行）');
        }
        lines.push(`  完整日志一般位于: ${path.join(os.tmpdir(), 'terracotta')}/<时间戳>/application.log`);
        lines.push(`  二进制: ${bin}`);
        throw new Error(lines.join('\n'));
    }

    writeState({ pid: child.pid, port, binaryPath: bin, portFile: PORT_FILE, running: true });

    // 等待 /meta 就绪（服务真正可响应）
    const metaDeadline = Date.now() + 10000;
    while (Date.now() < metaDeadline) {
        try {
            await apiMeta(port);
            break;
        } catch (e) {
            await sleep(200);
        }
    }
    return port;
}

/**
 * 停止陶瓦守护进程
 */
async function stopDaemon() {
    const st = readState();
    if (st && st.port) {
        await apiPanic(st.port);
    }
    if (st && st.pid && isAlive(st.pid)) {
        try { process.kill(st.pid, 'SIGTERM'); } catch (e) {}
        // 给一点时间优雅退出
        await sleep(500);
        if (isAlive(st.pid)) {
            try { process.kill(st.pid, 'SIGKILL'); } catch (e2) {}
        }
    }
    // 清理端口文件
    try { if (fs.existsSync(PORT_FILE)) fs.unlinkSync(PORT_FILE); } catch (e) {}
    clearRuntimeState();
}

/**
 * 判断进程是否存活。
 *
 * Windows 必须用 tasklist 而不是 process.kill(pid, 0)：陶瓦守护是 detached +
 * unref 启动的独立会话进程，Windows 下 process.kill(pid, 0) 对这种跨会话 PID
 * 会稳定抛 ESRCH/EPERM，导致误判守护已死——表现为 web 面板开房成功后
 * getStatus() 立刻返回 running:false / roomCode:null，前端 refresh() 把刚拿到的
 * 房间号刷成「—」（Windows 独有；Linux/macOS 的 kill(pid,0) 可靠）。
 * 与 server.js 的 _isProcessAlive() 保持同一套 Windows 判定。
 */
function isAlive(pid) {
    if (!pid) return false;
    try {
        if (utils.getOS() === 'windows') {
            const out = execSync(`tasklist /FI "PID eq ${pid}"`, {
                timeout: 2000, encoding: 'utf8', windowsHide: true
            });
            return new RegExp(`\\b${pid}\\b`).test(out);
        }
        process.kill(pid, 0);
        return true;
    } catch (e) { return false; }
}

/**
 * 轮询状态机直到开房成功 (host-ok)，返回房间号 room.code
 */
/**
 * 取得本地 Minecraft 服务端端口（V3.3.17）。
 * 陶瓦放弃自身配置（lan.server_port），统一从 server.properties 的 server-port 读取；
 * 若未配置或非法，回退到 Minecraft 默认端口 25565。
 * 陶瓦本身会通过扫描本机运行中的 MC 服务端自动发现端口，但 wow~ 显式读取
 * server.properties 用于开房前自检与报错提示，避免使用过时的默认 25565。
 */
function getServerPort() {
    const serverDir = utils.getServerDir();
    const propFile = path.join(serverDir, 'server.properties');
    try {
        const ServerProperties = config.ServerProperties;
        const props = new ServerProperties(serverDir);
        const raw = props.get('server-port');
        if (raw === null || raw === undefined) {
            console.warn(`⚠️ server.properties 中未找到 server-port，回退默认 25565。文件路径：${propFile}`);
            return 25565;
        }
        const n = parseInt(raw, 10);
        if (Number.isInteger(n) && n > 0 && n <= 65535) {
            console.log(`📡 从 server.properties 读取到 server-port: ${n}（${propFile}）`);
            return n;
        }
        console.warn(`⚠️ server.properties 中的 server-port 值非法（"${raw}"），回退默认 25565。文件路径：${propFile}`);
    } catch (e) {
        console.warn(`⚠️ 读取 server.properties 失败: ${e.message}，回退默认 25565。文件路径：${propFile}`);
    }
    return 25565;
}

/**
 * 探测本地端口是否有服务监听（开房前自检，避免陶瓦空等 30s 超时）。
 */
function isPortListening(port, host = '127.0.0.1', timeoutMs = 1500) {
    return new Promise(resolve => {
        const sock = new net.Socket();
        let done = false;
        const finish = ok => {
            if (done) return;
            done = true;
            try { sock.destroy(); } catch (e) {}
            resolve(ok);
        };
        sock.setTimeout(timeoutMs);
        sock.once('connect', () => finish(true));
        sock.once('error', () => finish(false));
        sock.once('timeout', () => finish(false));
        try { sock.connect(port, host); } catch (e) { finish(false); }
    });
}

// 提取房间号：陶瓦 HTTP API 在 hosting / host-ok 状态返回 room 为**顶层字符串**
// （如 {"state":"host-ok","room":"ABCD-EFGH"}），并非 { room: { code: ... } } 的嵌套对象。
// 这里兼容两种写法，避免 s.room.code 永远为 undefined 导致开房一直超时。
function extractRoomCode(s) {
    if (!s || !s.room) return null;
    if (typeof s.room === 'string') return s.room;
    return s.room.code || s.room.room_code || null;
}

/**
 * 等待开房完成。
 *
 * V3.4.0 改进：
 *  - 总超时由 30s 放宽到 60s（连接公共节点在移动网络下可能较慢）；
 *  - 每 3 秒打印一次当前状态与已等待时长，不再「黑屏干等」；
 *  - 停在 host-scanning 超过 SCAN_HINT_MS 时给出针对性诊断
 *    （该阶段唯一的推进条件是陶瓦收到 Minecraft 局域网广播）。
 *
 * @param {number} port      陶瓦本地 API 端口
 * @param {number} mcPort    Minecraft 服务端端口（用于错误提示）
 * @param {number} timeoutMs 总超时
 * @param {object} [beacon]  正在运行的 LanBeacon（用于诊断时判断广播是否真的发出去了）
 */
async function waitHostOk(port, mcPort = getServerPort(), timeoutMs = 60000, beacon = null) {
    const started = Date.now();
    const deadline = started + timeoutMs;
    // 停在 host-scanning 超过该时长即输出诊断提示（广播正常时通常 1~3s 就会推进）
    const SCAN_HINT_MS = 10000;
    let last = null;
    let lastPrinted = '';
    let lastPrintAt = 0;
    let scanHinted = false;

    while (Date.now() < deadline) {
        try {
            const s = await apiState(port);
            last = s;
            const roomCode = extractRoomCode(s);
            if (s && s.state === 'host-ok' && roomCode) {
                return roomCode;
            }
            if (s && s.state === 'exception') {
                const typeMap = {
                    0: 'PingHostFail', 1: 'PingHostRst', 2: 'GuestEasytierCrash',
                    3: 'HostEasytierCrash', 4: 'PingServerRst', 5: 'ScaffoldingInvalidResponse'
                };
                throw new Error(`开房失败（陶瓦异常 type=${s.type} ${typeMap[s.type] || ''}）。请确认本地 Minecraft 服务端已启动并监听 ${mcPort} 端口，且网络可访问陶瓦公共节点。`);
            }

            // 进度显示：状态变化时立即打印，否则每 3 秒打印一次
            const elapsed = Math.round((Date.now() - started) / 1000);
            const cur = s && s.state ? s.state : '未知';
            if (cur !== lastPrinted || Date.now() - lastPrintAt >= 3000) {
                console.log(`   ⏳ 陶瓦状态: ${cur}（已等待 ${elapsed}s）`);
                lastPrinted = cur;
                lastPrintAt = Date.now();
            }

            // host-scanning 迟迟不推进 → 给出根因导向的诊断
            if (!scanHinted && cur === 'host-scanning' && Date.now() - started >= SCAN_HINT_MS) {
                scanHinted = true;
                console.log('');
                console.log('   🔎 仍停在 host-scanning。该阶段唯一的推进条件是：陶瓦收到 Minecraft');
                console.log('      的局域网发现广播（多播 224.0.2.60:4445，内含服务端端口）。');
                if (beacon && beacon.started) {
                    console.log(`      wow 已在代发该广播（端口 ${beacon.port}，已发送 ${beacon.sentCount} 次，`);
                    console.log(`      投递接口 ${beacon.targets.join(', ') || '无'}）。`);
                    if (beacon.lastError) {
                        console.log(`      ⚠️ 广播发送报错: ${beacon.lastError.message}`);
                    }
                    console.log('      若仍无进展，通常是系统/容器/防火墙拦截了 UDP 多播：');
                    console.log('      · Android(Termux)：部分机型或省电策略会限制多播，尝试关闭省电限制、连接 Wi-Fi（非流量）');
                    console.log('      · Docker/容器：需使用 --network host，桥接网络下多播无法互通');
                    console.log('      · 防火墙：放行 UDP 4445 与多播地址 224.0.2.60');
                } else {
                    console.log('      ⚠️ wow 的局域网广播未成功启动，陶瓦将无法发现服务端端口。');
                }
                console.log('');
            }
        } catch (e) {
            if (e.message && e.message.startsWith('开房失败')) throw e;
        }
        await sleep(500);
    }

    const st = last ? last.state : '未知';
    let extra = `请确认本地 Minecraft 服务端已启动并监听 ${mcPort} 端口（server.properties 的 server-port）。`;
    if (st === 'host-scanning') {
        extra = `陶瓦始终未收到 Minecraft 局域网广播（多播 224.0.2.60:4445），因此无法得知服务端端口。\n` +
            `   wow 已代发该广播${beacon ? `（已发送 ${beacon.sentCount} 次）` : ''}，若仍失败通常是系统/容器/防火墙拦截了 UDP 多播：\n` +
            `   · Docker 需 --network host；Android 需关闭省电限制并连 Wi-Fi；防火墙需放行 UDP 4445。\n` +
            `   也请确认服务端确实监听在 ${mcPort} 端口。`;
    }
    throw new Error(`等待开房完成超时（最后状态: ${st}）。${extra}`);
}

/**
 * 等待房客加入完成（guest-connecting → guest-starting → guest-ok）。
 *
 * 与 waitHostOk 的关键区别：房客侧**没有** host-scanning 阶段，也就不需要
 * LanBeacon 代发广播、不需要 getServerPort() 读本机端口、更不做
 * isPortListening 自检——房客的连通性完全由陶瓦连公共节点 / 房主决定。
 * 因此这里刻意保持精简，不引入任何本机 MC 服务端相关的依赖。
 *
 * @param {number} port      陶瓦本地 API 端口
 * @param {number} timeoutMs 总超时
 * @returns {Promise<object>} 到达 guest-ok 时的状态对象
 */
async function waitGuestOk(port, timeoutMs = 60000) {
    const started = Date.now();
    const deadline = started + timeoutMs;
    let last = null;
    let lastPrinted = '';
    let lastPrintAt = 0;

    while (Date.now() < deadline) {
        try {
            const s = await apiState(port);
            last = s;
            if (s && s.state === 'guest-ok') return s;
            if (s && s.state === 'exception') {
                throw new Error(
                    `加入房间失败（陶瓦异常 type=${s.type}）。请确认房间号正确、房主仍在线，且网络可访问陶瓦公共节点。`
                );
            }
            const elapsed = Math.round((Date.now() - started) / 1000);
            const cur = s && s.state ? s.state : '未知';
            if (cur !== lastPrinted || Date.now() - lastPrintAt >= 3000) {
                console.log(`   ⏳ 陶瓦状态: ${cur}（已等待 ${elapsed}s）`);
                lastPrinted = cur;
                lastPrintAt = Date.now();
            }
        } catch (e) {
            if (e.message && e.message.startsWith('加入房间失败')) throw e;
            // 网络抖动：继续轮询，不因单次请求失败退出
        }
        await sleep(500);
    }

    const st = last ? last.state : '未知';
    throw new Error(
        `等待加入房间完成超时（最后状态: ${st}）。请确认房间号正确、房主在线，且网络可访问陶瓦公共节点。`
    );
}

// ==================== 对外业务接口 ====================

/**
 * 开房（我要当房主）。确保二进制、启动守护、发起开房、等待房间号。
 * 开房前会自检本机 server-port 是否有 MC 服务端监听：
 *   - 自检通过 → 直接开房；
 *   - 自检失败且传入 opts.promptPort → 交互式让用户手动输入端口，非法值视为放弃开服（返回 null，不抛错）；
 *   - 自检失败且未传入 opts.promptPort（非交互 autoHost）→ 静默失败并抛错。
 * @param {object} opts
 * @param {string} [opts.roomCode] 固定房间号（留空自动生成）
 * @param {function} [opts.promptPort] 交互式端口输入回调，传入提示语、返回 Promise<string>
 * @returns {Promise<{roomCode:string, port:number}|null>} 放弃开服时返回 null
 */
async function hostRoom(opts = {}) {
    // 房主 / 房客互斥：同一个陶瓦守护进程不能既 guest-ok 又 host-ok。
    // 若当前已作为房客加入房间，先复位状态机再开房，避免静默失败。
    const cur = readState();
    if (cur && cur.mode === 'guest' && cur.running && isAlive(cur.pid)) {
        console.log('ℹ️ 检测到当前处于「房客」模式，先复位陶瓦状态机再开房…');
        const curPort = cur.port || await startDaemon();
        await apiIde(curPort);
        writeState({ mode: 'host' });
    }
    const port = await startDaemon();
    let mcPort = getServerPort();
    console.log(`\n🏠 正在开房（陶瓦将扫描本机 ${mcPort} 端口的 Minecraft 服务端并连接公共节点）...`);
    // 开房前自检：确认本机 MC 服务端已在 server-port 监听，避免陶瓦空等 30s 才超时。
    // 自检失败（端口未检测到监听）时：
    //   - 交互模式（opts.promptPort 存在，菜单调用）：提示用户手动输入端口，
    //     输入非法值（空 / 非数字 / 越界）视为「放弃开服」，不抛错、正常退出；
    //   - 非交互模式（autoHost 等无 opts.promptPort）：保持原有静默失败行为。
    let listening = false;
    try { listening = await isPortListening(mcPort); } catch (e) { listening = false; }
    if (!listening) {
        if (!opts.promptPort) {
            await stopDaemon();
            throw new Error(`开房前自检失败：未在 ${mcPort} 端口检测到 Minecraft 服务端监听。请先执行 wow server start 启动服务器，并确保 server.properties 的 server-port（${mcPort}）与之匹配，然后再执行 lan host。`);
        }
        // 交互式：扫描失败时让用户手动指定端口，避免一刀切报错。
        while (true) {
            console.log(`\n⚠️ 未在 ${mcPort} 端口检测到 Minecraft 服务端监听（可能服务端尚未启动、监听在非默认端口、或自检探测偶发失败）。`);
            console.log(`   若确认服务端已在运行，可手动指定其监听端口继续开房；输入非法值（空 / 非数字 / 越界）将放弃开服。`);
            const raw = String(await opts.promptPort(`   请输入 Minecraft 服务端端口 (1-65535): `) || '').trim();
            if (!/^\d+$/.test(raw)) {
                console.log('\n🚫 端口输入非法，已放弃开服。');
                await stopDaemon();
                return null;
            }
            const n = parseInt(raw, 10);
            if (n < 1 || n > 65535) {
                console.log('\n🚫 端口超出合法范围 (1-65535)，已放弃开服。');
                await stopDaemon();
                return null;
            }
            mcPort = n;
            console.log(`\n✅ 已采用手动端口 ${mcPort}，继续开房...`);
            break;
        }
    }
    // ── V3.4.0 关键修复：代发 Minecraft 局域网广播 ──────────────────────────
    // 陶瓦只能通过监听 Minecraft 的局域网发现多播（224.0.2.60:4445，载荷
    // [MOTD]..[/MOTD][AD]端口[/AD]）来得知服务端端口，而 Minecraft **专用服务端
    // 从不发送该广播**（只有客户端「对局域网开放」才发）。因此在 V3.4.0 之前，
    // 陶瓦的 host-scanning 阶段永远不会推进（陶瓦侧是无超时的死循环），
    // 表现为 wow 侧「等待开房完成超时（最后状态: host-scanning）」。
    // 这里由 wow 代替服务端持续广播，陶瓦即可立刻扫到端口并继续开房。
    const beacon = new LanBeacon({
        port: mcPort,
        motd: config.getConfig('lan.beacon_motd', 'wow~ Minecraft Server')
    });
    const beaconOk = await beacon.start();
    if (!beaconOk) {
        console.warn(`⚠️ 未能启动 Minecraft 局域网广播${beacon.lastError ? `（${beacon.lastError.message}）` : ''}。`);
        console.warn(`   陶瓦依赖该广播发现服务端端口，开房可能会停在 host-scanning。`);
    }

    try {
        // 复位为 waiting：陶瓦的 set_scanning 在非 waiting 状态下会静默忽略，
        // 若上一次开房卡在 host-scanning / host-ok，不复位就会「开房没反应」。
        await apiIde(port);
        await apiScanning(port, opts.roomCode || config.getConfig('lan.room_code', ''));
        const roomCode = await waitHostOk(port, mcPort, 60000, beacon);
        writeState({ roomCode, running: true, mode: 'host' });
        console.log(`\n✅ 开房成功！房间号: ${roomCode}`);
        printJoinGuide();
        console.log(`   ${TERRA_COPYRIGHT}`);
        // V3.5.16：联机网络开启后，提示可用虚拟局域网 IP 访问 Web 面板。
        // 只有在 Web 面板也在跑时才提示，否则对用户是噪音。
        await printWebAccessHintIfNeeded();
        return { roomCode, port };
    } finally {
        // 陶瓦拿到端口后即进入 host-starting 并释放 scanner，广播不再需要；
        // 失败时也必须停止，避免残留 socket 与定时器。
        beacon.stop();
    }
}

/**
 * 加入房间（我要当房客 / Join Room）。
 *
 * 编排：确保二进制 → 启动守护 → 读 /meta 版本 → 房主冲突守卫 →
 *       apiIde 复位为 waiting → apiGuesting 发起加入 → waitGuestOk 等待
 *       guest-ok → writeState({mode:'guest'}) → 打印结果。
 *
 * 与 hostRoom 的三点根本区别：
 *   1) 不读 server-port、不做 isPortListening 自检、不启 LanBeacon——
 *      房客侧根本没有「本机 MC 服务端」这个概念；
 *   2) 房间号与玩家名必填，由调用方（R 页第 9 项）通过 ioAsk 收集；
 *   3) 二进制不支持 guesting 时**运行时探测降级**：给出可执行的升级 /
 *      启动器替代方案并回显房间号，不崩溃、不连真二进制做测试。
 *
 * @param {object} opts
 * @param {string} opts.roomCode 房间号（必填）
 * @param {string} opts.player   玩家名（必填）
 * @param {number} [opts.timeoutMs=60000] 等待 guest-ok 的超时
 * @returns {Promise<{roomCode:string, player:string, port:number}|null>}
 *          降级 / 放弃时返回 null（不抛错）
 */
async function joinRoom(opts = {}) {
    const roomCode = String(opts.roomCode || '').trim();
    const player = String(opts.player || '').trim();
    if (!roomCode) {
        console.log('\n🚫 房间号不能为空，已取消加入。');
        return null;
    }
    if (!player) {
        console.log('\n🚫 玩家名不能为空，已取消加入。');
        return null;
    }

    console.log(`\n🔗 正在加入陶瓦房间 ${roomCode}（玩家 ${player}）...`);
    console.log(`   ${TERRA_COPYRIGHT}`);
    console.log('   房客侧无需本机运行 Minecraft 服务端，陶瓦会自动连接公共节点 / 房主。\n');

    const port = await startDaemon();

    // 运行时探测：先取版本，供「不支持」时给出升级提示。
    let meta = null;
    try { meta = await apiMeta(port); } catch (e) { meta = null; }

    // 房主 / 房客互斥：若当前是房主且仍在跑，先复位，避免 guesting 被静默忽略。
    const cur = readState();
    if (cur && cur.mode === 'host' && cur.running && isAlive(cur.pid)) {
        console.log('ℹ️ 检测到当前处于「房主」模式，先复位陶瓦状态机再加入…');
        await apiIde(port);
    } else {
        // 常规路径也复位：陶瓦 set_guesting 在非 waiting 状态下会静默忽略。
        await apiIde(port);
    }

    // 发起加入；老版本二进制没有该路由，会 404 / 405 或把状态留在 waiting。
    let stateAfterCall = null;
    try {
        stateAfterCall = await apiGuesting(port, roomCode, player);
    } catch (e) {
        if (isGuestingUnsupported(e, stateAfterCall)) {
            console.log('\n⚠️ 当前陶瓦二进制不支持「加入房间」接口（/state/guesting）。');
            console.log(`   检测到的陶瓦版本: ${metaVersion(meta)}`);
            console.log('\n   有两种方式继续加入：');
            console.log(`   1) 在 wow.yaml 中升级 lan.version 到支持房客的版本（当前 ${metaVersion(meta)}），再重试；`);
            console.log('   2) 改用支持陶瓦房间协议的启动器输入房间号加入：');
            printJoinGuide('      ');
            console.log(`\n   📋 房间号: ${roomCode}    玩家名: ${player}`);
            console.log('   已保留房间号供你在启动器中使用。');
            await stopDaemon();
            return null;
        }
        throw e;
    }

    // 有些实现返回 200 但状态留在 waiting（指令被忽略），同样视为不支持。
    if (isGuestingUnsupported(null, stateAfterCall)) {
        console.log('\n⚠️ 当前陶瓦二进制未响应「加入房间」指令（状态仍为 waiting）。');
        console.log(`   检测到的陶瓦版本: ${metaVersion(meta)}`);
        console.log('   请改用支持陶瓦房间协议的启动器输入房间号加入：');
        printJoinGuide('      ');
        console.log('   或在 wow.yaml 中升级 lan.version 后重试。');
        console.log(`\n   📋 房间号: ${roomCode}    玩家名: ${player}`);
        await stopDaemon();
        return null;
    }

    try {
        const s = await waitGuestOk(port, opts.timeoutMs || 60000);
        writeState({ mode: 'guest', roomCode, player, running: true });
        const joined = extractRoomCode(s) || roomCode;
        console.log(`\n✅ 加入成功！房间号: ${joined}   玩家: ${player}`);
        console.log('   现在启动 Minecraft 客户端，在「多人游戏」中加入房主的服务器即可联机。');
        console.log(`   ${TERRA_COPYRIGHT}`);
        // 联机网络已建立，若 Web 面板在跑，提示可用虚拟局域网 IP 访问。
        await printWebAccessHintIfNeeded();
        return { roomCode: joined, player, port };
    } catch (e) {
        console.error(`\n❌ 加入房间失败: ${e.message}`);
        console.log(`   📋 房间号: ${roomCode}    玩家名: ${player}（可直接在启动器中使用）`);
        return null;
    }
}

/**
 * V3.5.16：开房成功后，若 Web 面板正在运行，打印 EasyTier 虚拟局域网 IP。
 * 面板没开就什么都不做 —— 避免用户只玩 MC 联机时被无关提示干扰。
 */
async function printWebAccessHintIfNeeded() {
    try {
        const WebService = require('./web_service');
        const status = WebService.webStatus && WebService.webStatus();
        if (!status || !status.running) return;
        const port = parseInt(status.port, 10) || config.getConfig('web.port', 8080);
        const lines = await require('./netinfo').buildLanAccessHint({ port });
        for (const line of lines) console.log(line);
    } catch (e) {
        // 提示失败绝不影响开房结果
    }
}

/**
 * 服务器启动时自动开房（非阻塞、尽力而为，用于 auto_room 钩子）
 */
async function autoHost() {    try {
        const res = await hostRoom({});
        if (!res) return; // 非交互下不会走到放弃开服分支，这里仅作兜底
        console.log(`\n[lan] 自动开房完成，房间号: ${res.roomCode}`);
    } catch (e) {
        console.warn(`\n[lan] 自动开房失败: ${e.message}`);
    }
}

/**
 * 关房（停止陶瓦守护）
 */
async function stopHost() {
    await stopDaemon();
    console.log('✅ 已关闭陶瓦联机房间');
}

/**
 * 查询状态（合并运行时状态与陶瓦实时状态）
 */
async function getStatus() {
    const st = readState();
    if (!st || !st.running || !st.port) {
        return { running: false, roomCode: null, port: null, state: null, meta: null };
    }
    // 判活以「陶瓦本地 HTTP API 是否响应」为权威信号——房间号本身就是从这里取回的，
    // API 通就说明房间确实在跑。旧实现在探测 API 之前先用 isAlive(st.pid) 门控，
    // 但 Windows 下陶瓦启动器常在孵化真正的守护进程后自行退出，子进程 detached 运行，
    // 记录的 child.pid 可能已不存在；tasklist/kill 判活因此返回 false，于是明明
    // host-ok、CLI 也拿到了房间号，getStatus 却报 running:false，前端 refresh()
    // 把刚显示的房间号又刷成「未开房」。API 不通时才退回 PID 判活兜底。
    // 两次 API 调用并发，整段最坏只等一次超时，不拖慢前端刷新。
    const [stateRes, metaRes] = await Promise.allSettled([
        apiState(st.port), apiMeta(st.port)
    ]);
    const state = stateRes.status === 'fulfilled' ? stateRes.value : null;
    const meta = metaRes.status === 'fulfilled' ? metaRes.value : null;
    const apiAlive = stateRes.status === 'fulfilled' || metaRes.status === 'fulfilled';
    if (!apiAlive && !isAlive(st.pid)) {
        return { running: false, roomCode: null, port: null, state: null, meta: null };
    }
    return {
        running: true,
        // host = 我要当房主 / guest = 我要当房客；老状态文件没有该字段时
        // 依据是否有房间号推断，保持向后兼容。
        mode: st.mode || (st.roomCode ? 'host' : null),
        player: st.player || null,
        roomCode: st.roomCode || extractRoomCode(state) || null,
        port: st.port,
        pid: st.pid,
        state: state ? state.state : null,
        meta
    };
}

/**
 * 取得当前房间号（若已开房）
 */
function getRoomCode() {
    const st = readState();
    return (st && st.roomCode) || null;
}

/**
 * 当前是否有陶瓦守护在运行
 */
function isRunning() {
    const st = readState();
    return !!(st && st.running && st.pid && isAlive(st.pid));
}

function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

module.exports = {
    getCopyright,
    getJoinGuideLines,
    printJoinGuide,
    detectTerraAssets,
    resolveDownloadUrl,
    ensureBinary,
    binaryPath,
    startDaemon,
    stopDaemon,
    hostRoom,
    // 3.7.0：我要当房客 / Join Room（真加入房间）
    joinRoom,
    apiGuesting,
    waitGuestOk,
    isGuestingUnsupported,
    metaVersion,
    autoHost,
    stopHost,
    getStatus,
    getRoomCode,
    isRunning,
    getServerPort,
    readApiLog,
    // V3.5.16：联机网络开启时提示可用虚拟局域网 IP 访问面板
    printWebAccessHintIfNeeded,
    API_LOG_FILE,
    TERRA_VERSION_DEFAULT,
    TERRA_MIRROR_DEFAULT
};
