/**
 * Web 上传进度条回归（V3.9.1；V3.9.1+ 未发版随压缩包迁移更新）
 *   1. file.html：上传改用 XMLHttpRequest + upload.onprogress；有进度条 UI；
 *      onerror/onabort 明确提示「上传失败，请检查网络或重试」；不再用裸 fetch 上传。
 *   2. down.html：压缩包上传改用 XHR + onprogress（0~100%），解压/打包提交任务队列；
 *      失败明确提示。（原 tool.html 的压缩包处理已迁入 down.html）
 *   3. tool.html：新增外置登录配置卡片（auth.enable/server/javaagent）。
 *   4. web/ 与 themes/default/ 双副本逐字节一致。
 *
 * 运行：cd core && node test/upload_progress.test.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..', '..');
const WEB = path.join(ROOT, 'web');
const THEME = path.join(ROOT, 'themes', 'default');

let passed = 0, failed = 0;
function check(name, fn) {
    try { fn(); passed++; console.log(`  ✅ ${name}`); }
    catch (e) { failed++; console.log(`  ❌ ${name}\n     ${e.message}`); }
}
function read(p) { return fs.readFileSync(p, 'utf8'); }

console.log('\n=== Web 上传进度条回归 ===\n');

// ---------- file.html ----------
check('file.html 有上传进度条容器（label/pct/fill）', () => {
    const s = read(path.join(WEB, 'file.html'));
    for (const id of ['upload-progress', 'upload-progress-label', 'upload-progress-pct', 'upload-progress-fill']) {
        assert(s.includes(`id="${id}"`), `缺进度条元素: ${id}`);
    }
});

check('file.html uploadFiles 用 XMLHttpRequest 而非裸 fetch', () => {
    const s = read(path.join(WEB, 'file.html'));
    const seg = s.slice(s.indexOf('function uploadFiles'), s.indexOf('function uploadFiles') + 3200);
    assert(/new XMLHttpRequest\(\)/.test(seg), 'uploadFiles 未用 XHR');
    assert(/xhr\.upload\.onprogress/.test(seg), '未监听 upload.onprogress');
    assert(!/fetch\('\/api\/upload'/.test(seg), 'uploadFiles 仍用裸 fetch');
});

check('file.html 上传进度按 loaded/total 计算百分比', () => {
    const s = read(path.join(WEB, 'file.html'));
    const seg = s.slice(s.indexOf('function uploadFiles'), s.indexOf('function uploadFiles') + 3200);
    assert(/e\.loaded\s*\/\s*e\.total/.test(seg), '未按 loaded/total 计算');
    assert(/fillEl\.style\.width/.test(seg) && /pctEl\.textContent/.test(seg), '未更新进度条与百分比');
});

check('file.html onerror/onabort 明确提示失败', () => {
    const s = read(path.join(WEB, 'file.html'));
    const seg = s.slice(s.indexOf('function uploadFiles'), s.indexOf('function uploadFiles') + 3200);
    assert(/xhr\.onerror/.test(seg) && /xhr\.onabort/.test(seg), '缺 onerror/onabort');
    assert(/上传失败，请检查网络或重试/.test(seg), '缺指定失败提示语');
});

// ---------- down.html（压缩包处理，从 tool.html 迁入） ----------
check('down.html 有 🗜️ 压缩包 Tab 与上传/进度条 UI', () => {
    const s = read(path.join(WEB, 'down.html'));
    assert(/data-tab="archive"/.test(s), '缺压缩包 Tab 按钮');
    assert(s.includes('id="tab-archive"'), '缺压缩包 Tab 内容');
    for (const id of ['arc-upload-area', 'arc-file-input', 'arc-progress', 'arc-progress-fill', 'arc-status']) {
        assert(s.includes(`id="${id}"`), `缺进度条元素: ${id}`);
    }
});

check('down.html uploadArchive 上传用 XHR + upload.onprogress（0~100%）', () => {
    const s = read(path.join(WEB, 'down.html'));
    const at = s.indexOf('function uploadArchive');
    const seg = s.slice(at, at + 2400);
    assert(/new XMLHttpRequest\(\)/.test(seg), '未用 XHR');
    assert(/xhr\.upload\.onprogress/.test(seg), '未监听 upload.onprogress');
    assert(/e\.loaded \/ e\.total \* 100/.test(seg), '上传进度未映射到 0~100%');
    assert(!/fetch\('\/api\/upload'/.test(seg), '仍用裸 fetch');
});

check('down.html 解压/打包提交任务队列（apiTask archive）', () => {
    const s = read(path.join(WEB, 'down.html'));
    assert(/apiTask\('archive extract'/.test(s), '解压未提交 archive extract 任务');
    assert(/apiTask\('archive pack'/.test(s), '打包未提交 archive pack 任务');
});

check('down.html 上传失败提示「上传失败，请检查网络或重试」', () => {
    const s = read(path.join(WEB, 'down.html'));
    const at = s.indexOf('function uploadArchive');
    const seg = s.slice(at, at + 2400);
    assert(/上传失败，请检查网络或重试/.test(seg), '缺指定失败提示语');
    assert(/xhr\.onerror/.test(seg) && /xhr\.onabort/.test(seg), '缺 onerror/onabort');
});

// ---------- tool.html（外置登录配置） ----------
check('tool.html 新增外置登录配置卡片（auth.*）', () => {
    const s = read(path.join(WEB, 'tool.html'));
    assert(/外置登录配置/.test(s), '缺外置登录配置标题');
    for (const id of ['auth-enable', 'auth-server', 'auth-javaagent', 'auth-save-btn']) {
        assert(s.includes(`id="${id}"`), `缺配置元素: ${id}`);
    }
    assert(/'auth\.enable'/.test(s) && /'auth\.server'/.test(s) && /'auth\.javaagent'/.test(s),
        '未读写 auth.* 配置键');
    assert(/apiPost\('\/api\/config\/batch'/.test(s), '未通过 /api/config/batch 保存');
});

check('tool.html 已移除旧压缩包处理（extractArchive / packCurrentScheme）', () => {
    const s = read(path.join(WEB, 'tool.html'));
    assert(!/extractArchive/.test(s), '仍有 extractArchive 残留');
    assert(!/packCurrentScheme/.test(s), '仍有 packCurrentScheme 残留');
});

// ---------- 双副本 ----------
check('file.html / tool.html 双副本逐字节一致', () => {
    for (const f of ['file.html', 'tool.html']) {
        assert.strictEqual(read(path.join(WEB, f)), read(path.join(THEME, f)), `双副本不一致: ${f}`);
    }
});

console.log(`\n结果：✅ ${passed} 通过，❌ ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
