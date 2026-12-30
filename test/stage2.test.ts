import assert from 'assert';
import crypto from 'crypto';
import zlib from 'zlib';
import { PostSignVerifier, PostVerifyRecord } from '../src/core/postVerifier';
import {
  DriftAlert,
  KNOWN_PPT_INFO_KEYS,
  KNOWN_SIGN_RESPONSE_PATTERNS,
  ProtocolDriftSentinel,
  sanitizeUrlToHostPath,
} from '../src/core/protocolSentinel';
import { PreSignStatus } from '../src/protocol/actions/activity';
import {
  AntiFirstPlaceConfig,
  computeAntiFirstPlaceDelayMs,
  gaussianJitterLocation,
  mutateImageRealistic,
  mutateJpegWithRealisticExif,
  parseJpegExifMeta,
} from '../src/protocol/realism';

interface TestCase {
  name: string;
  fn: () => void | Promise<void>;
}

const tests: TestCase[] = [];

function test(name: string, fn: () => void | Promise<void>): void {
  tests.push({ name, fn });
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildMinimalJpegWithDqtAndCxCom(): Buffer {
  // SOI
  const soi = Buffer.from([0xff, 0xd8]);

  // APP0 JFIF
  const app0Payload = Buffer.from([
    0x4a, 0x46, 0x49, 0x46, 0x00, // "JFIF\0"
    0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  ]);
  const app0 = Buffer.alloc(4 + app0Payload.length);
  app0[0] = 0xff;
  app0[1] = 0xe0;
  app0.writeUInt16BE(app0Payload.length + 2, 2);
  app0Payload.copy(app0, 4);

  // 旧版待清除的 cx_ COM 段
  const cxComment = Buffer.from('cx_1700000000000_deadbeef1234', 'ascii');
  const comSeg = Buffer.alloc(4 + cxComment.length);
  comSeg[0] = 0xff;
  comSeg[1] = 0xfe;
  comSeg.writeUInt16BE(cxComment.length + 2, 2);
  cxComment.copy(comSeg, 4);

  // 普通非 cx_ COM 段（验证只清除 cx_ 而不误伤无关结构或可安全解析）
  const normalComment = Buffer.from('camera_sample', 'ascii');
  const normalComSeg = Buffer.alloc(4 + normalComment.length);
  normalComSeg[0] = 0xff;
  normalComSeg[1] = 0xfe;
  normalComSeg.writeUInt16BE(normalComment.length + 2, 2);
  normalComment.copy(normalComSeg, 4);

  // DQT（8-bit 精度 64 字节量化表）
  const dqtTable = Buffer.alloc(65);
  dqtTable[0] = 0x00; // Pq=0 (8-bit), Tq=0
  for (let i = 0; i < 64; i++) {
    dqtTable[1 + i] = Math.min(250, 16 + i * 2);
  }
  const dqt = Buffer.alloc(4 + dqtTable.length);
  dqt[0] = 0xff;
  dqt[1] = 0xdb;
  dqt.writeUInt16BE(dqtTable.length + 2, 2);
  dqtTable.copy(dqt, 4);

  // SOF0 最小帧头 (16x16)
  const sof0 = Buffer.from([
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00,
  ]);

  // SOS + 极简熵编码数据 + EOI
  const sosAndEnd = Buffer.from([
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    0x7f, 0x00, 0xd1, 0x22,
    0xff, 0xd9,
  ]);

  return Buffer.concat([soi, app0, comSeg, normalComSeg, dqt, sof0, sosAndEnd]);
}

function makeCrc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(makeCrc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function buildMinimalPng(width = 40, height = 40): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = 2; // RGB
  const stride = width * 3;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    for (let x = 0; x < stride; x++) {
      raw[y * (stride + 1) + 1 + x] = (x + y * 3) & 0xff;
    }
  }
  const idat = zlib.deflateSync(raw);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function parseExifDateToLocalMs(exifStr: string): number {
  const m = exifStr.match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
  assert(m, `Exif 时间格式非法: ${exifStr}`);
  return new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6])
  ).getTime();
}

// ==================== 1. 高斯定位偏移测试 ====================

