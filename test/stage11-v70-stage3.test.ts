import assert from 'assert';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import {
  decryptBackupSnapshot,
  exportEncryptedDataDirBackup,
  importEncryptedDataDirBackup,
  syncEncryptedBackupToPrivateGist,
} from '../src/core/backupSnapshot';
import { PollConfig } from '../src/core/pollRunner';
import { PostSignVerifier } from '../src/core/postVerifier';
import { ProtocolDriftSentinel } from '../src/core/protocolSentinel';
import { AdaptiveScheduler } from '../src/core/scheduler';
import { SignedStoreManager } from '../src/core/stateStore';
import { createRuntimeDashboardProvider } from '../src/dashboard/provider';
import { LocalDashboardServer } from '../src/dashboard/server';
import { SignHelperServer } from '../src/helper/gateway';
import { NotifierHub } from '../src/notify/hub';
import { ScheduleStore } from '../src/protocol/actions/schedule';
import {
  ChaoxingImWatcher,
  ImPushEvent,
  parseImFrameForSignPush,
  parseWebImCredentials,
  WebSocketLike,
} from '../src/protocol/imWatcher';
import {
  computeAntiFirstPlaceDelayMs,
  extractRemainingActivitySeconds,
} from '../src/protocol/realism';

function httpRequest(options: {
  port: number;
  method?: string;
  reqPath: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: string; json: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        path: options.reqPath,
        method: options.method || 'GET',
        headers: options.headers || {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: any = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 0, body: text, json });
        });
      }
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

class FakeWebSocket implements WebSocketLike {
  public readyState = 1;
  public sentFrames: string[] = [];
  private listeners = new Map<string, Array<(ev: any) => void>>();

  constructor(public readonly url: string) {
    FakeWebSocket.lastInstance = this;
  }

  public static lastInstance: FakeWebSocket | null = null;

