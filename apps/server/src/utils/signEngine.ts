import { CHECK_FACE_RESULT, PPTSIGN, SIGN_HOSTS } from '../configs/api';
import { solveChaoxingSlideCaptcha } from './captcha';
import {
  buildFaceResultPayload,
  buildOriginPreSignUrl,
  getOrCreateDeviceProfile,
  resetDeviceCode,
} from './chaoxingProtocol';
import { cookieSerialize, request } from './request';

export interface SignSubmitOptions {
  cookies: BasicCookie & { fid?: string; lv?: string };
  activeId: string;
  courseId?: string;
  classId?: string;
  formFields: Record<string, string>;
  enableCaptchaAutoSolve?: boolean;
  enableDeviceResetRetry?: boolean;
  customUrl?: string;
}

export interface SignSubmitResult {
  ok: boolean;
  raw: string;
  status:
    | 'success'
    | 'already_signed'
    | 'session_expired'
    | 'error_location'
    | 'captcha_failed'
    | 'failed';
  captchaSolved?: boolean;
  deviceCodeReset?: boolean;
  errorLocationDistance?: number | null;
}

function isHtmlPage(raw: string): boolean {
  const lower = raw.toLowerCase();
  return lower.includes('<html') || lower.includes('<!doctype');
}

export function isRawSignSuccess(raw: string): boolean {
  const text = String(raw || '').trim();
  return text === 'success' || text.includes('已签到') || text.includes('签到过了');
}

function buildFormBody(fields: Record<string, string>): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined && v !== null) {
      params.append(k, String(v));
    }
  }
  return params.toString();
}

/**
 * 统一 POST 签到提交器（对齐 ChaoxingSigner.kt + ChaoxingSignHandler.kt）：
 * - 全量改为 POST application/x-www-form-urlencoded + Referer / Origin / X-Requested-With / deviceCode
 * - 自动处理同设备重复签到换 deviceCode 重试
 * - 自动处理 validate / validate_<enc2> 纯协议滑块过码重试
 * - 自动处理 faceFail_<code?> 强确认重试
 */