test('gaussianJitterLocation: 无效输入返回 null，disableJitter 返回零偏移与合理海拔/精度', () => {
  assert.strictEqual(gaussianJitterLocation({ lat: '', lon: '116.4' }), null);
  assert.strictEqual(gaussianJitterLocation({ lat: -1, lon: -1 }), null);
  assert.strictEqual(gaussianJitterLocation({ lat: 'abc', lon: '116.4' }), null);

  const exact = gaussianJitterLocation(
    { lat: 34.784512, lon: 113.792341, address: '测试教学楼' },
    { disableJitter: true, baseAltitude: 85 }
  );
  assert(exact, '有效坐标应返回对象');
  assert.strictEqual(exact.latitudeStr, '34.784512');
  assert.strictEqual(exact.longitudeStr, '113.792341');
  assert.strictEqual(exact.offsetMeters, 0);
  assert.strictEqual(exact.address, '测试教学楼');
  assert(/^\d+\.\d$/.test(exact.altitudeStr), `海拔应保留1位小数: ${exact.altitudeStr}`);
  assert(exact.altitude >= 83.2 && exact.altitude <= 86.8, `海拔应在 baseAltitude±1.8m 内: ${exact.altitude}`);
  assert(Number.isInteger(exact.accuracyMeters) && exact.accuracyMeters >= 5 && exact.accuracyMeters <= 18);
});

test('gaussianJitterLocation: 常规模式 [3m, 15m]、tightened [0.5m, 3.5m] 与 locationRange 上限夹紧', () => {
  const baseLat = 34.7845;
  const baseLon = 113.7923;
  const cosLat = Math.cos((baseLat * Math.PI) / 180);

  let sumDist = 0;
  const altitudes = new Set<string>();
  for (let i = 0; i < 400; i++) {
    const pos = gaussianJitterLocation({ lat: baseLat, lon: baseLon, address: '主楼' });
    assert(pos);
    const northM = (pos.latitude - baseLat) * 111320;
    const eastM = (pos.longitude - baseLon) * 111320 * cosLat;
    const actualDist = Math.hypot(eastM, northM);
    assert(
      pos.offsetMeters >= 3 - 1e-6 && pos.offsetMeters <= 15 + 1e-6,
      `常规偏移越界: ${pos.offsetMeters}`
    );
    // 保留 6 位小数约引入 <= 0.15m 量化误差
    assert(actualDist >= 2.7 && actualDist <= 15.3, `实际经纬度反算距离越界: ${actualDist}`);
    assert(pos.altitude >= 58.0 && pos.altitude <= 112.0, `默认海拔越界: ${pos.altitude}`);
    assert(pos.accuracyMeters >= 5 && pos.accuracyMeters <= 18);
    altitudes.add(pos.altitudeStr);
    sumDist += pos.offsetMeters;
  }
  const avgDist = sumDist / 400;
  assert(avgDist > 4.5 && avgDist < 12.0, `高斯分布平均偏移异常: ${avgDist}`);
  assert(altitudes.size > 20, '海拔应动态浮动而不是写死常量');

  // locationRange 夹紧：locationRange = 10 -> 上限 = min(15, max(2, 4.5)) = 4.5m
  for (let i = 0; i < 150; i++) {
    const pos = gaussianJitterLocation(
      { lat: baseLat, lon: baseLon },
      { locationRange: 10 }
    );
    assert(pos);
    assert(pos.offsetMeters >= 3 - 1e-6 && pos.offsetMeters <= 4.5 + 1e-6, `小范围夹紧越界: ${pos.offsetMeters}`);
  }

  // 极小 locationRange = 3 -> 上限 = 2m，且自动夹紧下限不报错
  for (let i = 0; i < 50; i++) {
    const pos = gaussianJitterLocation(
      { lat: baseLat, lon: baseLon },
      { locationRange: 3 }
    );
    assert(pos);
    assert(pos.offsetMeters <= 2 + 1e-6 && pos.offsetMeters > 0, `极小范围夹紧越界: ${pos.offsetMeters}`);
  }

  // tightened: true 收紧至 [0.5m, 3.5m]
  for (let i = 0; i < 200; i++) {
    const pos = gaussianJitterLocation(
      { lat: baseLat, lon: baseLon },
      { tightened: true }
    );
    assert(pos);
    assert(
      pos.offsetMeters >= 0.5 - 1e-6 && pos.offsetMeters <= 3.5 + 1e-6,
      `tightened 模式偏移越界: ${pos.offsetMeters}`
    );
  }
});

