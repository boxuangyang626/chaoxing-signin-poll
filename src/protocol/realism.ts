import crypto from 'crypto';
import {
  DeviceProfile,
  getBrandForDeviceModel,
  getOrCreateDeviceProfile,
  NormalizedLocation,
} from './chaoxingProtocol';
import { mutateImageForAntiDuplication } from './faceHelper';

const METERS_PER_DEGREE_LAT = 111320;
const EXIF_HEADER = Buffer.from([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]); // "Exif\0\0"

// TIFF / Exif Tag IDs
const TAG_MAKE = 0x010f;
const TAG_MODEL = 0x0110;
const TAG_ORIENTATION = 0x0112;
const TAG_DATETIME = 0x0132;
const TAG_EXIF_IFD_POINTER = 0x8769;
const TAG_EXIF_VERSION = 0x9000;
const TAG_DATETIME_ORIGINAL = 0x9003;
const TAG_CREATE_DATE = 0x9004;
const TAG_SUBSEC_TIME_ORIGINAL = 0x9291;

// TIFF Data Types
const TYPE_ASCII = 2;
const TYPE_SHORT = 3;
const TYPE_LONG = 4;
const TYPE_UNDEFINED = 7;

export interface GaussianJitterOptions {
  tightened?: boolean;
  disableJitter?: boolean;
  locationRange?: number;
  sigmaMeters?: number;
  minMeters?: number;
  maxMeters?: number;
  baseAltitude?: number;
  rng?: () => number;
}

export interface RealisticLocation extends NormalizedLocation {
  altitude: number;
  altitudeStr: string;
  accuracyMeters: number;
  offsetMeters: number;
  eastMeters: number;
  northMeters: number;
}

export interface ParsedJpegExifMeta {
  isJpeg: boolean;
  hasExif: boolean;
  make: string | null;
  model: string | null;
  orientation: number | null;
  dateTime: string | null;
  dateTimeOriginal: string | null;
  createDate: string | null;
  subSecTimeOriginal: string | null;
  hasCxComment: boolean;
  comments: string[];
}

export type SignKind =
  | 'normal'
  | 'photo'
  | 'location'
  | 'qr'
  | 'gesture'
  | 'code'
  | string;

export interface AntiFirstPlaceCourseOverride {
  enabled?: boolean;
  minSeconds?: number;
  maxSeconds?: number;
}

export interface AntiFirstPlaceConfig {
  enabled: boolean;
  minSeconds: number;
  maxSeconds: number;
  courseOverrides?: Record<string, AntiFirstPlaceCourseOverride>;
}

/**
 * 基于 Box-Muller 变换生成二维正态分布定位偏移：
 * - 常规模式：sigma = 6m，夹紧半径 [3m, 15m]（若下发 locationRange > 0，上限夹紧至 min(maxMeters, max(2, locationRange * 0.45))）
 * - 收紧模式（errorLocation 后重试）：sigma = 1.5m，夹紧半径 [0.5m, 3.5m]
 * - 经度偏移严格按 cos(lat) 地球曲率修正，并输出合理物理微浮动海拔与定位精度
 */
