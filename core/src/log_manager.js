/**
 * log_manager.js —— 全局日志路由器（P0「中央集权」· 借鉴 stdin_session 单例经验）
 * ============================================================================
 *
 * ## 为什么需要
 *
 * 重构前，终端日志散落在各模块里各自 `console.log`：WebSocket 连接/断开、
 * WebCLI 执行、systemEcho、心跳……谁想打印就打印。结果在 TUI（:m 菜单）或
 * :mc 日志视图下，Web 事件会从菜单底下顶出来，把画面冲乱（见 input_routing_p0）。
 * 每修一处就要在调用点补一遍 `if (tuiOwnsTerminal()) return;`，漏一处就复发。
 *
 * 本模块把「一条日志最终去哪」收敛到唯一出口 `emit(source, text, opts)`：
 *
 *   1. **写文件**：始终写 wow 事件日志（除非 opts.noFile），文本带 `[source]` 标签；
 *   2. **推 Web**：始终广播给 Web 客户端（除非 opts.noWeb），供面板实时展示；
 *   3. **打终端**：经过闸门 `shouldEchoToTerminal(source)`——TUI 占屏 / 系统静默 /
 *      非 :wow 视图时，噪音源（ws / cli / system）一律拦截，终端保持纯净。
 *
 * 「静默 ≠ 丢数据」：被拦截的日志仍然写进文件、仍然推给 Web，只是不污染终端。
 *
 * ## 单一事实源
 *
 * 全进程只有这一份实例（Node require 缓存保证单例）。调用方不得绕过本模块
 * 直接 `console.log` Web 事件；需要输出时一律 `logManager.<source>(text)`。
 *
 * ## 依赖方向（防循环）
 *
 * 本模块**不 require web_service**。Web 广播器与终端 echo 出口都由 web_service
 * 在初始化时注入（setWebBroadcaster / setEchoSink）。tui 与 view_state 采用惰性
 * require，避免模块加载期把整条依赖链拉起来。
 */
'use strict';

/** 日志来源标签（冻结，避免拼写漂移） */
const SOURCE = Object.freeze({
    WS: 'ws',           // WebSocket 连接 / 断开 / 心跳
    CLI: 'cli',         // WebCLI：Web 操作代理执行的 CLI 指令
    SYSTEM: 'system',   // 文件操作等系统级动作回显
    MC: 'mc',           // Minecraft 服务端日志 / 控制台
    CORE: 'core'        // wow 本体关键运行信息（启动、错误等）
});

/**
 * 噪音源：这些是「Web 事件」，在 TUI / 静默 / 非 :wow 视图下必须拦截终端输出。
 * MC 与 CORE 是用户主动要看到的内容，不在此集合，始终放行。
 */
const NOISY_SOURCES = new Set([SOURCE.WS, SOURCE.CLI, SOURCE.SYSTEM]);

// ────────────────────────── 可变状态（单例） ──────────────────────────

let silentMode = false;                     // 系统静默模式总开关
let webBroadcaster = null;                  // (text, kind) => void，由 web_service 注入
let echoSink = defaultEchoSink;             // (text) => void，终端输出出口

function defaultEchoSink(line) {
    try { console.log(line); } catch (e) { /* 终端不可写时静默 */ }
}

// ────────────────────────── 闸门判定 ──────────────────────────

/** 当前是否被 TUI（:m 菜单）占住终端 */
function isTuiActive() {
    try { return require('./tui').isScreenActive() === true; } catch (e) { return false; }
}

/**
 * P0 紧急修复：TUI 帧渲染保护锁是否生效。
 * true = 正处于 beginFrame()~endFrame() 渲染窗口，或整个 TUI 会话占屏。
 * 此时任何终端写入都会挤进光标归位后的覆盖区、留下残字，必须一律挂起/丢弃。
 */
function isFrameRendering() {
    try { return require('./tui').isFrameRendering() === true; } catch (e) { return false; }
}

/**
 * 该 source 是否允许打到终端。
 *
 * - 系统静默模式 / TUI 帧渲染中（frameActive）/ TUI 占屏：一律拦截。
 *   帧渲染锁确保异步日志不会在 \x1B[H 归位后的覆盖窗口里硬挤进一行，撕裂画面；
 * - 非噪音源（mc / core）：其余情况放行；
 * - 噪音源（ws / cli / system）：仅在 :wow 视图放行，:mc / shell 等一律拦截。
 *
 * 被拦截 ≠ 丢数据：emit 仍会写文件 + 推 Web，只是这一刻不往终端写。
 */
function shouldEchoToTerminal(source) {
    if (silentMode) return false;
    // P0 帧锁：渲染中的同步窗口一律不写终端（含 frameActive 与整个 TUI 会话）
    if (isFrameRendering()) return false;
    if (!NOISY_SOURCES.has(source)) return true;
    try { return require('./view_state').is(require('./view_state').VIEW.WOW); }
    catch (e) { return false; }
}

