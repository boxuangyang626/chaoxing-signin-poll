import { blue, green, red, yellow } from 'kolorist';
import { HelperSignResult, HelperTaskKind, SignHelperServer } from '../helper/gateway';
import { NotifierHub } from '../notify/hub';
import { MailAlertLevel, sendEmail } from '../notify/mailer';
import { NotificationEvent, NotifyLevel } from '../notify/types';
import {
  checkQRCodeExpired,
  checkSignCode,
  ClassroomActivity,
  getCourseActivities,
  getGestureSignCode,
  getPPTActiveInfo,
  getSignType,
  preSign,
  PreSignStatus,
} from '../protocol/actions/activity';
import { GeneralSign, GestureSign } from '../protocol/actions/general';
import { ActivityCenterLocation, LocationSign, validateLocationCoords } from '../protocol/actions/location';
import {
  PhotoSign,
  resolveFaceImageForSign,
  resolvePhotoForSign,
  UploadedImageMeta,
  uploadImageV2,
  uploadPhoto,
} from '../protocol/actions/photo';
import { ParsedChaoxingQRCode, QRCodeSign } from '../protocol/actions/qrcode';
import { ScheduleStore } from '../protocol/actions/schedule';
import { getPanToken } from '../protocol/actions/user';
import { resolveAccountKey } from '../protocol/chaoxingProtocol';
import { FaceSignContext } from '../protocol/faceHelper';
import {
  computeAntiFirstPlaceDelayMs,
  extractRemainingActivitySeconds,
  SignKind,
  URGENT_REMAINING_THRESHOLD_SEC,
} from '../protocol/realism';
import {
  buildEmailSubject,
  classifySignOutcome,
  diagnoseSignFailure,
  formatLocationActivityInfo,
  isSignSuccessResult,
} from '../protocol/signFeedback';
import { maskSecret, maskUrlToken } from '../utils/redact';
import { PostSignVerifier } from './postVerifier';
import { ProtocolDriftSentinel } from './protocolSentinel';
import { AdaptiveScheduler } from './scheduler';
import { RelayHandlers, ScoutFinding, ScoutRelayCoordinator } from './scoutRelay';
import { SignedStoreManager } from './stateStore';
import { AsyncTaskRunner } from './taskRunner';

export const MAX_SIGN_RETRY = 3;

export interface PollConfig {
  monitor: MonitorConfig;
  mailing: MailConfig;
  bark?: BarkConfig;
  webhook?: WebhookConfig;
  notifications?: NotificationConfig;
  schedule?: ScheduleConfig;
  multiAccount?: MultiAccountConfig;
  ai?: AiConfig;
  homeworkRadar?: HomeworkRadarConfig;
  imWatcher?: ImWatcherConfig;
}

/**
 * 单一数据源：从存储的 User 对象构造完整 PollConfig，保留所有扩展配置字段。
 */
export function buildPollConfigFromUser(stored: User | null | undefined): PollConfig {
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
      bark: stored?.bark,
      webhook: stored?.webhook,
      notifications: stored?.notifications,
      schedule: stored?.schedule,
      multiAccount: stored?.multiAccount,
      ai: stored?.ai,
      homeworkRadar: stored?.homeworkRadar,
      imWatcher: stored?.imWatcher,
    })
  );
}

/**
 * 单一数据源：提取所有需持久化回 storage.json 的配置字段，杜绝不同写盘入口遗漏新字段。
 */
export function buildPersistableUserFields(config: PollConfig): Partial<User> {
  return {
    monitor: config.monitor,
    mailing: config.mailing,
    bark: config.bark,
    webhook: config.webhook,
    notifications: config.notifications,
    schedule: config.schedule,
    multiAccount: config.multiAccount,
    ai: config.ai,
    homeworkRadar: config.homeworkRadar,
    imWatcher: config.imWatcher,
  };
}

export interface PollRoundStats {
  dispatchedCount: number;
  skippedSignedCount: number;
  skippedInFlightCount: number;
  failedCourseCount: number;
  rateLimitedCount: number;
  authFailed: boolean;
}

export interface SignRecordCallbackPayload {
  activeId: string;
  accountKey: string;
  accountLabel: string;
  courseId: string;
  classId: string;
  courseName: string;
  signType: string;
  signedAt: string;
  status: 'success' | 'failed' | 'pending' | 'warning';
  resultText: string;
  diagnosticHint?: string;
}

export interface PollRunnerDeps {
  realname: string;
  params: UserCookieType & { phone?: string };
  config: PollConfig;
  signedManager: SignedStoreManager;
  helperServer: SignHelperServer;
  taskRunner: AsyncTaskRunner;
  onAuthFailure: (reason: string) => void;
  courseIntervalMs?: number;
  maxSignRetry?: number;
  autoFaceSignEnabled?: boolean;
  failCounts?: Map<string, number>;
  notifierHub?: NotifierHub;
  postVerifier?: PostSignVerifier;
  protocolSentinel?: ProtocolDriftSentinel;
  scheduleStore?: ScheduleStore;
  scheduler?: AdaptiveScheduler;
  scoutRelay?: ScoutRelayCoordinator;
  relayHandlers?: RelayHandlers;
  onEvent?: (eventName: string, payload: Record<string, any>) => void;
  onSignRecord?: (record: SignRecordCallbackPayload) => void;
}

