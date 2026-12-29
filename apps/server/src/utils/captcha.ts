import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { CAPTCHA_CONF, CAPTCHA_IMAGE, CAPTCHA_RESULT } from '../configs/api';
import { md5Hex } from './chaoxingProtocol';
import { request } from './request';

export const CHAOXING_SLIDE_CAPTCHA_ID = 'Qt9FIw9o4pwRjOyqM6yizZBh682qN2TU';
export const CHAOXING_CAPTCHA_VERSION = '1.1.20';
const FALLBACK_EDGE_OFFSET = 4;

// 对齐 ChaoxingCaptchaPredictor.kt 的可选 ONNX 推理常量
const ONNX_MODEL_INPUT_SIZE = 640;
const ONNX_SCORE_THRESHOLD = 0.25;
const ONNX_NMS_IOU_THRESHOLD = 0.45;
const ONNX_EDGE_OFFSET = 4;
const MAX_PNG_INFLATE_BYTES = 16 * 1024 * 1024;
const MAX_CAPTCHA_IMAGE_DIMENSION = 4096;

const ALLOWED_CAPTCHA_IMAGE_HOST_SUFFIXES = [
  '.chaoxing.com',
  '.aichaoxing.com',
  '.cldisk.com',
  '.chaoxing.cc',
];

export function isAllowedCaptchaImageUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1') {
      return true;
    }
    if (parsed.protocol !== 'https:') return false;
    return ALLOWED_CAPTCHA_IMAGE_HOST_SUFFIXES.some(
      (suffix) => host === suffix.slice(1) || host.endsWith(suffix)
    );
  } catch {
    return false;
  }
}

const DEFAULT_ONNX_MODEL_PATH =
  path.basename(path.resolve(__dirname, '..')) === 'build'
    ? path.resolve(__dirname, '../configs/captcha.ort')
    : path.resolve(__dirname, '../../build/configs/captcha.ort');

export interface ChaoxingCaptchaData {
  captchaId: string;
  type: string;
  version: string;
  token: string;
  captchaKey: string;
  iv: string;
  shadeImage: string;
  cutoutImage: string;
}

export type CustomCaptchaSolver = (
  data: ChaoxingCaptchaData,
  context: { referer: string; cookieHeader: string; userKey?: string }
) => Promise<number | null>;

interface OptionalOnnxRuntimeLike {
  Tensor: new (type: string, data: Float32Array, dims: number[]) => any;
  InferenceSession: {
    create(pathOrBuffer: string | Buffer): Promise<{
      run(feeds: Record<string, any>): Promise<Record<string, { data: Float32Array | number[]; dims?: number[] }>>;
    }>;
  };
}

let registeredCustomSolver: CustomCaptchaSolver | null = null;
let cachedOnnxSession: any | null = null;
let cachedOnnxOrt: OptionalOnnxRuntimeLike | null = null;
let onnxProbeAttempted = false;
let onnxTestOverride: {
  ortLoader?: () => OptionalOnnxRuntimeLike | null;
  modelPath?: string;
} | null = null;

export function setCustomCaptchaSolver(solver: CustomCaptchaSolver | null): void {
  registeredCustomSolver = solver;
}

export function setOnnxAcceleratorOverridesForTest(
  override: { ortLoader?: () => OptionalOnnxRuntimeLike | null; modelPath?: string } | null
): void {
  onnxTestOverride = override;
  cachedOnnxSession = null;
  cachedOnnxOrt = null;
  onnxProbeAttempted = false;
}

function tryLoadOptionalOnnxRuntime(): OptionalOnnxRuntimeLike | null {
  if (onnxTestOverride?.ortLoader) {
    return onnxTestOverride.ortLoader();
  }
  try {
    // 静态安全加载可选依赖，杜绝 new Function / eval
    const pkgName = 'onnxruntime-node';
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require(pkgName);
    if (mod?.InferenceSession && mod?.Tensor) {
      return mod as OptionalOnnxRuntimeLike;
    }
    return null;
  } catch {
    return null;
  }
}

export function getOnnxAcceleratorStatus(): {
  modelPath: string;
  modelExists: boolean;
  runtimeAvailable: boolean;
  ready: boolean;
  } {
  const modelPath = onnxTestOverride?.modelPath || DEFAULT_ONNX_MODEL_PATH;
  const modelExists = fs.existsSync(modelPath);
  const runtimeAvailable = Boolean(tryLoadOptionalOnnxRuntime());
  return {
    modelPath,
    modelExists,
    runtimeAvailable,
    ready: modelExists && runtimeAvailable,
  };
}

