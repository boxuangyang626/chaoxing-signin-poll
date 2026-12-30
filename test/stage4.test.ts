import assert from 'assert';
import { ChildProcess } from 'child_process';
import crypto from 'crypto';
import { EventEmitter } from 'events';
import http, { IncomingMessage, ServerResponse } from 'http';
import { AddressInfo } from 'net';
import { BarkNotifier } from '../src/notify/bark';
import { EmailNotifierAdapter, NotifierHub } from '../src/notify/hub';
import { NotificationEvent, NotifyChannelResult, NotifierProvider } from '../src/notify/types';
import { resolveWebhookMode, WebhookNotifier } from '../src/notify/webhook';
import { CloudflaredTunnelProvider, extractCloudflaredUrl } from '../src/tunnel/cloudflared';
import { CpolarTunnelProvider, extractCpolarUrl } from '../src/tunnel/cpolar';
import { TunnelFailoverEvent, TunnelManager } from '../src/tunnel/manager';
import {
  STREAM_LINE_BUFFER_MAX_BYTES,
  StreamLineBuffer,
  TunnelProvider,
  TunnelStatus,
} from '../src/tunnel/types';

interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function startMockHttpServer(
  handler: (req: RecordedRequest, res: ServerResponse) => void
): Promise<{ server: http.Server; baseUrl: string; requests: RecordedRequest[] }> {
  return new Promise((resolve, reject) => {
    const requests: RecordedRequest[] = [];
    const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const record: RecordedRequest = {
          method: req.method || 'GET',
          url: req.url || '/',
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        };
        requests.push(record);
        handler(record, res);
      });
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        requests,
      });
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

class MockChildProcess extends EventEmitter {
  public readonly stdout = new EventEmitter();
  public readonly stderr = new EventEmitter();
  public readonly pid = 999999;
  public killed = false;

  public kill(): boolean {
    this.killed = true;
    return true;
  }
}

class ControllableMockTunnelProvider implements TunnelProvider {
  public readonly name: string;
  private status: TunnelStatus = 'idle';
  private url: string | null = null;
  private readonly startBehavior: (port: number) => Promise<string | null>;
  private urlListeners: Array<(url: string | null) => void> = [];
  private statusListeners: Array<(status: TunnelStatus, reason?: string) => void> = [];
  public startCalls = 0;
  public stopCalls = 0;

  constructor(name: string, startBehavior: (port: number) => Promise<string | null>) {
    this.name = name;
    this.startBehavior = startBehavior;
  }

  public async start(port: number): Promise<string | null> {
    this.startCalls += 1;
    this.status = 'starting';
    const resolved = await this.startBehavior(port);
    if (resolved) {
      this.url = resolved;
      this.status = 'online';
      for (const cb of this.statusListeners) cb('online');
      for (const cb of this.urlListeners) cb(resolved);
      return resolved;
    }
    this.url = null;
    this.status = 'failed';
    for (const cb of this.statusListeners) cb('failed', `${this.name} start failed`);
    return null;
  }

  public simulateRuntimeCrash(reason = 'unexpected disconnect'): void {
    this.url = null;
    this.status = 'failed';
    for (const cb of this.urlListeners) cb(null);
    for (const cb of this.statusListeners) cb('failed', reason);
  }

  public stop(): void {
    this.stopCalls += 1;
    this.url = null;
    this.status = 'stopped';
    for (const cb of this.urlListeners) cb(null);
    for (const cb of this.statusListeners) cb('stopped');
  }

  public getUrl(): string | null {
    return this.url;
  }

  public getStatus(): TunnelStatus {
    return this.status;
  }

  public onUrlChange(cb: (url: string | null) => void): void {
    this.urlListeners.push(cb);
  }

  public onStatusChange(cb: (status: TunnelStatus, reason?: string) => void): void {
    this.statusListeners.push(cb);
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`等待条件超时 (${timeoutMs}ms)`);
}

