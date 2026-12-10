/**
 * 系统网络流量采集（跨平台，进程内差分采样）
 * ----------------------------------------------------------------
 * 仪表盘「🌐 网络流量」卡片的数据源。原实现前端把 stat-net 硬编码成 '—'
 * （注释写「暂无采集源」），Linux / Windows / macOS 都拿不到流量。
 *
 * 设计原则：
 *   1. 只采系统级网卡累计字节（停止/运行面板所在机器都有效），两次采样
 *      求差 ÷ 时间得到 B/s。服务器进程级流量在三个平台上都没有稳定、
 *      无依赖的取法，且面板语义本就是「整机流量」，故明确标注整机。
 *   2. 数据源按平台分流，全部优先零依赖：
 *        Linux  : /proc/net/dev（跳过 lo）
 *        Windows: powershell Get-NetAdapterStatistics（跳过回环适配器）
 *        macOS  : netstat -ibn（跳过 lo0）
 *      任何异常一律 fail-closed 返回 null，由 /api/metrics 降级为占位，
 *      绝不让仪表盘 500 或读到伪造数字。
 *   3. 采样间隔过短（< 300ms）时沿用上次速率，避免前端并发刷新导致抖动。
 *   4. 所有解析逻辑都是纯函数，便于在无对应系统的环境里单测三平台分支。
 */

const fs = require('fs');
const { execFileSync } = require('child_process');

const MIN_INTERVAL_MS = 300;

// 进程内采样缓存：{ last: {rx,tx,at}, rate: {rxBps,txBps} }
const _store = { last: null, rate: { rxBps: 0, txBps: 0 } };

// ── 纯解析函数 ────────────────────────────────────────────────

/** 解析 Linux /proc/net/dev；rx=所有非 lo 网卡的接收字节和 */
function parseProcNetDev(text) {
    const s = String(text || '');
    let rx = 0, tx = 0, seen = false;
    for (const line of s.split(/\r?\n/)) {
        const idx = line.indexOf(':');
        if (idx < 0) continue;
        const iface = line.slice(0, idx).trim();
        if (!iface || iface === 'lo') continue;
        const cols = line.slice(idx + 1).trim().split(/\s+/);
        const r = Number(cols[0]);
        const t = Number(cols[8]);
        if (!Number.isFinite(r) || !Number.isFinite(t)) continue;
        rx += r; tx += t; seen = true;
    }
    return seen ? { rx, tx } : null;
}

/** 解析 Windows `Get-NetAdapterStatistics | ... | Format-List` 输出 */
function parseWindowsStats(text) {
    const s = String(text || '');
    let rx = 0, tx = 0, seen = false;
    // Format-List 各网卡块之间以空行分隔
    for (const block of s.split(/\r?\n\s*\r?\n/)) {
        const nameM = block.match(/^\s*Name\s*:\s*(.+?)\s*$/im);
        const name = nameM ? nameM[1] : '';
        if (/loopback|回环|isatap|teredo/i.test(name)) continue;
        const rm = block.match(/^\s*ReceivedBytes\s*:\s*(\d+)\s*$/im);
        const tm = block.match(/^\s*SentBytes\s*:\s*(\d+)\s*$/im);
        if (!rm || !tm) continue;
        rx += parseInt(rm[1], 10) || 0;
        tx += parseInt(tm[1], 10) || 0;
        seen = true;
    }
    return seen ? { rx, tx } : null;
}

/** 解析 macOS `netstat -ibn` 输出；按表头定位 Ibytes / Obytes 列 */
function parseNetstatIb(text) {
    const lines = String(text || '').split(/\r?\n/).filter(l => l.trim());
    if (lines.length < 2) return null;
    const header = lines[0].trim().split(/\s+/);
    const iIdx = header.indexOf('Ibytes');
    const oIdx = header.indexOf('Obytes');
    if (iIdx < 0 || oIdx < 0) return null;
    let rx = 0, tx = 0, seen = false;
    for (const line of lines.slice(1)) {
        const cols = line.trim().split(/\s+/);
        const iface = cols[0];
        if (!iface || iface === 'lo0') continue;
        const r = Number(cols[iIdx]);
        const t = Number(cols[oIdx]);
        if (!Number.isFinite(r) || !Number.isFinite(t)) continue;
        rx += r; tx += t; seen = true;
    }
    return seen ? { rx, tx } : null;
}