export function parseJsonpResponse(raw: string): any {
  const text = String(raw || '').trim();
  const start = text.indexOf('(');
  const end = text.lastIndexOf(')');
  const jsonStr =
    start >= 0 && end > start && text.startsWith('cx_captcha_function')
      ? text.slice(start + 1, end)
      : text;
  return JSON.parse(jsonStr);
}

export async function getCaptchaConf(
  cookieHeader: string,
  userKey?: string,
  captchaId = CHAOXING_SLIDE_CAPTCHA_ID
): Promise<number> {
  const url = new URL(CAPTCHA_CONF.URL);
  url.searchParams.set('callback', 'cx_captcha_function');
  url.searchParams.set('captchaId', captchaId);
  url.searchParams.set('_', String(Date.now()));
  const res = await request(url.toString(), {
    method: 'GET',
    headers: {
      Cookie: cookieHeader,
    },
    userKey,
    disableSignRoute: true,
  });
  const parsed = parseJsonpResponse(res.data);
  const t = Number(parsed?.t);
  if (!Number.isFinite(t) || t <= 0) {
    throw new Error(`验证码配置响应异常: ${String(res.data).slice(0, 120)}`);
  }
  return t;
}

export async function getCaptchaImageV2(
  referer: string,
  cookieHeader: string,
  userKey?: string,
  captchaId = CHAOXING_SLIDE_CAPTCHA_ID
): Promise<ChaoxingCaptchaData> {
  const t = await getCaptchaConf(cookieHeader, userKey, captchaId);
  const type = 'slide';
  const captchaKey = md5Hex(`${t}${crypto.randomUUID()}`);
  const iv = md5Hex(`${captchaId}${type}${Date.now()}${crypto.randomUUID()}`);
  const token = `${md5Hex(`${t}${captchaId}${type}${captchaKey}`)}:${t + 300000}`;

  const url = new URL(CAPTCHA_IMAGE.URL);
  url.searchParams.set('callback', 'cx_captcha_function');
  url.searchParams.set('captchaId', captchaId);
  url.searchParams.set('type', type);
  url.searchParams.set('version', CHAOXING_CAPTCHA_VERSION);
  url.searchParams.set('captchaKey', captchaKey);
  url.searchParams.set('token', token);
  url.searchParams.set('referer', referer);
  url.searchParams.set('iv', iv);
  url.searchParams.set('_', String(Date.now()));

  const res = await request(url.toString(), {
    method: 'GET',
    headers: {
      Cookie: cookieHeader,
      Referer: referer,
    },
    userKey,
    disableSignRoute: true,
  });
  const parsed = parseJsonpResponse(res.data);
  const vo = parsed?.imageVerificationVo;
  if (!parsed?.token || !vo?.shadeImage) {
    throw new Error(`获取滑块图片失败: ${String(res.data).slice(0, 160)}`);
  }

  return {
    captchaId,
    type,
    version: CHAOXING_CAPTCHA_VERSION,
    token: String(parsed.token),
    captchaKey,
    iv,
    shadeImage: String(vo.shadeImage),
    cutoutImage: String(vo.cutoutImage || ''),
  };
}

