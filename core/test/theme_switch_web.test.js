#!/usr/bin/env node
/**
 * theme switch Web 端失效修复回归
 * ---------------------------------------------------------------
 * 根因：Web 经 /api/exec 用子进程执行 `theme switch`，stdin 非 TTY，
 *       ThemeManager.switch 的交互确认拿到空输入 → 「切换已取消」静默失败；
 *       且 CLI action 未 await async switch。
 * 修复：switch 支持 opts.assumeYes 跳过确认；CLI 加 --yes 并 await；
 *       Web set.html 传 --yes；非 TTY 无 --yes 明确拒绝。
 *
 * 覆盖：
 *   1. 静态：switch 签名/确认闸门、CLI --yes+await+拦截顺序、Web 传参、双副本；
 *   2. 动态：临时目录里 assumeYes=true 成功切换并应用；不存在主题抛错。
 *
 *   ⚠ 不直接以 assumeYes=false 调用 switch —— 那会真实进入 _askConfirm，
 *     在测试进程的非 TTY stdin 上挂起；该路径已由 CLI 层的非 TTY 前置拦截
 *     保证不会走到，故用静态"拦截写在 switch 调用之前"断言覆盖。
 *
 * 运行：cd core && node test/theme_switch_web.test.js
 */
const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..', '..');
const SRC = path.join(ROOT, 'core', 'src');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let passed = 0, failed = 0;
function check(name, fn) {
    try { fn(); console.log('  ✅ ' + name); passed++; }
    catch (e) { console.error('  ❌ ' + name + '\n     ' + e.message); failed++; }
}