export function gaussianJitterLocation(
  input: { lat: string | number; lon: string | number; address?: string },
  options: GaussianJitterOptions = {}
): RealisticLocation | null {
  const latStrRaw = String(input.lat ?? '').trim();
  const lonStrRaw = String(input.lon ?? '').trim();
  if (!latStrRaw || !lonStrRaw) return null;

  const latNum = Number(latStrRaw);
  const lonNum = Number(lonStrRaw);
  if (!Number.isFinite(latNum) || !Number.isFinite(lonNum)) return null;
  if (latNum === -1 && lonNum === -1) return null;

  const rng = options.rng ?? Math.random;

  let eastMeters = 0;
  let northMeters = 0;
  let offsetMeters = 0;

  if (!options.disableJitter) {
    const tightened = Boolean(options.tightened);
    const sigmaMeters =
      options.sigmaMeters !== undefined && Number.isFinite(options.sigmaMeters) && options.sigmaMeters > 0
        ? options.sigmaMeters
        : tightened
          ? 1.5
          : 6;
    const rawMinMeters =
      options.minMeters !== undefined && Number.isFinite(options.minMeters) && options.minMeters >= 0
        ? options.minMeters
        : tightened
          ? 0.5
          : 3;
    let effectiveMaxMeters =
      options.maxMeters !== undefined && Number.isFinite(options.maxMeters) && options.maxMeters > 0
        ? options.maxMeters
        : tightened
          ? 3.5
          : 15;

    if (
      options.locationRange !== undefined &&
      Number.isFinite(options.locationRange) &&
      options.locationRange > 0
    ) {
      effectiveMaxMeters = Math.min(effectiveMaxMeters, Math.max(2, options.locationRange * 0.45));
    }
    const effectiveMinMeters = Math.min(rawMinMeters, effectiveMaxMeters);

    // Box-Muller 变换生成二维标准正态分布 (z0, z1)
    const u1 = Math.max(1e-12, Math.min(1, rng()));
    const u2 = rng();
    const radiusScale = Math.sqrt(-2 * Math.log(u1));
    const z0 = radiusScale * Math.cos(2 * Math.PI * u2);
    const z1 = radiusScale * Math.sin(2 * Math.PI * u2);

    eastMeters = z0 * sigmaMeters;
    northMeters = z1 * sigmaMeters;
    const rawDist = Math.hypot(eastMeters, northMeters);

    if (rawDist < 1e-9) {
      const angle = rng() * 2 * Math.PI;
      eastMeters = Math.cos(angle) * effectiveMinMeters;
      northMeters = Math.sin(angle) * effectiveMinMeters;
      offsetMeters = effectiveMinMeters;
    } else {
      const clampedDist = Math.min(effectiveMaxMeters, Math.max(effectiveMinMeters, rawDist));
      const scale = clampedDist / rawDist;
      eastMeters *= scale;
      northMeters *= scale;
      offsetMeters = clampedDist;
    }
  }

  const cosLat = Math.max(0.1, Math.cos((latNum * Math.PI) / 180));
  const dLat = northMeters / METERS_PER_DEGREE_LAT;
  const dLon = eastMeters / (METERS_PER_DEGREE_LAT * cosLat);

  const latitudeStr = (latNum + dLat).toFixed(6);
  const longitudeStr = (lonNum + dLon).toFixed(6);

  const baseAlt =
    options.baseAltitude !== undefined && Number.isFinite(options.baseAltitude)
      ? options.baseAltitude
      : 60 + rng() * 50;
  const altJitter = (rng() * 2 - 1) * 1.8;
  const altitude = Number((baseAlt + altJitter).toFixed(1));
  const altitudeStr = altitude.toFixed(1);

  const accuracyMeters = 5 + Math.min(13, Math.floor(Math.max(0, rng()) * 14));

  return {
    latitude: Number(latitudeStr),
    longitude: Number(longitudeStr),
    latitudeStr,
    longitudeStr,
    address: String(input.address || ''),
    altitude,
    altitudeStr,
    accuracyMeters,
    offsetMeters: Number(offsetMeters.toFixed(3)),
    eastMeters: Number(eastMeters.toFixed(3)),
    northMeters: Number(northMeters.toFixed(3)),
  };
}

// ---------------- 零依赖标准 JPEG APP1 Exif 构造与解析 ----------------

function formatExifDateTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}:${pad(date.getMonth() + 1)}:${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

function toAsciiNullBuffer(value: string): Buffer {
  const clean = String(value || '').replace(/[^\x20-\x7e]/g, '').trim() || 'Android';
  return Buffer.from(`${clean}\0`, 'ascii');
}

interface IfdSpecEntry {
  tag: number;
  type: number;
  count: number;
  inlineValue?: Buffer;
  data?: Buffer;
}

function buildExifApp1Segment(meta: {
  make: string;
  model: string;
  dateTime: string;
  dateTimeOriginal: string;
  createDate: string;
  subSecTimeOriginal: string;
  orientation?: number;
}): Buffer {
  const makeBuf = toAsciiNullBuffer(meta.make);
  const modelBuf = toAsciiNullBuffer(meta.model);
  const dateTimeBuf = toAsciiNullBuffer(meta.dateTime);
  const dateTimeOriginalBuf = toAsciiNullBuffer(meta.dateTimeOriginal);
  const createDateBuf = toAsciiNullBuffer(meta.createDate);
  const subSecBuf = toAsciiNullBuffer(meta.subSecTimeOriginal);

  const orientationVal = Buffer.alloc(4);
  orientationVal.writeUInt16LE(meta.orientation ?? 1, 0);

  const exifVersionVal = Buffer.from('0232', 'ascii');

  // IFD0 按 Tag ID 严格升序排列：Make, Model, Orientation, DateTime, ExifIFDPointer
  const ifd0Entries: IfdSpecEntry[] = [
    { tag: TAG_MAKE, type: TYPE_ASCII, count: makeBuf.length, data: makeBuf },
    { tag: TAG_MODEL, type: TYPE_ASCII, count: modelBuf.length, data: modelBuf },
    { tag: TAG_ORIENTATION, type: TYPE_SHORT, count: 1, inlineValue: orientationVal },
    { tag: TAG_DATETIME, type: TYPE_ASCII, count: dateTimeBuf.length, data: dateTimeBuf },
    { tag: TAG_EXIF_IFD_POINTER, type: TYPE_LONG, count: 1, inlineValue: Buffer.alloc(4) },
  ];

  // Exif SubIFD 按 Tag ID 严格升序排列：ExifVersion, DateTimeOriginal, CreateDate, SubSecTimeOriginal
  const exifEntries: IfdSpecEntry[] = [
    { tag: TAG_EXIF_VERSION, type: TYPE_UNDEFINED, count: 4, inlineValue: exifVersionVal },
    {
      tag: TAG_DATETIME_ORIGINAL,
      type: TYPE_ASCII,
      count: dateTimeOriginalBuf.length,
      data: dateTimeOriginalBuf,
    },
    {
      tag: TAG_CREATE_DATE,
      type: TYPE_ASCII,
      count: createDateBuf.length,
      data: createDateBuf,
    },
    {
      tag: TAG_SUBSEC_TIME_ORIGINAL,
      type: TYPE_ASCII,
      count: subSecBuf.length,
      data: subSecBuf,
    },
  ];

  const tiffHeaderSize = 8;
  const ifd0Size = 2 + ifd0Entries.length * 12 + 4;
  const ifd0DataChunks: Buffer[] = [];
  let cursor = tiffHeaderSize + ifd0Size;

  const padEven = (buf: Buffer): Buffer =>
    buf.length % 2 === 1 ? Buffer.concat([buf, Buffer.from([0x00])]) : buf;

  const ifd0ResolvedOffsets = new Map<number, number>();
  for (const entry of ifd0Entries) {
    if (entry.data && entry.data.length > 4) {
      ifd0ResolvedOffsets.set(entry.tag, cursor);
      const padded = padEven(entry.data);
      ifd0DataChunks.push(padded);
      cursor += padded.length;
    }
  }

  const exifSubIfdOffset = cursor;
  const exifSubIfdSize = 2 + exifEntries.length * 12 + 4;
  cursor += exifSubIfdSize;

  const exifDataChunks: Buffer[] = [];
  const exifResolvedOffsets = new Map<number, number>();
  for (const entry of exifEntries) {
    if (entry.data && entry.data.length > 4) {
      exifResolvedOffsets.set(entry.tag, cursor);
      const padded = padEven(entry.data);
      exifDataChunks.push(padded);
      cursor += padded.length;
    }
  }

  // 写入 ExifIFDPointer 偏移
  const pointerEntry = ifd0Entries.find((e) => e.tag === TAG_EXIF_IFD_POINTER);
  if (pointerEntry?.inlineValue) {
    pointerEntry.inlineValue.writeUInt32LE(exifSubIfdOffset, 0);
  }

  const serializeIfd = (
    entries: IfdSpecEntry[],
    offsets: Map<number, number>
  ): Buffer => {
    const out = Buffer.alloc(2 + entries.length * 12 + 4);
    out.writeUInt16LE(entries.length, 0);
    let pos = 2;
    for (const entry of entries) {
      out.writeUInt16LE(entry.tag, pos);
      out.writeUInt16LE(entry.type, pos + 2);
      out.writeUInt32LE(entry.count, pos + 4);
      if (entry.inlineValue) {
        entry.inlineValue.copy(out, pos + 8, 0, Math.min(4, entry.inlineValue.length));
      } else if (entry.data) {
        if (entry.data.length <= 4) {
          entry.data.copy(out, pos + 8, 0, entry.data.length);
        } else {
          out.writeUInt32LE(offsets.get(entry.tag) ?? 0, pos + 8);
        }
      }
      pos += 12;
    }
    out.writeUInt32LE(0, pos); // Next IFD offset = 0
    return out;
  };

  // Little-Endian TIFF Header: 'II', 0x002A, IFD0 offset = 8
  const tiffHeader = Buffer.alloc(8);
  tiffHeader.write('II', 0, 'ascii');
  tiffHeader.writeUInt16LE(42, 2);
  tiffHeader.writeUInt32LE(8, 4);

  const tiffPayload = Buffer.concat([
    tiffHeader,
    serializeIfd(ifd0Entries, ifd0ResolvedOffsets),
    ...ifd0DataChunks,
    serializeIfd(exifEntries, exifResolvedOffsets),
    ...exifDataChunks,
  ]);

  const app1Payload = Buffer.concat([EXIF_HEADER, tiffPayload]);
  const segment = Buffer.alloc(4 + app1Payload.length);
  segment[0] = 0xff;
  segment[1] = 0xe1;
  segment.writeUInt16BE(app1Payload.length + 2, 2);
  app1Payload.copy(segment, 4);
  return segment;
}

function readTiffAscii(
  tiff: Buffer,
  count: number,
  valueOffsetBytes: Buffer,
  littleEndian: boolean
): string | null {
  if (count <= 0) return null;
  let slice: Buffer;
  if (count <= 4) {
    slice = valueOffsetBytes.subarray(0, count);
  } else {
    const offset = littleEndian ? valueOffsetBytes.readUInt32LE(0) : valueOffsetBytes.readUInt32BE(0);
    if (offset < 0 || offset + count > tiff.length) return null;
    slice = tiff.subarray(offset, offset + count);
  }
  const zeroIdx = slice.indexOf(0x00);
  const raw = zeroIdx >= 0 ? slice.subarray(0, zeroIdx) : slice;
  return raw.toString('ascii').trim() || null;
}

function readTiffUint16(buf: Buffer, offset: number, littleEndian: boolean): number {
  return littleEndian ? buf.readUInt16LE(offset) : buf.readUInt16BE(offset);
}

function readTiffUint32(buf: Buffer, offset: number, littleEndian: boolean): number {
  return littleEndian ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset);
}