export async function checkCaptchaResult(params: {
  xPosition: number;
  dataEntity: ChaoxingCaptchaData;
  referer: string;
  cookieHeader: string;
  userKey?: string;
}): Promise<string | null> {
  const { xPosition, dataEntity, referer, cookieHeader, userKey } = params;
  const url = new URL(CAPTCHA_RESULT.URL);
  url.searchParams.set('callback', 'cx_captcha_function');
  url.searchParams.set('captchaId', dataEntity.captchaId);
  url.searchParams.set('type', dataEntity.type);
  url.searchParams.set('token', dataEntity.token);
  url.searchParams.set('textClickArr', JSON.stringify([{ x: Math.round(xPosition) }]));
  url.searchParams.set('coordinate', '[]');
  url.searchParams.set('runEnv', '10');
  url.searchParams.set('version', dataEntity.version);
  url.searchParams.set('t', 'a');
  url.searchParams.set('iv', dataEntity.iv);
  url.searchParams.set('_', String(Date.now()));

  const res = await request(url.toString(), {
    method: 'GET',
    headers: {
      Cookie: cookieHeader,
      Referer: referer,
    },
    userKey,
    disableSignRoute: true,
  });
  const parsed = parseJsonpResponse(res.data);
  if (Number(parsed?.error) === 1) {
    return null;
  }
  if (parsed?.result) {
    const extraRaw =
      typeof parsed.extraData === 'string'
        ? parsed.extraData.replace(/\\"/g, '"')
        : JSON.stringify(parsed.extraData || {});
    const extra = JSON.parse(extraRaw);
    const validate = extra?.validate ? String(extra.validate) : '';
    return validate || null;
  }
  return null;
}

export interface DecodedGrayImage {
  width: number;
  height: number;
  gray: Uint8Array;
  rgb?: Uint8Array; // 可选 RGB 三通道（供 ONNX 640x640 预处理使用）
  alpha?: Uint8Array;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * 纯 Node PNG 解码器（支持 Gray/RGB/GrayA/RGBA 及全部 5 种滤波）
 */
export function decodePngToGrayAndAlpha(buf: Buffer): DecodedGrayImage | null {
  if (buf.length < 33) return null;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buf.subarray(0, 8).equals(sig)) return null;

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
    width > MAX_CAPTCHA_IMAGE_DIMENSION ||
    height > MAX_CAPTCHA_IMAGE_DIMENSION ||
    bitDepth !== 8 ||
    interlace !== 0 ||
    idatChunks.length === 0
  ) {
    return null;
  }

  let channels = 0;
  if (colorType === 0) channels = 1;
  else if (colorType === 2) channels = 3;
  else if (colorType === 4) channels = 2;
  else if (colorType === 6) channels = 4;
  else return null;

  let inflated: Buffer;
  try {
    inflated = zlib.inflateSync(Buffer.concat(idatChunks), { maxOutputLength: MAX_PNG_INFLATE_BYTES });
  } catch {
    return null;
  }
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

  const pixelCount = width * height;
  const gray = new Uint8Array(pixelCount);
  const rgb = new Uint8Array(pixelCount * 3);
  const alpha = channels === 2 || channels === 4 ? new Uint8Array(pixelCount) : undefined;
  for (let i = 0; i < pixelCount; i++) {
    const p = i * channels;
    let r = 0;
    let g = 0;
    let b = 0;
    if (channels === 1) {
      r = g = b = recon[p];
    } else if (channels === 2) {
      r = g = b = recon[p];
      if (alpha) alpha[i] = recon[p + 1];
    } else if (channels === 3) {
      r = recon[p];
      g = recon[p + 1];
      b = recon[p + 2];
    } else {
      r = recon[p];
      g = recon[p + 1];
      b = recon[p + 2];
      if (alpha) alpha[i] = recon[p + 3];
    }
    gray[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    rgb[i * 3] = r;
    rgb[i * 3 + 1] = g;
    rgb[i * 3 + 2] = b;
  }
  return { width, height, gray, rgb, alpha };
}

const ZIGZAG_ORDER = [
  0, 1, 8, 16, 9, 2, 3, 10,
  17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
];

const IDCT_COS = (() => {
  const table = new Float64Array(64);
  for (let u = 0; u < 8; u++) {
    for (let x = 0; x < 8; x++) {
      table[u * 8 + x] = Math.cos(((2 * x + 1) * u * Math.PI) / 16);
    }
  }
  return table;
})();

interface HuffmanTable {
  minCode: Int32Array;
  maxCode: Int32Array;
  valPtr: Int32Array;
  symbols: Uint8Array;
}

function buildHuffmanTable(counts: Uint8Array, symbols: Uint8Array): HuffmanTable {
  const minCode = new Int32Array(17).fill(-1);
  const maxCode = new Int32Array(17).fill(-1);
  const valPtr = new Int32Array(17).fill(0);
  let code = 0;
  let ptr = 0;
  for (let bits = 1; bits <= 16; bits++) {
    const count = counts[bits - 1];
    if (count > 0) {
      valPtr[bits] = ptr;
      minCode[bits] = code;
      code += count - 1;
      maxCode[bits] = code;
      ptr += count;
      code++;
    }
    code <<= 1;
  }
  return { minCode, maxCode, valPtr, symbols };
}

function idct8x8(block: Int32Array, out: Uint8Array): void {
  const tmp = new Float64Array(64);
  const invSqrt2 = 1 / Math.SQRT2;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      let sum = 0;
      for (let u = 0; u < 8; u++) {
        const cu = u === 0 ? invSqrt2 : 1;
        sum += cu * block[y * 8 + u] * IDCT_COS[u * 8 + x];
      }
      tmp[y * 8 + x] = sum * 0.5;
    }
  }
  for (let x = 0; x < 8; x++) {
    for (let y = 0; y < 8; y++) {
      let sum = 0;
      for (let v = 0; v < 8; v++) {
        const cv = v === 0 ? invSqrt2 : 1;
        sum += cv * tmp[v * 8 + x] * IDCT_COS[v * 8 + y];
      }
      const val = Math.round(sum * 0.5 + 128);
      out[y * 8 + x] = val < 0 ? 0 : val > 255 ? 255 : val;
    }
  }
}

