## `README.md`

# 🎮 wow~

> Minecraft 服务器管理工具

**wow~** 是一个轻量级的 Minecraft 服务器管理工具，专为 **纯终端环境** 和 **远程管理** 场景设计。它同时提供命令行界面 (CLI) 和 Web 管理面板，支持模板模式的多实例方案管理，让你轻松管理多个服务器实例。

> 📌 **命令引导词说明（重要）**
> 本文档中所有以 `wow` 开头的命令（如 `wow server start`）都是**简写**，实际执行时请按你的操作系统替换为对应的启动脚本：
>
> | 操作系统 | 文档写法 | 实际执行 |
> |----------|----------|----------|
> | **Linux / macOS** | `wow server start` | `./wow.sh server start` |
> | **Windows** | `wow server start` | `wow.bat server start` |
>
> 下文所有文档（QUICKSTART / COMMANDS / CONFIG 等）均遵循同一约定。

---

## ✨ 特性

- 🚀 **CLI + Web 双模式**：命令行高效操作，Web 面板可视化管理
- 📦 **模板模式方案管理**：智能资源共享，自动判定 `minimal` / `partial` / `full` 状态
- 🔌 **模组与插件管理**：支持 Forge / Fabric / NeoForge / Quilt 模组，Bukkit / Spigot / Paper 插件
- 📥 **整合包安装**：一键安装客户端整合包（含自动测试与不兼容模组清理）
- 🎨 **主题包系统**：用户可完全替换 Web 界面，支持 ZIP 安装与切换
- 🧩 **wow扩展系统**：通过 `extension.json` + `index.js` 扩展新 CLI 命令，代码放 `wow-extensions/`；wow扩展与主程序同进程同权限（非沙箱），首次启用需信任确认，内容改动后需重新确认
- 🤖 **AI 日志分析**：对接 OpenAI/兼容 API，自动分析服务器错误并给出建议
- 📧 **邮件通知**：登录验证码、崩溃报告、定时日志摘要（SMTP，15 分钟限流）
- 🔐 **外置登录**：自动下载并注入 `authlib-injector`，支持 LittleSkin 等第三方认证
- ☕ **JRE 自动管理**：按需下载对应版本的 JRE，无需用户手动安装
- 📦 **便携式设计**：无需安装，解压即用，自带 Node.js 便携版（首次启动自动下载）

---

## 🚀 快速开始

### 1. 下载与解压

```bash
# 解压到任意目录（文件名随版本变化，以实际下载到的为准）
unzip wow-<版本号>.zip
cd wow
```

### 2. 运行启动脚本

```bash
# Windows
wow.bat

# Linux / macOS
chmod +x wow.sh
./wow.sh
```

> 💡 **更新**: 运行 `./update.sh` (Linux/macOS) 或 `update.bat` (Windows) 自动升级到最新版
>
> 升级前会自动备份代码（`backup/`，保留最近 3 份）；新版有问题时
> `./update.sh --rollback`（Windows：`update.bat --rollback`）可一键退回，
> `--list` 查看可用备份。

### 3. 初始化环境

```bash
wow init
```

### 4. 安装服务器

```bash
# 创建方案 = 下载核心 + 建目录 + 激活（唯一的核心安装入口）
wow scheme create myserver --type paper --version 1.20.1

# 其他核心同理，类型用 --type 指定
wow scheme create modded --type mohist --version 1.20.1 -b 346
```

> ⚠️ **V3.5.2 起 `install` 不再安装服务端核心**。`wow install vanilla 1.20.1` 只会提示你改用
> `scheme create`；`install` 现在只剩两件事：下载任意 URL 文件（`wow install https://... -o 路径`）
> 和隐藏彩蛋 `wow install party`。

### 5. 启动服务器

```bash
wow server start --memory 4G
```

### 6. 打开 Web 面板

```bash
wow web start
# 浏览器访问 http://localhost:8080
```

---

## 📋 命令概览

| 类别 | 命令 |
|------|------|
| 数字选择菜单 | `wow`（无参数直接进入） |
| 长命令模式 | `L [命令...]`（无参进 REPL，带参执行单条） |
| 服务器管理 | `server start/stop/kill/restart/status` |
| 方案管理 (模板模式) | `scheme create/list/switch/delete/info/status/pull/prune` |
| 资源池 | `pool stats` |
| 模组管理 | `mod remove/list/toggle/sync` |
| 整合包 | `pack install/generate` |
| 主题包 | `theme install/list/switch/delete/info` |
| Web 面板 | `web start/stop/status/tunnel` |
| 联机 / 内网穿透 | `lan host/stop/status` |
| 日志与 AI | `logs tail/analyze/report` |
| 配置管理 | `config wow/server/white/mods/server-list/server-quick/server-reset` |
| 邮件 | `mail test/send-code/crash` |
| 工具 | `down`、`install`（**仅 URL 下载与彩蛋，不再装核心**） |

