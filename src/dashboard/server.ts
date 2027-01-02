import crypto from 'crypto';
import http, { IncomingMessage, Server, ServerResponse } from 'http';
import { AddressInfo, Socket } from 'net';
import { normalizeAiProviderId } from '../core/aiProvider';
import {
  AssistantIntakeRequest,
  AssistantMessageRequest,
  AssistantReply,
  AssistantStateResponse,
  AssistantUndoResult,
} from '../core/assistantGuide';
import { CourseAttendanceSummary } from '../core/attendanceLedger';
import { EncryptedBackupEnvelope, validateNewBackupPassphrase } from '../core/backupSnapshot';
import { AcademicDdlItem } from '../core/homeworkRadar';
import { NextScheduledWindowInfo } from '../core/scheduler';
import { SelfUpdateTriggerResult, SystemUpdateStatus } from '../core/selfUpdater';
import { getUserManualPayload, UserManualPayload } from '../core/userManual';
import {
  ALL_SHORTCUT_SCOPES,
  DashboardAuthStore,
  parseDeviceLabel,
  ShortcutTokenScope,
} from './authStore';
import { AddressItem, validateLocationCoords } from '../protocol/actions/location';
import { maskSecret, maskUrlToken } from '../utils/redact';
import { buildManifestJson, buildServiceWorkerJs, getAppleTouchIconPng } from './pwaAssets';
import { renderDashboardHtml, renderRateLimitedHtml, renderUnauthorizedHtml } from './ui';

export type SchedulerMode = 'HOT_WINDOW' | 'NORMAL' | 'SLEEP';
export type HealthLevel = 'ok' | 'warn' | 'error' | 'unknown';

export interface DashboardAccountHealth {
  accountKey: string;
  alias?: string;
  phoneMasked: string;
  enabled: boolean;
  online: boolean;
  clientIdBound: boolean;
  lastCheckAt?: string;
  lastSignAt?: string;
  statusText?: string;
  health: HealthLevel;
}

export interface DashboardChannelHealth {
  channel: string;
  enabled: boolean;
  healthy: boolean;
  lastSuccessAt?: string;
  lastError?: string;
  detail?: string;
}

export interface DashboardTunnelHealth {
  activeProvider: string;
  connected: boolean;
  latencyMs?: number | null;
  publicUrlMasked?: string;
  standbyProviders?: string[];
  lastSwitchAt?: string;
}

export interface DashboardOverviewStats {
  totalAttempts: number;
  successCount: number;
  failedCount: number;
  attendanceRate: number;
  verifiedCount: number;
  complianceChecks: number;
  activeAlerts: number;
}

export interface DashboardScheduleReminderView {
  active: boolean;
  reason: 'STRICT_EMPTY' | 'ALL_EXPIRED' | 'NEW_UNSCHEDULED_COURSES' | null;
  title: string;
  message: string;
  unscheduledCourses?: Array<{ courseId: string; courseName: string }>;
  snoozedUntilMs?: number | null;
}

export interface DashboardOverview {
  version: string;
  running: boolean;
  startedAt?: string;
  uptimeSec?: number;
  schedulerMode: SchedulerMode;
  strictIdle?: boolean;
  hotCourseName?: string | null;
  nextWindow?: NextScheduledWindowInfo | null;
  nextPollAt: number | null;
  pollIntervalSec?: number;
  keepaliveUntil?: number | null;
  scheduleReminder?: DashboardScheduleReminderView;
  accounts: DashboardAccountHealth[];
  channels: DashboardChannelHealth[];
  tunnel: DashboardTunnelHealth;
  stats: DashboardOverviewStats;
}

export interface AttendanceRecordItem {
  activeId: string;
  accountKey?: string;
  accountLabel?: string;
  courseName: string;
  signType: string;
  signedAt: string;
  status: 'success' | 'verified' | 'failed' | 'pending' | 'warning';
  verifyStatus?: 'verified' | 'unverified' | 'failed' | 'skipped';
  resultText: string;
  diagnosticHint?: string;
  canClear?: boolean;
}

export interface SentinelAlertItem {
  id: string;
  level: 'info' | 'warn' | 'error';
  code: string;
  title: string;
  summary: string;
  endpoint?: string;
  detectedAt: string;
  suggestion?: string;
}

export interface DashboardScheduleWindow {
  days: number[];
  start: string;
  end: string;
  courseId?: string;
  courseName?: string;
  weeks?: string | number[];
}

export interface DashboardCourseOption {
  courseId: string;
  classId: string;
  courseName: string;
}

export interface DashboardBarkView {
  enabled: boolean;
  serverUrl?: string;
  deviceKeyMasked?: string;
  deviceKey?: string;
  pushUrl?: string;
  group?: string;
  sound?: string;
}

export interface DashboardMailView {
  enabled: boolean;
  host?: string;
  port?: number;
  ssl?: boolean;
  userMasked?: string;
  toMasked?: string;
  user?: string;
  pass?: string;
  to?: string;
}

export interface DashboardWebhookView {
  enabled: boolean;
  provider?: string;
  urlMasked?: string;
  url?: string;
  secret?: string;
  hasSecret?: boolean;
}

export interface DashboardAiView {
  provider?: AiProviderId;
  baseUrl?: string;
  chatModel?: string;
  visionModel?: string;
  hasApiKey?: boolean;
  apiKeyMasked?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  hasGeminiApiKey?: boolean;
  geminiApiKeyMasked?: string;
  geminiApiKey?: string;
  clearGeminiApiKey?: boolean;
  geminiModel?: string;
}

export interface DashboardEditableConfig {
  presetAddress: AddressItem[];
  signDelaySec: number;
  antiFirstEnabled: boolean;
  antiFirstMinSec: number;
  antiFirstMaxSec: number;
  multiAccountEnabled: boolean;
  multiAccountStaggerMinSec: number;
  multiAccountStaggerMaxSec: number;
  scheduleEnabled: boolean;
  strictScheduleMode?: boolean;
  termStartDate?: string;
  courseWhitelist?: string[];
  availableCourses?: DashboardCourseOption[];
  activeIntervalSec?: number;
  idleIntervalSec?: number;
  scheduleWindows: DashboardScheduleWindow[];
  bark?: DashboardBarkView;
  mail?: DashboardMailView;
  webhooks?: DashboardWebhookView[];
  ai?: DashboardAiView;
  homeworkRadarEnabled?: boolean;
  imWatcherEnabled?: boolean;
}

export interface DiagnosticCheckItem {
  key: string;
  name: string;
  status: 'ok' | 'warn' | 'error';
  summary: string;
  detail?: string;
}

export interface DiagnosticReport {
  checkedAt: string;
  overall: 'ok' | 'warn' | 'error';
  checks: DiagnosticCheckItem[];
}

export interface ConfigUpdateResult {
  ok: boolean;
  message: string;
  errors?: string[];
}

export interface ClearRecordResult {
  ok: boolean;
  message: string;
}

export interface ActiveHelperTaskItem {
  token: string;
  kind: string;
  title: string;
  courseName?: string;
  signTypeLabel: string;
  createdAt: number;
  expiresAt: number;
  helpPath: string;
  numberCount?: number;
}

export interface ManualSignRequest {
  mode: 'qr' | 'gesture' | 'password' | 'location';
  qrText?: string;
  gestureCode?: string;
  signCode?: string;
  presetIndex?: number;
  taskToken?: string;
}

export interface ManualSignResult {
  ok: boolean;
  message: string;
  detail?: string;
}

export interface KeepaliveTriggerResult {
  ok: boolean;
  mode: SchedulerMode;
  keepaliveRemainingSec: number;
  scanTriggered: boolean;
  message: string;
}

export interface AccountLoginRequest {
  phone: string;
  password: string;
  alias?: string;
}

export interface AccountLoginResult {
  ok: boolean;
  message: string;
  account?: DashboardAccountHealth;
  coursesCount?: number;
}

export interface IcsImportRequest {
  icsContent: string;
  termStartDate?: string;
}

export interface IcsImportResult {
  ok: boolean;
  message: string;
  windows: DashboardScheduleWindow[];
  inferredTermStartDate?: string;
  totalEvents: number;
  matchedCourseCount: number;
  warnings: string[];
}

export interface ImageScheduleImportRequest {
  imageBase64: string;
  mimeType?: string;
  termStartDate?: string;
}

export interface ImageScheduleImportResult {
  ok: boolean;
  message: string;
  windows: DashboardScheduleWindow[];
  inferredTermStartDate?: string;
  matchedCourseCount: number;
  warnings: string[];
}

export interface QuickIntakeApiRequest {
  text?: string;
  imageBase64?: string;
  mimeType?: string;
  mode?: 'auto' | 'qr' | 'password' | 'gesture';
}

export interface QuickIntakeApiResult {
  ok: boolean;
  detectedMode?: 'qr' | 'password' | 'gesture';
  detectedValue?: string;
  source?: 'text' | 'image_qr' | 'image_ai';
  message: string;
  detail?: string;
}

export interface WidgetDdlItem {
  id: string;
  kind: 'homework' | 'exam';
  courseName: string;
  title: string;
  dueAt: string;
  remainingHours: number;
}

export interface WidgetSummaryResponse {
  ok: boolean;
  version: string;
  status: 'running' | 'paused';
  mode: SchedulerMode;
  strictIdle: boolean;
  accountsOnline: number;
  accountsTotal: number;
  nextClass: NextScheduledWindowInfo | null;
  todaySigned: number;
  todayTotal: number;
  upcomingDdls: WidgetDdlItem[];
  updatedAt: string;
}

export interface AcademicRadarSnapshot {
  enabled: boolean;
  lastScanAt: string | null;
  lastAttemptAt?: string | null;
  lastSuccessAt?: string | null;
  lastError?: string | null;
  consecutiveFailures?: number;
  items: AcademicDdlItem[];
}

export interface BackupExportRequest {
  passphrase: string;
  githubToken?: string;
  gistId?: string;
}

export interface BackupExportResult {
  ok: boolean;
  message: string;
  fileName?: string;
  envelope?: EncryptedBackupEnvelope;
  gist?: { ok: boolean; gistId?: string; htmlUrl?: string; message: string };
}

export interface BackupImportRequest {
  passphrase: string;
  envelope: EncryptedBackupEnvelope;
}

export interface BackupImportResult {
  ok: boolean;
  message: string;
  restoredFiles?: string[];
  exportedAt?: string;
}

