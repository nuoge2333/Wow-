#!/usr/bin/env node

/**
 * wow - Minecraft 服务器管理工具
 * 主入口：解析子命令，调用对应模块
 *
 * V3.5.9 懒加载重构：
 *   顶部只静态引用 config / utils（外加 Node 内置模块与 commander 本身）。
 *   其余模块（server / installer / mod_manager / scheme_manager /
 *   theme_manager / pack_generator / log_handler / mailer /
 *   web_service / terracotta / log / interactive）一律改为在对应的
 *   action 回调函数内部动态 require，并统一经 load() 加载：
 *     - 启动更快：只有当前命令真正用到的模块才会被加载
 *       （如 `wow set` 不再拖家带口加载 express、陶瓦、整合包生成器）
 *     - 故障隔离：单个模块损坏（语法错误 / 依赖缺失）只报错当前命令，
 *       返回 null 由调用方降级，不再导致整个 CLI 进程无法启动
 *   同时 set / down / pack / logs / mail / theme 等非核心命令以
 *   `_hidden = true` 从 --help 隐藏，保持核心帮助信息极简
 *   （命令本身仍可正常使用，完整命令清单见 docs/COMMANDS.md）。
 */

// P0 紧急修复：依赖缺失检测必须放在所有第三方 require 之前。
// dependency_guard 仅用 Node 内置模块，缺依赖时给人话提示（cd core && npm install），
// 而不是满屏 MODULE_NOT_FOUND 堆栈；open 为可选依赖，缺失只警告不阻断。
require('./dependency_guard').assert();

const { Command } = require('commander');
const path = require('path');
const fs = require('fs-extra');
const crypto = require('crypto');
const program = new Command();

// 导入模块（仅保留启动必需的核心模块）
const config = require('./config');
const utils = require('./utils');

// ==================== 模块懒加载 ====================

/**
 * 按需加载模块。
 * 各功能模块在 action 内经本函数动态加载；加载失败时只打印当前模块的
 * 错误并返回 null，由调用方决定降级行为——不会连带整个进程退出。
 * 某个模块坏了，其他命令照常能用。
 */
function load(modulePath) {
    try {
        return require(modulePath);
    } catch (e) {
        console.error(`❌ 模块加载失败 [${modulePath}]: ${e.message}`);
        return null;
    }
}

// ==================== 事件日志（懒加载 + 失败降级） ====================
// V3.5.0 新增：记录指令发起/完成/失败、MC 报错、Web 面板操作等。
// log 模块同样按需加载：损坏时仅失去事件日志能力，不影响主流程。

let _log = null;
let _logTried = false;
function getLog() {
    if (!_logTried) {
        _logTried = true;
        try {
            _log = require('./log');
        } catch (e) {
            console.error(`⚠️ 事件日志模块加载失败（事件日志功能不可用）: ${e.message}`);
            _log = null;
        }
    }
    return _log;
}

// 事件日志实例访问器：模块不可用时返回 null，调用方以 logger()?.xxx() 降级
function logger() {
    const log = getLog();
    return log ? log.logger : null;
}

// 全局错误钩子需尽早安装（捕获未处理异常 / 未捕获拒绝）；加载失败仅告警，不阻断启动
{
    const log = getLog();
    if (log && typeof log.installGlobalErrorHook === 'function') {
        try {
            log.installGlobalErrorHook();
        } catch (e) {
            console.error(`⚠️ 全局错误钩子安装失败: ${e.message}`);
        }
    }
}

// ==================== 配置与初始化 ====================

program
    .name('wow')
    .description('Minecraft 服务器管理工具 - 默认优先，可以修改')
    .version('3.9.3-26.51', '-V');

// ==================== init ====================

/**
 * 首次运行 wow init 时的「灵魂拷问」：是否每次启动 wow 都自动拉起 Web 面板。
 * - 用标记文件保证只问一次；用户的选择写入 web.run_startup。
 * - 非交互环境（CI / 管道 / 无 TTY）不阻塞，按默认的 Y（开启）处理——
 *   这正是「傻瓜式引导」的默认值，也不会让自动化测试卡在 stdin。
 */
const INIT_WEB_ASKED_FLAG = path.join(__dirname, '../.init-web-asked.flag');
async function askWebStartupOnFirstInit() {
    try {
        if (fs.existsSync(INIT_WEB_ASKED_FLAG)) return;
        const prompt = '是否在每次启动 wow 时自动开启 Web 图形化面板？ (Y/n): ';
        let yes = true;
        if (process.stdin.isTTY) {
            const stdinSession = require('./stdin_session');
            const raw = await stdinSession.ask(prompt);
            const v = String(raw || '').trim().toLowerCase();
            yes = !(v === 'n' || v === 'no');
        } else {
            console.log(prompt + 'Y（非交互环境，采用默认）');
        }
        config.setConfig('web.run_startup', yes);
        try { fs.writeFileSync(INIT_WEB_ASKED_FLAG, String(Date.now()), 'utf8'); } catch (e) { /* 标记失败不阻断 */ }
        if (yes) {
            console.log('✅ 已开启：以后每次直接运行 wow 都会自动打开 Web 图形化面板。');
        } else {
            console.log('已记录：以后启动 wow 不再自动打开面板（可随时用 wow web start 手动开启）。');
        }
    } catch (e) {
        console.error(`⚠️ Web 面板偏好设置失败（已忽略）: ${e.message}`);
    }
}

program
    .command('init')
    .description('初始化或修复环境（如果你误删了目录或配置文件，运行此命令可重新生成默认环境并检测 Java）。')
    .action(async () => {
        console.log('正在初始化 wow 环境...');

        // 创建必要目录
        const dirs = [
            utils.resolvePath('../scheme'),
            utils.resolvePath('../themes'),
            utils.resolvePath('../themes/default'),
            utils.resolvePath('pool/cores'),
            utils.resolvePath('pool/mods'),
            utils.resolvePath('pool/plugins'),
            utils.resolvePath('pool/loader'),
            utils.resolvePath('jre')
        ];
        for (const d of dirs) {
            fs.ensureDirSync(d);
        }
        console.log('✅ 目录结构已创建');

        // 检测 Java
        const javaPath = utils.detectJava();
        if (javaPath) {
            config.setConfig('server.java', javaPath);
            console.log(`✅ Java 已检测到: ${javaPath}`);
        } else {
            console.log('⚠️ 未检测到 Java，将使用自动下载的 JRE');
        }

        // 生成默认主题 - 复制 web/ 目录作为基础主题
        const defaultTheme = utils.resolvePath('../themes/default');
        const webSource = utils.resolvePath('./web');
        if (!fs.existsSync(path.join(defaultTheme, 'theme.json'))) {
            // 复制 web/ 目录内容到 themes/default/
            if (fs.existsSync(webSource)) {
                fs.copySync(webSource, defaultTheme);
            }
            // 确保 theme.json 存在
            if (!fs.existsSync(path.join(defaultTheme, 'theme.json'))) {
                fs.writeFileSync(path.join(defaultTheme, 'theme.json'), JSON.stringify({
                    name: 'default',
                    author: 'wow Team',
                    version: '1.0.0',
                    compatible: '3.1.0',
                    description: '默认主题'
                }, null, 2));
            }
            console.log('✅ 默认主题已创建');
        }

        // 生成默认配置
        if (!fs.existsSync(utils.resolvePath('../wow.yaml'))) {
            config.saveConfig(config.DEFAULT_CONFIG);
            console.log('✅ 配置文件已创建: core/wow.yaml');
        }

        // 首次 init：询问是否每次启动都自动拉起 Web 面板（只问一次）
        await askWebStartupOnFirstInit();

        console.log('\n✅ 初始化完成！');
        console.log('运行命令:');
        console.log('  wow server start   - 启动服务器');
        console.log('  wow web start      - 启动 Web 面板');
        console.log('  wow help           - 查看帮助');
    });

// ==================== set（非核心：与 config wow 等价，帮助菜单隐藏） ====================

program
    .command('set <key> <value>')
    .description('设置配置项')
    .action((key, value) => {
        try {
            config.setConfig(key, value);
        } catch (e) {
            console.error(`❌ ${e.message}`);
            process.exitCode = 1;
            return;
        }
        // 邮件工作模式 / 间隔变更后立即刷新定时日志调度器
        try { const ms = load('./mail_scheduler'); if (ms) ms.refresh(); } catch (e) { /* 忽略 */ }
        console.log(`✅ 设置已更新: ${key} = ${value}`);
    })._hidden = true;

// ==================== :mc（接入运行中服务器的 MC 控制台）====================

program
    .command(':mc')
    .description('接入运行中服务器的 MC 控制台（实时日志 + 指令下发）')
    .action(async () => {
        const mod = load('./mc_console');
        if (!mod) return;
        const mc = new mod.McConsole();
        await mc.attach();
    });

// ==================== server ====================

const serverCmd = program.command('server').description('服务器管理');

serverCmd
    .command('start')
    .description('启动服务器')
    .option('-m, --memory <size>', '内存分配，如 4G')
    .option('--jvm-args <args>', '额外 JVM 参数')
    .option('--jar <path>', '指定核心 jar（相对方案根目录；找不到核心时也可用 wow scheme pick-jar 预设）')
    .action(async (options) => {
        const ServerManager = load('./server');
        if (!ServerManager) return;
        const server = new ServerManager();
        await server.start(options.memory, options.jvmArgs, options.jar ? { preferredJar: options.jar } : {});
    });

serverCmd
    .command('stop')
    .description('正常停止服务器')
    .action(async () => {
        const ServerManager = load('./server');
        if (!ServerManager) return;
        const server = new ServerManager();
        await server.stop();
    });

serverCmd
    .command('kill')
    .description('强制终止服务器')
    .action(() => {
        const ServerManager = load('./server');
        if (!ServerManager) return;
        const server = new ServerManager();
        server.kill();
    });

serverCmd
    .command('restart')
    .description('重启服务器')
    .option('-m, --memory <size>', '内存分配')
    .option('--jvm-args <args>', '额外 JVM 参数')
    .action(async (options) => {
        const ServerManager = load('./server');
        if (!ServerManager) return;
        const server = new ServerManager();
        await server.restart(options.memory, options.jvmArgs);
    });

serverCmd
    .command('status')
    .description('查看服务器状态')
    .action(() => {
        const ServerManager = load('./server');
        if (!ServerManager) return;
        const server = new ServerManager();
        server.status();
    });

// ==================== install（资源获取与入池 Fetch to Pool） ====================

/**
 * install 的核心定位：下载资源到公共池 pool/，不再创建方案（Scheme）。
 *   - install core <type> <version>  → pool/cores/<type>/<version>/
 *   - install mod <url_or_search>    → pool/mods/
 *   - install plugin <url_or_search> → pool/plugins/
 *   - install <url> -o <path>        → 旧版 URL 下载（保留）
 * 下载后计算 SHA-256、登记 pool/index.yaml（初始引用数 0），绝不写 scheme/。
 * 创建方案请用 `scheme create`（进货 vs 开店，职责分离）。
 */
const installCmd = program
    .command('install [target] [version]')
    .description('下载资源到公共池（核心 / 模组 / 插件），不创建方案')
    .option('-b, --build <id>', '核心构建标识（Mohist 为数字构建号；留空自动选择最新）')
    .option('-o, --output <path>', '输出路径（仅 URL 下载时有效）')
    .action(async (target, version, options) => {
        const PoolInstaller = load('./pool_installer');
        if (!PoolInstaller) return;

        // ============ 彩蛋入口 ============
        if (target === 'party') {
            const party = load('./party/party');
            if (!party) return;
            await party.runParty();
            return;
        }
        // ============ URL 下载（旧版行为保留；-o 指定落盘路径） ============
        if (/^https?:\/\//i.test(target || '')) {
            const Installer = load('./installer');
            if (!Installer) return;
            if (options.output) {
                // 显式 -o：按旧版行为下载到任意路径
                try {
                    await new Installer().downloadFile(target, options.output);
                } catch (e) {
                    console.error(`❌ 下载失败: ${e.message}`);
                    process.exitCode = 1;
                }
                return;
            }
            // 未给 -o：当作模组 URL 入池
            console.log('📦 未指定 -o，按模组 URL 下载到公共池 pool/mods/。');
            const r = await PoolInstaller.installContent({ input: target, category: 'mods' });
            if (!r.ok) { console.error(`❌ 下载失败: ${r.error}`); process.exitCode = 1; return; }
            for (const line of PoolInstaller.nextStepHint('mod', { name: path.basename(r.rel) })) console.log(line);
            return;
        }
        // ============ 无 target：打印用法 ============
        if (!target) {
            console.log('用法：');
            console.log('  wow install core <type> <version>     下载核心到 pool/cores/');
            console.log('  wow install mod <url_or_search>       下载模组到 pool/mods/');
            console.log('  wow install plugin <url_or_search>    下载插件到 pool/plugins/');
            console.log('  wow install <url> -o <path>           下载任意 URL 到指定路径');
            return;
        }
        // 形如 `install paper 1.20.1` 的旧写法：引导改用 install core
        console.log('💡 下载核心请改用 install core 子命令：');
        console.log(`   wow install core ${target} ${version || '<MC版本>'}`);
    });

installCmd
    .command('core <type> <version>')
    .description('下载服务端核心到 pool/cores/<type>/<version>/')
    .option('-b, --build <id>', '构建标识（Mohist 为数字构建号；留空自动选择最新）')
    .action(async (type, version, options) => {
        const PoolInstaller = load('./pool_installer');
        if (!PoolInstaller) return;
        console.log(`📦 正在下载核心 ${type} ${version} 到资源池...`);
        const r = await PoolInstaller.installCore({ type, version, build: options.build });
        if (!r.ok) { console.error(`❌ 核心下载失败: ${r.error}`); process.exitCode = 1; return; }
        for (const line of PoolInstaller.nextStepHint('core', { type, version })) console.log(line);
    });

installCmd
    .command('mod <url_or_search>')
    .description('下载模组到 pool/mods/（URL 或 Modrinth/CurseForge 项目名；默认递归拉取必需依赖）')
    .option('--source <src>', '数据源：modrinth（默认）| curseforge')
    .option('--loader <l>', '加载器（搜索词模式用于匹配版本）')
    .option('--version <v>', 'MC 版本（搜索词模式用于匹配版本）')
    .option('--version-id <id>', '精确版本 ID（前端版本下拉选中的版本，禁止后端自动挑版本）')
    .option('--no-auto', '关闭自动解析：只下载本体，不拉取前置依赖')
    .option('--schemes <names>', '下载后直接安装到这些方案（逗号分隔，仅兼容方案生效；勾选自动解析时使用）')
    .action(async (input, options) => {
        const PoolInstaller = load('./pool_installer');
        if (!PoolInstaller) return;
        console.log(`📦 正在下载模组 ${input} 到资源池${options.auto === false ? '（仅本体）' : '（含必需依赖）'}...`);
        const r = await PoolInstaller.installContent({
            input, category: 'mods', source: options.source,
            loader: options.loader, mcVersion: options.version,
            versionId: options.versionId,
            autoResolve: options.auto !== false
        });
        if (!r.ok) { console.error(`❌ 模组下载失败: ${r.error}`); process.exitCode = 1; return; }
        for (const w of (r.warnings || [])) console.warn(`⚠️ ${w}`);
        if (r.deps && r.deps.length) console.log(`   ↳ 已自动拉取 ${r.deps.length} 个前置依赖：${r.deps.join(', ')}`);
        if (options.schemes) {
            const ir = PoolInstaller.installToSchemes(r, 'mods', options.schemes);
            for (const it of ir.installed) console.log(`   ✅ 已安装到方案 ${it.scheme}/${path.basename(r.rel)}${it.already ? '（已存在）' : ''}`);
            for (const sk of ir.skipped) console.warn(`   ⚠️ 跳过方案 ${sk.scheme}: ${sk.reason}`);
        }
        if (!options.schemes) {
            for (const line of PoolInstaller.nextStepHint('mod', { name: path.basename(r.rel) })) console.log(line);
        }
    });

installCmd
    .command('plugin <url_or_search>')
    .description('下载服务端插件到 pool/plugins/（URL 或项目名；默认递归拉取必需依赖）')
    .option('--source <src>', '数据源：modrinth（默认）| curseforge')
    .option('--loader <l>', '加载器（搜索词模式用于匹配版本）')
    .option('--version <v>', 'MC 版本（搜索词模式用于匹配版本）')
    .option('--version-id <id>', '精确版本 ID（前端版本下拉选中的版本，禁止后端自动挑版本）')
    .option('--no-auto', '关闭自动解析：只下载本体，不拉取前置依赖')
    .option('--schemes <names>', '下载后直接安装到这些方案（逗号分隔，仅兼容方案生效；勾选自动解析时使用）')
    .action(async (input, options) => {
        const PoolInstaller = load('./pool_installer');
        if (!PoolInstaller) return;
        console.log(`📦 正在下载插件 ${input} 到资源池${options.auto === false ? '（仅本体）' : '（含必需依赖）'}...`);
        const r = await PoolInstaller.installContent({
            input, category: 'plugins', source: options.source,
            loader: options.loader, mcVersion: options.version,
            versionId: options.versionId,
            autoResolve: options.auto !== false
        });
        if (!r.ok) { console.error(`❌ 插件下载失败: ${r.error}`); process.exitCode = 1; return; }
        for (const w of (r.warnings || [])) console.warn(`⚠️ ${w}`);
        if (r.deps && r.deps.length) console.log(`   ↳ 已自动拉取 ${r.deps.length} 个前置依赖：${r.deps.join(', ')}`);
        if (options.schemes) {
            const ir = PoolInstaller.installToSchemes(r, 'plugins', options.schemes);
            for (const it of ir.installed) console.log(`   ✅ 已安装到方案 ${it.scheme}/${path.basename(r.rel)}${it.already ? '（已存在）' : ''}`);
            for (const sk of ir.skipped) console.warn(`   ⚠️ 跳过方案 ${sk.scheme}: ${sk.reason}`);
        }
        if (!options.schemes) {
            for (const line of PoolInstaller.nextStepHint('plugin', { name: path.basename(r.rel) })) console.log(line);
        }
    });

