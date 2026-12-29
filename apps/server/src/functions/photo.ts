import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { CHAT_GROUP, PANCHAOXING, PANLIST, PANUPLOAD, PANUPLOAD_V2 } from '../configs/api';
import {
  buildLocationDataJson,
  buildSignedLocationResultJson,
  buildSignedPhotoResultJson,
  jitterLocation,
  md5Hex,
  resolveAccountKey,
} from '../utils/chaoxingProtocol';
import {
  downloadFaceImageByObjectId,
  FaceSignContext,
  mutateImageForAntiDuplication,
} from '../utils/faceHelper';
import { cookieSerialize, request } from '../utils/request';
import { executeSignSubmit } from '../utils/signEngine';
import { getDataDir } from '../utils/storagePath';
import { getPanToken } from './user';
export {
  downloadFaceImageByObjectId,
  FaceSignContext,
  getUserProfileFaceObjectId,
  mutateImageForAntiDuplication,
  resolveFaceImageForSign,
} from '../utils/faceHelper';

export const UPLOAD_V2_APP_ID = 'B44F2B1D-03D0-47FF-A458-B734A9BF1FD2';
export const UPLOAD_V2_SECRET = 'E39AB4163EC677E5BF3F80199945B1B4';

export interface DetectedImageMeta {
  filename: string;
  contentType: string;
  ext: string;
  width: number;
  height: number;
  size: number;
}

export interface UploadedImageMeta {
  objectId: string;
  name: string;
  width: number;
  height: number;
  type: string;
  size: number;
  resid: string;
  previewUrl: string;
}

export interface ResolvedPhotoForSign {
  objectId: string;
  uploadedImage?: UploadedImageMeta;
  source: 'local_file' | 'pan_v2' | 'pan_legacy';
}

export const PhotoSign = async (
  args: BasicCookie & {
    fid: string;
    objectId: string;
    name: string;
    activeId: string;
    courseId?: string;
    classId?: string;
    uploadedImage?: UploadedImageMeta;
    faceContext?: FaceSignContext | null;
    location?: { lat: string | number; lon: string | number; address?: string } | null;
  }
): Promise<string> => {
  const {
    name,
    activeId,
    fid,
    objectId,
    courseId,
    classId,
    uploadedImage,
    faceContext,
    location,
    ...cookies
  } = args;
  const resolvedObjectId = String(objectId || uploadedImage?.objectId || '');
  const accountKey = resolveAccountKey(cookies);
  const jittered = location ? jitterLocation(location) : null;

  const formFields: Record<string, string> = {
    activeId: String(activeId || ''),
    uid: String(cookies._uid || cookies.UID || ''),
    clientip: '',
    useragent: '',
    latitude: jittered ? jittered.latitudeStr : '-1',
    longitude: jittered ? jittered.longitudeStr : '-1',
    appType: '15',
    fid: String(fid || ''),
    objectId: resolvedObjectId,
    name: String(name || ''),
  };
  if (courseId) {
    formFields.courseId = String(courseId);
  }
  if (jittered) {
    if (jittered.address) {
      formFields.address = jittered.address;
    }
    formFields.location = buildLocationDataJson(jittered, false);
    formFields.locationResult = buildSignedLocationResultJson(jittered, accountKey);
  }
  if (uploadedImage) {
    formFields.photoResult = buildSignedPhotoResultJson(
      {
        objectId: resolvedObjectId || uploadedImage.objectId,
        name: uploadedImage.name,
        width: uploadedImage.width,
        height: uploadedImage.height,
        resid: uploadedImage.resid,
        type: uploadedImage.type,
        size: uploadedImage.size,
        previewUrl: uploadedImage.previewUrl,
      },
      accountKey
    );
  } else if (resolvedObjectId) {
    formFields.photoResult = buildSignedPhotoResultJson(
      {
        objectId: resolvedObjectId,
        name: `${resolvedObjectId}.jpg`,
        width: 0,
        height: 0,
        resid: '',
        type: 'jpg',
        size: 0,
      },
      accountKey
    );
  }

  const submitRes = await executeSignSubmit({
    cookies: { ...cookies, fid },
    activeId,
    courseId,
    classId,
    formFields,
    faceContext,
  });

  const msg = submitRes.raw === 'success' ? '[拍照]签到成功' : `[拍照]${submitRes.raw}`;
  console.log(msg);
  return msg;
};

export const PhotoSign_2 = async (
  args: BasicCookie & { objectId: string; activeId: string }
): Promise<string> => {
  const { activeId, objectId, ...cookies } = args;
  const url = `${CHAT_GROUP.SIGN.URL}?activeId=${activeId}&uid=${cookies._uid}&clientip=&useragent=&latitude=-1&longitude=-1&fid=0&objectId=${objectId}`;
  const result = await request(url, {
    headers: {
      Cookie: cookieSerialize(cookies),
    },
    userKey: cookies._uid,
  });
  const msg = result.data === 'success' ? '[拍照]签到成功' : `[拍照]${result.data}`;
  console.log(msg);
  return msg;
};