async function testBarkNotifier(): Promise<void> {
  const secretKey = 'FAKE_BARK_DEVICE_KEY_887766';
  const slowDelayMs = 600;
  let mode: 'ok' | 'fail500' | 'slow' = 'ok';

  const mock = await startMockHttpServer((req, res) => {
    if (mode === 'slow') {
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 200, message: 'ok' }));
        }
      }, slowDelayMs);
      timer.unref?.();
      return;
    }
    if (mode === 'fail500') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 500, message: `internal failure for ${secretKey}` }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 200, message: 'success' }));
  });

  try {
    // 1) pushUrl 模式 + timeSensitive + actionUrl + 零 Cookie 校验
    const barkViaPushUrl = new BarkNotifier({
      enabled: true,
      pushUrl: `${mock.baseUrl}/${secretKey}`,
      group: 'cx-urgent',
      sound: 'alarm',
      timeoutMs: 3000,
    });

    assert.strictEqual(barkViaPushUrl.isEnabled(), true);
    assert.strictEqual(barkViaPushUrl.getPushEndpoint(), `${mock.baseUrl}/push`);
    assert.strictEqual(barkViaPushUrl.getMaskedDeviceKey().includes(secretKey), false);

    const actionUrl = 'https://demo.trycloudflare.com/help?token=ONE_TIME_TOKEN_123';
    const res1 = await barkViaPushUrl.send({
      level: 'critical',
      title: '二维码签到需立即代签',
      body: '高等数学发起二维码签到',
      hint: '点击通知直达代签页',
      actionUrl,
    });

    assert.strictEqual(res1.ok, true);
    assert.strictEqual(res1.channel, 'bark');
    assert.strictEqual(mock.requests.length, 1);

    const req1 = mock.requests[0];
    assert.strictEqual(req1.method, 'POST');
    assert.strictEqual(req1.url, '/push');
    assert.strictEqual(req1.headers['user-agent'], 'chaoxing-signin/6.0');
    assert.strictEqual(req1.headers['cookie'], undefined);

    const payload1 = JSON.parse(req1.body);
    assert.strictEqual(payload1.device_key, secretKey);
    assert.strictEqual(payload1.level, 'timeSensitive');
    assert.strictEqual(payload1.isArchive, 1);
    assert.strictEqual(payload1.url, actionUrl);
    assert.strictEqual(payload1.group, 'cx-urgent');
    assert.strictEqual(payload1.sound, 'alarm');
    assert.ok(payload1.body.includes('高等数学发起二维码签到'));

    // 2) 分离 serverUrl + deviceKey 模式（info 级别不带 actionUrl 不强设 timeSensitive）
    const barkSplit = new BarkNotifier({
      enabled: true,
      serverUrl: mock.baseUrl,
      deviceKey: secretKey,
    });
    const res2 = await barkSplit.send({
      level: 'info',
      title: '轮询心跳正常',
      body: '当前无新签到活动',
    });
    assert.strictEqual(res2.ok, true);
    const payload2 = JSON.parse(mock.requests[1].body);
    assert.strictEqual(payload2.device_key, secretKey);
    assert.strictEqual(payload2.level, undefined);

    // 3) HTTP 500 时错误信息严禁包含明文 deviceKey
    mode = 'fail500';
    const res3 = await barkViaPushUrl.send({
      level: 'error',
      title: '测试脱敏',
      body: '触发 500',
    });
    assert.strictEqual(res3.ok, false);
    assert.ok(res3.error && !res3.error.includes(secretKey), 'Bark 错误日志不能包含明文 deviceKey');
    assert.ok(res3.error && res3.error.includes('***'), 'Bark 错误日志应使用脱敏掩码');

    // 4) 超时保护
    mode = 'slow';
    const barkFastTimeout = new BarkNotifier({
      enabled: true,
      serverUrl: mock.baseUrl,
      deviceKey: secretKey,
      timeoutMs: 220,
    });
    const res4 = await barkFastTimeout.send({
      level: 'warn',
      title: '测试超时',
      body: '慢请求',
    });
    assert.strictEqual(res4.ok, false);
    assert.ok(res4.error && res4.error.includes('超时'));
  } finally {
    await closeServer(mock.server);
  }
}