// ==================== mod ====================

const modCmd = program.command('mod').description('模组管理');

modCmd
    .command('remove <name>')
    .description('卸载模组')
    .action((name) => {
        const ModManager = load('./mod_manager');
        if (!ModManager) return;
        const modManager = new ModManager();
        modManager.remove(name);
    });

modCmd
    .command('list')
    .description('列出已安装模组（全方案扫描）')
    .option('--loader <loader>', '过滤加载器')
    .option('-v, --mc-version <version>', '过滤版本')
    .action((options) => {
        const ModManager = load('./mod_manager');
        if (!ModManager) return;
        const modManager = new ModManager();
        const groups = modManager.listModsAllSchemes(options.loader, options.mcVersion);
        if (!groups.length) {
            console.log('未发现任何方案');
            return;
        }
        const printList = (list, label) => {
            if (!list.length) { console.log(`  ${label}：（无）`); return 0; }
            console.log(`  ${label}（${list.length}）:`);
            for (const m of list) {
                const idPart = m.modId ? ` modID=${m.modId}` : '';
                console.log(`    ${m.enabled ? '✅' : '❌'} ${m.name}${idPart} (${m.loader}/${m.version})`);
            }
            return list.length;
        };
        let total = 0;
        for (const g of groups) {
            console.log(`\n📦 方案「${g.scheme}」${g.active ? '（当前激活）' : ''}　MC ${g.version || '?'} / ${g.loader || '?'}`);
            total += printList(g.mods, '模组 mods/');
            total += printList(g.plugins, '插件 plugins/');
        }
        console.log(`\n合计：${groups.length} 个方案，${total} 个模组/插件`);
    });

modCmd
    .command('toggle <name>')
    .description('启用/禁用模组')
    .action((name) => {
        const ModManager = load('./mod_manager');
        if (!ModManager) return;
        const modManager = new ModManager();
        modManager.toggleMod(name);
    });

modCmd
    .command('sync')
    .description('从 pool 同步模组到当前方案')
    .option('--loader <loader>', '加载器')
    .option('-v, --mc-version <version>', '版本')
    .action((options) => {
        const ModManager = load('./mod_manager');
        if (!ModManager) return;
        const modManager = new ModManager();
        const loader = options.loader || 'forge';
        const version = options.mcVersion || '1.20.1';
        modManager.syncFromPool(loader, version);
    });

// V3.5.25：客户端专用模组隔离
modCmd
    .command('client-filter')
    .description('扫描 mods/ 并隔离客户端专用模组（钠、Iris 等）')
    .option('--dry-run', '只列出将会被隔离的模组，不实际移动')
    .option('--list <modid>', '检查单个 modid 是否在内置名单里')
    .option('--restore [file]', '把隔离区里的模组挪回 mods/（不填 = 全部恢复）')
    .option('--show', '只列出隔离区里有什么，不做任何改动')
    .action((options) => {
        if (options.list) {
            const filter = load('./client_mod_filter');
            if (!filter) return;
            const id = String(options.list).trim().toLowerCase();
            const desc = filter.isBuiltinClientMod(id);
            if (desc) {
                console.log(`✅ ${id} 在内置客户端模组名单里`);
                console.log(`   ${desc}`);
            } else {
                console.log(`❌ ${id} 不在内置名单里`);
                console.log(`   如确认它是客户端专用，可在 wow.yaml 的 mod.client_only.extra 里加上它。`);
            }
            return;
        }

        const filter = load('./client_mod_filter');
        if (!filter) return;

        // 加载器判定与 server.js 保持一致：方案元数据优先，回退 server.type
        let loader = '';
        const activeScheme = config.getConfig('server.scheme', null);
        if (activeScheme) {
            try {
                const SchemeManager = load('./scheme_manager');
                if (SchemeManager) {
                    const meta = new SchemeManager()._loadSchemeMeta(activeScheme);
                    if (meta && meta.loader) loader = meta.loader;
                }
            } catch (e) {}
        }
        if (!loader) loader = config.getConfig('server.type', '');

        const serverDir = utils.getServerDir();
        const modsDir = path.join(serverDir, 'mods');
        const quarantineDir = path.join(serverDir, filter.QUARANTINE_DIRNAME);

        // ---- 查看隔离区 ----
        if (options.show) {
            const list = filter.listQuarantined(quarantineDir);
            if (list.length === 0) {
                console.log(`隔离区是空的（${quarantineDir}）`);
                return;
            }
            console.log(`隔离区 ${filter.QUARANTINE_DIRNAME}/ 里有 ${list.length} 个模组：`);
            for (const f of list) {
                console.log(`   - ${f.file}（${(f.size / 1024).toFixed(0)} KB）`);
            }
            console.log(`\n恢复全部：wow mod client-filter --restore`);
            console.log(`恢复单个：wow mod client-filter --restore <文件名>`);
            return;
        }

        // ---- 恢复 ----
        if (options.restore !== undefined) {
            const r = filter.restoreQuarantined({
                quarantineDir,
                modsDir,
                file: options.restore === true ? '*' : String(options.restore)
            });
            if (!r.ok) {
                console.error(`❌ ${r.reason}`);
                process.exitCode = 1;
                return;
            }
            console.log(`✅ 已恢复 ${r.restored.length} 个模组到 mods/：`);
            for (const it of r.restored) {
                if (it.conflict) {
                    console.log(`   - ${it.file} → ${it.restoredAs}（mods/ 里已有同名文件，改名保住两份）`);
                } else {
                    console.log(`   - ${it.file}`);
                }
            }
            for (const f of r.failed) {
                console.warn(`⚠️ ${f.file}: ${f.reason}`);
            }
            return;
        }

        if (!filter.loaderSupportsMods(loader)) {
            console.log(`当前服务端类型「${loader || '未知'}」不加载 mods/，无需隔离。`);
            return;
        }

        if (!fs.existsSync(modsDir)) {
            console.log(`模组目录不存在: ${modsDir}`);
            return;
        }

        const { map, removed } = filter.buildClientModSet({
            extra: config.getConfig('mod.client_only.extra', []) || [],
            disableBuiltin: config.getConfig('mod.client_only.disable_builtin', false) === true
        });
        if (removed.length > 0) {
            console.log(`ℹ️ 已按你的配置从内置名单剔除: ${removed.join(', ')}`);
        }

        const result = filter.scanAndQuarantine({
            modsDir,
            quarantineDir,
            clientSet: map,
            dryRun: options.dryRun === true
        });

        console.log(`扫描 ${result.scanned} 个 jar，名单 ${map.size} 条。`);
        if (result.movedCount === 0) {
            console.log('未发现需要隔离的客户端专用模组。');
        } else {
            for (const line of filter.formatSummary(result, options.dryRun === true)) console.log(line);
        }
        for (const err of result.errors) {
            console.warn(`⚠️ ${err.file}: ${err.reason}`);
        }
        if (options.dryRun && result.movedCount > 0) {
            console.log('（这是预览，文件没有变动。去掉 --dry-run 即真正执行。）');
        }
    });

/**
 * V3.9.0：`mod install` 已废弃，统一改用 `wow install mod <url>` 入池。
 * 这里保留一个占位命令，专门给仍输入旧指令的用户明确提示，不再有任何
 * 写入 scheme/ 的副作用。
 */
modCmd
    .command('install [project]')
    .description('[已废弃] 请用 wow install mod <url> 下载模组到公共资源池')
    .action(() => {
        console.log('❌ 该命令已废弃。请使用 `wow install mod <url>` 下载模组到公共资源池。');
    });

// ==================== scheme ====================

const schemeCmd = program.command('scheme').description('方案管理');

schemeCmd
    .command('create <name>')
    .description('创建新方案')
    .option('-v, --version <version>', 'Minecraft 版本 (默认: 1.20.1)')
    .option('-t, --type <type>', '核心类型 (vanilla/forge/fabric/neoforge/quilt/paper/purpur/mohist/catserver/arclight/leaves)，模组加载器随类型自动确定，不再单独询问')
    .option('-b, --build <id>', '构建标识（Mohist 为数字构建号；留空自动选择最新）')
    .action(async (name, options) => {
        const SchemeManager = load('./scheme_manager');
        if (!SchemeManager) return;
        const schemeManager = new SchemeManager();
        try {
            await schemeManager.create(name, {
                version: options.version || '1.20.1',
                // V3.4.1：移除独立的 --loader，加载器并入 --type（二者取值一致）
                loader: options.type || 'vanilla',
                type: options.type || 'vanilla',
                build: options.build
            });
        } catch (e) {
            console.error(`❌ 创建失败: ${e.message}`);
        }
    });

schemeCmd
    .command('list')
    .description('列出所有方案')
    .action(() => {
        const SchemeManager = load('./scheme_manager');
        if (!SchemeManager) return;
        const schemeManager = new SchemeManager();
        const schemes = schemeManager.list();
        if (schemes.length === 0) {
            console.log('没有方案');
            return;
        }
        console.log('方案列表:');
        for (const s of schemes) {
            const active = s.active ? ' (当前)' : '';
            console.log(`  ${s.active ? '▶' : ' '} ${s.name} - ${s.version} (${s.loader})${active}`);
        }
    });

schemeCmd
    .command('pick-jar <name> <jar>')
    .description('指定方案的核心 jar（相对方案根目录），写入 scheme.yaml 与 wow.yaml')
    .action(async (name, jar) => {
        const SchemeManager = load('./scheme_manager');
        if (!SchemeManager) return;
        const schemeManager = new SchemeManager();
        try {
            const r = await schemeManager.recoverCore(name, { jar });
            if (!r.ok) {
                console.error(`❌ 指定核心失败: ${r.reason || '未知原因'}`);
                return;
            }
            console.log(`✅ 已将方案 ${name} 的核心设为: ${r.jar}`);
            console.log('   下次 server start 将使用此核心。');
        } catch (e) {
            console.error(`❌ 指定核心失败: ${e.message}`);
        }
    });

schemeCmd
    .command('list-jars [name]')
    .description('列出方案目录内所有可运行的 jar 候选（供选择核心）')
    .action(async (name) => {
        const SchemeManager = load('./scheme_manager');
        if (!SchemeManager) return;
        const schemeManager = new SchemeManager();
        try {
            const target = name || schemeManager.getActiveScheme();
            if (!target) {
                console.error('❌ 未指定方案且当前没有激活方案。');
                return;
            }
            const jars = schemeManager.scanCoreCandidates(target);
            if (!jars.length) {
                console.log(`方案 ${target} 目录内没有可运行的 jar`);
                return;
            }
            console.log(`方案 ${target} 的核心候选 (${jars.length} 个):`);
            jars.forEach((c, i) => {
                const tag = c.matchesMeta ? ' ← scheme.yaml 记录' : '';
                console.log(`  [${i + 1}] ${c.file} (${(c.size / 1024 / 1024).toFixed(1)} MB)${tag}`);
            });
            console.log(`选定: wow scheme pick-jar ${target} <jar路径>`);
        } catch (e) {
            console.error(`❌ 列出失败: ${e.message}`);
        }
    });

schemeCmd
    .command('rescan [name]')
    .description('扫描方案 mods/plugins 目录，把新增的模组/插件写入 scheme.yaml（自动检测，默认补增不删）')
    .option('--prune-missing', '同时删除磁盘上已消失且未瘦身的条目（默认关闭，避免误伤瘦身方案）')
    .action(async (name, options) => {
        const SchemeManager = load('./scheme_manager');
        if (!SchemeManager) return;
        const schemeManager = new SchemeManager();
        try {
            const target = name || schemeManager.getActiveScheme();
            if (!target) {
                console.error('❌ 未指定方案且当前没有激活方案。用法: scheme rescan <方案名>');
                return;
            }
            console.log(`🔍 扫描方案 ${target} 的 mods/ 与 plugins/ 目录...`);
            const r = await schemeManager.rescanScheme(target, { pruneMissing: !!options.pruneMissing });
            console.log(`  新增模组: ${r.added.mods} 个，新增插件: ${r.added.plugins} 个`);
            if (r.hashChanged) console.log(`  文件被替换(hash变化): ${r.hashChanged} 个`);
            if (r.removed) console.log(`  移除失效条目: ${r.removed} 个`);
            if (r.errors && r.errors.length) {
                for (const e of r.errors) console.warn(`  ⚠️ ${e}`);
            }
            console.log(`✅ 方案 ${target} 的元数据已与磁盘目录同步`);
        } catch (e) {
            console.error(`❌ 扫描失败: ${e.message}`);
        }
    });

schemeCmd
    .command('switch <name>')
    .description('切换到指定方案')
    .action(async (name) => {
        // V3.5.4：防止把 help/-h 等误当方案名（REPL 下 `scheme switch help` 会走到这里）
        if (name === 'help' || name === '-h' || name === '--help') {
            console.log('用法: scheme switch <名称>');
            console.log('查看可用方案: scheme list');
            return;
        }
        const SchemeManager = load('./scheme_manager');
        if (!SchemeManager) return;
        const schemeManager = new SchemeManager();
        try {
            await schemeManager.switch(name);
        } catch (e) {
            console.error(`❌ 切换失败: ${e.message}`);
            try {
                const list = schemeManager.list();
                if (list && list.length) {
                    console.log(`可用方案: ${list.map(s => s.name).join(', ')}`);
                } else {
                    console.log('当前没有任何方案，请先执行: scheme create <名称> --type <类型> --version <MC版本>');
                }
            } catch { /* 列方案失败时忽略 */ }
        }
    });

schemeCmd
    .command('delete <name>')
    .description('删除方案（默认移入回收站 scheme/.trash，可恢复）')
    .option('-y, --yes', '跳过确认（Web 面板 / 脚本等非交互场景必须显式传）')
    .option('--purge', '彻底删除，不进回收站（不可恢复）')
    .action(async (name, options) => {
        const SchemeManager = load('./scheme_manager');
        if (!SchemeManager) return;
        const schemeManager = new SchemeManager();

        // 公测加固：删除是不可逆的高危操作，交互环境必须输入确认；
        // 非交互环境（Web 面板 spawn 的子进程没有 TTY）必须显式 --yes，
        // 否则读不到输入会一直挂着——宁可拒绝，也不让它静默吞掉一次删除。
        if (!options.yes) {
            if (!process.stdin.isTTY) {
                console.error('❌ 非交互环境删除方案必须显式加 --yes（Web 面板会自动传）');
                process.exitCode = 1;
                return;
            }
            const stdin = load('./stdin_session');
            if (!stdin || !stdin.confirm) {
                console.error('❌ 无法发起确认，已取消。确需删除请加 --yes');
                process.exitCode = 1;
                return;
            }
            const ok = await stdin.confirm(`确认删除方案「${name}」？[y/N] `);
            if (!ok) {
                console.log('已取消');
                return;
            }
        }

        try {
            await schemeManager.delete(name, { purge: Boolean(options.purge) });
        } catch (e) {
            console.error(`❌ 删除失败: ${e.message}`);
            process.exitCode = 1;
        }
    });

schemeCmd
    .command('info [name]')
    .description('查看方案信息')
    .action((name) => {
        const SchemeManager = load('./scheme_manager');
        if (!SchemeManager) return;
        const schemeManager = new SchemeManager();
        const target = name || schemeManager.currentScheme;
        if (!target) {
            console.log('未指定方案且无当前方案');
            return;
        }
        try {
            const meta = schemeManager._loadSchemeMeta(target);
            console.log(`方案: ${target}`);
            console.log(`  版本: ${meta.version}`);
            console.log(`  加载器: ${meta.loader}`);
            console.log(`  类型: ${meta.type}`);
            console.log(`  状态: ${meta.state || '未知'}`);
            console.log(`  创建时间: ${meta.created_at}`);
            // 模组数在 resources.mods 里。旧实现读 meta.mods —— 该字段从不存在，
            // 于是任何方案的「模组数」都打印 0（连装了几十个模组的方案也是 0）。
            const modCount = (meta.resources && Array.isArray(meta.resources.mods))
                ? meta.resources.mods.length
                : 0;
            console.log(`  模组数: ${modCount}`);
            console.log(`  兼容性: Java ${(meta.compatibility && meta.compatibility.java) || '未知'}`);
            if (meta.source === 'clone-client') {
                console.log(`  来源: 客户端克隆（${meta.source_path || '未知路径'}）`);
            }
            if (meta.clone_report && meta.clone_report.mods_disabled > 0) {
                console.log(`  克隆时禁用客户端模组: ${meta.clone_report.mods_disabled} 个（见 mods-disabled/）`);
            }
        } catch (e) {
            console.error(`❌ 获取信息失败: ${e.message}`);
        }
    });