export interface DashboardDataProvider {
  getOverview(): DashboardOverview | Promise<DashboardOverview>;
  getAttendanceRecords(): AttendanceRecordItem[] | Promise<AttendanceRecordItem[]>;
  getSentinelAlerts(): SentinelAlertItem[] | Promise<SentinelAlertItem[]>;
  getConfig(): DashboardEditableConfig | Promise<DashboardEditableConfig>;
  updateConfig(patch: Partial<DashboardEditableConfig>): Promise<ConfigUpdateResult>;
  clearSignedRecord(activeId: string, accountKey?: string): Promise<ClearRecordResult>;
  runDiagnostics(): Promise<DiagnosticReport>;
  snoozeScheduleReminder?(days?: number): { ok: boolean; snoozedUntilMs: number; message: string };
  getKeepaliveRemainingSec?(): number;
  triggerKeepalive?(durationMin: number, triggerScan: boolean): Promise<KeepaliveTriggerResult>;
  triggerScanNow?(): Promise<{ ok: boolean; triggered: boolean; message: string }>;
  getActiveHelperTasks?(): ActiveHelperTaskItem[];
  executeManualSign?(req: ManualSignRequest): Promise<ManualSignResult>;
  selectPresetAddress?(index: number): Promise<{ ok: boolean; message: string; presetAddress?: AddressItem[] }>;
  loginAccount?(req: AccountLoginRequest): Promise<AccountLoginResult>;
  importIcsSchedule?(req: IcsImportRequest): Promise<IcsImportResult>;
  importImageSchedule?(req: ImageScheduleImportRequest): Promise<ImageScheduleImportResult>;
  handleQuickIntake?(req: QuickIntakeApiRequest): Promise<QuickIntakeApiResult>;
  getWidgetSummary?(): WidgetSummaryResponse | Promise<WidgetSummaryResponse>;
  getAcademicRadar?(): AcademicRadarSnapshot | Promise<AcademicRadarSnapshot>;
  triggerAcademicRadarScan?(): Promise<{ ok: boolean; message: string; snapshot: AcademicRadarSnapshot }>;
  getCourseLedgerSummary?(): CourseAttendanceSummary[] | Promise<CourseAttendanceSummary[]>;
  exportEncryptedBackup?(req: BackupExportRequest): Promise<BackupExportResult>;
  importEncryptedBackup?(req: BackupImportRequest): Promise<BackupImportResult>;
  getAssistantState?(): AssistantStateResponse | Promise<AssistantStateResponse>;
  handleAssistantMessage?(req: AssistantMessageRequest): Promise<AssistantReply>;
  handleAssistantIntake?(req: AssistantIntakeRequest): Promise<AssistantReply>;
  undoLastAssistantAction?(undoId?: string): Promise<AssistantUndoResult>;
  getSystemUpdateStatus?(options?: { fetchRemote?: boolean }): Promise<SystemUpdateStatus>;
  triggerSystemSelfUpdate?(): Promise<SelfUpdateTriggerResult>;
  getUserManual?(): UserManualPayload;
}

export interface LocalDashboardServerOptions {
  host?: string;
  port?: number;
  provider: DashboardDataProvider;
  bootToken?: string;
  sessionToken?: string;
  authStore?: DashboardAuthStore;
  allowLegacyBootTokenApi?: boolean;
  maxSseClients?: number;
  sseHeartbeatMs?: number;
  maxBodyBytes?: number;
  bodyTimeoutMs?: number;
  title?: string;
  cloudMode?: boolean;
  publicBaseUrl?: string;
  helperRequestHandler?: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
}

export const SESSION_COOKIE_NAME = 'cx_dash_session';
export const DEFAULT_DASHBOARD_HOST = '127.0.0.1';
export const DEFAULT_DASHBOARD_PORT = 5058;
const DEFAULT_MAX_SSE_CLIENTS = 20;
const DEFAULT_SSE_HEARTBEAT_MS = 25000;
const DEFAULT_MAX_BODY_BYTES = 128 * 1024;
const MAX_ICS_BODY_BYTES = 512 * 1024;
const MAX_IMAGE_BODY_BYTES = 6 * 1024 * 1024;
const DEFAULT_BODY_TIMEOUT_MS = 10000;
const ALLOWED_DASHBOARD_TABS = new Set(['overview', 'quick', 'records', 'schedule', 'config']);

export function sanitizeDashboardTab(raw?: string | null): string | null {
  const cleaned = String(raw || '').trim().toLowerCase();
  return ALLOWED_DASHBOARD_TABS.has(cleaned) ? cleaned : null;
}
const AUTH_FAIL_WINDOW_MS = 60 * 1000;
const AUTH_FAIL_MAX_ATTEMPTS = 15;
const AUTH_FAIL_BAN_MS = 5 * 60 * 1000;
const AUTH_FAIL_COALESCE_MS = 2000;
const AUTH_FAIL_MAX_ENTRIES = 2000;

interface AuthFailBucket {
  timestamps: number[];
  bannedUntil: number;
  lastSeen: number;
  lastCoalescedMap?: Map<string, number>;
}

const HELPER_DELEGATED_PATHS = new Set([
  '/help',
  '/sign',
  '/demo-qr',
  '/api/submit',
  '/api/submit-gesture',
  '/api/demo-qr',
  '/api/task',
  '/assets/qr-decoder.min.js',
]);

export function isLoopbackAddress(addr?: string | null): boolean {
  const normalized = String(addr || '').trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1'
  );
}

export function isPrivateOrLoopbackAddress(addr?: string | null): boolean {
  const raw = String(addr || '').trim().toLowerCase();
  if (!raw) return false;
  if (isLoopbackAddress(raw)) return true;
  const v4 = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
  if (
    /^127\./.test(v4) ||
    /^10\./.test(v4) ||
    /^192\.168\./.test(v4) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(v4)
  ) {
    return true;
  }
  if (/^f[cd][0-9a-f]{2}:/.test(raw) || /^fe[89ab][0-9a-f]:/.test(raw)) {
    return true;
  }
  return false;
}

export function timingSafeTokenEqual(provided?: string | null, expected?: string | null): boolean {
  const a = String(provided || '');
  const b = String(expected || '');
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(cookieHeader?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function createNonce(): string {
  return crypto.randomBytes(16).toString('base64');
}

function buildSecurityHeaders(nonce: string): Record<string, string> {
  return {
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'Pragma': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy':
      `default-src 'none'; script-src 'nonce-${nonce}' 'self'; style-src 'nonce-${nonce}'; ` +
      'connect-src \'self\'; img-src \'self\' data: blob:; media-src \'self\' blob:; font-src \'self\'; ' +
      'manifest-src \'self\'; worker-src \'self\'; ' +
      'base-uri \'none\'; form-action \'self\'; frame-ancestors \'none\'',
  };
}

function sanitizeEventName(name: string): string {
  const cleaned = String(name || 'message').replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned || 'message';
}

function isValidTimeHHMM(value: string): boolean {
  return /^([01]\d|2[0-3]):([0-5]\d)$/.test(String(value || '').trim());
}

export function validateConfigPatch(patch: Partial<DashboardEditableConfig>): string[] {
  const errors: string[] = [];
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return ['配置请求体必须是 JSON 对象'];
  }

  if (patch.presetAddress !== undefined) {
    if (!Array.isArray(patch.presetAddress)) {
      errors.push('presetAddress 必须是坐标数组');
    } else {
      patch.presetAddress.forEach((item, index) => {
        if (!item || typeof item !== 'object') {
          errors.push(`第 ${index + 1} 条位置预设格式无效`);
          return;
        }
        const coordErr = validateLocationCoords(item);
        if (coordErr) {
          errors.push(`位置预设 #${index + 1}：${coordErr}`);
        }
        if (!String(item.address || '').trim()) {
          errors.push(`位置预设 #${index + 1}：位置名称不能为空`);
        }
      });
    }
  }

  if (patch.signDelaySec !== undefined) {
    if (typeof patch.signDelaySec !== 'number' || !Number.isFinite(patch.signDelaySec) || patch.signDelaySec < 0 || patch.signDelaySec > 600) {
      errors.push('signDelaySec 必须在 0 ~ 600 秒之间');
    }
  }

  if (patch.antiFirstMinSec !== undefined || patch.antiFirstMaxSec !== undefined) {
    const minSec = patch.antiFirstMinSec ?? 0;
    const maxSec = patch.antiFirstMaxSec ?? minSec;
    if (!Number.isFinite(minSec) || !Number.isFinite(maxSec) || minSec < 0 || maxSec < 0 || minSec > maxSec || maxSec > 600) {
      errors.push('防抢第一名随机延迟区间无效（需满足 0 <= min <= max <= 600）');
    }
  }

  if (patch.multiAccountStaggerMinSec !== undefined || patch.multiAccountStaggerMaxSec !== undefined) {
    const minSec = patch.multiAccountStaggerMinSec ?? 0;
    const maxSec = patch.multiAccountStaggerMaxSec ?? minSec;
    if (!Number.isFinite(minSec) || !Number.isFinite(maxSec) || minSec < 0 || maxSec < 0 || minSec > maxSec || maxSec > 300) {
      errors.push('多账号错峰区间无效（需满足 0 <= min <= max <= 300）');
    }
  }

  if (patch.scheduleWindows !== undefined) {
    if (!Array.isArray(patch.scheduleWindows)) {
      errors.push('scheduleWindows 必须是数组');
    } else {
      patch.scheduleWindows.forEach((win, idx) => {
        if (!win || typeof win !== 'object') {
          errors.push(`时间窗 #${idx + 1} 格式无效`);
          return;
        }
        if (!Array.isArray(win.days) || win.days.length === 0 || win.days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) {
          errors.push(`时间窗 #${idx + 1} 的星期配置必须为 1~7 的整数数组`);
        }
        if (!isValidTimeHHMM(win.start) || !isValidTimeHHMM(win.end) || win.start >= win.end) {
          errors.push(`时间窗 #${idx + 1} 的起止时间格式无效或开始时间晚于结束时间`);
        }
        if (win.courseId !== undefined && typeof win.courseId !== 'string') {
          errors.push(`时间窗 #${idx + 1} 的 courseId 必须为字符串`);
        }
        if (
          win.weeks !== undefined &&
          typeof win.weeks !== 'string' &&
          !(Array.isArray(win.weeks) && win.weeks.every((w) => Number.isInteger(w) && w >= 1 && w <= 52))
        ) {
          errors.push(`时间窗 #${idx + 1} 的 weeks 格式无效（支持如 "1-16"、"1-16单"、"2-16双"、"1,3,5-8" 或周次数字数组）`);
        }
      });
    }
  }

  if (patch.termStartDate !== undefined) {
    const rawDate = String(patch.termStartDate || '').trim();
    if (rawDate && !/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
      errors.push('termStartDate 格式必须为 YYYY-MM-DD（开学第一周的周一日期）或留空');
    }
  }

  if (patch.courseWhitelist !== undefined) {
    if (!Array.isArray(patch.courseWhitelist) || patch.courseWhitelist.some((id) => typeof id !== 'string')) {
      errors.push('courseWhitelist 必须是字符串数组');
    }
  }

  if (patch.ai !== undefined) {
    if (!patch.ai || typeof patch.ai !== 'object') {
      errors.push('ai 配置必须是对象');
    } else {
      if (patch.ai.provider !== undefined && !normalizeAiProviderId(patch.ai.provider)) {
        errors.push('ai.provider 不受支持，请从预设厂商中选择');
      }
      if (patch.ai.baseUrl !== undefined) {
        const rawBase = String(patch.ai.baseUrl || '').trim();
        if (rawBase && !/^https?:\/\/.+/i.test(rawBase)) {
          errors.push('ai.baseUrl 必须以 http:// 或 https:// 开头');
        }
      }
    }
  }

  return errors;
}

function sanitizeConfigForResponse(config: DashboardEditableConfig): DashboardEditableConfig {
  const safeBark = config.bark
    ? {
      enabled: Boolean(config.bark.enabled),
      serverUrl: config.bark.serverUrl || 'https://api.day.app',
      deviceKeyMasked:
        config.bark.deviceKeyMasked ||
        (config.bark.deviceKey
          ? maskSecret(config.bark.deviceKey, 3, 3)
          : config.bark.pushUrl
            ? maskUrlToken(config.bark.pushUrl)
            : ''),
      group: config.bark.group,
      sound: config.bark.sound,
    }
    : undefined;

  const safeMail = config.mail
    ? {
      enabled: Boolean(config.mail.enabled),
      host: config.mail.host,
      port: config.mail.port,
      ssl: config.mail.ssl,
      userMasked: config.mail.userMasked || (config.mail.user ? maskSecret(config.mail.user, 2, 4) : ''),
      toMasked: config.mail.toMasked || (config.mail.to ? maskSecret(config.mail.to, 2, 4) : ''),
    }
    : undefined;

  const safeWebhooks = Array.isArray(config.webhooks)
    ? config.webhooks.map((wh) => ({
      enabled: Boolean(wh.enabled),
      provider: wh.provider,
      urlMasked: wh.urlMasked || (wh.url ? maskUrlToken(wh.url) : ''),
      hasSecret: Boolean(wh.hasSecret),
    }))
    : undefined;

  const safeAi = config.ai
    ? {
      provider: config.ai.provider || 'zhipu',
      baseUrl: config.ai.baseUrl || '',
      chatModel: config.ai.chatModel || '',
      visionModel: config.ai.visionModel || '',
      hasApiKey: Boolean(
        config.ai.hasApiKey ||
        config.ai.apiKey ||
        config.ai.apiKeyMasked ||
        config.ai.hasGeminiApiKey ||
        config.ai.geminiApiKey ||
        config.ai.geminiApiKeyMasked
      ),
      apiKeyMasked:
        config.ai.apiKeyMasked ||
        (config.ai.apiKey ? maskSecret(config.ai.apiKey, 4, 4) : '') ||
        config.ai.geminiApiKeyMasked ||
        (config.ai.geminiApiKey ? maskSecret(config.ai.geminiApiKey, 4, 4) : ''),
      hasGeminiApiKey: Boolean(config.ai.hasGeminiApiKey || config.ai.geminiApiKey || config.ai.geminiApiKeyMasked),
      geminiApiKeyMasked:
        config.ai.geminiApiKeyMasked ||
        (config.ai.geminiApiKey ? maskSecret(config.ai.geminiApiKey, 4, 4) : ''),
      geminiModel: config.ai.geminiModel || 'gemini-2.5-flash',
    }
    : undefined;

  return {
    ...config,
    bark: safeBark,
    mail: safeMail,
    webhooks: safeWebhooks,
    ...(safeAi ? { ai: safeAi } : {}),
  };
}

class BodyReadError extends Error {
  public readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs: number
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (err: Error | null, value?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        reject(err);
      } else {
        resolve(value || {});
      }
    };

    const timer = setTimeout(() => {
      finish(new BodyReadError(408, '请求体读取超时（超过 10 秒）'));
    }, timeoutMs);
    timer.unref();

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        req.pause();
        finish(new BodyReadError(413, `请求体超出限额（最大 ${Math.floor(maxBytes / 1024)} KB）`));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        finish(null, {});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          finish(new BodyReadError(400, 'JSON 请求体必须是对象'));
          return;
        }
        finish(null, parsed as Record<string, unknown>);
      } catch {
        finish(new BodyReadError(400, '无法解析 JSON 请求体'));
      }
    });

    req.on('error', () => {
      finish(new BodyReadError(400, '读取请求流失败'));
    });

    req.on('aborted', () => {
      finish(new BodyReadError(400, '客户端提前中断请求'));
    });
  });
}

