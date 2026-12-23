/**
 * 配置管理模块
 * 读写 wow.yaml，支持嵌套键访问
 * 默认配置在首次运行时生成
 */

const fs = require('fs-extra');
const yaml = require('js-yaml');
const path = require('path');

// WOW_CONFIG_FILE 供 pty 回归用例在临时目录里隔出一份配置，默认仍是 core/wow.yaml
const CONFIG_FILE = process.env.WOW_CONFIG_FILE || path.join(__dirname, '../wow.yaml');

const DEFAULT_CONFIG = {
    language: 'zh_CN',
    server: {
        // 相对于 core/ 的路径。
        // ⚠️ 不要写 '../scheme'：那是「方案集合」根目录，不是一个方案。
        // 未激活方案时若回退到那里，eula/配置/日志会散落在所有方案旁边，
        // 看起来就像「方案被标记到了根目录」。这里用独立的 server/ 作为回退。
        dir: '../server',
        jar: null,
        java: null,
        // V3.6.2（607 指令一）：JVM 参数改为「模板 + 覆盖」新结构，
        // 直接以新结构初始化，不编写旧 server.jvm_args 的迁移代码（无历史包袱）。
        // 旧键不再被读取；参数构建统一走 src/jvm_args.js。
        jvm: {
            template: 'b',        // a=低配 b=平衡(Aikar's) c=ZGC低延迟 d=自定义
            override_args: []     // 用户覆盖参数；Web 端必须传 JSON 数组
        }
    },
    download: {
        mirror: 'https://bmclapi2.bangbang93.com',
        timeout: 30,
        retry: 3,
        // Modrinth 镜像加速：默认空 = 直连官方。国内 IP 慢可填社区镜像根地址，
        // 如 https://mod.mcimirror.top，代码会把 api/cdn.modrinth.com 自动改写到它。
        modrinth_proxy: ''
    },
    mod: {
        auto_dependencies: true,
        sources: ['curseforge', 'modrinth'],
        // V3.5.25：客户端专用模组自动隔离。
        // 启动前扫一遍 mods/，把 Sodium / Iris 这类纯客户端模组挪到
        // mods_client_disabled/ —— 只移动不删除，随时可以挪回来。
        client_only: {
            enabled: true,
            // 用户追加的 modid，每行一个；写 `-sodium` 表示从内置名单里剔除
            extra: [],
            // true = 完全不用内置名单（只用 extra 里的）
            disable_builtin: false
        }
    },
    // V3.5.25：CurseForge 请求层（三层降级：代理 → BYOK → 本地缓存）
    curseforge: {
        // 公共代理地址（cfproxy 之类）。**默认空 = 不走代理**。
        // 为什么不给一个默认公共实例：bmpm-mc/cfproxy 的公共实例 cfproxy.fly.dev
        // 早在 2022 年后就停服了（实测 DNS 无法解析），写死它等于让所有用户
        // 先白等 5 秒超时再降级。需要的话自建一个再填这里，见 docs/other/CF_PROXY.md。
        proxy_url: '',
        // BYOK：自己的 CurseForge API Key。空 = 只走代理或缓存。
        // 历史键名 api_keys.curseforge / download.curseforge_key 仍然兼容。
        api_key: ''
    },
    backup: {
        dir: '../scheme/backups',
        auto: false,
        max: 5
    },
    web: {
        port: 8080,
        host: '127.0.0.1',
        auth_token: null,
        // false = 静态页与所有 /api/* 都无需 token（本机自用最方便）；
        // true  = 恢复强制登录。注意：监听地址对外暴露或开了内网穿透时，
        // web_service.js 会忽略 false 强制要求登录（见 requireLogin()）。
        require_login: false,
        run_startup: true,
        theme: 'default',
        dev_mode: false,        // V3.5.3：为 true 时未配 SMTP 仍回显登录验证码（仅开发用）
        auth_password: null,    // V3.5.3：离线密码（不配 SMTP 时的替代登录，存 scrypt 哈希）
        session_timeout: 604800,// 登录令牌有效期（秒），默认 7 天。前端还有活跃保活静默续期。
        cors_origins: [],       // V3.5.3：允许的跨源域名白名单；空数组=仅同源
        // V3.5.7：危险指令开关（默认全关，保持安全基线）
        allow_scheme_ops: false,     // true = 放开 scheme create/switch/delete/edit/pull/prune/register/export/import
        allow_remote_install: false, // true = 放开 install <http(s)://...> 远程下载（等同任意代码执行入口）
        // V3.5.21：true = 放开扩展注册的自定义命令经 Web 端执行。
        // 扩展是第三方代码、与主程序同权限，Web 又是远程入口，两者叠加风险最高，故默认关闭。
        allow_extensions: false,
        // [实验性 / Beta] true = 允许把扩展包内的前端目录挂到同源 /extension-web/<扩展>/。
        // 默认关闭：扩展前端与主面板同源，能读 cookie/localStorage，
        // 开启后由 extension_web.js 强制 CSP（frame-ancestors / connect-src 限同源）。
        allow_extensions_web: false,
        // 指令一：true = 本面板挂在 nginx / Caddy 等反向代理后面。
        // 反代到 127.0.0.1:8080 时，绑定地址、socket 来源 IP、隧道标记全都
        // 「看起来是本机」，服务端无法自行分辨；必须由管理员显式声明，
        // 声明后一律强制登录，且危险开关的 Web 写入口保持锁定。
        trust_proxy: false,
        // V3.5.22：cloudflared 二进制的自定义镜像前缀。
        // 留空 = 用内置的国内镜像列表（ghfast.top 优先 / gh-proxy.com / ghproxy.net）+ GitHub 官方兜底。
        // 可填镜像根（https://my.mirror）或完整的 releases/latest/download 前缀。
        tunnel_mirror: ''
    },
    mail: {
        smtp: {
            host: null,
            port: 587,
            user: null,
            pass: null,
            from: null
        },
        admin_email: null,
        // V3.5.8：Web 面板登录邮箱白名单。只有名单内的邮箱才能获取验证码并登录面板。
        // 空数组 = 不限制（向后兼容，保持 V3.5.7 行为）。支持 "*" 通配所有邮箱。
        whitelist: [],
        // 邮件工作模式：off=关闭 / crash=仅崩溃发送 / periodic=定时日志（含崩溃报告）。
        // 只控制运维外发邮件（崩溃报告、定时日志摘要），不影响 Web 登录验证码邮件。
        // 默认 off，避免未配置 SMTP 时崩溃后刷警告；需要通知时在 Web 设置页或 wow.yaml 切换。
        mail_mode: 'off',
        // 以下两项为旧键：mail_mode 显式配置后由它接管；仅当 mail_mode 为 null 时用于兼容推断。
        send_on_crash: true,
        send_logs_interval: 0
    },
    ai: {
        provider: 'custom',
        api_key: null,
        model: null,
        api_url: null
    },
    auth: {
        enable: false,
        javaagent: null,
        server: null
    },
    extensions: {
        port: 9000,
        enabled: false,        // 旧版「扩展服务端口」开关，保留键位仅为兼容老配置
        // V3.5.21：是否在启动时自动加载 wow-extensions/ 下的扩展。
        // false = 完全不加载（扩展命令不可用，也不用确认任何东西）
        enabled_loader: true,
        // 是否在启动时打印扩展加载统计（false 则只在出错时说话）
        quiet: false
    },
    verbose: false,
    // wow 自身日志的落盘开关。true = wow 进程不产生任何保存在硬盘中的
    // 日志文件（终端/内存照常可见）；MC 服务端自己写的 latest.log 不受影响，
    // 且每次正常关服会把方案 logs/ 清到只剩 latest.log。
    log: {
        disabled: false
    },
    // pool 相关路径（相对于 core/）
    pool: {
        dir: 'pool',
        cores: 'pool/cores',
        mods: 'pool/mods',
        plugins: 'pool/plugins',
        loader: 'pool/loader'
    },
    jre: {
        dir: 'jre',
        auto_download: true,
        // V3.8.5：JRE 国内镜像列表默认内置（清华TUNA → 中科大USTC，多源轮询，
        // 三平台统一国内优先，全部失败回退官方）。此键留 null = 走内置列表；
        // 也可自定义镜像根地址（多个逗号分隔，按 TUNA 的 Adoptium 目录布局解析）；
        // 置空字符串 = 跳过镜像直连官方。
        // 存量 wow.yaml 里旧默认写入的 TUNA 单值会被识别为「未自定义」。
        mirror: null
    },
    auto_scheme: true,
    // 模组端（forge/neoforge/fabric/quilt）libraries 整体压缩（默认关闭）
    // 开启后瘦身时把整棵 libraries/ 打成单个 tar.gz 入池，切换时整包解压还原；
    // 牺牲切换速度换空间。绝不逐文件增量解压。
    compress_mod_libraries: false,
    // 联机 / 内网穿透（陶瓦 Terracotta）配置 V3.3.0
    // 陶瓦(Terracotta) 基于 EasyTier，为 Minecraft: Java Edition 提供内网/局域网穿透联机。
    // 项目: https://github.com/burningtnt/Terracotta  国内镜像: https://gitee.com/burningtnt/Terracotta/releases
    // 3.7.0 起同时支持「房主端（开房）」与「房客端（joinRoom 真加入房间）」；
    // 若陶瓦二进制版本过旧不支持 /state/guesting，会自动降级并提示用 PCL/HMCL/BakaXL/FCL 启动器加入。
    lan: {
        auto_room: false,          // 服务器启动时自动开房（非交互/后台场景推荐）
        room_code: '',             // 固定房间号（留空 = 由陶瓦自动生成）；好友在启动器输入此号即可加入
        mirror: 'https://gitee.com/burningtnt/Terracotta/releases', // 二进制下载镜像（默认 Gitee）
        version: '0.4.2',          // 陶瓦版本号（对应 release tag v0.4.2）
        binary_url: ''             // 二进制完整下载地址（留空 = 按 mirror/version/platform 自动拼装）
        // 运行时状态（端口/pid/房间号/二进制路径）由 wow~ 写入 core/.lan.json，请勿手改本段之外的字段
    }
};