// V3.5.20：补齐 pull / prune / status 三个子命令。
// 这三个动作 SchemeManager 里早已实现，Web 端命令策略（command_policy.js）、
// 开服控制台白名单（server.js）与异步任务白名单（web_task.js）也都把它们当既有命令对待，
// 但 CLI 一直没注册 —— 结果 Web 端放行后 spawn 出来只会得到「unknown command」。
// 这里把最后一段接上，命令行与 Web 面板才真正等价。
schemeCmd
    .command('pull <name>')
    .description('强制补齐方案资源（从 pool 复制缺失的模组 / 核心）')
    .action(async (name) => {
        const SchemeManager = load('./scheme_manager');
        if (!SchemeManager) return;
        const schemeManager = new SchemeManager();
        try {
            await schemeManager.pull(name);
            console.log('✅ 补齐完成');
        } catch (e) {
            console.error(`❌ 补齐失败: ${e.message}`);
        }
    });

schemeCmd
    .command('prune <name>')
    .description('强制瘦身方案（与 pool 重复的资源改为共享引用）')
    .action(async (name) => {
        const SchemeManager = load('./scheme_manager');
        if (!SchemeManager) return;
        const schemeManager = new SchemeManager();
        try {
            await schemeManager.prune(name);
            console.log('✅ 瘦身完成');
        } catch (e) {
            console.error(`❌ 瘦身失败: ${e.message}`);
        }
    });

schemeCmd
    .command('status [name]')
    .description('查看方案详细状态（资源引用 / 独占统计）')
    .action((name) => {
        const SchemeManager = load('./scheme_manager');
        if (!SchemeManager) return;
        const schemeManager = new SchemeManager();
        try {
            schemeManager.status(name);
        } catch (e) {
            console.error(`❌ 获取状态失败: ${e.message}`);
        }
    });

// ==================== scheme clone-client ====================

/**
 * V3.6.2：REPL 会话句柄。
 *
 * 交互式命令（clone-client 等）需要向用户提问。如果在 REPL 里再
 * `readline.createInterface({ input: process.stdin })`，两个 readline
 * 会同时解析同一行输入：
 *   - 终端回显重复（每个字符打印两三遍）；
 *   - REPL 把方案名当成指令执行，报「❌ 未知指令: asdf」；
 *   - 命令那边拿到残缺的名字，建出错名的方案。
 * 正确做法是把 REPL 已有的 readline 借给它用（单消费者），并在提问期间
 * 暂停 REPL 对 line 的处理（suspended），结束后恢复提示符。
 */
// ==================== 五大视图状态 ====================
//
// view_state.js 是「当前在哪个视图」的单一事实源。CLI 只负责在入口处
// 打标记，绝不创建 readline（那归 stdin_session 管）。模块不可用或状态
// 非法时静默忽略，不能影响任何一条命令的正常执行。
function setView(name, reason = '') {
    try {
        const vs = require('./view_state');
        if (vs.VIEW[name]) vs.set(vs.VIEW[name], reason);
    } catch (e) { /* 状态模块不可用时忽略 */ }
}

function currentView() {
    try { return require('./view_state').current(); } catch (e) { return null; }
}

let replSession = null;

/** 用 REPL 的 readline 构造一个交互句柄（不新建 readline） */
function makeReplIO(session) {
    const readline = require('readline');
    const clearLine = () => {
        try {
            readline.clearLine(process.stdout, 0);
            readline.cursorTo(process.stdout, 0);
        } catch (e) { /* 忽略 */ }
    };
    return {
        interactive: true,
        ask(question, defaultValue = '') {
            return new Promise(resolve => {
                clearLine();
                session.rl.question(question, ans => {
                    const v = String(ans || '').trim();
                    resolve(v === '' ? defaultValue : v);
                });
            });
        },
        choose(question, options, defaultIndex = 0) {
            return new Promise(resolve => {
                console.log(question);
                options.forEach((o, i) => {
                    console.log(`   ${i + 1}) ${o.label}${i === defaultIndex ? '（默认）' : ''}`);
                });
                clearLine();
                session.rl.question(`请输入编号 (默认: ${defaultIndex + 1}): `, ans => {
                    const n = parseInt(String(ans).trim(), 10);
                    if (isNaN(n) || n < 1 || n > options.length) return resolve(options[defaultIndex].value);
                    resolve(options[n - 1].value);
                });
            });
        },
        log(msg) { console.log(msg); },
        warn(msg) { console.warn(msg); },
        close() { /* 不关闭 REPL 的 readline */ }
    };
}

/**
 * V3.6.2：REPL 存在时把它的 readline 借给命令内的提问点。
 * 凡是在 REPL 里可能执行的交互命令（sync login / config server-quick /
 * pack install / pack generate），一律从这里拿 readline——
 * 自建 readline 会造成 stdin 双消费者，字符被回显两遍
 * （用户看到 aaaassssddddffff）、输入被 REPL 抢走。
 */
function borrowRl() {
    return replSession ? replSession.rl : null;
}

// ==================== wow clone（客户端克隆） ====================
//
// V3.9.1：彻底简化。不再猜「这个客户端是哪个加载器 / 哪个版本」——
// 猜错的代价（建错核心、白下几百兆、报一堆无法归因的错）远高于让用户选两下。
// 用户给的版本与类型就是唯一真相；复制只搬白名单目录，不做任何目录结构嗅探。

const CLONE_TYPES = [
    { label: 'Forge', value: 'forge' },
    { label: 'Fabric', value: 'fabric' },
    { label: 'NeoForge', value: 'neoforge' },
    { label: 'Vanilla（纯净）', value: 'vanilla' },
    { label: 'Paper（插件端）', value: 'paper' }
];

async function runClone(clientPath, options = {}) {
    const clone = load('./client_clone');
    if (!clone) return;

    const isTTY = Boolean(process.stdin.isTTY);
    let io;
    if (options.yes || !isTTY) io = clone.makeSilentIO();
    else if (replSession) io = makeReplIO(replSession);
    else io = clone.makeTerminalIO();

    // REPL 可能已由 line handler 统一 suspend；避免重复挂起导致恢复时序错乱
    const ownsSuspend = !!(replSession && !replSession.suspended);
    if (ownsSuspend) replSession.suspend();

    const splitList = (v) => String(v || '').split(',').map(x => x.trim()).filter(Boolean);

    try {
        let clientDir = clientPath;
        if (!clientDir && io.interactive) {
            clientDir = (await io.ask('请输入客户端目录（含 mods 的那一层）: ')).trim();
        }
        if (!clientDir) {
            console.error('❌ 需要客户端目录：wow clone <目录>');
            process.exitCode = 1;
            return;
        }

        let version = options.version;
        if (!version && io.interactive) {
            version = (await io.ask('请输入该客户端的 Minecraft 版本（如 1.20.1）: ')).trim();
        }
        version = String(version || '').trim();
        if (!version) {
            console.error('❌ 缺少 MC 版本：加 --version 1.20.1（非交互环境必须显式给）');
            process.exitCode = 1;
            return;
        }
        if (!/^\d+\.\d+(\.\d+)?$/.test(version)) {
            console.error(`❌ 版本格式不对：${version}（应形如 1.20.1）`);
            process.exitCode = 1;
            return;
        }

        let type = options.type;
        if (!type && io.interactive) {
            type = await io.choose('请选择服务端核心类型：', CLONE_TYPES, 0);
        }
        type = String(type || '').trim().toLowerCase();
        if (!type) {
            console.error(`❌ 缺少核心类型：--type <${CLONE_TYPES.map(t => t.value).join('|')}>`);
            process.exitCode = 1;
            return;
        }
        if (!CLONE_TYPES.some(t => t.value === type)) {
            console.error(`❌ 不支持的类型：${type}（可选 ${CLONE_TYPES.map(t => t.value).join(' / ')}）`);
            process.exitCode = 1;
            return;
        }

        // 默认不迁移存档：用户没提就不动。要迁移用 --save <名字>。
        let saveName;
        if (options.save !== undefined) {
            saveName = options.save.trim() === '-' ? '' : options.save.trim();
        }

        const r = await clone.cloneClient({
            clientPath: clientDir,
            name: options.name,
            mcVersion: version,
            type,
            saveName,
            dryRun: options.dryRun === true,
            io,
            extraClientMods: splitList(options.extraClientMods),
            forceKeepMods: splitList(options.keepMods)
        });

        if (!r.ok) {
            console.error(`\n❌ 克隆失败：${r.reason}`);
            if (r.rolledBack) console.error('   已回滚，未留下半残方案。');
            process.exitCode = 1;
            return;
        }

        if (r.dryRun) {
            const p = r.plan;
            console.log('\n🔍 预检结果（--dry-run，未创建任何东西）');
            console.log('─'.repeat(52));
            console.log(`   客户端目录：${p.instanceDir}`);
            console.log(`   MC 版本  ：${p.mcVersion}`);
            console.log(`   核心类型 ：${p.type}`);
            console.log(`   方案名   ：${p.schemeName}`);
            console.log('─'.repeat(52));
            console.log('   确认无误后去掉 --dry-run 即可正式克隆。');
            return;
        }

        console.log(r.report);
    } catch (e) {
        console.error(`\n❌ 克隆异常：${e.message}`);
        process.exitCode = 1;
    } finally {
        // await：release() 内部要让出一轮事件循环，确保 stdin 交接干净
        if (io.close) await io.close();
        // 只解除挂起，提示符由 REPL 的 line handler 统一打印一次
        if (replSession) replSession.unsuspend();
    }
}

/** 两个入口共用同一组参数 */
function withCloneOptions(cmd) {
    return cmd
        .option('-n, --name <name>', '方案名（默认取客户端目录名）')
        .option('-t, --type <type>', '核心类型：forge | fabric | neoforge | vanilla | paper')
        .option('-v, --version <version>', 'Minecraft 版本，如 1.20.1')
        .option('--save <name>', '要迁移的存档名（默认不迁移；- 表示明确不迁移）')
        .option('--dry-run', '只校验参数，不创建任何东西')
        .option('--yes', '不交互，全部使用参数值')
        .option('--extra-client-mods <list>', '额外的客户端模组 id，逗号分隔')
        .option('--keep-mods <list>', '强制保留的模组 id，逗号分隔');
}

withCloneOptions(
    program.command('clone [path]').description('把 Minecraft 客户端目录克隆成 wow 方案（版本与类型由你指定）')
).action(runClone);

// 兼容旧入口：wow scheme clone-client <path>（从 --help 隐藏）
withCloneOptions(
    schemeCmd.command('clone-client <path>').description('（旧入口）客户端克隆，等同 wow clone')
).action(runClone)._hidden = true;

// ==================== sync（跨设备方案同步） ====================

const syncCmd = program.command('sync').description('跨设备方案同步（控制端 → 执行端单向）');

syncCmd
    .command('login <url>')
    .description('登录执行端（存 token，后续 push 自动携带）')
    .option('-p, --password <password>', '执行端的面板密码（不填则交互输入）')
    .action(async (url, options) => {
        const syncClient = load('./sync_client');
        if (!syncClient) return;
        let password = options.password;
        if (!password) {
            // V3.6.2：REPL 里借用它的 readline（单消费者）；独立运行则走 stdin_session
            // 临时租约——它同样保证不会与任何已有 readline 并存。
            if (replSession) {
                password = await new Promise(r => replSession.rl.question('执行端面板密码: ', a => r(a)));
            } else {
                const stdinSession = require('./stdin_session');
                password = await stdinSession.ask('执行端面板密码: ');
            }
        }
        try {
            const r = await syncClient.login(url, password);
            if (!r.ok) {
                console.error(`❌ 登录失败：${r.reason}`);
                process.exitCode = 1;
                return;
            }
            console.log(`✅ 已登录并保存凭据：${r.url}`);
            console.log('   之后可执行：wow sync push ' + r.url);
        } catch (e) {
            console.error(`❌ ${e.message}`);
            process.exitCode = 1;
        }
    });

syncCmd
    .command('push <url>')
    .description('把当前方案（或 --scheme 指定的方案）推送到执行端')
    .option('-s, --scheme <name>', '要推送的方案名（默认当前激活方案）')
    .option('-n, --name <name>', '执行端使用的方案名（默认与本地同名）')
    .option('--with-world', '包含存档（默认不同步存档）')
    .option('--with-config', '包含 server.properties / eula.txt（执行端已有的会先备份为 .bak）')
    .action(async (url, options) => {
        const syncClient = load('./sync_client');
        if (!syncClient) return;
        try {
            const r = await syncClient.push({
                baseUrl: url,
                schemeName: options.scheme,
                remoteName: options.name,
                withWorld: options.withWorld === true,
                withConfig: options.withConfig === true
            });
            if (!r.ok) {
                console.error(`\n❌ 同步失败：${r.reason}`);
                process.exitCode = 1;
                return;
            }
            console.log(r.report);
        } catch (e) {
            console.error(`\n❌ 同步异常：${e.message}`);
            process.exitCode = 1;
        }
    });

syncCmd
    .command('list')
    .description('查看已保存的执行端凭据')
    .action(() => {
        const syncClient = load('./sync_client');
        if (!syncClient) return;
        const servers = syncClient.listServers();
        if (servers.length === 0) {
            console.log('还没有保存任何执行端。先执行：wow sync login <执行端地址>');
            return;
        }
        console.log(`已保存 ${servers.length} 个执行端：`);
        for (const s of servers) {
            console.log(`   - ${s.url}（token: ${s.token_preview}，保存于 ${s.saved_at}）`);
        }
    });

// ==================== pool（资源共享池） ====================

const poolCmd = program.command('pool').description('资源共享池');

poolCmd
    .command('stats')
    .description('查看资源池统计（总数 / 被引用 / 独占 / 占用体积）')
    .action(() => {
        const poolStats = load('./pool_stats');
        if (!poolStats) return;
        const s = poolStats.getStats();
        console.log('资源共享池');
        console.log(`  目录    : ${s.poolDir}`);
        console.log(`  资源总数: ${s.total}`);
        console.log(`  被方案引用: ${s.refs}`);
        console.log(`  仅存于池中: ${s.unique}`);
        console.log(`  占用体积: ${poolStats.formatSize(s.totalSize)}（同名文件只计一次）`);
        const types = Object.keys(s.byType || {});
        if (types.length) {
            console.log('  分类:');
            for (const t of types) console.log(`    ${t}: ${s.byType[t]}`);
        }
    });

// ==================== theme（非核心：帮助菜单隐藏，命令仍可用） ====================

const themeCmd = program.command('theme').description('主题包管理');
themeCmd._hidden = true;

themeCmd
    .command('install <source>')
    .description('安装主题包（ZIP 文件路径）')
    .action(async (source) => {
        const ThemeManager = load('./theme_manager');
        if (!ThemeManager) return;
        const themeManager = new ThemeManager();
        try {
            await themeManager.install(source);
        } catch (e) {
            console.error(`❌ 安装失败: ${e.message}`);
        }
    });

themeCmd
    .command('list')
    .description('列出已安装主题')
    .action(() => {
        const ThemeManager = load('./theme_manager');
        if (!ThemeManager) return;
        const themeManager = new ThemeManager();
        const themes = themeManager.list();
        if (themes.length === 0) {
            console.log('没有主题包');
            return;
        }
        console.log('主题列表:');
        for (const t of themes) {
            const active = t.active ? ' (当前)' : '';
            console.log(`  ${t.active ? '▶' : ' '} ${t.name} - ${t.author} v${t.version}${active}`);
        }
    });

themeCmd
    .command('switch <name>')
    .description('切换主题')
    .option('-y, --yes', '跳过交互确认（Web 面板 / 脚本等非交互场景必须显式传）')
    .action(async (name, options) => {
        const ThemeManager = load('./theme_manager');
        if (!ThemeManager) return;
        const themeManager = new ThemeManager();

        // Web 面板经 /api/exec 用子进程执行，stdin 非 TTY：
        // 不显式 --yes 时 _askConfirm 会拿到空输入导致「切换已取消」静默失败。
        // 保持与 scheme delete 一致的口径：非交互必须显式 --yes。
        const assumeYes = !!(options && options.yes);
        if (!assumeYes && !process.stdin.isTTY) {
            console.error('❌ 非交互环境切换主题必须显式加 --yes（Web 面板会自动传）');
            process.exitCode = 1;
            return;
        }

        try {
            const ok = await themeManager.switch(name, undefined, { assumeYes });
            if (ok === false) console.log('切换已取消');
        } catch (e) {
            console.error(`❌ 切换失败: ${e.message}`);
            process.exitCode = 1;
        }
    });

