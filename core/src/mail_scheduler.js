/**
 * 定时日志摘要调度器（mail.mail_mode = periodic 时启用）
 *
 * - 单例：refresh() 会先停旧定时器再按当前配置重建，避免多实例并发发信。
 * - 定时器登记到 timer_registry 的 'mail' scope，进程退出可一键全清。
 * - timer.unref()：绝不拖住 CLI 进程退出。
 * - inFlight 闸门：上一次邮件尚未发完时不重复发。
 * - 仅负责运维日志摘要；崩溃报告由 server.js 的 exit 状态机独立触发。
 */

const config = require('./config');
const mailMode = require('./mail_mode');
const timerRegistry = require('./timer_registry');

const MAIL_SCOPE = 'mail.log_summary';
const DEFAULT_INTERVAL_MINUTES = 60;

let timerId = null;
let inFlight = false;
let lastRunAt = 0;
let lastError = null;

/** 计算定时间隔（毫秒）：配置单位分钟，<=0 时默认 60 分钟 */
function intervalMs() {
    let minutes = 0;
    try { minutes = Number(config.getConfig('mail.send_logs_interval', 0)) || 0; } catch (e) { minutes = 0; }
    if (minutes <= 0) minutes = DEFAULT_INTERVAL_MINUTES;
    return Math.max(1, minutes) * 60 * 1000;
}

/** 执行一次日志摘要发送（串行保护，失败只留痕不影响主流程） */
async function tick() {
    if (inFlight) return { skipped: true, reason: 'in_flight' };
    const mode = mailMode.resolveMailMode(config);
    if (!mailMode.shouldSendPeriodicMail(mode)) return { skipped: true, reason: 'mode_off' };
    inFlight = true;
    try {
        const Mailer = require('./mailer');
        const result = await new Mailer().sendLogSummary();
        lastRunAt = Date.now();
        lastError = result && result.success === false ? (result.error || '发送失败') : null;
        if (lastError) {
            try { require('./log').logger.warn(`定时日志摘要发送失败：${lastError}`); } catch (e) { /* 降级 */ }
        }
        return { skipped: false, result };
    } catch (e) {
        lastError = e.message;
        try { require('./log').logger.warn(`定时日志摘要发送异常（已忽略）: ${e.message}`); } catch (_) { /* 降级 */ }
        return { skipped: false, error: e.message };
    } finally {
        inFlight = false;
    }
}

/** 停止定时器 */
function stop() {
    if (timerId !== null) {
        try { clearInterval(timerId); } catch (e) { /* 忽略 */ }
        timerId = null;
    }
    timerRegistry.clearScope(MAIL_SCOPE);
    return true;
}

/** 按当前配置刷新定时器：仅 periodic 模式启动，其余模式停止 */
function refresh() {
    stop();
    const mode = mailMode.resolveMailMode(config);
    if (!mailMode.shouldSendPeriodicMail(mode)) return false;
    const ms = intervalMs();
    timerId = setInterval(() => { tick().catch(() => {}); }, ms);
    timerRegistry.track(MAIL_SCOPE, timerId);
    if (typeof timerId.unref === 'function') timerId.unref();
    return true;
}

/** 启动（幂等，等价于 refresh） */
function start() {
    return refresh();
}

function isRunning() {
    return timerId !== null;
}

function status() {
    return {
        running: isRunning(),
        mode: mailMode.resolveMailMode(config),
        intervalMinutes: Math.round(intervalMs() / 60000),
        lastRunAt,
        lastError,
        inFlight
    };
}

module.exports = { MAIL_SCOPE, DEFAULT_INTERVAL_MINUTES, start, stop, refresh, tick, isRunning, status, intervalMs };
