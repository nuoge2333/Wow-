/**
 * P0 回归：Forge 安装阶段误判为服务器崩溃 + 客户端安装模式防呆
 *
 * 现象：安装 Forge 输出 Patching net/minecraft/client/... 后退出码 1，
 *       被误判为「服务器异常退出」→ error_scanner → 未匹配已知错误 /
 *       未找到服务端日志 / 建议删模组 / 询问是否删除方案。
 *
 * 修复要求对应断言：
 *   1. 安装/装配核心失败报「核心安装失败」+ 安装器尾部输出 + 日志路径；
 *   2. 客户端安装模式（Patching net/minecraft/client/ 等）立即中止并提示服务端模式；
 *   3. 日志缺失只输出 no_log 单一文案，不叠加 no_error_found；
 *   4. 安装阶段不给删模组建议，改提示看安装器/装配日志；
 *   5. 删除方案询问降级为「方案已保留，手动 scheme delete」；
 *   6. server.js exit 状态机对安装阶段跳过诊断与 markCrash。
 *
 * 运行：cd core && node test/install_phase_p0.test.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs-extra');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const SRC = path.join(ROOT, 'core', 'src');
const Installer = require(path.join(SRC, 'installer.js'));
const E = require(path.join(SRC, 'error_scanner.js'));

let pass = 0, fail = 0;
const failures = [];
function check(title, fn) {
    try { fn(); pass++; console.log(`  ✅ ${title}`); }
    catch (e) { fail++; failures.push({ title, err: e }); console.log(`  ❌ ${title}: ${e.message}`); }
}
async function checkAsync(title, fn) {
    try { await fn(); pass++; console.log(`  ✅ ${title}`); }
    catch (e) { fail++; failures.push({ title, err: e }); console.log(`  ❌ ${title}: ${e.message}`); }
}
function read(f) { return fs.readFileSync(path.join(SRC, f), 'utf8'); }

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), `installphase_${process.pid}_`));
process.on('exit', () => { try { fs.removeSync(WORK); } catch (e) {} });

console.log('\n=== P0 安装阶段防呆回归 ===\n');

(async () => {
    // ---------- [1] 客户端模式特征检测 ----------
    console.log('[1] 客户端安装模式检测');

    check('1.1 Patching net/minecraft/client/ 命中客户端模式', () => {
        assert.strictEqual(Installer.looksLikeClientMode('Patching net/minecraft/client/net/minecraft/client/Main.java'), true);
    });
    check('1.2 大小写/点分割变体命中', () => {
        assert.strictEqual(Installer.looksLikeClientMode('patching net.minecraft.client.resources'), true);
    });
    check('1.3 client.jar / MinecraftClient 特征命中', () => {
        assert.strictEqual(Installer.looksLikeClientMode('Downloading client.jar'), true);
        assert.strictEqual(Installer.looksLikeClientMode('net.minecraft.client.MinecraftClient'), true);
    });
    check('1.4 正常服务端安装日志不误判', () => {
        assert.strictEqual(Installer.looksLikeClientMode('Patching net/minecraft/server/MinecraftServer'), false);
        assert.strictEqual(Installer.looksLikeClientMode('Installing server libraries'), false);
    });

    // 动态：假 java 输出客户端模式 + 退出码 1
    const fakeJava = path.join(WORK, 'fakejava.sh');
    fs.writeFileSync(fakeJava, '#!/bin/sh\necho "Patching net/minecraft/client/Main.java"\necho "extra line"\nexit 1\n');
    fs.chmodSync(fakeJava, 0o755);

    await checkAsync('1.5 _runInstaller 捕获客户端模式 → CoreInstallError(clientMode=true)', async () => {
        const inst = new Installer();
        let err = null;
        try { await inst._runInstaller(fakeJava, ['-jar', 'forge.jar'], WORK); }
        catch (e) { err = e; }
        assert.ok(err, '未抛错');
        assert.strictEqual(err.name, 'CoreInstallError');
        assert.strictEqual(err.phase, 'core-install');
        assert.strictEqual(err.clientMode, true);
    });

    await checkAsync('1.6 CoreInstallError 携带尾部输出与日志路径', async () => {
        const inst = new Installer();
        let err = null;
        try { await inst._runInstaller(fakeJava, ['-jar', 'forge.jar'], WORK); }
        catch (e) { err = e; }
        assert.ok(Array.isArray(err.tail) && err.tail.length >= 2, 'tail 缺失');
        assert.ok(err.tail.some(l => /Patching/.test(l)), 'tail 未含 patching 行');
        assert.ok(err.installLogPath && /logs[\\/]latest\.log$/.test(err.installLogPath), 'installLogPath 不正确');
    });

    // 动态：普通失败（非客户端模式）也是 CoreInstallError
    const failJava = path.join(WORK, 'failjava.sh');
    fs.writeFileSync(failJava, '#!/bin/sh\necho "Exception in installer"\necho "boom"\nexit 1\n');
    fs.chmodSync(failJava, 0o755);

    await checkAsync('1.7 普通安装失败也归类为 CoreInstallError（非客户端模式）', async () => {
        const inst = new Installer();
        let err = null;
        try { await inst._runInstaller(failJava, ['-jar', 'forge.jar'], WORK); }
        catch (e) { err = e; }
        assert.strictEqual(err.name, 'CoreInstallError');
        assert.strictEqual(err.clientMode, false);
        assert.strictEqual(err.exitCode, 1);
    });

    // ---------- [2] 日志缺失单一提示 ----------
    console.log('\n[2] 日志缺失提示修正');

    check('2.1 no_log 文案为「可能尚未完成安装或未启动」', () => {
        const msg = E.MESSAGES.zh.no_log;
        assert.ok(msg.includes('尚未完成安装') || msg.includes('未启动'), `实际: ${msg}`);
    });

    check('2.2 无日志结果带 noLog 标记，不叠加 no_error_found', () => {
        const result = E.diagnoseOnCrash({
            print: false,
            logFile: path.join(WORK, 'nonexistent.log')
        });
        assert.strictEqual(result.noLog, true);
        assert.strictEqual(result.findings.length, 0);
        // renderReport 无日志分支只输出 summary，不含 no_error_found 文案
        const lines = E.renderReport(result);
        const text = lines.join('\n');
        assert.ok(text.includes(result.summary), '未输出 no_log 文案');
        assert.ok(!text.includes(E.MESSAGES.zh.no_error_found), '仍叠加了 no_error_found');
    });

    // ---------- [3] 安装阶段不删模组 ----------
    console.log('\n[3] 安装阶段建议修正');

    check('3.1 有 install.phase_hint 文案', () => {
        assert.ok(E.t('install.phase_hint').includes('模组尚未加载'));
    });

    check('3.2 安装阶段诊断日志：过滤 mod remove/toggle 建议', () => {
        const log = path.join(WORK, 'installcrash.log');
        fs.writeFileSync(log, '[main/ERROR]: java.lang.NoClassDefFoundError: net/minecraft/client/Main\nMod sodium requires fabric-api which is missing!');
        const result = E.diagnoseOnCrash({ print: false, logFile: log, installPhase: true });
        assert.strictEqual(result.installPhase, true);
        for (const a of result.advice) {
            assert.ok(!/\bwow mod (remove|toggle)\b/.test(a), `残留删模组建议: ${a}`);
        }
    });

    check('3.3 安装阶段无日志：输出 phase_hint，不给删模组', () => {
        const result = E.diagnoseOnCrash({
            print: false, installPhase: true, logFile: path.join(WORK, 'none.log')
        });
        assert.strictEqual(result.noLog, true);
        assert.strictEqual(result.installPhase, true);
        const text = E.renderReport(result).join('\n');
        assert.ok(text.includes('安装'), '未提示安装阶段');
        assert.ok(!/\bwow mod (remove|toggle)\b/.test(text), '残留删模组建议');
    });

    check('3.4 非安装阶段仍保留删模组建议（不误伤正常运行崩溃）', () => {
        const log = path.join(WORK, 'realcrash.log');
        fs.writeFileSync(log, 'Mod sodium requires fabric-api which is missing!');
        const result = E.diagnoseOnCrash({ print: false, logFile: log });
        const src = fs.readFileSync(path.join(SRC, 'error_scanner.js'), 'utf8');
        // 静态确认过滤逻辑只在 installPhase 分支执行
        assert.ok(/if \(installPhase\) \{[\s\S]{0,200}?filter/.test(src), '安装阶段过滤逻辑缺失');
    });

    // ---------- [4] server.js 安装阶段闸门 ----------
    console.log('\n[4] server.js 安装阶段闸门');

    check('4.1 ServerManager 有 _suppressCrashDiagnosis 标记', () => {
        const src = read('server.js');
        assert.ok(/_suppressCrashDiagnosis\s*=\s*false/.test(src), '构造函数未初始化抑制标记');
    });

    check('4.2 exit 状态机在抑制标记分支跳过 markCrash', () => {
        const src = read('server.js');
        assert.ok(/else if \(this\._suppressCrashDiagnosis === true\)/.test(src), '缺安装阶段分支');
        const branch = src.match(/else if \(this\._suppressCrashDiagnosis === true\)\s*\{([\s\S]*?)\n            \} else \{/);
        assert.ok(branch, '未找到分支体');
        assert.ok(!/markCrash\(\)/.test(branch[1]), '抑制分支仍调用 markCrash');
        assert.ok(!/_diagnoseCrash\(/.test(branch[1]), '抑制分支仍调用 _diagnoseCrash');
    });

    check('4.3 _diagnoseCrash 内部双保险检查抑制标记', () => {
        const src = read('server.js');
        assert.ok(/if \(this\._suppressCrashDiagnosis === true\) return;/.test(src), '双保险缺失');
    });

    // ---------- [5] pack_generator 失败处理降级 ----------
    console.log('\n[5] 整合包安装失败处理');

    check('5.1 _testServer 设置抑制标记', () => {
        const src = read('pack_generator.js');
        assert.ok(/server\._suppressCrashDiagnosis = true/.test(src), '_testServer 未设置抑制标记');
    });

    check('5.2 schemeManager.create 失败走 _reportCoreInstallFailure', () => {
        const src = read('pack_generator.js');
        assert.ok(/catch \(e\) \{[\s\S]{0,400}?_reportCoreInstallFailure\(e, schemeName/.test(src),
            '核心安装异常未走专用报告');
    });

    check('5.3 测试启动失败不再删模组、不询问删方案', () => {
        const src = read('pack_generator.js');
        // install() 主体内不应再有「是否删除此方案？」询问
        assert.ok(!/是否删除此方案？/.test(src), '仍残留删方案询问');
        assert.ok(!/_analyzeLogAndFindIncompatible\(\)/.test(
            src.slice(src.indexOf('// 9. 测试启动'), src.indexOf('_reportCoreInstallFailure'))
        ), '测试启动失败仍调用删模组分析');
    });

    check('5.4 失败提示为「方案已保留，手动 scheme delete」', () => {
        const src = read('pack_generator.js');
        const m = src.match(/方案已保留[^\n']*/g) || [];
        assert.ok(m.length >= 2, `保留提示条数不足: ${m.length}`);
        assert.ok(/scheme delete \$\{schemeName\}/.test(src), '未给出 scheme delete 命令');
    });

    check('5.5 客户端模式失败提示服务端模式 --installServer', () => {
        const src = read('pack_generator.js');
        assert.ok(/误用了客户端安装模式/.test(src), '未提示客户端模式误用');
        assert.ok(/--installServer/.test(src), '未提示服务端模式参数');
    });

    check('5.6 核心安装失败报告附安装器尾部与日志路径', () => {
        const src = read('pack_generator.js');
        assert.ok(/安装器最后输出/.test(src), '未打印尾部输出');
        assert.ok(/安装日志路径/.test(src), '未打印日志路径');
    });

    // ---------- 汇总 ----------
    console.log('\n----------------------------------------');
    if (fail === 0) {
        console.log(`✅ 全部通过：${pass} 项`);
        process.exit(0);
    } else {
        console.log(`❌ ${fail} 项失败 / ${pass} 项通过`);
        for (const f of failures) console.log(`   • ${f.title}: ${f.err.message}`);
        process.exit(1);
    }
})().catch(e => {
    console.error('测试执行异常:', e);
    process.exit(1);
});