/**
 * 获取配置值，支持点号分隔键
 */
// V3.8.0「wow插件 → wow扩展」彻底改名后的**旧键回退**：
// 用户旧的 wow.yaml 里可能仍写着 allow_plugins / plugins.enabled_loader 等。
// 新键未显式设置时回退读旧键，避免升级后开关被静默重置（尤其是安全开关）。
const LEGACY_KEY_ALIAS = {
    'web.allow_extensions': 'web.allow_plugins',
    'web.allow_extensions_web': 'web.allow_plugins_web',
    'extensions.enabled_loader': 'plugins.enabled_loader',
    'extensions.quiet': 'plugins.quiet'
};

/**
 * 把用户配置里的旧键「搬」到新键（只在内存里，不改盘）。
 * 必须在 mergeDeep(DEFAULT_CONFIG, userConfig) **之前**做：合并后新键会被默认值
 * 填满，就再也无法区分「用户没写新键」和「用户显式写了 false」了。
 * 新键已显式出现时以新键为准，不覆盖。
 */
function migrateLegacyKeys(userConfig) {
    if (!userConfig || typeof userConfig !== 'object') return userConfig;
    for (const [newKey, oldKey] of Object.entries(LEGACY_KEY_ALIAS)) {
        if (readConfigKey(userConfig, newKey) !== undefined) continue;
        const oldVal = readConfigKey(userConfig, oldKey);
        if (oldVal === undefined) continue;
        const parts = newKey.split('.');
        let cur = userConfig;
        for (let i = 0; i < parts.length - 1; i++) {
            if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
            cur = cur[parts[i]];
        }
        cur[parts[parts.length - 1]] = oldVal;
    }
    return userConfig;
}