/**
 * 轻量纯 Node Baseline JPEG（SOF0）Y 亮度通道解码器（用于超星滑块 JPEG 底图）
 */
export function decodeBaselineJpegToGray(buf: Buffer): DecodedGrayImage | null {
  try {
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;

    const quantTables: Array<Int32Array | null> = [null, null, null, null];
    const dcTables: Array<HuffmanTable | null> = [null, null, null, null];
    const acTables: Array<HuffmanTable | null> = [null, null, null, null];

    let width = 0;
    let height = 0;
    let restartInterval = 0;
    const components: Array<{
      id: number;
      h: number;
      v: number;
      qt: number;
      dc: number;
      ac: number;
    }> = [];
    let maxH = 1;
    let maxV = 1;
    let scanStart = -1;

    let pos = 2;
    while (pos < buf.length - 1) {
      if (buf[pos] !== 0xff) {
        pos++;
        continue;
      }
      while (pos < buf.length && buf[pos] === 0xff) pos++;
      if (pos >= buf.length) break;
      const marker = buf[pos++];
      if (marker === 0xd9) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (pos + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(pos);
      const segEnd = pos + segLen;
      if (segLen < 2 || segEnd > buf.length) break;
      let p = pos + 2;

      if (marker === 0xdb) {
        while (p < segEnd) {
          const pqTq = buf[p++];
          const precision = pqTq >> 4;
          const tq = pqTq & 0x0f;
          const qt = new Int32Array(64);
          for (let i = 0; i < 64; i++) {
            qt[i] = precision === 0 ? buf[p++] : (buf.readUInt16BE(p), (p += 2), buf.readUInt16BE(p - 2));
          }
          if (tq < 4) quantTables[tq] = qt;
        }
      } else if (marker === 0xc0) {
        const precision = buf[p++];
        if (precision !== 8) return null;
        height = buf.readUInt16BE(p);
        width = buf.readUInt16BE(p + 2);
        p += 4;
        const numComp = buf[p++];
        for (let i = 0; i < numComp; i++) {
          const id = buf[p++];
          const hv = buf[p++];
          const qt = buf[p++];
          const h = hv >> 4;
          const v = hv & 0x0f;
          if (h > maxH) maxH = h;
          if (v > maxV) maxV = v;
          components.push({ id, h, v, qt, dc: 0, ac: 0 });
        }
      } else if (marker === 0xc2) {
        return null;
      } else if (marker === 0xc4) {
        while (p < segEnd) {
          const tcTh = buf[p++];
          const tc = tcTh >> 4;
          const th = tcTh & 0x0f;
          const counts = buf.subarray(p, p + 16);
          p += 16;
          let total = 0;
          for (let i = 0; i < 16; i++) total += counts[i];
          const symbols = buf.subarray(p, p + total);
          p += total;
          const table = buildHuffmanTable(counts, symbols);
          if (th < 4) {
            if (tc === 0) dcTables[th] = table;
            else acTables[th] = table;
          }
        }
      } else if (marker === 0xdd) {
        restartInterval = buf.readUInt16BE(p);
      } else if (marker === 0xda) {
        const ns = buf[p++];
        for (let i = 0; i < ns; i++) {
          const cs = buf[p++];
          const tdTa = buf[p++];
          const comp = components.find((c) => c.id === cs);
          if (comp) {
            comp.dc = tdTa >> 4;
            comp.ac = tdTa & 0x0f;
          }
        }
        scanStart = segEnd;
        break;
      }
      pos = segEnd;
    }

    if (!width || !height || components.length === 0 || scanStart < 0) return null;

    let byteOffset = scanStart;
    let bitBuf = 0;
    let bitCount = 0;

    const readBit = (): number => {
      if (bitCount === 0) {
        if (byteOffset >= buf.length) return 0;
        const b = buf[byteOffset++];
        if (b === 0xff) {
          if (byteOffset < buf.length && buf[byteOffset] === 0x00) {
            byteOffset++;
          }
        }
        bitBuf = b;
        bitCount = 8;
      }
      bitCount--;
      return (bitBuf >> bitCount) & 1;
    };

    const readBits = (n: number): number => {
      let v = 0;
      for (let i = 0; i < n; i++) {
        v = (v << 1) | readBit();
      }
      return v;
    };

    const decodeHuff = (table: HuffmanTable): number => {
      let code = 0;
      for (let len = 1; len <= 16; len++) {
        code = (code << 1) | readBit();
        if (table.maxCode[len] >= 0 && code <= table.maxCode[len]) {
          const idx = table.valPtr[len] + (code - table.minCode[len]);
          return table.symbols[idx];
        }
      }
      throw new Error('Huffman decode error');
    };

    const receiveExtend = (len: number): number => {
      if (len === 0) return 0;
      const v = readBits(len);
      const threshold = 1 << (len - 1);
      return v < threshold ? v - ((1 << len) - 1) : v;
    };

    const mcuWidth = maxH * 8;
    const mcuHeight = maxV * 8;
    const mcusX = Math.ceil(width / mcuWidth);
    const mcusY = Math.ceil(height / mcuHeight);
    const gray = new Uint8Array(width * height);
    const prevDc = new Int32Array(components.length);
    const block = new Int32Array(64);
    const pixels = new Uint8Array(64);
    let mcuCounter = 0;

    const decodeBlock = (compIdx: number, writeLuminance: boolean, baseX: number, baseY: number) => {
      const comp = components[compIdx];
      const dcTable = dcTables[comp.dc];
      const acTable = acTables[comp.ac];
      const qt = quantTables[comp.qt];
      if (!dcTable || !acTable || !qt) throw new Error('Missing JPEG tables');

      block.fill(0);
      const dcLen = decodeHuff(dcTable);
      prevDc[compIdx] += receiveExtend(dcLen);
      block[0] = prevDc[compIdx] * qt[0];

      let k = 1;
      while (k < 64) {
        const rs = decodeHuff(acTable);
        if (rs === 0x00) break;
        const r = rs >> 4;
        const s = rs & 0x0f;
        if (s === 0) {
          if (r === 15) k += 16;
          else break;
        } else {
          k += r;
          if (k >= 64) break;
          block[ZIGZAG_ORDER[k]] = receiveExtend(s) * qt[k];
          k++;
        }
      }

      if (writeLuminance) {
        idct8x8(block, pixels);
        for (let py = 0; py < 8; py++) {
          const gy = baseY + py;
          if (gy >= height) break;
          for (let px = 0; px < 8; px++) {
            const gx = baseX + px;
            if (gx >= width) break;
            gray[gy * width + gx] = pixels[py * 8 + px];
          }
        }
      }
    };

    for (let my = 0; my < mcusY; my++) {
      for (let mx = 0; mx < mcusX; mx++) {
        if (restartInterval > 0 && mcuCounter > 0 && mcuCounter % restartInterval === 0) {
          bitCount = 0;
          if (
            byteOffset + 1 < buf.length &&
            buf[byteOffset] === 0xff &&
            buf[byteOffset + 1] >= 0xd0 &&
            buf[byteOffset + 1] <= 0xd7
          ) {
            byteOffset += 2;
          }
          prevDc.fill(0);
        }
        for (let c = 0; c < components.length; c++) {
          const comp = components[c];
          const isY = c === 0;
          for (let v = 0; v < comp.v; v++) {
            for (let h = 0; h < comp.h; h++) {
              const bx = mx * mcuWidth + h * 8;
              const by = my * mcuHeight + v * 8;
              decodeBlock(c, isY, bx, by);
            }
          }
        }
        mcuCounter++;
      }
    }

    return { width, height, gray };
  } catch {
    return null;
  }
}

export function decodeImageToGrayAndAlpha(buf: Buffer): DecodedGrayImage | null {
  if (!buf || buf.length < 8) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return decodePngToGrayAndAlpha(buf);
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    return decodeBaselineJpegToGray(buf);
  }
  return null;
}

