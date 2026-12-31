import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import http, { IncomingMessage, ServerResponse } from 'http';
import { blue, green, red } from 'kolorist';
import net from 'net';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { PollRunner } from '../src/core/pollRunner';
import { SignedStoreManager } from '../src/core/stateStore';
import { AsyncTaskRunner } from '../src/core/taskRunner';
import {
  CpolarStreamLineBuffer,
  extractCpolarHttpsUrl,
  getDefaultSignTypeLabel,
  resolveClientIp,
  resolveHelperBaseUrl,
  SignHelperServer,
  validateGestureCode,
} from '../src/helper/gateway';
import { renderEmailPayload, sendEmail } from '../src/notify/mailer';
import {
  checkQRCodeExpired,
  checkSignCode,
  getCourseActivities,
  getPPTActiveInfo,
  getSignType,
  preSign,
} from '../src/protocol/actions/activity';
import { GeneralSign, GestureSign } from '../src/protocol/actions/general';
import { LocationSign, parsePresetAddressInput, validateLocationCoords } from '../src/protocol/actions/location';
import {
  buildMultipartBuffer,
  buildUploadV2Signature,
  getObjectIdFromcxPan,
  mutateImageForAntiDuplication,
  PhotoSign,
  resolveFaceImageForSign,
  resolvePhotoForSign,
  uploadImageV2,
  uploadPhoto,
} from '../src/protocol/actions/photo';
import { parseChaoxingQRCode, QRCodeSign } from '../src/protocol/actions/qrcode';
import { getPanToken, syncUserIdentitySso } from '../src/protocol/actions/user';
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
  PANUPLOAD_V2,
  PPTACTIVEINFO,
  PPTSIGN,
  PRESIGN,
  SIGN_DETAIL,
  USER_INFO_SSO,
  WEIXIN_PRESIGN,
} from '../src/protocol/api';
import {
  getOnnxAcceleratorStatus,
  isAllowedCaptchaImageUrl,
  predictSliderXOffset,
  runYoloSliderPostprocess,
  setOnnxAcceleratorOverridesForTest,
  tryPredictSliderXOffsetWithOnnx,
} from '../src/protocol/captcha';
import {
  buildChaoxingUserAgent,
  buildChaoxingWebViewUserAgent,
  buildEncryptedDeviceInfo,
  buildFaceResultPayloadFromCidSc,
  buildSignedLocationResultJson,
  buildSignedPhotoResultJson,
  buildSignToken,
  buildWebViewXhrHeaders,
  CHAOXING_APP_API_VERSION,
  CHAOXING_APP_VERSION_CODE,
  CHAOXING_APP_VERSION_NAME,
  CHAOXING_LOGIN_AES_KEY,
  CHAOXING_UA_SCHILD_SALT,
  CHAOXING_WEBVIEW_CHROME_VERSION,
  encryptLoginFieldAES,
  getOrCreateDeviceProfile,
  md5Hex,
  resolveAccountKey,
  setDeviceInfoPublicKeyPemForTest,
  setDeviceProfileMemoryOnly,
  updateDeviceProfile,
} from '../src/protocol/chaoxingProtocol';
import {
  findLocalCustomFaceFile,
  isValidFaceObjectId,
  resolveSafeFaceCachePath,
  setFaceCacheMemoryOnly,
} from '../src/protocol/faceHelper';
import {
  clearAccountCookieJar,
  destroyHttpAgents,
  getAccountCookieJarSnapshot,
  getSignRouteCircuitState,
  request,
  resetSignRouteCircuitBreakerForTest,
  setSignRouteTestOverride,
} from '../src/protocol/request';
import { checkFaceResultAndGetEnc } from '../src/protocol/signEngine';
import {
  buildEmailSubject,
  classifySignOutcome,
  diagnoseSignFailure,
  formatLocationActivityInfo,
  isSignSuccessResult,
} from '../src/protocol/signFeedback';
import { getJsonObject } from '../src/utils/file';
import {
  atomicWriteFileSync,
  backupCorruptFileSync,
  getRepoRootDir,
  resolveRuntimeReadPath,
} from '../src/utils/storagePath';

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
  photoResult: string;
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
    PANUPLOAD_V2: PANUPLOAD_V2.URL,
    PPTACTIVEINFO: PPTACTIVEINFO.URL,
  };

  let panHasZeroJpg = true;
  let panV2ShouldFail = false;
  let lastPanV2Query: Record<string, string> = {};
  let lastPanV2Body: Buffer = Buffer.alloc(0);
  let lastSsoRequest: { method: string; ft: string; data: string } = { method: '', ft: '', data: '' };
  let ssoCallCount = 0;
  let uploadedPhotoBufferSize = 0;
  let uploadCounter = 0;
  let lastUploadedRawBody: Buffer = Buffer.alloc(0);
  let preSignMethod = '';
  let preSignBody = '';
  let preSignStatusCode = 200;
  let preSignResponseHtml = '<html><body>"primaryAttend":{"status":0}</body></html>';
  let activeListMode: 'empty' | '302' | '403' | 'html_login' | 'with_activity' = 'empty';
  let mockActiveListItems: any[] = [];
  let pptActiveInfoBody = JSON.stringify({ data: { otherId: 0, ifphoto: 0 } });
  let signStatusCode = 200;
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
      ssoCallCount += 1;
      lastSsoRequest = {
        method: String(req.method || ''),
        ft: u.searchParams.get('ft') || '',
        data: u.searchParams.get('data') || '',
      };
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
      res.writeHead(preSignStatusCode, {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': [
          'CX_PRESIGN_SESS=PRE_TOK_777; Path=/',
          'route=EDGE_NODE_A; Path=/',
        ],
      });
      res.end(preSignStatusCode === 403 ? 'Forbidden' : preSignResponseHtml);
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
        photoResult: params.get('photoResult') || '',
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
      if (signStatusCode !== 200) {
        res.writeHead(signStatusCode, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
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

    if (u.pathname === '/pan/upload/v2') {
      const body = await readRawBody(req);
      lastPanV2Body = body;
      lastPanV2Query = {
        srcAsHd: u.searchParams.get('srcAsHd') || '',
        timestamp: u.searchParams.get('timestamp') || '',
        appid: u.searchParams.get('appid') || '',
        nonce: u.searchParams.get('nonce') || '',
        signature: u.searchParams.get('signature') || '',
      };
      if (panV2ShouldFail) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('V2_INTERNAL_ERROR');
        return;
      }
      uploadCounter += 1;
      const objId = `MOCK_V2_OBJ_${uploadCounter}`;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          data: {
            objectId: objId,
            name: 'classroom.png',
            width: 48,
            height: 48,
            suffix: 'png',
            size: body.length,
            resid: `RES_${uploadCounter}`,
            previewUrl: `https://p.cldisk.com/star4/${objId}/origin.jpg`,
          },
        })
      );
      return;
    }

    if (u.pathname === '/active/pptinfo') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(pptActiveInfoBody);
      return;
    }

    if (u.pathname === '/active/list') {
      if (activeListMode === '302') {
        res.writeHead(302, { Location: 'https://passport2.chaoxing.com/login' });
        res.end('');
        return;
      }
      if (activeListMode === '403') {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      if (activeListMode === 'html_login') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><a href="https://passport2.chaoxing.com/login">请登录</a></body></html>');
        return;
      }
      if (activeListMode === 'with_activity') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ data: { activeList: mockActiveListItems } }));
        return;
      }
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
          'vc3=; Path=/',
          '_d=; Path=/',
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
    PANUPLOAD_V2.URL = `${mockBase}/pan/upload/v2`;
    PPTACTIVEINFO.URL = `${mockBase}/active/pptinfo`;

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

    console.log(blue('\n=== 开始 23 大场景全链路本地模拟演练（零真实签到 / 不动 storage.json 与 signed.json）===\n'));

    // 1. 协议层、加解密与动态 CookieJar 跨请求透传 + 启动同步 clientId
    {
      const profile = getOrCreateDeviceProfile(mockCookies._uid);
      const ua = buildChaoxingUserAgent(profile);
      const coreMatch = ua.match(/\(device:[^)]+\) .+$/);
      assert.ok(coreMatch && coreMatch[0], 'UA 格式异常');
      assert.ok(ua.includes(`_${CHAOXING_APP_VERSION_NAME}_android_phone_${CHAOXING_APP_VERSION_CODE}_${CHAOXING_APP_API_VERSION}`), 'UA 必须包含 7.0.7 版本信息');
      const expectedSchild = md5Hex(`(schild:${CHAOXING_UA_SCHILD_SALT}) ${coreMatch[0]}`);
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

      console.log(green('✔ [1/23] 协议加密 + SSO 同步 clientId + 动态 CookieJar 跨请求保存通过'));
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
      console.log(green('✔ [2/23] 普通签到模拟通过（POST + CookieJar 透传 + 成功绿卡 + 失败红卡）'));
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
      console.log(green('✔ [3/23] 手势签到模拟通过（微信页自动扣取 signCode=12369 + POST 提交）'));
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
      console.log(green('✔ [4/23] 拍照签到模拟通过（POST 直签 + 缺图同学代签上传闭环 + 幂等防重）'));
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
      assert.strictEqual(encCall.vpProbability, '');
      const locResObj = JSON.parse(encCall.locationResult);
      assert.strictEqual(locResObj.result, 1);
      assert.strictEqual(locResObj.mockData.strategy, 0);
      assert.strictEqual(locResObj.mockData.probability, 0);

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
          `✔ [5/23] 位置签到模拟通过（POST + locationResult.mockData + 老师中心点优先 + errorLocation 收紧 + 本地 ${localPresetCount} 个预设正常）`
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
      assert.strictEqual(JSON.parse(qrCall.locationResult).mockData.probability, 0);
      console.log(green('✔ [6/23] 二维码增强模拟通过（SIGNIN/URL/静态码解析 + 过期检查 + POST locationResult）'));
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
      console.log(green('✔ [7/23] 签到码远程代填闭环模拟通过（位数校验 + checkSignCode 拦截错码 + 正确码带坐标 POST）'));
    }

    // 8. 人脸识别签到全链路 + 防复用图像变异重传 + faceFailConfirmed=1 强确认
    {
      setDeviceInfoPublicKeyPemForTest(testRsaKeys.publicKey);
      const faceCtx = await resolveFaceImageForSign(mockCookies);
      assert.ok(faceCtx && faceCtx.objectId === 'MOCK_FACE_ORIGIN_OBJ' && faceCtx.imageBuffer, '应拉取到官方人脸底照');
      const faceBuf = faceCtx.imageBuffer;

      // 验证图像变异确实改变字节哈希且保持合法 PNG
      const mutatedCheck = mutateImageForAntiDuplication(faceBuf);
      assert.notStrictEqual(md5Hex(mutatedCheck), md5Hex(faceBuf), '图像变异后哈希必须改变');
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
      console.log(green('✔ [8/23] 人脸签到全链路通过（拉底照 + RSA解clientId算signToken换faceEnc + 复用风控变异重传 + faceFailConfirmed=1）'));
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
      console.log(green('✔ [9/23] 滑块可选 ONNX 高精加速插口通过（无模型静默回落 + 640x640 NCHW + NMS 推理验证）'));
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
        green(`✔ [10/23] 通用风控自愈闭环通过（同设备换 deviceCode + 纯 TS 滑块 x=${directOffset} 自动过 validate_<enc2>）`)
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
      console.log(green('✔ [11/23] P0 安全防线验证通过（256-bit Token + X-Helper-Token大包拦截 + 魔数 + CSP + 500脱敏 + 路径穿越/SSRF拦截）'));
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

      // 校验单包构建产物关键文件完好存在
      const repoRoot = getRepoRootDir();
      assert.ok(fs.existsSync(path.join(repoRoot, 'build', 'main.js')), 'build/main.js 必须存在');
      assert.ok(fs.existsSync(path.join(repoRoot, 'build', 'src', 'protocol', 'api.js')), 'build/src/protocol/api.js 必须存在');
      assert.ok(fs.existsSync(path.join(repoRoot, 'build', 'src', 'utils', 'prompts.js')), 'build/src/utils/prompts.js 必须存在');
      assert.ok(fs.existsSync(path.join(repoRoot, 'build', 'assets', 'qr-decoder.min.js')), 'build/assets/qr-decoder.min.js 必须存在');

      console.log(green('✔ [12/23] P1 状态机、网络解压/安全Cookie、原生Multipart、原子持久化与打包产物校验全部通过'));
    }

    // 13. 7.0.7 协议、Client Hints、SSO GET RSA 排序 JSON、buildSignToken 与位置/拍照反作弊签名
    {
      setDeviceInfoPublicKeyPemForTest(testRsaKeys.publicKey);
      const key13 = 'MOCK_707_USER';
      const profile13 = getOrCreateDeviceProfile(key13);

      // 校验 WebView UA & Client Hints & resolveAccountKey
      const wvUa = buildChaoxingWebViewUserAgent(profile13);
      assert.ok(wvUa.includes(`Chrome/${CHAOXING_WEBVIEW_CHROME_VERSION}`), 'WebView UA 必须包含 Chrome/153');
      assert.ok(wvUa.includes(`_${CHAOXING_APP_VERSION_NAME}_`), 'WebView UA 必须包含 7.0.7 版本号');
      const xhrHeaders = buildWebViewXhrHeaders(profile13);
      assert.ok(xhrHeaders['sec-ch-ua'].includes('"Android WebView";v="153"'), '必须携带 WebView Client Hints');
      assert.strictEqual(xhrHeaders['sec-ch-ua-mobile'], '?1');
      assert.strictEqual(xhrHeaders['sec-ch-ua-platform'], '"Android"');
      assert.strictEqual(xhrHeaders['X-Requested-With'], 'XMLHttpRequest');
      assert.strictEqual(resolveAccountKey({ _uid: '', UID: 'ONLY_UID_77' }), 'ONLY_UID_77');
      assert.strictEqual(resolveAccountKey({ _uid: 'PRIMARY_88', UID: 'ONLY_UID_77' }), 'PRIMARY_88');

      // 校验 SSO GET ?ft=true&data=... 且 RSA 解密后为字典序 JSON + '\n' 且 app_ver === '7.0.7'
      const sso707 = await syncUserIdentitySso({ ...mockCookies, _uid: key13 }, key13);
      assert.strictEqual(sso707?.clientId, mockSignedClientId);
      assert.strictEqual(lastSsoRequest.method, 'GET', 'SSO 必须走 GET');
      assert.strictEqual(lastSsoRequest.ft, 'true', 'SSO 必须带 ft=true');
      assert.ok(lastSsoRequest.data.length > 0, 'SSO 必须带 RSA 加密 data 参数');

      const encryptedBuf = Buffer.from(lastSsoRequest.data, 'base64');
      const rsaChunks: Buffer[] = [];
      for (let off = 0; off < encryptedBuf.length; off += 128) {
        rsaChunks.push(
          crypto.privateDecrypt(
            { key: testRsaKeys.privateKey, padding: crypto.constants.RSA_PKCS1_PADDING },
            encryptedBuf.subarray(off, off + 128)
          )
        );
      }
      const decryptedJsonRaw = Buffer.concat(rsaChunks).toString('utf8');
      assert.ok(decryptedJsonRaw.endsWith('\n'), '设备信息 JSON 必须以换行符结尾');
      const parsedDevInfo = JSON.parse(decryptedJsonRaw);
      const keys = Object.keys(parsedDevInfo);
      assert.deepStrictEqual(keys, [...keys].sort(), '设备信息 JSON 必须按 key 字典序排列');
      assert.strictEqual(parsedDevInfo.app_ver, '7.0.7');

      // 校验 buildSignToken 原语与 buildSignedLocationResultJson / buildSignedPhotoResultJson（含无 clientId 降级）
      const cxtime = '1735400000000';
      const tokenCheck = buildSignToken(mockFaceCid, mockFaceSc, cxtime, { b: '2', a: '1' });
      assert.strictEqual(
        tokenCheck,
        md5Hex(`a1b2cxcid${mockFaceCid}cxtime${cxtime}${mockFaceSc}`),
        'buildSignToken 字典序 MD5 算法校验失败'
      );

      const signedLoc = JSON.parse(
        buildSignedLocationResultJson(
          { latitude: 39.915, longitude: 116.404, latitudeStr: '39.915000', longitudeStr: '116.404000', address: '教学楼' },
          key13,
          cxtime
        )
      );
      assert.strictEqual(signedLoc.cxcid, mockFaceCid);
      assert.strictEqual(signedLoc.signToken, buildSignToken(mockFaceCid, mockFaceSc, cxtime, {
        latitude: '39.915',
        longitude: '116.404',
        probability: '0',
      }));
      assert.ok(signedLoc.signConfig?.signToken, '有 clientId 时必须生成 locationResult.signConfig');

      const degradedLoc = JSON.parse(
        buildSignedLocationResultJson(
          { latitude: 39.915, longitude: 116.404, latitudeStr: '39.915000', longitudeStr: '116.404000', address: '教学楼' },
          'NO_CLIENT_ID_USER',
          cxtime
        )
      );
      assert.strictEqual(degradedLoc.signConfig, undefined, '无 clientId 时 locationResult 应平滑降级省略 signConfig');
      assert.strictEqual(degradedLoc.mockData.probability, 0);

      const signedPhoto = JSON.parse(
        buildSignedPhotoResultJson({ objectId: 'OBJ_PHOTO_707', name: 'a.jpg', width: 100, height: 80, size: 1234 }, key13, cxtime)
      );
      assert.strictEqual(signedPhoto.camera, 5);
      assert.strictEqual(signedPhoto.result, 1);
      assert.strictEqual(signedPhoto.signConfig.data, 'OBJ_PHOTO_707');
      assert.strictEqual(
        signedPhoto.signConfig.signToken,
        buildSignToken(mockFaceCid, mockFaceSc, cxtime, { data: 'OBJ_PHOTO_707' })
      );
      const degradedPhoto = JSON.parse(
        buildSignedPhotoResultJson({ objectId: 'OBJ_PHOTO_707' }, 'NO_CLIENT_ID_USER', cxtime)
      );
      assert.strictEqual(degradedPhoto.signConfig, undefined, '无 clientId 时 photoResult 应平滑降级省略 signConfig');

      setDeviceInfoPublicKeyPemForTest(null);
      console.log(green('✔ [13/23] 7.0.7 协议 + Client Hints + SSO GET RSA 排序 JSON + 反作弊位置/拍照签名与降级全部通过'));
    }

    // 14. 云盘 V2（MD5 签名 + antiDuplicate 开关 + 失败平滑回退旧接口）+ 拍照三级兼容
    {
      setDeviceInfoPublicKeyPemForTest(testRsaKeys.publicKey);
      panV2ShouldFail = false;
      const origPng = syntheticFacePng;

      // antiDuplicate=false 保持原字节上传并验签 MD5
      const v2NoMut = await uploadImageV2({ ...mockCookies, buffer: origPng, fileName: 'test.png', antiDuplicate: false });
      assert.ok(v2NoMut.objectId.startsWith('MOCK_V2_OBJ_'), '应走 V2 上传成功');
      const expectedSig = buildUploadV2Signature({
        srcAsHd: lastPanV2Query.srcAsHd,
        puid: mockCookies._uid,
        timestamp: lastPanV2Query.timestamp,
        appid: lastPanV2Query.appid,
        nonce: lastPanV2Query.nonce,
      });
      assert.strictEqual(lastPanV2Query.signature, expectedSig, 'V2 上传 MD5 签名校验失败');
      assert.ok(lastPanV2Body.includes(origPng), 'antiDuplicate=false 时应保持原图像字节不变');

      // antiDuplicate=true 变异后原字节不再出现
      await uploadImageV2({ ...mockCookies, buffer: origPng, fileName: 'test.png', antiDuplicate: true });
      assert.ok(!lastPanV2Body.includes(origPng), 'antiDuplicate=true 时应对图像进行轻度变异');

      // PhotoSign 携带合法 photoResult 与可选 location
      signResponder = () => 'success';
      const v2SignRes = await PhotoSign({
        ...mockCookies,
        name: '测试同学',
        activeId: 'SIM_PHOTO_V2_SIGN',
        courseId: '9001',
        classId: '8001',
        objectId: v2NoMut.objectId,
        uploadedImage: v2NoMut,
        location: { lat: '39.915000', lon: '116.404000', address: '拍照教室' },
      });
      assert.strictEqual(v2SignRes, '[拍照]签到成功');
      const photoCall = signCalls[signCalls.length - 1];
      const parsedPhotoResult = JSON.parse(photoCall.photoResult);
      assert.strictEqual(parsedPhotoResult.result, 1);
      assert.strictEqual(JSON.parse(parsedPhotoResult.files)[0].objectid, v2NoMut.objectId);
      assert.ok(photoCall.locationResult.includes('拍照教室'), 'PhotoSign 传入 location 时应同步携带 locationResult');

      // V2 失败平滑回退旧 getPanToken + uploadPhoto
      panV2ShouldFail = true;
      const fallbackMeta = await uploadImageV2({ ...mockCookies, buffer: origPng, antiDuplicate: false });
      assert.ok(fallbackMeta.objectId.startsWith('MOCK_'), 'V2 返回 500 时必须平滑回退旧 uploadPhoto');
      panV2ShouldFail = false;

      // resolvePhotoForSign 三级兼容验证（独立临时 CHAOXING_DATA_DIR，不碰用户真实目录）
      const prevDataDir = process.env.CHAOXING_DATA_DIR;
      const tmpPhotoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-photo-resolve-'));
      try {
        process.env.CHAOXING_DATA_DIR = tmpPhotoDir;
        fs.writeFileSync(path.join(tmpPhotoDir, 'photo.png'), origPng);
        const rLocal = await resolvePhotoForSign(mockCookies);
        assert.strictEqual(rLocal?.source, 'local_file', '优先命中本地 DATA_DIR/photo.png');
        assert.ok(rLocal?.uploadedImage?.objectId, '本地 photo.png 应返回完整 uploadedImage');

        fs.unlinkSync(path.join(tmpPhotoDir, 'photo.png'));
        panHasZeroJpg = true;
        const rPanV2 = await resolvePhotoForSign(mockCookies);
        assert.strictEqual(rPanV2?.source, 'pan_v2', '无本地图时应兼容云盘 0.jpg 并升级走 V2');

        panHasZeroJpg = false;
        const rNone = await resolvePhotoForSign(mockCookies);
        assert.strictEqual(rNone, null, '本地和云盘都无图时应返回 null 转同学拍照代签');
      } finally {
        if (prevDataDir === undefined) delete process.env.CHAOXING_DATA_DIR;
        else process.env.CHAOXING_DATA_DIR = prevDataDir;
        fs.rmSync(tmpPhotoDir, { recursive: true, force: true });
      }
      setDeviceInfoPublicKeyPemForTest(null);
      console.log(green('✔ [14/23] 云盘 V2 MD5 签名/防重变异/回退 + 拍照三级兼容与 photoResult 全部通过'));
    }

    // 15. 9 宫格手势远程代填全闭环（GET /sign + CSP/无内联事件 + 401/400/错码拦截 + 合法提交与防重放）
    {
      assert.strictEqual(validateGestureCode('1235789').valid, true);
      assert.strictEqual(validateGestureCode('1').valid, false);
      assert.strictEqual(validateGestureCode('112').valid, false);
      assert.strictEqual(validateGestureCode('012').valid, false);

      expectedPasswordSignCode = '1235789';
      signResponder = (call) => (call.signCode === '1235789' ? 'success' : '手势错误');

      const gesturePort = await getFreePort();
      helperServer = new SignHelperServer(gesturePort);
      assert.strictEqual(await helperServer.start(), true);

      const gestureTask = helperServer.createTask({
        kind: 'gesture',
        activeId: 'SIM_GESTURE_REMOTE_9',
        title: '高数九宫格手势签到',
        signType: '手势签到',
        onSignGesture: async (gestureCode: string) => {
          const valid = await checkSignCode({ activeId: 'SIM_GESTURE_REMOTE_9', signCode: gestureCode, ...mockCookies });
          if (!valid) return { ok: false, message: '[手势]手势图案校验不正确' };
          const gRes = await GestureSign({
            ...mockCookies,
            name: '测试同学',
            activeId: 'SIM_GESTURE_REMOTE_9',
            courseId: '9001',
            classId: '8001',
            signCode: gestureCode,
            location: { lat: '39.918000', lon: '116.408000', address: '手势签到教室' },
          });
          return { ok: isSignSuccessResult(gRes), message: gRes };
        },
      });

      const signPage = await httpRequest(`http://127.0.0.1:${gesturePort}/sign?t=${gestureTask.token}`);
      assert.strictEqual(signPage.statusCode, 200);
      assert.ok(String(signPage.headers['content-security-policy'] || '').includes('nonce-'), '手势页必须含 CSP nonce');
      for (let n = 1; n <= 9; n++) {
        assert.ok(signPage.body.includes(`data-node="${n}"`), `手势页必须渲染九宫格节点 ${n}`);
      }
      assert.ok(!/\son(?:click|input|change|submit|pointerdown)=/i.test(signPage.body), '手势页严禁包含内联事件处理属性');

      // 无 token -> 401
      const noTokenRes = await httpRequest(`http://127.0.0.1:${gesturePort}/api/submit-gesture`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gestureCode: '1235789' }),
      });
      assert.strictEqual(noTokenRes.statusCode, 401, '无 token 提交手势必须返回 401');

      // 非法手势码 -> 400
      const invalidGestureRes = await httpRequest(`http://127.0.0.1:${gesturePort}/api/submit-gesture`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Helper-Token': gestureTask.token },
        body: JSON.stringify({ gestureCode: '112' }),
      });
      assert.strictEqual(invalidGestureRes.statusCode, 400, '重复数字手势码必须返回 400');

      // 错误手势码 -> 被 checkSignCode 拦截不触发 stuSignajax
      const callsBeforeGesture = signCalls.length;
      const wrongGestureRes = await httpRequest(`http://127.0.0.1:${gesturePort}/api/submit-gesture`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Helper-Token': gestureTask.token },
        body: JSON.stringify({ gestureCode: '14789' }),
      });
      assert.strictEqual(JSON.parse(wrongGestureRes.body).ok, false);
      assert.strictEqual(signCalls.length, callsBeforeGesture, '错误手势码必须在 checkSignCode 阶段被拦截');

      // 合法手势 1235789 提交成功 + 防重放
      const okGestureRes = await httpRequest(`http://127.0.0.1:${gesturePort}/api/submit-gesture`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Helper-Token': gestureTask.token },
        body: JSON.stringify({ gestureCode: '1235789' }),
      });
      const okGestureJson = JSON.parse(okGestureRes.body);
      assert.strictEqual(okGestureJson.ok, true);
      assert.strictEqual(okGestureJson.used, true);
      const lastGestureCall = signCalls[signCalls.length - 1];
      assert.strictEqual(lastGestureCall.signCode, '1235789');
      assert.ok(lastGestureCall.locationResult.includes('手势签到教室'));

      const replayRes = await httpRequest(`http://127.0.0.1:${gesturePort}/api/submit-gesture`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Helper-Token': gestureTask.token },
        body: JSON.stringify({ gestureCode: '1235789' }),
      });
      assert.strictEqual(JSON.parse(replayRes.body).used, true);
      assert.strictEqual(signCalls.length, callsBeforeGesture + 1, '已使用的手势 token 必须防重放');

      helperServer.stop();
      helperServer = null;
      console.log(green('✔ [15/23] 9 宫格手势远程代填全闭环通过（CSP/无内联事件 + 401/400/错码拦截 + 1235789 成功与防重放）'));
    }

    // 16. 二维码 ewnCode + 含连字符 Code + 尾部时间戳剥离兼容
    {
      const pEwn = parseChaoxingQRCode(
        'https://mobilelearn.chaoxing.com/widget/sign/e?id=667788&ewnCode=EWN-99-AA-1735400000123'
      );
      assert.strictEqual(pEwn?.aid, '667788');
      assert.strictEqual(pEwn?.code, 'EWN-99-AA', 'ewnCode 应剥离 13 位时间戳并完整保留业务连字符');
      assert.strictEqual(pEwn?.isStaticQRCode, true);

      const pTs = parseChaoxingQRCode('SIGNIN:aid=667788&Code=AB-CD-12-1735400000&enc=ENC-X-Y-1735400000999');
      assert.strictEqual(pTs?.code, 'AB-CD-12', '应仅剥离 10 位尾部时间戳');
      assert.strictEqual(pTs?.enc, 'ENC-X-Y', 'enc 应剥离 13 位时间戳且保留连字符');

      const pHyphen = parseChaoxingQRCode('SIGNIN:aid=667788&Code=ab-cd-1234&enc=ENC-99-01');
      assert.strictEqual(pHyphen?.code, 'ab-cd-1234', '非时间戳尾部连字符数字不得被误剥离');
      assert.strictEqual(pHyphen?.enc, 'ENC-99-01');

      console.log(green('✔ [16/23] 二维码 ewnCode + 含连字符 Code + 10~13位时间戳兼容解析通过'));
    }

    // 17. 403 FORBIDDEN / auth_failed / SSO 延迟自愈 / 域前置 403 回退与熔断 / success2 / Cookie保护 / SignedStoreManager 竞态回归
    {
      // 17.1 preSign 403 -> FORBIDDEN & stuSignajax 403 -> FORBIDDEN
      preSignStatusCode = 403;
      assert.strictEqual(
        await preSign({ activeId: 'SIM_403_PRE', courseId: '100', classId: '200', ...mockCookies }),
        'FORBIDDEN'
      );
      preSignStatusCode = 200;

      signStatusCode = 403;
      const res403 = await GeneralSign({ name: '测试同学', activeId: 'SIM_403_SIGN', ...mockCookies });
      assert.ok(res403.includes('FORBIDDEN') && !isSignSuccessResult(res403), '403 必须返回 FORBIDDEN 失败');
      signStatusCode = 200;

      // 17.2 getCourseActivities 302 / HTML 登录页 -> auth_failed；403 WAF 拦截 -> rate_limited；getPPTActiveInfo 非 JSON -> null
      activeListMode = '302';
      assert.strictEqual((await getCourseActivities({ course: { courseId: '1', classId: '2' }, ...mockCookies })).status, 'auth_failed');
      activeListMode = '403';
      assert.strictEqual((await getCourseActivities({ course: { courseId: '1', classId: '2' }, ...mockCookies })).status, 'rate_limited');
      activeListMode = 'html_login';
      assert.strictEqual((await getCourseActivities({ course: { courseId: '1', classId: '2' }, ...mockCookies })).status, 'auth_failed');
      activeListMode = 'empty';

      pptActiveInfoBody = '<html>not-json</html>';
      assert.strictEqual(await getPPTActiveInfo({ activeId: 'BAD_JSON', ...mockCookies }), null);
      pptActiveInfoBody = JSON.stringify({ data: { otherId: 0, ifphoto: 0 } });

      // 17.3 checkFaceResultAndGetEnc：缺失 clientId 按需补调 SSO + CFR002 自动刷新 clientId 重试
      setDeviceInfoPublicKeyPemForTest(testRsaKeys.publicKey);
      const lazyUser = 'MOCK_LAZY_SSO_USER';
      const ssoBeforeLazy = ssoCallCount;
      const lazyFaceRes = await checkFaceResultAndGetEnc({
        cookies: { ...mockCookies, _uid: lazyUser },
        activeId: 'SIM_LAZY_SSO',
        objectId: 'OBJ_LAZY_1',
      });
      assert.strictEqual(lazyFaceRes?.faceEnc, 'FACE_ENC_FOR_OBJ_LAZY_1');
      assert.strictEqual(ssoCallCount, ssoBeforeLazy + 1, '缺失 clientId 时应按需延迟补调 1 次 SSO');

      const cfrUser = 'MOCK_CFR002_USER';
      const staleClientId = crypto
        .privateEncrypt(
          { key: testRsaKeys.privateKey, padding: crypto.constants.RSA_PKCS1_PADDING },
          Buffer.from(JSON.stringify({ cid: 'WRONG_CID', sc: 'WRONG_SC' }), 'utf8')
        )
        .toString('base64');
      updateDeviceProfile(cfrUser, { clientId: staleClientId });
      const ssoBeforeCfr = ssoCallCount;
      const cfrFaceRes = await checkFaceResultAndGetEnc({
        cookies: { ...mockCookies, _uid: cfrUser },
        activeId: 'SIM_CFR002_HEAL',
        objectId: 'OBJ_CFR_2',
      });
      assert.strictEqual(cfrFaceRes?.faceEnc, 'FACE_ENC_FOR_OBJ_CFR_2', '收到 CFR002 时应自动补调 SSO 刷新 clientId 后重试成功');
      assert.strictEqual(ssoCallCount, ssoBeforeCfr + 1);
      setDeviceInfoPublicKeyPemForTest(null);

      // 17.4 域前置 403 回退直连 + 熔断器打开验证（纯本地 127.0.0.1 双端口 Mock）
      let frontHits = 0;
      let originHits = 0;
      const mockFrontServer = http.createServer((_req, res) => {
        frontHits += 1;
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('FRONT_WAF_403');
      });
      const mockOriginServer = http.createServer((_req, res) => {
        originHits += 1;
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('ORIGIN_DIRECT_OK');
      });
      try {
        await new Promise<void>((resolve) => mockFrontServer.listen(0, '127.0.0.1', resolve));
        await new Promise<void>((resolve) => mockOriginServer.listen(0, '127.0.0.1', resolve));
        const frontAddr = mockFrontServer.address();
        const originAddr = mockOriginServer.address();
        assert.ok(frontAddr && typeof frontAddr !== 'string' && originAddr && typeof originAddr !== 'string');

        resetSignRouteCircuitBreakerForTest();
        setSignRouteTestOverride({
          originHost: '127.0.0.1',
          frontHost: '127.0.0.1',
          frontPort: frontAddr.port,
          allowHttp: true,
        });

        const r1 = await request(`http://127.0.0.1:${originAddr.port}/test`, { method: 'GET' });
        assert.strictEqual(r1.data, 'ORIGIN_DIRECT_OK', '域前置 GET 403 必须回退直连');
        const r2 = await request(`http://127.0.0.1:${originAddr.port}/test`, { method: 'POST' }, 'a=1');
        assert.strictEqual(r2.data, 'ORIGIN_DIRECT_OK', '域前置 POST 403 网关拒接必须回退直连');
        const r3 = await request(`http://127.0.0.1:${originAddr.port}/test`, { method: 'GET' });
        assert.strictEqual(r3.data, 'ORIGIN_DIRECT_OK');
        assert.strictEqual(getSignRouteCircuitState().isOpen, true, '连续 3 次域前置 403 必须打开熔断器');

        const hitsBeforeOpen = frontHits;
        const r4 = await request(`http://127.0.0.1:${originAddr.port}/test`, { method: 'GET' });
        assert.strictEqual(r4.data, 'ORIGIN_DIRECT_OK');
        assert.strictEqual(frontHits, hitsBeforeOpen, '熔断打开后应直接直连，不再探测域前置');
        assert.strictEqual(originHits, 4);
      } finally {
        setSignRouteTestOverride(null);
        resetSignRouteCircuitBreakerForTest();
        await new Promise<void>((resolve) => mockFrontServer.close(() => resolve()));
        await new Promise<void>((resolve) => mockOriginServer.close(() => resolve()));
      }

      // 17.5 核心认证 Cookie 不被 Jar 空值覆写
      const authProtectUser = 'MOCK_COOKIE_PROTECT_USER';
      clearAccountCookieJar(authProtectUser);
      await request(`${mockBase}/net/set-secure-cookie`, { userKey: authProtectUser, disableSignRoute: true });
      const echoProtected = await request(`${mockBase}/net/echo-cookie`, {
        userKey: authProtectUser,
        disableSignRoute: true,
        headers: { Cookie: '_uid=1001; UID=1001; _d=KEEP_D; vc3=KEEP_VC3; uf=KEEP_UF;' },
      });
      assert.ok(String(echoProtected.data).includes('vc3=KEEP_VC3'), '核心认证 Cookie vc3 不得被空值覆写');
      assert.ok(String(echoProtected.data).includes('_d=KEEP_D'), '核心认证 Cookie _d 不得被空值覆写');

      // 17.6 success2 分类与诊断提示
      assert.strictEqual(isSignSuccessResult('success2'), false);
      assert.strictEqual(classifySignOutcome('success2'), 'EXPIRED');
      assert.ok(diagnoseSignFailure('普通签到', 'success2').includes('迟到或签到已结束'));

      // 17.7 SignedStoreManager 异步回调竞态回归（独立临时目录）
      const tmpRaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-signed-race-'));
      try {
        const raceFile = path.join(tmpRaceDir, 'signed.json');
        const manager = new SignedStoreManager({
          readPath: () => raceFile,
          writePath: () => raceFile,
        });
        manager.load();
        manager.markSigned('ACT_A', { status: 'fallback', result: '等待扫码' });
        manager.markSigned('ACT_B', { status: 'success', result: '[位置]签到成功' });
        // 模拟异步代签回调滞后完成更新 ACT_A
        manager.markSigned('ACT_A', { status: 'success', result: '[二维码]签到成功' });

        const persisted = JSON.parse(fs.readFileSync(raceFile, 'utf8'));
        assert.strictEqual(persisted.ACT_A?.status, 'success', '异步回调必须正确更新 ACT_A');
        assert.strictEqual(persisted.ACT_B?.status, 'success', '异步回调绝不可覆写丢失 ACT_B');
      } finally {
        fs.rmSync(tmpRaceDir, { recursive: true, force: true });
      }

      console.log(
        green('✔ [17/23] 403/auth_failed + SSO 延迟自愈/CFR002 + 域前置403回退熔断 + success2 + Cookie保护 + SignedStoreManager 竞态回归全部通过')
      );
    }

    // 18. [Stage 1 / B1] 人脸本地自定义照只读加载不再被内存缓存模式误杀
    {
      const prevDataDir = process.env.CHAOXING_DATA_DIR;
      const tmpFaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-b1-face-'));
      try {
        process.env.CHAOXING_DATA_DIR = tmpFaceDir;
        setFaceCacheMemoryOnly(true);
        const faceImagesDir = path.join(tmpFaceDir, 'face_images');
        fs.mkdirSync(faceImagesDir, { recursive: true });
        const customFacePath = path.join(faceImagesDir, 'MOCK_UID_1001.png');
        fs.writeFileSync(customFacePath, Buffer.from(TINY_PNG_BASE64, 'base64'));

        // 开启内存缓存模式后，用户主动放置的本地自定义照仍应被识别并只读加载
        const found = findLocalCustomFaceFile('MOCK_UID_1001');
        assert.strictEqual(found, path.resolve(customFacePath), 'B1: 内存模式下必须正常发现本地自定义人脸照');

        const faceCtx = await resolveFaceImageForSign(mockCookies);
        assert.ok(faceCtx && faceCtx.source === 'local_file', 'B1: 应优先加载本地自定义照且 source=local_file');
        assert.ok(faceCtx?.objectId && faceCtx.objectId.length >= 6, 'B1: 本地自定义照应上传并获取合法 objectId');

        // 删掉本地自定义照后，云端底照拉取在内存模式下绝不可落盘缓存
        fs.unlinkSync(customFacePath);
        const remoteCtx = await resolveFaceImageForSign(mockCookies);
        assert.ok(remoteCtx && remoteCtx.source === 'profile_remote', 'B1: 无本地照时应拉取云端底照');
        const filesAfterRemote = fs.readdirSync(faceImagesDir);
        assert.strictEqual(filesAfterRemote.length, 0, 'B1: 内存模式下云端拉取底照不得写入本地磁盘');
      } finally {
        if (prevDataDir === undefined) delete process.env.CHAOXING_DATA_DIR;
        else process.env.CHAOXING_DATA_DIR = prevDataDir;
        fs.rmSync(tmpFaceDir, { recursive: true, force: true });
      }
      console.log(green('✔ [18/23] [B1] 人脸本地自定义照只读加载 + 云端零写盘隔离回归通过'));
    }

    // 19. [Stage 1 / B2 + B4] XFF 回环可信判定 + LRU 20% 限流桶淘汰 + cpolar 跨 chunk 行缓冲解析
    {
      // B2.1: 单元测试 resolveClientIp
      assert.strictEqual(
        resolveClientIp('203.0.113.55', '1.2.3.4, 5.6.7.8'),
        '203.0.113.55',
        'B2: 非回环直连必须忽略伪造 X-Forwarded-For'
      );
      assert.strictEqual(
        resolveClientIp('127.0.0.1', '9.9.9.9, 198.51.100.7'),
        '198.51.100.7',
        'B2: 本地回环反代必须取最右非回环 IP（防客户端前置伪造 XFF）'
      );
      assert.strictEqual(
        resolveClientIp('::ffff:127.0.0.1', '198.51.100.8, 127.0.0.1'),
        '198.51.100.8',
        'B2: IPv4 映射回环地址跳过末尾回环段取最右真实客户端 IP'
      );
      assert.strictEqual(resolveClientIp('::1', undefined), '::1');

      // B2.2: HTTP 实测满上限 LRU 淘汰 20% 而不清空活跃桶
      const b2Port = await getFreePort();
      const b2Server = new SignHelperServer(b2Port, { maxRateBuckets: 10 });
      assert.strictEqual(await b2Server.start(), true);
      try {
        for (let i = 1; i <= 10; i++) {
          const r = await httpRequest(`http://127.0.0.1:${b2Port}/health`, {
            headers: { 'X-Forwarded-For': `10.10.0.${i}` },
          });
          assert.strictEqual(r.statusCode, 200);
        }
        assert.strictEqual(b2Server.getRateBucketCountForTest(), 10);
        // 第 11 个新 IP 触发淘汰最老 20%（2 个）并新增 1 个 -> 剩余 9 个（绝不是 clear 后变 1 个！）
        const r11 = await httpRequest(`http://127.0.0.1:${b2Port}/health`, {
          headers: { 'X-Forwarded-For': '10.10.0.11' },
        });
        assert.strictEqual(r11.statusCode, 200);
        assert.strictEqual(
          b2Server.getRateBucketCountForTest(),
          9,
          'B2: 限流桶满上限应按 LRU 仅淘汰最老 20%，绝不可 clear() 清空活跃桶'
        );
      } finally {
        b2Server.stop();
      }

      // B4: cpolar stdout 跨 3 个 chunk 截断 URL 拼接 + 64 KB 上限保护
      const lineBuf = new CpolarStreamLineBuffer(4096);
      const c1 = lineBuf.push('level=info msg="NewTunnel" payload={"Url":"htt');
      const c2 = lineBuf.push('ps://demo-chunk-42.r16.cpo');
      const c3 = lineBuf.push('lar.top"}\r\npartial_tail');
      assert.strictEqual(c1.length, 0);
      assert.strictEqual(c2.length, 0);
      assert.strictEqual(c3.length, 1);
      assert.strictEqual(
        extractCpolarHttpsUrl(c3[0]),
        'https://demo-chunk-42.r16.cpolar.top',
        'B4: 跨 chunk 截断的 cpolar URL 必须被完整拼接匹配'
      );
      // 灌入 10 KB 无换行垃圾数据，缓冲长度必须被截断在 maxBytes (4096) 内
      lineBuf.push('A'.repeat(10 * 1024));
      assert.ok(lineBuf.getBufferedLength() <= 4096, 'B4: 无换行超长输出必须限制缓冲上限防爆内存');

      console.log(green('✔ [19/23] [B2+B4] XFF 可信校验、LRU 限流桶淘汰与 cpolar 跨 chunk 行缓冲回归通过'));
    }

    // 20. [Stage 1 / B3] AsyncTaskRunner 非阻塞派发与防重入锁 + PollRunner 延时不阻塞巡检
    {
      const runner = new AsyncTaskRunner({ maxConcurrency: 2 });
      const timeline: string[] = [];

      const ok1 = runner.enqueue('ACC1:ACT_SLOW', async () => {
        await new Promise((r) => setTimeout(r, 150));
        timeline.push('slow_done');
      });
      const dup1 = runner.enqueue('ACC1:ACT_SLOW', async () => {
        timeline.push('dup_should_not_run');
      });
      const ok2 = runner.enqueue('ACC1:ACT_FAST', async () => {
        await new Promise((r) => setTimeout(r, 20));
        timeline.push('fast_done');
      });
      assert.strictEqual(ok1, true);
      assert.strictEqual(dup1, false, 'B3: 同一 key 正在执行时必须被 inFlightKeys 拦截防重入');
      assert.strictEqual(ok2, true);
      assert.strictEqual(runner.isInFlight('ACC1:ACT_SLOW'), true);
      await runner.drain();
      assert.deepStrictEqual(timeline, ['fast_done', 'slow_done'], 'B3: 快任务不得被慢任务阻塞');
      assert.strictEqual(runner.isInFlight('ACC1:ACT_SLOW'), false);

      // 端到端验证 PollRunner.runSingleRound 遇到延时活动立即返回，不阻塞后续课程巡检
      const tmpB3Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-b3-poll-'));
      const b3TaskRunner = new AsyncTaskRunner({ maxConcurrency: 4 });
      const b3Helper = new SignHelperServer(await getFreePort());
      try {
        const b3Signed = new SignedStoreManager({
          readPath: () => path.join(tmpB3Dir, 'signed.json'),
          writePath: () => path.join(tmpB3Dir, 'signed.json'),
        });
        b3Signed.load();
        activeListMode = 'with_activity';
        mockActiveListItems = [
          {
            id: '990001',
            nameOne: '非阻塞普通签到',
            status: 1,
            activeType: 2,
            otherId: 0,
            startTime: Date.now(),
          },
        ];
        preSignStatusCode = 200;
        preSignResponseHtml = '<html>"primaryAttend":{"status":0}</html>';
        pptActiveInfoBody = JSON.stringify({ data: { otherId: 0, ifphoto: 0 } });
        signResponder = () => 'success';

        const pollUserParams: UserCookieType & { phone: string } = {
          ...mockCookies,
          pid: '-1',
          refer: '',
          _blank: '1',
          t: true,
          lv: '1',
          phone: '13800000001',
        };

        const pollRunner = new PollRunner({
          realname: '测试同学',
          params: pollUserParams,
          config: {
            monitor: { delay: 0.4, presetAddress: [] },
            mailing: { enabled: false, host: '', ssl: true, port: 465, user: '', pass: '', to: '' },
          },
          signedManager: b3Signed,
          helperServer: b3Helper,
          taskRunner: b3TaskRunner,
          onAuthFailure: () => { /* empty */ },
          courseIntervalMs: 0,
        });

        const t0 = Date.now();
        const stats = await pollRunner.runSingleRound([{ courseId: '1001', classId: '2001' }]);
        const roundCostMs = Date.now() - t0;
        assert.strictEqual(stats.dispatchedCount, 1, 'B3: 应成功异步派发 1 个活动');
        assert.ok(roundCostMs < 300, `B3: runSingleRound 不得被 400ms 签到延时阻塞 (实际=${roundCostMs}ms)`);

        // 任务仍在延时执行中时再次巡检，必须被 inFlightKeys 去重跳过
        const stats2 = await pollRunner.runSingleRound([{ courseId: '1001', classId: '2001' }]);
        assert.strictEqual(stats2.dispatchedCount, 0);
        assert.strictEqual(stats2.skippedInFlightCount, 1, 'B3: 执行中的活动不得重复派发');

        await b3TaskRunner.drain();
        assert.strictEqual(b3Signed.isSigned('990001', 'MOCK_UID_1001'), true, 'B3: 异步签到完成后必须写入已签状态');
      } finally {
        b3TaskRunner.abort();
        b3Helper.stop();
        fs.rmSync(tmpB3Dir, { recursive: true, force: true });
      }
      console.log(green('✔ [20/23] [B3] AsyncTaskRunner 非阻塞派发、防重入锁与 PollRunner 不阻塞巡检回归通过'));
    }

    // 21. [Stage 1 / B5] SignedStoreManager 复合键多账号隔离 + 历史裸 activeId 兼容 + clearRecord
    {
      const tmpB5Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-b5-signed-'));
      try {
        const b5File = path.join(tmpB5Dir, 'signed.json');
        // 预先写入一条旧版无前缀裸 activeId 记录
        fs.writeFileSync(
          b5File,
          JSON.stringify({ LEGACY_ACT_9: { signedAt: Date.now(), time: '2026-12-30 00:00:00', status: 'success' } })
        );
        const store = new SignedStoreManager({ readPath: () => b5File, writePath: () => b5File });
        store.load();

        // 账号 A 签完 ACT_SHARED，账号 B 必须不受影响
        store.markSigned('ACT_SHARED', { status: 'success', result: '[通用]签到成功' }, 'ACC_A');
        assert.strictEqual(store.isSigned('ACT_SHARED', 'ACC_A'), true, 'B5: 账号 A 应标记为已签');
        assert.strictEqual(store.isSigned('ACT_SHARED', 'ACC_B'), false, 'B5: 账号 A 已签绝不可影响账号 B');

        // 旧版裸键对多账号均平滑兼容识别
        assert.strictEqual(store.isSigned('LEGACY_ACT_9', 'ACC_A'), true, 'B5: 旧版裸键应平滑兼容识别');
        assert.strictEqual(store.isSigned('LEGACY_ACT_9', 'ACC_B'), true, 'B5: 旧版裸键应对任意账号平滑兼容');

        // getSignedIds 按账号返回裸 activeId（含自身复合键 + 历史裸键，不含其他账号）
        const idsA = store.getSignedIds('ACC_A');
        const idsB = store.getSignedIds('ACC_B');
        assert.ok(idsA.includes('ACT_SHARED') && idsA.includes('LEGACY_ACT_9'));
        assert.ok(!idsB.includes('ACT_SHARED') && idsB.includes('LEGACY_ACT_9'));

        // clearRecord 精准清理
        assert.strictEqual(store.clearRecord('ACT_SHARED', 'ACC_A'), true);
        assert.strictEqual(store.isSigned('ACT_SHARED', 'ACC_A'), false, 'B5: clearRecord 后必须恢复未签状态');
      } finally {
        fs.rmSync(tmpB5Dir, { recursive: true, force: true });
      }
      console.log(green('✔ [21/23] [B5] SignedStoreManager 多账号复合键隔离、旧键兼容与 clearRecord 回归通过'));
    }

    // 22. [Stage 1 / B10 + B11] Keep-Alive 连接池复用 + atomicWriteFileSync rename 重试 + failCounts 达上限清理
    {
      // B10: 真实 TCP 连接计数验证 Keep-Alive 复用
      let tcpConnections = 0;
      const kaServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'keep-alive' });
        res.end('ok');
      });
      kaServer.on('connection', () => {
        tcpConnections += 1;
      });
      const kaPort = await new Promise<number>((resolve) => {
        kaServer.listen(0, '127.0.0.1', () => {
          const addr = kaServer.address();
          resolve(typeof addr === 'object' && addr ? addr.port : 0);
        });
      });
      try {
        destroyHttpAgents();
        const r1 = await request(`http://127.0.0.1:${kaPort}/ping1`, { disableSignRoute: true, disableCookieJar: true });
        const r2 = await request(`http://127.0.0.1:${kaPort}/ping2`, { disableSignRoute: true, disableCookieJar: true });
        assert.strictEqual(r1.data, 'ok');
        assert.strictEqual(r2.data, 'ok');
        assert.strictEqual(tcpConnections, 1, `B10: 连续两次请求应复用同一 Keep-Alive 连接 (实际新建=${tcpConnections})`);
        destroyHttpAgents();
      } finally {
        await new Promise<void>((resolve) => kaServer.close(() => resolve()));
      }

      // B11.1: atomicWriteFileSync rename 失败 2 次后第 3 次成功
      const tmpB11Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-b11-atomic-'));
      try {
        const target = path.join(tmpB11Dir, 'retry.json');
        let renameAttempts = 0;
        atomicWriteFileSync(target, '{"retried":true}', {
          maxRenameRetries: 3,
          retryDelayMs: 5,
          renameImpl: (src, dst) => {
            renameAttempts += 1;
            if (renameAttempts < 3) {
              const err: any = new Error('EBUSY');
              err.code = 'EBUSY';
              throw err;
            }
            fs.renameSync(src, dst);
          },
        });
        assert.strictEqual(renameAttempts, 3, 'B11: renameSync 偶发锁定必须自动重试至成功');
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { retried: true });
      } finally {
        fs.rmSync(tmpB11Dir, { recursive: true, force: true });
      }

      // B11.2: PollRunner catch 分支达到最大重试后释放 failCounts 键
      const tmpB11PollDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-b11-fail-'));
      const b11Helper = new SignHelperServer(await getFreePort());
      const b11Runner = new AsyncTaskRunner();
      const savedPreSignUrl = PRESIGN.URL;
      try {
        const b11Signed = new SignedStoreManager({
          readPath: () => path.join(tmpB11PollDir, 'signed.json'),
          writePath: () => path.join(tmpB11PollDir, 'signed.json'),
        });
        b11Signed.load();
        // 让 preSign 连向一个必然拒绝的本地端口触发 catch 分支
        const closedPort = await getFreePort();
        PRESIGN.URL = `http://127.0.0.1:${closedPort}/fail`;
        pptActiveInfoBody = JSON.stringify({ data: { otherId: 0, ifphoto: 0 } });

        const b11Params: UserCookieType & { phone: string } = {
          ...mockCookies,
          pid: '-1',
          refer: '',
          _blank: '1',
          t: true,
          lv: '1',
          phone: '13800000011',
        };

        const pollRunner = new PollRunner({
          realname: '异常清理测试',
          params: b11Params,
          config: {
            monitor: { delay: 0, presetAddress: [] },
            mailing: { enabled: false, host: '', ssl: true, port: 465, user: '', pass: '', to: '' },
          },
          signedManager: b11Signed,
          helperServer: b11Helper,
          taskRunner: b11Runner,
          onAuthFailure: () => { /* empty */ },
          maxSignRetry: 2,
        });

        await pollRunner.handleActivity({ activeId: '990011', name: '故障活动', courseId: '1', classId: '2', otherId: 0 });
        assert.strictEqual(pollRunner.failCounts.get('MOCK_UID_1001:990011'), 1);
        await pollRunner.handleActivity({ activeId: '990011', name: '故障活动', courseId: '1', classId: '2', otherId: 0 });
        assert.strictEqual(
          pollRunner.failCounts.has('MOCK_UID_1001:990011'),
          false,
          'B11: 达到最大重试次数后必须清理 failCounts 防止内存泄漏'
        );
        assert.strictEqual(b11Signed.isSigned('990011', 'MOCK_UID_1001'), true);
      } finally {
        PRESIGN.URL = savedPreSignUrl;
        b11Runner.abort();
        b11Helper.stop();
        fs.rmSync(tmpB11PollDir, { recursive: true, force: true });
      }
      console.log(green('✔ [22/23] [B10+B11] Keep-Alive 连接复用、原子写 rename 重试与 failCounts 清理回归通过'));
    }

    // 23. [Stage 1 / B12] 已使用一次性代签页直出极简完成静态页 + defaultTypeLabel gesture + 旧 storage.json 只读回退
    {
      assert.strictEqual(getDefaultSignTypeLabel('gesture'), '手势签到', 'B12: gesture 默认标签必须为手势签到');
      assert.strictEqual(getDefaultSignTypeLabel('qr'), '二维码签到');
      assert.strictEqual(getDefaultSignTypeLabel('photo'), '拍照签到');
      assert.strictEqual(getDefaultSignTypeLabel('password'), '签到码签到');

      const b12Port = await getFreePort();
      helperServer = new SignHelperServer(b12Port);
      assert.strictEqual(await helperServer.start(), true);

      const qrTask = helperServer.createTask({
        kind: 'qr',
        activeId: 'SIM_B12_QR',
        title: '一次性静态页测试',
        signType: '二维码签到',
        onSignQR: async () => ({ ok: true, message: '[二维码]签到成功' }),
      });

      // 先完成一次提交使 task.used === true
      const submitRes = await httpRequest(`http://127.0.0.1:${b12Port}/api/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Helper-Token': qrTask.token },
        body: JSON.stringify({ qrText: 'SIGNIN:aid=SIM_B12_QR&source=15&Code=1&enc=DONE_ENC_01' }),
      });
      assert.strictEqual(submitRes.statusCode, 200);
      assert.strictEqual(JSON.parse(submitRes.body).used, true);

      // 再次访问 GET /help?token=...，服务端必须直接输出极简静态完成页，不包含摄像头/解码器/TOKEN 注入脚本
      const usedHtmlRes = await httpRequest(`http://127.0.0.1:${b12Port}/help?token=${qrTask.token}`);
      assert.strictEqual(usedHtmlRes.statusCode, 200);
      assert.ok(usedHtmlRes.body.includes('data-status="completed"'), 'B12: 已使用页面必须直接输出静态完成页');
      assert.ok(usedHtmlRes.body.includes('已完成签到'), 'B12: 应展示已完成签到文案');
      assert.ok(!usedHtmlRes.body.includes('qr-decoder.min.js'), 'B12: 已使用页面不得加载扫码解码脚本');
      assert.ok(!usedHtmlRes.body.includes('getUserMedia'), 'B12: 已使用页面不得包含摄像头脚本');
      assert.ok(!usedHtmlRes.body.includes(qrTask.token), 'B12: 已使用页面不得回显或注入 task token');

      helperServer.stop();
      helperServer = null;

      // 校验 resolveRuntimeReadPath 无环境变量时支持回退读取旧 apps/server/build/configs/storage.json
      const prevDataDir = process.env.CHAOXING_DATA_DIR;
      const prevAltDir = process.env.DATA_DIR;
      try {
        delete process.env.CHAOXING_DATA_DIR;
        delete process.env.DATA_DIR;
        const resolvedStorage = resolveRuntimeReadPath('storage.json');
        const legacyFile = path.join(getRepoRootDir(), 'apps', 'server', 'build', 'configs', 'storage.json');
        if (fs.existsSync(legacyFile) && !fs.existsSync(path.join(getRepoRootDir(), 'data', 'storage.json'))) {
          assert.strictEqual(
            path.resolve(resolvedStorage),
            path.resolve(legacyFile),
            'resolveRuntimeReadPath 必须只读回退命中旧 apps/server/build/configs/storage.json'
          );
        }
      } finally {
        if (prevDataDir !== undefined) process.env.CHAOXING_DATA_DIR = prevDataDir;
        if (prevAltDir !== undefined) process.env.DATA_DIR = prevAltDir;
      }

      console.log(green('✔ [23/23] [B12] 已使用静态完成页直出、gesture 标签补全与旧 storage.json 只读回退回归通过'));
    }

    if (!sendRealMail) {
      console.log(blue('\n提示：如需往 QQ 邮箱发送红/绿卡片演练邮件看真机效果，关节点后运行：pnpm test-sim -- --mail'));
    }
    console.log(green('\n=== 全部 23 大场景全链路模拟演练通过！ ===\n'));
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
    PANUPLOAD_V2.URL = originalUrls.PANUPLOAD_V2;
    PPTACTIVEINFO.URL = originalUrls.PPTACTIVEINFO;
    setSignRouteTestOverride(null);
    resetSignRouteCircuitBreakerForTest();
    setDeviceInfoPublicKeyPemForTest(null);
    setOnnxAcceleratorOverridesForTest(null);
    setDeviceProfileMemoryOnly(false);
    setFaceCacheMemoryOnly(false);
    clearAccountCookieJar();
    destroyHttpAgents();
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