function readConfigKey(config, dotted) {
    let current = config;
    for (const part of dotted.split('.')) {
        if (current && typeof current === 'object' && part in current) {
            current = current[part];
        } else {
            return undefined;
        }
    }
    return current;
}

function getConfig(key, defaultValue = null) {
    const config = loadConfig();
    let value = readConfigKey(config, key);
    if (value === undefined && LEGACY_KEY_ALIAS[key]) {
        value = readConfigKey(config, LEGACY_KEY_ALIAS[key]);
    }
    return value !== undefined ? value : defaultValue;
}

/**
 * 剥离字符串值两端成对的引号（config set 落盘前的清理）。
 *
 * Windows cmd / 若干包装脚本下，`wow config set key "value"` 传入的 argv 会
 * 把字面引号一起带进来；若原样写进 wow.yaml，就是 `key: '"value"'`，
 * 读回来时 token / 路径全都带着一对引号而失效。这里在写入前统一去掉。
 *
 * 只在「首尾是同种引号、且内部不含同种未转义引号」时才剥离，避免误伤
 * `a "b" c` 这类内容本身含引号的值；非字符串、空串、不成对一律原样返回。
 * @param {*} value
 * @returns {*}
 */
function stripWrappingQuotes(value) {
    if (typeof value !== 'string' || value.length < 2) return value;
    const first = value[0];
    const last = value[value.length - 1];
    if (first !== last || (first !== '"' && first !== "'")) return value;
    const inner = value.slice(1, -1);
    if (inner.includes(first)) return value; // 内部还有同种引号 → 视为值的一部分，不动
    return inner;
}

