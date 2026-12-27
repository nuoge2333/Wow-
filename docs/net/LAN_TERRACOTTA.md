# 🌐 联机 / 内网穿透（陶瓦 Terracotta）— V3.3.4

wow~ V3.3.0 起内置对接 **[陶瓦（Terracotta）](https://github.com/burningtnt/Terracotta)**，为你的 Minecraft 服务端提供开箱即用的内网 / 局域网穿透联机能力。没有公网 IP 也能让好友直接加入。

> ✅ **3.7.0 范围**：同时支持 **房主端（「我要当房主」/ 开房）** 与 **房客端（「我要当房客」/ Join Room）**。
> 在 `R`（网络）页选择「我要当房客」，输入房主提供的**房间号**与自己的**玩家名**，wow~ 会通过陶瓦的 `/state/guesting` 真正加入房间。
> 房客侧无需本机运行 Minecraft 服务端；也可由好友使用支持陶瓦房间协议的启动器输入房间号加入。
> 若陶瓦二进制版本过旧、没有 `/state/guesting` 路由，wow~ 会**运行时探测并降级**：给出升级 `lan.version` 或改用启动器加入的可执行提示，并回显房间号，不会崩溃。

> 📌 **命令引导词**：文档中的 `wow` 是简写 —— Linux / macOS 请写 `./wow.sh`，Windows 请写 `wow.bat`。例如 `wow lan host` 在 Linux 下即 `./wow.sh lan host`。

> 📵 **已知限制（2026-10-17 实测确认）**：
> **手机移动数据（4G/5G）下 P2P 打洞会失败**——运营商 CGNAT + 对称型 NAT 使打洞成功率几乎为零，
> 表现为能开房、客户端加入后立即超时。**请让服务端与客户端都保持在家宽（Wi-Fi）环境**。
> 详见文末「实测记录」。

---

## 一、它是怎么工作的

陶瓦（Terracotta）是一个基于 EasyTier 的 Minecraft: Java Edition 联机工具。wow~ 在本地拉起**未经修改的陶瓦二进制**，并通过其提供的**本地 HTTP API** 与之交互（符合陶瓦 AGPLv3 的例外条款，wow~ 自身以 MPL2.0 发布）。

流程简述：

1. 你先启动 Minecraft 服务端（`wow server start` 或 Web 面板启动）。
2. wow~ 启动陶瓦二进制（以 `--hmcl` 模式，二进制会把动态分配的本地 API 端口写入文件供 wow~ 读取）。
3. wow~ 调用陶瓦 `GET /state/scanning`，陶瓦进入「监听局域网发现广播」状态，等待收到本机 Minecraft 服务端的局域网广播后建立穿透通道。
4. 开房成功后，陶瓦返回**房间号（room code）**——这就是好友加入的凭证。
5. wow 作为房主端启动陶瓦开房并生成房间号；好友需使用支持陶瓦房间协议的启动器（如 HMCL、FCL、PCL CE 等）输入房间号加入。

> 🔧 **V3.4.0 修正（重要）**：陶瓦**并不是**去扫描进程或端口来发现 MC 端口，而是监听 **Minecraft 局域网发现多播广播**——IPv4 `224.0.2.60:4445`、IPv6 `[FF75:230::60]:4445`，载荷为 `[MOTD]<描述>[/MOTD][AD]<端口>[/AD]`。问题在于：**Minecraft 专用服务端（`server.jar`）从不发送这种广播**（只有游戏*客户端*「对局域网开放存档」才会广播），所以旧版本里陶瓦永远拿不到端口、卡在 `host-scanning`，导致 `wow lan host` 超时。V3.4.0 起由 **wow 代发**该多播广播（见 `core/src/lan_beacon.js`，每 1500ms 向各本地地址 + `0.0.0.0` 发送一次，端口取自 `server-port`），陶瓦即可正常发现并完成开房。

> 房间号本身就是加入凭证，陶瓦没有独立的「密码」参数；如不填写固定房间号，陶瓦会自动生成一个。

---

## 二、如何开房

### 方式一：命令行
```bash
wow lan host                 # 开房（房间号自动生成）
wow lan host -r ABCD-EFGH    # 使用固定房间号（按需）
wow lan status               # 查看房间号 / 状态 / 本地 API 端口
wow lan stop                 # 关房（停止陶瓦）
```

### 方式二：M 模式界面
直接运行 `wow`（Windows 为 `wow.bat`）进入 M 模式界面，在 **`R` 网络与联机**页找到陶瓦相关入口：

```
R 页 · 网络与联机
  14   联机 / 我要当房主（陶瓦）
  141  开房（生成房间号）
  142  查看房间号 / 状态
  143  关房（停止陶瓦）
```

先按 `R` 切到该页，再输入 `141` / `142` / `143` 并回车即可（与其他数字选择一致，编号要回车提交）。
页面说明见 [COMMANDS.md](../COMMANDS.md)（第十一节「M / L 两种交互模式」）。

### 方式三：Web 面板
左侧菜单「🌐 联机(陶瓦)」页：
- 点击 **🏠 我要当房主（开房）** —— 首次会从 Gitee 镜像下载陶瓦二进制（约 8–14 MB），请耐心等待；
- 页面展示**房间号**与运行状态；
- 可填写「固定房间号」后再开房（留空 = 自动生成）；
- 提供「🔄 刷新状态」「🛑 关房」。

开房成功后，把页面上的**房间号**发给好友即可。

---

## 三、好友如何加入

wow 作为房主端启动陶瓦开房并生成房间号；好友需使用支持陶瓦房间协议的启动器（如 HMCL、FCL、PCL CE 等）输入房间号加入。

不同启动器对协议的实现可能略有差异；若加入失败或兼容性不佳，可前往 [https://gitee.com/burningtnt/Terracotta/releases](https://gitee.com/burningtnt/Terracotta/releases) 下载陶瓦原版工具后手动加入。

> 好友侧**不需要**运行 wow~，也不需要公网 IP。

---

## 四、配置（core/wow.yaml 的 `lan` 段）

| 配置项 | 类型 | 默认值 | 说明 |
|--------|------|--------|------|
| `auto_room` | boolean | `false` | 设为 `true` 后，启动 Minecraft 服务端时**自动开房**、停止服务端时**自动关房**（适合后台 / Docker 场景） |
| `room_code` | string | `''` | 固定房间号（留空 = 陶瓦自动生成） |
| `mirror` | string | `https://gitee.com/burningtnt/Terracotta/releases` | 陶瓦二进制下载镜像（默认 Gitee 国内镜像） |
| `version` | string | `0.4.2` | 陶瓦版本号（对应 release tag） |
| `binary_url` | string | `''` | 二进制完整下载地址（留空 = 按 `mirror`/`version`/平台自动拼装；如镜像不可用可手动填写） |

示例：
```yaml
lan:
  auto_room: true          # 服务器启动即自动开房
  room_code: ''            # 房间号自动生成
  mirror: 'https://gitee.com/burningtnt/Terracotta/releases'
  version: '0.4.2'
  binary_url: ''
```

修改配置后无需重启 wow~（开房时实时读取）。

> 💡 **端口不再需要配置**：陶瓦联机的本地 MC 端口统一从 `server.properties` 的 `server-port` **自动读取**，不再提供 `lan.server_port` 配置项。改了 `server-port` 后直接 `wow lan host` 即可，无需改 wow 配置。

---

## 五、许可与版权（重要）

陶瓦以 **GNU Affero General Public License v3.0 or later** 发布，并附例外条款：

> 若你的程序通过陶瓦提供的进程间通信接口（如 HTTP API）与之交互，且在用户界面明显处标识其版权信息，则不会导致你的作品被 AGPL 协议涵盖。

wow~ 据此在 **CLI 输出、Web 面板「联机(陶瓦)」页、交互菜单** 中显著标注：

```
Powered by Terracotta | 陶瓦联机 — https://github.com/burningtnt/Terracotta (AGPLv3)
```

并已在 `README.MD` 致谢中列出。wow~ 本身以 **MPL2.0** 发布，与陶瓦的 AGPLv3
相互独立——wow~ 未修改、未静态链接陶瓦二进制，仅通过其 HTTP API 驱动，
因此不受 AGPL 传染。

---

## 六、常见问题

- **首次开房很慢 / 卡在下载**：会从 Gitee 镜像下载陶瓦二进制（Linux x64 约 9.7 MB）。若网络到 Gitee 不通，可在 `lan.binary_url` 填写 GitHub 直链，例如：
  `https://github.com/burningtnt/Terracotta/releases/download/v0.4.2/terracotta-0.4.2-linux-x86_64-pkg.tar.gz`
- **开房失败 / 一直 scanning**：确认 Minecraft 服务端已启动并监听 `server-port`（自动读取自 `server.properties`，默认 25565）。V3.4.0 之前该问题几乎必然发生——陶瓦靠监听 MC 局域网发现广播来发现端口，而**专用服务端从不发送该广播**，wow 側會 30s 超时。V3.4.0 已通过 wow 代发广播修复（实现见 `core/src/lan_beacon.js`）；若仍卡在 `host-scanning`，请检查多播是否被本机防火墙/虚拟网卡拦截（广播目标 `224.0.2.60:4445`）。
- **想固定房间号**：在 `lan.room_code` 填写，或在 `wow lan host -r <房间号>` 指定；若格式不被陶瓦接受，陶瓦会自动重新生成一个（不会报错）。
- **关不掉房间**：`wow lan stop` 会先通过陶瓦 API 优雅退出，失败时回退为终止进程；也可直接结束陶瓦进程（运行时状态记录在 `core/.lan.json`）。
- **平台支持**：自动下载支持 **Windows / macOS / Linux** 的 x64 与 arm64（Linux 为 musl 静态二进制，免 glibc 依赖）。
- **Android 手机**：**不能**运行 wow~ 服务端（网络沙箱限制，详见 [Android 已知限制说明](../other/ANDROID_LIMITATIONS.md)）；但 Android 设备**可以作为联机客户端**——在 FCL 等支持陶瓦房间协议的启动器里输入房间号加入即可（2026-10-17 实测通过，见下方实测记录）。
- 其它未覆盖的架构（如 32 位 Linux）请改用 `lan.binary_url` 手动提供可用二进制。

---

## 七、实测记录（2026-10-17 里程碑）

**结论：家宽对家宽、跨宽带约 3 公里，联机稳定，几乎不卡。**

完整报告见 [陶瓦联机实测报告](../other/LAN_TERRACOTTA-TEST-REPORT.md)，要点如下：

| 项目 | 结果 |
|------|------|
| 服务端 | Windows 10 台式机，wow~ 管理，vanilla 1.16，`wow server start` 正常启动 |
| 开房 | `wow lan host` 成功，房间号 `U/GB30-YMAT-NBN0-GXP1` |
| 客户端 1 | Android 手机 + FCL，**跨宽带约 3 公里**（电信家宽对电信家宽），成功加入 |
| 客户端 2 | Android 手机 + FCL，**同一局域网**，成功加入 |
| 双方同时在线 / 断线重连 | ✅ 成功 |
| 双端家宽（Wi-Fi）稳定性 | ✅ 据客户端报告「十分稳定，几乎不卡」 |
| 客户端从 Wi-Fi 切到移动数据 | ❌ 立即超时（运营商 CGNAT + 对称型 NAT，P2P 打洞失败，切回 Wi-Fi 即恢复） |

**这意味着什么**：此前大量教程宣称「家宽不能开服」，本次实测证明——通过陶瓦的
P2P 打洞，**家宽开服联机是可行且稳定的**。wow~「降低开服门槛」的目标得到了实际验证。

**注意**：家宽开服技术可行，但中大型服务器仍不建议长期家宽运行——运营商可能判定
异常流量。建议限制人数、预生成区块、错峰开服。

> 📵 **移动数据用户请注意**：手机流量处于运营商 CGNAT 之后的对称型 NAT，
> 每次连接分配不同公网端口，P2P 打洞成功率几乎为零。这是 EasyTier 组网的
> 已知限制，非 wow~ 代码问题。**联机请使用 Wi-Fi / 家宽环境。**
