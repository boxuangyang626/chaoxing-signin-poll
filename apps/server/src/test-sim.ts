import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import http, { IncomingMessage, ServerResponse } from 'http';
import { blue, green, red, yellow } from 'kolorist';
import net from 'net';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import {
  ACTIVELIST,
  CAPTCHA_CONF,
  CAPTCHA_IMAGE,
  CAPTCHA_RESULT,
  CHECK_FACE_RESULT,
  CHECK_SIGN_CODE,
  CLOUD_SHARED_IMAGE,
  FACE_PROFILE_PHOTO,
  PANCHAOXING,
  PANLIST,
  PANTOKEN,
  PANUPLOAD,
  PPTSIGN,
  PRESIGN,
  SIGN_DETAIL,
  USER_INFO_SSO,
  WEIXIN_PRESIGN,
} from './configs/api';
import {
  checkQRCodeExpired,
  checkSignCode,
  getCourseActivities,
  getSignType,
  preSign,
} from './functions/activity';
import { GeneralSign, GestureSign } from './functions/general';
import { LocationSign, parsePresetAddressInput, validateLocationCoords } from './functions/location';
import {
  buildMultipartBuffer,
  getObjectIdFromcxPan,
  mutateImageForAntiDuplication,
  PhotoSign,
  resolveFaceImageForSign,
  uploadPhoto,
} from './functions/photo';
import { parseChaoxingQRCode, QRCodeSign } from './functions/qrcode';
import { getPanToken, syncUserIdentitySso } from './functions/user';
import {
  getOnnxAcceleratorStatus,
  isAllowedCaptchaImageUrl,
  predictSliderXOffset,
  runYoloSliderPostprocess,
  setOnnxAcceleratorOverridesForTest,
  tryPredictSliderXOffsetWithOnnx,
} from './utils/captcha';
import {
  buildChaoxingUserAgent,
  buildEncryptedDeviceInfo,
  buildFaceResultPayloadFromCidSc,
  CHAOXING_LOGIN_AES_KEY,
  CHAOXING_UA_SCHILD_SALT,
  encryptLoginFieldAES,
  getOrCreateDeviceProfile,
  md5Hex,
  setDeviceInfoPublicKeyPemForTest,
  setDeviceProfileMemoryOnly,
} from './utils/chaoxingProtocol';
import {
  isValidFaceObjectId,
  resolveSafeFaceCachePath,
  setFaceCacheMemoryOnly,
} from './utils/faceHelper';
import { getJsonObject } from './utils/file';
import { resolveHelperBaseUrl, SignHelperServer } from './utils/helperServer';
import { renderEmailPayload, sendEmail } from './utils/mailer';
import { clearAccountCookieJar, getAccountCookieJarSnapshot, request } from './utils/request';
import {
  buildEmailSubject,
  classifySignOutcome,
  diagnoseSignFailure,
  formatLocationActivityInfo,
  isSignSuccessResult,
} from './utils/signFeedback';
import { atomicWriteFileSync, backupCorruptFileSync } from './utils/storagePath';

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
  currentFaceId: string;
  ifCFP: string;
  faceEnc: string;
  faceCode: string;
  faceFailConfirmed: string;
  faceFailCode: string;
}

function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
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
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const idat = zlib.deflateSync(raw);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, makeChunk('IHDR', ihdr), makeChunk('IDAT', idat), makeChunk('IEND', Buffer.alloc(0))]);
}

function buildSyntheticFacePng(width = 48, height = 48): Buffer {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      rgba[idx] = (120 + x * 2) & 0xff;
      rgba[idx + 1] = (100 + y * 2) & 0xff;
      rgba[idx + 2] = 140;
      rgba[idx + 3] = 255;
    }
  }
  return encodeRgbaPng(width, height, rgba);
}

