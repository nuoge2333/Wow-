/**
 * 主题包管理模块（简化版，无密钥校验）
 * - 安装/列出/切换/删除主题包
 * - 每次切换时弹出警告确认
 * - 主题包格式：ZIP 压缩包，必须包含 theme.json
 */

const fs = require('fs-extra');
const path = require('path');
const utils = require('./utils');
const config = require('./config');

class ThemeManager {
    constructor() {
        this.themesDir = utils.resolvePath('../themes');
        this.webDir = utils.resolvePath('../web');
        this.config = config;
    }

    /**
     * 安装主题包
     */
    async install(sourcePath, existingRl) {
        const tempDir = path.join(this.themesDir, '.temp_' + Date.now());
        fs.ensureDirSync(tempDir);

        try {
            console.log(`📦 安装主题包: ${sourcePath}`);

            // 解压到临时目录
            await this._extractZip(sourcePath, tempDir);

            // 读取主题元数据
            const metaPath = path.join(tempDir, 'theme.json');
            if (!fs.existsSync(metaPath)) {
                throw new Error('主题包缺少 theme.json 文件');
            }
            const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));

            // 验证必需字段
            this._validateThemeMeta(meta);

            // 安装主题
            const themeName = meta.name || path.basename(sourcePath, '.zip');
            const installPath = path.join(this.themesDir, themeName);
            
            if (fs.existsSync(installPath)) {
                const overwrite = await this._askConfirm(`主题 ${themeName} 已存在，是否覆盖？ (y/N): `, existingRl);
                if (overwrite.toLowerCase() !== 'y') {
                    console.log('安装已取消');
                    fs.removeSync(tempDir);
                    return null;
                }
                fs.removeSync(installPath);
            }

            fs.copySync(tempDir, installPath);
            fs.removeSync(tempDir);

            console.log(`✅ 主题包安装完成: ${themeName}`);
            console.log(`  作者: ${meta.author}`);
            console.log(`  版本: ${meta.version}`);
            console.log(`  兼容: wow ${meta.compatible}`);

