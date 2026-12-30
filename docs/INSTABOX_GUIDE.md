# InstaBox 云端部署与 iPhone 快捷使用手册

按下面步骤操作，5 分钟内把超星自动签到部署到 InstaBox 云端，并用 iPhone 主屏幕 PWA + Bark 推送 + 快捷指令自动唤醒。

---

## 1. InstaBox 终端 3 步拉起

### 第 1 步：拉取代码并打包

在 InstaBox 终端执行（要求 Node.js >= 20）：

```bash
git clone https://github.com/boxuangyang626/chaoxing-signin-poll.git
cd chaoxing-signin-poll
pnpm install
pnpm bundle
```

### 第 2 步：导入账号或首次交互登录（二选一）

- **方式 A（推荐，已有本地配置）**：直接把本地已登录好的 `storage.json` 上传到：
  ```text
  chaoxing-signin-poll/data/configs/storage.json
  ```
  建议收紧权限：
  ```bash
  chmod 600 data/configs/storage.json
  ```
- **方式 B（首次在云端登录）**：先运行一次前台模式完成登录：
  ```bash
  bash scripts/instabox-start.sh fg
  ```
  按终端提示完成登录后，按 `Ctrl + C` 退出，再进入第 3 步后台启动。

### 第 3 步：暴露 `5058` 端口并后台拉起

1. 在 InstaBox 面板或命令行暴露 `5058` 端口，获取公网 HTTPS 地址（例如 `https://xxx.instabox.xxx`）。
   - **推荐双层防护**：暴露端口时加上 `--private` 设为私有端口，与脚本自动生成的 32 字节随机 Token 叠加防护。
2. 把公网地址写入 `data/instabox.env`（不要带末尾 `/`）：
   ```bash
   mkdir -p data
   echo 'PUBLIC_BASE_URL=https://你的instabox域名' > data/instabox.env
   ```
3. 后台一键拉起：
   ```bash
   bash scripts/instabox-start.sh start
   ```

启动成功后，终端会自动打印 3 条链接：**PWA 入口链接**、**快捷指令唤醒链接**、**探活链接**。

> **持久化与开机自启说明**
> - 所有运行数据都在 `data/` 目录：`data/configs/storage.json`（账号）、`data/dashboard-token.txt`（访问令牌）、`data/instabox.env`（公网域名）、`data/instabox.log`（日志）。
> - 在 InstaBox 的启动命令（Startup Command）里填入：
>   ```bash
>   cd /你的路径/chaoxing-signin-poll && bash scripts/instabox-start.sh start
>   ```
>   沙盒重启或休眠唤醒后会自动拉起并复用 `data/` 里的配置与令牌。

---

## 2. iPhone 添加苹果风 PWA 到主屏幕

1. 复制终端打印的 **iPhone Safari PWA 入口链接**（格式：`https://你的域名/?token=...`）。
2. 在 iPhone 上用 **Safari** 打开该链接（不要用微信内置浏览器）。
3. 点击底部中间的 **「分享」** 图标 → 向上滑动点击 **「添加到主屏幕」** → 点右上角 **「添加」**。
4. 以后直接点主屏幕图标即可全屏运行，像原生 App 一样使用：
   - 自动记住登录态（30 天有效），无需反复输 Token；
   - 支持 **一键扫描**、**摄像头扫码**、**9 宫格手势**、**签到码**、**切换定位**。

---

## 3. 配置 iPhone 免费 Bark 毫秒级推送

1. 在 iPhone App Store 搜索安装免费的 **Bark**，打开并允许通知权限。
2. 在 Bark 首页复制你的 **Device Key**（或完整推送地址中的 Key 部分）。
3. 打开主屏幕上的超星签到 PWA → 进入 **「设置」** 页 → 填入 Bark Device Key 并保存。
4. 生效后：遇到扫码、手势、签到码或拍照签到时，1 秒内锁屏强提醒，点击通知直接跳到代签页处理。

---

## 4. iPhone 快捷指令按课表自动唤醒（避开 InstaBox 8 小时休眠冷却）

### 原理简述

- 平时没有请求时，让 InstaBox 沙盒自动休眠，不浪费免费额度、不触发 8 小时休眠冷却。
- 上课前 5 分钟，由 iPhone 快捷指令自动发 1 次请求：
  ```text
  https://你的域名/api/keepalive?token=你的Token&duration=45&scan=1
  ```
  沙盒在 1 秒内唤醒并立即切入高频扫描模式（持续 45 分钟）；下课后不再发心跳，沙盒自动再次休眠。

### 逐步骤设置（每节要监控的课设 1 条）

1. 打开 iPhone 自带的 **「快捷指令」** App → 点底部 **「自动化」** → 点右上角 **`+`**。
2. 选择 **「特定时间」**：
   - 时间设为 **上课前 5 分钟**（例如 08:00 上课就设为 `07:55`）；
   - 重复选 **「每周」**，勾选对应上课的星期；
   - 底部务必选 **「立即运行」**（关闭「运行时通知」更安静）→ 点 **「下一步」**。
3. 点 **「新建空白自动化」** → 搜索并添加动作 **「获取 URL 内容」**。
4. 粘贴终端打印的 **快捷指令唤醒链接**（`.../api/keepalive?token=...&duration=45&scan=1`），保持方法为 `GET` → 点 **「完成」**。

> **可选：课中每 15 分钟保活策略**
> - 如果单次连堂超过 45 分钟，或担心网络偶发抖动导致唤醒漏检，可以在同一节课的时间段内，每隔 15 分钟多加一条「特定时间」自动化（例如 `07:55`、`08:10`、`08:25`），请求同一个 `/api/keepalive` 链接即可刷新高频扫描倒计时。

---

## 5. 常见问题排查

### Cookie 过期怎么在手机上重登？
- **优先在手机端重登**：打开主屏幕 PWA，在账号/登录提示处直接重新验证登录即可刷新 Cookie。
- **终端兜底重登**：如果手机端无法完成验证，在 InstaBox 终端执行：
  ```bash
  bash scripts/instabox-start.sh stop
  bash scripts/instabox-start.sh fg
  ```
  按提示重新登录后按 `Ctrl + C`，再执行 `bash scripts/instabox-start.sh start`。

### 怎么查看运行状态与实时日志？
```bash
# 查看进程 PID、端口、健康探活与最近 5 行日志
bash scripts/instabox-start.sh status

# 实时滚动查看日志（按 Ctrl + C 退出）
bash scripts/instabox-start.sh logs

# 忘了链接时重新打印 PWA / 快捷指令 / 探活链接
bash scripts/instabox-start.sh urls
```

### 怎么重启或停止服务？
```bash
# 重启服务
bash scripts/instabox-start.sh restart

# 优雅停止服务（SIGTERM）并清理 PID
bash scripts/instabox-start.sh stop
```
