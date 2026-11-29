#!/usr/bin/env node
/**
 * Windows 仪表盘指标 0% 回归（V3.9.x）
 * ----------------------------------------------------------------
 * Bug：readProcessMetrics() 只读 /proc/<pid>/stat，Windows 下该文件不存在 →
 *      return null → /api/metrics 回退到 cpu:'0%' memory:'0 MB' uptime:'0s'，
 *      Windows 11/10 仪表盘三张卡片永远是 0。
 *
 * 本测试锁定：
 *   1. readProcessMetrics 在 win32 分支改走 readWindowsProcessMetrics（不再裸读 /proc）；
 *   2. Windows 分支用 PowerShell Get-Process 取 CPU 累计秒 / WorkingSet64 / StartTime；
 *   3. CPU 占用率按双采样(dCpu/dWall/核心数)算，不是恒定 0；
 *   4. 内存来自 WorkingSet64，运行时长来自 StartTime；
 *   5. 任何异常回退到 null（面板降级为 0 占位，不报错）；
 *   6. 用 vm 抽出 readWindowsProcessMetrics 真实执行：模拟一次 PowerShell 输出，
 *      验证首次采样(0%) + 第二次采样(产出正确占用率/内存/时长)。
 *
 * 运行：cd core && node test/windows_metrics.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const wsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'web_service.js'), 'utf8');

let passed = 0, failed = 0;
function check(name, fn) {
    try { fn(); passed++; console.log(`  ✅ ${name}`); }
    catch (e) { failed++; console.log(`  ❌ ${name}\n     ${e.stack || e.message}`); }
}

console.log('\n— Windows 仪表盘指标 0% 回归 —');

check('readProcessMetrics 在 win32 分支转调 readWindowsProcessMetrics', () => {
    const m = wsSrc.match(/function readProcessMetrics\(pid\) \{[\s\S]{0,320}?if \(process\.platform === 'win32'\) \{[\s\S]{0,120}?return readWindowsProcessMetrics\(pid\);/);
    assert.ok(m, 'readProcessMetrics 未在 win32 分支转调 Windows 实现');
});

check('Windows 实现用 PowerShell Get-Process 取三项指标', () => {
    const fn = wsSrc.match(/function readWindowsProcessMetrics\(pid\) \{[\s\S]{0,3000}?\n\}/);
    assert.ok(fn, '未找到 readWindowsProcessMetrics 实现');
    const body = fn[0];
    assert.ok(/Get-Process/.test(body), '未用 Get-Process');
    assert.ok(/\.CPU/.test(body), '未读 CPU 累计秒');
    assert.ok(/WorkingSet64/.test(body), '未读 WorkingSet64 内存');
    assert.ok(/StartTime/.test(body), '未读 StartTime 运行时长');
    assert.ok(/powershell\.exe/.test(body), '未调用 powershell.exe');
});

check('CPU 占用率按双采样计算（dCpu/dWall/核心数），非恒定 0', () => {
    const fn = wsSrc.match(/function readWindowsProcessMetrics\(pid\) \{[\s\S]{0,3000}?\n\}/);
    const body = fn[0];
    assert.ok(/_winCpuSamples/.test(body), '缺双采样缓存');
    assert.ok(/dCpu \/= prev\.cpuSec|dCpu = cpuSec - prev\.cpuSec/.test(body), '未算 CPU 秒差');
    assert.ok(/dWall/.test(body), '未算墙钟时间差');
    assert.ok(/os\.cpus\(\)/.test(body), '未按核心数归一');
});

check('异常一律 return null（面板降级不报错）', () => {
    const fn = wsSrc.match(/function readWindowsProcessMetrics\(pid\) \{[\s\S]{0,3000}?\n\}/);
    assert.ok(/catch \(e\) \{[\s\S]{0,120}?return null;/.test(fn[0]), '异常未回退到 null');
});

check('/api/metrics 在无指标时回退到 0 占位（保留降级语义）', () => {
    const m = wsSrc.match(/let cpu = '0%';[\s\S]{0,220}?let players = 0;/);
    assert.ok(m, 'metrics 默认值占位缺失');
});

// ── 用 vm 抽出真实函数执行，验证双采样数值 ──
check('真实执行：首次采样=0%，第二次采样产出正确 CPU/内存/时长', () => {
    // 从源码里抠出 _winCpuSamples 声明 + readWindowsProcessMetrics + formatDuration
    const sampleDecl = wsSrc.match(/const _winCpuSamples = new Map\(\);[^\n]*/)[0];
    const metricsFn = wsSrc.match(/function readWindowsProcessMetrics\(pid\) \{[\s\S]*?\n\}/)[0];
    const fmtFn = wsSrc.match(/function formatDuration\(seconds\) \{[\s\S]*?\n\}/)[0];

    let fakeOut = '';
    const sandbox = {
        require: (mod) => {
            if (mod === 'child_process') {
                return {
                    execFileSync: () => fakeOut
                };
            }
            return require(mod);
        },
        os: { cpus: () => new Array(8).fill({}) },
        Date, Math, Map, Number, String, parseInt, parseFloat, isNaN, isFinite,
        console
    };
    vm.createContext(sandbox);
    vm.runInContext(`${sampleDecl}\n${fmtFn}\n${metricsFn}\nglobalThis.__fn = readWindowsProcessMetrics;`, sandbox);

    // 模拟 PowerShell 输出：CPU 累计 100s，内存 512.5MB，运行 50s
    fakeOut = '100|512.5|50\r\n';
    const r1 = sandbox.__fn(1234);
    assert.strictEqual(r1.cpu, '0%', '首次采样应为 0% CPU');
    assert.strictEqual(r1.memory, '512.5 MB');
    assert.strictEqual(r1.uptime, '50s');

    // 模拟 5 秒后：CPU 累计从 100→140（40s CPU 时间），墙钟差伪造 5s
    const now0 = Date.now();
    Date.now = () => now0 + 5000;
    fakeOut = '140|600|55\r\n';
    const r2 = sandbox.__fn(1234);
    Date.now = () => now0;
    // dCpu=40, dWall=5, cores=8 → 40/5/8*100 = 100%
    assert.strictEqual(r2.cpu, '100.0%', `CPU 占用率算错: ${r2.cpu}`);
    assert.strictEqual(r2.memory, '600.0 MB', `内存格式错: ${r2.memory}`);
    assert.strictEqual(r2.uptime, '55s', `时长格式错: ${r2.uptime}`);
});

check('真实执行：PowerShell 抛错时返回 null', () => {
    const sampleDecl = wsSrc.match(/const _winCpuSamples = new Map\(\);[^\n]*/)[0];
    const metricsFn = wsSrc.match(/function readWindowsProcessMetrics\(pid\) \{[\s\S]*?\n\}/)[0];
    const fmtFn = wsSrc.match(/function formatDuration\(seconds\) \{[\s\S]*?\n\}/)[0];
    const sandbox = {
        require: () => ({ execFileSync: () => { throw new Error('powershell not found'); } }),
        os: { cpus: () => new Array(4).fill({}) },
        Date, Math, Map, Number, String, parseInt, parseFloat, isNaN, isFinite, console
    };
    vm.createContext(sandbox);
    vm.runInContext(`${sampleDecl}\n${fmtFn}\n${metricsFn}\nglobalThis.__fn = readWindowsProcessMetrics;`, sandbox);
    assert.strictEqual(sandbox.__fn(999), null, 'PowerShell 异常时应返回 null');
});

console.log(`\n结果: ${passed} 通过, ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
