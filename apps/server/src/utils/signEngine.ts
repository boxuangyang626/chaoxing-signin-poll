import { CHECK_FACE_RESULT, PPTSIGN, SIGN_HOSTS } from '../configs/api';
import { uploadImageV2, uploadPhoto } from '../functions/photo';
import { getPanToken, syncUserIdentitySso } from '../functions/user';
import { solveChaoxingSlideCaptcha } from './captcha';
import {
  buildFaceResultPayload,
  buildOriginPreSignUrl,
  buildWebViewXhrHeaders,
  getOrCreateDeviceProfile,
  resetDeviceCode,
  resolveAccountKey,
} from './chaoxingProtocol';
import {
  downloadFaceImageByObjectId,
  FaceSignContext,
  mutateImageForAntiDuplication,
} from './faceHelper';
import { maskSecret } from './redact';
import { cookieSerialize, request } from './request';

export interface SignSubmitOptions {
  cookies: BasicCookie & { fid?: string; lv?: string };
  activeId: string;
  courseId?: string;
  classId?: string;
  formFields: Record<string, string>;
  faceContext?: FaceSignContext | null;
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
    | 'face_failed'
    | 'failed';
  captchaSolved?: boolean;
  deviceCodeReset?: boolean;
  faceMutatedRetried?: boolean;
  faceFailConfirmedRetried?: boolean;
  errorLocationDistance?: number | null;
}

