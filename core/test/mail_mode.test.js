/**
 * mail.mail_mode 邮件工作模式与运维外发链路测试
 *
 * 覆盖：
 *   - 三态归一化与中文别名（off / crash / periodic）
 *   - 旧配置兼容推断与显式配置优先
 *   - 崩溃报告 / 定时日志摘要闸门
 *   - 流式尾部读取日志（不整文件读）
 *   - 定时日志调度器启停与 timer_registry 登记
 *   - server.js / cli.js / web_service.js / config_schema.js 接线断言
 *
 * 运行：cd core && node test/mail_mode.test.js
 */
const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const assert = require('assert');

// 隔离配置，避免污染真实 wow.yaml（config.js 在模块加载时固定 CONFIG_FILE）
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wow_mail_mode_'));
process.env.WOW_CONFIG_FILE = path.join(TMP_DIR, 'wow.yaml');

const config = require('../src/config');
const mailMode = require('../src/mail_mode');
const scheduler = require('../src/mail_scheduler');
const timerRegistry = require('../src/timer_registry');
const schema = require('../src/config_schema');
const Mailer = require('../src/mailer');

const ROOT = path.join(__dirname, '..');
const src = (f) => fs.readFileSync(path.join(ROOT, 'src', f), 'utf8');

let passed = 0, failed = 0;
function check(title, fn) {
    try {
        const r = fn();
        if (r && typeof r.then === 'function') {
            return r.then(() => { console.log(`  ✅ ${title}`); passed++; })
                .catch(e => { console.log(`  ❌ ${title}\n     ${e.message}`); failed++; });
        }
        console.log(`  ✅ ${title}`); passed++;
    } catch (e) {
        console.log(`  ❌ ${title}\n     ${e.message}`); failed++;
    }
    return Promise.resolve();
}

