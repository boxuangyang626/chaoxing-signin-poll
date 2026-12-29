import crypto from 'crypto';
import fs from 'fs';
import { SIGN_HOSTS } from '../configs/api';
import {
  atomicWriteFileSync,
  backupCorruptFileSync,
  resolveRuntimeReadPath,
  resolveRuntimeWritePath,
} from './storagePath';

// 超星学习通官方协议常量（与 ChaoxingSignFaker 7.0.7 客户端对齐）
export const CHAOXING_LOGIN_AES_KEY = 'u2oh6Vu^HWe4_AES';
export const CHAOXING_UA_SCHILD_SALT = 'ipL$TkeiEmfy1gTXb2XHrdLN0a@7c^vu';
export const CHAOXING_DEVICE_INFO_PUBLIC_KEY_B64 =
  'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC79d8Ot0hCbxxSISC6x8SCwTBspFSzlLKHJUYqoFNu1TSRaw4hEYkOnvEaL1VyoxV6HXcDrzwYvaFZaZaPQPFnfCHZy5dQwxcmifgSHqS+oKXw40Ys4cVIqnU5d90S7EWSRdBglX489jlqVaNcQSkDx2TYmC+DbAq9FV/BU09ISQIDAQAB';
export const CHAOXING_APP_PACKAGE = 'com.chaoxing.mobile';
export const CHAOXING_APP_PRODUCT_ID = '3';
export const CHAOXING_APP_VERSION_NAME = '7.0.7';
export const CHAOXING_APP_VERSION_CODE = '10998';
export const CHAOXING_APP_API_VERSION = '343';
export const CHAOXING_APP_SIGNATURE_SHA256 =
  '1e27068798b6697821abbeb44a17da5483c4fb7fad7b9ce7890465ed04d0cbe0';
export const CHAOXING_WEBVIEW_CHROME_VERSION = '153.0.8010.36';
export const CHAOXING_WEBVIEW_SEC_CH_UA =
  '"Android WebView";v="153", "Not_A Brand";v="8", "Chromium";v="153"';

const RSA_PLAIN_BLOCK_SIZE = 117;

// 真实国行主流机型池，用于持久化虚拟设备标识
const DEVICE_MODEL_BRAND_MAP: Record<string, string> = {
  // vivo
  V2324A: 'vivo',
  V2359A: 'vivo',
  V2405A: 'vivo',
  V2415A: 'vivo',
  V2454A: 'vivo',
  // iQOO
  V2304A: 'iQOO',
  V2307A: 'iQOO',
  V2408A: 'iQOO',
  V2425A: 'iQOO',
  V2505A: 'iQOO',
  // HUAWEI
  'ALN-AL00': 'HUAWEI',
  'BRA-AL00': 'HUAWEI',
  'CLS-AL00': 'HUAWEI',
  'HBN-AL00': 'HUAWEI',
  'PLA-AL10': 'HUAWEI',
  // HONOR
  'BVL-AN00': 'HONOR',
  'PGT-AN00': 'HONOR',
  'PTP-AN00': 'HONOR',
  'MAA-AN00': 'HONOR',
  'ELI-AN00': 'HONOR',
  // OPPO
  PKB110: 'OPPO',
  PKC110: 'OPPO',
  PHZ110: 'OPPO',
  PHY110: 'OPPO',
  PLB110: 'OPPO',
  // samsung
  'SM-S9110': 'samsung',
  'SM-S9210': 'samsung',
  'SM-S9280': 'samsung',
  'SM-S9310': 'samsung',
  // Xiaomi
  '23116PN5BC': 'Xiaomi',
  '23127PN0CC': 'Xiaomi',
  '24031PN0DC': 'Xiaomi',
  '2410DPN6CC': 'Xiaomi',
  '24129PN74C': 'Xiaomi',
  // Redmi
  '23113RKC6C': 'Redmi',
  '23117RK66C': 'Redmi',
  '24117RK2CC': 'Redmi',
  '24122RKC7C': 'Redmi',
  // OnePlus
  PJD110: 'OnePlus',
  PJE110: 'OnePlus',
  PJZ110: 'OnePlus',
  PKX110: 'OnePlus',
  PLK110: 'OnePlus',
};

