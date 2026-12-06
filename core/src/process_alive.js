#!/usr/bin/env node
/**
 * 跨平台进程探活（:mc 视图静默化与跨平台死亡瞬退 · P0）
 * ----------------------------------------------------------------
 * 背景：
 *   历史 :mc 视图依赖「日志静默 + 连续 N 次 isRunning()」判停。Windows 下
 *   tasklist 超时被 catch 成 false（「不确定」被误当「确证死亡」），且日志
 *   安静时还疯狂刷「⏳ 暂无新日志，进程存活中」污染视线。进程瞬间死亡时又
 *   因探测链过长 / PID 残留而迟迟不退，出现「进程死了界面还在等日志」的假死。
 *
 * 本模块提供唯一可信的底层探活原语 isProcessAlive(pid)，返回三态：
 *   true  —— 确证存活（OS 明确报告进程存在）
 *   false —— 确证死亡（OS 明确报告 PID 不存在，如 ESRCH / tasklist「无任务」）
 *   null  —— 不确定（探测超时 / 权限之外的异常 / PID 无效）：**绝不可当死亡**
 *
 * 铁律（与 alive_probe 的保守策略一脉相承）：
 *   1. 只有 false（确证死亡）才允许触发 :mc 瞬退；null 一律保守视为存活。
 *   2. 禁止用 tail -f / fs.watch / 日志静默 作为进程存活依据。
 *   3. Windows 用 tasklist /FI "PID eq <pid>"；Linux/macOS 用 process.kill(pid,0)
 *      （辅以 /proc/<pid> 交叉确认，规避信号竞态）。
 *
 * 运行：node -e "...require('./src/process_alive').isProcessAlive(pid)"
 */
const { execSync } = require('child_process');
const fs = require('fs');
const os = require('os');

/** tasklist 命令超时（毫秒）。超时 → 返回 null（不确定），绝不判死亡。 */
const TASKLIST_TIMEOUT_MS = 2000;

/**
 * Windows 探活：tasklist /FI "PID eq <pid>"
 *   - 输出含该 PID → true（存活）
 *   - 输出明确「没有运行的任务 / No tasks are running」且不含 PID → false（确证死亡）
 *   - 命令超时 / 异常 / 输出无法判定 → null（不确定）
 * @param {number} pid
 * @returns {boolean|null}
 */
function isProcessAliveWindows(pid) {
    try {
        const out = execSync(`tasklist /FI "PID eq ${pid}" /NH`, {
            timeout: TASKLIST_TIMEOUT_MS,
            encoding: 'utf8',
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'ignore']
        }) || '';
        // 输出里出现该 PID 数字（独立 token）即视为存活
        if (new RegExp(`\\b${pid}\\b`).test(out)) return true;
        // 明确「无匹配任务」提示 → 确证死亡
        if (/没有运行的任务|没有任务|No tasks are running|INFO:\s*No tasks/i.test(out)) return false;
        // 输出为空或格式异常 → 不确定（不误判）
        return null;
    } catch (e) {
        // 超时 / tasklist 不可用 → 不确定，绝不判死亡
        return null;
    }
}

/**
 * Linux / macOS 探活：process.kill(pid, 0) 发 0 信号（不发真实信号，只探测存在性）
 *   - 无异常 → true（存活）
 *   - ESRCH（No such process）→ false（确证死亡；Linux 再用 /proc 交叉确认规避竞态）
 *   - EPERM（Operation not permitted）→ true（进程存在但无权限，视为存活）
 *   - 其他异常 → null（不确定）
 * @param {number} pid
 * @returns {boolean|null}
 */
function isProcessAlivePosix(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        const code = e && e.code;
        if (code === 'ESRCH') {
            // 竞态兜底：Linux 下 /proc/<pid> 仍在 → 视为存活
            if (os.platform() === 'linux') {
                try { if (fs.existsSync(`/proc/${pid}`)) return true; } catch (_) { /* 忽略 */ }
            }
            return false; // 确证死亡
        }
        if (code === 'EPERM') return true; // 存在但无权限
        return null; // 不确定
    }
}

/**
 * 跨平台进程探活（三态）。
 * @param {number|string} pid 进程号；无效值返回 null（不确定）
 * @returns {boolean|null} true=确证存活 / false=确证死亡 / null=不确定
 */
function isProcessAlive(pid) {
    const n = Number(pid);
    if (!Number.isInteger(n) || n <= 0) return null;
    if (os.platform() === 'win32') return isProcessAliveWindows(n);
    return isProcessAlivePosix(n);
}

/**
 * 便捷断言：是否「确证死亡」。只有 isProcessAlive 明确返回 false 才为 true。
 * @param {number|string} pid
 * @returns {boolean}
 */
function isProcessDead(pid) {
    return isProcessAlive(pid) === false;
}

module.exports = {
    isProcessAlive,
    isProcessDead,
    isProcessAliveWindows,
    isProcessAlivePosix,
    TASKLIST_TIMEOUT_MS
};
