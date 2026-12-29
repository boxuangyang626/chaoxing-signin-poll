import { blue, green, red, yellow } from 'kolorist';
import prompts from 'prompts';
import { PromptsOptions, addressPrompts } from './configs/prompts';
import {
  checkQRCodeExpired,
  checkSignCode,
  getCourseActivities,
  getGestureSignCode,
  getPPTActiveInfo,
  getSignType,
  preSign,
  PreSignStatus,
} from './functions/activity';
import { GeneralSign, GestureSign } from './functions/general';
import { ActivityCenterLocation, LocationSign, validateLocationCoords } from './functions/location';
import {
  PhotoSign,
  resolveFaceImageForSign,
  resolvePhotoForSign,
  UploadedImageMeta,
  uploadImageV2,
  uploadPhoto,
} from './functions/photo';
import { ParsedChaoxingQRCode, QRCodeSign } from './functions/qrcode';
import {
  getAccountInfo,
  getCourses,
  getLocalUsers,
  getPanToken,
  syncUserIdentitySso,
  userLogin,
} from './functions/user';
import { getOrCreateDeviceProfile, resolveAccountKey } from './utils/chaoxingProtocol';
import { FaceSignContext } from './utils/faceHelper';
import { getJsonObject, getStoredUser, storeUser } from './utils/file';
import { delay } from './utils/helper';
import { HelperSignResult, HelperTaskKind, SignHelperServer } from './utils/helperServer';
import { MailAlertLevel, sendEmail } from './utils/mailer';
import { maskPhone, maskSecret, maskUrlToken } from './utils/redact';
import { clearAccountCookieJar } from './utils/request';
import {
  buildEmailSubject,
  classifySignOutcome,
  diagnoseSignFailure,
  formatLocationActivityInfo,
  isSignSuccessResult,
} from './utils/signFeedback';
import { SignedStoreManager } from './utils/signedStore';

const POLL_INTERVAL_SECONDS = 25;
const COURSE_INTERVAL_MS = 400;
const COURSE_REFRESH_INTERVAL_MS = 30 * 60 * 1000;
const MAX_SIGN_RETRY = 3;
const AUTO_FACE_SIGN_ENABLED = process.env.CHAOXING_AUTO_FACE_SIGN !== '0';

interface PollConfig {
  monitor: MonitorConfig;
  mailing: MailConfig;
  cqserver?: cqServerConfig;
}

const pollPromptsQuestions: Array<prompts.PromptObject> = [
  {
    type: 'number',
    name: 'delay',
    message: '签到延时（单位：秒）',
    initial: 0,
  },
  {
    type: 'confirm',
    name: 'mail',
    message: '是否启用邮件通知?',
    initial: false,
  },
  {
    type: (prev) => (prev ? 'text' : null),
    name: 'host',
    message: 'SMTP服务器',
    initial: 'smtp.qq.com',
  },
  {
    type: (prev) => (prev ? 'confirm' : null),
    name: 'ssl',
    message: '是否启用SSL',
    initial: true,
  },
  {
    type: (prev) => (prev ? 'number' : null),
    name: 'port',
    message: '端口号',
    initial: 465,
  },
  {
    type: (prev) => (prev ? 'text' : null),
    name: 'user',
    message: '邮件账号',
    initial: 'xxxxxxxxx@qq.com',
  },
  {
    type: (prev) => (prev ? 'password' : null),
    name: 'pass',
    message: '授权码(密码)',
  },
  {
    type: (prev) => (prev ? 'text' : null),
    name: 'to',
    message: '接收邮箱',
  },
];

let isRunning = true;

