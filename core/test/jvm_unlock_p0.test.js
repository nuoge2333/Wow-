#!/usr/bin/env node
/**
 * JVM 参数底层统一防呆（V2 补丁 · P0）回归
 * ----------------------------------------------------------------
 * Bug：模板 A（省内存模式）在部分 Java 环境直接崩溃——
 *   -XX:+UnlockExperimentalVMOptions 被放在 -XX:SoftMaxHeapSize /
 *   -XX:G1PeriodicGCInterval 等实验参数后面。不能依赖 JSON 字典手写顺序。
 *
 * 本测试锁定：
 *   1. enforceExperimentalUnlock 底层原语：从任意位置移除 unlock，强制前置到
 *      堆参数之后 / 所有实验参数之前；去重；无堆参数时插到 index 0；
 *   2. 模板 A 字典已把 unlock 挪到前面；
 *   3. 模板 C 的 ZGC + ZGenerational 受底层前置逻辑保护；
 *   4. buildJvmArgs / applyMemoryOverride / Web preview 全链路不变量。
 *
 * 运行：node test/jvm_unlock_p0.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Jvm = require('../src/jvm_args');

const U = '-XX:+UnlockExperimentalVMOptions';
// 实验特性参数：必须排在 unlock 之后，否则部分 JVM 报 Unrecognized VM option
const EXPERIMENTAL = /SoftMaxHeapSize|G1PeriodicGCInterval|ZGenerational|ZCollectionInterval/;

let passed = 0, failed = 0;
function check(name, fn) {
    try { fn(); passed++; console.log(`  ✅ ${name}`); }
    catch (e) { failed++; console.log(`  ❌ ${name}\n     ${e.message}`); }
}

/** 断言 unlock 先于所有实验参数（且存在） */
function assertUnlockFirst(args, label) {
    const ui = args.indexOf(U);
    assert.ok(ui >= 0, `${label}: 缺少 ${U}`);
    const expIdx = args.findIndex(a => EXPERIMENTAL.test(a));
    if (expIdx >= 0) {
        assert.ok(ui < expIdx, `${label}: unlock@${ui} 未先于实验参数@${expIdx} (${args[expIdx]})`);
    }
}

console.log('\n— JVM 参数底层统一防呆（V2 补丁 P0）—');

// ---- 1. 底层原语 ----
check('enforceExperimentalUnlock：从末尾移到堆参数之后', () => {
    const input = ['-Xms512M', '-Xmx2G', '-XX:SoftMaxHeapSize=1G', '-XX:G1PeriodicGCInterval=60000', U];
    const r = Jvm.enforceExperimentalUnlock(input);
    assert.equal(r.moved, true);
    assert.equal(r.count, 1);
    assert.deepEqual(r.args.slice(0, 3), ['-Xms512M', '-Xmx2G', U]);
    assertUnlockFirst(r.args, '末尾→前置');
    assert.equal(input[input.length - 1], U, '原数组不应被就地修改');
});

check('enforceExperimentalUnlock：去重（多个 unlock 只留一个前置）', () => {
    const r = Jvm.enforceExperimentalUnlock(['-Xmx2G', U, '-XX:+UseZGC', U, '-XX:+ZGenerational', U]);
    assert.equal(r.args.filter(a => a === U).length, 1, 'unlock 未去重');
    assert.equal(r.count, 3);
    assertUnlockFirst(r.args, '去重');
});

check('enforceExperimentalUnlock：无堆参数时插到 index 0', () => {
    const r = Jvm.enforceExperimentalUnlock(['-XX:+UseG1GC', '-XX:SoftMaxHeapSize=1G', U]);
    assert.equal(r.args[0], U, '无堆参数时 unlock 应在 index 0');
    assertUnlockFirst(r.args, '无堆参数');
});

