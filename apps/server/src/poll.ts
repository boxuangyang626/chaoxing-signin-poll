import fs from 'fs';
import { blue, green, red, yellow } from 'kolorist';
import prompts from 'prompts';
import { PromptsOptions, addressPrompts } from './configs/prompts';
import {
  checkQRCodeExpired,
  checkSignCode,
  getCourseActivities,
  getPPTActiveInfo,
  getSignType,
  preSign,
} from './functions/activity';
import { GeneralSign, GestureSign } from './functions/general';
import { ActivityCenterLocation, LocationSign, validateLocationCoords } from './functions/location';
import { getObjectIdFromcxPan, PhotoSign, resolveFaceImageForSign, uploadPhoto } from './functions/photo';
import { ParsedChaoxingQRCode, QRCodeSign } from './functions/qrcode';
import {
  getAccountInfo,
  getCourses,
  getLocalUsers,
  getPanToken,
  syncUserIdentitySso,
  userLogin,
} from './functions/user';
import { FaceSignContext } from './utils/faceHelper';
import { getJsonObject, getStoredUser, storeUser } from './utils/file';
import { delay } from './utils/helper';
import { SignHelperServer } from './utils/helperServer';
import { MailAlertLevel, sendEmail } from './utils/mailer';
import { maskPhone, maskSecret, maskUrlToken } from './utils/redact';
import {
  buildEmailSubject,
  classifySignOutcome,
  diagnoseSignFailure,
  formatLocationActivityInfo,
  isSignSuccessResult,
} from './utils/signFeedback';
import {
  atomicWriteFileSync,
  backupCorruptFileSync,
  resolveRuntimeReadPath,
  resolveRuntimeWritePath,
} from './utils/storagePath';

const POLL_INTERVAL_SECONDS = 25;
const COURSE_INTERVAL_MS = 400;
const COURSE_REFRESH_INTERVAL_MS = 30 * 60 * 1000;
const SIGNED_TTL_MS = 2 * 60 * 60 * 1000; // 只保留最近 2 小时的已签记录
const MAX_SIGN_RETRY = 3;
// eslint-disable-next-line turbo/no-undeclared-env-vars
const AUTO_FACE_SIGN_ENABLED = process.env.CHAOXING_AUTO_FACE_SIGN !== '0';

interface PollConfig {
  monitor: MonitorConfig;
  mailing: MailConfig;
  cqserver?: cqServerConfig;
}

interface SignedRecord {
  signedAt: number;
  time: string;
  status?: 'success' | 'failed' | 'fallback';
  result?: string;
}

type SignedStore = Record<string, SignedRecord>;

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

