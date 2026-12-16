<p align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="chaoxing-signin-poll logo" />
</p>

<h1 align="center">超星学习通定时轮询自动签到（增强版）</h1>

<p align="center">
  <img alt="NodeJS" src="https://img.shields.io/badge/node.js-%3E%3D18%20(tested%20v26)-6DA55F?style=for-the-badge&logo=node.js&logoColor=white" />
  <img alt="TypeScript" src="https://img.shields.io/badge/typescript-%23007ACC.svg?style=for-the-badge&logo=typescript&logoColor=white" />
  <img alt="License" src="https://img.shields.io/badge/license-MIT-blue?style=for-the-badge" />
</p>

> 本项目基于开源项目 [cxOrz/chaoxing-sign-cli](https://github.com/cxOrz/chaoxing-sign-cli)（MIT License）二次改造，重点新增**定时轮询模式（`pnpm poll`）**、**2 小时本地持久化去重**、**同学远程扫码 / 拍照代签网页**与 **Node.js v26 兼容修复**，彻底替代已报错失效的环信 IM WebSocket 监听（`{ type: 16 }`）。

---

## 核心特性

- **定时轮询替代环信 WebSocket（`pnpm poll`）**
  - 不再依赖环信 IM 长连接，每 **25 秒** 逐门课程自动轮询（每门课间隔 **0.4 秒** 防止触发“请求频繁”）。
  - 每门课程独立 `try/catch` 与 15 秒请求超时保护，单次网络波动只会记录警告并跳过，不会导致程序退出。
  - 每 30 分钟自动刷新课程列表，支持凭证失效（302）自动发邮件告警。
- **精准防漏签与本地持久化去重**
  - 扫描每门课完整 `activeList`，校验 `activeType === 2`（仅处理签到类活动），防止随堂测验/投票误判或盖掉正在进行的签到。
  - 已签过的 `activeId` 与签到时间自动写入 `apps/server/build/configs/signed.json`（仅保留最近 2 小时），重启程序后自动加载，避免重复签到，也不会被老师未关闭的旧签到挡住新签到。
- **全类型签到支持 + 同学远程代签兜底**
  - 自动完成：**普通签到、手势签到、签到码签到、位置签到**（轮流尝试多组预设经纬度/地址）、**拍照签到**（自动读取超星云盘根目录 `0.jpg` / `0.png`）。
  - 遇到无法自动完成的**二维码签到**（或拍照签到缺图失败）时，自动启动本地代签网页并生成**一次性安全链接**（15 分钟有效、签完即失效、支持动态刷新二维码连续重试），通过邮件发给你转发给教室同学。
  - 内置离线二维码解码脚本（基于 `@nuintun/qrcode` 打包并绕开上游 `attemptBoth` 覆盖 Bug），不依赖外部 CDN，支持手机**摄像头实时扫码 / 拍图选图 / 粘贴链接**；你的账号、密码与 Cookie 全程留在本地电脑，绝不暴露给网页或同学。
  - 自动托管 **cpolar** 免费内网穿透并实时捕获最新 HTTPS 公网地址（30 秒握手等待，无需额外多开窗口）。
- **动态邮件标题 & Node.js v26 兼容**
  - SMTP 邮件标题按结果自动区分：`【签到成功】`、`【需同学扫码】`、`【代签成功】`、`【签到失败】`、`【凭证过期】`，手机锁屏一眼看清状态。
  - 兼容 Node.js v26（避免修改只读 `globalThis.navigator`），且重新执行 `pnpm build` 不会覆盖已保存的本地账号与邮箱配置 `storage.json`。

---

## 环境要求

- [Node.js](https://nodejs.org/) `>= 18.14`（已在 **Node.js v26** 实测通过）
- [pnpm](https://pnpm.io/)（可通过 `npm install -g pnpm` 安装）
- （可选）如需让教室同学通过手机 4G/5G 打开远程代签链接，安装免费版 [cpolar](https://www.cpolar.com/)

---

## 快速上手

### 1. 克隆并构建

```bash
git clone https://github.com/boxuangyang626/chaoxing-signin-poll.git
cd chaoxing-signin-poll
pnpm install
pnpm build
```

### 2. 启动定时轮询自动签到

```bash
pnpm poll
```

Windows 用户也可以直接双击项目根目录的 **[`start-poll.bat`](./start-poll.bat)** 一键启动（首次未编译会自动执行 `pnpm build`）。

首次运行按终端提示完成一次配置，后续直接连按两次回车复用本地缓存即可：
1. 选择 `手动登录`，输入学习通手机号与密码（凭证将缓存在 `apps/server/build/configs/storage.json`，不会被 Git 提交）；
2. 添加位置签到预设（经纬度可在 [百度拾取坐标系统](https://api.map.baidu.com/lbsapi/getpoint/index.html) 获取，最多支持 10 个预设，失败自动轮流尝试）；
3. 设置签到延时（单位：秒）与 SMTP 邮箱提醒（QQ 邮箱填 `smtp.qq.com`、SSL `true`、端口 `465`、密码填邮箱**授权码**）。

> **提示**：日常挂机时请确保电脑**关闭代理/海外节点**（直连国内网络），否则连接超星、QQ 邮箱 SMTP 或 cpolar 时容易触发 TLS 断连；窗口可最小化挂在后台，注意避免电脑自动休眠。

### 3. （可选）配置 cpolar 免费穿透，启用同学 4G/5G 扫码代签

1. 前往 [cpolar 官网](https://www.cpolar.com/) 注册免费账号，下载安装客户端；
2. 在后台「验证」页复制你的 `authtoken`，在命令行绑定一次：
   ```bash
   cpolar authtoken 你的token字符串
   ```
3. 无需手动启动 cpolar：`pnpm poll` 启动时会自动拉起 `cpolar http -log=stdout 5055` 并获取公网 `https://...` 地址；退出 `pnpm poll` 时也会自动关闭 cpolar。
4. 若把链接发到微信时被微信内置浏览器拦截，让同学点右上角 `···` 选择 **「在浏览器打开」**（Safari / 系统自带浏览器）即可调起摄像头扫码。

> 如有自己的 VPS 或固定反代域名，也可在 `apps/server/build/configs/helper.json` 写入 `{"publicUrl":"https://你的域名"}` 或通过环境变量 `HELPER_PUBLIC_URL` 指定，程序将优先使用你的固定域名且不再启动 cpolar。

---

## 自检与联调命令

部署完成后，建议先关掉代理节点运行以下两个内置自检命令，确保真到上课时万无一失：

### 1. 测试邮箱 SMTP 推送

```bash
pnpm test-mail
```

发送一封测试提醒到你配置的收件箱，验证授权码与动态标题是否正常。

### 2. 全链路演练同学远程扫码代签（不触发真实超星签到）

```bash
pnpm test-helper
```

运行后会自动拉起本地演练服务 + cpolar 公网 HTTPS，并往你邮箱发送演练链接：
1. 在**电脑浏览器**打开终端输出的第 1 条 `/demo-qr` 链接（屏幕会显示模拟教室大屏二维码，支持点击切换动态 `enc`）；
2. 用**手机切 4G/5G 流量**打开邮件里的 `https://...` 链接，点击「打开摄像头扫码」对准电脑屏幕扫一下；
3. 手机弹出 **「已完成签到」**、电脑控制台打印 **`✔ [收到手机扫码回调]`**、邮箱收到 `【联调成功】`，即表示整套远程代签链路完全跑通。

---

## 各类签到说明

| 签到类型 | 处理方式 | 提前准备 |
| :--- | :--- | :--- |
| 普通签到 | 自动完成 | 无 |
| 手势签到 / 签到码签到 | 自动走通用接口提交，并邮件反馈真实结果 | 无（如遇个别课程开启服务端校验，以邮件结果为准） |
| 位置签到 | 按预设列表自动轮流尝试 | 在初始化配置中填写常用教学楼经纬度/地址 |
| 拍照签到 | 自动读取云盘照片提交；若失败自动生成拍照代签链接发邮件 | 在 [超星云盘](https://pan-yz.chaoxing.com) 根目录上传 `0.jpg` 或 `0.png` |
| 二维码签到 | 立即生成 15 分钟有效的一次性扫码代签链接并邮件通知 | 安装并绑定 `cpolar`（转发给教室同学扫大屏即可） |

---

## 常用命令一览

根目录下可执行：

- `pnpm build`：编译服务端与前端代码（保留已有 `storage.json` 不被覆盖）
- `pnpm poll`：启动定时轮询自动签到与同学代签服务（推荐）
- `pnpm test-mail`：测试 SMTP 邮箱提醒是否正常
- `pnpm test-helper`：联调演练 cpolar 公网穿透与手机扫码代签
- `pnpm start`：原版单次手动签到
- `pnpm serve`：启动后端 Koa API 服务
- `pnpm dev`：同时启动前后端开发服务器
- `pnpm monitor`：原版环信 IM 监听模式（已容易报 `{ type: 16 }` 错误，建议使用 `pnpm poll` 替代）
- `pnpm lint`：运行 ESLint 代码规范检查

<details>
<summary>原项目高级用法（手动签到 / Web 端 / 服务端独立说明）</summary>

- 服务端详细说明见 [apps/server/README.md](./apps/server/README.md)
- 前端 Web 界面见 [apps/web/README.md](./apps/web/README.md)
- 安卓 Termux 参考文档见 [apps/server/src/docs/termux.md](./apps/server/src/docs/termux.md)

</details>

---

## 致谢与协议

- 上游原项目：[cxOrz/chaoxing-sign-cli](https://github.com/cxOrz/chaoxing-sign-cli)（MIT License）
- 离线二维码编解码库：[@nuintun/qrcode](https://github.com/nuintun/qrcode)（MIT License）
- 本项目继续遵循 [MIT License](./LICENSE) 开源。

## 免责声明

本项目仅作为技术交流与学习用途（用于学习 Node.js 网络通信、定时任务容错、移动端扫码交互与内网穿透实践），请勿用于商业用途或违反学校规章制度的场景；任何个人或组织使用本项目代码所产生的一切后果与作者无关。
