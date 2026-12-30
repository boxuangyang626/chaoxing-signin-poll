import assert from 'assert';
import { spawnSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { PollConfig, PollRunner, SignRecordCallbackPayload } from '../src/core/pollRunner';
import { PostSignVerifier } from '../src/core/postVerifier';
import { ProtocolDriftSentinel } from '../src/core/protocolSentinel';
import { AdaptiveScheduler } from '../src/core/scheduler';
import { RelayHandlers, ScoutRelayCoordinator } from '../src/core/scoutRelay';
import { SignedStoreManager } from '../src/core/stateStore';
import { AsyncTaskRunner } from '../src/core/taskRunner';
import { createRuntimeDashboardProvider, RuntimeAccountState } from '../src/dashboard/provider';
import { LocalDashboardServer } from '../src/dashboard/server';
import { getQrDecoderAssetPath, SignHelperServer } from '../src/helper/gateway';
import { NotifierHub } from '../src/notify/hub';
import { QRCodeSign } from '../src/protocol/actions/qrcode';
import { ScheduleStore } from '../src/protocol/actions/schedule';
import {
  ACTIVELIST,
  PPTACTIVEINFO,
  PPTSIGN,
  PRESIGN,
} from '../src/protocol/api';
import {
  getOrCreateDeviceProfile,
  setDeviceProfileMemoryOnly,
  updateDeviceProfile,
} from '../src/protocol/chaoxingProtocol';
import { parseJpegExifMeta } from '../src/protocol/realism';
import { destroyHttpAgents } from '../src/protocol/request';
import { TunnelManager } from '../src/tunnel/manager';
import { TunnelProvider, TunnelStatus } from '../src/tunnel/types';

function httpReq(
  urlStr: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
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

function createMockTunnelProvider(
  name: string,
  behavior: { startUrl: string | null; failLaterMs?: number }
): TunnelProvider & { triggerRuntimeFailure: () => void } {
  let status: TunnelStatus = 'idle';
  let url: string | null = null;
  const statusListeners: Array<(s: TunnelStatus, reason?: string) => void> = [];
  const urlListeners: Array<(u: string | null) => void> = [];

  return {
    name,
    async start(): Promise<string | null> {
      if (!behavior.startUrl) {
        status = 'failed';
        for (const cb of statusListeners) cb('failed', `${name} unavailable`);
        return null;
      }
      url = behavior.startUrl;
      status = 'online';
      for (const cb of statusListeners) cb('online');
      for (const cb of urlListeners) cb(url);
      return url;
    },
    stop(): void {
      status = 'stopped';
      url = null;
    },
    getUrl(): string | null {
      return url;
    },
    getStatus(): TunnelStatus {
      return status;
    },
    onStatusChange(cb): void {
      statusListeners.push(cb);
    },
    onUrlChange(cb): void {
      urlListeners.push(cb);
    },
    triggerRuntimeFailure(): void {
      status = 'failed';
      url = null;
      for (const cb of statusListeners) cb('failed', `${name} runtime crash`);
    },
  };
}

function buildMinimalJpegWithCxComment(): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const comPayload = Buffer.from('cx_legacy_123456', 'ascii');
  const com = Buffer.alloc(4 + comPayload.length);
  com[0] = 0xff;
  com[1] = 0xfe;
  com.writeUInt16BE(comPayload.length + 2, 2);
  comPayload.copy(com, 4);

  const dqt = Buffer.alloc(4 + 65);
  dqt[0] = 0xff;
  dqt[1] = 0xdb;
  dqt.writeUInt16BE(67, 2);
  dqt[4] = 0x00;
  for (let i = 0; i < 64; i++) dqt[5 + i] = 16;

  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00]);
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, com, dqt, sos, eoi]);
}