const DEVICE_MODELS = Object.keys(DEVICE_MODEL_BRAND_MAP);

/**
 * 真实机型到品牌的映射（覆盖 vivo / iQOO / HUAWEI / HONOR / OPPO / samsung / Xiaomi / Redmi / OnePlus，未命中回退 Android）
 */
export function getBrandForDeviceModel(model: string): string {
  const normalized = String(model || '').trim();
  if (!normalized) return 'Android';

  const upper = normalized.toUpperCase();
  if (DEVICE_MODEL_BRAND_MAP[normalized]) {
    return DEVICE_MODEL_BRAND_MAP[normalized];
  }
  if (DEVICE_MODEL_BRAND_MAP[upper]) {
    return DEVICE_MODEL_BRAND_MAP[upper];
  }

  if (upper.includes('IQOO')) return 'iQOO';
  if (upper.includes('VIVO') || /^V\d{4}[A-Z]?$/.test(upper)) return 'vivo';
  if (upper.includes('HUAWEI') || /-AL\d{2}$/.test(upper)) return 'HUAWEI';
  if (upper.includes('HONOR') || /-AN\d{2}$/.test(upper)) return 'HONOR';
  if (upper.includes('ONEPLUS') || /^(PJD|PJE|PJZ|PKX|PLK)\d+/.test(upper)) return 'OnePlus';
  if (upper.includes('OPPO') || /^(PKB|PKC|PHZ|PHY|PLB|P[GHKLM][A-Z])\d+/.test(upper)) return 'OPPO';
  if (upper.includes('SAMSUNG') || upper.startsWith('SM-')) return 'samsung';
  if (upper.includes('REDMI') || /^\d{5}RK[A-Z0-9]+$/.test(upper)) return 'Redmi';
  if (upper.includes('XIAOMI') || upper.includes('MI ') || /^\d{5}PN[A-Z0-9]+$/.test(upper)) return 'Xiaomi';

  return 'Android';
}

export interface DeviceProfile {
  uniqueId: string;
  deviceModel: string;
  deviceCode: string;
  androidId: string;
  clientId?: string;
  updatedAt: number;
}

type DeviceProfileStore = Record<string, DeviceProfile>;

let memoryProfileStore: DeviceProfileStore | null = null;
let memoryOnlyMode = false;

export function setDeviceProfileMemoryOnly(enabled: boolean): void {
  memoryOnlyMode = enabled;
  memoryProfileStore = enabled ? {} : null;
}

export function md5Hex(input: string | Buffer): string {
  return crypto.createHash('md5').update(input).digest('hex');
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function randomHex(bytesLen: number): string {
  return crypto.randomBytes(bytesLen).toString('hex');
}

export function generateRandomUniqueId(): string {
  return crypto.randomUUID().replace(/-/g, '');
}

export function generateRandomDeviceModel(): string {
  return DEVICE_MODELS[Math.floor(Math.random() * DEVICE_MODELS.length)];
}

/**
 * 与 ChaoxingDeviceInfoHelper.randomizedDeviceCode() 保持字节级一致：
 * 对两段无横线 UUID 拼接后做 SHA-256，再将 32 字节摘要拼接两次转 Base64
 */
export function generateRandomDeviceCode(): string {
  const seed =
    crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
  const digest = crypto.createHash('sha256').update(seed, 'utf8').digest();
  return Buffer.concat([digest, digest]).toString('base64');
}

function loadProfileStore(): DeviceProfileStore {
  if (memoryProfileStore) return memoryProfileStore;
  if (memoryOnlyMode) {
    memoryProfileStore = {};
    return memoryProfileStore;
  }
  const readPath = resolveRuntimeReadPath('device-profile.json');
  try {
    if (fs.existsSync(readPath)) {
      const raw = fs.readFileSync(readPath, 'utf8').trim();
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          const store = parsed as DeviceProfileStore;
          memoryProfileStore = store;
          return store;
        }
      }
    }
  } catch {
    backupCorruptFileSync(readPath);
  }
  memoryProfileStore = {};
  return memoryProfileStore;
}