function parseExifTiffPayload(tiff: Buffer, meta: ParsedJpegExifMeta): void {
  if (tiff.length < 8) return;
  const endianMark = tiff.subarray(0, 2).toString('ascii');
  const littleEndian = endianMark === 'II';
  if (!littleEndian && endianMark !== 'MM') return;

  const magic = readTiffUint16(tiff, 2, littleEndian);
  if (magic !== 42) return;

  const ifd0Offset = readTiffUint32(tiff, 4, littleEndian);
  if (ifd0Offset < 8 || ifd0Offset + 2 > tiff.length) return;

  meta.hasExif = true;
  let exifSubIfdOffset: number | null = null;

  const ifd0Count = readTiffUint16(tiff, ifd0Offset, littleEndian);
  for (let i = 0; i < ifd0Count; i++) {
    const entryOff = ifd0Offset + 2 + i * 12;
    if (entryOff + 12 > tiff.length) break;
    const tag = readTiffUint16(tiff, entryOff, littleEndian);
    const type = readTiffUint16(tiff, entryOff + 2, littleEndian);
    const count = readTiffUint32(tiff, entryOff + 4, littleEndian);
    const valBytes = tiff.subarray(entryOff + 8, entryOff + 12);

    if (tag === TAG_MAKE && type === TYPE_ASCII) {
      meta.make = readTiffAscii(tiff, count, valBytes, littleEndian);
    } else if (tag === TAG_MODEL && type === TYPE_ASCII) {
      meta.model = readTiffAscii(tiff, count, valBytes, littleEndian);
    } else if (tag === TAG_ORIENTATION && type === TYPE_SHORT) {
      meta.orientation = readTiffUint16(valBytes, 0, littleEndian);
    } else if (tag === TAG_DATETIME && type === TYPE_ASCII) {
      meta.dateTime = readTiffAscii(tiff, count, valBytes, littleEndian);
    } else if (tag === TAG_EXIF_IFD_POINTER && type === TYPE_LONG) {
      exifSubIfdOffset = readTiffUint32(valBytes, 0, littleEndian);
    }
  }

  if (exifSubIfdOffset !== null && exifSubIfdOffset >= 8 && exifSubIfdOffset + 2 <= tiff.length) {
    const subCount = readTiffUint16(tiff, exifSubIfdOffset, littleEndian);
    for (let i = 0; i < subCount; i++) {
      const entryOff = exifSubIfdOffset + 2 + i * 12;
      if (entryOff + 12 > tiff.length) break;
      const tag = readTiffUint16(tiff, entryOff, littleEndian);
      const type = readTiffUint16(tiff, entryOff + 2, littleEndian);
      const count = readTiffUint32(tiff, entryOff + 4, littleEndian);
      const valBytes = tiff.subarray(entryOff + 8, entryOff + 12);

      if (tag === TAG_DATETIME_ORIGINAL && type === TYPE_ASCII) {
        meta.dateTimeOriginal = readTiffAscii(tiff, count, valBytes, littleEndian);
      } else if (tag === TAG_CREATE_DATE && type === TYPE_ASCII) {
        meta.createDate = readTiffAscii(tiff, count, valBytes, littleEndian);
      } else if (tag === TAG_SUBSEC_TIME_ORIGINAL && type === TYPE_ASCII) {
        meta.subSecTimeOriginal = readTiffAscii(tiff, count, valBytes, littleEndian);
      }
    }
  }
}

