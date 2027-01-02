import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { HomeworkRadar, parseAcademicListResponse } from '../src/core/homeworkRadar';
import { NotifierHub } from '../src/notify/hub';
import { NotificationEvent, NotifierProvider } from '../src/notify/types';
import { setRequestMockHandler } from '../src/protocol/request';

async function main() {
  console.log('=== Stage14 第6条（TDD）：多账号作业 ID 与缓存键隔离 ===');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-s14-6-'));
  const filePath = path.join(tmpDir, 'homework-radar.json');
  const nowMs = Date.now();

  const courseSameClass: CourseType = { courseId: '2001', classId: '3001', cpi: '111', courseName: '水力学' };
  const courseDiffClass: CourseType = { courseId: '2001', classId: '3002', cpi: '222', courseName: '水力学' };

  const accA: any = {
    accountKey: 'acc_A',
    realname: '同学A',
    params: { _uid: '1001', fid: '10', _d: 'dA', uf: 'uA', vc3: 'vA', lv: '1', pid: '-1', refer: '', _blank: '', t: true },
    courses: [courseSameClass],
  };
  const accB: any = {
    accountKey: 'acc_B',
    realname: '同学B',
    params: { _uid: '1002', fid: '10', _d: 'dB', uf: 'uB', vc3: 'vB', lv: '1', pid: '-1', refer: '', _blank: '', t: true },
    courses: [courseSameClass],
  };
  const accBDiffClass: any = {
    ...accB,
    courses: [courseDiffClass],
  };

  try {
    // 1. 同课同班同 workId：两个账号必须各自保留一条作业，ID 不同且带各自 accountKey 与 classId
    setRequestMockHandler(async (url, opts) => {
      const hdrs = opts?.headers as Record<string, unknown> | undefined;
      const isA = String(hdrs?.Cookie ?? hdrs?.cookie ?? '').includes('_uid=1001');
      if (url.includes('task-list')) {
        return {
          statusCode: 200,
          headers: {},
          data: JSON.stringify({
            data: {
              list: [
                {
                  workId: 'W_SAME',
                  title: isA ? '同学A的水力学作业' : '同学B的水力学作业',
                  statusName: '未提交',
                  endTime: nowMs + 2 * 3600 * 1000,
                },
              ],
            },
          }),
        };
      }
      return { statusCode: 200, headers: {}, data: JSON.stringify({ data: { examList: [] } }) };
    });

    const sent: NotificationEvent[] = [];
    const mockNotifier = new NotifierHub([
      {
        name: 'mock-bark',
        isEnabled: () => true,
        send: async (event) => {
          sent.push(event);
          return { channel: 'mock-bark', ok: true, accepted: true, deliveryState: 'accepted', latencyMs: 1 };
        },
      } as NotifierProvider,
    ]);

    const radar = new HomeworkRadar({ filePath, intervalHours: 6 });
    const scan1 = await radar.scan([accA, accB], { notifierHub: mockNotifier, force: true, nowMs });
    assert.strictEqual(scan1.ok, true);
    assert.strictEqual(scan1.items.length, 2, '多账号同课同班同 workId 绝不能互相覆盖，应保留 2 条');

    const itemA = scan1.items.find((i) => i.title.includes('同学A'));
    const itemB = scan1.items.find((i) => i.title.includes('同学B'));
    assert.ok(itemA && itemB, '两条作业都必须完整存在');
    assert.notStrictEqual(itemA.id, itemB.id, '两个账号的作业 ID 必须不同');
    assert.ok(itemA.id.includes('acc_A') && itemA.id.includes('3001'), `itemA.id 应包含 accountKey 和 classId，实际: ${itemA.id}`);
    assert.ok(itemB.id.includes('acc_B') && itemB.id.includes('3001'), `itemB.id 应包含 accountKey 和 classId，实际: ${itemB.id}`);
    assert.strictEqual(itemA.accountKey, 'acc_A');
    assert.strictEqual(itemB.accountKey, 'acc_B');

    // 2. 提醒去重隔离：两个账号都必须收到各自的紧急 3h 提醒
    assert.strictEqual(sent.length, 2, 'accA 和 accB 应各自触发 1 条紧急提醒，不能互吞');
    console.log('  [PASS] 1-2. 多账号同课同班同 workId 独立存储、ID 隔离且提醒互不污染');

    // 3. 同课不同 classId：直接调用 parseAcademicListResponse 也必须带上 classId 与 accountKey 隔离
    const pA = parseAcademicListResponse(
      200,
      JSON.stringify({ data: { list: [{ workId: 'W_X', title: '作业X', statusName: '未提交', endTime: nowMs + 5 * 3600 * 1000 }] } }),
      'homework',
      courseSameClass,
      nowMs,
      'acc_A'
    );
    const pB = parseAcademicListResponse(
      200,
      JSON.stringify({ data: { list: [{ workId: 'W_X', title: '作业X', statusName: '未提交', endTime: nowMs + 5 * 3600 * 1000 }] } }),
      'homework',
      courseDiffClass,
      nowMs,
      'acc_B'
    );
    assert.notStrictEqual(pA.items[0].id, pB.items[0].id);
    assert.ok(pA.items[0].id.includes('3001') && pB.items[0].id.includes('3002'));
    console.log('  [PASS] 3. 不同 classId 的同 courseId/workId 正确隔离');

    // 4. 分区失败隔离：accA 失败，accB 确认空列表 -> 仅清空 accB，保留 accA
    setRequestMockHandler(async (url, opts) => {
      const hdrs = opts?.headers as Record<string, unknown> | undefined;
      const isA = String(hdrs?.Cookie ?? hdrs?.cookie ?? '').includes('_uid=1001');
      if (isA) {
        return { statusCode: 503, headers: {}, data: 'Service Unavailable' };
      }
      return { statusCode: 200, headers: {}, data: JSON.stringify({ data: { list: [] } }) };
    });
    const scan2 = await radar.scan([accA, accB], { force: true, nowMs: nowMs + 1000 });
    assert.strictEqual(scan2.ok, true);
    assert.strictEqual(scan2.partialFailure, true);
    const remaining = radar.getSnapshot(nowMs + 1000).items;
    assert.strictEqual(remaining.length, 1, 'accB 确认清空后应只剩 accA 的旧缓存');
    assert.strictEqual(remaining[0].accountKey, 'acc_A');
    console.log('  [PASS] 4. accA 失败 + accB 确认空列表时，仅清空 accB 并完整保留 accA');

    // 5. 同账号不同班级并发扫描同样互不覆盖
    setRequestMockHandler(async (url) => {
      if (url.includes('classId=3001') && url.includes('task-list')) {
        return { statusCode: 200, headers: {}, data: JSON.stringify({ data: { list: [{ workId: 'W_DIFF', title: '班1作业', statusName: '未提交', endTime: nowMs + 6 * 3600 * 1000 }] } }) };
      }
      if (url.includes('classId=3002') && url.includes('task-list')) {
        return { statusCode: 200, headers: {}, data: JSON.stringify({ data: { list: [{ workId: 'W_DIFF', title: '班2作业', statusName: '未提交', endTime: nowMs + 6 * 3600 * 1000 }] } }) };
      }
      return { statusCode: 200, headers: {}, data: JSON.stringify({ data: { examList: [] } }) };
    });
    const radar2 = new HomeworkRadar({ filePath: path.join(tmpDir, 'radar-diff.json'), intervalHours: 6 });
    const diffRes = await radar2.scan([accA, accBDiffClass], { force: true, nowMs });
    assert.strictEqual(diffRes.items.length, 2);
    console.log('  [PASS] 5. 同 courseId 不同 classId 双账号并存无覆盖');

    console.log('=== Stage14 第6条全部测试通过 ===');
  } finally {
    setRequestMockHandler(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[FAIL] Stage14 第6条:', err);
  process.exit(1);
});
