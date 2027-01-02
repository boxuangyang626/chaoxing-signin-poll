import fs from 'fs';
import path from 'path';
import {
  AI_PROVIDER_PRESETS,
  normalizeAiProviderId,
  resolveEffectiveAiConfig,
} from '../core/aiProvider';
import {
  DEFAULT_GEMINI_VISION_MODEL,
  GeminiVisionFetchImpl,
  parseScheduleFromImageWithAi,
} from '../core/aiScheduleVision';
import {
  AssistantIntakeRequest,
  AssistantMessageRequest,
  AssistantReply,
  AssistantRuntimeDeps,
  AssistantStateResponse,
  AssistantUndoResult,
  buildAssistantState,
  handleAssistantIntake,
  handleAssistantMessage,
  restoreUndoSnapshot,
} from '../core/assistantGuide';
import { AttendanceLedger, CourseAttendanceSummary } from '../core/attendanceLedger';
import {
  exportEncryptedDataDirBackup,
  GistFetchImpl,
  importEncryptedDataDirBackup,
  syncEncryptedBackupToPrivateGist,
} from '../core/backupSnapshot';
import { HomeworkRadar } from '../core/homeworkRadar';
import {
  buildPersistableUserFields,
  buildPollConfigFromUser,
  PollConfig,
  SignRecordCallbackPayload,
} from '../core/pollRunner';
import { processQuickIntake } from '../core/quickIntake';
import { PostSignVerifier, PostVerifyRecord } from '../core/postVerifier';
import { DriftAlert, ProtocolDriftSentinel } from '../core/protocolSentinel';
import { AdaptiveScheduler } from '../core/scheduler';
import { ScheduleReminderManager } from '../core/scheduleReminder';
import { SelfUpdater, SelfUpdateTriggerResult, SystemUpdateStatus } from '../core/selfUpdater';
import { SignedStoreManager } from '../core/stateStore';
import { getUserManualPayload, UserManualPayload } from '../core/userManual';
import { SignHelperServer } from '../helper/gateway';
import { validateGestureCode } from '../helper/taskStore';
import { NotifierHub } from '../notify/hub';
import {
  checkQRCodeExpired,
  checkSignCode,
  getCourseActivities,
  getPPTActiveInfo,
  preSign,
} from '../protocol/actions/activity';
import { GeneralSign, GestureSign } from '../protocol/actions/general';
import {
  ActivityCenterLocation,
  AddressItem,
  LocationSign,
  validateLocationCoords,
} from '../protocol/actions/location';
import { parseChaoxingQRCode, QRCodeSign } from '../protocol/actions/qrcode';
import {
  CourseTimeWindow,
  parseIcsSchedule,
  parseTimeStringToMinute,
  ScheduleStore,
} from '../protocol/actions/schedule';
import { getOrCreateDeviceProfile, resolveAccountKey } from '../protocol/chaoxingProtocol';
import {
  FaceSignContext,
  findLocalCustomFaceFile,
  resolveFaceImageForSign,
} from '../protocol/faceHelper';
import { classifySignOutcome, isSignSuccessResult } from '../protocol/signFeedback';
import { getStoredUser, storeUser } from '../utils/file';
import { maskPhone, maskSecret, maskUrlToken } from '../utils/redact';
import { getDataDir } from '../utils/storagePath';
import {
  AcademicRadarSnapshot,
  AccountLoginRequest,
  AccountLoginResult,
  ActiveHelperTaskItem,
  AttendanceRecordItem,
  BackupExportRequest,
  BackupExportResult,
  BackupImportRequest,
  BackupImportResult,
  ClearRecordResult,
  ConfigUpdateResult,
  DashboardAccountHealth,
  DashboardChannelHealth,
  DashboardDataProvider,
  DashboardEditableConfig,
  DashboardOverview,
  DashboardScheduleWindow,
  DiagnosticCheckItem,
  DiagnosticReport,
  IcsImportRequest,
  IcsImportResult,
  ImageScheduleImportRequest,
  ImageScheduleImportResult,
  KeepaliveTriggerResult,
  ManualSignRequest,
  ManualSignResult,
  QuickIntakeApiRequest,
  QuickIntakeApiResult,
  SentinelAlertItem,
  WidgetDdlItem,
  WidgetSummaryResponse,
} from './server';

export interface RuntimeAccountState {
  accountKey: string;
  phone: string;
  alias?: string;
  realname?: string;
  enabled: boolean;
  online: boolean;
  lastCheckAt?: string;
  lastSignAt?: string;
  statusText?: string;
  coursesCount?: number;
}

export interface RuntimeManagedAccount {
  accountKey: string;
  phone: string;
  realname: string;
  params: UserCookieType & { phone?: string };
  courses: CourseType[];
  config: PollConfig;
  online: boolean;
}

export interface RuntimeDashboardDeps {
  version: string;
  startedAt: number;
  primaryPhone?: string;
  getPrimaryPhone?: () => string;
  isRunning: () => boolean;
  getAccounts: () => RuntimeAccountState[];
  getPrimaryConfig: () => PollConfig;
  onConfigUpdated: (nextConfig: PollConfig) => void;
  signedManager: SignedStoreManager;
  helperServer: SignHelperServer;
  notifierHub: () => NotifierHub;
  scheduler: AdaptiveScheduler;
  scheduleStore: ScheduleStore;
  scheduleReminder?: ScheduleReminderManager;
  postVerifier: PostSignVerifier;
  protocolSentinel: ProtocolDriftSentinel;
  getRecentSignRecords: () => SignRecordCallbackPayload[];
  onSignRecord?: (record: SignRecordCallbackPayload) => void;
  triggerWakeScan?: () => void;
  getManagedAccounts?: () => RuntimeManagedAccount[];
  onAccountLogin?: (req: AccountLoginRequest) => Promise<AccountLoginResult>;
  aiVisionFetchImpl?: GeminiVisionFetchImpl;
  qrDecoderImpl?: (buf: Buffer) => string | null;
  getUpcomingDdls?: () => WidgetDdlItem[];
  homeworkRadar?: HomeworkRadar;
  attendanceLedger?: AttendanceLedger;
  gistFetchImpl?: GistFetchImpl;
  onBackupRestored?: (restoredFiles: string[]) => Promise<void> | void;
  testBarkSendImpl?: (serverUrl: string, deviceKey: string) => Promise<{ ok: boolean; message: string }>;
  selfUpdater?: SelfUpdater;
}

function isMaskedPlaceholder(value?: string | null): boolean {
  return typeof value === 'string' && value.includes('***');
}

function resolveUpdatedSecret(incoming: string | undefined, fallback: string): string {
  if (incoming === undefined) return fallback;
  const trimmed = String(incoming).trim();
  if (!trimmed || isMaskedPlaceholder(trimmed)) {
    return fallback;
  }
  return trimmed;
}

function resolveUpdatedRawSecret(incoming: string | undefined, fallback: string): string {
  if (incoming === undefined) return fallback;
  const raw = String(incoming);
  if (!raw || isMaskedPlaceholder(raw)) {
    return fallback;
  }
  return raw;
}

