import assert from 'assert';
import fs from 'fs';
import http, { IncomingMessage, ServerResponse } from 'http';
import { blue, green, red } from 'kolorist';
import os from 'os';
import path from 'path';
import {
  AdaptiveScheduler,
  samplePoissonJitterMs,
} from '../src/core/scheduler';
import { ScheduleReminderManager } from '../src/core/scheduleReminder';
import {
  RelayAccountRef,
  ScoutFinding,
  ScoutRelayCoordinator,
} from '../src/core/scoutRelay';
import {
  CourseTimeWindow,
  ScheduleStore,
  fetchCourseScheduleFromApi,
  getBeijingAcademicWeek,
  isTimeInWindow,
  isWeekInSpec,
  parseCourseSchedulePayload,
  parseWeeksSpec,
} from '../src/protocol/actions/schedule';
import { validateConfigPatch } from '../src/dashboard/server';
import { renderDashboardHtml } from '../src/dashboard/ui';
import { destroyHttpAgents } from '../src/protocol/request';

function makeLocalDate(weekday: number, hour: number, minute: number, second = 0): Date {
  // 2026-03-02 为周一（weekday = 1），依次顺推 1..7 构造稳定的本地日期
  const dayOfMonth = 2 + (weekday - 1);
  return new Date(2026, 2, dayOfMonth, hour, minute, second, 0);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runCase(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`${green('PASS')} ${name}`);
  } catch (err) {
    console.error(`${red('FAIL')} ${name}`);
    throw err;
  }
}