// ---------------- 可选 ONNX（captcha.ort 640x640 + NMS）高精加速插口 ----------------

interface SliderGapBox {
  x: number;
  y: number;
  width: number;
  height: number;
  score: number;
}

function boxIou(a: SliderGapBox, b: SliderGapBox): number {
  const ix = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const iy = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (ix <= 0 || iy <= 0) return 0;
  const inter = ix * iy;
  const union = a.width * a.height + b.width * b.height - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * 复刻 ChaoxingCaptchaPredictor.kt 的 YOLOv8 输出后处理：
 * 输入形状 [1, 5, N]（平铺为 5*N：cx, cy, w, h, score），执行阈值过滤 + NMS，换算原图 X 偏移并减 EDGE_OFFSET=4
 */
export function runYoloSliderPostprocess(
  flatOutput: Float32Array | number[],
  numBoxes: number,
  paddedLength: number
): number | null {
  if (numBoxes <= 0 || flatOutput.length < numBoxes * 5) return null;
  const candidates: SliderGapBox[] = [];
  for (let i = 0; i < numBoxes; i++) {
    const score = Number(flatOutput[4 * numBoxes + i]);
    if (score < ONNX_SCORE_THRESHOLD) continue;
    const cx = Number(flatOutput[i]);
    const cy = Number(flatOutput[numBoxes + i]);
    const w = Number(flatOutput[2 * numBoxes + i]);
    const h = Number(flatOutput[3 * numBoxes + i]);
    candidates.push({
      x: cx - w / 2,
      y: cy - h / 2,
      width: w,
      height: h,
      score,
    });
  }
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => b.score - a.score);
  const kept: SliderGapBox[] = [];
  while (candidates.length > 0) {
    const current = candidates.shift();
    if (!current) break;
    kept.push(current);
    for (let i = candidates.length - 1; i >= 0; i--) {
      if (boxIou(current, candidates[i]) > ONNX_NMS_IOU_THRESHOLD) {
        candidates.splice(i, 1);
      }
    }
  }

  const best = kept[0];
  if (!best) return null;
  return Math.max(0, Math.floor((best.x * paddedLength) / ONNX_MODEL_INPUT_SIZE - ONNX_EDGE_OFFSET + 0.5));
}