themeCmd
    .command('delete <name>')
    .description('删除主题')
    .action((name) => {
        const ThemeManager = load('./theme_manager');
        if (!ThemeManager) return;
        const themeManager = new ThemeManager();
        try {
            themeManager.delete(name);
        } catch (e) {
            console.error(`❌ 删除失败: ${e.message}`);
        }
    });

themeCmd
    .command('info <name>')
    .description('查看主题信息')
    .action((name) => {
        const ThemeManager = load('./theme_manager');
        if (!ThemeManager) return;
        const themeManager = new ThemeManager();
        try {
            const info = themeManager.getInfo(name);
            console.log(`主题: ${info.name}`);
            console.log(`  作者: ${info.author}`);
            console.log(`  版本: ${info.version}`);
            console.log(`  兼容: wow ${info.compatible}`);
            console.log(`  描述: ${info.description}`);
            console.log(`  路径: ${info.path}`);
        } catch (e) {
            console.error(`❌ 获取信息失败: ${e.message}`);
        }
    });

// V3.9.0 主题更新：检查并更新。更新源只从主题自己的 theme.json 读取，
// 不接受把 URL 当作参数从 Web 传入，避免面板变成任意远程下载入口。
themeCmd
    .command('update [name]')
    .description('检查并更新主题包（需主题声明 update_url）')
    .option('--all', '检查/更新所有声明了 update_url 的主题')
    .option('--check', '仅检查是否有新版本，不执行更新')
    .option('--force', '忽略版本比对，强制重装当前更新源的内容')
    .action(async (name, options) => {
        const ThemeManager = load('./theme_manager');
        if (!ThemeManager) return;
        const themeManager = new ThemeManager();
        const opts = { force: !!options.force };

        const runOne = async (themeName) => {
            try {
                if (options.check) {
                    const r = await themeManager.checkUpdate(themeName);
                    if (r.hasUpdate) {
                        console.log(`🔔 主题 ${themeName} 有新版本: v${r.localVersion} → v${r.remoteVersion}`);
                    } else {
                        console.log(`✅ 主题 ${themeName} 已是最新版本（v${r.localVersion}）`);
                    }
                    return { name: themeName, ok: true };
                }
                const r = await themeManager.update(themeName, opts);
                if (r.updated) {
                    console.log(`✅ 主题 ${themeName} 已更新: v${r.from} → v${r.to}`);
                } else {
                    console.log(`✅ ${r.reason}`);
                }
                return { name: themeName, ok: true };
            } catch (e) {
                console.error(`❌ 主题 ${themeName} 更新失败: ${e.message}`);
                return { name: themeName, ok: false, error: e.message };
            }
        };

        if (options.all) {
            const targets = themeManager.list().filter(t => t.update_url);
            if (!targets.length) {
                console.log('没有声明 update_url 的主题，无需更新');
                return;
            }
            const results = [];
            for (const t of targets) results.push(await runOne(t.name));
            const failed = results.filter(r => !r.ok);
            console.log(`\n共 ${results.length} 个主题，成功 ${results.length - failed.length} 个，失败 ${failed.length} 个`);
            if (failed.length) process.exitCode = 1;
            return;
        }

        if (!name) {
            console.error('用法: wow theme update <name> 或 wow theme update --all [--check] [--force]');
            process.exitCode = 1;
            return;
        }
        const r = await runOne(name);
        if (!r.ok) process.exitCode = 1;
    });

// ==================== plugin（V3.5.21：外部扩展管理） ====================
// 扩展是「主程序 + 外部扩展」微内核架构的扩展点：
//   代码放 <项目根>/wow-extensions/<名字>/，永不进 core/；
//   扩展在 extension.json 里声明的命令会被注册成顶层命令（wow <命令名>）。
// 本命令组只负责「装 / 卸 / 查 / 信任」这些文件层操作，
// 命令注册由 extension_loader.js 在启动时完成（见文件末尾的 registerPlugins）。

const pluginCmd = program.command('extension').alias('plugin').description('wow扩展管理（外部扩展命令）[实验性 / Beta]');

pluginCmd
    .command('list')
    .description('列出已安装扩展及信任状态')
    .action(() => {
        const ExtensionManager = load('./extension_manager');
        if (!ExtensionManager) return;
        const pm = new ExtensionManager();
        const plugins = pm.list();
        console.log('wow扩展系统 [实验性 / Beta]：接口可能变动，请勿在生产环境依赖。');
        console.log(`wow扩展目录: ${pm.pluginsDir}`);
        if (plugins.length === 0) {
            console.log('  还没有安装任何 wow扩展。');
            console.log('  安装方式: wow extension install <扩展包.zip>');
            return;
        }
        const badge = { trusted: '✅ 已信任', new: '⏳ 未信任', changed: '⚠️ 已变更' };
        console.log('');
        for (const p of plugins) {
            console.log(`  ${p.name} v${p.version}  [${badge[p.trusted] || p.trusted}]`);
            if (p.description) console.log(`    ${p.description}`);
            if (p.commands && p.commands.length) {
                console.log(`    命令: ${p.commands.map(c => `wow ${c}`).join('、')}`);
            }
            if (p.error) console.log(`    ⚠️ ${p.error}`);
        }
        const untrusted = plugins.filter(p => p.trusted !== 'trusted').length;
        if (untrusted) {
            console.log(`\n  ℹ️ ${untrusted} 个 wow扩展未信任，启动时会在终端询问是否启用；`);
            console.log('     非交互环境（脚本 / Web 面板调用）下会被跳过。');
        }
    });

pluginCmd
    .command('info <name>')
    .description('查看扩展详细信息')
    .action((name) => {
        const ExtensionManager = load('./extension_manager');
        if (!ExtensionManager) return;
        try {
            new ExtensionManager().info(name);
        } catch (e) {
            console.error(`❌ ${e.message}`);
        }
    });

pluginCmd
    .command('install <source>')
    .description('安装 wow扩展（ZIP 包或扩展目录路径）')
    .option('-f, --force', '覆盖同名扩展')
    .action(async (source, options) => {
        const ExtensionManager = load('./extension_manager');
        if (!ExtensionManager) return;
        const pm = new ExtensionManager();
        try {
            const r = await pm.install(source, { force: options.force === true });
            console.log(`✅ 扩展 ${r.name} v${r.version} 已安装到 ${r.dir}`);
            console.log('   下次执行 wow 命令时会询问是否信任并加载。');
        } catch (e) {
            console.error(`❌ 安装失败: ${e.message}`);
        }
    });

pluginCmd
    .command('remove <name>')
    .description('卸载 wow扩展（删除目录并撤销信任记录）')
    .action((name) => {
        const ExtensionManager = load('./extension_manager');
        if (!ExtensionManager) return;
        try {
            new ExtensionManager().remove(name);
        } catch (e) {
            console.error(`❌ 卸载失败: ${e.message}`);
        }
    });

pluginCmd
    .command('trust <name>')
    .description('信任 wow扩展（记录当前内容指纹，之后启动不再询问）')
    .action((name) => {
        const trust = load('./extension_trust');
        const loader = load('./extension_loader');
        if (!trust || !loader) return;
        const dir = loader.getPluginsDir();
        let target = path.join(dir, name);
        if (!fs.existsSync(target)) {
            console.error(`❌ 扩展 ${name} 不存在（目录: ${dir}）`);
            return;
        }
        const fp = trust.fingerprint(target);
        let displayName = name;
        try {
            const meta = JSON.parse(fs.readFileSync(path.join(target, 'extension.json'), 'utf8'));
            displayName = meta.name || name;
        } catch (e) { /* 清单坏了也能记，但提醒一下 */ }
        trust.grantTrust(displayName, fp);
        console.log(`✅ 已信任扩展 ${displayName}`);
        console.log(`   指纹: ${fp}`);
        console.log('   ⚠️ 该扩展的内容一旦被修改，启动时会重新要求确认。');
    });

pluginCmd
    .command('untrust <name>')
    .description('撤销信任（下次启动会重新询问）')
    .action((name) => {
        const trust = load('./extension_trust');
        const loader = load('./extension_loader');
        if (!trust || !loader) return;
        const dir = loader.getPluginsDir();
        const target = path.join(dir, name);
        let displayName = name;
        if (fs.existsSync(path.join(target, 'extension.json'))) {
            try {
                const meta = JSON.parse(fs.readFileSync(path.join(target, 'extension.json'), 'utf8'));
                displayName = meta.name || name;
            } catch (e) { /* 用目录名 */ }
        }
        if (trust.revokeTrust(displayName)) {
            console.log(`✅ 已撤销扩展 ${displayName} 的信任，下次启动会重新询问。`);
        } else {
            console.log(`ℹ️ 扩展 ${displayName} 本来就没有信任记录。`);
        }
    });

pluginCmd
    .command('path')
    .description('显示 wow扩展 目录与信任表位置')
    .action(() => {
        const loader = load('./extension_loader');
        const trust = load('./extension_trust');
        if (!loader || !trust) return;
        console.log(`wow扩展目录: ${loader.getPluginsDir()}`);
        console.log(`信任表:   ${trust.TRUST_FILE}`);
        console.log('');
        console.log('wow扩展 目录结构:');
        console.log('  wow-extensions/');
        console.log('    hello/');
        console.log('      extension.json   （命令清单）');
        console.log('      index.js      （处理函数实现）');
    });

// ==================== web ====================

const webCmd = program.command('web').description('Web 管理面板');

webCmd
    .command('start')
    .description('启动 Web 服务')
    .option('-p, --port <port>', '端口')
    .option('--host <host>', '绑定地址（默认 127.0.0.1；填 0.0.0.0 表示所有网卡）')
    // V3.5.16
    .option('--public', '等价于 --host 0.0.0.0，允许局域网/公网访问（强制要求已配置认证凭据）')
    .option('--tunnel', '同时建立 Cloudflare 快速隧道，生成公网 https 地址')
    .action(async (options) => {
        const webService = load('./web_service');
        if (!webService) return;
        const started = webService.startWeb({
            port: options.port,
            host: options.host,
            // V3.5.16
            public: options.public === true,
            tunnel: options.tunnel === true
        });

        if (!started) return;

        // V3.5.19：面板起来后不再把终端晾着。
        // 交互终端 → 直接进入长命令模式（等价 wow L），面板开着也能继续敲指令；
        // 非交互（systemd / docker / 管道）→ 保持常驻，由信号退出。
        if (!process.stdin.isTTY) {
            console.log('');
            console.log('💡 当前不是交互终端，面板进程将常驻运行；按 Ctrl+C 结束。');
            return;
        }

        console.log('');
        console.log('💡 已进入长命令模式（等价 `wow L`）：可直接输入 wow 指令，无需再来一个终端。');
        console.log('   面板与本终端共用同一个 wow 进程；输入 exit 会同时关闭面板。');
        console.log('');
        await startRepl({
            webMode: true,
            onExit: () => {
                try { webService.stopWeb(); } catch (e) { /* 忽略 */ }
            }
        });
    });

// V3.5.16：单独建立隧道（面板已在运行时使用）
webCmd
    .command('tunnel')
    .description('为当前的 Web 面板建立 Cloudflare 隧道（生成公网 https 地址）')
    .option('-p, --port <port>', '要暴露的本地端口（默认取 web.port）')
    .action(async (options) => {
        const webService = load('./web_service');
        if (!webService) return;
        const config = load('./config');
        const port = options.port || (config && config.getConfig('web.port', 8080));
        try {
            const t = await webService.startTunnelForLocal(port);
            console.log(`公网地址: ${t.url}`);
        } catch (e) {
            console.error(`❌ 隧道启动失败: ${e.message}`);
            process.exitCode = 1;
        }
    });

webCmd
    .command('stop')
    .description('停止 Web 服务')
    .action(() => {
        const webService = load('./web_service');
        if (!webService) return;
        webService.stopWeb();
    });

webCmd
    .command('status')
    .description('查看 Web 服务状态')
    .action(() => {
        const webService = load('./web_service');
        if (!webService) return;
        webService.webStatus();
    });

// ==================== cf (V3.5.25 CurseForge 请求层) ====================

const cfCmd = program.command('cf').description('CurseForge 请求层：状态与缓存管理');

cfCmd
    .command('status')
    .description('查看三层降级配置状态（代理 / API Key / 本地缓存）')
    .action(() => {
        const cfc = load('./cf_client');
        if (!cfc) return;
        const st = cfc.status();

        console.log('');
        console.log('  CurseForge 请求层状态');
        console.log('  ────────────────────────────────────────');
        st.layers.forEach((l, i) => {
            const mark = l.enabled ? '✅' : '⬜';
            console.log(`  ${mark} 第${['一', '二', '三'][i]}层 · ${l.name}`);
            console.log(`      ${l.detail}`);
        });
        console.log('  ────────────────────────────────────────');
        console.log(`  缓存目录: ${st.cache.dir}`);
        console.log(`  缓存条目: ${st.cache.count} 条（新鲜 ${st.cache.fresh} / 过期 ${st.cache.stale}，共 ${(st.cache.bytes / 1024).toFixed(1)} KB）`);

        if (!st.proxy && !st.hasKey) {
            console.log('');
            console.log('  ⚠️  代理与 API Key 都没配，目前只能靠本地缓存。');
            console.log('     → 前往 console.curseforge.com 免费申请 Key，填入 curseforge.api_key');
        }
        console.log('');
    });

cfCmd
    .command('cache')
    .description('查看缓存统计')
    .action(() => {
        const cfc = load('./cf_client');
        if (!cfc) return;
        const s = cfc.cacheStats();
        console.log('');
        console.log(`  目录: ${s.dir}`);
        console.log(`  条目: ${s.count}（新鲜 ${s.fresh} / 过期 ${s.stale}）`);
        console.log(`  体积: ${(s.bytes / 1024).toFixed(1)} KB`);
        console.log('');
    });

cfCmd
    .command('clear')
    .description('清空 CurseForge 本地缓存')
    .action(() => {
        const cfc = load('./cf_client');
        if (!cfc) return;
        const before = cfc.cacheStats().count;
        if (cfc.clearCache()) {
            console.log(`✅ 已清空 ${before} 条缓存`);
        } else {
            console.error('❌ 清空缓存失败（目录可能被占用）');
            process.exitCode = 1;
        }
    });

// ==================== lan (V3.3.0 陶瓦内网穿透 / 联机) ====================

const lanCmd = program.command('lan').description('联机 / 内网穿透（陶瓦 Terracotta）');

lanCmd
    .command('host')
    .description('我要当房主：开房让好友联机（自动下载并启动陶瓦）')
    .option('-r, --room <code>', '指定固定房间号（留空则自动生成）')
    .action(async (options) => {
        let failed = false;
        try {
            const Terracotta = load('./terracotta');
            if (!Terracotta) { failed = true; return; }
            const { roomCode } = await Terracotta.hostRoom({ roomCode: options.room });
            console.log(`\n🎮 好友在 PCL / HMCL / BakaXL / FCL 中选择「加入陶瓦房间」并输入房间号 ${roomCode} 即可联机。`);
        } catch (e) {
            failed = true;
            console.error(`❌ 开房失败: ${e.message}`);
        } finally {
            // 陶瓦守护进程是长驻子进程，会阻止本 CLI 进程退出；若不显式退出，
            // 在开服控制台（server start 交互终端）中调用 lan host 后会卡死，
            // 用户再也无法输入 MC / wow 指令。此处显式退出把控制权交还上层，
            // 守护进程会被父进程接管继续运行，关房时由 stopHost 依据 .lan.json 清理。
            process.exit(failed ? 1 : 0);
        }
    });

lanCmd
    .command('stop')
    .description('关闭联机房间（停止陶瓦）')
    .action(async () => {
        const Terracotta = load('./terracotta');
        if (!Terracotta) return;
        try {
            await Terracotta.stopHost();
        } catch (e) {
            console.error(`❌ 关房失败: ${e.message}`);
        }
    });

lanCmd
    .command('status')
    .description('查看联机房间状态 / 房间号')
    .action(async () => {
        const Terracotta = load('./terracotta');
        if (!Terracotta) return;
        try {
            const s = await Terracotta.getStatus();
            if (!s.running) {
                console.log('当前未开房（陶瓦未运行）。使用 `wow lan host` 开房。');
                return;
            }
            console.log('🏠 联机房间状态:');
            console.log(`  运行状态:  🟢 运行中`);
            console.log(`  本地 API:  127.0.0.1:${s.port}`);
            console.log(`  房间号:    ${s.roomCode || '(生成中)'}`);
            console.log(`  状态机:    ${s.state || '未知'}`);
            if (s.roomCode) {
                console.log(`\n  把房间号发给好友，对方在 PCL / HMCL / BakaXL / FCL 中选择「加入陶瓦房间」并输入该房间号即可联机。`);
            }
            console.log(`  ${Terracotta.getCopyright()}`);
        } catch (e) {
            console.error(`❌ 查询失败: ${e.message}`);
        }
    });

// ==================== pack（非核心：客户端整合包，帮助菜单隐藏） ====================

const packCmd = program.command('pack').description('整合包管理');
packCmd._hidden = true;