/**
 * 解析 JPEG 的 Exif 元数据（Make / Model / Orientation / DateTime / DateTimeOriginal / CreateDate）
 * 及 COM 注释段，可用于测试断言与合规特征诊断
 */
export function parseJpegExifMeta(buffer: Buffer): ParsedJpegExifMeta {
  const result: ParsedJpegExifMeta = {
    isJpeg: false,
    hasExif: false,
    make: null,
    model: null,
    orientation: null,
    dateTime: null,
    dateTimeOriginal: null,
    createDate: null,
    subSecTimeOriginal: null,
    hasCxComment: false,
    comments: [],
  };

  if (!Buffer.isBuffer(buffer) || buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    return result;
  }

  result.isJpeg = true;
  let pos = 2;

  while (pos < buffer.length - 1) {
    if (buffer[pos] !== 0xff) {
      pos++;
      continue;
    }
    while (pos < buffer.length && buffer[pos] === 0xff) pos++;
    if (pos >= buffer.length) break;

    const marker = buffer[pos++];
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (pos + 2 > buffer.length) break;

    const segLen = buffer.readUInt16BE(pos);
    const segEnd = pos + segLen;
    if (segLen < 2 || segEnd > buffer.length) break;

    const payload = buffer.subarray(pos + 2, segEnd);
    if (
      marker === 0xe1 &&
      !result.hasExif &&
      payload.length >= EXIF_HEADER.length + 8 &&
      payload.subarray(0, EXIF_HEADER.length).equals(EXIF_HEADER)
    ) {
      parseExifTiffPayload(payload.subarray(EXIF_HEADER.length), result);
    } else if (marker === 0xfe) {
      const comment = payload.toString('utf8');
      result.comments.push(comment);
      if (comment.includes('cx_')) {
        result.hasCxComment = true;
      }
    }

    pos = segEnd;
  }

  return result;
}

function mutateDqtPayloadInPlace(dqtPayload: Buffer): boolean {
  let mutated = false;
  let p = 0;
  while (p < dqtPayload.length) {
    const pqTq = dqtPayload[p++];
    const precision = pqTq >> 4;
    if (precision === 0 && p + 64 <= dqtPayload.length) {
      const entropy = crypto.randomBytes(16);
      for (let k = 48; k < 64; k++) {
        const cur = dqtPayload[p + k];
        const bit = entropy[k - 48] & 1;
        let delta = bit === 0 ? -1 : 1;
        if (cur <= 1) delta = 1;
        else if (cur >= 255) delta = -1;
        const nextVal = cur + delta;
        dqtPayload[p + k] = nextVal < 1 ? 1 : nextVal > 255 ? 255 : nextVal;
        mutated = true;
      }
      p += 64;
    } else if (precision === 1 && p + 128 <= dqtPayload.length) {
      p += 128;
    } else {
      break;
    }
  }
  return mutated;
}

