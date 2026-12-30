<p align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="chaoxing-signin-poll logo" />
</p>

<h1 align="center">超星学习通定时轮询自动签到 v6.0</h1>

<p align="center">
  <img alt="NodeJS" src="https://img.shields.io/badge/node.js-%3E%3D20-6DA55F?style=for-the-badge&logo=node.js&logoColor=white" />
  <img alt="TypeScript" src="https://img.shields.io/badge/typescript-%23007ACC.svg?style=for-the-badge&logo=typescript&logoColor=white" />
  <img alt="License" src="https://img.shields.io/badge/license-MIT-blue?style=for-the-badge" />
</p>

> 面向个人学习与工程研究的超星学习通 7.0.7 协议全功能定时轮询自动签到引擎：零付费依赖、零 `node_modules` 单文件打包、支持 **Windows 双轨零门槛分发**、**仅本机 `127.0.0.1` 的 Apple HIG 健康度看板**、**iPhone Bark 毫秒级推送**与 **Cloudflare / cpolar 多隧道热备**。

---

## v6.0 核心架构亮点

- **全类型签到 & 反合规拟真（Stage 2）**
  - **二维高斯定位偏移**：Box-Muller 变换 + `cos(lat)` 地球曲率修正 + `locationRange` 半径自动夹紧 + `errorLocation` 自动收紧重试，动态生成物理海拔（告别固定 `'100'`）。
  - **设备匹配 Exif 图像防复用**：JPEG 拍照/人脸底图自动注入与当前 `DeviceProfile` 一致的标准 APP1 Exif（Make/Model/拍照时间回拨/DQT 高频微扰），彻底清除旧版 `cx_` 注释特征。
  - **防首签（反抢第一）**：在异步协程内可选随机延迟，二维码与手势签到自动豁免，绝不阻塞主巡检循环。
  - **签后二次核验 + 协议漂移哨兵**：签到返回成功后 5~8 秒异步反查服务端落库状态，检出静默丢单（假成功）立即高优推送告警；实时巡检未知协议字段、未知响应码与异常 302 跳转（24 小时脱敏去重）。
- **课表感知自适应调度 & 多账号侦察联动（Stage 3）**
  - **三档泊松随机调度**：启动静默拉取官方课表并支持签到命中自学习热窗；上课热窗 **5~8s** 高频扫描，常态 **25~45s**，深夜休眠 **180~360s**，单课限流独立指数退避互不拖累。
  - **一人踩点，全员错峰联动**：支持「全部本地账号联动托管」，同课多账号合并侦察大幅削减请求量，发现活动后按独立设备指纹、独立坐标偏移与独立人脸底图错峰完成；动态二维码严格一帧一号绝不复用。
- **毫秒级多通道推送 & 多隧道热备（Stage 4）**
  - **统一 `NotifierHub`**：原生支持 **iPhone Bark 免费推送**（重要/代签通知自动启用 `timeSensitive` 锁屏提醒与一键直达链接）、**ntfy / 自定义 Webhook（HMAC-SHA256）** 与 **QQ 邮箱 SMTP**（100% 兼容老配置），单通道故障完全隔离。
  - **多隧道热备切换**：远程扫码/拍照/签到码/九宫格手势代签支持 **Static 公网域名 → cpolar → Cloudflare Quick Tunnel (`cloudflared`)** 自动探测与运行中故障无缝热切，退出时自动清理全部子进程树。
- **Apple HIG 本地健康度看板（Stage 5）**
  - 启动即自动监听 **`127.0.0.1:5058`**（硬编码仅允许本机回环访问，绝不暴露公网），一次性 `bootToken` 换 `HttpOnly` 会话 Cookie + CSP Nonce 防护。
  - 实时 SSE 推送巡检状态、出勤统计、二次核验结果、协议哨兵告警、可视化配置保存（原子写入 `data/storage.json`）与一键环境自检诊断。

---

## Windows 零门槛双轨下载

在 GitHub Releases 页面按需任选其一即可：

| 版本 | 适用人群 | 环境要求 | 启动方式 |
| :--- | :--- | :--- | :--- |
| **`chaoxing-signin-poll-v6.x.x-win-x64-standalone.zip`** | 推荐小白直接下载 | **零环境依赖**（已内置官方 `runtime\node.exe`） | 完整解压后双击 **`一键启动(免装Node).bat`** |
| **`chaoxing-signin-poll-v6.x.x-portable.zip`** | 电脑已装 Node.js 20+ | 仅需 Node.js >= 20（零 `node_modules`，仅数百 KB） | 解压后双击 **`启动自动签到.bat`** |

> 每次发布均随附 `SHA256SUMS.txt` 校验文件。日常挂机前请先关闭海外代理/节点（直连国内网络），避免连接超星、SMTP 或内网穿透时 TLS 断连。

---

## 源码开发与构建命令

需要 Node.js `>= 20` 与 `pnpm`：

```bash
git clone https://github.com/boxuangyang626/chaoxing-signin-poll.git
cd chaoxing-signin-poll
pnpm install
pnpm build       # TypeScript 编译到 build/
pnpm bundle      # esbuild 单文件极速打包到 dist/main.cjs
pnpm poll        # 启动交互式自动签到（或双击 start-poll.bat）
```

### 常用命令与环境变量

- `pnpm poll` / `node dist/main.cjs`：启动主程序（支持单账号或「全部本地账号联动托管」）
- `node dist/main.cjs --headless`（或 `CHAOXING_HEADLESS=1`）：无头模式自动复用本地缓存（配合 `CHAOXING_MULTI_ACCOUNT=1` 自动托管全部本地账号）
- `CHAOXING_DASHBOARD=0`：关闭本地看板；`DASHBOARD_PORT=5058`：自定义本地看板端口（始终仅绑定 `127.0.0.1`）
- `pnpm test-mail`：测试 SMTP 邮件推送
- `pnpm test-helper`：本地演练扫码代签与公网穿透链路
- `pnpm lint` / `pnpm typecheck` / `pnpm test:all`：运行全量代码检查、类型检查与 Stage 1~6 全部 6 套自动化回归测试

---

## 致谢与免责声明

- 上游致谢：[cxOrz/chaoxing-sign-cli](https://github.com/cxOrz/chaoxing-sign-cli)（MIT License）、[@nuintun/qrcode](https://github.com/nuintun/qrcode)（MIT License）
- 本项目遵循 [MIT License](./LICENSE) 开源，仅用于技术交流与自动化工程实践，请勿用于违反学校规章制度或商业用途。
