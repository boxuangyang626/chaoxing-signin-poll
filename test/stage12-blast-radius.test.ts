import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import vm from 'vm';
import zlib from 'zlib';
import { AttendanceLedger } from '../src/core/attendanceLedger';
import {
  ALLOWED_BACKUP_FILES,
  decryptBackupSnapshot,
  exportEncryptedDataDirBackup,
} from '../src/core/backupSnapshot';
import { HomeworkRadar } from '../src/core/homeworkRadar';
import {
  buildPersistableUserFields,
  buildPollConfigFromUser,
  PollConfig,
  PollRunner,
} from '../src/core/pollRunner';
import { PostSignVerifier } from '../src/core/postVerifier';
import { ProtocolDriftSentinel } from '../src/core/protocolSentinel';
import { decodeQrFromImageBuffer } from '../src/core/quickIntake';
import { AdaptiveScheduler } from '../src/core/scheduler';
import { ScheduleReminderManager } from '../src/core/scheduleReminder';
import { SelfUpdater } from '../src/core/selfUpdater';
import { SignedStoreManager } from '../src/core/stateStore';
import { AsyncTaskRunner } from '../src/core/taskRunner';
import { getUserManualPayload, humanizeCommitSummaries } from '../src/core/userManual';
import { createRuntimeDashboardProvider } from '../src/dashboard/provider';
import { LocalDashboardServer } from '../src/dashboard/server';
import { renderDashboardHtml } from '../src/dashboard/ui';
import { SignHelperServer } from '../src/helper/gateway';
import { NotifierHub } from '../src/notify/hub';
import { ScheduleStore } from '../src/protocol/actions/schedule';
import { ChaoxingImWatcher } from '../src/protocol/imWatcher';
import { setRequestMockHandler } from '../src/protocol/request';
import { getStoredUser, storeUser } from '../src/utils/file';
import { getRepoRootDir } from '../src/utils/storagePath';

// 纯 TS 生成标准 8-bit 灰度 PNG（用于招式 5：真实 QR PNG 无 Mock 往返解码）
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function encodeGrayMatrixToPng(width: number, height: number, pixels: Uint8Array): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const raw = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width + 1)] = 0; // filter None
    for (let x = 0; x < width; x++) {
      raw[y * (width + 1) + 1 + x] = pixels[y * width + x];
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function generateRealQrSample(text: string): {
  png: Buffer;
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
} {
  const root = getRepoRootDir();
  const assetPath = path.join(root, 'src', 'assets', 'qr-decoder.min.js');
  const code = fs.readFileSync(assetPath, 'utf8');
  const sandbox: Record<string, any> = {
    window: {},
    self: {},
    Uint8ClampedArray,
    Uint8Array,
    Int32Array,
    Float64Array,
    Array,
    Object,
    Math,
    Number,
    String,
    Boolean,
    Error,
    TypeError,
    RangeError,
    RegExp,
    Map,
    Set,
    Promise,
    console,
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { timeout: 2000 });
  const Encoder = sandbox.QREncoder || sandbox.window?.QREncoder;
  assert.strictEqual(typeof Encoder, 'function', 'qr-decoder.min.js 应导出 QREncoder');

  const enc = new Encoder();
  enc.write(text);
  enc.make();
  const size: number = enc.getMatrixSize();
  const scale = 6;
  const margin = 4;
  const dim = (size + margin * 2) * scale;
  const pixels = new Uint8Array(dim * dim);
  pixels.fill(255);
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (enc.isDark(r, c)) {
        for (let dy = 0; dy < scale; dy++) {
          for (let dx = 0; dx < scale; dx++) {
            const py = (r + margin) * scale + dy;
            const px = (c + margin) * scale + dx;
            pixels[py * dim + px] = 0;
          }
        }
      }
    }
  }
  const rgba = new Uint8ClampedArray(dim * dim * 4);
  for (let i = 0; i < pixels.length; i++) {
    const v = pixels[i];
    const p = i * 4;
    rgba[p] = v;
    rgba[p + 1] = v;
    rgba[p + 2] = v;
    rgba[p + 3] = 255;
  }
  return {
    png: encodeGrayMatrixToPng(dim, dim, pixels),
    rgba,
    width: dim,
    height: dim,
  };
}

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