function saveProfileStore(store: DeviceProfileStore): void {
  memoryProfileStore = store;
  if (memoryOnlyMode) return;
  try {
    const writePath = resolveRuntimeWritePath('device-profile.json');
    atomicWriteFileSync(writePath, JSON.stringify(store, null, 2));
  } catch {
    // 写入失败不阻断签到主流程
  }
}

export function resolveAccountKey(
  cookies?: { _uid?: string; UID?: string } | null,
  fallback = 'default'
): string {
  const uid = String(cookies?._uid || cookies?.UID || '').trim();
  if (uid) return uid;
  const fb = String(fallback || '').trim();
  return fb || 'default';
}

export function getOrCreateDeviceProfile(accountKey = 'default'): DeviceProfile {
  const key = String(accountKey || 'default').trim() || 'default';
  const store = loadProfileStore();
  const existing = store[key];
  if (existing && existing.uniqueId && existing.deviceModel && existing.deviceCode && existing.androidId) {
    return existing;
  }
  const created: DeviceProfile = {
    uniqueId: existing?.uniqueId || generateRandomUniqueId(),
    deviceModel: existing?.deviceModel || generateRandomDeviceModel(),
    deviceCode: existing?.deviceCode || generateRandomDeviceCode(),
    androidId: existing?.androidId || randomHex(8),
    clientId: existing?.clientId,
    updatedAt: Date.now(),
  };
  store[key] = created;
  saveProfileStore(store);
  return created;
}

export function updateDeviceProfile(
  accountKey: string,
  patch: Partial<DeviceProfile>
): DeviceProfile {
  const key = String(accountKey || 'default').trim() || 'default';
  const current = getOrCreateDeviceProfile(key);
  const next: DeviceProfile = {
    ...current,
    ...patch,
    updatedAt: Date.now(),
  };
  const store = loadProfileStore();
  store[key] = next;
  saveProfileStore(store);
  return next;
}

export function resetDeviceCode(accountKey = 'default'): string {
  const newCode = generateRandomDeviceCode();
  updateDeviceProfile(accountKey, { deviceCode: newCode });
  return newCode;
}

function resolveProfileInput(
  profileOrAccountKey?: Pick<DeviceProfile, 'uniqueId' | 'deviceModel'> | string
): Pick<DeviceProfile, 'uniqueId' | 'deviceModel'> {
  if (!profileOrAccountKey) {
    return getOrCreateDeviceProfile('default');
  }
  if (typeof profileOrAccountKey === 'string') {
    return getOrCreateDeviceProfile(profileOrAccountKey);
  }
  return profileOrAccountKey;
}

function buildChaoxingUaCoreAndSchild(active: Pick<DeviceProfile, 'uniqueId' | 'deviceModel'>): {
  core: string;
  schild: string;
} {
  const core =
    `(device:${active.deviceModel}) Language/zh_CN ${CHAOXING_APP_PACKAGE}/` +
    `ChaoXingStudy_${CHAOXING_APP_PRODUCT_ID}_${CHAOXING_APP_VERSION_NAME}` +
    `_android_phone_${CHAOXING_APP_VERSION_CODE}_${CHAOXING_APP_API_VERSION} (@Kalimdor)_${active.uniqueId}`;
  const schild = md5Hex(`(schild:${CHAOXING_UA_SCHILD_SALT}) ${core}`);
  return { core, schild };
}