(async () => {
    console.log('\n=== 一、静态源码断言 ===\n');

    const TM = read('core/src/theme_manager.js');
    const CLI = read('core/src/cli.js');
    const SET = read('web/set.html');
    const SET_THEME = read('themes/default/set.html');

    // themeCmd 下的 switch 主体：cli.js 中另有其它 switch 子命令，
    // 必须从 themeCmd 锚定，不能从文件首个 `.command('switch <name>')` 匹配。
    const cliSwitch = CLI.match(/themeCmd\s*\n\s*\.command\('switch <name>'\)([\s\S]{0,1800})/);

    check('switch 接受第三参数 opts.assumeYes', () => {
        const m = TM.match(/async switch\(name, existingRl, opts = \{\}\)/);
        assert.ok(m, 'switch 签名未含 opts');
    });
    check('assumeYes 跳过 _askConfirm 且确认闸门包在 if(!opts.assumeYes)', () => {
        const m = TM.match(/async switch\(name[\s\S]{0,1600}?config\.setConfig\('web\.theme', name\)/);
        assert.ok(m, '未找到 switch 主体');
        assert.ok(/if \(!opts\.assumeYes\) \{/.test(m[0]), '缺 assumeYes 闸门');
        // 闸门块内（含嵌套 if）出现 _askConfirm 即可，不依赖精确缩进与闭合位置
        const gate = m[0].match(/if \(!opts\.assumeYes\) \{([\s\S]{0,400}?)\}/);
        assert.ok(gate && /_askConfirm/.test(gate[1]), '_askConfirm 未在闸门内');
    });
    check('switch 成功返回 true，取消返回 false', () => {
        assert.ok(/return true;/.test(TM), '缺成功 return true');
        assert.ok(/return false;/.test(TM), '缺取消 return false');
    });
    check('CLI theme switch 有 --yes 选项', () => {
        assert.ok(cliSwitch, '未找到 theme switch 命令');
        assert.ok(/--yes/.test(cliSwitch[1]), '缺 --yes 选项');
    });
    check('CLI action 为 async 且 await switch 并传 assumeYes', () => {
        assert.ok(cliSwitch, '未找到 theme switch action');
        const body = cliSwitch[1];
        assert.ok(/\.action\(async \(name, options\)/.test(body), 'action 非 async 或缺少 options 参数');
        assert.ok(/await themeManager\.switch\(name, undefined, \{ assumeYes \}\)/.test(body),
            '未 await switch 或未传 assumeYes');
    });
    check('非TTY 且无 --yes 时前置拒绝，且拦截写在 switch 调用之前', () => {
        assert.ok(cliSwitch, '未找到 theme switch action');
        const body = cliSwitch[1];
        assert.ok(/!assumeYes && !process\.stdin\.isTTY/.test(body), '缺非TTY 无 --yes 拦截');
        const reject = body.indexOf('非交互环境切换主题必须显式加 --yes');
        const call = body.indexOf('await themeManager.switch');
        assert.ok(reject > -1, '缺拒绝提示');
        assert.ok(call > -1 && reject < call, '拒绝拦截未写在 switch 调用之前');
    });
    check('Web set.html 切换传 --yes', () => {
        assert.ok(/apiExec\('theme switch', \[name, '--yes'\]\)/.test(SET), 'Web 未传 --yes');
    });
    check('set.html 双副本一致', () => {
        assert.strictEqual(SET, SET_THEME, '双副本不一致');
    });

    console.log('\n=== 二、动态：临时目录验证 switch 行为 ===\n');

    // 隔离 config 与 themes/web 目录，避免碰真实工作区
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wow-theme-switch-'));
    const configPath = path.join(tmp, 'wow.yaml');
    fs.writeFileSync(configPath, 'web:\n  theme: default\n', 'utf8');
    process.env.WOW_CONFIG_FILE = configPath;

    // 清掉 config 模块缓存，让它读取隔离配置
    const configMod = path.join(SRC, 'config.js');
    delete require.cache[require.resolve(configMod)];
    const config = require(configMod);
    const ThemeManager = require(path.join(SRC, 'theme_manager'));
    const themesDir = path.join(tmp, 'themes');
    const webDir = path.join(tmp, 'web');
    fs.ensureDirSync(path.join(themesDir, 'alt'));
    fs.writeFileSync(path.join(themesDir, 'alt', 'theme.json'),
        JSON.stringify({ name: '备选主题', author: 't', version: '1.0.0' }), 'utf8');
    fs.writeFileSync(path.join(themesDir, 'alt', 'index.html'), '<h1>alt</h1>', 'utf8');

    function makeTM() {
        const tm = new ThemeManager();
        tm.themesDir = themesDir;
        tm.webDir = webDir;
        return tm;
    }

    try {
        let dynPass = 0, dynFail = 0;
        async function dyn(name, fn) {
            try { await fn(); console.log('  ✅ ' + name); dynPass++; }
            catch (e) { console.error('  ❌ ' + name + '\n     ' + e.message); dynFail++; }
        }

        await dyn('assumeYes=true 成功切换 alt 并应用 web', async () => {
            const tm = makeTM();
            const ok = await tm.switch('alt', undefined, { assumeYes: true });
            assert.strictEqual(ok, true);
            assert.strictEqual(config.getConfig('web.theme'), 'alt');
            assert.ok(fs.existsSync(path.join(webDir, 'index.html')), 'web 未应用主题');
            assert.strictEqual(fs.readFileSync(path.join(webDir, 'index.html'), 'utf8'), '<h1>alt</h1>');
        });

        await dyn('切到不存在主题抛错（先于确认闸门）', async () => {
            const tm = makeTM();
            let threw = false;
            try { await tm.switch('__not_exist__', undefined, { assumeYes: true }); }
            catch (e) { threw = /不存在/.test(e.message); }
            assert.ok(threw, '未抛出主题不存在错误');
        });

        passed += dynPass;
        failed += dynFail;
    } finally {
        delete process.env.WOW_CONFIG_FILE;
        delete require.cache[require.resolve(configMod)];
        fs.removeSync(tmp);
    }

    console.log(`\n${failed === 0 ? '✅ 全部通过' : '❌ 存在失败'}：${passed} passed, ${failed} failed\n`);
    process.exit(failed === 0 ? 0 : 1);
})();