function buildSyntheticCaptchaImages(gapX: number, gapY = 50, boxSize = 48, cutoutLeftPad = 4) {
  const shadeW = 320;
  const shadeH = 160;
  const shadeRgba = new Uint8Array(shadeW * shadeH * 4);
  for (let y = 0; y < shadeH; y++) {
    for (let x = 0; x < shadeW; x++) {
      const idx = (y * shadeW + x) * 4;
      const base = 180 + Math.round(((x + y) % 40) * 0.5);
      shadeRgba[idx] = base;
      shadeRgba[idx + 1] = base - 5;
      shadeRgba[idx + 2] = base - 10;
      shadeRgba[idx + 3] = 255;
    }
  }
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
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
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

(async function main() {
  const sendRealMail = process.argv.includes('--mail');
  setDeviceProfileMemoryOnly(true);
  setFaceCacheMemoryOnly(true);
  clearAccountCookieJar();

  const originalUrls = {
    ACTIVELIST: ACTIVELIST.URL,
    PPTSIGN: PPTSIGN.URL,
    PRESIGN: PRESIGN.URL,
    WEIXIN_PRESIGN: WEIXIN_PRESIGN.URL,
    CHECK_SIGN_CODE: CHECK_SIGN_CODE.URL,
    SIGN_DETAIL: SIGN_DETAIL.URL,
    CHECK_FACE_RESULT: CHECK_FACE_RESULT.URL,
    FACE_PROFILE_PHOTO: FACE_PROFILE_PHOTO.URL,
    CLOUD_SHARED_IMAGE: CLOUD_SHARED_IMAGE.URL_TEMPLATE,
    USER_INFO_SSO: USER_INFO_SSO.URL,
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
  let uploadCounter = 0;
  let lastUploadedRawBody: Buffer = Buffer.alloc(0);
  let preSignMethod = '';
  let preSignBody = '';
  let preSignResponseHtml = '<html><body>"primaryAttend":{"status":0}</body></html>';
  let weixinGestureCode = '12369';
  let expectedPasswordSignCode = '8421';
  let activeQrCode = 'VALID_QR_CODE_100';
  let activeQrIsOver = 0;
  const syntheticCaptcha = buildSyntheticCaptchaImages(172, 50, 48, 4);
  const syntheticFacePng = buildSyntheticFacePng(48, 48);

  // 为人脸签名联调生成临时 1024-bit RSA 密钥对（私钥签发 mock clientId，公钥校验完整模幂解密链路）
  const testRsaKeys = crypto.generateKeyPairSync('rsa', {
    modulusLength: 1024,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  const mockFaceCid = 'MOCK_CID_88';
  const mockFaceSc = 'MOCK_SC_SECRET_99';
  const mockSignedClientId = crypto
    .privateEncrypt(
      {
        key: testRsaKeys.privateKey,
        padding: crypto.constants.RSA_PKCS1_PADDING,
      },
      Buffer.from(JSON.stringify({ cid: mockFaceCid, sc: mockFaceSc }), 'utf8')
    )
    .toString('base64');

  const faceCheckCalls: Array<{ activeId: string; currentFaceId: string; signTokenValid: boolean }> = [];
  const signCalls: RecordedSignCall[] = [];
  let signResponder: (call: RecordedSignCall, countForActiveId: number) => string = () => 'success';
  const activeIdCallCounts = new Map<string, number>();

  let mockBase = '';
  let tempOnnxFile = '';

  const mockServer = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');

    if (u.pathname === '/sso/userLogin4Uname') {
      await readRawBody(req);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': ['SSO_SESSION=SSO_OK_123; Path=/'],
      });
      res.end(
        JSON.stringify({
          msg: {
            uid: 1001,
            puid: 1001,
            fid: 4321,
            name: '测试同学',
            clientId: mockSignedClientId,
          },
        })
      );
      return;
    }

    if (u.pathname === '/newsign/preSign') {
      preSignMethod = String(req.method || '');
      preSignBody = (await readRawBody(req)).toString('utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': [
          'CX_PRESIGN_SESS=PRE_TOK_777; Path=/',
          'route=EDGE_NODE_A; Path=/',
        ],
      });
      res.end(preSignResponseHtml);
      return;
    }

    if (u.pathname === '/weixin/preSign') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<input type="hidden" id="signCode" value="${weixinGestureCode}" />`);
      return;
    }

    if (u.pathname === '/sign/checkSignCode') {
      const code = u.searchParams.get('signCode') || '';
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ result: code === expectedPasswordSignCode ? 1 : 0 }));
      return;
    }

    if (u.pathname === '/newsign/signDetail') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ isOver: activeQrIsOver, signCode: activeQrCode }));
      return;
    }

    if (u.pathname === '/face/profilePhoto') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ data: { oldObjectId: 'MOCK_FACE_ORIGIN_OBJ' } }));
      return;
    }

    if (u.pathname.startsWith('/cloud/face/')) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(syntheticFacePng);
      return;
    }

    if (u.pathname === '/pptSign/check-face-result') {
      const activeId = u.searchParams.get('activeId') || '';
      const faceResult = JSON.parse(u.searchParams.get('faceResult') || '{}');
      const expectedPayload = buildFaceResultPayloadFromCidSc(
        mockFaceCid,
        mockFaceSc,
        String(faceResult.currentFaceId || ''),
        String(faceResult.cxtime || '')
      );
      const valid = faceResult.signToken === expectedPayload.signToken && faceResult.cxcid === mockFaceCid;
      faceCheckCalls.push({
        activeId,
        currentFaceId: String(faceResult.currentFaceId || ''),
        signTokenValid: valid,
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify(
          valid
            ? { status: 1, enc: `FACE_ENC_FOR_${faceResult.currentFaceId}`, code: 'CFR000' }
            : { status: 0, code: 'CFR002' }
        )
      );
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
        currentFaceId: params.get('currentFaceId') || '',
        ifCFP: params.get('ifCFP') || '',
        faceEnc: params.get('faceEnc') || '',
        faceCode: params.get('faceCode') || '',
        faceFailConfirmed: params.get('faceFailConfirmed') || '',
        faceFailCode: params.get('faceFailCode') || '',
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
      lastUploadedRawBody = body;
      uploadCounter += 1;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ objectId: uploadCounter === 1 ? 'MOCK_UPLOAD_OBJ' : `MOCK_MUTATED_OBJ_${uploadCounter}` }));
      return;
    }

    if (u.pathname === '/active/list') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ data: { activeList: [] } }));
      return;
    }

    if (u.pathname === '/net/deflate') {
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Encoding': 'deflate',
      });
      res.end(zlib.deflateSync(Buffer.from('DEFLATE_OK_PAYLOAD', 'utf8')));
      return;
    }

    if (u.pathname === '/net/br') {
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Encoding': 'br',
      });
      res.end(zlib.brotliCompressSync(Buffer.from('BROTLI_OK_PAYLOAD', 'utf8')));
      return;
    }

    if (u.pathname === '/net/oversize') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('A'.repeat(4096));
      return;
    }

    if (u.pathname === '/net/set-secure-cookie') {
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Set-Cookie': [
          'SEC_ONLY=SECRET_HTTPS_VAL; Path=/; Secure',
          'EVIL_CROSS=BAD; Domain=evil.com; Path=/',
        ],
      });
      res.end('ok');
      return;
    }

    if (u.pathname === '/net/echo-cookie') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(String(req.headers.cookie || ''));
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
    ACTIVELIST.URL = `${mockBase}/active/list`;
    PPTSIGN.URL = `${mockBase}/pptSign/stuSignajax`;
    PRESIGN.URL = `${mockBase}/newsign/preSign`;
    WEIXIN_PRESIGN.URL = `${mockBase}/weixin/preSign`;
    CHECK_SIGN_CODE.URL = `${mockBase}/sign/checkSignCode`;
    SIGN_DETAIL.URL = `${mockBase}/newsign/signDetail`;
    CHECK_FACE_RESULT.URL = `${mockBase}/pptSign/check-face-result`;
    FACE_PROFILE_PHOTO.URL = `${mockBase}/face/profilePhoto`;
    CLOUD_SHARED_IMAGE.URL_TEMPLATE = `${mockBase}/cloud/face/%s.png`;
    USER_INFO_SSO.URL = `${mockBase}/sso/userLogin4Uname`;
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

    console.log(blue('\n=== 开始 12 大场景全链路本地模拟演练（零真实签到 / 不动 storage.json 与 signed.json）===\n'));

    // 1. 协议层、加解密与动态 CookieJar 跨请求透传 + 启动同步 clientId
    {
      const profile = getOrCreateDeviceProfile(mockCookies._uid);
      const ua = buildChaoxingUserAgent(profile);
      const coreMatch = ua.match(/\(device:[^)]+\) .+$/);
      assert.ok(coreMatch, 'UA 格式异常');
      const expectedSchild = md5Hex(`(schild:${CHAOXING_UA_SCHILD_SALT}) ${coreMatch![0]}`);
      assert.ok(ua.includes(`(schild:${expectedSchild})`), 'schild MD5 签名不一致');

      const plainSecret = 'MockPass_123456';
      const cipherB64 = encryptLoginFieldAES(plainSecret);
      const keyBuf = Buffer.from(CHAOXING_LOGIN_AES_KEY, 'utf8');
      const decipher = crypto.createDecipheriv('aes-128-cbc', keyBuf, keyBuf);
      const decrypted = Buffer.concat([decipher.update(Buffer.from(cipherB64, 'base64')), decipher.final()]).toString('utf8');
      assert.strictEqual(decrypted, plainSecret, 'AES/CBC 登录加密还原校验失败');

      const rsaDeviceData = buildEncryptedDeviceInfo(mockCookies._uid);
      assert.ok(Buffer.from(rsaDeviceData, 'base64').length >= 256, 'RSA 分块加密输出长度异常');

      // 模拟 poll.ts 启动静默同步 SSO -> 落入设备档案 clientId 并自动保存 SSO Set-Cookie
      const ssoRes = await syncUserIdentitySso(mockCookies, mockCookies._uid);
      assert.strictEqual(ssoRes?.clientId, mockSignedClientId);
      assert.strictEqual(ssoRes?.fid, '4321');
      assert.strictEqual(getOrCreateDeviceProfile(mockCookies._uid).clientId, mockSignedClientId);

      // 验证新版 POST preSign 响应下发的 Set-Cookie 自动进入 CookieJar 并透传给后续 stuSignajax
      preSignResponseHtml = '<html><body>"primaryAttend":{"status":0}</body></html>';
      const stReady = await preSign({ activeId: 'SIM_PRE_1', courseId: '100', classId: '200', ...mockCookies });
      assert.strictEqual(preSignMethod, 'POST');
      assert.strictEqual(preSignBody, 'ext=');
      assert.strictEqual(stReady, 'READY');

      const jarSnap = getAccountCookieJarSnapshot(mockCookies._uid);
      assert.strictEqual(jarSnap.CX_PRESIGN_SESS, 'PRE_TOK_777', 'CookieJar 应保存 preSign 下发的临时 Cookie');
      assert.strictEqual(jarSnap.route, 'EDGE_NODE_A');

      preSignResponseHtml = '<html><body>"primaryAttend":{"status":1}</body></html>';
      assert.strictEqual(await preSign({ activeId: 'SIM_PRE_2', courseId: '100', classId: '200', ...mockCookies }), 'ALREADY_SIGNED');

      preSignResponseHtml = '<html><body>下次早点哦</body></html>';
      assert.strictEqual(await preSign({ activeId: 'SIM_PRE_3', courseId: '100', classId: '200', ...mockCookies }), 'EXPIRED');

      console.log(green('✔ [1/12] 协议加密 + SSO 同步 clientId + 动态 CookieJar 跨请求保存通过'));
    }

    // 2. 普通签到（POST + CookieJar 自动透传验证 + 成功绿卡 + 失败红卡）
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
      assert.ok(lastOk.cookie.includes('CX_PRESIGN_SESS=PRE_TOK_777'), 'stuSignajax 应自动携带 preSign 下发的临时 Cookie');
      assert.ok(lastOk.cookie.includes('route=EDGE_NODE_A'), 'stuSignajax 应自动携带 route Cookie');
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
      console.log(green('✔ [2/12] 普通签到模拟通过（POST + CookieJar 透传 + 成功绿卡 + 失败红卡）'));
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
      assert.strictEqual(lastGesture.signCode, '12369');
      assert.strictEqual(okRes, '[手势]签到成功');

      const failRes = await GestureSign({ name: '测试同学', activeId: 'SIM_GESTURE_FAIL', ...mockCookies });
      assert.strictEqual(isSignSuccessResult(failRes), false);
      console.log(green('✔ [3/12] 手势签到模拟通过（微信页自动扣取 signCode=12369 + POST 提交）'));
    }

    // 4. 拍照签到（云盘 0.jpg 直签 + 缺图转同学拍照代签闭环 + 幂等防重）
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
      assertModernSignHeaders(signCalls[signCalls.length - 1]);
      assert.strictEqual(signCalls[signCalls.length - 1].objectId, 'MOCK_OBJ_001');
      assert.strictEqual(directRes, '[拍照]签到成功');

      panHasZeroJpg = false;
      assert.strictEqual(await getObjectIdFromcxPan(mockCookies), null);

      const helperPort = await getFreePort();
      helperServer = new SignHelperServer(helperPort);
      assert.strictEqual(await helperServer.start(), true);

      const task = helperServer.createTask({
        kind: 'photo',
        activeId: 'SIM_PHOTO_FALLBACK',
        title: '模拟示例课程拍照签到',
        signType: '拍照签到',
        onSignPhoto: async (buffer: Buffer) => {
          const tokenJson = JSON.parse(await getPanToken(mockCookies));
          const uploadRaw = await uploadPhoto({ ...mockCookies, token: tokenJson._token, buffer });
          const uploadRes = JSON.parse(uploadRaw);
          if (!uploadRes?.objectId) return { ok: false, message: '上传失败' };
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

      const pageRes = await httpRequest(`http://127.0.0.1:${helperPort}/help?token=${task.token}`);
      assert.strictEqual(pageRes.statusCode, 200);
      assert.ok(pageRes.body.includes('模拟示例课程拍照签到'));

      const callsBeforeSubmit = signCalls.length;
      const submitRes = await httpRequest(`http://127.0.0.1:${helperPort}/api/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Helper-Token': task.token },
        body: JSON.stringify({
          imageBase64: `data:image/png;base64,${TINY_PNG_BASE64}`,
        }),
      });
      const submitJson = JSON.parse(submitRes.body);
      assert.strictEqual(submitJson.ok, true);
      assert.strictEqual(submitJson.used, true);
      assert.ok(uploadedPhotoBufferSize > 0);
      assert.strictEqual(signCalls[signCalls.length - 1].objectId, 'MOCK_UPLOAD_OBJ');

      const dupRes = await httpRequest(`http://127.0.0.1:${helperPort}/api/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Helper-Token': task.token },
        body: JSON.stringify({
          imageBase64: `data:image/png;base64,${TINY_PNG_BASE64}`,
        }),
      });
      assert.strictEqual(JSON.parse(dupRes.body).used, true);
      assert.strictEqual(signCalls.length, callsBeforeSubmit + 1);

      helperServer.stop();
      helperServer = null;
      console.log(green('✔ [4/12] 拍照签到模拟通过（POST 直签 + 缺图同学代签上传闭环 + 幂等防重）'));
    }

    // 5. 位置签到（POST + locationResult.mockData + 抖动/收紧 + 中心点优先 + LCR007 + 坐标自检）
    {
      assert.strictEqual(getSignType({ otherId: 4, ifphoto: 0 }), '位置签到');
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
      assert.strictEqual(encCall.address, specialAddr);
      assert.strictEqual(encCall.latitude, '39.915000');
      assert.strictEqual(encCall.longitude, '116.404000');
      assert.strictEqual(encCall.vpProbability, '-1');
      const locResObj = JSON.parse(encCall.locationResult);
      assert.strictEqual(locResObj.result, 1);
      assert.strictEqual(locResObj.mockData.strategy, 0);
      assert.strictEqual(locResObj.mockData.probability, -1);

      // 老师下发活动中心点优先命中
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
      assert.strictEqual(signCalls[signCalls.length - 1].address, '老师指定教学楼中心');

      // errorLocation 自动收紧抖动重试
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
      assert.ok(Math.abs(Number(signCalls[signCalls.length - 1].latitude) - 39.915) <= 0.000011);

      // 多预设切换 + 已签早停 + LCR007 红卡 + 坐标自检
      signResponder = (_call, count) => (count === 1 ? 'locationAuthError_LCR007' : 'success');
      assert.strictEqual(
        await LocationSign({
          name: '测试同学',
          activeId: 'SIM_LOC_RETRY_OK',
          presetAddress: [
            { lon: '116.404000', lat: '39.915000', address: '预设一号点' },
            { lon: '116.405000', lat: '39.916000', address: '预设二号点' },
          ],
          ...mockCookies,
        }),
        '[位置]签到成功'
      );

      signResponder = () => '您已签到过了';
      assert.strictEqual(
        isSignSuccessResult(
          await LocationSign({
            name: '测试同学',
            activeId: 'SIM_LOC_ALREADY',
            presetAddress: [
              { lon: '116.404000', lat: '39.915000', address: '预设一号点' },
              { lon: '116.405000', lat: '39.916000', address: '预设二号点' },
            ],
            ...mockCookies,
          })
        ),
        true
      );
      assert.strictEqual(activeIdCallCounts.get('SIM_LOC_ALREADY'), 1);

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
      const lcrDiag = diagnoseSignFailure('位置签到', lcrFailRes);
      const locInfo = formatLocationActivityInfo({
        ifopenAddress: 1,
        locationText: '示例大学(南区)示例省示例市示例路1号',
        locationRange: '100',
      });
      assert.ok((validateLocationCoords({ lon: '', lat: '39.915000', address: '空' }) || '').includes('不能为空'));
      assert.ok((validateLocationCoords({ lon: '39.915000', lat: '116.404000', address: '反' }) || '').includes('填反'));
      assert.strictEqual(parsePresetAddressInput('116.404000， 39.915000 / 示例大学 教学楼').ok, true);
      assert.notStrictEqual(resolveHelperBaseUrl(55055, null, true).source, 'cpolar.log');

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
          `✔ [5/12] 位置签到模拟通过（POST + locationResult.mockData + 老师中心点优先 + errorLocation 收紧 + 本地 ${localPresetCount} 个预设正常）`
        )
      );

      if (sendRealMail) {
        const user = getJsonObject('configs/storage.json')?.users?.[0];
        if (user?.mailing?.enabled) {
          await sendEmail({
            aid: 'SIM_LOC_LCR007',
            uid: user.params?._uid || mockCookies._uid,
            realname: user.phone || '模拟演练',
            subject: lcrSubj,
            level: 'error',
            hint: `${lcrDiag}（活动要求：${locInfo}）`,
            status: `【演练】位置签到 - ${lcrFailRes}`,
            mailing: user.mailing,
          });
        }
      }
    }

    // 6. 二维码签到增强（SIGNIN/URL/静态码解析 + 动态码过期检查 + 活动中心坐标 POST）
    {
      const p1 = parseChaoxingQRCode('SIGNIN:aid=556677&source=15&Code=AB-12&enc=ENC-ABC-123');
      assert.strictEqual(p1?.aid, '556677');
      assert.strictEqual(p1?.code, 'AB-12', '含连字符的 Code 不得被截断');
      assert.strictEqual(p1?.enc, 'ENC-ABC-123', '含连字符的 enc 不得被截断');
      assert.strictEqual(p1?.isStaticQRCode, false);

      const pStatic = parseChaoxingQRCode('SIGNIN:aid=556677&c=STATIC_CODE_9');
      assert.strictEqual(pStatic?.aid, '556677');
      assert.strictEqual(pStatic?.code, 'STATIC_CODE_9');
      assert.strictEqual(pStatic?.enc, undefined);
      assert.strictEqual(pStatic?.isStaticQRCode, true);

      const pUrl = parseChaoxingQRCode('https://mobilelearn.chaoxing.com/widget/sign/e?id=889900&c=CODE_URL&enc=ENC_URL_999');
      assert.strictEqual(pUrl?.aid, '889900');
      assert.strictEqual(pUrl?.code, 'CODE_URL');
      assert.strictEqual(pUrl?.enc, 'ENC_URL_999');

      // 动态码过期检查
      activeQrCode = 'VALID_QR_CODE_100';
      activeQrIsOver = 0;
      assert.strictEqual(
        await checkQRCodeExpired({ activeId: '556677', code: 'VALID_QR_CODE_100', ...mockCookies }),
        false
      );
      assert.strictEqual(
        await checkQRCodeExpired({ activeId: '556677', code: 'OLD_EXPIRED_CODE', ...mockCookies }),
        true
      );

      signResponder = () => 'success';
      const qrRes = await QRCodeSign({
        name: '测试同学',
        activeId: 'SIM_QR_OK',
        courseId: '9001',
        classId: '8001',
        enc: 'MOCK_QR_ENC_888',
        lat: '39.918000',
        lon: '116.408000',
        address: '老师指定二维码中心点',
        altitude: '100',
        ...mockCookies,
      });
      assert.strictEqual(qrRes, '[二维码]签到成功');
      const qrCall = signCalls[signCalls.length - 1];
      assertModernSignHeaders(qrCall);
      assert.strictEqual(qrCall.enc, 'MOCK_QR_ENC_888');
      assert.strictEqual(JSON.parse(qrCall.location).result, 1);
      assert.strictEqual(JSON.parse(qrCall.locationResult).mockData.probability, -1);
      console.log(green('✔ [6/12] 二维码增强模拟通过（SIGNIN/URL/静态码解析 + 过期检查 + POST locationResult）'));
    }

    // 7. 签到码签到 cpolar 远程代填闭环（kind: 'password' + checkSignCode 核对 + POST 带 signCode & 位置）
    {
      expectedPasswordSignCode = '8421';
      signResponder = (call) => (call.signCode === '8421' ? 'success' : '签到码错误');

      const pwdPort = await getFreePort();
      helperServer = new SignHelperServer(pwdPort);
      assert.strictEqual(await helperServer.start(), true);

      const pwdTask = helperServer.createTask({
        kind: 'password',
        activeId: 'SIM_PWD_REMOTE',
        title: '模拟示例课程签到码',
        signType: '签到码签到',
        codeLength: 4,
        onSignPassword: async (signCode: string) => {
          const valid = await checkSignCode({ activeId: 'SIM_PWD_REMOTE', signCode, ...mockCookies });
          if (!valid) return { ok: false, message: '[签到码]签到码错误' };
          const resText = await GeneralSign({
            ...mockCookies,
            name: '测试同学',
            activeId: 'SIM_PWD_REMOTE',
            courseId: '9001',
            classId: '8001',
            signCode,
            location: { lat: '39.918000', lon: '116.408000', address: '老师指定教学楼' },
          });
          return { ok: isSignSuccessResult(resText), message: resText };
        },
      });

      const pwdPage = await httpRequest(`http://127.0.0.1:${pwdPort}/help?token=${pwdTask.token}`);
      assert.strictEqual(pwdPage.statusCode, 200);
      assert.ok(pwdPage.body.includes('4 位签到码'), '代填页应显示位数提示');
      assert.ok(pwdPage.body.includes('模拟示例课程签到码'));

      // 位数不对拦截 400
      const badLenRes = await httpRequest(`http://127.0.0.1:${pwdPort}/api/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: pwdTask.token, signCode: '12' }),
      });
      assert.strictEqual(badLenRes.statusCode, 400);

      // 错码被 checkSignCode 拦截，未触发 stuSignajax
      const callsBeforePwd = signCalls.length;
      const wrongCodeRes = await httpRequest(`http://127.0.0.1:${pwdPort}/api/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: pwdTask.token, signCode: '0000' }),
      });
      assert.strictEqual(JSON.parse(wrongCodeRes.body).ok, false);
      assert.strictEqual(signCalls.length, callsBeforePwd, '错码在 checkSignCode 阶段就应被拦截');

      // 正确签到码提交成功并带 locationResult
      const okCodeRes = await httpRequest(`http://127.0.0.1:${pwdPort}/api/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: pwdTask.token, signCode: '8421' }),
      });
      const okCodeJson = JSON.parse(okCodeRes.body);
      assert.strictEqual(okCodeJson.ok, true);
      assert.strictEqual(okCodeJson.used, true);
      const lastPwdCall = signCalls[signCalls.length - 1];
      assertModernSignHeaders(lastPwdCall);
      assert.strictEqual(lastPwdCall.signCode, '8421');
      assert.strictEqual(JSON.parse(lastPwdCall.locationResult).mockData.strategy, 0);

      helperServer.stop();
      helperServer = null;
      console.log(green('✔ [7/12] 签到码远程代填闭环模拟通过（位数校验 + checkSignCode 拦截错码 + 正确码带坐标 POST）'));
    }

    // 8. 人脸识别签到全链路 + 防复用图像变异重传 + faceFailConfirmed=1 强确认
    {
      setDeviceInfoPublicKeyPemForTest(testRsaKeys.publicKey);
      const faceCtx = await resolveFaceImageForSign(mockCookies);
      assert.ok(faceCtx && faceCtx.objectId === 'MOCK_FACE_ORIGIN_OBJ' && faceCtx.imageBuffer, '应拉取到官方人脸底照');

      // 验证图像变异确实改变字节哈希且保持合法 PNG
      const mutatedCheck = mutateImageForAntiDuplication(faceCtx!.imageBuffer!);
      assert.notStrictEqual(md5Hex(mutatedCheck), md5Hex(faceCtx!.imageBuffer!), '图像变异后哈希必须改变');
      assert.strictEqual(mutatedCheck[0], 0x89, '变异后仍应保持合法 PNG 头');

      // 第 1 次返回「签到环境异常，请重新进入签到页」-> 自动变异重传换新 objectId 与新 faceEnc
      // 第 2 次返回「faceFail_2」-> 自动补 faceFailCode=2 & faceFailConfirmed=1
      // 第 3 次返回「success」
      signResponder = (call, count) => {
        if (count === 1) {
          assert.strictEqual(call.currentFaceId, 'MOCK_FACE_ORIGIN_OBJ');
          assert.strictEqual(call.faceEnc, 'FACE_ENC_FOR_MOCK_FACE_ORIGIN_OBJ');
          assert.strictEqual(call.ifCFP, '0');
          assert.strictEqual(call.faceFailConfirmed, '0');
          return '签到环境异常，请重新进入签到页';
        }
        if (count === 2) {
          assert.notStrictEqual(call.currentFaceId, 'MOCK_FACE_ORIGIN_OBJ', '变异重传后必须使用新 objectId');
          assert.strictEqual(call.faceEnc, `FACE_ENC_FOR_${call.currentFaceId}`, '变异重传后必须使用新 faceEnc');
          assert.strictEqual(call.faceFailConfirmed, '0');
          return 'faceFail_2';
        }
        assert.strictEqual(call.faceFailCode, '2', 'faceFail 重试应携带 faceFailCode=2');
        assert.strictEqual(call.faceFailConfirmed, '1', 'faceFail 重试应设置 faceFailConfirmed=1');
        return 'success';
      };

      const faceSignRes = await LocationSign({
        name: '测试同学',
        activeId: 'SIM_FACE_FULL_HEAL',
        courseId: '9001',
        classId: '8001',
        lat: '39.915000',
        lon: '116.404000',
        address: '人脸校验教室',
        faceContext: faceCtx,
        ...mockCookies,
      });
      assert.strictEqual(faceSignRes, '[位置]签到成功');
      assert.strictEqual(activeIdCallCounts.get('SIM_FACE_FULL_HEAL'), 3);
      assert.ok(faceCheckCalls.length >= 2 && faceCheckCalls.every((c) => c.signTokenValid), '人脸 signToken 验签必须全通过');
      assert.ok(lastUploadedRawBody.length > 0);
      setDeviceInfoPublicKeyPemForTest(null);
      console.log(green('✔ [8/12] 人脸签到全链路通过（拉底照 + RSA解clientId算signToken换faceEnc + 复用风控变异重传 + faceFailConfirmed=1）'));
    }

    // 9. 滑块可选 ONNX 高精加速插口（默认静默回落 + Mock ONNX 640x640/NMS 端到端验证）
    {
      const defaultStatus = getOnnxAcceleratorStatus();
      assert.strictEqual(defaultStatus.ready, false, '未配置 captcha.ort 时应静默未启用');
      assert.strictEqual(await tryPredictSliderXOffsetWithOnnx(syntheticCaptcha.shadePng), null);

      // 构造 2 个重叠检测框（检验 NMS 与 EDGE_OFFSET=4 换算）
      // 原图 320x160 -> paddedLength=320；在 640x640 空间放中心 x=392, w=96 => left=344 => 344*320/640 - 4 = 168
      const mockYoloOut = new Float32Array([
        392, 396, // cx
        248, 250, // cy
        96, 96,   // w
        96, 96,   // h
        0.92, 0.78, // score
      ]);
      assert.strictEqual(runYoloSliderPostprocess(mockYoloOut, 2, 320), 168);

      tempOnnxFile = path.join(os.tmpdir(), `mock_captcha_${Date.now()}.ort`);
      fs.writeFileSync(tempOnnxFile, Buffer.from('MOCK_ORT'));
      let capturedDims: number[] = [];
      setOnnxAcceleratorOverridesForTest({
        modelPath: tempOnnxFile,
        ortLoader: () => ({
          Tensor: class MockTensor {
            constructor(public type: string, public data: Float32Array, public dims: number[]) {
              capturedDims = dims;
            }
          },
          InferenceSession: {
            create: async () => ({
              run: async () => ({
                output0: { data: mockYoloOut, dims: [1, 5, 2] },
              }),
            }),
          },
        }),
      });
      assert.strictEqual(getOnnxAcceleratorStatus().ready, true);
      const onnxX = await tryPredictSliderXOffsetWithOnnx(syntheticCaptcha.shadePng);
      assert.strictEqual(onnxX, 168);
      assert.deepStrictEqual(capturedDims, [1, 3, 640, 640]);
      setOnnxAcceleratorOverridesForTest(null);
      console.log(green('✔ [9/12] 滑块可选 ONNX 高精加速插口通过（无模型静默回落 + 640x640 NCHW + NMS 推理验证）'));
    }

    // 10. 通用风控自愈闭环（同设备重复签到自动换 deviceCode + 合成 PNG 滑块过 validate_<enc2>）
    {
      let firstDeviceCode = '';
      signResponder = (call, count) => {
        if (count === 1) {
          firstDeviceCode = call.deviceCode;
          return '同一设备不允许重复签到';
        }
        return call.deviceCode !== firstDeviceCode ? 'success' : '同一设备不允许重复签到';
      };
      assert.strictEqual(
        await GeneralSign({
          name: '测试同学',
          activeId: 'SIM_HEAL_DEV',
          courseId: '9001',
          classId: '8001',
          ...mockCookies,
        }),
        '[通用]签到成功'
      );
      assert.notStrictEqual(signCalls[signCalls.length - 1].deviceCode, firstDeviceCode);

      const directOffset = predictSliderXOffset(syntheticCaptcha.shadePng, syntheticCaptcha.cutoutPng);
      assert.ok(directOffset !== null && Math.abs(directOffset - syntheticCaptcha.expectedOffset) <= 2);

      signResponder = (call, count) => {
        if (count === 1) return 'validate_MOCK_ENC2_TOKEN';
        return call.validate === 'MOCK_VALIDATE_PASS_999' && call.enc2 === 'MOCK_ENC2_TOKEN'
          ? 'success'
          : 'validate';
      };
      assert.strictEqual(
        await GeneralSign({
          name: '测试同学',
          activeId: 'SIM_HEAL_CAPTCHA',
          courseId: '9001',
          classId: '8001',
          ...mockCookies,
        }),
        '[通用]签到成功'
      );
      assert.strictEqual(signCalls[signCalls.length - 1].validate, 'MOCK_VALIDATE_PASS_999');
      assert.strictEqual(signCalls[signCalls.length - 1].enc2, 'MOCK_ENC2_TOKEN');
      console.log(
        green(`✔ [10/12] 通用风控自愈闭环通过（同设备换 deviceCode + 纯 TS 滑块 x=${directOffset} 自动过 validate_<enc2>）`)
      );
    }

    // 11. P0 安全防线验证（helperServer 鉴权/大包拦截/魔数校验/安全头/500脱敏 + faceHelper路径穿越 + captcha域名白名单）
    {
      const secPort = await getFreePort();
      helperServer = new SignHelperServer(secPort);
      assert.strictEqual(helperServer.getHost(), '127.0.0.1', 'helperServer 默认必须仅监听 127.0.0.1');
      assert.strictEqual(await helperServer.start(), true);

      let expiredReason = '';
      const photoTask = helperServer.createTask({
        kind: 'photo',
        activeId: 'SIM_SEC_PHOTO',
        title: '安全演练拍照任务',
        signType: '拍照签到',
        onSignPhoto: async () => {
          throw new Error('SECRET_INTERNAL_STACK_LEAK_TOKEN');
        },
        onExpireOrExhaust: (reason) => {
          expiredReason = reason;
        },
      });
      assert.strictEqual(photoTask.token.length, 64, 'Token 必须为 256-bit (64位hex)');

      // 安全响应头验证
      const pageRes = await httpRequest(`http://127.0.0.1:${secPort}/help?token=${photoTask.token}`);
      assert.strictEqual(pageRes.statusCode, 200);
      assert.strictEqual(pageRes.headers['x-frame-options'], 'DENY');
      assert.ok(String(pageRes.headers['content-security-policy'] || '').includes('nonce-'), '必须返回带 nonce 的 CSP 头');
      assert.ok(String(pageRes.headers['permissions-policy'] || '').includes('camera=(self)'));

      // 未带 X-Helper-Token 发送 >64KB 大包必须直接 401 拒绝（防未认证内存 DoS）
      const hugeBody = JSON.stringify({ token: photoTask.token, pad: 'x'.repeat(70 * 1024) });
      const unauthHugeRes = await httpRequest(`http://127.0.0.1:${secPort}/api/submit`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(hugeBody)),
        },
        body: hugeBody,
      });
      assert.strictEqual(unauthHugeRes.statusCode, 401, '未带 X-Helper-Token 的大包必须被 401 拦截');

      // 非法图片魔数必须被 400 拒绝
      const fakeImgRes = await httpRequest(`http://127.0.0.1:${secPort}/api/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Helper-Token': photoTask.token },
        body: JSON.stringify({
          imageBase64: Buffer.from('THIS_IS_NOT_A_VALID_IMAGE_FILE').toString('base64'),
        }),
      });
      assert.strictEqual(fakeImgRes.statusCode, 400, '伪造图片魔数必须被拒绝');

      // 500 内部异常不得泄漏原始错误消息
      const err500Res = await httpRequest(`http://127.0.0.1:${secPort}/api/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Helper-Token': photoTask.token },
        body: JSON.stringify({
          imageBase64: `data:image/png;base64,${TINY_PNG_BASE64}`,
        }),
      });
      assert.strictEqual(err500Res.statusCode, 500);
      assert.ok(!err500Res.body.includes('SECRET_INTERNAL_STACK_LEAK_TOKEN'), '500 响应严禁泄露内部错误详情');

      // 任务过期回调验证
      const shortTask = helperServer.createTask({
        kind: 'password',
        activeId: 'SIM_SEC_EXPIRE',
        title: '超时回调演练',
        signType: '签到码签到',
        ttlMs: 20,
        onSignPassword: async () => ({ ok: false, message: 'err' }),
        onExpireOrExhaust: (reason) => {
          expiredReason = reason;
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      const expRes = await httpRequest(`http://127.0.0.1:${secPort}/api/task`, {
        headers: { 'X-Helper-Token': shortTask.token },
      });
      assert.strictEqual(expRes.statusCode, 410);
      assert.strictEqual(expiredReason, 'expired', '超时任务必须触发 onExpireOrExhaust 回调');

      // faceHelper 路径穿越与非法 ID 拦截
      assert.strictEqual(isValidFaceObjectId('../evil'), false);
      assert.strictEqual(resolveSafeFaceCachePath('../../etc/passwd'), null);
      assert.strictEqual(isValidFaceObjectId('VALID_OBJ_123456'), true);

      // captcha 域名白名单校验
      assert.strictEqual(isAllowedCaptchaImageUrl('https://evil.example.com/x.png'), false);
      assert.strictEqual(isAllowedCaptchaImageUrl('http://captcha.chaoxing.com/x.png'), false);
      assert.strictEqual(isAllowedCaptchaImageUrl('https://captcha.chaoxing.com/x.png'), true);
      assert.strictEqual(isAllowedCaptchaImageUrl('http://127.0.0.1:8080/shade.png'), true);

      helperServer.stop();
      helperServer = null;
      console.log(green('✔ [11/12] P0 安全防线验证通过（256-bit Token + X-Helper-Token大包拦截 + 魔数 + CSP + 500脱敏 + 路径穿越/SSRF拦截）'));
    }

    // 12. P1 可靠性、网络层、原子持久化与便携打包产物验证
    {
      // 结构化结果分类与否定词防误判
      assert.strictEqual(isSignSuccessResult('签到未成功'), false, '「未成功」绝不可判为成功');
      assert.strictEqual(isSignSuccessResult('无法成功提交'), false, '「无法成功」绝不可判为成功');
      assert.strictEqual(isSignSuccessResult('[位置]签到成功'), true);
      assert.strictEqual(isSignSuccessResult('[预签]您已签到过了'), true);
      assert.strictEqual(classifySignOutcome('请求超时 timeout'), 'RETRYABLE_FAILURE');
      assert.strictEqual(classifySignOutcome('[预签]签到已截止'), 'EXPIRED');
      assert.strictEqual(classifySignOutcome('[位置]locationAuthError_LCR007'), 'FINAL_FAILURE');

      // request.ts 自动解压 deflate & br + maxResponseBytes 上限
      const defRes = await request(`${mockBase}/net/deflate`, { disableSignRoute: true });
      assert.strictEqual(defRes.data, 'DEFLATE_OK_PAYLOAD', '应自动解压 deflate 响应');
      const brRes = await request(`${mockBase}/net/br`, { disableSignRoute: true });
      assert.strictEqual(brRes.data, 'BROTLI_OK_PAYLOAD', '应自动解压 br 响应');
      let oversizeRejected = false;
      try {
        await request(`${mockBase}/net/oversize`, { disableSignRoute: true, maxResponseBytes: 1024 });
      } catch {
        oversizeRejected = true;
      }
      assert.strictEqual(oversizeRejected, true, '超出 maxResponseBytes 必须拒绝响应');

      // CookieJar Secure 标志（明文 HTTP 不发送 Secure Cookie）与跨站 Domain 拒绝
      const cookieUser = 'MOCK_COOKIE_SEC_USER';
      clearAccountCookieJar(cookieUser);
      await request(`${mockBase}/net/set-secure-cookie`, { userKey: cookieUser, disableSignRoute: true });
      const echoRes = await request(`${mockBase}/net/echo-cookie`, { userKey: cookieUser, disableSignRoute: true });
      assert.ok(!String(echoRes.data).includes('SEC_ONLY=SECRET_HTTPS_VAL'), 'Secure Cookie 严禁通过明文 HTTP 发出');

      // getCourseActivities 空活动列表不抛异常
      const emptyAct = await getCourseActivities({
        course: { courseId: '100', classId: '200' },
        ...mockCookies,
      });
      assert.strictEqual(emptyAct.status, 'empty');
      assert.strictEqual(emptyAct.activities.length, 0);

      // 原生 Buffer multipart 构造校验（零 form-data 依赖、零临时磁盘文件）
      const mp = buildMultipartBuffer({
        fileBuffer: Buffer.from(TINY_PNG_BASE64, 'base64'),
        puid: 'MOCK_UID_1001',
      });
      assert.ok(mp.body.includes(Buffer.from('name="file"; filename="1.png"')));
      assert.ok(mp.body.includes(Buffer.from('MOCK_UID_1001')));

      // 原子写入与损坏 JSON 备份恢复验证（使用独立临时目录，绝不碰用户真实数据）
      const tmpStoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-atomic-test-'));
      try {
        const tmpFile = path.join(tmpStoreDir, 'state.json');
        atomicWriteFileSync(tmpFile, JSON.stringify({ ok: true }));
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(tmpFile, 'utf8')), { ok: true });
        fs.writeFileSync(tmpFile, '{bad-json', 'utf8');
        const bakPath = backupCorruptFileSync(tmpFile);
        assert.ok(bakPath && fs.existsSync(bakPath), '损坏文件必须生成 .corrupt.*.bak 备份');
      } finally {
        fs.rmSync(tmpStoreDir, { recursive: true, force: true });
      }

      // 校验构建产物中 configs/api.js 与 configs/prompts.js 完好存在
      const buildConfigsDir =
        path.basename(__dirname) === 'build'
          ? path.join(__dirname, 'configs')
          : path.resolve(__dirname, '../build/configs');
      assert.ok(fs.existsSync(path.join(buildConfigsDir, 'api.js')), 'build/configs/api.js 必须存在');
      assert.ok(fs.existsSync(path.join(buildConfigsDir, 'prompts.js')), 'build/configs/prompts.js 必须存在');

      console.log(green('✔ [12/12] P1 状态机、网络解压/安全Cookie、原生Multipart、原子持久化与打包产物校验全部通过'));
    }

    if (!sendRealMail) {
      console.log(blue('\n提示：如需往 QQ 邮箱发送红/绿卡片演练邮件看真机效果，关节点后运行：pnpm test-sim -- --mail'));
    }
    console.log(green('\n=== 全部 12 大场景全链路模拟演练通过！ ===\n'));
  } finally {
    ACTIVELIST.URL = originalUrls.ACTIVELIST;
    PPTSIGN.URL = originalUrls.PPTSIGN;
    PRESIGN.URL = originalUrls.PRESIGN;
    WEIXIN_PRESIGN.URL = originalUrls.WEIXIN_PRESIGN;
    CHECK_SIGN_CODE.URL = originalUrls.CHECK_SIGN_CODE;
    SIGN_DETAIL.URL = originalUrls.SIGN_DETAIL;
    CHECK_FACE_RESULT.URL = originalUrls.CHECK_FACE_RESULT;
    FACE_PROFILE_PHOTO.URL = originalUrls.FACE_PROFILE_PHOTO;
    CLOUD_SHARED_IMAGE.URL_TEMPLATE = originalUrls.CLOUD_SHARED_IMAGE;
    USER_INFO_SSO.URL = originalUrls.USER_INFO_SSO;
    CAPTCHA_CONF.URL = originalUrls.CAPTCHA_CONF;
    CAPTCHA_IMAGE.URL = originalUrls.CAPTCHA_IMAGE;
    CAPTCHA_RESULT.URL = originalUrls.CAPTCHA_RESULT;
    PANCHAOXING.URL = originalUrls.PANCHAOXING;
    PANLIST.URL = originalUrls.PANLIST;
    PANTOKEN.URL = originalUrls.PANTOKEN;
    PANUPLOAD.URL = originalUrls.PANUPLOAD;
    setDeviceInfoPublicKeyPemForTest(null);
    setOnnxAcceleratorOverridesForTest(null);
    setDeviceProfileMemoryOnly(false);
    setFaceCacheMemoryOnly(false);
    clearAccountCookieJar();
    if (tempOnnxFile && fs.existsSync(tempOnnxFile)) {
      try { fs.unlinkSync(tempOnnxFile); } catch { /* empty */ }
    }
    if (helperServer) {
      helperServer.stop();
    }
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  }
})().catch((err) => {
  console.error(red('\n✖ 全场景模拟演练失败:'), err);
  process.exit(1);
});
