import assert from 'assert';
import crypto from 'crypto';
import http, { IncomingMessage, ServerResponse } from 'http';
import { blue, green, red, yellow } from 'kolorist';
import net from 'net';
import zlib from 'zlib';
import {
  CAPTCHA_CONF,
  CAPTCHA_IMAGE,
  CAPTCHA_RESULT,
  PANCHAOXING,
  PANLIST,
  PANTOKEN,
  PANUPLOAD,
  PPTSIGN,
  PRESIGN,
  WEIXIN_PRESIGN,
} from './configs/api';
import { getSignType, preSign } from './functions/activity';
import { GeneralSign, GestureSign } from './functions/general';
import { LocationSign, parsePresetAddressInput, validateLocationCoords } from './functions/location';
import { getObjectIdFromcxPan, PhotoSign, uploadPhoto } from './functions/photo';
import { QRCodeSign } from './functions/qrcode';
import { getPanToken } from './functions/user';
import { predictSliderXOffset } from './utils/captcha';
import {
  buildChaoxingUserAgent,
  buildEncryptedDeviceInfo,
  buildFaceResultPayloadFromCidSc,
  CHAOXING_LOGIN_AES_KEY,
  CHAOXING_UA_SCHILD_SALT,
  encryptLoginFieldAES,
  getOrCreateDeviceProfile,
  md5Hex,
  setDeviceProfileMemoryOnly,
} from './utils/chaoxingProtocol';
import { getJsonObject } from './utils/file';
import { resolveHelperBaseUrl, SignHelperServer } from './utils/helperServer';
import { renderEmailPayload, sendEmail } from './utils/mailer';
import {
  buildEmailSubject,
  diagnoseSignFailure,
  formatLocationActivityInfo,
  isSignSuccessResult,
} from './utils/signFeedback';

// 1x1 透明 PNG，用于模拟同学拍照上传二进制图片
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

interface RecordedSignCall {
  method: string;
  contentType: string;
  userAgent: string;
  origin: string;
  referer: string;
  xRequestedWith: string;
  cookie: string;
  activeId: string;
  courseId: string;
  fid: string;
  name: string;
  address: string;
  latitude: string;
  longitude: string;
  objectId: string;
  signCode: string;
  enc: string;
  enc2: string;
  validate: string;
  deviceCode: string;
  vpProbability: string;
  location: string;
  locationResult: string;
}

// 构造标准 RGBA PNG，用于本地零依赖端到端测试滑块图像解码与缺口定位
function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const makeChunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const idat = zlib.deflateSync(raw);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, makeChunk('IHDR', ihdr), makeChunk('IDAT', idat), makeChunk('IEND', Buffer.alloc(0))]);
}

