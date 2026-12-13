#!/usr/bin/env node
/**
 * 发行包纯净度回归（最终打包指令 / 纯净版 Release zip）
 * ---------------------------------------------------------------
 * 发行包用 `git archive` 生成，排除规则来自仓库根的 .gitattributes
 * 里的 export-ignore 属性。本测试钉死：
 *   1. .gitattributes 覆盖所有必须排除的项：
 *      - 版本控制痕迹：.gitattributes / .gitignore / .github
 *      - 开发测试：core/test、scripts、deploy/cfproxy-worker、core/package-lock.json
 *      - 运行时垃圾（双保险）：node_modules / logs / scheme / core/temp / core/wow.yaml / backup 等
 *      - web/（themes/default 的运行时副本，启动时自动复制）
 *      - 内部文档：RELEASE_POLICY / CF_PROXY / LAN_TERRACOTTA-TEST-REPORT / MOD_SCHEMAS / .docs-legacy
 *   2. 用户需要的项没有被误排除：core/src、wow.bat/sh、update.bat/sh、
 *      README.MD、LICENSE、themes/default、COMMANDS/CONFIG/CHANGELOG/QUICKSTART/TERMS/wow.md；
 *   3. 用 `git check-attr export-ignore` 逐路径验证属性确实生效（读工作树，不依赖提交）；
 *   4. 排除项在仓库里仍然存在（只是不进包，不是被删除）。
 *
 * 运行：cd core && node test/release_package_purity.test.js
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const assert = require('assert');

const ROOT = path.join(__dirname, '..', '..');
const GITATTR = path.join(ROOT, '.gitattributes');

let passed = 0, failed = 0;
function check(title, fn) {
    try { fn(); console.log(`  ✅ ${title}`); passed++; }
    catch (e) { console.log(`  ❌ ${title}\n     ${e.message}`); failed++; }
}

const attrs = fs.readFileSync(GITATTR, 'utf8');

/** 调 git check-attr，返回 'set' / 'unset' / 'unspecified' */
function exportIgnore(relPath) {
    try {
        const out = execFileSync('git', ['check-attr', 'export-ignore', '--', relPath],
            { cwd: ROOT, encoding: 'utf8' });
        const m = out.match(/export-ignore:\s*(\S+)/);
        return m ? m[1] : 'unspecified';
    } catch (e) {
        throw new Error('git check-attr 失败: ' + e.message);
    }
}

console.log('\n=== 一、.gitattributes 规则文本覆盖 ===\n');

const EXCLUDE_RULES = [
    '.gitattributes', '.gitignore', '.github',
    'core/test', 'scripts', 'deploy/cfproxy-worker', 'core/package-lock.json',
    'node_modules', 'logs', 'scheme', 'server', 'backup', 'wow-plugins',
    'core/temp', 'core/pool', 'core/cache', 'core/jre', 'core/node',
    'core/lan', 'core/tunnel', 'core/down', 'core/wow.yaml',
    'web',
    'docs/RELEASE_POLICY.md', 'docs/other/CF_PROXY.md',
    'docs/other/LAN_TERRACOTTA-TEST-REPORT.md', 'docs/other/MOD_SCHEMAS.md', '.docs-legacy'
];

check(`.gitattributes 含全部 ${EXCLUDE_RULES.length} 条排除规则`, () => {
    const missing = EXCLUDE_RULES.filter(r => !new RegExp('^' + r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s+export-ignore', 'm').test(attrs));
    assert.deepStrictEqual(missing, [], '缺失规则: ' + missing.join(', '));
});

console.log('\n=== 二、git check-attr 属性生效（目录级 set）===\n');

const EXCLUDE_DIRS = ['.github/', 'core/test/', 'web/'];
for (const d of EXCLUDE_DIRS) {
    check(`${d} 被标记 export-ignore（整目录排除）`, () => {
        assert.strictEqual(exportIgnore(d), 'set', `${d} 未标记`);
    });
}

const EXCLUDE_FILES = [
    '.gitattributes', '.gitignore',
    'core/package-lock.json',
    'docs/RELEASE_POLICY.md', 'docs/other/CF_PROXY.md',
    'docs/other/LAN_TERRACOTTA-TEST-REPORT.md', 'docs/other/MOD_SCHEMAS.md',
    'core/wow.yaml', 'core/.deps-hash', 'SHA256SUMS'
];
for (const f of EXCLUDE_FILES) {
    check(`${f} 被标记 export-ignore`, () => {
        assert.strictEqual(exportIgnore(f), 'set', `${f} 未标记`);
    });
}

console.log('\n=== 三、用户需要的项未被误排除 ===\n');

const KEEP_PATHS = [
    'core/src/cli.js', 'core/src/web_service.js', 'core/package.json',
    'core/data/mod_schemas/alexsmobs.json',
    'wow.bat', 'wow.sh', 'update.bat', 'update.sh',
    'README.MD', 'LICENSE',
    'themes/default/index.html', 'themes/default/dashboard.html',
    'docs/COMMANDS.md', 'docs/CONFIG.md', 'docs/QUICKSTART.md', 'docs/TERMS.md',
    'docs/wow.md', 'docs/other/CHANGELOG.md',
    'docs/net/API.md', 'docs/net/WEB_PANEL.md', 'docs/net/LAN_TERRACOTTA.md', 'docs/net/THEMES.md',
    'docs/scheme/SCHEMES.md', 'docs/scheme/SYNC.md', 'docs/scheme/CLONE_CLIENT.md',
    'docs/trouble/TROUBLE_WINDOWS.md', 'docs/other/ANDROID_LIMITATIONS.md', 'docs/other/WOW-EXTENSIONS.md'
];
check(`${KEEP_PATHS.length} 个用户必需项均未被 export-ignore`, () => {
    const wronglyExcluded = KEEP_PATHS.filter(p => exportIgnore(p) === 'set');
    assert.deepStrictEqual(wronglyExcluded, [], '被误排除: ' + wronglyExcluded.join(', '));
});

console.log('\n=== 四、排除项在仓库内仍存在（只是不进包）===\n');

const STILL_EXIST = ['.gitattributes', '.gitignore', 'core/package-lock.json', 'web/index.html', 'core/test/run.js', 'scripts/ci.sh', 'docs/RELEASE_POLICY.md', 'docs/other/CF_PROXY.md'];
check('被排除的开发文件仍保留在仓库中', () => {
    const gone = STILL_EXIST.filter(p => !fs.existsSync(path.join(ROOT, p)));
    assert.deepStrictEqual(gone, [], '仓库内缺失: ' + gone.join(', '));
});

console.log(`\n${failed === 0 ? '✅ 全部通过' : '❌ 存在失败'}：${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