check('enforceExperimentalUnlock：没有 unlock 时不改动', () => {
    const input = ['-Xmx2G', '-XX:+UseG1GC'];
    const r = Jvm.enforceExperimentalUnlock(input);
    assert.equal(r.moved, false);
    assert.deepEqual(r.args, input);
});

// ---- 2. 模板 A 字典顺序 ----
check('模板 A 字典：unlock 已挪到前面（紧跟 -Xms/-Xmx）', () => {
    const tpl = Jvm.TEMPLATES.a;
    const ui = tpl.indexOf(U);
    assert.ok(ui >= 0, '模板 A 缺 unlock');
    const firstExp = tpl.findIndex(a => EXPERIMENTAL.test(a));
    assert.ok(firstExp >= 0 && ui < firstExp, `模板 A 字典 unlock@${ui} 未先于实验参数@${firstExp}`);
    assert.ok(ui <= 2, '模板 A unlock 应紧跟堆参数（index<=2）');
});

// ---- 3. 模板 C 兜底 ----
check('模板 C 含 unlock 且受前置保护（ZGC + ZGenerational）', () => {
    const built = Jvm.buildJvmArgs({ template: 'c' });
    assert.ok(built.args.includes('-XX:+UseZGC'), '模板 C 缺 UseZGC');
    assert.ok(built.args.includes('-XX:+ZGenerational'), '模板 C 缺 ZGenerational');
    assertUnlockFirst(built.args, '模板C');
});

check('模板 C：即便字典被打乱，build 时底层仍强制前置', () => {
    // 模拟字典被人为打乱：unlock 塞到末尾（不修改真实字典，直接测 override 路径）
    const built = Jvm.buildJvmArgs({
        template: 'd',
        override: ['-Xms8G', '-Xmx8G', '-XX:+UseZGC', '-XX:+ZGenerational', U, '-XX:SoftMaxHeapSize=6G']
    });
    assertUnlockFirst(built.args, '乱序override+ZGC');
});

// ---- 4. 全链路不变量 ----
check('buildJvmArgs：模板 A/B/C 全部 unlock 先于实验参数', () => {
    for (const t of ['a', 'b', 'c']) {
        assertUnlockFirst(Jvm.buildJvmArgs({ template: t }).args, `模板${t}`);
    }
});

check('override 把 unlock 放到最后：build 仍强制前置', () => {
    const built = Jvm.buildJvmArgs({
        template: 'b',
        override: ['-XX:SoftMaxHeapSize=2G', '-XX:G1PeriodicGCInterval=60000', U]
    });
    assertUnlockFirst(built.args, 'override末尾');
});

check('applyMemoryOverride 后不变量保持（unshift -Xmx 不破坏顺序）', () => {
    for (const t of ['a', 'b', 'c']) {
        const mo = Jvm.applyMemoryOverride(Jvm.buildJvmArgs({ template: t }).args, '6G');
        assertUnlockFirst(mo.args, `模板${t}+memory`);
    }
});

check('无 Xmx 自定义 + memory：unshift 堆参数后 unlock 仍前置', () => {
    const d = Jvm.buildJvmArgs({ template: 'd', override: [U, '-XX:+UseZGC', '-XX:+ZGenerational'] }).args;
    const mo = Jvm.applyMemoryOverride(d, '4G');
    assertUnlockFirst(mo.args, '自定义+memory');
});

check('server.js / web_service.js 走 buildJvmArgs（前置逻辑覆盖所有路径）', () => {
    const srv = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
    const web = fs.readFileSync(path.join(__dirname, '../src/web_service.js'), 'utf8');
    assert.ok(/Jvm\.buildJvmArgs\(/.test(srv), 'server.js 未走 buildJvmArgs');
    assert.ok(/Jvm\.buildJvmArgs\(/.test(web), 'web_service.js 未走 buildJvmArgs');
});

console.log(`\n结果：通过 ${passed}，失败 ${failed}`);
process.exit(failed === 0 ? 0 : 1);