async function testWebhookNotifier(): Promise<void> {
  assert.strictEqual(resolveWebhookMode('https://ntfy.sh/chaoxing-demo-topic'), 'ntfy');
  assert.strictEqual(resolveWebhookMode('https://example.com/webhook'), 'json');
  assert.strictEqual(resolveWebhookMode('https://example.com/webhook', 'ntfy'), 'ntfy');

  const mock = await startMockHttpServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  try {
    // 1) ntfy Header 模式（含中文标题、英文标题、恶意 Cookie 剥离）
    const ntfyNotifier = new WebhookNotifier({
      enabled: true,
      url: `${mock.baseUrl}/ntfy-topic`,
      mode: 'ntfy',
      secret: 'FAKE_NTFY_TOKEN_1122',
      headers: {
        Cookie: '_uid=12345; vc3=SHOULD_NEVER_LEAK',
        'X-Chaoxing-Debug': 'leak',
        'X-Custom-Tag': 'safe-value',
      },
    });
    assert.strictEqual(ntfyNotifier.getMode(), 'ntfy');

    const actionUrl = 'https://demo.cpolar.top/help?token=SAFE_HELPER_TOKEN';
    const ntfyResZh = await ntfyNotifier.send({
      level: 'critical',
      title: '手势签到需要协助',
      body: '大学物理发起手势签到',
      actionUrl,
    });
    assert.strictEqual(ntfyResZh.ok, true);

    const ntfyReqZh = mock.requests[0];
    assert.strictEqual(ntfyReqZh.headers['cookie'], undefined);
    assert.strictEqual(ntfyReqZh.headers['x-chaoxing-debug'], undefined);
    assert.strictEqual(ntfyReqZh.headers['x-custom-tag'], 'safe-value');
    assert.strictEqual(ntfyReqZh.headers['user-agent'], 'chaoxing-signin/6.0');
    assert.strictEqual(ntfyReqZh.headers['priority'], 'urgent');
    assert.strictEqual(ntfyReqZh.headers['click'], actionUrl);
    assert.strictEqual(ntfyReqZh.headers['authorization'], 'Bearer FAKE_NTFY_TOKEN_1122');
    assert.ok(String(ntfyReqZh.headers['title'] || '').startsWith('=?UTF-8?B?'));
    assert.strictEqual(ntfyReqZh.body, '大学物理发起手势签到');

    const ntfyResAscii = await ntfyNotifier.send({
      level: 'warn',
      title: 'QR Sign Alert',
      body: 'Open helper link',
      actionUrl,
    });
    assert.strictEqual(ntfyResAscii.ok, true);
    assert.strictEqual(mock.requests[1].headers['title'], 'QR Sign Alert');
    assert.strictEqual(mock.requests[1].headers['priority'], 'high');

    // 2) json 模式 + HMAC 签名
    const jsonSecret = 'WEBHOOK_HMAC_SECRET_456';
    const jsonNotifier = new WebhookNotifier({
      enabled: true,
      url: `${mock.baseUrl}/hook-json`,
      mode: 'json',
      secret: jsonSecret,
    });
    assert.strictEqual(jsonNotifier.getMode(), 'json');

    const jsonRes = await jsonNotifier.send({
      level: 'success',
      title: '普通签到成功',
      body: '线性代数已自动完成签到',
      aid: '10086',
      uid: '9527',
      realname: '测试同学',
    });
    assert.strictEqual(jsonRes.ok, true);

    const jsonReq = mock.requests[2];
    assert.strictEqual(jsonReq.headers['cookie'], undefined);
    assert.strictEqual(jsonReq.headers['user-agent'], 'chaoxing-signin/6.0');
    const expectedSig = crypto.createHmac('sha256', jsonSecret).update(jsonReq.body, 'utf8').digest('hex');
    assert.strictEqual(jsonReq.headers['x-webhook-signature'], expectedSig);
    const parsedJson = JSON.parse(jsonReq.body);
    assert.strictEqual(parsedJson.level, 'success');
    assert.strictEqual(parsedJson.title, '普通签到成功');
    assert.strictEqual(parsedJson.aid, '10086');
  } finally {
    await closeServer(mock.server);
  }
}

