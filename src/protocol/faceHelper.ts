import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { getDataDir } from '../utils/storagePath';
import { uploadImageV2, uploadPhoto } from './actions/photo';
import { getPanToken } from './actions/user';
import { CLOUD_SHARED_IMAGE, FACE_PROFILE_PHOTO } from './api';
import { resolveAccountKey } from './chaoxingProtocol';
import { cookieSerialize, request } from './request';

export interface FaceSignContext {
  objectId: string;
  imageBuffer?: Buffer | null;
  source?: 'local_file' | 'profile_cache' | 'profile_remote';
}

const FACE_OBJECT_ID_PATTERN = /^[a-zA-Z0-9_-]{6,128}$/;
const MAX_PNG_INFLATE_BYTES = 16 * 1024 * 1024;
const MAX_PNG_DIMENSION = 4096;

// B1: 拆分磁盘写缓存开关与用户自定义本地照读取逻辑。
// 默认禁止将云端拉取的生物特征底照自动落盘缓存（需写盘时设 CHAOXING_FACE_DISK_CACHE=1），
// 但绝不阻断用户主动放置于 data/face_images/ 的自定义底照只读加载。
let allowFaceDiskWriteCache = process.env.CHAOXING_FACE_DISK_CACHE === '1';

export function setAllowFaceDiskWriteCache(allow: boolean): void {
  allowFaceDiskWriteCache = allow;
}

export function isFaceDiskWriteCacheAllowed(): boolean {
  return allowFaceDiskWriteCache;
}

// 兼容旧版调用别名：true 表示禁止向磁盘写入云端人脸缓存
export function setFaceCacheMemoryOnly(enabled: boolean): void {
  allowFaceDiskWriteCache = !enabled;
}

export function getFaceImagesDir(): string {
  return path.join(getDataDir(), 'face_images');
}

export function isValidFaceObjectId(objectId: string): boolean {
  return FACE_OBJECT_ID_PATTERN.test(String(objectId || '').trim());
}

export function resolveSafeFaceCachePath(objectId: string): string | null {
  const cleanId = String(objectId || '').trim();
  if (!isValidFaceObjectId(cleanId)) return null;
  const baseDir = path.resolve(getFaceImagesDir());
  const resolved = path.resolve(baseDir, `${cleanId}.jpg`);
  const prefix = baseDir.endsWith(path.sep) ? baseDir : `${baseDir}${path.sep}`;
  if (!resolved.startsWith(prefix)) return null;
  return resolved;
}

export function buildSharedFaceImageUrl(objectId: string): string {
  const cleanId = String(objectId || '').trim();
  if (!isValidFaceObjectId(cleanId)) {
    throw new Error('非法的人脸图片 objectId');
  }
  return CLOUD_SHARED_IMAGE.URL_TEMPLATE.replace('%s', encodeURIComponent(cleanId));
}

/**
 * 拉取超星账号已录入的官方人脸底照 oldObjectId（对齐 ChaoxingFaceHelper.getUserProfileFaceImageUrl）
 */
export async function getUserProfileFaceObjectId(
  cookies: BasicCookie & { fid?: string }
): Promise<string | null> {
  const url = `${FACE_PROFILE_PHOTO.URL}?DB_STRATEGY=DEFAULT`;
  const res = await request(url, {
    method: 'GET',
    headers: {
      Cookie: cookieSerialize(cookies),
    },
    userKey: resolveAccountKey(cookies),
  });
  try {
    const parsed = JSON.parse(res.data);
    const oldObjectId = String(parsed?.data?.oldObjectId || '').trim();
    return isValidFaceObjectId(oldObjectId) ? oldObjectId : null;
  } catch {
    return null;
  }
}

/**
 * 二进制安全原子写入：先写同目录临时文件再 rename 替换，避免并发或中途失败损坏/误删已有有效底照
 */
function atomicWriteBufferSync(filePath: string, content: Buffer, mode = 0o600): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, content, { mode });
    try {
      fs.renameSync(tmpPath, filePath);
    } catch {
      fs.copyFileSync(tmpPath, filePath);
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // 忽略临时文件清理失败
      }
    }
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(filePath, mode);
      } catch {
        // 忽略权限设置失败
      }
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // 忽略清理异常
    }
    throw err;
  }
}

/**
 * 从云盘直链下载官方人脸照并可选缓存到本地 face_images 目录（原子落盘）
 */
