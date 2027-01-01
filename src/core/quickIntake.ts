import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { ManualSignRequest, ManualSignResult } from '../dashboard/server';
import { validateGestureCode } from '../helper/taskStore';
import { parseChaoxingQRCode } from '../protocol/actions/qrcode';
import { decodeImageToGrayAndAlpha } from '../protocol/captcha';
import { getRepoRootDir } from '../utils/storagePath';
import {
  extractSignCodeFromImageWithAi,
  GeminiVisionFetchImpl,
  parseImageBase64Payload,
} from './aiScheduleVision';
import { resolveEffectiveAiConfig } from './aiProvider';

export interface QuickIntakeRequest {
  text?: string;
  imageBase64?: string;
  mimeType?: string;
  mode?: 'auto' | 'qr' | 'password' | 'gesture';
}

export interface QuickIntakeParsedIntent {
  mode: 'qr' | 'password' | 'gesture';
  value: string;
  source: 'text' | 'image_qr' | 'image_ai';
}

export interface QuickIntakeResult {
  ok: boolean;
  detectedMode?: 'qr' | 'password' | 'gesture';
  detectedValue?: string;
  source?: 'text' | 'image_qr' | 'image_ai';
  message: string;
  detail?: string;
}

interface QrDecoderInstance {
  decode(data: Uint8ClampedArray, width: number, height: number): { data?: string } | null;
}

let cachedQrDecoderCtor: (new (opts?: Record<string, any>) => QrDecoderInstance) | null | undefined;

function loadQrDecoderConstructor(): (new (opts?: Record<string, any>) => QrDecoderInstance) | null {
  if (cachedQrDecoderCtor !== undefined) {
    return cachedQrDecoderCtor;
  }

  const root = getRepoRootDir();
  const candidates = [
    path.join(root, 'src', 'assets', 'qr-decoder.min.js'),
    path.join(root, 'build', 'assets', 'qr-decoder.min.js'),
    path.join(root, 'dist', 'assets', 'qr-decoder.min.js'),
    path.join(__dirname, '..', 'assets', 'qr-decoder.min.js'),
  ];

  let scriptPath: string | null = null;
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      scriptPath = p;
      break;
    }
  }
  if (!scriptPath) {
    cachedQrDecoderCtor = null;
    return null;
  }

  try {
    const code = fs.readFileSync(scriptPath, 'utf8');
    const sandbox: Record<string, any> = {
      window: {},
      self: {},
      Uint8ClampedArray,
      Uint8Array,
      Int32Array,
      Float64Array,
      Array,
      Object,
      Math,
      Number,
      String,
      Boolean,
      Error,
      TypeError,
      RangeError,
      RegExp,
      Map,
      Set,
      Promise,
      console,
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;
    vm.runInNewContext(code, sandbox, { timeout: 2000 });
    const ctor = sandbox.QRDecoder || sandbox.window?.QRDecoder || null;
    cachedQrDecoderCtor = typeof ctor === 'function' ? ctor : null;
    return cachedQrDecoderCtor;
  } catch {
    cachedQrDecoderCtor = null;
    return null;
  }
}

export function decodeQrFromImageBuffer(buf: Buffer): string | null {
  if (!buf || buf.length < 16) return null;
  const decoded = decodeImageToGrayAndAlpha(buf);
  if (!decoded || decoded.width <= 0 || decoded.height <= 0) {
    return null;
  }

  const Ctor = loadQrDecoderConstructor();
  if (!Ctor) return null;

  const { width, height, gray } = decoded;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < gray.length; i++) {
    const v = gray[i];
    const p = i * 4;
    rgba[p] = v;
    rgba[p + 1] = v;
    rgba[p + 2] = v;
    rgba[p + 3] = 255;
  }

  try {
    const decoder = new Ctor({ inversionAttempts: 'dontInvert' });
    const normal = decoder.decode(rgba, width, height);
    if (normal && typeof normal.data === 'string' && normal.data.trim()) {
      return normal.data.trim();
    }

    // 反色再试一次，兼容暗色教室大屏/深色主题截图
    const inv = new Uint8ClampedArray(rgba.length);
    for (let i = 0; i < rgba.length; i += 4) {
      inv[i] = 255 - rgba[i];
      inv[i + 1] = 255 - rgba[i + 1];
      inv[i + 2] = 255 - rgba[i + 2];
      inv[i + 3] = 255;
    }
    const inverted = decoder.decode(inv, width, height);
    if (inverted && typeof inverted.data === 'string' && inverted.data.trim()) {
      return inverted.data.trim();
    }
  } catch {
    return null;
  }
  return null;
}

