<p align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="chaoxing-signin-poll logo" />
</p>

<h1 align="center">超星学习通智能签到助手 v7.2.2</h1>

<p align="center">
  <img alt="NodeJS" src="https://img.shields.io/badge/node.js-%3E%3D20-6DA55F?style=for-the-badge&logo=node.js&logoColor=white" />
  <img alt="TypeScript" src="https://img.shields.io/badge/typescript-%23007ACC.svg?style=for-the-badge&logo=typescript&logoColor=white" />
  <img alt="License" src="https://img.shields.io/badge/license-MIT-blue?style=for-the-badge" />
</p>

> 极轻单文件内核（`dist/main.cjs` 约 1.3 MB）· 同步超星 7.0.7 协议 · 支持 **Windows 电脑本地运行** 与 **InstaBox 免费云端托管** · 配套 **苹果风 iPhone 全屏移动版 PWA**、**内置向导助手与小白说明书**、**拍照/ICS 课表导入**、**作业考试截止雷达**、**AES-256-GCM 加密快照与原子回滚** 及 **按设备独立会话安全防线**。

> **免责声明**：本项目仅用于个人学习与软件工程技术研究，严禁用于商业代签、违规滥用或违反所在学校管理规定及平台服务协议的用途。使用者须自行承担相关风险与责任。

---

## 一、项目全功能清单

### 1. 全类型签到引擎（同步超星 7.0.7 协议）
- **普通签到**：发现活动自动 POST 提交，实时返回结果。
- **位置签到**：优先使用老师下发的合法中心坐标；本地预设坐标自动兜底；遇到范围偏差（`errorLocation`）自动收紧偏移重试。
- **手势签到**：自动解析微信端手势码直签；无法自动解析时推送到手机 PWA 用 **9 宫格手势盘** 划一下秒签。
- **二维码签到**：完整兼容 `SIGNIN:`、`URL` 及静态码格式，自动检测动态码过期；支持手机 PWA **直调摄像头扫码** 与 **相册选图兜底**（离线纯 JS 解码）。
- **签到码签到**：自动显示位数提示，提交前调用 `checkSignCode` 实时核对，避免错码浪费机会。
- **拍照签到**：支持自动调用网盘图片直签；缺图时生成一次性远程上传页，手机拍完直接代传并签到。
- **人脸识别签到**：自动拉取官方底照换取 `faceEnc` 提交；触发底图复用合规校验时，自动对图片做轻度像素变异并重传换新凭证重试；支持强确认重试。

### 2. 反静默合规校验拟真与自愈防线
- **真实 GPS 高斯微漂移**：每次位置签到按 3～15 米真实高斯分布偏移（含地球曲率修正与半径夹紧），并动态生成物理海拔，杜绝固定坐标特征。
- **图像哈希与 EXIF 自动重构**：每次上传照片/人脸图自动注入与当前设备配置一致的标准 APP1 Exif 并重构唯一文件哈希。
- **防抢第一名随机延迟**：发现活动后随机等待设定秒数再提交（二维码/手势自动豁免，支持剩余时间动态夹紧与 `<25s` 急签保护）。
- **滑块验证码自动求解**：内置零依赖纯算法自动过滑块（同时保留可选 ONNX 高精模型插口）。
- **同设备限制自愈**：触发同设备限制时自动切换新 `deviceCode` 重试。
- **签后二次核验（防“假成功”）**：提交成功 5～8 秒后自动反查服务端真实落库状态，检出静默丢单立刻推送告警提醒手动补签。
- **协议漂移哨兵**：持续监控超星核心响应结构，发现未知协议字段、未知签到类型或异常跳转自动脱敏告警。

### 3. 防限流精准课表调度（v6.2–v7.2 持续进化）
- **默认北京时区**：自动锁定 `Asia/Shanghai`，无论跑在国内电脑还是海外云沙盒都不会昼夜颠倒。
- **自适应三档节奏 + 泊松仿人抖动**：
  - 上课热窗（课前 10 分钟～课后 5 分钟）：`4.5～9.5 秒` 极速探测；
  - 白天常态无课：`50～85 秒` 温和巡检；
  - 深夜时段（22:30～07:30）：`180～360 秒` 低耗值守。