/**
 * 逼真 JPEG 变异与标准设备 Exif 注入：
 * - 注入与当前账号 DeviceProfile 严格一致的 APP1 Exif（Make / Model / Orientation / DateTime / DateTimeOriginal / CreateDate）
 * - 拍照时间回拨至 now - (1~3秒)，并写入标准 SubSecTimeOriginal 毫秒位
 * - 对 DQT 高频量化分量做 ±1 随机微扰，确保每次输出字节流与 SHA-256 唯一
 * - 绝不写入旧版 cx_<timestamp> COM 注释段，并自动清除原有含 cx_ 的 COM 段
 */
export function mutateJpegWithRealisticExif(
  buffer: Buffer,
  profile?: Pick<DeviceProfile, 'deviceModel'>,
  now: Date | number = Date.now()
): Buffer {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    return mutateImageForAntiDuplication(buffer);
  }

  const activeProfile = profile?.deviceModel
    ? profile
    : getOrCreateDeviceProfile('default');
  const model = String(activeProfile.deviceModel || 'V2405A').trim() || 'V2405A';
  const make = getBrandForDeviceModel(model);

  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  // 拍照时间设为 now - (1000..3000ms)
  const backMs = 1000 + (crypto.randomBytes(2).readUInt16BE(0) % 2001);
  const captureDate = new Date(safeNowMs - backMs);
  const formattedTime = formatExifDateTime(captureDate);
  // 标准相机 SubSecTimeOriginal（随机 3~6 位数字字符串，确保同秒高频调用亦产生唯一哈希）
  const subSecNum = crypto.randomBytes(3).readUIntBE(0, 3) % 1000000;
  const subSecStr = String(subSecNum).padStart(6, '0');

  const exifSegment = buildExifApp1Segment({
    make,
    model,
    dateTime: formattedTime,
    dateTimeOriginal: formattedTime,
    createDate: formattedTime,
    subSecTimeOriginal: subSecStr,
    orientation: 1,
  });

  const chunks: Buffer[] = [Buffer.from([0xff, 0xd8])];
  let exifInserted = false;
  let pos = 2;

  while (pos < buffer.length - 1) {
    if (buffer[pos] !== 0xff) {
      if (!exifInserted) {
        chunks.push(exifSegment);
        exifInserted = true;
      }
      chunks.push(buffer.subarray(pos));
      pos = buffer.length;
      break;
    }

    const markerStart = pos;
    while (pos < buffer.length && buffer[pos] === 0xff) pos++;
    if (pos >= buffer.length) {
      if (!exifInserted) {
        chunks.push(exifSegment);
        exifInserted = true;
      }
      chunks.push(buffer.subarray(markerStart));
      break;
    }

    const marker = buffer[pos++];

    // SOS (0xDA) 或 EOI (0xD9)：此前必须已写入 APP1 Exif，随后剩余扫描数据原样追加
    if (marker === 0xda || marker === 0xd9) {
      if (!exifInserted) {
        chunks.push(exifSegment);
        exifInserted = true;
      }
      chunks.push(buffer.subarray(markerStart));
      pos = buffer.length;
      break;
    }

    // 无载荷独立标记
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      chunks.push(buffer.subarray(markerStart, pos));
      continue;
    }

    if (pos + 2 > buffer.length) {
      if (!exifInserted) {
        chunks.push(exifSegment);
        exifInserted = true;
      }
      chunks.push(buffer.subarray(markerStart));
      break;
    }

    const segLen = buffer.readUInt16BE(pos);
    const segEnd = pos + segLen;
    if (segLen < 2 || segEnd > buffer.length) {
      if (!exifInserted) {
        chunks.push(exifSegment);
        exifInserted = true;
      }
      chunks.push(buffer.subarray(markerStart));
      break;
    }

    const segPayload = buffer.subarray(pos + 2, segEnd);

    // 移除旧 Exif APP1 段，避免出现双 Exif 或暴露旧设备型号
    if (
      marker === 0xe1 &&
      segPayload.length >= EXIF_HEADER.length &&
      segPayload.subarray(0, EXIF_HEADER.length).equals(EXIF_HEADER)
    ) {
      pos = segEnd;
      continue;
    }

    // 清除任何遗留含 cx_ 特征的 COM 段
    if (marker === 0xfe) {
      const comment = segPayload.toString('utf8');
      if (comment.includes('cx_')) {
        pos = segEnd;
        continue;
      }
    }

    // 保留 APP0(JFIF) 后紧跟插入新 APP1 Exif；若遇其他段且尚未插入则先插 Exif
    if (marker === 0xe0) {
      chunks.push(buffer.subarray(markerStart, segEnd));
      if (!exifInserted) {
        chunks.push(exifSegment);
        exifInserted = true;
      }
      pos = segEnd;
      continue;
    }

    if (!exifInserted) {
      chunks.push(exifSegment);
      exifInserted = true;
    }

    if (marker === 0xdb) {
      const segCopy = Buffer.from(buffer.subarray(markerStart, segEnd));
      const payloadOffset = segCopy.length - segPayload.length;
      mutateDqtPayloadInPlace(segCopy.subarray(payloadOffset));
      chunks.push(segCopy);
    } else {
      chunks.push(buffer.subarray(markerStart, segEnd));
    }

    pos = segEnd;
  }

  if (!exifInserted) {
    chunks.push(exifSegment);
  }

  return Buffer.concat(chunks);
}