/**
 * 构造带官方 schild MD5 签名的学习通 Android Native Dalvik User-Agent
 */
export function buildChaoxingUserAgent(profile?: Pick<DeviceProfile, 'uniqueId' | 'deviceModel'>): string {
  const active = profile || getOrCreateDeviceProfile('default');
  const httpAgent = `Dalvik/2.1.0 (Linux; U; Android 14; ${active.deviceModel} Build/UKQ1.231003.002)`;
  const { core, schild } = buildChaoxingUaCoreAndSchild(active);
  return `${httpAgent} (schild:${schild}) ${core}`;
}

/**
 * 构造带官方 schild MD5 签名的学习通 Android WebView Chrome/153 User-Agent
 */
export function buildChaoxingWebViewUserAgent(
  profile?: Pick<DeviceProfile, 'uniqueId' | 'deviceModel'>
): string {
  const active = profile || getOrCreateDeviceProfile('default');
  const webViewAgent =
    `Mozilla/5.0 (Linux; Android 14; ${active.deviceModel} Build/UKQ1.231003.002; wv) ` +
    `AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/${CHAOXING_WEBVIEW_CHROME_VERSION} Mobile Safari/537.36`;
  const { core, schild } = buildChaoxingUaCoreAndSchild(active);
  return `${webViewAgent} (schild:${schild}) ${core}`;
}

/**
 * WebView 页面导航请求头（Document，含 Client Hints 与 Sec-Fetch-*）
 */
export function buildWebViewDocumentHeaders(
  profileOrAccountKey?: Pick<DeviceProfile, 'uniqueId' | 'deviceModel'> | string,
  extraHeaders: Record<string, string> = {}
): Record<string, string> {
  const active = resolveProfileInput(profileOrAccountKey);
  return {
    'User-Agent': buildChaoxingWebViewUserAgent(active),
    Accept:
      'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
    'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
    'sec-ch-ua': CHAOXING_WEBVIEW_SEC_CH_UA,
    'sec-ch-ua-mobile': '?1',
    'sec-ch-ua-platform': '"Android"',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-User': '?1',
    'Sec-Fetch-Dest': 'document',
    'Upgrade-Insecure-Requests': '1',
    'X-Requested-With': CHAOXING_APP_PACKAGE,
    ...extraHeaders,
  };
}

/**
 * WebView XHR / Fetch 接口请求头（含 Client Hints、Sec-Fetch-* 与 X-Requested-With）
 */
export function buildWebViewXhrHeaders(
  profileOrAccountKey?: Pick<DeviceProfile, 'uniqueId' | 'deviceModel'> | string,
  extraHeaders: Record<string, string> = {}
): Record<string, string> {
  const active = resolveProfileInput(profileOrAccountKey);
  return {
    'User-Agent': buildChaoxingWebViewUserAgent(active),
    Accept: '*/*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
    'sec-ch-ua': CHAOXING_WEBVIEW_SEC_CH_UA,
    'sec-ch-ua-mobile': '?1',
    'sec-ch-ua-platform': '"Android"',
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty',
    'X-Requested-With': 'XMLHttpRequest',
    ...extraHeaders,
  };
}

/**
 * WebView 脚本/JSONP 请求头（含 Client Hints 与 Sec-Fetch-*）
 */
export function buildWebViewScriptHeaders(
  profileOrAccountKey?: Pick<DeviceProfile, 'uniqueId' | 'deviceModel'> | string,
  extraHeaders: Record<string, string> = {}
): Record<string, string> {
  const active = resolveProfileInput(profileOrAccountKey);
  return {
    'User-Agent': buildChaoxingWebViewUserAgent(active),
    Accept: '*/*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
    'sec-ch-ua': CHAOXING_WEBVIEW_SEC_CH_UA,
    'sec-ch-ua-mobile': '?1',
    'sec-ch-ua-platform': '"Android"',
    'Sec-Fetch-Site': 'same-site',
    'Sec-Fetch-Mode': 'no-cors',
    'Sec-Fetch-Dest': 'script',
    'X-Requested-With': CHAOXING_APP_PACKAGE,
    ...extraHeaders,
  };
}

