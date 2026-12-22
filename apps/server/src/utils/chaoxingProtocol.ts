import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { SIGN_HOSTS } from '../configs/api';

// 超星学习通官方协议常量（与 ChaoxingSignFaker 6.7.5 客户端对齐）
export const CHAOXING_LOGIN_AES_KEY = 'u2oh6Vu^HWe4_AES';
export const CHAOXING_UA_SCHILD_SALT = 'ipL$TkeiEmfy1gTXb2XHrdLN0a@7c^vu';
export const CHAOXING_DEVICE_INFO_PUBLIC_KEY_B64 =
  'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC79d8Ot0hCbxxSISC6x8SCwTBspFSzlLKHJUYqoFNu1TSRaw4hEYkOnvEaL1VyoxV6HXcDrzwYvaFZaZaPQPFnfCHZy5dQwxcmifgSHqS+oKXw40Ys4cVIqnU5d90S7EWSRdBglX489jlqVaNcQSkDx2TYmC+DbAq9FV/BU09ISQIDAQAB';
export const CHAOXING_APP_PACKAGE = 'com.chaoxing.mobile';
export const CHAOXING_APP_PRODUCT_ID = '3';
export const CHAOXING_APP_VERSION_NAME = '6.7.5';
export const CHAOXING_APP_VERSION_CODE = '10941';
export const CHAOXING_APP_API_VERSION = '27';
export const CHAOXING_APP_SIGNATURE_SHA256 =
  '1e27068798b6697821abbeb44a17da5483c4fb7fad7b9ce7890465ed04d0cbe0';

const RSA_PLAIN_BLOCK_SIZE = 117;

// 真实国行主流机型池，用于持久化虚拟设备标识
const DEVICE_MODELS = [
  'V2324A', 'V2359A', 'V2405A', 'V2415A', 'V2454A',
  'V2304A', 'V2307A', 'V2408A', 'V2425A', 'V2505A',
  'ALN-AL00', 'BRA-AL00', 'CLS-AL00', 'HBN-AL00', 'PLA-AL10',
  'BVL-AN00', 'PGT-AN00', 'PTP-AN00', 'MAA-AN00', 'ELI-AN00',
  'PKB110', 'PKC110', 'PHZ110', 'PHY110', 'PLB110',
  'SM-S9110', 'SM-S9210', 'SM-S9280', 'SM-S9310',
  '23116PN5BC', '23127PN0CC', '24031PN0DC', '2410DPN6CC', '24129PN74C',
  '23113RKC6C', '23117RK66C', '24117RK2CC', '24122RKC7C',
  'PJD110', 'PJE110', 'PJZ110', 'PKX110', 'PLK110',
];

export interface DeviceProfile {
  uniqueId: string;
  deviceModel: string;
  deviceCode: string;
  androidId: string;
  clientId?: string;
  updatedAt: number;
}

type DeviceProfileStore = Record<string, DeviceProfile>;

// 无论从 build/utils 还是 src/utils 启动，统一落盘到 apps/server/build/configs/device-profile.json
const DEVICE_PROFILE_PATH =
  path.basename(path.resolve(__dirname, '..')) === 'build'
    ? path.resolve(__dirname, '../configs/device-profile.json')
    : path.resolve(__dirname, '../../build/configs/device-profile.json');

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
  try {
    if (fs.existsSync(DEVICE_PROFILE_PATH)) {
      const raw = fs.readFileSync(DEVICE_PROFILE_PATH, 'utf8').trim();
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          memoryProfileStore = parsed;
          return memoryProfileStore!;
        }
      }
    }
  } catch {
    // 档案损坏时重新初始化
  }
  memoryProfileStore = {};
  return memoryProfileStore;
}

function saveProfileStore(store: DeviceProfileStore): void {
  memoryProfileStore = store;
  if (memoryOnlyMode) return;
  try {
    fs.mkdirSync(path.dirname(DEVICE_PROFILE_PATH), { recursive: true });
    fs.writeFileSync(DEVICE_PROFILE_PATH, JSON.stringify(store, null, 2), 'utf8');
  } catch {
    // 写入失败不阻断签到主流程
  }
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

/**
 * 构造带官方 schild MD5 签名的学习通 Android User-Agent
 */
export function buildChaoxingUserAgent(profile?: Pick<DeviceProfile, 'uniqueId' | 'deviceModel'>): string {
  const active = profile || getOrCreateDeviceProfile('default');
  const httpAgent = `Dalvik/2.1.0 (Linux; U; Android 14; ${active.deviceModel} Build/UKQ1.231003.002)`;
  const core =
    `(device:${active.deviceModel}) Language/zh_CN ${CHAOXING_APP_PACKAGE}/` +
    `ChaoXingStudy_${CHAOXING_APP_PRODUCT_ID}_${CHAOXING_APP_VERSION_NAME}` +
    `_android_phone_${CHAOXING_APP_VERSION_CODE}_${CHAOXING_APP_API_VERSION} (@Kalimdor)_${active.uniqueId}`;
  const schild = md5Hex(`(schild:${CHAOXING_UA_SCHILD_SALT}) ${core}`);
  return `${httpAgent} (schild:${schild}) ${core}`;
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
 * 构造并分块 RSA 加密学习通设备信息，用于向 sso.chaoxing.com/apis/login/userLogin4Uname.do 换取 clientId
 */
export function buildEncryptedDeviceInfo(accountKey = 'default'): string {
  const profile = getOrCreateDeviceProfile(accountKey);
  const fingerprint = `Android/${profile.deviceModel}/${profile.deviceModel}:14/UKQ1.231003.002/1:user/release-keys`;
  const deviceUniqueId = sha256Hex(`${CHAOXING_APP_PACKAGE}:${profile.androidId}:${fingerprint}`);
  const payload = JSON.stringify({
    deviceUniqueId,
    cdid: deviceUniqueId,
    device_id: deviceUniqueId,
    android_id: profile.androidId,
    mediaDrmId: '',
    oaid: '',
    platform: 'android',
    os_name: 'android',
    os_ver: '14',
    os_lang: 'zh-CN',
    brand: 'Android',
    board: 'kalama',
    hardware: 'qcom',
    model: profile.deviceModel,
    cpu_ar: 'arm64-v8a,armeabi-v7a,armeabi',
    app_name: CHAOXING_APP_PACKAGE,
    app_ver: CHAOXING_APP_VERSION_NAME,
    versionCode: CHAOXING_APP_VERSION_CODE,
    signatures: CHAOXING_APP_SIGNATURE_SHA256,
    resolution: '1080*2400',
    dpi: '3.0',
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

/**
 * 按字典序拼接字段 + sc 算 MD5，生成 /pptSign/check-face-result 所需的 faceResult
 */
export function buildFaceResultPayloadFromCidSc(
  cxcid: string,
  sc: string,
  objectId: string,
  cxtime = String(Date.now())
): Record<string, any> {
  const signedFields: Record<string, string> = {
    LiveDetectionStatus: '1',
    collectStatus: '1',
    currentFaceId: objectId,
    cxcid,
    cxtime,
  };
  const raw =
    Object.keys(signedFields)
      .sort()
      .map((k) => `${k}${signedFields[k]}`)
      .join('') + sc;

  return {
    currentFaceId: objectId,
    LiveDetectionStatus: 1,
    collectStatus: 1,
    cxtime,
    cxcid,
    signToken: md5Hex(raw),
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
 * 构造原域名 preSign URL（用作 stuSignajax 与验证码接口的 Referer）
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
 * 构造 location / locationResult JSON（含 mockData 防风控字段）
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
      probability: -1,
    };
  }
  return JSON.stringify(obj);
}