export class LocalDashboardServer {
  private readonly host: string;
  private readonly requestedHost: string;
  private readonly port: number;
  private readonly provider: DashboardDataProvider;
  private readonly authStore: DashboardAuthStore;
  private readonly allowLegacyBootTokenApi: boolean;
  private bootToken: string;
  private readonly legacySessionToken?: string;
  private readonly maxSseClients: number;
  private readonly sseHeartbeatMs: number;
  private readonly maxBodyBytes: number;
  private readonly bodyTimeoutMs: number;
  private readonly title: string;
  private readonly hostFallbackTriggered: boolean;
  private readonly cloudMode: boolean;
  private readonly publicBaseUrl: string | null;
  private readonly helperRequestHandler?: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;

  private server: Server | null = null;
  private boundPort: number | null = null;
  private readonly sseClients: Set<ServerResponse> = new Set();
  private readonly activeSockets: Set<Socket> = new Set();
  private readonly authFailMap: Map<string, AuthFailBucket> = new Map();
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(options: LocalDashboardServerOptions) {
    this.cloudMode = Boolean(options.cloudMode);
    const rawPublicBase = String(options.publicBaseUrl || '').trim().replace(/\/+$/, '');
    this.publicBaseUrl =
      rawPublicBase.startsWith('http://') || rawPublicBase.startsWith('https://')
        ? rawPublicBase
        : null;
    this.helperRequestHandler = options.helperRequestHandler;

    this.requestedHost = String(options.host || DEFAULT_DASHBOARD_HOST).trim();
    if (this.cloudMode) {
      this.host = this.requestedHost || '0.0.0.0';
      this.hostFallbackTriggered = false;
    } else if (this.requestedHost === DEFAULT_DASHBOARD_HOST || this.requestedHost.toLowerCase() === 'localhost') {
      this.host = DEFAULT_DASHBOARD_HOST;
      this.hostFallbackTriggered = false;
    } else {
      this.host = DEFAULT_DASHBOARD_HOST;
      this.hostFallbackTriggered = true;
      console.warn(
        `[dashboard][安全保护] 拒绝绑定非回环地址 "${this.requestedHost}"，已强制回落至 ${DEFAULT_DASHBOARD_HOST}`
      );
    }

    this.port = options.port !== undefined ? options.port : DEFAULT_DASHBOARD_PORT;
    this.provider = options.provider;
    if (options.authStore) {
      this.authStore = options.authStore;
      this.bootToken = options.bootToken || options.authStore.getInitialBootTokenForMemory() || crypto.randomBytes(32).toString('hex');
      this.allowLegacyBootTokenApi = Boolean(options.allowLegacyBootTokenApi);
      this.legacySessionToken = undefined;
    } else {
      const initialBoot = options.bootToken || crypto.randomBytes(32).toString('hex');
      this.authStore = new DashboardAuthStore({
        initialBootToken: initialBoot,
        persistSessions: false,
      });
      this.bootToken = initialBoot;
      // 仅在未传入 authStore 且未显式禁用兼容开关时保留旧测试单测兼容路径
      this.allowLegacyBootTokenApi = options.allowLegacyBootTokenApi ?? true;
      this.legacySessionToken = options.sessionToken || undefined;
    }
    this.maxSseClients = Math.max(1, options.maxSseClients ?? DEFAULT_MAX_SSE_CLIENTS);
    this.sseHeartbeatMs = Math.max(1000, options.sseHeartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS);
    this.maxBodyBytes = Math.max(1024, options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
    this.bodyTimeoutMs = Math.max(1000, options.bodyTimeoutMs ?? DEFAULT_BODY_TIMEOUT_MS);
    this.title = options.title || '超星签到 · 健康看板';
  }

  public getBoundHost(): string {
    return this.host;
  }

  public wasHostFallbackTriggered(): boolean {
    return this.hostFallbackTriggered;
  }

  public getPort(): number {
    return this.boundPort ?? this.port;
  }

  public getBootToken(): string {
    return this.bootToken;
  }

  public getLaunchUrl(): string {
    if (this.publicBaseUrl) {
      return `${this.publicBaseUrl}/?token=${this.bootToken}`;
    }
    return `http://${this.host}:${this.getPort()}/?token=${this.bootToken}`;
  }

  public getBaseUrl(): string {
    if (this.publicBaseUrl) {
      return this.publicBaseUrl;
    }
    return `http://${this.host}:${this.getPort()}`;
  }

  public isCloudMode(): boolean {
    return this.cloudMode;
  }

  public getSseClientCount(): number {
    return this.sseClients.size;
  }

  public async start(): Promise<{ host: string; port: number; launchUrl: string }> {
    if (this.server) {
      return { host: this.host, port: this.getPort(), launchUrl: this.getLaunchUrl() };
    }

    const srv = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    srv.on('connection', (socket: Socket) => {
      this.activeSockets.add(socket);
      socket.on('close', () => {
        this.activeSockets.delete(socket);
      });
    });

    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(this.port, this.host, () => {
        srv.removeListener('error', reject);
        const addr = srv.address() as AddressInfo | null;
        this.boundPort = addr ? addr.port : this.port;
        resolve();
      });
    });

    this.server = srv;
    this.heartbeatTimer = setInterval(() => {
      this.sendSseHeartbeat();
    }, this.sseHeartbeatMs);
    this.heartbeatTimer.unref();