function buildSyntheticCaptchaImages(gapX: number, gapY = 50, boxSize = 48, cutoutLeftPad = 4) {
  const shadeW = 320;
  const shadeH = 160;
  const shadeRgba = new Uint8Array(shadeW * shadeH * 4);
  for (let y = 0; y < shadeH; y++) {
    for (let x = 0; x < shadeW; x++) {
      const idx = (y * shadeW + x) * 4;
      // 柔和渐变背景
      const base = 180 + Math.round(((x + y) % 40) * 0.5);
      shadeRgba[idx] = base;
      shadeRgba[idx + 1] = base - 5;
      shadeRgba[idx + 2] = base - 10;
      shadeRgba[idx + 3] = 255;
    }
  }
  // 在 (gapX, gapY) 处绘制深色缺口 + 明亮边框（模拟超星真实滑块底图阴影）
  for (let y = gapY; y < gapY + boxSize; y++) {
    for (let x = gapX; x < gapX + boxSize; x++) {
      const idx = (y * shadeW + x) * 4;
      const onBorder = x === gapX || x === gapX + boxSize - 1 || y === gapY || y === gapY + boxSize - 1;
      const val = onBorder ? 250 : 55;
      shadeRgba[idx] = val;
      shadeRgba[idx + 1] = val;
      shadeRgba[idx + 2] = val;
      shadeRgba[idx + 3] = 255;
    }
  }

  const cutW = boxSize + cutoutLeftPad * 2;
  const cutH = shadeH;
  const cutRgba = new Uint8Array(cutW * cutH * 4);
  for (let y = gapY; y < gapY + boxSize; y++) {
    for (let x = cutoutLeftPad; x < cutoutLeftPad + boxSize; x++) {
      const idx = (y * cutW + x) * 4;
      cutRgba[idx] = 200;
      cutRgba[idx + 1] = 200;
      cutRgba[idx + 2] = 200;
      cutRgba[idx + 3] = 255;
    }
  }

  return {
    shadePng: encodeRgbaPng(shadeW, shadeH, shadeRgba),
    cutoutPng: encodeRgbaPng(cutW, cutH, cutRgba),
    expectedOffset: gapX - cutoutLeftPad,
  };
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('无法分配临时空闲端口')));
        return;
      }
      const port = addr.port;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function readRawBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function httpRequest(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: `${u.pathname}${u.search}`,
        method: options.method || 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode || 0,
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

(async function main() {
  const sendRealMail = process.argv.includes('--mail');
  setDeviceProfileMemoryOnly(true);

  const originalUrls = {
    PPTSIGN: PPTSIGN.URL,
    PRESIGN: PRESIGN.URL,
    WEIXIN_PRESIGN: WEIXIN_PRESIGN.URL,
    CAPTCHA_CONF: CAPTCHA_CONF.URL,
    CAPTCHA_IMAGE: CAPTCHA_IMAGE.URL,
    CAPTCHA_RESULT: CAPTCHA_RESULT.URL,
    PANCHAOXING: PANCHAOXING.URL,
    PANLIST: PANLIST.URL,
    PANTOKEN: PANTOKEN.URL,
    PANUPLOAD: PANUPLOAD.URL,
  };

  let panHasZeroJpg = true;
  let uploadedPhotoBufferSize = 0;
  let preSignMethod = '';
  let preSignBody = '';
  let preSignResponseHtml = '<html><body>"primaryAttend":{"status":0}</body></html>';
  let weixinGestureCode = '12369';
  const syntheticCaptcha = buildSyntheticCaptchaImages(172, 50, 48, 4);

  const signCalls: RecordedSignCall[] = [];
  let signResponder: (call: RecordedSignCall, countForActiveId: number) => string = () => 'success';
  const activeIdCallCounts = new Map<string, number>();

  let mockBase = '';

  const mockServer = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');

    if (u.pathname === '/newsign/preSign') {
      preSignMethod = String(req.method || '');
      preSignBody = (await readRawBody(req)).toString('utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(preSignResponseHtml);
      return;
    }

    if (u.pathname === '/weixin/preSign') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<input type="hidden" id="signCode" value="${weixinGestureCode}" />`);
      return;
    }

    if (u.pathname === '/captcha/conf') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(`cx_captcha_function(${JSON.stringify({ t: Date.now() })})`);
      return;
    }

    if (u.pathname === '/captcha/image') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(
        `cx_captcha_function(${JSON.stringify({
          token: 'MOCK_CAPTCHA_TOKEN_001',
          imageVerificationVo: {
            shadeImage: `${mockBase}/captcha/shade.png`,
            cutoutImage: `${mockBase}/captcha/cutout.png`,
          },
        })})`
      );
      return;
    }

    if (u.pathname === '/captcha/shade.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(syntheticCaptcha.shadePng);
      return;
    }

    if (u.pathname === '/captcha/cutout.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(syntheticCaptcha.cutoutPng);
      return;
    }

    if (u.pathname === '/captcha/result') {
      const arr = JSON.parse(u.searchParams.get('textClickArr') || '[]');
      const submittedX = Number(arr?.[0]?.x ?? -1);
      const matched = Math.abs(submittedX - syntheticCaptcha.expectedOffset) <= 6;
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(
        `cx_captcha_function(${JSON.stringify({
          error: 0,
          result: matched,
          extraData: matched ? JSON.stringify({ validate: 'MOCK_VALIDATE_PASS_999' }) : '{}',
        })})`
      );
      return;
    }

    if (u.pathname === '/pptSign/stuSignajax') {
      const bodyStr = (await readRawBody(req)).toString('utf8');
      const params = req.method === 'POST' ? new URLSearchParams(bodyStr) : u.searchParams;
      const call: RecordedSignCall = {
        method: String(req.method || ''),
        contentType: String(req.headers['content-type'] || ''),
        userAgent: String(req.headers['user-agent'] || ''),
        origin: String(req.headers.origin || ''),
        referer: String(req.headers.referer || ''),
        xRequestedWith: String(req.headers['x-requested-with'] || ''),
        cookie: String(req.headers.cookie || ''),
        activeId: params.get('activeId') || '',
        courseId: params.get('courseId') || '',
        fid: params.get('fid') || '',
        name: params.get('name') || '',
        address: params.get('address') || '',
        latitude: params.get('latitude') || '',
        longitude: params.get('longitude') || '',
        objectId: params.get('objectId') || '',
        signCode: params.get('signCode') || '',
        enc: params.get('enc') || '',
        enc2: params.get('enc2') || '',
        validate: params.get('validate') || '',
        deviceCode: params.get('deviceCode') || '',
        vpProbability: params.get('vpProbability') || '',
        location: params.get('location') || '',
        locationResult: params.get('locationResult') || '',
      };
      signCalls.push(call);
      const count = (activeIdCallCounts.get(call.activeId) || 0) + 1;
      activeIdCallCounts.set(call.activeId, count);
      const reply = signResponder(call, count);
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(reply);
      return;
    }

    if (u.pathname === '/pan/home') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<script>var enc ="MOCK_PAN_ENC"; var _rootdir = "MOCK_ROOT_DIR";</script>');
      return;
    }

    if (u.pathname === '/pan/list') {
      await readRawBody(req);
      const list = panHasZeroJpg
        ? [{ name: '0.jpg', objectId: 'MOCK_OBJ_001' }]
        : [{ name: 'notes.txt', objectId: 'MOCK_OTHER_OBJ' }];
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ list }));
      return;
    }

    if (u.pathname === '/pan/token') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ _token: 'MOCK_PAN_TOKEN' }));
      return;
    }

    if (u.pathname === '/pan/upload') {
      const body = await readRawBody(req);
      uploadedPhotoBufferSize = body.length;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ objectId: 'MOCK_UPLOAD_OBJ' }));
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  let helperServer: SignHelperServer | null = null;

  try {
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const addr = mockServer.address();
    assert.ok(addr && typeof addr !== 'string', 'Mock 服务启动失败');
    mockBase = `http://127.0.0.1:${addr.port}`;

    // 在内存中将超星接口重定向到本地 Mock 服务，绝不发送真实超星请求
    PPTSIGN.URL = `${mockBase}/pptSign/stuSignajax`;
    PRESIGN.URL = `${mockBase}/newsign/preSign`;
    WEIXIN_PRESIGN.URL = `${mockBase}/weixin/preSign`;
    CAPTCHA_CONF.URL = `${mockBase}/captcha/conf`;
    CAPTCHA_IMAGE.URL = `${mockBase}/captcha/image`;
    CAPTCHA_RESULT.URL = `${mockBase}/captcha/result`;
    PANCHAOXING.URL = `${mockBase}/pan/home`;
    PANLIST.URL = `${mockBase}/pan/list`;
    PANTOKEN.URL = `${mockBase}/pan/token`;
    PANUPLOAD.URL = `${mockBase}/pan/upload`;

    const mockCookies: BasicCookie & { fid: string } = {
      _uid: 'MOCK_UID_1001',
      _d: 'MOCK_D',
      vc3: 'MOCK_VC3',
      uf: 'MOCK_UF',
      fid: '1234',
    };

    const assertModernSignHeaders = (call: RecordedSignCall) => {
      assert.strictEqual(call.method, 'POST', '签到提交必须使用 POST 表单');
      assert.ok(call.contentType.includes('application/x-www-form-urlencoded'), '缺少表单 Content-Type');
      assert.ok(call.userAgent.includes('ChaoXingStudy_') && call.userAgent.includes('(schild:'), '缺少官方 schild 学习通 UA');
      assert.strictEqual(call.origin, 'https://mobilelearn.chaoxing.com', '缺少 Origin 请求头');
      assert.ok(call.referer.includes('https://mobilelearn.chaoxing.com/newsign/preSign'), '缺少原域名 preSign Referer');
      assert.strictEqual(call.xRequestedWith, 'XMLHttpRequest', '缺少 X-Requested-With');
      assert.ok(call.deviceCode.length >= 40, '缺少有效虚拟 deviceCode');
    };

    console.log(blue('\n=== 开始 7 大场景全链路本地模拟演练（零真实签到 / 不动 storage.json 与 signed.json）===\n'));

    // 1. 协议层与加解密自检（schild UA + AES/CBC 登录 + RSA 设备信息 + 人脸 signToken + 新版 POST preSign）
    {
      const profile = getOrCreateDeviceProfile(mockCookies._uid);
      const ua = buildChaoxingUserAgent(profile);
      const coreMatch = ua.match(/\(device:[^)]+\) .+$/);
      assert.ok(coreMatch, 'UA 格式异常');
      const expectedSchild = md5Hex(`(schild:${CHAOXING_UA_SCHILD_SALT}) ${coreMatch![0]}`);
      assert.ok(ua.includes(`(schild:${expectedSchild})`), 'schild MD5 签名不一致');

      // 验证 AES-128-CBC 登录加密可逆
      const plainSecret = 'MockPass_123456';
      const cipherB64 = encryptLoginFieldAES(plainSecret);
      const keyBuf = Buffer.from(CHAOXING_LOGIN_AES_KEY, 'utf8');
      const decipher = crypto.createDecipheriv('aes-128-cbc', keyBuf, keyBuf);
      const decrypted = Buffer.concat([decipher.update(Buffer.from(cipherB64, 'base64')), decipher.final()]).toString('utf8');
      assert.strictEqual(decrypted, plainSecret, 'AES/CBC 登录加密还原校验失败');

      // 验证 RSA 分块加密设备信息
      const rsaDeviceData = buildEncryptedDeviceInfo(mockCookies._uid);
      assert.ok(Buffer.from(rsaDeviceData, 'base64').length >= 256, 'RSA 分块加密输出长度异常');

      // 验证人脸 signToken 字典序 MD5 签名
      const facePayload = buildFaceResultPayloadFromCidSc('CID_TEST', 'SC_SECRET', 'OBJ_999', '1700000000000');
      assert.strictEqual(
        facePayload.signToken,
        md5Hex('LiveDetectionStatus1collectStatus1currentFaceIdOBJ_999cxcidCID_TESTcxtime1700000000000SC_SECRET')
      );

      // 验证新版 POST preSign 与状态解析
      preSignResponseHtml = '<html><body>"primaryAttend":{"status":0}</body></html>';
      const stReady = await preSign({ activeId: 'SIM_PRE_1', courseId: '100', classId: '200', ...mockCookies });
      assert.strictEqual(preSignMethod, 'POST');
      assert.strictEqual(preSignBody, 'ext=');
      assert.strictEqual(stReady, 'READY');

      preSignResponseHtml = '<html><body>"primaryAttend":{"status":1}</body></html>';
      const stSigned = await preSign({ activeId: 'SIM_PRE_2', courseId: '100', classId: '200', ...mockCookies });
      assert.strictEqual(stSigned, 'ALREADY_SIGNED');

      preSignResponseHtml = '<html><body>下次早点哦</body></html>';
      const stExpired = await preSign({ activeId: 'SIM_PRE_3', courseId: '100', classId: '200', ...mockCookies });
      assert.strictEqual(stExpired, 'EXPIRED');

      console.log(green('✔ [1/7] 协议与加密自检通过（schild UA + AES 登录 + RSA 设备信息 + 人脸 signToken + POST preSign）'));
    }

    // 2. 普通签到（POST 表单 + 成功绿卡 + 失败红卡）
    {
      assert.strictEqual(getSignType({ otherId: 0, ifphoto: 0 }), '普通签到');
      signResponder = (call) => (call.activeId === 'SIM_GEN_FAIL' ? '签到已结束' : 'success');

      const okRes = await GeneralSign({
        name: '测试同学',
        activeId: 'SIM_GEN_OK',
        courseId: '9001',
        classId: '8001',
        ...mockCookies,
      });
      const lastOk = signCalls[signCalls.length - 1];
      assertModernSignHeaders(lastOk);
      assert.strictEqual(lastOk.name, '测试同学');
      assert.strictEqual(lastOk.courseId, '9001');
      assert.strictEqual(lastOk.fid, '1234');
      assert.ok(lastOk.cookie.includes('UID=MOCK_UID_1001'));
      assert.strictEqual(okRes, '[通用]签到成功');
      assert.strictEqual(isSignSuccessResult(okRes), true);

      const okSubj = buildEmailSubject('普通签到', okRes);
      assert.strictEqual(okSubj, '【签到成功】普通签到');
      const okMail = renderEmailPayload({
        aid: 'SIM_GEN_OK',
        uid: mockCookies._uid,
        realname: '测试同学',
        subject: okSubj,
        level: 'success',
        status: `演练普通签到 (普通签到) - ${okRes}`,
      });
      assert.strictEqual(okMail.level, 'success');
      assert.ok(okMail.html.includes('签到成功'));

      const failRes = await GeneralSign({ name: '测试同学', activeId: 'SIM_GEN_FAIL', ...mockCookies });
      assert.strictEqual(isSignSuccessResult(failRes), false);
      const failSubj = buildEmailSubject('普通签到', failRes);
      assert.strictEqual(failSubj, '【签到失败】普通签到');
      const failMail = renderEmailPayload({
        aid: 'SIM_GEN_FAIL',
        uid: mockCookies._uid,
        realname: '测试同学',
        subject: failSubj,
        level: 'error',
        hint: diagnoseSignFailure('普通签到', failRes),
        status: `演练普通签到 (普通签到) - ${failRes}`,
      });
      assert.strictEqual(failMail.level, 'error');
      assert.ok(failMail.html.includes('签到失败 · 请立即手动补签'));
      console.log(green('✔ [2/7] 普通签到模拟通过（POST 表单 + 官方头校验 + 成功绿卡 + 失败红卡）'));
    }

    // 3. 手势签到（自动从微信页扣取 signCode + POST 提交）
    {
      assert.strictEqual(getSignType({ otherId: 3, ifphoto: 0 }), '手势签到');
      weixinGestureCode = '12369';
      signResponder = (call) => {
        if (call.activeId === 'SIM_GESTURE_FAIL') return '手势已过期';
        return call.signCode === '12369' ? 'success' : '手势错误';
      };

      const okRes = await GestureSign({
        name: '测试同学',
        activeId: 'SIM_GESTURE_OK',
        courseId: '9001',
        classId: '8001',
        ...mockCookies,
      });
      const lastGesture = signCalls[signCalls.length - 1];
      assertModernSignHeaders(lastGesture);
      assert.strictEqual(lastGesture.signCode, '12369', '未自动携带微信端提取的手势码');
      assert.strictEqual(okRes, '[手势]签到成功');
      assert.strictEqual(buildEmailSubject('手势签到', okRes), '【签到成功】手势签到');

      const failRes = await GestureSign({ name: '测试同学', activeId: 'SIM_GESTURE_FAIL', ...mockCookies });
      assert.strictEqual(isSignSuccessResult(failRes), false);
      assert.strictEqual(buildEmailSubject('手势签到', failRes), '【签到失败】手势签到');
      console.log(green('✔ [3/7] 手势签到模拟通过（微信页自动扣取 signCode=12369 + POST 提交 + 失败告警）'));
    }

    // 4. 拍照签到（云盘 0.jpg 直签 + 缺图自动转同学拍照代签兜底）
    {
      assert.strictEqual(getSignType({ otherId: 0, ifphoto: 1 }), '拍照签到');
      signResponder = () => 'success';
      panHasZeroJpg = true;

      const objId = await getObjectIdFromcxPan(mockCookies);
      assert.strictEqual(objId, 'MOCK_OBJ_001');
      const directRes = await PhotoSign({
        name: '测试同学',
        activeId: 'SIM_PHOTO_DIRECT',
        courseId: '9001',
        classId: '8001',
        objectId: objId,
        ...mockCookies,
      });
      const lastDirect = signCalls[signCalls.length - 1];
      assertModernSignHeaders(lastDirect);
      assert.strictEqual(lastDirect.objectId, 'MOCK_OBJ_001');
      assert.strictEqual(lastDirect.name, '测试同学');
      assert.strictEqual(directRes, '[拍照]签到成功');

      panHasZeroJpg = false;
      const missingObjId = await getObjectIdFromcxPan(mockCookies);
      assert.strictEqual(missingObjId, null);

      const helperPort = await getFreePort();
      helperServer = new SignHelperServer(helperPort);
      const started = await helperServer.start();
      assert.strictEqual(started, true, '演练拍照代签服务启动失败');

      const task = helperServer.createTask({
        kind: 'photo',
        activeId: 'SIM_PHOTO_FALLBACK',
        title: '模拟示例课程拍照签到',
        signType: '拍照签到',
        onSignPhoto: async (buffer: Buffer) => {
          const tokenJson = JSON.parse(await getPanToken(mockCookies));
          const uploadRaw = await uploadPhoto({ ...mockCookies, token: tokenJson._token, buffer });
          const uploadRes = JSON.parse(uploadRaw);
          if (!uploadRes?.objectId) {
            return { ok: false, message: `照片上传失败: ${uploadRaw}` };
          }
          const photoRes = await PhotoSign({
            name: '测试同学',
            activeId: 'SIM_PHOTO_FALLBACK',
            courseId: '9001',
            classId: '8001',
            objectId: uploadRes.objectId,
            ...mockCookies,
          });
          return { ok: isSignSuccessResult(photoRes), message: photoRes };
        },
      });

      const localHelpUrl = `http://127.0.0.1:${helperPort}/help?token=${task.token}`;
      const pageRes = await httpRequest(localHelpUrl);
      assert.strictEqual(pageRes.statusCode, 200);
      assert.ok(pageRes.body.includes('模拟示例课程拍照签到'));

      const callsBeforeSubmit = signCalls.length;
      const submitRes = await httpRequest(`http://127.0.0.1:${helperPort}/api/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: task.token,
          imageBase64: `data:image/png;base64,${TINY_PNG_BASE64}`,
        }),
      });
      assert.strictEqual(submitRes.statusCode, 200);
      const submitJson = JSON.parse(submitRes.body);
      assert.strictEqual(submitJson.ok, true);
      assert.strictEqual(submitJson.used, true);
      assert.strictEqual(submitJson.message, '[拍照]签到成功');
      assert.ok(uploadedPhotoBufferSize > 0, 'Mock 上传端点应收到照片字节流');
      assert.strictEqual(signCalls[signCalls.length - 1].objectId, 'MOCK_UPLOAD_OBJ');

      // 幂等验证
      const dupRes = await httpRequest(`http://127.0.0.1:${helperPort}/api/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: task.token,
          imageBase64: `data:image/png;base64,${TINY_PNG_BASE64}`,
        }),
      });
      assert.strictEqual(dupRes.statusCode, 200);
      assert.strictEqual(JSON.parse(dupRes.body).used, true);
      assert.strictEqual(signCalls.length, callsBeforeSubmit + 1, '已使用任务不应重复触发超星提交');

      helperServer.stop();
      helperServer = null;
      console.log(green('✔ [4/7] 拍照签到模拟通过（POST 表单 + 云盘直签 + 缺图同学代签上传闭环 + 幂等防重）'));
    }

    // 5. 位置签到（POST + locationResult.mockData + 抖动/收紧重试 + 老师中心点优先 + 多预设容错 + LCR007）
    {
      assert.strictEqual(getSignType({ otherId: 4, ifphoto: 0 }), '位置签到');

      // 5a: 特殊字符表单编码 + locationResult.mockData + disableJitter 精确还原
      signResponder = () => 'success';
      const specialAddr = '示例大学(南区) 教学楼#302&A区';
      const singleRes = await LocationSign({
        name: '测试同学',
        address: specialAddr,
        activeId: 'SIM_LOC_ENC',
        courseId: '9001',
        classId: '8001',
        lat: '39.915000',
        lon: '116.404000',
        disableJitter: true,
        ...mockCookies,
      });
      assert.strictEqual(singleRes, '[位置]签到成功');
      const encCall = signCalls[signCalls.length - 1];
      assertModernSignHeaders(encCall);
      assert.strictEqual(encCall.name, '测试同学');
      assert.strictEqual(encCall.address, specialAddr);
      assert.strictEqual(encCall.latitude, '39.915000');
      assert.strictEqual(encCall.longitude, '116.404000');
      assert.strictEqual(encCall.vpProbability, '-1');
      const locResObj = JSON.parse(encCall.locationResult);
      assert.strictEqual(locResObj.result, 1);
      assert.strictEqual(locResObj.mockData.strategy, 0);
      assert.strictEqual(locResObj.mockData.probability, -1);

      // 5b: 默认微抖动在 ±0.00005 范围内且保留 6 位小数
      const jitterRes = await LocationSign({
        name: '测试同学',
        address: '示例大学主楼',
        activeId: 'SIM_LOC_JITTER',
        lat: '39.915000',
        lon: '116.404000',
        ...mockCookies,
      });
      assert.strictEqual(jitterRes, '[位置]签到成功');
      const jitterCall = signCalls[signCalls.length - 1];
      assert.ok(/^\d+\.\d{6}$/.test(jitterCall.latitude), '纬度应保留 6 位小数');
      assert.ok(/^\d+\.\d{6}$/.test(jitterCall.longitude), '经度应保留 6 位小数');
      assert.ok(Math.abs(Number(jitterCall.latitude) - 39.915) <= 0.000051, '纬度抖动超出 ±0.00005');
      assert.ok(Math.abs(Number(jitterCall.longitude) - 116.404) <= 0.000051, '经度抖动超出 ±0.00005');

      // 5c: 老师下发活动中心点优先命中（第 1 发直接用老师中心点）
      const centerRes = await LocationSign({
        name: '测试同学',
        activeId: 'SIM_LOC_CENTER',
        presetAddress: [{ lon: '116.500000', lat: '39.800000', address: '远离教室的旧预设' }],
        activityCenter: {
          lon: '116.408000',
          lat: '39.918000',
          address: '老师指定教学楼中心',
          ifopenAddress: 1,
        },
        ...mockCookies,
      });
      assert.strictEqual(centerRes, '[位置]签到成功');
      assert.strictEqual(activeIdCallCounts.get('SIM_LOC_CENTER'), 1);
      const centerCall = signCalls[signCalls.length - 1];
      assert.strictEqual(centerCall.address, '老师指定教学楼中心');
      assert.ok(Math.abs(Number(centerCall.latitude) - 39.918) <= 0.000051);

      // 5d: errorLocation 自动收紧抖动到 ±0.00001 重试成功
      signResponder = (_call, count) => (count === 1 ? 'errorLocation_18.5' : 'success');
      const tightenRes = await LocationSign({
        name: '测试同学',
        activeId: 'SIM_LOC_TIGHTEN',
        lat: '39.915000',
        lon: '116.404000',
        address: '边界收紧测试楼',
        ...mockCookies,
      });
      assert.strictEqual(tightenRes, '[位置]签到成功');
      assert.strictEqual(activeIdCallCounts.get('SIM_LOC_TIGHTEN'), 2);
      const tightenCall = signCalls[signCalls.length - 1];
      assert.ok(Math.abs(Number(tightenCall.latitude) - 39.915) <= 0.000011, '收紧后纬度偏差应 <= 0.00001');
      assert.ok(Math.abs(Number(tightenCall.longitude) - 116.404) <= 0.000011, '收紧后经度偏差应 <= 0.00001');

      // 5e: 多预设切换（第1个报 LCR007，第2个成功）
      signResponder = (_call, count) => (count === 1 ? 'locationAuthError_LCR007' : 'success');
      const retryOkRes = await LocationSign({
        name: '测试同学',
        activeId: 'SIM_LOC_RETRY_OK',
        presetAddress: [
          { lon: '116.404000', lat: '39.915000', address: '预设一号点' },
          { lon: '116.405000', lat: '39.916000', address: '预设二号点' },
        ],
        ...mockCookies,
      });
      assert.strictEqual(retryOkRes, '[位置]签到成功');
      assert.strictEqual(activeIdCallCounts.get('SIM_LOC_RETRY_OK'), 2);

      // 5f: 已签到提前终止
      signResponder = () => '您已签到过了';
      const alreadyRes = await LocationSign({
        name: '测试同学',
        activeId: 'SIM_LOC_ALREADY',
        presetAddress: [
          { lon: '116.404000', lat: '39.915000', address: '预设一号点' },
          { lon: '116.405000', lat: '39.916000', address: '预设二号点' },
        ],
        ...mockCookies,
      });
      assert.strictEqual(isSignSuccessResult(alreadyRes), true);
      assert.strictEqual(activeIdCallCounts.get('SIM_LOC_ALREADY'), 1);

      // 5g: LCR007 全失败红卡告警 + 坐标自检 + cpolar 重连不回退
      signResponder = () => 'locationAuthError_LCR007';
      const lcrFailRes = await LocationSign({
        name: '测试同学',
        activeId: 'SIM_LOC_LCR007',
        presetAddress: [
          { lon: '116.404000', lat: '39.915000', address: '示例大学主教学楼' },
          { lon: '116.405000', lat: '39.916000', address: '示例大学主教学楼' },
        ],
        ...mockCookies,
      });
      assert.strictEqual(isSignSuccessResult(lcrFailRes), false);
      const lcrSubj = buildEmailSubject('位置签到', lcrFailRes);
      assert.strictEqual(lcrSubj, '【签到失败】位置签到');
      const lcrDiag = diagnoseSignFailure('位置签到', lcrFailRes);
      assert.ok(lcrDiag.includes('locationAuthError_LCR007'));
      assert.ok(lcrDiag.includes('手动补签'));
      const locInfo = formatLocationActivityInfo({
        ifopenAddress: 1,
        locationText: '示例大学(南区)示例省示例市示例路1号',
        locationRange: '100',
      });
      assert.strictEqual(locInfo, '指定范围=是 | 地点=示例大学(南区)示例省示例市示例路1号 | 半径=100m');
      const lcrMail = renderEmailPayload({
        aid: 'SIM_LOC_LCR007',
        uid: mockCookies._uid,
        realname: '测试同学',
        subject: lcrSubj,
        level: 'error',
        hint: `${lcrDiag}（活动要求：${locInfo}）`,
        status: `位置签到 (位置签到) - ${lcrFailRes}`,
      });
      assert.strictEqual(lcrMail.level, 'error');
      assert.ok(lcrMail.html.includes('签到失败 · 请立即手动补签'));
      assert.ok(lcrMail.html.includes('#dc2626'));

      assert.ok((validateLocationCoords({ lon: '', lat: '39.915000', address: '空经度' }) || '').includes('不能为空'));
      assert.ok((validateLocationCoords({ lon: '   ', lat: '   ', address: '全空白' }) || '').includes('不能为空'));
      assert.ok((validateLocationCoords({ lon: '39.915000', lat: '116.404000', address: '写反' }) || '').includes('填反'));
      assert.ok((validateLocationCoords({ lon: 'abc', lat: '39.915000', address: '非法' }) || '').includes('有效数字'));

      const parsedOk = parsePresetAddressInput('116.404000， 39.915000 / 示例大学 教学楼');
      assert.strictEqual(parsedOk.ok, true);
      if (parsedOk.ok) {
        assert.strictEqual(parsedOk.value.lon, '116.404000');
        assert.strictEqual(parsedOk.value.lat, '39.915000');
        assert.strictEqual(parsedOk.value.address, '示例大学 教学楼');
      }
      assert.strictEqual(parsePresetAddressInput('116.404000,39.915000/').ok, false);
      assert.strictEqual(parsePresetAddressInput(',39.915000/示例教学楼').ok, false);
      assert.strictEqual(parsePresetAddressInput('39.915000,116.404000/填反测试').ok, false);

      const reconnectEndpoint = resolveHelperBaseUrl(55055, null, true);
      assert.notStrictEqual(reconnectEndpoint.source, 'cpolar.log', '托管 cpolar 断线重连时不应回退旧 cpolar.log');

      let localPresetCount = 0;
      try {
        const storage = getJsonObject('configs/storage.json');
        const presets = storage?.users?.[0]?.monitor?.presetAddress;
        if (Array.isArray(presets)) {
          localPresetCount = presets.length;
          for (const item of presets) {
            assert.strictEqual(validateLocationCoords(item), null, `本地坐标自检异常: ${item?.address}`);
          }
        }
      } catch {
        // 本地未配置 storage.json 时跳过
      }

      console.log(
        green(
          `✔ [5/7] 位置签到模拟通过（POST + locationResult.mockData + 老师中心点优先 + errorLocation 收紧重试 + 本地 ${localPresetCount} 个预设自检正常）`
        )
      );

      // 可选：--mail 时发送 2 封真机演练邮件
      if (sendRealMail) {
        const user = getJsonObject('configs/storage.json')?.users?.[0];
        if (!user?.mailing?.enabled) {
          console.log(yellow('! 当前本地未启用邮件推送，跳过发送真机演练邮件。'));
        } else {
          console.log(blue(`\n正在向 ${user.mailing.to} 发送红/绿卡片演练邮件...`));
          const failSent = await sendEmail({
            aid: 'SIM_LOC_LCR007',
            uid: user.params?._uid || mockCookies._uid,
            realname: user.phone || '模拟演练',
            subject: lcrSubj,
            level: 'error',
            hint: `${lcrDiag}（活动要求：${locInfo}）`,
            status: `【演练】位置签到 - ${lcrFailRes}`,
            mailing: user.mailing,
          });
          const okSent = await sendEmail({
            aid: 'SIM_GEN_OK',
            uid: user.params?._uid || mockCookies._uid,
            realname: user.phone || '模拟演练',
            subject: '【签到成功】普通签到（演练）',
            level: 'success',
            status: '【演练】普通签到 - [通用]签到成功',
            mailing: user.mailing,
          });
          if (failSent && okSent) {
            console.log(green('✔ 两封演练邮件（红标失败 + 绿标成功）已发送，请去 QQ 邮箱查看效果！'));
          } else {
            console.log(red('✖ 演练邮件发送失败，请确认已关闭节点后重试。'));
            process.exitCode = 1;
          }
        }
      }
    }

    // 6. 二维码签到（POST 表单 + enc + 数值型 location.result=1 + locationResult.mockData）
    {
      signResponder = () => 'success';
      const qrRes = await QRCodeSign({
        name: '测试同学',
        activeId: 'SIM_QR_OK',
        courseId: '9001',
        classId: '8001',
        enc: 'MOCK_QR_ENC_888',
        lat: '39.915000',
        lon: '116.404000',
        address: '示例大学教室A',
        altitude: '100',
        ...mockCookies,
      });
      assert.strictEqual(qrRes, '[二维码]签到成功');
      const qrCall = signCalls[signCalls.length - 1];
      assertModernSignHeaders(qrCall);
      assert.strictEqual(qrCall.enc, 'MOCK_QR_ENC_888');
      assert.strictEqual(qrCall.vpProbability, '-1');
      const locJson = JSON.parse(qrCall.location);
      const locResultJson = JSON.parse(qrCall.locationResult);
      assert.strictEqual(locJson.result, 1, 'location.result 必须为数字 1');
      assert.strictEqual(locResultJson.mockData.strategy, 0);
      assert.strictEqual(locResultJson.mockData.probability, -1);
      console.log(green('✔ [6/7] 二维码签到模拟通过（POST 表单 + enc + location.result=1 + locationResult.mockData）'));
    }

    // 7. 风控自愈闭环（同设备重复签到自动换 deviceCode + validate_<enc2> 纯协议滑块解码过码重发）
    {
      // 7a: 同一设备不允许重复签到 -> 自动重置 deviceCode 二次提交成功
      let firstDeviceCode = '';
      signResponder = (call, count) => {
        if (count === 1) {
          firstDeviceCode = call.deviceCode;
          return '同一设备不允许重复签到';
        }
        return call.deviceCode !== firstDeviceCode ? 'success' : '同一设备不允许重复签到';
      };
      const devResetRes = await GeneralSign({
        name: '测试同学',
        activeId: 'SIM_HEAL_DEV',
        courseId: '9001',
        classId: '8001',
        ...mockCookies,
      });
      assert.strictEqual(devResetRes, '[通用]签到成功');
      assert.strictEqual(activeIdCallCounts.get('SIM_HEAL_DEV'), 2);
      const afterResetCall = signCalls[signCalls.length - 1];
      assert.notStrictEqual(afterResetCall.deviceCode, firstDeviceCode, '重试应生成全新的 deviceCode');

      // 7b: 纯 TS 滑块缺口识别精度 + validate_<enc2> 全自动过码闭环
      const directOffset = predictSliderXOffset(syntheticCaptcha.shadePng, syntheticCaptcha.cutoutPng);
      assert.ok(
        directOffset !== null && Math.abs(directOffset - syntheticCaptcha.expectedOffset) <= 2,
        `滑块缺口识别偏差过大: got=${directOffset}, expected=${syntheticCaptcha.expectedOffset}`
      );

      signResponder = (call, count) => {
        if (count === 1) return 'validate_MOCK_ENC2_TOKEN';
        return call.validate === 'MOCK_VALIDATE_PASS_999' && call.enc2 === 'MOCK_ENC2_TOKEN'
          ? 'success'
          : 'validate';
      };
      const captchaRes = await GeneralSign({
        name: '测试同学',
        activeId: 'SIM_HEAL_CAPTCHA',
        courseId: '9001',
        classId: '8001',
        ...mockCookies,
      });
      assert.strictEqual(captchaRes, '[通用]签到成功');
      assert.strictEqual(activeIdCallCounts.get('SIM_HEAL_CAPTCHA'), 2);
      const afterCaptchaCall = signCalls[signCalls.length - 1];
      assert.strictEqual(afterCaptchaCall.validate, 'MOCK_VALIDATE_PASS_999');
      assert.strictEqual(afterCaptchaCall.enc2, 'MOCK_ENC2_TOKEN');

      console.log(
        green(
          `✔ [7/7] 风控自愈闭环模拟通过（同设备自动换 deviceCode + 合成 PNG 滑块识别 x=${directOffset} 自动过 validate_<enc2>）`
        )
      );
    }

    if (!sendRealMail) {
      console.log(blue('\n提示：如需往 QQ 邮箱发送红/绿卡片演练邮件看真机效果，关节点后运行：pnpm test-sim -- --mail'));
    }
    console.log(green('\n=== 全部 7 大场景全链路模拟演练通过！ ===\n'));
  } finally {
    PPTSIGN.URL = originalUrls.PPTSIGN;
    PRESIGN.URL = originalUrls.PRESIGN;
    WEIXIN_PRESIGN.URL = originalUrls.WEIXIN_PRESIGN;
    CAPTCHA_CONF.URL = originalUrls.CAPTCHA_CONF;
    CAPTCHA_IMAGE.URL = originalUrls.CAPTCHA_IMAGE;
    CAPTCHA_RESULT.URL = originalUrls.CAPTCHA_RESULT;
    PANCHAOXING.URL = originalUrls.PANCHAOXING;
    PANLIST.URL = originalUrls.PANLIST;
    PANTOKEN.URL = originalUrls.PANTOKEN;
    PANUPLOAD.URL = originalUrls.PANUPLOAD;
    setDeviceProfileMemoryOnly(false);
    if (helperServer) {
      helperServer.stop();
    }
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  }
})().catch((err) => {
  console.error(red('\n✖ 全场景模拟演练失败:'), err);
  process.exit(1);
});