async function testNotifierHubIsolationAndHealth(): Promise<void> {
  const mock = await startMockHttpServer((req, res) => {
    if (req.url === '/fail-channel') {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('simulated downstream outage');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 200, ok: true }));
  });

  try {
    const bark = new BarkNotifier({
      enabled: true,
      pushUrl: `${mock.baseUrl}/HUB_BARK_KEY_123456`,
    });
    const webhookOk = new WebhookNotifier({
      enabled: true,
      url: `${mock.baseUrl}/webhook-ok`,
      mode: 'json',
      name: 'webhook-ok',
    });
    const webhookFail500 = new WebhookNotifier({
      enabled: true,
      url: `${mock.baseUrl}/fail-channel`,
      mode: 'json',
      name: 'webhook-500',
    });
    const throwingProvider: NotifierProvider = {
      name: 'crash-channel',
      isEnabled: () => true,
      send: async (): Promise<NotifyChannelResult> => {
        throw new Error('simulated uncaught provider exception');
      },
    };

    let emailCapturedSubject = '';
    const emailAdapter = new EmailNotifierAdapter({
      mailing: {
        enabled: true,
        host: 'smtp.example.local',
        ssl: true,
        port: 465,
        user: 'bot@example.local',
        pass: 'fake-pass',
        to: 'student@example.local',
      },
      sendEmailImpl: async (args) => {
        emailCapturedSubject = args.subject || '';
        return true;
      },
    });

    const disabledEmail = new EmailNotifierAdapter({
      name: 'email-disabled',
      mailing: {
        enabled: false,
        host: 'smtp.example.local',
        ssl: true,
        port: 465,
        user: 'bot@example.local',
        pass: 'fake-pass',
        to: 'student@example.local',
      },
    });

    const hub = new NotifierHub([
      bark,
      webhookOk,
      webhookFail500,
      throwingProvider,
      emailAdapter,
      disabledEmail,
    ]);

    const event: NotificationEvent = {
      level: 'critical',
      title: '拍照签到需同学代拍',
      body: '软件工程发起拍照签到',
      aid: '202601',
      uid: 'u1001',
      realname: '张三',
      actionUrl: 'https://demo.trycloudflare.com/help?token=ABC',
    };

    const results = await hub.notify(event);
    assert.strictEqual(results.length, 5, '未启用渠道不应被派发');

    const byChannel = new Map(results.map((r) => [r.channel, r]));
    assert.strictEqual(byChannel.get('bark')?.ok, true);
    assert.strictEqual(byChannel.get('webhook-ok')?.ok, true);
    assert.strictEqual(byChannel.get('email')?.ok, true);
    assert.strictEqual(emailCapturedSubject, '拍照签到需同学代拍');
    assert.strictEqual(byChannel.get('webhook-500')?.ok, false);
    assert.strictEqual(byChannel.get('crash-channel')?.ok, false);

    const health = hub.getChannelHealth();
    const healthMap = new Map(health.map((h) => [h.channel, h]));

    assert.strictEqual(healthMap.get('bark')?.successCount, 1);
    assert.strictEqual(healthMap.get('bark')?.successRate, 1);
    assert.strictEqual(healthMap.get('bark')?.lastOk, true);
    assert.strictEqual(healthMap.get('webhook-ok')?.successCount, 1);
    assert.strictEqual(healthMap.get('webhook-500')?.failCount, 1);
    assert.strictEqual(healthMap.get('webhook-500')?.successRate, 0);
    assert.ok(healthMap.get('webhook-500')?.lastError?.includes('HTTP 500'));
    assert.strictEqual(healthMap.get('crash-channel')?.failCount, 1);
    assert.ok(healthMap.get('crash-channel')?.lastError?.includes('simulated uncaught'));
    assert.strictEqual(healthMap.get('email-disabled')?.enabled, false);
    assert.strictEqual(healthMap.get('email-disabled')?.totalCount, 0);
  } finally {
    await closeServer(mock.server);
  }
}