/**
 * 超星新版登录 AES/CBC/PKCS5Padding 加密（key 与 iv 均为 u2oh6Vu^HWe4_AES）
 */
export function encryptLoginFieldAES(plainText: string, key = CHAOXING_LOGIN_AES_KEY): string {
  const keyBuf = Buffer.from(key, 'utf8');
  const cipher = crypto.createCipheriv('aes-128-cbc', keyBuf, keyBuf);
  cipher.setAutoPadding(true);
  const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  return encrypted.toString('base64');
}

let testPublicKeyPemOverride: string | null = null;

export function setDeviceInfoPublicKeyPemForTest(pem: string | null): void {
  testPublicKeyPemOverride = pem;
}

function getDeviceInfoPublicKeyPem(): string {
  if (testPublicKeyPemOverride) return testPublicKeyPemOverride;
  const lines =
    CHAOXING_DEVICE_INFO_PUBLIC_KEY_B64.match(/.{1,64}/g)?.join('\n') ||
    CHAOXING_DEVICE_INFO_PUBLIC_KEY_B64;
  return `-----BEGIN PUBLIC KEY-----\n${lines}\n-----END PUBLIC KEY-----`;
}

/**
 * 按 key 字典序序列化 JSON 并在末尾加换行符（对齐 ChaoxingDeviceInfoHelper.buildDeviceInfo）
 */
export function serializeSortedDeviceInfo(deviceInfo: Record<string, any>): string {
  const sorted: Record<string, any> = {};
  for (const key of Object.keys(deviceInfo).sort()) {
    sorted[key] = deviceInfo[key];
  }
  return `${JSON.stringify(sorted)}\n`;
}

/**
 * 构造并分块 RSA 加密学习通 7.0.7 设备信息，用于向 sso.chaoxing.com/apis/login/userLogin4Uname.do 换取 clientId
 */
export function buildEncryptedDeviceInfo(accountKey = 'default'): string {
  const profile = getOrCreateDeviceProfile(accountKey);
  const payload = serializeSortedDeviceInfo({
    platform: 'android',
    app_name: CHAOXING_APP_PACKAGE,
    app_ver: CHAOXING_APP_VERSION_NAME,
    mediaDrmId: '',
    cdtype: profile.deviceModel,
    os_name: 'REL',
    os_ver: '14',
    os_lang: 'zh',
    cpu_ar: 'arm64-v8a,armeabi-v7a,armeabi',
    resolution: '1080*2400',
    brand: getBrandForDeviceModel(profile.deviceModel),
    hardware: 'qcom',
    board: 'kalama',
    dpi: '480',
    device_id: profile.uniqueId,
    oaid: '',
    cdid: profile.uniqueId,
    time_stamp: Date.now(),
  });

  const plain = Buffer.from(payload, 'utf8');
  const publicKey = crypto.createPublicKey(getDeviceInfoPublicKeyPem());
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < plain.length; offset += RSA_PLAIN_BLOCK_SIZE) {
    const slice = plain.subarray(offset, Math.min(offset + RSA_PLAIN_BLOCK_SIZE, plain.length));
    chunks.push(
      crypto.publicEncrypt(
        {
          key: publicKey,
          padding: crypto.constants.RSA_PKCS1_PADDING,
        },
        slice
      )
    );
  }
  return Buffer.concat(chunks).toString('base64');
}

function base64UrlToBuffer(b64u: string): Buffer {
  const normalized = b64u.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + pad, 'base64');
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = BigInt(1);
  let b = base % modulus;
  let e = exponent;
  while (e > BigInt(0)) {
    if ((e & BigInt(1)) === BigInt(1)) {
      result = (result * b) % modulus;
    }
    e >>= BigInt(1);
    b = (b * b) % modulus;
  }
  return result;
}

