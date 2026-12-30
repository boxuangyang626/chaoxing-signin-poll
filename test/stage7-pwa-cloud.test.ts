import assert from 'assert';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { AdaptiveScheduler } from '../src/core/scheduler';
import {
  ActiveHelperTaskItem,
  DashboardDataProvider,
  DashboardEditableConfig,
  DashboardOverview,
  isPrivateOrLoopbackAddress,
  LocalDashboardServer,
  ManualSignRequest,
} from '../src/dashboard/server';
import { SignHelperServer } from '../src/helper/gateway';

interface HttpResponseResult {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  rawBody: Buffer;
}

function httpReq(
  urlStr: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<HttpResponseResult> {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        method: options.method || 'GET',
        headers: options.headers || {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const rawBody = Buffer.concat(chunks);
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers,
            body: rawBody.toString('utf8'),
            rawBody,
          });
        });
      }
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function createMockProvider(activeTasksRef: () => ActiveHelperTaskItem[]) {
  const calls = {
    keepalive: [] as Array<{ durationMin: number; triggerScan: boolean }>,
    scanNowCount: 0,
    activeTasksCount: 0,
    presetSelected: [] as number[],
    manualSigns: [] as ManualSignRequest[],
  };

  let keepaliveRemainingSec = 0;

  const editableConfig: DashboardEditableConfig = {
    presetAddress: [
      { address: '教学楼A', lon: '113.780100', lat: '34.780100' },
      { address: '实验楼B', lon: '113.781200', lat: '34.781200' },
    ],
    signDelaySec: 3,
    antiFirstEnabled: true,
    antiFirstMinSec: 2,
    antiFirstMaxSec: 8,
    multiAccountEnabled: false,
    multiAccountStaggerMinSec: 2,
    multiAccountStaggerMaxSec: 5,
    scheduleEnabled: true,
    scheduleWindows: [],
  };

  const overview: DashboardOverview = {
    version: 'v6.0.0',
    running: true,
    startedAt: new Date().toISOString(),
    uptimeSec: 120,
    schedulerMode: 'NORMAL',
    hotCourseName: null,
    nextPollAt: Date.now() + 25_000,
    pollIntervalSec: 30,
    accounts: [
      {
        accountKey: 'acc_1',
        alias: '测试账号',
        phoneMasked: '138****0001',
        enabled: true,
        online: true,
        clientIdBound: true,
        health: 'ok',
      },
    ],
    channels: [],
    tunnel: {
      activeProvider: 'static',
      connected: true,
      publicUrlMasked: 'https://demo.instabox.tech',
    },
    stats: {
      totalAttempts: 1,
      successCount: 1,
      failedCount: 0,
      attendanceRate: 100,
      verifiedCount: 1,
      complianceChecks: 1,
      activeAlerts: 0,
    },
  };

  const provider: DashboardDataProvider = {
    getOverview() {
      return {
        ...overview,
        schedulerMode: keepaliveRemainingSec > 0 ? 'HOT_WINDOW' : overview.schedulerMode,
      };
    },
    getAttendanceRecords() {
      return [];
    },
    getSentinelAlerts() {
      return [];
    },
    getConfig() {
      return editableConfig;
    },
    async updateConfig() {
      return { ok: true, message: 'ok' };
    },
    async clearSignedRecord() {
      return { ok: true, message: 'ok' };
    },
    async runDiagnostics() {
      return {
        checkedAt: new Date().toISOString(),
        overall: 'ok',
        checks: [],
      };
    },
    getKeepaliveRemainingSec() {
      return keepaliveRemainingSec;
    },
    async triggerKeepalive(durationMin: number, triggerScan: boolean) {
      calls.keepalive.push({ durationMin, triggerScan });
      keepaliveRemainingSec = durationMin * 60;
      return {
        ok: true,
        mode: 'HOT_WINDOW',
        keepaliveRemainingSec,
        scanTriggered: triggerScan,
        message: `已激活保活热窗 ${durationMin} 分钟`,
      };
    },
    async triggerScanNow() {
      calls.scanNowCount += 1;
      return {
        ok: true,
        triggered: true,
        message: '已触发立即扫描',
      };
    },
    getActiveHelperTasks() {
      calls.activeTasksCount += 1;
      return activeTasksRef();
    },
    async selectPresetAddress(index: number) {
      calls.presetSelected.push(index);
      const picked = editableConfig.presetAddress[index];
      if (!picked) {
        return { ok: false, message: '预设索引越界' };
      }
      const next = [picked, ...editableConfig.presetAddress.filter((_, i) => i !== index)];
      editableConfig.presetAddress = next;
      return {
        ok: true,
        message: `已切换默认位置为 ${picked.address}`,
        presetAddress: next,
      };
    },
    async executeManualSign(req: ManualSignRequest) {
      calls.manualSigns.push(req);
      return {
        ok: true,
        message: `手动补签已提交 (${req.mode})`,
        detail: req.signCode || req.qrText || req.gestureCode || 'ok',
      };
    },
  };

  return { provider, calls };
}