function buildOnnxNchwTensorData(img: DecodedGrayImage): { data: Float32Array; paddedLength: number } {
  const paddedLength = Math.max(img.width, img.height);
  const size = ONNX_MODEL_INPUT_SIZE;
  const planeSize = size * size;
  const inputData = new Float32Array(planeSize * 3);

  for (let dstY = 0; dstY < size; dstY++) {
    const srcY = Math.floor((dstY * paddedLength) / size);
    const inY = srcY >= 0 && srcY < img.height;
    for (let dstX = 0; dstX < size; dstX++) {
      const srcX = Math.floor((dstX * paddedLength) / size);
      const outIdx = dstY * size + dstX;
      if (inY && srcX >= 0 && srcX < img.width) {
        const pxIdx = srcY * img.width + srcX;
        if (img.rgb) {
          inputData[outIdx] = img.rgb[pxIdx * 3] / 255;
          inputData[planeSize + outIdx] = img.rgb[pxIdx * 3 + 1] / 255;
          inputData[planeSize * 2 + outIdx] = img.rgb[pxIdx * 3 + 2] / 255;
        } else {
          const g = img.gray[pxIdx] / 255;
          inputData[outIdx] = g;
          inputData[planeSize + outIdx] = g;
          inputData[planeSize * 2 + outIdx] = g;
        }
      }
    }
  }
  return { data: inputData, paddedLength };
}

/**
 * 可选 ONNX 高精加速预测器：
 * 仅当同时检测到已安装 onnxruntime-node 与存在 build/configs/captcha.ort 时自动启用；
 * 否则静默返回 null 并交由零依赖纯 TS 算法处理。
 */
export async function tryPredictSliderXOffsetWithOnnx(shadeBuf: Buffer): Promise<number | null> {
  const modelPath = onnxTestOverride?.modelPath || DEFAULT_ONNX_MODEL_PATH;
  if (!onnxProbeAttempted) {
    onnxProbeAttempted = true;
    const ort = tryLoadOptionalOnnxRuntime();
    if (ort && fs.existsSync(modelPath)) {
      try {
        cachedOnnxSession = await ort.InferenceSession.create(modelPath);
        cachedOnnxOrt = ort;
        console.log(`[验证码] 已自动加载 ONNX 高精滑块模型 (${path.basename(modelPath)})`);
      } catch {
        cachedOnnxSession = null;
        cachedOnnxOrt = null;
      }
    }
  }
  if (!cachedOnnxSession || !cachedOnnxOrt) return null;

  const decoded = decodeImageToGrayAndAlpha(shadeBuf);
  if (!decoded) return null;

  try {
    const { data, paddedLength } = buildOnnxNchwTensorData(decoded);
    const tensor = new cachedOnnxOrt.Tensor('float32', data, [1, 3, ONNX_MODEL_INPUT_SIZE, ONNX_MODEL_INPUT_SIZE]);
    const results = await cachedOnnxSession.run({ images: tensor });
    const firstKey = Object.keys(results)[0];
    if (!firstKey) return null;
    const out = results[firstKey];
    const dims = Array.isArray(out.dims) ? out.dims : [];
    const numBoxes = dims.length >= 3 ? Number(dims[2]) : Math.floor((out.data?.length || 0) / 5);
    return runYoloSliderPostprocess(out.data, numBoxes, paddedLength);
  } catch {
    return null;
  }
}