test('gaussianJitterLocation: 经度偏移严格按 cos(lat) 地球曲率修正', () => {
  const makeFixedRng = () => {
    const seq = [0.25, 0.0, 0.5, 0.5, 0.5]; // u2 = 0 -> cos(0)=1, sin(0)=0 -> 纯正东偏移
    let idx = 0;
    return () => seq[idx++ % seq.length];
  };

  const equator = gaussianJitterLocation(
    { lat: 0, lon: 116.0 },
    { rng: makeFixedRng() }
  );
  const lat60 = gaussianJitterLocation(
    { lat: 60, lon: 116.0 },
    { rng: makeFixedRng() }
  );
  assert(equator && lat60);

  const dLonEq = Math.abs(equator.longitude - 116.0);
  const dLon60 = Math.abs(lat60.longitude - 116.0);
  assert(dLonEq > 0, '赤道经度偏移应大于 0');
  const ratio = dLon60 / dLonEq;
  // cos(60°) = 0.5，因此同米数正东偏移在 60° 纬度的经度差应为赤道的 2 倍
  assert(Math.abs(ratio - 2.0) < 0.05, `60°纬度经度曲率修正比例异常: ${ratio}`);
});

// ==================== 2. JPEG Exif 注入/解析与逼真变异测试 ====================

test('mutateJpegWithRealisticExif & parseJpegExifMeta: 标准设备 Exif、拍照时间回拨、清除 cx_、唯一哈希', () => {
  const srcJpeg = buildMinimalJpegWithDqtAndCxCom();
  const beforeMeta = parseJpegExifMeta(srcJpeg);
  assert.strictEqual(beforeMeta.isJpeg, true);
  assert.strictEqual(beforeMeta.hasExif, false);
  assert.strictEqual(beforeMeta.hasCxComment, true);

  const fixedNow = new Date(2026, 11, 30, 10, 20, 30).getTime();
  const profile = { deviceModel: '24129PN74C' }; // Xiaomi

  const out1 = mutateJpegWithRealisticExif(srcJpeg, profile, fixedNow);
  const meta1 = parseJpegExifMeta(out1);
  assert.strictEqual(meta1.isJpeg, true);
  assert.strictEqual(meta1.hasExif, true);
  assert.strictEqual(meta1.make, 'Xiaomi');
  assert.strictEqual(meta1.model, '24129PN74C');
  assert.strictEqual(meta1.orientation, 1);
  assert(meta1.dateTime, '应写入 IFD0 DateTime');
  assert(meta1.dateTimeOriginal, '应写入 Exif DateTimeOriginal');
  assert(meta1.createDate, '应写入 Exif CreateDate');
  assert.strictEqual(meta1.dateTimeOriginal, meta1.createDate);
  assert.strictEqual(meta1.hasCxComment, false, '应彻底移除原有 cx_ COM 段且绝不写入新 cx_');
  assert.strictEqual(out1.includes(Buffer.from('cx_', 'ascii')), false, '输出字节中不应残留 cx_ 特征');

  const capturedMs = parseExifDateToLocalMs(meta1.dateTimeOriginal);
  const diffSec = (fixedNow - capturedMs) / 1000;
  assert(diffSec >= 1 && diffSec <= 3, `拍照时间应回拨 1~3 秒，实际回拨 ${diffSec}s`);

  // 验证多机型品牌映射一致性
  const huaweiOut = mutateJpegWithRealisticExif(srcJpeg, { deviceModel: 'ALN-AL00' }, fixedNow);
  const huaweiMeta = parseJpegExifMeta(huaweiOut);
  assert.strictEqual(huaweiMeta.make, 'HUAWEI');
  assert.strictEqual(huaweiMeta.model, 'ALN-AL00');

  const vivoOut = mutateJpegWithRealisticExif(srcJpeg, { deviceModel: 'V2405A' }, fixedNow);
  const vivoMeta = parseJpegExifMeta(vivoOut);
  assert.strictEqual(vivoMeta.make, 'vivo');
  assert.strictEqual(vivoMeta.model, 'V2405A');

  // 验证连续 20 次同时间戳输出哈希 100% 唯一且区别于原图
  const hashes = new Set<string>();
  const srcHash = sha256(srcJpeg);
  for (let i = 0; i < 20; i++) {
    const mutated = mutateImageRealistic(srcJpeg, profile, fixedNow);
    const h = sha256(mutated);
    assert.notStrictEqual(h, srcHash, '变异后哈希不应与原图相同');
    assert.strictEqual(hashes.has(h), false, `第 ${i + 1} 次出现重复哈希`);
    hashes.add(h);
  }
});