export async function downloadFaceImageByObjectId(
  objectId: string,
  userKey?: string
): Promise<Buffer | null> {
  const cleanId = String(objectId || '').trim();
  if (!isValidFaceObjectId(cleanId)) {
    return null;
  }

  const cachePath = resolveSafeFaceCachePath(cleanId);
  if (allowFaceDiskWriteCache && cachePath && fs.existsSync(cachePath)) {
    try {
      const cached = fs.readFileSync(cachePath);
      if (cached.length > 0) return cached;
    } catch {
      // 忽略缓存读取异常，重新下载
    }
  }

  try {
    const res = await request(buildSharedFaceImageUrl(cleanId), {
      method: 'GET',
      responseType: 'buffer',
      userKey,
      disableSignRoute: true,
    });
    if (Buffer.isBuffer(res.data) && res.data.length > 0) {
      if (allowFaceDiskWriteCache && cachePath) {
        try {
          atomicWriteBufferSync(cachePath, res.data, 0o600);
        } catch {
          // 缓存写入失败不阻断流程，也不覆盖已有有效底照
        }
      }
      return res.data;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * 扫描本地 face_images 目录，检查用户是否主动放置了自定义人脸照（优先 <uid>.jpg，单账号兼容 face.jpg）
 * 注：用户主动放置的本地文件始终允许只读加载，不受云端缓存写盘开关 allowFaceDiskWriteCache 限制。
 */
export function findLocalCustomFaceFile(
  uid: string,
  options?: { strictUidOnly?: boolean }
): string | null {
  const faceDir = getFaceImagesDir();
  if (!fs.existsSync(faceDir)) return null;
  try {
    const files = fs
      .readdirSync(faceDir)
      .filter((f) => /\.(jpe?g|png)$/i.test(f) && !f.startsWith('.'));
    if (files.length === 0) return null;

    const cleanUid = String(uid || '').trim();
    const uidExact = cleanUid
      ? files.find((f) => {
        const lower = f.toLowerCase();
        const prefix = `${cleanUid.toLowerCase()}.`;
        return lower.startsWith(prefix);
      })
      : undefined;
    const uidPrefixed = cleanUid
      ? files.find((f) => f.toLowerCase().startsWith(`${cleanUid.toLowerCase()}_`))
      : undefined;
    const genericFace = options?.strictUidOnly
      ? undefined
      : files.find((f) => /^face[_.-]?/i.test(f));

    const preferred = uidExact || uidPrefixed || genericFace;
    if (!preferred) return null;
    const baseDir = path.resolve(faceDir);
    const resolved = path.resolve(baseDir, preferred);
    const prefix = baseDir.endsWith(path.sep) ? baseDir : `${baseDir}${path.sep}`;
    return resolved.startsWith(prefix) ? resolved : null;
  } catch {
    return null;
  }
}

/**
 * 自动获取可用于人脸签到的底照与 objectId：
 * 1. 若本地 face_images 存在自定义底照（多账号优先 <uid>.jpg，单账号兼容 face.jpg），读取并上传获取 objectId
 * 2. 否则调用官方 /v2/apis/sign/collectionfilephotoEnc 获取 oldObjectId 并拉取底图
 */
export async function resolveFaceImageForSign(
  cookies: BasicCookie & { fid?: string },
  options?: { multiAccount?: boolean }
): Promise<FaceSignContext | null> {
  const uid = resolveAccountKey(cookies);
  let localFile = findLocalCustomFaceFile(uid, { strictUidOnly: Boolean(options?.multiAccount) });
  if (!localFile && options?.multiAccount) {
    const genericFallback = findLocalCustomFaceFile(uid, { strictUidOnly: false });
    if (genericFallback) {
      console.log(
        `[人脸] 多账号模式下检测到通用底照 ${path.basename(genericFallback)}，请改按 ${uid}.jpg 命名以区分不同账号人脸底照（本次跳过通用底照并改用该账号官方底照）`
      );
    }
  } else if (!localFile) {
    localFile = findLocalCustomFaceFile(uid);
  }
  if (localFile) {
    try {
      const imageBuffer = fs.readFileSync(localFile);
      if (imageBuffer.length > 0) {
        let objectId = '';
        try {
          const uploaded = await uploadImageV2({
            ...cookies,
            buffer: imageBuffer,
            fileName: path.basename(localFile),
            antiDuplicate: false,
          });
          objectId = String(uploaded?.objectId || '').trim();
        } catch {
          const tokenRaw = await getPanToken(cookies);
          const token = JSON.parse(tokenRaw)?._token;
          if (token) {
            const uploadRaw = await uploadPhoto({ ...cookies, token, buffer: imageBuffer });
            objectId = String(JSON.parse(uploadRaw)?.objectId || '').trim();
          }
        }
        if (isValidFaceObjectId(objectId)) {
          return { objectId, imageBuffer, source: 'local_file' };
        }
      }
    } catch {
      // 本地自定义底照上传失败时继续尝试官方人脸底照
    }
  }

  const profileObjectId = await getUserProfileFaceObjectId(cookies);
  if (!profileObjectId) return null;

  const cachePath = resolveSafeFaceCachePath(profileObjectId);
  const existed = allowFaceDiskWriteCache && Boolean(cachePath && fs.existsSync(cachePath));
  const imageBuffer = await downloadFaceImageByObjectId(profileObjectId, uid);
  return {
    objectId: profileObjectId,
    imageBuffer,
    source: existed ? 'profile_cache' : 'profile_remote',
  };
}

// ---------------- 零依赖图像轻度变异（用于突破人脸底图复用风控） ----------------

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function makeCrc32Table(): Uint32Array {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
}

const PNG_CRC_TABLE = makeCrc32Table();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = PNG_CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function mutatePngBuffer(buf: Buffer): Buffer | null {
  try {
    if (buf.length < 33) return null;
    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    let interlace = 0;
    const idatChunks: Buffer[] = [];

    while (offset + 12 <= buf.length) {
      const length = buf.readUInt32BE(offset);
      const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
      const dataStart = offset + 8;
      const dataEnd = dataStart + length;
      if (dataEnd + 4 > buf.length) break;
      if (type === 'IHDR' && length >= 13) {
        width = buf.readUInt32BE(dataStart);
        height = buf.readUInt32BE(dataStart + 4);
        bitDepth = buf[dataStart + 8];
        colorType = buf[dataStart + 9];
        interlace = buf[dataStart + 12];
      } else if (type === 'IDAT') {
        idatChunks.push(buf.subarray(dataStart, dataEnd));
      } else if (type === 'IEND') {
        break;
      }
      offset = dataEnd + 4;
    }

    if (
      !width ||
      !height ||
      width > MAX_PNG_DIMENSION ||
      height > MAX_PNG_DIMENSION ||
      bitDepth !== 8 ||
      interlace !== 0 ||
      idatChunks.length === 0
    ) {
      return null;
    }
    const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0;
    if (!channels) return null;

    const inflated = zlib.inflateSync(Buffer.concat(idatChunks), { maxOutputLength: MAX_PNG_INFLATE_BYTES });
    const stride = width * channels;
    if (inflated.length < height * (stride + 1)) return null;

    const recon = new Uint8Array(height * stride);
    for (let y = 0; y < height; y++) {
      const filter = inflated[y * (stride + 1)];
      const srcRow = y * (stride + 1) + 1;
      const dstRow = y * stride;
      for (let x = 0; x < stride; x++) {
        const raw = inflated[srcRow + x];
        const a = x >= channels ? recon[dstRow + x - channels] : 0;
        const b = y > 0 ? recon[dstRow - stride + x] : 0;
        const c = y > 0 && x >= channels ? recon[dstRow - stride + x - channels] : 0;
        let val = raw;
        if (filter === 1) val = (raw + a) & 0xff;
        else if (filter === 2) val = (raw + b) & 0xff;
        else if (filter === 3) val = (raw + ((a + b) >> 1)) & 0xff;
        else if (filter === 4) val = (raw + paethPredictor(a, b, c)) & 0xff;
        recon[dstRow + x] = val;
      }
    }

    // 1. 轻度边缘裁剪（若尺寸足够，随机裁掉 1~3px 边框改变分辨率与全局感知哈希）
    const cropLeft = width >= 32 ? 1 + Math.floor(Math.random() * 2) : 0;
    const cropRight = width >= 32 ? 1 + Math.floor(Math.random() * 2) : 0;
    const cropTop = height >= 32 ? 1 + Math.floor(Math.random() * 2) : 0;
    const cropBottom = height >= 32 ? 1 + Math.floor(Math.random() * 2) : 0;
    const newW = Math.max(1, width - cropLeft - cropRight);
    const newH = Math.max(1, height - cropTop - cropBottom);
    const newStride = newW * channels;

    // 2. 轻度全局亮度/通道微扰 + 随机噪点（±2 级，肉眼不可见但像素与哈希彻底刷新）
    const deltaBias = (Math.random() < 0.5 ? -1 : 1) * (1 + Math.floor(Math.random() * 2));
    const rawOut = Buffer.alloc(newH * (newStride + 1));
    for (let y = 0; y < newH; y++) {
      const dstRow = y * (newStride + 1);
      rawOut[dstRow] = 0; // None filter
      const srcRow = (y + cropTop) * stride;
      for (let x = 0; x < newW; x++) {
        const srcPx = srcRow + (x + cropLeft) * channels;
        const dstPx = dstRow + 1 + x * channels;
        const jitter = ((x * 7 + y * 13 + deltaBias) % 3) - 1;
        for (let ch = 0; ch < channels; ch++) {
          const isAlpha = (channels === 4 && ch === 3) || (channels === 2 && ch === 1);
          if (isAlpha) {
            rawOut[dstPx + ch] = recon[srcPx + ch];
          } else {
            const v = recon[srcPx + ch] + deltaBias + jitter;
            rawOut[dstPx + ch] = v < 0 ? 0 : v > 255 ? 255 : v;
          }
        }
      }
    }

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(newW, 0);
    ihdr.writeUInt32BE(newH, 4);
    ihdr[8] = 8;
    ihdr[9] = colorType;
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    const zLevel = 4 + Math.floor(Math.random() * 5);
    const idat = zlib.deflateSync(rawOut, { level: zLevel });
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    return Buffer.concat([
      sig,
      makePngChunk('IHDR', ihdr),
      makePngChunk('IDAT', idat),
      makePngChunk('IEND', Buffer.alloc(0)),
    ]);
  } catch {
    return null;
  }
}

/**
 * 合法 JPEG 结构级变异：微调 DQT 高频量化系数（改变解码后像素分布，不影响肉眼与人脸特征）
 * 并插入随机 COM 注释段，生成全新 MD5/SHA256 与全新解码像素
 */
function mutateJpegBuffer(buf: Buffer): Buffer | null {
  try {
    if (buf.length < 20 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
    const copy = Buffer.from(buf);
    let insertPos = 2;
    let pos = 2;

    while (pos < copy.length - 1) {
      if (copy[pos] !== 0xff) {
        pos++;
        continue;
      }
      while (pos < copy.length && copy[pos] === 0xff) pos++;
      if (pos >= copy.length) break;
      const marker = copy[pos++];
      if (marker === 0xda || marker === 0xd9) {
        insertPos = pos - 2;
        break;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (pos + 2 > copy.length) break;
      const segLen = copy.readUInt16BE(pos);
      const segEnd = pos + segLen;
      if (segLen < 2 || segEnd > copy.length) break;

      if (marker === 0xdb) {
        // 对 DQT 量化表末尾 16 个高频分量做 ±1 随机微扰（确保值在 1..255）
        let p = pos + 2;
        while (p < segEnd) {
          const pqTq = copy[p++];
          const precision = pqTq >> 4;
          if (precision === 0 && p + 64 <= segEnd) {
            for (let k = 48; k < 64; k++) {
              const delta = Math.random() < 0.5 ? -1 : 1;
              const nextVal = copy[p + k] + delta;
              copy[p + k] = nextVal < 1 ? 1 : nextVal > 255 ? 255 : nextVal;
            }
            p += 64;
          } else if (precision === 1 && p + 128 <= segEnd) {
            p += 128;
          } else {
            break;
          }
        }
      }
      pos = segEnd;
    }

    const commentText = Buffer.from(`cx_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`, 'ascii');
    const comSegment = Buffer.alloc(4 + commentText.length);
    comSegment[0] = 0xff;
    comSegment[1] = 0xfe;
    comSegment.writeUInt16BE(commentText.length + 2, 2);
    commentText.copy(comSegment, 4);

    return Buffer.concat([
      copy.subarray(0, insertPos),
      comSegment,
      copy.subarray(insertPos),
    ]);
  } catch {
    return null;
  }
}

/**
 * 防复用图像轻度变异入口：
 * - PNG：裁剪 1~3px 边框 + 像素微扰 + 随机压缩级别重编码（新尺寸 + 新像素 + 新哈希）
 * - JPEG：微调高频 DQT 量化表 + 插入随机 COM 注释段（新像素分布 + 新哈希）
 * - 其他兜底：附加随机熵保证生成新字节流
 */
export function mutateImageForAntiDuplication(input: Buffer): Buffer {
  if (!input || input.length === 0) {
    return crypto.randomBytes(32);
  }
  if (input.length >= 8 && input[0] === 0x89 && input[1] === 0x50 && input[2] === 0x4e && input[3] === 0x47) {
    const mutated = mutatePngBuffer(input);
    if (mutated && !mutated.equals(input)) return mutated;
  }
  if (input.length >= 4 && input[0] === 0xff && input[1] === 0xd8) {
    const mutated = mutateJpegBuffer(input);
    if (mutated && !mutated.equals(input)) return mutated;
  }
  return Buffer.concat([input, Buffer.from(crypto.randomBytes(8))]);
}