function bigIntToFixedBuffer(value: bigint, length: number): Buffer {
  let hex = value.toString(16);
  if (hex.length % 2 === 1) hex = `0${hex}`;
  const raw = Buffer.from(hex, 'hex');
  if (raw.length === length) return raw;
  if (raw.length < length) {
    const padded = Buffer.alloc(length, 0);
    raw.copy(padded, length - raw.length);
    return padded;
  }
  return raw.subarray(raw.length - length);
}

/**
 * 公钥模幂解密服务端签发的 clientId（还原其中的 cid 与 sc，用于人脸签到 signToken 签名）
 */
export function decryptClientId(clientId: string): { cid?: string; sc?: string; [k: string]: any } | null {
  try {
    const publicKey = crypto.createPublicKey(getDeviceInfoPublicKeyPem());
    const jwk = publicKey.export({ format: 'jwk' }) as { n?: string; e?: string };
    if (!jwk.n || !jwk.e) return null;
    const nBuf = base64UrlToBuffer(jwk.n);
    const eBuf = base64UrlToBuffer(jwk.e);
    const n = BigInt(`0x${nBuf.toString('hex')}`);
    const e = BigInt(`0x${eBuf.toString('hex')}`);
    const blockSize = nBuf.length;

    const encrypted = Buffer.from(clientId, 'base64');
    if (encrypted.length === 0 || encrypted.length % blockSize !== 0) return null;

    const outputChunks: Buffer[] = [];
    for (let offset = 0; offset < encrypted.length; offset += blockSize) {
      const slice = encrypted.subarray(offset, offset + blockSize);
      const cipherInt = BigInt(`0x${slice.toString('hex')}`);
      const plainInt = modPow(cipherInt, e, n);
      const block = bigIntToFixedBuffer(plainInt, blockSize);
      if (block.length <= 2 || block[0] !== 0x00 || block[1] !== 0x01) {
        return null;
      }
      const separator = block.indexOf(0x00, 2);
      if (separator <= 2) return null;
      outputChunks.push(block.subarray(separator + 1));
    }
    return JSON.parse(Buffer.concat(outputChunks).toString('utf8'));
  } catch {
    return null;
  }
}

export interface SigningCredentials {
  cxcid: string;
  sc: string;
}

/**
 * 通用反作弊 signToken 原语：合并 fields 与 { cxtime, cxcid }，按 key 字典序拼接 key+value，末尾拼 sc 取小写 MD5 hex
 */
export function buildSignToken(
  cxcid: string,
  sc: string,
  cxtime: string,
  fields: Record<string, string> = {}
): string {
  const merged: Record<string, string> = {
    ...fields,
    cxtime: String(cxtime),
    cxcid: String(cxcid),
  };
  const raw =
    Object.keys(merged)
      .sort()
      .map((k) => `${k}${merged[k]}`)
      .join('') + sc;
  return md5Hex(raw);
}

/**
 * 从当前账号持久化 DeviceProfile.clientId 公钥解码提取 { cxcid, sc }，缺失或无法解码返回 null
 */
export function getSigningCredentials(accountKey = 'default'): SigningCredentials | null {
  const profile = getOrCreateDeviceProfile(accountKey);
  if (!profile.clientId) return null;
  const deviceInfo = decryptClientId(profile.clientId);
  const cxcid = deviceInfo?.cid ? String(deviceInfo.cid).trim() : '';
  const sc = deviceInfo?.sc ? String(deviceInfo.sc).trim() : '';
  if (!cxcid || !sc) return null;
  return { cxcid, sc };
}

/**
 * 构造通用 signConfig 对象（对齐 ChaoxingSigner.buildSignConfig）
 */