/**
 * 设置配置值，自动创建嵌套路径
 */
function setConfig(key, value) {
    const config = loadConfig();
    const parts = key.split('.');
    let current = config;
    for (let i = 0; i < parts.length - 1; i++) {
        const part = parts[i];
        if (!(part in current) || typeof current[part] !== 'object') {
            current[part] = {};
        }
        current = current[part];
    }
    current[parts[parts.length - 1]] = stripWrappingQuotes(value);
    saveConfig(config);
}

/**
 * 加载配置文件，如果不存在则创建默认
 */
function loadConfig() {
    if (!fs.existsSync(CONFIG_FILE)) {
        // 创建默认配置（失败不阻断读取，但明确提示；真正落盘错误由 CLI 写入路径上抛）
        try { saveConfig(DEFAULT_CONFIG); }
        catch (e) { console.error(`⚠️ ${e.message}（本次使用内存默认配置）`); }
        return DEFAULT_CONFIG;
    }
    try {
        const fileContent = fs.readFileSync(CONFIG_FILE, 'utf8');
        const userConfig = yaml.load(fileContent);
        // 先把旧键迁移到新键，再合并默认值（缺失的键补上）
        return mergeDeep(DEFAULT_CONFIG, migrateLegacyKeys(userConfig));
    } catch (e) {
        console.error(`加载配置文件失败: ${e.message}`);
        return DEFAULT_CONFIG;
    }
}

/**
 * 保存配置（BUG-07）
 * 写入失败必须向上抛出——CLI 只有确认真正落盘成功后才允许打印「✅ 已设置」。
 * 权限问题给出明确可执行的提示，而不是吞异常后假报成功。
 * @throws {Error} 带 code 字段（EACCES / EISDIR / ...），调用方据此决定回显
 */
function saveConfig(config) {
    fs.ensureDirSync(path.dirname(CONFIG_FILE));
    try {
        fs.writeFileSync(CONFIG_FILE, yaml.dump(config, { indent: 2, lineWidth: -1 }), 'utf8');
    } catch (e) {
        if (e.code === 'EACCES' || e.code === 'EPERM') {
            const err = new Error('保存失败：没有写入权限（EACCES），请检查配置文件权限或以管理员身份运行');
            err.code = 'EACCES';
            throw err;
        }
        throw e;
    }
}

/**
 * 深度合并对象
 */
function mergeDeep(target, source) {
    const result = { ...target };
    for (const key in source) {
        if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])) {
            result[key] = mergeDeep(target[key] || {}, source[key]);
        } else {
            result[key] = source[key];
        }
    }
    return result;
}

/**
 * 获取当前激活的配置
 */
function getFullConfig() {
    return loadConfig();
}

// ==================== ServerProperties 类 ====================

/**
 * Minecraft server.properties 文件管理
 */
class ServerProperties {
    constructor(serverDir) {
        this.filePath = path.join(serverDir, 'server.properties');
    }