function computeEdgeMap(img: DecodedGrayImage): Float32Array {
  const { width, height, gray } = img;
  const grad = new Float32Array(width * height);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const idx = y * width + x;
      const gx =
        -gray[idx - width - 1] + gray[idx - width + 1] -
        2 * gray[idx - 1] + 2 * gray[idx + 1] -
        gray[idx + width - 1] + gray[idx + width + 1];
      const gy =
        -gray[idx - width - 1] - 2 * gray[idx - width] - gray[idx - width + 1] +
        gray[idx + width - 1] + 2 * gray[idx + width] + gray[idx + width + 1];
      grad[idx] = Math.abs(gx) + Math.abs(gy);
    }
  }
  return grad;
}

/**
 * 零外部依赖滑块缺口 X 偏移预测：
 * 利用 cutoutImage 的 Alpha 轮廓与 shadeImage 梯度图在同纵坐标带做滑动相关性匹配
 */
export function predictSliderXOffset(shadeBuf: Buffer, cutoutBuf?: Buffer | null): number | null {
  const shade = decodeImageToGrayAndAlpha(shadeBuf);
  if (!shade || shade.width < 80 || shade.height < 40) return null;

  const shadeEdges = computeEdgeMap(shade);

  if (cutoutBuf && cutoutBuf.length > 0) {
    const cutout = decodeImageToGrayAndAlpha(cutoutBuf);
    if (cutout && cutout.alpha && cutout.height <= shade.height + 4) {
      let minX = cutout.width;
      let maxX = -1;
      let minY = cutout.height;
      let maxY = -1;
      for (let y = 0; y < cutout.height; y++) {
        for (let x = 0; x < cutout.width; x++) {
          if (cutout.alpha[y * cutout.width + x] > 128) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      const boxW = maxX - minX + 1;
      const boxH = maxY - minY + 1;
      if (boxW >= 16 && boxH >= 16 && boxW < shade.width - 20) {
        const contourPoints: Array<{ dx: number; dy: number }> = [];
        const innerPoints: Array<{ dx: number; dy: number }> = [];
        for (let y = minY; y <= maxY; y++) {
          for (let x = minX; x <= maxX; x++) {
            const solid = cutout.alpha[y * cutout.width + x] > 128;
            if (!solid) continue;
            const left = x > 0 ? cutout.alpha[y * cutout.width + x - 1] > 128 : false;
            const right = x + 1 < cutout.width ? cutout.alpha[y * cutout.width + x + 1] > 128 : false;
            const up = y > 0 ? cutout.alpha[(y - 1) * cutout.width + x] > 128 : false;
            const down = y + 1 < cutout.height ? cutout.alpha[(y + 1) * cutout.width + x] > 128 : false;
            if (!left || !right || !up || !down) {
              contourPoints.push({ dx: x - minX, dy: y - minY });
            } else if ((x + y) % 4 === 0) {
              innerPoints.push({ dx: x - minX, dy: y - minY });
            }
          }
        }

        if (contourPoints.length > 0) {
          const searchStartX = Math.max(24, minX + 12);
          const searchEndX = shade.width - boxW - 2;
          let bestX = -1;
          let bestScore = -Infinity;

          let bgMean = 0;
          let bgSamples = 0;
          for (let y = minY; y <= Math.min(maxY, shade.height - 1); y += 2) {
            for (let x = searchStartX; x < shade.width; x += 4) {
              bgMean += shade.gray[y * shade.width + x];
              bgSamples++;
            }
          }
          bgMean = bgSamples > 0 ? bgMean / bgSamples : 128;

          for (let x = searchStartX; x <= searchEndX; x++) {
            let edgeScore = 0;
            for (let i = 0; i < contourPoints.length; i++) {
              const sx = x + contourPoints[i].dx;
              const sy = minY + contourPoints[i].dy;
              if (sy >= 0 && sy < shade.height && sx >= 0 && sx < shade.width) {
                edgeScore += shadeEdges[sy * shade.width + sx];
              }
            }
            edgeScore /= contourPoints.length;

            let darkBonus = 0;
            if (innerPoints.length > 0) {
              let innerMean = 0;
              let cnt = 0;
              for (let i = 0; i < innerPoints.length; i++) {
                const sx = x + innerPoints[i].dx;
                const sy = minY + innerPoints[i].dy;
                if (sy >= 0 && sy < shade.height && sx >= 0 && sx < shade.width) {
                  innerMean += shade.gray[sy * shade.width + sx];
                  cnt++;
                }
              }
              if (cnt > 0) {
                darkBonus = Math.max(0, bgMean - innerMean / cnt) * 0.45;
              }
            }

            const total = edgeScore + darkBonus;
            if (total > bestScore) {
              bestScore = total;
              bestX = x;
            }
          }

          if (bestX >= 0) {
            return Math.max(0, bestX - minX);
          }
        }
      }
    }
  }

  const colEnergy = new Float32Array(shade.width);
  const yStart = Math.floor(shade.height * 0.12);
  const yEnd = Math.floor(shade.height * 0.88);
  for (let x = 2; x < shade.width - 2; x++) {
    let sum = 0;
    for (let y = yStart; y < yEnd; y++) {
      sum += shadeEdges[y * shade.width + x];
    }
    colEnergy[x] = sum;
  }

  let bestX = -1;
  let bestPair = -1;
  for (let x = 35; x < shade.width - 62; x++) {
    const score = colEnergy[x] + Math.max(colEnergy[x + 48], colEnergy[x + 52], colEnergy[x + 56]);
    if (score > bestPair) {
      bestPair = score;
      bestX = x;
    }
  }
  return bestX >= 0 ? Math.max(0, bestX - FALLBACK_EDGE_OFFSET) : null;
}

export async function solveChaoxingSlideCaptcha(params: {
  referer: string;
  cookieHeader: string;
  userKey?: string;
  maxAttempts?: number;
  customSolver?: CustomCaptchaSolver;
}): Promise<string | null> {
  const maxAttempts = params.maxAttempts ?? 3;
  const solver = params.customSolver || registeredCustomSolver;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const dataEntity = await getCaptchaImageV2(
        params.referer,
        params.cookieHeader,
        params.userKey
      );

      let predictedX: number | null = null;
      if (solver) {
        predictedX = await solver(dataEntity, {
          referer: params.referer,
          cookieHeader: params.cookieHeader,
          userKey: params.userKey,
        });
      } else {
        if (!isAllowedCaptchaImageUrl(dataEntity.shadeImage)) {
          throw new Error('已拦截非白名单域名的验证码底图链接');
        }
        const shadeRes = await request(dataEntity.shadeImage, {
          method: 'GET',
          responseType: 'buffer',
          headers: { Referer: params.referer },
          userKey: params.userKey,
          disableSignRoute: true,
        });
        if (Buffer.isBuffer(shadeRes.data)) {
          // 优先探测可选 ONNX 高精加速模型，未安装/无模型时静默回落纯 TS 轮廓匹配
          predictedX = await tryPredictSliderXOffsetWithOnnx(shadeRes.data);
          if (predictedX === null) {
            let cutoutBuf: Buffer | null = null;
            if (dataEntity.cutoutImage) {
              if (!isAllowedCaptchaImageUrl(dataEntity.cutoutImage)) {
                throw new Error('已拦截非白名单域名的验证码滑块图链接');
              }
              const cutoutRes = await request(dataEntity.cutoutImage, {
                method: 'GET',
                responseType: 'buffer',
                headers: { Referer: params.referer },
                userKey: params.userKey,
                disableSignRoute: true,
              });
              if (Buffer.isBuffer(cutoutRes.data)) {
                cutoutBuf = cutoutRes.data;
              }
            }
            predictedX = predictSliderXOffset(shadeRes.data, cutoutBuf);
          }
        }
      }

      if (predictedX === null || !Number.isFinite(predictedX)) {
        console.log(`[验证码] 第 ${attempt}/${maxAttempts} 次未能识别滑块缺口位置`);
        continue;
      }

      const validate = await checkCaptchaResult({
        xPosition: predictedX,
        dataEntity,
        referer: params.referer,
        cookieHeader: params.cookieHeader,
        userKey: params.userKey,
      });

      if (validate) {
        console.log(`[验证码] 第 ${attempt}/${maxAttempts} 次滑块自动验证通过 (x=${Math.round(predictedX)})`);
        return validate;
      }
      console.log(`[验证码] 第 ${attempt}/${maxAttempts} 次滑块偏移未被接受 (x=${Math.round(predictedX)})，重试中...`);
    } catch (err: any) {
      console.log(`[验证码] 第 ${attempt}/${maxAttempts} 次滑块处理异常: ${err?.message || err}`);
    }
  }
  return null;
}