> 完整命令参考请查看 [docs/COMMANDS.md](docs/COMMANDS.md)

---

## 📂 项目结构

```
wow/
├── core/                     # 核心代码
│   ├── src/                  # 源代码
│   ├── pool/                 # 资源池 (核心/模组/插件，跨方案共享)
│   ├── lan/                  # 陶瓦联机二进制 (首次使用时自动下载)
│   ├── wow.yaml              # 配置文件
│   └── package.json          # 依赖
├── scheme/                   # 方案目录（每个方案一个子目录，即服务器运行目录）
│   └── <方案名>/             # 含核心 jar、mods/、plugins/、world/、server.properties、scheme.yaml
├── web/                      # Web 面板前端（实际生效的前端资源）
├── themes/                   # 主题包目录
├── wow-extensions/           # wow扩展目录
├── wow.bat / wow.sh          # 启动脚本
├── update.bat / update.sh    # 更新脚本
└── docs/                     # 文档
```

> **说明**：V3.5.2 起方案目录由 `core/schemes/` 迁移至根目录 `scheme/`，
> 且不再复制到 `server/`——服务器直接在各方案目录内运行。

---

## 📖 文档

- [快速开始](docs/QUICKSTART.md)
- [完整命令参考](docs/COMMANDS.md)
- [方案管理详解 (模板模式)](docs/scheme/SCHEMES.md)
- [主题包开发指南](docs/net/THEMES.md)
- [wow扩展开发指南](docs/other/WOW-EXTENSIONS.md)
- [Web 面板使用说明](docs/net/WEB_PANEL.md)
- [联机 / 内网穿透（陶瓦）](docs/net/LAN_TERRACOTTA.md)
- [陶瓦联机实测报告](docs/other/LAN_TERRACOTTA-TEST-REPORT.md)
- [配置参考](docs/CONFIG.md)
- [Web API 参考](docs/net/API.md)
- [术语解释](docs/TERMS.md)
- [Android 已知限制说明](docs/other/ANDROID_LIMITATIONS.md)
- [更新日志](docs/other/CHANGELOG.md)
## 🛠 故障排除
- [Windows 故障排除](docs/trouble/TROUBLE_WINDOWS.md)
- [MacOS故障排除](docs/trouble/TROUBLE_MACOS.md)
### Linux
- [Debian/Ubuntu 故障排除](docs/trouble/TROUBLE_DEBIAN.md)
- [Arch/Manjaro 故障排除](docs/trouble/TROUBLE_ARCH.md)

---

## 📵 不支持 Android

Android 设备无法运行 wow~ 服务端（网络沙箱限制，详见 [Android 已知限制说明](docs/other/ANDROID_LIMITATIONS.md)）。
手机可以作为**联机客户端**通过陶瓦加入房间，也可以用浏览器访问跑在电脑 / VPS 上的 Web 面板。

---

## 🛠️ 系统要求

| 组件 | 要求 |
|------|------|
| 操作系统 | Windows 10+, Linux (glibc 2.28+), macOS 10.15+ |
| Java | 8、17、21（按需自动下载） |
| Node.js | 20.17.0 便携版随包自动下载，无需手动安装（系统已装 Node 20+ 则直接复用）|
| 浏览器 | Chrome 90+, Firefox 88+, Edge 90+, Safari 15+ |
> 注：Windows 7 无法保证能够稳定运行，建议升级到 Windows 10+。
> 注：**不支持 Android**。Android 的网络沙箱使服务端无法对外暴露端口，详见 [Android 已知限制说明](docs/other/ANDROID_LIMITATIONS.md)。
---

## 🤝 参与贡献

Wow~ 是一个**散装项目**，它没有编译成 `.exe`、`.deb` 等可执行文件——这意味着你下载的副本里就是完整的源代码。你可以随意修改代码，打造专属自己的 `Wow~` 版本。

