import assert from 'assert';
import http from 'http';
import {
  AttendanceRecordItem,
  DashboardDataProvider,
  DashboardEditableConfig,
  DashboardOverview,
  DiagnosticReport,
  isLoopbackAddress,
  LocalDashboardServer,
  SentinelAlertItem,
  SESSION_COOKIE_NAME,
} from '../src/dashboard/server';
import { maskUrlToken } from '../src/utils/redact';

interface SimpleHttpResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function httpRequest(options: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<SimpleHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        path: options.path,
        method: options.method || 'GET',
        headers: options.headers || {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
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
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function assertSecurityHeaders(headers: http.IncomingHttpHeaders): string {
  assert.strictEqual(headers['x-content-type-options'], 'nosniff', '缺少 X-Content-Type-Options: nosniff');
  assert.strictEqual(headers['x-frame-options'], 'DENY', '缺少 X-Frame-Options: DENY');
  assert.strictEqual(headers['referrer-policy'], 'no-referrer', '缺少 Referrer-Policy: no-referrer');
  const cacheControl = String(headers['cache-control'] || '');
  assert.ok(cacheControl.includes('no-store'), `Cache-Control 应包含 no-store，实际为: ${cacheControl}`);
  const csp = String(headers['content-security-policy'] || '');
  const nonceMatch = csp.match(/'nonce-([A-Za-z0-9+/=]+)'/);
  assert.ok(nonceMatch && nonceMatch[1], `CSP 缺少随机 nonce: ${csp}`);
  return nonceMatch[1];
}

interface MemoryProviderFixture {
  provider: DashboardDataProvider;
  getClearedCalls: () => Array<{ activeId: string; accountKey?: string }>;
}

function createMemoryProvider(): MemoryProviderFixture {
  let configState: DashboardEditableConfig = {
    presetAddress: [
      { lon: '113.784500', lat: '34.782100', address: '示例校区教学楼A' },
    ],
    signDelaySec: 3,
    antiFirstEnabled: true,
    antiFirstMinSec: 5,
    antiFirstMaxSec: 18,
    multiAccountEnabled: true,
    multiAccountStaggerMinSec: 2,
    multiAccountStaggerMaxSec: 8,
    scheduleEnabled: true,
    activeIntervalSec: 12,
    idleIntervalSec: 90,
    scheduleWindows: [
      { days: [1, 3, 5], start: '08:00', end: '09:40', courseName: '工程热力学' },
    ],
    bark: {
      enabled: true,
      serverUrl: 'https://api.day.app',
      deviceKey: 'MOCK_SECRET_BARK_DEVICE_KEY_123456',
      group: 'chaoxing',
    },
    mail: {
      enabled: false,
      host: 'smtp.example.com',
      port: 465,
      ssl: true,
      user: 'demo@example.com',
      to: 'target@example.com',
    },
    webhooks: [
      {
        enabled: true,
        provider: 'custom',
        url: 'https://hooks.example.local/notify?token=SHOULD_BE_MASKED_999',
        hasSecret: true,
      },
    ],
  };

  let recordsState: AttendanceRecordItem[] = [
    {
      activeId: '10002026',
      accountKey: 'acc_01',
      accountLabel: '主账号',
      courseName: '工程热力学',
      signType: '位置签到',
      signedAt: '2026-12-30 08:03:12',
      status: 'verified',
      verifyStatus: 'verified',
      resultText: '[位置]签到成功',
      diagnosticHint: '二次核验已确认在榜',
      canClear: true,
    },
    {
      activeId: '10002027',
      accountKey: 'acc_01',
      accountLabel: '主账号',
      courseName: '流体力学',
      signType: '手势签到',
      signedAt: '2026-12-30 10:05:44',
      status: 'success',
      verifyStatus: 'unverified',
      resultText: '[手势]签到成功',
      canClear: true,
    },
  ];

  const alertsState: SentinelAlertItem[] = [
    {
      id: 'alert_001',
      level: 'warn',
      code: 'PROTO_FIELD_SHIFT',
      title: '签到响应字段轻微变动',
      summary: 'mobile/activeList 新增非关键字段，当前兼容策略正常通过',
      detectedAt: '2026-12-30 08:01:00',
      suggestion: '保持观察即可，无需人工介入',
    },
  ];

  const clearedCalls: Array<{ activeId: string; accountKey?: string }> = [];

  const provider: DashboardDataProvider = {
    getOverview(): DashboardOverview {
      return {
        version: 'v6.5.0-stage5',
        running: true,
        startedAt: '2026-12-30T07:00:00.000Z',
        uptimeSec: 1800,
        schedulerMode: 'HOT_WINDOW',
        hotCourseName: '工程热力学',
        nextPollAt: Date.now() + 12000,
        pollIntervalSec: 12,
        accounts: [
          {
            accountKey: 'acc_01',
            alias: '测试主号',
            phoneMasked: '138****0001',
            enabled: true,
            online: true,
            clientIdBound: true,
            lastCheckAt: '2026-12-30 08:05:00',
            lastSignAt: '2026-12-30 08:03:12',
            statusText: 'Cookie 有效',
            health: 'ok',
          },
        ],
        channels: [
          {
            channel: 'Bark',
            enabled: true,
            healthy: true,
            lastSuccessAt: '2026-12-30 08:03:13',
            detail: '延迟 82ms',
          },
          {
            channel: 'Mail',
            enabled: false,
            healthy: true,
            detail: '未启用',
          },
        ],
        tunnel: {
          activeProvider: 'cpolar',
          connected: true,
          latencyMs: 64,
          publicUrlMasked: 'https://demo-tunnel.example.local/?token=***',
          standbyProviders: ['cloudflared'],
        },
        stats: {
          totalAttempts: 12,
          successCount: 12,
          failedCount: 0,
          attendanceRate: 100,
          verifiedCount: 11,
          complianceChecks: 48,
          activeAlerts: alertsState.length,
        },
      };
    },

    getAttendanceRecords(): AttendanceRecordItem[] {
      return recordsState.slice();
    },

    getSentinelAlerts(): SentinelAlertItem[] {
      return alertsState.slice();
    },

    getConfig(): DashboardEditableConfig {
      return JSON.parse(JSON.stringify(configState));
    },

    async updateConfig(patch: Partial<DashboardEditableConfig>) {
      configState = {
        ...configState,
        ...patch,
        bark: patch.bark ? { ...configState.bark, ...patch.bark } : configState.bark,
        mail: patch.mail ? { ...configState.mail, ...patch.mail } : configState.mail,
      };
      return { ok: true, message: '配置已更新（内存 Mock）' };
    },

    async clearSignedRecord(activeId: string, accountKey?: string) {
      clearedCalls.push({ activeId, accountKey });
      const before = recordsState.length;
      recordsState = recordsState.filter((r) => r.activeId !== activeId);
      if (recordsState.length === before) {
        return { ok: false, message: `未找到记录 activeId=${activeId}` };
      }
      return { ok: true, message: `已清除去重记录 ${activeId}，可立即补签` };
    },

    async runDiagnostics(): Promise<DiagnosticReport> {
      return {
        checkedAt: new Date().toISOString(),
        overall: 'ok',
        checks: [
          { key: 'config', name: '配置文件完整性', status: 'ok', summary: '结构合法' },
          { key: 'coords', name: '位置坐标合法性', status: 'ok', summary: '1 个预设坐标均在有效范围' },
          { key: 'accounts', name: '账号会话状态', status: 'ok', summary: '1/1 在线且已绑定 clientId' },
          { key: 'notify', name: '通知通道健康', status: 'ok', summary: 'Bark 可达' },
          { key: 'tunnel', name: '多隧道热备状态', status: 'ok', summary: 'cpolar 主隧道在线，cloudflared 热备就绪' },
          { key: 'face', name: '本地人脸底照', status: 'warn', summary: '未配置本地底照（非必填）' },
        ],
      };
    },
  };

  return {
    provider,
    getClearedCalls: () => clearedCalls.slice(),
  };
}

async function runTests(): Promise<void> {
  // 1. 回环地址判断单元测试
  assert.strictEqual(isLoopbackAddress('127.0.0.1'), true);
  assert.strictEqual(isLoopbackAddress('::1'), true);
  assert.strictEqual(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.strictEqual(isLoopbackAddress('0.0.0.0'), false);
  assert.strictEqual(isLoopbackAddress('192.168.1.5'), false);
  assert.strictEqual(isLoopbackAddress('::ffff:192.168.1.5'), false);
  assert.strictEqual(isLoopbackAddress(''), false);

  const { provider, getClearedCalls } = createMemoryProvider();

  // 2. 非回环 host 构造强制回落 127.0.0.1
  const server = new LocalDashboardServer({
    host: '0.0.0.0',
    port: 0,
    provider,
    sseHeartbeatMs: 25000,
  });
  assert.strictEqual(server.getBoundHost(), '127.0.0.1', '传入 0.0.0.0 必须强制回落到 127.0.0.1');
  assert.strictEqual(server.wasHostFallbackTriggered(), true, '应标记已触发非回环 host 回落保护');

  const serverLan = new LocalDashboardServer({
    host: '192.168.1.99',
    port: 0,
    provider,
  });
  assert.strictEqual(serverLan.getBoundHost(), '127.0.0.1', '传入局域网 IP 必须强制回落到 127.0.0.1');
  assert.strictEqual(serverLan.wasHostFallbackTriggered(), true);

  const started = await server.start();
  const port = started.port;
  assert.strictEqual(started.host, '127.0.0.1');
  assert.ok(port > 0, '随机端口应大于 0');

  try {
    // 3. 未鉴权访问均返回 401 且携带全部安全头
    const unauthRoot = await httpRequest({ port, path: '/' });
    assert.strictEqual(unauthRoot.statusCode, 401);
    assertSecurityHeaders(unauthRoot.headers);
    assert.ok(unauthRoot.body.includes('本地看板需要鉴权'));

    const unauthOverview = await httpRequest({ port, path: '/api/overview' });
    assert.strictEqual(unauthOverview.statusCode, 401);
    assertSecurityHeaders(unauthOverview.headers);

    const unauthEvents = await httpRequest({ port, path: '/api/events' });
    assert.strictEqual(unauthEvents.statusCode, 401);
    assertSecurityHeaders(unauthEvents.headers);

    const unauthConfig = await httpRequest({
      port,
      path: '/api/config',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ signDelaySec: 5 }),
    });
    assert.strictEqual(unauthConfig.statusCode, 401);

    // 4. 错误 bootToken 返回 401 且不下发 Cookie
    const wrongTokenRes = await httpRequest({ port, path: '/?token=definitely-wrong-token' });
    assert.strictEqual(wrongTokenRes.statusCode, 401);
    assert.strictEqual(wrongTokenRes.headers['set-cookie'], undefined);

    // 5. 正确 bootToken 返回 302 + HttpOnly; SameSite=Strict Cookie，重定向到 /
    const bootToken = server.getBootToken();
    assert.strictEqual(bootToken.length, 64, 'bootToken 应为 256-bit (64 hex chars)');
    const authRes = await httpRequest({ port, path: `/?token=${bootToken}` });
    assert.strictEqual(authRes.statusCode, 302);
    assert.strictEqual(authRes.headers.location, '/');
    assertSecurityHeaders(authRes.headers);

    const setCookies = authRes.headers['set-cookie'];
    assert.ok(Array.isArray(setCookies) && setCookies.length === 1, '应下发 1 条 Set-Cookie');
    const cookieHeader = setCookies[0];
    assert.ok(cookieHeader.includes(`${SESSION_COOKIE_NAME}=`), 'Cookie 名称不匹配');
    assert.ok(cookieHeader.includes('HttpOnly'), 'Cookie 必须带 HttpOnly');
    assert.ok(cookieHeader.includes('SameSite=Strict'), 'Cookie 必须带 SameSite=Strict');
    assert.ok(cookieHeader.includes('Path=/'), 'Cookie 必须带 Path=/');
    const sessionCookiePair = cookieHeader.split(';')[0];

    // 6. 携带 Cookie 访问 / 返回 200 HTML 且含匹配的 CSP nonce 与 Apple HIG 标识
    const htmlRes = await httpRequest({
      port,
      path: '/',
      headers: { Cookie: sessionCookiePair },
    });
    assert.strictEqual(htmlRes.statusCode, 200);
    const pageNonce = assertSecurityHeaders(htmlRes.headers);
    assert.ok(htmlRes.body.includes('data-design-system="apple-hig"'), 'HTML 应包含 Apple HIG 标识');
    assert.ok(htmlRes.body.includes(`<style nonce="${pageNonce}">`), '内联 style nonce 必须匹配 CSP');
    assert.ok(htmlRes.body.includes(`<script nonce="${pageNonce}">`), '内联 script nonce 必须匹配 CSP');
    assert.ok(htmlRes.body.includes('EventSource("/api/events")'), '前端应内嵌 SSE EventSource 客户端');
    assert.ok(htmlRes.body.includes('function refreshRuntime()') && htmlRes.body.includes('function refreshConfig()'), '前端应拆分 refreshRuntime 与 refreshConfig 防止 SSE 冲掉表单草稿');
    assert.ok(
      htmlRes.body.includes('"poll_round"') &&
        htmlRes.body.includes('"sign_result"') &&
        htmlRes.body.includes('"post_verify"') &&
        htmlRes.body.includes('"sentinel_alert"') &&
        htmlRes.body.includes('"tunnel_failover"'),
      '前端 SSE 事件监听应与后端真实事件名对齐'
    );
    assert.ok(htmlRes.body.includes('记录与哨兵') && htmlRes.body.includes('课表与联动') && htmlRes.body.includes('配置与诊断'));

    // 6.5 脱敏工具回归验证：Bark 路径密钥与多类 Webhook query/路径密钥均正确脱敏
    const maskedBarkUrl = maskUrlToken('https://api.day.app/MyRealBarkKey987654');
    assert.strictEqual(maskedBarkUrl, 'https://api.day.app/MyR***654');
    assert.ok(!maskedBarkUrl.includes('MyRealBarkKey987654'));
    const maskedFeishuUrl = maskUrlToken('https://open.feishu.cn/open-apis/bot/v2/hook/a1b2c3d4e5f6g7h8');
    assert.strictEqual(maskedFeishuUrl, 'https://open.feishu.cn/open-apis/bot/v2/hook/a1b***7h8');
    const maskedDingUrl = maskUrlToken('https://oapi.dingtalk.com/robot/send?access_token=DT_SECRET_999&sign=SIGN_ABC');
    assert.strictEqual(maskedDingUrl, 'https://oapi.dingtalk.com/robot/send?access_token=***&sign=***');

    // 7. 验证全部 GET / POST REST API 正常 + 脱敏保护
    const overviewRes = await httpRequest({
      port,
      path: '/api/overview',
      headers: { Cookie: sessionCookiePair },
    });
    assert.strictEqual(overviewRes.statusCode, 200);
    const overviewJson = JSON.parse(overviewRes.body);
    assert.strictEqual(overviewJson.schedulerMode, 'HOT_WINDOW');
    assert.strictEqual(overviewJson.accounts[0].phoneMasked, '138****0001');
    assert.strictEqual(overviewJson.tunnel.activeProvider, 'cpolar');

    // 验证 X-Dashboard-Token 请求头同样支持鉴权
    const headerAuthRes = await httpRequest({
      port,
      path: '/api/alerts',
      headers: { 'X-Dashboard-Token': bootToken },
    });
    assert.strictEqual(headerAuthRes.statusCode, 200);
    const alertsJson = JSON.parse(headerAuthRes.body);
    assert.strictEqual(alertsJson.items.length, 1);
    assert.strictEqual(alertsJson.items[0].code, 'PROTO_FIELD_SHIFT');

    const recordsRes = await httpRequest({
      port,
      path: '/api/records',
      headers: { Cookie: sessionCookiePair },
    });
    assert.strictEqual(recordsRes.statusCode, 200);
    assert.strictEqual(JSON.parse(recordsRes.body).items.length, 2);

    const cfgRes = await httpRequest({
      port,
      path: '/api/config',
      headers: { Cookie: sessionCookiePair },
    });
    assert.strictEqual(cfgRes.statusCode, 200);
    const cfgJson = JSON.parse(cfgRes.body);
    assert.strictEqual(cfgJson.bark.deviceKey, undefined, 'GET /api/config 严禁返回明文 Bark Key');
    assert.ok(cfgJson.bark.deviceKeyMasked && cfgJson.bark.deviceKeyMasked.includes('***'), 'Bark Key 应脱敏显示');
    assert.ok(!JSON.stringify(cfgJson).includes('SHOULD_BE_MASKED_999'), 'Webhook URL 中的 token 必须脱敏');

    const diagRes = await httpRequest({
      port,
      path: '/api/diagnostics',
      method: 'POST',
      headers: { Cookie: sessionCookiePair, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.strictEqual(diagRes.statusCode, 200);
    const diagJson = JSON.parse(diagRes.body);
    assert.strictEqual(diagJson.overall, 'ok');
    assert.strictEqual(diagJson.checks.length, 6);

    const clearRes = await httpRequest({
      port,
      path: '/api/records/clear',
      method: 'POST',
      headers: { Cookie: sessionCookiePair, 'Content-Type': 'application/json' },
      body: JSON.stringify({ activeId: '10002026', accountKey: 'acc_01' }),
    });
    assert.strictEqual(clearRes.statusCode, 200);
    assert.strictEqual(JSON.parse(clearRes.body).ok, true);
    assert.strictEqual(getClearedCalls().length, 1);

    const recordsAfterClear = await httpRequest({
      port,
      path: '/api/records',
      headers: { Cookie: sessionCookiePair },
    });
    assert.strictEqual(JSON.parse(recordsAfterClear.body).items.length, 1);

    // 8. POST /api/config 校验经纬度填反拦截 (400) 与合法更新 (200) + 请求体限额 (413)
    const badCoordRes = await httpRequest({
      port,
      path: '/api/config',
      method: 'POST',
      headers: { Cookie: sessionCookiePair, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        presetAddress: [
          { lon: '39.915000', lat: '116.404000', address: '填反测试教学楼' },
        ],
      }),
    });
    assert.strictEqual(badCoordRes.statusCode, 400, '经纬度填反必须返回 400');
    const badCoordJson = JSON.parse(badCoordRes.body);
    assert.strictEqual(badCoordJson.ok, false);
    assert.ok(String(badCoordJson.message || '').includes('经纬度填反'), `错误提示应包含经纬度填反，实际: ${badCoordJson.message}`);

    const goodCfgRes = await httpRequest({
      port,
      path: '/api/config',
      method: 'POST',
      headers: { Cookie: sessionCookiePair, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        presetAddress: [
          { lon: '116.404000', lat: '39.915000', address: '正确坐标教学楼' },
        ],
        signDelaySec: 6,
        antiFirstEnabled: true,
        antiFirstMinSec: 4,
        antiFirstMaxSec: 15,
        scheduleWindows: [
          { days: [2, 4], start: '14:00', end: '15:40', courseName: '传热学' },
        ],
      }),
    });
    assert.strictEqual(goodCfgRes.statusCode, 200);
    assert.strictEqual(JSON.parse(goodCfgRes.body).ok, true);

    const cfgUpdated = JSON.parse(
      (await httpRequest({ port, path: '/api/config', headers: { Cookie: sessionCookiePair } })).body
    );
    assert.strictEqual(cfgUpdated.presetAddress[0].address, '正确坐标教学楼');
    assert.strictEqual(cfgUpdated.signDelaySec, 6);
    assert.strictEqual(cfgUpdated.scheduleWindows[0].courseName, '传热学');

    const oversizedPayload = JSON.stringify({ padding: 'x'.repeat(140 * 1024) });
    const oversizedRes = await httpRequest({
      port,
      path: '/api/config',
      method: 'POST',
      headers: { Cookie: sessionCookiePair, 'Content-Type': 'application/json' },
      body: oversizedPayload,
    });
    assert.strictEqual(oversizedRes.statusCode, 413, '超过 128KB 的 POST 请求体必须返回 413');

    // 9. SSE 实时事件流 + stop() 立即释放连接不挂起进程
    await new Promise<void>((resolve, reject) => {
      let buffer = '';
      let sawConnected = false;
      let sawSignUpdate = false;
      let stopTriggered = false;

      const timer = setTimeout(() => {
        reject(new Error(`SSE 验证超时 (connected=${sawConnected}, signUpdate=${sawSignUpdate}, buffer=${buffer})`));
      }, 6000);
      timer.unref();

      const sseReq = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/api/events',
          method: 'GET',
          headers: {
            Cookie: sessionCookiePair,
            Accept: 'text/event-stream',
          },
        },
        (sseRes) => {
          try {
            assert.strictEqual(sseRes.statusCode, 200);
            assert.ok(String(sseRes.headers['content-type'] || '').includes('text/event-stream'));
            assertSecurityHeaders(sseRes.headers);
          } catch (err) {
            clearTimeout(timer);
            reject(err);
            return;
          }

          sseRes.setEncoding('utf8');
          sseRes.on('data', (chunk: string) => {
            buffer += chunk;
            if (!sawConnected && buffer.includes('event: connected')) {
              sawConnected = true;
              const delivered = server.publishEvent('sign_update', {
                activeId: '999001',
                courseName: '水力学',
                status: 'success',
              });
              assert.strictEqual(delivered, 1, 'publishEvent 应精准投递给 1 个 SSE 客户端');
            }
            if (!sawSignUpdate && buffer.includes('event: sign_update') && buffer.includes('"activeId":"999001"')) {
              sawSignUpdate = true;
              if (!stopTriggered) {
                stopTriggered = true;
                void server.stop().catch((err) => {
                  clearTimeout(timer);
                  reject(err);
                });
              }
            }
          });

          const onDisconnected = () => {
            if (!sawSignUpdate) {
              clearTimeout(timer);
              reject(new Error('SSE 在收到 sign_update 前意外断开'));
              return;
            }
            clearTimeout(timer);
            assert.strictEqual(server.getSseClientCount(), 0, 'stop() 后 SSE 客户端集合必须清空');
            resolve();
          };

          sseRes.once('end', onDisconnected);
          sseRes.once('close', onDisconnected);
        }
      );

      sseReq.on('error', (err) => {
        if (stopTriggered) {
          clearTimeout(timer);
          resolve();
          return;
        }
        clearTimeout(timer);
        reject(err);
      });
      sseReq.end();
    });

    console.log('[stage5.test] ALL PASSED (回环强制绑定 / Token+Cookie安全鉴权 / CSP Nonce / Apple HIG UI / REST API / 坐标反填拦截 / 128KB限额 / SSE实时流与优雅关闭)');
  } finally {
    await server.stop();
  }
}

runTests().catch((err) => {
  console.error('[stage5.test] FAILED:', err);
  process.exitCode = 1;
});