packCmd
    .command('install <source>')
    .description('安装客户端整合包（支持 ZIP 文件或 URL）')
    .action(async (source) => {
        const PackGenerator = load('./pack_generator');
        if (!PackGenerator) return;
        const pack = new PackGenerator();
        try {
            // V3.6.2：REPL 里借用它的 readline，避免安装中提问时 stdin 双消费者
            await pack.install(source, borrowRl());
        } catch (e) {
            console.error(`❌ 安装失败: ${e.message}`);
        }
    });

packCmd
    .command('generate <name>')
    .description('生成客户端整合包')
    .option('-v, --mc-version <version>', 'Minecraft 版本')
    .option('--loader <loader>', '模组加载器 (forge/fabric)')
    .option('--output <path>', '输出目录')
    .action(async (name, options) => {
        const PackGenerator = load('./pack_generator');
        if (!PackGenerator) return;
        const pack = new PackGenerator();
        try {
            // V3.6.2：REPL 里借用它的 readline，避免生成中提问时 stdin 双消费者
            await pack.generate(name, { ...options, version: options.mcVersion, existingRl: borrowRl() });
        } catch (e) {
            console.error(`❌ 生成失败: ${e.message}`);
        }
    });

// ==================== logs（非核心：日志/AI 分析，帮助菜单隐藏） ====================

const logsCmd = program.command('logs').description('日志与 AI 分析');
logsCmd._hidden = true;

logsCmd
    .command('tail')
    .description('实时查看日志')
    .action(() => {
        const LogHandler = load('./log_handler');
        if (!LogHandler) return;
        const log = new LogHandler();
        log.tail();
    });

logsCmd
    .command('analyze')
    .description('分析日志（AI 分析，需服务器关闭）')
    .option('--api-key <key>', 'AI API 密钥（覆盖配置）')
    .option('--provider <name>', 'AI 服务商（deepseek/qwen/kimi/glm/doubao/ollama/openai/custom，自动填 URL 与模型）')
    .option('--model <model>', '模型名称')
    .option('--api-url <url>', 'API 端点（只填域名也会自动补全 /v1/chat/completions）')
    .action(async (options) => {
        const LogHandler = load('./log_handler');
        if (!LogHandler) return;
        const log = new LogHandler();
        await log.analyze(options);
    });

logsCmd
    .command('report')
    .description('生成日志分析报告（不调用 AI）')
    .action(() => {
        const LogHandler = load('./log_handler');
        if (!LogHandler) return;
        const log = new LogHandler();
        log.report();
    });

// ==================== down（非核心：裸下载器，帮助菜单隐藏） ====================

program
    .command('down <url>')
    .description('下载文件')
    .option('-o, --output <path>', '输出路径')
    .action(async (url, options) => {
        const output = options.output || path.join(utils.resolvePath('temp'), path.basename(url));
        console.log(`下载: ${url}`);
        console.log(`  保存到: ${output}`);

        const axios = load('axios');
        const ProgressBar = load('progress');
        if (!axios || !ProgressBar) return;
        fs.ensureDirSync(path.dirname(output));

        try {
            const response = await axios({
                method: 'get',
                url: url,
                responseType: 'stream',
                timeout: 300000
            });

            const total = parseInt(response.headers['content-length'] || '0', 10);
            const progress = new ProgressBar(`  下载 [:bar] :percent :etas`, {
                width: 40,
                complete: '=',
                incomplete: ' ',
                total: total || 1
            });

            const writer = fs.createWriteStream(output);
            response.data.on('data', (chunk) => progress.tick(chunk.length));
            response.data.pipe(writer);

            await new Promise((resolve, reject) => {
                // A2：网络流断开必须销毁写入流并 reject，防止残留损坏文件
                response.data.on('error', (e) => {
                    try { writer.destroy(); } catch (_) {}
                    try { if (fs.existsSync(output)) fs.unlinkSync(output); } catch (_) {}
                    reject(e);
                });
                writer.on('finish', resolve);
                writer.on('error', reject);
            });

            console.log(`✅ 下载完成: ${output}`);
        } catch (e) {
            console.error(`❌ 下载失败: ${e.message}`);
        }
    })._hidden = true;

// ==================== config ====================

const configCmd = program.command('config').description('配置管理');

/**
 * 写一个启动器配置项（wow.yaml）。set / get 与历史 `config wow` 共用同一实现。
 *
 * 为什么要统一成 `config set`：文档、错误提示、AI 日志建议里长期写的都是
 * `wow config set web.auth_token xxx`，但代码里从来没有这个子命令——
 * 真正能用的是 `wow config wow <key> [value]`（子命令名就是 wow），
 * 于是照着提示敲的人一律得到 `error: unknown command 'set'`。
 * 现在把 `set` / `get` 补成正式入口，`config wow` 保留作兼容。
 */
function runConfigWow(key, value, opts = {}) {
    const secret = /(^|\.)(auth_token|auth_password|api_key|token|password|secret)$/i.test(key);
    if (value !== undefined) {
        // 与落盘保持一致：setConfig 会剥离值两端成对引号，回显也显示清理后的值
        const shown = (config.stripWrappingQuotes ? config.stripWrappingQuotes(value) : value);
        // BUG-07：必须确认真正写入成功后才打印 ✅；保存失败向上抛出，这里拦截并明确报错。
        try {
            config.setConfig(key, value);
        } catch (e) {
            console.error(`❌ ${e.message}`);
            process.exitCode = 1;
            return;
        }
        if (secret && !opts.plain && shown !== null) {
            // 凭据类不回显明文：终端录屏、共享屏幕、聊天截图都会泄
            console.log(`✅ ${key} 已设置（凭据类，长度 ${String(shown).length}，不显示明文）`);
        } else {
            console.log(`✅ ${key} = ${shown}`);
        }
    } else {
        // V3.6.4（P2-14）：布尔类型配置未提供 value → 在 true / false 间自动切换。
        // 非布尔 / 未知键保持原「读取当前值」语义。
        let field = null;
        try { field = require('./config_schema').getField(key); } catch (e) { /* 模块不可用则退回读取 */ }
        if (field && field.type === 'boolean') {
            const cur = config.getConfig(key, false);
            const truthy = cur === true || cur === 'true' || cur === 1 || cur === '1';
            const next = !truthy;
            try {
                config.setConfig(key, next);
            } catch (e) {
                console.error(`❌ ${e.message}`);
                process.exitCode = 1;
                return;
            }
            console.log(`🔁 ${key}: ${truthy} → ${next}（布尔值已切换，如需显式指定可用 config set ${key} true|false）`);
        } else {
            const val = config.getConfig(key);
            console.log(`${key} = ${val !== undefined ? val : 'null'}`);
        }
    }
}

// ==================== V3.6.2（608 进阶）：模组表单包 ====================

/**
 * `wow config schema ...`
 * 表单包（Schema）只描述「哪个文件的哪个键叫什么、是什么类型」，
 * 渲染与写回由 schema_engine 统一处理，CLI 与 Web 共用同一条链路。
 */
const schemaCmd = configCmd.command('schema').description('模组配置表单包（可视化配置的翻译包）管理');

schemaCmd
    .command('list')
    .description('列出已加载的表单包（用户库优先于官方库）')
    .action(() => {
        const Store = load('./schema_store');
        if (!Store) return;
        const r = Store.loadAll();
        if (!r.schemas.length) {
            console.log('还没有任何表单包。官方库：core/data/mod_schemas/，自定义库：custom-schemas/');
            return;
        }
        console.log(`共 ${r.schemas.length} 个表单包：\n`);
        for (const s of r.schemas) {
            const n = s.config_files.reduce((a, f) => a + f.fields.length, 0);
            const tag = s._origin === 'custom' ? '👤 用户' : '📦 官方';
            console.log(`${tag}  ${s.mod_id.padEnd(16)} ${s.display_name}`);
            console.log(`      ${s.config_files.length} 个文件 / ${n} 个字段  [${s.platforms.join(', ')}]`);
        }
        if (r.errors.length) {
            console.log('\n⚠️ 以下文件加载失败：');
            r.errors.forEach(e => console.log(`   - ${e}`));
        }
    });

schemaCmd
    .command('show <modId>')
    .description('查看某个表单包定义了哪些配置项')
    .action((modId) => {
        const Store = load('./schema_store');
        if (!Store) return;
        const s = Store.get(modId);
        if (!s) { console.error(`❌ 没找到表单包「${modId}」，用 config schema list 看看有哪些`); process.exitCode = 1; return; }
        console.log(`${s.display_name}（${s.mod_id}）  ${s._originLabel}`);
        console.log(`适用平台：${s.platforms.join(', ')}`);
        for (const f of s.config_files) {
            console.log(`\n📄 ${f.path}  [${f.format}]`);
            for (const fd of f.fields) {
                const range = fd.type === 'number' && (fd.min !== undefined || fd.max !== undefined)
                    ? `  (${fd.min !== undefined ? fd.min : '-∞'} ~ ${fd.max !== undefined ? fd.max : '+∞'})` : '';
                const dflt = fd.default !== undefined ? `  默认 ${JSON.stringify(fd.default)}` : '';
                const danger = fd.danger ? '  ⚠️' : '';
                console.log(`   ${fd.key}`);
                console.log(`      ${fd.label}  [${fd.type}]${range}${dflt}${danger}`);
                if (fd.description) console.log(`      ${fd.description}`);
            }
        }
    });

schemaCmd
    .command('get <modId> <key>')
    .description('按表单包读取当前方案里的实际值')
    .action((modId, key) => {
        const Store = load('./schema_store');
        const Engine = load('./schema_engine');
        if (!Store || !Engine) return;
        const s = Store.get(modId);
        if (!s) { console.error(`❌ 没找到表单包「${modId}」`); process.exitCode = 1; return; }
        const hit = s.config_files.find(f => f.fields.some(x => x.key === key));
        if (!hit) { console.error(`❌ 表单包「${s.mod_id}」里没有定义「${key}」`); process.exitCode = 1; return; }
        const r = Engine.readKey(hit.path, key, hit.format);
        if (!r.ok) { console.error(`❌ ${r.reason}`); process.exitCode = 1; return; }
        console.log(`${r.rel}:${r.lineNo}`);
        console.log(`${r.key} = ${JSON.stringify(r.value)}（${r.type}）${r.comment ? '   ' + r.comment : ''}`);
    });

schemaCmd
    .command('set <modId> <key> <value>')
    .description('按表单包改值（行级替换，保留注释与缩进；写前 .bak 备份）')
    .action((modId, key, value) => {
        const Store = load('./schema_store');
        const Engine = load('./schema_engine');
        if (!Store || !Engine) return;
        const s = Store.get(modId);
        if (!s) { console.error(`❌ 没找到表单包「${modId}」`); process.exitCode = 1; return; }
        const hit = s.config_files.find(f => f.fields.some(x => x.key === key));
        if (!hit) { console.error(`❌ 表单包「${s.mod_id}」里没有定义「${key}」`); process.exitCode = 1; return; }
        const r = Engine.writeChanges(hit.path, hit, [{ key, value }]);
        if (!r.ok) { console.error(`❌ ${r.reason}`); process.exitCode = 1; return; }
        if (!r.changed) {
            console.log(`ℹ️ ${hit.path}  ${key} 已是 ${value}，未改动文件`);
        } else {
            console.log(`✅ ${hit.path}  ${key} = ${value}${r.backup ? `\n   原文件已备份: ${r.backup}` : ''}`);
        }
        if (r.missing && r.missing.length) {
            console.log(`⚠️ ${r.missing.length} 项在当前文件里找不到（可能模组版本不匹配）：${r.missing.join(', ')}`);
        }
    });

schemaCmd
    .command('import <source>')
    .description('导入表单包：本地 JSON 文件路径，或 GitHub / 直链 URL')
    .action(async (source) => {
        const Store = load('./schema_store');
        if (!Store) return;
        let text;
        if (/^https?:\/\//i.test(source)) {
            try {
                console.log(`⬇️  正在下载 ${source} ...`);
                const axios = load('axios');
                if (!axios) return;
                const res = await axios.get(source, { timeout: 20000, maxContentLength: Store.MAX_SCHEMA_BYTES });
                text = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
            } catch (e) {
                console.error(`❌ 下载失败：${e.message}`);
                process.exitCode = 1;
                return;
            }
        } else {
            const abs = path.resolve(process.cwd(), source);
            if (!fs.existsSync(abs)) { console.error(`❌ 文件不存在：${abs}`); process.exitCode = 1; return; }
            text = fs.readFileSync(abs, 'utf8');
        }
        const parsed = Store.parseImport(text);
        if (!parsed.ok) { console.error(`❌ ${parsed.reason}`); process.exitCode = 1; return; }
        const saved = Store.saveCustom(parsed.schema);
        console.log(`✅ 已导入「${parsed.schema.display_name}」(${parsed.schema.mod_id}) → ${saved.file}`);
        if (parsed.warnings && parsed.warnings.length) {
            parsed.warnings.forEach(w => console.log(`   ⚠️ ${w}`));
        }
    });

schemaCmd
    .command('remove <modId>')
    .description('删除用户扩展库里的表单包（官方内置的删不掉，可用同名用户包覆盖）')
    .action((modId) => {
        const Store = load('./schema_store');
        if (!Store) return;
        const r = Store.removeCustom(modId);
        if (!r.ok) { console.error(`❌ ${r.reason}`); process.exitCode = 1; return; }
        console.log(`✅ 已删除 ${r.file}`);
    });

configCmd
    .command('set <key> [value]')
    .description('设置启动器配置（写入 wow.yaml），如 config set web.auth_token xxx；布尔值省略 value 则自动切换')
    .action((key, value) => {
        runConfigWow(key, value);
    });

configCmd
    .command('get <key>')
    .description('读取启动器配置，如 config get web.auth_token')
    .action((key) => {
        const val = config.getConfig(key);
        const secret = /(^|\.)(auth_token|auth_password|api_key|token|password|secret)$/i.test(key);
        // 先判空再判凭据：null 与 '' 都算「未设置」，不能拿去算长度
        if (val === undefined || val === null || val === '') {
            console.log(`${key} = null`);
            return;
        }
        if (secret) {
            // 凭据只显示前后各 2 位，够确认「设过了没有」
            const s = String(val);
            console.log(`${key} = ${s.length <= 6 ? '******' : s.slice(0, 2) + '******' + s.slice(-2)}（已设置，长度 ${s.length}）`);
            return;
        }
        console.log(`${key} = ${val}`);
    });

configCmd
    .command('unset <key>')
    .description('清除启动器配置（写回 null），如 config unset web.auth_token')
    .action((key) => {
        try {
            config.setConfig(key, null);
        } catch (e) {
            console.error(`❌ ${e.message}`);
            process.exitCode = 1;
            return;
        }
        console.log(`✅ 已清除 ${key}`);
    });

configCmd
    .command('wow <key> [value]')
    .description('查看/设置启动器配置（兼容旧写法，等价 config get/set）')
    .action((key, value) => {
        // 旧写法保持原样回显，避免依赖输出的脚本被打断
        runConfigWow(key, value, { plain: true });
    });

configCmd
    .command('server <key> [value]')
    .description('查看/设置 server.properties')
    .action((key, value) => {
        const ServerProperties = config.ServerProperties;
        const props = new ServerProperties(utils.getServerDir());
        if (value !== undefined) {
            props.set(key, value);
            console.log(`✅ server.properties ${key} = ${value}`);
        } else {
            const val = props.get(key);
            console.log(`server.properties ${key} = ${val !== undefined ? val : 'null'}`);
        }
    });

configCmd
    .command('white <action> [player]')
    .description('白名单管理 (add/remove/list)')
    .action((action, player) => {
        const WhitelistManager = config.WhitelistManager;
        const wl = new WhitelistManager(utils.getServerDir());

        if (action === 'list') {
            const list = wl.list();
            console.log('白名单:');
            for (const p of list) {
                console.log(`  ${p}`);
            }
            if (list.length === 0) console.log('  空');
        } else if (action === 'add' && player) {
            wl.add(player);
            console.log(`✅ ${player} 已添加到白名单`);
        } else if (action === 'remove' && player) {
            wl.remove(player);
            console.log(`✅ ${player} 已从白名单移除`);
        } else {
            console.log('用法: config white <add|remove|list> [player]');
        }
    });

// ==================== V3.8.0 P1：玩家管理 ====================

/**
 * `wow config players ...`
 *
 * 名单来源：scheme/<方案>/scheme.yaml 的 known_players（由日志扫描 / 手动扫描累积）。
 * 白黑名单写入统一交给 player_manager —— 它按**铁律①**分发：
 *   服务器运行 → stdin 发 `whitelist add` / `ban`；停服 → 直接改 JSON。
 * 与旧的 `config white add`（只改文件、运行时会冲突）不同，这里运行时绝不碰 JSON。
 */
const playersCmd = configCmd
    .command('players')
    .description('玩家管理（已知玩家名单 / 白名单 / 黑名单）');

function loadPlayerManager(options) {
    const mod = load('./player_manager');
    if (!mod) return null;
    return new mod.PlayerManager();
}