    /**
     * 读取配置项
     */
    get(key) {
        if (!fs.existsSync(this.filePath)) return null;
        const content = fs.readFileSync(this.filePath, 'utf8');
        const lines = content.split('\n');
        for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed.startsWith('#') || trimmed === '') continue;
            const eqIdx = trimmed.indexOf('=');
            if (eqIdx === -1) continue;
            const k = trimmed.substring(0, eqIdx).trim();
            const v = trimmed.substring(eqIdx + 1).trim();
            if (k === key) return v;
        }
        return null;
    }

    /**
     * 设置配置项
     */
    set(key, value) {
        let content = '';
        let found = false;
        if (fs.existsSync(this.filePath)) {
            content = fs.readFileSync(this.filePath, 'utf8');
        }
        const lines = content.split('\n');
        const newLines = lines.map(line => {
            const trimmed = line.trim();
            if (trimmed.startsWith('#') || trimmed === '') return line;
            const eqIdx = trimmed.indexOf('=');
            if (eqIdx === -1) return line;
            const k = trimmed.substring(0, eqIdx).trim();
            if (k === key) {
                found = true;
                return `${key}=${value}`;
            }
            return line;
        });
        if (!found) {
            newLines.push(`${key}=${value}`);
        }
        fs.ensureDirSync(path.dirname(this.filePath));
        fs.writeFileSync(this.filePath, newLines.join('\n'), 'utf8');
    }

    /**
     * 获取所有配置项
     */
    getAll() {
        if (!fs.existsSync(this.filePath)) return {};
        const content = fs.readFileSync(this.filePath, 'utf8');
        const result = {};
        const lines = content.split('\n');
        for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed.startsWith('#') || trimmed === '') continue;
            const eqIdx = trimmed.indexOf('=');
            if (eqIdx === -1) continue;
            const k = trimmed.substring(0, eqIdx).trim();
            const v = trimmed.substring(eqIdx + 1).trim();
            result[k] = v;
        }
        return result;
    }

    /**
     * 分类列出所有属性（V3.1 新增）
     */
    listAll() {
        const all = this.getAll();
        if (Object.keys(all).length === 0) {
            console.log('  (空)');
            return all;
        }

        const categories = {
            '🌍 世界设置': ['level-name', 'level-seed', 'level-type', 'generate-structures', 'generator-settings', 'allow-nether', 'spawn-protection', 'max-world-size'],
            '🌐 网络设置': ['server-port', 'server-ip', 'online-mode', 'max-players', 'network-compression-threshold', 'use-native-transport', 'simulation-distance', 'view-distance'],
            '🎮 游戏规则': ['gamemode', 'difficulty', 'hardcore', 'pvp', 'force-gamemode', 'allow-flight', 'enable-command-block', 'op-permission-level'],
            '👥 玩家设置': ['white-list', 'enforce-whitelist', 'broadcast-console-to-ops', 'broadcast-rcon-to-ops', 'max-tick-time', 'player-idle-timeout'],
            '🐾 生物/实体': ['spawn-animals', 'spawn-monsters', 'spawn-npcs', 'entity-broadcast-range-percentage', 'max-entity-cramming'],
            '📡 RCON/查询': ['enable-rcon', 'rcon.password', 'rcon.port', 'enable-query', 'query.port'],
                    '🔧 资源/性能': ['resource-pack', 'resource-pack-sha1', 'motd', 'prevent-proxy-connections', 'snooper-enabled', 'rate-limit', 'previews-chat'],
            '📦 其他': []
        };

        // 收集已分类的 key
        const classified = new Set();
        for (const cat of Object.values(categories)) {
            cat.forEach(k => classified.add(k));
        }

        for (const [catName, keys] of Object.entries(categories)) {
            const items = [];
            for (const key of keys) {
                if (key in all) {
                    items.push({ key, value: all[key] });
                }
            }
            // "其他" 类别收集未分类的
            if (catName === '📦 其他') {
                for (const [k, v] of Object.entries(all)) {
                    if (!classified.has(k)) {
                        items.push({ key: k, value: v });
                    }
                }
            }
            if (items.length > 0) {
                console.log(`\n  ${catName}:`);
                for (const item of items) {
                    const displayVal = item.value || '(空)';
                    console.log(`    ${item.key} = ${displayVal}`);
                }
            }
        }

        return all;
    }

    /**
     * 快速设置常用属性（V3.1 新增）
     * @param {object} [readlineModule] （已废弃，保留形参兼容旧调用）
     * @param {object} [existingRl] 复用已有的 readline 接口（避免与主菜单的 readline 重复挂在同一 stdin 上导致输入被读两次）
     */
    async quickSet(readlineModule, existingRl) {
        // 兜底不再自建 readline：走 stdin_session 的临时租约，
        // 它与任何已有消费者互斥（必要时排队），不会造成双读。
        const ownRl = !existingRl;
        const lease = ownRl ? await require('./stdin_session').claim('config.quickSet') : null;
        const rl = existingRl || lease.rl;

        const question = (prompt) => new Promise(resolve => rl.question(prompt, resolve));

        console.log('\n⚡ 快速设置向导 (回车跳过)');
        console.log('─'.repeat(50));

        const quickItems = [
            { key: 'server-port', label: '服务器端口', default: '25565' },
            { key: 'max-players', label: '最大玩家数', default: '20' },
            { key: 'difficulty', label: '难度 (peaceful/easy/normal/hard)', default: 'easy' },
            { key: 'gamemode', label: '游戏模式 (survival/creative/adventure/spectator)', default: 'survival' },
            { key: 'motd', label: '服务器 MOTD 描述', default: 'A Minecraft Server' },
            { key: 'online-mode', label: '正版验证 (true/false)', default: 'true' },
            { key: 'pvp', label: 'PVP 开关 (true/false)', default: 'true' },
            { key: 'allow-flight', label: '允许飞行 (true/false)', default: 'false' },
            { key: 'white-list', label: '白名单 (true/false)', default: 'false' },
            { key: 'level-name', label: '世界名称', default: 'world' },
            { key: 'level-seed', label: '世界种子', default: '' },
            { key: 'enable-command-block', label: '命令方块 (true/false)', default: 'false' },
            { key: 'view-distance', label: '视距 (2-32)', default: '10' },
            { key: 'spawn-protection', label: '出生点保护半径', default: '16' }
        ];

        for (const item of quickItems) {
            const current = this.get(item.key);
            const currentStr = current !== null ? ` [当前: ${current}]` : '';
            const answer = await question(`  ${item.label}${currentStr} (默认: ${item.default}): `);
            const value = answer.trim() || (current !== null ? current : item.default);
            this.set(item.key, value);
            console.log(`    ✅ ${item.key} = ${value}`);
        }

        if (lease) await lease.release();
        else if (ownRl) { try { rl.close(); } catch (e) { /* 忽略 */ } }
        console.log('\n✅ server.properties 快速设置完成');
    }

    /**
     * 重置属性为默认值（V3.1 新增）
     * @param {string} key
     */
    reset(key) {
        if (key in ServerProperties.DEFAULTS) {
            this.set(key, ServerProperties.DEFAULTS[key]);
            return { success: true, key, value: ServerProperties.DEFAULTS[key] };
        }
        // 如果不在默认列表中，删除该属性
        this.set(key, '');
        return { success: true, key, value: '(已清除)' };
    }
}