export async function executeSignSubmit(
  options: SignSubmitOptions
): Promise<SignSubmitResult> {
  const {
    cookies,
    activeId,
    courseId,
    classId,
    formFields,
    enableCaptchaAutoSolve = true,
    enableDeviceResetRetry = true,
    customUrl,
  } = options;

  const accountKey = String(cookies._uid || 'default');
  const profile = getOrCreateDeviceProfile(accountKey);
  const referer = buildOriginPreSignUrl({
    courseId,
    classId,
    activeId,
    uid: cookies._uid,
  });
  const cookieHeader = cookieSerialize(cookies);
  const targetUrl = customUrl || PPTSIGN.URL;

  const currentFields: Record<string, string> = { ...formFields };
  if (!currentFields.deviceCode) {
    currentFields.deviceCode = profile.deviceCode;
  }
  if (currentFields.validate === undefined) {
    currentFields.validate = '';
  }

  let deviceCodeReset = false;
  let captchaSolved = false;
  let captchaRetries = 0;
  let faceFailRetried = false;

  const sendPost = async (fields: Record<string, string>): Promise<string> => {
    const body = buildFormBody(fields);
    const res = await request(
      targetUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
          Origin: `https://${SIGN_HOSTS.ORIGIN}`,
          Referer: referer,
          Cookie: cookieHeader,
        },
        userKey: accountKey,
      },
      body
    );
    return String(res.data ?? '').trim();
  };

  for (let loop = 0; loop < 6; loop++) {
    const raw = await sendPost(currentFields);

    if (isHtmlPage(raw)) {
      return {
        ok: false,
        raw: '[异常]接口返回网页内容，可能登录态已失效',
        status: 'session_expired',
        captchaSolved,
        deviceCodeReset,
      };
    }

    if (raw === 'success') {
      return {
        ok: true,
        raw,
        status: 'success',
        captchaSolved,
        deviceCodeReset,
      };
    }

    if (raw.includes('已签到') || raw.includes('签到过了')) {
      return {
        ok: true,
        raw,
        status: 'already_signed',
        captchaSolved,
        deviceCodeReset,
      };
    }

    // 自愈 1：同设备重复签到风控 -> 自动换新 deviceCode 立即重发
    if (raw.includes('同一设备不允许重复签到') && enableDeviceResetRetry && !deviceCodeReset) {
      const freshCode = resetDeviceCode(accountKey);
      currentFields.deviceCode = freshCode;
      deviceCodeReset = true;
      console.log(`[自愈] 检测到同设备重复签到限制，已自动切换新 deviceCode 重试 (activeId=${activeId})`);
      continue;
    }

    // 自愈 2：触发滑块验证码 validate 或 validate_<enc2>
    if ((raw === 'validate' || raw.startsWith('validate_')) && enableCaptchaAutoSolve) {
      if (captchaRetries >= 2) {
        return {
          ok: false,
          raw: 'validate（自动滑块校验未通过，请手动补签）',
          status: 'captcha_failed',
          captchaSolved,
          deviceCodeReset,
        };
      }
      const enc2 = raw.startsWith('validate_') ? raw.slice('validate_'.length).trim() : '';
      if (enc2) {
        currentFields.enc2 = enc2;
      }
      captchaRetries += 1;
      console.log(
        `[自愈] 签到触发滑块验证 (${raw})，正在启动纯协议自动滑块求解 (第 ${captchaRetries} 轮)...`
      );
      const validateToken = await solveChaoxingSlideCaptcha({
        referer,
        cookieHeader,
        userKey: accountKey,
      });
      if (!validateToken) {
        return {
          ok: false,
          raw: `${raw}（自动滑块识别失败，请手动补签）`,
          status: 'captcha_failed',
          captchaSolved,
          deviceCodeReset,
        };
      }
      currentFields.validate = validateToken;
      captchaSolved = true;
      continue;
    }

    // 自愈 3：人脸校验 faceFail_<failCode> 强确认重试
    if (raw.startsWith('faceFail_') && currentFields.currentFaceId && !faceFailRetried) {
      const failCode = raw.slice('faceFail_'.length).trim();
      if (failCode) {
        currentFields.faceFailCode = failCode;
        currentFields.faceFailConfirmed = '1';
        faceFailRetried = true;
        console.log(`[自愈] 触发人脸确认重试 (faceFailCode=${failCode})...`);
        continue;
      }
    }

    // 位置偏差提示（交由 LocationSign 决定是否收紧抖动重试）
    if (raw.startsWith('errorLocation')) {
      const distStr = raw.split('_')[1];
      const dist = distStr !== undefined ? Number(distStr) : NaN;
      return {
        ok: false,
        raw,
        status: 'error_location',
        captchaSolved,
        deviceCodeReset,
        errorLocationDistance: Number.isFinite(dist) ? dist : null,
      };
    }

    return {
      ok: false,
      raw,
      status: 'failed',
      captchaSolved,
      deviceCodeReset,
    };
  }

  return {
    ok: false,
    raw: '超过最大自愈重试次数',
    status: 'failed',
    captchaSolved,
    deviceCodeReset,
  };
}

/**
 * 可选人脸校验辅助接口（复刻 ChaoxingFaceHelper.checkFaceResultAndGetEnc）：
 * 使用持久化 clientId 解密出的 cid/sc 算 signToken 换取服务端 faceEnc/faceCode
 */
export async function checkFaceResultAndGetEnc(params: {
  cookies: BasicCookie & { fid?: string };
  activeId: string;
  objectId: string;
  courseId?: string;
  classId?: string;
}): Promise<{ faceEnc: string; faceCode?: string } | null> {
  const accountKey = String(params.cookies._uid || 'default');
  const profile = getOrCreateDeviceProfile(accountKey);
  if (!profile.clientId) return null;

  const faceResult = buildFaceResultPayload(profile.clientId, params.objectId);
  if (!faceResult) return null;

  const referer = buildOriginPreSignUrl({
    courseId: params.courseId,
    classId: params.classId,
    activeId: params.activeId,
    uid: params.cookies._uid,
  });

  const url = new URL(CHECK_FACE_RESULT.URL);
  url.searchParams.set('DB_STRATEGY', 'PRIMARY_KEY');
  url.searchParams.set('STRATEGY_PARA', 'activeId');
  url.searchParams.set('activeId', String(params.activeId));
  url.searchParams.set('faceResult', JSON.stringify(faceResult));

  const res = await request(url.toString(), {
    method: 'GET',
    headers: {
      Cookie: cookieSerialize(params.cookies),
      Referer: referer,
    },
    userKey: accountKey,
  });

  const json = JSON.parse(res.data);
  if (Number(json?.status) === 1 && json?.enc) {
    return {
      faceEnc: String(json.enc),
      faceCode: json?.code ? String(json.code) : undefined,
    };
  }
  return null;
}