playersCmd
    .command('list')
    .description('列出已知玩家及其白/黑名单状态')
    .option('--scheme <name>', '方案名（缺省用当前激活方案）')
    .action((options) => {
        const pm = loadPlayerManager(options);
        if (!pm) { process.exitCode = 1; return; }
        try {
            const name = pm.resolveScheme(options.scheme);
            const list = pm.listPlayers(name);
            console.log(`方案「${name}」已知玩家（${list.length}）:`);
            if (list.length === 0) {
                console.log('  空（可执行 wow config players scan 从 latest.log 提取）');
                return;
            }
            for (const p of list) {
                const badge = p.banned ? '⛔ 黑名单' : (p.whitelisted ? '✅ 白名单' : '· 普通');
                console.log(`  ${p.id.padEnd(18)} ${String(p.first_join || '-').padEnd(26)} ${badge}`);
            }
        } catch (e) {
            console.error(`❌ ${e.message}`);
            process.exitCode = 1;
        }
    });

playersCmd
    .command('whitelist <id>')
    .description('把玩家移入白名单（运行态走服务器指令，停服态改 whitelist.json）')
    .option('--scheme <name>', '方案名（缺省用当前激活方案）')
    .action((id, options) => {
        const pm = loadPlayerManager(options);
        if (!pm) { process.exitCode = 1; return; }
        try {
            const r = pm.whitelist(options.scheme, id);
            if (r.ok) console.log(`✅ ${r.message}`);
            else { console.error(`❌ ${r.message}`); process.exitCode = 1; }
        } catch (e) {
            console.error(`❌ ${e.message}`);
            process.exitCode = 1;
        }
    });

playersCmd
    .command('ban <id>')
    .description('把玩家移入黑名单（运行态走服务器指令，停服态改 banned-players.json）')
    .option('--scheme <name>', '方案名（缺省用当前激活方案）')
    .action((id, options) => {
        const pm = loadPlayerManager(options);
        if (!pm) { process.exitCode = 1; return; }
        try {
            const r = pm.ban(options.scheme, id);
            if (r.ok) console.log(`✅ ${r.message}`);
            else { console.error(`❌ ${r.message}`); process.exitCode = 1; }
        } catch (e) {
            console.error(`❌ ${e.message}`);
            process.exitCode = 1;
        }
    });

playersCmd
    .command('scan')
    .description('从 logs/latest.log 回溯提取 joined the game 的玩家并合并进 known_players')
    .option('--scheme <name>', '方案名（缺省用当前激活方案）')
    .action(async (options) => {
        const tracker = load('./player_tracker');
        if (!tracker) { process.exitCode = 1; return; }
        try {
            const r = await tracker.scanScheme(options.scheme);
            console.log(`✅ 扫描完成：新增 ${r.added} 个玩家，累计 ${r.total} 个（读取日志尾部 ${r.bytesRead} 字节）`);
        } catch (e) {
            console.error(`❌ 扫描失败: ${e.message}`);
            process.exitCode = 1;
        }
    });

// ==================== mail（非核心：邮件管理，帮助菜单隐藏） ====================

const mailCmd = program.command('mail').description('邮件管理');
mailCmd._hidden = true;

// 频率限制：15分钟/次
const MAIL_RATE_LIMIT_FILE = path.join(__dirname, '../.mail_last_sent');
const MAIL_RATE_LIMIT_MS = 15 * 60 * 1000; // 15分钟

function checkMailRateLimit() {
    if (!fs.existsSync(MAIL_RATE_LIMIT_FILE)) {
        fs.writeFileSync(MAIL_RATE_LIMIT_FILE, '0', 'utf8');
        return true;
    }
    const lastSent = parseInt(fs.readFileSync(MAIL_RATE_LIMIT_FILE, 'utf8'), 10);
    const now = Date.now();
    if (now - lastSent < MAIL_RATE_LIMIT_MS) {
        const remaining = Math.ceil((MAIL_RATE_LIMIT_MS - (now - lastSent)) / 1000);
        const minutes = Math.floor(remaining / 60);
        const seconds = remaining % 60;
        console.log(`⏳ 发送频率限制: 请等待 ${minutes} 分 ${seconds} 秒后再试`);
        return false;
    }
    return true;
}

function updateMailRateLimit() {
    fs.writeFileSync(MAIL_RATE_LIMIT_FILE, String(Date.now()), 'utf8');
}

mailCmd
    .command('test')
    .description('测试邮件配置，发送验证码到管理员邮箱')
    .action(async () => {
        if (!checkMailRateLimit()) return;
        const Mailer = load('./mailer');
        if (!Mailer) return;
        const mailer = new Mailer(config);
        await mailer.test();
        updateMailRateLimit();
    });

mailCmd
    .command('send-code <email>')
    .description('发送验证码到指定邮箱（用于登录测试）')
    .action(async (email) => {
        if (!checkMailRateLimit()) return;
        const Mailer = load('./mailer');
        if (!Mailer) return;
        const mailer = new Mailer(config);
        const code = mailer.generateCode();
        const result = await mailer.sendVerificationCode(email, code);
        if (result.success) {
            console.log(`✅ 验证码已发送到 ${email}`);
            console.log(`   📧 验证码: ${code} (5分钟内有效)`);
        } else {
            console.error(`❌ 发送失败: ${result.error}`);
        }
        updateMailRateLimit();
    });

mailCmd
    .command('crash <message>')
    .description('模拟发送崩溃报告（用于测试）')
    .action(async (message) => {
        if (!checkMailRateLimit()) return;
        const Mailer = load('./mailer');
        if (!Mailer) return;
        const mailer = new Mailer(config);
        const result = await mailer.sendCrashReport({
            type: '模拟崩溃',
            message: message || '人工触发的测试崩溃报告',
            timestamp: new Date().toISOString()
        });
        if (result.success) {
            console.log(`✅ 崩溃报告已发送到管理员邮箱`);
        } else {
            console.error(`❌ 发送失败: ${result.error}`);
        }
        updateMailRateLimit();
    });

// ==================== 菜单 / 长命令模式入口 (V3.5.8 / V3.6.1 调整) ====================
//
// 启动方式（V3.6.1 起 M / L 两种模式可互相跳转）：
//   wow / wow.bat / ./wow.sh   → 数字选择菜单（M 模式，双击进入的就是它）
//   wow m                      → 同上。V3.5.8 曾移除该命令，V3.6.1 恢复：
//                                双击批处理走的就是这条，用户也想在终端里直接敲 wow m
//   wow L                      → 长命令模式（输入 server start 这类完整命令）
//   wow L <命令>               → 直接执行单条长命令后退出，如 wow L server start
//
// 互跳：M 菜单里选 15 进 L 模式；L 模式里输入 m（或 M）回 M 菜单。
//
// 构造交互菜单所需的全部管理器实例（数字菜单与长命令 REPL 共用）。
// V3.5.9：管理器改为懒加载——单个模块加载失败时对应项传 null，
// interactive.js 的各菜单分支已有空值保护，会降级提示而不是崩溃。
function buildMenuOptions() {
    const ServerManager = load('./server');
    const Installer = load('./installer');
    const ModManager = load('./mod_manager');
    const SchemeManager = load('./scheme_manager');
    const ThemeManager = load('./theme_manager');
    const PackGenerator = load('./pack_generator');
    const LogHandler = load('./log_handler');
    return {
        serverManager: ServerManager ? new ServerManager() : null,
        installer: Installer ? new Installer() : null,
        modManager: ModManager ? new ModManager() : null,
        schemeManager: SchemeManager ? new SchemeManager() : null,
        themeManager: ThemeManager ? new ThemeManager() : null,
        packGenerator: PackGenerator ? new PackGenerator() : null,
        logHandler: LogHandler ? new LogHandler() : null,
        config,
        utils,
        // V3.6.1：M 菜单的 15 号项回跳 L 模式。用回调注入而不是让 interactive
        // require 回来，避免循环依赖。
        // V3.6.3：签名改成「由调用方决定去哪儿」——从独立入口进来是 startRepl，
        // 从开服控制台进来则必须是回 :wow 控制台（见 server.js 的 onEnterLongCommand，
        // 那边会覆盖本默认值）。参数 `target` 由 interactive 传入，本默认实现忽略它。
        // P0（L 模式日志隔离）：从 M 菜单进 L 走 fromMenu，禁用 MC 日志自动回显
        startRepl: () => startRepl({ fromMenu: true }),
        onEnterLongCommand: () => startRepl({ fromMenu: true })
    };
}

/**
 * 进入数字选择菜单（M 模式）。
 *
 * 两条入口共用：无参数启动（双击 wow.bat / ./wow.sh）与 `wow m`；
 * L 模式里输入 m 也回到这里。返回值：
 *   - `process.exit` 由 interactive 内部处理（选 0 退出）；
 *   - 从 L 模式跳进来时，菜单退出会回到 L（见 startRepl 里的 m 分支）。
 *
 * interactive 模块缺失时只打印提示，不抛错 —— 菜单是入口，不能把 CLI 拖垮。
 */
async function enterMainMenu(source = '无参数启动') {
    const interactive = load('./interactive');
    if (!interactive) {
        console.error('❌ 菜单模块不可用（core/src/interactive.js 加载失败）');
        return false;
    }
    logger()?.impt(`进入数字选择菜单（${source}）`);
    setView('MENU', source);
    try {
        await interactive.showMainMenu(buildMenuOptions());
        return true;
    } catch (e) {
        console.error(`菜单启动失败: ${e.message}`);
        logger()?.erro(`菜单启动失败: ${e.message}`);
        return false;
    }
}

// wow L：长命令模式（原无参数 REPL 的归宿）
program
    .command('L [cmd...]')
    .description('长命令模式：不带参数进入交互式 REPL；带参数直接执行单条长命令（如 wow L server start）')
    .action(async (cmd) => {
        const parts = Array.isArray(cmd) ? cmd.filter(Boolean) : [];
        if (parts.length) {
            // 带参数：执行单条长命令后退出（不进入 REPL）
            logger()?.impt(`执行长命令: ${parts.join(' ')}`);
            try {
                program.exitOverride();
                await program.parseAsync(['node', 'cli.js', ...parts]);
            } catch (err) {
                if (err && (err.code === 'commander.helpDisplayed' || err.code === 'commander.help')) {
                    // 帮助已打印，忽略
                } else if (err && err.message) {
                    console.error(err.message);
                }
            }
            return;
        }
        // 不带参数：进入长命令 REPL
        startRepl();
    });

// wow m：数字选择菜单（V3.6.1 恢复）
//
// 为什么恢复：`wow.bat` / `wow.sh` 双击时带不了参数，走的虽是「无参数 → 菜单」分支，
// 但用户在终端里想主动进菜单时只能重敲 `wow`，且 `wow m` 在 V3.5.8 被移除后
// 反而成了「未知指令」。恢复它让「双击」与「手敲」两条路指向同一个入口。
// 别名 M 大写同样可用（Windows 终端里习惯性大写）。
program
    .command('m')
    .alias('M')
    .description('数字选择菜单（M 模式）：与双击 wow.bat / ./wow.sh 进入的是同一个界面')
    .action(async () => {
        await enterMainMenu('wow m');
    });

// ==================== config mods (V3.1 新增) ====================

const configModsCmd = configCmd.command('mods').description('模组配置管理 (config/ 目录)');

configModsCmd
    .command('list')
    .description('列出 config/ 下所有配置文件')
    .option('--format <ext>', '过滤格式 (json/toml/yaml/cfg/properties)')
    .action((options) => {
        const configEditor = load('./config_editor');
        if (!configEditor) return;
        const serverDir = utils.getServerDir();
        const files = configEditor.getConfigFiles(serverDir, options.format);

        if (files.length === 0) {
            console.log('config 目录下没有配置文件');
            return;
        }

        console.log(`配置文件 (${files.length}):`);
        for (const f of files) {
            const sizeStr = utils.formatFileSize(f.size);
            console.log(`  ${sizeStr.padStart(8)} | ${f.ext.padEnd(6)} | ${f.relPath}`);
        }
    });

configModsCmd
    .command('view <file>')
    .description('查看指定配置文件内容')
    .action((file) => {
        const configEditor = load('./config_editor');
        if (!configEditor) return;
        const serverDir = utils.getServerDir();
        const configDir = path.join(serverDir, 'config');

        // 支持相对路径或文件名查找
        let filePath = path.join(configDir, file);
        if (!fs.existsSync(filePath)) {
            // 模糊匹配
            const files = configEditor.getConfigFiles(serverDir);
            const match = files.find(f => f.relPath === file || f.name === file || f.relPath.includes(file));
            if (match) {
                filePath = match.fullPath;
            } else {
                console.error(`❌ 文件不存在: ${file}`);
                return;
            }
        }

        const result = configEditor.readConfig(filePath);
        if (!result.success) {
            console.error(`❌ 读取失败: ${result.error}`);
            return;
        }

        const relPath = path.relative(configDir, filePath);
        console.log(`\n${'═'.repeat(60)}`);
        console.log(`文件: ${relPath} (${result.ext})`);
        if (result.warning) console.log(`⚠ ${result.warning}`);
        console.log('═'.repeat(60));
        if (typeof result.data === 'object') {
            console.log(JSON.stringify(result.data, null, 2));
        } else {
            console.log(result.data);
        }
    });

configModsCmd
    .command('get <file> <key>')
    .description('读取配置文件中的嵌套键值（点号分隔，如 general.enable）')
    .action((file, key) => {
        const configEditor = load('./config_editor');
        if (!configEditor) return;
        const serverDir = utils.getServerDir();
        const configDir = path.join(serverDir, 'config');
        let filePath = path.join(configDir, file);
        if (!fs.existsSync(filePath)) {
            const files = configEditor.getConfigFiles(serverDir);
            const match = files.find(f => f.relPath === file || f.name === file || f.relPath.includes(file));
            if (match) filePath = match.fullPath;
            else {
                console.error(`❌ 文件不存在: ${file}`);
                return;
            }
        }

        const result = configEditor.getConfigValue(filePath, key);
        if (result.success) {
            console.log(`${key} = ${JSON.stringify(result.value)}`);
        } else {
            console.error(`❌ ${result.error}`);
        }
    });

configModsCmd
    .command('set <file> <key> <value>')
    .description('设置配置文件中的嵌套键值（自动备份）')
    .action((file, key, value) => {
        const configEditor = load('./config_editor');
        if (!configEditor) return;
        const serverDir = utils.getServerDir();
        const configDir = path.join(serverDir, 'config');
        let filePath = path.join(configDir, file);
        if (!fs.existsSync(filePath)) {
            const files = configEditor.getConfigFiles(serverDir);
            const match = files.find(f => f.relPath === file || f.name === file || f.relPath.includes(file));
            if (match) filePath = match.fullPath;
            else {
                console.error(`❌ 文件不存在: ${file}`);
                return;
            }
        }

        const result = configEditor.setConfigValue(filePath, key, value);
        if (result.success) {
            console.log(`✅ ${key} = ${value}`);
            if (result.backupPath) console.log(`   备份: ${result.backupPath}`);
        } else {
            console.error(`❌ ${result.error}`);
        }
    });

// ==================== config server 增强 (V3.1) ====================

configCmd
    .command('server-list')
    .description('分类列出所有 server.properties 属性')
    .action(() => {
        const ServerProperties = config.ServerProperties;
        const props = new ServerProperties(utils.getServerDir());
        props.listAll();
    });

configCmd
    .command('server-quick')
    .description('server.properties 快速设置向导')
    .action(async () => {
        const ServerProperties = config.ServerProperties;
        const props = new ServerProperties(utils.getServerDir());
        // V3.6.2：REPL 里传入它的 readline，避免 quickSet 自建造成 stdin 双消费者
        await props.quickSet(null, borrowRl());
    });

configCmd
    .command('server-reset [key]')
    .description('重置 server.properties 属性为默认值（省略 key = 全部重置）')
    .action((key) => {
        const ServerProperties = config.ServerProperties;
        const props = new ServerProperties(utils.getServerDir());
        // V3.6.4（P2-16）：空输入（未给 key）→ 执行全部重置
        if (!key || !String(key).trim()) {
            const keys = Object.keys(ServerProperties.DEFAULTS);
            for (const k of keys) props.reset(k);
            console.log(`✅ 已将全部 ${keys.length} 项服务端属性重置为默认值`);
            return;
        }
        const result = props.reset(String(key).trim());
        console.log(`✅ ${result.key} 已重置为 ${result.value}`);
    });

// ==================== 解析执行 ====================

// V3.5.0：事件日志 —— 全局记录每条指令的「发起」与「完成/失败」
// preAction：进入任意子命令动作前，记录用户执行的指令（只记最外层一次）
// postAction：动作正常完成后，记录指令执行成功
let _wowCmdStartLogged = false;
let _wowCmdResolved = false;
let _wowCmdLine = '';
program.hook('preAction', (thisCmd, actionCmd) => {
    if (!_wowCmdStartLogged) {
        _wowCmdLine = process.argv.slice(2).join(' ').trim() || '(无参数)';
        logger()?.impt(`用户执行指令: wow ${_wowCmdLine}`);
        _wowCmdStartLogged = true;
        _wowCmdResolved = false;
    }
});
program.hook('postAction', () => {
    if (!_wowCmdResolved) {
        logger()?.info(`指令执行完成: wow ${_wowCmdLine}`);
        _wowCmdResolved = true;
    }
});

