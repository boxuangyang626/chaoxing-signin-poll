import assert from 'assert';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { HomeworkRadar } from '../src/core/homeworkRadar';
import { ScheduleReminderManager } from '../src/core/scheduleReminder';
import { BarkNotifier } from '../src/notify/bark';
import { NotificationRetryQueue, NotifierHub } from '../src/notify/hub';
import { NotifierProvider } from '../src/notify/types';
import { WebhookNotifier } from '../src/notify/webhook';
import { setRequestMockHandler } from '../src/protocol/request';

function startFakeHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handler);
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as any;
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => srv.close(() => r())),
      });
    });
  });
}

async function main() {
  console.log('=== Stage 14-4（TDD）：通知受理判定与未发出不进冷却 ===');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-s14-4-'));
  const nowMs = Date.now();
  let mode: 'html200' | 'code400' | 'empty200' | 'ok200' = 'html200';
  const barkSrv = await startFakeHttpServer((_req, res) => {
    if (mode === 'html200') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>proxy error</body></html>');
    } else if (mode === 'empty200') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('');
    } else if (mode === 'code400') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 400, message: 'bad device key' }));
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 200, message: 'success' }));
    }
  });

  try {
    // 1. Bark 严格受理判定：HTTP 200 HTML / 空 body / code!=200 都必须为 ok: false；仅 code===200 才为 ok: true
    const bark = new BarkNotifier({ enabled: true, serverUrl: barkSrv.url, deviceKey: 'FAKE_KEY_12345678' });
    mode = 'html200';
    const htmlRes = await bark.send({ level: 'warn', title: 'test', body: 'body' });
    assert.strictEqual(htmlRes.ok, false, 'Bark 返回 HTTP 200 非 JSON HTML 页时绝不能判为成功');

    mode = 'empty200';
    const emptyRes = await bark.send({ level: 'warn', title: 'test', body: 'body' });
    assert.strictEqual(emptyRes.ok, false, 'Bark 返回空响应体时绝不能判为成功');

    mode = 'code400';
    const code400Res = await bark.send({ level: 'warn', title: 'test', body: 'body' });
    assert.strictEqual(code400Res.ok, false, 'Bark 返回 code=400 时必须判为失败');

    mode = 'ok200';
    const okRes = await bark.send({ level: 'warn', title: 'test', body: 'body' });
    assert.strictEqual(okRes.ok, true, 'Bark 返回合法 JSON 且 code===200 才算已受理');

    // 2. HomeworkRadar 传入 notifierHub 时：全失败或零渠道未配置绝不能写入冷却
    setRequestMockHandler(async (url) => {
      if (url.includes('task-list')) {
        return {
          statusCode: 200,
          headers: {},
          data: JSON.stringify({
            data: {
              list: [
                { workId: 'DDL_1', title: '紧急实验报告', statusName: '未提交', endTime: nowMs + 2 * 3600 * 1000 },
              ],
            },
          }),
        };
      }
      return { statusCode: 200, headers: {}, data: JSON.stringify({ data: { examList: [] } }) };
    });

    const acc: any = {
      accountKey: 'acc1',
      realname: '假同学',
      params: { _uid: '1', fid: '2', _d: 'd', uf: 'u', vc3: 'v', lv: '1', pid: '-1', refer: '', _blank: '', t: true },
      courses: [{ courseId: 'C1', classId: 'CL1', cpi: '1', courseName: '高数' }],
    };

    const radarPath = path.join(tmpDir, 'radar.json');
    const radar = new HomeworkRadar({ filePath: radarPath });
    let shouldFail = true;
    const toggleProvider: NotifierProvider = {
      name: 'mock-toggle',
      isEnabled: () => true,
      send: async () => ({
        channel: 'mock-toggle',
        ok: !shouldFail,
        latencyMs: 1,
        ...(shouldFail ? { error: 'simulated outage' } : {}),
      }),
    };
    const failingHub = new NotifierHub([toggleProvider]);
    const unconfiguredHub = new NotifierHub([]);

    // 2a. 零渠道未配置 -> 不进入冷却
    const uncfgScan = await radar.scan([acc], { notifierHub: unconfiguredHub, force: true, nowMs });
    assert.strictEqual(uncfgScan.alertedCount, 0, '零渠道未配置时绝不能计入已发送或进入冷却');

    // 2b. 全渠道失败 -> 不进入冷却
    const failScan = await radar.scan([acc], { notifierHub: failingHub, force: true, nowMs: nowMs + 1000 });
    assert.strictEqual(failScan.alertedCount, 0, '全部通知渠道失败时绝不能进入冷却');

    // 2c. 渠道恢复后再次扫描 -> 此时应成功发出并计入 alertedCount=1
    shouldFail = false;
    const okScan = await radar.scan([acc], { notifierHub: failingHub, force: true, nowMs: nowMs + 2000 });
    assert.strictEqual(okScan.alertedCount, 1, '渠道恢复后必须成功补发并写入冷却');

    // 2d. 成功后再次扫描 -> 冷却生效，不再重复发送
    const dedupScan = await radar.scan([acc], { notifierHub: failingHub, force: true, nowMs: nowMs + 3000 });
    assert.strictEqual(dedupScan.alertedCount, 0, '已受理写入冷却后不得重复发送');

    // 3. Webhook 2xx / 非 2xx 受理判定
    let whStatus = 502;
    const whSrv = await startFakeHttpServer((_req, res) => {
      res.writeHead(whStatus, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
    try {
      const wh = new WebhookNotifier({ enabled: true, url: whSrv.url, mode: 'json' });
      whStatus = 502;
      assert.strictEqual((await wh.send({ level: 'warn', title: 't', body: 'b' })).ok, false, 'Webhook 502 必须判失败');
      whStatus = 200;
      assert.strictEqual((await wh.send({ level: 'warn', title: 't', body: 'b' })).ok, true, 'Webhook 200 必须判受理');
    } finally {
      await whSrv.close();
    }

    // 4. 多渠道 1 失败 + 1 受理 -> accepted 且文案包含「已送达推送服务商」
    const mixedHub = new NotifierHub([
      {
        name: 'fail-ch',
        isEnabled: () => true,
        send: async () => ({ channel: 'fail-ch', ok: false, latencyMs: 1, error: 'down' }),
      },
      {
        name: 'ok-ch',
        isEnabled: () => true,
        send: async () => ({ channel: 'ok-ch', ok: true, latencyMs: 1 }),
      },
    ]);
    const mixedOutcome = await mixedHub.notifyWithOutcome({ level: 'warn', title: 't', body: 'b' });
    assert.strictEqual(mixedOutcome.status, 'accepted');
    assert.ok(mixedOutcome.summaryText.includes('已送达推送服务商'), `文案必须诚实写「已送达推送服务商」，实际: ${mixedOutcome.summaryText}`);

    // 5. 课表提醒 + 持久化补发队列重启恢复 + 受理后才写冷却
    const remPath = path.join(tmpDir, 'reminder.json');
    const qPath = path.join(tmpDir, 'retry-queue.json');
    const rem = new ScheduleReminderManager({ filePath: remPath });
    const eval1 = rem.evaluate({
      strictScheduleMode: true,
      courses: [{ courseId: 'C1', courseName: '高数' }],
      windows: [],
      now: new Date(nowMs),
    });
    assert.strictEqual(eval1.shouldNotify, true);

    const queue1 = new NotificationRetryQueue({
      filePath: qPath,
      maxAttempts: 3,
      backoffMs: [1000, 2000],
    });
    queue1.enqueue(
      `schedule:${eval1.reason}:${eval1.fingerprint}`,
      { level: 'warn', title: eval1.title, body: eval1.message },
      'simulated failure',
      nowMs
    );
    // 失败时不调用 markNotified -> 冷却未生效
    assert.strictEqual(
      rem.evaluate({
        strictScheduleMode: true,
        courses: [{ courseId: 'C1', courseName: '高数' }],
        windows: [],
        now: new Date(nowMs + 500),
      }).shouldNotify,
      true,
      '失败入队后绝不能写入 72h 冷却'
    );

    // 模拟重启重新加载队列，渠道恢复后到期补发成功 -> 才写入冷却
    const queue2 = new NotificationRetryQueue({
      filePath: qPath,
      maxAttempts: 3,
      backoffMs: [1000, 2000],
    });
    assert.strictEqual(queue2.getPendingCount(), 1, '重启重载后应保留待补发条目');
    const flushOk = await queue2.flushDue(mixedHub, nowMs + 1500, (dedupeKey) => {
      const m = /^schedule:([^:]+):(.*)$/.exec(dedupeKey);
      if (m) rem.markNotified(m[1] as any, m[2], nowMs + 1500);
    });
    assert.strictEqual(flushOk.accepted, 1, '到期补发应成功受理 1 条');
    assert.strictEqual(queue2.getPendingCount(), 0, '受理后必须出队');
    assert.strictEqual(
      rem.evaluate({
        strictScheduleMode: true,
        courses: [{ courseId: 'C1', courseName: '高数' }],
        windows: [],
        now: new Date(nowMs + 2000),
      }).shouldNotify,
      false,
      '补发受理后必须进入 72h 冷却不再重复发送'
    );

    // 6. 超过最大重试上限停止刷屏
    const capQueue = new NotificationRetryQueue({
      filePath: path.join(tmpDir, 'cap-queue.json'),
      maxAttempts: 2,
      backoffMs: [100],
    });
    capQueue.enqueue('cap-key', { level: 'warn', title: 't', body: 'b' }, 'err', nowMs);
    const alwaysFailHub = new NotifierHub([
      { name: 'always-fail', isEnabled: () => true, send: async () => ({ channel: 'always-fail', ok: false, latencyMs: 1, error: 'down' }) },
    ]);
    const cap1 = await capQueue.flushDue(alwaysFailHub, nowMs + 200);
    assert.strictEqual(cap1.abandoned, 1, '达到 maxAttempts 上限后必须标记放弃防止无限刷屏');
    assert.strictEqual(capQueue.getPendingCount(), 0, '放弃后 pendingCount 应为 0');
    const cap2 = await capQueue.flushDue(alwaysFailHub, nowMs + 10_000);
    assert.strictEqual(cap2.attempted, 0, '已放弃条目绝不能继续重试刷屏');

    // 7. 默认生产路径隔离校验：HomeworkRadar 默认队列绝不能与 schedule-notify-queue.json 撞车
    const prevDataDir = process.env.CHAOXING_DATA_DIR;
    process.env.CHAOXING_DATA_DIR = tmpDir;
    try {
      const defaultRadar = new HomeworkRadar();
      const defaultScheduleQueue = new NotificationRetryQueue({
        filePath: path.join(tmpDir, 'schedule-notify-queue.json'),
      });
      assert.notStrictEqual(
        path.resolve(defaultRadar.getRetryQueue().getFilePath()),
        path.resolve(defaultScheduleQueue.getFilePath()),
        'HomeworkRadar 默认补发队列绝不能与课表催更队列共用同一个磁盘文件'
      );
      defaultRadar.getRetryQueue().enqueue('homework:C1:W1:3h', { level: 'critical', title: 'DDL', body: 'b' }, 'err', nowMs);
      defaultScheduleQueue.enqueue('schedule:STRICT_EMPTY:fp', { level: 'warn', title: 'Schedule', body: 'b' }, 'err', nowMs);
      assert.strictEqual(defaultRadar.getRetryQueue().getPendingCount(), 1);
      assert.strictEqual(defaultScheduleQueue.getPendingCount(), 1);
      const reloadedDefaultRadar = new HomeworkRadar();
      assert.strictEqual(
        reloadedDefaultRadar.getRetryQueue().getEntries().map((e) => e.dedupeKey).join(','),
        'homework:C1:W1:3h',
        '重启重载后 HomeworkRadar 队列应仅含自己的 DDL 条目，不被课表队列覆盖'
      );
    } finally {
      if (prevDataDir === undefined) delete process.env.CHAOXING_DATA_DIR;
      else process.env.CHAOXING_DATA_DIR = prevDataDir;
    }

    // 8. 透传 accepted/deliveryState & unconfigured 不消耗重试次数
    const barkThroughHub = new NotifierHub([
      new BarkNotifier({ enabled: true, serverUrl: barkSrv.url, deviceKey: 'FAKE_KEY_12345678' }),
    ]);
    mode = 'ok200';
    const barkHubResults = await barkThroughHub.notify({ level: 'warn', title: 't', body: 'b' });
    assert.strictEqual(barkHubResults[0].accepted, true, 'dispatchProvider 必须透传 accepted 字段');
    assert.strictEqual(barkHubResults[0].deliveryState, 'accepted', 'dispatchProvider 必须透传 deliveryState 字段');

    const uncfgQueue = new NotificationRetryQueue({
      filePath: path.join(tmpDir, 'uncfg-queue.json'),
      maxAttempts: 2,
      backoffMs: [100],
    });
    uncfgQueue.enqueue('uncfg-key', { level: 'warn', title: 't', body: 'b' }, 'no channel', nowMs);
    const uncfgFlush = await uncfgQueue.flushDue(new NotifierHub([]), nowMs + 500);
    assert.strictEqual(uncfgFlush.abandoned, 0, '未配置渠道时补发不得耗尽重试次数并放弃');
    assert.strictEqual(uncfgQueue.getPendingCount(), 1, '未配置渠道时条目应留在队列等待用户配置');
  } finally {
    setRequestMockHandler(null);
    await barkSrv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('=== Stage 14-4 测试通过 ===');
}

main().catch((err) => {
  console.error('[FAIL] Stage 14-4:', err);
  process.exit(1);
});
