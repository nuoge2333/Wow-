/**
 * server stop 优雅关闭回归（修复「强杀 + 无后续日志」）
 *   1. 跨进程 stop：sendCommand 失败时，优先检查 console relay 心跳，
 *      若存活则 enqueueConsoleCommand('stop') 投递原生 stop（MC 保存世界 + 完整日志）；
 *   2. relay 不可用 / 投递失败才降级 SIGTERM，且日志明确说明「可能跳过世界保存」；
 *   3. 关闭过程日志（正在停止 / 等待保存 / 已停止）经 log_manager.system 推给 Web 面板；
 *   4. 保留 _stopping 幂等、_cleanLogsOnStop、_markIntendedShutdown 既有契约；
 *   5. SIGKILL 兜底仍在（超时强杀）。
 *
 * 运行：cd core && node test/server_stop_graceful.test.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const srvSrc = fs.readFileSync(path.join(SRC, 'server.js'), 'utf8');

let passed = 0, failed = 0;
function check(title, fn) {
    try { fn(); console.log(`  ✅ ${title}`); passed++; }
    catch (e) { console.log(`  ❌ ${title}\n     ${e.message}`); failed++; }
}

// 截取 stop() 函数体
function stopBody() {
    const i = srvSrc.indexOf('async stop(timeout');
    assert.ok(i >= 0, '未找到 stop()');
    const end = srvSrc.indexOf('\n    /**', i);
    return srvSrc.slice(i, end > 0 ? end : i + 3000);
}

console.log('\n— 1. 跨进程优先走 console relay —');
check('stop() 检查 isConsoleRelayAlive()', () => {
    const b = stopBody();
    assert.ok(/ServerManager\.isConsoleRelayAlive/.test(b), '未检查 relay 心跳');
});
check('relay 存活时 enqueueConsoleCommand("stop") 投递原生 stop', () => {
    const b = stopBody();
    const m = b.match(/isConsoleRelayAlive\(\)\)[\s\S]{0,500}?enqueueConsoleCommand\('stop'\)/);
    assert.ok(m, 'relay 分支未投递 stop');
    assert.ok(/投递原生 stop 指令/.test(m[0]), '缺少优雅关服说明');
});
check('relay 投递成功才等待退出', () => {
    const b = stopBody();
    const m = b.match(/const queued = ServerManager\.enqueueConsoleCommand\('stop'\);[\s\S]{0,300}?\n                \}/);
    assert.ok(m && /if \(queued\)/.test(m[0]), '未按投递结果分支');
    assert.ok(/waitForExit/.test(m[0]), '投递成功未等待退出');
});
check('relay 分支位于 SIGTERM 分支之前（优先优雅）', () => {
    const b = stopBody();
    const relay = b.indexOf('isConsoleRelayAlive()');
    const sigterm = b.indexOf("process.kill(pid, 'SIGTERM')");
    assert.ok(relay > 0 && sigterm > relay, 'SIGTERM 不应早于 relay 优雅路径');
});

console.log('\n— 2. SIGTERM 仅作兜底 —');
check('SIGTERM 分支明确标注为降级/最后手段', () => {
    const b = stopBody();
    assert.ok(/兜底：中继不可用/.test(b), 'SIGTERM 未标注兜底语义');
    assert.ok(/可能跳过世界保存/.test(b), '未提示强杀风险');
});
check('超时仍保留 SIGKILL 兜底', () => {
    const b = stopBody();
    assert.ok(/this\.kill\(\)/.test(b), '缺 SIGKILL 兜底');
    assert.ok(/30 秒/.test(b) || /timeout/.test(b), '缺超时判定');
});

console.log('\n— 3. 关闭日志推 Web —');
check('stop() 定义 note()，经 log_manager.system 推送', () => {
    const b = stopBody();
    assert.ok(/const note = \(text\) =>/.test(b), '未定义 note');
    assert.ok(/require\('\.\/log_manager'\)\.system\(text\)/.test(b), 'note 未走 log_manager.system');
});
check('关键关闭节点都调用 note()', () => {
    const b = stopBody();
    const notes = (b.match(/note\(/g) || []).length;
    assert.ok(notes >= 3, `note 调用不足：${notes}`);
});
check('exit 回调的已停止确认也推 Web', () => {
    // P0 安装阶段闸门插入后，isManualStop 分支闭合后跟的是 `} else if (...) {`
    // 而非直接 `} else {`；正则兼容两种结构，但停止确认必须在 isManualStop 分支内。
    const m = srvSrc.match(/if \(isManualStop\) \{[\s\S]{0,600}?\n            \} else(?: if[^\n]*)? \{/);
    assert.ok(m, '未找到手动停止分支');
    assert.ok(/require\('\.\/log_manager'\)\.system\('✅ 服务器已停止'\)/.test(m[0]),
        '停止确认未推 Web');
});

console.log('\n— 4. 既有契约保留 —');
check('_stopping 幂等保留', () => {
    assert.ok(/if \(this\._stopping\) return;/.test(stopBody()));
});
check('_cleanLogsOnStop 保留', () => {
    assert.ok(/this\._cleanLogsOnStop\(\)/.test(stopBody()));
});
check('_markIntendedShutdown 保留', () => {
    assert.ok(/this\._markIntendedShutdown\(\)/.test(stopBody()));
});

console.log(`\n结果：通过 ${passed}，失败 ${failed}`);
process.exit(failed === 0 ? 0 : 1);
