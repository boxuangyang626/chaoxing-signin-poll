import assert from 'assert';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { AttendanceLedger } from '../src/core/attendanceLedger';
import { HomeworkRadar, parseAcademicListPayload } from '../src/core/homeworkRadar';
import { PollConfig, PollRunner } from '../src/core/pollRunner';
import { PostSignVerifier } from '../src/core/postVerifier';
import { ProtocolDriftSentinel } from '../src/core/protocolSentinel';
import { AdaptiveScheduler } from '../src/core/scheduler';
import { SignedStoreManager } from '../src/core/stateStore';
import { AsyncTaskRunner } from '../src/core/taskRunner';
import { createRuntimeDashboardProvider } from '../src/dashboard/provider';
import { LocalDashboardServer } from '../src/dashboard/server';
import { SignHelperServer } from '../src/helper/gateway';
import { NotifierHub } from '../src/notify/hub';
import { NotificationEvent, NotifierProvider } from '../src/notify/types';
import { getCourseActivities } from '../src/protocol/actions/activity';
import { ScheduleStore } from '../src/protocol/actions/schedule';
import { parseBackClazzDataPayload } from '../src/protocol/actions/user';
import { setRequestMockHandler } from '../src/protocol/request';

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

async function main() {
  console.log('=== 开始 v7.0 阶段二（随堂活动捕获 / 学业DDL雷达 / 持久化分课程出勤账本）自动化测试 ===');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-v70-s2-'));
  const prevDataDir = process.env.CHAOXING_DATA_DIR;
  process.env.CHAOXING_DATA_DIR = tmpDir;

  try {
    // 1. backclazzdata 保留 cpi 字段
    const parsedCourses = parseBackClazzDataPayload(
      JSON.stringify({
        result: 1,
        channelList: [
          {
            cpi: 987654,
            content: {
              id: 3001,
              state: 0,
              roletype: 3,
              course: { data: [{ id: 2001, name: '水力学' }] },
            },
          },
        ],
      })
    );
    assert.ok(parsedCourses && parsedCourses.courses.length === 1);
    assert.strictEqual(parsedCourses.courses[0].cpi, '987654');
    console.log('  [PASS] 1. backclazzdata 正确保留 cpi 字段');

    // 2. 随堂活动实时捕获 + 去重防刷屏 + 绝不走自动签到提交
    const notifiedMessages: NotificationEvent[] = [];
    const mockProvider: NotifierProvider = {
      name: 'mock-bark',
      isEnabled: () => true,
      send: async (msg) => {
        notifiedMessages.push(msg);
        return { channel: 'mock-bark', ok: true, latencyMs: 1 };
      },
    };
    const notifierHub = new NotifierHub([mockProvider]);

    const nowMs = Date.now();
    setRequestMockHandler(async (url) => {
      if (url.includes('activelist')) {
        return {
          statusCode: 200,
          headers: {},
          data: JSON.stringify({
            data: {
              activeList: [
                {
                  id: 'QUIZ_901',
                  status: 1,
                  activeType: 42,
                  nameOne: '第三章随堂小测',
                  startTime: nowMs - 60000,
                },
                {
                  id: 'BUZZ_902',
                  status: 1,
                  activeType: 4,
                  nameOne: '课堂抢答 #1',
                  startTime: nowMs - 30000,
                },
              ],
            },
          }),
        };
      }
      if (url.includes('/mooc-ans/work/task-list')) {
        return {
          statusCode: 200,
          headers: {},
          data: JSON.stringify({
            data: {
              list: [
                {
                  workId: 'W1',
                  title: '水力学第三章作业',
                  statusName: '未提交',
                  endTime: nowMs + 2 * 3600 * 1000, // < 3h 紧急
                },
                {
                  workId: 'W2',
                  title: '水力学第四章作业',
                  statusName: '未提交',
                  endTime: nowMs + 18 * 3600 * 1000, // < 24h 预警
                },
                {
                  workId: 'W3',
                  title: '已完成的作业',
                  statusName: '已完成',
                  endTime: nowMs + 5 * 3600 * 1000,
                },
              ],
            },
          }),
        };
      }
      if (url.includes('/exam/phone/examcode')) {
        return {
          statusCode: 200,
          headers: {},
          data: JSON.stringify({
            data: {
              examList: [
                {
                  examId: 'E1',
                  name: '期中机考',
                  statusName: '待考试',
                  endTime: nowMs + 48 * 3600 * 1000,
                },
              ],
            },
          }),
        };
      }
      return { statusCode: 200, headers: {}, data: '{}' };
    });

    const testCourse: CourseType = { courseId: '2001', classId: '3001', cpi: '987654', courseName: '水力学' };
    const testParams: UserCookieType & { phone?: string } = {
      _uid: '10001',
      fid: '100',
      _d: 'd1',
      uf: 'u1',
      vc3: 'v1',
      lv: '1',
      pid: '-1',
      refer: '',
      _blank: '',
      t: true,
      phone: '13800001234',
    };

    const actRes = await getCourseActivities({ ...testParams, course: testCourse });
    assert.strictEqual(actRes.status, 'empty', '非签到活动不得混入自动签到列表');
    assert.strictEqual(actRes.activities.length, 0);
    assert.strictEqual(actRes.classroomActivities?.length, 2);
    assert.strictEqual(actRes.classroomActivities?.[0].typeLabel, '随堂测验');
    assert.strictEqual(actRes.classroomActivities?.[1].typeLabel, '抢答');

    const signedManager = new SignedStoreManager({
      readPath: () => path.join(tmpDir, 'signed.json'),
      writePath: () => path.join(tmpDir, 'signed.json'),
    });
    const helperServer = new SignHelperServer(0);
    const taskRunner = new AsyncTaskRunner({ maxConcurrency: 2 });
    const runner = new PollRunner({
      realname: '测试同学',
      params: testParams,
      config: {
        monitor: { delay: 0 },
        mailing: { enabled: false, host: '', ssl: true, port: 465, user: '', pass: '', to: '' },
      },
      signedManager,
      helperServer,
      taskRunner,
      notifierHub,
      onAuthFailure: () => undefined,
      courseIntervalMs: 0,
    });

    // 连扫两轮：第一轮应发 2 条随堂提醒，第二轮去重不重复刷屏
    const round1 = await runner.runSingleRound([testCourse]);
    assert.strictEqual(round1.dispatchedCount, 0, '随堂活动绝不派发自动提交');
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(notifiedMessages.length, 2);
    assert.ok(notifiedMessages[0].title.includes('随堂测验'));
    assert.ok(notifiedMessages[1].title.includes('抢答'));

    await runner.runSingleRound([testCourse]);
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(notifiedMessages.length, 2, '同一随堂活动 2 小时内不得重复刷屏');
    console.log('  [PASS] 2. 随堂活动实时捕获、分类强提醒与防刷屏去重验证通过');

    // 3. 作业与考试 DDL 雷达（<24h / <3h 分级防刷屏 + HTML 兜底解析）
    const htmlParsed = parseAcademicListPayload(
      '<ul><li><p class="tit">流体力学实验报告</p><span>未交</span><span>剩余 5小时20分</span></li></ul>',
      'homework',
      testCourse,
      nowMs
    );
    assert.strictEqual(htmlParsed.length, 1);
    assert.strictEqual(htmlParsed[0].title, '流体力学实验报告');
    assert.strictEqual(htmlParsed[0].urgency, 'warning');

    const radarAlerts: Array<{ id: string; tier: '24h' | '3h' }> = [];
    const radar = new HomeworkRadar({
      filePath: path.join(tmpDir, 'homework-radar.json'),
      enabled: true,
      onNotify: (item, tier) => radarAlerts.push({ id: item.id, tier }),
    });

    const scan1 = await radar.scan(
      [{ accountKey: 'u1', realname: '测试同学', params: testParams, courses: [testCourse] }],
      { notifierHub, force: true, nowMs }
    );
    assert.strictEqual(scan1.ok, true);
    assert.strictEqual(scan1.items.length, 3, '已完成作业应被过滤，仅保留 2 作业 + 1 考试');
    assert.strictEqual(scan1.alertedCount, 2, '<3h 和 <24h 各触发 1 次提醒，48h 不触发');
    assert.strictEqual(radarAlerts.find((a) => a.id.includes('W1'))?.tier, '3h');
    assert.strictEqual(radarAlerts.find((a) => a.id.includes('W2'))?.tier, '24h');

    // 二次巡检防刷屏：相同条目不再重复触发
    const scan2 = await radar.scan(
      [{ accountKey: 'u1', realname: '测试同学', params: testParams, courses: [testCourse] }],
      { notifierHub, force: true, nowMs: nowMs + 60000 }
    );
    assert.strictEqual(scan2.alertedCount, 0, '已发送的 3h/24h 提醒不得重复刷屏');
    console.log('  [PASS] 3. 作业与考试 DDL 雷达分级提醒、落盘与防刷屏验证通过');

    // 4. 持久化分课程出勤账本（原子追加 + 重载 + 按大小自动轮转 + 风险汇总）
    const ledgerPath = path.join(tmpDir, 'sign-history.jsonl');
    const ledger = new AttendanceLedger({ filePath: ledgerPath, maxFileBytes: 4096 });
    ledger.append({
      activeId: 's1',
      accountKey: 'u1',
      accountLabel: '主号',
      courseId: '2001',
      classId: '3001',
      courseName: '水力学',
      signType: '位置签到',
      signedAt: new Date(nowMs - 3600000).toISOString(),
      status: 'success',
      resultText: 'success',
    });
    ledger.recordVerifyOutcome({
      activeId: 's1',
      accountKey: 'u1',
      outcome: 'VERIFIED',
      detail: '服务端已确认',
    });
    ledger.append({
      activeId: 's2',
      accountKey: 'u1',
      accountLabel: '主号',
      courseId: '2002',
      classId: '3002',
      courseName: '工程热力学',
      signType: '普通签到',
      signedAt: new Date(nowMs - 1800000).toISOString(),
      status: 'success',
      resultText: 'success',
    });
    ledger.recordVerifyOutcome({
      activeId: 's2',
      accountKey: 'u1',
      outcome: 'FALSE_SUCCESS',
      detail: '服务端仍为未签',
    });

    // 重载验证持久化不丢数据
    const reloadedLedger = new AttendanceLedger({ filePath: ledgerPath, maxFileBytes: 4096 });
    const summaries = reloadedLedger.getCourseSummaries();
    assert.strictEqual(summaries.length, 2);
    const thermo = summaries.find((s) => s.courseId === '2002');
    const hydro = summaries.find((s) => s.courseId === '2001');
    assert.strictEqual(thermo?.riskLevel, 'high', '出现假成功应标高风险');
    assert.strictEqual(thermo?.falseSuccessCount, 1);
    assert.strictEqual(hydro?.riskLevel, 'low');
    assert.strictEqual(hydro?.verifiedCount, 1);

    // 写入大量条目触发自动轮转（.jsonl -> .jsonl.1）
    for (let i = 0; i < 30; i++) {
      reloadedLedger.append({
        activeId: `rot_${i}`,
        accountKey: 'u1',
        accountLabel: '主号',
        courseId: '2001',
        classId: '3001',
        courseName: '水力学',
        signType: '普通签到',
        signedAt: new Date(nowMs + i * 1000).toISOString(),
        status: 'success',
        resultText: 'rotation_payload_'.repeat(8),
      });
    }
    assert.strictEqual(fs.existsSync(`${ledgerPath}.1`), true, '超过阈值后应自动轮转为 sign-history.jsonl.1');
    console.log('  [PASS] 4. 持久化分课程出勤账本落盘、重载、风险汇总与大小轮转验证通过');

    // 5. HTTP 端到端联调（/api/academic/radar + /api/ledger/summary + /api/widget 自动吐出 DDL）
    const scheduleStore = new ScheduleStore({ filePath: path.join(tmpDir, 'schedule.json') });
    const scheduler = new AdaptiveScheduler({ scheduleStore });
    const postVerifier = new PostSignVerifier();
    const sentinel = new ProtocolDriftSentinel();
    const cfg: PollConfig = {
      monitor: { delay: 0, presetAddress: [] },
      mailing: { enabled: false, host: '', ssl: true, port: 465, user: '', pass: '', to: '' },
    };
    const provider = createRuntimeDashboardProvider({
      version: 'v7.0.0',
      startedAt: nowMs - 1000,
      primaryPhone: '',
      isRunning: () => true,
      getAccounts: () => [{ accountKey: 'u1', phone: '13800001234', enabled: true, online: true }],
      getPrimaryConfig: () => cfg,
      onConfigUpdated: () => undefined,
      signedManager,
      helperServer,
      notifierHub: () => notifierHub,
      scheduler,
      scheduleStore,
      postVerifier,
      protocolSentinel: sentinel,
      homeworkRadar: radar,
      attendanceLedger: ledger,
      getRecentSignRecords: () => [],
      getManagedAccounts: () => [
        {
          accountKey: 'u1',
          phone: '13800001234',
          realname: '测试同学',
          params: testParams,
          courses: [testCourse],
          config: cfg,
          online: true,
        },
      ],
    });

    const dash = new LocalDashboardServer({
      host: '127.0.0.1',
      port: 0,
      provider,
      bootToken: 'tok-s2-123456',
      sessionToken: 'sess-s2-123456',
    });
    const info = await dash.start();
    try {
      const radarRes = await httpRequest({
        port: info.port,
        reqPath: '/api/academic/radar',
        headers: { 'X-Dashboard-Token': 'tok-s2-123456' },
      });
      assert.strictEqual(radarRes.status, 200);
      assert.strictEqual(radarRes.json.items.length, 3);

      const ledgerRes = await httpRequest({
        port: info.port,
        reqPath: '/api/ledger/summary',
        headers: { 'X-Dashboard-Token': 'tok-s2-123456' },
      });
      assert.strictEqual(ledgerRes.status, 200);
      assert.strictEqual(ledgerRes.json.items.length, 2);

      const widgetRes = await httpRequest({
        port: info.port,
        reqPath: '/api/widget?token=tok-s2-123456',
      });
      assert.strictEqual(widgetRes.status, 200);
      assert.strictEqual(widgetRes.json.upcomingDdls.length, 2, 'Widget 应自动对接学业雷达吐出最近 2 条未交 DDL');
      assert.strictEqual(widgetRes.json.upcomingDdls[0].title, '水力学第三章作业');

      console.log('  [PASS] 5. 学业雷达 / 分课程账本 / Widget 联动端到端 HTTP 验证通过');
    } finally {
      await dash.stop();
    }

    console.log('=== v7.0 阶段二自动化测试全部通过 ===');
  } finally {
    setRequestMockHandler(null);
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
