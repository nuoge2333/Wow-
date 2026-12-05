/**
 * Web 上传进度条回归（V3.9.1）
 *   1. file.html：上传改用 XMLHttpRequest + upload.onprogress；有进度条 UI；
 *      onerror/onabort 明确提示「上传失败，请检查网络或重试」；不再用裸 fetch 上传。
 *   2. tool.html：解压上传同样用 XHR + onprogress（0~50% 上传、50~100% 解压）；失败明确提示。
 *   3. web/ 与 themes/default/ 双副本逐字节一致。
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

// ---------- tool.html ----------
check('tool.html extractArchive 上传用 XHR + upload.onprogress', () => {
    const s = read(path.join(WEB, 'tool.html'));
    const seg = s.slice(s.indexOf('async function extractArchive'), s.indexOf('async function extractArchive') + 3200);
    assert(/new XMLHttpRequest\(\)/.test(seg), '未用 XHR');
    assert(/xhr\.upload\.onprogress/.test(seg), '未监听 upload.onprogress');
    assert(!/fetch\('\/api\/upload'/.test(seg), '仍用裸 fetch');
});

check('tool.html 上传阶段占 0~50%，解压阶段 50~100%', () => {
    const s = read(path.join(WEB, 'tool.html'));
    const seg = s.slice(s.indexOf('async function extractArchive'), s.indexOf('async function extractArchive') + 3200);
    assert(/e\.loaded \/ e\.total \* 50/.test(seg), '上传进度未映射到 0~50%');
    assert(/Math\.min\(50/.test(seg), '未限制上限 50%');
});

check('tool.html 失败提示「上传失败，请检查网络或重试」', () => {
    const s = read(path.join(WEB, 'tool.html'));
    const seg = s.slice(s.indexOf('async function extractArchive'), s.indexOf('async function extractArchive') + 3200);
    assert(/上传失败，请检查网络或重试/.test(seg), '缺指定失败提示语');
    assert(/xhr\.onerror/.test(seg), '缺 onerror');
});

// ---------- 双副本 ----------
check('file.html / tool.html 双副本逐字节一致', () => {
    for (const f of ['file.html', 'tool.html']) {
        assert.strictEqual(read(path.join(WEB, f)), read(path.join(THEME, f)), `双副本不一致: ${f}`);
    }
});

console.log(`\n结果：✅ ${passed} 通过，❌ ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