test('mutateImageRealistic: PNG 调用零依赖无损/轻度像素变异并刷新哈希', () => {
  const png = buildMinimalPng(40, 40);
  const out = mutateImageRealistic(png, { deviceModel: 'V2405A' });
  assert.strictEqual(out[0], 0x89);
  assert.strictEqual(out[1], 0x50);
  assert.strictEqual(out[2], 0x4e);
  assert.strictEqual(out[3], 0x47);
  assert.notStrictEqual(sha256(out), sha256(png), 'PNG 变异后 SHA-256 应刷新');
});

// ==================== 3. 防首签随机延迟测试 ====================

test('computeAntiFirstPlaceDelayMs: 默认关闭、qr/gesture 强制豁免、课程覆盖精准生效', () => {
  assert.strictEqual(computeAntiFirstPlaceDelayMs('1001', 'normal'), 0);
  assert.strictEqual(
    computeAntiFirstPlaceDelayMs('1001', 'normal', { enabled: false, minSeconds: 5, maxSeconds: 15 }),
    0
  );

  const cfg: AntiFirstPlaceConfig = {
    enabled: true,
    minSeconds: 6,
    maxSeconds: 14,
    courseOverrides: {
      '2002': { enabled: false },
      '3003': { enabled: true, minSeconds: 2, maxSeconds: 4 },
    },
  };

  // qr 与 gesture 强制返回 0
  assert.strictEqual(computeAntiFirstPlaceDelayMs('1001', 'qr', cfg), 0);
  assert.strictEqual(computeAntiFirstPlaceDelayMs('3003', 'qr', cfg), 0);
  assert.strictEqual(computeAntiFirstPlaceDelayMs('1001', 'gesture', cfg), 0);
  assert.strictEqual(computeAntiFirstPlaceDelayMs('3003', 'gesture', cfg), 0);
  assert.strictEqual(computeAntiFirstPlaceDelayMs('1001', '二维码', cfg), 0);
  assert.strictEqual(computeAntiFirstPlaceDelayMs('1001', '手势', cfg), 0);

  // 全局配置区间 [6000, 14000]
  for (let i = 0; i < 50; i++) {
    const ms = computeAntiFirstPlaceDelayMs('1001', 'location', cfg);
    assert(ms >= 6000 && ms <= 14000, `全局防首签延迟越界: ${ms}`);
  }

  // 课程级禁用
  assert.strictEqual(computeAntiFirstPlaceDelayMs('2002', 'normal', cfg), 0);

  // 课程级区间覆盖 [2000, 4000]
  for (let i = 0; i < 50; i++) {
    const ms = computeAntiFirstPlaceDelayMs('3003', 'photo', cfg);
    assert(ms >= 2000 && ms <= 4000, `课程覆盖延迟越界: ${ms}`);
  }
});

// ==================== 4. 签后二次核验器测试 ====================