export function parseQuickIntakeText(
  rawText: string,
  hintMode: 'auto' | 'qr' | 'password' | 'gesture' = 'auto'
): QuickIntakeParsedIntent | null {
  const text = String(rawText || '').trim();
  if (!text) return null;

  if (hintMode === 'qr') {
    const parsedQr = parseChaoxingQRCode(text);
    if (parsedQr && (parsedQr.enc || parsedQr.code)) {
      return { mode: 'qr', value: text, source: 'text' };
    }
    return null;
  }

  if (hintMode === 'gesture') {
    const digits = text.replace(/[^1-9]/g, '');
    const check = validateGestureCode(digits);
    if (check.valid) {
      return { mode: 'gesture', value: check.normalized, source: 'text' };
    }
    return null;
  }

  if (hintMode === 'password') {
    const m = /([A-Za-z0-9]{4,8})/.exec(text);
    if (m) {
      return { mode: 'password', value: m[1], source: 'text' };
    }
    return null;
  }

  // 1. 优先识别超星签到二维码文本（SIGNIN:aid=... / URL / enc=...）
  if (/SIGNIN:|chaoxing\.com|enc=|activeId=/i.test(text)) {
    const parsedQr = parseChaoxingQRCode(text);
    if (parsedQr && (parsedQr.enc || parsedQr.code)) {
      return { mode: 'qr', value: text, source: 'text' };
    }
  }

  // 2. 明确带手势关键词时按手势码提取
  if (/手势|九宫格|gesture/i.test(text)) {
    const digitRun = text.match(/[1-9]{2,9}/);
    if (digitRun) {
      const check = validateGestureCode(digitRun[0]);
      if (check.valid) {
        return { mode: 'gesture', value: check.normalized, source: 'text' };
      }
    }
  }

  // 3. 明确带签到码/口令关键词时提取 4-8 位字母数字
  const keywordCode = /(?:签到码|口令|密码|验证码|code|码)[：:\s为是]*([A-Za-z0-9]{4,8})/i.exec(text);
  if (keywordCode && keywordCode[1]) {
    return { mode: 'password', value: keywordCode[1], source: 'text' };
  }

  // 4. 纯 4-8 位数字或字母数字
  if (/^[A-Za-z0-9]{4,8}$/.test(text)) {
    return { mode: 'password', value: text, source: 'text' };
  }

  // 5. 从短句中提取 4-8 位纯数字签到码
  const plainDigits = /(?:^|[^\d])(\d{4,8})(?:$|[^\d])/.exec(text);
  if (plainDigits && plainDigits[1]) {
    return { mode: 'password', value: plainDigits[1], source: 'text' };
  }

  return null;
}

export async function processQuickIntake(
  req: QuickIntakeRequest,
  deps: {
    executeManualSign: (manualReq: ManualSignRequest) => Promise<ManualSignResult>;
    aiConfig?: AiConfig;
    geminiApiKey?: string;
    geminiModel?: string;
    fetchImpl?: GeminiVisionFetchImpl;
    qrDecoderImpl?: (buf: Buffer) => string | null;
  }
): Promise<QuickIntakeResult> {
  const hintMode = req.mode || 'auto';
  let intent: QuickIntakeParsedIntent | null = null;

  // 1. 若上传了截图，先走零依赖本地 QR 识别
  if (req.imageBase64 && String(req.imageBase64).trim()) {
    const imgParts = parseImageBase64Payload(req.imageBase64, req.mimeType);
    if (!imgParts) {
      return {
        ok: false,
        message: '上传的图片 Base64 无效，请检查快捷指令是否已编码为 PNG/JPEG',
      };
    }
    const imgBuf = Buffer.from(imgParts.base64, 'base64');
    const qrDecodeFn = deps.qrDecoderImpl || decodeQrFromImageBuffer;
    const qrDecoded = qrDecodeFn(imgBuf);
    if (qrDecoded) {
      const parsedQr = parseChaoxingQRCode(qrDecoded);
      if (parsedQr && (parsedQr.enc || parsedQr.code)) {
        intent = { mode: 'qr', value: qrDecoded, source: 'image_qr' };
      }
    }

    // 2. 若图中非二维码，且用户配置了支持视觉的 AI 底座（智谱/通义千问/硅基流动/Ollama/Gemini），可选走视觉识别提取签到码/手势码
    const effectiveAiCfg: AiConfig | undefined =
      deps.aiConfig ||
      (deps.geminiApiKey
        ? {
          provider: 'gemini',
          apiKey: deps.geminiApiKey,
          geminiApiKey: deps.geminiApiKey,
          visionModel: deps.geminiModel,
          geminiModel: deps.geminiModel,
        }
        : undefined);
    if (!intent && effectiveAiCfg && resolveEffectiveAiConfig(effectiveAiCfg).readyForVision) {
      const aiCode = await extractSignCodeFromImageWithAi({
        imageBase64: req.imageBase64,
        mimeType: imgParts.mimeType,
        aiConfig: effectiveAiCfg,
        fetchImpl: deps.fetchImpl,
      });
      if (aiCode) {
        intent = { mode: aiCode.mode, value: aiCode.code, source: 'image_ai' };
      }
    }
  }

  // 3. 若图片未识别出结果或仅传了文本，解析文本
  if (!intent && req.text && String(req.text).trim()) {
    intent = parseQuickIntakeText(req.text, hintMode);
  }

  if (!intent) {
    return {
      ok: false,
      message: '未能从上传的截图或文本中识别出有效的超星二维码、签到码或手势码',
    };
  }

  const manualReq: ManualSignRequest =
    intent.mode === 'qr'
      ? { mode: 'qr', qrText: intent.value }
      : intent.mode === 'gesture'
        ? { mode: 'gesture', gestureCode: intent.value }
        : { mode: 'password', signCode: intent.value };

  const signRes = await deps.executeManualSign(manualReq);
  return {
    ok: signRes.ok,
    detectedMode: intent.mode,
    detectedValue: intent.mode === 'qr' ? intent.value.slice(0, 64) : intent.value,
    source: intent.source,
    message: signRes.message,
    detail: signRes.detail,
  };
}
