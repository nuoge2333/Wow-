/**
 * 配置写入合并 + 前端防抖回归（P0 中央集权）
 *   1. config.applyConfigBatch：一批 patch 一次 load + 一次 save（calls=1）；
 *   2. web_service 两个写入口都走 applyConfigBatch（不再散落 setConfigs）；
 *   3. set.html / tool.html 保存按钮走 withSaveDebounce（300ms + 在途锁）；
 *   4. 双副本一致。
 *
 * 运行：cd core && node test/config_save_debounce.test.js
 */
const fs = require('fs-extra');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..', '..');
const SRC = path.join(__dirname, '..', 'src');

let passed = 0, failed = 0;
function check(title, fn) {
    try { fn(); console.log(`  ✅ ${title}`); passed++; }
    catch (e) { console.log(`  ❌ ${title}\n     ${e.message}`); failed++; }
}

console.log('\n— 1. 后端批量写入口 —');
check('applyConfigBatch 一次调用写多键统计 calls=1', () => {
    const tmp = path.join(require('os').tmpdir(), 'wow_batch_' + process.pid + '.yaml');
    try { fs.unlinkSync(tmp); } catch (e) {}
    process.env.WOW_CONFIG_FILE = tmp;
    // 用子进程隔离 CONFIG_FILE（模块加载期即固定）
    const { spawnSync } = require('child_process');
    const code = `
      const c = require(${JSON.stringify(path.join(SRC, 'config.js'))});
      c._resetBatchStats();
      c.applyConfigBatch({'auth.enable':true,'auth.server':'https://x','auth.javaagent':null});
      const s = c.getBatchStats();
      process.stdout.write(JSON.stringify(s));
    `;
    const r = spawnSync(process.execPath, ['-e', code], {
        env: Object.assign({}, process.env, { WOW_CONFIG_FILE: tmp }),
        encoding: 'utf8'
    });
    assert.strictEqual(r.status, 0, r.stderr);
    const stats = JSON.parse(r.stdout);
    assert.strictEqual(stats.calls, 1, '应为一次落盘');
    assert.strictEqual(stats.lastKeys, 3, '一批应含 3 键');
    try { fs.unlinkSync(tmp); } catch (e) {}
});

console.log('\n— 2. 后端写入口统一 —');
const webSrc = fs.readFileSync(path.join(SRC, 'web_service.js'), 'utf8');
check('/api/config/batch 走 applyConfigBatch', () => {
    assert.ok(/app\.post\('\/api\/config\/batch'[\s\S]{0,900}?config\.applyConfigBatch/.test(webSrc),
        'batch 写入口未走 applyConfigBatch');
});
check('整份配置 POST 走 applyConfigBatch', () => {
    assert.ok(/app\.post\('\/api\/config'[\s\S]{0,1400}?config\.applyConfigBatch/.test(webSrc),
        '整份配置写入口未走 applyConfigBatch');
});

console.log('\n— 3. 前端防抖 —');
['set.html', 'tool.html'].forEach(f => {
    check(`${f} 保存按钮走 withSaveDebounce（300ms + 在途锁）`, () => {
        const html = fs.readFileSync(path.join(ROOT, 'web', f), 'utf8');
        assert.ok(/function withSaveDebounce\(impl, wait = 300\)/.test(html), '缺防抖函数');
        assert.ok(/if \(inFlight\) return;/.test(html), '缺在途锁');
        assert.ok(/clearTimeout\(timer\)/.test(html), '缺连点合并');
        assert.ok(/setTimeout\(async \(\) =>/.test(html), '缺延迟执行');
    });
});
check('set.html 保存按钮绑定防抖包装', () => {
    const html = fs.readFileSync(path.join(ROOT, 'web', 'set.html'), 'utf8');
    assert.ok(/save-config-btn'\)\.addEventListener\('click', saveConfigClick\)/.test(html));
    assert.ok(/const saveConfigClick = withSaveDebounce\(saveConfig\)/.test(html));
});
check('tool.html 外置登录保存按钮绑定防抖包装', () => {
    const html = fs.readFileSync(path.join(ROOT, 'web', 'tool.html'), 'utf8');
    assert.ok(/authSaveBtn\.addEventListener\('click', saveAuthClick\)/.test(html));
    assert.ok(/const saveAuthClick = withSaveDebounce\(saveAuthConfig\)/.test(html));
});

console.log('\n— 4. 双副本一致 —');
['set.html', 'tool.html'].forEach(f => {
    check(`web/${f} == themes/default/${f}`, () => {
        const a = fs.readFileSync(path.join(ROOT, 'web', f));
        const b = fs.readFileSync(path.join(ROOT, 'themes', 'default', f));
        assert.ok(a.equals(b), '双副本不一致');
    });
});

console.log(`\n结果：通过 ${passed}，失败 ${failed}`);
process.exit(failed === 0 ? 0 : 1);