async function testScheduleApiAndStore(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chaoxing-stage3-'));
  const storePath = path.join(tmpDir, 'schedule-hints.json');

  let mockServer: http.Server | null = null;
  let mockBaseUrl = '';

  try {
    mockServer = http.createServer((req: IncomingMessage, res: ServerResponse) => {
      const reqUrl = req.url || '/';
      if (reqUrl === '/ok') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            result: 1,
            data: {
              lessonArray: [
                {
                  courseId: 'C101',
                  courseName: '高等数学',
                  dayOfWeek: 1,
                  startTime: '08:00',
                  endTime: '09:40',
                },
                {
                  courseId: 'C102',
                  name: '大学物理',
                  weekday: '周三',
                  beginNumber: 5,
                  length: 2,
                },
                {
                  courseId: 'C103',
                  title: '线性代数',
                  xq: '周五',
                  jc: '3-4节',
                },
              ],
            },
          })
        );
        return;
      }
      if (reqUrl === '/html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><body>login required</body></html>');
        return;
      }
      if (reqUrl === '/bad-json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{invalid-json');
        return;
      }
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Internal Error');
    });

    await new Promise<void>((resolve) => {
      mockServer!.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = mockServer.address();
    assert.ok(addr && typeof addr !== 'string', 'Mock server address must be bound');
    mockBaseUrl = `http://127.0.0.1:${addr.port}`;

    const mockCookies: BasicCookie = {
      _uid: '10001',
      _d: 'mock_d',
      uf: 'mock_uf',
      vc3: 'mock_vc3',
    };

    const apiWindows = await fetchCourseScheduleFromApi(mockCookies, `${mockBaseUrl}/ok`);
    assert.strictEqual(apiWindows.length, 3, '应从课表 JSON 解析出 3 个课程时间窗');

    const c101 = apiWindows.find((w) => w.courseId === 'C101');
    const c102 = apiWindows.find((w) => w.courseId === 'C102');
    const c103 = apiWindows.find((w) => w.courseId === 'C103');
    assert.ok(c101 && c101.weekday === 1 && c101.startMinute === 480 && c101.endMinute === 580);
    assert.ok(c102 && c102.weekday === 3 && c102.startMinute === 840 && c102.endMinute === 940);
    assert.ok(c103 && c103.weekday === 5 && c103.startMinute === 600 && c103.endMinute === 700);
    assert.strictEqual(c101.source, 'api');

    // 验证各种异常响应均安全返回 [] 绝不抛错
    assert.deepStrictEqual(await fetchCourseScheduleFromApi(mockCookies, `${mockBaseUrl}/html`), []);
    assert.deepStrictEqual(await fetchCourseScheduleFromApi(mockCookies, `${mockBaseUrl}/bad-json`), []);
    assert.deepStrictEqual(await fetchCourseScheduleFromApi(mockCookies, `${mockBaseUrl}/err500`), []);
    assert.deepStrictEqual(
      await fetchCourseScheduleFromApi(mockCookies, 'http://127.0.0.1:1/unreachable'),
      []
    );

    // 验证纯函数解析按天分组格式与自定义作息表
    const groupedWindows = parseCourseSchedulePayload({
      sectionTimes: [
        { section: 1, startTime: '08:30', endTime: '09:15' },
        { section: 2, startTime: '09:25', endTime: '10:10' },
      ],
      tuesday: [{ courseId: 'C200', name: '流体力学', sections: [1, 2] }],
    });
    assert.strictEqual(groupedWindows.length, 1);
    assert.strictEqual(groupedWindows[0].weekday, 2);
    assert.strictEqual(groupedWindows[0].startMinute, 510);
    assert.strictEqual(groupedWindows[0].endMinute, 610);

    // 验证时间窗命中（含提前量与延后量）
    assert.strictEqual(isTimeInWindow(c101, 1, 470, 10, 5), true);
    assert.strictEqual(isTimeInWindow(c101, 1, 469, 10, 5), false);
    assert.strictEqual(isTimeInWindow(c101, 1, 585, 10, 5), true);
    assert.strictEqual(isTimeInWindow(c101, 1, 586, 10, 5), false);

    // 验证 ScheduleStore 手动窗口、API 合并、自学习热窗合并与磁盘持久化重载
    const store = new ScheduleStore(storePath);
    store.setManualWindows([
      {
        courseId: 'M900',
        courseName: '工程热力学',
        weekday: 4,
        startMinute: 14 * 60,
        endMinute: 15 * 60 + 40,
      },
    ]);
    store.mergeApiWindows(apiWindows);

    // 第一次学习命中：周一 08:10 -> 07:55(475) ~ 08:55(535), hits=1
    const hit1 = store.recordActivityHit('LEARN_1', makeLocalDate(1, 8, 10), '水力学');
    assert.strictEqual(hit1.weekday, 1);
    assert.strictEqual(hit1.startMinute, 475);
    assert.strictEqual(hit1.endMinute, 535);
    assert.strictEqual(hit1.hits, 1);
    assert.strictEqual(hit1.source, 'learned');

    // 第二次学习命中：周一 08:40 -> 08:25(505) ~ 09:25(565)，与前窗重叠，自动合并为 475..565 且 hits=2
    const hit2 = store.recordActivityHit('LEARN_1', makeLocalDate(1, 8, 40));
    assert.strictEqual(hit2.startMinute, 475);
    assert.strictEqual(hit2.endMinute, 565);
    assert.strictEqual(hit2.hits, 2);
    assert.strictEqual(hit2.courseName, '水力学');

    // 不同星期命中独立新增，不误合并
    const hit3 = store.recordActivityHit('LEARN_1', makeLocalDate(3, 14, 20), '水力学');
    assert.strictEqual(hit3.weekday, 3);
    assert.strictEqual(hit3.hits, 1);

    const learnedList = store.getWindows('LEARN_1');
    assert.strictEqual(learnedList.length, 2, '重叠热窗应合并为 1 条，跨星期应独立保留');
    assert.ok(fs.existsSync(storePath), 'ScheduleStore 应已原子落盘');

    // 从临时目录重载验证完整持久化
    const reloaded = new ScheduleStore(storePath);
    const reloadedWindows = reloaded.getWindows();
    assert.strictEqual(reloadedWindows.length, 6, '重载后应包含 1 manual + 3 api + 2 learned');
    const reloadedLearnedMon = reloadedWindows.find(
      (w) => w.courseId === 'LEARN_1' && w.weekday === 1
    );
    assert.ok(reloadedLearnedMon, '应恢复合并后的自学习热窗');
    assert.strictEqual(reloadedLearnedMon.startMinute, 475);
    assert.strictEqual(reloadedLearnedMon.endMinute, 565);
    assert.strictEqual(reloadedLearnedMon.hits, 2);

    // 损坏 JSON 自动备份不抛错
    const corruptPath = path.join(tmpDir, 'corrupt-schedule.json');
    fs.writeFileSync(corruptPath, '{broken', 'utf8');
    const corruptStore = new ScheduleStore(corruptPath);
    assert.deepStrictEqual(corruptStore.getWindows(), []);
    const filesInTmp = fs.readdirSync(tmpDir);
    assert.ok(
      filesInTmp.some((f) => f.startsWith('corrupt-schedule.json.corrupt.')),
      '损坏 JSON 应自动生成备份文件'
    );
  } finally {
    if (mockServer) {
      await new Promise<void>((resolve) => mockServer!.close(() => resolve()));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function testAdaptiveScheduler(): void {
  const courses: CourseType[] = [
    { courseId: 'C101', classId: 'CL1' },
    { courseId: 'C102', classId: 'CL2' },
    { courseId: 'C103', classId: 'CL3' },
  ];

  const windows: CourseTimeWindow[] = [
    {
      courseId: 'C101',
      courseName: '高等数学',
      weekday: 1,
      startMinute: 8 * 60, // 08:00
      endMinute: 9 * 60 + 40, // 09:40
      source: 'api',
    },
  ];

  const scheduler = new AdaptiveScheduler({ windows });

  // 1. 热窗验证：周一 07:52（课前 8 分钟命中 hotLeadMinutes=10）
  const tHot1 = makeLocalDate(1, 7, 52, 0);
  const planHot1 = scheduler.planNextTick(courses, tHot1);
  assert.strictEqual(planHot1.mode, 'HOT_WINDOW');
  assert.deepStrictEqual(planHot1.hotCourseIds, ['C101']);
  assert.ok(
    planHot1.nextDelayMs >= 4500 && planHot1.nextDelayMs <= 9500,
    `热窗延迟应在 [4500, 9500]，实际 ${planHot1.nextDelayMs}`
  );
  assert.strictEqual(planHot1.nextRunAt, tHot1.getTime() + planHot1.nextDelayMs);
  assert.deepStrictEqual(
    planHot1.coursesToPoll.map((c) => c.courseId),
    ['C101'],
    '热窗首轮应仅高频扫热窗课'
  );
  assert.deepStrictEqual(planHot1.skippedNonHot, ['C102', 'C103']);

  // 30 秒后仍在热窗且未满 90s，继续只扫热窗课
  const tHot2 = new Date(tHot1.getTime() + 30_000);
  const planHot2 = scheduler.planNextTick(courses, tHot2);
  assert.strictEqual(planHot2.mode, 'HOT_WINDOW');
  assert.deepStrictEqual(
    planHot2.coursesToPoll.map((c) => c.courseId),
    ['C101']
  );

  // 95 秒后超过 nonHotCheckIntervalMs=90000，非热窗课顺带巡检一次且热窗课排最前
  const tHot3 = new Date(tHot1.getTime() + 95_000);
  const planHot3 = scheduler.planNextTick(courses, tHot3);
  assert.strictEqual(planHot3.mode, 'HOT_WINDOW');
  assert.deepStrictEqual(
    planHot3.coursesToPoll.map((c) => c.courseId),
    ['C101', 'C102', 'C103']
  );

  // 课后 4 分钟仍在 hotTrailMinutes=5 内
  const planTrail = scheduler.planNextTick(courses, makeLocalDate(1, 9, 44));
  assert.strictEqual(planTrail.mode, 'HOT_WINDOW');

  // 2. 常态验证：周一 11:00 无课
  const planNormal = scheduler.planNextTick(courses, makeLocalDate(1, 11, 0));
  assert.strictEqual(planNormal.mode, 'NORMAL');
  assert.strictEqual(planNormal.hotCourseIds.length, 0);
  assert.ok(
    planNormal.nextDelayMs >= 50000 && planNormal.nextDelayMs <= 85000,
    `常态延迟应在 [50000, 85000]，实际 ${planNormal.nextDelayMs}`
  );
  assert.strictEqual(planNormal.coursesToPoll.length, 3);

  // 3. 深夜验证：周一 23:15 与周二 06:30 无课
  const planSleepLate = scheduler.planNextTick(courses, makeLocalDate(1, 23, 15));
  assert.strictEqual(planSleepLate.mode, 'SLEEP');
  assert.ok(
    planSleepLate.nextDelayMs >= 180000 && planSleepLate.nextDelayMs <= 360000,
    `深夜延迟应在 [180000, 360000]，实际 ${planSleepLate.nextDelayMs}`
  );

  const planSleepEarly = scheduler.planNextTick(courses, makeLocalDate(2, 6, 30));
  assert.strictEqual(planSleepEarly.mode, 'SLEEP');

  // 4. 泊松抖动分布校验：非固定周期且严格夹紧在 [min, max]
  const samples: number[] = [];
  for (let i = 0; i < 40; i++) {
    const val = samplePoissonJitterMs(6500, 4500, 9500);
    assert.ok(val >= 4500 && val <= 9500, `泊松抖动越界: ${val}`);
    samples.push(val);
  }
  const uniqueSamples = new Set(samples);
  assert.ok(uniqueSamples.size >= 10, `泊松抖动应为非固定周期，当前去重数仅 ${uniqueSamples.size}`);

  // 5. 单课程独立指数限流退避（30s -> 60s -> 120s -> 240s -> 上限 300s），不拖累其他课
  const baseTime = makeLocalDate(1, 14, 0);
  const expectedBackoffs = [30_000, 60_000, 120_000, 240_000, 300_000, 300_000];
  for (let i = 0; i < expectedBackoffs.length; i++) {
    const rec = scheduler.recordRateLimit('C101', baseTime);
    assert.strictEqual(
      rec.backoffMs,
      expectedBackoffs[i],
      `第 ${i + 1} 次退避应为 ${expectedBackoffs[i]}ms，实际 ${rec.backoffMs}ms`
    );
  }

  assert.strictEqual(scheduler.isCourseBackedOff('C101', new Date(baseTime.getTime() + 10_000)), true);
  assert.strictEqual(scheduler.isCourseBackedOff('C102', new Date(baseTime.getTime() + 10_000)), false);

  const planDuringBackoff = scheduler.planNextTick(courses, new Date(baseTime.getTime() + 10_000));
  assert.deepStrictEqual(planDuringBackoff.skippedByBackoff, ['C101']);
  assert.deepStrictEqual(
    planDuringBackoff.coursesToPoll.map((c) => c.courseId),
    ['C102', 'C103'],
    'C101 限流退避不得拖累 C102/C103 正常巡检'
  );

  // 状态快照验证
  const snapshot = scheduler.getStatusSnapshot(new Date(baseTime.getTime() + 10_000));
  assert.strictEqual(snapshot.mode, 'NORMAL');
  assert.strictEqual(snapshot.backedOffCourses.length, 1);
  assert.strictEqual(snapshot.backedOffCourses[0].courseId, 'C101');
  assert.ok(snapshot.backedOffCourses[0].remainingMs > 0);
  assert.ok(snapshot.nextRunAt !== null);

  // 退避过期后自动恢复可扫，recordCourseOk 清零后下次退避重新从 30s 起算
  const afterBackoff = new Date(baseTime.getTime() + 305_000);
  assert.strictEqual(scheduler.isCourseBackedOff('C101', afterBackoff), false);
  scheduler.recordCourseOk('C101');
  const resetRec = scheduler.recordRateLimit('C101', afterBackoff);
  assert.strictEqual(resetRec.backoffMs, 30_000);
  scheduler.recordCourseOk('C101');

  // 6. 回归验证：看板手动热窗 manual_1 命中 HOT_WINDOW 并纳入全部未退避课程，且 updateConfig({ enabled: false }) 实时生效
  const manualScheduler = new AdaptiveScheduler({
    windows: [
      {
        courseId: 'manual_1',
        courseName: '手动热窗#1',
        weekday: 2,
        startMinute: 14 * 60,
        endMinute: 15 * 60 + 40,
        source: 'manual',
      },
    ],
  });
  const tueAfternoon = makeLocalDate(2, 14, 30);
  const manualPlan = manualScheduler.planNextTick(courses, tueAfternoon);
  assert.strictEqual(manualPlan.mode, 'HOT_WINDOW', '手动热窗 manual_1 必须触发 HOT_WINDOW');
  assert.deepStrictEqual(
    manualPlan.coursesToPoll.map((c) => c.courseId),
    ['C101', 'C102', 'C103'],
    '手动热窗命中时应将全部未退避课程纳入本轮探测'
  );
  assert.strictEqual(
    manualScheduler.getStatusSnapshot(tueAfternoon).mode,
    'HOT_WINDOW',
    'getStatusSnapshot 与 planNextTick 档位口径必须一致'
  );

  // 关闭调度加速后，实时回落 NORMAL
  manualScheduler.updateConfig({ enabled: false });
  assert.strictEqual(manualScheduler.isEnabled(), false);
  const disabledPlan = manualScheduler.planNextTick(courses, tueAfternoon);
  assert.strictEqual(disabledPlan.mode, 'NORMAL', 'enabled=false 时应跳过热窗加速回落 NORMAL');
  assert.strictEqual(manualScheduler.getStatusSnapshot(tueAfternoon).mode, 'NORMAL');

  // 重新开启并热更新热窗延迟区间
  manualScheduler.updateConfig({ enabled: true, hotBaseMs: 5000, hotMinMs: 4000, hotMaxMs: 6000 });
  const reEnabledPlan = manualScheduler.planNextTick(courses, tueAfternoon);
  assert.strictEqual(reEnabledPlan.mode, 'HOT_WINDOW');
  assert.ok(
    reEnabledPlan.nextDelayMs >= 4000 && reEnabledPlan.nextDelayMs <= 6000,
    `热更新后延迟应在 [4000, 6000]，实际 ${reEnabledPlan.nextDelayMs}`
  );
}

async function testScoutRelayCoordinator(): Promise<void> {
  // 1. 3 账号同课编组验证：巡检请求削减 67%
  const coordinator = new ScoutRelayCoordinator({
    staggerMinMs: 15,
    staggerMaxMs: 55,
    maxConcurrency: 2,
  });

  const threeAccountsOneCourse: RelayAccountRef[] = [
    { accountKey: 'acc_1', label: '一号', courses: [{ courseId: 'C201', classId: 'CL1' }] },
    { accountKey: 'acc_2', label: '二号', courses: [{ courseId: 'C201', classId: 'CL1' }] },
    { accountKey: 'acc_3', label: '三号', courses: [{ courseId: 'C201', classId: 'CL1' }] },
  ];

  const assigned1 = coordinator.assignScouts(threeAccountsOneCourse);
  assert.strictEqual(assigned1.totalRawPolls, 3);
  assert.strictEqual(assigned1.scoutPolls, 1);
  assert.ok(
    Math.abs(assigned1.savedPollRatio - 2 / 3) < 1e-6,
    `3 账号同课应节省 66.7% 巡检请求，实际 ${(assigned1.savedPollRatio * 100).toFixed(1)}%`
  );
  const nonEmptyScouts = Array.from(assigned1.scoutAssignments.entries()).filter(
    ([, list]) => list.length > 0
  );
  assert.strictEqual(nonEmptyScouts.length, 1, '每门课只能指派 1 个侦察哨');
  assert.deepStrictEqual(assigned1.courseGroups.get('C201_CL1'), ['acc_1', 'acc_2', 'acc_3']);

  // 多课负载均衡验证：3 账号共修 3 门课，每人恰好扛 1 门
  const balancedAccounts: RelayAccountRef[] = [
    {
      accountKey: 'acc_1',
      courses: [
        { courseId: 'C1', classId: 'K1' },
        { courseId: 'C2', classId: 'K2' },
        { courseId: 'C3', classId: 'K3' },
      ],
    },
    {
      accountKey: 'acc_2',
      courses: [
        { courseId: 'C1', classId: 'K1' },
        { courseId: 'C2', classId: 'K2' },
        { courseId: 'C3', classId: 'K3' },
      ],
    },
    {
      accountKey: 'acc_3',
      courses: [
        { courseId: 'C1', classId: 'K1' },
        { courseId: 'C2', classId: 'K2' },
        { courseId: 'C3', classId: 'K3' },
      ],
    },
  ];
  const balanced = coordinator.assignScouts(balancedAccounts);
  assert.strictEqual(balanced.scoutAssignments.get('acc_1')?.length, 1);
  assert.strictEqual(balanced.scoutAssignments.get('acc_2')?.length, 1);
  assert.strictEqual(balanced.scoutAssignments.get('acc_3')?.length, 1);

  // 2. 签到码 / 手势 / 中心点随机错峰联动（5 账号同课，验证并发 <= 2 且全部非侦察哨收到独立回调）
  const fiveAccounts: RelayAccountRef[] = ['u1', 'u2', 'u3', 'u4', 'u5'].map((key) => ({
    accountKey: key,
    courses: [{ courseId: 'C500', classId: 'CL5' }],
  }));
  const relayCoord = new ScoutRelayCoordinator({
    staggerMinMs: 10,
    staggerMaxMs: 45,
    maxConcurrency: 2,
  });
  relayCoord.assignScouts(fiveAccounts);

  const signedSet = new Set<string>();
  const receivedCalls: Array<{ accountKey: string; finding: ScoutFinding }> = [];
  let inFlight = 0;
  let peakConcurrency = 0;

  const findingPayload: ScoutFinding = {
    activeId: 'ACT_PWD_001',
    courseId: 'C500',
    classId: 'CL5',
    kind: 'password',
    scoutAccountKey: 'u1',
    title: '签到码+手势+中心点联动测试',
    signCode: '8392',
    gestureCode: '1235789',
    activityCenter: {
      lat: '34.789123',
      lon: '113.789456',
      address: '一号教学楼',
      ifopenAddress: 1,
    },
  };

  const relayHandlers = {
    isAlreadySigned: (accountKey: string, activeId: string) =>
      signedSet.has(`${accountKey}::${activeId}`),
    onRelaySign: async (accountKey: string, finding: ScoutFinding) => {
      inFlight += 1;
      peakConcurrency = Math.max(peakConcurrency, inFlight);
      receivedCalls.push({ accountKey, finding });
      await sleep(30);
      signedSet.add(`${accountKey}::${finding.activeId}`);
      inFlight -= 1;
      return true;
    },
  };

  const publishRes = await relayCoord.publishFinding(findingPayload, relayHandlers);
  assert.strictEqual(publishRes.dispatched.length, 4, '应向全部 4 个非侦察哨账号派发联动');
  assert.strictEqual(receivedCalls.length, 4, '4 个非侦察哨账号应全部收到独立回调');
  assert.ok(
    !receivedCalls.some((c) => c.accountKey === 'u1'),
    '侦察哨账号自身不应被联动重复触发'
  );
  assert.ok(
    peakConcurrency >= 1 && peakConcurrency <= 2,
    `受控并发峰值必须 <= 2，实际为 ${peakConcurrency}`
  );
  for (const call of receivedCalls) {
    assert.strictEqual(call.finding.signCode, '8392');
    assert.strictEqual(call.finding.gestureCode, '1235789');
    assert.strictEqual(call.finding.activityCenter?.address, '一号教学楼');
  }

  // 同 (accountKey, activeId) 重复发布必须自动去重
  const dupRes = await relayCoord.publishFinding(findingPayload, relayHandlers);
  assert.strictEqual(dupRes.dispatched.length, 0, '同活动重复发布不应二次触发回调');
  assert.strictEqual(receivedCalls.length, 4);

  // 3. 动态二维码严格“1 帧只给 1 个账号、3 帧顺次签完 3 账号且不复用旧 enc”
  const qrCoord = new ScoutRelayCoordinator({ staggerMinMs: 10, staggerMaxMs: 20 });
  qrCoord.assignScouts(threeAccountsOneCourse);

  const qrSigned = new Set<string>();
  const qrLog: Array<{ accountKey: string; enc: string }> = [];
  const qrHandlers = {
    isAlreadySigned: (accountKey: string, activeId: string) =>
      qrSigned.has(`${accountKey}::${activeId}`),
    onRelaySign: async (accountKey: string, finding: ScoutFinding) => {
      qrLog.push({ accountKey, enc: String(finding.enc || '') });
      qrSigned.add(`${accountKey}::${finding.activeId}`);
      return true;
    },
  };

  const makeDynamicFinding = (enc: string): ScoutFinding => ({
    activeId: 'ACT_QR_DYN_1',
    courseId: 'C201',
    classId: 'CL1',
    kind: 'qr_dynamic',
    scoutAccountKey: 'acc_1',
    enc,
    isStaticQRCode: false,
  });

  // 第 1 帧：只给 1 个账号
  const frame1 = await qrCoord.publishFinding(makeDynamicFinding('ENC_FRAME_1'), qrHandlers);
  assert.strictEqual(frame1.dispatched.length, 1);
  assert.strictEqual(qrLog.length, 1);
  assert.strictEqual(qrCoord.getStats().pendingDynamicQrCount, 2);

  // 重放旧帧 ENC_FRAME_1：严禁复用，回调不得增加
  const replay1 = await qrCoord.publishFinding(makeDynamicFinding('ENC_FRAME_1'), qrHandlers);
  assert.strictEqual(replay1.dispatched.length, 0);
  assert.strictEqual(qrLog.length, 1);

  // 第 2 帧：给第 2 个账号
  const frame2 = await qrCoord.publishFinding(makeDynamicFinding('ENC_FRAME_2'), qrHandlers);
  assert.strictEqual(frame2.dispatched.length, 1);
  assert.strictEqual(qrLog.length, 2);
  assert.strictEqual(qrCoord.getStats().pendingDynamicQrCount, 1);

  // 第 3 帧：给第 3 个账号
  const frame3 = await qrCoord.publishFinding(makeDynamicFinding('ENC_FRAME_3'), qrHandlers);
  assert.strictEqual(frame3.dispatched.length, 1);
  assert.strictEqual(qrLog.length, 3);
  assert.strictEqual(qrCoord.getStats().pendingDynamicQrCount, 0);

  // 第 4 帧：队列已空，不再触发
  const frame4 = await qrCoord.publishFinding(makeDynamicFinding('ENC_FRAME_4'), qrHandlers);
  assert.strictEqual(frame4.dispatched.length, 0);
  assert.strictEqual(qrLog.length, 3);

  // 断言 3 个账号互不相同且 3 个 enc 严格一一对应无复用
  assert.deepStrictEqual(
    qrLog.map((x) => x.accountKey),
    ['acc_1', 'acc_2', 'acc_3']
  );
  assert.deepStrictEqual(
    qrLog.map((x) => x.enc),
    ['ENC_FRAME_1', 'ENC_FRAME_2', 'ENC_FRAME_3']
  );

  // 动态码单帧失败重排队验证：旧 enc 仍被消费，下帧新 enc 补签同一账号
  const qrRetryCoord = new ScoutRelayCoordinator();
  qrRetryCoord.assignScouts(threeAccountsOneCourse.slice(0, 2));
  let attemptCount = 0;
  const retrySigned = new Set<string>();
  const retryLog: Array<{ accountKey: string; enc: string; ok: boolean }> = [];
  const retryHandlers = {
    isAlreadySigned: (accountKey: string, activeId: string) =>
      retrySigned.has(`${accountKey}::${activeId}`),
    onRelaySign: async (accountKey: string, finding: ScoutFinding) => {
      attemptCount += 1;
      const ok = attemptCount !== 1; // 第 1 帧模拟过期失败
      retryLog.push({ accountKey, enc: String(finding.enc || ''), ok });
      if (ok) retrySigned.add(`${accountKey}::${finding.activeId}`);
      return ok;
    },
  };
  const makeRetryQr = (enc: string): ScoutFinding => ({
    activeId: 'ACT_QR_RETRY',
    courseId: 'C201',
    classId: 'CL1',
    kind: 'qr_dynamic',
    scoutAccountKey: 'acc_1',
    enc,
  });
  await qrRetryCoord.publishFinding(makeRetryQr('ENC_R1'), retryHandlers);
  await qrRetryCoord.publishFinding(makeRetryQr('ENC_R1'), retryHandlers); // 旧 enc 不得重放
  await qrRetryCoord.publishFinding(makeRetryQr('ENC_R2'), retryHandlers);
  await qrRetryCoord.publishFinding(makeRetryQr('ENC_R3'), retryHandlers);
  assert.strictEqual(retryLog.length, 3);
  assert.strictEqual(retrySigned.size, 2, '2 个账号应通过 3 帧（含 1 次失败重排队）全部签完');
  assert.strictEqual(qrRetryCoord.getStats().relayFailure, 1);
  assert.strictEqual(qrRetryCoord.getStats().relaySuccess, 2);

  // 4. stop() 取消所有挂起错峰定时器验证
  const stopCoord = new ScoutRelayCoordinator({ staggerMinMs: 5000, staggerMaxMs: 6000 });
  stopCoord.assignScouts(threeAccountsOneCourse);
  let calledAfterStop = false;
  const pendingPromise = stopCoord.publishFinding(
    {
      activeId: 'ACT_STOP_TEST',
      courseId: 'C201',
      classId: 'CL1',
      kind: 'general',
      scoutAccountKey: 'acc_1',
    },
    {
      isAlreadySigned: () => false,
      onRelaySign: async () => {
        calledAfterStop = true;
        return true;
      },
    }
  );
  assert.strictEqual(stopCoord.getStats().pendingTimersCount, 2);
  assert.strictEqual(stopCoord.isDispatched('acc_2', 'ACT_STOP_TEST'), true, '已派发账号 isDispatched 必须返回 true');
  assert.strictEqual(stopCoord.isDispatched('acc_3', 'ACT_STOP_TEST'), true, '已派发账号 isDispatched 必须返回 true');
  assert.strictEqual(stopCoord.isDispatched('acc_1', 'ACT_STOP_TEST'), false, '侦察哨自身未进入联动队列应返回 false');
  assert.strictEqual(stopCoord.isDispatched('acc_2', 'ACT_OTHER'), false, '未派发活动应返回 false');
  stopCoord.updateStagger(5, 10);
  stopCoord.stop();
  const stoppedRes = await pendingPromise;
  assert.strictEqual(stopCoord.getStats().pendingTimersCount, 0);
  assert.strictEqual(calledAfterStop, false);
  assert.ok(stoppedRes.results.every((r) => r.skipped === true));
}

function testStrictScheduleWhitelistAndAcademicWeeks(): void {
  // 1. 周次规格解析（"1-16", "1-16单", "2-16双", "1,3,5-8", 数组, 留空）
  assert.strictEqual(parseWeeksSpec(''), null);
  assert.strictEqual(parseWeeksSpec(undefined), null);
  const wOdd = parseWeeksSpec('1-16单');
  assert.ok(wOdd && wOdd.has(1) && wOdd.has(15) && !wOdd.has(2) && !wOdd.has(16));
  const wEven = parseWeeksSpec('2-16双');
  assert.ok(wEven && wEven.has(2) && wEven.has(16) && !wEven.has(1) && !wEven.has(15));
  const wSeg = parseWeeksSpec('1,3,5-8');
  assert.deepStrictEqual(Array.from(wSeg || []).sort((a, b) => a - b), [1, 3, 5, 6, 7, 8]);
  const wArr = parseWeeksSpec([2, 4, 6]);
  assert.deepStrictEqual(Array.from(wArr || []).sort((a, b) => a - b), [2, 4, 6]);

  // 2. 北京时间教学周计算（开学第一周周一 = 2026-03-02）
  // 2026-03-02 08:00+08:00 -> 第 1 周；2026-03-09 08:00+08:00 -> 第 2 周；2026-03-16 08:00+08:00 -> 第 3 周
  assert.strictEqual(getBeijingAcademicWeek(new Date('2026-03-02T00:00:00Z'), '2026-03-02'), 1);
  assert.strictEqual(getBeijingAcademicWeek(new Date('2026-03-08T15:59:00Z'), '2026-03-02'), 1); // 北京时间周日 23:59
  assert.strictEqual(getBeijingAcademicWeek(new Date('2026-03-08T16:01:00Z'), '2026-03-02'), 2); // 北京时间周一 00:01 -> 第 2 周
  assert.strictEqual(isWeekInSpec('1-16单', 1), true);
  assert.strictEqual(isWeekInSpec('1-16单', 2), false);
  assert.strictEqual(isWeekInSpec('2-16双', 2), true);
  assert.strictEqual(isWeekInSpec('2-16双', 1), false);
  assert.strictEqual(isWeekInSpec('1-16单', null), true, '未设开学日期时默认每周生效');

  // 3. 严格仅按课表扫课 + 课程白名单 + 单双周跳过
  const courses: CourseType[] = [
    { courseId: 'C_ODD', classId: 'CL1', courseName: '单周实验课' },
    { courseId: 'C_EVEN', classId: 'CL2', courseName: '双周工程课' },
    { courseId: 'C_OTHER1', classId: 'CL3', courseName: '结课水课A' },
    { courseId: 'C_OTHER2', classId: 'CL4', courseName: '结课水课B' },
  ];

  const windows: CourseTimeWindow[] = [
    {
      courseId: 'C_ODD',
      courseName: '单周实验课',
      weekday: 1,
      startMinute: 8 * 60,
      endMinute: 9 * 60 + 40,
      weeks: '1-16单',
      source: 'manual',
    },
    {
      courseId: 'C_EVEN',
      courseName: '双周工程课',
      weekday: 1,
      startMinute: 8 * 60,
      endMinute: 9 * 60 + 40,
      weeks: '2-16双',
      source: 'manual',
    },
  ];

  const strictScheduler = new AdaptiveScheduler({
    windows,
    strictScheduleMode: true,
    termStartDate: '2026-03-02',
    courseWhitelist: ['C_ODD', 'C_EVEN', 'C_OTHER1'],
  });

  // 不在任何上课时间窗（周一 11:30）：严格静默 0 请求待机
  const idlePlan = strictScheduler.planNextTick(courses, new Date(2026, 2, 2, 11, 30, 0));
  assert.strictEqual(idlePlan.strictIdle, true);
  assert.strictEqual(idlePlan.mode, 'SLEEP');
  assert.strictEqual(idlePlan.coursesToPoll.length, 0, '严格模式非课表时间必须 0 请求待机');
  assert.deepStrictEqual(idlePlan.skippedByWhitelist, ['C_OTHER2']);

  // 第 1 周周一 08:10（单周）：仅精准扫 C_ODD，绝不把 C_EVEN 和 C_OTHER1 拉来陪跑（即使过 5 分钟也不陪跑）
  const week1Time = new Date(2026, 2, 2, 8, 10, 0);
  const planWeek1 = strictScheduler.planNextTick(courses, week1Time);
  assert.strictEqual(planWeek1.strictIdle, false);
  assert.strictEqual(planWeek1.mode, 'HOT_WINDOW');
  assert.deepStrictEqual(
    planWeek1.coursesToPoll.map((c) => c.courseId),
    ['C_ODD'],
    '第 1 周（单周）应只精准扫 C_ODD'
  );
  const planWeek1Later = strictScheduler.planNextTick(courses, new Date(week1Time.getTime() + 180_000));
  assert.deepStrictEqual(
    planWeek1Later.coursesToPoll.map((c) => c.courseId),
    ['C_ODD'],
    '严格模式下即使超过 nonHotCheckIntervalMs 也绝不拉其余课程陪跑'
  );

  // 第 2 周周一 08:10（双周）：仅精准扫 C_EVEN，自动跳过单周课 C_ODD
  const week2Time = new Date(2026, 2, 9, 8, 10, 0);
  const planWeek2 = strictScheduler.planNextTick(courses, week2Time);
  assert.strictEqual(planWeek2.mode, 'HOT_WINDOW');
  assert.deepStrictEqual(
    planWeek2.coursesToPoll.map((c) => c.courseId),
    ['C_EVEN'],
    '第 2 周（双周）应只精准扫 C_EVEN'
  );

  // 4. 配置校验与 PWA 界面控件检查
  assert.deepStrictEqual(
    validateConfigPatch({
      strictScheduleMode: true,
      termStartDate: '2026-03-02',
      courseWhitelist: ['C_ODD'],
      scheduleWindows: [{ days: [1, 3], start: '08:00', end: '09:40', courseId: 'C_ODD', weeks: '1-16单' }],
    }),
    []
  );
  assert.ok(validateConfigPatch({ termStartDate: '2026/03/02' }).length > 0);
  const html = renderDashboardHtml({ nonce: 'TEST_NONCE', version: 'v6.1.0' });
  assert.ok(html.includes('cfg-strict-schedule'), 'PWA 应包含严格仅按课表扫课开关');
  assert.ok(html.includes('cfg-term-start-date'), 'PWA 应包含开学第一周周一日期选择器');
  assert.ok(html.includes('new-win-course-select'), 'PWA 应包含真实课程下拉选择框');
  assert.ok(html.includes('new-win-weeks'), 'PWA 应包含生效周次输入框');
  assert.ok(html.includes('btn-export-schedule-json') && html.includes('btn-apply-schedule-json'), 'PWA 应包含一键导入/导出课表 JSON 按钮');
  assert.ok(html.includes('whitelist-grid'), 'PWA 应包含本学期课程白名单区域');
  assert.ok(html.includes('schedule-reminder-banner'), 'PWA 应包含课表催更提醒横幅');
  assert.ok(html.includes('btn-reminder-import') && html.includes('btn-reminder-snooze'), 'PWA 应包含一键去导入与 7 天免打扰按钮');
}

function testScheduleReminderManager(): void {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-reminder-'));
  const stateFile = path.join(tmpDir, 'schedule-reminder-state.json');
  try {
    const mgr = new ScheduleReminderManager({ filePath: stateFile });
    const baseNow = new Date('2026-03-09T02:00:00Z'); // 北京时间 2026-03-09 10:00 (第 2 周)

    // 1. 严格模式且时间窗为空 -> STRICT_EMPTY
    const r1 = mgr.evaluate({
      strictScheduleMode: true,
      courses: [{ courseId: 'C1', courseName: '高数' }],
      windows: [],
      now: baseNow,
    });
    assert.strictEqual(r1.active, true);
    assert.strictEqual(r1.shouldNotify, true);
    assert.strictEqual(r1.reason, 'STRICT_EMPTY');

    // 标记已通知 -> 72h 内不重复推送（即使重载实例也持久化生效）
    mgr.markNotified(r1.reason!, r1.fingerprint, baseNow.getTime());
    const reloaded = new ScheduleReminderManager({ filePath: stateFile });
    const r1Again = reloaded.evaluate({
      strictScheduleMode: true,
      courses: [{ courseId: 'C1', courseName: '高数' }],
      windows: [],
      now: new Date(baseNow.getTime() + 12 * 3600 * 1000),
    });
    assert.strictEqual(r1Again.active, true, '72h 内横幅仍应展示');
    assert.strictEqual(r1Again.shouldNotify, false, '72h 内不应重复发送 Bark/邮件推送');

    // 超过 72h 后允许再次推送
    const r1After72h = reloaded.evaluate({
      strictScheduleMode: true,
      courses: [{ courseId: 'C1', courseName: '高数' }],
      windows: [],
      now: new Date(baseNow.getTime() + 73 * 3600 * 1000),
    });
    assert.strictEqual(r1After72h.shouldNotify, true, '超过 72h 后应允许再次推送');

    // 2. 所有课表周次全部过期 -> ALL_EXPIRED（开学 2026-03-02，当前 2026-07-06 已第 19 周 > 最大 16 周）
    const r2 = reloaded.evaluate({
      strictScheduleMode: false,
      termStartDate: '2026-03-02',
      courses: [{ courseId: 'C1', courseName: '高数' }],
      windows: [
        {
          courseId: 'C1',
          courseName: '高数',
          weekday: 1,
          startMinute: 480,
          endMinute: 580,
          weeks: '1-16',
          source: 'manual',
        },
      ],
      now: new Date('2026-07-06T02:00:00Z'),
    });
    assert.strictEqual(r2.active, true);
    assert.strictEqual(r2.reason, 'ALL_EXPIRED');

    // 3. 白名单/拉取课程中存在尚未配置时间窗的新增课程 -> NEW_UNSCHEDULED_COURSES
    const r3 = reloaded.evaluate({
      strictScheduleMode: false,
      termStartDate: '2026-03-02',
      courseWhitelist: ['C1', 'C2'],
      courses: [
        { courseId: 'C1', courseName: '高数' },
        { courseId: 'C2', courseName: '工程流体力学' },
      ],
      windows: [
        {
          courseId: 'C1',
          courseName: '高数',
          weekday: 1,
          startMinute: 480,
          endMinute: 580,
          weeks: '1-16',
          source: 'manual',
        },
      ],
      now: baseNow,
    });
    assert.strictEqual(r3.active, true);
    assert.strictEqual(r3.reason, 'NEW_UNSCHEDULED_COURSES');
    assert.strictEqual(r3.unscheduledCourses.length, 1);
    assert.strictEqual(r3.unscheduledCourses[0].courseId, 'C2');

    // 4. 7 天内不再提醒（snooze）持久化生效
    reloaded.snooze(7, baseNow.getTime());
    const reloaded2 = new ScheduleReminderManager({ filePath: stateFile });
    const rSnoozed = reloaded2.evaluate({
      strictScheduleMode: true,
      courses: [{ courseId: 'C1', courseName: '高数' }],
      windows: [],
      now: new Date(baseNow.getTime() + 3 * 24 * 3600 * 1000),
    });
    assert.strictEqual(rSnoozed.active, false, '7 天免打扰期内横幅与推送均应静默');
    assert.strictEqual(rSnoozed.shouldNotify, false);
    assert.ok(rSnoozed.snoozedUntilMs && rSnoozed.snoozedUntilMs > baseNow.getTime());
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  console.log(blue('=== Stage 3 自动化验证：课表自适应调度 + 多账号侦察哨错峰联动 ==='));
  try {
    await runCase('1. 课表 API 安全解析 + ScheduleStore 自学习热窗合并落盘与重载', testScheduleApiAndStore);
    await runCase('2. AdaptiveScheduler 三档切换 + 泊松抖动 + 单课指数限流退避', testAdaptiveScheduler);
    await runCase('3. ScoutRelayCoordinator 编组减载 + 受控并发错峰联动 + 动态码单帧单号', testScoutRelayCoordinator);
    await runCase('4. 严格按课表精准扫课 + 课程白名单 + 单双周/分段周次 + PWA 校验', testStrictScheduleWhitelistAndAcademicWeeks);
    await runCase('5. 课表缺失/过期主动催更提醒 + 72h 持久化防刷屏 + 7 天免打扰', testScheduleReminderManager);
    console.log(green('\nALL STAGE 3 TESTS PASSED!'));
  } finally {
    destroyHttpAgents();
  }
}

main().catch((err) => {
  console.error(red('Stage 3 tests failed:'), err);
  process.exit(1);
});