function testStreamLineBufferAndUrlExtractors(): void {
  // 1) 跨 3 个 chunk 还原 cpolar 域名
  const cpolarBuf = new StreamLineBuffer();
  const cpolarLines: string[] = [];
  cpolarLines.push(...cpolarBuf.push('level=info msg="tunnel established" "Url":"https://ab'));
  cpolarLines.push(...cpolarBuf.push('12cd34.r18.cpolar.t'));
  cpolarLines.push(...cpolarBuf.push('op"\r\n'));

  assert.strictEqual(cpolarLines.length, 1);
  assert.strictEqual(extractCpolarUrl(cpolarLines[0]), 'https://ab12cd34.r18.cpolar.top');

  // 2) 跨 3 个 chunk 还原 trycloudflare.com 域名
  const cfBuf = new StreamLineBuffer();
  const cfLines: string[] = [];
  cfLines.push(...cfBuf.push('2026-12-30T08:00:00Z INF |  https://alpha-be'));
  cfLines.push(...cfBuf.push('ta-gamma.trycloudf'));
  cfLines.push(...cfBuf.push('lare.com  |\n'));

  assert.strictEqual(cfLines.length, 1);
  assert.strictEqual(extractCloudflaredUrl(cfLines[0]), 'https://alpha-beta-gamma.trycloudflare.com');

  // 3) 超 64 KB 无换行输入防 OOM 截断检查
  const oomGuardBuf = new StreamLineBuffer(STREAM_LINE_BUFFER_MAX_BYTES);
  const giantNoise = 'x'.repeat(STREAM_LINE_BUFFER_MAX_BYTES * 2 + 1024);
  const emitted = oomGuardBuf.push(giantNoise);
  assert.strictEqual(emitted.length, 0);
  assert.ok(
    oomGuardBuf.getBufferedLength() <= STREAM_LINE_BUFFER_MAX_BYTES,
    `缓冲长度不应超过 ${STREAM_LINE_BUFFER_MAX_BYTES} 字节`
  );
  const flushed = oomGuardBuf.flush();
  assert.strictEqual(flushed.length, 1);
  assert.strictEqual(oomGuardBuf.getBufferedLength(), 0);
}