function formatTime(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deduplicateCourses(courses: CourseType[]): CourseType[] {
  const seen = new Set<string>();
  const result: CourseType[] = [];
  for (const course of courses) {
    const key = `${course.courseId}_${course.classId}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(course);
    }
  }
  return result;
}

function isAuthErrorText(text: string | null | undefined): boolean {
  const raw = String(text || '');
  return raw.includes('登录态已失效') || /\bFORBIDDEN\b/i.test(raw) || raw.includes('[403]');
}

function notifyEmail(
  mailing: MailConfig | undefined,
  payload: {
    aid: string;
    uid: string;
    realname: string;
    status: string | null;
    subject?: string;
    level?: MailAlertLevel;
    hint?: string;
    actionUrl?: string;
    actionLabel?: string;
    actionHint?: string;
  }
) {
  if (!mailing?.enabled) return;
  try {
    sendEmail({
      ...payload,
      mailing,
    }).then((ok) => {
      if (ok) {
        console.log(blue(`[${formatTime()}] [邮件] 已发送提醒至 ${mailing.to}（${payload.subject || '服务器签到反馈'}）`));
      } else {
        console.error(red(`[${formatTime()}] [邮件发送失败] 目标=${mailing.to}（${payload.subject || '服务器签到反馈'}）`));
      }
    });
  } catch (err: any) {
    console.error(red(`[${formatTime()}] [邮件异常]`), err?.message || err);
  }
}

function getDefaultLocationForQr(config: PollConfig): { lon: string; lat: string; address: string } {
  const firstPreset = config.monitor?.presetAddress?.[0];
  if (firstPreset?.lon && firstPreset?.lat) {
    return {
      lon: String(firstPreset.lon),
      lat: String(firstPreset.lat),
      address: String(firstPreset.address || ''),
    };
  }
  if (config.monitor?.lon !== undefined && config.monitor?.lat !== undefined) {
    return {
      lon: String(config.monitor.lon),
      lat: String(config.monitor.lat),
      address: String(config.monitor.address || ''),
    };
  }
  return { lon: '-1', lat: '-1', address: '' };
}

async function resolveOptionalFaceContext(
  needFace: boolean,
  params: UserCookieType
): Promise<FaceSignContext | null> {
  if (!needFace) return null;
  if (!AUTO_FACE_SIGN_ENABLED) return null;
  try {
    const faceContext = await resolveFaceImageForSign(params);
    if (faceContext) {
      console.log(
        blue(
          `[${formatTime()}] [人脸] 已加载人脸底照 (objectId=${maskSecret(faceContext.objectId)}, source=${faceContext.source})`
        )
      );
      return faceContext;
    }
    console.log(yellow(`[${formatTime()}] [人脸] 未能获取官方或本地人脸底照，将继续尝试常规提交`));
  } catch (err: any) {
    console.log(yellow(`[${formatTime()}] [人脸] 获取人脸底照异常: ${err?.message || err}`));
  }
  return null;
}

interface RemoteHelperDispatchContext {
  kind: HelperTaskKind;
  activity: Activity;
  activeId: string;
  title: string;
  signType: string;
  realname: string;
  params: UserCookieType;
  config: PollConfig;
  signedManager: SignedStoreManager;
  helperServer: SignHelperServer;
  onAuthFailure: (reason: string) => void;
  codeLength?: number;
  initialSubject: string;
  actionLabel: string;
  publicActionHint: string;
  fallbackMsgWithTask: string;
  fallbackMsgWithoutTask: string;
  successTag: string;
  successEmailDesc: string;
  expiredReason: string;
  exhaustedReason: string;
  expireHint: string;
  logLevel?: 'red' | 'yellow';
  executeCallback: (
    payload: { enc?: string; parsed?: ParsedChaoxingQRCode; signCode?: string; gestureCode?: string; buffer?: Buffer },
    runPreSign: (targetActiveId?: string) => Promise<PreSignStatus>
  ) => Promise<{ result: string; targetActiveId?: string; skippedPreSignSuccess?: boolean } | { earlyFailure: string }>;
}

async function dispatchRemoteHelperTask(ctx: RemoteHelperDispatchContext): Promise<void> {
  const {
    kind,
    activity,
    activeId,
    title,
    signType,
    realname,
    params,
    config,
    signedManager,
    helperServer,
    onAuthFailure,
    codeLength,
    initialSubject,
    actionLabel,
    publicActionHint,
    fallbackMsgWithTask,
    fallbackMsgWithoutTask,
    successTag,
    successEmailDesc,
    expiredReason,
    exhaustedReason,
    expireHint,
    logLevel = 'yellow',
    executeCallback,
  } = ctx;

  if (helperServer.isStarted() && !helperServer.getPublicEndpoint().isPublic) {
    await helperServer.startCpolarTunnel(15000);
  }

  const runUnifiedCallback = async (payload: {
    enc?: string;
    parsed?: ParsedChaoxingQRCode;
    signCode?: string;
    gestureCode?: string;
    buffer?: Buffer;
  }): Promise<HelperSignResult> => {
    let preSignShortCircuit: HelperSignResult | null = null;

    const runPreSign = async (targetActiveId = activeId): Promise<PreSignStatus> => {
      const status = await preSign({
        activeId: targetActiveId,
        courseId: activity.courseId,
        classId: activity.classId,
        ...params,
      });
      if (status === 'ALREADY_SIGNED') {
        const msg = '[预签]您已签到过了';
        signedManager.markSigned(activeId, { status: 'success', result: msg });
        notifyEmail(config.mailing, {
          aid: targetActiveId,
          uid: params._uid,
          realname,
          level: 'success',
          subject: `【代签成功】${signType}`,
          status: `${title} (${signType}) - 预签确认已完成：${msg}`,
        });
        preSignShortCircuit = { ok: true, message: msg };
      } else if (status === 'EXPIRED') {
        preSignShortCircuit = { ok: false, message: '[预签]签到已截止' };
      } else if (status === 'FORBIDDEN') {
        onAuthFailure(`代签预签返回 403 FORBIDDEN (activeId=${targetActiveId})`);
        preSignShortCircuit = {
          ok: false,
          message: '[403]FORBIDDEN（服务端拒绝访问，请检查登录凭证或稍后手动补签）',
        };
      } else if (status === 'NO_PERMISSION') {
        onAuthFailure(`代签预签无权访问或登录态已失效 (activeId=${targetActiveId})`);
        preSignShortCircuit = {
          ok: false,
          message: '[预签]无权访问该活动或登录态已失效',
        };
      }
      return status;
    };

    const outcome = await executeCallback(payload, runPreSign);
    if (preSignShortCircuit) {
      return preSignShortCircuit;
    }
    if ('earlyFailure' in outcome) {
      return { ok: false, message: outcome.earlyFailure };
    }

    const finalTargetAid = outcome.targetActiveId || activeId;
    const resText = outcome.result;
    if (isAuthErrorText(resText)) {
      onAuthFailure(`代签提交返回异常 (${resText})`);
    }
    const ok = isSignSuccessResult(resText);
    console.log(
      ok
        ? green(`[${formatTime()}] [${successTag}成功] activeId=${finalTargetAid} | ${resText}`)
        : yellow(`[${formatTime()}] [${successTag}未成功] activeId=${finalTargetAid} | ${resText}`)
    );
    if (ok) {
      signedManager.markSigned(activeId, { status: 'success', result: resText });
      notifyEmail(config.mailing, {
        aid: finalTargetAid,
        uid: params._uid,
        realname,
        level: 'success',
        subject: `【代签成功】${signType}`,
        status: `${title} (${signType}) - ${successEmailDesc}：${resText}`,
      });
    }
    return { ok, message: resText };
  };

  const taskInfo = helperServer.isStarted()
    ? helperServer.createTask({
      kind,
      activeId,
      title,
      signType,
      codeLength,
      onSignQR:
        kind === 'qr'
          ? (enc: string, parsed?: ParsedChaoxingQRCode) => runUnifiedCallback({ enc, parsed })
          : undefined,
      onSignPassword:
        kind === 'password'
          ? (signCode: string) => runUnifiedCallback({ signCode })
          : undefined,
      onSignGesture:
        kind === 'gesture'
          ? (gestureCode: string) => runUnifiedCallback({ gestureCode })
          : undefined,
      onSignPhoto:
        kind === 'photo'
          ? (buffer: Buffer) => runUnifiedCallback({ buffer })
          : undefined,
      onExpireOrExhaust: (reason) => {
        const reasonText = reason === 'expired' ? expiredReason : exhaustedReason;
        signedManager.markSigned(activeId, { status: 'failed', result: `[${signType}]${reasonText}` });
        console.log(red(`[${formatTime()}] [代签未完成告警] activeId=${activeId} | ${reasonText}`));
        notifyEmail(config.mailing, {
          aid: activeId,
          uid: params._uid,
          realname,
          level: 'error',
          subject: `【代签失败/超时】${signType}`,
          hint: `${reasonText}，${expireHint}`,
          status: `${title} (${signType}) - ${reasonText}`,
        });
      },
    })
    : null;

  const msg = taskInfo ? fallbackMsgWithTask : fallbackMsgWithoutTask;
  console.log((logLevel === 'red' ? red : yellow)(`[${formatTime()}] ${msg}`));
  if (taskInfo) {
    console.log(
      blue(`[${formatTime()}] 代签入口: ${maskUrlToken(taskInfo.url)} (完整链接已随提醒邮件发送)`)
    );
  }

  signedManager.markSigned(activeId, { status: taskInfo ? 'fallback' : 'failed', result: msg });
  notifyEmail(config.mailing, {
    aid: activeId,
    uid: params._uid,
    realname,
    level: taskInfo ? 'warn' : 'error',
    subject: initialSubject,
    status: `${title} (${signType}) - ${msg}`,
    actionUrl: taskInfo?.url,
    actionLabel: taskInfo ? actionLabel : undefined,
    actionHint: taskInfo
      ? taskInfo.isPublic
        ? publicActionHint
        : '注意：当前未检测到公网穿透（cpolar），此地址仅同 Wi-Fi 可访问。'
      : undefined,
  });
}

async function uploadPhotoBufferWithFallback(
  params: UserCookieType,
  buffer: Buffer
): Promise<{ objectId: string; uploadedImage?: UploadedImageMeta } | null> {
  try {
    const uploadedImage = await uploadImageV2({
      ...params,
      buffer,
    });
    if (uploadedImage?.objectId) {
      return { objectId: uploadedImage.objectId, uploadedImage };
    }
  } catch {
    // V2 失败平滑回退旧版 getPanToken + uploadPhoto
  }

  try {
    const tokenJson = JSON.parse(await getPanToken(params));
    const token = String(tokenJson?._token || '').trim();
    if (!token) return null;
    const uploadRaw = await uploadPhoto({ ...params, token, buffer });
    const uploadRes = JSON.parse(uploadRaw);
    const objectId = String(uploadRes?.objectId || '').trim();
    return objectId ? { objectId } : null;
  } catch {
    return null;
  }
}

async function configure(phone: string): Promise<PollConfig> {
  const stored = getStoredUser(phone);
  let useLocal = false;

  console.log(blue('定时轮询自动签到支持 [普通/手势/拍照/签到码/位置/二维码远程代签]'));
  if (stored?.monitor) {
    useLocal = (
      await prompts(
        {
          type: 'confirm',
          name: 'local',
          message: '是否用本地缓存的签到信息?',
          initial: true,
        },
        PromptsOptions
      )
    ).local;
  }

  if (!useLocal) {
    const presetAddress = await addressPrompts();
    const response = await prompts(pollPromptsQuestions, PromptsOptions);

    const monitor: MonitorConfig = {
      delay: Number(response.delay) || 0,
      presetAddress,
    };
    const mailing: MailConfig = {
      enabled: Boolean(response.mail),
      host: response.host || '',
      ssl: Boolean(response.ssl),
      port: Number(response.port) || 465,
      user: response.user || '',
      pass: response.pass || '',
      to: response.to || '',
    };
    const cqserver: cqServerConfig = stored?.cqserver || {
      cq_enabled: false,
      ws_url: '',
      target_type: '',
      target_id: 0,
    };

    const updatedUser: User = {
      ...(stored || {}),
      phone,
      monitor,
      mailing,
      cqserver,
    };
    storeUser(phone, updatedUser);

    return JSON.parse(JSON.stringify({ monitor, mailing, cqserver }));
  }

  const monitor: MonitorConfig = stored?.monitor || { delay: 0, presetAddress: [] };
  const mailing: MailConfig = stored?.mailing || {
    enabled: false,
    host: '',
    ssl: true,
    port: 465,
    user: '',
    pass: '',
    to: '',
  };

  return JSON.parse(
    JSON.stringify({
      monitor,
      mailing,
      cqserver: stored?.cqserver,
    })
  );
}

async function handleActivity(
  activity: Activity,
  realname: string,
  params: UserCookieType,
  config: PollConfig,
  signedManager: SignedStoreManager,
  failCounts: Map<string, number>,
  helperServer: SignHelperServer,
  onAuthFailure: (reason: string) => void
): Promise<void> {
  const activeId = String(activity.activeId);
  if (signedManager.isSigned(activeId)) return;

  try {
    // 1. 拉取活动详情，区分普通签到与拍照签到（ifphoto），并提取位置签到诊断信息
    let otherId = Number(activity.otherId);
    let ifphoto = 0;
    let pptInfo: any = null;
    try {
      pptInfo = await getPPTActiveInfo({ activeId, ...params });
      if (pptInfo) {
        if (pptInfo.otherId !== undefined && pptInfo.otherId !== null) {
          otherId = Number(pptInfo.otherId);
        }
        ifphoto = Number(pptInfo.ifphoto ?? 0);
      }
    } catch (err: any) {
      console.log(yellow(`[${formatTime()}] [提示] 获取活动详情失败，按列表字段继续: ${err?.message || err}`));
    }

    const signType = getSignType({ otherId, ifphoto });
    const title = activity.name || '签到活动';
    const needFace = Number(pptInfo?.openCheckFaceFlag) === 1;
    console.log(
      green(
        `[${formatTime()}] 检测到新签到：${title} | activeId=${activeId} | 类型=${signType}${needFace ? ' [含人脸校验]' : ''}`
      )
    );
    if (otherId === 4) {
      const locInfo = formatLocationActivityInfo(pptInfo);
      if (locInfo) {
        console.log(blue(`[${formatTime()}] [位置活动详情] ${locInfo}`));
      }
    }

    const activityCenter: ActivityCenterLocation | null =
      pptInfo && (pptInfo.locationLatitude || pptInfo.locationLongitude)
        ? {
          lat: pptInfo.locationLatitude,
          lon: pptInfo.locationLongitude,
          address: pptInfo.locationText || '',
          ifopenAddress: pptInfo.ifopenAddress,
        }
        : null;
    const hasValidCenter =
      activityCenter !== null &&
      validateLocationCoords({
        lon: String(activityCenter.lon ?? ''),
        lat: String(activityCenter.lat ?? ''),
      }) === null;

    const preferredLoc =
      hasValidCenter && activityCenter
        ? {
          lon: String(activityCenter.lon),
          lat: String(activityCenter.lat),
          address: String(activityCenter.address || '') || getDefaultLocationForQr(config).address || '签到位置',
        }
        : getDefaultLocationForQr(config);
    const optionalLocation = Number(pptInfo?.ifopenAddress) === 1 ? preferredLoc : null;

    // 2. 二维码签到（otherId === 2）：统一远程代签编排
    if (otherId === 2) {
      await dispatchRemoteHelperTask({
        kind: 'qr',
        activity,
        activeId,
        title,
        signType,
        realname,
        params,
        config,
        signedManager,
        helperServer,
        onAuthFailure,
        initialSubject: `【需同学扫码】${signType}`,
        actionLabel: '打开扫码代签页',
        publicActionHint: '若微信内点开被拦截，请让同学点右上角 ··· 选择「在浏览器打开」即可扫码。',
        fallbackMsgWithTask: '[二维码]已生成一次性同学扫码代签链接（15分钟有效），请尽快转发给教室同学',
        fallbackMsgWithoutTask: '[二维码]轮询模式无法自动扫码，请尽快手动签到',
        successTag: '同学扫码代签',
        successEmailDesc: '同学已扫码完成',
        expiredReason: '15分钟有效期内未完成扫码代签',
        exhaustedReason: '代签尝试次数已达上限仍未成功',
        expireHint: '请立即打开手机学习通确认并手动补签！',
        logLevel: 'red',
        executeCallback: async ({ enc = '', parsed }, runPreSign) => {
          const targetActiveId = parsed?.aid || activeId;
          if (parsed?.code && !parsed.isStaticQRCode) {
            const expired = await checkQRCodeExpired({
              activeId: targetActiveId,
              code: parsed.code,
              ...params,
            });
            if (expired === true) {
              return {
                earlyFailure: '[二维码]当前动态二维码已过期，请对准大屏刷新后的新二维码重试',
              };
            }
          }

          const preStatus = await runPreSign(targetActiveId);
          if (preStatus !== 'READY') {
            return { result: '' };
          }

          const faceContext = await resolveOptionalFaceContext(needFace, params);
          const qrRes = await QRCodeSign({
            ...params,
            activeId: targetActiveId,
            courseId: activity.courseId,
            classId: activity.classId,
            enc: enc || undefined,
            lat: preferredLoc.lat,
            lon: preferredLoc.lon,
            address: preferredLoc.address,
            name: realname,
            altitude: '100',
            faceContext,
          });
          return { result: qrRes, targetActiveId };
        },
      });
      return;
    }

    // 2.5 签到码签到（otherId === 5）：统一远程代签编排
    if (otherId === 5) {
      const codeLength = Number(pptInfo?.numberCount) > 0 ? Number(pptInfo.numberCount) : undefined;
      await dispatchRemoteHelperTask({
        kind: 'password',
        activity,
        activeId,
        title,
        signType,
        realname,
        params,
        config,
        signedManager,
        helperServer,
        onAuthFailure,
        codeLength,
        initialSubject: `【需填签到码】${signType}`,
        actionLabel: '打开签到码代填页',
        publicActionHint: `输入老师公布的${codeLength ? ` ${codeLength} 位` : ''}签到码即可自动校验并提交签到。`,
        fallbackMsgWithTask: `[签到码]已生成一次性签到码代填链接${codeLength ? `（${codeLength}位）` : ''}，请尽快打开填入或转发给同学`,
        fallbackMsgWithoutTask: '[签到码]轮询模式无法自动获取签到码，请尽快打开学习通手动输入',
        successTag: '签到码代填',
        successEmailDesc: '签到码已完成提交',
        expiredReason: '15分钟有效期内未完成签到码代填',
        exhaustedReason: '签到码错误次数已达上限',
        expireHint: '请立即打开手机学习通手动输入签到码！',
        executeCallback: async ({ signCode = '' }, runPreSign) => {
          const codeValid = await checkSignCode({
            activeId,
            signCode,
            ...params,
          });
          if (!codeValid) {
            return {
              earlyFailure: '[签到码]签到码校验不正确，请核对老师公布的数字后重新输入',
            };
          }

          const preStatus = await runPreSign(activeId);
          if (preStatus !== 'READY') {
            return { result: '' };
          }

          const faceContext = await resolveOptionalFaceContext(needFace, params);
          const pwdRes = await GeneralSign({
            ...params,
            name: realname,
            activeId,
            courseId: activity.courseId,
            classId: activity.classId,
            signCode,
            location: optionalLocation,
            faceContext,
          });
          return { result: pwdRes };
        },
      });
      return;
    }

    // 2.6 手势签到（otherId === 3）：先静默尝试提取旧手势码，提不到自动转 9 宫格远程代填闭环
    let prefetchedGestureCode: string | null = null;
    if (otherId === 3) {
      try {
        prefetchedGestureCode = await getGestureSignCode({ activeId, ...params });
      } catch {
        prefetchedGestureCode = null;
      }

      if (!prefetchedGestureCode) {
        await dispatchRemoteHelperTask({
          kind: 'gesture',
          activity,
          activeId,
          title,
          signType,
          realname,
          params,
          config,
          signedManager,
          helperServer,
          onAuthFailure,
          initialSubject: `【需画手势】${signType}`,
          actionLabel: '打开九宫格画手势',
          publicActionHint: '打开页面在九宫格上滑动连接手势（或直接输入 1-9 数字序列），校验通过后立即完成签到。',
          fallbackMsgWithTask: '[手势]未能自动提取手势码，已生成一次性九宫格手势代填链接（15分钟有效）',
          fallbackMsgWithoutTask: '[手势]未能自动提取手势码且代签服务未启动，请尽快打开学习通手动绘制手势',
          successTag: '手势代填',
          successEmailDesc: '九宫格手势已完成提交',
          expiredReason: '15分钟有效期内未完成手势代填',
          exhaustedReason: '手势错误次数已达上限',
          expireHint: '请立即打开手机学习通手动绘制手势补签！',
          executeCallback: async ({ gestureCode = '' }, runPreSign) => {
            const codeValid = await checkSignCode({
              activeId,
              signCode: gestureCode,
              ...params,
            });
            if (!codeValid) {
              return {
                earlyFailure: '[手势]手势图案校验不正确，请核对老师公布的手势顺序后重绘',
              };
            }

            const preStatus = await runPreSign(activeId);
            if (preStatus !== 'READY') {
              return { result: '' };
            }

            const faceContext = await resolveOptionalFaceContext(needFace, params);
            const gestureRes = await GestureSign({
              ...params,
              name: realname,
              activeId,
              courseId: activity.courseId,
              classId: activity.classId,
              signCode: gestureCode,
              location: optionalLocation,
              faceContext,
            });
            return { result: gestureRes };
          },
        });
        return;
      }
      console.log(blue(`[${formatTime()}] [手势] 已自动提取到手势码 (${prefetchedGestureCode})，准备直接提交`));
    }

    // 3. 执行配置的签到延时
    const delaySeconds = Number(config.monitor?.delay) || 0;
    if (delaySeconds > 0) {
      console.log(blue(`[${formatTime()}] 等待 ${delaySeconds} 秒后执行${signType}...`));
      await delay(delaySeconds);
    }

    // 4. 预签到（新版 POST /newsign/preSign + 状态识别）
    const preSignStatus = await preSign({
      activeId,
      courseId: activity.courseId,
      classId: activity.classId,
      ...params,
    });

    // 5. 根据预签状态与签到类型自动签到
    let result: string | null = null;
    if (preSignStatus === 'ALREADY_SIGNED') {
      result = '[预签]您已签到过了';
      console.log(green(`[${formatTime()}] 预签检测到该活动已签到，无需重复提交`));
    } else if (preSignStatus === 'EXPIRED') {
      result = '[预签]签到已截止';
      console.log(red(`[${formatTime()}] 预签检测到签到已截止`));
    } else if (preSignStatus === 'FORBIDDEN') {
      result = '[403]FORBIDDEN（预签被服务端拒绝，可能触发风控或登录态已失效）';
      console.log(red(`[${formatTime()}] ${result}`));
      onAuthFailure(`preSign 返回 403 FORBIDDEN (activeId=${activeId})`);
    } else if (preSignStatus === 'NO_PERMISSION') {
      result = '[预签]无权访问该活动或登录态已失效，已跳过提交';
      console.log(red(`[${formatTime()}] ${result}`));
      onAuthFailure(`preSign 返回 NO_PERMISSION (activeId=${activeId})`);
    } else if (needFace && !AUTO_FACE_SIGN_ENABLED) {
      result = '[face]活动开启人脸校验且已禁用自动人脸提交，请立即手动完成人脸签到';
      console.log(yellow(`[${formatTime()}] ${result}`));
    } else {
      const faceContext = await resolveOptionalFaceContext(needFace, params);

      switch (otherId) {
        case 4: {
          // 位置签到：若活动下发了合法中心坐标自动排首位优先尝试，本地预设点紧随兜底
          const presetAddress = config.monitor?.presetAddress;
          if (Array.isArray(presetAddress) && presetAddress.length > 0) {
            result = await LocationSign({
              name: realname,
              presetAddress,
              activeId,
              courseId: activity.courseId,
              classId: activity.classId,
              activityCenter,
              faceContext,
              ...params,
            });
          } else if (config.monitor?.lon !== undefined && config.monitor?.lat !== undefined) {
            result = await LocationSign({
              name: realname,
              lon: String(config.monitor.lon),
              lat: String(config.monitor.lat),
              address: String(config.monitor.address || ''),
              activeId,
              courseId: activity.courseId,
              classId: activity.classId,
              activityCenter,
              faceContext,
              ...params,
            });
          } else if (hasValidCenter) {
            result = await LocationSign({
              name: realname,
              presetAddress: [],
              activeId,
              courseId: activity.courseId,
              classId: activity.classId,
              activityCenter,
              faceContext,
              ...params,
            });
          } else {
            result = '[位置]未配置位置参数预设，无法完成位置签到';
            console.log(red(`[${formatTime()}] ${result}`));
          }
          break;
        }
        case 3: {
          result = await GestureSign({
            name: realname,
            activeId,
            courseId: activity.courseId,
            classId: activity.classId,
            signCode: prefetchedGestureCode || undefined,
            location: optionalLocation,
            faceContext,
            ...params,
          });
          break;
        }
        case 0: {
          if (ifphoto === 1) {
            // 拍照签到：三级兼容解析（本地 DATA_DIR/photo.jpg|png -> 云盘 0.jpg|0.png + V2 -> 缺图转同学拍照代签）
            const resolvedPhoto = await resolvePhotoForSign(params);
            if (!resolvedPhoto) {
              result = '[拍照]未找到本地 photo.jpg/png 或云盘根目录 0.jpg/0.png，将转同学拍照代签';
              console.log(yellow(`[${formatTime()}] ${result}`));
            } else {
              console.log(
                blue(
                  `[${formatTime()}] [拍照] 已加载签到图 (source=${resolvedPhoto.source}, objectId=${maskSecret(resolvedPhoto.objectId)})`
                )
              );
              result = await PhotoSign({
                name: realname,
                activeId,
                courseId: activity.courseId,
                classId: activity.classId,
                objectId: resolvedPhoto.objectId,
                uploadedImage: resolvedPhoto.uploadedImage,
                location: optionalLocation,
                faceContext,
                ...params,
              });
            }
          } else {
            // 普通签到
            result = await GeneralSign({
              name: realname,
              activeId,
              courseId: activity.courseId,
              classId: activity.classId,
              location: optionalLocation,
              faceContext,
              ...params,
            });
          }
          break;
        }
        default: {
          result = `[未知]暂不支持的签到类型(otherId=${otherId})`;
          console.log(yellow(`[${formatTime()}] ${result}`));
          break;
        }
      }
    }

    // 6. 结构化状态分流：可重试失败不锁 2h 去重，交由 MAX_SIGN_RETRY 在后续轮次重试
    const safeResult =
      typeof result === 'string' && (result.includes('<html') || result.includes('<!DOCTYPE'))
        ? '[异常]接口返回网页内容，可能登录态已失效'
        : result;
    if (isAuthErrorText(safeResult)) {
      onAuthFailure(`签到结果异常 (${safeResult})`);
    }
    const outcome = classifySignOutcome(safeResult);
    const isSucceeded = outcome === 'SUCCESS' || outcome === 'ALREADY_SIGNED';

    if (outcome === 'RETRYABLE_FAILURE') {
      const count = (failCounts.get(activeId) || 0) + 1;
      failCounts.set(activeId, count);
      if (count < MAX_SIGN_RETRY) {
        console.log(
          yellow(
            `[${formatTime()}] [可重试失败] activeId=${activeId} 第 ${count}/${MAX_SIGN_RETRY} 次失败 (${safeResult || '空响应'})，将在下轮自动重试`
          )
        );
        return;
      }
    }

    // 若拍照签到自动失败（例如缺图），统一走 dispatchRemoteHelperTask 转同学拍照代签
    if (otherId === 0 && ifphoto === 1 && !isSucceeded && helperServer.isStarted()) {
      failCounts.delete(activeId);
      await dispatchRemoteHelperTask({
        kind: 'photo',
        activity,
        activeId,
        title,
        signType,
        realname,
        params,
        config,
        signedManager,
        helperServer,
        onAuthFailure,
        initialSubject: `【需同学拍照】${signType}`,
        actionLabel: '打开拍照代签页',
        publicActionHint: '若微信内点开被拦截，请让同学点右上角 ··· 选择「在浏览器打开」。',
        fallbackMsgWithTask: `${safeResult || '[拍照]自动拍照未成功'}，已生成一次性拍照代签链接（15分钟有效）`,
        fallbackMsgWithoutTask: safeResult || '[拍照]自动拍照签到失败，请立即手动拍照补签',
        successTag: '同学拍照代签',
        successEmailDesc: '同学已拍照完成',
        expiredReason: '15分钟有效期内未完成拍照代签',
        exhaustedReason: '拍照代签尝试次数已达上限',
        expireHint: '请立即打开手机学习通手动拍照补签！',
        executeCallback: async ({ buffer }, runPreSign) => {
          if (!buffer || buffer.length === 0) {
            return { earlyFailure: '未收到有效照片数据，请重新拍摄并提交' };
          }
          const uploaded = await uploadPhotoBufferWithFallback(params, buffer);
          if (!uploaded?.objectId) {
            return { earlyFailure: '照片上传失败，请重新拍摄并提交' };
          }

          const preStatus = await runPreSign(activeId);
          if (preStatus !== 'READY') {
            return { result: '' };
          }

          const faceContext = await resolveOptionalFaceContext(needFace, params);
          const photoRes = await PhotoSign({
            name: realname,
            activeId,
            courseId: activity.courseId,
            classId: activity.classId,
            objectId: uploaded.objectId,
            uploadedImage: uploaded.uploadedImage,
            location: optionalLocation,
            faceContext,
            ...params,
          });
          return { result: photoRes };
        },
      });
      return;
    }

    const recordStatus = isSucceeded ? 'success' : 'failed';
    signedManager.markSigned(activeId, { status: recordStatus, result: safeResult });
    failCounts.delete(activeId);

    if (isSucceeded) {
      console.log(green(`[${formatTime()}] 签到成功：activeId=${activeId} | 结果=${safeResult}`));
    } else {
      const diagnosis = diagnoseSignFailure(signType, safeResult);
      console.log(red(`[${formatTime()}] ✖ 签到失败（请尽快去学习通手动补签！）：activeId=${activeId} | 结果=${safeResult}`));
      console.log(yellow(`[${formatTime()}] [失败诊断] ${diagnosis}`));
    }

    const emailSubject = buildEmailSubject(signType, safeResult);
    const emailLevel: MailAlertLevel = isSucceeded ? 'success' : 'error';
    const locationActivityHint = otherId === 4 ? formatLocationActivityInfo(pptInfo) : null;
    const emailHint = !isSucceeded
      ? `${diagnoseSignFailure(signType, safeResult)}${locationActivityHint ? `（活动要求：${locationActivityHint}）` : ''}`
      : undefined;

    notifyEmail(config.mailing, {
      aid: activeId,
      uid: params._uid,
      realname,
      level: emailLevel,
      hint: emailHint,
      subject: emailSubject,
      status: `${title} (${signType}) - ${safeResult}`,
    });
  } catch (err: any) {
    const count = (failCounts.get(activeId) || 0) + 1;
    failCounts.set(activeId, count);
    console.error(
      red(`[${formatTime()}] [签到异常] activeId=${activeId} 第 ${count} 次尝试失败:`),
      err?.message || err
    );
    if (count >= MAX_SIGN_RETRY) {
      const errMsg = `[异常]连续重试 ${MAX_SIGN_RETRY} 次仍失败: ${err?.message || err}`;
      signedManager.markSigned(activeId, { status: 'failed', result: errMsg });
      console.error(red(`[${formatTime()}] activeId=${activeId} 已达最大重试次数，后续轮询将跳过`));
      notifyEmail(config.mailing, {
        aid: activeId,
        uid: params._uid,
        realname,
        level: 'error',
        hint: '连续多次自动签到发生网络或接口异常，请立即打开手机学习通确认并手动补签！',
        subject: `【签到异常】${activity.name || '签到活动'}`,
        status: `${activity.name || '签到活动'} - ${errMsg}`,
      });
    }
  }
}

process.on('uncaughtException', (err) => {
  console.error(red(`[${formatTime()}] [未捕获异常]`), err?.message || err);
});

process.on('unhandledRejection', (reason: any) => {
  console.error(red(`[${formatTime()}] [未处理异常]`), reason?.message || reason);
});

const helperServer = new SignHelperServer();

const handleGracefulExit = (signal: string) => {
  isRunning = false;
  helperServer.stop();
  console.log(yellow(`\n[${formatTime()}] 收到退出信号 (${signal})，已停止定时轮询与代签服务。`));
  process.exit(0);
};

process.on('SIGINT', () => handleGracefulExit('SIGINT'));
process.on('SIGTERM', () => handleGracefulExit('SIGTERM'));
process.on('SIGBREAK', () => handleGracefulExit('SIGBREAK'));

(async function main() {
  let params: UserCookieType & { phone?: string };
  let config: PollConfig;
  let ssoInfo: { clientId?: string; fid?: string; name?: string; puid?: string } | null = null;

  // 1. 选择本地缓存账号或手动登录
  {
    const { userItem } = await prompts(
      {
        type: 'select',
        name: 'userItem',
        message: '选择用户',
        choices: getLocalUsers(),
        initial: 0,
      },
      PromptsOptions
    );

    if (userItem === -1) {
      const { phone } = await prompts({ type: 'text', name: 'phone', message: '手机号' }, PromptsOptions);
      const { password } = await prompts({ type: 'password', name: 'password', message: '密码' }, PromptsOptions);
      const loginResult = await userLogin(phone, password);
      if (typeof loginResult === 'string') {
        console.log(red('登录失败，程序退出'));
        process.exit(1);
      }
      // 保留该手机号已有的签到与邮箱配置，只刷新登录凭证
      const existing = getStoredUser(phone);
      storeUser(phone, { ...(existing || {}), phone, params: loginResult });
      params = { ...loginResult, phone };
    } else {
      const user = getJsonObject('configs/storage.json').users[userItem];
      params = { ...user.params, phone: user.phone };
    }

    // 启动静默同步 SSO 设备指纹，使旧缓存账号无需重新登录也能获取 clientId 与真实 fid（绝不修改 storage.json）
    const accountKey = resolveAccountKey(params, params.phone || 'default');
    try {
      ssoInfo = await syncUserIdentitySso(params, accountKey);
      if (ssoInfo?.fid && (!params.fid || params.fid === '-1')) {
        params.fid = ssoInfo.fid;
      }
      if (ssoInfo?.clientId) {
        console.log(blue('[设备档案] 已自动同步 clientId 与学校 fid（支持 7.0.7 反作弊与人脸签名）'));
      } else {
        const cachedClientId = getOrCreateDeviceProfile(accountKey).clientId;
        if (cachedClientId) {
          console.log(yellow('[设备档案] 本次 SSO 未下发新 clientId，将沿用本地缓存的历史 clientId'));
        } else {
          console.log(yellow('[设备档案] 未获取到 clientId，位置/拍照将按降级兼容模式提交（遇人脸签到时会自动补调 SSO）'));
        }
      }
    } catch (err: any) {
      const cachedClientId = getOrCreateDeviceProfile(accountKey).clientId;
      console.log(
        yellow(
          `[设备档案] 启动同步 SSO 失败 (${err?.message || err})，${
            cachedClientId
              ? '将沿用本地缓存的历史 clientId'
              : '暂无历史 clientId，将以降级模式运行并在人脸签到时自动重试同步'
          }`
        )
      );
    }

    config = await configure(params.phone as string);
  }

  // 2. 启动时初始化单一 SignedStoreManager 实例（仅保留近 2 小时记录）
  const signedManager = new SignedStoreManager({
    onWarn: (msg) => console.log(yellow(`[${formatTime()}] [警告] ${msg}`)),
    onError: (msg, err: any) => console.error(red(`[${formatTime()}] [警告] ${msg}:`), err?.message || err),
  });
  signedManager.load();

  // 3. 获取账号姓名（失败时用 ssoInfo.name 兜底）
  let realname = '';
  try {
    const fetchedName = await getAccountInfo(params);
    if (fetchedName && !fetchedName.includes('<') && fetchedName.length <= 50) {
      realname = fetchedName;
    }
  } catch (err: any) {
    console.log(yellow(`[${formatTime()}] [警告] 获取用户姓名失败，将尝试使用 SSO 姓名兜底: ${err?.message || err}`));
  }
  if (!realname && ssoInfo?.name) {
    realname = ssoInfo.name;
  }
  console.log(blue(`你好，${realname || maskPhone(params.phone)}`));

  // 4. 获取全部课程列表
  let courses: CourseType[] = [];
  let lastCourseRefresh = 0;
  try {
    const fetchedCourses = await getCourses(params._uid, params._d, params.vc3);
    if (fetchedCourses === 'AuthFailed') {
      console.log(red('身份凭证已过期，请重新运行并选择“手动登录”刷新凭证！'));
      process.exit(1);
    } else if (typeof fetchedCourses === 'string') {
      console.log(yellow('暂未获取到课程列表，将在轮询过程中自动重试获取...'));
    } else {
      courses = deduplicateCourses(fetchedCourses);
      lastCourseRefresh = Date.now();
    }
  } catch (err: any) {
    console.error(
      red(`[${formatTime()}] [警告] 初始获取课程失败，将在下次轮询重试:`),
      err?.message || err
    );
  }

  // 5. 启动本地同学代签网页服务 + 按 tunnelMode 决定启动预热还是按需拉起 cpolar
  const helperReady = await helperServer.start();
  if (helperReady) {
    if (helperServer.getTunnelMode() === 'always') {
      console.log(blue('[代签服务] 正在连接 cpolar 公网 HTTPS（通常需 10～15 秒）...'));
      await helperServer.startCpolarTunnel(25000);
    } else {
      console.log(blue('[代签服务] 当前为 on-demand 穿透模式，仅在遇到扫码/拍照/签到码/手势活动时按需拉起 cpolar'));
    }
    const helperEndpoint = helperServer.getPublicEndpoint();
    console.log(
      blue(
        `[代签服务] 本地监听: ${helperServer.getHost()}:${helperServer.getPort()} | 当前入口: ${helperEndpoint.baseUrl} (${
          helperEndpoint.isPublic ? `公网 ${helperEndpoint.source}` : '待穿透或局域网'
        })`
      )
    );
  } else {
    console.log(yellow(`[代签服务] 启动失败（端口 ${helperServer.getPort()} 可能被占用），轮询仍将继续运行`));
  }

  // 6. 输出运行摘要并自检预设位置坐标格式
  const presetAddresses = Array.isArray(config.monitor?.presetAddress) ? config.monitor.presetAddress : [];
  const presetCount = presetAddresses.length;
  const delaySeconds = Number(config.monitor?.delay) || 0;
  const cachedSignedCount = signedManager.getSignedIds().length;
  console.log(
    blue(
      `[轮询配置] 课程数: ${courses.length} | 轮询间隔: ${POLL_INTERVAL_SECONDS}秒 | 课程间隔: ${
        COURSE_INTERVAL_MS / 1000
      }秒 | 签到延时: ${delaySeconds}秒 | 预设位置: ${presetCount}个 | 邮件推送: ${
        config.mailing?.enabled ? `已开启 (${config.mailing.to})` : '未开启'
      } | 已签缓存(2h内): ${cachedSignedCount}条`
    )
  );
  presetAddresses.forEach((item, idx) => {
    const warn = validateLocationCoords(item);
    if (warn) {
      console.log(yellow(`[坐标自检警告] 预设位置#${idx + 1} (${item?.address || '未填地址'}): ${warn}`));
    }
  });
  if (presetCount === 0 && config.monitor?.lon !== undefined && config.monitor?.lat !== undefined) {
    const warn = validateLocationCoords({
      lon: String(config.monitor.lon),
      lat: String(config.monitor.lat),
      address: String(config.monitor.address || ''),
    });
    if (warn) {
      console.log(yellow(`[坐标自检警告] 单点位置配置: ${warn}`));
    }
  }
  console.log(green(`[${formatTime()}] 定时轮询自动签到已启动，按 Ctrl+C 可随时退出...\n`));

  const failCounts = new Map<string, number>();
  const accountKey = resolveAccountKey(params, params.phone || 'default');
  let authAlertSent = false;
  let round = 0;

  const handleAuthFailure = (reason: string) => {
    clearAccountCookieJar(accountKey);
    console.log(red(`[${formatTime()}] [凭证告警] ${reason}，已清理内存 CookieJar，请尽快刷新登录凭证！`));
    if (!authAlertSent) {
      authAlertSent = true;
      notifyEmail(config.mailing, {
        aid: 'AUTH_EXPIRED',
        uid: params._uid,
        realname,
        level: 'error',
        subject: '【凭证过期】请重新手动登录超星',
        hint: '检测到超星返回登录失效或 403 拒绝访问，请立即重启脚本并选择“手动登录”刷新凭证。',
        status: `超星登录凭证异常（${reason}），请重新手动登录刷新凭证`,
      });
    }
  };

  // 7. 定时轮询主循环（逐门课调用 getCourseActivities，单门异常只跳过不退出）
  while (isRunning) {
    round += 1;
    try {
      // 课程列表为空或超过 30 分钟时自动刷新课程列表
      if (courses.length === 0 || Date.now() - lastCourseRefresh >= COURSE_REFRESH_INTERVAL_MS) {
        try {
          const refreshed = await getCourses(params._uid, params._d, params.vc3);
          if (refreshed === 'AuthFailed') {
            handleAuthFailure('刷新课程列表返回 AuthFailed');
          } else if (Array.isArray(refreshed)) {
            courses = deduplicateCourses(refreshed);
            lastCourseRefresh = Date.now();
            authAlertSent = false;
          }
        } catch (err: any) {
          console.error(
            yellow(`[${formatTime()}] [警告] 刷新课程列表失败，沿用现有课程列表:`),
            err?.message || err
          );
        }
      }

      if (courses.length === 0) {
        console.log(yellow(`[${formatTime()}] 第 ${round} 轮：暂无可用课程，${POLL_INTERVAL_SECONDS} 秒后重试...`));
      } else {
        // 每轮开始先清理过期（超过 2 小时）的已签缓存
        signedManager.prune();

        let signedThisRound = false;
        let skippedSignedCount = 0;
        let failedCourseCount = 0;
        let rateLimitedCount = 0;
        let authFailedThisRound = false;

        for (let i = 0; i < courses.length; i++) {
          if (!isRunning) break;
          const course = courses[i];

          try {
            const actResult = await getCourseActivities({
              course,
              skipActiveIds: signedManager.getSignedIds(),
              ...params,
            });

            if (actResult.status === 'auth_failed') {
              authFailedThisRound = true;
              handleAuthFailure(`课程 ${course.courseId} 活动列表返回登录态失效/403`);
              break;
            } else if (actResult.status === 'rate_limited') {
              rateLimitedCount += 1;
              console.log(yellow(`[${formatTime()}] [限流提示] 课程 ${course.courseId} 返回请求频繁，跳过本门课`));
            } else if (actResult.status === 'ok') {
              authAlertSent = false;
              for (const activity of actResult.activities) {
                if (!isRunning) break;
                const activeId = String(activity.activeId);
                if (signedManager.isSigned(activeId)) {
                  skippedSignedCount += 1;
                  console.log(
                    blue(`[${formatTime()}] [跳过] activeId=${activeId} (${activity.name || '签到'}) 已签过，继续查下一活动`)
                  );
                } else {
                  await handleActivity(
                    { ...activity, activeId },
                    realname,
                    params,
                    config,
                    signedManager,
                    failCounts,
                    helperServer,
                    handleAuthFailure
                  );
                  signedThisRound = true;
                }
              }
            }
          } catch (err: any) {
            failedCourseCount += 1;
            console.log(
              yellow(
                `[${formatTime()}] [请求失败] 课程 ${course.courseId} 查询异常，跳过继续下一门: ${err?.message || err}`
              )
            );
          }

          // 每门课之间间隔 0.4 秒，防止被判“请求频繁”
          if (i < courses.length - 1 && isRunning) {
            await sleepMs(COURSE_INTERVAL_MS);
          }
        }

        if (!signedThisRound && !authFailedThisRound) {
          const hints: string[] = [];
          if (skippedSignedCount > 0) hints.push(`跳过 ${skippedSignedCount} 个已签旧活动`);
          if (rateLimitedCount > 0) hints.push(`${rateLimitedCount} 门限流`);
          if (failedCourseCount > 0) hints.push(`${failedCourseCount} 门查询失败`);
          const extra = hints.length > 0 ? `，${hints.join('，')}` : '';
          console.log(`[${formatTime()}] 第 ${round} 轮轮询完成（共 ${courses.length} 门课${extra}，暂无新签到）`);
        }
      }
    } catch (err: any) {
      console.error(
        red(`[${formatTime()}] [轮询异常] 第 ${round} 轮发生未知错误，等待下次轮询:`),
        err?.message || err
      );
    }

    if (isRunning) {
      await delay(POLL_INTERVAL_SECONDS);
    }
  }
})();
