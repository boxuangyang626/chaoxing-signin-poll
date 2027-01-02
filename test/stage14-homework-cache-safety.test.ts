import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { HomeworkRadar } from '../src/core/homeworkRadar';
import { setRequestMockHandler } from '../src/protocol/request';

async function main() {
  console.log('=== Stage 14-3（TDD）：断网与登录过期保护待办缓存 ===');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-s14-3-'));
  const filePath = path.join(tmpDir, 'homework-radar.json');
  const nowMs = Date.now();

  const course1: CourseType = { courseId: 'C1', classId: 'CL1', cpi: '111', courseName: '高数' };
  const course2: CourseType = { courseId: 'C2', classId: 'CL2', cpi: '222', courseName: '大物' };
  const acc: any = {
    accountKey: 'acc_test_1',
    realname: '假同学',
    params: { _uid: '1', fid: '2', _d: 'd', uf: 'u', vc3: 'v', lv: '1', pid: '-1', refer: '', _blank: '', t: true },
    courses: [course1, course2],
  };

  try {
    // 先成功同步两条待办
    setRequestMockHandler(async (url) => {
      if (url.includes('courseId=C1') && url.includes('task-list')) {
        return {
          statusCode: 200,
          headers: {},
          data: JSON.stringify({
            data: {
              list: [
                { workId: 'HW1', title: '高数第一章作业', statusName: '未提交', endTime: nowMs + 10 * 3600 * 1000 },
              ],
            },
          }),
        };
      }
      if (url.includes('courseId=C2') && url.includes('task-list')) {
        return {
          statusCode: 200,
          headers: {},
          data: JSON.stringify({
            data: {
              list: [
                { workId: 'HW2', title: '大物实验报告', statusName: '未提交', endTime: nowMs + 12 * 3600 * 1000 },
              ],
            },
          }),
        };
      }
      return {
        statusCode: 200,
        headers: {},
        data: JSON.stringify({ data: { examList: [] } }),
      };
    });

    const radar = new HomeworkRadar({ filePath, intervalHours: 6 });
    const seedRes = await radar.scan([acc], { force: true, nowMs });
    assert.strictEqual(seedRes.ok, true);
    assert.strictEqual(seedRes.items.length, 2, '初始同步应拿到 2 条待办');

    // 复现 1：全部返回 200 登录页 HTML -> 绝不能清空原有待办，且必须返回 ok: false
    setRequestMockHandler(async () => ({
      statusCode: 200,
      headers: {},
      data: '<html><head><title>用户登录</title></head><body><form action="https://passport2.chaoxing.com/login">请先登录账号密码</form></body></html>',
    }));
    const loginHtmlRes = await radar.scan([acc], { force: true, nowMs: nowMs + 1000 });
    assert.strictEqual(loginHtmlRes.ok, false, '全部返回 200 登录页 HTML 时必须返回 ok: false');
    assert.strictEqual(
      radar.getSnapshot(nowMs + 1000).items.length,
      2,
      '遇到 200 登录页 HTML 时绝不能清空原有 2 条待办缓存'
    );

    // 复现 2：全失败后不得死等 6 小时，应在短间隔退避（如 10 分钟后）允许重试
    assert.strictEqual(
      radar.isDueForScheduledScan(nowMs + 10 * 60 * 1000),
      true,
      '同步失败后必须走短间隔退避重试，不能死等 6 小时'
    );

    // 复现 3：断网抛错 -> 保留缓存且 ok: false
    setRequestMockHandler(async () => {
      throw new Error('ECONNRESET network down');
    });
    const offlineRes = await radar.scan([acc], { force: true, nowMs: nowMs + 2000 });
    assert.strictEqual(offlineRes.ok, false, '全部断网抛错时必须返回 ok: false');
    assert.strictEqual(radar.getSnapshot(nowMs + 2000).items.length, 2, '断网时绝不能清空缓存');

    // 复现 4：HTTP 500/403 -> 保留缓存且 ok: false
    setRequestMockHandler(async () => ({
      statusCode: 500,
      headers: {},
      data: '{"data":{"list":[]}}',
    }));
    const http500Res = await radar.scan([acc], { force: true, nowMs: nowMs + 3000 });
    assert.strictEqual(http500Res.ok, false, 'HTTP 500 时即使 body 带空数组也必须判为失败');
    assert.strictEqual(radar.getSnapshot(nowMs + 3000).items.length, 2, 'HTTP 500 时绝不能清空缓存');

    // 复现 5：未知错误 HTML -> 保留缓存且 ok: false
    setRequestMockHandler(async () => ({
      statusCode: 200,
      headers: {},
      data: '<html><body><div>something unexpected happened</div></body></html>',
    }));
    const unknownHtmlRes = await radar.scan([acc], { force: true, nowMs: nowMs + 4000 });
    assert.strictEqual(unknownHtmlRes.ok, false, '200 未知无关 HTML 必须按失败处理');
    assert.strictEqual(radar.getSnapshot(nowMs + 4000).items.length, 2, '未知无关 HTML 绝不能清空缓存');

    // 复现 6：部分课程失败、部分成功 -> 仅替换成功分区，保留失败分区
    setRequestMockHandler(async (url) => {
      if (url.includes('courseId=C1') && url.includes('task-list')) {
        // C1 已确认「暂无作业」HTML -> 清空 C1
        return {
          statusCode: 200,
          headers: {},
          data: '<div class="work-list"><p>暂无作业</p></div>',
        };
      }
      if (url.includes('courseId=C2') && url.includes('task-list')) {
        // C2 返回 403 -> 必须保留 C2 原有作业 HW2
        return {
          statusCode: 403,
          headers: {},
          data: 'Forbidden',
        };
      }
      return {
        statusCode: 200,
        headers: {},
        data: JSON.stringify({ data: { examList: [] } }),
      };
    });
    const partialRes = await radar.scan([acc], { force: true, nowMs: nowMs + 5000 });
    assert.strictEqual(partialRes.ok, true, '部分成功时应返回 ok: true 且 partialFailure: true');
    assert.strictEqual(partialRes.partialFailure, true, '应标记 partialFailure: true');
    const afterPartialItems = radar.getSnapshot(nowMs + 5000).items;
    assert.strictEqual(afterPartialItems.length, 1, 'C1 确认空列表被清空，C2 失败保留旧缓存');
    assert.strictEqual(afterPartialItems[0].courseId, 'C2', '保留下来的应是失败的 C2 分区缓存');

    // 复现 7：C2 也返回合法空数组 [] -> 此时才彻底清空 C2
    setRequestMockHandler(async () => ({
      statusCode: 200,
      headers: {},
      data: JSON.stringify({ data: { list: [] } }),
    }));
    const confirmedEmptyRes = await radar.scan([acc], { force: true, nowMs: nowMs + 6000 });
    assert.strictEqual(confirmedEmptyRes.ok, true);
    assert.strictEqual(confirmedEmptyRes.partialFailure, undefined);
    assert.strictEqual(radar.getSnapshot(nowMs + 6000).items.length, 0, '确认合法空数组后才清空对应分区');
    assert.strictEqual(radar.getSnapshot(nowMs + 6000).consecutiveFailures, 0, '全部成功后失败计数应归零');

    // 复现 8：旧版无 partitions 的 homework-radar.json 升级后遇「部分成功/部分失败」绝不能清空失败课程旧待办，且冷重载保持一致
    const legacyPath = path.join(tmpDir, 'legacy-radar.json');
    fs.writeFileSync(
      legacyPath,
      JSON.stringify({
        lastScanAt: nowMs - 7 * 3600 * 1000,
        items: [
          {
            id: 'homework:C1:LEGACY1',
            kind: 'homework',
            courseId: 'C1',
            classId: 'CL1',
            courseName: '高数',
            title: '旧版高数作业',
            dueAt: new Date(nowMs + 8 * 3600 * 1000).toISOString(),
            dueTimestampMs: nowMs + 8 * 3600 * 1000,
            remainingHours: 8,
            statusText: '未提交',
            urgency: 'warning',
          },
          {
            id: 'exam:C2:LEGACY2',
            kind: 'exam',
            courseId: 'C2',
            classId: 'CL2',
            courseName: '大物',
            title: '旧版大物考试',
            dueAt: new Date(nowMs + 20 * 3600 * 1000).toISOString(),
            dueTimestampMs: nowMs + 20 * 3600 * 1000,
            remainingHours: 20,
            statusText: '待参加',
            urgency: 'warning',
          },
        ],
        alerts: {},
      }),
      'utf8'
    );
    setRequestMockHandler(async (url) => {
      if (url.includes('courseId=C1') && url.includes('task-list')) {
        return { statusCode: 200, headers: {}, data: JSON.stringify({ data: { list: [] } }) };
      }
      if (url.includes('courseId=C2') && url.includes('examcode')) {
        return { statusCode: 502, headers: {}, data: '502 Bad Gateway' };
      }
      return { statusCode: 500, headers: {}, data: 'error' };
    });
    const legacyRadar = new HomeworkRadar({ filePath: legacyPath, intervalHours: 6 });
    const legacyPartial = await legacyRadar.scan([acc], { force: true, nowMs: nowMs + 7000 });
    assert.strictEqual(legacyPartial.ok, true);
    assert.strictEqual(legacyPartial.partialFailure, true);
    const reloadedLegacy = new HomeworkRadar({ filePath: legacyPath, intervalHours: 6 });
    const legacyItems = reloadedLegacy.getSnapshot(nowMs + 7000).items;
    assert.strictEqual(legacyItems.length, 1, '旧版无 partitions 遇部分失败时，冷重载后必须保留失败课程 C2 的旧考试条目');
    assert.strictEqual(legacyItems[0].title, '旧版大物考试', '保留的旧版条目必须是失败的 C2 考试');
  } finally {
    setRequestMockHandler(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('=== Stage 14-3 测试通过 ===');
}

main().catch((err) => {
  console.error('[FAIL] Stage 14-3:', err);
  process.exit(1);
});