async function testTunnelProvidersWithMockSpawn(): Promise<void> {
  // 1) CpolarTunnelProvider 遇到无效 authtoken 立即转 failed 并脱敏日志
  const logs: string[] = [];
  const fakeCpolarToken = 'CPOLAR_SECRET_AUTH_TOKEN_9999';
  const cpolarProvider = new CpolarTunnelProvider({
    logger: (msg) => logs.push(msg),
    spawnImpl: (() => {
      const child = new MockChildProcess();
      setTimeout(() => {
        child.stdout.emit(
          'data',
          Buffer.from(`level=error msg="invalid authtoken=${fakeCpolarToken}"\n`, 'utf8')
        );
      }, 15);
      return child as unknown as ChildProcess;
    }) as any,
  });

  const cpolarUrl = await cpolarProvider.start(5055, 1000);
  assert.strictEqual(cpolarUrl, null);
  assert.strictEqual(cpolarProvider.getStatus(), 'failed');
  assert.ok(logs.length > 0);
  for (const log of logs) {
    assert.strictEqual(log.includes(fakeCpolarToken), false, 'cpolar 日志严禁泄露明文 authtoken');
  }
  cpolarProvider.stop();
  assert.strictEqual(cpolarProvider.getStatus(), 'stopped');

  // 2) CloudflaredTunnelProvider 跨 3 chunk 识别 URL -> 多次退出超限转 failed
  let spawnCount = 0;
  const cfProvider = new CloudflaredTunnelProvider({
    maxReconnects: 3,
    baseBackoffMs: 50,
    maxBackoffMs: 60,
    logger: () => undefined,
    spawnImpl: (() => {
      spawnCount += 1;
      const child = new MockChildProcess();
      if (spawnCount === 1) {
        setTimeout(() => {
          child.stderr.emit('data', Buffer.from('INF | https://stage4-qu', 'utf8'));
          child.stderr.emit('data', Buffer.from('ick-demo.trycloudf', 'utf8'));
          child.stderr.emit('data', Buffer.from('lare.com |\n', 'utf8'));
        }, 15);
        setTimeout(() => {
          child.emit('exit', 1, null);
        }, 60);
      } else {
        setTimeout(() => {
          child.emit('exit', 1, null);
        }, 15);
      }
      return child as unknown as ChildProcess;
    }) as any,
  });

  let enteredFailed = false;
  cfProvider.onStatusChange((status) => {
    if (status === 'failed') enteredFailed = true;
  });

  const cfUrl = await cfProvider.start(5055, 1000);
  assert.strictEqual(cfUrl, 'https://stage4-quick-demo.trycloudflare.com');
  assert.strictEqual(cfProvider.getStatus(), 'online');

  await waitForCondition(() => enteredFailed, 2000);
  assert.strictEqual(cfProvider.getStatus(), 'failed');
  assert.strictEqual(spawnCount, 4, '初始 1 次 + 最多重连 3 次 = 4 次后应转 failed');

  cfProvider.stop();
  assert.strictEqual(cfProvider.getStatus(), 'stopped');
}