// Minecraft server.properties 默认值
ServerProperties.DEFAULTS = {
    'server-port': '25565',
    'server-ip': '',
    'max-players': '20',
    'level-name': 'world',
    'level-type': 'minecraft\:normal',
    'gamemode': 'survival',
    'difficulty': 'easy',
    'pvp': 'true',
    'hardcore': 'false',
    'allow-nether': 'true',
    'spawn-monsters': 'true',
    'spawn-animals': 'true',
    'spawn-npcs': 'true',
    'online-mode': 'true',
    'white-list': 'false',
    'allow-flight': 'false',
    'enable-command-block': 'false',
    'force-gamemode': 'false',
    'generate-structures': 'true',
    'view-distance': '10',
    'simulation-distance': '10',
    'max-world-size': '29999984',
    'spawn-protection': '16',
    'network-compression-threshold': '256',
    'motd': 'A Minecraft Server',
    'enable-rcon': 'false',
    'enable-query': 'false',
    'player-idle-timeout': '0',
    'max-tick-time': '60000',
    'prevent-proxy-connections': 'false',
    'use-native-transport': 'true',
    'enforce-whitelist': 'false',
    'broadcast-console-to-ops': 'true',
    'broadcast-rcon-to-ops': 'true',
    'op-permission-level': '4',
    'entity-broadcast-range-percentage': '100',
    'max-entity-cramming': '24',
    'snooper-enabled': 'true',
    'rate-limit': '0',
    'previews-chat': 'false',
    'resource-pack': '',
    'resource-pack-sha1': ''
};

// ==================== WhitelistManager 类 ====================

/**
 * Minecraft 白名单管理
 */
class WhitelistManager {
    constructor(serverDir) {
        this.filePath = path.join(serverDir, 'whitelist.json');
    }

    /**
     * 列出白名单玩家
     */
    list() {
        if (!fs.existsSync(this.filePath)) return [];
        try {
            const data = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
            if (Array.isArray(data)) {
                return data.map(entry => entry.name || entry.uuid || entry);
            }
            return [];
        } catch (e) {
            return [];
        }
    }

    /**
     * 添加玩家到白名单
     */
    add(playerName) {
        const list = [];
        if (fs.existsSync(this.filePath)) {
            try {
                const data = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
                if (Array.isArray(data)) list.push(...data);
            } catch (e) {}
        }
        // 检查是否已存在
        const exists = list.some(entry =>
            (entry.name && entry.name.toLowerCase() === playerName.toLowerCase()) ||
            (entry.uuid && entry.uuid === playerName)
        );
        if (!exists) {
            list.push({ uuid: this._generateOfflineUUID(playerName), name: playerName });
        }
        fs.ensureDirSync(path.dirname(this.filePath));
        fs.writeFileSync(this.filePath, JSON.stringify(list, null, 2), 'utf8');
    }

