#!/usr/bin/env node
/**
 * 依赖缺失检测（P0 紧急修复 · 2026-12）
 * ------------------------------------------------------------------
 * 只用 Node 内置模块（fs / path），因此可以在 cli.js 顶部、任何第三方
 * require 之前安全加载并先跑一遍。目的：
 *   - 用户拿到源码却忘记 npm install 时，给出一句清楚的人话提示
 *     「请执行 cd core && npm install」，而不是满屏 MODULE_NOT_FOUND 堆栈；
 *   - open 是「自动打开浏览器」用的可选依赖，缺失不阻断启动，只警告降级。
 *
 * 设计成纯函数 + assert 壳，方便单测：
 *   - listDeclared()            从 package.json 读出 dependencies
 *   - findMissing(opt, resolve) 逐个探测，返回 { required, optional }
 *   - formatMessage(missing)    生成人话提示文本
 *   - assert(opts)              主入口调用：必需缺失打印 + process.exit(1)
 */
'use strict';

const fs = require('fs');
const path = require('path');

const PKG_PATH = path.join(__dirname, '..', 'package.json');

// 默认可选依赖：缺失只警告、不阻断（功能自动降级）
const DEFAULT_OPTIONAL = ['open'];

/** 从 package.json 读取所有已声明依赖名；读不到返回空数组（不制造启动故障） */
function listDeclared() {
    try {
        const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
        return Object.keys(pkg.dependencies || {});
    } catch (e) {
        return [];
    }
}

/** 默认解析器：能被 require.resolve 找到即算已安装 */
function resolveOk(name) {
    try { require.resolve(name); return true; } catch (e) { return false; }
}

/**
 * 找出缺失依赖。
 * @param {string[]} optional  视为可选的依赖名（缺失不致命）
 * @param {function} resolver  可注入的解析器 (name)=>boolean，便于测试
 */
function findMissing(optional, resolver) {
    const opt = Array.isArray(optional) ? optional : DEFAULT_OPTIONAL;
    const resolve = typeof resolver === 'function' ? resolver : resolveOk;
    const declared = listDeclared();
    return {
        required: declared.filter(n => !opt.includes(n) && !resolve(n)),
        optional: opt.filter(n => !resolve(n))
    };
}

/** 生成人话提示文本 */
function formatMessage(missing) {
    const lines = [];
    if (missing.required && missing.required.length) {
        lines.push('');
        lines.push('❌ 检测到运行依赖缺失，wow 无法启动：');
        lines.push('   缺失：' + missing.required.join('、'));
        lines.push('   请在 core 目录下执行： npm install');
        lines.push('   （完整命令：cd core && npm install）');
        lines.push('');
    }
    if (missing.optional && missing.optional.length) {
        lines.push('⚠️ 可选依赖未安装（不影响启动，相关功能自动降级）：' + missing.optional.join('、'));
        lines.push('   如需自动打开浏览器，请执行： cd core && npm install');
    }
    return lines.join('\n');
}

/**
 * 主入口调用。
 * @param {object} opts
 * @param {string[]} [opts.optional]   可选依赖列表，默认 ['open']
 * @param {function} [opts.resolver]   注入解析器（测试用）
 * @param {boolean} [opts.noExit]      为 true 时不 process.exit（测试用）
 * @param {function} [opts.write]      注入输出函数 (msg)=>void（测试用）
 * @returns {{ ok:boolean, missing:{required:string[], optional:string[]} }}
 */
function assert(opts = {}) {
    const missing = findMissing(opts.optional, opts.resolver);
    const hasRequired = missing.required.length > 0;
    const hasOptional = missing.optional.length > 0;
    if (!hasRequired && !hasOptional) return { ok: true, missing };

    const msg = formatMessage(missing);
    const write = typeof opts.write === 'function'
        ? opts.write
        : (m) => { try { process.stderr.write(m + '\n'); } catch (e) { console.error(m); } };
    write(msg);

    if (hasRequired && opts.noExit !== true) process.exit(1);
    return { ok: !hasRequired, missing };
}

module.exports = {
    PKG_PATH,
    DEFAULT_OPTIONAL,
    listDeclared,
    resolveOk,
    findMissing,
    formatMessage,
    assert
};