export function formatTime(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function deduplicateCourses(courses: CourseType[]): CourseType[] {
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

export function isAuthErrorText(text: string | null | undefined): boolean {
  const raw = String(text || '');
  return raw.includes('登录态已失效') || /\bFORBIDDEN\b/i.test(raw) || raw.includes('[403]');
}

export function notifyEmail(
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
): void {
  if (!mailing?.enabled) return;
  try {
    sendEmail({
      ...payload,
      mailing,
    }).then((ok) => {
      if (ok) {
        console.log(
          blue(`[${formatTime()}] [邮件] 已发送提醒至 ${mailing.to}（${payload.subject || '服务器签到反馈'}）`)
        );
      } else {
        console.error(
          red(`[${formatTime()}] [邮件发送失败] 目标=${mailing.to}（${payload.subject || '服务器签到反馈'}）`)
        );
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

interface RemoteHelperDispatchContext {
  kind: HelperTaskKind;
  activity: Activity;
  activeId: string;
  accountKey: string;
  title: string;
  signType: string;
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

function mapToSignKind(otherId: number, ifphoto: number): SignKind {
  if (otherId === 0) return ifphoto === 1 ? 'photo' : 'normal';
  if (otherId === 2) return 'qr';
  if (otherId === 3) return 'gesture';
  if (otherId === 4) return 'location';
  if (otherId === 5) return 'code';
  return 'normal';
}

function extractRawSignResponseForSentinel(safeResult: string | null | undefined): string | null {
  const text = String(safeResult || '').trim();
  if (!text) return null;
  if (
    text.startsWith('[预签]') ||
    text.startsWith('[未知]') ||
    text.startsWith('[face]') ||
    text.startsWith('[异常]') ||
    text.includes('未配置位置参数预设') ||
    text.includes('未找到本地 photo.jpg') ||
    text.includes('未配置有效位置坐标')
  ) {
    return null;
  }
  const stripped = text
    .replace(/^\[(通用|位置|拍照|二维码|手势)\]/, '')
    .replace(/（已依次尝试 \d+ 个位置点均未通过）$/, '')
    .trim();
  if (!stripped || stripped === '接口返回空响应') return '';
  return stripped;
}

function buildNotifierHubFromPollConfig(config: PollConfig): NotifierHub {
  const barkCfg = config.notifications?.bark || config.bark;
  const webhooks = config.notifications?.webhooks;
  return NotifierHub.fromConfigs({
    mailing: config.mailing,
    bark: barkCfg,
    webhook: config.webhook,
    webhooks,
  });
}

/**
 * 可独立实例化与测试的签到活动编排器与单轮巡检引擎
 */
export class PollRunner {
  private readonly realname: string;
  private readonly params: UserCookieType & { phone?: string };
  private readonly accountKey: string;
  private config: PollConfig;
  private readonly signedManager: SignedStoreManager;
  private readonly helperServer: SignHelperServer;
  private readonly taskRunner: AsyncTaskRunner;
  private readonly onAuthFailure: (reason: string) => void;
  private readonly courseIntervalMs: number;
  private readonly maxSignRetry: number;
  private readonly autoFaceSignEnabled: boolean;
  private notifierHub: NotifierHub;
  private readonly postVerifier?: PostSignVerifier;
  private readonly protocolSentinel?: ProtocolDriftSentinel;
  private readonly scheduleStore?: ScheduleStore;
  private readonly scheduler?: AdaptiveScheduler;
  private readonly scoutRelay?: ScoutRelayCoordinator;
  private readonly relayHandlers?: RelayHandlers;
  private readonly onEvent?: (eventName: string, payload: Record<string, any>) => void;
  private readonly onSignRecord?: (record: SignRecordCallbackPayload) => void;
  public readonly failCounts: Map<string, number>;
  private readonly notifiedClassroomActivities: Map<string, number> = new Map();

  constructor(deps: PollRunnerDeps) {
    this.realname = deps.realname;
    this.params = deps.params;
    this.accountKey = resolveAccountKey(deps.params, deps.params.phone || 'default');
    this.config = deps.config;
    this.signedManager = deps.signedManager;
    this.helperServer = deps.helperServer;
    this.taskRunner = deps.taskRunner;
    this.onAuthFailure = deps.onAuthFailure;
    this.courseIntervalMs = deps.courseIntervalMs ?? 400;
    this.maxSignRetry = deps.maxSignRetry ?? MAX_SIGN_RETRY;
    this.autoFaceSignEnabled = deps.autoFaceSignEnabled ?? process.env.CHAOXING_AUTO_FACE_SIGN !== '0';
    this.notifierHub = deps.notifierHub ?? buildNotifierHubFromPollConfig(deps.config);
    this.postVerifier = deps.postVerifier;
    this.protocolSentinel = deps.protocolSentinel;
    this.scheduleStore = deps.scheduleStore;
    this.scheduler = deps.scheduler;
    this.scoutRelay = deps.scoutRelay;
    this.relayHandlers = deps.relayHandlers;
    this.onEvent = deps.onEvent;
    this.onSignRecord = deps.onSignRecord;
    this.failCounts = deps.failCounts ?? new Map<string, number>();
  }

  public getAccountKey(): string {
    return this.accountKey;
  }

  public getNotifierHub(): NotifierHub {
    return this.notifierHub;
  }

  public updateConfig(nextConfig: PollConfig, nextNotifierHub?: NotifierHub): void {
    this.config = nextConfig;
    this.notifierHub = nextNotifierHub ?? buildNotifierHubFromPollConfig(nextConfig);
  }

  private dispatchNotification(payload: {
    aid: string;
    uid?: string;
    realname?: string;
    status: string | null;
    subject?: string;
    level?: NotifyLevel;
    hint?: string;
    actionUrl?: string;
    actionLabel?: string;
    actionHint?: string;
  }): void {
    const event: NotificationEvent = {
      level: payload.level || 'info',
      title: payload.subject || '服务器签到反馈',
      body: String(payload.status || ''),
      aid: payload.aid,
      uid: payload.uid || this.params._uid,
      realname: payload.realname || this.realname,
      hint: payload.hint,
      actionUrl: payload.actionUrl,
      actionLabel: payload.actionLabel,
      actionHint: payload.actionHint,
    };

    void this.notifierHub
      .notify(event)
      .then((results) => {
        for (const res of results) {
          if (res.ok) {
            console.log(
              blue(`[${formatTime()}] [通知:${res.channel}] 已送达 (${res.latencyMs}ms) — ${event.title}`)
            );
          } else {
            console.error(
              red(`[${formatTime()}] [通知失败:${res.channel}] ${res.error || '未知错误'} — ${event.title}`)
            );
          }
        }
      })
      .catch((err: any) => {
        console.error(red(`[${formatTime()}] [通知异常]`), err?.message || err);
      });
  }

  private emitSignRecord(record: SignRecordCallbackPayload): void {
    try {
      this.onSignRecord?.(record);
    } catch {
      // 忽略外部记录回调异常
    }
    try {
      this.onEvent?.('sign_result', { ...record });
    } catch {
      // 忽略外部事件回调异常
    }
  }

  private schedulePostSignCheck(params: {
    activeId: string;
    courseId: string;
    classId: string;
    signType: string;
    title: string;
  }): void {
    this.postVerifier?.scheduleVerification({
      accountKey: this.accountKey,
      activeId: params.activeId,
      courseId: params.courseId,
      classId: params.classId,
      cookies: this.params,
      signType: params.signType,
      title: params.title,
    });
  }

  private triggerScoutRelay(finding: ScoutFinding): void {
    if (!this.scoutRelay || !this.relayHandlers) return;
    void this.scoutRelay.publishFinding(finding, this.relayHandlers).catch((err: any) => {
      console.log(
        yellow(`[${formatTime()}] [多账号联动] 派发异常 (activeId=${finding.activeId}): ${err?.message || err}`)
      );
    });
  }

  /**
   * 响应多账号协调器派发的错峰联动签到（通过 taskRunner.enqueue 共享 inFlightKeys 互斥锁，杜绝并发双签）
   */
  public async executeRelaySign(finding: ScoutFinding): Promise<boolean> {
    const activeId = String(finding.activeId);
    if (this.signedManager.isSigned(activeId, this.accountKey)) {
      return true;
    }

    const taskKey = `${this.accountKey}:${activeId}`;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let resultOk = false;
      const done = (val: boolean) => {
        if (!settled) {
          settled = true;
          resolve(val);
        }
      };

      const accepted = this.taskRunner.enqueue(taskKey, async (signal) => {
        try {
          if (signal.aborted) {
            resultOk = false;
            return;
          }
          resultOk = await this.performRelaySign(finding, activeId);
        } finally {
          done(resultOk);
        }
      });

      if (!accepted) {
        done(this.signedManager.isSigned(activeId, this.accountKey));
        return;
      }

      // 若任务在排队期间因 taskRunner.abort() 被丢弃，drain() 完成后兜底释放 Promise
      void this.taskRunner.drain().then(() => done(resultOk));
    });
  }

  private async performRelaySign(finding: ScoutFinding, activeId: string): Promise<boolean> {
    if (this.signedManager.isSigned(activeId, this.accountKey)) {
      return true;
    }

    try {
      let pptInfo: any = null;
      try {
        pptInfo = await getPPTActiveInfo({
          activeId,
          sentinel: this.protocolSentinel,
          ...this.params,
        });
      } catch {
        pptInfo = null;
      }

      const needFace = Number(pptInfo?.openCheckFaceFlag) === 1;
      const preStatus = await preSign({
        activeId,
        courseId: finding.courseId,
        classId: finding.classId,
        ...this.params,
      });

      let resText = '';
      if (preStatus === 'ALREADY_SIGNED') {
        resText = '[预签]您已签到过了';
      } else if (preStatus === 'EXPIRED') {
        resText = '[预签]签到已截止';
      } else if (preStatus === 'FORBIDDEN' || preStatus === 'NO_PERMISSION') {
        this.onAuthFailure(`多账号联动预签返回 ${preStatus} (activeId=${activeId})`);
        resText = `[预签]${preStatus}`;
      } else {
        const faceContext = await this.resolveOptionalFaceContext(needFace);
        const rawCenter = finding.activityCenter || (pptInfo && (pptInfo.locationLatitude || pptInfo.locationLongitude)
          ? {
            lat: pptInfo.locationLatitude,
            lon: pptInfo.locationLongitude,
            address: pptInfo.locationText || '',
            ifopenAddress: pptInfo.ifopenAddress,
            locationRange: pptInfo.locationRange,
          }
          : null);
        const hasValidCenter =
          rawCenter !== null &&
          validateLocationCoords({
            lon: String(rawCenter.lon ?? ''),
            lat: String(rawCenter.lat ?? ''),
          }) === null;
        const preferredLoc =
          hasValidCenter && rawCenter
            ? {
              lon: String(rawCenter.lon),
              lat: String(rawCenter.lat),
              address:
                String(rawCenter.address || '') || getDefaultLocationForQr(this.config).address || '签到位置',
            }
            : getDefaultLocationForQr(this.config);
        const optionalLocation = Number(pptInfo?.ifopenAddress) === 1 ? preferredLoc : null;

        if (finding.kind === 'location') {
          const presetAddress = this.config.monitor?.presetAddress;
          if (Array.isArray(presetAddress) && presetAddress.length > 0) {
            resText = await LocationSign({
              name: this.realname,
              presetAddress,
              activeId,
              courseId: finding.courseId,
              classId: finding.classId,
              activityCenter: rawCenter,
              locationRange: pptInfo?.locationRange,
              faceContext,
              ...this.params,
            });
          } else if (hasValidCenter && rawCenter) {
            resText = await LocationSign({
              name: this.realname,
              presetAddress: [],
              activeId,
              courseId: finding.courseId,
              classId: finding.classId,
              activityCenter: rawCenter,
              locationRange: pptInfo?.locationRange,
              faceContext,
              ...this.params,
            });
          } else if (this.config.monitor?.lon !== undefined && this.config.monitor?.lat !== undefined) {
            resText = await LocationSign({
              name: this.realname,
              lon: String(this.config.monitor.lon),
              lat: String(this.config.monitor.lat),
              address: String(this.config.monitor.address || ''),
              activeId,
              courseId: finding.courseId,
              classId: finding.classId,
              activityCenter: rawCenter,
              locationRange: pptInfo?.locationRange,
              faceContext,
              ...this.params,
            });
          } else {
            resText = '[位置]未配置位置参数预设，无法完成位置签到';
          }
        } else if (finding.kind === 'gesture') {
          resText = await GestureSign({
            name: this.realname,
            activeId,
            courseId: finding.courseId,
            classId: finding.classId,
            signCode: finding.gestureCode,
            location: optionalLocation,
            faceContext,
            ...this.params,
          });
        } else if (finding.kind === 'password') {
          resText = await GeneralSign({
            name: this.realname,
            activeId,
            courseId: finding.courseId,
            classId: finding.classId,
            signCode: finding.signCode,
            location: optionalLocation,
            faceContext,
            ...this.params,
          });
        } else if (finding.kind === 'qr_static' || finding.kind === 'qr_dynamic') {
          resText = await QRCodeSign({
            ...this.params,
            activeId,
            courseId: finding.courseId,
            classId: finding.classId,
            enc: finding.enc || undefined,
            lat: preferredLoc.lat,
            lon: preferredLoc.lon,
            address: preferredLoc.address,
            name: this.realname,
            faceContext,
          });
        } else {
          resText = await GeneralSign({
            name: this.realname,
            activeId,
            courseId: finding.courseId,
            classId: finding.classId,
            location: optionalLocation,
            faceContext,
            ...this.params,
          });
        }
      }

      const outcome = classifySignOutcome(resText);
      const ok = outcome === 'SUCCESS' || outcome === 'ALREADY_SIGNED';
      if (ok) {
        this.signedManager.markSigned(activeId, { status: 'success', result: resText }, this.accountKey);
        if (outcome === 'SUCCESS') {
          this.schedulePostSignCheck({
            activeId,
            courseId: finding.courseId,
            classId: finding.classId,
            signType: finding.kind,
            title: finding.title || '联动签到',
          });
        }
        this.emitSignRecord({
          activeId,
          accountKey: this.accountKey,
          accountLabel: this.realname || this.accountKey,
          courseId: finding.courseId,
          classId: finding.classId,
          courseName: finding.title || '联动签到',
          signType: finding.kind,
          signedAt: new Date().toISOString(),
          status: 'success',
          resultText: resText,
        });
        this.dispatchNotification({
          aid: activeId,
          level: 'success',
          subject: `【联动签到成功】${finding.title || finding.kind}`,
          status: `${finding.title || '联动签到'} (${this.realname || this.accountKey}) - ${resText}`,
        });
      }
      return ok;
    } catch (err: any) {
      console.error(
        yellow(`[${formatTime()}] [多账号联动异常] account=${this.accountKey}, activeId=${activeId}: ${err?.message || err}`)
      );
      return false;
    }
  }

  private async resolveOptionalFaceContext(needFace: boolean): Promise<FaceSignContext | null> {
    if (!needFace || !this.autoFaceSignEnabled) return null;
    try {
      const faceContext = await resolveFaceImageForSign(this.params, {
        multiAccount: Boolean(this.scoutRelay),
      });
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

  private async dispatchRemoteHelperTask(ctx: RemoteHelperDispatchContext): Promise<void> {
    const {
      kind,
      activity,
      activeId,
      accountKey,
      title,
      signType,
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

    if (this.helperServer.isStarted() && !this.helperServer.getPublicEndpoint().isPublic) {
      await this.helperServer.startCpolarTunnel(15000);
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
          ...this.params,
        });
        if (status === 'ALREADY_SIGNED') {
          const msg = '[预签]您已签到过了';
          this.signedManager.markSigned(activeId, { status: 'success', result: msg }, accountKey);
          this.emitSignRecord({
            activeId: targetActiveId,
            accountKey,
            accountLabel: this.realname || accountKey,
            courseId: activity.courseId,
            classId: activity.classId,
            courseName: title,
            signType,
            signedAt: new Date().toISOString(),
            status: 'success',
            resultText: msg,
          });
          this.dispatchNotification({
            aid: targetActiveId,
            uid: this.params._uid,
            realname: this.realname,
            level: 'success',
            subject: `【代签成功】${signType}`,
            status: `${title} (${signType}) - 预签确认已完成：${msg}`,
          });
          preSignShortCircuit = { ok: true, message: msg };
        } else if (status === 'EXPIRED') {
          preSignShortCircuit = { ok: false, message: '[预签]签到已截止' };
        } else if (status === 'FORBIDDEN') {
          this.onAuthFailure(`代签预签返回 403 FORBIDDEN (activeId=${targetActiveId})`);
          preSignShortCircuit = {
            ok: false,
            message: '[403]FORBIDDEN（服务端拒绝访问，请检查登录凭证或稍后手动补签）',
          };
        } else if (status === 'NO_PERMISSION') {
          this.onAuthFailure(`代签预签无权访问或登录态已失效 (activeId=${targetActiveId})`);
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
        this.onAuthFailure(`代签提交返回异常 (${resText})`);
      }
      const rawRespForSentinel = extractRawSignResponseForSentinel(resText);
      if (rawRespForSentinel !== null) {
        this.protocolSentinel?.inspectSignResponse(rawRespForSentinel, 200, { activeId: finalTargetAid });
      }
      const ok = isSignSuccessResult(resText);
      const signOutcome = classifySignOutcome(resText);
      console.log(
        ok
          ? green(`[${formatTime()}] [${successTag}成功] activeId=${finalTargetAid} | ${resText}`)
          : yellow(`[${formatTime()}] [${successTag}未成功] activeId=${finalTargetAid} | ${resText}`)
      );
      if (ok) {
        this.signedManager.markSigned(activeId, { status: 'success', result: resText }, accountKey);
        if (signOutcome === 'SUCCESS') {
          this.schedulePostSignCheck({
            activeId: finalTargetAid,
            courseId: activity.courseId,
            classId: activity.classId,
            signType,
            title,
          });
        }
        this.emitSignRecord({
          activeId: finalTargetAid,
          accountKey,
          accountLabel: this.realname || accountKey,
          courseId: activity.courseId,
          classId: activity.classId,
          courseName: title,
          signType,
          signedAt: new Date().toISOString(),
          status: 'success',
          resultText: resText,
        });
        this.dispatchNotification({
          aid: finalTargetAid,
          uid: this.params._uid,
          realname: this.realname,
          level: 'success',
          subject: `【代签成功】${signType}`,
          status: `${title} (${signType}) - ${successEmailDesc}：${resText}`,
        });
      }
      return { ok, message: resText };
    };

    const taskInfo = this.helperServer.isStarted()
      ? this.helperServer.createTask({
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
          this.signedManager.markSigned(
            activeId,
            { status: 'failed', result: `[${signType}]${reasonText}` },
            accountKey
          );
          console.log(red(`[${formatTime()}] [代签未完成告警] activeId=${activeId} | ${reasonText}`));
          this.emitSignRecord({
            activeId,
            accountKey,
            accountLabel: this.realname || accountKey,
            courseId: activity.courseId,
            classId: activity.classId,
            courseName: title,
            signType,
            signedAt: new Date().toISOString(),
            status: 'failed',
            resultText: `[${signType}]${reasonText}`,
            diagnosticHint: `${reasonText}，${expireHint}`,
          });
          this.dispatchNotification({
            aid: activeId,
            uid: this.params._uid,
            realname: this.realname,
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

    this.signedManager.markSigned(
      activeId,
      { status: taskInfo ? 'fallback' : 'failed', result: msg },
      accountKey
    );
    this.emitSignRecord({
      activeId,
      accountKey,
      accountLabel: this.realname || accountKey,
      courseId: activity.courseId,
      classId: activity.classId,
      courseName: title,
      signType,
      signedAt: new Date().toISOString(),
      status: taskInfo ? 'pending' : 'failed',
      resultText: msg,
    });
    this.dispatchNotification({
      aid: activeId,
      uid: this.params._uid,
      realname: this.realname,
      level: taskInfo ? 'warn' : 'error',
      subject: initialSubject,
      status: `${title} (${signType}) - ${msg}`,
      actionUrl: taskInfo?.url,
      actionLabel: taskInfo ? actionLabel : undefined,
      actionHint: taskInfo
        ? taskInfo.isPublic
          ? publicActionHint
          : '注意：当前未检测到公网穿透（cpolar/cloudflared），此地址仅同 Wi-Fi 可访问。'
        : undefined,
    });
  }

  public async handleActivity(activity: Activity, signal?: AbortSignal): Promise<void> {
    const activeId = String(activity.activeId);
    const failKey = `${this.accountKey}:${activeId}`;
    if (this.signedManager.isSigned(activeId, this.accountKey)) return;

    try {
      let otherId = Number(activity.otherId);
      let ifphoto = 0;
      let pptInfo: any = null;
      try {
        pptInfo = await getPPTActiveInfo({
          activeId,
          sentinel: this.protocolSentinel,
          ...this.params,
        });
        if (pptInfo) {
          if (pptInfo.otherId !== undefined && pptInfo.otherId !== null) {
            otherId = Number(pptInfo.otherId);
          }
          ifphoto = Number(pptInfo.ifphoto ?? 0);
        }
      } catch (err: any) {
        console.log(
          yellow(`[${formatTime()}] [提示] 获取活动详情失败，按列表字段继续: ${err?.message || err}`)
        );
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
            locationRange: pptInfo.locationRange,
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
            address:
              String(activityCenter.address || '') || getDefaultLocationForQr(this.config).address || '签到位置',
          }
          : getDefaultLocationForQr(this.config);
      const optionalLocation = Number(pptInfo?.ifopenAddress) === 1 ? preferredLoc : null;

      // 二维码签到（otherId === 2）
      if (otherId === 2) {
        await this.dispatchRemoteHelperTask({
          kind: 'qr',
          activity,
          activeId,
          accountKey: this.accountKey,
          title,
          signType,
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
                ...this.params,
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

            const faceContext = await this.resolveOptionalFaceContext(needFace);
            const qrRes = await QRCodeSign({
              ...this.params,
              activeId: targetActiveId,
              courseId: activity.courseId,
              classId: activity.classId,
              enc: enc || undefined,
              lat: preferredLoc.lat,
              lon: preferredLoc.lon,
              address: preferredLoc.address,
              name: this.realname,
              faceContext,
            });
            if (isSignSuccessResult(qrRes) && parsed?.isStaticQRCode) {
              this.triggerScoutRelay({
                activeId: targetActiveId,
                courseId: activity.courseId,
                classId: activity.classId,
                kind: 'qr_static',
                scoutAccountKey: this.accountKey,
                title,
                enc: enc || undefined,
                isStaticQRCode: true,
                activityCenter,
              });
            }
            return { result: qrRes, targetActiveId };
          },
        });
        return;
      }

      // 签到码签到（otherId === 5）
      if (otherId === 5) {
        const codeLength = Number(pptInfo?.numberCount) > 0 ? Number(pptInfo.numberCount) : undefined;
        await this.dispatchRemoteHelperTask({
          kind: 'password',
          activity,
          activeId,
          accountKey: this.accountKey,
          title,
          signType,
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
              ...this.params,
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

            const faceContext = await this.resolveOptionalFaceContext(needFace);
            const pwdRes = await GeneralSign({
              ...this.params,
              name: this.realname,
              activeId,
              courseId: activity.courseId,
              classId: activity.classId,
              signCode,
              location: optionalLocation,
              faceContext,
            });
            if (isSignSuccessResult(pwdRes)) {
              this.triggerScoutRelay({
                activeId,
                courseId: activity.courseId,
                classId: activity.classId,
                kind: 'password',
                scoutAccountKey: this.accountKey,
                title,
                signCode,
                activityCenter,
              });
            }
            return { result: pwdRes };
          },
        });
        return;
      }

      // 手势签到（otherId === 3）
      let prefetchedGestureCode: string | null = null;
      if (otherId === 3) {
        try {
          prefetchedGestureCode = await getGestureSignCode({ activeId, ...this.params });
        } catch {
          prefetchedGestureCode = null;
        }

        if (!prefetchedGestureCode) {
          await this.dispatchRemoteHelperTask({
            kind: 'gesture',
            activity,
            activeId,
            accountKey: this.accountKey,
            title,
            signType,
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
                ...this.params,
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

              const faceContext = await this.resolveOptionalFaceContext(needFace);
              const gestureRes = await GestureSign({
                ...this.params,
                name: this.realname,
                activeId,
                courseId: activity.courseId,
                classId: activity.classId,
                signCode: gestureCode,
                location: optionalLocation,
                faceContext,
              });
              if (isSignSuccessResult(gestureRes)) {
                this.triggerScoutRelay({
                  activeId,
                  courseId: activity.courseId,
                  classId: activity.classId,
                  kind: 'gesture',
                  scoutAccountKey: this.accountKey,
                  title,
                  gestureCode,
                  activityCenter,
                });
              }
              return { result: gestureRes };
            },
          });
          return;
        }
        console.log(blue(`[${formatTime()}] [手势] 已自动提取到手势码 (${prefetchedGestureCode})，准备直接提交`));
      }

      // 执行智能防首签与配置延时（结合活动剩余有效时间动态调节；<25 秒自动跳过延迟立即抢签防超时）
      const remainingSeconds = extractRemainingActivitySeconds(pptInfo);
      const isUrgentSign =
        remainingSeconds !== null && remainingSeconds < URGENT_REMAINING_THRESHOLD_SEC;

      const delaySeconds = Number(this.config.monitor?.delay) || 0;
      if (isUrgentSign) {
        console.log(
          yellow(
            `[${formatTime()}] [智能防首签] 活动剩余仅约 ${remainingSeconds} 秒 (<${URGENT_REMAINING_THRESHOLD_SEC}s)，自动跳过延迟立即抢签防超时！`
          )
        );
      } else if (delaySeconds > 0) {
        const safeDelaySec =
          remainingSeconds !== null ? Math.min(delaySeconds, Math.max(0, remainingSeconds - 15)) : delaySeconds;
        if (safeDelaySec > 0) {
          console.log(blue(`[${formatTime()}] 等待 ${safeDelaySec} 秒后执行${signType}...`));
          await sleepMs(safeDelaySec * 1000, signal);
          if (signal?.aborted) return;
        }
      }

      const signKind = mapToSignKind(otherId, ifphoto);
      const antiFirstDelayMs = computeAntiFirstPlaceDelayMs(
        activity.courseId,
        signKind,
        this.config.monitor?.antiFirstPlace,
        Math.random,
        { remainingSeconds }
      );
      if (antiFirstDelayMs > 0) {
        console.log(
          blue(`[${formatTime()}] [防首签] 拟真随机延迟 ${(antiFirstDelayMs / 1000).toFixed(1)} 秒后执行${signType}...`)
        );
        await sleepMs(antiFirstDelayMs, signal);
        if (signal?.aborted) return;
      }

      // 预签到
      const preSignStatus = await preSign({
        activeId,
        courseId: activity.courseId,
        classId: activity.classId,
        ...this.params,
      });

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
        this.onAuthFailure(`preSign 返回 403 FORBIDDEN (activeId=${activeId})`);
      } else if (preSignStatus === 'NO_PERMISSION') {
        result = '[预签]无权访问该活动或登录态已失效，已跳过提交';
        console.log(red(`[${formatTime()}] ${result}`));
        this.onAuthFailure(`preSign 返回 NO_PERMISSION (activeId=${activeId})`);
      } else if (needFace && !this.autoFaceSignEnabled) {
        result = '[face]活动开启人脸校验且已禁用自动人脸提交，请立即手动完成人脸签到';
        console.log(yellow(`[${formatTime()}] ${result}`));
      } else {
        const faceContext = await this.resolveOptionalFaceContext(needFace);

        switch (otherId) {
          case 4: {
            const presetAddress = this.config.monitor?.presetAddress;
            if (Array.isArray(presetAddress) && presetAddress.length > 0) {
              result = await LocationSign({
                name: this.realname,
                presetAddress,
                activeId,
                courseId: activity.courseId,
                classId: activity.classId,
                activityCenter,
                locationRange: pptInfo?.locationRange,
                faceContext,
                ...this.params,
              });
            } else if (this.config.monitor?.lon !== undefined && this.config.monitor?.lat !== undefined) {
              result = await LocationSign({
                name: this.realname,
                lon: String(this.config.monitor.lon),
                lat: String(this.config.monitor.lat),
                address: String(this.config.monitor.address || ''),
                activeId,
                courseId: activity.courseId,
                classId: activity.classId,
                activityCenter,
                locationRange: pptInfo?.locationRange,
                faceContext,
                ...this.params,
              });
            } else if (hasValidCenter) {
              result = await LocationSign({
                name: this.realname,
                presetAddress: [],
                activeId,
                courseId: activity.courseId,
                classId: activity.classId,
                activityCenter,
                locationRange: pptInfo?.locationRange,
                faceContext,
                ...this.params,
              });
            } else {
              result = '[位置]未配置位置参数预设，无法完成位置签到';
              console.log(red(`[${formatTime()}] ${result}`));
            }
            break;
          }
          case 3: {
            result = await GestureSign({
              name: this.realname,
              activeId,
              courseId: activity.courseId,
              classId: activity.classId,
              signCode: prefetchedGestureCode || undefined,
              location: optionalLocation,
              faceContext,
              ...this.params,
            });
            break;
          }
          case 0: {
            if (ifphoto === 1) {
              const resolvedPhoto = await resolvePhotoForSign(this.params);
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
                  name: this.realname,
                  activeId,
                  courseId: activity.courseId,
                  classId: activity.classId,
                  objectId: resolvedPhoto.objectId,
                  uploadedImage: resolvedPhoto.uploadedImage,
                  location: optionalLocation,
                  faceContext,
                  ...this.params,
                });
              }
            } else {
              result = await GeneralSign({
                name: this.realname,
                activeId,
                courseId: activity.courseId,
                classId: activity.classId,
                location: optionalLocation,
                faceContext,
                ...this.params,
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

      const safeResult =
        typeof result === 'string' && (result.includes('<html') || result.includes('<!DOCTYPE'))
          ? '[异常]接口返回网页内容，可能登录态已失效'
          : result;
      if (isAuthErrorText(safeResult)) {
        this.onAuthFailure(`签到结果异常 (${safeResult})`);
      }
      const rawRespForSentinel = extractRawSignResponseForSentinel(safeResult);
      if (rawRespForSentinel !== null) {
        this.protocolSentinel?.inspectSignResponse(rawRespForSentinel, 200, { activeId });
      }
      const outcome = classifySignOutcome(safeResult);
      const isSucceeded = outcome === 'SUCCESS' || outcome === 'ALREADY_SIGNED';

      if (outcome === 'RETRYABLE_FAILURE') {
        const count = (this.failCounts.get(failKey) || 0) + 1;
        this.failCounts.set(failKey, count);
        if (count < this.maxSignRetry) {
          console.log(
            yellow(
              `[${formatTime()}] [可重试失败] activeId=${activeId} 第 ${count}/${this.maxSignRetry} 次失败 (${safeResult || '空响应'})，将在下轮自动重试`
            )
          );
          return;
        }
      }

      // 拍照签到自动失败转同学拍照代签
      if (otherId === 0 && ifphoto === 1 && !isSucceeded && this.helperServer.isStarted()) {
        this.failCounts.delete(failKey);
        await this.dispatchRemoteHelperTask({
          kind: 'photo',
          activity,
          activeId,
          accountKey: this.accountKey,
          title,
          signType,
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
            const uploaded = await uploadPhotoBufferWithFallback(this.params, buffer);
            if (!uploaded?.objectId) {
              return { earlyFailure: '照片上传失败，请重新拍摄并提交' };
            }

            const preStatus = await runPreSign(activeId);
            if (preStatus !== 'READY') {
              return { result: '' };
            }

            const faceContext = await this.resolveOptionalFaceContext(needFace);
            const photoRes = await PhotoSign({
              name: this.realname,
              activeId,
              courseId: activity.courseId,
              classId: activity.classId,
              objectId: uploaded.objectId,
              uploadedImage: uploaded.uploadedImage,
              location: optionalLocation,
              faceContext,
              ...this.params,
            });
            return { result: photoRes };
          },
        });
        return;
      }

      const recordStatus = isSucceeded ? 'success' : 'failed';
      this.signedManager.markSigned(
        activeId,
        { status: recordStatus, result: safeResult },
        this.accountKey
      );
      this.failCounts.delete(failKey);

      if (isSucceeded) {
        console.log(green(`[${formatTime()}] 签到成功：activeId=${activeId} | 结果=${safeResult}`));
        if (outcome === 'SUCCESS') {
          this.schedulePostSignCheck({
            activeId,
            courseId: activity.courseId,
            classId: activity.classId,
            signType,
            title,
          });
        }
        if (otherId === 4) {
          this.triggerScoutRelay({
            activeId,
            courseId: activity.courseId,
            classId: activity.classId,
            kind: 'location',
            scoutAccountKey: this.accountKey,
            title,
            activityCenter,
          });
        } else if (otherId === 3 && prefetchedGestureCode) {
          this.triggerScoutRelay({
            activeId,
            courseId: activity.courseId,
            classId: activity.classId,
            kind: 'gesture',
            scoutAccountKey: this.accountKey,
            title,
            gestureCode: prefetchedGestureCode,
            activityCenter,
          });
        } else if (otherId === 0 && ifphoto === 0) {
          this.triggerScoutRelay({
            activeId,
            courseId: activity.courseId,
            classId: activity.classId,
            kind: 'general',
            scoutAccountKey: this.accountKey,
            title,
            activityCenter,
          });
        }
      } else {
        const diagnosis = diagnoseSignFailure(signType, safeResult);
        console.log(
          red(`[${formatTime()}] ✖ 签到失败（请尽快去学习通手动补签！）：activeId=${activeId} | 结果=${safeResult}`)
        );
        console.log(yellow(`[${formatTime()}] [失败诊断] ${diagnosis}`));
      }

      const emailSubject = buildEmailSubject(signType, safeResult);
      const emailLevel: NotifyLevel = isSucceeded ? 'success' : 'error';
      const locationActivityHint = otherId === 4 ? formatLocationActivityInfo(pptInfo) : null;
      const emailHint = !isSucceeded
        ? `${diagnoseSignFailure(signType, safeResult)}${locationActivityHint ? `（活动要求：${locationActivityHint}）` : ''}`
        : undefined;

      this.emitSignRecord({
        activeId,
        accountKey: this.accountKey,
        accountLabel: this.realname || this.accountKey,
        courseId: activity.courseId,
        classId: activity.classId,
        courseName: title,
        signType,
        signedAt: new Date().toISOString(),
        status: isSucceeded ? 'success' : 'failed',
        resultText: String(safeResult || ''),
        diagnosticHint: emailHint,
      });

      this.dispatchNotification({
        aid: activeId,
        uid: this.params._uid,
        realname: this.realname,
        level: emailLevel,
        hint: emailHint,
        subject: emailSubject,
        status: `${title} (${signType}) - ${safeResult}`,
      });
    } catch (err: any) {
      const count = (this.failCounts.get(failKey) || 0) + 1;
      this.failCounts.set(failKey, count);
      console.error(
        red(`[${formatTime()}] [签到异常] activeId=${activeId} 第 ${count} 次尝试失败:`),
        err?.message || err
      );
      if (count >= this.maxSignRetry) {
        const errMsg = `[异常]连续重试 ${this.maxSignRetry} 次仍失败: ${err?.message || err}`;
        this.signedManager.markSigned(
          activeId,
          { status: 'failed', result: errMsg },
          this.accountKey
        );
        // B11: 达到最大重试后立即释放 failCounts 键，防止 Map 无限增长
        this.failCounts.delete(failKey);
        console.error(red(`[${formatTime()}] activeId=${activeId} 已达最大重试次数，后续轮询将跳过`));
        this.emitSignRecord({
          activeId,
          accountKey: this.accountKey,
          accountLabel: this.realname || this.accountKey,
          courseId: activity.courseId,
          classId: activity.classId,
          courseName: activity.name || '签到活动',
          signType: '签到活动',
          signedAt: new Date().toISOString(),
          status: 'failed',
          resultText: errMsg,
          diagnosticHint: '连续多次自动签到发生网络或接口异常，请立即打开手机学习通确认并手动补签！',
        });
        this.dispatchNotification({
          aid: activeId,
          uid: this.params._uid,
          realname: this.realname,
          level: 'error',
          hint: '连续多次自动签到发生网络或接口异常，请立即打开手机学习通确认并手动补签！',
          subject: `【签到异常】${activity.name || '签到活动'}`,
          status: `${activity.name || '签到活动'} - ${errMsg}`,
        });
      }
    }
  }

  private notifyClassroomActivities(
    items: ClassroomActivity[] | undefined,
    course: CourseType
  ): void {
    if (!Array.isArray(items) || items.length === 0) return;
    const now = Date.now();
    // 清理超过 2 小时的去重缓存，防止常驻内存增长
    if (this.notifiedClassroomActivities.size > 300) {
      for (const [k, ts] of this.notifiedClassroomActivities.entries()) {
        if (now - ts >= 2 * 3600 * 1000) {
          this.notifiedClassroomActivities.delete(k);
        }
      }
    }

    for (const item of items) {
      const dedupeKey = `${this.accountKey}:${item.activeId}`;
      const lastSent = this.notifiedClassroomActivities.get(dedupeKey) || 0;
      if (now - lastSent < 2 * 3600 * 1000) continue;
      this.notifiedClassroomActivities.set(dedupeKey, now);

      const courseLabel = item.courseName || course.courseName || `课程 ${course.courseId}`;
      console.log(
        yellow(
          `[${formatTime()}] [随堂活动捕获] ${courseLabel} · ${item.typeLabel}「${item.name}」(activeId=${item.activeId})，仅强提醒不自动提交`
        )
      );
      this.onEvent?.('classroom_activity', {
        accountKey: this.accountKey,
        courseId: course.courseId,
        courseName: courseLabel,
        activeId: item.activeId,
        activeType: item.activeType,
        typeLabel: item.typeLabel,
        name: item.name,
        timestamp: now,
      });
      this.dispatchNotification({
        aid: item.activeId,
        uid: this.params._uid,
        realname: this.realname,
        level: 'warn',
        subject: `【随堂${item.typeLabel}】${courseLabel}`,
        status: `${courseLabel} 发起「${item.name}」（${item.typeLabel}），请立即打开手机学习通手动参与（系统不会盲目自动提交）`,
        hint: '系统已拦截非签到随堂活动，请亲自作答以防误选扣分。',
      });
    }
  }

  /**
   * B3: 执行单轮全课程巡检，发现新活动后通过 AsyncTaskRunner 非阻塞派发，
   * 主循环立即继续扫描后续课程，不再被单活动延时或拉隧道阻塞。
   */
  public async runSingleRound(
    courses: CourseType[],
    options: { isRunning?: () => boolean; onActivityOk?: () => void } = {}
  ): Promise<PollRoundStats> {
    const checkRunning = options.isRunning ?? (() => true);
    const stats: PollRoundStats = {
      dispatchedCount: 0,
      skippedSignedCount: 0,
      skippedInFlightCount: 0,
      failedCourseCount: 0,
      rateLimitedCount: 0,
      authFailed: false,
    };

    this.signedManager.prune();

    let consecutiveRateLimited = 0;

    for (let i = 0; i < courses.length; i++) {
      if (!checkRunning()) break;
      const course = courses[i];

      try {
        const skipIds = new Set(this.signedManager.getSignedIds(this.accountKey));
        const actResult = await getCourseActivities({
          course,
          skipActiveIds: skipIds,
          sentinel: this.protocolSentinel,
          ...this.params,
        });

        if (actResult.status === 'auth_failed') {
          stats.authFailed = true;
          this.onAuthFailure(`课程 ${course.courseId} 活动列表返回登录态失效/403`);
          break;
        } else if (actResult.status === 'rate_limited') {
          stats.rateLimitedCount += 1;
          consecutiveRateLimited += 1;
          this.scheduler?.recordRateLimit(course.courseId);
          console.log(yellow(`[${formatTime()}] [限流提示] 课程 ${course.courseId} 返回请求频繁，已独立退避并跳过本门课`));
          if (consecutiveRateLimited >= 3) {
            console.log(
              yellow(
                `[${formatTime()}] [全局限流熔断] 连续 ${consecutiveRateLimited} 门课触发限流，立即中止本轮剩余课程扫描，进入全局冷静期`
              )
            );
            break;
          }
        } else if (actResult.status === 'empty') {
          consecutiveRateLimited = 0;
          this.scheduler?.recordCourseOk(course.courseId);
          this.notifyClassroomActivities(actResult.classroomActivities, course);
        } else if (actResult.status === 'ok') {
          consecutiveRateLimited = 0;
          this.scheduler?.recordCourseOk(course.courseId);
          options.onActivityOk?.();
          this.notifyClassroomActivities(actResult.classroomActivities, course);
          if (actResult.activities.length > 0) {
            try {
              this.scheduleStore?.recordActivityHit(
                course.courseId,
                new Date(),
                actResult.activities[0]?.name
              );
            } catch {
              // 自学习热窗写入异常不阻断主巡检
            }
          }
          for (const activity of actResult.activities) {
            if (!checkRunning()) break;
            const activeId = String(activity.activeId);
            if (this.signedManager.isSigned(activeId, this.accountKey)) {
              stats.skippedSignedCount += 1;
              console.log(
                blue(`[${formatTime()}] [跳过] activeId=${activeId} (${activity.name || '签到'}) 已签过，继续查下一活动`)
              );
              continue;
            }
            if (this.scoutRelay?.isDispatched(this.accountKey, activeId)) {
              stats.skippedInFlightCount += 1;
              continue;
            }
            const taskKey = `${this.accountKey}:${activeId}`;
            const accepted = this.taskRunner.enqueue(taskKey, (signal) =>
              this.handleActivity({ ...activity, activeId }, signal)
            );
            if (accepted) {
              stats.dispatchedCount += 1;
            } else {
              stats.skippedInFlightCount += 1;
            }
          }
        }
      } catch (err: any) {
        stats.failedCourseCount += 1;
        console.log(
          yellow(
            `[${formatTime()}] [请求失败] 课程 ${course.courseId} 查询异常，跳过继续下一门: ${err?.message || err}`
          )
        );
      }

      if (i < courses.length - 1 && checkRunning() && this.courseIntervalMs > 0) {
        await sleepMs(this.courseIntervalMs);
      }
    }

    this.onEvent?.('poll_round', {
      accountKey: this.accountKey,
      coursesCount: courses.length,
      ...stats,
      timestamp: Date.now(),
    });

    return stats;
  }
}
