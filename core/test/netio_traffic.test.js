#!/usr/bin/env node
/**
 * 仪表盘网络流量采集回归（跨平台）
 * ----------------------------------------------------------------
 * Bug：dashboard.html 把 stat-net 硬编码成 '—'，注释「暂无采集源」，
 *      Linux / Windows / macOS 仪表盘网络流量卡片永远是占位。
 *
 * 本测试锁定：
 *   1. netio.js 三平台解析纯函数：Linux /proc/net/dev、Windows
 *      Get-NetAdapterStatistics、macOS netstat -ibn，均跳过回环网卡；
 *   2. computeRate 差分算 B/s，计数器回绕/负增量钳制为 0；
 *   3. formatRate 按 B/KB/MB/GB 分档；
 *   4. sampleNetworkIO 首次 0 速率、第二次出真实速率、短间隔沿用缓存；
 *   5. /api/metrics 接线 netIn/netOut，异常时降级为占位；
 *   6. dashboard.html 用后端字段替换硬编码 '—'，双副本一致。
 *
 * 运行：cd core && node test/netio_traffic.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src');
const WEB = path.join(__dirname, '..', '..', 'web');
const THEMES = path.join(__dirname, '..', '..', 'themes', 'default');
const NetIO = require(path.join(SRC, 'netio'));
const wsSrc = fs.readFileSync(path.join(SRC, 'web_service.js'), 'utf8');
const dash = fs.readFileSync(path.join(WEB, 'dashboard.html'), 'utf8');

let pass = 0, fail = 0;
function check(name, fn) {
    try { fn(); pass++; console.log(`  ✅ ${name}`); }
    catch (e) { fail++; console.log(`  ❌ ${name}\n     ${e.message}`); }
}

console.log('\n🌐 仪表盘网络流量采集（跨平台）\n');

check('Linux /proc/net/dev 解析：跳过 lo，rx 取第 0 列、tx 取第 8 列', () => {
    const text = [
        'Inter-|   Receive                                                |  Transmit',
        ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
        '    lo: 999999 10 0 0 0 0 0 0 888888 10 0 0 0 0 0 0',
        '  eth0: 123456 100 0 0 0 0 0 0 654321 90 0 0 0 0 0 0',
        '  eth1: 1000 5 0 0 0 0 0 0 2000 4 0 0 0 0 0 0'
    ].join('\n');
    const r = NetIO.parseProcNetDev(text);
    assert.strictEqual(r.rx, 124456);
    assert.strictEqual(r.tx, 656321);
});

check('Linux 解析无有效网卡返回 null', () => {
    assert.strictEqual(NetIO.parseProcNetDev('    lo: 1 1 0 0 0 0 0 0 2 1 0 0 0 0 0 0\n'), null);
    assert.strictEqual(NetIO.parseProcNetDev(''), null);
});

check('Windows Format-List 解析：跳过 loopback，累加各网卡收发', () => {
    const text = [
        'Name          : Ethernet',
        'ReceivedBytes : 100000',
        'SentBytes     : 200000',
        '',
        'Name          : Loopback Pseudo-Interface 1',
        'ReceivedBytes : 999999',
        'SentBytes     : 888888',
        '',
        'Name          : Wi-Fi',
        'ReceivedBytes : 50000',
        'SentBytes     : 30000',
        ''
    ].join('\r\n');
    const r = NetIO.parseWindowsStats(text);
    assert.strictEqual(r.rx, 150000);
    assert.strictEqual(r.tx, 230000);
});

check('macOS netstat -ibn 解析：按表头定位 Ibytes/Obytes，跳过 lo0', () => {
    const text = [
        'Name  Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll',
        'lo0   16384 <Link#1>    127.0.0.1          12345     0    9999999    100     0    8888888     0',
        'en0   1500  <Link#4>    aa:bb:cc:dd:ee:ff   1234     0     123456     90     0     654321     0'
    ].join('\n');
    const r = NetIO.parseNetstatIb(text);
    assert.strictEqual(r.rx, 123456);
    assert.strictEqual(r.tx, 654321);
});

check('computeRate：正常差分 / 负增量钳 0 / 非法 dt 返回 0', () => {
    const r = NetIO.computeRate({ rx: 1000, tx: 500 }, { rx: 6000, tx: 2500 }, 5000);
    assert.strictEqual(r.rxBps, 1000);
    assert.strictEqual(r.txBps, 400);
    const neg = NetIO.computeRate({ rx: 1000, tx: 500 }, { rx: 900, tx: 400 }, 5000);
    assert.strictEqual(neg.rxBps, 0);
    assert.strictEqual(neg.txBps, 0);
    assert.deepStrictEqual(NetIO.computeRate(null, { rx: 1, tx: 1 }, 100), { rxBps: 0, txBps: 0 });
    assert.deepStrictEqual(NetIO.computeRate({ rx: 1, tx: 1 }, { rx: 2, tx: 2 }, 0), { rxBps: 0, txBps: 0 });
});

check('formatRate：B / KB / MB / GB 分档', () => {
    assert.strictEqual(NetIO.formatRate(0), '0 B/s');
    assert.strictEqual(NetIO.formatRate(512), '512 B/s');
    assert.strictEqual(NetIO.formatRate(1536), '1.5 KB/s');
    assert.strictEqual(NetIO.formatRate(2 * 1024 * 1024), '2.0 MB/s');
    assert.strictEqual(NetIO.formatRate(1024 ** 3), '1.00 GB/s');
    assert.strictEqual(NetIO.formatRate(-5), '0 B/s');
});

check('sampleNetworkIO：首次速率 0，第二次算出真实速率', () => {
    const store = { last: null, rate: { rxBps: 0, txBps: 0 } };
    let t = 100000;
    const r1 = NetIO.sampleNetworkIO({
        store, now: () => t,
        reader: () => ({ rx: 1000, tx: 500, source: 'test' })
    });
    assert.strictEqual(r1.rxBps, 0);
    assert.strictEqual(r1.txBps, 0);
    t += 5000;
    const r2 = NetIO.sampleNetworkIO({
        store, now: () => t,
        reader: () => ({ rx: 6000, tx: 2500, source: 'test' })
    });
    assert.strictEqual(r2.rxBps, 1000);
    assert.strictEqual(r2.txBps, 400);
});

check('sampleNetworkIO：短间隔（<300ms）沿用上次速率，不抖动', () => {
    const store = { last: null, rate: { rxBps: 0, txBps: 0 } };
    let t = 100000;
    NetIO.sampleNetworkIO({ store, now: () => t, reader: () => ({ rx: 1000, tx: 500, source: 'test' }) });
    t += 5000;
    NetIO.sampleNetworkIO({ store, now: () => t, reader: () => ({ rx: 6000, tx: 2500, source: 'test' }) });
    // 100ms 后再采，且读数暴涨：应沿用上次速率而非算出天文数字
    const r3 = NetIO.sampleNetworkIO({
        store, now: () => t + 100,
        reader: () => ({ rx: 9999999, tx: 9999999, source: 'test' })
    });
    assert.strictEqual(r3.rxBps, 1000);
    assert.strictEqual(r3.txBps, 400);
});

check('sampleNetworkIO：读取失败返回 null（fail-closed）', () => {
    const store = { last: null, rate: { rxBps: 0, txBps: 0 } };
    assert.strictEqual(NetIO.sampleNetworkIO({ store, reader: () => null }), null);
});

check('formatNetworkIO：把采样格式化成 netIn/netOut', () => {
    const f = NetIO.formatNetworkIO({ rxBps: 1024 * 1024, txBps: 2048 });
    assert.strictEqual(f.netIn, '1.0 MB/s');
    assert.strictEqual(f.netOut, '2.0 KB/s');
    assert.strictEqual(NetIO.formatNetworkIO(null), null);
});

check('/api/metrics 已引入 NetIO 并返回 netIn/netOut', () => {
    assert.ok(/require\('\.\/netio'\)/.test(wsSrc), '未引入 netio 模块');
    assert.ok(/NetIO\.sampleNetworkIO\(\)/.test(wsSrc), '未调用采样入口');
    assert.ok(/netIn, netOut/.test(wsSrc), '/api/metrics 未返回 netIn/netOut');
    assert.ok(/netIn = '—', netOut = '—'/.test(wsSrc), '缺异常降级占位');
});

check('dashboard.html 用后端字段渲染网络流量，不再硬编码占位', () => {
    assert.ok(/m\.netIn/.test(dash) && /m\.netOut/.test(dash), '未用后端 netIn/netOut');
    assert.ok(/整机 · 入 \/ 出/.test(dash), '未标注整机口径');
    assert.ok(!/网络流量暂无采集源/.test(dash), '仍残留旧占位注释');
});

check('dashboard.html 双副本逐字节一致', () => {
    const t = fs.readFileSync(path.join(THEMES, 'dashboard.html'), 'utf8');
    assert.strictEqual(t, dash, 'themes/default 副本不一致');
});

console.log(`\n📊 结果: ${pass} 通过, ${fail} 失败\n`);
if (fail) process.exit(1);