/**
 * 统一逼真图像防复用变异入口：
 * - JPEG：注入设备匹配标准 Exif + DQT 高频微扰 + 清理 cx_ COM 特征
 * - PNG / 其它格式：调用既有零依赖 mutateImageForAntiDuplication 无损/轻度像素变异
 */
export function mutateImageRealistic(
  buffer: Buffer,
  profile?: Pick<DeviceProfile, 'deviceModel'>,
  now: Date | number = Date.now()
): Buffer {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return mutateImageForAntiDuplication(buffer);
  }
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    return mutateJpegWithRealisticExif(buffer, profile, now);
  }
  return mutateImageForAntiDuplication(buffer);
}

// ---------------- 防首签（反抢一）随机延迟 ----------------

function isExemptFromAntiFirstPlace(signKind: SignKind): boolean {
  const normalized = String(signKind || '').trim().toLowerCase();
  return (
    normalized === 'qr' ||
    normalized === 'qrcode' ||
    normalized === '二维码' ||
    normalized === '二维码签到' ||
    normalized === 'gesture' ||
    normalized === '手势' ||
    normalized === '手势签到'
  );
}

export const URGENT_REMAINING_THRESHOLD_SEC = 25;

/**
 * 从 pptInfo / signDetail 提取活动剩余有效秒数（支持 timeLong / endtime / endTime / overTime / remainingTime）
 */