async function testTunnelManagerFailover(): Promise<void> {
  // 场景 1：主 Provider 启动失败，自动切换备用 Provider
  const primaryFail = new ControllableMockTunnelProvider('primary-cpolar', async () => null);
  const backupOk = new ControllableMockTunnelProvider(
    'backup-cloudflared',
    async () => 'https://backup-ready.trycloudflare.com'
  );
  const startupFailovers: TunnelFailoverEvent[] = [];

  const manager1 = new TunnelManager({
    providers: [primaryFail, backupOk],
    onFailover: (ev) => startupFailovers.push(ev),
  });

  const url1 = await manager1.ensurePublicUrl(5055, 1000);
  assert.strictEqual(url1, 'https://backup-ready.trycloudflare.com');
  assert.strictEqual(primaryFail.startCalls, 1);
  assert.strictEqual(backupOk.startCalls, 1);
  assert.strictEqual(startupFailovers.length, 1);
  assert.strictEqual(startupFailovers[0].fromProvider, 'primary-cpolar');
  assert.strictEqual(startupFailovers[0].toProvider, 'backup-cloudflared');

  const ep1 = manager1.getEndpoint(5055);
  assert.strictEqual(ep1.isPublic, true);
  assert.strictEqual(ep1.provider, 'backup-cloudflared');
  assert.strictEqual(ep1.baseUrl, 'https://backup-ready.trycloudflare.com');

  const snap1 = manager1.getHealthSnapshot();
  assert.strictEqual(snap1.activeProvider, 'backup-cloudflared');
  assert.strictEqual(snap1.failoverCount, 1);

  manager1.stop();
  assert.strictEqual(primaryFail.getStatus(), 'stopped');
  assert.strictEqual(backupOk.getStatus(), 'stopped');

  // 场景 2：主 Provider 先成功在线，运行中突发掉线转 failed -> 自动热备切换到备用 Provider
  const livePrimary = new ControllableMockTunnelProvider(
    'cpolar',
    async () => 'https://live-primary.cpolar.top'
  );
  const hotStandby = new ControllableMockTunnelProvider(
    'cloudflared',
    async () => 'https://hot-standby.trycloudflare.com'
  );
  const runtimeFailovers: TunnelFailoverEvent[] = [];

  const manager2 = new TunnelManager({
    providers: [livePrimary, hotStandby],
    onFailover: (ev) => runtimeFailovers.push(ev),
  });

  const initialUrl = await manager2.ensurePublicUrl(5055, 1000);
  assert.strictEqual(initialUrl, 'https://live-primary.cpolar.top');
  assert.strictEqual(hotStandby.startCalls, 0);
  assert.strictEqual(manager2.getEndpoint(5055).provider, 'cpolar');

  // 模拟主隧道运行中突然掉线并转 failed
  livePrimary.simulateRuntimeCrash('cpolar tunnel dropped permanently');

  await waitForCondition(() => runtimeFailovers.length === 1, 2000);
  assert.strictEqual(runtimeFailovers[0].fromProvider, 'cpolar');
  assert.strictEqual(runtimeFailovers[0].toProvider, 'cloudflared');
  assert.strictEqual(runtimeFailovers[0].url, 'https://hot-standby.trycloudflare.com');

  const ep2 = manager2.getEndpoint(5055);
  assert.strictEqual(ep2.isPublic, true);
  assert.strictEqual(ep2.provider, 'cloudflared');
  assert.strictEqual(ep2.baseUrl, 'https://hot-standby.trycloudflare.com');

  const snap2 = manager2.getHealthSnapshot();
  assert.strictEqual(snap2.activeProvider, 'cloudflared');
  assert.strictEqual(snap2.isPublic, true);
  assert.strictEqual(snap2.failoverCount, 1);

  // 场景 3：stop() 后全部 Provider 归 stopped，endpoint 回退 LAN
  manager2.stop();
  assert.strictEqual(livePrimary.getStatus(), 'stopped');
  assert.strictEqual(hotStandby.getStatus(), 'stopped');

  const snapStopped = manager2.getHealthSnapshot();
  assert.strictEqual(snapStopped.activeProvider, null);
  assert.strictEqual(snapStopped.isPublic, false);
  for (const p of snapStopped.providers) {
    assert.strictEqual(p.status, 'stopped');
  }

  const lanEp = manager2.getEndpoint(5055);
  assert.strictEqual(lanEp.isPublic, false);
  assert.strictEqual(lanEp.provider, 'lan');
  assert.ok(lanEp.baseUrl.startsWith('http://') && lanEp.baseUrl.endsWith(':5055'));
}

async function runAll(): Promise<void> {
  const cases: Array<{ name: string; fn: () => Promise<void> | void }> = [
    { name: 'BarkNotifier 本地 Mock 推送/脱敏/超时验证', fn: testBarkNotifier },
    { name: 'WebhookNotifier ntfy Header 与 JSON/HMAC 模式验证', fn: testWebhookNotifier },
    { name: 'NotifierHub 并行派发故障隔离与健康统计验证', fn: testNotifierHubIsolationAndHealth },
    { name: 'StreamLineBuffer 跨 3 Chunk 还原与防 OOM 截断验证', fn: testStreamLineBufferAndUrlExtractors },
    { name: 'Cpolar/Cloudflared Provider 致命错误与重连上限转 failed 验证', fn: testTunnelProvidersWithMockSpawn },
    { name: 'TunnelManager 启动切换/运行中热备切换/stop 清理验证', fn: testTunnelManagerFailover },
  ];

  let passed = 0;
  for (const item of cases) {
    const start = Date.now();
    await item.fn();
    passed += 1;
    console.log(`[PASS] (${passed}/${cases.length}) ${item.name} (${Date.now() - start}ms)`);
  }

  console.log(`\nStage 4 全部 ${passed}/${cases.length} 项自动化测试通过！`);
}

runAll().catch((err) => {
  console.error('[FAIL] Stage 4 测试失败:', err);
  process.exit(1);
});
