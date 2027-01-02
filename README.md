<p align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="chaoxing-signin-poll logo" />
</p>

<h1 align="center">超星学习通智能签到助手 v7.2.0</h1>

<p align="center">
  <img alt="NodeJS" src="https://img.shields.io/badge/node.js-%3E%3D20-6DA55F?style=for-the-badge&logo=node.js&logoColor=white" />
  <img alt="TypeScript" src="https://img.shields.io/badge/typescript-%23007ACC.svg?style=for-the-badge&logo=typescript&logoColor=white" />
  <img alt="License" src="https://img.shields.io/badge/license-MIT-blue?style=for-the-badge" />
</p>

> 极轻单文件内核（`dist/main.cjs` 约 1 MB）· 同步超星 7.0.7 协议 · 支持 **Windows 电脑本地运行** 与 **InstaBox 免费云端托管** · 配套 **苹果风 iPhone 全屏移动版 PWA**、**0.5 秒 Bark 锁屏强推送** 与 **严格按课表精准扫课（含单双周/白名单/催更提醒）**。

---

## 一、项目全功能清单

### 1. 全类型签到引擎（同步超星 7.0.7 协议）
- **普通签到**：发现活动自动 POST 提交，实时返回结果。
- **位置签到**：优先使用老师下发的合法中心坐标；本地预设坐标自动兜底；遇到范围偏差（`errorLocation`）自动收紧偏移重试。
- **手势签到**：自动解析微信端手势码直签；无法自动解析时推送到手机 PWA 用 **9 宫格手势盘** 划一下秒签。
- **二维码签到**：完整兼容 `SIGNIN:`、`URL` 及静态码格式，自动检测动态码过期；支持手机 PWA **直调摄像头扫码** 与 **相册选图兜底**。
- **签到码签到**：自动显示位数提示，提交前调用 `checkSignCode` 实时核对，避免错码浪费机会。
- **拍照签到**：支持自动调用网盘图片直签；缺图时生成一次性远程上传页，手机拍完直接代传并签到。
- **人脸识别签到**：自动拉取官方底照换取 `faceEnc` 提交；触发底图复用合规校验时，自动对图片做轻度像素变异并重传换新凭证重试；支持强确认重试。

### 2. 反静默合规校验拟真与自愈防线
- **真实 GPS 高斯微漂移**：每次位置签到按 3～15 米真实高斯分布偏移（含地球曲率修正与半径夹紧），并动态生成物理海拔，杜绝固定坐标特征。
- **图像哈希与 EXIF 自动重构**：每次上传照片/人脸图自动注入与当前设备配置一致的标准 APP1 Exif 并重构唯一文件哈希。
- **防抢第一名随机延迟**：发现活动后随机等待设定秒数再提交（二维码/手势自动豁免），混在正常人群中段。
- **滑块验证码自动求解**：内置零依赖纯算法自动过滑块（同时保留可选 ONNX 高精模型插口）。
- **同设备限制自愈**：触发同设备限制时自动切换新 `deviceCode` 重试。
- **签后二次核验（防“假成功”）**：提交成功 5～8 秒后自动反查服务端真实落库状态，检出静默丢单立刻推送告警提醒手动补签。
- **协议漂移哨兵**：持续监控超星核心响应结构，发现未知协议字段、未知签到类型或异常跳转自动脱敏告警。

### 3. 防限流精准课表调度（v6.1.0 核心）
- **默认北京时区**：自动锁定 `Asia/Shanghai`，无论跑在国内电脑还是海外云沙盒都不会昼夜颠倒。
- **自适应三档节奏 + 泊松仿人抖动**：
  - 上课热窗（课前 10 分钟～课后 5 分钟）：`4.5～9.5 秒` 极速探测；
  - 白天常态无课：`50～85 秒` 温和巡检；
  - 深夜时段（22:30～07:30）：`180～360 秒` 低耗值守。
