/**
 * 仪表盘指标半秒刷新回归（CPU / 内存 0.5s 获取一次）
 *   1. 指标从 5 秒状态刷新中拆出，走独立 updateMetrics()；
 *   2. metricsPollTimer = setInterval(updateMetrics, 500)（半秒）；
 *   3. 状态仍 5 秒：statusPollTimer = setInterval(updateDashboard, 5000)；
 *   4. 请求防堆积：metricsInFlight 在途锁；
 *   5. beforeunload 清理新定时器；
 *   6. updateDashboard 不再内联请求 /api/metrics（避免重复）；
 *   7. 后端 Windows 差分采样注释同步为 0.5s；Linux /proc 实时读不受影响；
 *   8. web/ 与 themes/default/ 双副本逐字节一致；内联 JS 语法正确。
 *
 * 运行：cd core && node test/metrics_poll_500ms.test.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..', '..');
const WEB = path.join(ROOT, 'web', 'dashboard.html');
const THEME = path.join(ROOT, 'themes', 'default', 'dashboard.html');
const WS = path.join(__dirname, '..', 'src', 'web_service.js');

let passed = 0, failed = 0;
function check(title, fn) {
    try { fn(); console.log(`  ✅ ${title}`); passed++; }
    catch (e) { console.log(`  ❌ ${title}\n     ${e.message}`); failed++; }
}

const html = fs.readFileSync(WEB, 'utf8');

console.log('\n— 1. 独立 updateMetrics() —');
check('定义 async updateMetrics()', () => {
    assert.ok(/async function updateMetrics\(\)/.test(html), '未定义 updateMetrics');
});
check('updateMetrics 请求 /api/metrics 并更新 CPU/内存', () => {
    const m = html.match(/async function updateMetrics\(\)[\s\S]{0,1500}?\n            \}/);
    assert.ok(m, '未找到 updateMetrics 函数体');
    assert.ok(/apiGet\('\/api\/metrics'\)/.test(m[0]), '未请求 /api/metrics');
    assert.ok(/statCpu\.textContent = m\.cpu/.test(m[0]), '未更新 CPU');
    assert.ok(/statMem\.textContent = m\.memory/.test(m[0]), '未更新内存');
});
check('在途锁 metricsInFlight 防止请求堆积', () => {
    const m = html.match(/async function updateMetrics\(\)[\s\S]{0,1500}?\n            \}/);
    assert.ok(/if \(metricsInFlight\) return/.test(m[0]), '缺少在途锁判断');
    assert.ok(/metricsInFlight = true/.test(m[0]) && /metricsInFlight = false/.test(m[0]), '在途锁未正确置位/复位');
});

console.log('\n— 2. 定时器频率 —');
check('指标定时器 500ms', () => {
    assert.ok(/metricsPollTimer = setInterval\(updateMetrics, 500\)/.test(html),
        '指标定时器非 500ms');
});
check('状态定时器仍 5000ms', () => {
    assert.ok(/statusPollTimer = setInterval\(updateDashboard, 5000\)/.test(html),
        '状态定时器非 5000ms');
});
check('两者分离：不再是单个 updateDashboard 5 秒包办指标', () => {
    assert.ok(!/setInterval\(updateDashboard, 500\)/.test(html), '状态被误改为 500ms');
});
check('init 首次立即刷新指标', () => {
    const m = html.match(/async function init\(\)[\s\S]{0,700}?metricsPollTimer/);
    assert.ok(m && /await updateMetrics\(\)/.test(m[0]), 'init 未首刷指标');
});
check('beforeunload 清理 metricsPollTimer', () => {
    assert.ok(/clearInterval\(metricsPollTimer\)/.test(html), '未清理指标定时器');
});

console.log('\n— 3. 职责拆分 —');
check('updateDashboard 不再内联请求 /api/metrics', () => {
    const m = html.match(/async function updateDashboard\(\)[\s\S]{0,1200}?\n            \}/);
    assert.ok(m, '未找到 updateDashboard');
    assert.ok(!/apiGet\('\/api\/metrics'\)/.test(m[0]), 'updateDashboard 仍内联请求指标');
});

console.log('\n— 4. 后端采样 —');
const ws = fs.readFileSync(WS, 'utf8');
check('Windows CPU 差分采样注释同步为 0.5s', () => {
    assert.ok(/仪表盘指标 0\.5s 轮询一次/.test(ws), '后端注释未同步 0.5s');
});
check('/api/metrics 每次请求实时采样（无长缓存节流）', () => {
    const m = ws.match(/app\.get\('\/api\/metrics'[\s\S]{0,1400}?\n    \}\);/);
    assert.ok(m, '未找到 /api/metrics 路由');
    assert.ok(/readProcessMetrics\(pid\)/.test(m[0]), '未实时调用 readProcessMetrics');
    assert.ok(!/CACHE_TTL|metricsCache|setTimeout\(.*res\.json/.test(m[0]), '指标被缓存节流，无法半秒刷新');
});

console.log('\n— 5. 双副本一致 + 语法 —');
check('web/ 与 themes/default/ 逐字节一致', () => {
    const a = fs.readFileSync(WEB);
    const b = fs.readFileSync(THEME);
    assert.strictEqual(Buffer.compare(a, b), 0, '两份 dashboard.html 不一致');
});
check('内联 JS 语法正确', () => {
    const re = /<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/gi;
    let m, n = 0;
    while ((m = re.exec(html))) {
        if (!m[1].trim()) continue;
        n++;
        new Function(m[1]);
    }
    assert.ok(n > 0, '未找到内联脚本');
});

console.log(`\n结果：通过 ${passed}，失败 ${failed}`);
process.exit(failed === 0 ? 0 : 1);