function isHtmlPage(raw: string): boolean {
  const lower = raw.toLowerCase();
  return lower.includes('<html') || lower.includes('<!doctype');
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
 * 校验人脸结果并换取服务端认可的 faceEnc / faceCode（复刻 ChaoxingFaceHelper.checkFaceResultAndGetEnc）
 * - 若本地缺失 clientId 或服务端返回 CFR002，自动按需补调 1 次 syncUserIdentitySso 刷新 clientId 后重试
 */
export async function checkFaceResultAndGetEnc(params: {
  cookies: BasicCookie & { fid?: string };
  activeId: string;
  objectId: string;
  courseId?: string;
  classId?: string;
}): Promise<{ faceEnc: string; faceCode?: string } | null> {
  const accountKey = resolveAccountKey(params.cookies);
  const referer = buildOriginPreSignUrl({
    courseId: params.courseId,
    classId: params.classId,
    activeId: params.activeId,
    uid: params.cookies._uid || params.cookies.UID || '',
  });

  const requestFaceEnc = async (
    clientId: string
  ): Promise<{ ok: true; faceEnc: string; faceCode?: string } | { ok: false; cfr002?: boolean }> => {
    const profile = getOrCreateDeviceProfile(accountKey);
    const faceResult = buildFaceResultPayload(clientId, params.objectId);
    if (!faceResult) return { ok: false };

    const url = new URL(CHECK_FACE_RESULT.URL);
    url.searchParams.set('DB_STRATEGY', 'PRIMARY_KEY');
    url.searchParams.set('STRATEGY_PARA', 'activeId');
    url.searchParams.set('activeId', String(params.activeId));
    url.searchParams.set('faceResult', JSON.stringify(faceResult));

    const res = await request(url.toString(), {
      method: 'GET',
      headers: buildWebViewXhrHeaders(profile, {
        Cookie: cookieSerialize(params.cookies),
        Referer: referer,
      }),
      userKey: accountKey,
    });

    let json: any;
    try {
      json = JSON.parse(res.data);
    } catch {
      return { ok: false };
    }
    if (String(json?.code || '') === 'CFR002') {
      return { ok: false, cfr002: true };
    }
    if (Number(json?.status) === 1 && json?.enc) {
      return {
        ok: true,
        faceEnc: String(json.enc),
        faceCode: json?.code ? String(json.code) : undefined,
      };
    }
    return { ok: false };
  };

  let ssoSyncedOnce = false;
  const ensureSsoSyncOnce = async (): Promise<string | undefined> => {
    if (ssoSyncedOnce) return getOrCreateDeviceProfile(accountKey).clientId;
    ssoSyncedOnce = true;
    try {
      const sso = await syncUserIdentitySso(params.cookies, accountKey);
      return sso?.clientId || getOrCreateDeviceProfile(accountKey).clientId;
    } catch {
      return getOrCreateDeviceProfile(accountKey).clientId;
    }
  };

  let clientId = getOrCreateDeviceProfile(accountKey).clientId;
  if (!clientId) {
    clientId = await ensureSsoSyncOnce();
  }
  if (!clientId) return null;

  let exchange = await requestFaceEnc(clientId);
  if (!exchange.ok && exchange.cfr002 && !ssoSyncedOnce) {
    const refreshedClientId = await ensureSsoSyncOnce();
    if (refreshedClientId) {
      exchange = await requestFaceEnc(refreshedClientId);
    }
  }

  if (exchange.ok) {
    return {
      faceEnc: exchange.faceEnc,
      faceCode: exchange.faceCode,
    };
  }
  if (exchange.cfr002) {
    throw new Error('[face]人脸签到环境校验失败（CFR002），请刷新登录凭证或同步 clientId');
  }
  return null;
}

/**
 * 统一 POST 签到提交器（对齐 ChaoxingSigner.kt + ChaoxingSignHandler.kt）：
 * - 全量改为 POST application/x-www-form-urlencoded + Referer / Origin / X-Requested-With / deviceCode
 * - 自动注入人脸校验字段（currentFaceId / ifCFP=0 / faceEnc / faceCode / faceFailConfirmed=0）
 * - 自动处理同设备重复签到换 deviceCode 重试
 * - 自动处理 validate / validate_<enc2> 纯协议滑块过码重试
 * - 自动处理「签到环境异常，请重新进入签到页」人脸底图变异重传 + 换新 faceEnc 重试
 * - 自动处理 faceFail_<code?> 强确认（faceFailConfirmed=1）重试
 */
export async function executeSignSubmit(
  options: SignSubmitOptions
): Promise<SignSubmitResult> {
  // eslint-disable-next-line turbo/no-undeclared-env-vars
  const envCaptchaEnabled = process.env.CHAOXING_AUTO_CAPTCHA !== '0';
  const {
    cookies,
    activeId,
    courseId,
    classId,
    formFields,
    faceContext,
    enableCaptchaAutoSolve = envCaptchaEnabled,
    enableDeviceResetRetry = true,
    customUrl,
  } = options;

  const accountKey = resolveAccountKey(cookies);
  const profile = getOrCreateDeviceProfile(accountKey);
  const referer = buildOriginPreSignUrl({
    courseId,
    classId,
    activeId,
    uid: cookies._uid || cookies.UID || '',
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

  // 若启用人脸签到上下文，先换取 faceEnc / faceCode 并注入表单
  if (faceContext?.objectId && !currentFields.faceEnc) {
    try {
      const faceCheck = await checkFaceResultAndGetEnc({
        cookies,
        activeId,
        objectId: faceContext.objectId,
        courseId,
        classId,
      });
      if (!faceCheck) {
        return {
          ok: false,
          raw: '[face]未获取到有效人脸凭据（可能缺少 clientId，请先同步账号或重新手动登录）',
          status: 'face_failed',
        };
      }
      currentFields.currentFaceId = faceContext.objectId;
      currentFields.ifCFP = '0';
      if (courseId && !currentFields.courseId) {
        currentFields.courseId = String(courseId);
      }
      currentFields.faceEnc = faceCheck.faceEnc;
      if (faceCheck.faceCode) {
        currentFields.faceCode = faceCheck.faceCode;
      }
      currentFields.faceFailConfirmed = '0';
    } catch (err: any) {
      return {
        ok: false,
        raw: err?.message || '[face]人脸校验凭据换取异常',
        status: 'face_failed',
      };
    }
  }

  let deviceCodeReset = false;
  let captchaSolved = false;
  let captchaRetries = 0;
  let faceMutatedRetried = false;
  let faceFailRetried = false;

  const sendPost = async (
    fields: Record<string, string>
  ): Promise<{ raw: string; statusCode?: number }> => {
    const body = buildFormBody(fields);
    const res = await request(
      targetUrl,
      {
        method: 'POST',
        headers: buildWebViewXhrHeaders(profile, {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Origin: `https://${SIGN_HOSTS.ORIGIN}`,
          Referer: referer,
          Cookie: cookieHeader,
        }),
        userKey: accountKey,
      },
      body
    );
    return {
      raw: String(res.data ?? '').trim(),
      statusCode: res.statusCode,
    };
  };

  for (let loop = 0; loop < 8; loop++) {
    const submittedValidate = Boolean(currentFields.validate && currentFields.validate.trim());
    const { raw, statusCode } = await sendPost(currentFields);

    if (statusCode === 403) {
      return {
        ok: false,
        raw: '[403]FORBIDDEN（服务端拒绝访问，可能风控或会话被拒）',
        status: 'session_expired',
        captchaSolved,
        deviceCodeReset,
        faceMutatedRetried,
        faceFailConfirmedRetried: faceFailRetried,
      };
    }

    if (isHtmlPage(raw)) {
      return {
        ok: false,
        raw: '[异常]接口返回网页内容，可能登录态已失效',
        status: 'session_expired',
        captchaSolved,
        deviceCodeReset,
        faceMutatedRetried,
        faceFailConfirmedRetried: faceFailRetried,
      };
    }

    if (raw === 'success') {
      return {
        ok: true,
        raw,
        status: 'success',
        captchaSolved,
        deviceCodeReset,
        faceMutatedRetried,
        faceFailConfirmedRetried: faceFailRetried,
      };
    }

    if (raw === 'success2') {
      return {
        ok: false,
        raw: 'success2（迟到或签到已结束）',
        status: 'failed',
        captchaSolved,
        deviceCodeReset,
        faceMutatedRetried,
        faceFailConfirmedRetried: faceFailRetried,
      };
    }

    if (raw === 'fail-need-qrcode' || raw.includes('签到失败，请重新扫描')) {
      return {
        ok: false,
        raw,
        status: 'failed',
        captchaSolved,
        deviceCodeReset,
        faceMutatedRetried,
        faceFailConfirmedRetried: faceFailRetried,
      };
    }

    if (raw.includes('已签到') || raw.includes('签到过了')) {
      return {
        ok: true,
        raw,
        status: 'already_signed',
        captchaSolved,
        deviceCodeReset,
        faceMutatedRetried,
        faceFailConfirmedRetried: faceFailRetried,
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

    // 自愈 2：人脸复用风控（签到环境异常，请重新进入签到页）-> 对底图做轻度变异、优先 V2 重传云盘（失败回退旧接口）、重换 faceEnc 后重发
    if (
      raw === '签到环境异常，请重新进入签到页' &&
      faceContext?.objectId &&
      !faceMutatedRetried
    ) {
      faceMutatedRetried = true;
      console.log(`[自愈] 触发人脸底图复用风控，正在对底图执行轻度变异并重传换取新 faceEnc (activeId=${activeId})...`);
      try {
        const sourceBuf =
          faceContext.imageBuffer && faceContext.imageBuffer.length > 0
            ? faceContext.imageBuffer
            : await downloadFaceImageByObjectId(faceContext.objectId, accountKey);
        if (sourceBuf && sourceBuf.length > 0) {
          const mutatedBuf = mutateImageForAntiDuplication(sourceBuf);
          let newObjectId = '';
          try {
            const uploadedMeta = await uploadImageV2({
              ...cookies,
              buffer: mutatedBuf,
              antiDuplicate: false,
            });
            newObjectId = String(uploadedMeta?.objectId || '').trim();
          } catch {
            const tokenJson = JSON.parse(await getPanToken(cookies));
            const uploadToken = tokenJson?._token;
            if (uploadToken) {
              const uploadRaw = await uploadPhoto({
                ...cookies,
                token: uploadToken,
                buffer: mutatedBuf,
              });
              newObjectId = String(JSON.parse(uploadRaw)?.objectId || '').trim();
            }
          }
          if (newObjectId) {
            const newFaceCheck = await checkFaceResultAndGetEnc({
              cookies,
              activeId,
              objectId: newObjectId,
              courseId,
              classId,
            });
            if (newFaceCheck) {
              currentFields.currentFaceId = newObjectId;
              currentFields.faceEnc = newFaceCheck.faceEnc;
              if (newFaceCheck.faceCode) {
                currentFields.faceCode = newFaceCheck.faceCode;
              } else {
                delete currentFields.faceCode;
              }
              currentFields.faceFailConfirmed = '0';
              delete currentFields.faceFailCode;
              console.log(`[自愈] 变异人脸图已上传 (newObjectId=${maskSecret(newObjectId)})，正在重发签到...`);
              continue;
            }
          }
        }
      } catch (err: any) {
        console.log(`[自愈] 人脸变异重传失败: ${err?.message || err}`);
      }
    }

    // 自愈 3：触发滑块验证码 validate 或 validate_<enc2>（防带非空 validate 死循环）
    if (raw === 'validate' || raw.startsWith('validate_')) {
      if (!enableCaptchaAutoSolve || captchaRetries >= 2) {
        return {
          ok: false,
          raw: submittedValidate
            ? 'validate（已携带滑块凭据仍被服务端拒绝，请手动补签）'
            : 'validate（自动滑块校验未通过，请手动补签）',
          status: 'captcha_failed',
          captchaSolved,
          deviceCodeReset,
          faceMutatedRetried,
          faceFailConfirmedRetried: faceFailRetried,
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
          faceMutatedRetried,
          faceFailConfirmedRetried: faceFailRetried,
        };
      }
      currentFields.validate = validateToken;
      captchaSolved = true;
      continue;
    }

    // 自愈 4：人脸校验 faceFail_<failCode> 强确认重试
    if (raw.startsWith('faceFail_') && currentFields.currentFaceId && !faceFailRetried) {
      const failCode = raw.slice('faceFail_'.length).trim();
      if (failCode) {
        currentFields.faceFailCode = failCode;
        currentFields.faceFailConfirmed = '1';
        faceFailRetried = true;
        console.log(`[自愈] 触发人脸强确认重试 (faceFailCode=${failCode})...`);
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
        faceMutatedRetried,
        faceFailConfirmedRetried: faceFailRetried,
        errorLocationDistance: Number.isFinite(dist) ? dist : null,
      };
    }

    return {
      ok: false,
      raw,
      status: raw.startsWith('[face]') || raw.startsWith('checkFace_') || raw.startsWith('faceFail_') ? 'face_failed' : 'failed',
      captchaSolved,
      deviceCodeReset,
      faceMutatedRetried,
      faceFailConfirmedRetried: faceFailRetried,
    };
  }

  return {
    ok: false,
    raw: '超过最大自愈重试次数',
    status: 'failed',
    captchaSolved,
    deviceCodeReset,
    faceMutatedRetried,
    faceFailConfirmedRetried: faceFailRetried,
  };
}