test('PostSignVerifier: 覆盖 VERIFIED / FALSE_SUCCESS / INCONCLUSIVE 三终态、去重与 stop() 清理', async () => {
  const verifiedRecords: PostVerifyRecord[] = [];
  const falseSuccessRecords: PostVerifyRecord[] = [];
  const inconclusiveRecords: PostVerifyRecord[] = [];

  const statusPlan: Record<string, PreSignStatus | 'THROW'> = {
    act_ok: 'ALREADY_SIGNED',
    act_fake: 'READY',
    act_exp: 'EXPIRED',
    act_forb: 'FORBIDDEN',
    act_noperm: 'NO_PERMISSION',
    act_err: 'THROW',
  };

  let queryCount = 0;
  const verifier = new PostSignVerifier({
    delayMinMs: 25,
    delayMaxMs: 40,
    queryStatus: async (input) => {
      queryCount++;
      const plan = statusPlan[input.activeId];
      if (plan === 'THROW') {
        throw new Error('simulated network timeout');
      }
      return plan;
    },
    onVerified: (r) => { verifiedRecords.push(r); },
    onFalseSuccess: (r) => { falseSuccessRecords.push(r); },
    onInconclusive: (r) => { inconclusiveRecords.push(r); },
  });

  const dummyCookies: BasicCookie = {
    _uid: '10001',
    _d: 'dummy_d',
    uf: 'dummy_uf',
    vc3: 'dummy_vc3',
  };

  // 非阻塞调度 + 同 accountKey:activeId 去重
  const firstScheduled = verifier.scheduleVerification({
    accountKey: 'acctA',
    activeId: 'act_ok',
    courseId: 'c1',
    classId: 'cl1',
    cookies: dummyCookies,
    signType: '位置签到',
    title: '高数第1次签到',
  });
  const dupScheduled = verifier.scheduleVerification({
    accountKey: 'acctA',
    activeId: 'act_ok',
    courseId: 'c1',
    classId: 'cl1',
    cookies: dummyCookies,
    signType: '位置签到',
    title: '高数第1次签到',
  });
  assert.strictEqual(firstScheduled, true);
  assert.strictEqual(dupScheduled, false, '同一 accountKey:activeId 挂起期间应去重');

  for (const id of ['act_fake', 'act_exp', 'act_forb', 'act_noperm', 'act_err']) {
    assert.strictEqual(
      verifier.scheduleVerification({
        accountKey: 'acctA',
        activeId: id,
        courseId: 'c1',
        classId: 'cl1',
        cookies: dummyCookies,
        signType: '普通签到',
        title: `活动-${id}`,
      }),
      true
    );
  }

  assert.strictEqual(verifier.getStats().pending, 6, '调度后应有 6 个挂起定时器');
  await sleep(120);

  const stats = verifier.getStats();
  assert.strictEqual(queryCount, 6);
  assert.strictEqual(stats.pending, 0);
  assert.strictEqual(stats.verified, 1);
  assert.strictEqual(stats.falseSuccess, 1);
  assert.strictEqual(stats.inconclusive, 4);
  assert.strictEqual(verifiedRecords.length, 1);
  assert.strictEqual(falseSuccessRecords.length, 1);
  assert.strictEqual(inconclusiveRecords.length, 4);

  const recent = verifier.getRecentRecords(10);
  assert.strictEqual(recent.length, 6);
  assert.strictEqual(JSON.stringify(recent).includes('dummy_vc3'), false, '核验记录不应包含 cookie 敏感信息');

  // 测试 stop() 清理长延迟定时器，防止阻止进程退出
  let longTimerTriggered = false;
  const longVerifier = new PostSignVerifier({
    delayMinMs: 60000,
    delayMaxMs: 65000,
    queryStatus: async () => {
      longTimerTriggered = true;
      return 'ALREADY_SIGNED';
    },
  });
  assert.strictEqual(
    longVerifier.scheduleVerification({
      accountKey: 'acctB',
      activeId: 'act_long',
      courseId: 'c2',
      classId: 'cl2',
      cookies: dummyCookies,
      signType: '普通签到',
      title: '长定时测试',
    }),
    true
  );
  assert.strictEqual(longVerifier.getStats().pending, 1);
  longVerifier.stop();
  assert.strictEqual(longVerifier.getStats().pending, 0, 'stop() 后 pending 必须归零');
  assert.strictEqual(
    longVerifier.scheduleVerification({
      accountKey: 'acctB',
      activeId: 'act_after_stop',
      courseId: 'c2',
      classId: 'cl2',
      cookies: dummyCookies,
      signType: '普通签到',
    }),
    false,
    'stop() 后不应再接收新调度'
  );
  assert.strictEqual(longTimerTriggered, false);
});

// ==================== 5. 协议漂移哨兵测试 ====================