// 在 Termux 或终端中使用，从云盘获取图片
export const getObjectIdFromcxPan = async (cookies: BasicCookie) => {
  const result = await request(PANCHAOXING.URL, {
    headers: {
      Cookie: cookieSerialize(cookies),
    },
    userKey: cookies._uid,
    disableSignRoute: true,
  });
  const data = String(result.data || '');
  const encMatch = data.match(/enc\s*=\s*"([^"]+)"/);
  const rootdirMatch = data.match(/_rootdir\s*=\s*"([^"]+)"/);
  if (!encMatch?.[1] || !rootdirMatch?.[1]) {
    console.log('未能在云盘页面解析到 enc 或根目录参数，请检查登录状态！');
    return null;
  }
  const enc = encMatch[1];
  const parentId = rootdirMatch[1];

  const query = new URLSearchParams({
    puid: '0',
    shareid: '0',
    parentId,
    page: '1',
    size: '50',
    enc,
  }).toString();

  const resultPanlist = await request(
    `${PANLIST.URL}?${query}`,
    {
      method: PANLIST.METHOD,
      headers: {
        Cookie: cookieSerialize(cookies),
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      },
      userKey: cookies._uid,
      disableSignRoute: true,
    },
    query
  );
  let objectList: any[] = [];
  try {
    const parsed = JSON.parse(resultPanlist.data);
    objectList = Array.isArray(parsed?.list) ? parsed.list : [];
  } catch {
    return null;
  }
  for (let i = 0; i < objectList.length; i++) {
    if (objectList[i]?.name === '0.jpg' || objectList[i]?.name === '0.png') {
      return String(objectList[i].objectId || '');
    }
  }

  console.log('未查询到符合要求的图片，请去网盘检查检查！');
  return null;
};

/**
 * 拍照签到三级图片解析入口（全兼容新旧用户习惯）：
 * 1. 检查 DATA_DIR/photo.jpg 或 photo.png -> 读 Buffer 走 uploadImageV2 返回完整 UploadedImageMeta
 * 2. 否则兼容老用户云盘根目录 0.jpg / 0.png -> 拿到 objectId 后尝试拉字节走 uploadImageV2，失败平滑回退原 objectId
 * 3. 都未找到返回 null，由 poll.ts 自动转同学拍照代签
 */
export const resolvePhotoForSign = async (
  cookies: BasicCookie & { fid?: string }
): Promise<ResolvedPhotoForSign | null> => {
  const accountKey = resolveAccountKey(cookies);
  const dataDir = getDataDir();
  const localCandidates = [path.join(dataDir, 'photo.jpg'), path.join(dataDir, 'photo.png')];

  for (const candidate of localCandidates) {
    try {
      if (fs.existsSync(candidate)) {
        const buffer = fs.readFileSync(candidate);
        if (buffer.length > 0) {
          const uploadedImage = await uploadImageV2({
            ...cookies,
            buffer,
            fileName: path.basename(candidate),
          });
          return {
            objectId: uploadedImage.objectId,
            uploadedImage,
            source: 'local_file',
          };
        }
      }
    } catch {
      // 本地图片读取或上传失败时平滑降级到云盘 0.jpg / 0.png
    }
  }

  const panObjectId = await getObjectIdFromcxPan(cookies);
  if (!panObjectId) {
    return null;
  }

  try {
    const panBuffer = await downloadFaceImageByObjectId(panObjectId, accountKey);
    if (panBuffer && panBuffer.length > 0) {
      const uploadedImage = await uploadImageV2({
        ...cookies,
        buffer: panBuffer,
        fileName: `${panObjectId}.jpg`,
      });
      return {
        objectId: uploadedImage.objectId,
        uploadedImage,
        source: 'pan_v2',
      };
    }
  } catch {
    // 下载或 V2 重传失败时平滑回退为兼容 legacy objectId
  }

  return {
    objectId: panObjectId,
    source: 'pan_legacy',
  };
};

function parsePngDimensions(buffer: Buffer): { width: number; height: number } {
  if (
    buffer.length >= 24 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer.subarray(12, 16).toString('ascii') === 'IHDR'
  ) {
    return {
      width: buffer.readUInt32BE(16),
      height: buffer.readUInt32BE(20),
    };
  }
  return { width: 0, height: 0 };
}

