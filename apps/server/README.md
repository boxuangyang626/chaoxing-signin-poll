# 服务端说明（apps/server）

## 命令解释

- `pnpm build`：转译源码到 `build/` 并复制静态资源（不会覆盖已存在的 `build/configs/storage.json`）
- `pnpm poll`：启动**定时轮询自动签到**与**同学远程代签服务**（推荐，替代环信 WebSocket 监听）
- `pnpm test-mail`：向本地缓存配置中的邮箱发送一封测试信，验证 SMTP 配置
- `pnpm test-helper`：启动模拟二维码与代签演练服务，验证 cpolar 穿透与手机扫码回调
- `pnpm start`：单次手动签到
- `pnpm serve`：启动 Koa 接口服务
- `pnpm monitor`：旧版环信 IM 监听模式（不推荐，易触发 `{ type: 16 }` 错误）
- `pnpm dev:poll` / `pnpm dev:start` / `pnpm dev:serve`：使用 `ts-node` 直接运行源码
- `pnpm lint`：运行 ESLint 校验

## 本地运行文件说明（均已加入 `.gitignore`，不会提交到 Git）

编译并运行 `pnpm poll` 后，运行期数据统一存放在 `apps/server/build/configs/` 下：

- `storage.json`：本地账号 Cookie、位置预设、签到延时、SMTP 邮箱配置
- `signed.json`：近 2 小时已签 `activeId` 持久化去重记录
- `helper.json`：（可选）自定义代签端口或固定公网域名，例如 `{"port": 5055, "publicUrl": "https://sign.example.com"}`

> 【注意】对 `src/` 目录下任何 TypeScript 文件修改后，需重新运行 `pnpm build` 才会生效。

## 基本使用方式

```bash
pnpm build
pnpm poll
```
