/**
 * TUI Y10「编辑 wow.yaml 配置项」专项测试
 *
 * 覆盖：
 *   - Y 页第 10 项注册与 dispatchMenuItem 派发
 *   - 复用 config_schema 分组、字段、类型与 coerce（与 Web 设置页同源）
 *   - 只更新目标键，不整份覆盖 wow.yaml（区别于 Y4 重置）
 *   - select 编号/中文别名/值、boolean、number、list、secret 掩码与 clear 清空
 *   - 回车保持 / 回车取消 / 未知键与未知分组拒绝
 *   - mail.* 变更后立即刷新定时日志调度器
 *
 * 运行：cd core && node test/tui_edit_wow_yaml.test.js
 */
const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const assert = require('assert');

// 隔离配置，避免污染真实 wow.yaml（config.js 在模块加载时固定 CONFIG_FILE）
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wow_tui_yaml_'));
process.env.WOW_CONFIG_FILE = path.join(TMP_DIR, 'wow.yaml');

const config = require('../src/config');
const schema = require('../src/config_schema');
const itv = require('../src/interactive');

const ROOT = path.join(__dirname, '..');
const itvSrc = fs.readFileSync(path.join(ROOT, 'src', 'interactive.js'), 'utf8');

let passed = 0, failed = 0;
function check(title, fn) {
    try {
        const r = fn();
        if (r && typeof r.then === 'function') {
            return r.then(() => { passed++; console.log(`  ✅ ${title}`); })
                .catch(e => { failed++; console.log(`  ❌ ${title}: ${e.message}`); });
        }
        passed++;
        console.log(`  ✅ ${title}`);
    } catch (e) {
        failed++;
        console.log(`  ❌ ${title}: ${e.message}`);
    }
}

function makeIo(answers) {
    const queue = [...answers];
    const asked = [];
    return {
        asked,
        ask: async (prompt) => {
            asked.push(prompt);
            if (!queue.length) throw new Error(`提问超出预期: ${prompt}`);
            return queue.shift();
        }
    };
}

async function capture(fn) {
    const orig = process.stdout.write.bind(process.stdout);
    let out = '';
    process.stdout.write = (s) => { out += String(s); return true; };
    try { await fn(); }
    finally { process.stdout.write = orig; }
    return out;
}

async function runAction(answers) {
    const io = makeIo(answers);
    const fn = itv.ACTION_BY_KEY.get('Y:10');
    const out = await capture(() => fn({ options: { config }, io, rl: null, ctx: null, page: 'Y' }));
    return { io, out };
}

