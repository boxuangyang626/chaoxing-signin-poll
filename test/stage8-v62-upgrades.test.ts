import assert from 'assert';
import fs from 'fs';
import http, { IncomingMessage, ServerResponse } from 'http';
import { blue, green, red } from 'kolorist';
import os from 'os';
import path from 'path';
import { PostSignVerifier } from '../src/core/postVerifier';
import { ProtocolDriftSentinel } from '../src/core/protocolSentinel';
import { AdaptiveScheduler } from '../src/core/scheduler';
import { SignedStoreManager } from '../src/core/stateStore';
import { createRuntimeDashboardProvider } from '../src/dashboard/provider';
import { LocalDashboardServer, sanitizeDashboardTab } from '../src/dashboard/server';
import { renderDashboardHtml } from '../src/dashboard/ui';
import { resolveClientIp, SignHelperServer } from '../src/helper/gateway';
import { NotifierHub } from '../src/notify/hub';
import {
  ACTIVELIST,
  BACKCLAZZDATA,
  COURSELIST,
  PPTACTIVEINFO,
  PPTSIGN,
  PRESIGN,
  SIGN_DETAIL,
} from '../src/protocol/api';
import { getCourseActivities } from '../src/protocol/actions/activity';
import {
  formatWeeksCompact,
  parseCourseSchedulePayload,
  parseIcsSchedule,
  ScheduleStore,
} from '../src/protocol/actions/schedule';
import { getCourses, parseBackClazzDataPayload } from '../src/protocol/actions/user';
import { destroyHttpAgents } from '../src/protocol/request';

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

async function runCase(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`${green('PASS')} ${name}`);
  } catch (err) {
    console.error(`${red('FAIL')} ${name}`);
    throw err;
  }
}

function testA1EmbeddedHelperAndProxyIp(): void {
  const helper = new SignHelperServer(0, {
    publicBaseUrl: 'https://cloud.instabox.tech',
    useTunnelManager: false,
  });
  assert.strictEqual(helper.isStarted(), false);
  helper.enableEmbeddedMode();
  assert.strictEqual(helper.isStarted(), true, '云端内嵌模式必须标记 started=true');
  assert.strictEqual(helper.isEmbeddedMode(), true, '云端内嵌模式必须标记 embeddedMode=true');

  const task = helper.createTask({
    kind: 'qr',
    activeId: 'EMBED_ACT_1',
    title: '云端单端口扫码任务',
    signType: '二维码签到',
    onSignQR: async () => ({ ok: true, message: 'ok' }),
  });
  assert.ok(task.url.startsWith('https://cloud.instabox.tech/help?token='), '应生成公网单端口代签链接');
  assert.strictEqual(helper.getActiveTasksSnapshot().length, 1);

  helper.stop();
  assert.strictEqual(helper.isStarted(), false, 'stop() 后必须复位 started');
  assert.strictEqual(helper.isEmbeddedMode(), false, 'stop() 后必须复位 embeddedMode');

  // 验证私网反代下能穿透取到最右公网客户端 IP
  assert.strictEqual(
    resolveClientIp('10.244.0.15', '198.51.100.7, 172.18.0.2'),
    '198.51.100.7',
    '私网反代应优先提取最右非私网客户端 IP'
  );
  assert.strictEqual(
    resolveClientIp('::ffff:192.168.1.2', '203.0.113.99'),
    '203.0.113.99'
  );
  assert.strictEqual(
    resolveClientIp('203.0.113.50', '1.2.3.4'),
    '203.0.113.50',
    '公网直连不得信任客户端伪造 XFF'
  );
}