如果你发现任何 Bug，或者有好的功能建议，欢迎提交 [Issue](https://gitee.com/nuoge233/wow/issues)。

你也可以通过开发 `Wow~` 插件来扩展功能，无需修改主程序代码。

如果你想制作一个更好的版本，欢迎 **Fork** 本仓库，但请在遵守 **MPL2.0 许可证** 的前提下进行（详见 [版权声明](#-版权声明)）。

## 📢 声明与社区公约

### 📄 1. 版权声明

Copyright © 2025-2026 nuoge

> **除特别声明的文件外，本仓库内的所有文件均为 MPL2.0（Mozilla Public License v2.0）许可。**
> 若有文件采用其他许可，会在该文件内或所在目录的 LICENSE 中单独声明。

本项目使用 *Mozilla Public License v2.0* 开源许可证，原文请见 [./LICENSE](LICENSE)。

**许可变更说明**：本项目从 `v3.5.23-26.3e` 起改为 MPL2.0，此前的版本
（截至 `v3.5.22-26.3d`）仍按 **MIT 许可证** 发布。MIT 是不可撤销的授权，
因此**你已经获得的旧版本副本，永久享有 MIT 赋予的全部权利**（包括闭源再分发），
这一点不会因本次变更而改变。

#### 附加免责声明（使用前请阅读，仅作免责，不构成对 MPL2.0 所授予权利的限制或附加条件）
```
## Additional Disclaimer (Please read before use):

The author (nuoge) assumes no responsibility for any data loss, system crashes,
security breaches, or other damages arising from the use of this software, including
modified, unofficial, or incorrectly distributed copies.

It is the user's sole responsibility to verify the integrity of the software before
running it. Official SHA-256 checksums are published alongside each release; you can
download them from the release page of the official repository.
```

作者（nuoge）对因使用本软件（包括被修改过的、非官方的或错误分发的副本）
而引起的任何数据丢失、系统崩溃、安全漏洞或其他损害不承担任何责任。

用户有责任在运行软件前自行验证其完整性。官方 SHA-256 校验和随每个版本一同发布，
可从官方仓库的 Release 页面下载。

### 🤖 2. 关于 AI Agent 驱动开发的声明
本项目为 **AI Agent 驱动** 的开源项目，大部分代码由 AI 协助完成。尽管在公测前，作者（人类）进行了大量真实的物理环境测试，且提示词经过了严密的逻辑规划，但受限于 AI 的不可控性，仍**不能保证本项目在任何环境下绝对稳定，也无法完全排除未知漏洞的存在**。（即使是人写的也会这样，但AI的不稳定性可能更大些）

由于本项目代码量较大，作者因个人精力限制无法做到逐行审查。若你在使用过程中发现严重 Bug，且在查阅文档无果的情况下，无论你能否定位到相关代码，敬请批评指正并提交 Issue。

**⚠️ 提交 Issue 的底线要求：**
请务必附带以下信息，否则我们将无法协助排查：
1. 你的使用环境（如 Windows 11 / Ubuntu 22.04 / Termux）及已知的环境限制；
2. Minecraft 服务端的最新日志；
3. Wow~ 的运行日志（或终端报错截图）。
*注：对于缺乏任何上下文、纯粹发泄情绪的言论，我们将一律不做有效建议或忽略。*

### 🤝 3. 社区分享与公关公约
如果你认为本项目对你的开服工作起到了较大的帮助，非常欢迎你向朋友宣传与分享！

但**强烈建议并请求**：请不要在公开社交平台（如 B站、抖音、小红书、视频号等；QQ/微信等即时通信工具不在此限）使用**“吊打某某”、“某某的末路”、“完爆某某”**等具有强烈情绪化且贬低其他项目的措辞。

Wow~ 可能在某些细节上考虑得当而具有优势，但也必然包含众多缺点。其他启动器、云服务商和开服工具（如 Sea Lantern、简幻欢、MCSManager 等）都具有自身不可替代的独特性与优势，它们都是 Minecraft 社区不可或缺的组成部分。

此类表达不仅容易引发不必要的公关灾难和舆论争议，也对你自身的网络形象无益，还会给 Wow~ 招致无端的攻击（参考业界著名的“世嘉广告”公关翻车事件）。

---

## 🔗 友情链接与生态致谢

- [MineBBS](https://www.minebbs.com/) —— 国内活跃的 Minecraft 开发者与服主交流社区。
- [Minecraft Wiki](https://zh.minecraft.wiki/) —— 最权威的 Minecraft 原版机制与数据查询百科。
- [MC百科 (mcmod.cn)](https://www.mcmod.cn/) —— 查模组资料、找整合包，国内服主与玩家的不二之选。
- [PCL2 (Plain Craft Launcher)](https://github.com/Hex-Dragon/PCL2) —— 伟大的启动器，wow 的许多设计灵感来源于它们。
- [HMCL](https://hmcl.huangyuhui.net/) —— 同上
- [Modrinth](https://modrinth.com/) —— 全球最大的模组与整合包分发平台。
- [CurseForge](https://www.curseforge.com/) —— 同上

---

## 🙏 致谢

- [BMCLAPI2](https://bmclapi2.bangbang93.com) —— 提供极速的国内 Minecraft 镜像服务，感谢 Bangbang93！
- [authlib-injector](https://authlib-injector.yushi.moe) —— 外置登录支持
- [Terracotta｜陶瓦联机](https://github.com/burningtnt/Terracotta) —— 联机 / 内网穿透支持（基于 EasyTier，AGPLv3）；wow~ 通过其本地 HTTP API 驱动，未修改其二进制
- [Mojang](https://www.minecraft.net) —— Minecraft 游戏本身
> *Minecraft 是 Mojang AB 的注册商标。 本项目未经 Mojang 或 Microsoft 批准，也不与 Mojang 或 Microsoft 关联。*
---