- **严格仅按课表扫课（强烈推荐）**：开启后，**非上课时间彻底 0 请求静默待机**（含调度器、轮询器、学业雷达与 IM 监听跨模块一致）；进入某门课时间窗时，**只轮询绑定了该时间窗的真实课程**。
- **本学期课程白名单与单双周**：自由勾选本学期课程；支持「开学第一周周一日期（`termStartDate`）」与 `weeks`（`"1-16"`、`"1-16单"`、`"2-16双"`、`"1,3,5-8"` 或数字数组）。
- **多种课表一键导入**：支持标准 JSON 导入/导出（模糊匹配真实 `courseId`）、学校导出的 `.ics` 课表文件导入以及课表截图识别。
- **连续限流全局熔断**：单轮连续 3 门课触发限流时，立刻中止本轮剩余课程扫描并进入 **3 分钟全局冷静期**。
- **课表缺失/过期主动催更提醒**：自动检测「严格模式空窗」「课表全部过期」「白名单/账号出现未排课新课」，主动发提醒并在首页展示横幅（72 小时防刷屏与 7 天免打扰）。

### 4. 学业雷达与分课程出勤账本（v7.0+）
- **作业/考试截止雷达（断网缓存保护与多维防误报，v7.2.1 强化）**：
  - 仅在确认 HTTP 2xx 且识别出合法列表容器或明确“暂无”标志时替换对应分区缓存，断网或登录过期绝不清空已有待办，自动短间隔退避重试（`5m → 15m → 30m → 60m`）；
  - 多账号同课同 `workId` / `examId` 严格按 `accountKey + classId + courseId` 隔离存储与去重提醒，互不覆盖；
  - 显式解析 `Z` / `+08:00` / `-05:00` 等时区偏移与毫秒精度（无时区后缀默认按北京时间 UTC+8），拒绝非法公历日期溢出，不再出现早 8 小时提醒；
  - 优先提取属性/链接/JS 回调中的有效外部 ID（忽略 `'0'`/`'-1'` 占位值，不扫标题纯文本），无编号且仅有浮动剩余时间时不再漂移重复提醒，同课重名作业自动稳定区分不吞单；
  - 仅依据 `data-status` 属性与剔除嵌套标题后的独立状态标签判定完成状态，标题含“已完成/已提交/已结束”但实际未交的作业不再被漏报。
- **随堂测验 / 抢答强提醒**：监听课堂互动事件并即时强提醒（只提醒不代交）。
- **分课程出勤统计账本**：本地追加写 `sign-history.jsonl`，冷重启重载幂等无翻倍。

### 5. 苹果风移动版 PWA、内置向导助手与小白说明书（v7.1–v7.2）
- **零费用、永不掉签**：iPhone Safari 一键「添加到主屏幕」即可全屏运行，适配灵动岛与底部安全区，深浅色模式自动跟随系统。
- **四大核心页面**：总览、快捷签、记录、设置与课表（含设备会话管理、更新检查与重启卡片）。
- **内置向导助手与万能投递箱**：右下角可拖动自动贴边隐藏悬浮球，支持直接投递 `.ics` 课表、课表截图、Bark 链接、教室坐标、人脸底照/拍照底图、二维码截图和加密备份文件，先预览后确认保存并支持一键撤销；可选接入国内免代理 AI（如智谱清言免费额度），零 Key 也能正常使用。
- **小白手把手说明书 + 大白话更新通告**：顶栏与设置页内置「说明」入口，覆盖 5 分钟上手、6 种签到用法与排障急救；更新后自动弹出大白话更新说明。
- **手机端极速一键更新与严格依赖锁（v7.2.2 提速）**：支持在手机设置页检查更新与一键拉取重启；`scripts/instabox-start.sh update` 在依赖锁未变更时自动跳过重复安装，直接并行极速打包主内核（`--main-only`）并端口探活秒启，依赖文件变更时仍强制执行 `pnpm install --frozen-lockfile`，锁不一致直接中止告警；同时对失效旧会话实施 401 熔断清理与并发折叠防 429 自锁，`GET /` 限流时展示友好倒计时提示页。