function formatDateTime(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${formatTime(date)}`;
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

function pruneSignedStore(raw: Record<string, any>, now = Date.now()): SignedStore {
  const pruned: SignedStore = {};
  if (!raw || typeof raw !== 'object') return pruned;

  for (const [activeId, value] of Object.entries(raw)) {
    const signedAt = typeof value === 'number' ? value : Number(value?.signedAt);
    if (!Number.isFinite(signedAt) || signedAt <= 0) continue;
    if (now - signedAt < SIGNED_TTL_MS) {
      const record: SignedRecord = {
        signedAt,
        time: typeof value === 'object' && value?.time ? String(value.time) : formatDateTime(new Date(signedAt)),
      };
      if (typeof value === 'object' && value?.status) {
        record.status = value.status;
      }
      if (typeof value === 'object' && value?.result) {
        record.result = String(value.result);
      }
      pruned[String(activeId)] = record;
    }
  }
  return pruned;
}

function saveSignedStore(store: SignedStore): SignedStore {
  const pruned = pruneSignedStore(store);
  try {
    const writePath = resolveRuntimeWritePath('signed.json');
    atomicWriteFileSync(writePath, JSON.stringify(pruned, null, 2));
  } catch (err: any) {
    console.error(red(`[${formatTime()}] [警告] 写入已签记录文件失败:`), err?.message || err);
  }
  return pruned;
}

function loadSignedStore(): SignedStore {
  const readPath = resolveRuntimeReadPath('signed.json');
  try {
    if (!fs.existsSync(readPath)) {
      return saveSignedStore({});
    }
    const content = fs.readFileSync(readPath, 'utf8').trim();
    if (!content) {
      return saveSignedStore({});
    }
    const parsed = JSON.parse(content);
    const rawCount = parsed && typeof parsed === 'object' ? Object.keys(parsed).length : 0;
    const pruned = pruneSignedStore(parsed);
    if (Object.keys(pruned).length !== rawCount) {
      return saveSignedStore(pruned);
    }
    return pruned;
  } catch (err: any) {
    const bak = backupCorruptFileSync(readPath);
    console.log(
      yellow(
        `[${formatTime()}] [警告] 读取 signed.json 失败${bak ? `（已备份原文件至 ${bak}）` : ''}，已重置为空记录: ${err?.message || err}`
      )
    );
    return saveSignedStore({});
  }
}

function isSigned(store: SignedStore, activeId: string): boolean {
  const record = store[activeId];
  if (!record) return false;
  if (Date.now() - record.signedAt >= SIGNED_TTL_MS) {
    delete store[activeId];
    return false;
  }
  return true;
}

function markSigned(
  store: SignedStore,
  activeId: string,
  meta?: { status?: 'success' | 'failed' | 'fallback'; result?: string | null }
): SignedStore {
  const now = Date.now();
  const record: SignedRecord = {
    signedAt: now,
    time: formatDateTime(new Date(now)),
  };
  if (meta?.status) record.status = meta.status;
  if (meta?.result) record.result = String(meta.result);
  store[activeId] = record;
  return saveSignedStore(store);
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

async function configure(phone: string): Promise<PollConfig> {
  const stored = getStoredUser(phone);
  let useLocal = false;

  console.log(blue('定时轮询自动签到支持 [普通/手势/拍照/签到码/位置]'));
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
  signedStore: SignedStore,
  failCounts: Map<string, number>,
  helperServer: SignHelperServer
): Promise<SignedStore> {
  const activeId = String(activity.activeId);
  if (isSigned(signedStore, activeId)) return signedStore;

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

    const preferredLoc = hasValidCenter
      ? {
        lon: String(activityCenter!.lon),
        lat: String(activityCenter!.lat),
        address: String(activityCenter!.address || '') || getDefaultLocationForQr(config).address || '签到位置',
      }
      : getDefaultLocationForQr(config);

    // 2. 二维码签到：优先用活动中心坐标，支持 SIGNIN/URL/静态码解析 + 动态码过期检查 + 可选人脸凭据
    if (otherId === 2) {
      if (helperServer.isStarted() && !helperServer.getPublicEndpoint().isPublic) {
        await helperServer.startCpolarTunnel(15000);
      }
      const taskInfo = helperServer.isStarted()
        ? helperServer.createTask({
          kind: 'qr',
          activeId,
          title,
          signType,
          onSignQR: async (enc: string, parsed?: ParsedChaoxingQRCode) => {
            const targetActiveId = parsed?.aid || activeId;
            // 若扫码内容含动态 code 参数，提交前实时检查是否已过期
            if (parsed?.code && !parsed.isStaticQRCode) {
              const expired = await checkQRCodeExpired({
                activeId: targetActiveId,
                code: parsed.code,
                ...params,
              });
              if (expired === true) {
                return {
                  ok: false,
                  message: '[二维码]当前动态二维码已过期，请对准大屏刷新后的新二维码重试',
                };
              }
            }

            await preSign({
              activeId: targetActiveId,
              courseId: activity.courseId,
              classId: activity.classId,
              ...params,
            });

            let faceContext: FaceSignContext | null = null;
            if (needFace && AUTO_FACE_SIGN_ENABLED) {
              faceContext = await resolveFaceImageForSign(params);
              if (!faceContext) {
                console.log(yellow(`[${formatTime()}] [人脸] 未获取到官方人脸底照，将继续尝试提交`));
              }
            }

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
            const ok = isSignSuccessResult(qrRes);
            console.log(
              ok
                ? green(`[${formatTime()}] [同学代签成功] activeId=${targetActiveId} | ${qrRes}`)
                : yellow(`[${formatTime()}] [同学代签未成功] activeId=${targetActiveId} | ${qrRes}`)
            );
            if (ok) {
              markSigned(signedStore, activeId, { status: 'success', result: qrRes });
              notifyEmail(config.mailing, {
                aid: targetActiveId,
                uid: params._uid,
                realname,
                level: 'success',
                subject: `【代签成功】${signType}`,
                status: `${title} (${signType}) - 同学已扫码完成：${qrRes}`,
              });
            }
            return { ok, message: qrRes };
          },
          onExpireOrExhaust: (reason) => {
            const reasonText = reason === 'expired' ? '15分钟有效期内未完成扫码代签' : '代签尝试次数已达上限仍未成功';
            markSigned(signedStore, activeId, { status: 'failed', result: `[二维码]${reasonText}` });
            console.log(red(`[${formatTime()}] [代签未完成告警] activeId=${activeId} | ${reasonText}`));
            notifyEmail(config.mailing, {
              aid: activeId,
              uid: params._uid,
              realname,
              level: 'error',
              subject: `【代签失败/超时】${signType}`,
              hint: `${reasonText}，请立即打开手机学习通确认并手动补签！`,
              status: `${title} (${signType}) - ${reasonText}`,
            });
          },
        })
        : null;

      const msg = taskInfo
        ? '[二维码]已生成一次性同学扫码代签链接（15分钟有效），请尽快转发给教室同学'
        : '[二维码]轮询模式无法自动扫码，请尽快手动签到';
      console.log(red(`[${formatTime()}] ${msg}`));
      if (taskInfo) {
        console.log(blue(`[${formatTime()}] 代签入口: ${maskUrlToken(taskInfo.url)} (完整链接已随提醒邮件发送)`));
      }

      const updated = markSigned(signedStore, activeId, { status: 'fallback', result: msg });
      notifyEmail(config.mailing, {
        aid: activeId,
        uid: params._uid,
        realname,
        level: 'warn',
        subject: `【需同学扫码】${signType}`,
        status: `${title} (${signType}) - ${msg}`,
        actionUrl: taskInfo?.url,
        actionLabel: '打开扫码代签页',
        actionHint: taskInfo
          ? taskInfo.isPublic
            ? '若微信内点开被拦截，请让同学点右上角 ··· 选择「在浏览器打开」即可扫码。'
            : '注意：当前未检测到公网穿透（cpolar），此地址仅同 Wi-Fi 可访问。'
          : undefined,
      });
      return updated;
    }

    // 2.5 签到码签到（otherId === 5）：生成 cpolar 远程代填链接，提交前实时 checkSignCode 核对
    if (otherId === 5) {
      if (helperServer.isStarted() && !helperServer.getPublicEndpoint().isPublic) {
        await helperServer.startCpolarTunnel(15000);
      }
      const codeLength = Number(pptInfo?.numberCount) > 0 ? Number(pptInfo.numberCount) : undefined;
      const passwordLocation = Number(pptInfo?.ifopenAddress) === 1 ? preferredLoc : null;

      const taskInfo = helperServer.isStarted()
        ? helperServer.createTask({
          kind: 'password',
          activeId,
          title,
          signType,
          codeLength,
          onSignPassword: async (signCode: string) => {
            const codeValid = await checkSignCode({
              activeId,
              signCode,
              ...params,
            });
            if (!codeValid) {
              return {
                ok: false,
                message: '[签到码]签到码校验不正确，请核对老师公布的数字后重新输入',
              };
            }

            await preSign({
              activeId,
              courseId: activity.courseId,
              classId: activity.classId,
              ...params,
            });

            const pwdRes = await GeneralSign({
              ...params,
              name: realname,
              activeId,
              courseId: activity.courseId,
              classId: activity.classId,
              signCode,
              location: passwordLocation,
            });
            const ok = isSignSuccessResult(pwdRes);
            console.log(
              ok
                ? green(`[${formatTime()}] [签到码代填成功] activeId=${activeId} | ${pwdRes}`)
                : yellow(`[${formatTime()}] [签到码代填未成功] activeId=${activeId} | ${pwdRes}`)
            );
            if (ok) {
              markSigned(signedStore, activeId, { status: 'success', result: pwdRes });
              notifyEmail(config.mailing, {
                aid: activeId,
                uid: params._uid,
                realname,
                level: 'success',
                subject: `【代签成功】${signType}`,
                status: `${title} (${signType}) - 签到码已完成提交：${pwdRes}`,
              });
            }
            return { ok, message: pwdRes };
          },
          onExpireOrExhaust: (reason) => {
            const reasonText = reason === 'expired' ? '15分钟有效期内未完成签到码代填' : '签到码错误次数已达上限';
            markSigned(signedStore, activeId, { status: 'failed', result: `[签到码]${reasonText}` });
            console.log(red(`[${formatTime()}] [代签未完成告警] activeId=${activeId} | ${reasonText}`));
            notifyEmail(config.mailing, {
              aid: activeId,
              uid: params._uid,
              realname,
              level: 'error',
              subject: `【代签失败/超时】${signType}`,
              hint: `${reasonText}，请立即打开手机学习通手动输入签到码！`,
              status: `${title} (${signType}) - ${reasonText}`,
            });
          },
        })
        : null;

      const msg = taskInfo
        ? `[签到码]已生成一次性签到码代填链接${codeLength ? `（${codeLength}位）` : ''}，请尽快打开填入或转发给同学`
        : '[签到码]轮询模式无法自动获取签到码，请尽快打开学习通手动输入';
      console.log(yellow(`[${formatTime()}] ${msg}`));
      if (taskInfo) {
        console.log(blue(`[${formatTime()}] 签到码代填入口: ${maskUrlToken(taskInfo.url)} (完整链接已随提醒邮件发送)`));
      }

      const updated = markSigned(signedStore, activeId, { status: 'fallback', result: msg });
      notifyEmail(config.mailing, {
        aid: activeId,
        uid: params._uid,
        realname,
        level: 'warn',
        subject: `【需填签到码】${signType}`,
        status: `${title} (${signType}) - ${msg}`,
        actionUrl: taskInfo?.url,
        actionLabel: '打开签到码代填页',
        actionHint: taskInfo
          ? taskInfo.isPublic
            ? `输入老师公布的${codeLength ? ` ${codeLength} 位` : ''}签到码即可自动校验并提交签到。`
            : '注意：当前未检测到公网穿透（cpolar），此地址仅同 Wi-Fi 可访问。'
          : undefined,
      });
      return updated;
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
    } else if (preSignStatus === 'NO_PERMISSION') {
      result = '[预签]无权访问该活动或登录态已失效，已跳过提交';
      console.log(red(`[${formatTime()}] ${result}`));
    } else if (needFace && otherId === 4 && !AUTO_FACE_SIGN_ENABLED) {
      result = '[face]活动开启人脸校验且已禁用自动人脸提交，请立即手动完成人脸签到';
      console.log(yellow(`[${formatTime()}] ${result}`));
    } else {
      let faceContext: FaceSignContext | null = null;
      if (needFace && otherId === 4) {
        try {
          faceContext = await resolveFaceImageForSign(params);
          if (faceContext) {
            console.log(
              blue(
                `[${formatTime()}] [人脸] 已加载人脸底照 (objectId=${maskSecret(faceContext.objectId)}, source=${faceContext.source})`
              )
            );
          } else {
            console.log(yellow(`[${formatTime()}] [人脸] 未能获取官方或本地人脸底照，将继续尝试常规提交`));
          }
        } catch (err: any) {
          console.log(yellow(`[${formatTime()}] [人脸] 获取人脸底照异常: ${err?.message || err}`));
        }
      }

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
          // 手势签到：自动从微信端扣取老师设定的手势码（活动开启定位时顺带提交坐标）
          const gestureLoc = Number(pptInfo?.ifopenAddress) === 1 ? preferredLoc : null;
          result = await GestureSign({
            name: realname,
            activeId,
            courseId: activity.courseId,
            classId: activity.classId,
            location: gestureLoc,
            ...params,
          });
          break;
        }
        case 0: {
          if (ifphoto === 1) {
            // 拍照签到：读取超星云盘根目录 0.jpg / 0.png
            const objectId = await getObjectIdFromcxPan(params);
            if (objectId === null) {
              result = '[拍照]超星云盘根目录未找到 0.jpg 或 0.png，拍照签到失败';
              console.log(red(`[${formatTime()}] ${result}`));
            } else {
              result = await PhotoSign({
                name: realname,
                activeId,
                courseId: activity.courseId,
                classId: activity.classId,
                objectId,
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
        return signedStore;
      }
    }

    // 若拍照签到自动失败（例如云盘缺 0.jpg），生成一次性拍照代签链接兜底
    let photoFallbackTask: ReturnType<SignHelperServer['createTask']> | null = null;
    if (otherId === 0 && ifphoto === 1 && !isSucceeded && helperServer.isStarted()) {
      if (!helperServer.getPublicEndpoint().isPublic) {
        await helperServer.startCpolarTunnel(15000);
      }
      photoFallbackTask = helperServer.createTask({
        kind: 'photo',
        activeId,
        title,
        signType,
        onSignPhoto: async (buffer: Buffer) => {
          const tokenJson = JSON.parse(await getPanToken(params));
          const uploadRaw = await uploadPhoto({ ...params, token: tokenJson._token, buffer });
          const uploadRes = JSON.parse(uploadRaw);
          if (!uploadRes?.objectId) {
            return { ok: false, message: '照片上传失败，请重新拍摄并提交' };
          }
          await preSign({
            activeId,
            courseId: activity.courseId,
            classId: activity.classId,
            ...params,
          });
          const photoRes = await PhotoSign({
            name: realname,
            activeId,
            courseId: activity.courseId,
            classId: activity.classId,
            objectId: uploadRes.objectId,
            ...params,
          });
          const ok = isSignSuccessResult(photoRes);
          if (ok) {
            markSigned(signedStore, activeId, { status: 'success', result: photoRes });
            notifyEmail(config.mailing, {
              aid: activeId,
              uid: params._uid,
              realname,
              level: 'success',
              subject: `【代签成功】${signType}`,
              status: `${title} (${signType}) - 同学已拍照完成：${photoRes}`,
            });
          }
          return { ok, message: photoRes };
        },
        onExpireOrExhaust: (reason) => {
          const reasonText = reason === 'expired' ? '15分钟有效期内未完成拍照代签' : '拍照代签尝试次数已达上限';
          markSigned(signedStore, activeId, { status: 'failed', result: `[拍照]${reasonText}` });
          console.log(red(`[${formatTime()}] [代签未完成告警] activeId=${activeId} | ${reasonText}`));
          notifyEmail(config.mailing, {
            aid: activeId,
            uid: params._uid,
            realname,
            level: 'error',
            subject: `【代签失败/超时】${signType}`,
            hint: `${reasonText}，请立即打开手机学习通手动拍照补签！`,
            status: `${title} (${signType}) - ${reasonText}`,
          });
        },
      });
      console.log(blue(`[${formatTime()}] 已生成拍照代签兜底入口: ${maskUrlToken(photoFallbackTask.url)} (完整链接已发邮件)`));
    }

    const recordStatus = isSucceeded ? 'success' : photoFallbackTask ? 'fallback' : 'failed';
    const updated = markSigned(signedStore, activeId, { status: recordStatus, result: safeResult });
    failCounts.delete(activeId);

    if (isSucceeded) {
      console.log(green(`[${formatTime()}] 签到成功：activeId=${activeId} | 结果=${safeResult}`));
    } else if (photoFallbackTask) {
      console.log(yellow(`[${formatTime()}] 自动拍照未成功，已转同学拍照代签：activeId=${activeId} | 结果=${safeResult}`));
    } else {
      const diagnosis = diagnoseSignFailure(signType, safeResult);
      console.log(red(`[${formatTime()}] ✖ 签到失败（请尽快去学习通手动补签！）：activeId=${activeId} | 结果=${safeResult}`));
      console.log(yellow(`[${formatTime()}] [失败诊断] ${diagnosis}`));
    }

    const emailSubject = photoFallbackTask ? `【需同学拍照】${signType}` : buildEmailSubject(signType, safeResult);
    const emailLevel: MailAlertLevel = isSucceeded ? 'success' : photoFallbackTask ? 'warn' : 'error';
    const locationActivityHint = otherId === 4 ? formatLocationActivityInfo(pptInfo) : null;
    const emailHint = !isSucceeded && !photoFallbackTask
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
      actionUrl: photoFallbackTask?.url,
      actionLabel: photoFallbackTask ? '打开拍照代签页' : undefined,
      actionHint: photoFallbackTask
        ? photoFallbackTask.isPublic
          ? '若微信内点开被拦截，请让同学点右上角 ··· 选择「在浏览器打开」。'
          : '注意：当前未检测到公网穿透（cpolar），此地址仅同 Wi-Fi 可访问。'
        : undefined,
    });
    return updated;
  } catch (err: any) {
    const count = (failCounts.get(activeId) || 0) + 1;
    failCounts.set(activeId, count);
    console.error(
      red(`[${formatTime()}] [签到异常] activeId=${activeId} 第 ${count} 次尝试失败:`),
      err?.message || err
    );
    if (count >= MAX_SIGN_RETRY) {
      const errMsg = `[异常]连续重试 ${MAX_SIGN_RETRY} 次仍失败: ${err?.message || err}`;
      const updated = markSigned(signedStore, activeId, { status: 'failed', result: errMsg });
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
      return updated;
    }
    return signedStore;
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
    try {
      const ssoInfo = await syncUserIdentitySso(params, params._uid || params.phone);
      if (ssoInfo?.fid && (!params.fid || params.fid === '-1')) {
        params.fid = ssoInfo.fid;
      }
      if (ssoInfo?.clientId) {
        console.log(blue('[设备档案] 已自动同步 clientId 与学校 fid（支持人脸校验签名）'));
      }
    } catch {
      // 静默跳过，不阻断启动
    }

    config = await configure(params.phone as string);
  }

  // 2. 启动时读取本地 signed.json（仅保留近 2 小时记录）
  let signedStore = loadSignedStore();

  // 3. 获取账号姓名
  let realname = '';
  try {
    const fetchedName = await getAccountInfo(params);
    if (fetchedName && !fetchedName.includes('<') && fetchedName.length <= 50) {
      realname = fetchedName;
    }
  } catch (err: any) {
    console.log(yellow(`[${formatTime()}] [警告] 获取用户姓名失败，将继续运行: ${err?.message || err}`));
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
      console.log(blue('[代签服务] 当前为 on-demand 穿透模式，仅在遇到扫码/拍照/签到码活动时按需拉起 cpolar'));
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
  const cachedSignedCount = Object.keys(signedStore).length;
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
  let authAlertSent = false;
  let round = 0;

  // 6. 定时轮询主循环（逐门课调用 getActivity，单门异常只跳过不退出）
  while (isRunning) {
    round += 1;
    try {
      // 课程列表为空或超过 30 分钟时自动刷新课程列表
      if (courses.length === 0 || Date.now() - lastCourseRefresh >= COURSE_REFRESH_INTERVAL_MS) {
        try {
          const refreshed = await getCourses(params._uid, params._d, params.vc3);
          if (refreshed === 'AuthFailed') {
            console.log(red(`[${formatTime()}] [警告] 登录凭证已失效，请重启并选择“手动登录”！`));
            if (!authAlertSent) {
              authAlertSent = true;
              notifyEmail(config.mailing, {
                aid: 'AUTH_EXPIRED',
                uid: params._uid,
                realname,
                subject: '【凭证过期】请重新手动登录超星',
                status: '超星登录凭证已过期，请重新手动登录刷新凭证',
              });
            }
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
        const beforeCount = Object.keys(signedStore).length;
        signedStore = pruneSignedStore(signedStore);
        if (Object.keys(signedStore).length !== beforeCount) {
          signedStore = saveSignedStore(signedStore);
        }

        let signedThisRound = false;
        let skippedSignedCount = 0;
        let failedCourseCount = 0;
        let rateLimitedCount = 0;

        for (let i = 0; i < courses.length; i++) {
          if (!isRunning) break;
          const course = courses[i];

          try {
            const actResult = await getCourseActivities({
              course,
              skipActiveIds: Object.keys(signedStore),
              ...params,
            });

            if (actResult.status === 'rate_limited') {
              rateLimitedCount += 1;
              console.log(yellow(`[${formatTime()}] [限流提示] 课程 ${course.courseId} 返回请求频繁，跳过本门课`));
            } else if (actResult.status === 'ok') {
              for (const activity of actResult.activities) {
                if (!isRunning) break;
                const activeId = String(activity.activeId);
                if (isSigned(signedStore, activeId)) {
                  skippedSignedCount += 1;
                  console.log(
                    blue(`[${formatTime()}] [跳过] activeId=${activeId} (${activity.name || '签到'}) 已签过，继续查下一活动`)
                  );
                } else {
                  signedStore = await handleActivity(
                    { ...activity, activeId },
                    realname,
                    params,
                    config,
                    signedStore,
                    failCounts,
                    helperServer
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

        if (!signedThisRound) {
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