export function extractRemainingActivitySeconds(
  pptInfo: Record<string, any> | null | undefined,
  nowMs = Date.now()
): number | null {
  if (!pptInfo || typeof pptInfo !== 'object') return null;

  // 1. 优先检查明确的绝对结束时间戳（endtime / endTime / overTime）
  for (const field of ['endtime', 'endTime', 'overTime']) {
    const raw = pptInfo[field];
    if (raw === undefined || raw === null || raw === '') continue;
    const num = Number(raw);
    if (Number.isFinite(num) && num > 1e9) {
      const endMs = num < 1e12 ? num * 1000 : num;
      return Math.max(0, Math.round((endMs - nowMs) / 1000));
    }
  }

  // 2. 明确剩余时长字段（remainingTime / remainTime）
  for (const field of ['remainingTime', 'remainTime']) {
    const raw = pptInfo[field];
    if (raw === undefined || raw === null || raw === '') continue;
    const num = Number(raw);
    if (!Number.isFinite(num) || num <= 0) continue;
    const seconds = num > 10000 ? num / 1000 : num;
    if (seconds > 0 && seconds <= 24 * 3600) {
      return Math.round(seconds);
    }
  }

  // 3. 仅有活动总时长 timeLong 时，必须结合 startTime/starttime 计算真实剩余秒数；
  // 缺少 startTime 时无法判断已过去多久，返回 null 避免把总时长误当剩余时间
  const rawTimeLong = pptInfo.timeLong;
  if (rawTimeLong !== undefined && rawTimeLong !== null && rawTimeLong !== '') {
    const timeLongNum = Number(rawTimeLong);
    if (Number.isFinite(timeLongNum) && timeLongNum > 0) {
      const durationMs = timeLongNum > 10000 ? timeLongNum : timeLongNum * 1000;
      const rawStart = pptInfo.startTime ?? pptInfo.starttime ?? pptInfo.start_time;
      if (rawStart !== undefined && rawStart !== null && rawStart !== '') {
        const startNum = Number(rawStart);
        if (Number.isFinite(startNum) && startNum > 1e9) {
          const startMs = startNum < 1e12 ? startNum * 1000 : startNum;
          return Math.max(0, Math.round((startMs + durationMs - nowMs) / 1000));
        }
      }
    }
  }

  return null;
}

export interface SmartAntiFirstPlaceOptions {
  remainingSeconds?: number | null;
}

/**
 * 计算智能防首签（反抢第一）拟真延迟毫秒数：
 * - 二维码（qr）与手势（gesture）签到强制返回 0，避免限时动态码超时
 * - 未配置或未启用时返回 0
 * - 结合活动剩余有效时间动态调节：
 *   - 剩余 < 25 秒时自动跳过延迟（返回 0）立即抢签防超时
 *   - 剩余充裕时自动将上限夹紧在安全中游区间 min(maxSeconds, remaining - 15, remaining * 0.45)
 * - 支持课程级 courseOverrides 覆盖全局 enabled / minSeconds / maxSeconds
 */
export function computeAntiFirstPlaceDelayMs(
  courseId: string | number | undefined | null,
  signKind: SignKind,
  config?: AntiFirstPlaceConfig | null,
  rng: () => number = Math.random,
  options?: SmartAntiFirstPlaceOptions
): number {
  if (isExemptFromAntiFirstPlace(signKind)) {
    return 0;
  }
  if (!config || typeof config !== 'object') {
    return 0;
  }

  const courseKey = courseId !== undefined && courseId !== null ? String(courseId).trim() : '';
  const override = courseKey ? config.courseOverrides?.[courseKey] : undefined;

  const enabled = override?.enabled !== undefined ? Boolean(override.enabled) : Boolean(config.enabled);
  if (!enabled) {
    return 0;
  }

  const remainingSec = options?.remainingSeconds;
  if (
    remainingSec !== undefined &&
    remainingSec !== null &&
    Number.isFinite(remainingSec) &&
    remainingSec < URGENT_REMAINING_THRESHOLD_SEC
  ) {
    return 0;
  }

  const rawMin = override?.minSeconds !== undefined ? override.minSeconds : config.minSeconds;
  const rawMax = override?.maxSeconds !== undefined ? override.maxSeconds : config.maxSeconds;

  const minSec = Number(rawMin);
  const maxSec = Number(rawMax);
  if (!Number.isFinite(minSec) || !Number.isFinite(maxSec)) {
    return 0;
  }

  let clampedMin = Math.max(0, minSec);
  let clampedMax = Math.max(clampedMin, maxSec);

  if (remainingSec !== undefined && remainingSec !== null && Number.isFinite(remainingSec)) {
    const safeMidCap = Math.max(0, Math.min(remainingSec - 15, remainingSec * 0.45));
    clampedMax = Math.min(clampedMax, safeMidCap);
    clampedMin = Math.min(clampedMin, clampedMax);
  }

  if (clampedMax <= 0) {
    return 0;
  }

  const minMs = Math.round(clampedMin * 1000);
  const maxMs = Math.round(clampedMax * 1000);
  if (maxMs <= minMs) {
    return minMs;
  }

  const ratio = Math.max(0, Math.min(1, rng()));
  return Math.round(minMs + ratio * (maxMs - minMs));
}
