import assert from 'assert';
import { parseAcademicListResponse } from '../src/core/homeworkRadar';

async function main() {
  console.log('=== Stage14 第7条（TDD）：作业截止时间显式时区解析修复 ===');

  const course: CourseType = { courseId: '2001', classId: '3001', cpi: '111', courseName: '水力学' };
  const nowMs = Date.UTC(2027, 0, 2, 0, 0, 0); // 2027-01-02T00:00:00Z
  const expectedUtcNoon = Date.UTC(2027, 0, 2, 12, 0, 0); // 距 nowMs 精确 12 小时

  // 1. JSON 带 Z 的 UTC 时间不得早 8 小时（必须 remainingHours === 12）
  {
    for (const endTime of ['2027-01-02T12:00:00Z', '2027-01-02T12:00:00.000Z', '2027-01-02 12:00:00Z']) {
      const res = parseAcademicListResponse(
        200,
        JSON.stringify({ data: { list: [{ workId: 'TZ1', title: 'UTC作业', statusName: '未提交', endTime }] } }),
        'homework',
        course,
        nowMs
      );
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.items.length, 1);
      assert.strictEqual(
        res.items[0].dueTimestampMs,
        expectedUtcNoon,
        `endTime="${endTime}" 应解析为 2027-01-02T12:00:00.000Z，实际为 ${res.items[0].dueAt}`
      );
      assert.strictEqual(res.items[0].remainingHours, 12);
    }
    console.log('  [PASS] 1. 带 Z 的 UTC 时间精确解析（未早 8 小时）');
  }

  // 2. 显式偏移 +08:00 / +0800 / +09:00 / -05:00
  {
    const offsetCases = [
      '2027-01-02T20:00:00+08:00',
      '2027-01-02 20:00:00+0800',
      '2027-01-02T21:00:00+09:00',
      '2027-01-02T07:00:00-05:00',
      '2027-01-02T12:00:00+00:00',
    ];
    for (const endTime of offsetCases) {
      const res = parseAcademicListResponse(
        200,
        JSON.stringify({ data: { list: [{ workId: 'TZ2', title: '偏移作业', statusName: '未提交', endTime }] } }),
        'homework',
        course,
        nowMs
      );
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.items.length, 1);
      assert.strictEqual(
        res.items[0].dueTimestampMs,
        expectedUtcNoon,
        `endTime="${endTime}" 应解析为 2027-01-02T12:00:00.000Z，实际为 ${res.items[0].dueAt}`
      );
    }
    console.log('  [PASS] 2. 显式时区偏移 (+08:00/+0800/+09:00/-05:00/+00:00) 全部精确解析');
  }

  // 3. 无时区后缀的本地时间按北京时间（UTC+8）解析
  {
    const localCases: Array<[string, number]> = [
      ['2027-01-02 20:00:00', Date.UTC(2027, 0, 2, 12, 0, 0)],
      ['2027/01/02 20:00', Date.UTC(2027, 0, 2, 12, 0, 0)],
      ['2027-01-02', Date.UTC(2027, 0, 2, 15, 59, 0)], // 23:59:00+08:00
    ];
    for (const [endTime, expected] of localCases) {
      const res = parseAcademicListResponse(
        200,
        JSON.stringify({ data: { list: [{ workId: 'TZ3', title: '北京时作业', statusName: '未提交', endTime }] } }),
        'homework',
        course,
        nowMs
      );
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.items.length, 1);
      assert.strictEqual(
        res.items[0].dueTimestampMs,
        expected,
        `无时区 "${endTime}" 应按北京时间解析，实际为 ${res.items[0].dueAt}`
      );
    }
    console.log('  [PASS] 3. 无时区后缀日期时间按北京时间（UTC+8）精确解析');
  }

  // 4. HTML 内带 Z / +08:00 的截止时间也能准确提取并计算剩余小时
  {
    const html = `
      <ul>
        <li><p class="tit">HTML UTC作业</p><span>未提交</span><span>2027-01-02T12:00:00Z</span></li>
        <li><p class="tit">HTML +08作业</p><span>未提交</span><span>2027-01-02T20:00:00+08:00</span></li>
      </ul>
    `;
    const res = parseAcademicListResponse(200, html, 'homework', course, nowMs);
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.items.length, 2);
    assert.strictEqual(res.items[0].dueTimestampMs, expectedUtcNoon, `HTML Z 作业时间错误: ${res.items[0].dueAt}`);
    assert.strictEqual(res.items[1].dueTimestampMs, expectedUtcNoon, `HTML +08 作业时间错误: ${res.items[1].dueAt}`);
    console.log('  [PASS] 4. HTML 带 Z / +08:00 截止时间精确解析');
  }

  // 5. 非法日期（2月30日、13月）返回无效跳过，绝不溢出到 3 月或次年
  {
    for (const bad of ['2027-02-30 12:00:00', '2027-13-01T00:00:00Z', '2027-04-31 10:00']) {
      const res = parseAcademicListResponse(
        200,
        JSON.stringify({ data: { list: [{ workId: 'TZ_BAD', title: '坏日期作业', statusName: '未提交', endTime: bad }] } }),
        'homework',
        course,
        nowMs
      );
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.items.length, 0, `非法日期 "${bad}" 不得溢出生成错误截止时间`);
    }
    console.log('  [PASS] 5. 非法日期严格拒绝不溢出');
  }

  console.log('=== Stage14 第7条全部测试通过 ===');
}

main().catch((err) => {
  console.error('[FAIL] Stage14 第7条:', err);
  process.exit(1);
});
