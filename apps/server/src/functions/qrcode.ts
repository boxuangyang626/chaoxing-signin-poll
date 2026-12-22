import { buildLocationDataJson, jitterLocation } from '../utils/chaoxingProtocol';
import { FaceSignContext } from '../utils/faceHelper';
import { executeSignSubmit } from '../utils/signEngine';

export interface ParsedChaoxingQRCode {
  aid?: string;
  code?: string;
  enc?: string;
  isStaticQRCode: boolean;
  raw: string;
}

const SIGNIN_PREFIX = 'SIGNIN:';

/**
 * 完整复刻 ChaoxingQRCodeSigner.parseQRCode：
 * - 兼容 SIGNIN:aid=...&source=15&Code=...&enc=...（含尾部 - 分隔及静态码）
 * - 兼容 http/https 二维码 URL（支持 id / aid、c / code、enc）
 * - 兼容纯粘贴的裸 enc 字符串
 */
export function parseChaoxingQRCode(rawText: string): ParsedChaoxingQRCode | null {
  const text = String(rawText || '').trim();
  if (!text) return null;

  if (text.toUpperCase().startsWith(SIGNIN_PREFIX)) {
    const body = text.slice(SIGNIN_PREFIX.length).split('-')[0];
    const params: Record<string, string> = {};
    for (const seg of body.split('&')) {
      const eq = seg.indexOf('=');
      if (eq <= 0) continue;
      const k = seg.slice(0, eq).trim().toLowerCase();
      const v = seg.slice(eq + 1).trim();
      if (k && v) params[k] = v;
    }
    const enc = params.enc || undefined;
    const code = params.code || params.c || undefined;
    const aid = params.aid || params.id || undefined;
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
    const enc = url.searchParams.get('enc')?.trim() || undefined;
    const aid = (url.searchParams.get('id') || url.searchParams.get('aid'))?.trim() || undefined;
    const code = (url.searchParams.get('c') || url.searchParams.get('code'))?.trim() || undefined;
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
  const codeMatch = text.match(/(?:^|[?&:,;\s])(?:code|c)=([0-9A-Za-z_-]+)/i);
  const aidMatch = text.match(/(?:^|[?&:,;\s])(?:aid|id)=(\d+)/i);
  if (encMatch?.[1] || codeMatch?.[1]) {
    const enc = encMatch?.[1];
    const code = codeMatch?.[1];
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
      enc: text,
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
    courseId?: string;
    classId?: string;
    faceContext?: FaceSignContext | null;
  }
) => {
  const { enc, name, fid, activeId, lat, lon, address, courseId, classId, faceContext, ...cookies } = args;
  const jittered = jitterLocation({ lat, lon, address });

  const formFields: Record<string, string> = {
    name: String(name || ''),
    activeId: String(activeId || ''),
    uid: String(cookies._uid || ''),
    clientip: '',
    latitude: '-1',
    longitude: '-1',
    fid: String(fid || ''),
    appType: '15',
    vpProbability: '-1',
    vpStrategy: '',
  };
  if (enc) {
    formFields.enc = String(enc);
  }
  if (courseId) {
    formFields.courseId = String(courseId);
  }
  if (jittered) {
    formFields.location = buildLocationDataJson(jittered, false);
    formFields.locationResult = buildLocationDataJson(jittered, true);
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