// ────────────────────────── 核心路由 ──────────────────────────

/**
 * 统一日志出口：写文件 + 推 Web + 按闸门打终端。
 *
 * @param {string} source  SOURCE 之一
 * @param {string} text    人类可读正文（Web / 终端看到的内容）
 * @param {object} [opts]
 * @param {string} [opts.level='info']  文件级别：info/impt/warn/erro
 * @param {string} [opts.webKind]      推给 Web 的 kind（默认取 source）
 * @param {boolean} [opts.noFile]      不写文件
 * @param {boolean} [opts.noWeb]       不推 Web
 * @param {boolean} [opts.noTerminal]  不打终端
 * @returns {{ source:string, text:string, echoed:boolean }} 路由结果（便于测试/诊断）
 */
function emit(source, text, opts = {}) {
    const src = typeof source === 'string' && source ? source : SOURCE.CORE;
    const body = String(text == null ? '' : text);
    const level = typeof opts.level === 'string' ? opts.level : 'info';
    const webKind = typeof opts.webKind === 'string' ? opts.webKind : src;

    // 1) 写文件：始终带 [source] 标签，多进程并发追加保持单行原子
    if (!opts.noFile) {
        try {
            const logger = require('./log').logger;
            const tagged = `[${src}] ${body}`;
            if (typeof logger[level] === 'function') logger[level](tagged);
            else logger.info(tagged);
        } catch (e) { /* 文件失败不影响主流程 */ }
    }

    // 2) 推 Web：始终推，面板是日志的第二个去处（静默不等于丢数据）
    if (!opts.noWeb && webBroadcaster) {
        try { webBroadcaster(body, webKind); } catch (e) { /* 单个客户端异常不影响 */ }
    }

    // 3) 打终端：唯一闸门
    const echoed = !opts.noTerminal && shouldEchoToTerminal(src);
    if (echoed) {
        try { echoSink(body); } catch (e) { /* 忽略 */ }
    }

    return { source: src, text: body, echoed };
}

// ────────────────────────── 便捷方法 ──────────────────────────

/** WebSocket 连接 / 断开 / 心跳（噪音源，级别 info，Web kind=system） */
function ws(text, opts = {}) {
    return emit(SOURCE.WS, text, Object.assign({ level: 'info', webKind: 'system' }, opts));
}

/** WebCLI：代理执行的 CLI 指令（噪音源，级别 impt，Web kind=webcli） */
function cli(text, opts = {}) {
    return emit(SOURCE.CLI, text, Object.assign({ level: 'impt', webKind: 'webcli' }, opts));
}

/** 系统级动作回显（噪音源，级别 info，Web kind=system） */
function system(text, opts = {}) {
    return emit(SOURCE.SYSTEM, text, Object.assign({ level: 'info', webKind: 'system' }, opts));
}

/** MC 服务端日志（非噪音源，始终允许打到终端） */
function mc(text, opts = {}) {
    return emit(SOURCE.MC, text, Object.assign({ level: 'info', webKind: 'mc' }, opts));
}

/** wow 本体关键运行信息（非噪音源，始终放行） */
function core(text, opts = {}) {
    return emit(SOURCE.CORE, text, Object.assign({ level: 'impt', webKind: 'system' }, opts));
}

// ────────────────────────── 控制接口 ──────────────────────────

/** 开 / 关系统静默模式（静默时所有 source 都不打终端，但仍写文件 + 推 Web） */
function setSilent(on) { silentMode = Boolean(on); }
function isSilent() { return silentMode; }

/** 注入 Web 广播器 (text, kind) => void（web_service 初始化时调用一次） */
function setWebBroadcaster(fn) {
    webBroadcaster = typeof fn === 'function' ? fn : null;
}

/** 注入终端 echo 出口（web_service 的 setEchoSink 会同步到这里） */
function setEchoSink(fn) {
    echoSink = typeof fn === 'function' ? fn : defaultEchoSink;
}

/** 恢复默认终端出口 */
function resetEchoSink() { echoSink = defaultEchoSink; }

/** 测试用：一次性复位全部可变状态 */
function _reset() {
    silentMode = false;
    webBroadcaster = null;
    echoSink = defaultEchoSink;
}

module.exports = {
    SOURCE,
    NOISY_SOURCES,
    emit,
    ws,
    cli,
    system,
    mc,
    core,
    shouldEchoToTerminal,
    isTuiActive,
    isFrameRendering,
    setSilent,
    isSilent,
    setWebBroadcaster,
    setEchoSink,
    resetEchoSink,
    _reset
};