- **严格仅按课表扫课（强烈推荐）**：开启后，**非上课时间彻底 0 请求静默待机**；进入某门课时间窗时，**只轮询绑定了该时间窗的真实课程**，绝不把其余无关课程拉进来陪跑。
- **本学期课程白名单**：自由勾选这学期会上课点名的课程，已结课或水课彻底屏蔽不扫。
- **大学单双周与分段周次**：支持配置「开学第一周周一日期（`termStartDate`）」，每条时间窗支持 `weeks` 规则（`"1-16"`、`"1-16单"`、`"2-16双"`、`"1,3,5-8"` 或数字数组），按北京时间自动算当前教学周，不在本周自动跳过。
- **连续限流全局熔断**：单轮连续 3 门课触发限流时，立刻中止本轮剩余课程扫描并进入 **3 分钟全局冷静期**。
- **课表缺失/过期主动催更提醒**：自动检测「严格模式空窗」「课表全部过期」「白名单/账号出现未排课新课」3 种情况，主动发 Bark/邮件【请更新课表】推送并在首页顶部展示提醒横幅，内置 **72 小时持久化防刷屏** 与 **7 天免打扰**。

### 4. 苹果风移动版 PWA 控制端（iPhone / iPad 原生手感）
- **零费用、永不掉签**：iPhone Safari 一键「添加到主屏幕」即可全屏运行，适配灵动岛与底部安全区，深浅色模式自动跟随系统。
- **四大核心页面**：
  1. **总览**：运行状态、课表催更横幅、出勤率、账号与推送健康度、下次探测倒计时；
  2. **快捷签**：一键立即扫描、课中保活 45 分钟、待处理远程代签直达、摄像头扫码、9 宫格手势盘、签到码、预设坐标一键切换；
  3. **记录**：签后二次核验时间线、协议漂移哨兵告警、一键清除单条本地已签缓存；
  4. **设置与课表**：本学期课程白名单勾选、严格按课表开关、开学日期、真实课程下拉绑定、生效周次、**一键导入/导出课表 JSON（按课名自动模糊匹配真实 `courseId`）**、坐标预设、Bark/邮件设置与一键自检。

### 5. 毫秒级通知与多隧道热备
- **iPhone Bark 0.5 秒锁屏强推送**：免费无广告，支持点击通知直达对应代签页或课表导入页（`timeSensitive` 穿透专注模式）。
- **多渠道备份**：支持钉钉、飞书、企业微信、Server酱、PushPlus、自定义 Webhook（HMAC-SHA256）与 SMTP 邮件兜底。
- **云端单端口直连 / 本地多隧道热备**：云端模式直接走公网 HTTPS 端口（免 cpolar）；本地电脑模式支持 `cpolar` / `cloudflared` 自动热备切换。

### 6. 多账号错峰联动与安全底线
- **多账号联动**：同课多账号合并侦察，发现活动后在随机错峰延迟内，各自携带独立设备指纹、独立坐标偏移与独立人脸图自动完成联动签到。
- **安全防线**：本地默认锁死 `127.0.0.1` 回环；云端模式强制 32 字节强令牌 + `HttpOnly; Secure` 长效 Cookie + 连续错误 429 封禁防爆破 + CSP Nonce；日志自动脱敏；配置文件原子写入防损坏。

---

## 二、新手使用手册（二选一部署）

### 方式 A：Windows 电脑本地运行（3 分钟上手）

#### 1. 直接下载免配置发布包（推荐新手）
在 GitHub Releases 页面按需下载：

| 版本 | 适用人群 | 环境要求 | 启动方式 |
| :--- | :--- | :--- | :--- |
| **`chaoxing-signin-poll-v6.x.x-win-x64-standalone.zip`** | 推荐小白直接下载 | **零环境依赖**（已内置官方 `runtime\node.exe`） | 完整解压后双击 **`一键启动(免装Node).bat`** |
| **`chaoxing-signin-poll-v6.x.x-portable.zip`** | 电脑已装 Node.js 20+ | 仅需 Node.js >= 20（零 `node_modules`，约 1 MB） | 解压后双击 **`启动自动签到.bat`** |