export function buildSignConfig(
  credentials: SigningCredentials,
  signedData: string,
  isIncludeData: boolean,
  cxtime = String(Date.now())
): Record<string, any> {
  const signToken = buildSignToken(credentials.cxcid, credentials.sc, cxtime, {
    data: signedData,
  });
  return {
    signToken,
    ...(isIncludeData ? { data: signedData } : {}),
    cxcid: credentials.cxcid,
    cxtime,
  };
}

/**
 * 按字典序拼接字段 + sc 算 MD5，生成 /pptSign/check-face-result 所需的 faceResult
 */
export function buildFaceResultPayloadFromCidSc(
  cxcid: string,
  sc: string,
  objectId: string,
  cxtime = String(Date.now())
): Record<string, any> {
  const signToken = buildSignToken(cxcid, sc, cxtime, {
    LiveDetectionStatus: '1',
    collectStatus: '1',
    currentFaceId: objectId,
  });

  return {
    currentFaceId: objectId,
    LiveDetectionStatus: 1,
    collectStatus: 1,
    cxtime,
    cxcid,
    signToken,
  };
}

export function buildFaceResultPayload(clientId: string, objectId: string): Record<string, any> | null {
  const deviceInfo = decryptClientId(clientId);
  const cxcid = deviceInfo?.cid ? String(deviceInfo.cid).trim() : '';
  const sc = deviceInfo?.sc ? String(deviceInfo.sc).trim() : '';
  if (!cxcid || !sc) return null;
  return buildFaceResultPayloadFromCidSc(cxcid, sc, objectId);
}

/**
 * 构造原域名 preSign URL（用作 stuSignajax 与验证码接口的 Referer，对齐 ChaoxingSigner.buildPreSignUrl）
 */
export function buildOriginPreSignUrl(params: {
  courseId?: string | number;
  classId?: string | number;
  activeId: string | number;
  uid: string | number;
}): string {
  const query = new URLSearchParams({
    courseId: String(params.courseId || '0'),
    classId: String(params.classId || '0'),
    activePrimaryId: String(params.activeId || ''),
    general: '1',
    sys: '1',
    ls: '1',
    appType: '15',
    uid: String(params.uid || ''),
    isTeacherViewOpen: '0',
    ut: 's',
  });
  return `https://${SIGN_HOSTS.ORIGIN}/newsign/preSign?${query.toString()}`;
}

export interface NormalizedLocation {
  latitude: number;
  longitude: number;
  latitudeStr: string;
  longitudeStr: string;
  address: string;
}

/**
 * 坐标微抖动（与 ChaoxingLocationSignEntity 对齐：常规 ±0.00005，触发 errorLocation 后收紧至 ±0.00001）
 */
export function jitterLocation(
  input: { lat: string | number; lon: string | number; address?: string },
  options: { tightened?: boolean; disableJitter?: boolean } = {}
): NormalizedLocation | null {
  const latStrRaw = String(input.lat ?? '').trim();
  const lonStrRaw = String(input.lon ?? '').trim();
  if (!latStrRaw || !lonStrRaw) return null;
  const latNum = Number(latStrRaw);
  const lonNum = Number(lonStrRaw);
  if (!Number.isFinite(latNum) || !Number.isFinite(lonNum)) return null;
  if (latNum === -1 && lonNum === -1) return null;

  const range = options.disableJitter ? 0 : options.tightened ? 0.00001 : 0.00005;
  const deltaLat = range > 0 ? (Math.random() * 2 - 1) * range : 0;
  const deltaLon = range > 0 ? (Math.random() * 2 - 1) * range : 0;

  const latitudeStr = (latNum + deltaLat).toFixed(6);
  const longitudeStr = (lonNum + deltaLon).toFixed(6);
  return {
    latitude: Number(latitudeStr),
    longitude: Number(longitudeStr),
    latitudeStr,
    longitudeStr,
    address: String(input.address || ''),
  };
}

/**
 * 构造 location / locationResult 基础 JSON（含 mockData 防风控字段）
 */