function testA2WeeksPersistenceInScheduleStore(): void {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-v62-weeks-'));
  const filePath = path.join(tmpDir, 'schedule-hints.json');
  try {
    const store = new ScheduleStore(filePath);
    store.setManualWindows([
      {
        courseId: 'C_SAME_SLOT',
        courseName: '单周实验课',
        weekday: 1,
        startMinute: 480,
        endMinute: 580,
        weeks: '1-16单',
      },
      {
        courseId: 'C_SAME_SLOT',
        courseName: '双周实验课',
        weekday: 1,
        startMinute: 480,
        endMinute: 580,
        weeks: '2-16双',
      },
    ]);

    const reloaded = new ScheduleStore(filePath);
    const wins = reloaded.getWindows('C_SAME_SLOT');
    assert.strictEqual(wins.length, 2, '同时段单双周时间窗落盘重载后必须全部保留，不得互相覆盖');
    const weeksList = wins.map((w) => w.weeks).sort();
    assert.deepStrictEqual(weeksList, ['1-16单', '2-16双']);

    // parseCourseSchedulePayload 同步保留 API weeks 字段
    const parsedApi = parseCourseSchedulePayload({
      lessonArray: [
        {
          courseId: 'API_W1',
          courseName: '水力学',
          dayOfWeek: 3,
          startTime: '10:00',
          endTime: '11:40',
          weeks: '1-12单',
        },
      ],
    });
    assert.strictEqual(parsedApi.length, 1);
    assert.strictEqual(parsedApi[0].weeks, '1-12单');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function testA3AndB3StrictSnapshotAndNextWindow(): void {
  const scheduler = new AdaptiveScheduler({
    strictScheduleMode: true,
    termStartDate: '2026-03-02',
    hotLeadMinutes: 10,
    windows: [
      {
        courseId: 'C_HYD',
        courseName: '水力学',
        weekday: 1,
        startMinute: 8 * 60,
        endMinute: 9 * 60 + 40,
        weeks: '1-16单',
        source: 'manual',
      },
      {
        courseId: 'C_THERM',
        courseName: '工程热力学',
        weekday: 1,
        startMinute: 8 * 60,
        endMinute: 9 * 60 + 40,
        weeks: '2-16双',
        source: 'manual',
      },
    ],
  });

  // 第 1 周周一 11:00（北京时间），白天无课且开启严格模式 -> getStatusSnapshot 必须报 SLEEP + strictIdle=true
  const mon11 = new Date('2026-03-02T03:00:00Z');
  const snap = scheduler.getStatusSnapshot(mon11);
  assert.strictEqual(snap.mode, 'SLEEP', '严格课表白天待机时 snapshot.mode 必须为 SLEEP');
  assert.strictEqual(snap.strictIdle, true, '严格课表待机时 strictIdle 必须为 true');

  // 下一节课应跳过本周已过的 08:00，精准指向第 2 周周一（双周）的《工程热力学》08:00（07:50 开扫）
  assert.ok(snap.nextWindow, '应计算出下一节课预告');
  assert.strictEqual(snap.nextWindow!.courseId, 'C_THERM');
  assert.strictEqual(snap.nextWindow!.courseName, '工程热力学');
  assert.strictEqual(snap.nextWindow!.startHHMM, '08:00');
  assert.strictEqual(snap.nextWindow!.wakeHHMM, '07:50');
  assert.strictEqual(snap.nextWindow!.academicWeek, 2);
}

function testB2BackClazzDataParser(): void {
  const samplePayload = JSON.stringify({
    result: 1,
    channelList: [
      {
        cataName: '课程',
        content: {
          id: 9001,
          state: 0,
          roletype: 3,
          course: {
            data: [{ id: 1001, name: '水力学', teacherfactor: '王教授' }],
          },
        },
      },
      {
        cataName: '课程',
        content: {
          id: 9002,
          state: 1, // 已结课，默认应自动过滤
          roletype: 3,
          course: {
            data: [{ id: 1002, name: '上学期思修', teacherfactor: '李老师' }],
          },
        },
      },
      {
        cataName: '课程',
        content: {
          id: 9003,
          state: 0,
          roletype: 1, // 教师身份课程，应跳过
          course: {
            data: [{ id: 1003, name: '我教的测试课' }],
          },
        },
      },
      {
        cataName: '文件夹',
        content: { id: 9999 }, // 无 course 字段，应跳过
      },
      {
        // 旧版扁平 course 结构兼容
        cataName: '课程',
        content: {
          id: 9004,
          state: 0,
          course: { id: 1004, name: '流体机械', clazzid: 9004 },
          teacher: { name: '赵老师' },
        },
      },
    ],
  });

  const parsed = parseBackClazzDataPayload(samplePayload);
  assert.ok(parsed && !parsed.authFailed);
  assert.strictEqual(parsed.totalRaw, 3, '应解析出 3 门学生课程（排除文件夹和教师课）');
  assert.strictEqual(parsed.filteredEnded, 1, '应自动过滤 1 门已结课');
  assert.deepStrictEqual(
    parsed.courses.map((c) => c.courseId),
    ['1001', '1004']
  );
  assert.strictEqual(parsed.courses[0].courseName, '水力学');
  assert.strictEqual(parsed.courses[0].teacherName, '王教授');

  // 全部已结课兜底：不返回空数组误杀
  const allEndedPayload = JSON.stringify({
    result: 1,
    channelList: [
      {
        content: {
          id: 9100,
          state: 1,
          roletype: 3,
          course: { data: [{ id: 2001, name: '刚结课专业课' }] },
        },
      },
    ],
  });
  const parsedAllEnded = parseBackClazzDataPayload(allEndedPayload);
  assert.ok(parsedAllEnded && parsedAllEnded.courses.length === 1, '全员已结课时应兜底保留避免误杀');

  // result === 0 -> authFailed
  const authExpired = parseBackClazzDataPayload(JSON.stringify({ result: 0, msg: 'not login' }));
  assert.strictEqual(authExpired?.authFailed, true);
}

function testB3IcsParserAndWeeksCompact(): void {
  assert.strictEqual(formatWeeksCompact([1, 2, 3, 4, 5]), '1-5');
  assert.strictEqual(formatWeeksCompact([1, 3, 5, 7, 9]), '1-9单');
  assert.strictEqual(formatWeeksCompact([2, 4, 6, 8]), '2-8双');
  assert.strictEqual(formatWeeksCompact([1, 3, 5, 6, 7, 8]), '1,3,5-8');

  const sampleIcs = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//WakeUpSchedule//CN',
    // 1. 每周一三 08:00-09:40，连续 4 周，含行折叠与 @教室噪声
    'BEGIN:VEVENT',
    'SUMMARY:高等数学(上) @',
    ' 一号教学楼302',
    'DTSTART;TZID=Asia/Shanghai:20260302T080000',
    'DTEND;TZID=Asia/Shanghai:20260302T094000',
    'RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,WE;COUNT=8',
    'END:VEVENT',
    // 2. 双周周二 14:00-15:40（使用 UTC Z 时间：06:00Z = 北京 14:00），INTERVAL=2，第 2/4/6/8 周
    'BEGIN:VEVENT',
    'SUMMARY:工程流体力学实验 @ 实验楼B',
    'DTSTART:20260310T060000Z',
    'DTEND:20260310T074000Z',
    'RRULE:FREQ=WEEKLY;INTERVAL=2;COUNT=4',
    'END:VEVENT',
    // 3. 全天节假日事件（应被自动跳过）
    'BEGIN:VEVENT',
    'SUMMARY:清明节放假',
    'DTSTART;VALUE=DATE:20260405',
    'DTEND;VALUE=DATE:20260406',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  const res = parseIcsSchedule(sampleIcs, {
    availableCourses: [
      { courseId: 'CX_MATH', courseName: '高等数学' },
      { courseId: 'CX_FLUID', courseName: '工程流体力学实验' },
    ],
  });

  assert.strictEqual(res.inferredTermStartDate, '2026-03-02', '应自动推断开学第一周周一为 2026-03-02');
  assert.strictEqual(res.windows.length, 2, '应合并为 2 条标准课表时间窗（跳过全天节假日）');
  assert.strictEqual(res.matchedCourseCount, 2, '2 门课均应自动模糊匹配到真实 courseId');

  const mathWin = res.windows.find((w) => w.courseId === 'CX_MATH');
  const fluidWin = res.windows.find((w) => w.courseId === 'CX_FLUID');
  assert.ok(mathWin, '应解析出高等数学');
  assert.deepStrictEqual(mathWin.days, [1, 3]);
  assert.strictEqual(mathWin.start, '08:00');
  assert.strictEqual(mathWin.end, '09:40');
  assert.strictEqual(mathWin.weeks, '1-4');

  assert.ok(fluidWin, '应解析出双周工程流体力学实验');
  assert.deepStrictEqual(fluidWin.days, [2]);
  assert.strictEqual(fluidWin.start, '14:00', 'UTC 06:00Z 应精准转为北京时间 14:00');
  assert.strictEqual(fluidWin.end, '15:40');
  assert.strictEqual(fluidWin.weeks, '2-8双');
}

async function testA4A5A6B1B2HttpIntegration(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-v62-http-'));
  const origEnvDataDir = process.env.CHAOXING_DATA_DIR;
  process.env.CHAOXING_DATA_DIR = tmpDir;

  const origUrls = {
    ACTIVELIST: ACTIVELIST.URL,
    BACKCLAZZDATA: BACKCLAZZDATA.URL,
    COURSELIST: COURSELIST.URL,
    PPTACTIVEINFO: PPTACTIVEINFO.URL,
    PRESIGN: PRESIGN.URL,
    PPTSIGN: PPTSIGN.URL,
    SIGN_DETAIL: SIGN_DETAIL.URL,
  };

  let backClazzFail = false;
  let activeResponseKind: '403' | 'waf_html' | 'login_html' | '302' = '403';
  const recordedCalls = {
    pptInfo: 0,
    preSign: 0,
    signBody: '',
  };

  const mockCx = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');

      if (u.pathname === '/mock/activelist') {
        if (activeResponseKind === '403') {
          res.writeHead(403, { 'Content-Type': 'text/plain' });
          res.end('WAF Blocked');
          return;
        }
        if (activeResponseKind === 'waf_html') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<!doctype html><html><body>Access frequency too high</body></html>');
          return;
        }
        if (activeResponseKind === 'login_html') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<html><body><form action="https://passport2.chaoxing.com/fanyalogin">请登录</form></body></html>');
          return;
        }
        res.writeHead(302, { Location: 'https://passport2.chaoxing.com/login' });
        res.end();
        return;
      }

      if (u.pathname === '/mock/backclazzdata') {
        if (backClazzFail) {
          res.writeHead(502, { 'Content-Type': 'text/plain' });
          res.end('Bad Gateway');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            result: 1,
            channelList: [
              {
                content: {
                  id: 5001,
                  state: 0,
                  roletype: 3,
                  course: { data: [{ id: 8001, name: '水电站建筑物', teacherfactor: '刘教授' }] },
                },
              },
              {
                content: {
                  id: 5002,
                  state: 1,
                  roletype: 3,
                  course: { data: [{ id: 8002, name: '已结课旧课' }] },
                },
              },
            ],
          })
        );
        return;
      }

      if (u.pathname === '/mock/courselist') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<div id="course_8888_9999"><span class="course-name" title="HTML兜底课程">HTML兜底课程</span></div>');
        return;
      }

      if (u.pathname === '/mock/pptinfo') {
        recordedCalls.pptInfo += 1;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            data: {
              otherId: 2,
              name: '水电站课堂二维码',
              courseId: '8001',
              classId: '5001',
              ifopenAddress: 1,
              locationLatitude: '34.782000',
              locationLongitude: '113.782000',
              locationText: '老师下发教室中心点',
              openCheckFaceFlag: 0,
            },
          })
        );
        return;
      }

      if (u.pathname === '/mock/presign') {
        recordedCalls.preSign += 1;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><body>READY</body></html>');
        return;
      }

      if (u.pathname === '/mock/signdetail') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ isOver: 0, signCode: u.searchParams.get('msg') || 'XYZ' }));
        return;
      }

      if (u.pathname === '/mock/sign') {
        recordedCalls.signBody = bodyStr;
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('success');
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });
  });

  await new Promise<void>((resolve) => mockCx.listen(0, '127.0.0.1', () => resolve()));
  const cxPort = (mockCx.address() as any).port;
  const cxBase = `http://127.0.0.1:${cxPort}`;

  ACTIVELIST.URL = `${cxBase}/mock/activelist`;
  BACKCLAZZDATA.URL = `${cxBase}/mock/backclazzdata`;
  COURSELIST.URL = `${cxBase}/mock/courselist`;
  PPTACTIVEINFO.URL = `${cxBase}/mock/pptinfo`;
  PRESIGN.URL = `${cxBase}/mock/presign`;
  PPTSIGN.URL = `${cxBase}/mock/sign`;
  SIGN_DETAIL.URL = `${cxBase}/mock/signdetail`;

  let dashServer: LocalDashboardServer | null = null;
  const postVerifier = new PostSignVerifier({ delayMinMs: 60000, delayMaxMs: 60000 });
  const helperServer = new SignHelperServer(0, { useTunnelManager: false });

  try {
    const cookies: BasicCookie = { _uid: 'U_V62', _d: 'D', uf: 'U', vc3: 'V' };

    // A4a: 403 / 无登录标记 WAF HTML -> rate_limited；302 / 含登录标记 HTML -> auth_failed
    activeResponseKind = '403';
    assert.strictEqual(
      (await getCourseActivities({ ...cookies, course: { courseId: '8001', classId: '5001' } })).status,
      'rate_limited',
      'HTTP 403 应按 WAF 限流退避而非误报凭证过期'
    );
    activeResponseKind = 'waf_html';
    assert.strictEqual(
      (await getCourseActivities({ ...cookies, course: { courseId: '8001', classId: '5001' } })).status,
      'rate_limited',
      '无登录特征的 WAF HTML 应按限流退避'
    );
    activeResponseKind = 'login_html';
    assert.strictEqual(
      (await getCourseActivities({ ...cookies, course: { courseId: '8001', classId: '5001' } })).status,
      'auth_failed',
      '明确包含登录页特征的 HTML 必须判定 auth_failed'
    );
    activeResponseKind = '302';
    assert.strictEqual(
      (await getCourseActivities({ ...cookies, course: { courseId: '8001', classId: '5001' } })).status,
      'auth_failed'
    );

    // B2: getCourses 优先走 BACKCLAZZDATA 并自动过滤已结课，失败回退 HTML COURSELIST
    backClazzFail = false;
    const jsonCourses = await getCourses('U_V62', 'D', 'V');
    assert.ok(Array.isArray(jsonCourses) && jsonCourses.length === 1);
    assert.strictEqual(jsonCourses[0].courseId, '8001');
    assert.strictEqual(jsonCourses[0].courseName, '水电站建筑物');

    backClazzFail = true;
    const fallbackCourses = await getCourses('U_V62', 'D', 'V');
    assert.ok(Array.isArray(fallbackCourses) && fallbackCourses.length === 1);
    assert.strictEqual(fallbackCourses[0].courseId, '8888');
    assert.strictEqual(fallbackCourses[0].courseName, 'HTML兜底课程');

    // A5 + A6 + B1 + B3c Dashboard Server + Provider 端到端测试
    const signedFile = path.join(tmpDir, 'signed.json');
    const signedManager = new SignedStoreManager({
      readPath: () => signedFile,
      writePath: () => signedFile,
    });
    const scheduleStore = new ScheduleStore(path.join(tmpDir, 'schedule.json'));
    const scheduler = new AdaptiveScheduler({ scheduleStore, strictScheduleMode: true });
    const sentinel = new ProtocolDriftSentinel();
    const emittedRecords: any[] = [];
    const loginCalls: Array<{ phone: string; password: string }> = [];

    const provider = createRuntimeDashboardProvider({
      version: 'v6.2.0',
      startedAt: Date.now() - 5000,
      getPrimaryPhone: () => '13800138000',
      isRunning: () => true,
      getAccounts: () => [
        {
          accountKey: 'U_V62',
          phone: '13800138000',
          realname: '测试同学',
          enabled: true,
          online: true,
          coursesCount: 1,
        },
      ],
      getPrimaryConfig: () => ({
        monitor: { delay: 0, presetAddress: [] },
        mailing: { enabled: false, host: '', ssl: true, port: 465, user: '', pass: '', to: '' },
        schedule: { enabled: true, strictScheduleMode: true },
      }),
      onConfigUpdated: () => undefined,
      signedManager,
      helperServer,
      notifierHub: () => NotifierHub.fromConfigs({}),
      scheduler,
      scheduleStore,
      postVerifier,
      protocolSentinel: sentinel,
      getRecentSignRecords: () => emittedRecords,
      onSignRecord: (rec) => emittedRecords.unshift(rec),
      getManagedAccounts: () => [
        {
          accountKey: 'U_V62',
          phone: '13800138000',
          realname: '测试同学',
          params: {
            ...cookies,
            fid: '123',
            pid: '-1',
            refer: '',
            _blank: '1',
            t: true,
            lv: '0',
          },
          courses: [{ courseId: '8001', classId: '5001', courseName: '水电站建筑物' }],
          config: {
            monitor: { delay: 0, presetAddress: [] },
            mailing: { enabled: false, host: '', ssl: true, port: 465, user: '', pass: '', to: '' },
          },
          online: true,
        },
      ],
      onAccountLogin: async (req) => {
        loginCalls.push({ phone: req.phone, password: req.password });
        return { ok: true, message: '模拟登录成功', coursesCount: 3 };
      },
    });

    // A6: 手动二维码补签应执行 getPPTActiveInfo + preSign + 活动中心点坐标 + 写时间线 + 签后核验
    const qrManualRes = await provider.executeManualSign!({
      mode: 'qr',
      qrText: 'SIGNIN:aid=998877&source=15&Code=XYZ&enc=TEST_ENC_62',
    });
    assert.strictEqual(qrManualRes.ok, true, `手动二维码补签应成功: ${qrManualRes.message}`);
    assert.strictEqual(recordedCalls.pptInfo, 1, '手动二维码补签必须先调 getPPTActiveInfo');
    assert.strictEqual(recordedCalls.preSign, 1, '手动二维码补签必须先调 preSign');
    assert.ok(
      decodeURIComponent(recordedCalls.signBody).includes('老师下发教室中心点'),
      '手动二维码补签应优先携带老师活动中心点地址'
    );
    assert.strictEqual(emittedRecords.length, 1, '手动补签结果必须写入签到记录时间线');
    assert.strictEqual(emittedRecords[0].activeId, '998877');

    // A5 + B1 + B3 HTTP 路由测试
    const bootToken = 'v62_test_boot_token_abcdef';
    dashServer = new LocalDashboardServer({
      host: '127.0.0.1',
      port: 0,
      bootToken,
      provider,
    });
    const started = await dashServer.start();
    const dashBase = `http://127.0.0.1:${started.port}`;

    assert.strictEqual(sanitizeDashboardTab('schedule'), 'schedule');
    assert.strictEqual(sanitizeDashboardTab('javascript:alert(1)'), null);

    // 未登录访问 /?tab=schedule 应在 401 表单保留 hidden tab 字段
    const unauthTabRes = await httpReq(`${dashBase}/?tab=schedule`);
    assert.strictEqual(unauthTabRes.statusCode, 401);
    assert.ok(
      unauthTabRes.body.includes('name="tab" value="schedule"'),
      '401 登录表单必须保留目标 tab 隐藏字段'
    );

    // 携带有效 token 与合法 tab 访问应 302 保留 /?tab=schedule
    const authTabRes = await httpReq(`${dashBase}/?token=${bootToken}&tab=schedule`);
    assert.strictEqual(authTabRes.statusCode, 302);
    assert.strictEqual(authTabRes.headers.location, '/?tab=schedule');

    // 非法 tab 回落 /
    const badTabRes = await httpReq(`${dashBase}/?token=${bootToken}&tab=../../etc`);
    assert.strictEqual(badTabRes.statusCode, 302);
    assert.strictEqual(badTabRes.headers.location, '/');

    // POST /api/account/login 未鉴权 401，鉴权后 200
    const loginUnauth = await httpReq(`${dashBase}/api/account/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '13800138000', password: 'demo' }),
    });
    assert.strictEqual(loginUnauth.statusCode, 401);

    const loginOk = await httpReq(`${dashBase}/api/account/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Dashboard-Token': bootToken,
      },
      body: JSON.stringify({ phone: '13800138000', password: 'demo_password' }),
    });
    assert.strictEqual(loginOk.statusCode, 200);
    assert.strictEqual(JSON.parse(loginOk.body).ok, true);
    assert.strictEqual(loginCalls.length, 1);

    // POST /api/schedule/import-ics 端到端验证
    const icsRes = await httpReq(`${dashBase}/api/schedule/import-ics`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Dashboard-Token': bootToken,
      },
      body: JSON.stringify({
        icsContent: [
          'BEGIN:VCALENDAR',
          'BEGIN:VEVENT',
          'SUMMARY:水电站建筑物 @ 教二201',
          'DTSTART;TZID=Asia/Shanghai:20260302T100000',
          'DTEND;TZID=Asia/Shanghai:20260302T114000',
          'RRULE:FREQ=WEEKLY;COUNT=12',
          'END:VEVENT',
          'END:VCALENDAR',
        ].join('\n'),
      }),
    });
    assert.strictEqual(icsRes.statusCode, 200);
    const icsJson = JSON.parse(icsRes.body);
    assert.strictEqual(icsJson.ok, true);
    assert.strictEqual(icsJson.windows.length, 1);
    assert.strictEqual(icsJson.windows[0].courseId, '8001', '应自动匹配到在线账号的真实 courseId');
    assert.strictEqual(icsJson.windows[0].weeks, '1-12');
    assert.strictEqual(icsJson.inferredTermStartDate, '2026-03-02');

    // A7 + UI 控件断言
    const dashHtml = renderDashboardHtml({ nonce: 'N_V62', version: 'v6.2.0' });
    assert.ok(dashHtml.includes('visibilitychange'), 'PWA 必须监听 visibilitychange 在切后台时断开 SSE');
    assert.ok(dashHtml.includes('disconnectSse'), 'PWA 必须实现后台主动断开 SSE');
    assert.ok(dashHtml.includes('btn-cx-account-login'), 'PWA 必须包含超星账号登录刷新卡片');
    assert.ok(dashHtml.includes('schedule-ics-file'), 'PWA 必须包含 .ics 课表导入控件');
    assert.ok(dashHtml.includes('formatNextWindowLine'), 'PWA 首页必须展示下节课开扫预告');

    // A7: instabox-start.sh 必须是纯 LF 且包含日志轮转逻辑
    const scriptPath = path.resolve(__dirname, '../../scripts/instabox-start.sh');
    if (fs.existsSync(scriptPath)) {
      const shBuf = fs.readFileSync(scriptPath);
      assert.ok(!shBuf.includes(0x0d), 'scripts/instabox-start.sh 必须保持纯 LF 换行，禁止出现 CR');
      assert.ok(shBuf.toString('utf8').includes('rotate_log_if_needed'), 'instabox-start.sh 必须包含日志轮转');
    }
  } finally {
    postVerifier.stop();
    helperServer.stop();
    if (dashServer) await dashServer.stop();
    await new Promise<void>((resolve) => mockCx.close(() => resolve()));
    ACTIVELIST.URL = origUrls.ACTIVELIST;
    BACKCLAZZDATA.URL = origUrls.BACKCLAZZDATA;
    COURSELIST.URL = origUrls.COURSELIST;
    PPTACTIVEINFO.URL = origUrls.PPTACTIVEINFO;
    PRESIGN.URL = origUrls.PRESIGN;
    PPTSIGN.URL = origUrls.PPTSIGN;
    SIGN_DETAIL.URL = origUrls.SIGN_DETAIL;
    if (origEnvDataDir === undefined) delete process.env.CHAOXING_DATA_DIR;
    else process.env.CHAOXING_DATA_DIR = origEnvDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  console.log(blue('=== Stage 8 自动化验证：v6.2.0 Phase A (7项缺陷修复) + Phase B (4项核心进化) ==='));
  try {
    await runCase('1. [A1] 云端单端口内嵌代签模式 (enableEmbeddedMode) + 私网反代真实 IP 解析', testA1EmbeddedHelperAndProxyIp);
    await runCase('2. [A2] ScheduleStore 单双周/分段 weeks 持久化落盘与重载防覆盖', testA2WeeksPersistenceInScheduleStore);
    await runCase('3. [A3+B3] 严格课表待机状态快照一致 (SLEEP) + 北京时间下节课开扫预告计算', testA3AndB3StrictSnapshotAndNextWindow);
    await runCase('4. [B2] 官方 backclazzdata JSON 课表解析 + 已结课自动过滤 + 全结课兜底保险', testB2BackClazzDataParser);
    await runCase('5. [B3] 零依赖 RFC 5545 .ics 课表导入（折行/UTC转北京/RRULE单双周/模糊匹配）', testB3IcsParserAndWeeksCompact);
    await runCase('6. [A4+A5+A6+A7+B1+B2+B3] 403风控退避/深链tab保留/手动补签全协议/PWA登录与ICS接口联调', testA4A5A6B1B2HttpIntegration);
    console.log(green('\nALL STAGE 8 (v6.2.0) TESTS PASSED!'));
  } finally {
    destroyHttpAgents();
  }
}

main().catch((err) => {
  console.error(red('Stage 8 tests failed:'), err);
  process.exit(1);
});