#### 2. 或从源码启动
需要 Node.js `>= 20` 与 `pnpm`：
```bash
git clone https://github.com/boxuangyang626/chaoxing-signin-poll.git
cd chaoxing-signin-poll
pnpm install
pnpm bundle
```
然后双击 `start-poll.bat`，首次按提示登录超星，浏览器打开控制台打印的 `http://127.0.0.1:5058/?token=...` 即可使用。

---

### 方式 B：InstaBox 免费云端 + iPhone 移动版（推荐，彻底不用开电脑）

详细步骤亦可参考 [docs/INSTABOX_GUIDE.md](./docs/INSTABOX_GUIDE.md)。

#### 第 1 步：在 InstaBox 终端拉取代码并打包
登录 `https://instabox.sh`，打开沙盒终端（Terminal），复制整段粘贴回车：
```bash
git clone https://github.com/boxuangyang626/chaoxing-signin-poll.git && cd chaoxing-signin-poll && pnpm install && pnpm bundle && mkdir -p data/configs
```

#### 第 2 步：登录超星账号（二选一）
- **已有电脑上的 `storage.json`**：上传到 `chaoxing-signin-poll/data/configs/storage.json`，并收紧权限：
  ```bash
  chmod 600 data/configs/storage.json
  ```
- **全新首次登录**：跑一次前台登录，按提示登完后按 `Ctrl + C` 退出：
  ```bash
  bash scripts/instabox-start.sh fg
  ```

#### 第 3 步：发布 `5058` 端口并后台拉起
1. 在终端发布 `5058` 端口，拿到专属 HTTPS 域名（形如 `https://5058-xxxx.instabox.tech`）：
   ```bash
   instabox-port publish 5058 --name pwa
   ```
2. 把下面命令里的 `你的真实域名` 替换为上一步打印的完整地址（**不要带末尾 `/`**），粘贴回车：
   ```bash
   echo 'PUBLIC_BASE_URL=https://你的真实域名' > data/instabox.env
   bash scripts/instabox-start.sh start
   ```
3. 启动后会打印 **3 条链接**：
   - **第 1 条**：iPhone Safari PWA 入口链接（带 `?token=...`）
   - **第 2 条**：iPhone 快捷指令课表唤醒链接（带 `/api/keepalive?...`）
   - **第 3 条**：健康探活链接（`/api/health`，排查故障用，平时不用管）

> **安全提醒**：第 1 条和第 2 条链接包含你的私密 Token，仅保存在自己手机备忘录里，绝不要发到群里或公开分享。

#### 第 4 步：把移动版添加到 iPhone 主屏幕
1. 用 iPhone **Safari 浏览器**打开第 1 条链接（不要用微信内置浏览器）。
2. 点底部中间 **「分享」** → 向上滑点 **「添加到主屏幕」** → 点 **「添加」**。
3. 以后直接点桌面图标即可全屏使用，自动记住登录态 30 天。

#### 第 5 步：配置免费的 Bark 0.5 秒锁屏推送
1. 在 App Store 安装免费的 **Bark - 给你的 iPhone 发推送**（开发者 **Finb**，红色底白色小狗图标；**注意不要下错成收费的 Bark Parental Control**）。
2. 打开允许通知，并在 iPhone「设置 → 通知 → Bark」里开启 **「时效性通知」**。
3. 复制 Bark 首页推送地址 `https://api.day.app/这22位字符/` 中间那串 **Device Key**。
4. 打开桌面的 **超星签到** PWA → 底部 **「设置」** → 打开 **「启用 Bark 推送」** 开关 → 填入 Device Key → 点右上角 **「保存配置」**。

