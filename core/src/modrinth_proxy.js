/**
 * Modrinth 镜像代理（P0：国内加速）
 * ----------------------------------------------------------------
 * 只用一件事解释本模块：用户可在 wow.yaml 的 download.modrinth_proxy 填一个
 * 社区镜像根地址（如 https://mod.mcimirror.top），本模块负责把代码里所有
 * Modrinth 官方域名（API 与 CDN）改写到该镜像，从而绕开国内 IP 限速。
 *
 * 设计红线：
 *   1. 默认空 = 完全不改任何 URL，行为与从前逐字节一致（零回归风险）。
 *   2. 只做 host 前缀替换，路径/查询参数原样保留，避免镜像路径约定差异。
 *   3. 环境变量 WOW_MODRINTH_BASE / WOW_MODRINTH_PROXY 优先级更高，便于测试与临时覆盖：
 *      - WOW_MODRINTH_PROXY：等价于 download.modrinth_proxy
 *      - WOW_MODRINTH_BASE ：直接覆盖 API base（sync_modrinth.js 历史兼容）
 *   4. 支持三种镜像形态，按需自动选择最合适的一种：
 *      a) 完整 API base 镜像（URL 里带 /v2，如 https://mirror.example.com/v2）
 *         → API 请求直接用它；CDN 仍替换为镜像根。
 *      b) 通用镜像根（如 https://mod.mcimirror.top）
 *         → API 用 <root>/v2（多数社区镜像把 /v2 挂在根下），CDN 用 <root>。
 *      c) 用户填的是带 /api/v2 之类前缀：同样按 b) 处理，仅在 root 已含 /v2 时不重复追加。
 */

const config = require('./config');

const OFFICIAL_API = 'https://api.modrinth.com';
const OFFICIAL_CDN = 'https://cdn.modrinth.com';

function trimSlash(s) {
    return String(s || '').replace(/\/+$/, '');
}

/**
 * 读取用户配置的镜像根地址。空 = 未启用镜像。
 * 环境变量优先，便于测试与临时覆盖。
 */
function getProxyRoot() {
    const env = process.env.WOW_MODRINTH_PROXY;
    if (env && String(env).trim()) return trimSlash(String(env).trim());
    const cfg = config.getConfig('download.modrinth_proxy', '');
    if (!cfg || !String(cfg).trim()) return '';
    return trimSlash(String(cfg).trim());
}

/**
 * 取 Modrinth API base。
 * - 若 WOW_MODRINTH_BASE 显式设置，原样返回（历史兼容，优先级最高）。
 * - 若配置了镜像：镜像根已含 /v2 则直接用，否则追加 /v2。
 * - 否则返回官方 https://api.modrinth.com/v2。
 */
function apiBase() {
    if (process.env.WOW_MODRINTH_BASE && String(process.env.WOW_MODRINTH_BASE).trim()) {
        return trimSlash(String(process.env.WOW_MODRINTH_BASE).trim());
    }
    const root = getProxyRoot();
    if (!root) return OFFICIAL_API + '/v2';
    return /\/v2$/.test(root) ? root : root + '/v2';
}

/**
 * 把一个 Modrinth URL（API 或 CDN 返回的文件直链）按镜像配置改写。
 * - 未配镜像 → 原样返回。
 * - 官方 API host → 镜像根（保留 /v2 之后路径）。
 * - 官方 CDN host → 镜像根（保留 /data/... 路径）。
 * - 非官方域名 → 原样返回（不碰第三方链接）。
 */
function rewriteUrl(url) {
    if (!url || typeof url !== 'string') return url;
    const root = getProxyRoot();
    if (!root) return url;
    try {
        if (url.startsWith(OFFICIAL_API)) {
            return root + url.slice(OFFICIAL_API.length);
        }
        if (url.startsWith(OFFICIAL_CDN)) {
            return root + url.slice(OFFICIAL_CDN.length);
        }
    } catch (e) { /* 异常时原样返回 */ }
    return url;
}

/**
 * 判断当前是否启用了镜像（供诊断/日志用）。
 */
function isEnabled() {
    return !!getProxyRoot();
}

module.exports = {
    apiBase,
    rewriteUrl,
    isEnabled,
    getProxyRoot,
    OFFICIAL_API,
    OFFICIAL_CDN
};