async function main() {
  console.log('=== 开始 Stage 12 爆炸半径真路径反查回归测试（6 大永久门禁）===');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-stage12-'));
  const prevDataDir = process.env.CHAOXING_DATA_DIR;
  process.env.CHAOXING_DATA_DIR = tmpDir;

  try {
    const rootDir = getRepoRootDir();

    // =========================================================================
    // 招式 1：PWA 内联 JS 真执行 + 前后端字段/事件契约校验
    // =========================================================================
    const html = renderDashboardHtml({ nonce: 'stage12nonce', title: '爆炸半径自检', version: 'v7.1.0' });
    assert.strictEqual(/\sstyle="/i.test(html), false, 'renderDashboardHtml 严禁包含任何行内 style="..." 属性');
    assert.strictEqual(/\sonclick=/i.test(html), false, 'renderDashboardHtml 严禁包含任何内联 onclick= 属性');
    const scriptMatch = /<script nonce="stage12nonce">([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch && scriptMatch[1], '未能从 renderDashboardHtml 提取内联脚本');
    const inlineScript = scriptMatch[1];

    // 1.1 语法校验
    new Function(inlineScript);

    // 1.2 最小 DOM 桩 + VM 真执行全部渲染函数（含真实时间、学业雷达、分课程出勤账本）
    class MockElement {
      public tagName: string;
      public id = '';
      public className = '';
      public textContent = '';
      public value = '';
      public checked = false;
      public placeholder = '';
      public disabled = false;
      public children: MockElement[] = [];
      public dataset: Record<string, string> = {};
      public listeners: Record<string, Array<(ev?: any) => void>> = {};
      public style: Record<string, string> = {};
      public classList = {
        _set: new Set<string>(),
        add: (...cls: string[]) => cls.forEach((c) => this.classList._set.add(c)),
        remove: (...cls: string[]) => cls.forEach((c) => this.classList._set.delete(c)),
        toggle: (c: string) => {
          if (this.classList._set.has(c)) this.classList._set.delete(c);
          else this.classList._set.add(c);
        },
        contains: (c: string) => this.classList._set.has(c),
      };
      constructor(tag: string) {
        this.tagName = tag.toUpperCase();
      }
      get firstChild() {
        return this.children[0] || null;
      }
      appendChild(child: MockElement) {
        this.children.push(child);
        return child;
      }
      removeChild(child: MockElement) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        return child;
      }
      addEventListener(ev: string, fn: (ev?: any) => void) {
        if (!this.listeners[ev]) this.listeners[ev] = [];
        this.listeners[ev].push(fn);
      }
      setAttribute(k: string, v: string) {
        if (k === 'id') this.id = v;
        if (k.startsWith('data-')) this.dataset[k.slice(5)] = v;
      }
      getAttribute(k: string) {
        if (k.startsWith('data-')) return this.dataset[k.slice(5)] || null;
        return null;
      }
      querySelectorAll() {
        return [];
      }
      focus() {}
      click() {}
    }

    const domById = new Map<string, MockElement>();
    const getOrCreateEl = (id: string) => {
      let el = domById.get(id);
      if (!el) {
        el = new MockElement('div');
        el.id = id;
        domById.set(id, el);
      }
      return el;
    };

    const subscribedSseEvents: string[] = [];
    class MockEventSource {
      public onerror: (() => void) | null = null;
      addEventListener(name: string) {
        subscribedSseEvents.push(name);
      }
      close() {}
    }

    const mockApiResponses: Record<string, any> = {
      '/api/overview': {
        version: 'v7.0.0',
        running: true,
        schedulerMode: 'NORMAL',
        strictIdle: false,
        nextWindow: {
          courseId: '2001',
          courseName: '水力学',
          weekday: 1,
          startHHMM: '08:00',
          wakeHHMM: '07:50',
          startAtMs: Date.now() + 3600000,
          wakeAtMs: Date.now() + 3000000,
        },
        nextPollAt: Date.now() + 30000,
        accounts: [{ accountKey: 'u1', alias: '主号', phoneMasked: '138****1234', enabled: true, online: true, clientIdBound: true, health: 'ok' }],
        channels: [{ channel: 'bark', enabled: true, healthy: true, detail: '已启用' }],
        tunnel: { activeProvider: 'static', connected: true },
        stats: { totalAttempts: 2, successCount: 2, failedCount: 0, attendanceRate: 100, verifiedCount: 2, complianceChecks: 2, activeAlerts: 0 },
      },
      '/api/records': {
        ok: true,
        items: [{ activeId: 'a1', courseName: '水力学', signType: '位置签到', signedAt: new Date().toISOString(), status: 'verified', resultText: 'success' }],
      },
      '/api/alerts': { ok: true, items: [] },
      '/api/active-tasks': { ok: true, items: [] },
      '/api/config': {
        presetAddress: [{ lon: '116.404', lat: '39.915', address: '教学楼A' }],
        signDelaySec: 0,
        antiFirstEnabled: true,
        antiFirstMinSec: 8,
        antiFirstMaxSec: 25,
        multiAccountEnabled: false,
        multiAccountStaggerMinSec: 3,
        multiAccountStaggerMaxSec: 18,
        scheduleEnabled: true,
        strictScheduleMode: true,
        termStartDate: '2026-03-02',
        courseWhitelist: ['2001'],
        availableCourses: [{ courseId: '2001', classId: '3001', courseName: '水力学' }],
        scheduleWindows: [{ days: [1], start: '08:00', end: '09:40', courseId: '2001', courseName: '水力学', weeks: '1-16' }],
        bark: { enabled: true, serverUrl: 'https://api.day.app', deviceKeyMasked: 'ABC***XYZ' },
        mail: { enabled: false, host: '', port: 465 },
        ai: {
          provider: 'zhipu',
          baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
          chatModel: 'glm-4-flash',
          visionModel: 'glm-4v-flash',
          hasApiKey: true,
          apiKeyMasked: 'Zhip***7890',
          hasGeminiApiKey: true,
          geminiApiKeyMasked: 'AIza***7890',
          geminiModel: 'gemini-2.5-flash',
        },
        homeworkRadarEnabled: true,
        imWatcherEnabled: false,
      },
      '/api/assistant/state': {
        ok: true,
        readyCount: 3,
        totalSteps: 5,
        pendingCount: 2,
        alertCount: 1,
        badgeCount: 3,
        rateLimitedCount: 2,
        backupExportCount: 0,
        aiReady: true,
        aiProviderName: '智谱清言 BigModel（免费首选）',
        steps: [
          { id: 'account_login', index: 1, title: '登录超星账号', done: true, summary: '已在线', actionLabel: '去登录', actionTab: 'config' },
          { id: 'bark_notify', index: 4, title: '配置 Bark', done: false, summary: '待配置', actionLabel: '去配置', actionTab: 'config' },
        ],
        nextStep: { id: 'bark_notify', index: 4, title: '配置 Bark', done: false, summary: '待配置', actionLabel: '去配置', actionTab: 'config' },
        diagnostics: [
          {
            id: 'diag_rate_limit',
            level: 'warn',
            title: '近期触发限流退避（2 次）且未开严格课表',
            summary: '建议一键开启严格课表模式',
            actions: [{ label: '一键开启严格课表模式', kind: 'enable_strict_schedule', variant: 'primary' }],
          },
        ],
        lastUndo: null,
        quickCapsules: [{ label: '体检当前状态', text: '帮我体检一下当前配置状态' }],
      },
      '/api/academic/radar': {
        ok: true,
        enabled: true,
        lastScanAt: new Date().toISOString(),
        items: [
          {
            id: 'homework:2001:W1',
            kind: 'homework',
            courseName: '水力学',
            title: '第三章作业',
            dueAt: new Date(Date.now() + 2 * 3600000).toISOString(),
            remainingHours: 2,
            urgency: 'critical',
          },
        ],
      },
      '/api/ledger/summary': {
        ok: true,
        items: [
          {
            courseId: '2001',
            courseName: '水力学',
            totalCount: 3,
            successCount: 3,
            verifiedCount: 2,
            failedCount: 0,
            falseSuccessCount: 0,
            attendanceRate: 100,
            lastSignedAt: new Date().toISOString(),
            riskLevel: 'low',
            riskHint: '出勤稳定',
          },
        ],
      },
    };

    const vmSandbox: Record<string, any> = {
      window: {
        location: { origin: 'https://mock.local', search: '' },
        addEventListener: () => undefined,
        history: { replaceState: () => undefined },
      },
      document: {
        hidden: false,
        getElementById: getOrCreateEl,
        createElement: (tag: string) => new MockElement(tag),
        querySelectorAll: () => [],
        addEventListener: () => undefined,
        body: new MockElement('body'),
      },
      navigator: { clipboard: { writeText: async () => undefined } },
      EventSource: MockEventSource,
      fetch: async (url: string) => ({
        ok: true,
        status: 200,
        json: async () => mockApiResponses[url] || { ok: true },
      }),
      setTimeout: (fn: () => void) => {
        void fn;
        return 1;
      },
      clearTimeout: () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
      URL,
      URLSearchParams,
      Date,
      Math,
      JSON,
      Object,
      Array,
      Number,
      String,
      Boolean,
      isFinite,
      encodeURIComponent,
      Promise,
      console,
    };
    vmSandbox.window.document = vmSandbox.document;
    vmSandbox.globalThis = vmSandbox;
    vm.runInNewContext(inlineScript, vmSandbox, { timeout: 2000 });
    await new Promise((r) => setTimeout(r, 30));

    // 校验真渲染出了学业雷达、分课程出勤账本、新 AI 配置表单回填与向导助手抽屉 Chrome
    const radarDom = domById.get('academic-radar-list');
    assert.ok(radarDom && radarDom.children.length > 0, 'renderAcademicRadarAndLedger 必须无报错完成渲染');
    const ledgerDom = domById.get('course-ledger-list');
    assert.ok(ledgerDom && ledgerDom.children.length > 0, '分课程出勤账本必须无报错完成渲染');
    assert.strictEqual(domById.get('cfg-ai-provider')?.value, 'zhipu', 'renderConfigForm 必须正确回填 ai.provider');
    assert.strictEqual(domById.get('cfg-ai-chat-model')?.value, 'glm-4-flash', 'renderConfigForm 必须正确回填 ai.chatModel');
    assert.strictEqual(domById.get('cfg-ai-vision-model')?.value, 'glm-4v-flash', 'renderConfigForm 必须正确回填 ai.visionModel');
    assert.strictEqual(domById.get('assistant-fab-badge')?.textContent, '3', '向导助手角标必须正确渲染待办+告警数');
    assert.ok(
      html.includes('id="assistant-drawer" class="assistant-drawer"'),
      '向导助手抽屉初始 HTML 绝不能带 open 类'
    );
    assert.strictEqual(
      Boolean(domById.get('assistant-drawer')?.classList.contains('open')),
      false,
      '向导助手抽屉默认绝不能自动弹出'
    );
    // 模拟点击右下角向导助手按钮展开抽屉，验证欢迎气泡与关闭正常执行无异常
    const fabListeners = domById.get('assistant-fab')?.listeners?.click || [];
    assert.ok(fabListeners.length > 0, 'assistant-fab 必须绑定点击事件');
    fabListeners.forEach((fn) => fn());
    assert.strictEqual(
      Boolean(domById.get('assistant-drawer')?.classList.contains('open')),
      true,
      '点击向导助手按钮后应展开抽屉'
    );
    assert.ok((domById.get('assistant-messages')?.children.length || 0) > 0, '展开抽屉后应渲染欢迎气泡');
    assert.ok((domById.get('assistant-diag-list')?.children.length || 0) > 0, '异常自诊直修卡必须完成渲染');
    assert.ok((domById.get('assistant-capsules')?.children.length || 0) > 0, '快捷胶囊必须完成渲染');

    // 1.3 校验前端 Scriptable 代码引用的 data.nextClass.* 字段与后端真实返回完全一致
    const widgetFieldMatches = Array.from(inlineScript.matchAll(/data\.nextClass\.([a-zA-Z0-9_]+)/g)).map(
      (m) => m[1]
    );
    assert.ok(widgetFieldMatches.length > 0, '前端应包含 Scriptable nextClass 字段引用');
    const sampleNextClass = mockApiResponses['/api/overview'].nextWindow;
    for (const field of widgetFieldMatches) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(sampleNextClass, field),
        `Scriptable 代码引用了后端 nextClass 不存在的字段: ${field}`
      );
    }

    // 1.4 校验前端 SSE 订阅覆盖服务端关键推送事件
    for (const requiredEv of [
      'academic_radar_updated',
      'quick_intake',
      'classroom_activity',
      'im_sign_push',
      'backup_restored',
      'config_updated',
      'post_verify',
      'keepalive',
    ]) {
      assert.ok(
        subscribedSseEvents.includes(requiredEv),
        `前端 EventSource 漏订阅服务端事件: ${requiredEv}`
      );
    }
    // 1.5 校验向导助手移动端媒体查询位于基础样式之后且避开 iOS 安全区（防灵动岛遮挡与 Tab 栏压字）
    const baseDrawerIdx = html.indexOf('.assistant-drawer { display: none;');
    const mobileDrawerIdx = html.lastIndexOf('.assistant-drawer { left: 0;');
    assert.ok(baseDrawerIdx > 0 && mobileDrawerIdx > baseDrawerIdx, '移动端 .assistant-drawer 覆盖规则必须位于基础样式之后');
    assert.ok(
      html.slice(mobileDrawerIdx, mobileDrawerIdx + 260).includes('env(safe-area-inset-top)'),
      '移动端 .assistant-drawer 必须通过 env(safe-area-inset-top) 避开灵动岛与状态栏'
    );
    const baseFabIdx = html.indexOf('.assistant-fab { position: fixed;');
    const mobileFabIdx = html.lastIndexOf('.assistant-fab { right: 14px;');
    assert.ok(baseFabIdx > 0 && mobileFabIdx > baseFabIdx, '移动端 .assistant-fab 覆盖规则必须位于基础样式之后，避免压住底部 Tab 栏');
    console.log('  [PASS] 招式 1: PWA 内联 JS 真执行 + Scriptable 字段契约 + SSE 全事件覆盖 + 移动端安全区门禁通过');

    // =========================================================================
    // 招式 2：配置全字段跨重启 + 全写盘入口守恒测试
    // =========================================================================
    const testPhone = '13800009999';
    const fullConfig: PollConfig = {
      monitor: {
        delay: 3,
        presetAddress: [
          { lon: '116.404000', lat: '39.915000', address: '一号教学楼' },
          { lon: '116.405000', lat: '39.916000', address: '二号实验楼' },
        ],
        antiFirstPlace: { enabled: true, minSeconds: 8, maxSeconds: 25 },
      },
      mailing: { enabled: false, host: '', ssl: true, port: 465, user: '', pass: '', to: '' },
      bark: { enabled: true, serverUrl: 'https://api.day.app', deviceKey: 'MOCK_BARK_KEY_XYZ' },
      notifications: { bark: { enabled: true, serverUrl: 'https://api.day.app', deviceKey: 'MOCK_BARK_KEY_XYZ' } },
      schedule: { enabled: true, strictScheduleMode: true, termStartDate: '2026-03-02', windows: [] },
      multiAccount: { enabled: false, staggerMinSec: 3, staggerMaxSec: 18 },
      ai: {
        provider: 'zhipu',
        apiKey: 'ZhipuPersistTestKey999999',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        chatModel: 'glm-4-flash',
        visionModel: 'glm-4v-flash',
        geminiApiKey: 'AIzaSyPersistTestKey999999',
        geminiModel: 'gemini-2.5-flash',
      },
      homeworkRadar: { enabled: false, intervalHours: 12 },
      imWatcher: { enabled: true },
    };

    storeUser(testPhone, {
      phone: testPhone,
      alias: '主号',
      enabled: true,
      ...buildPersistableUserFields(fullConfig),
    });

    // 模拟冷重启重读
    let runtimeConfig = buildPollConfigFromUser(getStoredUser(testPhone));
    assert.strictEqual(runtimeConfig.ai?.provider, 'zhipu');
    assert.strictEqual(runtimeConfig.ai?.apiKey, 'ZhipuPersistTestKey999999');
    assert.strictEqual(runtimeConfig.ai?.baseUrl, 'https://open.bigmodel.cn/api/paas/v4');
    assert.strictEqual(runtimeConfig.ai?.chatModel, 'glm-4-flash');
    assert.strictEqual(runtimeConfig.ai?.visionModel, 'glm-4v-flash');
    assert.strictEqual(runtimeConfig.ai?.geminiApiKey, 'AIzaSyPersistTestKey999999');
    assert.strictEqual(runtimeConfig.homeworkRadar?.enabled, false);
    assert.strictEqual(runtimeConfig.imWatcher?.enabled, true);

    const signedManager = new SignedStoreManager({
      readPath: () => path.join(tmpDir, 'signed.json'),
      writePath: () => path.join(tmpDir, 'signed.json'),
    });
    const scheduleStore = new ScheduleStore({
      readPath: path.join(tmpDir, 'schedule-hints.json'),
      writePath: path.join(tmpDir, 'schedule-hints.json'),
    });
    const scheduleReminder = new ScheduleReminderManager({
      filePath: path.join(tmpDir, 'schedule-reminder-state.json'),
    });
    const scheduler = new AdaptiveScheduler({ scheduleStore, strictScheduleMode: true });
    const helperServer = new SignHelperServer(0);
    const postVerifier = new PostSignVerifier();
    const sentinel = new ProtocolDriftSentinel();
    const attendanceLedger = new AttendanceLedger({ filePath: path.join(tmpDir, 'sign-history.jsonl') });
    const homeworkRadar = new HomeworkRadar({ filePath: path.join(tmpDir, 'homework-radar.json') });

    const provider = createRuntimeDashboardProvider({
      version: 'v7.0.0',
      startedAt: Date.now(),
      getPrimaryPhone: () => testPhone,
      isRunning: () => true,
      getAccounts: () => [],
      getPrimaryConfig: () => runtimeConfig,
      onConfigUpdated: (next) => {
        runtimeConfig = next;
      },
      onBackupRestored: () => {
        signedManager.load();
        scheduleStore.reload();
        scheduleReminder.reload();
        attendanceLedger.reload();
        homeworkRadar.reload();
        runtimeConfig = buildPollConfigFromUser(getStoredUser(testPhone));
      },
      signedManager,
      helperServer,
      notifierHub: () => new NotifierHub([]),
      scheduler,
      scheduleStore,
      scheduleReminder,
      postVerifier,
      protocolSentinel: sentinel,
      attendanceLedger,
      homeworkRadar,
      getRecentSignRecords: () => [],
    });

    // 写盘入口 A：updateConfig 改无关项
    await provider.updateConfig({ signDelaySec: 5 });
    // 写盘入口 B：selectPresetAddress 切位置
    const selRes = await provider.selectPresetAddress!(1);
    assert.strictEqual(selRes.ok, true);
    // 写盘入口 C：模拟重登写盘
    const reloadedBeforeRelogin = buildPollConfigFromUser(getStoredUser(testPhone));
    storeUser(testPhone, {
      ...(getStoredUser(testPhone) || {}),
      phone: testPhone,
      ...buildPersistableUserFields(reloadedBeforeRelogin),
    });

    // 最终冷读校验零字段丢失
    const finalStored = buildPollConfigFromUser(getStoredUser(testPhone));
    assert.strictEqual(finalStored.ai?.provider, 'zhipu', 'ai.provider 不得在任何写盘入口丢失');
    assert.strictEqual(finalStored.ai?.apiKey, 'ZhipuPersistTestKey999999', 'ai.apiKey 不得在任何写盘入口丢失');
    assert.strictEqual(finalStored.ai?.baseUrl, 'https://open.bigmodel.cn/api/paas/v4', 'ai.baseUrl 不得丢失');
    assert.strictEqual(finalStored.ai?.chatModel, 'glm-4-flash', 'ai.chatModel 不得丢失');
    assert.strictEqual(finalStored.ai?.visionModel, 'glm-4v-flash', 'ai.visionModel 不得丢失');
    assert.strictEqual(finalStored.ai?.geminiApiKey, 'AIzaSyPersistTestKey999999', 'ai.geminiApiKey 不得在任何写盘入口丢失');
    assert.strictEqual(finalStored.homeworkRadar?.enabled, false, 'homeworkRadar 不得丢失');
    assert.strictEqual(finalStored.imWatcher?.enabled, true, 'imWatcher 不得丢失');
    assert.strictEqual(finalStored.monitor.presetAddress?.[0]?.address, '二号实验楼');
    console.log('  [PASS] 招式 2: 配置全字段跨重启 + 全写盘入口（updateConfig/selectPreset/重登）守恒通过');

    // =========================================================================
    // 招式 3：DATA_DIR 真文件名静态对齐 + 备份恢复防反覆盖 + KDF 安全边界
    // =========================================================================
    // 排除只读模型与单机运行态临时文件（如看板本机令牌与隧道进程文件，换机应重新生成）
    const nonBackupRuntimeFiles = new Set([
      'captcha.ort',
      'cpolar.yml',
      'cpolar.log',
      'tunnel.json',
      'dashboard-token.txt',
    ]);
    const discoveredRuntimeFiles = new Set<string>();
    const tsFiles = walkTsFiles(path.join(rootDir, 'src'));
    for (const filePath of tsFiles) {
      const src = fs.readFileSync(filePath, 'utf8');
      for (const m of src.matchAll(/resolveRuntime(?:Read|Write)Path\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        if (!nonBackupRuntimeFiles.has(m[1])) {
          discoveredRuntimeFiles.add(m[1]);
        }
      }
      // 也扫描 DEFAULT_*_FILENAME = 'xxx.json(l)' 常量
      for (const m of src.matchAll(/const\s+DEFAULT_[A-Z0-9_]*FILENAME\s*=\s*['"]([^'"]+)['"]/g)) {
        if (!nonBackupRuntimeFiles.has(m[1])) {
          discoveredRuntimeFiles.add(m[1]);
        }
      }
    }
    const allowSet = new Set<string>(ALLOWED_BACKUP_FILES);
    for (const fname of discoveredRuntimeFiles) {
      assert.ok(
        allowSet.has(fname),
        `发现运行时持久化文件 "${fname}" 未加入 backupSnapshot.ts 的 ALLOWED_BACKUP_FILES 白名单！`
      );
    }

    // 备份 -> 篡改磁盘和内存 -> 恢复并热重载 -> 立刻保存无关配置 -> 校验不被旧内存反覆盖
    const snapshotEnv = exportEncryptedDataDirBackup({
      passphrase: 'BlastRadiusPass!2026',
      appVersion: 'v7.0.0',
      dataDir: tmpDir,
    });
    assert.ok(snapshotEnv.fileNames.includes('storage.json'));

    await provider.updateConfig({ ai: { clearGeminiApiKey: true } });
    assert.strictEqual(runtimeConfig.ai?.geminiApiKey, undefined);

    const impRes = await provider.importEncryptedBackup!({
      passphrase: 'BlastRadiusPass!2026',
      envelope: snapshotEnv,
    });
    assert.strictEqual(impRes.ok, true);
    assert.strictEqual(runtimeConfig.ai?.geminiApiKey, 'AIzaSyPersistTestKey999999', 'onBackupRestored 必须热重载内存配置');

    // 恢复后立刻触发一次配置保存，确认不会用旧内存覆盖刚恢复的磁盘文件
    await provider.updateConfig({ signDelaySec: 9 });
    const afterSaveCheck = buildPollConfigFromUser(getStoredUser(testPhone));
    assert.strictEqual(afterSaveCheck.ai?.geminiApiKey, 'AIzaSyPersistTestKey999999', '恢复后保存配置绝不能反覆盖冲掉刚恢复的数据');

    // 恶意 KDF 参数拦截校验
    for (const badKdf of [
      { N: 1048576, r: 8, p: 1, keyLen: 32 }, // N 超上限 DoS
      { N: 12000, r: 8, p: 1, keyLen: 32 },   // N 非 2 的幂
      { N: 16384, r: 8, p: 1, keyLen: 64 },   // 非法 keyLen
      { N: 16384, r: 32, p: 1, keyLen: 32 },  // r 超限
      { N: 16384, r: 8, p: 8, keyLen: 32 },   // p 超限
    ]) {
      assert.throws(
        () => decryptBackupSnapshot({ ...snapshotEnv, kdfParams: badKdf }, 'BlastRadiusPass!2026'),
        /KDF 参数非法/
      );
    }
    console.log('  [PASS] 招式 3: DATA_DIR 文件名静态对齐 + 备份热重载防反覆盖 + KDF 安全边界通过');

    // =========================================================================
    // 招式 4：持久化类“多次变更 -> 销毁实例 -> 冷重启重载”幂等测试（防双倍计数）
    // =========================================================================
    const ledgerFile = path.join(tmpDir, 'idempotent-history.jsonl');
    const l1 = new AttendanceLedger({ filePath: ledgerFile });
    l1.append({
      activeId: 'dup_1',
      accountKey: 'u1',
      accountLabel: '主号',
      courseId: '2001',
      classId: '3001',
      courseName: '水力学',
      signType: '普通签到',
      signedAt: new Date().toISOString(),
      status: 'success',
      resultText: 'success',
    });
    l1.recordVerifyOutcome({ activeId: 'dup_1', accountKey: 'u1', outcome: 'VERIFIED' });
    l1.append({
      activeId: 'dup_2',
      accountKey: 'u1',
      accountLabel: '主号',
      courseId: '2001',
      classId: '3001',
      courseName: '水力学',
      signType: '位置签到',
      signedAt: new Date().toISOString(),
      status: 'success',
      resultText: 'success',
    });
    l1.recordVerifyOutcome({ activeId: 'dup_2', accountKey: 'u1', outcome: 'FALSE_SUCCESS' });

    const beforeRestartSummary = l1.getCourseSummaries();
    const beforeEntriesLen = l1.getRecentEntries().length;

    // 销毁实例并冷重启重载
    const l2 = new AttendanceLedger({ filePath: ledgerFile });
    const afterRestartSummary = l2.getCourseSummaries();
    assert.strictEqual(l2.getRecentEntries().length, beforeEntriesLen, '重启后记录数不得翻倍');
    assert.strictEqual(afterRestartSummary[0].totalCount, beforeRestartSummary[0].totalCount, '重启后 totalCount 不得翻倍');
    assert.strictEqual(afterRestartSummary[0].successCount, beforeRestartSummary[0].successCount);
    assert.strictEqual(afterRestartSummary[0].verifiedCount, beforeRestartSummary[0].verifiedCount);
    assert.strictEqual(afterRestartSummary[0].falseSuccessCount, beforeRestartSummary[0].falseSuccessCount);
    console.log('  [PASS] 招式 4: AttendanceLedger 追加写 -> 冷重启重载幂等无翻倍通过');

    // =========================================================================
    // 招式 5：真实二维码 PNG 无 Mock 往返解码 + 前端真实资产导出对齐测试
    // =========================================================================
    const originalQrText = 'SIGNIN:aid=20261231&source=15&Code=20261231&enc=CAFEBABE12345678';
    const realQrSample = generateRealQrSample(originalQrText);
    const decodedQrText = decodeQrFromImageBuffer(realQrSample.png);
    assert.strictEqual(decodedQrText, originalQrText, '真实二维码 PNG 无 Mock 解码必须 100% 还原原文');

    // 5.2 前端真实资产对齐：模拟 iPhone Safari（无 BarcodeDetector、仅加载真实 src/assets/qr-decoder.min.js）
    const qrAssetCode = fs.readFileSync(path.join(rootDir, 'src', 'assets', 'qr-decoder.min.js'), 'utf8');
    const instrumentedInlineScript = inlineScript.replace(
      /\}\)\(\);\s*$/,
      'window.__stage12QrHooks = { ensureQrDecoderLoaded: ensureQrDecoderLoaded, decodeCanvasQr: decodeCanvasQr, decodeCanvasWithJsQr: decodeCanvasWithJsQr };\n})();'
    );
    assert.ok(
      instrumentedInlineScript.includes('__stage12QrHooks'),
      '应成功注入前端二维码解码测试钩子'
    );
    const safariDomById = new Map<string, MockElement>();
    const safariHead = new MockElement('head');
    const safariSandbox: Record<string, any> = {
      window: {
        location: { origin: 'http://127.0.0.1:5058', href: 'http://127.0.0.1:5058/', search: '', pathname: '/' },
        history: { replaceState: () => undefined },
        localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
        addEventListener: () => undefined,
        matchMedia: () => ({ matches: false }),
      },
      document: {
        hidden: false,
        cookie: '',
        documentElement: new MockElement('html'),
        getElementById: (id: string) => {
          if (!safariDomById.has(id)) {
            safariDomById.set(id, new MockElement('div'));
          }
          return safariDomById.get(id)!;
        },
        createElement: (tag: string) => new MockElement(tag),
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => undefined,
        head: safariHead,
        body: new MockElement('body'),
      },
      navigator: { clipboard: { writeText: async () => undefined } },
      EventSource: MockEventSource,
      fetch: async (url: string) => ({
        ok: true,
        status: 200,
        json: async () => mockApiResponses[url] || { ok: true },
      }),
      setTimeout: () => 1,
      clearTimeout: () => undefined,
      setInterval: () => 1,
      clearInterval: () => undefined,
      URL,
      URLSearchParams,
      Uint8ClampedArray,
      Uint8Array,
      Int32Array,
      Float64Array,
      Date,
      Math,
      JSON,
      Object,
      Array,
      Number,
      String,
      Boolean,
      Error,
      TypeError,
      RangeError,
      RegExp,
      Map,
      Set,
      isFinite,
      encodeURIComponent,
      Promise,
      console,
    };
    safariSandbox.window.document = safariSandbox.document;
    safariSandbox.window.window = safariSandbox.window;
    safariSandbox.window.self = safariSandbox.window;
    safariSandbox.self = safariSandbox.window;
    safariSandbox.globalThis = safariSandbox.window;
    safariHead.appendChild = (node: any) => {
      safariHead.children.push(node);
      if (node && node.tagName === 'SCRIPT' && node.src === '/assets/qr-decoder.min.js') {
        vm.runInNewContext(qrAssetCode, safariSandbox, { timeout: 2000 });
        if (typeof node.onload === 'function') {
          node.onload();
        }
      }
      return node;
    };
    vm.runInNewContext(instrumentedInlineScript, safariSandbox, { timeout: 2000 });
    const qrHooks = safariSandbox.window.__stage12QrHooks;
    assert.ok(qrHooks, '应暴露前端二维码解码函数');
    const loadedOk = await qrHooks.ensureQrDecoderLoaded();
    assert.strictEqual(loadedOk, true, '加载真实 qr-decoder.min.js 后 ensureQrDecoderLoaded 必须返回 true');
    assert.strictEqual(typeof safariSandbox.window.QRDecoder, 'function', '真实静态脚本应挂载 window.QRDecoder');
    assert.strictEqual(typeof safariSandbox.window.jsQR, 'undefined', '验证未依赖不存在的 window.jsQR');
    const mockQrCanvas = {
      width: realQrSample.width,
      height: realQrSample.height,
      getContext: () => ({
        getImageData: () => ({
          data: realQrSample.rgba,
          width: realQrSample.width,
          height: realQrSample.height,
        }),
      }),
    };
    const frontendDecoded = await qrHooks.decodeCanvasQr(mockQrCanvas);
    assert.strictEqual(
      frontendDecoded,
      originalQrText,
      '无 BarcodeDetector 的 iPhone Safari 环境下，ui.ts 前端解码必须用真实 qr-decoder.min.js 100% 解出原文'
    );
    console.log('  [PASS] 招式 5: 服务端+前端真实 qr-decoder.min.js 无 Mock 往返解码 100% 还原通过');

    // =========================================================================
    // 招式 6：strictIdle 跨模块互斥集成测试（严格 0 请求红线）
    // =========================================================================
    let outboundHttpCount = 0;
    let outboundWsCount = 0;
    setRequestMockHandler(async () => {
      outboundHttpCount += 1;
      return { statusCode: 200, headers: {}, data: '{}' };
    });

    class CountingWs {
      public readyState = 1;
      constructor() {
        outboundWsCount += 1;
      }
      send() {}
      close() {}
      addEventListener() {}
    }

    const strictStore = new ScheduleStore({
      readPath: path.join(tmpDir, 'strict-schedule.json'),
      writePath: path.join(tmpDir, 'strict-schedule.json'),
    });
    // 只配周一 08:00-09:40 热窗
    strictStore.setManualWindows([
      { courseId: '2001', courseName: '水力学', weekday: 1, startMinute: 480, endMinute: 580 },
    ]);
    const strictScheduler = new AdaptiveScheduler({
      scheduleStore: strictStore,
      strictScheduleMode: true,
    });
    const strictRadar = new HomeworkRadar({
      filePath: path.join(tmpDir, 'strict-radar.json'),
      enabled: true,
    });
    const strictIm = new ChaoxingImWatcher({
      accountKey: 'u1',
      cookies: { _uid: '1', _d: 'd', uf: 'u', vc3: 'v' },
      enabled: true,
      webSocketCtor: CountingWs as any,
      credentialsLoader: async () => {
        outboundHttpCount += 1;
        return { tuid: '1', token: 't', appKey: 'a', wsUrl: 'wss://mock' };
      },
      onSignPush: () => undefined,
    });
    const strictRunner = new PollRunner({
      realname: '测试',
      params: { _uid: '1', fid: '1', _d: 'd', uf: 'u', vc3: 'v', lv: '1', pid: '1', refer: '', _blank: '', t: true },
      config: fullConfig,
      signedManager,
      helperServer,
      taskRunner: new AsyncTaskRunner({ maxConcurrency: 2 }),
      onAuthFailure: () => undefined,
      courseIntervalMs: 0,
    });

    const idleCourses: CourseType[] = [{ courseId: '2001', classId: '3001', courseName: '水力学' }];
    // 2026-03-04 周三 15:00 北京时间（严格不在周一 08:00-09:40 热窗内）
    const offWindowTime = new Date('2026-03-04T07:00:00.000Z');
    for (let tick = 0; tick < 5; tick++) {
      const plan = strictScheduler.planNextTick(idleCourses, new Date(offWindowTime.getTime() + tick * 60000));
      assert.strictEqual(plan.strictIdle, true);
      assert.strictEqual(plan.coursesToPoll.length, 0);
      strictIm.setStrictIdlePaused(plan.strictIdle);
      if (!plan.strictIdle) {
        await strictIm.start();
        await strictRadar.scan([], { force: false });
      }
      if (plan.coursesToPoll.length > 0) {
        await strictRunner.runSingleRound(plan.coursesToPoll);
      }
    }
    strictIm.stop();
    assert.strictEqual(outboundHttpCount, 0, 'strictIdle 静默待机期内 HTTP 请求总数必须严格为 0');
    assert.strictEqual(outboundWsCount, 0, 'strictIdle 静默待机期内 WebSocket 连接尝试数必须严格为 0');
    console.log('  [PASS] 招式 6: strictIdle 跨模块（调度+轮询+学业雷达+IM）严格 0 请求红线通过');

    // =========================================================================
    // 招式 7：可拖动自动隐藏悬浮球契约 + 云端一键更新 SelfUpdater 与 API 鉴权门禁
    // =========================================================================
    assert.ok(html.includes('cx_assistant_fab_pos_v1'), 'PWA 必须持久化向导助手悬浮球位置与隐藏状态');
    assert.ok(html.includes('is-docked') && html.includes('assistant-hide-fab') && html.includes('btn-assistant-restore'), 'PWA 必须具备自动贴边隐藏与彻底隐藏/顶栏唤回机制');
    assert.ok(html.includes('btn-check-update') && html.includes('btn-run-self-update'), 'PWA 设置页必须包含云端版本检查与一键更新重启入口');

    const fakeRepoDir = path.join(tmpDir, 'fake-repo');
    fs.mkdirSync(path.join(fakeRepoDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(fakeRepoDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(fakeRepoDir, 'scripts', 'instabox-start.sh'), '#!/usr/bin/env bash\necho ok\n', 'utf8');

    const spawnedCalls: Array<{ scriptPath: string; repoDir: string; logPath: string }> = [];
    const mockExecGit = async (args: string[]) => {
      if (args[0] === 'rev-parse' && args[2] === 'HEAD') return { stdout: '18f2e10\n', stderr: '' };
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return { stdout: 'main\n', stderr: '' };
      if (args[0] === 'fetch') return { stdout: '', stderr: '' };
      if (args[0] === 'rev-parse' && args[2] === 'origin/main') return { stdout: 'abcdef9\n', stderr: '' };
      if (args[0] === 'rev-list') return { stdout: '2\n', stderr: '' };
      if (args[0] === 'log') return { stdout: 'abcdef9 feat: one-click self update\n1234567 fix: mobile fab\n', stderr: '' };
      return { stdout: '', stderr: '' };
    };

    // Windows 平台必须安全拦截自动重启
    const winUpdater = new SelfUpdater({
      version: 'v7.1.0',
      repoDir: fakeRepoDir,
      dataDir: tmpDir,
      platform: 'win32',
      execGit: mockExecGit,
      spawnUpdateScript: () => {
        throw new Error('Windows 不应触发 bash 重启脚本');
      },
    });
    const winStatus = await winUpdater.getStatus({ fetchRemote: true });
    assert.strictEqual(winStatus.supported, true);
    assert.strictEqual(winStatus.canAutoRestart, false);
    assert.strictEqual(winStatus.behindCount, 2);
    const winTrig = await winUpdater.triggerSelfUpdate();
    assert.strictEqual(winTrig.ok, false);
    assert.strictEqual(winTrig.started, false);

    // Linux / InstaBox 环境支持检查、安全触发与防重复提交
    const linuxUpdater = new SelfUpdater({
      version: 'v7.1.0',
      repoDir: fakeRepoDir,
      dataDir: tmpDir,
      platform: 'linux',
      execGit: mockExecGit,
      spawnUpdateScript: (scriptPath, repoDir, logPath) => {
        spawnedCalls.push({ scriptPath, repoDir, logPath });
      },
    });
    const linuxStatus = await linuxUpdater.getStatus({ fetchRemote: true });
    assert.strictEqual(linuxStatus.canAutoRestart, true);
    assert.strictEqual(linuxStatus.hasUpdate, true);
    assert.strictEqual(linuxStatus.commitsAheadSummary.length, 2);

    const apiServer = new LocalDashboardServer({
      host: '127.0.0.1',
      port: 0,
      bootToken: 'test-update-boot-token-123456',
      provider: {
        ...provider,
        getSystemUpdateStatus: (opts) => linuxUpdater.getStatus(opts),
        triggerSystemSelfUpdate: () => linuxUpdater.triggerSelfUpdate(),
      },
    });
    const startedApi = await apiServer.start();
    try {
      const base = `http://127.0.0.1:${startedApi.port}`;
      // 未鉴权必须 401
      const unauthRes = await fetch(`${base}/api/system/update-status`);
      assert.strictEqual(unauthRes.status, 401, '未鉴权访问 /api/system/update-status 必须返回 401');

      const authHeaders = { 'X-Dashboard-Token': 'test-update-boot-token-123456', 'Content-Type': 'application/json' };
      // 缺少 confirm: true 必须 400
      const noConfirmRes = await fetch(`${base}/api/system/self-update`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      assert.strictEqual(noConfirmRes.status, 400, '缺少 confirm: true 必须拒绝执行自更新');
      assert.strictEqual(spawnedCalls.length, 0);

      // 合法鉴权 + confirm: true 触发成功
      const okTriggerRes = await fetch(`${base}/api/system/self-update`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ confirm: true }),
      });
      assert.strictEqual(okTriggerRes.status, 200);
      const okTriggerJson = (await okTriggerRes.json()) as any;
      assert.strictEqual(okTriggerJson.ok, true);
      assert.strictEqual(okTriggerJson.started, true);
      assert.strictEqual(spawnedCalls.length, 1);

      // 重复触发必须被状态锁安全拦截
      const dupTriggerRes = await fetch(`${base}/api/system/self-update`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ confirm: true }),
      });
      assert.strictEqual(dupTriggerRes.status, 400);
      assert.strictEqual(spawnedCalls.length, 1);

      // 招式 8：小白说明书与大白话更新通告 API 鉴权、405、合法跳转目标与友好更新摘要门禁
      const unauthManualRes = await fetch(`${base}/api/system/manual`);
      assert.strictEqual(unauthManualRes.status, 401, '未鉴权访问 /api/system/manual 必须返回 401');
      const badMethodManualRes = await fetch(`${base}/api/system/manual`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      assert.strictEqual(badMethodManualRes.status, 405, 'POST /api/system/manual 必须返回 405');
      const okManualRes = await fetch(`${base}/api/system/manual`, { headers: authHeaders });
      assert.strictEqual(okManualRes.status, 200);
      const manualJson = (await okManualRes.json()) as ReturnType<typeof getUserManualPayload>;
      assert.strictEqual(manualJson.ok, true);
      assert.ok(manualJson.latestRelease && manualJson.latestRelease.highlights.length >= 2, '最新更新通告必须包含大白话亮点');
      assert.ok(manualJson.guideSections.length >= 4, '小白说明书必须包含 4 大核心板块');
      const validManualTargets = new Set(['overview', 'quick', 'records', 'schedule', 'config', 'assistant']);
      for (const sec of manualJson.guideSections) {
        for (const item of sec.items) {
          if (item.actionTarget) {
            assert.ok(validManualTargets.has(item.actionTarget), `说明书跳转目标非法: ${item.actionTarget}`);
          }
        }
      }
      const friendlyList = humanizeCommitSummaries(['c6727cf feat(v7.1.1): draggable auto-hide assistant fab and one-click cloud self-updater']);
      assert.ok(friendlyList.length === 1 && friendlyList[0].includes('v7.1.1'), '英文 commit 摘要必须正确转为大白话');
      assert.ok(
        html.includes('btn-open-manual') && html.includes('release-notice-banner') && html.includes('cx_seen_release_ver_v1'),
        'PWA 必须包含说明书弹窗入口与升级后大白话公告横幅'
      );
    } finally {
      await apiServer.stop();
    }

    // 7.2 P0 防回归：self-update.log 明文 Token 必须被强制脱敏
    const dirtyLogDir = path.join(tmpDir, 'updater-redact-test');
    fs.mkdirSync(dirtyLogDir, { recursive: true });
    const leakToken = 'LEAK_SECRET_TOKEN_AABBCCDD11223344';
    fs.writeFileSync(
      path.join(dirtyLogDir, 'self-update.log'),
      [
        '[UPDATE] 打包完成，正在平滑重启服务...',
        `   https://example.instabox.test/?token=${leakToken}`,
        `DASHBOARD_ACCESS_TOKEN=${leakToken}`,
      ].join('\n'),
      'utf8'
    );
    const redactUpdater = new SelfUpdater({
      version: 'v7.1.0',
      repoDir: fakeRepoDir,
      dataDir: dirtyLogDir,
      platform: 'linux',
      execGit: mockExecGit,
      spawnUpdateScript: () => {},
    });
    const redactStatus = await redactUpdater.getStatus({ fetchRemote: false });
    assert.ok(redactStatus.recentLogs.length >= 2, '应读取到更新日志');
    assert.ok(
      redactStatus.recentLogs.every((line) => !line.includes(leakToken)),
      'recentLogs 绝不能包含明文 DASHBOARD_ACCESS_TOKEN 或 URL token'
    );

    // 7.3 P0 防回归：后台脚本失败退出（exit 1）必须自动解锁，允许再次重试
    let exitCallback: ((code: number | null, signal: NodeJS.Signals | null, err?: Error) => void) | null = null;
    const failUnlockUpdater = new SelfUpdater({
      version: 'v7.1.0',
      repoDir: fakeRepoDir,
      dataDir: dirtyLogDir,
      platform: 'linux',
      execGit: mockExecGit,
      spawnUpdateScript: () => ({
        onExit: (cb) => {
          exitCallback = cb;
        },
      }),
    });
    const firstFailTry = await failUnlockUpdater.triggerSelfUpdate();
    assert.strictEqual(firstFailTry.ok, true);
    assert.strictEqual(firstFailTry.status.state, 'restarting');
    assert.ok(exitCallback, '应注册子进程退出回调');
    (exitCallback as (code: number | null, signal: NodeJS.Signals | null) => void)(1, null);
    const afterFailStatus = await failUnlockUpdater.getStatus({ fetchRemote: false });
    assert.strictEqual(afterFailStatus.state, 'failed', '更新脚本 exit 1 后必须解锁为 failed');
    const retryAfterFail = await failUnlockUpdater.triggerSelfUpdate();
    assert.strictEqual(retryAfterFail.ok, true, '解锁后必须允许再次触发更新');

    // 7.4 P0 防回归：无退出回调且超过 staleLockMs 时必须自动解锁防永久死锁
    const timeoutUnlockUpdater = new SelfUpdater({
      version: 'v7.1.0',
      repoDir: fakeRepoDir,
      dataDir: dirtyLogDir,
      platform: 'linux',
      staleLockMs: 20,
      execGit: mockExecGit,
      spawnUpdateScript: () => {},
    });
    const timeoutTry1 = await timeoutUnlockUpdater.triggerSelfUpdate();
    assert.strictEqual(timeoutTry1.ok, true);
    await new Promise((r) => setTimeout(r, 35));
    const afterTimeoutStatus = await timeoutUnlockUpdater.getStatus({ fetchRemote: false });
    assert.strictEqual(afterTimeoutStatus.state, 'failed', '超过 staleLockMs 后必须自动解锁为 failed');
    const timeoutTry2 = await timeoutUnlockUpdater.triggerSelfUpdate();
    assert.strictEqual(timeoutTry2.ok, true, '超时解锁后必须允许重新触发更新');

    console.log('  [PASS] 招式 7: 可拖动自动隐藏悬浮球 + 云端一键更新 SelfUpdater 与 API 鉴权门禁通过');

    console.log('=== Stage 12 爆炸半径 7 大真路径反查门禁全部通过 ===');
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