            return meta;

        } catch (e) {
            fs.removeSync(tempDir);
            throw e;
        }
    }

    /**
     * 解压 ZIP
     */
    _extractZip(zipPath, destDir) {
        return new Promise((resolve, reject) => {
            const AdmZip = require('adm-zip');
            try {
                const zip = new AdmZip(zipPath);
                zip.extractAllTo(destDir, true);
                resolve();
            } catch (e) {
                reject(new Error(`解压 ZIP 失败: ${e.message}`));
            }
        });
    }

    /**
     * 验证主题元数据
     */
    _validateThemeMeta(meta) {
        const required = ['author', 'name', 'version', 'compatible', 'description'];
        for (const field of required) {
            if (!meta[field]) {
                throw new Error(`主题包缺少必需字段: ${field}`);
            }
        }

        // 检查兼容版本（仅警告，不阻断）
        const currentVersion = '3.0.0';
        if (meta.compatible !== currentVersion) {
            console.warn(`⚠️ 主题包兼容版本 ${meta.compatible}，当前 wow 版本 ${currentVersion}`);
            console.warn('继续安装可能导致问题');
        }
    }

    /**
     * 询问确认
     *
     * existingRl 由调用方（交互菜单 / TUI）传入时直接复用；
     * 否则走 stdin_session 的临时租约——它与已有的任何消费者互斥，
     * 绝不会再造出第二个 readline 抢同一批字节。
     */
    async _askConfirm(prompt, existingRl) {
        if (existingRl) {
            return new Promise((resolve) => {
                existingRl.question(prompt, (answer) => resolve(answer));
            });
        }
        const stdinSession = require('./stdin_session');
        return stdinSession.ask(prompt);
    }

    /**
     * 列出已安装的主题
     */
    list() {
        if (!fs.existsSync(this.themesDir)) {
            console.log('没有主题包');
            return [];
        }

        const themes = fs.readdirSync(this.themesDir);
        const result = [];
        const currentTheme = config.getConfig('web.theme', 'default');

        for (const name of themes) {
            // 更新事务期间的备份目录 / 临时目录不应当作主题展示
            if (name.startsWith('.') || name.endsWith('_bak')) continue;
            const themePath = path.join(this.themesDir, name);
            if (fs.statSync(themePath).isDirectory()) {
                const metaPath = path.join(themePath, 'theme.json');
                let meta = null;
                try {
                    meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
                } catch (e) {
                    // 无元数据
                }
                result.push({
                    name,
                    active: name === currentTheme,
                    author: meta?.author || '未知',
                    version: meta?.version || '未知',
                    description: meta?.description || '无描述',
                    has_meta: !!meta,
                    // V3.9.0 主题更新：透出更新源，供 Web 面板判断是否显示「检查更新」按钮
                    update_url: meta?.update_url || null,
                    compatible: meta?.compatible || null
                });
            }
        }

        return result;
    }

    /**
     * 切换主题（带警告）
     * @param {string} name 主题名
     * @param {readline.Interface} [existingRl] TUI 传入的共享 readline
     * @param {object} [opts] 选项
     * @param {boolean} [opts.assumeYes] 跳过交互确认（Web 面板非 TTY 场景，前端已有确认弹窗）
     */
    async switch(name, existingRl, opts = {}) {
        const themePath = path.join(this.themesDir, name);
        if (!fs.existsSync(themePath)) {
            throw new Error(`主题 ${name} 不存在`);
        }

        // 每次切换都弹出警告
        console.warn('⚠️ =================== 安全警告 ===================');
        console.warn('⚠️ 您正在切换主题包！');
        console.warn('⚠️ 主题包由第三方提供，可能包含恶意代码。');
        console.warn('⚠️ 请确保您信任此主题包的来源。');
        console.warn('⚠️ =================================================');

        // 非交互（Web / 脚本）场景：前端/调用方已确认过，跳过 stdin 确认。
        // 注意必须完全不调用 _askConfirm——子进程 stdin 非 TTY 时它会立即拿到空值，
        // 导致「切换已取消」而被误判成成功（曾使 Web 主题切换静默失效）。
        if (!opts.assumeYes) {
            const confirm = await this._askConfirm('是否继续切换主题？ (y/N): ', existingRl);
            if (String(confirm).toLowerCase() !== 'y') {
                console.log('切换已取消');
                return false;
            }
        }

        // 验证主题完整性
        const metaPath = path.join(themePath, 'theme.json');
        if (!fs.existsSync(metaPath)) {
            console.warn('警告: 主题缺少 theme.json，可能不完整');
        } else {
            const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
            console.log(`切换主题: ${meta.name || name}`);
            console.log(`  作者: ${meta.author || '未知'}`);
            console.log(`  版本: ${meta.version || '未知'}`);
        }

        // 更新配置
        config.setConfig('web.theme', name);
        console.log(`✅ 主题已切换: ${name}`);

        // 复制到 web/ 目录
        this._applyTheme(name);
        return true;
    }

    /**
     * 应用主题到 web/ 目录
     */
    _applyTheme(name) {
        const themePath = path.join(this.themesDir, name);
        const webPath = this.webDir;

        if (fs.existsSync(webPath)) {
            fs.removeSync(webPath);
        }
        fs.ensureDirSync(webPath);
        fs.copySync(themePath, webPath);
        console.log(`主题 ${name} 已应用到 Web 服务`);
    }

    /**
     * 删除主题
     */
    delete(name) {
        const currentTheme = config.getConfig('web.theme', 'default');
        if (name === currentTheme) {
            console.log(`当前主题 ${name} 正在使用，请先切换`);
            return;
        }

        const themePath = path.join(this.themesDir, name);
        if (!fs.existsSync(themePath)) {
            console.log(`主题 ${name} 不存在`);
            return;
        }

        fs.removeSync(themePath);
        console.log(`主题 ${name} 已删除`);
    }

    /**
     * 获取主题信息
     */
    getInfo(name) {
        const themePath = path.join(this.themesDir, name);
        if (!fs.existsSync(themePath)) {
            throw new Error(`主题 ${name} 不存在`);
        }

        const metaPath = path.join(themePath, 'theme.json');
        let meta = {};
        try {
            meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        } catch (e) {
            // 无元数据
        }

        return {
            name,
            path: themePath,
            author: meta.author || '未知',
            version: meta.version || '未知',
            compatible: meta.compatible || '未知',
            description: meta.description || '无描述',
            update_url: meta.update_url || null
        };
    }

    /**
     * V3.9.0：检查主题是否有新版本（只读，不修改任何文件）。
     * 真正实现在 theme_updater.js，这里保持薄委托，避免本模块膨胀。
     */
    async checkUpdate(name, opts = {}) {
        const ThemeUpdater = require('./theme_updater');
        return new ThemeUpdater(this, opts).checkUpdate(name);
    }

    /**
     * V3.9.0：检查并更新单个主题（事务化，失败自动回滚）。
     * @returns {{name, updated:boolean, reason?:string, from?:string, to?:string}}
     */
    async update(name, opts = {}) {
        const ThemeUpdater = require('./theme_updater');
        return new ThemeUpdater(this, opts).update(name, opts);
    }
}

module.exports = ThemeManager;