/** 由两次累计快照算速率（B/s）；纯函数，可单测 */
function computeRate(prev, curr, dtMs) {
    if (!prev || !curr || !Number.isFinite(dtMs) || dtMs <= 0) {
        return { rxBps: 0, txBps: 0 };
    }
    return {
        rxBps: Math.max(0, (curr.rx - prev.rx) * 1000 / dtMs),
        txBps: Math.max(0, (curr.tx - prev.tx) * 1000 / dtMs)
    };
}

/** 把 B/s 格式化成人类可读串 */
function formatRate(bps) {
    const v = Math.max(0, Number(bps) || 0);
    if (v >= 1024 ** 3) return (v / 1024 ** 3).toFixed(2) + ' GB/s';
    if (v >= 1024 ** 2) return (v / 1024 ** 2).toFixed(1) + ' MB/s';
    if (v >= 1024) return (v / 1024).toFixed(1) + ' KB/s';
    return Math.round(v) + ' B/s';
}

// ── 平台读取（零依赖，异常返回 null） ─────────────────────────

/**
 * 读取一次系统累计收发字节。
 * @param {string} platform 可注入，便于测试
 * @returns {{rx:number, tx:number, source:string}|null}
 */
function readCounters(platform = process.platform) {
    try {
        if (platform === 'linux' || platform === 'android') {
            const parsed = parseProcNetDev(fs.readFileSync('/proc/net/dev', 'utf8'));
            return parsed ? { ...parsed, source: 'proc' } : null;
        }
        if (platform === 'win32') {
            const out = execFileSync('powershell.exe', [
                '-NoProfile', '-NonInteractive', '-Command',
                'Get-NetAdapterStatistics | Select-Object Name,ReceivedBytes,SentBytes | Format-List'
            ], { timeout: 3000, windowsHide: true, encoding: 'utf8' });
            const parsed = parseWindowsStats(out);
            return parsed ? { ...parsed, source: 'powershell' } : null;
        }
        if (platform === 'darwin') {
            const out = execFileSync('netstat', ['-ibn'], {
                timeout: 3000, windowsHide: true, encoding: 'utf8'
            });
            const parsed = parseNetstatIb(out);
            return parsed ? { ...parsed, source: 'netstat' } : null;
        }
        return null;
    } catch (e) {
        return null;
    }
}

// ── 对外主入口 ────────────────────────────────────────────────

/**
 * 采样一次网络流量（带差分缓存）。
 * @param {object} options
 *   - reader: 自定义读取器，返回 {rx,tx,source}|null（测试注入）
 *   - now:    自定义时钟（测试注入）
 *   - store:  自定义缓存对象 {last, rate}（测试隔离）
 * @returns {{rx:number, tx:number, rxBps:number, txBps:number, source:string}|null}
 */
function sampleNetworkIO(options = {}) {
    const reader = typeof options.reader === 'function' ? options.reader : readCounters;
    const nowFn = typeof options.now === 'function' ? options.now : Date.now;
    const store = options.store || _store;
    const now = nowFn();

    // 间隔过短：沿用上次结果，避免速率抖动
    if (store.last && now - store.last.at < MIN_INTERVAL_MS) {
        return {
            rx: store.last.rx, tx: store.last.tx,
            rxBps: store.rate.rxBps, txBps: store.rate.txBps,
            source: store.last.source
        };
    }

    const cur = reader();
    if (!cur || !Number.isFinite(cur.rx) || !Number.isFinite(cur.tx)) return null;

    const rate = computeRate(store.last, cur, store.last ? now - store.last.at : 0);
    store.last = { rx: cur.rx, tx: cur.tx, at: now, source: cur.source };
    store.rate = rate;
    return { rx: cur.rx, tx: cur.tx, rxBps: rate.rxBps, txBps: rate.txBps, source: cur.source };
}

/** 给 /api/metrics 用的格式化结果：{ netIn, netOut }，失败返回 null */
function formatNetworkIO(sample) {
    if (!sample) return null;
    return {
        netIn: formatRate(sample.rxBps),
        netOut: formatRate(sample.txBps)
    };
}

module.exports = {
    parseProcNetDev,
    parseWindowsStats,
    parseNetstatIb,
    computeRate,
    formatRate,
    readCounters,
    sampleNetworkIO,
    formatNetworkIO
};