async function run(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-stage6-'));
  const origDataDir = process.env.CHAOXING_DATA_DIR;
  const origUrls = {
    activeList: ACTIVELIST.URL,
    pptInfo: PPTACTIVEINFO.URL,
    preSign: PRESIGN.URL,
    pptSign: PPTSIGN.URL,
  };

  process.env.CHAOXING_DATA_DIR = tmpDir;
  setDeviceProfileMemoryOnly(true);

  const barkRequests: Array<{ title: string; body: string; level?: string; url?: string }> = [];
  const signSubmissions: Array<Record<string, string>> = [];
  const preSignCalls = new Map<string, number>();
  let modeActiveCourseRateLimited = false;
  let forceFalseSuccessActiveId = '';
  let activeScenario: 'loc_verified' | 'general_false_success' | 'rate_limit' = 'loc_verified';

  const mockChaoxing = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');

      if (u.pathname === '/activelist') {
        const cid = u.searchParams.get('courseId') || '';
        if (activeScenario === 'rate_limit' && modeActiveCourseRateLimited && cid === 'C_RATE') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: null }));
          return;
        }
        const now = Date.now();
        const activities =
          activeScenario === 'loc_verified'
            ? [
              {
                id: 'ACT_LOC_601',
                status: 1,
                activeType: 2,
                otherId: 4,
                nameOne: '高数位置签到',
                startTime: now - 5000,
              },
            ]
            : activeScenario === 'general_false_success'
              ? [
                {
                  id: 'ACT_FALSE_602',
                  status: 1,
                  activeType: 2,
                  otherId: 0,
                  nameOne: '大物普通签到',
                  startTime: now - 3000,
                },
              ]
              : [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { activeList: activities } }));
        return;
      }

      if (u.pathname === '/pptinfo') {
        const aid = u.searchParams.get('activeId') || '';
        if (aid === 'ACT_LOC_601') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              data: {
                id: aid,
                otherId: 4,
                ifphoto: 0,
                locationLatitude: '34.817038',
                locationLongitude: '113.516288',
                locationText: '教学楼中心',
                locationRange: 20,
                // 故意注入一个未知非空字段，触发 ProtocolDriftSentinel
                mysteryProtocolFlagV9: 'enabled_trial',
              },
            })
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { id: aid, otherId: 0, ifphoto: 0 } }));
        return;
      }

      if (u.pathname === '/presign') {
        const aid = u.searchParams.get('activePrimaryId') || '';
        const callCount = (preSignCalls.get(aid) || 0) + 1;
        preSignCalls.set(aid, callCount);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        if (callCount === 1) {
          res.end('<html><body>signstatus=0</body></html>');
          return;
        }
        // 二次核验请求
        if (aid === forceFalseSuccessActiveId) {
          res.end('<html><body>signstatus=0</body></html>');
        } else {
          res.end('<html><body>{"primaryAttend":{"status":1}}</body></html>');
        }
        return;
      }

      if (u.pathname === '/pptsign') {
        const form = new URLSearchParams(bodyStr);
        const obj: Record<string, string> = {};
        for (const [k, v] of form.entries()) obj[k] = v;
        signSubmissions.push(obj);
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('success');
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });
  });

  const mockBark = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        barkRequests.push({
          title: parsed.title,
          body: parsed.body,
          level: parsed.level,
          url: parsed.url,
        });
      } catch {
        // ignore
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 200, message: 'success' }));
    });
  });

  let helperServer: SignHelperServer | null = null;
  let dashboardServer: LocalDashboardServer | null = null;
  let postVerifier: PostSignVerifier | null = null;
  let scoutRelay: ScoutRelayCoordinator | null = null;
  let taskRunner: AsyncTaskRunner | null = null;

  try {
    await new Promise<void>((resolve) => mockChaoxing.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => mockBark.listen(0, '127.0.0.1', resolve));

    const cxPort = (mockChaoxing.address() as AddressInfo).port;
    const barkPort = (mockBark.address() as AddressInfo).port;

    ACTIVELIST.URL = `http://127.0.0.1:${cxPort}/activelist`;
    PPTACTIVEINFO.URL = `http://127.0.0.1:${cxPort}/pptinfo`;
    PRESIGN.URL = `http://127.0.0.1:${cxPort}/presign`;
    PPTSIGN.URL = `http://127.0.0.1:${cxPort}/pptsign`;

    const primaryCookies: UserCookieType & { phone: string } = {
      phone: '13800001111',
      fid: '1001',
      pid: '-1',
      refer: 'http%3A%2F%2Fi.chaoxing.com',
      _blank: '1',
      t: true,
      vc3: 'MOCK_VC3_A',
      _uid: 'UID_A_6001',
      _d: 'MOCK_D_A',
      uf: 'MOCK_UF_A',
      lv: '9',
    };
    const secondaryCookies: UserCookieType & { phone: string } = {
      ...primaryCookies,
      phone: '13800002222',
      _uid: 'UID_B_6002',
    };
    updateDeviceProfile('UID_A_6001', { deviceModel: 'V2405A' });
    updateDeviceProfile('UID_B_6002', { deviceModel: 'PKB110' });

    const primaryConfig: PollConfig = {
      monitor: {
        delay: 0,
        presetAddress: [
          { lon: '113.516288', lat: '34.817038', address: '教学楼中心' },
        ],
        antiFirstPlace: {
          enabled: true,
          minSeconds: 0.05,
          maxSeconds: 0.08,
        },
      },
      mailing: {
        enabled: false,
        host: '',
        ssl: true,
        port: 465,
        user: '',
        pass: '',
        to: '',
      },
      bark: {
        enabled: true,
        serverUrl: `http://127.0.0.1:${barkPort}`,
        deviceKey: 'STAGE6_BARK_KEY',
      },
    };

    const notifierHub = NotifierHub.fromConfigs({
      mailing: primaryConfig.mailing,
      bark: primaryConfig.bark,
    });
    const signedManager = new SignedStoreManager();
    signedManager.load();
    const scheduleStore = new ScheduleStore(path.join(tmpDir, 'schedule-hints.json'));
    const scheduler = new AdaptiveScheduler({ scheduleStore });

    // TunnelManager 启动成功 + 运行中热备切换
    const primaryTunnel = createMockTunnelProvider('cpolar', {
      startUrl: 'https://primary-s6.cpolar.top',
    });
    const standbyTunnel = createMockTunnelProvider('cloudflared', {
      startUrl: 'https://standby-s6.trycloudflare.com',
    });
    const tunnelManager = new TunnelManager({
      providers: [primaryTunnel, standbyTunnel],
      defaultWaitTimeoutMs: 500,
    });

    const sseEventsSeen: Array<{ event: string; data: any }> = [];
    helperServer = new SignHelperServer(0, {
      tunnelManager,
      onTunnelFailover: (ev) => {
        dashboardServer?.publishEvent('tunnel_failover', ev);
      },
    });
    assert.strictEqual(await helperServer.start(), true);
    const initialPubUrl = await helperServer.startCpolarTunnel(1000);
    assert.strictEqual(initialPubUrl, 'https://primary-s6.cpolar.top');
    assert.strictEqual(helperServer.getPublicEndpoint().source, 'cpolar');

    const recentSignRecords: SignRecordCallbackPayload[] = [];
    const runtimeAccounts: RuntimeAccountState[] = [
      {
        accountKey: 'UID_A_6001',
        phone: '13800001111',
        realname: '测试主号',
        enabled: true,
        online: true,
      },
      {
        accountKey: 'UID_B_6002',
        phone: '13800002222',
        realname: '测试副号',
        enabled: true,
        online: true,
      },
    ];

    let verifiedTriggered = 0;
    let falseSuccessTriggered = 0;
    postVerifier = new PostSignVerifier({
      delayMinMs: 60,
      delayMaxMs: 80,
      onVerified: (record) => {
        verifiedTriggered += 1;
        dashboardServer?.publishEvent('post_verify', record);
      },
      onFalseSuccess: (record) => {
        falseSuccessTriggered += 1;
        dashboardServer?.publishEvent('post_verify', record);
        void notifierHub.notify({
          level: 'critical',
          title: `【高优告警·假成功】${record.signType}`,
          body: `${record.title} 假成功告警`,
          aid: record.activeId,
        });
      },
    });

    const protocolSentinel = new ProtocolDriftSentinel({
      onAlert: (alert) => {
        dashboardServer?.publishEvent('sentinel_alert', alert);
        void notifierHub.notify({
          level: 'warn',
          title: `【协议漂移预警】${alert.kind}`,
          body: alert.summary,
        });
      },
    });

    taskRunner = new AsyncTaskRunner({ maxConcurrency: 4 });
    scoutRelay = new ScoutRelayCoordinator({
      staggerMinMs: 20,
      staggerMaxMs: 40,
      maxConcurrency: 2,
    });

    const sharedCourse: CourseType = { courseId: 'C_MATH_1', classId: 'CL_1' };
    const assignRes = scoutRelay.assignScouts([
      { accountKey: 'UID_A_6001', courses: [sharedCourse] },
      { accountKey: 'UID_B_6002', courses: [sharedCourse] },
    ]);
    assert.strictEqual(assignRes.scoutPolls, 1, '同课双账号应合并为 1 个侦察哨');
    assert.strictEqual(assignRes.savedPollRatio, 0.5, '双账号同课应减载 50%');

    const runnersByKey = new Map<string, PollRunner>();
    const relayHandlers: RelayHandlers = {
      isAlreadySigned: (accKey, aid) => signedManager.isSigned(aid, accKey),
      onRelaySign: async (accKey, finding) => {
        const target = runnersByKey.get(accKey);
        if (!target) return false;
        return target.executeRelaySign(finding);
      },
    };

    const runnerA = new PollRunner({
      realname: '测试主号',
      params: primaryCookies,
      config: primaryConfig,
      signedManager,
      helperServer,
      taskRunner,
      onAuthFailure: () => {
        // noop
      },
      courseIntervalMs: 0,
      notifierHub,
      postVerifier,
      protocolSentinel,
      scheduleStore,
      scheduler,
      scoutRelay,
      relayHandlers,
      onSignRecord: (rec) => recentSignRecords.unshift(rec),
      onEvent: (eventName, payload) => {
        dashboardServer?.publishEvent(eventName, payload);
      },
    });

    const runnerB = new PollRunner({
      realname: '测试副号',
      params: secondaryCookies,
      config: primaryConfig,
      signedManager,
      helperServer,
      taskRunner,
      onAuthFailure: () => {
        // noop
      },
      courseIntervalMs: 0,
      notifierHub,
      postVerifier,
      protocolSentinel,
      scheduleStore,
      scheduler,
      scoutRelay,
      relayHandlers,
      onSignRecord: (rec) => recentSignRecords.unshift(rec),
      onEvent: (eventName, payload) => {
        dashboardServer?.publishEvent(eventName, payload);
      },
    });

    runnersByKey.set('UID_A_6001', runnerA);
    runnersByKey.set('UID_B_6002', runnerB);

    let currentConfig = primaryConfig;
    const provider = createRuntimeDashboardProvider({
      version: 'v6.0.0',
      startedAt: Date.now(),
      primaryPhone: primaryCookies.phone,
      isRunning: () => true,
      getAccounts: () => runtimeAccounts,
      getPrimaryConfig: () => currentConfig,
      onConfigUpdated: (nextCfg) => {
        currentConfig = nextCfg;
        runnerA.updateConfig(nextCfg);
      },
      signedManager,
      helperServer,
      notifierHub: () => notifierHub,
      scheduler,
      scheduleStore,
      postVerifier,
      protocolSentinel,
      getRecentSignRecords: () => recentSignRecords,
    });

    dashboardServer = new LocalDashboardServer({
      host: '127.0.0.1',
      port: 0,
      provider,
    });
    const dashInfo = await dashboardServer.start();
    const authHeader = { 'X-Dashboard-Token': dashboardServer.getBootToken() };

    // 建立真实 SSE 订阅，实时监听后续链路事件
    const sseReq = http.get(
      `${dashboardServer.getBaseUrl()}/api/events`,
      { headers: authHeader },
      (sseRes) => {
        let buf = '';
        sseRes.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          const frames = buf.split('\n\n');
          buf = frames.pop() || '';
          for (const frame of frames) {
            const evMatch = frame.match(/^event:\s*(.+)$/m);
            const dataMatch = frame.match(/^data:\s*(.+)$/m);
            if (evMatch && dataMatch) {
              try {
                sseEventsSeen.push({ event: evMatch[1].trim(), data: JSON.parse(dataMatch[1]) });
              } catch {
                // ignore
              }
            }
          }
        });
      }
    );
    await new Promise((r) => setTimeout(r, 80));

    // === 场景 1: 位置签到 + 高斯偏移半径夹紧 + 协议哨兵未知字段 + 二次核验 VERIFIED + 多账号联动 ===
    activeScenario = 'loc_verified';
    const round1 = await runnerA.runSingleRound([sharedCourse]);
    assert.strictEqual(round1.dispatchedCount, 1);
    await taskRunner.drain(3000);
    await new Promise((r) => setTimeout(r, 300));

    assert.strictEqual(signedManager.isSigned('ACT_LOC_601', 'UID_A_6001'), true, '主账号应已签');
    assert.strictEqual(signedManager.isSigned('ACT_LOC_601', 'UID_B_6002'), true, '副账号应通过 ScoutRelay 错峰联动完成');
    assert.strictEqual(scoutRelay.isDispatched('UID_B_6002', 'ACT_LOC_601'), true, 'ScoutRelay 应记录副账号已派发状态');

    // 回归验证：即使副账号清除本地已签缓存并轮换扫到同活动，isDispatched 互斥也能防止并发双签重复入队
    signedManager.clearRecord('ACT_LOC_601', 'UID_B_6002');
    const dupCheckRoundB = await runnerB.runSingleRound([sharedCourse]);
    assert.strictEqual(dupCheckRoundB.dispatchedCount, 0, 'isDispatched=true 时副账号不得重复入队触发双签');
    assert.strictEqual(dupCheckRoundB.skippedInFlightCount, 1, '被 isDispatched 拦截的活动应计入 skippedInFlightCount');
    signedManager.markSigned('ACT_LOC_601', { status: 'success', result: 'restored' }, 'UID_B_6002');
    assert.ok(verifiedTriggered >= 1, '签后二次核验应确认 VERIFIED');
    assert.ok(scheduleStore.getWindows('C_MATH_1').length >= 1, 'ScheduleStore 应自学习热窗');
    assert.ok(
      protocolSentinel.getRecentAlerts().some((a) => a.kind === 'UNKNOWN_PPT_FIELD'),
      'ProtocolDriftSentinel 应检出未知非空字段 mysteryProtocolFlagV9'
    );

    // 验证高斯偏移严格在 locationRange=20 => maxMeters=9m 范围内
    const locSubmit = signSubmissions.find((s) => s.activeId === 'ACT_LOC_601' && s.uid === 'UID_A_6001');
    assert.ok(locSubmit, '应存在主账号位置提交记录');
    const dLatM = (Number(locSubmit.latitude) - 34.817038) * 111320;
    const dLonM = (Number(locSubmit.longitude) - 113.516288) * 111320 * Math.cos((34.817038 * Math.PI) / 180);
    const distM = Math.hypot(dLatM, dLonM);
    assert.ok(distM >= 2.5 && distM <= 9.5, `高斯偏移应按 locationRange=20 夹紧至 <= 9m，实际=${distM.toFixed(2)}m`);

    // === 场景 2: 假成功 FALSE_SUCCESS 高优 Bark 告警 + SSE 广播 ===
    activeScenario = 'general_false_success';
    forceFalseSuccessActiveId = 'ACT_FALSE_602';
    const round2 = await runnerA.runSingleRound([sharedCourse]);
    assert.strictEqual(round2.dispatchedCount, 1);
    await taskRunner.drain(3000);
    await new Promise((r) => setTimeout(r, 300));

    assert.ok(falseSuccessTriggered >= 1, 'PostSignVerifier 应检出 FALSE_SUCCESS');
    assert.ok(
      barkRequests.some((r) => r.title.includes('假成功') && r.level === 'timeSensitive'),
      '假成功应触发 Bark timeSensitive 高优推送'
    );

    // === 场景 3: 限流单课独立退避 + QRCodeSign 动态海拔 + 图像逼真 Exif ===
    activeScenario = 'rate_limit';
    modeActiveCourseRateLimited = true;
    const rateRound = await runnerA.runSingleRound([{ courseId: 'C_RATE', classId: 'CL_RATE' }]);
    assert.strictEqual(rateRound.rateLimitedCount, 1);
    assert.strictEqual(scheduler.isCourseBackedOff('C_RATE'), true, '限流课程应进入独立退避');
    assert.strictEqual(scheduler.isCourseBackedOff('C_MATH_1'), false, '其他课程不应受限流课程影响');

    // 验证 QRCodeSign 不再硬编码 altitude='100'
    await QRCodeSign({
      ...primaryCookies,
      activeId: 'ACT_QR_ALT',
      name: '测试主号',
      enc: 'ENC_TEST_ALT',
      lat: '34.817038',
      lon: '113.516288',
      address: '教学楼',
    });
    const qrSub = signSubmissions.find((s) => s.activeId === 'ACT_QR_ALT');
    assert.ok(qrSub && qrSub.altitude && qrSub.altitude !== '100', `QRCodeSign 应发送动态物理海拔，实际=${qrSub?.altitude}`);

    // 验证逼真 Exif 注入并清除 cx_ COM
    const rawJpeg = buildMinimalJpegWithCxComment();
    const { mutateImageRealistic } = await import('../src/protocol/realism');
    const mutatedJpeg = mutateImageRealistic(rawJpeg, getOrCreateDeviceProfile('UID_A_6001'));
    const parsedMeta = parseJpegExifMeta(mutatedJpeg);
    assert.strictEqual(parsedMeta.hasExif, true, 'JPEG 变异后应包含标准 APP1 Exif');
    assert.strictEqual(parsedMeta.model, 'V2405A', 'Exif Model 应与 DeviceProfile 一致');
    assert.strictEqual(parsedMeta.hasCxComment, false, '应彻底清除旧版 cx_ COM 注释');

    // === 场景 4: TunnelManager 运行中故障自动热备切换 ===
    primaryTunnel.triggerRuntimeFailure();
    await new Promise((r) => setTimeout(r, 120));
    const switchedEp = helperServer.getPublicEndpoint();
    assert.strictEqual(switchedEp.isPublic, true);
    assert.strictEqual(switchedEp.source, 'cloudflared');
    assert.strictEqual(switchedEp.baseUrl, 'https://standby-s6.trycloudflare.com');

    // === 场景 5: LocalDashboardServer 全 REST API + 原子配置更新 + 诊断 + SSE 闭环 ===
    const ovRes = await httpReq(`${dashboardServer.getBaseUrl()}/api/overview`, { headers: authHeader });
    assert.strictEqual(ovRes.statusCode, 200);
    const ovJson = JSON.parse(ovRes.body);
    assert.strictEqual(ovJson.version, 'v6.0.0');
    assert.strictEqual(ovJson.tunnel.activeProvider, 'cloudflared');
    assert.ok(ovJson.stats.totalAttempts >= 2);
    assert.ok(ovJson.stats.verifiedCount >= 1);

    const alertsRes = await httpReq(`${dashboardServer.getBaseUrl()}/api/alerts`, { headers: authHeader });
    const alertsJson = JSON.parse(alertsRes.body);
    assert.ok(alertsJson.items.some((a: any) => a.code === 'UNKNOWN_PPT_FIELD'));
    assert.ok(alertsJson.items.some((a: any) => a.code === 'POST_VERIFY_FALSE_SUCCESS'));

    const diagRes = await httpReq(`${dashboardServer.getBaseUrl()}/api/diagnostics`, {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.strictEqual(diagRes.statusCode, 200);
    const diagJson = JSON.parse(diagRes.body);
    assert.ok(Array.isArray(diagJson.checks) && diagJson.checks.length >= 5);

    const cfgUpdateRes = await httpReq(`${dashboardServer.getBaseUrl()}/api/config`, {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        signDelaySec: 3,
        antiFirstEnabled: true,
        antiFirstMinSec: 5,
        antiFirstMaxSec: 12,
      }),
    });
    assert.strictEqual(cfgUpdateRes.statusCode, 200);
    assert.strictEqual(fs.existsSync(path.join(tmpDir, 'storage.json')), true, '配置应原子写入隔离的 DATA_DIR/storage.json');

    // 回归验证：提交带 *** 脱敏占位符的配置不得覆盖原有真实 Bark/Mail/Webhook 密钥，且更新新 deviceKey 时自动清理旧 pushUrl
    currentConfig.bark = {
      enabled: true,
      serverUrl: `http://127.0.0.1:${barkPort}`,
      deviceKey: 'REAL_BARK_SECRET_KEY_888',
      pushUrl: `http://127.0.0.1:${barkPort}/OLD_BARK_PUSH_SECRET`,
    };
    currentConfig.mailing = {
      enabled: true,
      host: 'smtp.example.com',
      ssl: true,
      port: 465,
      user: 'real_sender@example.com',
      pass: 'REAL_SMTP_PASS_777',
      to: 'real_recv@example.com',
    };
    currentConfig.notifications = {
      bark: currentConfig.bark,
      webhooks: [
        {
          enabled: true,
          provider: 'custom',
          url: 'https://open.feishu.cn/open-apis/bot/v2/hook/REAL_HOOK_TOKEN_999',
          secret: 'REAL_HOOK_SECRET_666',
        },
      ],
    };

    const maskedPatchRes = await httpReq(`${dashboardServer.getBaseUrl()}/api/config`, {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bark: {
          enabled: true,
          serverUrl: `http://127.0.0.1:${barkPort}`,
          deviceKey: 'REA***888',
          pushUrl: `http://127.0.0.1:${barkPort}/OLD***RET`,
        },
        mail: {
          enabled: true,
          host: 'smtp.example.com',
          port: 465,
          user: 're***com',
          pass: '***',
          to: 're***com',
        },
        webhooks: [
          {
            enabled: true,
            provider: 'custom',
            url: 'https://open.feishu.cn/open-apis/bot/v2/hook/REA***999',
            secret: 'REA***666',
          },
        ],
      }),
    });
    assert.strictEqual(maskedPatchRes.statusCode, 200);
    assert.strictEqual(currentConfig.bark?.deviceKey, 'REAL_BARK_SECRET_KEY_888', '*** 占位符不得覆盖真实 Bark Key');
    assert.strictEqual(currentConfig.bark?.pushUrl, `http://127.0.0.1:${barkPort}/OLD_BARK_PUSH_SECRET`, '*** 占位符不得覆盖原有 pushUrl');
    assert.strictEqual(currentConfig.mailing.user, 'real_sender@example.com', '*** 占位符不得覆盖真实 SMTP user');
    assert.strictEqual(currentConfig.mailing.pass, 'REAL_SMTP_PASS_777', '*** 占位符不得覆盖真实 SMTP pass');
    assert.strictEqual(currentConfig.mailing.to, 'real_recv@example.com', '*** 占位符不得覆盖真实 SMTP to');
    assert.strictEqual(
      currentConfig.notifications?.webhooks?.[0]?.url,
      'https://open.feishu.cn/open-apis/bot/v2/hook/REAL_HOOK_TOKEN_999',
      '*** 占位符不得覆盖真实 Webhook URL'
    );
    assert.strictEqual(
      currentConfig.notifications?.webhooks?.[0]?.secret,
      'REAL_HOOK_SECRET_666',
      '*** 占位符不得覆盖真实 Webhook secret'
    );

    const freshBarkRes = await httpReq(`${dashboardServer.getBaseUrl()}/api/config`, {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bark: {
          enabled: true,
          serverUrl: `http://127.0.0.1:${barkPort}`,
          deviceKey: 'BRAND_NEW_BARK_KEY_999',
        },
      }),
    });
    assert.strictEqual(freshBarkRes.statusCode, 200);
    assert.strictEqual(currentConfig.bark?.deviceKey, 'BRAND_NEW_BARK_KEY_999');
    assert.strictEqual(currentConfig.bark?.pushUrl, undefined, '写入新 Bark deviceKey 时必须清除旧 pushUrl');

    const clearRes = await httpReq(`${dashboardServer.getBaseUrl()}/api/records/clear`, {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ activeId: 'ACT_FALSE_602', accountKey: 'UID_A_6001' }),
    });
    assert.strictEqual(clearRes.statusCode, 200);
    assert.strictEqual(signedManager.isSigned('ACT_FALSE_602', 'UID_A_6001'), false);

    assert.ok(sseEventsSeen.some((e) => e.event === 'sign_result'), 'SSE 应广播 sign_result');
    assert.ok(sseEventsSeen.some((e) => e.event === 'post_verify'), 'SSE 应广播 post_verify');
    assert.ok(sseEventsSeen.some((e) => e.event === 'sentinel_alert'), 'SSE 应广播 sentinel_alert');
    assert.ok(sseEventsSeen.some((e) => e.event === 'tunnel_failover'), 'SSE 应广播 tunnel_failover');
    assert.ok(dashInfo.launchUrl.startsWith('http://127.0.0.1:'));

    sseReq.destroy();

    // === 场景 6: dist/main.cjs 单文件产物语法、资源定位与脱敏门禁校验 ===
    assert.ok(fs.existsSync(getQrDecoderAssetPath()), '应能定位 qr-decoder.min.js');
    const distMainPath = path.resolve(__dirname, '../../dist/main.cjs');
    const distAssetPath = path.resolve(__dirname, '../../dist/assets/qr-decoder.min.js');
    if (fs.existsSync(distMainPath)) {
      const checkRes = spawnSync(process.execPath, ['--check', distMainPath], { encoding: 'utf8' });
      assert.strictEqual(checkRes.status, 0, `dist/main.cjs 语法校验失败: ${checkRes.stderr}`);
      assert.strictEqual(fs.existsSync(distAssetPath), true, 'dist/assets/qr-decoder.min.js 必须随单文件打包就绪');
      const bundleContent = fs.readFileSync(distMainPath, 'utf8');
      assert.strictEqual(
        /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(bundleContent),
        false,
        'dist/main.cjs 严禁包含私钥'
      );
    }

    console.log(
      '[stage6-integration.test] ALL PASSED (Stage 2~5 主链全量联动 / 高斯定位夹紧 / Exif防重 / 二次核验假成功Bark告警 / 协议哨兵 / 自适应调度 / 多账号侦察错峰 / 隧道热备 / 本地看板SSE闭环 / dist产物校验)'
    );
  } finally {
    ACTIVELIST.URL = origUrls.activeList;
    PPTACTIVEINFO.URL = origUrls.pptInfo;
    PRESIGN.URL = origUrls.preSign;
    PPTSIGN.URL = origUrls.pptSign;

    taskRunner?.abort();
    scoutRelay?.stop();
    postVerifier?.stop();
    if (dashboardServer) await dashboardServer.stop();
    helperServer?.stop();
    destroyHttpAgents();
    mockChaoxing.close();
    mockBark.close();
    setDeviceProfileMemoryOnly(false);

    if (origDataDir === undefined) {
      delete process.env.CHAOXING_DATA_DIR;
    } else {
      process.env.CHAOXING_DATA_DIR = origDataDir;
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup
    }
  }
}

run().catch((err) => {
  console.error('[stage6-integration.test] FAILED:', err);
  process.exit(1);
});