  public addEventListener(type: string, listener: (ev: any) => void): void {
    const arr = this.listeners.get(type) || [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }

  public send(data: string): void {
    this.sentFrames.push(data);
  }

  public close(): void {
    this.readyState = 3;
  }

  public emit(type: string, ev: any = {}): void {
    for (const fn of this.listeners.get(type) || []) {
      fn(ev);
    }
  }
}

async function main() {
  console.log('=== 开始 v7.0 阶段三（原生WS IM加速 / 智能防首签 / AES-256-GCM 加密快照迁机）自动化测试 ===');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-v70-s3-'));
  const prevDataDir = process.env.CHAOXING_DATA_DIR;
  process.env.CHAOXING_DATA_DIR = tmpDir;

  try {
    // 1. 原生 WebSocket IM 监听加速层（零 jsdom + att_chat_course 解析 + 0.5s 触发 + 断连退避）
    const creds = parseWebImCredentials(
      '<input id="myTuid" value="88123456"><input id="myToken" value="eyJhbGciOiJIUzI1NiJ9.mocktoken">'
    );
    assert.strictEqual(creds?.tuid, '88123456');
    assert.ok(creds?.token.includes('mocktoken'));

    const parsedJsonFrame = parseImFrameForSignPush(
      JSON.stringify({
        ext: {
          attachment: {
            attachmentType: 'att_chat_course',
            att_chat_course: {
              aid: '777888',
              title: '水力学签到',
              courseInfo: { courseid: '2001', classid: '3001' },
            },
          },
        },
      }),
      'u1'
    );
    assert.strictEqual(parsedJsonFrame?.courseId, '2001');
    assert.strictEqual(parsedJsonFrame?.activeId, '777888');

    const receivedEvents: ImPushEvent[] = [];
    const watcher = new ChaoxingImWatcher({
      accountKey: 'u1',
      cookies: { _uid: '1', _d: 'd', uf: 'u', vc3: 'v' },
      enabled: true,
      debounceMs: 30,
      webSocketCtor: FakeWebSocket as any,
      credentialsLoader: async () => creds,
      onSignPush: (ev) => receivedEvents.push(ev),
    });

    await watcher.start();
    const ws = FakeWebSocket.lastInstance!;
    assert.ok(ws, '应实例化原生 WebSocket');
    ws.emit('open');
    assert.strictEqual(watcher.getStatus().state, 'connected');
    assert.strictEqual(ws.sentFrames.length, 0, '未提供已验证握手构造器时绝不发送自造 JSON 假协议帧');

    const t0 = Date.now();
    ws.emit('message', {
      data: JSON.stringify({
        ext: {
          attachment: {
            attachmentType: 'att_chat_course',
            att_chat_course: {
              aid: '777999',
              title: '课堂紧急签到',
              courseInfo: { courseid: '2001', classid: '3001' },
            },
          },
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 80));
    const latency = Date.now() - t0;
    assert.strictEqual(receivedEvents.length, 1);
    assert.strictEqual(receivedEvents[0].activeId, '777999');
    assert.ok(latency < 500, `IM 推送唤醒延迟应 <500ms，实测 ${latency}ms`);

    // 模拟断连（连续触发 error + close）：幂等锁必须保证仅计 1 次退避而非双倍退避
    ws.emit('error');
    ws.emit('close');
    assert.strictEqual(watcher.getStatus().state, 'backoff');
    assert.strictEqual(watcher.getStatus().reconnectAttempts, 1, '单次断连 error+close 不得双倍计次');
    watcher.stop();
    assert.strictEqual(watcher.getStatus().state, 'stopped');
    console.log('  [PASS] 1. 纯原生 WebSocket IM 实时监听、0.5s 唤醒与断连幂等退避验证通过');

    // 2. 智能防首签升级（<25s 立即抢签，充裕时夹紧安全中游区间）
    const nowMs = Date.now();
    assert.strictEqual(extractRemainingActivitySeconds({ endtime: nowMs + 18000 }, nowMs), 18);
    assert.strictEqual(extractRemainingActivitySeconds({ timeLong: 60000 }, nowMs), null, '仅有总时长缺少 startTime 时不得误当剩余时间');
    assert.strictEqual(extractRemainingActivitySeconds({ startTime: nowMs - 20000, timeLong: 60000 }, nowMs), 40);
    assert.strictEqual(extractRemainingActivitySeconds({ timeLong: -1 }, nowMs), null);

    const antiCfg = { enabled: true, minSeconds: 10, maxSeconds: 30 };
    // 剩余 20 秒 (<25s) -> 自动跳过延迟返回 0
    const urgentDelay = computeAntiFirstPlaceDelayMs('2001', 'normal', antiCfg, () => 0.9, {
      remainingSeconds: 20,
    });
    assert.strictEqual(urgentDelay, 0, '剩余不足 25 秒时必须跳过防首签延迟立即抢签');

    // 剩余 40 秒 -> 安全中游上限 = min(30, 40-15=25, 40*0.45=18) = 18 秒
    const tightDelay = computeAntiFirstPlaceDelayMs('2001', 'normal', antiCfg, () => 1.0, {
      remainingSeconds: 40,
    });
    assert.strictEqual(tightDelay, 18000, '剩余 40 秒时最大延迟应夹紧到 18 秒');

    // 剩余 120 秒 -> 按配置 [10, 30] 正常随机落签
    const normalDelay = computeAntiFirstPlaceDelayMs('2001', 'normal', antiCfg, () => 0.5, {
      remainingSeconds: 120,
    });
    assert.strictEqual(normalDelay, 20000);
    console.log('  [PASS] 2. 智能防首签剩余时间动态调节与 <25s 急签保护验证通过');

    // 3. 端到端加密快照（scrypt + AES-256-GCM 导出/恢复 + 错口令/篡改拦截 + 私有 Gist + HTTP 接口）
    fs.writeFileSync(
      path.join(tmpDir, 'storage.json'),
      JSON.stringify({ users: [{ phone: '13800001234', alias: '测试主号' }] }),
      'utf8'
    );
    fs.writeFileSync(path.join(tmpDir, 'schedule-hints.json'), JSON.stringify({ windows: [] }), 'utf8');
    fs.writeFileSync(
      path.join(tmpDir, 'sign-history.jsonl'),
      `${JSON.stringify({ activeId: 'a1', courseName: '水力学', status: 'verified', signedAt: new Date().toISOString() })}\n`,
      'utf8'
    );

    const envelope = exportEncryptedDataDirBackup({
      passphrase: 'MyStrongPassphrase!2026',
      appVersion: 'v7.0.0',
      dataDir: tmpDir,
    });
    assert.strictEqual(envelope.cipher, 'aes-256-gcm');
    assert.strictEqual(envelope.kdf, 'scrypt');
    assert.strictEqual(JSON.stringify(envelope).includes('13800001234'), false, '密文快照绝不能包含明文手机号');

    // 错口令拒绝
    assert.throws(() => decryptBackupSnapshot(envelope, 'WrongPassword123'), /解密失败/);

    // 篡改密文拒绝
    const tampered = { ...envelope, ciphertext: `${envelope.ciphertext.slice(0, -4)}AAAA` };
    assert.throws(() => decryptBackupSnapshot(tampered, 'MyStrongPassphrase!2026'), /解密失败/);

    // 模拟换机：在新空目录一键恢复
    const newMachineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-v70-newvm-'));
    try {
      const restored = importEncryptedDataDirBackup({
        envelope,
        passphrase: 'MyStrongPassphrase!2026',
        dataDir: newMachineDir,
      });
      assert.ok(restored.restoredFiles.includes('storage.json'));
      assert.ok(restored.restoredFiles.includes('sign-history.jsonl'));
      const restoredStorage = JSON.parse(fs.readFileSync(path.join(newMachineDir, 'storage.json'), 'utf8'));
      assert.strictEqual(restoredStorage.users[0].alias, '测试主号');
    } finally {
      fs.rmSync(newMachineDir, { recursive: true, force: true });
    }

    // 私有 Gist 同步验证（Mock fetch）
    let gistPublicFlag: boolean | null = null;
    const gistRes = await syncEncryptedBackupToPrivateGist({
      envelope,
      githubToken: 'ghp_fake_test_token_12345',
      fetchImpl: async (_url, init) => {
        const parsedBody = JSON.parse(init.body);
        gistPublicFlag = parsedBody.public;
        return {
          ok: true,
          status: 201,
          text: async () => JSON.stringify({ id: 'gist_mock_001', html_url: 'https://gist.github.com/mock/gist_mock_001' }),
        };
      },
    });
    assert.strictEqual(gistRes.ok, true);
    assert.strictEqual(gistPublicFlag, false, '同步至 GitHub Gist 必须强制为私有 (public: false)');

    // 4. HTTP 端到端 /api/backup/export 与 /api/backup/import + PWA UI 入口验证
    const cfg: PollConfig = {
      monitor: { delay: 0, presetAddress: [] },
      mailing: { enabled: false, host: '', ssl: true, port: 465, user: '', pass: '', to: '' },
    };
    const signedManager = new SignedStoreManager({
      readPath: () => path.join(tmpDir, 'signed.json'),
      writePath: () => path.join(tmpDir, 'signed.json'),
    });
    const scheduleStore = new ScheduleStore({ filePath: path.join(tmpDir, 'schedule.json') });
    const scheduler = new AdaptiveScheduler({ scheduleStore });
    const helperServer = new SignHelperServer(0);
    const postVerifier = new PostSignVerifier();
    const sentinel = new ProtocolDriftSentinel();
    const provider = createRuntimeDashboardProvider({
      version: 'v7.0.0',
      startedAt: Date.now() - 1000,
      primaryPhone: '',
      isRunning: () => true,
      getAccounts: () => [],
      getPrimaryConfig: () => cfg,
      onConfigUpdated: () => undefined,
      signedManager,
      helperServer,
      notifierHub: () => new NotifierHub([]),
      scheduler,
      scheduleStore,
      postVerifier,
      protocolSentinel: sentinel,
      getRecentSignRecords: () => [],
    });

    const dash = new LocalDashboardServer({
      host: '127.0.0.1',
      port: 0,
      provider,
      bootToken: 'tok-s3-123456',
      sessionToken: 'sess-s3-123456',
    });
    const info = await dash.start();
    try {
      const expRes = await httpRequest({
        port: info.port,
        method: 'POST',
        reqPath: '/api/backup/export',
        headers: {
          'Content-Type': 'application/json',
          'X-Dashboard-Token': 'tok-s3-123456',
        },
        body: JSON.stringify({ passphrase: 'CloudBackupPassword2026' }),
      });
      assert.strictEqual(expRes.status, 200);
      assert.strictEqual(expRes.json.ok, true);
      assert.ok(expRes.json.envelope.ciphertext);

      // 删除原 storage.json 再通过 /api/backup/import 恢复
      fs.unlinkSync(path.join(tmpDir, 'storage.json'));
      const impRes = await httpRequest({
        port: info.port,
        method: 'POST',
        reqPath: '/api/backup/import',
        headers: {
          'Content-Type': 'application/json',
          'X-Dashboard-Token': 'tok-s3-123456',
        },
        body: JSON.stringify({
          passphrase: 'CloudBackupPassword2026',
          envelope: expRes.json.envelope,
        }),
      });
      assert.strictEqual(impRes.status, 200);
      assert.strictEqual(impRes.json.ok, true);
      assert.strictEqual(fs.existsSync(path.join(tmpDir, 'storage.json')), true);

      const htmlRes = await httpRequest({
        port: info.port,
        reqPath: '/',
        headers: { 'X-Dashboard-Token': 'tok-s3-123456' },
      });
      assert.ok(htmlRes.body.includes('btn-backup-export'));
      assert.ok(htmlRes.body.includes('cfg-im-watcher-enabled'));
      console.log('  [PASS] 3. AES-256-GCM 加密快照导出/恢复、私有 Gist 与 HTTP 端到端验证通过');
    } finally {
      await dash.stop();
    }

    console.log('=== v7.0 阶段三自动化测试全部通过 ===');
  } finally {
    if (prevDataDir === undefined) {
      delete process.env.CHAOXING_DATA_DIR;
    } else {
      process.env.CHAOXING_DATA_DIR = prevDataDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