    return {
      host: this.host,
      port: this.getPort(),
      launchUrl: this.getLaunchUrl(),
    };
  }

  public async stop(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    for (const client of Array.from(this.sseClients)) {
      this.sseClients.delete(client);
      try {
        client.end();
      } catch {
        // 忽略关闭异常
      }
      try {
        client.socket?.destroy();
      } catch {
        // 忽略底层 socket 关闭异常
      }
    }

    for (const socket of Array.from(this.activeSockets)) {
      try {
        socket.destroy();
      } catch {
        // 忽略 socket 销毁异常
      }
    }
    this.activeSockets.clear();

    const srv = this.server;
    this.server = null;
    this.boundPort = null;

    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  public publishEvent(eventName: string, payload: unknown): number {
    if (this.sseClients.size === 0) return 0;
    const safeEvent = sanitizeEventName(eventName);
    let dataLine: string;
    try {
      dataLine = JSON.stringify(payload ?? {});
    } catch {
      dataLine = '{}';
    }
    const frame = `event: ${safeEvent}\ndata: ${dataLine}\n\n`;
    let delivered = 0;

    for (const client of Array.from(this.sseClients)) {
      if (client.writableEnded || client.destroyed) {
        this.sseClients.delete(client);
        continue;
      }
      try {
        client.write(frame);
        delivered += 1;
      } catch {
        this.sseClients.delete(client);
        try {
          client.end();
        } catch {
          // 忽略异常
        }
      }
    }
    return delivered;
  }

  private sendSseHeartbeat(): void {
    if (this.sseClients.size === 0) return;
    const frame = `: heartbeat ${Date.now()}\n\n`;
    for (const client of Array.from(this.sseClients)) {
      if (client.writableEnded || client.destroyed) {
        this.sseClients.delete(client);
        continue;
      }
      try {
        client.write(frame);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  private resolveClientIp(req: IncomingMessage): string {
    const remote = String(req.socket?.remoteAddress || '').trim() || 'unknown';
    if (!this.cloudMode || !isPrivateOrLoopbackAddress(remote)) {
      return remote;
    }
    const rawXff = req.headers['x-forwarded-for'];
    const xffStr = Array.isArray(rawXff) ? rawXff.join(',') : String(rawXff || '');
    const parts = xffStr
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length > 0) {
      for (let i = parts.length - 1; i >= 0; i--) {
        if (!isLoopbackAddress(parts[i])) {
          return parts[i];
        }
      }
      return parts[parts.length - 1];
    }
    return remote;
  }

  private isIpAuthBanned(ip: string, now = Date.now()): boolean {
    if (!this.cloudMode) return false;
    const bucket = this.authFailMap.get(ip);
    if (!bucket) return false;
    if (bucket.bannedUntil > now) {
      bucket.lastSeen = now;
      return true;
    }
    return false;
  }

  private getIpBanRemainingSec(ip: string, now = Date.now()): number {
    if (!this.cloudMode) return 0;
    const bucket = this.authFailMap.get(ip);
    if (!bucket || bucket.bannedUntil <= now) return 0;
    return Math.max(1, Math.ceil((bucket.bannedUntil - now) / 1000));
  }

  private writeRateLimitedResponse(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    nonce: string,
    clientIp: string,
    now = Date.now()
  ): void {
    const retryAfterSec = this.getIpBanRemainingSec(clientIp, now) || Math.ceil(AUTH_FAIL_BAN_MS / 1000);
    const waitMin = Math.max(1, Math.ceil(retryAfterSec / 60));
    const message = `鉴权失败次数过多，请 ${waitMin} 分钟后再试`;
    const extraHeaders = { 'Retry-After': String(retryAfterSec) };
    if (pathname === '/' && (req.method || 'GET').toUpperCase() === 'GET') {
      this.writeHtml(
        res,
        429,
        renderRateLimitedHtml({ nonce, retryAfterSec, message }),
        nonce,
        extraHeaders
      );
      return;
    }
    this.writeJson(
      res,
      429,
      { ok: false, error: 'too_many_requests', retryAfterSec, message },
      nonce,
      extraHeaders
    );
  }

  private recordAuthFailure(ip: string, now = Date.now(), coalesceKey?: string): boolean {
    if (!this.cloudMode) return false;
    let bucket = this.authFailMap.get(ip);
    if (!bucket) {
      if (this.authFailMap.size >= AUTH_FAIL_MAX_ENTRIES) {
        this.evictAuthFailBuckets(now);
      }
      bucket = { timestamps: [], bannedUntil: 0, lastSeen: now };
      this.authFailMap.set(ip, bucket);
    }
    if (coalesceKey) {
      if (!bucket.lastCoalescedMap) {
        bucket.lastCoalescedMap = new Map();
      }
      const lastTs = bucket.lastCoalescedMap.get(coalesceKey) || 0;
      if (now - lastTs < AUTH_FAIL_COALESCE_MS) {
        bucket.lastSeen = now;
        return bucket.bannedUntil > now;
      }
      if (bucket.lastCoalescedMap.size >= 32) {
        for (const [k, ts] of bucket.lastCoalescedMap.entries()) {
          if (now - ts >= AUTH_FAIL_COALESCE_MS) {
            bucket.lastCoalescedMap.delete(k);
          }
        }
        if (bucket.lastCoalescedMap.size >= 32) {
          bucket.lastCoalescedMap.clear();
        }
      }
      bucket.lastCoalescedMap.set(coalesceKey, now);
    }
    bucket.timestamps = bucket.timestamps.filter((t) => now - t < AUTH_FAIL_WINDOW_MS);
    bucket.timestamps.push(now);
    bucket.lastSeen = now;
    if (bucket.timestamps.length > AUTH_FAIL_MAX_ATTEMPTS) {
      bucket.bannedUntil = now + AUTH_FAIL_BAN_MS;
      return true;
    }
    return false;
  }

  private clearAuthFailure(ip: string): void {
    if (!this.cloudMode) return;
    this.authFailMap.delete(ip);
  }

  private evictAuthFailBuckets(now: number): void {
    for (const [k, b] of this.authFailMap.entries()) {
      b.timestamps = b.timestamps.filter((t) => now - t < AUTH_FAIL_WINDOW_MS);
      if (b.timestamps.length === 0 && b.bannedUntil <= now) {
        this.authFailMap.delete(k);
      }
    }
    if (this.authFailMap.size < AUTH_FAIL_MAX_ENTRIES) return;
    const entries = Array.from(this.authFailMap.entries()).sort((a, b) => a[1].lastSeen - b[1].lastSeen);
    const removeCount = Math.max(1, Math.ceil(entries.length * 0.2));
    for (let i = 0; i < removeCount && i < entries.length; i++) {
      this.authFailMap.delete(entries[i][0]);
    }
  }

  private buildSessionCookieHeader(req: IncomingMessage, sessionSecret: string): string {
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    const isSecure = Boolean(this.publicBaseUrl?.startsWith('https://')) || forwardedProto === 'https';
    if (isSecure) {
      return `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionSecret)}; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000; Path=/`;
    }
    return `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionSecret)}; HttpOnly; SameSite=Strict; Path=/`;
  }

  private buildClearSessionCookieHeader(req: IncomingMessage): string {
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    const isSecure = Boolean(this.publicBaseUrl?.startsWith('https://')) || forwardedProto === 'https';
    return `${SESSION_COOKIE_NAME}=; HttpOnly;${isSecure ? ' Secure;' : ''} SameSite=${isSecure ? 'Lax' : 'Strict'}; Max-Age=0; Path=/`;
  }

  private extractExplicitToken(req: IncomingMessage, urlObj?: URL): string {
    const headerRaw = req.headers['x-dashboard-token'];
    const headerToken = Array.isArray(headerRaw) ? headerRaw[0] : headerRaw;
    if (headerToken && String(headerToken).trim()) {
      return String(headerToken).trim();
    }
    const queryToken = urlObj?.searchParams.get('token');
    if (queryToken && queryToken.trim()) {
      return queryToken.trim();
    }
    return '';
  }

  private resolveShortcutScopeForPath(pathname: string): ShortcutTokenScope | null {
    switch (pathname) {
      case '/api/keepalive':
        return 'keepalive';
      case '/api/health':
        return 'health';
      case '/api/widget':
        return 'widget';
      case '/api/quick-intake':
        return 'quick_intake';
      default:
        return null;
    }
  }

  private authenticateRequest(
    req: IncomingMessage,
    pathname: string,
    urlObj?: URL
  ): {
    ok: boolean;
    authType: 'session' | 'shortcut' | 'legacy_boot' | 'none';
    sessionId?: string;
    shortcutTokenId?: string;
    statusCode?: 401 | 403;
    errorCode?: 'unauthorized' | 'forbidden_scope';
    message?: string;
  } {
    const cookies = parseCookies(req.headers.cookie);
    const cookieVal = cookies[SESSION_COOKIE_NAME];
    if (cookieVal) {
      const sesCheck = this.authStore.verifySession(cookieVal);
      if (sesCheck.valid && sesCheck.sessionId) {
        return { ok: true, authType: 'session', sessionId: sesCheck.sessionId };
      }
      if (this.allowLegacyBootTokenApi && this.legacySessionToken && timingSafeTokenEqual(cookieVal, this.legacySessionToken)) {
        return { ok: true, authType: 'session', sessionId: 'legacy-session' };
      }
    }

    const explicitToken = this.extractExplicitToken(req, urlObj);
    if (explicitToken) {
      const requiredScope = this.resolveShortcutScopeForPath(pathname);
      const isAuthAdminRoute = pathname.startsWith('/api/auth/');

      // 优先检查受限快捷指令令牌（含 A1 迁移的 7 天过渡令牌）
      if (!isAuthAdminRoute) {
        const scCheck = this.authStore.verifyShortcutToken(explicitToken, requiredScope || undefined);
        if (scCheck.valid) {
          return { ok: true, authType: 'shortcut', shortcutTokenId: scCheck.tokenId };
        }
        if (scCheck.matchedToken) {
          if (scCheck.reason === 'forbidden_scope') {
            // 若是迁移的旧令牌且显式开启了旧测试兼容模式，回退兼容；否则严格 403 拒绝越权！
            if (!(this.allowLegacyBootTokenApi && this.authStore.verifyBootToken(explicitToken))) {
              return {
                ok: false,
                authType: 'none',
                statusCode: 403,
                errorCode: 'forbidden_scope',
                message: '当前令牌权限不足，仅允许访问其授权的快捷指令接口',
              };
            }
          } else {
            return {
              ok: false,
              authType: 'none',
              statusCode: 401,
              errorCode: 'unauthorized',
              message: scCheck.reason === 'expired' ? '快捷指令令牌已过期，请在后台重新生成' : '快捷指令令牌已被撤销',
            };
          }
        }
      }

      // 兼容模式（仅限旧单元测试未传 authStore 时）：允许 bootToken 调非 /api/auth/ 接口
      if (
        this.allowLegacyBootTokenApi &&
        !isAuthAdminRoute &&
        (this.authStore.verifyBootToken(explicitToken) ||
          (this.legacySessionToken && timingSafeTokenEqual(explicitToken, this.legacySessionToken)))
      ) {
        return { ok: true, authType: 'legacy_boot' };
      }

      // 若是显式尝试用令牌调用 /api/auth/* 管理接口：仅已验证的有效非会话令牌返回 403，伪造/未知/无效令牌一律返回 401 以触发 IP 限流
      if (isAuthAdminRoute) {
        const isKnownValidBoot = this.authStore.verifyBootToken(explicitToken);
        const scCheck = this.authStore.verifyShortcutToken(explicitToken, 'health');
        const isKnownValidShortcut = Boolean(scCheck.matchedToken && scCheck.reason !== 'invalid' && scCheck.reason !== 'revoked' && scCheck.reason !== 'expired');
        const isKnownValidLegacySession = Boolean(
          this.allowLegacyBootTokenApi &&
          this.legacySessionToken &&
          timingSafeTokenEqual(explicitToken, this.legacySessionToken)
        );
        if (isKnownValidBoot || isKnownValidShortcut || isKnownValidLegacySession) {
          return {
            ok: false,
            authType: 'none',
            statusCode: 403,
            errorCode: 'forbidden_scope',
            message: '设备会话与令牌管理接口仅允许已登录的浏览器/PWA 设备会话访问',
          };
        }
        return {
          ok: false,
          authType: 'none',
          statusCode: 401,
          errorCode: 'unauthorized',
          message: '未通过看板鉴权，请从启动链接或正确令牌访问',
        };
      }
    }

    return {
      ok: false,
      authType: 'none',
      statusCode: 401,
      errorCode: 'unauthorized',
      message: '未通过看板鉴权，请从启动链接或正确令牌访问',
    };
  }

  private hasExplicitTokenAuth(req: IncomingMessage, urlObj?: URL): boolean {
    const explicitToken = this.extractExplicitToken(req, urlObj);
    if (!explicitToken) return false;
    const scCheck = this.authStore.verifyShortcutToken(explicitToken, 'keepalive');
    if (scCheck.valid) return true;
    if (
      this.allowLegacyBootTokenApi &&
      (this.authStore.verifyBootToken(explicitToken) ||
        (this.legacySessionToken && timingSafeTokenEqual(explicitToken, this.legacySessionToken)))
    ) {
      return true;
    }
    return false;
  }

  private isAuthenticated(req: IncomingMessage, pathname: string, urlObj?: URL): boolean {
    return this.authenticateRequest(req, pathname, urlObj).ok;
  }

  private writeJson(
    res: ServerResponse,
    statusCode: number,
    payload: unknown,
    nonce: string,
    extraHeaders: Record<string, string> = {}
  ): void {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      ...buildSecurityHeaders(nonce),
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(body, 'utf8')),
      ...extraHeaders,
    });
    res.end(body);
  }

  private writeHtml(
    res: ServerResponse,
    statusCode: number,
    html: string,
    nonce: string,
    extraHeaders: Record<string, string> = {}
  ): void {
    res.writeHead(statusCode, {
      ...buildSecurityHeaders(nonce),
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(html, 'utf8')),
      ...extraHeaders,
    });
    res.end(html);
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const nonce = createNonce();
    try {
      const remoteAddr = req.socket?.remoteAddress;
      if (!this.cloudMode && !isLoopbackAddress(remoteAddr)) {
        this.writeJson(
          res,
          403,
          { ok: false, error: 'forbidden', message: '本地看板仅允许 127.0.0.1 回环访问' },
          nonce
        );
        return;
      }

      const method = (req.method || 'GET').toUpperCase();
      const urlObj = new URL(req.url || '/', `http://${this.host}:${this.getPort()}`);
      const pathname = urlObj.pathname;

      // 单端口托管代签路由（自身具备一次性任务令牌鉴权与限流，确保 Bark 推送点开即签）
      if (this.helperRequestHandler && HELPER_DELEGATED_PATHS.has(pathname)) {
        await this.helperRequestHandler(req, res);
        return;
      }

      // PWA 静态资源路由（无需看板 Cookie，不含任何敏感数据）
      if (method === 'GET' && pathname === '/manifest.json') {
        const body = buildManifestJson();
        res.writeHead(200, {
          'Content-Type': 'application/manifest+json; charset=utf-8',
          'Content-Length': String(Buffer.byteLength(body, 'utf8')),
          'Cache-Control': 'public, max-age=3600',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(body);
        return;
      }

      if (method === 'GET' && pathname === '/apple-touch-icon.png') {
        const iconBuf = getAppleTouchIconPng();
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': String(iconBuf.length),
          'Cache-Control': 'public, max-age=86400',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(iconBuf);
        return;
      }

      if (method === 'GET' && pathname === '/sw.js') {
        const swBody = buildServiceWorkerJs();
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Content-Length': String(Buffer.byteLength(swBody, 'utf8')),
          'Service-Worker-Allowed': '/',
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(swBody);
        return;
      }

      const clientIp = this.resolveClientIp(req);
      if (this.isIpAuthBanned(clientIp)) {
        this.writeRateLimitedResponse(req, res, pathname, nonce, clientIp);
        return;
      }

      if (pathname === '/' && method === 'GET') {
        await this.handleRootPage(req, res, urlObj, nonce, clientIp);
        return;
      }

      if (pathname.startsWith('/api/')) {
        const auth = this.authenticateRequest(req, pathname, urlObj);
        if (!auth.ok) {
          const explicitToken = this.extractExplicitToken(req, urlObj);
          const cookies = parseCookies(req.headers.cookie);
          const cookieVal = cookies[SESSION_COOKIE_NAME];
          const isStaleCookieOnly = Boolean(!explicitToken && cookieVal);
          const extraHeaders: Record<string, string> = {};
          let coalesceKey: string | undefined;
          if (isStaleCookieOnly) {
            const fp = crypto.createHash('sha256').update(cookieVal, 'utf8').digest('hex').slice(0, 16);
            coalesceKey = `cookie:${fp}`;
            extraHeaders['Set-Cookie'] = this.buildClearSessionCookieHeader(req);
          } else if (!explicitToken) {
            coalesceKey = 'nocookie';
          }
          if (auth.statusCode === 401) {
            const bannedNow = this.recordAuthFailure(clientIp, Date.now(), coalesceKey);
            if (bannedNow) {
              this.writeRateLimitedResponse(req, res, pathname, nonce, clientIp);
              return;
            }
          }
          this.writeJson(
            res,
            auth.statusCode || 401,
            {
              ok: false,
              error: auth.errorCode || 'unauthorized',
              ...(isStaleCookieOnly ? { code: 'session_expired' } : {}),
              message: isStaleCookieOnly
                ? '登录会话已失效，请重新验证访问令牌'
                : (auth.message || '未通过看板鉴权'),
            },
            nonce,
            extraHeaders
          );
          return;
        }
        this.clearAuthFailure(clientIp);
        await this.handleApiRoute(req, res, method, pathname, urlObj, nonce, auth);
        return;
      }

      this.writeJson(res, 404, { ok: false, error: 'not_found', message: '接口不存在' }, nonce);
    } catch (err) {
      if (err instanceof BodyReadError) {
        this.writeJson(res, err.statusCode, { ok: false, message: err.message }, nonce);
        return;
      }
      if (!res.headersSent) {
        this.writeJson(
          res,
          500,
          { ok: false, error: 'internal_error', message: '本地看板处理请求时发生内部异常' },
          nonce
        );
      }
    }
  }

  private async handleRootPage(
    req: IncomingMessage,
    res: ServerResponse,
    urlObj: URL,
    nonce: string,
    clientIp: string
  ): Promise<void> {
    const safeTab = sanitizeDashboardTab(urlObj.searchParams.get('tab'));

    if (urlObj.searchParams.has('token')) {
      const tokenParam = urlObj.searchParams.get('token');
      if (this.authStore.verifyBootToken(tokenParam)) {
        this.clearAuthFailure(clientIp);
        const deviceLabel = parseDeviceLabel(String(req.headers['user-agent'] || ''));
        let created: { sessionId: string; sessionSecret: string; expiresAt: number };
        try {
          created = this.authStore.createSession(deviceLabel);
        } catch {
          this.writeHtml(
            res,
            500,
            renderUnauthorizedHtml({
              nonce,
              reason: '登录会话写入磁盘失败，请检查数据目录权限或磁盘空间后重试。',
              tab: safeTab || undefined,
            }),
            nonce
          );
          return;
        }
        const redirectTarget = safeTab ? `/?tab=${encodeURIComponent(safeTab)}` : '/';
        res.writeHead(302, {
          ...buildSecurityHeaders(nonce),
          'Location': redirectTarget,
          'Set-Cookie': this.buildSessionCookieHeader(req, created.sessionSecret),
        });
        res.end();
        return;
      }
      const bannedNow = this.recordAuthFailure(clientIp);
      if (bannedNow) {
        this.writeRateLimitedResponse(req, res, '/', nonce, clientIp);
        return;
      }
      this.writeHtml(
        res,
        401,
        renderUnauthorizedHtml({
          nonce,
          reason: '启动令牌无效或已过期，请重新从终端复制最新本机链接打开。',
          tab: safeTab || undefined,
        }),
        nonce
      );
      return;
    }

    if (!this.isAuthenticated(req, '/', urlObj)) {
      this.writeHtml(
        res,
        401,
        renderUnauthorizedHtml({ nonce, tab: safeTab || undefined }),
        nonce
      );
      return;
    }
    this.clearAuthFailure(clientIp);

    let version = 'v7.1.0';
    try {
      const ov = await this.provider.getOverview();
      if (ov && ov.version) {
        version = ov.version;
      }
    } catch {
      // 忽略版本读取异常，回退默认版本号
    }

    const html = renderDashboardHtml({
      nonce,
      title: this.title,
      version,
    });
    this.writeHtml(res, 200, html, nonce);
  }

  private async handleApiRoute(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
    urlObj: URL,
    nonce: string,
    auth: { authType: 'session' | 'shortcut' | 'legacy_boot' | 'none'; sessionId?: string }
  ): Promise<void> {
    if (pathname.startsWith('/api/auth/')) {
      if (auth.authType !== 'session') {
        this.writeJson(
          res,
          403,
          { ok: false, error: 'forbidden_scope', message: '会话与令牌管理接口仅允许已登录的设备会话访问' },
          nonce
        );
        return;
      }

      if (pathname === '/api/auth/sessions' && method === 'GET') {
        const snapshot = this.authStore.listState(auth.sessionId);
        this.writeJson(res, 200, { ok: true, ...snapshot }, nonce);
        return;
      }

      if (pathname === '/api/auth/sessions/revoke' && method === 'POST') {
        const body = await readJsonBody(req, this.maxBodyBytes, this.bodyTimeoutMs);
        if (body.all === true) {
          const keepCurrent = body.keepCurrent !== false;
          if (!keepCurrent) {
            let rotated: { bootToken: string; revokedSessions: number; revokedShortcutTokens: number };
            try {
              rotated = this.authStore.rotateBootToken({ revokeAllSessions: true });
            } catch {
              this.writeJson(
                res,
                500,
                { ok: false, error: 'persist_failed', message: '安全凭证写盘失败，全部失效操作未生效，旧令牌与会话均保持不变' },
                nonce
              );
              return;
            }
            this.bootToken = rotated.bootToken;
            this.writeJson(
              res,
              200,
              {
                ok: true,
                bootToken: rotated.bootToken,
                launchUrl: this.getLaunchUrl(),
                revokedCount: rotated.revokedSessions,
                revokedSessions: rotated.revokedSessions,
                revokedShortcutTokens: rotated.revokedShortcutTokens,
                message: `已更换启动令牌并撤销 ${rotated.revokedSessions} 台设备会话、${rotated.revokedShortcutTokens} 个用户快捷令牌`,
              },
              nonce,
              { 'Set-Cookie': this.buildClearSessionCookieHeader(req) }
            );
            return;
          }
          let result: { revokedSessions: number; revokedShortcutTokens: number };
          try {
            result = this.authStore.revokeAllCredentials({
              ...(auth.sessionId ? { exceptSessionId: auth.sessionId } : {}),
              revokeUserShortcutTokens: false,
            });
          } catch {
            this.writeJson(
              res,
              500,
              { ok: false, error: 'persist_failed', message: '安全凭证写盘失败，撤销未生效，请检查目录权限或磁盘空间' },
              nonce
            );
            return;
          }
          this.writeJson(
            res,
            200,
            {
              ok: true,
              revokedCount: result.revokedSessions,
              revokedShortcutTokens: result.revokedShortcutTokens,
              message: `已踢出 ${result.revokedSessions} 台其他设备会话`,
            },
            nonce
          );
          return;
        }
        const sessionId = String(body.sessionId || '').trim();
        if (!sessionId) {
          this.writeJson(res, 400, { ok: false, message: '缺少必填参数 sessionId 或 all: true' }, nonce);
          return;
        }
        let ok = false;
        try {
          ok = this.authStore.revokeSession(sessionId);
        } catch {
          this.writeJson(
            res,
            500,
            { ok: false, error: 'persist_failed', message: '安全凭证写盘失败，撤销未生效，请检查目录权限或磁盘空间' },
            nonce
          );
          return;
        }
        const isCurrent = Boolean(auth.sessionId && sessionId === auth.sessionId);
        this.writeJson(
          res,
          ok ? 200 : 404,
          { ok, message: ok ? '已撤销该设备会话' : '未找到对应有效设备会话' },
          nonce,
          ok && isCurrent ? { 'Set-Cookie': this.buildClearSessionCookieHeader(req) } : {}
        );
        return;
      }

      if (pathname === '/api/auth/boot-token/rotate' && method === 'POST') {
        const body = await readJsonBody(req, this.maxBodyBytes, this.bodyTimeoutMs).catch(
          () => ({} as Record<string, unknown>)
        );
        const revokeAllSessions = body.revokeAllSessions === true;
        let rotated: { bootToken: string; revokedSessions: number; revokedShortcutTokens: number };
        try {
          rotated = this.authStore.rotateBootToken({ revokeAllSessions });
        } catch {
          this.writeJson(
            res,
            500,
            { ok: false, error: 'persist_failed', message: '启动令牌写盘失败，轮换未生效，旧令牌与会话均保持不变' },
            nonce
          );
          return;
        }
        this.bootToken = rotated.bootToken;
        const extraHeaders: Record<string, string> = revokeAllSessions
          ? { 'Set-Cookie': this.buildClearSessionCookieHeader(req) }
          : {};
        this.writeJson(
          res,
          200,
          {
            ok: true,
            bootToken: rotated.bootToken,
            launchUrl: this.getLaunchUrl(),
            revokedSessions: rotated.revokedSessions,
            revokedShortcutTokens: rotated.revokedShortcutTokens,
            message: revokeAllSessions
              ? `已更换启动令牌并撤销 ${rotated.revokedSessions} 台设备会话、${rotated.revokedShortcutTokens} 个用户快捷令牌`
              : '已更换启动令牌，旧配对链接已立即失效',
          },
          nonce,
          extraHeaders
        );
        return;
      }

      if (pathname === '/api/auth/shortcut-tokens' && method === 'POST') {
        const body = await readJsonBody(req, this.maxBodyBytes, this.bodyTimeoutMs);
        const name = String(body.name || '快捷指令专用令牌').trim();
        let scopes: ShortcutTokenScope[];
        if (body.scopes === undefined) {
          scopes = ['keepalive', 'health'];
        } else if (!Array.isArray(body.scopes)) {
          this.writeJson(res, 400, { ok: false, message: 'scopes 参数必须为数组' }, nonce);
          return;
        } else {
          const rawScopes = body.scopes.map((s) => String(s || '').trim());
          const invalidScopes = rawScopes.filter((s) => !ALL_SHORTCUT_SCOPES.includes(s as ShortcutTokenScope));
          if (invalidScopes.length > 0) {
            this.writeJson(
              res,
              400,
              { ok: false, message: `包含不受支持的授权范围: ${invalidScopes.join(', ')}` },
              nonce
            );
            return;
          }
          scopes = Array.from(new Set(rawScopes)) as ShortcutTokenScope[];
        }
        if (scopes.length === 0) {
          this.writeJson(res, 400, { ok: false, message: '请至少选择一个有效的授权范围' }, nonce);
          return;
        }
        const rawDays = Number(body.expiresInDays);
        const expiresAt =
          Number.isFinite(rawDays) && rawDays > 0
            ? Date.now() + Math.min(365, Math.round(rawDays)) * 24 * 60 * 60 * 1000
            : null;
        let created: ReturnType<DashboardAuthStore['createShortcutToken']>;
        try {
          created = this.authStore.createShortcutToken({ name, scopes, expiresAt });
        } catch {
          this.writeJson(
            res,
            500,
            { ok: false, error: 'persist_failed', message: '快捷指令令牌写盘失败，创建未生效，请检查目录权限或磁盘空间' },
            nonce
          );
          return;
        }
        this.writeJson(
          res,
          200,
          {
            ok: true,
            id: created.id,
            token: created.token,
            item: created.view,
            message: '已创建受限快捷指令令牌，请立即复制保存（关闭后不再显示明文）',
          },
          nonce
        );
        return;
      }

      if (pathname === '/api/auth/shortcut-tokens/revoke' && method === 'POST') {
        const body = await readJsonBody(req, this.maxBodyBytes, this.bodyTimeoutMs);
        const id = String(body.id || '').trim();
        if (!id) {
          this.writeJson(res, 400, { ok: false, message: '缺少必填参数 id' }, nonce);
          return;
        }
        let ok = false;
        try {
          ok = this.authStore.revokeShortcutToken(id);
        } catch {
          this.writeJson(
            res,
            500,
            { ok: false, error: 'persist_failed', message: '快捷指令令牌写盘失败，撤销未生效，请检查目录权限或磁盘空间' },
            nonce
          );
          return;
        }
        this.writeJson(
          res,
          ok ? 200 : 404,
          { ok, message: ok ? '已撤销该快捷指令令牌' : '未找到对应有效快捷指令令牌' },
          nonce
        );
        return;
      }

      if (pathname === '/api/auth/logout' && method === 'POST') {
        if (auth.sessionId && auth.sessionId !== 'legacy-session') {
          try {
            this.authStore.revokeSession(auth.sessionId);
          } catch {
            this.writeJson(
              res,
              500,
              { ok: false, error: 'persist_failed', message: '退出登录写盘失败，当前会话仍有效，请检查目录权限或磁盘空间' },
              nonce
            );
            return;
          }
        }
        this.writeJson(
          res,
          200,
          { ok: true, message: '当前设备已安全退出登录' },
          nonce,
          { 'Set-Cookie': this.buildClearSessionCookieHeader(req) }
        );
        return;
      }

      if (
        pathname === '/api/auth/sessions' ||
        pathname === '/api/auth/sessions/revoke' ||
        pathname === '/api/auth/boot-token/rotate' ||
        pathname === '/api/auth/shortcut-tokens' ||
        pathname === '/api/auth/shortcut-tokens/revoke' ||
        pathname === '/api/auth/logout'
      ) {
        this.writeJson(res, 405, { ok: false, error: 'method_not_allowed', message: '请求方法不受支持' }, nonce);
        return;
      }

      this.writeJson(res, 404, { ok: false, error: 'not_found', message: 'API 路径不存在' }, nonce);
      return;
    }

    if (pathname === '/api/events' && method === 'GET') {
      this.handleSseStream(req, res, nonce);
      return;
    }

    if (pathname === '/api/health' && method === 'GET') {
      const ov = await this.provider.getOverview();
      const nowMs = Date.now();
      const nextPollInSec =
        typeof ov.nextPollAt === 'number' && Number.isFinite(ov.nextPollAt)
          ? Math.max(0, Math.round((ov.nextPollAt - nowMs) / 1000))
          : null;
      const accountsOnline = Array.isArray(ov.accounts)
        ? ov.accounts.filter((a) => a.enabled && a.online).length
        : 0;
      const keepaliveRemainingSec = this.provider.getKeepaliveRemainingSec
        ? this.provider.getKeepaliveRemainingSec()
        : 0;
      this.writeJson(
        res,
        200,
        {
          ok: true,
          status: ov.running ? 'running' : 'paused',
          mode: ov.schedulerMode,
          uptimeSec: ov.uptimeSec ?? 0,
          nextPollInSec,
          accountsOnline,
          keepaliveRemainingSec,
          cloudMode: this.cloudMode,
          ts: nowMs,
        },
        nonce
      );
      return;
    }

    if (pathname === '/api/keepalive' && (method === 'GET' || method === 'POST')) {
      if (method === 'GET' && !this.hasExplicitTokenAuth(req, urlObj)) {
        this.writeJson(
          res,
          401,
          {
            ok: false,
            error: 'unauthorized',
            message: 'GET /api/keepalive 仅支持显式 token 参数或 X-Dashboard-Token 请求头，浏览器请使用 POST',
          },
          nonce
        );
        return;
      }
      if (!this.provider.triggerKeepalive) {
        this.writeJson(res, 501, { ok: false, message: '当前运行模式未启用保活热窗接口' }, nonce);
        return;
      }
      let rawDuration: unknown = urlObj.searchParams.get('duration');
      let rawScan: unknown = urlObj.searchParams.get('scan');
      if (method === 'POST') {
        const body = await readJsonBody(req, this.maxBodyBytes, this.bodyTimeoutMs);
        if (body.duration !== undefined) rawDuration = body.duration;
        if (body.scan !== undefined) rawScan = body.scan;
      }
      const parsedDuration = Number(rawDuration);
      const durationMin = Number.isFinite(parsedDuration) && rawDuration !== null && rawDuration !== ''
        ? Math.max(5, Math.min(240, Math.round(parsedDuration)))
        : 45;
      const triggerScan =
        rawScan === true ||
        rawScan === 1 ||
        String(rawScan || '').trim().toLowerCase() === '1' ||
        String(rawScan || '').trim().toLowerCase() === 'true';
      const result = await this.provider.triggerKeepalive(durationMin, triggerScan);
      this.publishEvent('keepalive', {
        ...result,
        durationMin,
        ts: Date.now(),
      });
      this.writeJson(res, result.ok ? 200 : 400, result, nonce);
      return;
    }

    if (pathname === '/api/scan-now' && method === 'POST') {
      await readJsonBody(req, this.maxBodyBytes, this.bodyTimeoutMs);
      if (!this.provider.triggerScanNow) {
        this.writeJson(res, 501, { ok: false, triggered: false, message: '当前运行模式不支持立即扫描' }, nonce);
        return;
      }
      const result = await this.provider.triggerScanNow();
      this.publishEvent('scan_triggered', { ...result, ts: Date.now() });
      this.writeJson(res, result.ok ? 200 : 400, result, nonce);
      return;
    }

    if (pathname === '/api/active-tasks' && method === 'GET') {
      const items = this.provider.getActiveHelperTasks ? this.provider.getActiveHelperTasks() : [];
      this.writeJson(res, 200, { ok: true, items: Array.isArray(items) ? items : [] }, nonce);
      return;
    }

    if (pathname === '/api/manual-sign' && method === 'POST') {
      const body = await readJsonBody(req, this.maxBodyBytes, this.bodyTimeoutMs);
      const mode = String(body.mode || '').trim();
      if (mode !== 'qr' && mode !== 'gesture' && mode !== 'password' && mode !== 'location') {
        this.writeJson(
          res,
          400,
          { ok: false, message: 'mode 参数无效，必须为 qr / gesture / password / location 之一' },
          nonce
        );
        return;
      }
      if (!this.provider.executeManualSign) {
        this.writeJson(res, 501, { ok: false, message: '当前运行模式不支持手动补签' }, nonce);
        return;
      }
      const result = await this.provider.executeManualSign({
        mode,
        qrText: typeof body.qrText === 'string' ? body.qrText : undefined,
        gestureCode: typeof body.gestureCode === 'string' ? body.gestureCode : undefined,
        signCode: typeof body.signCode === 'string' ? body.signCode : undefined,
        presetIndex: typeof body.presetIndex === 'number' ? body.presetIndex : undefined,
        taskToken: typeof body.taskToken === 'string' ? body.taskToken : undefined,
      });
      this.publishEvent('manual_sign', { mode, ok: result.ok, message: result.message, ts: Date.now() });
      this.writeJson(res, result.ok ? 200 : 400, result, nonce);
      return;
    }

    if (pathname === '/api/preset/select' && method === 'POST') {
      const body = await readJsonBody(req, this.maxBodyBytes, this.bodyTimeoutMs);
      const index = Number(body.index);
      if (!Number.isInteger(index) || index < 0) {
        this.writeJson(res, 400, { ok: false, message: 'index 参数必须为非负整数' }, nonce);
        return;
      }
      if (!this.provider.selectPresetAddress) {
        this.writeJson(res, 501, { ok: false, message: '当前运行模式不支持快捷切换预设位置' }, nonce);
        return;
      }
      const result = await this.provider.selectPresetAddress(index);
      if (result.ok) {
        this.publishEvent('config_updated', { updatedAt: new Date().toISOString() });
      }
      this.writeJson(res, result.ok ? 200 : 400, result, nonce);
      return;
    }

    if (pathname === '/api/overview' && method === 'GET') {
      const overview = await this.provider.getOverview();
      this.writeJson(res, 200, overview, nonce);
      return;
    }

    if (pathname === '/api/records' && method === 'GET') {
      const items = await this.provider.getAttendanceRecords();
      this.writeJson(res, 200, { ok: true, items: Array.isArray(items) ? items : [] }, nonce);
      return;
    }

    if (pathname === '/api/alerts' && method === 'GET') {
      const items = await this.provider.getSentinelAlerts();
      this.writeJson(res, 200, { ok: true, items: Array.isArray(items) ? items : [] }, nonce);
      return;
    }

    if (pathname === '/api/config' && method === 'GET') {
      const cfg = await this.provider.getConfig();
      this.writeJson(res, 200, sanitizeConfigForResponse(cfg), nonce);
      return;
    }

    if (pathname === '/api/config' && method === 'POST') {
      const body = (await readJsonBody(
        req,
        this.maxBodyBytes,
        this.bodyTimeoutMs
      )) as Partial<DashboardEditableConfig>;
      const validationErrors = validateConfigPatch(body);
      if (validationErrors.length > 0) {
        this.writeJson(
          res,
          400,
          { ok: false, message: validationErrors[0], errors: validationErrors },
          nonce
        );
        return;
      }
      const result = await this.provider.updateConfig(body);
      if (!result.ok) {
        this.writeJson(res, 400, result, nonce);
        return;
      }
      this.publishEvent('config_updated', { updatedAt: new Date().toISOString() });
      this.writeJson(res, 200, result, nonce);
      return;
    }

    if (pathname === '/api/records/clear' && method === 'POST') {
      const body = await readJsonBody(req, this.maxBodyBytes, this.bodyTimeoutMs);
      const activeId = String(body.activeId || '').trim();
      const accountKey = body.accountKey ? String(body.accountKey).trim() : undefined;
      if (!activeId) {
        this.writeJson(res, 400, { ok: false, message: '缺少必填参数 activeId' }, nonce);
        return;
      }
      const result = await this.provider.clearSignedRecord(activeId, accountKey);
      const code = result.ok ? 200 : 400;
      if (result.ok) {
        this.publishEvent('record_cleared', { activeId, accountKey, clearedAt: new Date().toISOString() });
      }
      this.writeJson(res, code, result, nonce);
      return;
    }

    if (pathname === '/api/diagnostics' && method === 'POST') {
      await readJsonBody(req, this.maxBodyBytes, this.bodyTimeoutMs);
      const report = await this.provider.runDiagnostics();
      this.publishEvent('diagnostics_completed', report);
      this.writeJson(res, 200, report, nonce);
      return;
    }

    if (pathname === '/api/schedule-reminder/snooze' && method === 'POST') {
      const body = await readJsonBody(req, this.maxBodyBytes, this.bodyTimeoutMs).catch(
        () => ({} as Record<string, unknown>)
      );
      const days = Number(body.days) || 7;
      if (!this.provider.snoozeScheduleReminder) {
        this.writeJson(res, 501, { ok: false, message: '当前实例未启用课表催更提醒' }, nonce);
        return;
      }
      const result = this.provider.snoozeScheduleReminder(days);
      this.publishEvent('schedule_reminder_snoozed', result);
      this.writeJson(res, 200, result, nonce);
      return;
    }

    if (pathname === '/api/account/login' && method === 'POST') {
      const body = await readJsonBody(req, this.maxBodyBytes, this.bodyTimeoutMs);
      const phone = String(body.phone || '').trim();
      const password = String(body.password || '');
      const alias = typeof body.alias === 'string' ? body.alias.trim() : undefined;
      if (!phone || !password) {
        this.writeJson(
          res,
          400,
          { ok: false, message: '手机号和密码均不能为空' },
          nonce
        );
        return;
      }
      if (!this.provider.loginAccount) {
        this.writeJson(res, 501, { ok: false, message: '当前实例未启用看板内登录刷新能力' }, nonce);
        return;
      }
      const result = await this.provider.loginAccount({
        phone,
        password,
        ...(alias ? { alias } : {}),
      });
      if (result.ok) {
        this.publishEvent('config_updated', { updatedAt: new Date().toISOString() });
        this.publishEvent('overview', { updatedAt: new Date().toISOString() });
      }
      this.writeJson(res, result.ok ? 200 : 400, result, nonce);
      return;
    }

    if (pathname === '/api/schedule/import-ics' && method === 'POST') {
      const body = await readJsonBody(
        req,
        Math.max(this.maxBodyBytes, MAX_ICS_BODY_BYTES),
        this.bodyTimeoutMs
      );
      const icsContent = typeof body.icsContent === 'string' ? body.icsContent : '';
      const termStartDate =
        typeof body.termStartDate === 'string' ? body.termStartDate.trim() : undefined;
      if (!icsContent.trim()) {
        this.writeJson(res, 400, { ok: false, message: '请提供有效的 .ics 日历内容' }, nonce);
        return;
      }
      if (!this.provider.importIcsSchedule) {
        this.writeJson(res, 501, { ok: false, message: '当前实例未启用 .ics 课表导入能力' }, nonce);
        return;
      }
      const result = await this.provider.importIcsSchedule({
        icsContent,
        ...(termStartDate ? { termStartDate } : {}),
      });
      this.writeJson(res, result.ok ? 200 : 400, result, nonce);
      return;
    }

    if (pathname === '/api/schedule/import-image' && method === 'POST') {
      const body = await readJsonBody(
        req,
        Math.max(this.maxBodyBytes, MAX_IMAGE_BODY_BYTES),
        Math.max(this.bodyTimeoutMs, 20000)
      );
      const imageBase64 = typeof body.imageBase64 === 'string' ? body.imageBase64 : '';
      const mimeType = typeof body.mimeType === 'string' ? body.mimeType.trim() : undefined;
      const termStartDate =
        typeof body.termStartDate === 'string' ? body.termStartDate.trim() : undefined;
      if (!imageBase64.trim()) {
        this.writeJson(res, 400, { ok: false, message: '请提供有效的课表图片 Base64 数据' }, nonce);
        return;
      }
      if (!this.provider.importImageSchedule) {
        this.writeJson(res, 501, { ok: false, message: '当前实例未启用 AI 截图识课表能力' }, nonce);
        return;
      }
      const result = await this.provider.importImageSchedule({
        imageBase64,
        ...(mimeType ? { mimeType } : {}),
        ...(termStartDate ? { termStartDate } : {}),
      });
      this.writeJson(res, result.ok ? 200 : 400, result, nonce);
      return;
    }

    if (pathname === '/api/quick-intake' && method === 'POST') {
      const body = await readJsonBody(
        req,
        Math.max(this.maxBodyBytes, MAX_IMAGE_BODY_BYTES),
        Math.max(this.bodyTimeoutMs, 20000)
      );
      const text = typeof body.text === 'string' ? body.text : undefined;
      const imageBase64 = typeof body.imageBase64 === 'string' ? body.imageBase64 : undefined;
      const mimeType = typeof body.mimeType === 'string' ? body.mimeType.trim() : undefined;
      const rawMode = String(body.mode || 'auto').trim().toLowerCase();
      const mode: 'auto' | 'qr' | 'password' | 'gesture' =
        rawMode === 'qr' || rawMode === 'password' || rawMode === 'gesture' ? rawMode : 'auto';
      if (!text?.trim() && !imageBase64?.trim()) {
        this.writeJson(
          res,
          400,
          { ok: false, message: '请提供 text（签到码/手势/二维码文本）或 imageBase64（截图）之一' },
          nonce
        );
        return;
      }
      if (!this.provider.handleQuickIntake) {
        this.writeJson(res, 501, { ok: false, message: '当前实例未启用快捷指令秒签入口' }, nonce);
        return;
      }
      const result = await this.provider.handleQuickIntake({
        text,
        imageBase64,
        mimeType,
        mode,
      });
      this.publishEvent('quick_intake', {
        ok: result.ok,
        detectedMode: result.detectedMode,
        message: result.message,
        ts: Date.now(),
      });
      this.writeJson(res, result.ok ? 200 : 400, result, nonce);
      return;
    }

    if (pathname === '/api/widget' && method === 'GET') {
      if (this.provider.getWidgetSummary) {
        const summary = await this.provider.getWidgetSummary();
        this.writeJson(res, 200, summary, nonce);
        return;
      }
      const ov = await this.provider.getOverview();
      const accountsOnline = Array.isArray(ov.accounts)
        ? ov.accounts.filter((a) => a.enabled && a.online).length
        : 0;
      this.writeJson(
        res,
        200,
        {
          ok: true,
          version: ov.version,
          status: ov.running ? 'running' : 'paused',
          mode: ov.schedulerMode,
          strictIdle: Boolean(ov.strictIdle),
          accountsOnline,
          accountsTotal: Array.isArray(ov.accounts) ? ov.accounts.length : 0,
          nextClass: ov.nextWindow || null,
          todaySigned: ov.stats?.successCount || 0,
          todayTotal: ov.stats?.totalAttempts || 0,
          upcomingDdls: [],
          updatedAt: new Date().toISOString(),
        } as WidgetSummaryResponse,
        nonce
      );
      return;
    }

    if (pathname === '/api/academic/radar' && method === 'GET') {
      const snapshot: AcademicRadarSnapshot = this.provider.getAcademicRadar
        ? await this.provider.getAcademicRadar()
        : { enabled: false, lastScanAt: null, items: [] };
      this.writeJson(res, 200, { ok: true, ...snapshot }, nonce);
      return;
    }

    if (pathname === '/api/academic/radar/scan' && method === 'POST') {
      await readJsonBody(req, this.maxBodyBytes, this.bodyTimeoutMs).catch(
        () => ({} as Record<string, unknown>)
      );
      if (!this.provider.triggerAcademicRadarScan) {
        this.writeJson(res, 501, { ok: false, message: '当前实例未启用学业雷达巡检' }, nonce);
        return;
      }
      const result = await this.provider.triggerAcademicRadarScan();
      this.publishEvent('academic_radar_updated', {
        itemCount: result.snapshot.items.length,
        ts: Date.now(),
      });
      this.writeJson(res, result.ok ? 200 : 400, result, nonce);
      return;
    }

    if (pathname === '/api/ledger/summary' && method === 'GET') {
      const items = this.provider.getCourseLedgerSummary
        ? await this.provider.getCourseLedgerSummary()
        : [];
      this.writeJson(res, 200, { ok: true, items: Array.isArray(items) ? items : [] }, nonce);
      return;
    }

    if (pathname === '/api/backup/export' && method === 'POST') {
      const body = await readJsonBody(req, this.maxBodyBytes, this.bodyTimeoutMs);
      const passphrase = typeof body.passphrase === 'string' ? body.passphrase : '';
      const githubToken = typeof body.githubToken === 'string' ? body.githubToken.trim() : undefined;
      const gistId = typeof body.gistId === 'string' ? body.gistId.trim() : undefined;
      if (!passphrase) {
        this.writeJson(res, 400, { ok: false, message: '请设置至少 12 位的强加密口令' }, nonce);
        return;
      }
      try {
        validateNewBackupPassphrase(passphrase);
      } catch (err: any) {
        this.writeJson(res, 400, { ok: false, message: String(err?.message || '加密口令不符合安全要求') }, nonce);
        return;
      }
      if (!this.provider.exportEncryptedBackup) {
        this.writeJson(res, 501, { ok: false, message: '当前实例未启用加密快照导出' }, nonce);
        return;
      }
      const result = await this.provider.exportEncryptedBackup({
        passphrase,
        ...(githubToken ? { githubToken } : {}),
        ...(gistId ? { gistId } : {}),
      });
      this.writeJson(res, result.ok ? 200 : 400, result, nonce);
      return;
    }

    if (pathname === '/api/backup/import' && method === 'POST') {
      const body = await readJsonBody(
        req,
        Math.max(this.maxBodyBytes, MAX_IMAGE_BODY_BYTES),
        Math.max(this.bodyTimeoutMs, 20000)
      );
      const passphrase = typeof body.passphrase === 'string' ? body.passphrase : '';
      const envelope = body.envelope as EncryptedBackupEnvelope | undefined;
      if (!passphrase || !envelope || typeof envelope !== 'object') {
        this.writeJson(res, 400, { ok: false, message: '请提供有效的加密快照与解密口令' }, nonce);
        return;
      }
      if (!this.provider.importEncryptedBackup) {
        this.writeJson(res, 501, { ok: false, message: '当前实例未启用加密快照恢复' }, nonce);
        return;
      }
      const result = await this.provider.importEncryptedBackup({ passphrase, envelope });
      if (result.ok) {
        this.publishEvent('backup_restored', {
          restoredFiles: result.restoredFiles || [],
          restoredAt: new Date().toISOString(),
        });
        this.publishEvent('config_updated', { updatedAt: new Date().toISOString() });
      }
      this.writeJson(res, result.ok ? 200 : 400, result, nonce);
      return;
    }

    if (pathname === '/api/assistant/state' && method === 'GET') {
      if (!this.provider.getAssistantState) {
        this.writeJson(res, 501, { ok: false, message: '当前实例未启用内置向导助手' }, nonce);
        return;
      }
      const state = await this.provider.getAssistantState();
      this.writeJson(res, 200, state, nonce);
      return;
    }

    if (pathname === '/api/assistant/message' && method === 'POST') {
      const body = await readJsonBody(req, this.maxBodyBytes, this.bodyTimeoutMs);
      if (!this.provider.handleAssistantMessage) {
        this.writeJson(res, 501, { ok: false, message: '当前实例未启用内置向导助手对话' }, nonce);
        return;
      }
      const rawAction = typeof body.action === 'string' ? body.action.trim() : '';
      const validAction =
        rawAction === 'enable_strict_schedule' ||
        rawAction === 'keepalive_45' ||
        rawAction === 'trigger_scan' ||
        rawAction === 'run_diagnostics'
          ? rawAction
          : undefined;
      const result = await this.provider.handleAssistantMessage({
        text: typeof body.text === 'string' ? body.text : undefined,
        ...(validAction ? { action: validAction } : {}),
      });
      if (result.ok && result.undo) {
        this.publishEvent('config_updated', { updatedAt: new Date().toISOString() });
      }
      this.writeJson(res, result.ok ? 200 : 400, result, nonce);
      return;
    }

    if (pathname === '/api/assistant/intake' && method === 'POST') {
      const body = await readJsonBody(
        req,
        Math.max(this.maxBodyBytes, MAX_IMAGE_BODY_BYTES),
        Math.max(this.bodyTimeoutMs, 25000)
      );
      if (!this.provider.handleAssistantIntake) {
        this.writeJson(res, 501, { ok: false, message: '当前实例未启用小助手万能投递箱' }, nonce);
        return;
      }
      const rawTarget = typeof body.imageTarget === 'string' ? body.imageTarget.trim() : '';
      const imageTarget =
        rawTarget === 'face' || rawTarget === 'photo' || rawTarget === 'schedule'
          ? rawTarget
          : undefined;
      const result = await this.provider.handleAssistantIntake({
        fileName: typeof body.fileName === 'string' ? body.fileName : undefined,
        mimeType: typeof body.mimeType === 'string' ? body.mimeType : undefined,
        textContent: typeof body.textContent === 'string' ? body.textContent : undefined,
        base64Data: typeof body.base64Data === 'string' ? body.base64Data : undefined,
        confirm: Boolean(body.confirm),
        ...(imageTarget ? { imageTarget } : {}),
        passphrase: typeof body.passphrase === 'string' ? body.passphrase : undefined,
        decodedQrText: typeof body.decodedQrText === 'string' ? body.decodedQrText : undefined,
        addressLabel: typeof body.addressLabel === 'string' ? body.addressLabel : undefined,
      });
      if (result.ok && (result.undo || result.detectedKind === 'backup')) {
        this.publishEvent('config_updated', { updatedAt: new Date().toISOString() });
      }
      this.writeJson(res, result.ok ? 200 : 400, result, nonce);
      return;
    }

    if (pathname === '/api/assistant/undo' && method === 'POST') {
      const body = await readJsonBody(req, this.maxBodyBytes, this.bodyTimeoutMs).catch(
        () => ({} as Record<string, unknown>)
      );
      if (!this.provider.undoLastAssistantAction) {
        this.writeJson(res, 501, { ok: false, message: '当前实例未启用小助手一键撤销' }, nonce);
        return;
      }
      const undoId = typeof body.undoId === 'string' ? body.undoId.trim() : undefined;
      const result = await this.provider.undoLastAssistantAction(undoId);
      if (result.ok) {
        this.publishEvent('config_updated', { updatedAt: new Date().toISOString() });
      }
      this.writeJson(res, result.ok ? 200 : 400, result, nonce);
      return;
    }

    if (pathname === '/api/system/manual' && method === 'GET') {
      const payload = this.provider.getUserManual
        ? this.provider.getUserManual()
        : getUserManualPayload('v7.2.0');
      this.writeJson(res, 200, payload, nonce);
      return;
    }

    if (pathname === '/api/system/update-status' && method === 'GET') {
      if (!this.provider.getSystemUpdateStatus) {
        this.writeJson(res, 501, { ok: false, message: '当前实例未启用云端更新检查' }, nonce);
        return;
      }
      const checkParam = String(urlObj.searchParams.get('check') || '').trim().toLowerCase();
      const fetchRemote = checkParam === '1' || checkParam === 'true' || checkParam === 'yes';
      const status = await this.provider.getSystemUpdateStatus({ fetchRemote });
      this.writeJson(res, 200, status, nonce);
      return;
    }

    if (pathname === '/api/system/self-update' && method === 'POST') {
      const body = await readJsonBody(req, this.maxBodyBytes, this.bodyTimeoutMs).catch(
        () => ({} as Record<string, unknown>)
      );
      if (!body.confirm) {
        this.writeJson(res, 400, { ok: false, message: '请确认后再执行一键更新并重启（confirm: true）' }, nonce);
        return;
      }
      if (!this.provider.triggerSystemSelfUpdate) {
        this.writeJson(res, 501, { ok: false, message: '当前实例未启用云端一键更新' }, nonce);
        return;
      }
      const result = await this.provider.triggerSystemSelfUpdate();
      this.publishEvent('system_update_status', {
        state: result.status.state,
        started: result.started,
        message: result.message,
        ts: Date.now(),
      });
      this.writeJson(res, result.ok ? 200 : 400, result, nonce);
      return;
    }

    if (
      pathname === '/api/overview' ||
      pathname === '/api/records' ||
      pathname === '/api/alerts' ||
      pathname === '/api/config' ||
      pathname === '/api/records/clear' ||
      pathname === '/api/diagnostics' ||
      pathname === '/api/events' ||
      pathname === '/api/health' ||
      pathname === '/api/keepalive' ||
      pathname === '/api/scan-now' ||
      pathname === '/api/active-tasks' ||
      pathname === '/api/manual-sign' ||
      pathname === '/api/preset/select' ||
      pathname === '/api/schedule-reminder/snooze' ||
      pathname === '/api/account/login' ||
      pathname === '/api/schedule/import-ics' ||
      pathname === '/api/schedule/import-image' ||
      pathname === '/api/quick-intake' ||
      pathname === '/api/widget' ||
      pathname === '/api/academic/radar' ||
      pathname === '/api/academic/radar/scan' ||
      pathname === '/api/ledger/summary' ||
      pathname === '/api/backup/export' ||
      pathname === '/api/backup/import' ||
      pathname === '/api/assistant/state' ||
      pathname === '/api/assistant/message' ||
      pathname === '/api/assistant/intake' ||
      pathname === '/api/assistant/undo' ||
      pathname === '/api/system/manual' ||
      pathname === '/api/system/update-status' ||
      pathname === '/api/system/self-update'
    ) {
      this.writeJson(res, 405, { ok: false, error: 'method_not_allowed', message: '请求方法不受支持' }, nonce);
      return;
    }

    this.writeJson(res, 404, { ok: false, error: 'not_found', message: 'API 路径不存在' }, nonce);
  }

  private handleSseStream(req: IncomingMessage, res: ServerResponse, nonce: string): void {
    if (this.sseClients.size >= this.maxSseClients) {
      this.writeJson(
        res,
        503,
        { ok: false, error: 'too_many_connections', message: '实时连接数已达上限，请关闭多余标签页后重试' },
        nonce
      );
      return;
    }

    res.writeHead(200, {
      ...buildSecurityHeaders(nonce),
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    this.sseClients.add(res);
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, ts: Date.now() })}\n\n`);

    const cleanup = () => {
      this.sseClients.delete(res);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }
}