// V3.5.8：长命令 REPL 移至 `wow L`（无参数运行已改为进入数字选择菜单）。
// 逐行读取完整指令，用户无需输入 wow 前缀（如 server start），exit / quit 退出。
// 注意：函数声明提升，上方 L 命令的 action 可直接调用。
async function startRepl(options = {}) {
    const readline = require('readline');
    // P0（L 模式日志隔离）：从 M 菜单进入 L 模式时，MC 实时日志只写文件/缓冲，
    // 绝不自动 tail 到当前指令终端——否则用户刚进长命令就被日志刷屏、指令被打断。
    // 顶层 `wow L` / `wow web start` 直入不受影响（保留既有自动跟随行为）。
    const autoFollowAllowed = options.fromMenu !== true;
    // 执行令流转矩阵：`wow L` / `wow web start` 都进入 :wow 长命令视图
    setView('WOW', options.webMode ? 'web start' : 'wow L');
    // V3.6.1：输入 m 时置 true，close 回调据此走「回菜单」而不是「退出」
    let toMenu = false;
    // rl.close() 之后仍可能有已排队的 'line' 事件被派发（管道输入尤其明显）。
    // 用一个标志挡住它们，否则关闭后的残留输入会被当成 REPL 指令执行。
    let closed = false;
    // stdins：全项目唯一的 stdin 入口。REPL 长期持有它的租约，
    // 期间任何想提问的代码都会排队，而不是再造一个 readline 抢字节。
    const stdinSession = require('./stdin_session');
    // P0（提示符路由）：首次提示符合当前视图决定——从 :mc 切进来时必须是
    // [MC 控制台]>，绝不能残留 wow> 。之后由 view_state 订阅实时同步。
    const mcmod = load('./mc_console');
    const MC_PROMPT = (mcmod && mcmod.MC_PROMPT) || '[MC 控制台]> ';
    const WOW_PROMPT = (mcmod && mcmod.WOW_PROMPT) || 'wow> ';
    const initPrompt = currentView() === 'mc' ? MC_PROMPT : WOW_PROMPT;
    const lease = await stdinSession.claim('repl', {
        terminal: Boolean(process.stdin.isTTY),
        prompt: initPrompt
    });
    const rl = lease.rl;
    // 视图切换时同步提示符：wow / menu → wow> ；mc → [MC 控制台]>。
    // 订阅随 REPL 生命周期存在，close 时退订（见 close 回调）。
    const vsMod = load('./view_state');
    const unsubscribePrompt = (vsMod && typeof vsMod.onChange === 'function')
        ? vsMod.onChange((next) => {
            try {
                if (rl.closed) return;
                rl.setPrompt(next === vsMod.VIEW.MC ? MC_PROMPT : WOW_PROMPT);
            } catch (e) { /* 忽略 */ }
        })
        : () => {};
    // V3.6.2：交互式命令执行期间置 true —— REPL 丢弃这期间收到的 line，
    // 避免把用户在命令提问处输入的内容当成 wow 指令执行。
    let suspended = false;
    replSession = {
        rl,
        lease,
        suspended: false,
        suspend() { suspended = true; this.suspended = true; },
        // 只清标记，不打提示符（供命令自己收尾用，提示符由 line handler 负责）
        unsuspend() {
            suspended = false;
            this.suspended = false;
        },
        resume() {
            this.unsuspend();
            try { rl.prompt(); } catch (e) { /* 已关闭 */ }
        }
    };
    if (options.webMode) {
        console.log('Wow~ 长命令模式已就绪（面板仍在后台运行，输入指令无需 wow 前缀；exit / quit 退出）');
    } else {
        console.log('Wow~ 已进入交互模式（输入指令，无需 wow 前缀；exit / quit 退出）');
    }
    logger()?.impt(options.webMode ? '进入长命令模式（Web 面板运行中）' : '进入交互式 REPL 模式');

    // V3.6.2：Web 端的 [WebCLI] / [System] 回显要打到这个终端上。
    // 如果直接 console.log，会把用户正在输入的那一行顶乱，所以先清行再打印，然后重绘提示符。
    const printLine = (line) => {
        // 菜单正占着画面时不打印：跟踪定时器每 500ms 一批，会从菜单底下顶出来。
        // 数据没丢——它本来就在 wow-stdout 日志里，退出菜单后照样能看。
        try { if (load('./tui').isScreenActive()) return; } catch (e) { /* 忽略 */ }
        try {
            readline.clearLine(process.stdout, 0);
            readline.cursorTo(process.stdout, 0);
            process.stdout.write(line + '\n');
            rl.prompt(true);
        } catch (e) {
            console.log(line);
        }
    };
    if (options.webMode) {
        try {
            const webService = load('./web_service');
            if (webService && typeof webService.setEchoSink === 'function') {
                webService.setEchoSink(printLine);
            }
        } catch (e) { /* 回显接管失败则退回 console.log */ }
    }

    // ── V3.6.2：Web 面板启动服务器 → 终端同步进入日志跟踪 ──
    //
    // 面板的 server start 走 /api/exec → **子进程**，MC 的输出只落
    // logs/wow-stdout.log，本进程拿不到 stdout 流。但 ServerManager 的
    // 控制台中继会每 250ms 刷新心跳文件——用它的「死 → 活」跳变判断
    // 「服务器刚被面板（或其它进程）启动」，然后增量 tail 日志打到终端。
    // 在 REPL 里直接敲 server start 不走这条路：那种情况由开服控制台
    // 接管 stdin（server.js 交互分支），比单纯的日志回显功能更全。
    // P0（多实例监听泄漏绞杀）：所有视图级定时器统一登记到 timer_registry，
    // 退出 / 被强制接管时一键全清，杜绝旧回调继续 tail 日志或刷心跳。
    // 三档 scope 各自独立：stopFollow 只清 follow（detect 仍需监控 Web 再启服），
    // 而 REPL 真正退出时 clearAllReplTimers 一次全清。
    const timerReg = load('./timer_registry');
    const SCOPE_FOLLOW = 'repl.follow';
    const SCOPE_DETECT = 'repl.detect';
    const SCOPE_BOOT = 'repl.boot';
    const allReplScopes = [SCOPE_FOLLOW, SCOPE_DETECT, SCOPE_BOOT];
    let followTimer = null;      // 日志 tail 定时器
    let detectTimer = null;      // 心跳跳变检测定时器
    let bootTimer = null;        // 进入 REPL 时的 2s 兜底检测（P0：必须可撤销）
    let following = false;
    let followOffset = 0;
    let wasRelayAlive = null;    // null = 尚未采样
    let ownServerOp = false;     // 本终端自己敲的 server start/restart → 开服控制台接管，不跟踪

    /** 退出 REPL：无条件清掉本 REPL 建立的每一个定时器（双保险：注册表 + 本地句柄） */
    const clearAllReplTimers = () => {
        if (timerReg) allReplScopes.forEach(s => timerReg.clearScope(s));
        if (followTimer) { clearInterval(followTimer); followTimer = null; }
        if (detectTimer) { clearInterval(detectTimer); detectTimer = null; }
        if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
        following = false;
    };

    const stopFollow = (reason, opts = {}) => {
        if (timerReg) timerReg.clearScope(SCOPE_FOLLOW);
        if (followTimer) { clearInterval(followTimer); followTimer = null; }
        // 服务器退出：把 REPL 从 :mc 切回 :wow。提示符由 view_state 的 onChange
        // 订阅（见下方 vsMod.onChange）自动恢复为 WOW_PROMPT，printLine 里的
        // rl.prompt(true) 据此重绘——故必须先 setView 再 printLine，顺序不可颠倒。
        // 三重守卫：following=本次跟踪建立的 MC 视图；!ownServerOp=本终端自己开服
        // 的控制台不归本逻辑管；currentView()==='mc'=用户已手动切走时不强行拽回。
        const wasFollowing = following;
        if (following && !ownServerOp && currentView() === 'mc') {
            setView('WOW', 'follow:server-exit');
        }
        // P0（死亡瞬退）：确证死亡时先清屏再重绘 :wow，杜绝「进程死了界面还在等日志」。
        // clearScreen 走 TUI 兼容实现；清屏后 printLine 重绘提示符与最后一行提示。
        if (wasFollowing && opts.serverDead) {
            try {
                const inter = load('./interactive');
                if (inter && typeof inter.clearScreen === 'function') inter.clearScreen();
                else process.stdout.write('\x1Bc');
            } catch (e) {
                try { process.stdout.write('\x1Bc'); } catch (e2) { /* 忽略 */ }
            }
        }
        if (wasFollowing && reason) printLine(reason);
        following = false;
    };

    const startFollow = (notice, force = false) => {
        if (following) return;
        // 从 M→L：服务端日志默认只落文件/缓冲，不回显到指令终端（P0 日志隔离）。
        // force=true 表示代码已明确把视图切到 :mc（用户要看 MC 日志），此时必须跟随；
        // 否则 web 面板启动服务器后会出现「进入了 MC 控制台却没有任何日志」。
        if (!autoFollowAllowed && !force) return;
        const ServerManager = load('./server');
        if (!ServerManager) return;
        let logFile;
        let noPersist = false;
        let sm = null;
        try {
            sm = new ServerManager();
            // log.disabled=true：wow 不再写 wow-stdout.log，改跟 MC 自己写的
            // latest.log（允许保留）；保留 stdoutLogFile 这个 token 供回归断言。
            noPersist = config.getConfig('log.disabled', false) === true;
            logFile = noPersist ? sm.logFile : sm.stdoutLogFile;
        } catch (e) { return; }
        following = true;
        // 日志每次启动都以 flags:'w' 重写，从头读。
        // latest.log 是累积文件，只从当前末尾往后跟，避免把历史刷一屏。
        followOffset = 0;
        if (noPersist) {
            try { followOffset = fs.statSync(logFile).size; } catch (e) { followOffset = 0; }
        }
        printLine(notice);
        printLine('   💡 继续输入 wow 指令不受影响；服务器停止后自动退出跟踪。');
        // ── P0（:mc 静默化 + 跨平台死亡瞬退）：三态探活 + 确证即退 ──
        // 探活统一走 process_alive.isProcessAlive（Windows tasklist / POSIX kill(pid,0)）：
        //   true=确证存活 / false=确证死亡 / null=不确定（超时/异常，绝不判死）。
        // alive_probe 的 tracker 保留连续确认机制作通用底座，但这里把 deathThreshold
        // 设为 1 —— 因为底层已是三态，唯一会累计死亡的就是「确证死亡 false」，
        // 超时返回 null 根本不会计数。故 threshold=1 = 确证即瞬退，且不会被误踢。
        // Web /api/status 复核仍保留：PID 说死但面板说在跑 → 以面板为准。
        const aliveProbe = load('./alive_probe');
        const liveness = aliveProbe && typeof aliveProbe.createLivenessTracker === 'function'
            ? aliveProbe.createLivenessTracker(sm, { deathThreshold: 1 })
            : (() => {
                // 降级兜底：无探测器时用三态原语，确证死亡才退，不确定保守存活
                const pa = load('./process_alive');
                return {
                    tick() {
                        let dead = false;
                        try {
                            const pid = sm && typeof sm._readPid === 'function' ? sm._readPid() : null;
                            dead = pa ? pa.isProcessDead(pid) : false;
                        } catch (e) { dead = false; }
                        return { certainDead: dead };
                    }
                };
            })();
        const LIVENESS_EVERY = 6;             // 每 6 tick（约 3s）探测一次；确证死亡即瞬退
        let livenessTick = 0;
        followTimer = setInterval(() => {
            if (++livenessTick % LIVENESS_EVERY === 0) {
                // 三态探活确证死亡（deathThreshold=1）→ 立刻中断跟随、清屏重绘 :wow
                if (liveness.tick().certainDead) {
                    stopFollow('⏹ 服务器已停止（或崩溃），已返回主视图。', { serverDead: true });
                    return;
                }
            }
            let st;
            try { st = fs.statSync(logFile); } catch (e) { return; }
            if (st.size < followOffset) followOffset = 0;  // 日志被重写（重启）
            if (st.size <= followOffset) {
                // P0（静默化）：日志静默但进程存活 → 保持静默，光标停在提示符前。
                // 「没有消息就是好消息」，绝不打印任何「进程存活中」提示刷屏。
                return;
            }
            let fd;
            try {
                fd = fs.openSync(logFile, 'r');
                const len = st.size - followOffset;
                const buf = Buffer.alloc(len);
                fs.readSync(fd, buf, 0, len, followOffset);
                const text = buf.toString('utf8');
                const lastNl = text.lastIndexOf('\n');
                if (lastNl === -1) return;  // 整段都是半行，等下一轮
                // 只推进到最后一个完整换行，半行留给下一轮拼
                followOffset += lastNl + 1;
                for (const ln of text.slice(0, lastNl).split('\n')) {
                    if (ln.trim()) printLine(ln.replace(/\r$/, ''));
                }
            } catch (e) {
                // 读不动就算了，下一轮再试
            } finally {
                try { if (fd !== undefined) fs.closeSync(fd); } catch (e) { /* 忽略 */ }
            }
        }, 500);
        if (timerReg) timerReg.track(SCOPE_FOLLOW, followTimer);
        if (followTimer.unref) followTimer.unref();
    };

    detectTimer = setInterval(() => {
        const ServerManager = load('./server');
        if (!ServerManager) { clearInterval(detectTimer); detectTimer = null; return; }
        const alive = ServerManager.isConsoleRelayAlive();
        // 本终端自己敲的 start/restart 已由开服控制台接管；服务器停了要把标记放开
        if (ownServerOp && !alive) ownServerOp = false;
        if (wasRelayAlive === false && alive && !following && !ownServerOp) {
            // 执行令流转矩阵：:m 视图里 Web 触发启服**不切换视图**，
            // 只刷新顶部状态栏（由 interactive 的菜单侧定时器负责重绘）。
            // :wow 视图才自动切 :mc（startFollow 内部 setView）。
            const vs = (() => { try { return require('./view_state'); } catch (e) { return null; } })();
            if (vs && currentView() === vs.VIEW.MENU) {
                printLine('🟢 服务器已由 Web 面板启动（:m 视图保持不变，状态栏已更新）');
            } else {
                // :wow 视图：自动切至 :mc 实时日志（执行令流转矩阵 2）
                setView('MC', 'web:started:from-wow');
                // 既然已把视图切到 :mc（提示符已变成 [MC 控制台]>），就必须强制开始跟随，
                // 否则 M→L 场景（autoFollowAllowed=false）会出现「进了 MC 控制台却没有日志」。
                // force 只放行「已经切到 :mc」这一明确意图，不等于放开 M→L 的整体日志隔离
                // （M 视图不切页、setTimeout 初始兜底仍走 autoFollowAllowed 判定）。
                startFollow('📋 检测到服务器已由 Web 面板启动，自动切至 :mc 实时日志：', true);
            }
        }
        wasRelayAlive = alive;
    }, 1500);
    if (timerReg) timerReg.track(SCOPE_DETECT, detectTimer);
    if (detectTimer.unref) detectTimer.unref();
    // 进入 REPL 时服务器就已在跑（面板先启动、后来才敲 wow L）：直接跟进。
    // P0：这个 2s 兜底定时器过去没保存 id，REPL 退出后仍会触发 startFollow，
    // 与新视图的定时器并存 → 日志双写 / 心跳复读。现在纳入注册表并可被撤销。
    bootTimer = setTimeout(() => {
        if (closed) return;
        const ServerManager = load('./server');
        if (ServerManager && ServerManager.isConsoleRelayAlive() && !following && !ownServerOp) {
            startFollow('📋 服务器正在运行（由 Web 面板或其它进程启动），进入日志跟踪（实时回显 MC 输出）：');
        }
    }, 2000);
    if (timerReg) timerReg.track(SCOPE_BOOT, bootTimer);
    if (bootTimer.unref) bootTimer.unref();

    rl.prompt();
    rl.on('line', async (line) => {
        if (closed) return;
        // 交互式命令正在用同一个 readline 提问：这一行属于命令，不是 wow 指令
        if (suspended) return;
        const input = line.trim();
        if (!input) { rl.prompt(); return; }

        // ===== P0（输入路由）：currentView === 'mc' 时彻底绕开 commander =====
        // 此分支下任何输入（seed / op Steve / say hi / list …）一律原样转发给
        // MC 控制台，绝不做 wow 命名空间识别、known 校验或 parseAsync——那正是
        // 「:mc 指令发不出去、被报未知指令」的根因。只有视图切换/退出/辅助指令
        // 才在这里拦截，其余全部直通。
        if (currentView() === 'mc') {
            const route = (mcmod && mcmod.routeMcViewInput)
                ? mcmod.routeMcViewInput(input)
                : { action: 'mc', command: input };
            if (route.action === 'noop') { rl.prompt(); return; }
            if (route.action === 'exit') {
                // :mc 视图里 exit = 回 :wow 长命令（服务继续运行），不是退出 REPL
                setView('WOW', 'mc:line:exit');
                rl.setPrompt(WOW_PROMPT);
                console.log('↩ 已离开 :mc 视图（服务端仍在运行，输入 :mc 可随时回来）。');
                rl.prompt();
                return;
            }
            if (route.action === 'switch') {
                if (route.view === 'wow') {
                    setView('WOW', 'mc:line:wow');
                    rl.setPrompt(WOW_PROMPT);
                    rl.prompt();
                    return;
                }
                if (route.view === 'menu') {
                    toMenu = true;
                    setView('MENU', 'mc:line:m');
                    closed = true;
                    rl.close();
                    return;
                }
                if (route.view === 'web') {
                    console.log('🌐 Web 面板视图（终端仍停在 :mc，服务端继续运行）。');
                    rl.prompt();
                    return;
                }
                // ':mc' 等「保持当前视图」：什么都不做，保持 MC 提示符
                rl.prompt();
                return;
            }
            if (route.action === 'meta') {
                if (route.command === ':help' || route.command === ':h' || route.command === ':?') {
                    console.log('🎮 :mc 控制台：直接输入 Mojang 指令下发；exit/:wow 离开；:mc 保持；:m 菜单。');
                }
                rl.prompt();
                return;
            }
            // action === 'mc'：原样下发，绝不解析
            let ok = false;
            try {
                const SM = load('./server');
                if (SM && typeof SM.enqueueConsoleCommand === 'function') {
                    ok = SM.enqueueConsoleCommand(route.command);
                }
            } catch (e) { ok = false; }
            if (!ok) console.log('⚠️ 指令下发失败：控制台中继未就绪（请用 wow server start 启动服务器）');
            rl.prompt();
            return;
        }
        // ===== /P0 输入路由 =====

        if (input === 'exit' || input === 'quit') { closed = true; rl.close(); return; }
        // V3.6.1：L → M 回跳。先关掉 REPL 释放 stdin，避免菜单与 REPL
        // 同时挂在同一个 process.stdin 上（那会把按键读两遍）。
        if (input === 'm' || input === 'M') {
            toMenu = true;
            setView('MENU', 'repl:m');
            closed = true;
            rl.close();
            return;
        }
        const args = input.split(/\s+/);
        // 顶层命令预校验：未知命令直接给出干净提示，避免 commander 默认报错文案
        // help / -h / --help 为 commander 内置，不在 program.commands 列表中，需单独放行
        const isHelp = args[0] === 'help' || args.includes('-h') || args.includes('--help');
        const known = isHelp || program.commands.some(c =>
            c.name() === args[0] ||
            (typeof c.alias === 'function' && c.alias() && c.alias() === args[0]) ||
            (typeof c.aliases === 'function' && c.aliases().includes(args[0]))
        );
        if (!known) {
            console.error(`❌ 未知指令: ${input}（输入 help 查看可用指令）`);
            rl.prompt();
            return;
        }
        // V3.6.2：本终端自己启动/重启服务器时，开服控制台会接管 stdin
        // （server.js 交互分支），日志跟踪不能再插进来刷屏。
        if (args[0] === 'server' && (args[1] === 'start' || args[1] === 'restart')) {
            ownServerOp = true;
        }
        // 重置指令日志标记，使每次交互指令都能被事件日志系统记录
        _wowCmdStartLogged = false;
        _wowCmdResolved = false;
        _wowCmdLine = '';
        // 同步 process.argv，保证 preAction/postAction 钩子记录到真实指令
        process.argv = ['node', 'cli.js', ...args];
        // V3.6.2：交互式指令（clone-client / scheme create / sync login）会向用户提问。
        // 关键是它们必须复用 REPL 的 readline（见 makeReplIO），而不是另建一个——
        // 两个 readline 同时挂在 stdin 上时，终端回显会重复、方案名会被 REPL
        // 当成指令执行（「❌ 未知指令: asdf」）。这里只负责暂停 REPL 对 line 的处理，
        // 命令结束后恢复提示符。
        //
        // V3.7.4：除了硬编码名单，命令也可以调用 `requestExclusiveInput()`
        // 主动声明「接下来我要独占输入」。名单式判断漏一个就复现 bug
        // （`install party` 就是这样漏掉的），自声明不会漏。
        const interactiveCmd = /^(?:scheme\s+(?:clone-client|create)\b|sync\s+login\b|install\s+party\b)/.test(input);
        if (interactiveCmd) suspended = true;
        exclusiveInputRequested = false;
        try {
            program.exitOverride();
            await program.parseAsync(['node', 'cli.js', ...args]);
        } catch (err) {
            if (err && (err.code === 'commander.helpDisplayed' || err.code === 'commander.help')) {
                // 帮助已打印，忽略
            } else if (err && err.message) {
                console.error(err.message);
            }
        } finally {
            if (interactiveCmd && !closed) {
                suspended = false;
                if (replSession) replSession.suspended = false;
            }
        }
        if (!closed) rl.prompt();
    });
    rl.on('SIGINT', () => { closed = true; rl.close(); });
    rl.on('close', async () => {
        // ── P0（多实例监听泄漏绞杀）：无条件最先清理 ──
        // 无论本次 close 是「被 server.console 强制接管」「m 回菜单」「exit 退出」
        // 哪一路径，只要 REPL 的 stdin 关闭，它建立的 follow/detect/boot 定时器
        // 就必须全部撤销。旧代码把清理放在函数末尾，导致 lease.released 分支
        // 直接 return 时三个定时器全部泄漏 → 开服控制台接管后旧回调继续 tail
        // 日志、连刷「暂无新日志」，与新的 stdout 回显叠加成双写。
        clearAllReplTimers();
        closed = true;
        // 退订视图→提示符同步（P0），避免残留订阅在 REPL 关闭后改别处提示符
        try { unsubscribePrompt(); } catch (e) { /* 忽略 */ }
        // REPL 已关闭：交互式命令不能再借用这个 readline
        if (replSession && replSession.rl === rl) replSession = null;
        // 被开服控制台的 acquireSync('server.console') 强制接管时，本租约
        // 已被标记 retired：stdin 交给了控制台，而 MC 还在跑。此时绝不能
        // process.exit(0)，否则服务端立刻变孤儿。只静默让出。
        // 定时器清理已在函数最前面无条件完成，这里安全 return。
        if (lease.released) return;
        // 归还 stdin 租约：LEASE 里已经 close 了 rl，这里只负责放行排队者。
        // 必须 await——release() 内部会让出一轮事件循环，保证下一个消费者
        // 拿到 stdin 时内核缓冲里没有残留字节。
        try { await lease.release(); } catch (e) { /* 忽略 */ }
        // V3.6.1：输入 m 是「回 M 菜单」，不是退出。走这条分支时不打印「再见」、
        // 不关 Web 面板（用户还会回来），也不 process.exit。
        if (toMenu) {
            // 关键：rl.close() 的 stdin 释放是异步的。若在 close 回调里同步新建菜单的
            // readline，两个接口会短暂并存，菜单的首行输入可能被已废弃的 REPL 吃掉。
            // 让出一轮事件循环再进菜单，保证 stdin 只有一个消费者。
            await new Promise(r => setImmediate(r));
            const ok = await enterMainMenu('从 L 模式返回');
            if (!ok) {
                console.log('菜单不可用，已退出。');
                await _requestStopBeforeExit();
                process.exit(0);
            }
            return;
        }
        logger()?.info('退出交互式 REPL 模式');
        // V3.5.19：web 模式下退出 REPL 意味着用户想收工了，顺手关掉面板
        if (typeof options.onExit === 'function') {
            try { options.onExit(); } catch (e) { /* 忽略 */ }
        }
        console.log('再见~');
        await _requestStopBeforeExit();
        process.exit(0);
    });
}