### 6. 毫秒级通知、加密搬家与阶段 0 安全加固
- **真实送达回执与失败持久化补发队列**：严格校验推送服务商受理状态（Bark `code === 200`、SMTP `250 OK`、Webhook `2xx`）；未真正送达推送服务商前**绝不写入冷却时间**，自动持久化到独立重试队列（`schedule-notify-queue.json` / `homework-radar-notify-queue.json`）按退避重试补发。
- **多渠道备份**：支持 Bark 0.5 秒锁屏强推送、钉钉、飞书、企业微信、Server酱、PushPlus、自定义 Webhook（HMAC-SHA256）与 SMTP 邮件。
- **AES-256-GCM 端到端加密快照、强口令与原子回滚（v7.2.1 强化）**：支持一键导出加密快照及同步私有 GitHub Gist；新导出加密强制 **12 位以上强口令**（拒绝常见弱口令、空白凑位与连续/键盘序列），**解密恢复 100% 兼容老版本 6 位旧备份口令**；恢复前**全量预校验**所有文件名（白名单/防路径穿越）与 JSON/JSONL 内容合法性，写盘前捕获旧文件原始字节快照，任一文件写盘失败立即**逆序原子回滚**全部变更且显式上报回滚异常，绝不波及本机认证与队列文件。
- **按设备独立会话与零明文日志防线**：
  - 看板认证迁移至 `data/dashboard-auth.json`（`0600`，仅存 SHA-256 哈希），每台登录设备签发独立随机 `cx_dash_session` Cookie，支持在「设备会话与快捷令牌」卡片按设备踢下线或一键全量撤销；
  - 快捷指令改用权限受限、前缀为 `cxst_` 的可独立撤销专用令牌（仅 `keepalive` / `health` 等最小权限）；旧版 `dashboard-token.txt` 自动平滑降级为 7 天临时受限快捷令牌；
  - 伪造/过期/已撤销令牌统一返回 `401` 计入 IP `429` 防爆破封禁；启动日志严格禁止打印任何明文令牌；支持 `bash scripts/instabox-start.sh rotate-token` 安全轮换。
- **云端单端口直连 / 本地多隧道热备**：云端模式走平台 HTTPS 端口（免 cpolar）；本地电脑模式支持 `cpolar` / `cloudflared` 自动热备切换，不建议暴露局域网明文 HTTP。

---

## 二、新手使用手册（二选一部署）

### 方式 A：Windows 电脑本地运行（3 分钟上手）

#### 1. 直接下载免配置发布包（推荐新手）
在 GitHub Releases 页面按需下载：

| 版本 | 适用人群 | 环境要求 | 启动方式 |
| :--- | :--- | :--- | :--- |
| **`chaoxing-signin-poll-v7.x.x-win-x64-standalone.zip`** | 推荐小白直接下载 | **零环境依赖**（已内置官方 `runtime\node.exe`） | 完整解压后双击 **`一键启动(免装Node).bat`** |
| **`chaoxing-signin-poll-v7.x.x-portable.zip`** | 电脑已装 Node.js 20+ | 仅需 Node.js >= 20（零 `node_modules`，约 1.3 MB） | 解压后双击 **`启动自动签到.bat`** |

#### 2. 或从源码启动
需要 Node.js `>= 20` 与 `pnpm`：
```bash
git clone https://github.com/boxuangyang626/chaoxing-signin-poll.git
cd chaoxing-signin-poll
pnpm install --frozen-lockfile
pnpm bundle
```
然后双击 `start-poll.bat`，首次按提示登录超星，浏览器打开控制台打印的 `http://127.0.0.1:5058/?token=...` 即可使用。

---

### 方式 B：InstaBox 免费云端 + iPhone 移动版（推荐，彻底不用开电脑）

详细步骤亦可参考 [docs/INSTABOX_GUIDE.md](./docs/INSTABOX_GUIDE.md)。

#### 第 1 步：在 InstaBox 终端拉取代码并打包
登录 `https://instabox.sh`，打开沙盒终端（Terminal），复制整段粘贴回车：
```bash
git clone https://github.com/boxuangyang626/chaoxing-signin-poll.git && cd chaoxing-signin-poll && pnpm install --frozen-lockfile && pnpm bundle && mkdir -p data/configs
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
3. 出于安全考虑，启动日志**不会打印明文令牌**。需要查看入口地址或快捷指令链接时，请手动运行：
   ```bash
   bash scripts/instabox-start.sh urls
   ```
   （首次配好后可在手机 PWA「设置 → 设备会话与快捷令牌」中为快捷指令签发独立的 `cxst_` 受限令牌，并随时按设备撤销。）

> **安全提醒**：入口链接与快捷指令令牌均为私密凭证，仅保存在自己手机备忘录或快捷指令里，绝不要发到群里或公开分享。

#### 第 4 步：把移动版添加到 iPhone 主屏幕
1. 用 iPhone **Safari 浏览器**打开 PWA 入口链接（不要用微信内置浏览器）。
2. 点底部中间 **「分享」** → 向上滑点 **「添加到主屏幕」** → 点 **「添加」**。
3. 以后直接点桌面图标即可全屏使用，按设备独立维持登录会话，可随时在设置页撤销旧设备。

#### 第 5 步：配置免费的 Bark 0.5 秒锁屏推送
1. 在 App Store 安装免费的 **Bark - 给你的 iPhone 发推送**（开发者 **Finb**，红色底白色小狗图标；**注意不要下错成收费的 Bark Parental Control**）。
2. 打开允许通知，并在 iPhone「设置 → 通知 → Bark」里开启 **「时效性通知」**。
3. 复制 Bark 首页推送地址 `https://api.day.app/这22位字符/` 中间那串 **Device Key**（也可直接把整条链接丢给右下角「向导助手」自动提取）。
4. 打开桌面的 **超星签到** PWA → 底部 **「设置」** → 打开 **「启用 Bark 推送」** 开关 → 填入 Device Key → 点右上角 **「保存配置」**。