async function main() {
    console.log('\nmail.mail_mode 邮件工作模式测试\n');

    // ── 归一化 ──
    console.log('— normalizeMailMode：三态与中文别名 —');
    await check('1 英文规范值 off / crash / periodic', () => {
        assert.strictEqual(mailMode.normalizeMailMode('off'), 'off');
        assert.strictEqual(mailMode.normalizeMailMode('crash'), 'crash');
        assert.strictEqual(mailMode.normalizeMailMode('periodic'), 'periodic');
    });
    await check('2 中文状态名', () => {
        assert.strictEqual(mailMode.normalizeMailMode('关闭'), 'off');
        assert.strictEqual(mailMode.normalizeMailMode('仅崩溃发送'), 'crash');
        assert.strictEqual(mailMode.normalizeMailMode('定时日志'), 'periodic');
    });
    await check('3 大小写与前后空格不敏感', () => {
        assert.strictEqual(mailMode.normalizeMailMode('  CRASH_ONLY '), 'crash');
        assert.strictEqual(mailMode.normalizeMailMode(' 定时日志 '), 'periodic');
    });
    await check('4 未知值 / 空值返回 null（不静默猜）', () => {
        assert.strictEqual(mailMode.normalizeMailMode('nonsense'), null);
        assert.strictEqual(mailMode.normalizeMailMode(''), null);
        assert.strictEqual(mailMode.normalizeMailMode(null), null);
    });
    await check('5 三态标签与枚举一致', () => {
        assert.deepStrictEqual(mailMode.VALID_MODES, ['off', 'crash', 'periodic']);
        assert.strictEqual(mailMode.LABELS.off, '关闭');
        assert.strictEqual(mailMode.LABELS.crash, '仅崩溃发送');
        assert.strictEqual(mailMode.LABELS.periodic, '定时日志');
    });

    // ── 模式判定 ──
    console.log('— resolveMailMode：显式优先与旧配置兼容 —');
    const fake = (store) => ({ getConfig: (k, d = null) => (k in store ? store[k] : d) });

    await check('6 显式 periodic 覆盖 send_on_crash=false', () => {
        assert.strictEqual(mailMode.resolveMailMode(fake({
            'mail.mail_mode': 'periodic', 'mail.send_on_crash': false, 'mail.send_logs_interval': 0
        })), 'periodic');
    });
    await check('7 显式 off 压过旧键 true / 正数间隔', () => {
        assert.strictEqual(mailMode.resolveMailMode(fake({
            'mail.mail_mode': 'off', 'mail.send_on_crash': true, 'mail.send_logs_interval': 60
        })), 'off');
    });
    await check('8 显式 crash 压过正数间隔', () => {
        assert.strictEqual(mailMode.resolveMailMode(fake({
            'mail.mail_mode': 'crash', 'mail.send_logs_interval': 30
        })), 'crash');
    });
    await check('9 mail_mode=null 时旧键推断：interval>0 → periodic', () => {
        assert.strictEqual(mailMode.resolveMailMode(fake({
            'mail.mail_mode': null, 'mail.send_on_crash': false, 'mail.send_logs_interval': 10
        })), 'periodic');
    });
    await check('10 mail_mode=null 时旧键推断：send_on_crash=true → crash', () => {
        assert.strictEqual(mailMode.resolveMailMode(fake({
            'mail.mail_mode': null, 'mail.send_on_crash': true, 'mail.send_logs_interval': 0
        })), 'crash');
    });
    await check('11 mail_mode=null 且旧键全关 → off', () => {
        assert.strictEqual(mailMode.resolveMailMode(fake({
            'mail.mail_mode': null, 'mail.send_on_crash': false, 'mail.send_logs_interval': 0
        })), 'off');
    });
    await check('12 显式非法值安全降级 off', () => {
        assert.strictEqual(mailMode.resolveMailMode(fake({
            'mail.mail_mode': 'what', 'mail.send_on_crash': true
        })), 'off');
    });
    await check('13 发送闸门语义', () => {
        assert.strictEqual(mailMode.shouldSendCrashMail('off'), false);
        assert.strictEqual(mailMode.shouldSendCrashMail('crash'), true);
        assert.strictEqual(mailMode.shouldSendCrashMail('periodic'), true);
        assert.strictEqual(mailMode.shouldSendPeriodicMail('off'), false);
        assert.strictEqual(mailMode.shouldSendPeriodicMail('crash'), false);
        assert.strictEqual(mailMode.shouldSendPeriodicMail('periodic'), true);
    });

    // ── 配置与 schema ──
    console.log('— 配置文件与 schema 接线 —');
    await check('14 DEFAULT_CONFIG.mail.mail_mode 默认 off', () => {
        assert.strictEqual(config.DEFAULT_CONFIG.mail.mail_mode, 'off');
    });
    await check('15 config_schema 含 mail.mail_mode 三选项', () => {
        const f = schema.getField('mail.mail_mode');
        assert.ok(f, '缺少 mail.mail_mode 字段');
        assert.strictEqual(f.type, 'select');
        assert.deepStrictEqual(f.options.map(o => o.value), ['off', 'crash', 'periodic']);
    });
    await check('16 validatePatch 归一化中文别名', () => {
        const r = schema.validatePatch({ 'mail.mail_mode': '仅崩溃发送' });
        assert.ok(r.ok);
        assert.strictEqual(r.values['mail.mail_mode'], 'crash');
    });
    await check('17 validatePatch 拒绝非法工作模式', () => {
        const r = schema.validatePatch({ 'mail.mail_mode': '随机值' });
        assert.strictEqual(r.ok, false);
    });

    // ── Mailer 闸门动态验证 ──
    console.log('— Mailer：崩溃报告与日志摘要闸门 —');
    await check('18 无 SMTP 时崩溃报告在 off 模式被闸门拦截', async () => {
        config.setConfig('mail.mail_mode', 'off');
        config.setConfig('mail.admin_email', 'admin@example.com');
        const r = await new Mailer().sendCrashReport({ message: 'test' });
        assert.strictEqual(r.success, false);
        assert.match(r.error, /未启用崩溃报告/);
    });
    await check('19 无 SMTP 时崩溃报告在 crash 模式通过闸门（落 SMTP 未配置）', async () => {
        config.setConfig('mail.mail_mode', 'crash');
        const r = await new Mailer().sendCrashReport({ message: 'test' });
        assert.strictEqual(r.success, false);
        assert.match(r.error, /SMTP 未配置/);
    });
    await check('20 无 SMTP 时定时日志在 crash 模式不发', async () => {
        config.setConfig('mail.mail_mode', 'crash');
        const r = await new Mailer().sendLogSummary();
        assert.strictEqual(r, undefined);
    });
    await check('21 无 SMTP 时定时日志在 periodic 模式通过闸门（落 SMTP 未配置）', async () => {
        const utils = require('../src/utils');
        const orig = utils.getServerDir;
        utils.getServerDir = () => TMP_DIR;
        try {
            fs.ensureDirSync(path.join(TMP_DIR, 'logs'));
            fs.writeFileSync(path.join(TMP_DIR, 'logs', 'latest.log'), '[Server] test log\n', 'utf8');
            config.setConfig('mail.mail_mode', 'periodic');
            const r = await new Mailer().sendLogSummary();
            assert.ok(r && r.success === false);
            assert.match(r.error, /SMTP 未配置/);
        } finally {
            utils.getServerDir = orig;
        }
    });
    await check('22 登录验证码不受 mail_mode 影响', () => {
        config.setConfig('mail.mail_mode', 'off');
        const m = new Mailer();
        assert.match(String(m.generateCode()), /^\d{6}$/);
    });

    // ── 流式尾部读取 ──
    console.log('— readTailLines：流式日志读取 —');
    await check('23 大文件只保留尾部 N 行且总行数准确', async () => {
        const f = path.join(TMP_DIR, 'big.log');
        const lines = Array.from({ length: 5000 }, (_, i) => `line-${i}`);
        fs.writeFileSync(f, lines.join('\n') + '\n', 'utf8');
        const t = await Mailer.readTailLines(f, 10);
        assert.strictEqual(t.total, 5000);
        assert.strictEqual(t.lines.length, 10);
        assert.strictEqual(t.lines[0], 'line-4990');
        assert.strictEqual(t.lines[9], 'line-4999');
    });
    await check('24 文件不存在返回空', async () => {
        const t = await Mailer.readTailLines(path.join(TMP_DIR, 'nope.log'), 10);
        assert.strictEqual(t.total, 0);
        assert.strictEqual(t.text, '');
    });

    // ── 调度器 ──
    console.log('— mail_scheduler：定时日志调度器 —');
    await check('25 off 模式 refresh 不启动定时器', () => {
        config.setConfig('mail.mail_mode', 'off');
        assert.strictEqual(scheduler.refresh(), false);
        assert.strictEqual(scheduler.isRunning(), false);
    });
    await check('26 crash 模式 refresh 不启动定时器', () => {
        config.setConfig('mail.mail_mode', 'crash');
        assert.strictEqual(scheduler.refresh(), false);
        assert.strictEqual(scheduler.isRunning(), false);
    });
    await check('27 periodic 模式 refresh 启动并登记 timer_registry', () => {
        config.setConfig('mail.mail_mode', 'periodic');
        config.setConfig('mail.send_logs_interval', 15);
        assert.strictEqual(scheduler.refresh(), true);
        assert.strictEqual(scheduler.isRunning(), true);
        assert.strictEqual(scheduler.intervalMs(), 15 * 60 * 1000);
        assert.ok(timerRegistry.size(scheduler.MAIL_SCOPE) >= 1);
    });
    await check('28 periodic 模式间隔<=0 默认 60 分钟', () => {
        config.setConfig('mail.send_logs_interval', 0);
        assert.strictEqual(scheduler.intervalMs(), 60 * 60 * 1000);
    });
    await check('29 stop 清理定时器与 scope', () => {
        scheduler.stop();
        assert.strictEqual(scheduler.isRunning(), false);
        assert.strictEqual(timerRegistry.size(scheduler.MAIL_SCOPE), 0);
    });
    await check('30 refresh 幂等不叠加定时器', () => {
        config.setConfig('mail.mail_mode', 'periodic');
        scheduler.refresh();
        scheduler.refresh();
        assert.strictEqual(timerRegistry.size(scheduler.MAIL_SCOPE), 1);
        scheduler.stop();
    });

    // ── 链路接线静态断言 ──
    console.log('— 全链路接线断言 —');
    const serverSrc = src('server.js');
    const cliSrc = src('cli.js');
    const wsSrc = src('web_service.js');
    const mailerSrc = src('mailer.js');

    await check('31 server.js 异常退出分支调用 _sendCrashMail', () => {
        assert.match(serverSrc, /_diagnoseCrash\(code\);[\s\S]{0,200}?_sendCrashMail\(code, signal\)/);
    });
    await check('32 _sendCrashMail 具三重闸门', () => {
        const start = serverSrc.indexOf('_sendCrashMail(code, signal) {');
        assert.ok(start >= 0, '未找到 _sendCrashMail 实现');
        const body = serverSrc.slice(start, start + 2600);
        assert.match(body, /_isManualStop === true/);
        assert.match(body, /_suppressCrashDiagnosis === true/);
        assert.match(body, /shouldSendCrashMail/);
        assert.match(body, /setImmediate/);
    });
    await check('33 cli.js 主入口启动调度器且排除内部 spawn', () => {
        assert.match(cliSrc, /WOW_INTERNAL_SPAWN !== '1'[\s\S]{0,220}?mailScheduler\.start\(\)/);
    });
    await check('34 cli.js config set 后刷新调度器', () => {
        assert.match(cliSrc, /config\.setConfig\(key, value\);[\s\S]{0,400}?ms\.refresh\(\)/);
    });
    await check('35 web_service.js 三处配置写入后刷新调度器', () => {
        const hits = wsSrc.match(/require\('\.\/mail_scheduler'\)\.refresh\(\)/g) || [];
        assert.ok(hits.length >= 3, `期望至少 3 处，实际 ${hits.length}`);
    });
    await check('36 mailer.js 崩溃与日志摘要均按 mail_mode 闸门', () => {
        assert.match(mailerSrc, /shouldSendCrashMail\(mode\)/);
        assert.match(mailerSrc, /shouldSendPeriodicMail\(mode\)/);
        assert.match(mailerSrc, /createReadStream\(logFile/);
    });

    console.log(`\n====================\n通过 ${passed} 项，失败 ${failed} 项\n====================\n`);
    try { fs.removeSync(TMP_DIR); } catch (e) { /* 忽略 */ }
    if (failed > 0) process.exitCode = 1;
}

main().catch((e) => {
    console.error('测试异常:', e);
    try { fs.removeSync(TMP_DIR); } catch (_) {}
    process.exitCode = 1;
});