/**
 * REPL / CLI 退出前的统一收尾：只在**本进程确实持有** MC 子进程时优雅停服。
 * hasOwnedChild() 保证 Web 面板或别的终端启动的服务端不会被 REPL 的 exit 误杀。
 */
async function _requestStopBeforeExit() {
    try {
        const shutdown = require('./shutdown');
        if (shutdown.hasOwnedChild()) await shutdown.requestStop('cli:exit');
    } catch (e) { /* 兜底模块不可用时不影响退出 */ }
}

// ==================== V3.5.21：加载外部扩展 ====================
//
// 位置很关键：必须在 program.parse(process.argv) 之前，而且必须放在下面
// 「无参数 → 数字菜单」的 if 分支**之前**。否则：
//   - 带参数执行时，扩展命令还没注册，commander 会报 unknown command；
//   - 无参数进菜单 / 长命令 REPL 时，REPL 里会先预校验命令是否存在
//     （见 startRepl 里的 known 判断），未注册的扩展命令直接被判为未知。
//
// 加载失败绝不阻断主程序：扩展系统的定位是「可选的扩展点」，
// 扩展坏了 wow 必须照常能用。
async function registerPlugins() {
    // 尊重配置开关：extensions.enabled_loader = false 时完全不碰 wow-extensions/
    if (config.getConfig('extensions.enabled_loader', true) !== true) return;

    // 管理 wow扩展 本身的那几条命令不需要先加载扩展。
    // 若不跳过，`wow extension list` / `extension trust` / `extension remove` 会先对
    // 尚未信任的扩展打一条「非交互环境已跳过」的告警——用户正是在执行
    // 「我要看看/我要授权」的动作，却被先告知「跳过」，非常费解
    // （尤其 plugin trust 紧接着又说「已信任」，自相矛盾）。
    const argv = process.argv.slice(2);
    let head = String(argv[0] || '').toLowerCase();
    if (head === 'wow') head = String(argv[1] || '').toLowerCase();
    if (head === 'extension' || head === 'plugin') return;
    try {
        const loader = require('./extension_loader');
        const quiet = config.getConfig('extensions.quiet', false) === true;
        const r = await loader.loadExtensions(program, { quiet });
        if (r.loaded.length) {
            logger()?.info(`已加载 ${r.loaded.length} 个 wow扩展：${r.loaded.map(p => p.name).join(', ')}`);
        }
    } catch (e) {
        // 扩展加载器本身出问题（例如 wow-extensions/ 权限异常）也要静默降级
        console.error(`⚠️ 扩展系统初始化失败（已忽略）: ${e.message}`);
    }
}

/**
 * 每次 wow 启动（任意入口）都给 web.auth_token 轮换成一串新的随机字符串。
 * - 规格：crypto.randomBytes(32).toString('hex') → 64 位十六进制，与 getJwtSecret
 *   的自动生成保持一致。
 * - 策略：无条件覆盖——即便 yaml 里已手动配过 token，每次启动也换新，
 *   使旧 token 立即失效（用户明确要求）。
 * - WOW_WEB_AUTH_TOKEN 环境变量仍是运行时最高优先级（在 getJwtSecret 内判定），
 *   那是给 CI / 集成测试显式固定密钥用的；本函数只负责 wow.yaml 里的值轮换。
 *
 * 失败根因（2026-12-15）：轮换只应发生在「用户主动启动一个 wow 进程」时。
 * 但 Web 面板的「启动服务器 / 任何 exec 指令」会通过 spawn 拉起一个全新的
 * cli.js 子进程去执行单条命令——它同样跑到这个顶层 IIFE，于是每次点击启服
 * 都轮换一次 JWT 密钥；常驻 Web 服务进程用新密钥校验，浏览器里旧 token 立即
 * 失效 → 前端 catch 到 401 跳登录页，表现为「一 server start 就要重新登录」。
 * 这与「记住我 / 7 天会话 / 启停不影响登录」直接冲突。
 *
 * 修复：内部 spawn 的子命令进程统一带 WOW_INTERNAL_SPAWN=1（见 web_service
 * execCommand / web_task / server.runWowSubcommand 三处），这里检测到就跳过轮换。
 * 只有用户真正从终端启动 wow 才轮换，保留 11-16「主动启动让旧会话失效」的原意。
 */
function rotateWebAuthTokenOnStart() {
    // Web / REPL 内部派生的单命令子进程：不得轮换共享的 JWT 密钥，
    // 否则会让当前 Web 会话里其它页面持有的 token 集体失效。
    if (process.env.WOW_INTERNAL_SPAWN === '1') return;
    try {
        config.setConfig('web.auth_token', crypto.randomBytes(32).toString('hex'));
    } catch (e) {
        // 配置写失败不能阻断启动：getJwtSecret 侧仍有「为空时自动生成」兜底
        console.error(`⚠️ 轮换 web.auth_token 失败（已忽略）: ${e.message}`);
    }
}

/**
 * 无参数启动（./wow.sh / wow.bat，即小白最常走的路）时：
 * 若 web.run_startup 为 true，则后台静默拉起 Web 面板，并把醒目的访问横幅
 * 注入 TUI —— 横幅会在每次 drawPage 清屏后、状态栏之前重绘，常驻终端最上方。
 * 任何失败都只降级、绝不阻断菜单进入。
 */
async function autoStartWebIfEnabled() {
    try {
        if (config.getConfig('web.run_startup', false) !== true) return;
        const Web = load('./web_service');
        if (!Web) return;

        let status = { running: false };
        try { status = Web.webStatus() || { running: false }; } catch (e) { status = { running: false }; }

        if (!status.running) {
            // P0 紧急修复：自动启动的 Web 横幅绝不 console.log 硬塞终端（撕裂 TUI），
            // 交给 startWeb 内部走 log_manager 路由（写日志 + 推 Web，TUI 静默）。
            const server = Web.startWeb({ bannerViaLog: true });
            if (!server) return; // startWeb 已给出人话提示（如未配 token / 端口占用）
            await new Promise((resolve) => {
                if (server.listening) return resolve();
                let done = false;
                const fin = () => { if (!done) { done = true; resolve(); } };
                server.once('listening', fin);
                setTimeout(fin, 1200); // 兜底：极端情况错过事件
            });
            try { status = Web.webStatus() || status; } catch (e) { /* 用 fallback 地址 */ }
        }

        const interactive = load('./interactive');
        if (!interactive || typeof interactive.setWebBanner !== 'function') return;
        const host = status.host || '127.0.0.1';
        const port = status.port || config.getConfig('web.port', 8080);
        const lines = interactive.webBannerLines(host, port);
        // 横幅只注入 TUI 常驻渲染层（drawPage 绘制），绝不在这里 console.log。
        interactive.setWebBanner(lines);
        // P0 紧急修复：非 TTY（兼容模式）也不再 console.log 复读横幅——
        // 避免"Web 图形化面板已启动！"框线被打印两遍。自动启动的横幅统一作为
        // 普通日志交给 log_manager 路由（TUI 静默 / 写日志文件）。
        const lm = load('./log_manager');
        if (lm) for (const l of lines) lm.core(l, { noTerminal: true });
    } catch (e) {
        // 自动拉起失败绝不能阻断菜单
    }
}

// 顶层 await 需要 ESM 或 --input-type=module，这里改成「先加载再解析」的
// 异步 IIFE，把原来的 parse / 菜单调用整体搬进 then 里。
(async () => {
    await registerPlugins();

    // 每次启动 CLI（无参数菜单 / 任意子命令 / L REPL）都先轮换 Web 登录密钥
    rotateWebAuthTokenOnStart();

    // 定时日志邮件调度器：仅用户主动启动的常驻 CLI 进程拉起，
    // Web / 任务内部派生的单命令子进程跳过，避免重复定时器与进程退出被拖住。
    if (process.env.WOW_INTERNAL_SPAWN !== '1') {
        try {
            const mailScheduler = load('./mail_scheduler');
            if (mailScheduler) mailScheduler.start();
        } catch (e) { /* 邮件调度失败绝不能阻断 CLI 启动 */ }
    }

    // V3.9.x：系统启动时对所有方案做一次旧存档自动迁移（幂等、防丢档）。
    // 只搬「根目录有 world/ 且 level-name 指向 world」的方案；失败静默降级，不影响启动。
    try {
        const WM = load('./world_manager');
        if (WM && typeof WM.migrateAllLegacyWorlds === 'function') {
            WM.migrateAllLegacyWorlds(utils.resolvePath('../scheme'));
        }
    } catch (e) { /* 存档迁移失败绝不能阻断 CLI 启动 */ }

    // V3.5.8：无参数运行（如 ./wow.sh / wow.bat）直接进入数字选择菜单。
    // 长命令 REPL 已移至 `wow L`（见上方命令定义）。
    if (process.argv.length <= 2) {
        await autoStartWebIfEnabled();
        await enterMainMenu('无参数启动');
    } else {
        // V3.6.4（P2-13）：`wow -v` 作为 `wow -V` 的 alias，输出版本号。
        // 不能把 -v 注册成 commander 的全局 version flag：commander 会在整个
        // argv 里匹配全局 -v 并提前触发 version 退出，从而遮蔽各子命令自己的
        // `-v, --mc-version`（如 `mod list -v 1.20.1`、`install -v ...`），
        // 那正是 P1-9 依赖的版本参数。故只在「顶层首个参数恰为 -v」时归一化成 -V，
        // 子命令里的 -v 一律原样保留，交由各自子命令解析。
        if (process.argv[2] === '-v') process.argv[2] = '-V';
        program.parse(process.argv);
    }
})();