function parseJpegDimensions(buffer: Buffer): { width: number; height: number } {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    return { width: 0, height: 0 };
  }
  let offset = 2;
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < buffer.length && buffer[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buffer.length) break;
    const marker = buffer[offset++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > buffer.length) break;
    const segLen = buffer.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buffer.length) break;

    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segLen >= 7 && offset + 7 <= buffer.length) {
      const height = buffer.readUInt16BE(offset + 3);
      const width = buffer.readUInt16BE(offset + 5);
      return { width, height };
    }
    offset += segLen;
  }
  return { width: 0, height: 0 };
}

function sanitizeUploadFileName(rawName: string | undefined, fallbackExt: string): string {
  const cleaned = String(rawName || '')
    .trim()
    .replace(/[\r\n"\\/:*?<>|]/g, '_');
  if (!cleaned) {
    return `1.${fallbackExt}`;
  }
  if (!/\.[a-zA-Z0-9]{1,8}$/.test(cleaned)) {
    return `${cleaned}.${fallbackExt}`;
  }
  return cleaned;
}

/**
 * 零依赖解析 JPEG（SOF0/SOF2）与 PNG（IHDR）尺寸与 MIME 元数据
 */
export function detectImageMeta(buffer: Buffer, fileName?: string): DetectedImageMeta {
  const size = Buffer.isBuffer(buffer) ? buffer.length : 0;
  if (size >= 4 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    const { width, height } = parsePngDimensions(buffer);
    return {
      filename: sanitizeUploadFileName(fileName, 'png'),
      contentType: 'image/png',
      ext: 'png',
      width,
      height,
      size,
    };
  }
  if (size >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    const { width, height } = parseJpegDimensions(buffer);
    return {
      filename: sanitizeUploadFileName(fileName, 'jpg'),
      contentType: 'image/jpeg',
      ext: 'jpg',
      width,
      height,
      size,
    };
  }
  return {
    filename: sanitizeUploadFileName(fileName, 'png'),
    contentType: 'application/octet-stream',
    ext: 'png',
    width: 0,
    height: 0,
    size,
  };
}

/**
 * 纯原生 Buffer 构造 multipart/form-data（零 form-data 依赖、零临时磁盘文件读写）
 */
export function buildMultipartBuffer(params: {
  fileBuffer: Buffer;
  puid: string;
  fileName?: string;
  contentType?: string;
}): { boundary: string; body: Buffer } {
  const boundary = `----ChaoxingBoundary${randomBytes(12).toString('hex')}`;
  const meta = detectImageMeta(params.fileBuffer, params.fileName);
  const filename = meta.filename;
  const contentType = params.contentType || meta.contentType;
  const parts: Buffer[] = [
    Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
        `Content-Type: ${contentType}\r\n\r\n`,
      'utf8'
    ),
    params.fileBuffer,
    Buffer.from(
      `\r\n--${boundary}\r\n` +
        'Content-Disposition: form-data; name="puid"\r\n\r\n' +
        `${String(params.puid || '')}\r\n` +
        `--${boundary}--\r\n`,
      'utf8'
    ),
  ];
  return {
    boundary,
    body: Buffer.concat(parts),
  };
}

/**
 * 计算云盘上传 V2 大写 MD5 签名（按 key 字典序拼接 key#value# + UPLOAD_V2_SECRET）
 */
export function buildUploadV2Signature(params: {
  srcAsHd: string;
  puid: string;
  timestamp: string;
  appid: string;
  nonce: string;
}): string {
  const raw =
    Object.keys(params)
      .sort()
      .map((k) => `${k}#${params[k as keyof typeof params]}#`)
      .join('') + UPLOAD_V2_SECRET;
  return md5Hex(raw).toUpperCase();
}

function isLocalhostUrl(urlStr: string): boolean {
  try {
    const h = new URL(urlStr).hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1';
  } catch {
    return false;
  }
}

/**
 * 超星云盘上传 V2（对齐 ChaoxingCloudDriveHelper.uploadImageV2）：
 * - 支持可控拍照防重复变异开关（默认读取 process.env.CHAOXING_PHOTO_ANTI_DUP !== '0'）
 * - MD5 签名 + 结构化返回 UploadedImageMeta
 * - V2 异常或返回非 JSON 时自动回退旧 getPanToken + uploadPhoto 保证高可用
 */
export const uploadImageV2 = async (
  args: BasicCookie & {
    buffer: Buffer;
    fileName?: string;
    antiDuplicate?: boolean;
  }
): Promise<UploadedImageMeta> => {
  const { buffer, fileName, antiDuplicate, ...cookies } = args;
  // eslint-disable-next-line turbo/no-undeclared-env-vars
  const shouldMutate = antiDuplicate ?? process.env.CHAOXING_PHOTO_ANTI_DUP !== '0';
  const finalBuffer = shouldMutate ? mutateImageForAntiDuplication(buffer) : buffer;
  const meta = detectImageMeta(finalBuffer, fileName);
  const puid = String(cookies._uid || '');

  // 若处于仅重定向旧 PANUPLOAD 到本地 Mock 的测试环境，直接走旧接口回退，避免向真实公网发包
  const skipV2ForLegacyLocalMock = isLocalhostUrl(PANUPLOAD.URL) && !isLocalhostUrl(PANUPLOAD_V2.URL);

  if (!skipV2ForLegacyLocalMock) {
    try {
      const timestamp = String(Date.now());
      const nonce = randomBytes(16).toString('hex');
      const srcAsHd = '1';
      const appid = UPLOAD_V2_APP_ID;
      const signature = buildUploadV2Signature({
        srcAsHd,
        puid,
        timestamp,
        appid,
        nonce,
      });

      const { boundary, body } = buildMultipartBuffer({
        fileBuffer: finalBuffer,
        puid,
        fileName: meta.filename,
        contentType: meta.contentType,
      });

      const uploadUrl = new URL(PANUPLOAD_V2.URL);
      uploadUrl.searchParams.set('srcAsHd', srcAsHd);
      uploadUrl.searchParams.set('timestamp', timestamp);
      uploadUrl.searchParams.set('appid', appid);
      uploadUrl.searchParams.set('nonce', nonce);
      uploadUrl.searchParams.set('signature', signature);

      const res = await request(
        uploadUrl.toString(),
        {
          method: PANUPLOAD_V2.METHOD,
          headers: {
            Cookie: cookieSerialize(cookies),
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': String(body.length),
          },
          userKey: resolveAccountKey(cookies),
          disableSignRoute: true,
        },
        body
      );

      if (!res.statusCode || (res.statusCode >= 200 && res.statusCode < 300)) {
        const parsed = JSON.parse(String(res.data || ''));
        const payload = parsed?.data && typeof parsed.data === 'object' ? parsed.data : parsed;
        const objectId = String(parsed?.objectId || payload?.objectId || '').trim();
        if (objectId) {
          const parsedWidth = Number(payload?.width);
          const parsedHeight = Number(payload?.height);
          const parsedSize = Number(payload?.size);
          return {
            objectId,
            name: String(payload?.name || meta.filename),
            width: Number.isFinite(parsedWidth) && parsedWidth > 0 ? parsedWidth : meta.width,
            height: Number.isFinite(parsedHeight) && parsedHeight > 0 ? parsedHeight : meta.height,
            type: String(payload?.suffix || payload?.type || meta.ext).replace(/^\./, '') || meta.ext,
            size: Number.isFinite(parsedSize) && parsedSize > 0 ? parsedSize : meta.size,
            resid: String(payload?.resid ?? parsed?.resid ?? ''),
            previewUrl: String(payload?.previewUrl || payload?.imageUrl || parsed?.previewUrl || ''),
          };
        }
      }
    } catch {
      // V2 失败自动回退旧接口
    }
  }

  // 自动回退旧版 getPanToken + uploadPhoto
  const tokenRaw = await getPanToken(cookies);
  const token = String(JSON.parse(tokenRaw)?._token || '').trim();
  if (!token) {
    throw new Error('云盘上传 V2 失败且旧接口未获取到有效 _token');
  }
  const legacyRaw = await uploadPhoto({
    ...cookies,
    token,
    buffer: finalBuffer,
  });
  const legacyParsed = JSON.parse(legacyRaw);
  const objectId = String(legacyParsed?.objectId || legacyParsed?.data?.objectId || '').trim();
  if (!objectId) {
    throw new Error('云盘上传 V2 与旧接口回退均未返回有效 objectId');
  }
  const legacyData = legacyParsed?.data && typeof legacyParsed.data === 'object' ? legacyParsed.data : legacyParsed;
  return {
    objectId,
    name: String(legacyData?.name || meta.filename),
    width: meta.width,
    height: meta.height,
    type: String(legacyData?.suffix || legacyData?.type || meta.ext).replace(/^\./, '') || meta.ext,
    size: meta.size,
    resid: String(legacyData?.resid ?? ''),
    previewUrl: String(legacyData?.previewUrl || legacyData?.imageUrl || ''),
  };
};

// 直接从内存上传图片获得 objectId（无临时文件、零外部 form-data 依赖）
export const uploadPhoto = async (args: BasicCookie & { buffer: Buffer; token: string }) => {
  const { token, buffer, ...cookies } = args;
  const { boundary, body } = buildMultipartBuffer({
    fileBuffer: buffer,
    puid: String(cookies._uid || ''),
  });

  const result = await request(
    `${PANUPLOAD.URL}?_from=mobilelearn&_token=${encodeURIComponent(token)}`,
    {
      method: PANUPLOAD.METHOD,
      headers: {
        Cookie: cookieSerialize(cookies),
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': String(body.length),
      },
      userKey: resolveAccountKey(cookies),
      disableSignRoute: true,
    },
    body
  );

  return result.data;
};