function formatMinuteToHHMM(minute: number): string {
  const clamped = Math.max(0, Math.min(1439, Math.round(minute)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function mapVerifyRecordStatus(
  verifyRec?: PostVerifyRecord
): { verifyStatus?: 'verified' | 'unverified' | 'failed' | 'skipped'; statusOverride?: 'verified' | 'warning' } {
  if (!verifyRec) return {};
  if (verifyRec.outcome === 'VERIFIED') {
    return { verifyStatus: 'verified', statusOverride: 'verified' };
  }
  if (verifyRec.outcome === 'FALSE_SUCCESS') {
    return { verifyStatus: 'failed', statusOverride: 'warning' };
  }
  return { verifyStatus: 'unverified' };
}

function mapDriftAlertToSentinelItem(alert: DriftAlert, index: number): SentinelAlertItem {
  const level: 'info' | 'warn' | 'error' =
    alert.severity === 'critical' ? 'error' : alert.severity === 'warn' ? 'warn' : 'info';
  const titleMap: Record<DriftAlert['kind'], string> = {
    UNKNOWN_PPT_FIELD: '检测到活动详情新增未知字段',
    UNKNOWN_OTHER_ID: '检测到未知签到类型 (otherId)',
    UNKNOWN_SIGN_RESPONSE: '签到接口返回未知响应文本',
    UNEXPECTED_REDIRECT: 'JSON 接口出现异常 3xx 重定向',
    UNEXPECTED_HTML_BODY: 'JSON 接口返回异常 HTML 页面',
  };
  const suggestionMap: Record<DriftAlert['kind'], string> = {
    UNKNOWN_PPT_FIELD: '超星可能正在灰度下发新协议字段，请关注近期签到落库核验结果。',
    UNKNOWN_OTHER_ID: '超星可能新增了签到类型，遇到此类活动请及时手动补签。',
    UNKNOWN_SIGN_RESPONSE: '服务端返回文本不在已知白名单中，请检查登录态或核实签到记录。',
    UNEXPECTED_REDIRECT: '登录态可能已失效或遭遇风控拦截，请检查网络并重新登录刷新凭证。',
    UNEXPECTED_HTML_BODY: '接口返回网页而非 JSON，请确认未开启海外代理节点并检查登录状态。',
  };

  return {
    id: `${alert.fingerprint}_${alert.detectedAt}_${index}`,
    level,
    code: alert.kind,
    title: titleMap[alert.kind] || alert.kind,
    summary: alert.summary,
    endpoint: typeof alert.details.endpoint === 'string' ? alert.details.endpoint : undefined,
    detectedAt: new Date(alert.detectedAt).toISOString(),
    suggestion: suggestionMap[alert.kind],
  };
}

function convertScheduleWindowsToDashboard(
  configWindows?: ScheduleWindow[],
  storeWindows?: CourseTimeWindow[]
): DashboardScheduleWindow[] {
  if (Array.isArray(configWindows) && configWindows.length > 0) {
    return configWindows.map((w) => ({
      days: [...w.days],
      start: w.start,
      end: w.end,
      ...(w.courseId ? { courseId: String(w.courseId).trim() } : {}),
      courseName: w.courseName,
      ...(w.weeks !== undefined && String(w.weeks).trim() !== '' ? { weeks: w.weeks } : {}),
    }));
  }
  const manual = (storeWindows || []).filter((w) => w.source === 'manual');
  if (manual.length === 0) return [];
  const grouped = new Map<string, DashboardScheduleWindow>();
  for (const win of manual) {
    const start = formatMinuteToHHMM(win.startMinute);
    const end = formatMinuteToHHMM(win.endMinute);
    const realCourseId =
      win.courseId && !String(win.courseId).startsWith('manual_') && win.courseId !== '*'
        ? String(win.courseId).trim()
        : '';
    const weeksKey = Array.isArray(win.weeks) ? win.weeks.join(',') : String(win.weeks || '').trim();
    const key = `${start}|${end}|${realCourseId}|${win.courseName || ''}|${weeksKey}`;
    const existing = grouped.get(key);
    if (existing) {
      if (!existing.days.includes(win.weekday)) {
        existing.days.push(win.weekday);
        existing.days.sort((a, b) => a - b);
      }
    } else {
      grouped.set(key, {
        days: [win.weekday],
        start,
        end,
        ...(realCourseId ? { courseId: realCourseId } : {}),
        courseName: win.courseName,
        ...(weeksKey ? { weeks: win.weeks } : {}),
      });
    }
  }
  return Array.from(grouped.values());
}

export function createRuntimeDashboardProvider(deps: RuntimeDashboardDeps): DashboardDataProvider {
  let backupExportCount = 0;
  let fallbackSelfUpdater: SelfUpdater | null = null;
  const getSelfUpdater = (): SelfUpdater => {
    if (deps.selfUpdater) return deps.selfUpdater;
    if (!fallbackSelfUpdater) {
      fallbackSelfUpdater = new SelfUpdater({ version: deps.version });
    }
    return fallbackSelfUpdater;
  };

  const resolvePrimaryPhone = (): string => {
    const dynamicPhone = deps.getPrimaryPhone ? deps.getPrimaryPhone() : '';
    return String(dynamicPhone || deps.primaryPhone || '').trim();
  };

  const buildMergedRecords = (): AttendanceRecordItem[] => {
    const recentList = deps.getRecentSignRecords();
    const verifyList = deps.postVerifier.getRecentRecords(200);
    const verifyMap = new Map<string, PostVerifyRecord>();
    for (const vr of verifyList) {
      verifyMap.set(`${vr.accountKey}:${vr.activeId}`, vr);
    }

    const byKey = new Map<string, AttendanceRecordItem>();
    for (const rec of recentList) {
      const k = `${rec.accountKey}:${rec.activeId}`;
      const vr = verifyMap.get(k);
      const mapped = mapVerifyRecordStatus(vr);
      const finalStatus =
        rec.status === 'success' && mapped.statusOverride
          ? mapped.statusOverride
          : rec.status;
      byKey.set(k, {
        activeId: rec.activeId,
        accountKey: rec.accountKey,
        accountLabel: rec.accountLabel,
        courseName: rec.courseName,
        signType: rec.signType,
        signedAt: rec.signedAt,
        status: finalStatus,
        verifyStatus: mapped.verifyStatus ?? (rec.status === 'success' ? 'unverified' : 'skipped'),
        resultText: rec.resultText,
        diagnosticHint:
          vr?.outcome === 'FALSE_SUCCESS'
            ? '签后二次核验发现服务端仍为未签状态（假成功），请立即手动补签！'
            : rec.diagnosticHint,
        canClear: true,
      });
    }

    if (deps.attendanceLedger) {
      for (const entry of deps.attendanceLedger.getRecentEntries(200)) {
        const k = `${entry.accountKey}:${entry.activeId}`;
        if (byKey.has(k)) continue;
        byKey.set(k, {
          activeId: entry.activeId,
          accountKey: entry.accountKey,
          accountLabel: entry.accountLabel,
          courseName: entry.courseName,
          signType: entry.signType,
          signedAt: entry.signedAt,
          status: entry.status,
          verifyStatus:
            entry.verifyOutcome === 'VERIFIED'
              ? 'verified'
              : entry.verifyOutcome === 'FALSE_SUCCESS'
                ? 'failed'
                : 'skipped',
          resultText: entry.resultText,
          diagnosticHint: entry.diagnosticHint,
          canClear: true,
        });
      }
    }

    const snapshot = deps.signedManager.getSnapshot();
    for (const [storeKey, entry] of Object.entries(snapshot)) {
      const sep = storeKey.indexOf(':');
      const accountKey = sep > 0 ? storeKey.slice(0, sep) : 'default';
      const activeId = sep > 0 ? storeKey.slice(sep + 1) : storeKey;
      const mergedKey = `${accountKey}:${activeId}`;
      if (byKey.has(mergedKey)) continue;

      const vr = verifyMap.get(mergedKey);
      const mapped = mapVerifyRecordStatus(vr);
      const baseStatus =
        entry.status === 'failed'
          ? 'failed'
          : entry.status === 'fallback'
            ? 'pending'
            : 'success';
      byKey.set(mergedKey, {
        activeId,
        accountKey,
        accountLabel: accountKey,
        courseName: '历史签到记录',
        signType: '签到活动',
        signedAt: new Date(entry.signedAt).toISOString(),
        status: baseStatus === 'success' && mapped.statusOverride ? mapped.statusOverride : baseStatus,
        verifyStatus: mapped.verifyStatus ?? 'skipped',
        resultText: entry.result || '已完成',
        canClear: true,
      });
    }

    return Array.from(byKey.values()).sort(
      (a, b) => Date.parse(b.signedAt) - Date.parse(a.signedAt)
    );
  };

  return {
    getOverview(): DashboardOverview {
      const now = new Date();
      const schedulerSnap = deps.scheduler.getStatusSnapshot(now);
      const postStats = deps.postVerifier.getStats();
      const sentinelAlerts = deps.protocolSentinel.getRecentAlerts(50);
      const records = buildMergedRecords();

      const accounts: DashboardAccountHealth[] = deps.getAccounts().map((acc) => {
        const profile = getOrCreateDeviceProfile(acc.accountKey);
        const clientIdBound = Boolean(profile.clientId);
        const health = !acc.enabled
          ? 'unknown'
          : !acc.online
            ? 'error'
            : clientIdBound
              ? 'ok'
              : 'warn';
        return {
          accountKey: acc.accountKey,
          alias: acc.alias || acc.realname,
          phoneMasked: maskPhone(acc.phone),
          enabled: acc.enabled,
          online: acc.online,
          clientIdBound,
          lastCheckAt: acc.lastCheckAt,
          lastSignAt: acc.lastSignAt,
          statusText: acc.statusText || (acc.online ? '运行中' : '凭证异常'),
          health,
        };
      });

      const hubHealth = deps.notifierHub().getChannelHealth();
      const channels: DashboardChannelHealth[] = hubHealth.map((ch) => ({
        channel: ch.channel,
        enabled: ch.enabled,
        healthy: ch.enabled && (ch.lastOk === null || ch.lastOk === true),
        lastSuccessAt: ch.lastSentAt && ch.lastOk ? new Date(ch.lastSentAt).toISOString() : undefined,
        lastError: ch.lastError || undefined,
        detail:
          ch.totalCount > 0
            ? `成功 ${ch.successCount}/${ch.totalCount}${ch.lastLatencyMs !== null ? ` · ${ch.lastLatencyMs}ms` : ''}`
            : ch.enabled
              ? '已启用待命'
              : '未启用',
      }));

      const tunnelHealth = deps.helperServer.getTunnelHealth();
      const endpoint = deps.helperServer.getPublicEndpoint();
      const tunnel = {
        activeProvider: tunnelHealth?.activeProvider || endpoint.source || 'lan',
        connected: Boolean(endpoint.isPublic),
        latencyMs: null,
        publicUrlMasked: endpoint.isPublic ? maskUrlToken(endpoint.baseUrl) : undefined,
        standbyProviders: tunnelHealth
          ? tunnelHealth.providers
            .filter((p) => p.name !== tunnelHealth.activeProvider)
            .map((p) => `${p.name}(${p.status})`)
          : [],
        lastSwitchAt: tunnelHealth?.lastFailoverAt
          ? new Date(tunnelHealth.lastFailoverAt).toISOString()
          : undefined,
      };

      const totalAttempts = records.length;
      const successCount = records.filter(
        (r) => r.status === 'success' || r.status === 'verified'
      ).length;
      const failedCount = records.filter(
        (r) => r.status === 'failed' || r.status === 'warning'
      ).length;
      const attendanceRate =
        totalAttempts > 0 ? Number(((successCount / totalAttempts) * 100).toFixed(1)) : 100;

      const hotWin = schedulerSnap.activeWindows[0];
      const hotCourseName = hotWin?.courseName || (hotWin?.courseId ? `课程 ${hotWin.courseId}` : null);
      const keepaliveRemainingSec = deps.scheduler.getKeepaliveRemainingSec(now.getTime());
      const keepaliveUntil =
        keepaliveRemainingSec > 0 ? now.getTime() + keepaliveRemainingSec * 1000 : null;

      let scheduleReminderView;
      if (deps.scheduleReminder) {
        const primaryCfg = deps.getPrimaryConfig();
        const managed = deps.getManagedAccounts ? deps.getManagedAccounts() : [];
        const allCoursesMap = new Map<string, { courseId: string; courseName?: string }>();
        for (const acc of managed) {
          for (const c of acc.courses || []) {
            const cid = String(c.courseId || '').trim();
            if (!cid) continue;
            if (!allCoursesMap.has(cid) || (c.courseName && !allCoursesMap.get(cid)?.courseName)) {
              allCoursesMap.set(cid, { courseId: cid, courseName: c.courseName });
            }
          }
        }
        const evalRes = deps.scheduleReminder.evaluate({
          strictScheduleMode: Boolean(primaryCfg.schedule?.strictScheduleMode),
          termStartDate: primaryCfg.schedule?.termStartDate,
          courseWhitelist: primaryCfg.schedule?.courseWhitelist,
          courses: Array.from(allCoursesMap.values()),
          windows: deps.scheduler.getAllWindows(),
          now,
        });
        scheduleReminderView = {
          active: evalRes.active,
          reason: evalRes.reason,
          title: evalRes.title,
          message: evalRes.message,
          unscheduledCourses: evalRes.unscheduledCourses,
          snoozedUntilMs: evalRes.snoozedUntilMs,
        };
      }

      return {
        version: deps.version,
        running: deps.isRunning(),
        startedAt: new Date(deps.startedAt).toISOString(),
        uptimeSec: Math.max(0, Math.floor((Date.now() - deps.startedAt) / 1000)),
        schedulerMode: schedulerSnap.mode,
        strictIdle: schedulerSnap.strictIdle,
        hotCourseName,
        nextWindow: schedulerSnap.nextWindow,
        nextPollAt: schedulerSnap.nextRunAt,
        pollIntervalSec:
          schedulerSnap.lastDelayMs !== null
            ? Math.round(schedulerSnap.lastDelayMs / 1000)
            : undefined,
        keepaliveUntil,
        ...(scheduleReminderView ? { scheduleReminder: scheduleReminderView } : {}),
        accounts,
        channels,
        tunnel,
        stats: {
          totalAttempts,
          successCount,
          failedCount,
          attendanceRate,
          verifiedCount: postStats.verified,
          complianceChecks:
            postStats.verified + postStats.falseSuccess + postStats.inconclusive,
          activeAlerts: sentinelAlerts.length + postStats.falseSuccess,
        },
      };
    },

    getAttendanceRecords(): AttendanceRecordItem[] {
      return buildMergedRecords();
    },

    getSentinelAlerts(): SentinelAlertItem[] {
      const alerts = deps.protocolSentinel.getRecentAlerts(50);
      const items = alerts.map((a, idx) => mapDriftAlertToSentinelItem(a, idx));

      const falseSuccessList = deps.postVerifier
        .getRecentRecords(50)
        .filter((r) => r.outcome === 'FALSE_SUCCESS');
      for (const rec of falseSuccessList) {
        items.push({
          id: `false_success_${rec.key}_${rec.verifiedAt}`,
          level: 'error',
          code: 'POST_VERIFY_FALSE_SUCCESS',
          title: '签后二次核验检出假成功（静默丢单）',
          summary: `${rec.title || rec.activeId} (${rec.signType}) 签到提交返回成功，但 ${Math.round(rec.delayMs / 1000)}s 后反查仍为未签状态`,
          detectedAt: new Date(rec.verifiedAt).toISOString(),
          suggestion: '请立即打开手机学习通核实该活动并手动补签。',
        });
      }

      return items.sort((a, b) => Date.parse(b.detectedAt) - Date.parse(a.detectedAt));
    },

    getConfig(): DashboardEditableConfig {
      const cfg = deps.getPrimaryConfig();
      const barkCfg = cfg.notifications?.bark || cfg.bark;
      const webhooks = cfg.notifications?.webhooks || (cfg.webhook ? [cfg.webhook] : []);
      const anti = cfg.monitor?.antiFirstPlace;

      const managed = deps.getManagedAccounts ? deps.getManagedAccounts() : [];
      const availableCourseMap = new Map<string, { courseId: string; classId: string; courseName: string }>();
      for (const acc of managed) {
        for (const c of acc.courses || []) {
          const cid = String(c.courseId || '').trim();
          if (!cid) continue;
          const prev = availableCourseMap.get(cid);
          const cname = String(c.courseName || '').trim();
          if (!prev) {
            availableCourseMap.set(cid, {
              courseId: cid,
              classId: String(c.classId || ''),
              courseName: cname || `课程 ${cid}`,
            });
          } else if (cname && prev.courseName === `课程 ${cid}`) {
            prev.courseName = cname;
          }
        }
      }

      return {
        presetAddress: Array.isArray(cfg.monitor?.presetAddress)
          ? cfg.monitor.presetAddress.map((p) => ({
            lon: String(p.lon || ''),
            lat: String(p.lat || ''),
            address: String(p.address || ''),
          }))
          : [],
        signDelaySec: Number(cfg.monitor?.delay) || 0,
        antiFirstEnabled: Boolean(anti?.enabled),
        antiFirstMinSec: Number(anti?.minSeconds) || 8,
        antiFirstMaxSec: Number(anti?.maxSeconds) || 25,
        multiAccountEnabled: Boolean(cfg.multiAccount?.enabled),
        multiAccountStaggerMinSec: Number(cfg.multiAccount?.staggerMinSec) || 3,
        multiAccountStaggerMaxSec: Number(cfg.multiAccount?.staggerMaxSec) || 18,
        scheduleEnabled: cfg.schedule?.enabled ?? true,
        strictScheduleMode: Boolean(cfg.schedule?.strictScheduleMode),
        termStartDate: cfg.schedule?.termStartDate || '',
        courseWhitelist: Array.isArray(cfg.schedule?.courseWhitelist)
          ? cfg.schedule.courseWhitelist.map((id) => String(id).trim()).filter(Boolean)
          : [],
        availableCourses: Array.from(availableCourseMap.values()),
        activeIntervalSec: cfg.schedule?.activeIntervalSec ?? 6,
        idleIntervalSec: cfg.schedule?.idleIntervalSec ?? 65,
        scheduleWindows: convertScheduleWindowsToDashboard(
          cfg.schedule?.windows,
          deps.scheduleStore.getWindows()
        ),
        bark: {
          enabled: Boolean(barkCfg?.enabled),
          serverUrl: barkCfg?.serverUrl || 'https://api.day.app',
          deviceKeyMasked: barkCfg?.deviceKey
            ? maskSecret(barkCfg.deviceKey, 3, 3)
            : barkCfg?.pushUrl
              ? maskUrlToken(barkCfg.pushUrl)
              : '',
          group: barkCfg?.group || 'chaoxing-signin',
          sound: barkCfg?.sound,
        },
        mail: {
          enabled: Boolean(cfg.mailing?.enabled),
          host: cfg.mailing?.host || '',
          port: cfg.mailing?.port || 465,
          ssl: cfg.mailing?.ssl ?? true,
          userMasked: cfg.mailing?.user ? maskSecret(cfg.mailing.user, 2, 4) : '',
          toMasked: cfg.mailing?.to ? maskSecret(cfg.mailing.to, 2, 4) : '',
        },
        webhooks: webhooks.map((wh) => ({
          enabled: Boolean(wh.enabled),
          provider: wh.provider || 'custom',
          urlMasked: wh.url ? maskUrlToken(wh.url) : '',
          hasSecret: Boolean(wh.secret),
        })),
        ai: (() => {
          const eff = resolveEffectiveAiConfig(cfg.ai);
          const apiKeyMasked = eff.apiKey
            ? `${maskSecret(eff.apiKey, 4, 4)}${eff.apiKeySource === 'env' ? ' (env)' : ''}`
            : '';
          const geminiKeyRaw = cfg.ai?.geminiApiKey || process.env.GEMINI_API_KEY || '';
          return {
            provider: eff.provider,
            baseUrl: eff.baseUrl,
            chatModel: eff.chatModel,
            visionModel: eff.visionModel,
            hasApiKey: Boolean(eff.apiKey),
            apiKeyMasked,
            hasGeminiApiKey: Boolean(geminiKeyRaw),
            geminiApiKeyMasked: cfg.ai?.geminiApiKey
              ? maskSecret(cfg.ai.geminiApiKey, 4, 4)
              : process.env.GEMINI_API_KEY
                ? `${maskSecret(process.env.GEMINI_API_KEY, 4, 4)} (env)`
                : '',
            geminiModel: cfg.ai?.geminiModel || DEFAULT_GEMINI_VISION_MODEL,
          };
        })(),
        homeworkRadarEnabled: cfg.homeworkRadar?.enabled ?? true,
        imWatcherEnabled: Boolean(cfg.imWatcher?.enabled),
      };
    },

    async updateConfig(patch: Partial<DashboardEditableConfig>): Promise<ConfigUpdateResult> {
      const current = deps.getPrimaryConfig();
      const next: PollConfig = JSON.parse(JSON.stringify(current));

      if (patch.presetAddress !== undefined) {
        next.monitor.presetAddress = patch.presetAddress.map((p) => ({
          lon: String(p.lon).trim(),
          lat: String(p.lat).trim(),
          address: String(p.address).trim(),
        }));
      }

      if (patch.signDelaySec !== undefined) {
        next.monitor.delay = Number(patch.signDelaySec) || 0;
      }

      if (
        patch.antiFirstEnabled !== undefined ||
        patch.antiFirstMinSec !== undefined ||
        patch.antiFirstMaxSec !== undefined
      ) {
        const prevAnti = next.monitor.antiFirstPlace || {
          enabled: false,
          minSeconds: 8,
          maxSeconds: 25,
        };
        next.monitor.antiFirstPlace = {
          ...prevAnti,
          enabled: patch.antiFirstEnabled ?? prevAnti.enabled,
          minSeconds: patch.antiFirstMinSec ?? prevAnti.minSeconds,
          maxSeconds: patch.antiFirstMaxSec ?? prevAnti.maxSeconds,
        };
      }

      if (
        patch.multiAccountEnabled !== undefined ||
        patch.multiAccountStaggerMinSec !== undefined ||
        patch.multiAccountStaggerMaxSec !== undefined
      ) {
        const prevMulti = next.multiAccount || {};
        next.multiAccount = {
          ...prevMulti,
          enabled: patch.multiAccountEnabled ?? prevMulti.enabled,
          staggerMinSec: patch.multiAccountStaggerMinSec ?? prevMulti.staggerMinSec,
          staggerMaxSec: patch.multiAccountStaggerMaxSec ?? prevMulti.staggerMaxSec,
        };
      }

      if (
        patch.scheduleEnabled !== undefined ||
        patch.strictScheduleMode !== undefined ||
        patch.termStartDate !== undefined ||
        patch.courseWhitelist !== undefined ||
        patch.activeIntervalSec !== undefined ||
        patch.idleIntervalSec !== undefined ||
        patch.scheduleWindows !== undefined
      ) {
        const prevSchedule = next.schedule || { enabled: true };
        const normalizedWhitelist =
          patch.courseWhitelist !== undefined
            ? Array.from(
              new Set(
                patch.courseWhitelist
                  .map((id) => String(id || '').trim())
                  .filter(Boolean)
              )
            )
            : prevSchedule.courseWhitelist;

        const cleanedTermStartDate =
          patch.termStartDate !== undefined
            ? String(patch.termStartDate || '').trim() || undefined
            : prevSchedule.termStartDate;

        next.schedule = {
          ...prevSchedule,
          enabled: patch.scheduleEnabled ?? prevSchedule.enabled,
          strictScheduleMode: patch.strictScheduleMode ?? prevSchedule.strictScheduleMode ?? false,
          ...(cleanedTermStartDate ? { termStartDate: cleanedTermStartDate } : {}),
          courseWhitelist: normalizedWhitelist,
          activeIntervalSec: patch.activeIntervalSec ?? prevSchedule.activeIntervalSec,
          idleIntervalSec: patch.idleIntervalSec ?? prevSchedule.idleIntervalSec,
          windows: patch.scheduleWindows
            ? patch.scheduleWindows.map((w) => {
              const cid = String(w.courseId || '').trim();
              const hasWeeks =
                w.weeks !== undefined &&
                (Array.isArray(w.weeks) ? w.weeks.length > 0 : String(w.weeks).trim() !== '');
              return {
                days: [...w.days],
                start: w.start,
                end: w.end,
                ...(cid ? { courseId: cid } : {}),
                courseName: w.courseName,
                ...(hasWeeks ? { weeks: w.weeks } : {}),
              };
            })
            : prevSchedule.windows,
        };
        if (patch.termStartDate !== undefined && !cleanedTermStartDate) {
          delete next.schedule.termStartDate;
        }

        if (patch.scheduleWindows) {
          const manualEntries: Array<Omit<CourseTimeWindow, 'source'>> = [];
          patch.scheduleWindows.forEach((win, idx) => {
            const startMinute = parseTimeStringToMinute(win.start);
            const endMinute = parseTimeStringToMinute(win.end);
            if (startMinute === null || endMinute === null || endMinute <= startMinute) return;
            const boundCourseId = String(win.courseId || '').trim();
            const hasWeeks =
              win.weeks !== undefined &&
              (Array.isArray(win.weeks) ? win.weeks.length > 0 : String(win.weeks).trim() !== '');
            for (const day of win.days) {
              manualEntries.push({
                courseId: boundCourseId || `manual_${idx + 1}`,
                courseName: win.courseName || (boundCourseId ? `课程 ${boundCourseId}` : `手动热窗#${idx + 1}`),
                weekday: day,
                startMinute,
                endMinute,
                ...(hasWeeks ? { weeks: win.weeks } : {}),
              });
            }
          });
          deps.scheduleStore.setManualWindows(manualEntries);
        }
      }

      if (patch.bark !== undefined) {
        const prevBark = next.notifications?.bark || next.bark || { enabled: false, deviceKey: '' };
        const rawIncomingKey = String(patch.bark.deviceKey || '').trim();
        const hasFreshKey = Boolean(rawIncomingKey) && !isMaskedPlaceholder(rawIncomingKey);
        const rawIncomingPushUrl = String(patch.bark.pushUrl || '').trim();
        const hasFreshPushUrl = Boolean(rawIncomingPushUrl) && !isMaskedPlaceholder(rawIncomingPushUrl);
        const updatedBark: BarkConfig = {
          ...prevBark,
          enabled: Boolean(patch.bark.enabled),
          serverUrl: patch.bark.serverUrl || prevBark.serverUrl || 'https://api.day.app',
          deviceKey: hasFreshKey ? rawIncomingKey : prevBark.deviceKey || '',
          group: patch.bark.group ?? prevBark.group,
          sound: patch.bark.sound ?? prevBark.sound,
        };
        if (hasFreshKey) {
          delete updatedBark.pushUrl;
        } else if (hasFreshPushUrl) {
          updatedBark.pushUrl = rawIncomingPushUrl;
        }
        next.bark = updatedBark;
        next.notifications = {
          ...(next.notifications || {}),
          bark: updatedBark,
        };
      }

      if (patch.mail !== undefined) {
        const prevMail = next.mailing || {
          enabled: false,
          host: '',
          ssl: true,
          port: 465,
          user: '',
          pass: '',
          to: '',
        };
        next.mailing = {
          ...prevMail,
          enabled: Boolean(patch.mail.enabled),
          host: patch.mail.host !== undefined ? String(patch.mail.host).trim() : prevMail.host,
          port: patch.mail.port !== undefined ? Number(patch.mail.port) || 465 : prevMail.port,
          ssl: patch.mail.ssl !== undefined ? Boolean(patch.mail.ssl) : prevMail.ssl,
          user: resolveUpdatedSecret(patch.mail.user, prevMail.user),
          pass: resolveUpdatedRawSecret(patch.mail.pass, prevMail.pass),
          to: resolveUpdatedSecret(patch.mail.to, prevMail.to),
        };
      }

      if (Array.isArray(patch.webhooks)) {
        const prevWebhooks = next.notifications?.webhooks || (next.webhook ? [next.webhook] : []);
        const updatedWebhooks: WebhookConfig[] = patch.webhooks.map((wh, idx) => {
          const prev = prevWebhooks[idx];
          const url = resolveUpdatedSecret(wh.url, prev?.url || '');
          const secret = resolveUpdatedRawSecret(wh.secret, prev?.secret || '');
          const item: WebhookConfig = {
            ...(prev || {}),
            enabled: Boolean(wh.enabled),
            provider: (wh.provider as WebhookConfig['provider']) || prev?.provider || 'custom',
            url,
          };
          if (secret) {
            item.secret = secret;
          } else {
            delete item.secret;
          }
          return item;
        });
        next.webhook = updatedWebhooks[0];
        next.notifications = {
          ...(next.notifications || {}),
          webhooks: updatedWebhooks,
        };
      }

      if (patch.ai !== undefined) {
        const prevAi = next.ai || {};
        const nextProvider =
          normalizeAiProviderId(patch.ai.provider) ||
          normalizeAiProviderId(prevAi.provider) ||
          (patch.ai.geminiApiKey || prevAi.geminiApiKey ? 'gemini' : 'zhipu');
        const preset = AI_PROVIDER_PRESETS[nextProvider];
        const nextAi: AiConfig = {
          ...prevAi,
          provider: nextProvider,
          baseUrl:
            patch.ai.baseUrl !== undefined
              ? String(patch.ai.baseUrl || '').trim() || preset.defaultBaseUrl
              : prevAi.baseUrl || preset.defaultBaseUrl,
          chatModel:
            patch.ai.chatModel !== undefined
              ? String(patch.ai.chatModel || '').trim() || preset.defaultChatModel
              : prevAi.chatModel || preset.defaultChatModel,
          visionModel:
            patch.ai.visionModel !== undefined
              ? String(patch.ai.visionModel || '').trim() || preset.defaultVisionModel
              : prevAi.visionModel || preset.defaultVisionModel,
          geminiModel:
            patch.ai.geminiModel !== undefined
              ? String(patch.ai.geminiModel || '').trim() || DEFAULT_GEMINI_VISION_MODEL
              : prevAi.geminiModel || DEFAULT_GEMINI_VISION_MODEL,
        };

        if (patch.ai.clearApiKey || patch.ai.clearGeminiApiKey) {
          delete nextAi.apiKey;
          if (patch.ai.clearGeminiApiKey || nextProvider === 'gemini') {
            delete nextAi.geminiApiKey;
          }
        } else {
          if (patch.ai.apiKey !== undefined) {
            const incoming = String(patch.ai.apiKey || '').trim();
            if (incoming && !isMaskedPlaceholder(incoming)) {
              nextAi.apiKey = incoming;
              if (nextProvider === 'gemini') {
                nextAi.geminiApiKey = incoming;
              }
            }
          }
          if (patch.ai.geminiApiKey !== undefined) {
            const incomingGemini = String(patch.ai.geminiApiKey || '').trim();
            if (incomingGemini && !isMaskedPlaceholder(incomingGemini)) {
              nextAi.geminiApiKey = incomingGemini;
              if (nextProvider === 'gemini' && !patch.ai.apiKey) {
                nextAi.apiKey = incomingGemini;
              }
            }
          }
        }
        next.ai = nextAi;
      }

      if (patch.homeworkRadarEnabled !== undefined) {
        next.homeworkRadar = {
          ...(next.homeworkRadar || {}),
          enabled: Boolean(patch.homeworkRadarEnabled),
        };
      }

      if (patch.imWatcherEnabled !== undefined) {
        next.imWatcher = {
          ...(next.imWatcher || {}),
          enabled: Boolean(patch.imWatcherEnabled),
        };
      }

      // 原子写入独立 DATA_DIR/storage.json，绝不触碰旧 apps/server/build/configs/storage.json
      const activePrimaryPhone = resolvePrimaryPhone();
      if (activePrimaryPhone) {
        const stored = getStoredUser(activePrimaryPhone);
        storeUser(activePrimaryPhone, {
          ...(stored || {}),
          phone: activePrimaryPhone,
          ...buildPersistableUserFields(next),
        });
      }

      deps.onConfigUpdated(next);
      return {
        ok: true,
        message: activePrimaryPhone
          ? '配置已原子保存至 data/storage.json 并实时生效'
          : '配置已在内存生效（请先在「设置 -> 账号登录」登录超星账号以持久落盘）',
      };
    },

    async clearSignedRecord(activeId: string, accountKey?: string): Promise<ClearRecordResult> {
      const removed = deps.signedManager.clearRecord(activeId, accountKey);
      if (removed) {
        return { ok: true, message: `已清除活动 ${activeId} 的本地已签缓存，下轮可重新检测` };
      }
      return { ok: false, message: `未找到活动 ${activeId} 对应的本地缓存记录` };
    },

    snoozeScheduleReminder(days = 7): { ok: boolean; snoozedUntilMs: number; message: string } {
      const safeDays = Math.max(1, Math.min(30, Math.round(Number(days) || 7)));
      const until = deps.scheduleReminder
        ? deps.scheduleReminder.snooze(safeDays)
        : Date.now() + safeDays * 24 * 60 * 60 * 1000;
      return {
        ok: true,
        snoozedUntilMs: until,
        message: `已静音课表提醒 ${safeDays} 天`,
      };
    },

    async runDiagnostics(): Promise<DiagnosticReport> {
      const checks: DiagnosticCheckItem[] = [];
      const cfg = deps.getPrimaryConfig();
      const accounts = deps.getAccounts();

      // 1. 坐标自检
      const presets = Array.isArray(cfg.monitor?.presetAddress) ? cfg.monitor.presetAddress : [];
      const coordErrors: string[] = [];
      presets.forEach((item, idx) => {
        const err = validateLocationCoords(item);
        if (err) coordErrors.push(`预设#${idx + 1}: ${err}`);
      });
      if (presets.length === 0 && cfg.monitor?.lon !== undefined && cfg.monitor?.lat !== undefined) {
        const err = validateLocationCoords({
          lon: String(cfg.monitor.lon),
          lat: String(cfg.monitor.lat),
          address: String(cfg.monitor.address || ''),
        });
        if (err) coordErrors.push(err);
      }
      if (coordErrors.length > 0) {
        checks.push({
          key: 'coords',
          name: '位置签到坐标',
          status: 'error',
          summary: `检测到 ${coordErrors.length} 处坐标配置异常`,
          detail: coordErrors.join('；'),
        });
      } else if (presets.length === 0 && cfg.monitor?.lon === undefined) {
        checks.push({
          key: 'coords',
          name: '位置签到坐标',
          status: 'warn',
          summary: '未配置预设位置坐标（仅依赖老师下发活动中心点）',
        });
      } else {
        checks.push({
          key: 'coords',
          name: '位置签到坐标',
          status: 'ok',
          summary: `已配置 ${presets.length || 1} 组有效预设坐标，经纬度校验通过`,
        });
      }

      // 2. 账号与 clientId 绑定
      const unboundAccounts = accounts.filter((a) => !getOrCreateDeviceProfile(a.accountKey).clientId);
      const offlineAccounts = accounts.filter((a) => !a.online);
      if (offlineAccounts.length > 0) {
        checks.push({
          key: 'account_auth',
          name: '账号登录态与设备档案',
          status: 'error',
          summary: `${offlineAccounts.length}/${accounts.length} 个账号登录态异常，请重新登录`,
        });
      } else if (unboundAccounts.length > 0) {
        checks.push({
          key: 'account_auth',
          name: '账号登录态与设备档案',
          status: 'warn',
          summary: `${unboundAccounts.length}/${accounts.length} 个账号尚未绑定 clientId（将在人脸签到时自动重试 SSO）`,
        });
      } else {
        checks.push({
          key: 'account_auth',
          name: '账号登录态与设备档案',
          status: 'ok',
          summary: `${accounts.length} 个账号全部在线且已绑定 7.0.7 clientId`,
        });
      }

      // 3. 本地人脸底照与拍照底图
      const dataDir = getDataDir();
      const customFaces = accounts
        .map((a) => findLocalCustomFaceFile(a.accountKey))
        .filter(Boolean);
      const hasLocalPhoto =
        fs.existsSync(path.join(dataDir, 'photo.jpg')) ||
        fs.existsSync(path.join(dataDir, 'photo.png'));
      checks.push({
        key: 'media_assets',
        name: '本地人脸与拍照素材',
        status: 'ok',
        summary:
          `自定义人脸底照: ${customFaces.length > 0 ? `${customFaces.length} 份` : '未放（将自动拉取官方底照）'}；` +
          `本地拍照底图: ${hasLocalPhoto ? '已就绪' : '未放（将优先云盘 0.jpg 或转同学拍照代签）'}`,
      });

      // 4. 通知渠道状态
      const chHealth = deps.notifierHub().getChannelHealth();
      const enabledChannels = chHealth.filter((c) => c.enabled);
      const failedChannels = enabledChannels.filter((c) => c.lastOk === false);
      if (enabledChannels.length === 0) {
        checks.push({
          key: 'notify',
          name: '消息推送渠道',
          status: 'warn',
          summary: '尚未启用任何通知渠道（建议配置免费 iPhone Bark 或 QQ 邮箱提醒）',
        });
      } else if (failedChannels.length > 0) {
        checks.push({
          key: 'notify',
          name: '消息推送渠道',
          status: 'warn',
          summary: `${enabledChannels.length} 个已启用渠道中 ${failedChannels.length} 个最近推送失败`,
          detail: failedChannels.map((c) => `${c.channel}: ${c.lastError || '失败'}`).join('；'),
        });
      } else {
        checks.push({
          key: 'notify',
          name: '消息推送渠道',
          status: 'ok',
          summary: `已启用 ${enabledChannels.map((c) => c.channel).join(' / ')}，状态正常`,
        });
      }

      // 5. 公网穿透隧道状态
      const ep = deps.helperServer.getPublicEndpoint();
      const tunnelHealth = deps.helperServer.getTunnelHealth();
      checks.push({
        key: 'tunnel',
        name: '同学远程代签隧道',
        status: ep.isPublic ? 'ok' : 'warn',
        summary: ep.isPublic
          ? `公网 HTTPS 已就绪（提供方：${ep.source}${tunnelHealth?.failoverCount ? `，累计热备切换 ${tunnelHealth.failoverCount} 次` : ''}）`
          : `当前仅局域网可用（模式：${deps.helperServer.getTunnelMode()}，如用 4G/5G 扫码请安装 cpolar 或 cloudflared）`,
      });

      const overall: 'ok' | 'warn' | 'error' = checks.some((c) => c.status === 'error')
        ? 'error'
        : checks.some((c) => c.status === 'warn')
          ? 'warn'
          : 'ok';

      return {
        checkedAt: new Date().toISOString(),
        overall,
        checks,
      };
    },

    getKeepaliveRemainingSec(): number {
      return deps.scheduler.getKeepaliveRemainingSec();
    },

    async triggerKeepalive(durationMin: number, triggerScan: boolean): Promise<KeepaliveTriggerResult> {
      const clampedMin = Math.max(5, Math.min(240, Math.round(Number(durationMin) || 45)));
      deps.scheduler.activateKeepalive(clampedMin * 60 * 1000);
      const snap = deps.scheduler.getStatusSnapshot();
      const remainingSec = deps.scheduler.getKeepaliveRemainingSec();
      let scanTriggered = false;
      if (triggerScan && deps.triggerWakeScan) {
        deps.triggerWakeScan();
        scanTriggered = true;
      }
      return {
        ok: true,
        mode: snap.mode,
        keepaliveRemainingSec: remainingSec,
        scanTriggered,
        message: scanTriggered
          ? `已开启 ${clampedMin} 分钟高频保活热窗，并触发立即扫描`
          : `已开启 ${clampedMin} 分钟高频保活热窗`,
      };
    },

    async triggerScanNow(): Promise<{ ok: boolean; triggered: boolean; message: string }> {
      if (!deps.triggerWakeScan) {
        return { ok: false, triggered: false, message: '主循环唤醒器未绑定' };
      }
      deps.triggerWakeScan();
      return { ok: true, triggered: true, message: '已打断轮询等待，将在 1 秒内开始新一轮扫描' };
    },

    getActiveHelperTasks(): ActiveHelperTaskItem[] {
      return deps.helperServer.getActiveTasksSnapshot();
    },

    async selectPresetAddress(index: number): Promise<{
      ok: boolean;
      message: string;
      presetAddress?: AddressItem[];
    }> {
      const current = deps.getPrimaryConfig();
      const list = Array.isArray(current.monitor?.presetAddress) ? current.monitor.presetAddress : [];
      if (!Number.isInteger(index) || index < 0 || index >= list.length) {
        return { ok: false, message: `预设位置索引无效（当前共 ${list.length} 个预设位置）` };
      }
      const next: PollConfig = JSON.parse(JSON.stringify(current));
      const presets = Array.isArray(next.monitor.presetAddress) ? next.monitor.presetAddress : [];
      const [selected] = presets.splice(index, 1);
      presets.unshift(selected);
      next.monitor.presetAddress = presets;

      const activePrimaryPhone = resolvePrimaryPhone();
      if (activePrimaryPhone) {
        const stored = getStoredUser(activePrimaryPhone);
        storeUser(activePrimaryPhone, {
          ...(stored || {}),
          phone: activePrimaryPhone,
          ...buildPersistableUserFields(next),
        });
      }
      deps.onConfigUpdated(next);

      return {
        ok: true,
        message: `已将「${selected.address || `位置#${index + 1}`}」设为默认首选签到位置`,
        presetAddress: presets,
      };
    },

    async executeManualSign(req: ManualSignRequest): Promise<ManualSignResult> {
      // 1. 优先复用活跃代签任务回调（qr / gesture / password）
      if (req.mode === 'qr' || req.mode === 'gesture' || req.mode === 'password') {
        const taskRes = await deps.helperServer.submitActiveTask({
          taskToken: req.taskToken,
          kind: req.mode,
          qrText: req.qrText,
          gestureCode: req.gestureCode,
          signCode: req.signCode,
        });
        if (taskRes.matched) {
          return { ok: taskRes.ok, message: taskRes.message, detail: taskRes.detail };
        }
        if (req.taskToken) {
          return { ok: false, message: '指定的代签任务不存在或已过期，请刷新待签列表后重试' };
        }
      }

      // 2. 无现成代签任务时，走与主引擎对齐的完整直连协议补签（含 getPPTActiveInfo / preSign / faceContext / 活动中心点 / 签后核验 / 时间线落库）
      const managedAccounts = (deps.getManagedAccounts?.() || []).filter((a) => a.online);
      if (managedAccounts.length === 0) {
        return { ok: false, message: '当前无在线托管账号，请先在「设置 -> 账号登录」登录或刷新凭证' };
      }

      const primaryCfg = deps.getPrimaryConfig();
      const presets = Array.isArray(primaryCfg.monitor?.presetAddress)
        ? primaryCfg.monitor.presetAddress
        : [];
      const fallbackPreset = presets[0];

      const extractPptContext = (pptInfo: any, preferredPreset?: AddressItem) => {
        const needFace = Number(pptInfo?.openCheckFaceFlag) === 1;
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
                String(activityCenter.address || '') || preferredPreset?.address || '签到位置',
            }
            : preferredPreset
              ? {
                lon: String(preferredPreset.lon),
                lat: String(preferredPreset.lat),
                address: String(preferredPreset.address || ''),
              }
              : { lon: '-1', lat: '-1', address: '' };
        const optionalLocation =
          Number(pptInfo?.ifopenAddress) === 1 && preferredLoc.lon !== '-1' && preferredLoc.lat !== '-1'
            ? preferredLoc
            : null;
        return { needFace, activityCenter, hasValidCenter, preferredLoc, optionalLocation };
      };

      const resolveOptionalFace = async (
        acc: RuntimeManagedAccount,
        needFace: boolean
      ): Promise<FaceSignContext | null> => {
        if (!needFace) return null;
        try {
          return await resolveFaceImageForSign(acc.params, {
            multiAccount: managedAccounts.length > 1,
          });
        } catch {
          return null;
        }
      };

      if (req.mode === 'qr') {
        const parsed = parseChaoxingQRCode(String(req.qrText || ''));
        if (!parsed || (!parsed.enc && !parsed.code)) {
          return { ok: false, message: '未能解析出有效二维码参数（enc / code），请粘贴完整签到二维码内容' };
        }
        if (!parsed.aid) {
          return {
            ok: false,
            message: '二维码内容中未包含活动 ID (aid)，请使用完整 SIGNIN:aid=... 二维码或先点击「立即扫描」',
          };
        }

        const primaryChecker = managedAccounts[0];
        if (parsed.code && !parsed.isStaticQRCode) {
          const expired = await checkQRCodeExpired({
            ...primaryChecker.params,
            activeId: parsed.aid,
            code: parsed.code,
          });
          if (expired === true) {
            return { ok: false, message: '该动态二维码已过期，请对准大屏刷新后的新二维码重试' };
          }
        }

        let qrPptInfo: any = null;
        try {
          qrPptInfo = await getPPTActiveInfo({
            ...primaryChecker.params,
            activeId: parsed.aid,
            sentinel: deps.protocolSentinel,
          });
        } catch {
          qrPptInfo = null;
        }
        const qrCtx = extractPptContext(qrPptInfo, fallbackPreset);
        const qrCourseId = String(qrPptInfo?.courseId || '0');
        const qrClassId = String(qrPptInfo?.classId || '0');
        const qrTitle = String(qrPptInfo?.name || `二维码补签 #${parsed.aid}`);

        const results: string[] = [];
        let okCount = 0;
        let skippedCount = 0;
        for (const acc of managedAccounts) {
          const accLabel = acc.realname || maskPhone(acc.phone);
          if (deps.signedManager.isSigned(parsed.aid, acc.accountKey)) {
            skippedCount += 1;
            results.push(`${accLabel}: 已签跳过`);
            continue;
          }
          try {
            const preStatus = await preSign({
              ...acc.params,
              activeId: parsed.aid,
              courseId: qrCourseId,
              classId: qrClassId,
            });
            let msg: string;
            if (preStatus === 'ALREADY_SIGNED') {
              msg = '[预签]您已签到过了';
            } else if (preStatus === 'EXPIRED') {
              msg = '[预签]签到已截止';
            } else {
              const faceContext = await resolveOptionalFace(acc, qrCtx.needFace);
              msg = await QRCodeSign({
                ...acc.params,
                name: acc.realname,
                fid: acc.params.fid || '-1',
                activeId: parsed.aid,
                courseId: qrCourseId !== '0' ? qrCourseId : undefined,
                classId: qrClassId !== '0' ? qrClassId : undefined,
                enc: parsed.enc || parsed.code || '',
                address: qrCtx.preferredLoc.address,
                lat: qrCtx.preferredLoc.lat,
                lon: qrCtx.preferredLoc.lon,
                locationRange: qrPptInfo?.locationRange,
                faceContext,
              });
            }
            const outcome = classifySignOutcome(msg);
            const success = outcome === 'SUCCESS' || outcome === 'ALREADY_SIGNED' || isSignSuccessResult(msg);
            if (success) {
              okCount += 1;
              deps.signedManager.markSigned(parsed.aid, { status: 'success', result: msg }, acc.accountKey);
              if (outcome === 'SUCCESS') {
                deps.postVerifier.scheduleVerification({
                  activeId: parsed.aid,
                  courseId: qrCourseId,
                  classId: qrClassId,
                  accountKey: acc.accountKey,
                  cookies: acc.params,
                  signType: '二维码签到',
                  title: qrTitle,
                });
              }
            }
            deps.onSignRecord?.({
              activeId: parsed.aid,
              accountKey: acc.accountKey,
              accountLabel: accLabel,
              courseId: qrCourseId,
              classId: qrClassId,
              courseName: qrTitle,
              signType: '二维码签到',
              signedAt: new Date().toISOString(),
              status: success ? 'success' : 'failed',
              resultText: msg,
            });
            results.push(`${accLabel}: ${msg}`);
          } catch (err: any) {
            results.push(`${accLabel}: 失败(${err?.message || err})`);
          }
        }
        return {
          ok: okCount > 0 || skippedCount > 0,
          message:
            okCount > 0
              ? `二维码补签完成（成功 ${okCount}/${managedAccounts.length}${skippedCount > 0 ? `，已签跳过 ${skippedCount}` : ''}）`
              : skippedCount > 0
                ? `二维码补签：${skippedCount}/${managedAccounts.length} 个账号已签跳过`
                : '二维码补签未成功，请确认二维码未过期',
          detail: results.join('；'),
        };
      }

      // gesture / password / location 前置校验
      let signCodeToUse = '';
      if (req.mode === 'gesture') {
        const validation = validateGestureCode(req.gestureCode);
        if (!validation.valid) {
          return { ok: false, message: validation.message || '手势码格式无效，请输入 2~9 位不重复的 1-9 数字' };
        }
        signCodeToUse = validation.normalized;
      } else if (req.mode === 'password') {
        signCodeToUse = String(req.signCode || '').trim();
        if (!signCodeToUse) {
          return { ok: false, message: '签到码不能为空，请输入老师公布的签到码' };
        }
      }

      let locationPreset: AddressItem | undefined;
      if (req.mode === 'location') {
        const idx = Number.isInteger(req.presetIndex) ? Number(req.presetIndex) : 0;
        locationPreset = presets[idx] || fallbackPreset;
        if (locationPreset) {
          const coordErr = validateLocationCoords(locationPreset);
          if (coordErr) {
            return { ok: false, message: `所选预设位置坐标无效：${coordErr}` };
          }
        }
      }

      const targetOtherId = req.mode === 'gesture' ? 3 : req.mode === 'password' ? 5 : 4;
      let matchedActivity: Activity | null = null;
      let checkerAcc: RuntimeManagedAccount | null = null;

      for (const acc of managedAccounts) {
        for (const course of acc.courses) {
          try {
            const actRes = await getCourseActivities({
              ...acc.params,
              course,
              sentinel: deps.protocolSentinel,
            });
            if (actRes.status === 'ok') {
              const found = actRes.activities.find((a) => Number(a.otherId) === targetOtherId);
              if (found) {
                matchedActivity = found;
                checkerAcc = acc;
                break;
              }
            }
          } catch {
            // 忽略单门课查询失败，继续扫描下一门
          }
        }
        if (matchedActivity) break;
      }

      if (!matchedActivity || !checkerAcc) {
        const label =
          req.mode === 'gesture' ? '手势签到' : req.mode === 'password' ? '签到码签到' : '位置签到';
        return {
          ok: false,
          message: `暂未扫描到进行中的「${label}」活动，请先点击「立即扫描」或确认老师已发起签到`,
        };
      }

      let pptInfo: any = null;
      try {
        pptInfo = await getPPTActiveInfo({
          ...checkerAcc.params,
          activeId: matchedActivity.activeId,
          sentinel: deps.protocolSentinel,
        });
      } catch {
        pptInfo = null;
      }
      const actCtx = extractPptContext(pptInfo, locationPreset || fallbackPreset);

      if (req.mode === 'location' && !locationPreset && !actCtx.hasValidCenter) {
        return {
          ok: false,
          message: '活动未下发中心点且尚未配置预设位置坐标，请先在设置页添加位置坐标',
        };
      }

      if (req.mode === 'gesture' || req.mode === 'password') {
        let validCode = false;
        try {
          validCode = await checkSignCode({
            ...checkerAcc.params,
            activeId: matchedActivity.activeId,
            signCode: signCodeToUse,
          });
        } catch (err: any) {
          return {
            ok: false,
            message: `${req.mode === 'gesture' ? '手势码' : '签到码'}校验请求异常：${err?.message || err}`,
            detail: `活动：${matchedActivity.name || matchedActivity.activeId}`,
          };
        }
        if (!validCode) {
          return {
            ok: false,
            message: `${req.mode === 'gesture' ? '手势码' : '签到码'}校验未通过，请核对后重试`,
            detail: `活动：${matchedActivity.name || matchedActivity.activeId}`,
          };
        }
      }

      const signTypeLabel =
        req.mode === 'gesture' ? '手势签到' : req.mode === 'password' ? '签到码签到' : '位置签到';
      const results: string[] = [];
      let okCount = 0;
      let skippedCount = 0;
      let eligibleCount = 0;
      for (const acc of managedAccounts) {
        const accLabel = acc.realname || maskPhone(acc.phone);
        const enrolled = acc.courses.some(
          (c) =>
            String(c.courseId) === String(matchedActivity!.courseId) &&
            String(c.classId) === String(matchedActivity!.classId)
        );
        if (!enrolled) {
          results.push(`${accLabel}: 未选修该课程跳过`);
          continue;
        }
        eligibleCount += 1;

        if (deps.signedManager.isSigned(matchedActivity.activeId, acc.accountKey)) {
          skippedCount += 1;
          results.push(`${accLabel}: 已签跳过`);
          continue;
        }

        try {
          const preStatus = await preSign({
            ...acc.params,
            activeId: matchedActivity.activeId,
            courseId: matchedActivity.courseId,
            classId: matchedActivity.classId,
          });

          let msg: string;
          if (preStatus === 'ALREADY_SIGNED') {
            msg = '[预签]您已签到过了';
          } else if (preStatus === 'EXPIRED') {
            msg = '[预签]签到已截止';
          } else {
            const faceContext = await resolveOptionalFace(acc, actCtx.needFace);
            if (req.mode === 'gesture') {
              msg = await GestureSign({
                ...acc.params,
                name: acc.realname,
                fid: acc.params.fid || '-1',
                activeId: matchedActivity.activeId,
                courseId: matchedActivity.courseId,
                classId: matchedActivity.classId,
                signCode: signCodeToUse,
                location: actCtx.optionalLocation,
                locationRange: pptInfo?.locationRange,
                faceContext,
              });
            } else if (req.mode === 'password') {
              msg = await GeneralSign({
                ...acc.params,
                name: acc.realname,
                fid: acc.params.fid || '-1',
                activeId: matchedActivity.activeId,
                courseId: matchedActivity.courseId,
                classId: matchedActivity.classId,
                signCode: signCodeToUse,
                location: actCtx.optionalLocation,
                locationRange: pptInfo?.locationRange,
                faceContext,
              });
            } else if (locationPreset) {
              msg = await LocationSign({
                ...acc.params,
                name: acc.realname,
                fid: acc.params.fid || '-1',
                activeId: matchedActivity.activeId,
                courseId: matchedActivity.courseId,
                classId: matchedActivity.classId,
                lon: locationPreset.lon,
                lat: locationPreset.lat,
                address: locationPreset.address,
                activityCenter: actCtx.activityCenter,
                locationRange: pptInfo?.locationRange,
                faceContext,
              });
            } else {
              msg = await LocationSign({
                ...acc.params,
                name: acc.realname,
                fid: acc.params.fid || '-1',
                activeId: matchedActivity.activeId,
                courseId: matchedActivity.courseId,
                classId: matchedActivity.classId,
                presetAddress: [],
                activityCenter: actCtx.activityCenter,
                locationRange: pptInfo?.locationRange,
                faceContext,
              });
            }
          }

          const outcome = classifySignOutcome(msg);
          const success = outcome === 'SUCCESS' || outcome === 'ALREADY_SIGNED' || isSignSuccessResult(msg);
          if (success) {
            okCount += 1;
            deps.signedManager.markSigned(
              matchedActivity.activeId,
              { status: 'success', result: msg },
              acc.accountKey
            );
            if (outcome === 'SUCCESS') {
              deps.postVerifier.scheduleVerification({
                activeId: matchedActivity.activeId,
                courseId: matchedActivity.courseId,
                classId: matchedActivity.classId,
                accountKey: acc.accountKey,
                cookies: acc.params,
                signType: signTypeLabel,
                title: matchedActivity.name || signTypeLabel,
              });
            }
          }
          deps.onSignRecord?.({
            activeId: matchedActivity.activeId,
            accountKey: acc.accountKey,
            accountLabel: accLabel,
            courseId: matchedActivity.courseId,
            classId: matchedActivity.classId,
            courseName: matchedActivity.name || `活动 ${matchedActivity.activeId}`,
            signType: signTypeLabel,
            signedAt: new Date().toISOString(),
            status: success ? 'success' : 'failed',
            resultText: msg,
          });
          results.push(`${accLabel}: ${msg}`);
        } catch (err: any) {
          results.push(`${accLabel}: 失败(${err?.message || err})`);
        }
      }

      const denominator = eligibleCount || managedAccounts.length;
      return {
        ok: okCount > 0 || skippedCount > 0,
        message:
          okCount > 0
            ? `补签完成（成功 ${okCount}/${denominator}${skippedCount > 0 ? `，已签跳过 ${skippedCount}` : ''}）`
            : skippedCount > 0
              ? `补签：${skippedCount}/${denominator} 个账号已签跳过`
              : '补签未成功，请查看详情或打开学习通核实',
        detail: `活动：${matchedActivity.name || matchedActivity.activeId} | ${results.join('；')}`,
      };
    },

    async loginAccount(req: AccountLoginRequest): Promise<AccountLoginResult> {
      if (!deps.onAccountLogin) {
        return { ok: false, message: '当前实例未绑定账号登录处理器' };
      }
      return deps.onAccountLogin(req);
    },

    async importIcsSchedule(req: IcsImportRequest): Promise<IcsImportResult> {
      const cfg = deps.getPrimaryConfig();
      const managed = deps.getManagedAccounts ? deps.getManagedAccounts() : [];
      const availableCourses: Array<{ courseId: string; courseName?: string }> = [];
      const seen = new Set<string>();
      for (const acc of managed) {
        for (const c of acc.courses || []) {
          const cid = String(c.courseId || '').trim();
          if (!cid || seen.has(cid)) continue;
          seen.add(cid);
          availableCourses.push({ courseId: cid, courseName: c.courseName });
        }
      }
      const parsed = parseIcsSchedule(req.icsContent, {
        termStartDate: req.termStartDate || cfg.schedule?.termStartDate,
        availableCourses,
      });
      if (parsed.windows.length === 0) {
        return {
          ok: false,
          message: parsed.warnings[0] || '未能从 .ics 文件解析出有效课程时间窗',
          windows: [],
          inferredTermStartDate: parsed.inferredTermStartDate,
          totalEvents: parsed.totalEvents,
          matchedCourseCount: 0,
          warnings: parsed.warnings,
        };
      }
      return {
        ok: true,
        message: `已从 .ics 解析出 ${parsed.windows.length} 条课表时间窗（自动匹配 ${parsed.matchedCourseCount} 条真实课程），请核对后点击「保存课表与联动」生效`,
        windows: parsed.windows,
        inferredTermStartDate: parsed.inferredTermStartDate,
        totalEvents: parsed.totalEvents,
        matchedCourseCount: parsed.matchedCourseCount,
        warnings: parsed.warnings,
      };
    },

    async importImageSchedule(req: ImageScheduleImportRequest): Promise<ImageScheduleImportResult> {
      const cfg = deps.getPrimaryConfig();
      const managed = deps.getManagedAccounts ? deps.getManagedAccounts() : [];
      const availableCourses: Array<{ courseId: string; courseName?: string }> = [];
      const seen = new Set<string>();
      for (const acc of managed) {
        for (const c of acc.courses || []) {
          const cid = String(c.courseId || '').trim();
          if (!cid || seen.has(cid)) continue;
          seen.add(cid);
          availableCourses.push({ courseId: cid, courseName: c.courseName });
        }
      }
      return parseScheduleFromImageWithAi({
        imageBase64: req.imageBase64,
        mimeType: req.mimeType,
        aiConfig: cfg.ai,
        termStartDate: req.termStartDate || cfg.schedule?.termStartDate,
        availableCourses,
        fetchImpl: deps.aiVisionFetchImpl,
      });
    },

    async handleQuickIntake(req: QuickIntakeApiRequest): Promise<QuickIntakeApiResult> {
      const cfg = deps.getPrimaryConfig();
      return processQuickIntake(req, {
        executeManualSign: (manualReq) => this.executeManualSign!(manualReq),
        aiConfig: cfg.ai,
        fetchImpl: deps.aiVisionFetchImpl,
        qrDecoderImpl: deps.qrDecoderImpl,
      });
    },

    getWidgetSummary(): WidgetSummaryResponse {
      const now = new Date();
      const schedulerSnap = deps.scheduler.getStatusSnapshot(now);
      const accounts = deps.getAccounts();
      const accountsOnline = accounts.filter((a) => a.enabled && a.online).length;
      const records = buildMergedRecords();

      // 按北京时间（UTC+8）统计今日已签 / 总计
      const bjNow = new Date(now.getTime() + 8 * 60 * 60 * 1000);
      const bjTodayStr = bjNow.toISOString().slice(0, 10);
      let todayTotal = 0;
      let todaySigned = 0;
      for (const rec of records) {
        const ts = Date.parse(rec.signedAt);
        if (!Number.isFinite(ts)) continue;
        const bjRecStr = new Date(ts + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
        if (bjRecStr !== bjTodayStr) continue;
        todayTotal += 1;
        if (rec.status === 'success' || rec.status === 'verified') {
          todaySigned += 1;
        }
      }

      const upcomingDdls = deps.getUpcomingDdls
        ? deps.getUpcomingDdls().slice(0, 2)
        : deps.homeworkRadar
          ? deps.homeworkRadar.getUpcomingWidgetItems(2, now.getTime())
          : [];

      return {
        ok: true,
        version: deps.version,
        status: deps.isRunning() ? 'running' : 'paused',
        mode: schedulerSnap.mode,
        strictIdle: Boolean(schedulerSnap.strictIdle),
        accountsOnline,
        accountsTotal: accounts.length,
        nextClass: schedulerSnap.nextWindow || null,
        todaySigned,
        todayTotal,
        upcomingDdls,
        updatedAt: now.toISOString(),
      };
    },

    getAcademicRadar(): AcademicRadarSnapshot {
      if (!deps.homeworkRadar) {
        return { enabled: false, lastScanAt: null, items: [] };
      }
      return deps.homeworkRadar.getSnapshot();
    },

    async triggerAcademicRadarScan(): Promise<{
      ok: boolean;
      message: string;
      snapshot: AcademicRadarSnapshot;
    }> {
      if (!deps.homeworkRadar) {
        return {
          ok: false,
          message: '当前实例未初始化作业/考试 DDL 雷达',
          snapshot: { enabled: false, lastScanAt: null, items: [] },
        };
      }
      const managed = (deps.getManagedAccounts?.() || []).filter((a) => a.online);
      const res = await deps.homeworkRadar.scan(
        managed.map((a) => ({
          accountKey: a.accountKey,
          realname: a.realname,
          params: a.params,
          courses: a.courses,
        })),
        { notifierHub: deps.notifierHub(), force: true }
      );
      const snapshot = deps.homeworkRadar.getSnapshot();
      const message = !res.ok
        ? `同步失败（已保留上次缓存的 ${snapshot.items.length} 条待办）：${res.errorSummary || '网络或登录态异常'}`
        : res.partialFailure
          ? `已巡检 ${res.scannedCourses} 门课程，部分接口失败已保留旧缓存，当前共 ${snapshot.items.length} 条待办（${res.errorSummary || ''}）`
          : `已巡检 ${res.scannedCourses} 门在修课程，发现 ${snapshot.items.length} 条未交作业/待考 DDL`;
      return {
        ok: res.ok,
        message,
        snapshot,
      };
    },

    getCourseLedgerSummary(): CourseAttendanceSummary[] {
      if (!deps.attendanceLedger) {
        return [];
      }
      return deps.attendanceLedger.getCourseSummaries();
    },

    async exportEncryptedBackup(req: BackupExportRequest): Promise<BackupExportResult> {
      try {
        const envelope = exportEncryptedDataDirBackup({
          passphrase: req.passphrase,
          appVersion: deps.version,
        });
        backupExportCount += 1;
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const fileName = `chaoxing-backup-${stamp}.cxbackup.json`;
        let gistResult: BackupExportResult['gist'];
        if (req.githubToken) {
          gistResult = await syncEncryptedBackupToPrivateGist({
            envelope,
            githubToken: req.githubToken,
            gistId: req.gistId,
            fetchImpl: deps.gistFetchImpl,
          });
        }
        return {
          ok: true,
          message: gistResult
            ? `已打包 ${envelope.fileNames.length} 个加密文件（${gistResult.message}）`
            : `已生成 AES-256-GCM 加密快照（共 ${envelope.fileNames.length} 个数据文件）`,
          fileName,
          envelope,
          ...(gistResult ? { gist: gistResult } : {}),
        };
      } catch (err: any) {
        return {
          ok: false,
          message: `导出加密快照失败：${err?.message || err}`,
        };
      }
    },

    async importEncryptedBackup(req: BackupImportRequest): Promise<BackupImportResult> {
      try {
        const res = importEncryptedDataDirBackup({
          envelope: req.envelope,
          passphrase: req.passphrase,
        });
        if (deps.onBackupRestored) {
          await deps.onBackupRestored(res.restoredFiles);
        }
        return {
          ok: true,
          message: `已成功解密并恢复 ${res.restoredFiles.length} 个数据文件（${res.restoredFiles.join(', ')}），建议重启服务或刷新页面以完全加载账号配置`,
          restoredFiles: res.restoredFiles,
          exportedAt: res.exportedAt,
        };
      } catch (err: any) {
        return {
          ok: false,
          message: String(err?.message || '解密或恢复失败'),
        };
      }
    },

    getAssistantState(): AssistantStateResponse {
      const assistantDeps = buildAssistantDeps(this);
      return buildAssistantState(assistantDeps);
    },

    async handleAssistantMessage(req: AssistantMessageRequest): Promise<AssistantReply> {
      const assistantDeps = buildAssistantDeps(this);
      return handleAssistantMessage(req, assistantDeps);
    },

    async handleAssistantIntake(req: AssistantIntakeRequest): Promise<AssistantReply> {
      const assistantDeps = buildAssistantDeps(this);
      return handleAssistantIntake(req, assistantDeps);
    },

    async undoLastAssistantAction(undoId?: string): Promise<AssistantUndoResult> {
      const assistantDeps = buildAssistantDeps(this);
      const res = await restoreUndoSnapshot(undoId, assistantDeps.onUndoFilesRestored);
      return {
        ...res,
        state: buildAssistantState(assistantDeps),
      };
    },

    async getSystemUpdateStatus(options?: { fetchRemote?: boolean }): Promise<SystemUpdateStatus> {
      return getSelfUpdater().getStatus(options);
    },

    async triggerSystemSelfUpdate(): Promise<SelfUpdateTriggerResult> {
      return getSelfUpdater().triggerSelfUpdate();
    },

    getUserManual(): UserManualPayload {
      return getUserManualPayload(deps.version);
    },
  };

  function buildAssistantDeps(self: DashboardDataProvider): AssistantRuntimeDeps {
    return {
      version: deps.version,
      getPrimaryConfig: () => deps.getPrimaryConfig(),
      getAccounts: () => {
        const ov = self.getOverview();
        return Array.isArray((ov as DashboardOverview)?.accounts)
          ? (ov as DashboardOverview).accounts
          : [];
      },
      getPrimaryUid: () => {
        const managed = deps.getManagedAccounts ? deps.getManagedAccounts() : [];
        const primaryAcc = managed.find((a) => a.online) || managed[0];
        if (primaryAcc) {
          const fromCookie = resolveAccountKey(primaryAcc.params);
          if (fromCookie) return fromCookie;
          if (primaryAcc.params?._uid) return String(primaryAcc.params._uid);
          if (primaryAcc.accountKey) return String(primaryAcc.accountKey);
        }
        const rawAccounts = deps.getAccounts();
        const firstAcc = rawAccounts.find((a) => a.online) || rawAccounts[0];
        return firstAcc?.accountKey ? String(firstAcc.accountKey) : '';
      },
      getAvailableCourses: () => {
        const managed = deps.getManagedAccounts ? deps.getManagedAccounts() : [];
        const out: Array<{ courseId: string; courseName?: string }> = [];
        const seen = new Set<string>();
        for (const acc of managed) {
          for (const c of acc.courses || []) {
            const cid = String(c.courseId || '').trim();
            if (!cid || seen.has(cid)) continue;
            seen.add(cid);
            out.push({ courseId: cid, courseName: c.courseName });
          }
        }
        return out;
      },
      getScheduleWindows: () => {
        const cfg = deps.getPrimaryConfig();
        return convertScheduleWindowsToDashboard(cfg.schedule?.windows, deps.scheduleStore.getWindows());
      },
      getSentinelAlerts: () => self.getSentinelAlerts() as SentinelAlertItem[],
      getRateLimitedCount: () => {
        const snap = deps.scheduler.getStatusSnapshot();
        return (snap.backedOffCourses || []).reduce(
          (sum, item) => sum + Math.max(1, Number(item.failures) || 1),
          0
        );
      },
      getBackupExportCount: () => backupExportCount,
      isStrictIdle: () => Boolean(deps.scheduler.getStatusSnapshot().strictIdle),
      updateConfig: (patch) => self.updateConfig(patch),
      triggerKeepalive: (durationMin, triggerScan) => self.triggerKeepalive!(durationMin, triggerScan),
      triggerScanNow: () => self.triggerScanNow!(),
      runDiagnostics: () => self.runDiagnostics(),
      executeManualSign: (manualReq) => self.executeManualSign!(manualReq),
      importImageSchedule: (imgReq) => self.importImageSchedule!(imgReq),
      importEncryptedBackup: (bakReq) => self.importEncryptedBackup!(bakReq),
      onUndoFilesRestored: async (restoredFiles) => {
        if (deps.onBackupRestored) {
          await deps.onBackupRestored(restoredFiles);
        } else {
          deps.scheduleStore.reload();
          const phone = resolvePrimaryPhone();
          if (phone) {
            const reloaded = buildPollConfigFromUser(getStoredUser(phone));
            deps.onConfigUpdated(reloaded);
          }
        }
      },
      aiFetchImpl: deps.aiVisionFetchImpl,
      qrDecoderImpl: deps.qrDecoderImpl,
      testBarkSendImpl: deps.testBarkSendImpl,
    };
  }
}
