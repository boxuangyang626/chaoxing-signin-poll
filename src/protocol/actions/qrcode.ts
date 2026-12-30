import {
  buildLocationDataJson,
  buildSignedLocationResultJson,
  resolveAccountKey,
} from '../chaoxingProtocol';
import { FaceSignContext } from '../faceHelper';
import { gaussianJitterLocation } from '../realism';
import { executeSignSubmit } from '../signEngine';

export interface ParsedChaoxingQRCode {
  aid?: string;
  code?: string;
  enc?: string;
  isStaticQRCode: boolean;
  raw: string;
}

const SIGNIN_PREFIX = 'SIGNIN:';

/**
 * 仅剥离超星部分二维码末尾追加的 `-10~13位纯数字时间戳` 后缀，
 * 保留正常含连字符的 Code / enc（如 Code=AB-12、Code=ab-cd-1234、enc=ENC-ABC-123）
 */
function stripTrailingTimestampSuffix(value?: string): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const stripped = trimmed.replace(/-\d{10,13}$/, '');
  return stripped || trimmed;
}

/**
 * 完整复刻 ChaoxingQRCodeSigner.parseQRCode：
 * - 兼容 SIGNIN:aid=...&source=15&Code=...&enc=...（含尾部 -时间戳 后缀及静态码，绝不截断正常连字符 Code/enc）
 * - 兼容 http/https 二维码 URL（支持 activeId / id / aid、c / code / ewnCode、enc）
 * - 兼容纯粘贴的裸 enc 字符串
 */
export function parseChaoxingQRCode(rawText: string): ParsedChaoxingQRCode | null {
  const text = String(rawText || '').trim();
  if (!text) return null;

  if (text.toUpperCase().startsWith(SIGNIN_PREFIX)) {
    const body = text.slice(SIGNIN_PREFIX.length).trim();
    const params: Record<string, string> = {};
    for (const seg of body.split('&')) {
      const eq = seg.indexOf('=');
      if (eq <= 0) continue;
      const k = seg.slice(0, eq).trim().toLowerCase();
      const v = seg.slice(eq + 1).trim();
      if (k && v) params[k] = v;
    }
    const enc = stripTrailingTimestampSuffix(params.enc);
    const code = stripTrailingTimestampSuffix(params.code || params.c || params.ewncode);
    const aid = stripTrailingTimestampSuffix(params.aid || params.activeid || params.id);
    if (!enc && !code) return null;
    return {
      aid,
      code,
      enc,
      isStaticQRCode: !enc && Boolean(code),
      raw: text,
    };
  }

  try {
    const url = new URL(text);
    const enc = stripTrailingTimestampSuffix(url.searchParams.get('enc') || undefined);
    const aid = stripTrailingTimestampSuffix(
      url.searchParams.get('activeId') ||
        url.searchParams.get('id') ||
        url.searchParams.get('aid') ||
        undefined
    );
    const ewnCode = stripTrailingTimestampSuffix(url.searchParams.get('ewnCode') || undefined);
    const code = stripTrailingTimestampSuffix(
      url.searchParams.get('c') || url.searchParams.get('code') || ewnCode || undefined
    );
    if (enc || code) {
      return {
        aid,
        code,
        enc,
        isStaticQRCode: !enc && Boolean(code),
        raw: text,
      };
    }
  } catch {
    // 非 URL，继续尝试参数串或裸 enc
  }

  const encMatch = text.match(/(?:^|[?&:,;\s])enc=([0-9A-Za-z_-]+)/i);
  const codeMatch = text.match(/(?:^|[?&:,;\s])(?:code|c|ewnCode)=([0-9A-Za-z_-]+)/i);
  const aidMatch = text.match(/(?:^|[?&:,;\s])(?:activeId|aid|id)=(\d+)/i);
  if (encMatch?.[1] || codeMatch?.[1]) {
    const enc = stripTrailingTimestampSuffix(encMatch?.[1]);
    const code = stripTrailingTimestampSuffix(codeMatch?.[1]);
    return {
      aid: aidMatch?.[1],
      code,
      enc,
      isStaticQRCode: !enc && Boolean(code),
      raw: text,
    };
  }

  if (/^[0-9A-Za-z_-]{8,128}$/.test(text)) {
    return {
      enc: stripTrailingTimestampSuffix(text),
      isStaticQRCode: false,
      raw: text,
    };
  }

  return null;
}

export const QRCodeSign = async (
  args: BasicCookie & {
    enc?: string;
    name: string;
    fid: string;
    activeId: string;
    address: string;
    lat: string;
    lon: string;
    altitude?: string;
    locationRange?: number;
    disableJitter?: boolean;
    courseId?: string;
    classId?: string;
    faceContext?: FaceSignContext | null;
  }
) => {
  const {
    enc,
    name,
    fid,
    activeId,
    lat,
    lon,
    address,
    altitude,
    locationRange,
    disableJitter = false,
    courseId,
    classId,
    faceContext,
    ...cookies
  } = args;
  const parsedAltitude =
    altitude !== undefined && String(altitude).trim() !== '' && String(altitude).trim() !== '100'
      ? Number(altitude)
      : undefined;
  const jittered = gaussianJitterLocation(
    { lat, lon, address },
    {
      disableJitter,
      locationRange,
      baseAltitude: Number.isFinite(parsedAltitude) ? parsedAltitude : undefined,
    }
  );
  const accountKey = resolveAccountKey(cookies);

  const formFields: Record<string, string> = {
    name: String(name || ''),
    activeId: String(activeId || ''),
    uid: String(cookies._uid || ''),
    clientip: '',
    latitude: '-1',
    longitude: '-1',
    fid: String(fid || ''),
    appType: '15',
    vpProbability: '',
    vpStrategy: '',
    faceEncAid: '',
    currentFaceId: '',
    ifCFP: '0',
    faceEnc: '',
    faceCode: '',
    faceFailConfirmed: '0',
  };
  if (enc) {
    formFields.enc = String(enc);
  }
  if (courseId) {
    formFields.courseId = String(courseId);
  }
  if (jittered) {
    formFields.altitude = jittered.altitudeStr;
    formFields.location = buildLocationDataJson(jittered, false);
    formFields.locationResult = buildSignedLocationResultJson(jittered, accountKey);
  }

  const submitRes = await executeSignSubmit({
    cookies: { ...cookies, fid },
    activeId,
    courseId,
    classId,
    formFields,
    faceContext,
  });

  const msg = submitRes.raw === 'success' ? '[二维码]签到成功' : `[二维码]${submitRes.raw}`;
  console.log(msg);
  return msg;
};