#### 第 6 步：开启防限流终极设置（白名单 + 严格按课表 + 课表导入）
1. 在 PWA「设置」页的 **「本学期课程白名单」** 勾选本学期要签到的课 → 点 **「保存配置」**。
2. 进入 **「课表与多账号错峰」** → 打开 **「严格仅按课表扫课（非上课时间 0 请求）」** → 填入 **「开学第一周周一」** 日期。
3. 可直接把 `.ics` 课表或截图丢给「向导助手」，或在页面点击 **「导入课表 JSON」** 一键粘贴（未填 `courseId` 时会自动按 `courseName` 模糊匹配真实课程），确认后点 **「保存课表与联动」**。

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
3. 搜索并添加 **「获取 URL 内容」** → 粘贴快捷指令唤醒链接（`/api/keepalive?token=cxst_...`）→ 点右下角三角试跑，返回 `"ok": true` 即生效。

---

## 三、日常使用与避坑 FAQ

1. **平时用完 InstaBox 怎么关？**
   直接关掉网页标签页即可，**千万不要点控制台里的手动「Pause / Stop（暂停/关机）」按钮**（手动关机的沙盒快捷指令叫不醒；直接关标签页 30 分钟后会自动休眠，下次快捷指令 1 秒自动唤醒）。
2. **怎么更新到最新版本？**
   推荐直接在手机 PWA「设置 → 云端版本与一键更新」点击 **「一键拉取并重启」**；或在 InstaBox 终端运行：
   ```bash
   cd ~/chaoxing-signin-poll && bash scripts/instabox-start.sh update
   ```
   （脚本强制执行 `pnpm install --frozen-lockfile`，锁文件异常会自动中止报错；账号、课表、会话都在 `data/` 里不会丢失。）
3. **提示「请求似乎有些频繁」怎么办？**
   勾选 **本学期课程白名单** 并开启 **严格仅按课表扫课**（非上课时间 0 请求）；程序已内置连续 3 门限流自动熔断 + 3 分钟全局冷静期。
4. **怀疑链接或令牌泄露了怎么办？**
   在手机 PWA「设置 → 设备会话与快捷令牌」中一键撤销异常设备或令牌；或在终端执行 `bash scripts/instabox-start.sh rotate-token` 轮换启动令牌。
5. **常用云端维护命令速查**

| 目的 | 在 `~/chaoxing-signin-poll` 中执行的命令 |
| :--- | :--- |
| 启动 / 停止 / 重启 | `bash scripts/instabox-start.sh start` / `stop` / `restart` |
| 安全更新（强制锁文件） | `bash scripts/instabox-start.sh update` |
| 轮换登录启动令牌 | `bash scripts/instabox-start.sh rotate-token` |
| 查看运行状态与日志 | `bash scripts/instabox-start.sh status` / `tail -n 30 data/instabox.log` |
| 手动查看入口链接 | `bash scripts/instabox-start.sh urls` |
| 重新手动登录超星 | `bash scripts/instabox-start.sh stop && bash scripts/instabox-start.sh fg` |

---

## 四、源码开发与测试命令

```bash
pnpm lint         # ESLint 检查
pnpm typecheck    # TypeScript 类型检查
pnpm build        # 编译到 build/
pnpm bundle       # esbuild 单文件打包到 dist/main.cjs
pnpm test:all     # 运行全部 26 组自动化回归测试
```

---

## 友情链接

- [LINUX DO - 新的理想型社区](https://linux.do/)