export function buildLocationDataJson(
  pos: NormalizedLocation,
  includeMockData: boolean
): string {
  const obj: Record<string, any> = {
    result: 1,
    latitude: pos.latitude,
    longitude: pos.longitude,
    address: pos.address,
  };
  if (includeMockData) {
    obj.mockData = {
      strategy: 0,
      probability: 0,
    };
  }
  return JSON.stringify(obj);
}

/**
 * 构造带反作弊签名的 locationResult JSON（对齐 ChaoxingSigner.buildLocationResult；无 clientId 时平滑降级不抛错）
 */
export function buildSignedLocationResultJson(
  pos: NormalizedLocation,
  accountKey = 'default',
  cxtime = String(Date.now())
): string {
  const credentials = getSigningCredentials(accountKey);
  if (!credentials) {
    return JSON.stringify({
      result: 1,
      latitude: pos.latitude,
      longitude: pos.longitude,
      address: pos.address,
      mockData: {
        strategy: 0,
        probability: 0,
      },
      locType: 161,
    });
  }

  const { cxcid, sc } = credentials;
  const encryptedFields: Record<string, string> = {
    latitude: String(pos.latitude),
    longitude: String(pos.longitude),
    probability: '0',
  };
  const signToken = buildSignToken(cxcid, sc, cxtime, encryptedFields);
  const encryptedDataMap = {
    latitude: String(pos.latitude),
    longitude: String(pos.longitude),
    probability: '0',
    cxtime,
    cxcid,
  };
  const signData = JSON.stringify({
    latitude: pos.latitude,
    longitude: pos.longitude,
    address: pos.address,
  });

  return JSON.stringify({
    result: 1,
    latitude: pos.latitude,
    longitude: pos.longitude,
    mockData: {
      strategy: 0,
      probability: 0,
    },
    locType: 161,
    address: pos.address,
    cxcid,
    cxtime,
    signToken,
    encryptedDataMap,
    signConfig: buildSignConfig(credentials, signData, false, cxtime),
  });
}

export interface PhotoResultMetaInput {
  objectId: string;
  name?: string;
  width?: number;
  height?: number;
  resid?: string;
  type?: string;
  size?: number;
  imageUrl?: string;
  previewUrl?: string;
}

/**
 * 构造带反作弊签名的 photoResult JSON（对齐 ChaoxingPhotoSigner.buildPhotoResult；无 clientId 时省略 signConfig 平滑降级）
 */
export function buildSignedPhotoResultJson(
  uploadedMeta: PhotoResultMetaInput,
  accountKey = 'default',
  cxtime = String(Date.now())
): string {
  const imageUrl = String(uploadedMeta.imageUrl || uploadedMeta.previewUrl || '').trim();
  const type = String(uploadedMeta.type || 'jpg').trim() || 'jpg';
  const fileEntry: Record<string, any> = {
    name: String(uploadedMeta.name || `${uploadedMeta.objectId}.${type}`),
    objectid: String(uploadedMeta.objectId || ''),
    width: Number.isFinite(Number(uploadedMeta.width)) ? Number(uploadedMeta.width) : 0,
    height: Number.isFinite(Number(uploadedMeta.height)) ? Number(uploadedMeta.height) : 0,
    resid: String(uploadedMeta.resid || ''),
    type,
    size: Number.isFinite(Number(uploadedMeta.size)) ? Number(uploadedMeta.size) : 0,
    isMirror: 0,
    ...(imageUrl ? { imageUrl } : {}),
  };

  const credentials = getSigningCredentials(accountKey);
  const signConfig = credentials
    ? buildSignConfig(credentials, String(uploadedMeta.objectId || ''), true, cxtime)
    : undefined;

  return JSON.stringify({
    camera: 5,
    files: JSON.stringify([fileEntry]),
    result: 1,
    ...(signConfig ? { signConfig } : {}),
  });
}
