/**
 * wowAuthGuard() —— Web 面板统一登录闸门
 *
 * 后端新增 web.require_login（默认 false）。false 时静态页与所有 /api/*
 * 都无需 token；true（或面板对外暴露 / 开了隧道被自动强制）时恢复登录页。
 *
 * 页面在启动时 `await wowAuthGuard()`：
 *   true  → 继续渲染；
 *   false → 已跳转 /login.html，后续初始化不要跑。
 *
 * 查询 /api/auth/mode 失败时保守回退到旧的登录检查，避免后端是旧版本时
 * 把本该登录的面板敞开。
 *
 * P0（鉴权过期修复）：
 *   - wowToken.get() 统一读取：优先 sessionStorage，回退 localStorage
 *     （登录页勾选「记住我」后 token 落 localStorage，关标签页也不掉登录）。
 *   - 活跃保活：页面可见且用户近期有操作时，定时调 /api/auth/refresh 静默续期，
 *     只要用户在活跃操作，token 就不会中途突然失效。
 */

// ===== 统一 token 存储：兼容「记住我」的 localStorage 与会话级 sessionStorage =====
const wowToken = (window.wowToken || {
    KEY: 'wow_token',
    REMEMBER_KEY: 'wow_remember',
    get() {
        return sessionStorage.getItem(this.KEY) || localStorage.getItem(this.KEY) || '';
    },
    // remember=true 存 localStorage（长期）；否则只存 sessionStorage（关标签页失效）
    save(token, remember) {
        sessionStorage.setItem(this.KEY, token);
        if (remember) {
            localStorage.setItem(this.KEY, token);
            localStorage.setItem(this.REMEMBER_KEY, '1');
        } else {
            localStorage.removeItem(this.KEY);
            localStorage.removeItem(this.REMEMBER_KEY);
        }
    },
    clear() {
        sessionStorage.removeItem(this.KEY);
        localStorage.removeItem(this.KEY);
        localStorage.removeItem(this.REMEMBER_KEY);
    },
    remembered() {
        return localStorage.getItem(this.REMEMBER_KEY) === '1';
    }
});
window.wowToken = wowToken;

// 兼容旧代码里直接读 sessionStorage 的页面：若 session 无 token 但 localStorage 有（记住我），回填一份。
(function backfillSession() {
    try {
        if (!sessionStorage.getItem('wow_token')) {
            const remembered = localStorage.getItem('wow_token');
            if (remembered) sessionStorage.setItem('wow_token', remembered);
        }
    } catch (e) { /* 存储被禁用时忽略 */ }
})();

// ===== 活跃保活：静默刷新 token，避免活跃操作中途掉登录 =====
(function installKeepAlive() {
    // 仅在顶层窗口启动，避免 iframe 各自开定时器造成并发刷新
    if (window.top !== window) return;
    if (window.__wowKeepAliveInstalled) return;
    window.__wowKeepAliveInstalled = true;

    const TICK_MS = 60 * 1000;        // 每分钟检查一次
    const ACTIVE_WINDOW_MS = 5 * 60 * 1000; // 最近 5 分钟有操作才视为活跃
    let lastActive = Date.now();

    ['click', 'keydown', 'mousemove', 'scroll', 'touchstart'].forEach(evt => {
        window.addEventListener(evt, () => { lastActive = Date.now(); }, { passive: true });
    });

    async function refreshOnce() {
        const token = wowToken.get();
        if (!token) return;
        try {
            const res = await fetch('/api/auth/refresh', {
                method: 'POST',
                headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
                credentials: 'same-origin'
            });
            if (!res.ok) return;
            const data = await res.json();
            if (data && data.success && data.token) {
                wowToken.save(data.token, wowToken.remembered());
            }
        } catch (e) { /* 网络抖动：本次跳过，下个 tick 再试 */ }
    }

    setInterval(() => {
        if (document.hidden) return;
        if (Date.now() - lastActive > ACTIVE_WINDOW_MS) return; // 用户已不活跃，不续期（让其自然过期）
        refreshOnce();
    }, TICK_MS);
})();

async function wowAuthGuard() {
    let requireLogin = true;
    try {
        const res = await fetch('/api/auth/mode', { credentials: 'same-origin' });
        if (res.ok) {
            const mode = await res.json();
            requireLogin = mode.require_login !== false;
        }
    } catch (e) {
        // 取不到 mode：按「需要登录」处理（保守）
    }
    if (!requireLogin) return true;   // 完全免登录

    const token = wowToken.get();
    if (!token) {
        window.location.href = '/login.html';
        return false;
    }
    try {
        const res = await fetch('/api/auth/verify', {
            headers: { 'Authorization': 'Bearer ' + token },
            credentials: 'same-origin'
        });
        const data = await res.json();
        if (!data.valid) {
            wowToken.clear();
            window.location.href = '/login.html';
            return false;
        }
        return true;
    } catch (e) {
        // 网络异常：不误清 token（可能是临时断网），但保守跳登录页
        window.location.href = '/login.html';
        return false;
    }
}