    /**
     * 从白名单移除玩家
     */
    remove(playerName) {
        if (!fs.existsSync(this.filePath)) return;
        try {
            let list = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
            if (!Array.isArray(list)) return;
            list = list.filter(entry =>
                !(entry.name && entry.name.toLowerCase() === playerName.toLowerCase())
            );
            fs.writeFileSync(this.filePath, JSON.stringify(list, null, 2), 'utf8');
        } catch (e) {}
    }

    /**
     * 生成离线模式 UUID（基于玩家名）
     */
    _generateOfflineUUID(playerName) {
        // 使用 "OfflinePlayer:" + name 的 MD5 生成 UUID（与 Minecraft 离线模式一致）
        const crypto = require('crypto');
        const hash = crypto.createHash('md5').update('OfflinePlayer:' + playerName).digest('hex');
        // 设置 version 位为 3 (name-based UUID)
        const uuid = hash.substring(0, 8) + '-' +
                     hash.substring(8, 12) + '-' +
                     '3' + hash.substring(13, 16) + '-' +
                     hash.substring(16, 20) + '-' +
                     hash.substring(20);
        return uuid;
    }
}

/**
 * 批量设置配置（V3.5.19）
 * 与逐个调用 setConfig 的区别：只读一次、只写一次盘。
 * Web 设置页保存整张表单时用它，避免 40 个键触发 40 次 yaml.dump。
 * @param {Object<string,*>} patch 点号分隔键 → 值
 * @returns {number} 实际写入的键数量
 */
function setConfigs(patch) {
    if (!patch || typeof patch !== 'object') return 0;
    const config = loadConfig();
    let count = 0;
    for (const [key, value] of Object.entries(patch)) {
        const parts = String(key).split('.').filter(Boolean);
        if (!parts.length) continue;
        let current = config;
        for (let i = 0; i < parts.length - 1; i++) {
            const part = parts[i];
            if (!(part in current) || typeof current[part] !== 'object' || current[part] === null) {
                current[part] = {};
            }
            current = current[part];
        }
        current[parts[parts.length - 1]] = stripWrappingQuotes(value);
        count++;
    }
    if (count) saveConfig(config);
    return count;
}

/**
 * P0 中央集权：配置写入的唯一批量入口。
 * ------------------------------------------------------------------
 * 背景：Web 端一次保存往往涉及多个键（如外置登录的 auth.enable /
 * auth.server / auth.javaagent 三项）。历史上若前端拆成三次请求，或
 * 后端逐个 setConfig，就会触发三次 yaml.dump + 三次落盘，既慢又可能在
 * 并发下互相覆盖。本入口保证：
 *   - 整批 patch 只做一次 loadConfig + 一次 saveConfig（见 setConfigs）；
 *   - 所有 Web 写入口（/api/config/batch 与整份 /api/config）都经这里，
 *     不再散落调用 setConfig / setConfigs；
 *   - 记录批次统计，便于回归验证「一次请求 = 一次落盘」。
 *
 * 说明：config 的读写是同步的，Node 单线程下不会交错，故无需异步串行队列；
 * 中央入口的价值在于「唯一出口」纪律与可审计性，而非额外加锁。
 */
let _batchStats = { calls: 0, keys: 0, lastKeys: 0 };

function applyConfigBatch(patch) {
    const applied = setConfigs(patch);
    _batchStats.calls += 1;
    _batchStats.keys += applied;
    _batchStats.lastKeys = applied;
    return applied;
}

/** 批量写入统计（诊断/测试用） */
function getBatchStats() { return Object.assign({}, _batchStats); }

/** 重置批量写入统计（测试用） */
function _resetBatchStats() { _batchStats = { calls: 0, keys: 0, lastKeys: 0 }; }

module.exports = {
    getConfig,
    setConfig,
    setConfigs,
    applyConfigBatch,
    getBatchStats,
    _resetBatchStats,
    stripWrappingQuotes,
    loadConfig,
    saveConfig,
    getFullConfig,
    DEFAULT_CONFIG,
    ServerProperties,
    WhitelistManager
};