#!/usr/bin/env node
/**
 * 下载队列任务「取消 / 重试」回归
 * ---------------------------------------------------------------
 *   1. download_queue：isActive / isRetryable / cancel 状态机 + stats.canceled；
 *   2. web_task.cancelTask：spawn 任务取消后 close 回调不覆盖「已取消」终态；
 *   3. web_service：/api/tasks/cancel 与 /api/tasks/retry 路由接线 + 白名单校验；
 *   4. archive_task：取消闸门（step 遇「已取消」停止推进）；
 *   5. 前端 down.html：中文状态映射、按状态渲染取消/重试按钮、事件委托、
 *      apiPost 封装、双副本一致。
 *
 * 运行：cd core && node test/task_cancel_retry.test.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..', '..');
const SRC = path.join(ROOT, 'core', 'src');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const Queue = require(path.join(SRC, 'download_queue'));
const WebTask = require(path.join(SRC, 'web_task'));

let passed = 0, failed = 0;
function check(name, fn) {
    try { fn(); console.log('  ✅ ' + name); passed++; }
    catch (e) { console.error('  ❌ ' + name + '\n     ' + e.message); failed++; }
}
async function checkAsync(name, fn) {
    try { await fn(); console.log('  ✅ ' + name); passed++; }
    catch (e) { console.error('  ❌ ' + name + '\n     ' + e.message); failed++; }
}
const wait = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
    console.log('\n=== 一、download_queue 状态机 ===\n');

    check('isActive 识别运行中/等待中/下载中', () => {
        assert.ok(Queue.isActive({ status: '运行中' }));
        assert.ok(Queue.isActive({ status: '等待中' }));
        assert.ok(Queue.isActive({ status: '下载中' }));
        assert.ok(!Queue.isActive({ status: '完成' }));
        assert.ok(!Queue.isActive({ status: '失败' }));
        assert.ok(!Queue.isActive({ status: '已取消' }));
    });

    check('isRetryable 仅识别失败/已取消', () => {
        assert.ok(Queue.isRetryable({ status: '失败' }));
        assert.ok(Queue.isRetryable({ status: '已取消' }));
        assert.ok(!Queue.isRetryable({ status: '完成' }));
        assert.ok(!Queue.isRetryable({ status: '运行中' }));
    });

    check('cancel 仅对进行中任务生效，重复取消返回 null', () => {
        const t = Queue.add({ name: '取消测试', type: '测试', status: '运行中', command: 'wow down x' });
        const c = Queue.cancel(t.id);
        assert.strictEqual(c.status, '已取消');
        assert.ok(c.canceled_at, '缺 canceled_at');
        assert.strictEqual(Queue.cancel(t.id), null, '重复取消应返回 null');
        assert.strictEqual(Queue.get(t.id).status, '已取消');
    });

    check('cancel 不改终态任务（完成/失败）', () => {
        const done = Queue.add({ name: '完成', status: '完成' });
        const fail = Queue.add({ name: '失败', status: '失败' });
        assert.strictEqual(Queue.cancel(done.id), null);
        assert.strictEqual(Queue.cancel(fail.id), null);
    });

    console.log('\n=== 二、web_task.cancelTask（真实 spawn）===\n');

    check('cancelTask 拒绝不存在的任务', () => {
        const r = WebTask.cancelTask('__not_exist__');
        assert.strictEqual(r.ok, false);
    });

    await checkAsync('cancelTask 取消 spawn 任务，close 回调不覆盖终态', async () => {
        const r = WebTask.runTask({ command: 'down', args: ['__cancel_probe__'], name: '取消探针', type: '测试' });
        assert.strictEqual(r.ok, true);
        const id = r.task.id;
        const c = WebTask.cancelTask(id);
        assert.strictEqual(c.ok, true);
        assert.strictEqual(c.task.status, '已取消');
        await wait(400);  // 等 close 回调触发
        const cur = Queue.get(id);
        assert.strictEqual(cur.status, '已取消', 'close 回调覆盖了已取消终态: ' + cur.status);
    });

    console.log('\n=== 三、web_service 路由接线 ===\n');

    const WS = read('core/src/web_service.js');
    check('POST /api/tasks/cancel 路由存在且接 cancelTask', () => {
        assert.ok(/app\.post\('\/api\/tasks\/cancel'/.test(WS), '缺 cancel 路由');
        assert.ok(/WebTask\.cancelTask\(id\)/.test(WS), 'cancel 路由未接 cancelTask');
    });
    check('POST /api/tasks/retry 路由存在且做白名单校验', () => {
        assert.ok(/app\.post\('\/api\/tasks\/retry'/.test(WS), '缺 retry 路由');
        const m = WS.match(/app\.post\('\/api\/tasks\/retry'[\s\S]{0,3200}?\n    \}\);/);
        assert.ok(m, '未找到 retry 路由体');
        assert.ok(/isWebCommandAllowed/.test(m[0]), 'retry 未做白名单校验');
        assert.ok(/runTask|runArchiveTask/.test(m[0]), 'retry 未重新提交任务');
        assert.ok(/isRetryable/.test(m[0]), 'retry 未检查可重试状态');
    });

    console.log('\n=== 四、archive_task 取消闸门 ===\n');

    const AT = read('core/src/archive_task.js');
    check('archive step 遇「已取消」返回 false 停止推进', () => {
        assert.ok(/status === '已取消'\) return false/.test(AT), 'step 缺取消闸门');
    });
    check('archive finish 终态写入前检查 stillActive', () => {
        assert.ok(/const stillActive/.test(AT), '缺 stillActive');
        assert.ok(/if \(!stillActive\(\)\) return/.test(AT), 'await 后缺取消检查');
    });

    console.log('\n=== 五、前端 down.html ===\n');

    const HTML = read('web/down.html');
    const THEME_DOWN = read('themes/default/down.html');

    check('normStatus 映射中文状态（运行中/完成/失败/已取消）', () => {
        const m = HTML.match(/function normStatus\(s\)[\s\S]{0,600}?\n            \}/);
        assert.ok(m, '未找到 normStatus');
        assert.ok(/'运行中': 'running'/.test(m[0]), '缺运行中映射');
        assert.ok(/'完成': 'done'/.test(m[0]), '缺完成映射');
        assert.ok(/'失败': 'failed'/.test(m[0]), '缺失败映射');
        assert.ok(/'已取消': 'canceled'/.test(m[0]), '缺已取消映射');
    });

    check('任务项按状态渲染取消按钮（running/waiting）', () => {
        const m = HTML.match(/if \(st === 'running' \|\| st === 'waiting'\)[\s\S]{0,200}?cancel-btn/);
        assert.ok(m, '未找到取消按钮渲染逻辑');
    });

    check('任务项按状态渲染重试按钮（failed/canceled）', () => {
        const m = HTML.match(/\(st === 'failed' \|\| st === 'canceled'\)[\s\S]{0,260}?retry-btn/);
        assert.ok(m, '未找到重试按钮渲染逻辑');
    });

    check('retryableCommand 白名单前缀判定', () => {
        const m = HTML.match(/const RETRY_PREFIXES = \[[\s\S]{0,400}?\];/);
        assert.ok(m, '未找到 RETRY_PREFIXES');
        assert.ok(/'scheme create'/.test(m[0]) && /'archive pack'/.test(m[0]), '白名单前缀不全');
    });

    check('事件委托处理 cancel / retry 点击', () => {
        assert.ok(/queueList\.addEventListener\('click'/.test(HTML), '缺事件委托');
        assert.ok(/act === 'cancel'/.test(HTML) && /\/api\/tasks\/cancel/.test(HTML), '取消请求未接');
        assert.ok(/act === 'retry'/.test(HTML) && /\/api\/tasks\/retry/.test(HTML), '重试请求未接');
    });

    check('apiPost 封装存在', () => {
        assert.ok(/async function apiPost\(path, body\)/.test(HTML), '缺 apiPost');
        assert.ok(/method: 'POST'/.test(HTML), 'apiPost 未用 POST');
    });

    check('web/down.html 与 themes/default/down.html 逐字节一致', () => {
        assert.strictEqual(HTML, THEME_DOWN, '双副本不一致');
    });

    console.log(`\n${failed === 0 ? '✅ 全部通过' : '❌ 存在失败'}：${passed} passed, ${failed} failed\n`);
    process.exit(failed === 0 ? 0 : 1);
})();