async function run(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-stage7-'));
  const origEnv = {
    CHAOXING_DATA_DIR: process.env.CHAOXING_DATA_DIR,
    PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL,
    HELPER_PUBLIC_URL: process.env.HELPER_PUBLIC_URL,
    HELPER_SKIP_TUNNEL: process.env.HELPER_SKIP_TUNNEL,
  };

  process.env.CHAOXING_DATA_DIR = tmpDir;
  delete process.env.PUBLIC_BASE_URL;
  delete process.env.HELPER_PUBLIC_URL;
  delete process.env.HELPER_SKIP_TUNNEL;

  const serversToStop: Array<() => Promise<void> | void> = [];

  try {
    // 1. 本地默认安全红线：cloudMode: false 拒绝非回环 host，强制回落 127.0.0.1，签发 SameSite=Strict
    {
      const { provider } = createMockProvider(() => []);
      const localBootToken = 'stage7_local_boot_token_123456';
      const localServer = new LocalDashboardServer({
        cloudMode: false,
        host: '0.0.0.0',
        port: 0,
        bootToken: localBootToken,
        provider,
      });
      assert.strictEqual(localServer.getBoundHost(), '127.0.0.1', 'cloudMode=false 应强制回落 127.0.0.1');
      assert.strictEqual(localServer.wasHostFallbackTriggered(), true, '应标记 host 回落已触发');

      const started = await localServer.start();
      serversToStop.push(() => localServer.stop());
      assert.strictEqual(started.host, '127.0.0.1');

      const loginRes = await httpReq(`http://127.0.0.1:${started.port}/?token=${localBootToken}`);
      assert.strictEqual(loginRes.statusCode, 302, '本地模式 token 登录应返回 302');
      assert.strictEqual(loginRes.headers.location, '/');
      const setCookieRaw = Array.isArray(loginRes.headers['set-cookie'])
        ? loginRes.headers['set-cookie'].join('; ')
        : String(loginRes.headers['set-cookie'] || '');
      assert.ok(setCookieRaw.includes('HttpOnly'), '本地模式 Cookie 应包含 HttpOnly');
      assert.ok(setCookieRaw.includes('SameSite=Strict'), '本地模式 Cookie 应包含 SameSite=Strict');
      assert.ok(!setCookieRaw.includes('Secure'), '本地 HTTP 模式 Cookie 不应包含 Secure');
      await localServer.stop();
      console.log('  [PASS] 1. 本地默认安全红线（非回环回落 127.0.0.1 + SameSite=Strict）');
    }

    // 2. PWA 静态资源 + 云端单端口模式 + 唤醒与控制 API + 限流
    {
      // 验证 cloudMode=true 允许非回环 host 配置（不实际监听 0.0.0.0，避免本地防火墙弹窗）
      const { provider: dryProvider } = createMockProvider(() => []);
      const cloudHostCheck = new LocalDashboardServer({
        cloudMode: true,
        host: '0.0.0.0',
        port: 0,
        publicBaseUrl: 'https://demo.instabox.tech',
        provider: dryProvider,
      });
      assert.strictEqual(cloudHostCheck.getBoundHost(), '0.0.0.0', 'cloudMode=true 应允许绑定 0.0.0.0');
      assert.strictEqual(cloudHostCheck.wasHostFallbackTriggered(), false);

      const helperServer = new SignHelperServer(0, {
        publicBaseUrl: 'https://demo.instabox.tech',
        useTunnelManager: false,
      });
      serversToStop.push(() => helperServer.stop());

      const createdTask = helperServer.createTask({
        kind: 'password',
        activeId: 'STAGE7_ACT_001',
        title: '高等数学（云端单端口测试）',
        signType: '签到码签到',
        codeLength: 4,
        ttlMs: 10 * 60 * 1000,
        onSignPassword: async (code: string) => ({
          ok: code === '1234',
          message: code === '1234' ? '签到成功' : '签到码错误',
        }),
      });
      assert.strictEqual(createdTask.baseUrl, 'https://demo.instabox.tech');

      const { provider, calls } = createMockProvider(() => helperServer.getActiveTasksSnapshot());
      const cloudBootToken = 'stage7_cloud_boot_token_987654';
      const cloudServer = new LocalDashboardServer({
        cloudMode: true,
        host: '127.0.0.1',
        port: 0,
        bootToken: cloudBootToken,
        publicBaseUrl: 'https://demo.instabox.tech',
        provider,
        helperRequestHandler: (req, res) => helperServer.handleExternalRequest(req, res),
      });
      const started = await cloudServer.start();
      serversToStop.push(() => cloudServer.stop());
      const base = `http://127.0.0.1:${started.port}`;

      // 2a. PWA 静态资源（无需 Cookie / Token）
      const manifestRes = await httpReq(`${base}/manifest.json`);
      assert.strictEqual(manifestRes.statusCode, 200, '/manifest.json 应返回 200');
      const manifestJson = JSON.parse(manifestRes.body);
      assert.strictEqual(manifestJson.display, 'standalone', 'manifest.display 应为 standalone');
      assert.strictEqual(manifestJson.start_url, '/');

      const iconRes = await httpReq(`${base}/apple-touch-icon.png`);
      assert.strictEqual(iconRes.statusCode, 200, '/apple-touch-icon.png 应返回 200');
      assert.strictEqual(iconRes.headers['content-type'], 'image/png');
      assert.ok(iconRes.rawBody.length >= 8, 'PNG 图标体积不应为空');
      assert.deepStrictEqual(
        Array.from(iconRes.rawBody.subarray(0, 4)),
        [0x89, 0x50, 0x4e, 0x47],
        'PNG 魔数必须为 \\x89PNG'
      );

      const swRes = await httpReq(`${base}/sw.js`);
      assert.strictEqual(swRes.statusCode, 200, '/sw.js 应返回 200');
      assert.strictEqual(
        swRes.headers['service-worker-allowed'],
        '/',
        '/sw.js 响应头必须包含 Service-Worker-Allowed: /'
      );
      assert.ok(swRes.body.includes('/api/'), '/sw.js 必须包含 /api/ 兼容适配逻辑');
      console.log('  [PASS] 2. PWA 静态资源（manifest.json / apple-touch-icon.png / sw.js）');

      // 2b. 云端单端口 Cookie 签发
      const cloudLoginRes = await httpReq(`${base}/?token=${cloudBootToken}`, {
        headers: { 'X-Forwarded-For': '198.51.100.10' },
      });
      assert.strictEqual(cloudLoginRes.statusCode, 302, '云端 token 登录应返回 302');
      assert.strictEqual(cloudLoginRes.headers.location, '/');
      const cloudCookieRaw = Array.isArray(cloudLoginRes.headers['set-cookie'])
        ? cloudLoginRes.headers['set-cookie'].join('; ')
        : String(cloudLoginRes.headers['set-cookie'] || '');
      const cspHeader = String(cloudLoginRes.headers['content-security-policy'] || '');
      assert.ok(
        /script-src 'nonce-[^']+' 'self'/.test(cspHeader),
        'CSP script-src 应放行同源 self 以便加载 /assets/qr-decoder.min.js'
      );
      assert.strictEqual(isPrivateOrLoopbackAddress('127.0.0.1'), true);
      assert.strictEqual(isPrivateOrLoopbackAddress('10.0.0.5'), true);
      assert.strictEqual(isPrivateOrLoopbackAddress('172.16.1.2'), true);
      assert.strictEqual(isPrivateOrLoopbackAddress('192.168.1.10'), true);
      assert.strictEqual(isPrivateOrLoopbackAddress('::ffff:10.1.2.3'), true);
      assert.strictEqual(isPrivateOrLoopbackAddress('fd00::1'), true);
      assert.strictEqual(isPrivateOrLoopbackAddress('fe80::1'), true);
      assert.strictEqual(isPrivateOrLoopbackAddress('8.8.8.8'), false);
      assert.strictEqual(isPrivateOrLoopbackAddress('203.0.113.10'), false);
      assert.ok(cloudCookieRaw.includes('HttpOnly'), '云端 Cookie 应含 HttpOnly');
      assert.ok(cloudCookieRaw.includes('Secure'), '云端 HTTPS Cookie 应含 Secure');
      assert.ok(cloudCookieRaw.includes('SameSite=Lax'), '云端 Cookie 应含 SameSite=Lax');
      assert.ok(cloudCookieRaw.includes('Max-Age=2592000'), '云端 Cookie 应含 Max-Age=2592000');

      const sessionCookiePair = cloudCookieRaw.split(';')[0];

      // 2c. 单端口托管代签路由：无看板 Cookie 直接访问 /help 与 /assets/qr-decoder.min.js
      const helpRes = await httpReq(`${base}/help?token=${createdTask.token}`, {
        headers: { 'X-Forwarded-For': '198.51.100.20' },
      });
      assert.strictEqual(helpRes.statusCode, 200, '无看板 Cookie 携带有效任务 token 访问 /help 应返回 200');
      assert.ok(
        String(helpRes.headers['content-type'] || '').includes('text/html'),
        '/help 应返回 HTML 页面'
      );
      assert.ok(helpRes.body.includes('高等数学'), '/help 页面应渲染任务标题');

      const qrAssetRes = await httpReq(`${base}/assets/qr-decoder.min.js`, {
        headers: { 'X-Forwarded-For': '198.51.100.20' },
      });
      assert.strictEqual(qrAssetRes.statusCode, 200, '无看板 Cookie 访问 /assets/qr-decoder.min.js 应返回 200');
      assert.ok(
        String(qrAssetRes.headers['content-type'] || '').includes('javascript'),
        'qr-decoder.min.js 应返回 javascript Content-Type'
      );
      assert.ok(qrAssetRes.rawBody.length > 100, 'qr-decoder.min.js 内容不应为空');

      // 2d. 连续 16 次错误 X-Dashboard-Token 请求 /api/health 触发 429 限流
      const attackerIp = '203.0.113.77';
      for (let i = 1; i <= 15; i++) {
        const failRes = await httpReq(`${base}/api/health`, {
          headers: {
            'X-Dashboard-Token': `wrong_token_${i}`,
            'X-Forwarded-For': attackerIp,
          },
        });
        assert.strictEqual(failRes.statusCode, 401, `第 ${i} 次错误令牌应返回 401`);
      }
      const rateLimitedRes = await httpReq(`${base}/api/health`, {
        headers: {
          'X-Dashboard-Token': 'wrong_token_16',
          'X-Forwarded-For': attackerIp,
        },
      });
      assert.strictEqual(rateLimitedRes.statusCode, 429, '第 16 次连续错误令牌应触发 429 限流');
      const rateLimitedBody = JSON.parse(rateLimitedRes.body);
      assert.strictEqual(rateLimitedBody.error, 'too_many_requests');
      console.log('  [PASS] 3. 云端单端口模式（Cookie 安全属性 + /help 与静态资源直访 + 16 次错误触发 429）');

      // 2e. 唤醒与控制 API（使用正常客户端 IP）
      const normalIpHeaders = { 'X-Forwarded-For': '198.51.100.30' };

      const healthRes = await httpReq(`${base}/api/health?token=${cloudBootToken}`, {
        headers: normalIpHeaders,
      });
      assert.strictEqual(healthRes.statusCode, 200, 'GET /api/health?token=... 应返回 200');
      const healthJson = JSON.parse(healthRes.body);
      assert.strictEqual(healthJson.ok, true);
      assert.strictEqual(healthJson.status, 'running');
      assert.strictEqual(healthJson.cloudMode, true);
      assert.strictEqual(healthJson.accountsOnline, 1);

      const keepaliveRes = await httpReq(
        `${base}/api/keepalive?token=${cloudBootToken}&duration=45&scan=1`,
        { headers: normalIpHeaders }
      );
      assert.strictEqual(keepaliveRes.statusCode, 200, 'GET /api/keepalive 应返回 200');
      const keepaliveJson = JSON.parse(keepaliveRes.body);
      assert.strictEqual(keepaliveJson.ok, true);
      assert.strictEqual(keepaliveJson.mode, 'HOT_WINDOW');
      assert.strictEqual(keepaliveJson.keepaliveRemainingSec, 45 * 60);
      assert.strictEqual(keepaliveJson.scanTriggered, true);
      assert.strictEqual(calls.keepalive.length, 1);
      assert.deepStrictEqual(calls.keepalive[0], { durationMin: 45, triggerScan: true });

      const keepaliveCookieOnlyGet = await httpReq(
        `${base}/api/keepalive?duration=45&scan=1`,
        {
          headers: {
            ...normalIpHeaders,
            'Cookie': sessionCookiePair,
          },
        }
      );
      assert.strictEqual(
        keepaliveCookieOnlyGet.statusCode,
        401,
        'GET /api/keepalive 仅带 Cookie 应返回 401（防 SameSite=Lax 跨站导航触发）'
      );

      const keepaliveCookiePost = await httpReq(`${base}/api/keepalive`, {
        method: 'POST',
        headers: {
          ...normalIpHeaders,
          'Content-Type': 'application/json',
          'Cookie': sessionCookiePair,
        },
        body: JSON.stringify({ duration: 30, scan: false }),
      });
      assert.strictEqual(keepaliveCookiePost.statusCode, 200, 'POST /api/keepalive 携带 Cookie 应返回 200');
      assert.strictEqual(calls.keepalive.length, 2);
      assert.deepStrictEqual(calls.keepalive[1], { durationMin: 30, triggerScan: false });

      const scanNowRes = await httpReq(`${base}/api/scan-now`, {
        method: 'POST',
        headers: {
          ...normalIpHeaders,
          'Content-Type': 'application/json',
          'Cookie': sessionCookiePair,
        },
        body: '{}',
      });
      assert.strictEqual(scanNowRes.statusCode, 200, 'POST /api/scan-now 应返回 200');
      const scanNowJson = JSON.parse(scanNowRes.body);
      assert.strictEqual(scanNowJson.ok, true);
      assert.strictEqual(scanNowJson.triggered, true);
      assert.strictEqual(calls.scanNowCount, 1);

      const activeTasksRes = await httpReq(`${base}/api/active-tasks`, {
        headers: {
          ...normalIpHeaders,
          'X-Dashboard-Token': cloudBootToken,
        },
      });
      assert.strictEqual(activeTasksRes.statusCode, 200, 'GET /api/active-tasks 应返回 200');
      const activeTasksJson = JSON.parse(activeTasksRes.body);
      assert.strictEqual(activeTasksJson.ok, true);
      assert.strictEqual(calls.activeTasksCount, 1);
      assert.ok(Array.isArray(activeTasksJson.items) && activeTasksJson.items.length === 1);
      assert.strictEqual(activeTasksJson.items[0].token, createdTask.token);

      const presetRes = await httpReq(`${base}/api/preset/select`, {
        method: 'POST',
        headers: {
          ...normalIpHeaders,
          'Content-Type': 'application/json',
          'X-Dashboard-Token': cloudBootToken,
        },
        body: JSON.stringify({ index: 1 }),
      });
      assert.strictEqual(presetRes.statusCode, 200, 'POST /api/preset/select 应返回 200');
      const presetJson = JSON.parse(presetRes.body);
      assert.strictEqual(presetJson.ok, true);
      assert.deepStrictEqual(calls.presetSelected, [1]);
      assert.strictEqual(presetJson.presetAddress[0].address, '实验楼B');

      const manualSignRes = await httpReq(`${base}/api/manual-sign`, {
        method: 'POST',
        headers: {
          ...normalIpHeaders,
          'Content-Type': 'application/json',
          'Cookie': sessionCookiePair,
        },
        body: JSON.stringify({
          mode: 'password',
          signCode: '1234',
          taskToken: createdTask.token,
        }),
      });
      assert.strictEqual(manualSignRes.statusCode, 200, 'POST /api/manual-sign 应返回 200');
      const manualSignJson = JSON.parse(manualSignRes.body);
      assert.strictEqual(manualSignJson.ok, true);
      assert.strictEqual(calls.manualSigns.length, 1);
      assert.strictEqual(calls.manualSigns[0].mode, 'password');
      assert.strictEqual(calls.manualSigns[0].signCode, '1234');
      assert.strictEqual(calls.manualSigns[0].taskToken, createdTask.token);
      console.log('  [PASS] 4. 唤醒与控制 API（health / keepalive / scan-now / active-tasks / preset / manual-sign）');

      await cloudServer.stop();
      helperServer.stop();
    }

    // 3. 调度器保活热窗：AdaptiveScheduler.activateKeepalive() 强制进入 HOT_WINDOW 且到期回落
    {
      const scheduler = new AdaptiveScheduler({
        enabled: true,
        windows: [],
        rng: () => 0.5,
      });
      const sampleCourses = [
        { courseId: 'C100', classId: 'CL100', name: '高等数学' },
      ];

      // 深夜 23:10（无课程热窗）应处于 SLEEP
      const nightDate = new Date(2026, 11, 30, 23, 10, 0, 0);
      const beforePlan = scheduler.planNextTick(sampleCourses, nightDate);
      assert.strictEqual(beforePlan.mode, 'SLEEP', '深夜无课默认应为 SLEEP');
      assert.strictEqual(scheduler.getStatusSnapshot(nightDate).mode, 'SLEEP');

      // 激活 15 分钟保活热窗
      const untilMs = scheduler.activateKeepalive(15 * 60 * 1000, nightDate.getTime());
      assert.strictEqual(untilMs, nightDate.getTime() + 15 * 60 * 1000);
      assert.strictEqual(scheduler.getKeepaliveRemainingSec(nightDate.getTime()), 900);

      const duringDate = new Date(nightDate.getTime() + 5 * 60 * 1000);
      const duringPlan = scheduler.planNextTick(sampleCourses, duringDate);
      assert.strictEqual(duringPlan.mode, 'HOT_WINDOW', '保活期间应强制进入 HOT_WINDOW');
      assert.deepStrictEqual(duringPlan.hotCourseIds, ['C100']);
      const duringSnap = scheduler.getStatusSnapshot(duringDate);
      assert.strictEqual(duringSnap.mode, 'HOT_WINDOW');
      assert.strictEqual(duringSnap.keepaliveRemainingSec, 600);

      // 到期后回落至 SLEEP
      const expiredDate = new Date(nightDate.getTime() + 15 * 60 * 1000 + 1000);
      assert.strictEqual(scheduler.getKeepaliveRemainingSec(expiredDate.getTime()), 0);
      const afterPlan = scheduler.planNextTick(sampleCourses, expiredDate);
      assert.strictEqual(afterPlan.mode, 'SLEEP', '保活到期后应回落至 SLEEP');
      assert.strictEqual(scheduler.getStatusSnapshot(expiredDate).mode, 'SLEEP');
      console.log('  [PASS] 5. AdaptiveScheduler.activateKeepalive() 强制进入 HOT_WINDOW 且到期回落');
    }

    // 4. 隧道静态公网 URL 与 HELPER_SKIP_TUNNEL=1 跳过子进程
    {
      // 4a. 设置 PUBLIC_BASE_URL 时直接返回静态公网 URL，不拉起子进程
      process.env.PUBLIC_BASE_URL = 'https://static-env.instabox.tech/';
      delete process.env.HELPER_SKIP_TUNNEL;
      const helperEnv = new SignHelperServer(0, { useTunnelManager: false });
      serversToStop.push(() => helperEnv.stop());
      const envUrl = await helperEnv.startCpolarTunnel(1000);
      assert.strictEqual(envUrl, 'https://static-env.instabox.tech', 'PUBLIC_BASE_URL 应直接返回静态 URL');
      assert.strictEqual((helperEnv as any).cpolarProcess, null, '不应拉起 cpolar 子进程');
      helperEnv.stop();

      // 4b. 设置 HELPER_SKIP_TUNNEL=1 + 构造传入 publicBaseUrl 时直接返回静态 URL，不拉起子进程
      delete process.env.PUBLIC_BASE_URL;
      process.env.HELPER_SKIP_TUNNEL = '1';
      const helperSkip = new SignHelperServer(0, {
        publicBaseUrl: 'https://skip-tunnel.instabox.tech',
        useTunnelManager: false,
      });
      serversToStop.push(() => helperSkip.stop());
      const skipUrl = await helperSkip.startCpolarTunnel(1000);
      assert.strictEqual(skipUrl, 'https://skip-tunnel.instabox.tech', 'HELPER_SKIP_TUNNEL=1 应返回显式静态 URL');
      assert.strictEqual((helperSkip as any).cpolarProcess, null, 'HELPER_SKIP_TUNNEL=1 不应拉起子进程');
      helperSkip.stop();

      // 4c. HELPER_SKIP_TUNNEL=1 且无静态 URL 时返回 null 且不拉起子进程
      const helperSkipNull = new SignHelperServer(0, { useTunnelManager: false });
      serversToStop.push(() => helperSkipNull.stop());
      const nullUrl = await helperSkipNull.startCpolarTunnel(1000);
      assert.strictEqual(nullUrl, null, '无静态 URL 且 HELPER_SKIP_TUNNEL=1 应返回 null');
      assert.strictEqual((helperSkipNull as any).cpolarProcess, null, '不应拉起子进程');
      helperSkipNull.stop();
      console.log('  [PASS] 6. SignHelperServer.startCpolarTunnel() 静态 URL / HELPER_SKIP_TUNNEL=1 不拉起子进程');
    }

    console.log('\n[Stage 7] PWA & 云端单端口全量断言通过！');
  } finally {
    for (const stopFn of serversToStop) {
      try {
        await stopFn();
      } catch {
        // 忽略清理异常
      }
    }
    if (origEnv.CHAOXING_DATA_DIR === undefined) {
      delete process.env.CHAOXING_DATA_DIR;
    } else {
      process.env.CHAOXING_DATA_DIR = origEnv.CHAOXING_DATA_DIR;
    }
    if (origEnv.PUBLIC_BASE_URL === undefined) {
      delete process.env.PUBLIC_BASE_URL;
    } else {
      process.env.PUBLIC_BASE_URL = origEnv.PUBLIC_BASE_URL;
    }
    if (origEnv.HELPER_PUBLIC_URL === undefined) {
      delete process.env.HELPER_PUBLIC_URL;
    } else {
      process.env.HELPER_PUBLIC_URL = origEnv.HELPER_PUBLIC_URL;
    }
    if (origEnv.HELPER_SKIP_TUNNEL === undefined) {
      delete process.env.HELPER_SKIP_TUNNEL;
    } else {
      process.env.HELPER_SKIP_TUNNEL = origEnv.HELPER_SKIP_TUNNEL;
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // 忽略临时目录清理异常
    }
  }
}

run().catch((err) => {
  console.error('[Stage 7] 测试失败:', err);
  process.exit(1);
});