test('ProtocolDriftSentinel: 4 类漂移检测、严格脱敏与 24h 环境特征去重', () => {
  assert(KNOWN_PPT_INFO_KEYS.has('otherId'));
  assert(KNOWN_PPT_INFO_KEYS.has('ifopenAddress'));
  assert(KNOWN_SIGN_RESPONSE_PATTERNS.length > 5);

  let fakeNow = 1_700_000_000_000;
  const received: DriftAlert[] = [];
  const sentinel = new ProtocolDriftSentinel({
    dedupeWindowMs: 24 * 60 * 60 * 1000,
    now: () => fakeNow,
    onAlert: (alert) => received.push(alert),
  });

  // 0. 正常 7.0.7 pptInfo 与空值未知字段不应误报
  const cleanAlerts = sentinel.inspectPptInfo({
    id: 123,
    otherId: 4,
    ifopenAddress: 1,
    locationRange: 50,
    locationText: '示例教学楼',
    emptyUnknownStr: '',
    emptyUnknownNull: null,
    emptyUnknownArr: [],
    emptyUnknownObj: {},
  });
  assert.strictEqual(cleanAlerts.length, 0, '白名单字段与空值未知字段不应误报');

  // 1. 未知非空字段 + 异常 otherId + 严密脱敏检查
  const secretPhone = '13800138000';
  const secretToken = 'tok_super_secret_987654321';
  const secretCoord = '39.915123,116.404456';
  const pptAlerts = sentinel.inspectPptInfo(
    {
      otherId: 9,
      ifopenAddress: 1,
      newBiometricFlag: secretToken,
      campusWifiAnchor: secretCoord,
      extraContactCheck: secretPhone,
    },
    { activeId: '888888' }
  );
  assert.strictEqual(pptAlerts.length, 4, '应检出 1 个异常 otherId + 3 个未知非空字段');
  assert(pptAlerts.some((a) => a.kind === 'UNKNOWN_OTHER_ID'));
  assert.strictEqual(pptAlerts.filter((a) => a.kind === 'UNKNOWN_PPT_FIELD').length, 3);

  const pptSerialized = JSON.stringify(pptAlerts);
  assert.strictEqual(pptSerialized.includes(secretPhone), false, '不得泄露手机号');
  assert.strictEqual(pptSerialized.includes(secretToken), false, '不得泄露 token 原文');
  assert.strictEqual(pptSerialized.includes(secretCoord), false, '不得泄露位置坐标原文');

  // 2. 签到响应漂移检测：已知文案不误报，未知响应与未知错误码触发且严格脱敏
  assert.strictEqual(sentinel.inspectSignResponse('success', 200), null);
  assert.strictEqual(sentinel.inspectSignResponse('您已签到过了', 200), null);
  assert.strictEqual(sentinel.inspectSignResponse('errorLocation_14.2', 200), null);
  assert.strictEqual(sentinel.inspectSignResponse('validate', 200), null);

  const rawLeakyResp =
    'unknownRiskErr uid=998877665 phone=13912345678 cookie=vc3=secretVc3Val token=tk_abc999888 enc=enc_xyz777 location=34.78,113.79';
  const signAlert1 = sentinel.inspectSignResponse(rawLeakyResp, 200, { activeId: '888888' });
  assert(signAlert1, '未知签到文本响应应触发告警');
  assert.strictEqual(signAlert1.kind, 'UNKNOWN_SIGN_RESPONSE');
  const sign1Json = JSON.stringify(signAlert1);
  for (const sensitive of ['998877665', '13912345678', 'secretVc3Val', 'tk_abc999888', 'enc_xyz777', '34.78,113.79']) {
    assert.strictEqual(sign1Json.includes(sensitive), false, `签到告警不得泄露敏感信息: ${sensitive}`);
  }

  const signAlertJson = sentinel.inspectSignResponse(
    JSON.stringify({ status: 0, code: 'RISK_901', uid: '998877665', token: 'secret_tk_555' }),
    200
  );
  assert(signAlertJson, '未知 JSON 错误码应触发告警');
  assert.strictEqual(signAlertJson.details.safeErrorCode, 'RISK_901');
  assert.strictEqual(JSON.stringify(signAlertJson).includes('998877665'), false);
  assert.strictEqual(JSON.stringify(signAlertJson).includes('secret_tk_555'), false);

  // 3. 预期 JSON 接口突现异常 302 跳转（含脱敏 host+path，绝不含 query token/cookie）
  assert.strictEqual(
    sentinel.inspectHttpResponse(
      'https://mobilelearn.chaoxing.com/v2/apis/active/getPPTActiveInfo?activeId=123',
      200,
      { 'content-type': 'application/json' },
      '{"result":1,"data":{}}'
    ),
    null
  );

  const redirectAlert = sentinel.inspectHttpResponse(
    'https://mobilelearn.chaoxing.com/v2/apis/active/getPPTActiveInfo?activeId=123&token=TOP_SECRET_ENDPOINT_TK',
    302,
    {
      Location:
        'https://passport2.chaoxing.com/mlogin?token=SECRET_REDIRECT_TK&uid=55667788&cookie=vc3=abc#frag',
    },
    '<html>Redirecting...</html>'
  );
  assert(redirectAlert, '302 跳转应触发 UNEXPECTED_REDIRECT 告警');
  assert.strictEqual(redirectAlert.kind, 'UNEXPECTED_REDIRECT');
  assert.strictEqual(redirectAlert.details.redirectHostPath, 'passport2.chaoxing.com/mlogin');
  assert.strictEqual(
    redirectAlert.details.endpoint,
    'mobilelearn.chaoxing.com/v2/apis/active/getPPTActiveInfo'
  );
  const redirectJson = JSON.stringify(redirectAlert);
  assert.strictEqual(redirectJson.includes('SECRET_REDIRECT_TK'), false);
  assert.strictEqual(redirectJson.includes('TOP_SECRET_ENDPOINT_TK'), false);
  assert.strictEqual(redirectJson.includes('55667788'), false);
  assert.strictEqual(redirectJson.includes('vc3=abc'), false);

  // 额外校验：200 返回 HTML 登录页也触发 UNEXPECTED_HTML_BODY
  const htmlAlert = sentinel.inspectHttpResponse(
    'https://mobilelearn.chaoxing.com/v2/apis/active/student/activelist?fid=0',
    200,
    { 'content-type': 'text/html' },
    '<!DOCTYPE html><html><body>请登录 uid=55667788</body></html>'
  );
  assert(htmlAlert && htmlAlert.kind === 'UNEXPECTED_HTML_BODY');
  assert.strictEqual(JSON.stringify(htmlAlert).includes('55667788'), false);

  // 4. 24 小时环境特征去重：同特征 24h 内不重复发射，超过 24h 后恢复发射
  const countBeforeDup = received.length;
  const dupPpt = sentinel.inspectPptInfo({ otherId: 9, newBiometricFlag: 'another_secret_val' });
  assert.strictEqual(dupPpt.length, 0, '24h 内相同特征应被去重');
  const dupRedirect = sentinel.inspectHttpResponse(
    'https://mobilelearn.chaoxing.com/v2/apis/active/getPPTActiveInfo?activeId=999',
    302,
    { location: 'https://passport2.chaoxing.com/mlogin?token=OTHER_TK' },
    ''
  );
  assert.strictEqual(dupRedirect, null, '24h 内相同 302 跳转特征应被去重');
  assert.strictEqual(received.length, countBeforeDup);
  assert(sentinel.getStats().deduped >= 3);

  // 时钟快进 24 小时 + 1 秒，去重窗口过期，再次触发
  fakeNow += 24 * 60 * 60 * 1000 + 1000;
  const afterWindow = sentinel.inspectHttpResponse(
    'https://mobilelearn.chaoxing.com/v2/apis/active/getPPTActiveInfo?activeId=999',
    302,
    { location: 'https://passport2.chaoxing.com/mlogin?token=ANOTHER_TK' },
    ''
  );
  assert(afterWindow, '超过 24h 去重窗口后应再次触发告警');
  assert.strictEqual(received.length, countBeforeDup + 1);
  assert(sentinel.getRecentAlerts().length >= received.length);

  // URL 脱敏工具边界验证
  assert.strictEqual(
    sanitizeUrlToHostPath('https://user:pass@a.b.com/path/123456789/abcdef0123456789?token=123#h'),
    'a.b.com/path/:id/:hex'
  );

  // 回归验证：openCheckFaceFlag (0/1) 已纳入白名单，绝不误报协议漂移
  assert.strictEqual(KNOWN_PPT_INFO_KEYS.has('openCheckFaceFlag'), true);
  assert.deepStrictEqual(
    sentinel.inspectPptInfo({ id: '9001', otherId: 4, openCheckFaceFlag: 0 }),
    [],
    'openCheckFaceFlag=0 不应误报 UNKNOWN_PPT_FIELD'
  );
  assert.deepStrictEqual(
    sentinel.inspectPptInfo({ id: '9002', otherId: 4, openCheckFaceFlag: 1 }),
    [],
    'openCheckFaceFlag=1 不应误报 UNKNOWN_PPT_FIELD'
  );
});

async function run(): Promise<void> {
  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log(`PASS: ${t.name}`);
    } catch (err: any) {
      failed++;
      console.error(`FAIL: ${t.name}`);
      console.error(err?.stack || err);
    }
  }
  console.log(`\nStage 2 测试汇总: ${passed}/${tests.length} 通过, ${failed} 失败`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

void run();
