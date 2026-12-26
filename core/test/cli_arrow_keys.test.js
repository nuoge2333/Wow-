/**
 * CLI 左右键光标移动与 Linux 转义符修复测试
 *
 * 覆盖：
 *   - stdin_session.makeRl 在 TTY + TERM=dumb 下规范化 TERM（恢复方向键解码）
 *   - tui.askLine 真 TTY 用 terminal:true（不再把 \x1B[D / \x1B[C 写进行缓冲）
 *   - 创建 terminal:true 的 readline 前先退出 raw 模式（避免 11/33 双回显）
 *   - 真 TTY（pty）：REPL / TERM=dumb REPL / TUI 二级菜单问答三种场景
 *     输入 abc + 左键 + X，断言得到 abXc 且无 \x1B[D 转义符污染、无双回显
 *
 * 运行：cd core && node test/cli_arrow_keys.test.js
 */
const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const src = (f) => fs.readFileSync(path.join(ROOT, 'src', f), 'utf8');
const tuiSrc = src('tui.js');
const stdinSrc = src('stdin_session.js');

let passed = 0, failed = 0;
function check(title, fn) {
    try {
        fn();
        passed++;
        console.log(`  ✅ ${title}`);
    } catch (e) {
        failed++;
        console.log(`  ❌ ${title}: ${e.message}`);
    }
}

const PY = `
import os, pty, select, time, signal, sys, base64
signal.alarm(30)
mode, term, core_dir, cfg = sys.argv[1:5]
env = os.environ.copy()
env['WOW_CONFIG_FILE'] = cfg
env['TERM'] = term
pid, fd = pty.fork()
if pid == 0:
    os.chdir(core_dir)
    os.execvpe('node', ['node', 'src/cli.js'] + (['L'] if mode == 'repl' else []), env)

def drain(t):
    out = b''
    end = time.time() + t
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.08)
        if r:
            try: c = os.read(fd, 4096)
            except OSError: break
            if not c: break
            out += c
    return out

all_out = drain(1.6)
if mode == 'menu_ask':
    for s in [b'\\r', b'Y', b'10', b'\\r', b'download.retry\\r']:
        os.write(fd, s)
        all_out += drain(0.5)
for s in [b'abc', b'\\x1b[D', b'X', b'\\r']:
    os.write(fd, s)
    all_out += drain(0.45)
try: os.kill(pid, signal.SIGKILL)
except Exception: pass
os.close(fd)
print('PROBE_B64=' + base64.b64encode(all_out).decode('ascii'))
`;

function runPty(mode, term, cfg) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wow_arrow_py_'));
    const pyFile = path.join(tmp, 'probe.py');
    fs.writeFileSync(pyFile, PY, 'utf8');
    try {
        const r = spawnSync('python3', [pyFile, mode, term, ROOT, cfg], {
            encoding: 'utf8', timeout: 45000
        });
        if (r.status !== 0) throw new Error(`pty 探针失败: ${r.stderr || r.error}`);
        const m = String(r.stdout).match(/PROBE_B64=([A-Za-z0-9+/=]+)/);
        if (!m) throw new Error('pty 探针未输出 PROBE_B64');
        return Buffer.from(m[1], 'base64').toString('utf8');
    } finally {
        fs.removeSync(tmp);
    }
}

console.log('\n[1] 静态约束');
check('stdin_session.makeRl 在 TTY + TERM=dumb 下规范化 TERM', () => {
    assert.ok(/function normalizeTerminalForReadline\(\)/.test(stdinSrc));
    assert.ok(/process\.stdin\.isTTY && process\.env\.TERM === 'dumb'/.test(stdinSrc));
    assert.ok(/process\.env\.TERM = 'xterm'/.test(stdinSrc));
    const i = stdinSrc.indexOf('function makeRl(');
    assert.ok(stdinSrc.slice(i, i + 120).includes('normalizeTerminalForReadline()'));
});

check('tui.askLine 真 TTY 用 terminal:true，先退出 raw 再创建', () => {
    const m = tuiSrc.match(/function askLine[\s\S]*?\n\}/);
    assert.ok(m, '未找到 askLine');
    assert.ok(/const tty = Boolean\(stdin\.isTTY/.test(m[0]));
    assert.ok(/terminal: tty/.test(m[0]));
    const exitRaw = m[0].indexOf('stdin.setRawMode(false)');
    const acquire = m[0].indexOf("acquireSync('tui.askLine'");
    assert.ok(exitRaw > 0 && acquire > exitRaw, 'setRawMode(false) 必须在 acquireSync 之前');
});

check('tui.askLine 仅非 TTY 补换行（真 TTY 由 readline 自己换行）', () => {
    const m = tuiSrc.match(/function askLine[\s\S]*?\n\}/);
    assert.ok(m && /if \(!tty\) \{[\s\S]*?stdout\.write\('\\n'\)/.test(m[0]));
});

console.log('\n[2] 真 TTY（pty）端到端');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wow_arrow_cfg_'));
const CFG = path.join(TMP, 'wow.yaml');

function assertArrowWorks(out, label) {
    assert.ok(out.includes('\x1b[1D'), `${label}: 未发出光标左移序列（方向键被吞或转成了转义符）`);
    assert.ok(out.includes('abXc'), `${label}: 光标未真正左移并插入 X`);
    assert.ok(!out.includes('abc\x1b[D') && !out.includes('\x1b[DX'),
        `${label}: 行缓冲出现 \\x1B[D 转义符`);
}

const hasPy = spawnSync('python3', ['--version'], { encoding: 'utf8' }).status === 0;
if (!hasPy || process.platform !== 'linux') {
    console.log('  [SKIP] 非 Linux 或无 python3，跳过 pty 动态用例');
} else {
    check('REPL（TERM=xterm-256color）：abc + 左键 + X → abXc', () => {
        assertArrowWorks(runPty('repl', 'xterm-256color', CFG), 'REPL');
    });
    check('REPL（TERM=dumb）：方向键仍可移动光标', () => {
        assertArrowWorks(runPty('repl', 'dumb', CFG), 'REPL-dumb');
    });
    check('TUI 二级菜单问答：方向键生效、不吐转义符、无双回显', () => {
        const out = runPty('menu_ask', 'xterm-256color', CFG);
        assertArrowWorks(out, 'menu_ask');
        assert.strictEqual(out.split('abc').length - 1, 1, '出现双回显（abc 被打印两次）');
    });
}

fs.removeSync(TMP);
console.log(`\n结果: ${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