#### 第 6 步：开启防限流终极设置（白名单 + 严格按课表 + JSON 导入）
1. 在 PWA「设置」页的 **「本学期课程白名单」** 勾选本学期要签到的课 → 点 **「保存配置」**。
2. 进入 **「课表与多账号错峰」** → 打开 **「严格仅按课表扫课（非上课时间 0 请求）」** → 填入 **「开学第一周周一」** 日期。
3. 用下方表单下拉选真实课程逐条添加，或点 **「导入课表 JSON」** 一键粘贴整学期课表（未填 `courseId` 时会自动按 `courseName` 模糊匹配真实课程），点「解析并导入课表」→ 点右上角 **「保存课表与联动」**。

**标准课表 JSON 模板（可直接照改粘贴）：**
```json
{
  "termStartDate": "2026-03-02",
  "windows": [
    {
      "days": [1, 3],
      "start": "08:00",
      "end": "09:40",
      "courseName": "高等数学",
      "weeks": "1-16"
    },
    {
      "days": [2],
      "start": "14:00",
      "end": "15:40",
      "courseName": "大学物理实验",
      "weeks": "1-15单"
    },
    {
      "days": [4],
      "start": "10:00",
      "end": "11:40",
      "courseName": "工程力学",
      "weeks": "2-16双"
    }
  ]
}
```
> `weeks` 支持 `"1-16"`、`"1-16单"`、`"2-16双"`、`"1,3,5-8"` 或数字数组 `[1, 3, 5]`；不写或留空默认每周生效。

#### 第 7 步：设置 iPhone「快捷指令」上课自动唤醒
1. 打开 iPhone 自带的 **「快捷指令」** → 底部 **「自动化」** → 右上角 **「+」**。
2. 选 **「特定时间」** → 填上课前 **5 分钟**（如 `07:55`）→ 重复选 **「每周」** 并勾选有课的星期几（**别错选成“每 5 天”**）→ 选 **「立即运行」**（关闭「运行前确认」）→ 下一步。
3. 搜索并添加 **「获取 URL 内容」** → 粘贴第 2 条链接（`/api/keepalive?...`）→ 点右下角三角试跑，返回 `"ok": true` 即生效。

---

## 三、日常使用与避坑 FAQ

1. **平时用完 InstaBox 怎么关？**
   直接关掉网页标签页即可，**千万不要点控制台里的手动「Pause / Stop（暂停/关机）」按钮**（手动关机的沙盒快捷指令叫不醒；直接关标签页 30 分钟后会自动休眠，下次快捷指令 1 秒自动唤醒）。
2. **怎么更新到最新版本？**
   在 InstaBox 终端跑一行命令即可（所有账号、课表、Token 都在 `data/` 里不会丢失）：
   ```bash
   cd ~/chaoxing-signin-poll && git pull && pnpm bundle && bash scripts/instabox-start.sh restart
   ```
   更新后手机**无需重新添加桌面图标**，直接点开原图标刷新即可。
3. **提示「请求似乎有些频繁」怎么办？**
   勾选 **本学期课程白名单** 并开启 **严格仅按课表扫课**（非上课时间 0 请求）；程序已内置连续 3 门限流自动熔断 + 3 分钟全局冷静期。
4. **常用云端维护命令速查**

| 目的 | 在 `~/chaoxing-signin-poll` 中执行的命令 |
| :--- | :--- |
| 启动 / 停止 / 重启 | `bash scripts/instabox-start.sh start` / `stop` / `restart` |
| 查看运行状态与日志 | `bash scripts/instabox-start.sh status` / `tail -n 30 data/instabox.log` |
| 重新查看 3 条链接 | `bash scripts/instabox-start.sh urls` |
| 重新手动登录超星 | `bash scripts/instabox-start.sh stop && bash scripts/instabox-start.sh fg` |

---

## 四、源码开发与测试命令

```bash
pnpm lint         # ESLint 检查
pnpm typecheck    # TypeScript 类型检查
pnpm build        # 编译到 build/
pnpm bundle       # esbuild 单文件打包到 dist/main.cjs
pnpm test:all     # 运行全部 7 组自动化回归测试
```

---

## 友情链接

- [LINUX DO - 新的理想型社区](https://linux.do/)
