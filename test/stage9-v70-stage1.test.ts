import assert from 'assert';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import {
  extractJsonObjectFromText,
  fuzzyMatchCourseId,
  parseScheduleFromImageWithGemini,
} from '../src/core/aiScheduleVision';
import { PollConfig } from '../src/core/pollRunner';
import { PostSignVerifier } from '../src/core/postVerifier';
import { ProtocolDriftSentinel } from '../src/core/protocolSentinel';
import {
  decodeQrFromImageBuffer,
  parseQuickIntakeText,
  processQuickIntake,
} from '../src/core/quickIntake';
import { AdaptiveScheduler } from '../src/core/scheduler';
import { SignedStoreManager } from '../src/core/stateStore';
import { createRuntimeDashboardProvider } from '../src/dashboard/provider';
import { LocalDashboardServer, ManualSignRequest } from '../src/dashboard/server';
import { SignHelperServer } from '../src/helper/gateway';
import { NotifierHub } from '../src/notify/hub';
import { ScheduleStore } from '../src/protocol/actions/schedule';

interface HttpResult {
  status: number;
  body: string;
  json: any;
}

function httpRequest(options: {
  port: number;
  method?: string;
  reqPath: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<HttpResult> {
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

// 1x1 valid PNG base64
const TINY_PNG_BASE64 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

async function main() {
  console.log('=== 开始 v7.0 阶段一（AI识课表 / 快捷指令秒签 / iPhone小组件）自动化测试 ===');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-v70-s1-'));
  const prevDataDir = process.env.CHAOXING_DATA_DIR;
  process.env.CHAOXING_DATA_DIR = tmpDir;

  try {
    // 1. 纯工具函数单测：JSON 提取 + 模糊课程匹配 + 快捷文本解析
    const extracted = extractJsonObjectFromText('```json\n{"termStartDate":"2026-03-02","windows":[]}\n```');
    assert.strictEqual(extracted?.termStartDate, '2026-03-02');

    const matched = fuzzyMatchCourseId('高等数学A', [
      { courseId: 'c101', courseName: '高等数学(上)' },
      { courseId: 'c102', courseName: '大学英语' },
    ]);
    assert.strictEqual(matched?.courseId, 'c101');

    const qrIntent = parseQuickIntakeText('SIGNIN:aid=998877&source=15&Code=998877&enc=ABCDEF123456');
    assert.strictEqual(qrIntent?.mode, 'qr');

    const pwdIntent = parseQuickIntakeText('老师刚发的签到码：8848 大家快签');
    assert.strictEqual(pwdIntent?.mode, 'password');
    assert.strictEqual(pwdIntent?.value, '8848');

    const gestureIntent = parseQuickIntakeText('今天手势是 12589');
    assert.strictEqual(gestureIntent?.mode, 'gesture');
    assert.strictEqual(gestureIntent?.value, '12589');

    // 验证零依赖 PNG QR 解码器不会对无码图崩溃
    const tinyBuf = Buffer.from(TINY_PNG_BASE64.split(',')[1], 'base64');
    assert.strictEqual(decodeQrFromImageBuffer(tinyBuf), null);
    console.log('  [PASS] 1. 工具解析器与本地解码器安全校验通过');

    // 2. AI 截图识课表单元测试（Mock Gemini REST，验证 Header 传 Key + 单双周 + 自动绑定 courseId）
    let capturedUrl = '';
    let capturedHeaderKey = '';
    const mockGeminiFetch = async (url: string, init: { headers: Record<string, string> }) => {
      capturedUrl = url;
      capturedHeaderKey = init.headers['x-goog-api-key'] || '';
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        termStartDate: '2026-03-02',
                        windows: [
                          {
                            courseName: '水力学',
                            days: [1, 3],
                            start: '08:00',
                            end: '09:40',
                            weeks: '1-16单',
                          },
                          {
                            courseName: '工程热力学',
                            days: ['周二'],
                            start: '10:00',
                            end: '11:40',
                            weeks: '2-16双',
                          },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
      };
    };

    const aiRes = await parseScheduleFromImageWithGemini({
      imageBase64: TINY_PNG_BASE64,
      apiKey: 'AIzaSyFakeTestKey1234567890',
      availableCourses: [
        { courseId: '2001', courseName: '水力学（2026春）' },
        { courseId: '2002', courseName: '工程热力学' },
      ],
      fetchImpl: mockGeminiFetch as any,
    });
    assert.strictEqual(aiRes.ok, true);
    assert.strictEqual(aiRes.windows.length, 2);
    assert.strictEqual(aiRes.matchedCourseCount, 2);
    assert.strictEqual(aiRes.inferredTermStartDate, '2026-03-02');
    assert.strictEqual(aiRes.windows[0].courseId, '2001');
    assert.strictEqual(aiRes.windows[0].weeks, '1-16单');
    assert.strictEqual(aiRes.windows[1].courseId, '2002');
    assert.strictEqual(aiRes.windows[1].weeks, '2-16双');
    assert.strictEqual(capturedHeaderKey, 'AIzaSyFakeTestKey1234567890');
    assert.strictEqual(capturedUrl.includes('AIzaSyFakeTestKey1234567890'), false, 'API Key 不得出现在 URL 中');

    const noKeyRes = await parseScheduleFromImageWithGemini({
      imageBase64: TINY_PNG_BASE64,
      apiKey: '',
    });
    assert.strictEqual(noKeyRes.ok, false);
    console.log('  [PASS] 2. Gemini 视觉识课表（单双周/模糊绑定/Header脱敏）测试通过');

    // 3. processQuickIntake 图片二维码解码 -> 走补签链路
    const executedManualReqs: ManualSignRequest[] = [];
    const intakeQrRes = await processQuickIntake(
      { imageBase64: TINY_PNG_BASE64 },
      {
        qrDecoderImpl: () => 'SIGNIN:aid=556677&source=15&Code=556677&enc=DEADBEAF',
        executeManualSign: async (mReq) => {
          executedManualReqs.push(mReq);
          return { ok: true, message: '二维码补签成功' };
        },
      }
    );
    assert.strictEqual(intakeQrRes.ok, true);
    assert.strictEqual(intakeQrRes.detectedMode, 'qr');
    assert.strictEqual(intakeQrRes.source, 'image_qr');
    assert.strictEqual(executedManualReqs.length, 1);
    assert.strictEqual(executedManualReqs[0].mode, 'qr');
    console.log('  [PASS] 3. 快捷指令截图二维码识别直通补签测试通过');

    // 4. 完整 HTTP 集成测试（/api/config 脱敏 + /api/schedule/import-image + /api/quick-intake + /api/widget）
    let currentConfig: PollConfig = {
      monitor: { delay: 0, presetAddress: [] },
      mailing: { enabled: false, host: '', ssl: true, port: 465, user: '', pass: '', to: '' },
      schedule: { enabled: true, strictScheduleMode: true, windows: [] },
    };
    const signedManager = new SignedStoreManager({
      readPath: () => path.join(tmpDir, 'signed.json'),
      writePath: () => path.join(tmpDir, 'signed.json'),
    });
    const scheduleStore = new ScheduleStore({ filePath: path.join(tmpDir, 'schedule.json') });
    const scheduler = new AdaptiveScheduler({ scheduleStore, strictScheduleMode: true });
    const helperServer = new SignHelperServer(0);
    const postVerifier = new PostSignVerifier();
    const sentinel = new ProtocolDriftSentinel();
    const notifierHub = new NotifierHub([]);

    const provider = createRuntimeDashboardProvider({
      version: 'v7.0.0',
      startedAt: Date.now() - 5000,
      primaryPhone: '',
      isRunning: () => true,
      getAccounts: () => [
        {
          accountKey: 'u1',
          phone: '13800001234',
          alias: '主号',
          enabled: true,
          online: true,
        },
      ],
      getPrimaryConfig: () => currentConfig,
      onConfigUpdated: (next) => {
        currentConfig = next;
      },
      signedManager,
      helperServer,
      notifierHub: () => notifierHub,
      scheduler,
      scheduleStore,
      postVerifier,
      protocolSentinel: sentinel,
      getRecentSignRecords: () => [
        {
          activeId: 'a1',
          accountKey: 'u1',
          accountLabel: '主号',
          courseId: '2001',
          classId: 'cl1',
          courseName: '水力学',
          signType: '位置签到',
          signedAt: new Date().toISOString(),
          status: 'success',
          resultText: 'success',
        },
      ],
      getManagedAccounts: () => [
        {
          accountKey: 'u1',
          phone: '13800001234',
          realname: '测试同学',
          params: { _uid: '1', fid: '1', _d: '1', uf: '1', vc3: '1', lv: '1', pid: '1', refer: '', _blank: '', t: true },
          courses: [
            { courseId: '2001', classId: 'cl1', courseName: '水力学（2026春）' },
            { courseId: '2002', classId: 'cl2', courseName: '工程热力学' },
          ],
          config: currentConfig,
          online: true,
        },
      ],
      aiVisionFetchImpl: mockGeminiFetch as any,
      getUpcomingDdls: () => [
        {
          id: 'hw1',
          kind: 'homework',
          courseName: '水力学',
          title: '第三章课后作业',
          dueAt: new Date(Date.now() + 5 * 3600 * 1000).toISOString(),
          remainingHours: 5,
        },
      ],
    });

    const server = new LocalDashboardServer({
      host: '127.0.0.1',
      port: 0,
      provider,
      bootToken: 'test-v70-token-123456',
      sessionToken: 'test-v70-session-123456',
    });
    const started = await server.start();

    try {
      // 4.1 保存 Gemini API Key 并核验返回脱敏
      const saveKeyRes = await httpRequest({
        port: started.port,
        method: 'POST',
        reqPath: '/api/config',
        headers: {
          'Content-Type': 'application/json',
          'X-Dashboard-Token': 'test-v70-token-123456',
        },
        body: JSON.stringify({
          ai: { geminiApiKey: 'AIzaSyFakeTestKey1234567890', geminiModel: 'gemini-2.5-flash' },
        }),
      });
      assert.strictEqual(saveKeyRes.status, 200);
      assert.strictEqual(saveKeyRes.json.ok, true);

      const getCfgRes = await httpRequest({
        port: started.port,
        reqPath: '/api/config',
        headers: { 'X-Dashboard-Token': 'test-v70-token-123456' },
      });
      assert.strictEqual(getCfgRes.status, 200);
      assert.strictEqual(getCfgRes.json.ai.hasGeminiApiKey, true);
      assert.strictEqual(getCfgRes.body.includes('AIzaSyFakeTestKey1234567890'), false, '配置响应绝不能回传明文 Key');
      assert.ok(getCfgRes.json.ai.geminiApiKeyMasked.includes('***'));

      // 4.2 调用 POST /api/schedule/import-image
      const imgImportRes = await httpRequest({
        port: started.port,
        method: 'POST',
        reqPath: '/api/schedule/import-image',
        headers: {
          'Content-Type': 'application/json',
          'X-Dashboard-Token': 'test-v70-token-123456',
        },
        body: JSON.stringify({ imageBase64: TINY_PNG_BASE64 }),
      });
      assert.strictEqual(imgImportRes.status, 200);
      assert.strictEqual(imgImportRes.json.ok, true);
      assert.strictEqual(imgImportRes.json.windows.length, 2);
      assert.strictEqual(imgImportRes.json.matchedCourseCount, 2);

      // 4.3 未鉴权访问 /api/widget 应返回 401
      const unauthWidget = await httpRequest({
        port: started.port,
        reqPath: '/api/widget',
      });
      assert.strictEqual(unauthWidget.status, 401);

      // 4.4 显式 token 访问 /api/widget 返回精简结构
      const widgetRes = await httpRequest({
        port: started.port,
        reqPath: '/api/widget?token=test-v70-token-123456',
      });
      assert.strictEqual(widgetRes.status, 200);
      assert.strictEqual(widgetRes.json.ok, true);
      assert.strictEqual(widgetRes.json.todaySigned, 1);
      assert.strictEqual(widgetRes.json.todayTotal, 1);
      assert.strictEqual(widgetRes.json.upcomingDdls.length, 1);
      assert.strictEqual(widgetRes.json.upcomingDdls[0].title, '第三章课后作业');

      // 4.5 校验 PWA 页面包含阶段一三大 UI 入口
      const htmlRes = await httpRequest({
        port: started.port,
        reqPath: '/',
        headers: { 'X-Dashboard-Token': 'test-v70-token-123456' },
      });
      assert.strictEqual(htmlRes.status, 200);
      assert.ok(htmlRes.body.includes('AI 截图识课表'));
      assert.ok(htmlRes.body.includes('btn-copy-scriptable-code'));
      assert.ok(htmlRes.body.includes('cfg-ai-key') || htmlRes.body.includes('cfg-gemini-key'));
      console.log('  [PASS] 4. HTTP 端到端接口与 PWA 入口验证通过');
    } finally {
      await server.stop();
    }

    console.log('=== v7.0 阶段一自动化测试全部通过 ===');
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
