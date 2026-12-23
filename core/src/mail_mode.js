/**
 * 邮件工作模式（mail.mail_mode）—— 纯逻辑模块，无外部依赖
 *
 * 三个状态（与用户约定的中文语义一致）：
 *   - off      「关闭」：不主动发崩溃报告，也不发定时日志摘要
 *   - crash    「仅崩溃发送」：仅在服务器运行期真正崩溃时发崩溃报告
 *   - periodic 「定时日志」：按 mail.send_logs_interval 定时发日志摘要，同时崩溃时也发报告
 *
 * 边界说明：
 *   1. 本模式只管「运维外发邮件」（崩溃报告 / 定时日志）。
 *      Web 面板登录验证码邮件属于鉴权基础设施，不受 mail_mode 影响，
 *      否则把模式设为「关闭」会导致邮箱验证码登录不可用。
 *   2. 兼容旧配置：当 mail.mail_mode 未配置（老 wow.yaml）时，按历史键推断：
 *        send_logs_interval > 0 → periodic
 *        send_on_crash === true → crash
 *        否则 → off
 *      一旦显式配置了 mail.mail_mode，即以它为准，不再看旧键。
 *   3. 中文别名：允许在 wow.yaml 里直接写「定时日志 / 仅崩溃发送 / 关闭」，
 *      同时兼容英文规范值，方便手写配置不踩坑。
 */

const MODE = Object.freeze({
    OFF: 'off',
    CRASH: 'crash',
    PERIODIC: 'periodic'
});

const LABELS = Object.freeze({
    [MODE.OFF]: '关闭',
    [MODE.CRASH]: '仅崩溃发送',
    [MODE.PERIODIC]: '定时日志'
});

const ALIASES = Object.freeze({
    'off': MODE.OFF,
    'none': MODE.OFF,
    'disabled': MODE.OFF,
    'close': MODE.OFF,
    '关闭': MODE.OFF,

    'crash': MODE.CRASH,
    'crash_only': MODE.CRASH,
    'crash-only': MODE.CRASH,
    'only_crash': MODE.CRASH,
    '仅崩溃发送': MODE.CRASH,

    'periodic': MODE.PERIODIC,
    'log': MODE.PERIODIC,
    'logs': MODE.PERIODIC,
    'schedule': MODE.PERIODIC,
    'timed_log': MODE.PERIODIC,
    '定时日志': MODE.PERIODIC
});

const VALID_MODES = Object.freeze(Object.values(MODE));

/** 把任意写法归一化为规范模式；无法识别时返回 null（让 schema 拒绝，不静默猜） */
function normalizeMailMode(raw) {
    if (raw === null || raw === undefined) return null;
    const s = String(raw).trim().toLowerCase();
    if (!s) return null;
    return ALIASES[s] || null;
}

/**
 * 从 config 对象解析最终生效的模式。
 * @param {object} config 提供 getConfig(key, fallback) 的配置对象
 * @returns {'off'|'crash'|'periodic'} 规范模式；无法识别的显式值按 off 安全降级
 */
function resolveMailMode(config) {
    if (!config || typeof config.getConfig !== 'function') return MODE.OFF;
    let raw = null;
    try { raw = config.getConfig('mail.mail_mode', null); } catch (e) { raw = null; }
    const explicit = normalizeMailMode(raw);
    if (explicit) return explicit;
    // 显式配置了但无法识别 → 安全降级为关闭，不按旧键放行
    if (raw !== null && raw !== undefined && String(raw).trim() !== '') return MODE.OFF;

    // 旧配置兼容推断
    let interval = 0;
    let sendOnCrash = false;
    try { interval = Number(config.getConfig('mail.send_logs_interval', 0)) || 0; } catch (e) { interval = 0; }
    try { sendOnCrash = config.getConfig('mail.send_on_crash', true) === true; } catch (e) { sendOnCrash = false; }
    if (interval > 0) return MODE.PERIODIC;
    if (sendOnCrash) return MODE.CRASH;
    return MODE.OFF;
}

/** 是否允许发送崩溃报告（crash 与 periodic 均允许） */
function shouldSendCrashMail(mode) {
    const m = normalizeMailMode(mode) || MODE.OFF;
    return m === MODE.CRASH || m === MODE.PERIODIC;
}

/** 是否允许发送定时日志摘要（仅 periodic） */
function shouldSendPeriodicMail(mode) {
    return normalizeMailMode(mode) === MODE.PERIODIC;
}

module.exports = {
    MODE,
    LABELS,
    VALID_MODES,
    normalizeMailMode,
    resolveMailMode,
    shouldSendCrashMail,
    shouldSendPeriodicMail
};
