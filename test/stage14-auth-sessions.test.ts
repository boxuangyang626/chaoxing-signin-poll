import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import {
  DashboardDataProvider,
  DashboardEditableConfig,
  DashboardOverview,
  LocalDashboardServer,
  SESSION_COOKIE_NAME,
} from '../src/dashboard/server';
import { sanitizeUpdateLogLine } from '../src/core/selfUpdater';
import { renderDashboardHtml } from '../src/dashboard/ui';
import { getRepoRootDir } from '../src/utils/storagePath';

interface SimpleHttpResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function httpReq(
  urlStr: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<SimpleHttpResponse> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method || 'GET',
        headers: options.headers || {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function extractSessionCookie(setCookieHeader?: string | string[]): string {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  for (const item of list) {
    const m = new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`).exec(item);
    if (m && m[1]) return decodeURIComponent(m[1]);
  }
  return '';
}

function createFakeProvider(): DashboardDataProvider {
  const cfg: DashboardEditableConfig = {
    presetAddress: [],
    signDelaySec: 0,
    antiFirstEnabled: false,
    antiFirstMinSec: 0,
    antiFirstMaxSec: 0,
    multiAccountEnabled: false,
    multiAccountStaggerMinSec: 0,
    multiAccountStaggerMaxSec: 0,
    scheduleEnabled: false,
    scheduleWindows: [],
  };
  return {
    getOverview(): DashboardOverview {
      return {
        version: 'v7.2.0',
        running: true,
        schedulerMode: 'NORMAL',
        nextPollAt: Date.now() + 60_000,
        accounts: [],
        channels: [],
        tunnel: { activeProvider: 'none', connected: false },
        stats: {
          totalAttempts: 0,
          successCount: 0,
          failedCount: 0,
          attendanceRate: 0,
          verifiedCount: 0,
          complianceChecks: 0,
          activeAlerts: 0,
        },
      };
    },
    getAttendanceRecords() {
      return [];
    },
    getSentinelAlerts() {
      return [];
    },
    getConfig() {
      return { ...cfg };
    },
    async updateConfig() {
      return { ok: true, message: 'updated' };
    },
    async clearSignedRecord() {
      return { ok: true, message: 'cleared' };
    },
    async runDiagnostics() {
      return { checkedAt: new Date().toISOString(), overall: 'ok', checks: [] };
    },
    async triggerKeepalive(durationMin: number, triggerScan: boolean) {
      return {
        ok: true,
        mode: 'HOT_WINDOW',
        keepaliveRemainingSec: durationMin * 60,
        scanTriggered: triggerScan,
        message: 'ok',
      };
    },
  };
}

async function main() {
  console.log('=== Stage 14-1（TDD）：令牌与按设备会话表 ===');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-s14-1-'));
  const bootToken = crypto.randomBytes(32).toString('hex');
  const server = new LocalDashboardServer({
    host: '127.0.0.1',
    port: 0,
    provider: createFakeProvider(),
    cloudMode: true,
    bootToken,
  });

  const started = await server.start();
  const base = `http://127.0.0.1:${started.port}`;

  try {
    // 1. 不同设备登录后必须各自拿到独立的随机 session Cookie（不得共用固定 sessionToken）
    const devA = await httpReq(`${base}/?token=${bootToken}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1' },
    });
    const devB = await httpReq(`${base}/?token=${bootToken}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0' },
    });
    assert.strictEqual(devA.statusCode, 302, '设备 A 使用有效 bootToken 应返回 302');
    assert.strictEqual(devB.statusCode, 302, '设备 B 使用有效 bootToken 应返回 302');
    const cookieA = extractSessionCookie(devA.headers['set-cookie']);
    const cookieB = extractSessionCookie(devB.headers['set-cookie']);
    assert.ok(cookieA.length >= 32, '设备 A 应签发高熵会话 Cookie');
    assert.ok(cookieB.length >= 32, '设备 B 应签发高熵会话 Cookie');
    assert.notStrictEqual(cookieA, cookieB, '不同设备绝不能共用同一个全局 sessionToken');

    // 2. 会话表查询、单设备撤销与全量撤销
    const listRes = await httpReq(`${base}/api/auth/sessions`, {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${cookieA}` },
    });
    assert.strictEqual(listRes.statusCode, 200, '已登录设备应可查看 /api/auth/sessions 设备会话表');
    const listJson = JSON.parse(listRes.body);
    assert.strictEqual(listJson.sessions.length, 2, '应列出 2 台已登录设备');
    const otherSession = listJson.sessions.find((s: any) => !s.isCurrent);
    assert.ok(otherSession, '应能识别非当前设备会话');

    const revokeB = await httpReq(`${base}/api/auth/sessions/revoke`, {
      method: 'POST',
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${cookieA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: otherSession.id }),
    });
    assert.strictEqual(revokeB.statusCode, 200);
    const checkB = await httpReq(`${base}/api/overview`, {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${cookieB}` },
    });
    assert.strictEqual(checkB.statusCode, 401, '被撤销的设备 B 必须立即失效');
    const checkA = await httpReq(`${base}/api/overview`, {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${cookieA}` },
    });
    assert.strictEqual(checkA.statusCode, 200, '未被撤销的设备 A 必须继续有效');

    // 3. src/main.ts 与 scripts/instabox-start.sh 后台启动不得将明文 token= 打印进日志
    const rootDir = getRepoRootDir();
    const mainSource = fs.readFileSync(path.join(rootDir, 'src', 'main.ts'), 'utf8');
    assert.strictEqual(
      /console\.log\([^)]*(launchUrl|keepaliveShortcutUrl|\?token=)/m.test(mainSource),
      false,
      'src/main.ts 严禁把包含明文 token 的链接直接 console.log 到标准输出日志'
    );
    const scriptSource = fs.readFileSync(path.join(rootDir, 'scripts', 'instabox-start.sh'), 'utf8');
    const cmdStartMatch = /cmd_start\(\)\s*\{([\s\S]*?)^\}/m.exec(scriptSource);
    assert.ok(cmdStartMatch, '应找到 instabox-start.sh 的 cmd_start 函数');
    assert.strictEqual(
      /print_urls/.test(cmdStartMatch[1]),
      false,
      'instabox-start.sh 的 cmd_start 严禁在后台启动输出中打印明文令牌链接'
    );
    const cmdFgMatch = /cmd_fg\(\)\s*\{([\s\S]*?)^\}/m.exec(scriptSource);
    assert.ok(cmdFgMatch, '应找到 instabox-start.sh 的 cmd_fg 函数');
    assert.strictEqual(
      /print_urls/.test(cmdFgMatch[1]),
      false,
      'instabox-start.sh 的 cmd_fg 严禁在启动输出中直接倾倒明文令牌链接'
    );
    assert.strictEqual(scriptSource.includes('\r'), false, 'instabox-start.sh 必须保持纯 LF 换行');

    // 4. 更新日志脱敏应覆盖 cxst_ 与 cx_dash_session
    const secretSt = 'cxst_deadbeefcafebabe1234567890abcdef';
    const secretCookie = 'cx_dash_session=abc123def4567890';
    const sanitized = sanitizeUpdateLogLine(`leak ${secretSt} Cookie: ${secretCookie}`);
    assert.strictEqual(sanitized.includes(secretSt), false, 'sanitizeUpdateLogLine 必须脱敏 cxst_ 专用令牌');
    assert.strictEqual(sanitized.includes('abc123def4567890'), false, 'sanitizeUpdateLogLine 必须脱敏 cx_dash_session Cookie');

    // 4b. PWA 渲染应包含「设备会话与快捷令牌」卡片且无行内 style / onclick
    const renderedHtml = renderDashboardHtml({ nonce: 's14nonce', title: '测试', version: 'v7.2.0' });
    assert.ok(renderedHtml.includes('设备会话与快捷令牌'), 'PWA 设置页应包含「设备会话与快捷令牌」管理卡片');
    assert.ok(renderedHtml.includes('id="auth-sessions-list"'), '应渲染设备会话列表容器');
    assert.ok(renderedHtml.includes('id="auth-shortcut-list"'), '应渲染快捷指令专用令牌容器');
    assert.strictEqual(/\sstyle="/i.test(renderedHtml), false, '严禁引入行内 style 属性');
    assert.strictEqual(/\sonclick=/i.test(renderedHtml), false, '严禁引入内联 onclick 事件');
  } finally {
    await server.stop();
  }

  // 5. 生产严格模式（传入持久化 authStore）完整验证：
  //    - 首次从旧 dashboard-token.txt 升级：立即作废旧启动令牌（绝不保留 7 天过渡令牌），自动签发全新启动令牌
  //    - 禁止 bootToken 通杀 /api/config /api/overview /api/backup/export /api/system/self-update /api/auth/*
  //    - 专用受限 cxst_ 令牌最小权限隔离 + 单独撤销
  //    - 磁盘 dashboard-auth.json 零明文密钥
  //    - 选项 1：重启保留未撤销会话；开启 revokeSessionsOnRestart=true 时强制全量失效
  const { DashboardAuthStore } = await import('../src/dashboard/authStore');
  const authPath = path.join(tmpDir, 'dashboard-auth.json');
  const legacyTokenPath = path.join(tmpDir, 'dashboard-token.txt');
  const probeTokenPath = path.join(tmpDir, 'health-probe-token.txt');
  const legacyBootToken = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(legacyTokenPath, `${legacyBootToken}\n`, { mode: 0o600 });

  let fakeNow = Date.now();
  const strictStore = new DashboardAuthStore({
    filePath: authPath,
    legacyTokenFilePath: legacyTokenPath,
    healthProbeTokenFilePath: probeTokenPath,
    persistSessions: true,
    revokeSessionsOnRestart: false,
    now: () => fakeNow,
  });
  assert.strictEqual(strictStore.wasLegacyTokenMigrated(), true, '应检测到并迁移旧 dashboard-token.txt');
  const activeBootToken = strictStore.getInitialBootTokenForMemory();
  assert.ok(activeBootToken && activeBootToken !== legacyBootToken, '升级后必须生成全新启动令牌并作废旧令牌');

  const strictServer = new LocalDashboardServer({
    host: '127.0.0.1',
    port: 0,
    provider: createFakeProvider(),
    cloudMode: true,
    authStore: strictStore,
    allowLegacyBootTokenApi: false,
  });
  const strictStarted = await strictServer.start();
  const strictBase = `http://127.0.0.1:${strictStarted.port}`;

  try {
    // 5a. 升级后旧令牌立即全部 401（含 /api/keepalive、/api/health、/?token= 与全部管理接口）
    const legacyKeepalive = await httpReq(`${strictBase}/api/keepalive?token=${legacyBootToken}&duration=15&scan=0`);
    assert.strictEqual(legacyKeepalive.statusCode, 401, '升级后旧令牌在 /api/keepalive 必须立即返回 401');
    const legacyHealth = await httpReq(`${strictBase}/api/health`, {
      headers: { 'X-Dashboard-Token': legacyBootToken },
    });
    assert.strictEqual(legacyHealth.statusCode, 401, '升级后旧令牌在 /api/health 必须立即返回 401');
    const legacyPair = await httpReq(`${strictBase}/?token=${legacyBootToken}`);
    assert.strictEqual(legacyPair.statusCode, 401, '升级后旧启动链接必须立即返回 401');

    for (const deniedPath of ['/api/config', '/api/overview', '/api/backup/export', '/api/system/self-update', '/api/auth/sessions']) {
      const res = await httpReq(`${strictBase}${deniedPath}`, {
        method: deniedPath === '/api/backup/export' || deniedPath === '/api/system/self-update' ? 'POST' : 'GET',
        headers: { 'X-Dashboard-Token': legacyBootToken, 'Content-Type': 'application/json' },
        body: deniedPath === '/api/backup/export' || deniedPath === '/api/system/self-update' ? '{}' : undefined,
      });
      assert.strictEqual(res.statusCode, 401, `升级后旧令牌访问 ${deniedPath} 必须返回 401`);
    }

    // 5b. 旧静态 HMAC Cookie 必须直接失效 (401)
    const oldStaticHmac = crypto
      .createHmac('sha256', legacyBootToken)
      .update('chaoxing-dashboard-session-v1')
      .digest('hex');
    const oldCookieRes = await httpReq(`${strictBase}/api/overview`, {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${oldStaticHmac}` },
    });
    assert.strictEqual(oldCookieRes.statusCode, 401, '旧版全局静态 HMAC Cookie 必须立即作废');

    // 5c. 使用全新启动令牌正常设备配对 Cookie + 专用受限 cxst_ 令牌最小权限隔离
    const pair1 = await httpReq(`${strictBase}/?token=${activeBootToken}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (iPhone) Safari/604.1' },
    });
    assert.strictEqual(pair1.statusCode, 302);
    const ses1 = extractSessionCookie(pair1.headers['set-cookie']);

    const createSc = await httpReq(`${strictBase}/api/auth/shortcut-tokens`, {
      method: 'POST',
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${ses1}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '上课唤醒专用', scopes: ['keepalive'] }),
    });
    assert.strictEqual(createSc.statusCode, 200);
    const createdSc = JSON.parse(createSc.body);
    assert.ok(String(createdSc.token).startsWith('cxst_'), '新建快捷指令令牌必须使用 cxst_ 前缀');

    const scOk = await httpReq(`${strictBase}/api/keepalive?token=${createdSc.token}&duration=20&scan=0`);
    assert.strictEqual(scOk.statusCode, 200, 'keepalive 专用令牌应能调用 /api/keepalive');
    const scDeniedHealth = await httpReq(`${strictBase}/api/health?token=${createdSc.token}`);
    assert.strictEqual(scDeniedHealth.statusCode, 403, '仅 keepalive 令牌访问 /api/health 必须返回 403');
    const scDeniedConfig = await httpReq(`${strictBase}/api/config`, {
      headers: { 'X-Dashboard-Token': createdSc.token },
    });
    assert.strictEqual(scDeniedConfig.statusCode, 403, '仅 keepalive 令牌访问 /api/config 必须返回 403');

    // 撤销专用令牌不影响设备会话
    const revokeSc = await httpReq(`${strictBase}/api/auth/shortcut-tokens/revoke`, {
      method: 'POST',
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${ses1}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: createdSc.id }),
    });
    assert.strictEqual(revokeSc.statusCode, 200);
    const scAfterRevoke = await httpReq(`${strictBase}/api/keepalive?token=${createdSc.token}&duration=20&scan=0`);
    assert.strictEqual(scAfterRevoke.statusCode, 401, '撤销后的快捷指令令牌必须立即 401');
    const ses1StillOk = await httpReq(`${strictBase}/api/overview`, {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${ses1}` },
    });
    assert.strictEqual(ses1StillOk.statusCode, 200, '撤销快捷指令令牌不得影响手机 PWA 会话');

    // 5d. 磁盘 dashboard-auth.json 零明文校验
    const rawDiskAuth = fs.readFileSync(authPath, 'utf8');
    assert.strictEqual(rawDiskAuth.includes(legacyBootToken), false, '磁盘绝不能存明文旧 bootToken');
    assert.strictEqual(rawDiskAuth.includes(activeBootToken), false, '磁盘绝不能存明文新 bootToken');
    assert.strictEqual(rawDiskAuth.includes(ses1), false, '磁盘绝不能存明文 sessionSecret');
    assert.strictEqual(rawDiskAuth.includes(createdSc.token), false, '磁盘绝不能存明文快捷指令令牌');

    // 5e. 7 天后独立探活令牌依然有效，旧令牌仍 401
    fakeNow += 7 * 24 * 3600 * 1000 + 1000;
    const legacyExpired = await httpReq(`${strictBase}/api/keepalive?token=${legacyBootToken}&duration=15&scan=0`);
    assert.strictEqual(legacyExpired.statusCode, 401, '旧令牌必须持续保持 401');
    const probeToken = fs.readFileSync(probeTokenPath, 'utf8').trim();
    const probeOk = await httpReq(`${strictBase}/api/health`, {
      headers: { 'X-Dashboard-Token': probeToken },
    });
    assert.strictEqual(probeOk.statusCode, 200, '本机健康探活专用令牌 7 天后仍应正常工作');

    // 5f. 更换启动令牌：旧 bootToken 立即 401，新 bootToken 可 302
    const rotateRes = await httpReq(`${strictBase}/api/auth/boot-token/rotate`, {
      method: 'POST',
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${ses1}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ revokeAllSessions: false }),
    });
    assert.strictEqual(rotateRes.statusCode, 200);
    const rotated = JSON.parse(rotateRes.body);
    assert.notStrictEqual(rotated.bootToken, activeBootToken);
    const oldBootTry = await httpReq(`${strictBase}/?token=${activeBootToken}`);
    assert.strictEqual(oldBootTry.statusCode, 401, '更换启动令牌后旧启动链接必须返回 401');
    const newBootTry = await httpReq(`${strictBase}/?token=${rotated.bootToken}`);
    assert.strictEqual(newBootTry.statusCode, 302, '新启动令牌必须可正常换取设备会话');
    const ses2 = extractSessionCookie(newBootTry.headers['set-cookie']);

    // 5g. 选项 1：普通重启保留未撤销会话；revokeSessionsOnRestart=true 强制全部失效
    await strictServer.stop();
    const restartStore = new DashboardAuthStore({
      filePath: authPath,
      legacyTokenFilePath: legacyTokenPath,
      healthProbeTokenFilePath: probeTokenPath,
      persistSessions: true,
      revokeSessionsOnRestart: false,
      now: () => fakeNow,
    });
    const restartServer = new LocalDashboardServer({
      host: '127.0.0.1',
      port: 0,
      provider: createFakeProvider(),
      cloudMode: true,
      authStore: restartStore,
      allowLegacyBootTokenApi: false,
    });
    const restartStarted = await restartServer.start();
    const afterRestartOk = await httpReq(`http://127.0.0.1:${restartStarted.port}/api/overview`, {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${ses2}` },
    });
    assert.strictEqual(afterRestartOk.statusCode, 200, '选项 1：普通重启后未撤销设备会话应继续有效');
    await restartServer.stop();

    const forceClearStore = new DashboardAuthStore({
      filePath: authPath,
      legacyTokenFilePath: legacyTokenPath,
      healthProbeTokenFilePath: probeTokenPath,
      persistSessions: true,
      revokeSessionsOnRestart: true,
      now: () => fakeNow,
    });
    const forceClearServer = new LocalDashboardServer({
      host: '127.0.0.1',
      port: 0,
      provider: createFakeProvider(),
      cloudMode: true,
      authStore: forceClearStore,
      allowLegacyBootTokenApi: false,
    });
    const forceClearStarted = await forceClearServer.start();
    const afterForceClear = await httpReq(`http://127.0.0.1:${forceClearStarted.port}/api/overview`, {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${ses2}` },
    });
    assert.strictEqual(afterForceClear.statusCode, 401, '开启 revokeSessionsOnRestart 时重启必须清空全部会话');
    await forceClearServer.stop();

    // 5h. bootToken 在严格模式下禁止直调 /api/*；非法混合 scopes / 非数组 scopes 必须返回 400
    const strictBootCheck = new DashboardAuthStore({
      filePath: path.join(tmpDir, 'fresh-auth.json'),
      persistSessions: true,
    });
    const freshBoot = strictBootCheck.getInitialBootTokenForMemory();
    const freshServer = new LocalDashboardServer({
      host: '127.0.0.1',
      port: 0,
      provider: createFakeProvider(),
      cloudMode: true,
      authStore: strictBootCheck,
      allowLegacyBootTokenApi: false,
    });
    const freshStarted = await freshServer.start();
    const freshPair = await httpReq(`http://127.0.0.1:${freshStarted.port}/?token=${freshBoot}`);
    const freshSes = extractSessionCookie(freshPair.headers['set-cookie']);
    const badMixedScopes = await httpReq(`http://127.0.0.1:${freshStarted.port}/api/auth/shortcut-tokens`, {
      method: 'POST',
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${freshSes}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'mixed', scopes: ['keepalive', 'admin'] }),
    });
    assert.strictEqual(badMixedScopes.statusCode, 400, '混合非法 scope（keepalive+admin）必须返回 400');
    const badStrScopes = await httpReq(`http://127.0.0.1:${freshStarted.port}/api/auth/shortcut-tokens`, {
      method: 'POST',
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${freshSes}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'str', scopes: 'keepalive' }),
    });
    assert.strictEqual(badStrScopes.statusCode, 400, '非数组 scopes 必须返回 400');

    const bootDirectApi = await httpReq(`http://127.0.0.1:${freshStarted.port}/api/config`, {
      headers: { 'X-Dashboard-Token': freshBoot },
    });
    assert.strictEqual(bootDirectApi.statusCode, 401, '新实例严格模式下 bootToken 严禁直调 /api/config');

    // 5i. 伪造未知令牌连续打 /api/auth/sessions 必须返回 401 并触发 IP 429 限流（防绕过爆破防护）
    const bogusStatuses: number[] = [];
    for (let i = 0; i < 18; i++) {
      const r = await httpReq(`http://127.0.0.1:${freshStarted.port}/api/auth/sessions`, {
        headers: { 'X-Dashboard-Token': `bogus_token_${i}` },
      });
      bogusStatuses.push(r.statusCode);
    }
    assert.strictEqual(bogusStatuses[0], 401, '伪造令牌打 /api/auth/sessions 必须返回 401 而非 403');
    assert.strictEqual(
      bogusStatuses[bogusStatuses.length - 1],
      429,
      '连续伪造令牌打 /api/auth/sessions 超过阈值后必须触发 429 IP 限流'
    );
    await freshServer.stop();
  } finally {
    await strictServer.stop().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('=== Stage 14-1 测试通过 ===');
}

main().catch((err) => {
  console.error('[FAIL] Stage 14-1:', err);
  process.exit(1);
});
