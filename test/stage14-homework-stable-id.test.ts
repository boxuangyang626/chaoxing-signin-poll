import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { HomeworkRadar, parseAcademicListResponse } from '../src/core/homeworkRadar';
import { NotifierHub } from '../src/notify/hub';
import { NotificationEvent, NotifierProvider } from '../src/notify/types';
import { setRequestMockHandler } from '../src/protocol/request';

async function main() {
  console.log('=== Stage14 第8条（TDD）：无编号与重名作业稳定 ID 防漂移 ===');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-s14-8-'));
  const filePath = path.join(tmpDir, 'homework-radar.json');
  const course: CourseType = { courseId: '2001', classId: '3001', cpi: '111', courseName: '水力学' };
  const acc: any = {
    accountKey: 'acc_s8',
    realname: '测试同学',
    params: { _uid: '1001', fid: '10', _d: 'd', uf: 'u', vc3: 'v', lv: '1', pid: '-1', refer: '', _blank: '', t: true },
    courses: [course],
  };

  const t0 = Date.UTC(2027, 0, 2, 0, 0, 0);
  const t1 = t0 + 30 * 60 * 1000;

  try {
    // 1. 浮动剩余时间无外部 ID：30 分钟后剩余时间变化，ID 不漂移且不再重复提醒 24h
    {
      let round = 1;
      setRequestMockHandler(async (url) => {
        if (url.includes('task-list')) {
          // 模拟现实中刷新出现 1 分钟取整误差（5小时20分 -> 30分钟后显示 4小时49分）
          const remainText = round === 1 ? '剩余 5小时20分' : '剩余 4小时49分';
          return {
            statusCode: 200,
            headers: {},
            data: `<ul><li><p class="tit">无编号流体作业</p><span>未提交</span><span>${remainText}</span></li></ul>`,
          };
        }
        return { statusCode: 200, headers: {}, data: JSON.stringify({ data: { examList: [] } }) };
      });

      const sent: NotificationEvent[] = [];
      const notifierHub = new NotifierHub([
        {
          name: 'mock-bark',
          isEnabled: () => true,
          send: async (e) => {
            sent.push(e);
            return { channel: 'mock-bark', ok: true, accepted: true, deliveryState: 'accepted', latencyMs: 1 };
          },
        } as NotifierProvider,
      ]);

      const radar = new HomeworkRadar({ filePath, intervalHours: 6 });
      const res1 = await radar.scan([acc], { notifierHub, force: true, nowMs: t0 });
      assert.strictEqual(res1.items.length, 1);
      assert.strictEqual(sent.length, 1, '首轮应发 1 次 24h 提醒');
      const idRound1 = res1.items[0].id;

      round = 2;
      const res2 = await radar.scan([acc], { notifierHub, force: true, nowMs: t1 });
      assert.strictEqual(res2.items.length, 1);
      assert.strictEqual(
        res2.items[0].id,
        idRound1,
        `浮动剩余时间变化后 ID 不得漂移: round1=${idRound1}, round2=${res2.items[0].id}`
      );
      assert.strictEqual(sent.length, 1, '同一作业剩余时间变动后绝不能重复提醒 24h');
      console.log('  [PASS] 1. 浮动剩余时间无编号作业 ID 稳定不漂移，不重复提醒');
    }

    // 2. HTML 稳定外部标识提取：data-workid / href taskId / onclick openWork / data-exam-id
    {
      const html = `
        <ul>
          <li data-workid="DW88"><p class="tit">作业A</p><span>未提交</span><span>2027-01-05 23:59</span></li>
          <li><a href="/work/doHomeWorkNew?taskId=TK77&amp;foo=1"><p class="tit">作业B</p></a><span>未提交</span><span>2027-01-06 23:59</span></li>
          <li onclick="openWork('JS66')"><p class="tit">作业C</p><span>未提交</span><span>2027-01-07 23:59</span></li>
          <li data-exam-id="EX55"><p class="tit">考试D</p><span>待考试</span><span>2027-01-08 23:59</span></li>
        </ul>
      `;
      const parsed = parseAcademicListResponse(200, html, 'homework', course, t0, 'acc_s8');
      assert.strictEqual(parsed.ok, true);
      assert.strictEqual(parsed.items.length, 4);
      const ids = parsed.items.map((x) => x.id);
      assert.ok(ids.some((id) => id.endsWith(':DW88')), `应提取 data-workid DW88，实际: ${ids}`);
      assert.ok(ids.some((id) => id.endsWith(':TK77')), `应提取 href taskId TK77，实际: ${ids}`);
      assert.ok(ids.some((id) => id.endsWith(':JS66')), `应提取 onclick openWork JS66，实际: ${ids}`);
      assert.ok(ids.some((id) => id.endsWith(':EX55')), `应提取 data-exam-id EX55，实际: ${ids}`);
      console.log('  [PASS] 2. HTML 属性/链接/JS 回调中的稳定外部 ID 全部精准提取');
    }

    // 3. JSON 无编号不依赖数组下标：顺序反转或前插新项后，原有作业 ID 必须保持不变
    {
      const list1 = [
        { title: '第一章练习', statusName: '未提交', endTime: '2027-01-05 23:59' },
        { title: '第二章练习', statusName: '未提交', endTime: '2027-01-08 23:59' },
      ];
      const list2 = [
        { title: '新增置顶作业', statusName: '未提交', endTime: '2027-01-04 23:59' },
        { title: '第二章练习', statusName: '未提交', endTime: '2027-01-08 23:59' },
        { title: '第一章练习', statusName: '未提交', endTime: '2027-01-05 23:59' },
      ];
      const r1 = parseAcademicListResponse(200, JSON.stringify({ data: { list: list1 } }), 'homework', course, t0, 'acc_s8');
      const r2 = parseAcademicListResponse(200, JSON.stringify({ data: { list: list2 } }), 'homework', course, t0, 'acc_s8');
      const map1 = new Map(r1.items.map((x) => [x.title, x.id]));
      const map2 = new Map(r2.items.map((x) => [x.title, x.id]));
      assert.strictEqual(map1.get('第一章练习'), map2.get('第一章练习'), '列表前插/重排后无编号作业 ID 不得变化');
      assert.strictEqual(map1.get('第二章练习'), map2.get('第二章练习'), '列表前插/重排后无编号作业 ID 不得变化');
      assert.ok(!String(map1.get('第一章练习')).endsWith(':0'), 'JSON 无编号绝不能用数组下标 0 作为 ID');
      console.log('  [PASS] 3. JSON 无编号不依赖数组下标，重排/前插后 ID 100% 稳定');
    }

    // 4. 同课无编号重名作业（都叫「课后作业」）：不互相覆盖
    {
      // 4a. 不同绝对截止日期 -> 重排顺序后各自 ID 仍稳定且都保留
      const dupAbs1 = [
        { title: '课后作业', statusName: '未提交', endTime: '2027-01-05 23:59' },
        { title: '课后作业', statusName: '未提交', endTime: '2027-01-12 23:59' },
      ];
      const dupAbs2 = [dupAbs1[1], dupAbs1[0]];
      const pa1 = parseAcademicListResponse(200, JSON.stringify({ data: { list: dupAbs1 } }), 'homework', course, t0, 'acc_s8');
      const pa2 = parseAcademicListResponse(200, JSON.stringify({ data: { list: dupAbs2 } }), 'homework', course, t0, 'acc_s8');
      assert.strictEqual(pa1.items.length, 2, '同课重名但截止日期不同的两份作业必须都保留');
      assert.notStrictEqual(pa1.items[0].id, pa1.items[1].id);
      const idByDue1 = new Map(pa1.items.map((x) => [x.dueAt, x.id]));
      const idByDue2 = new Map(pa2.items.map((x) => [x.dueAt, x.id]));
      for (const [due, id] of idByDue1.entries()) {
        assert.strictEqual(idByDue2.get(due), id, '重名不同截止日期的作业重排后 ID 仍应稳定');
      }

      // 4b. 同课无编号重名 + 都只有浮动剩余时间 -> 必须保留 2 条且区分 ID，不被吞掉
      const dupRelHtml = `
        <ul>
          <li><p class="tit">课后作业</p><span>未提交</span><span>剩余 10小时</span></li>
          <li><p class="tit">课后作业</p><span>未提交</span><span>剩余 18小时</span></li>
        </ul>
      `;
      const pr = parseAcademicListResponse(200, dupRelHtml, 'homework', course, t0, 'acc_s8');
      assert.strictEqual(pr.items.length, 2, '同课无编号重名且仅浮动剩余时间的两份作业必须都保留，不得互相吞掉');
      assert.notStrictEqual(pr.items[0].id, pr.items[1].id);
      console.log('  [PASS] 4. 同课无编号重名作业（不同截止日期 & 均浮动时间）均保留且 ID 稳定区分');
    }

    // 5. 占位 ID '0' 必须忽略并回退稳定 hash，且正文标题里的 "id=123" 不得误提为外部 ID
    {
      const zeroHtml = `
        <ul>
          <li id="0"><p class="tit">占位属性作业A</p><span>未提交</span><span>2027-01-05 23:59</span></li>
          <li data-workid="0"><p class="tit">占位data属性作业B</p><span>未提交</span><span>2027-01-06 23:59</span></li>
          <li><a href="/work/doHomeWorkNew?courseId=2001&amp;workId=0"><p class="tit">占位href作业C</p></a><span>未提交</span><span>2027-01-07 23:59</span></li>
          <li onclick="openWork('0')"><p class="tit">占位JS作业D</p><span>未提交</span><span>2027-01-08 23:59</span></li>
          <li><p class="tit">实验报告 id=123</p><span>未提交</span><span>2027-01-09 23:59</span></li>
        </ul>
      `;
      const zh = parseAcademicListResponse(200, zeroHtml, 'homework', course, t0, 'acc_s8');
      assert.strictEqual(zh.items.length, 5, '占位 ID "0" 与纯文本 "id=123" 不得吞掉作业');
      for (const item of zh.items) {
        assert.ok(/:h_[0-9a-f]{12}/.test(item.id), `占位或纯文本应回退稳定 hash，实际: ${item.id}`);
      }

      const zeroJson = {
        data: {
          list: [
            { title: 'JSON零链接A', statusName: '未提交', endTime: '2027-01-05 23:59', url: '/work/doHomeWorkNew?workId=0' },
            { title: 'JSON零链接B', statusName: '未提交', endTime: '2027-01-06 23:59', url: '/work/doHomeWorkNew?workId=0' },
          ],
        },
      };
      const zj = parseAcademicListResponse(200, JSON.stringify(zeroJson), 'homework', course, t0, 'acc_s8');
      assert.strictEqual(zj.items.length, 2, 'JSON 链接 workId=0 必须忽略并回退 hash，不得互相吞掉');
      assert.ok(/:h_[0-9a-f]{12}/.test(zj.items[0].id) && /:h_[0-9a-f]{12}/.test(zj.items[1].id));
      console.log('  [PASS] 5. 占位 ID "0" 全部忽略回退 hash，纯文本 id=123 不被误提');
    }

    console.log('=== Stage14 第8条全部测试通过 ===');
  } finally {
    setRequestMockHandler(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[FAIL] Stage14 第8条:', err);
  process.exit(1);
});