(async () => {
    console.log('\n[1] Y10 菜单项与动作注册');
    await check('Y 页存在第 10 项「编辑 wow.yaml 配置项」', () => {
        const y = itv.PAGES.find(p => p.key === 'Y');
        const item = y && y.items.find(it => it.id === '10');
        assert.ok(item, 'Y 页缺少 id=10');
        assert.strictEqual(item.label, '编辑 wow.yaml 配置项');
        assert.strictEqual(typeof item.hint, 'function');
        assert.ok(item.hint().includes('schema'));
    });

    await check('Y:10 在 ACTION_BY_KEY 中注册且可被 dispatchMenuItem 派发', async () => {
        assert.strictEqual(typeof itv.ACTION_BY_KEY.get('Y:10'), 'function');
        const io = makeIo(['']);
        const out = await capture(() => itv.dispatchMenuItem('10', { config }, null, {}, io, { page: 'Y' }));
        assert.ok(out.includes('已取消'), '空输入应取消');
        assert.strictEqual(io.asked.length, 1);
    });

    console.log('\n[2] 显示与输入解析工具');
    await check('formatSchemaValue 对 secret 掩码、对空值显示未设置', () => {
        const secret = schema.getField('mail.smtp.pass');
        assert.strictEqual(itv.formatSchemaValue(secret, 'super-secret'), '(已隐藏)');
        assert.strictEqual(itv.formatSchemaValue(secret, null), '(未设置)');
        assert.strictEqual(itv.formatSchemaValue(schema.getField('download.retry'), 3), '3');
        assert.strictEqual(itv.formatSchemaValue(schema.getField('mod.sources'), ['curseforge', 'modrinth']), 'curseforge, modrinth');
        assert.strictEqual(itv.formatSchemaValue(schema.getField('mod.sources'), []), '(空)');
        assert.strictEqual(itv.formatSchemaValue(schema.getField('backup.auto'), false), 'false');
    });

    await check('parseSchemaInput 支持 select 编号、中文别名与规范值', () => {
        const f = schema.getField('mail.mail_mode');
        assert.strictEqual(itv.parseSchemaInput(f, '3').value, 'periodic');
        assert.strictEqual(itv.parseSchemaInput(f, '定时日志').value, 'periodic');
        assert.strictEqual(itv.parseSchemaInput(f, 'crash').value, 'crash');
        assert.strictEqual(itv.parseSchemaInput(f, '仅崩溃发送').value, 'crash');
        assert.strictEqual(itv.parseSchemaInput(f, 'off').value, 'off');
        assert.strictEqual(itv.parseSchemaInput(f, 'bad').ok, false);
    });

    await check('parseSchemaInput 支持 boolean / list / clear / number 校验', () => {
        assert.strictEqual(itv.parseSchemaInput(schema.getField('backup.auto'), 'y').value, true);
        assert.strictEqual(itv.parseSchemaInput(schema.getField('backup.auto'), 'N').value, false);
        assert.strictEqual(itv.parseSchemaInput(schema.getField('backup.auto'), 'maybe').ok, false);
        assert.deepStrictEqual(
            itv.parseSchemaInput(schema.getField('mod.sources'), 'curseforge，modrinth').value,
            ['curseforge', 'modrinth']
        );
        assert.deepStrictEqual(itv.parseSchemaInput(schema.getField('mod.sources'), 'clear').value, []);
        assert.strictEqual(itv.parseSchemaInput(schema.getField('download.timeout'), '45').value, 45);
        assert.strictEqual(itv.parseSchemaInput(schema.getField('download.timeout'), '-1').ok, false);
        assert.strictEqual(itv.parseSchemaInput(schema.getField('download.timeout'), 'abc').ok, false);
        assert.strictEqual(itv.parseSchemaInput(schema.getField('web.theme'), 'clear').value, null);
    });

    console.log('\n[3] 完整交互流程（真实落盘到隔离 wow.yaml）');
    await check('直接输入完整键名 + 编号，仅更新目标键', async () => {
        config.setConfig('mail.mail_mode', 'off');
        config.setConfig('download.timeout', 30);
        const { io, out } = await runAction(['mail.mail_mode', '3']);
        assert.ok(out.includes('邮件工作模式'), '应显示字段中文名');
        assert.ok(out.includes('✅ 已更新: mail.mail_mode = periodic'), out);
        assert.ok(out.includes('core/wow.yaml'), '应提示写入路径');
        assert.strictEqual(config.getConfig('mail.mail_mode'), 'periodic');
        assert.strictEqual(config.getConfig('download.timeout'), 30, '其他键不得被覆盖');
        assert.strictEqual(io.asked.length, 2);
    });

    await check('mail.* 变更后立即刷新定时日志调度器', () => {
        const body = itvSrc.slice(itvSrc.indexOf('async function editWowYamlConfig'));
        assert.ok(/key\.startsWith\('mail\.'\)/.test(body), '缺少 mail.* 判定');
        assert.ok(/mail_scheduler'/.test(body), '未接线 mail_scheduler');
        assert.ok(/ms\.refresh\(\)/.test(body), '未调用 refresh()');
    });

    await check('输入分组名 → 列出组内字段（secret 掩码）→ 再改键', async () => {
        config.setConfig('mail.smtp.pass', 'secret-token-123');
        const { out } = await runAction(['邮件', 'mail.smtp.pass', 'new-pass']);
        assert.ok(out.includes('── 邮件 ──'), '应显示分组标题');
        assert.ok(out.includes('mail.smtp.pass'), '应列出组内键');
        assert.ok(out.includes('(已隐藏)'), 'secret 不得回显明文');
        assert.ok(!out.includes('secret-token-123'), '输出不得泄露旧密码');
        assert.ok(!out.includes('new-pass'), '输出不得泄露新密码');
        assert.strictEqual(config.getConfig('mail.smtp.pass'), 'new-pass');
    });

    await check('string / secret 输入 clear 清空为 null', async () => {
        config.setConfig('mail.smtp.pass', 'to-clear');
        await runAction(['mail.smtp.pass', 'clear']);
        assert.strictEqual(config.getConfig('mail.smtp.pass'), null);
    });

    await check('boolean 输入 y 切换为 true', async () => {
        config.setConfig('backup.auto', false);
        const { out } = await runAction(['backup.auto', 'y']);
        assert.ok(out.includes('✅ 已更新: backup.auto = true'));
        assert.strictEqual(config.getConfig('backup.auto'), true);
    });

    await check('number 非法输入不写入', async () => {
        config.setConfig('download.timeout', 30);
        const { out } = await runAction(['download.timeout', 'abc']);
        assert.ok(out.includes('⚠'), '应给出类型错误');
        assert.strictEqual(config.getConfig('download.timeout'), 30);
    });

    await check('list 按逗号分隔写入数组', async () => {
        config.setConfig('mod.sources', ['curseforge']);
        await runAction(['mod.sources', 'modrinth, curseforge']);
        assert.deepStrictEqual(config.getConfig('mod.sources'), ['modrinth', 'curseforge']);
    });

    await check('新值回车保持原值', async () => {
        config.setConfig('download.retry', 5);
        const { out } = await runAction(['download.retry', '']);
        assert.ok(out.includes('未改动'), '应提示未改动');
        assert.strictEqual(config.getConfig('download.retry'), 5);
    });

    await check('未知键名与未知分组均安全拒绝', async () => {
        const a = await runAction(['not.exist.key']);
        assert.ok(a.out.includes('未知配置项或分组'));
        const b = await runAction(['不存在分组', 'download.retry', '7']);
        assert.ok(b.out.includes('未知配置项或分组'));
        assert.strictEqual(config.getConfig('download.retry'), 5);
    });

    await check('分组浏览后回车返回，不修改配置', async () => {
        config.setConfig('download.retry', 5);
        const { out } = await runAction(['下载', '']);
        assert.ok(out.includes('── 下载 ──'));
        assert.ok(out.includes('download.retry'));
        assert.strictEqual(config.getConfig('download.retry'), 5);
    });

    console.log('\n[4] 静态约束：与 schema 同源且不覆盖整份配置');
    await check('复用 config_schema（getField / listFields / coerce）', () => {
        const body = itvSrc.slice(itvSrc.indexOf('function formatSchemaValue'),
            itvSrc.indexOf("action('Y', 10"));
        assert.ok(body.includes("require('./config_schema')"));
        assert.ok(/schema\.getField\(/.test(body));
        assert.ok(/schema\.listFields\(/.test(body));
        assert.ok(/schema\.coerce\(/.test(body));
    });

    await check('只调用 config.setConfig 写目标键，绝不 saveConfig(DEFAULT_CONFIG)', () => {
        const body = itvSrc.slice(itvSrc.indexOf('async function editWowYamlConfig'),
            itvSrc.indexOf("action('Y', 10"));
        assert.ok(/config\.setConfig\(key, parsed\.value\)/.test(body));
        assert.ok(!/saveConfig\(config\.DEFAULT_CONFIG\)/.test(body));
    });

    console.log(`\n结果: ${passed} 通过 / ${failed} 失败`);
    fs.removeSync(TMP_DIR);
    process.exit(failed ? 1 : 0);
})().catch(e => {
    console.error(e);
    fs.removeSync(TMP_DIR);
    process.exit(1);
});
