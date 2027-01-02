import assert from 'assert';
import {
  parseAcademicListPayload,
  parseAcademicListResponse,
  parseFlexibleTimestampMs,
} from '../src/core/homeworkRadar';

async function main() {
  console.log('=== Stage14 第9条（TDD）：标题含“已完成/已提交/已结束”不得被误过滤 ===');

  const course: CourseType = { courseId: '2001', classId: '3001', cpi: '111', courseName: '水力学' };
  const nowMs = Date.UTC(2027, 0, 2, 0, 0, 0);

  // 1. 标题含“已完成/已提交/已结束/已批阅”，但独立状态标签或 data-status 为待办 -> 必须全部保留
  {
    const html = `
      <ul>
        <li data-workid="S1"><p class="tit">提交已完成实验数据报告</p><span class="status">未提交</span><span>2027-01-05 23:59</span></li>
        <li data-workid="S2"><p class="tit">整理已结束章节的复习笔记</p><span>未交</span><span>剩余 6小时</span></li>
        <li data-workid="S3"><p class="tit">核对已批阅试卷并写反思</p><em class="state">待完成</em><span>2027-01-06 20:00</span></li>
        <li data-workid="S4" data-status="未提交"><p class="tit">已提交材料核查表（补交）</p><span>2027-01-07 18:00</span></li>
      </ul>
    `;
    const res = parseAcademicListResponse(200, html, 'homework', course, nowMs, 'acc_s9');
    assert.strictEqual(res.ok, true);
    assert.strictEqual(
      res.items.length,
      4,
      `标题含完成词但状态标签为未交/待完成的 4 条作业必须全部保留，实际保留 ${res.items.length}: ${res.items.map((x) => x.title)}`
    );
    const titles = res.items.map((x) => x.title);
    assert.ok(titles.includes('提交已完成实验数据报告'));
    assert.ok(titles.includes('整理已结束章节的复习笔记'));
    assert.ok(titles.includes('核对已批阅试卷并写反思'));
    assert.ok(titles.includes('已提交材料核查表（补交）'));
    console.log('  [PASS] 1. 标题含完成词但独立状态为待办的 4 条作业全部保留');
  }

  // 2. 反向：标题含“未提交/待完成”，但独立状态标签或 data-status 为“已提交/completed” -> 必须全部过滤
  {
    const html = `
      <ul>
        <li data-workid="S5"><p class="tit">未提交作业补救说明</p><span class="status">已提交</span><span>2027-01-05 23:59</span></li>
        <li data-workid="S6" data-status="completed"><p class="tit">待完成实验预习</p><span>2027-01-05 23:59</span></li>
        <li data-workid="S7"><p class="tit">待考试模拟题</p><span class="badge">已过期</span><span>2027-01-05 23:59</span></li>
      </ul>
    `;
    const res = parseAcademicListResponse(200, html, 'homework', course, nowMs, 'acc_s9');
    assert.strictEqual(res.ok, true);
    assert.strictEqual(
      res.items.length,
      0,
      `状态标签已提交/completed/已过期的作业必须全部过滤，实际保留: ${res.items.map((x) => x.title)}`
    );
    console.log('  [PASS] 2. 标题含待办词但状态已完成的 3 条作业全部准确过滤');
  }

  // 3. JSON 结构化状态字段独立于标题
  {
    const payload = JSON.stringify({
      data: {
        list: [
          { workId: 'J1', title: '已完成阶段总结作业', statusName: '未提交', endTime: '2027-01-05 23:59' },
          { workId: 'J2', title: '未提交清单', statusName: '已完成', endTime: '2027-01-05 23:59' },
        ],
      },
    });
    const res = parseAcademicListResponse(200, payload, 'homework', course, nowMs, 'acc_s9');
    assert.strictEqual(res.items.length, 1);
    assert.strictEqual(res.items[0].title, '已完成阶段总结作业');
    console.log('  [PASS] 3. JSON 结构化状态字段不受标题干扰');
  }

  // 4. 兼容无 class 独立短标签样例（stage10 契约）
  {
    const htmlParsed = parseAcademicListPayload(
      '<ul><li><p class="tit">流体力学实验报告</p><span>未交</span><span>剩余 5小时20分</span></li></ul>',
      'homework',
      course,
      nowMs
    );
    assert.strictEqual(htmlParsed.length, 1);
    assert.strictEqual(htmlParsed[0].title, '流体力学实验报告');
    assert.strictEqual(htmlParsed[0].statusText, '未交');
    console.log('  [PASS] 4. 无 class 独立短标签兼容正常');
  }

  // 5. 嵌套标题标签（同名/异名）、单引号 class、div.tit 以及纯“剩余”字样防误判回归
  {
    const complexHtml = `
      <ul>
        <li data-workid="A1"><p class="tit">整理<span>已完成</span>笔记</p><span class="status">未交</span><span>2027-01-05 23:59</span></li>
        <li data-workid="A3"><p class="tit"><span>整理</span><span class="badge">已完成</span>笔记</p><span class="status">未交</span><span>2027-01-05 23:59</span></li>
        <li data-workid="A5"><p class="tit"><span>整理</span><span>已完成</span>笔记</p><span>未交</span><span>2027-01-05 23:59</span></li>
        <li data-workid="B4"><p class="tit"><span>补交</span><span>2027-01-01 00:00</span>实验报告</p><span class="status">未提交</span><span>2027-01-06 23:59</span></li>
        <li data-workid='B3'><p class='tit'>补交2027-01-01 00:00实验报告</p><span class='status'>未提交</span><span>2027-01-06 23:59</span></li>
        <li data-workid="G1"><div class="tit">提交已完成实验数据报告</div><span class="status">未提交</span><span>2027-01-05 23:59</span></li>
        <li data-workid="NEST_SAME"><span class="tit"><span>嵌套</span><span class="inner">已完成</span>标题</span><span class="status">未提交</span><span>2027-01-05 23:59</span></li>
        <li data-workid="F2"><p class="tit"><span>导读</span><span>剩余 100小时</span>介绍</p><span>2027-01-06 23:59</span></li>
        <li data-workid="E1"><p class="tit">普通通知</p><span>剩余名额充足</span><span>2027-01-05 23:59</span></li>
      </ul>
    `;
    const res = parseAcademicListResponse(200, complexHtml, 'homework', course, nowMs, 'acc_s9');
    assert.strictEqual(res.ok, true);
    const byId = new Map(res.items.map((x) => [x.id.split(':').pop(), x]));
    assert.strictEqual(res.items.length, 7, `应精确保留 7 条合法待办并过滤 F2/E1，实际: ${res.items.map((x) => x.id)}`);
    assert.strictEqual(byId.get('A1')?.title, '整理已完成笔记');
    assert.strictEqual(byId.get('A3')?.title, '整理已完成笔记');
    assert.strictEqual(byId.get('A5')?.title, '整理已完成笔记');
    assert.strictEqual(byId.get('B4')?.dueAt, '2027-01-06T15:59:00.000Z');
    assert.strictEqual(byId.get('B3')?.dueAt, '2027-01-06T15:59:00.000Z');
    assert.strictEqual(byId.get('G1')?.title, '提交已完成实验数据报告');
    assert.strictEqual(byId.get('NEST_SAME')?.title, '嵌套已完成标题');
    assert.strictEqual(byId.has('F2'), false, '嵌套在标题内的“剩余 100小时”不得误捞无关项');
    assert.strictEqual(byId.has('E1'), false, '“剩余名额充足”无时间数字不得误判为待办');
    console.log('  [PASS] 5. 嵌套标题剥离、单引号/div.tit 与严格剩余时间防误判回归全部通过');
  }

  // 6. Round 2 复审回归：外层 .work-name-box 容器 div 不得吞掉 <li>，前导裸“剩余”不阻断后续真实剩余时间
  {
    const round2Html = `
      <ul>
        <li data-workid="EDGE_WRAP"><div class="work-name-box"><p class="tit">作业W</p><span class="status">未提交</span><span>2027-01-05 23:59</span></div></li>
        <li data-workid="EDGE_REM"><p class="tit">实验预约</p><span>剩余名额充足</span><span>剩余 5小时</span></li>
        <li data-workid="EDGE_REM2"><p class="tit">实验报告</p><span class="status">未提交</span><span>剩余机会2次</span><span>剩余 3小时</span></li>
      </ul>
    `;
    const r2 = parseAcademicListResponse(200, round2Html, 'homework', course, nowMs, 'acc_s9');
    assert.strictEqual(r2.ok, true);
    const byId = new Map(r2.items.map((x) => [x.id.split(':').pop(), x]));
    assert.strictEqual(r2.items.length, 3, `EDGE_WRAP/EDGE_REM/EDGE_REM2 应全部保留，实际: ${r2.items.map((x) => x.id)}`);
    assert.strictEqual(byId.get('EDGE_WRAP')?.title, '作业W');
    assert.strictEqual(byId.get('EDGE_WRAP')?.statusText, '未提交');
    assert.strictEqual(byId.get('EDGE_REM')?.dueTimestampMs, nowMs + 5 * 3600 * 1000);
    assert.strictEqual(byId.get('EDGE_REM2')?.dueTimestampMs, nowMs + 3 * 3600 * 1000);
    assert.strictEqual(parseFlexibleTimestampMs('剩余名额充足 剩余 5小时', nowMs), nowMs + 5 * 3600 * 1000);
    console.log('  [PASS] 6. 外层布局容器 div 不误吞，前导裸“剩余”不阻断后续真实剩余时间');
  }

  console.log('=== Stage14 第9条全部测试通过 ===');
}

main().catch((err) => {
  console.error('[FAIL] Stage14 第9条:', err);
  process.exit(1);
});
