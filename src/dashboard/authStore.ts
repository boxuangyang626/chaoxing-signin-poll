import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  atomicWriteFileSync,
  backupCorruptFileSync,
  getDataDir,
  sleepSyncMs,
} from '../utils/storagePath';

export type ShortcutTokenScope = 'keepalive' | 'health' | 'widget' | 'quick_intake';

export const ALL_SHORTCUT_SCOPES: readonly ShortcutTokenScope[] = [
  'keepalive',
  'health',
  'widget',
  'quick_intake',
] as const;

export const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 天
export const DEFAULT_LEGACY_MIGRATION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 保留导出常量以兼容既有引用
const SHORTCUT_TOKEN_PREFIX = 'cxst_';
const MAX_STORED_SESSIONS = 100;
const MAX_STORED_SHORTCUT_TOKENS = 50;
const MAX_REVOKED_LEGACY_HASHES = 200;
const REVOKED_TOKENS_FILENAME = 'dashboard-revoked-tokens.json';
const AUTH_LOCK_FILENAME = 'dashboard-auth.lock';
const LOCK_TIMEOUT_MS = 5_000;
const STALE_LOCK_MS = 15_000;
const METADATA_LOCK_TIMEOUT_MS = 200;
const MAX_CONSISTENT_READ_RETRIES = 3;

interface StoredDeviceSession {
  id: string;
  secretHash: string;
  deviceLabel: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  revokedAt?: number;
}

interface StoredShortcutToken {
  id: string;
  name: string;
  tokenHash: string;
  prefixMasked: string;
  scopes: ShortcutTokenScope[];
  createdAt: number;
  lastUsedAt?: number;
  expiresAt: number | null;
  revokedAt?: number;
  legacyMigrated?: boolean;
  internalHealthProbe?: boolean;
}

interface PersistedAuthState {
  version: 1 | 2;
  bootTokenHash: string;
  bootTokenRotatedAt: number;
  legacyMigrationCompletedAt?: number;
  revokedLegacyBootTokenHashes?: string[];
  sessions: StoredDeviceSession[];
  shortcutTokens: StoredShortcutToken[];
}

export interface DeviceSessionPublicView {
  id: string;
  deviceLabel: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  isCurrent: boolean;
}

export interface ShortcutTokenPublicView {
  id: string;
  name: string;
  prefixMasked: string;
  scopes: ShortcutTokenScope[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  legacyMigrated: boolean;
  expired: boolean;
}

export interface DashboardAuthStateSnapshot {
  bootTokenRotatedAt: string;
  activeSessionCount: number;
  sessions: DeviceSessionPublicView[];
  shortcutTokens: ShortcutTokenPublicView[];
  persistSessions: boolean;
  revokeSessionsOnRestart: boolean;
}

export interface DashboardAuthStoreOptions {
  filePath?: string;
  legacyTokenFilePath?: string;
  healthProbeTokenFilePath?: string;
  revokedTokensFilePath?: string;
  /** 仅用于无持久化单元测试或兼容路径的初始启动令牌 */
  initialBootToken?: string;
  /** 外部环境变量 / instabox.env 显式传入的 DASHBOARD_ACCESS_TOKEN */
  envBootToken?: string;
  persistSessions?: boolean;
  revokeSessionsOnRestart?: boolean;
  sessionTtlMs?: number;
  legacyMigrationTtlMs?: number;
  now?: () => number;
}

function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(String(raw || ''), 'utf8').digest('hex');
}

function timingSafeHexEqual(hexA: string, hexB: string): boolean {
  if (!hexA || !hexB || hexA.length !== hexB.length) return false;
  try {
    const a = Buffer.from(hexA, 'hex');
    const b = Buffer.from(hexB, 'hex');
    if (a.length === 0 || a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function sanitizeScopes(rawScopes: unknown): ShortcutTokenScope[] {
  if (!Array.isArray(rawScopes)) return [];
  const allowed = new Set<string>(ALL_SHORTCUT_SCOPES);
  const out: ShortcutTokenScope[] = [];
  for (const item of rawScopes) {
    const s = String(item || '').trim() as ShortcutTokenScope;
    if (allowed.has(s) && !out.includes(s)) {
      out.push(s);
    }
  }
  return out;
}

const REVOKED_ENV_TOKEN_GUIDE =
  '检测到环境变量或 data/instabox.env 中的 DASHBOARD_ACCESS_TOKEN 仍为已作废的旧令牌，已自动忽略该旧环境变量令牌并使用有效（或新生成）的启动令牌继续启动（旧令牌仍一律返回 401）。请按以下方式清理：' +
  '（1）删除 data/instabox.env 或外部环境变量中的旧 DASHBOARD_ACCESS_TOKEN 行后重启（程序会自动维护全新令牌在 data/dashboard-token.txt，权限 0600）；' +
  '或（2）把它改为全新的高随机令牌后重启。安全获取新配对链接：云端运行 bash scripts/instabox-start.sh urls，本机查看 data/dashboard-token.txt（日志绝不打印明文）。';

const UNVERIFIED_ENV_TOKEN_GUIDE =
  '检测到认证状态或独立作废记录文件曾损坏/缺失，无法确认环境变量或 data/instabox.env 中的 DASHBOARD_ACCESS_TOKEN 是否已作废。' +
  '为安全起见，已自动忽略该环境变量令牌并继续使用有效（或新生成）的启动令牌启动（旧令牌仍一律返回 401）。请按以下方式清理：' +
  '（1）删除 data/instabox.env 或外部环境变量中的旧 DASHBOARD_ACCESS_TOKEN 行；' +
  '或（2）改为全新高随机令牌后再重启。安全获取新配对链接：云端运行 bash scripts/instabox-start.sh urls，本机查看 data/dashboard-token.txt（权限 0600，日志绝不打印明文）。';

function maskTokenPrefix(token: string): string {
  const raw = String(token || '').trim();
  if (raw.length <= 10) return `${raw.slice(0, 3)}***`;
  return `${raw.slice(0, 8)}***${raw.slice(-4)}`;
}

function cloneState(state: PersistedAuthState): PersistedAuthState {
  return {
    version: state.version,
    bootTokenHash: state.bootTokenHash,
    bootTokenRotatedAt: state.bootTokenRotatedAt,
    ...(typeof state.legacyMigrationCompletedAt === 'number'
      ? { legacyMigrationCompletedAt: state.legacyMigrationCompletedAt }
      : {}),
    ...(Array.isArray(state.revokedLegacyBootTokenHashes)
      ? { revokedLegacyBootTokenHashes: [...state.revokedLegacyBootTokenHashes] }
      : {}),
    sessions: state.sessions.map((s) => ({ ...s })),
    shortcutTokens: state.shortcutTokens.map((t) => ({ ...t, scopes: [...t.scopes] })),
  };
}

function isHashInList(candidateHash: string, hashes?: string[]): boolean {
  if (!candidateHash || !Array.isArray(hashes) || hashes.length === 0) return false;
  return hashes.some((h) => timingSafeHexEqual(candidateHash, h));
}

function addUniqueHash(list: string[], hash: string): string[] {
  if (!hash || hash.length !== 64) return list;
  if (list.some((h) => h === hash)) return list;
  const next = [...list, hash];
  return next.slice(-MAX_REVOKED_LEGACY_HASHES);
}

function mergeUniqueHashes(...lists: Array<string[] | undefined>): string[] {
  let out: string[] = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string' && /^[0-9a-f]{64}$/i.test(item)) {
        out = addUniqueHash(out, item.toLowerCase());
      }
    }
  }
  return out;
}

export function parseDeviceLabel(userAgent?: string | null): string {
  const ua = String(userAgent || '').replace(/[\r\n\t]+/g, ' ').trim();
  if (!ua) return '未知设备';
  let osLabel = '';
  if (/iPhone/i.test(ua)) osLabel = 'iPhone';
  else if (/iPad/i.test(ua)) osLabel = 'iPad';
  else if (/Android/i.test(ua)) osLabel = 'Android';
  else if (/Macintosh|Mac OS X/i.test(ua)) osLabel = 'macOS';
  else if (/Windows/i.test(ua)) osLabel = 'Windows';
  else if (/Linux/i.test(ua)) osLabel = 'Linux';

  let browserLabel = '';
  if (/Edg\//i.test(ua)) browserLabel = 'Edge';
  else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browserLabel = 'Chrome';
  else if (/Firefox\//i.test(ua)) browserLabel = 'Firefox';
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browserLabel = 'Safari';
  else if (/curl/i.test(ua)) browserLabel = 'curl';

  const combined = [osLabel, browserLabel].filter(Boolean).join(' ');
  if (combined) return combined.slice(0, 48);
  return ua.slice(0, 32) || '未知设备';
}

export class DashboardAuthStore {
  private readonly filePath?: string;
  private readonly legacyTokenFilePath?: string;
  private readonly healthProbeTokenFilePath?: string;
  private readonly revokedTokensFilePath?: string;
  private readonly lockFilePath?: string;
  private readonly persistSessions: boolean;
  private readonly revokeSessionsOnRestart: boolean;
  private readonly sessionTtlMs: number;
  private readonly legacyMigrationTtlMs: number;
  private readonly nowFn: () => number;

  private state: PersistedAuthState;
  private volatileBootToken?: string;
  private lastInitialShortcutToken?: string;
  private migratedLegacyToken = false;
  private ignoredRevokedEnvTokenWarning: string | null = null;
  private lastSyncedAuthSha256 = '';
  private lastSyncedRevokedSha256 = '';

  constructor(options: DashboardAuthStoreOptions = {}) {
    this.filePath = options.filePath;
    this.legacyTokenFilePath = options.legacyTokenFilePath;
    this.healthProbeTokenFilePath = options.healthProbeTokenFilePath;
    this.revokedTokensFilePath = options.revokedTokensFilePath || (
      this.filePath ? path.join(path.dirname(this.filePath), REVOKED_TOKENS_FILENAME) : undefined
    );
    this.lockFilePath = this.filePath
      ? path.join(path.dirname(this.filePath), AUTH_LOCK_FILENAME)
      : undefined;
    this.persistSessions = Boolean(options.persistSessions);
    this.revokeSessionsOnRestart = Boolean(options.revokeSessionsOnRestart);
    this.sessionTtlMs = Math.max(60_000, options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS);
    this.legacyMigrationTtlMs = Math.max(
      60_000,
      options.legacyMigrationTtlMs ?? DEFAULT_LEGACY_MIGRATION_TTL_MS
    );
    this.nowFn = options.now ?? (() => Date.now());

    this.state = this.withFileLock(() => {
      const initialized = this.initialize(options.initialBootToken, options.envBootToken);
      this.state = initialized;
      if (
        this.persistSessions &&
        this.revokeSessionsOnRestart &&
        (this.state.sessions.length > 0 || this.state.shortcutTokens.some((t) => !t.internalHealthProbe && !t.revokedAt))
      ) {
        const next = cloneState(this.state);
        next.sessions = [];
        next.shortcutTokens = next.shortcutTokens.filter((t) => t.internalHealthProbe);
        this.commitStateUnlocked(next);
      }
      this.ensureInternalHealthProbeTokenIfConfiguredUnlocked();
      this.recordCurrentDiskFingerprints();
      return this.state;
    });
  }

  private now(): number {
    return this.nowFn();
  }

  private sha256Buffer(buf: Buffer): string {
    return crypto.createHash('sha256').update(buf).digest('hex');
  }

  private isLockStale(): boolean {
    if (!this.lockFilePath) return false;
    try {
      const st = fs.statSync(this.lockFilePath);
      return Date.now() - st.mtimeMs >= STALE_LOCK_MS;
    } catch {
      return false;
    }
  }

  private tryRemoveStaleLock(): void {
    if (!this.lockFilePath) return;
    if (!this.isLockStale()) return;
    try {
      fs.unlinkSync(this.lockFilePath);
    } catch {
      // 已被其他进程抢先清理
    }
  }

  private acquireLock(timeoutMs: number): string {
    if (!this.lockFilePath) return '';
    fs.mkdirSync(path.dirname(this.lockFilePath), { recursive: true });
    const owner = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        const fd = fs.openSync(this.lockFilePath, 'wx', 0o600);
        try {
          fs.writeFileSync(fd, `${JSON.stringify({ owner, pid: process.pid, createdAt: Date.now() })}\n`, 'utf8');
        } finally {
          fs.closeSync(fd);
        }
        return owner;
      } catch (err: any) {
        if (err?.code !== 'EEXIST') {
          throw new Error(`无法创建认证锁文件：${String(err?.message || err)}`);
        }
        this.tryRemoveStaleLock();
        if (Date.now() >= deadline) {
          throw new Error('等待认证状态锁超时，已中止操作以防止并发覆盖');
        }
        sleepSyncMs(15 + Math.floor(Math.random() * 15));
      }
    }
  }

  private releaseLock(owner: string): void {
    if (!this.lockFilePath || !owner) return;
    try {
      if (!fs.existsSync(this.lockFilePath)) return;
      const raw = fs.readFileSync(this.lockFilePath, 'utf8');
      const parsed = JSON.parse(raw) as { owner?: unknown };
      if (parsed && parsed.owner === owner) {
        fs.unlinkSync(this.lockFilePath);
      }
    } catch {
      // 锁已被回收或无法读取，不误删他人锁
    }
  }

  private withFileLock<T>(fn: () => T, timeoutMs: number = LOCK_TIMEOUT_MS): T {
    if (!this.lockFilePath) {
      return fn();
    }
    const owner = this.acquireLock(timeoutMs);
    try {
      return fn();
    } finally {
      this.releaseLock(owner);
    }
  }

  private waitForLockClear(timeoutMs: number = LOCK_TIMEOUT_MS): boolean {
    if (!this.lockFilePath) return true;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (!fs.existsSync(this.lockFilePath)) return true;
      this.tryRemoveStaleLock();
      if (!fs.existsSync(this.lockFilePath)) return true;
      if (Date.now() >= deadline) return false;
      sleepSyncMs(15);
    }
  }

  private parsePersistedAuthBytes(
    rawBytes: Buffer
  ): { ok: true; state: PersistedAuthState } | { ok: false } {
    const now = this.now();
    try {
      const parsed = JSON.parse(rawBytes.toString('utf8')) as Partial<PersistedAuthState>;
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        typeof parsed.bootTokenHash !== 'string' ||
        !/^[0-9a-f]{64}$/i.test(parsed.bootTokenHash)
      ) {
        return { ok: false };
      }

      const loadedSessions: StoredDeviceSession[] = this.persistSessions && Array.isArray(parsed.sessions)
        ? parsed.sessions
          .filter(
            (s) =>
              s &&
              typeof s.id === 'string' &&
              typeof s.secretHash === 'string' &&
              s.secretHash.length === 64 &&
              typeof s.expiresAt === 'number'
          )
          .map((s) => ({
            id: s.id,
            secretHash: s.secretHash,
            deviceLabel: String(s.deviceLabel || '未知设备').slice(0, 48),
            createdAt: Number(s.createdAt) || now,
            lastSeenAt: Number(s.lastSeenAt) || now,
            expiresAt: Number(s.expiresAt) || now,
            ...(typeof s.revokedAt === 'number' ? { revokedAt: s.revokedAt } : {}),
          }))
        : [];

      const loadedShortcuts: StoredShortcutToken[] = Array.isArray(parsed.shortcutTokens)
        ? parsed.shortcutTokens
          .filter(
            (t) =>
              t &&
              typeof t.id === 'string' &&
              typeof t.tokenHash === 'string' &&
              t.tokenHash.length === 64
          )
          .map((t) => ({
            id: t.id,
            name: String(t.name || '快捷指令令牌').slice(0, 64),
            tokenHash: t.tokenHash,
            prefixMasked: String(t.prefixMasked || '***').slice(0, 32),
            scopes: sanitizeScopes(t.scopes),
            createdAt: Number(t.createdAt) || now,
            ...(typeof t.lastUsedAt === 'number' ? { lastUsedAt: t.lastUsedAt } : {}),
            expiresAt: typeof t.expiresAt === 'number' ? t.expiresAt : null,
            ...(typeof t.revokedAt === 'number' ? { revokedAt: t.revokedAt } : {}),
            ...(t.legacyMigrated ? { legacyMigrated: true } : {}),
            ...(t.internalHealthProbe ? { internalHealthProbe: true } : {}),
          }))
        : [];

      return {
        ok: true,
        state: {
          version: parsed.version === 1 ? 1 : 2,
          bootTokenHash: parsed.bootTokenHash.toLowerCase(),
          bootTokenRotatedAt: Number(parsed.bootTokenRotatedAt) || now,
          ...(typeof parsed.legacyMigrationCompletedAt === 'number'
            ? { legacyMigrationCompletedAt: parsed.legacyMigrationCompletedAt }
            : {}),
          ...(Array.isArray(parsed.revokedLegacyBootTokenHashes)
            ? { revokedLegacyBootTokenHashes: mergeUniqueHashes(parsed.revokedLegacyBootTokenHashes) }
            : {}),
          sessions: loadedSessions,
          shortcutTokens: loadedShortcuts,
        },
      };
    } catch {
      return { ok: false };
    }
  }

  private readDiskStateStrictUnlocked():
    | { ok: true; state: PersistedAuthState; authSha256: string; revokedSha256: string }
    | { ok: false; reason: string } {
    if (!this.filePath) {
      return { ok: false, reason: '未配置持久化文件路径' };
    }
    try {
      if (!fs.existsSync(this.filePath)) {
        return { ok: false, reason: '认证状态文件不存在' };
      }
      const authStat = fs.statSync(this.filePath);
      if (!authStat.isFile()) {
        return { ok: false, reason: '认证状态路径不是普通文件' };
      }
      const authBytes = fs.readFileSync(this.filePath);
      const parsedAuth = this.parsePersistedAuthBytes(authBytes);
      if (!parsedAuth.ok) {
        return { ok: false, reason: '认证状态文件已损坏或格式无效' };
      }

      let revokedSha256 = '';
      let externalRevokedHashes: string[] = [];
      if (this.revokedTokensFilePath && fs.existsSync(this.revokedTokensFilePath)) {
        const revStat = fs.statSync(this.revokedTokensFilePath);
        if (!revStat.isFile()) {
          return { ok: false, reason: '独立作废记录路径不是普通文件' };
        }
        const revBytes = fs.readFileSync(this.revokedTokensFilePath);
        revokedSha256 = this.sha256Buffer(revBytes);
        const parsedRev = JSON.parse(revBytes.toString('utf8')) as { revokedBootTokenHashes?: unknown };
        if (
          !parsedRev ||
          typeof parsedRev !== 'object' ||
          Array.isArray(parsedRev) ||
          !Array.isArray(parsedRev.revokedBootTokenHashes)
        ) {
          return { ok: false, reason: '独立作废记录文件已损坏或格式无效' };
        }
        externalRevokedHashes = mergeUniqueHashes(parsedRev.revokedBootTokenHashes as string[]);
      }

      // 三文件半提交/篡改不变量：当前 bootTokenHash 绝不允许同时存在于独立作废记录中
      if (isHashInList(parsedAuth.state.bootTokenHash, externalRevokedHashes)) {
        return { ok: false, reason: '认证状态与独立作废记录不一致（检测到半提交中间态或篡改）' };
      }

      const mergedRevoked = mergeUniqueHashes(
        parsedAuth.state.revokedLegacyBootTokenHashes,
        externalRevokedHashes
      );
      if (mergedRevoked.length > 0) {
        parsedAuth.state.revokedLegacyBootTokenHashes = mergedRevoked;
      }

      return {
        ok: true,
        state: parsedAuth.state,
        authSha256: this.sha256Buffer(authBytes),
        revokedSha256,
      };
    } catch (err: any) {
      return { ok: false, reason: `读取认证状态失败：${String(err?.message || err)}` };
    }
  }

  private recordCurrentDiskFingerprints(): void {
    if (!this.filePath) return;
    try {
      if (fs.existsSync(this.filePath) && fs.statSync(this.filePath).isFile()) {
        this.lastSyncedAuthSha256 = this.sha256Buffer(fs.readFileSync(this.filePath));
      } else {
        this.lastSyncedAuthSha256 = '';
      }
      if (
        this.revokedTokensFilePath &&
        fs.existsSync(this.revokedTokensFilePath) &&
        fs.statSync(this.revokedTokensFilePath).isFile()
      ) {
        this.lastSyncedRevokedSha256 = this.sha256Buffer(fs.readFileSync(this.revokedTokensFilePath));
      } else {
        this.lastSyncedRevokedSha256 = '';
      }
    } catch {
      this.lastSyncedAuthSha256 = '';
      this.lastSyncedRevokedSha256 = '';
    }
  }

  private applyReloadedState(disk: { state: PersistedAuthState; authSha256: string; revokedSha256: string }): void {
    if (
      disk.authSha256 === this.lastSyncedAuthSha256 &&
      disk.revokedSha256 === this.lastSyncedRevokedSha256
    ) {
      return;
    }
    this.state = disk.state;
    this.lastSyncedAuthSha256 = disk.authSha256;
    this.lastSyncedRevokedSha256 = disk.revokedSha256;
    if (
      !this.volatileBootToken ||
      !timingSafeHexEqual(sha256Hex(this.volatileBootToken), disk.state.bootTokenHash)
    ) {
      const fromFile = this.readLegacyTokenFromFile();
      if (fromFile && timingSafeHexEqual(sha256Hex(fromFile), disk.state.bootTokenHash)) {
        this.volatileBootToken = fromFile;
      } else {
        this.volatileBootToken = undefined;
      }
    }
  }

  private syncFromDiskForRead(): boolean {
    if (!this.filePath) return true;
    for (let attempt = 0; attempt < MAX_CONSISTENT_READ_RETRIES; attempt += 1) {
      if (!this.waitForLockClear(LOCK_TIMEOUT_MS)) {
        return false;
      }
      const disk = this.readDiskStateStrictUnlocked();
      if (this.lockFilePath && fs.existsSync(this.lockFilePath)) {
        continue;
      }
      if (!disk.ok) {
        return false;
      }
      this.applyReloadedState(disk);
      return true;
    }
    return false;
  }

  private withWriteLockAndFreshState<T>(
    mutator: (freshState: PersistedAuthState) => {
      nextState?: PersistedAuthState;
      tokenFilePlain?: string;
      nextVolatileBootToken?: string;
      result: T;
    }
  ): T {
    if (!this.filePath) {
      const outcome = mutator(cloneState(this.state));
      if (outcome.nextState) {
        this.commitStateUnlocked(outcome.nextState, {
          tokenFilePlain: outcome.tokenFilePlain,
          nextVolatileBootToken: outcome.nextVolatileBootToken,
        });
      }
      return outcome.result;
    }

    return this.withFileLock(() => {
      const disk = this.readDiskStateStrictUnlocked();
      if (disk.ok === false) {
        throw new Error(`认证状态不可读或已损坏，拒绝写入：${disk.reason}`);
      }
      this.applyReloadedState(disk);
      const outcome = mutator(cloneState(disk.state));
      if (outcome.nextState) {
        this.commitStateUnlocked(outcome.nextState, {
          tokenFilePlain: outcome.tokenFilePlain,
          nextVolatileBootToken: outcome.nextVolatileBootToken,
        });
      }
      return outcome.result;
    });
  }

  private tryUpdateMetadataUnderLock(mutator: (freshState: PersistedAuthState) => boolean): void {
    if (!this.filePath) {
      mutator(this.state);
      return;
    }
    let owner = '';
    try {
      owner = this.acquireLock(METADATA_LOCK_TIMEOUT_MS);
    } catch {
      return;
    }
    try {
      const disk = this.readDiskStateStrictUnlocked();
      if (!disk.ok) return;
      const fresh = cloneState(disk.state);
      const changed = mutator(fresh);
      if (!changed) {
        this.applyReloadedState(disk);
        return;
      }
      const nextRaw = Buffer.from(this.serializeState(fresh), 'utf8');
      atomicWriteFileSync(this.filePath, nextRaw, 0o600);
      this.state = fresh;
      this.lastSyncedAuthSha256 = this.sha256Buffer(nextRaw);
      this.lastSyncedRevokedSha256 = disk.revokedSha256;
    } catch (err: any) {
      console.warn(`[dashboard][auth] 认证活跃时间写盘失败: ${err?.message || err}`);
    } finally {
      this.releaseLock(owner);
    }
  }

  private readLegacyTokenFromFile(): string {
    if (!this.legacyTokenFilePath) return '';
    try {
      if (!fs.existsSync(this.legacyTokenFilePath)) return '';
      const stat = fs.statSync(this.legacyTokenFilePath);
      if (!stat.isFile()) return '';
      return fs.readFileSync(this.legacyTokenFilePath, 'utf8').trim();
    } catch {
      return '';
    }
  }

  private serializeState(targetState: PersistedAuthState): string {
    const toPersist: PersistedAuthState = {
      version: targetState.version,
      bootTokenHash: targetState.bootTokenHash,
      bootTokenRotatedAt: targetState.bootTokenRotatedAt,
      ...(typeof targetState.legacyMigrationCompletedAt === 'number'
        ? { legacyMigrationCompletedAt: targetState.legacyMigrationCompletedAt }
        : {}),
      ...(Array.isArray(targetState.revokedLegacyBootTokenHashes) &&
      targetState.revokedLegacyBootTokenHashes.length > 0
        ? {
          revokedLegacyBootTokenHashes: targetState.revokedLegacyBootTokenHashes.slice(
            -MAX_REVOKED_LEGACY_HASHES
          ),
        }
        : {}),
      sessions: this.persistSessions ? targetState.sessions.slice(-MAX_STORED_SESSIONS) : [],
      shortcutTokens: targetState.shortcutTokens.slice(-MAX_STORED_SHORTCUT_TOKENS),
    };
    return `${JSON.stringify(toPersist, null, 2)}\n`;
  }

  private serializeRevokedStore(hashes?: string[]): string {
    const clean = mergeUniqueHashes(hashes);
    return `${JSON.stringify({
      version: 1,
      updatedAt: this.now(),
      revokedBootTokenHashes: clean,
    }, null, 2)}\n`;
  }

  private loadExternalRevokedHashes(): { hashes: string[]; existed: boolean; corrupted: boolean } {
    if (!this.revokedTokensFilePath || !fs.existsSync(this.revokedTokensFilePath)) {
      return { hashes: [], existed: false, corrupted: false };
    }
    try {
      const stat = fs.statSync(this.revokedTokensFilePath);
      if (!stat.isFile()) {
        return { hashes: [], existed: true, corrupted: true };
      }
      const raw = fs.readFileSync(this.revokedTokensFilePath, 'utf8');
      const parsed = JSON.parse(raw) as { revokedBootTokenHashes?: unknown };
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.revokedBootTokenHashes)) {
        backupCorruptFileSync(this.revokedTokensFilePath);
        return { hashes: [], existed: true, corrupted: true };
      }
      return {
        hashes: mergeUniqueHashes(parsed.revokedBootTokenHashes as string[]),
        existed: true,
        corrupted: false,
      };
    } catch {
      try {
        if (fs.statSync(this.revokedTokensFilePath).isFile()) {
          backupCorruptFileSync(this.revokedTokensFilePath);
        }
      } catch {
        // 忽略二次备份异常
      }
      return { hashes: [], existed: true, corrupted: true };
    }
  }

  private hasCorruptAuthBackupInDir(): boolean {
    if (!this.filePath) return false;
    const dir = path.dirname(this.filePath);
    const prefix = `${path.basename(this.filePath)}.corrupt.`;
    try {
      if (!fs.existsSync(dir)) return false;
      return fs.readdirSync(dir).some((name) => name.startsWith(prefix));
    } catch {
      return false;
    }
  }

  /**
   * 原子提交独立作废记录、认证状态与可选的启动令牌文件（顺序：revoked -> auth -> token）：
   * 任一步写盘失败则逆序完整回滚前面已改/新建的文件并抛错，确保内存与磁盘零漂移。
   */
  private commitStateUnlocked(
    nextState: PersistedAuthState,
    options: { tokenFilePlain?: string; nextVolatileBootToken?: string } = {}
  ): void {
    const writes: Array<{ filePath: string; content: string; label: string; kind: 'revoked' | 'auth' | 'token' }> = [];
    if (this.revokedTokensFilePath) {
      writes.push({
        filePath: this.revokedTokensFilePath,
        content: this.serializeRevokedStore(nextState.revokedLegacyBootTokenHashes),
        label: '独立作废记录文件',
        kind: 'revoked',
      });
    }
    if (this.filePath) {
      writes.push({
        filePath: this.filePath,
        content: this.serializeState(nextState),
        label: '认证状态文件',
        kind: 'auth',
      });
    }
    if (options.tokenFilePlain !== undefined && this.legacyTokenFilePath) {
      writes.push({
        filePath: this.legacyTokenFilePath,
        content: `${options.tokenFilePlain}\n`,
        label: '启动令牌文件',
        kind: 'token',
      });
    }

    const snapshots = writes.map((w) => {
      if (fs.existsSync(w.filePath)) {
        const stat = fs.statSync(w.filePath);
        if (stat.isFile()) {
          return { filePath: w.filePath, existed: true, bytes: fs.readFileSync(w.filePath) };
        }
        return { filePath: w.filePath, existed: true, bytes: null as Buffer | null };
      }
      return { filePath: w.filePath, existed: false, bytes: null as Buffer | null };
    });

    const applied: number[] = [];
    for (let i = 0; i < writes.length; i += 1) {
      const w = writes[i];
      try {
        atomicWriteFileSync(w.filePath, w.content, 0o600);
        applied.push(i);
      } catch (err: any) {
        for (let j = applied.length - 1; j >= 0; j -= 1) {
          const snap = snapshots[applied[j]];
          try {
            if (snap.existed && snap.bytes !== null) {
              atomicWriteFileSync(snap.filePath, snap.bytes, 0o600);
            } else if (!snap.existed && fs.existsSync(snap.filePath)) {
              fs.unlinkSync(snap.filePath);
            }
          } catch {
            // 回滚尽力而为，主异常仍向上抛出
          }
        }
        throw new Error(`写入${w.label}失败：${String(err?.message || err)}`);
      }
    }

    this.state = nextState;
    if (options.nextVolatileBootToken !== undefined) {
      this.volatileBootToken = options.nextVolatileBootToken;
    }
    for (const w of writes) {
      if (w.kind === 'auth') {
        this.lastSyncedAuthSha256 = this.sha256Buffer(Buffer.from(w.content, 'utf8'));
      } else if (w.kind === 'revoked') {
        this.lastSyncedRevokedSha256 = this.sha256Buffer(Buffer.from(w.content, 'utf8'));
      }
    }
  }

  private initialize(initialBootToken?: string, envBootTokenRaw?: string): PersistedAuthState {
    const now = this.now();
    const envBootToken = String(envBootTokenRaw || '').trim();
    const providedBoot = String(initialBootToken || '').trim();
    const fileBoot = this.readLegacyTokenFromFile();
    const envBootHash = envBootToken ? sha256Hex(envBootToken) : '';
    const externalRevoked = this.loadExternalRevokedHashes();
    let authFileCorrupted = false;

    if (this.filePath && fs.existsSync(this.filePath)) {
      let parsed: Partial<PersistedAuthState> | null = null;
      try {
        const raw = fs.readFileSync(this.filePath, 'utf8');
        parsed = JSON.parse(raw) as Partial<PersistedAuthState>;
      } catch {
        backupCorruptFileSync(this.filePath);
        parsed = null;
        authFileCorrupted = true;
      }

      if (
        !parsed ||
        typeof parsed !== 'object' ||
        typeof parsed.bootTokenHash !== 'string' ||
        parsed.bootTokenHash.length !== 64
      ) {
        if (!authFileCorrupted) {
          backupCorruptFileSync(this.filePath);
          authFileCorrupted = true;
        }
      } else {
        const loadedSessions: StoredDeviceSession[] = this.persistSessions && Array.isArray(parsed.sessions)
          ? parsed.sessions
            .filter(
              (s) =>
                s &&
                typeof s.id === 'string' &&
                typeof s.secretHash === 'string' &&
                s.secretHash.length === 64 &&
                typeof s.expiresAt === 'number'
            )
            .map((s) => ({
              id: s.id,
              secretHash: s.secretHash,
              deviceLabel: String(s.deviceLabel || '未知设备').slice(0, 48),
              createdAt: Number(s.createdAt) || now,
              lastSeenAt: Number(s.lastSeenAt) || now,
              expiresAt: Number(s.expiresAt) || now,
              ...(typeof s.revokedAt === 'number' ? { revokedAt: s.revokedAt } : {}),
            }))
          : [];

        const loadedShortcuts: StoredShortcutToken[] = Array.isArray(parsed.shortcutTokens)
          ? parsed.shortcutTokens
            .filter(
              (t) =>
                t &&
                typeof t.id === 'string' &&
                typeof t.tokenHash === 'string' &&
                t.tokenHash.length === 64
            )
            .map((t) => ({
              id: t.id,
              name: String(t.name || '快捷指令令牌').slice(0, 64),
              tokenHash: t.tokenHash,
              prefixMasked: String(t.prefixMasked || '***').slice(0, 32),
              scopes: sanitizeScopes(t.scopes),
              createdAt: Number(t.createdAt) || now,
              ...(typeof t.lastUsedAt === 'number' ? { lastUsedAt: t.lastUsedAt } : {}),
              expiresAt: typeof t.expiresAt === 'number' ? t.expiresAt : null,
              ...(typeof t.revokedAt === 'number' ? { revokedAt: t.revokedAt } : {}),
              ...(t.legacyMigrated ? { legacyMigrated: true } : {}),
              ...(t.internalHealthProbe ? { internalHealthProbe: true } : {}),
            }))
          : [];

        let revokedHashes = mergeUniqueHashes(parsed.revokedLegacyBootTokenHashes, externalRevoked.hashes);
        const hasLegacyTokens = loadedShortcuts.some((t) => t.legacyMigrated);
        const alreadyMigrated =
          parsed.version === 2 &&
          typeof parsed.legacyMigrationCompletedAt === 'number' &&
          !hasLegacyTokens;

        if (!alreadyMigrated) {
          // 首次从 v1 升级迁移：立即作废旧启动令牌、旧会话、过渡令牌与旧用户快捷指令令牌（仅保留内部只读探活）
          revokedHashes = addUniqueHash(revokedHashes, parsed.bootTokenHash);
          for (const t of loadedShortcuts) {
            if (t.legacyMigrated) {
              revokedHashes = addUniqueHash(revokedHashes, t.tokenHash);
            }
          }
          if (fileBoot) {
            revokedHashes = addUniqueHash(revokedHashes, sha256Hex(fileBoot));
          }
          let effectiveEnvBoot = envBootToken;
          if (envBootHash && isHashInList(envBootHash, revokedHashes)) {
            this.ignoredRevokedEnvTokenWarning = REVOKED_ENV_TOKEN_GUIDE;
            effectiveEnvBoot = '';
          } else if (envBootToken && externalRevoked.corrupted) {
            this.ignoredRevokedEnvTokenWarning = UNVERIFIED_ENV_TOKEN_GUIDE;
            effectiveEnvBoot = '';
          }

          this.migratedLegacyToken = true;
          const freshBoot = effectiveEnvBoot || crypto.randomBytes(32).toString('hex');
          const preservedProbe = loadedShortcuts.filter((t) => t.internalHealthProbe && !t.revokedAt);
          const migratedState: PersistedAuthState = {
            version: 2,
            bootTokenHash: sha256Hex(freshBoot),
            bootTokenRotatedAt: now,
            legacyMigrationCompletedAt: now,
            revokedLegacyBootTokenHashes: revokedHashes,
            sessions: [],
            shortcutTokens: preservedProbe,
          };
          this.commitStateUnlocked(migratedState, {
            tokenFilePlain: this.legacyTokenFilePath ? freshBoot : undefined,
            nextVolatileBootToken: freshBoot,
          });
          return migratedState;
        }

        // 已完成迁移（version: 2）：普通重启保留启动令牌、合法会话与新建快捷令牌（绝不重复轮换）
        if (envBootToken && isHashInList(envBootHash, revokedHashes)) {
          this.ignoredRevokedEnvTokenWarning = REVOKED_ENV_TOKEN_GUIDE;
          if (fileBoot && timingSafeHexEqual(sha256Hex(fileBoot), parsed.bootTokenHash)) {
            this.volatileBootToken = fileBoot;
          } else if (providedBoot && timingSafeHexEqual(sha256Hex(providedBoot), parsed.bootTokenHash)) {
            this.volatileBootToken = providedBoot;
          }
        } else if (envBootToken) {
          if (!timingSafeHexEqual(envBootHash, parsed.bootTokenHash)) {
            if (externalRevoked.corrupted) {
              // 独立作废记录损坏时无法确认新传入 env 令牌是否曾作废，保守忽略并保留当前有效启动令牌
              this.ignoredRevokedEnvTokenWarning = UNVERIFIED_ENV_TOKEN_GUIDE;
              if (fileBoot && timingSafeHexEqual(sha256Hex(fileBoot), parsed.bootTokenHash)) {
                this.volatileBootToken = fileBoot;
              } else if (providedBoot && timingSafeHexEqual(sha256Hex(providedBoot), parsed.bootTokenHash)) {
                this.volatileBootToken = providedBoot;
              }
            } else {
              // 显式修改了 DASHBOARD_ACCESS_TOKEN：旧启动令牌立即失效，新环境变量令牌立即生效
              const nextState: PersistedAuthState = {
                version: 2,
                bootTokenHash: envBootHash,
                bootTokenRotatedAt: now,
                legacyMigrationCompletedAt: parsed.legacyMigrationCompletedAt,
                revokedLegacyBootTokenHashes: addUniqueHash(revokedHashes, parsed.bootTokenHash),
                sessions: loadedSessions,
                shortcutTokens: loadedShortcuts,
              };
              this.commitStateUnlocked(nextState, {
                tokenFilePlain: this.legacyTokenFilePath ? envBootToken : undefined,
                nextVolatileBootToken: envBootToken,
              });
              return nextState;
            }
          } else {
            this.volatileBootToken = envBootToken;
          }
        } else if (fileBoot && timingSafeHexEqual(sha256Hex(fileBoot), parsed.bootTokenHash)) {
          this.volatileBootToken = fileBoot;
        } else if (providedBoot && timingSafeHexEqual(sha256Hex(providedBoot), parsed.bootTokenHash)) {
          this.volatileBootToken = providedBoot;
        }

        const loadedState: PersistedAuthState = {
          version: 2,
          bootTokenHash: parsed.bootTokenHash,
          bootTokenRotatedAt: Number(parsed.bootTokenRotatedAt) || now,
          legacyMigrationCompletedAt: parsed.legacyMigrationCompletedAt,
          revokedLegacyBootTokenHashes: revokedHashes,
          sessions: loadedSessions,
          shortcutTokens: loadedShortcuts,
        };
        if (
          this.revokedTokensFilePath &&
          (!externalRevoked.existed || externalRevoked.corrupted || revokedHashes.length > externalRevoked.hashes.length)
        ) {
          this.commitStateUnlocked(loadedState);
        }
        return loadedState;
      }
    }

    // 认证文件缺失或已损坏：合并独立作废记录；若存在历史运行痕迹或作废记录损坏导致无法确认，一律忽略 env 令牌并生成新令牌
    let revokedHashes = mergeUniqueHashes(externalRevoked.hashes);
    let effectiveEnvBoot = envBootToken;
    let effectiveProvidedBoot = providedBoot;
    const hasProbeHistory = Boolean(this.healthProbeTokenFilePath && fs.existsSync(this.healthProbeTokenFilePath));
    const hasCorruptBackup = this.hasCorruptAuthBackupInDir();
    // 只有认证文件损坏、独立作废记录损坏、或存在历史运行痕迹但独立作废记录缺失时，才属于“无法确认”
    // 正常首次从旧版 dashboard-token.txt 升级（无损坏、无探活历史痕迹）时，已知旧令牌已在 revokedHashes 中，
    // 仍拒绝旧令牌但允许管理员显式指定全新的 envBootToken
    const hasUnverifiableHistory = Boolean(
      authFileCorrupted ||
      externalRevoked.corrupted ||
      (!externalRevoked.existed && (hasProbeHistory || hasCorruptBackup))
    );

    if (fileBoot && this.filePath) {
      // 存在旧版 dashboard-token.txt：立即作废旧令牌，绝不再创建 7 天过渡令牌！
      revokedHashes = addUniqueHash(revokedHashes, sha256Hex(fileBoot));
      this.migratedLegacyToken = true;
    }

    if (envBootHash && isHashInList(envBootHash, revokedHashes)) {
      this.ignoredRevokedEnvTokenWarning = REVOKED_ENV_TOKEN_GUIDE;
      effectiveEnvBoot = '';
    } else if (envBootToken && hasUnverifiableHistory) {
      this.ignoredRevokedEnvTokenWarning = UNVERIFIED_ENV_TOKEN_GUIDE;
      effectiveEnvBoot = '';
    }

    if (effectiveProvidedBoot && (isHashInList(sha256Hex(effectiveProvidedBoot), revokedHashes) || hasUnverifiableHistory)) {
      effectiveProvidedBoot = '';
    }

    const bootToken = effectiveEnvBoot || effectiveProvidedBoot || crypto.randomBytes(32).toString('hex');
    const fresh: PersistedAuthState = {
      version: 2,
      bootTokenHash: sha256Hex(bootToken),
      bootTokenRotatedAt: now,
      legacyMigrationCompletedAt: now,
      ...(revokedHashes.length > 0 ? { revokedLegacyBootTokenHashes: revokedHashes } : {}),
      sessions: [],
      shortcutTokens: [],
    };

    if (this.filePath || this.legacyTokenFilePath || this.revokedTokensFilePath) {
      this.commitStateUnlocked(fresh, {
        tokenFilePlain: this.legacyTokenFilePath ? bootToken : undefined,
        nextVolatileBootToken: bootToken,
      });
    } else {
      this.volatileBootToken = bootToken;
    }
    return fresh;
  }

  private ensureInternalHealthProbeTokenIfConfiguredUnlocked(): void {
    if (!this.healthProbeTokenFilePath) return;
    let existingPlain = '';
    try {
      if (fs.existsSync(this.healthProbeTokenFilePath)) {
        const stat = fs.statSync(this.healthProbeTokenFilePath);
        if (stat.isFile()) {
          existingPlain = fs.readFileSync(this.healthProbeTokenFilePath, 'utf8').trim();
        }
      }
    } catch {
      existingPlain = '';
    }
    if (existingPlain) {
      const candidateHash = sha256Hex(existingPlain);
      const now = this.now();
      const matched = this.state.shortcutTokens.find(
        (t) =>
          timingSafeHexEqual(candidateHash, t.tokenHash) &&
          !t.revokedAt &&
          (t.expiresAt === null || t.expiresAt > now) &&
          t.scopes.includes('health')
      );
      if (matched) return;
    }

    const plainToken = `${SHORTCUT_TOKEN_PREFIX}hp_${crypto.randomBytes(24).toString('hex')}`;
    const now = this.now();
    const next = cloneState(this.state);
    next.shortcutTokens = next.shortcutTokens.filter((t) => !t.internalHealthProbe);
    next.shortcutTokens.push({
      id: `stk_probe_${crypto.randomBytes(4).toString('hex')}`,
      name: '本机健康探活专用令牌（status 脚本自动管理）',
      tokenHash: sha256Hex(plainToken),
      prefixMasked: maskTokenPrefix(plainToken),
      scopes: ['health'],
      createdAt: now,
      expiresAt: null,
      internalHealthProbe: true,
    });
    this.commitStateUnlocked(next);
    atomicWriteFileSync(this.healthProbeTokenFilePath, `${plainToken}\n`, 0o600);
  }

  private buildShortcutTokenRecord(
    name: string,
    scopes: ShortcutTokenScope[],
    expiresAt: number | null,
    now: number
  ): { record: StoredShortcutToken; plainToken: string } {
    const plainToken = `${SHORTCUT_TOKEN_PREFIX}${crypto.randomBytes(24).toString('hex')}`;
    const record: StoredShortcutToken = {
      id: `stk_${crypto.randomBytes(6).toString('hex')}`,
      name: String(name || '快捷指令令牌').trim().slice(0, 64) || '快捷指令令牌',
      tokenHash: sha256Hex(plainToken),
      prefixMasked: maskTokenPrefix(plainToken),
      scopes: sanitizeScopes(scopes),
      createdAt: now,
      expiresAt: typeof expiresAt === 'number' && Number.isFinite(expiresAt) ? expiresAt : null,
    };
    return { record, plainToken };
  }

  private pruneExpiredInState(target: PersistedAuthState): boolean {
    const now = this.now();
    const beforeLen = target.sessions.length;
    target.sessions = target.sessions.filter((s) => !s.revokedAt && s.expiresAt > now);
    return target.sessions.length !== beforeLen;
  }

  public wasLegacyTokenMigrated(): boolean {
    return this.migratedLegacyToken;
  }

  public getIgnoredRevokedEnvTokenWarning(): string | null {
    return this.ignoredRevokedEnvTokenWarning;
  }

  public getInitialBootTokenForMemory(): string {
    return this.volatileBootToken || '';
  }

  public consumeInitialShortcutToken(): string | undefined {
    const tok = this.lastInitialShortcutToken;
    this.lastInitialShortcutToken = undefined;
    return tok;
  }

  public verifyBootToken(token?: string | null): boolean {
    const raw = String(token || '').trim();
    if (!raw) return false;
    if (!this.syncFromDiskForRead()) return false;
    return timingSafeHexEqual(sha256Hex(raw), this.state.bootTokenHash);
  }

  public rotateBootToken(options: { revokeAllSessions?: boolean; newToken?: string } = {}): {
    bootToken: string;
    revokedSessions: number;
    revokedShortcutTokens: number;
  } {
    const now = this.now();
    const nextToken = String(options.newToken || '').trim() || crypto.randomBytes(32).toString('hex');
    const nextHash = sha256Hex(nextToken);
    return this.withWriteLockAndFreshState((next) => {
      if (!timingSafeHexEqual(nextHash, next.bootTokenHash)) {
        next.revokedLegacyBootTokenHashes = addUniqueHash(
          next.revokedLegacyBootTokenHashes || [],
          next.bootTokenHash
        );
      }
      next.bootTokenHash = nextHash;
      next.bootTokenRotatedAt = now;

      let revokedSessions = 0;
      let revokedShortcutTokens = 0;
      if (options.revokeAllSessions) {
        revokedSessions = next.sessions.filter((s) => !s.revokedAt).length;
        next.sessions = [];
        const userTokens = next.shortcutTokens.filter((t) => !t.internalHealthProbe && !t.revokedAt);
        revokedShortcutTokens = userTokens.length;
        next.shortcutTokens = next.shortcutTokens.filter((t) => t.internalHealthProbe);
      }

      return {
        nextState: next,
        tokenFilePlain: this.legacyTokenFilePath ? nextToken : undefined,
        nextVolatileBootToken: nextToken,
        result: { bootToken: nextToken, revokedSessions, revokedShortcutTokens },
      };
    });
  }

  public createSession(deviceLabel?: string): {
    sessionId: string;
    sessionSecret: string;
    expiresAt: number;
  } {
    const now = this.now();
    const sessionId = `ses_${crypto.randomBytes(8).toString('hex')}`;
    const sessionSecret = crypto.randomBytes(32).toString('hex');
    const expiresAt = now + this.sessionTtlMs;
    const label = String(deviceLabel || '未知设备').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 48) || '未知设备';
    return this.withWriteLockAndFreshState((next) => {
      this.pruneExpiredInState(next);
      next.sessions.push({
        id: sessionId,
        secretHash: sha256Hex(sessionSecret),
        deviceLabel: label,
        createdAt: now,
        lastSeenAt: now,
        expiresAt,
      });
      if (next.sessions.length > MAX_STORED_SESSIONS) {
        next.sessions = next.sessions.slice(-MAX_STORED_SESSIONS);
      }
      return {
        nextState: next,
        result: { sessionId, sessionSecret, expiresAt },
      };
    });
  }

  public verifySession(sessionSecret?: string | null): { valid: boolean; sessionId?: string } {
    const raw = String(sessionSecret || '').trim();
    if (!raw) return { valid: false };
    if (!this.syncFromDiskForRead()) return { valid: false };
    const candidateHash = sha256Hex(raw);
    const now = this.now();
    for (const s of this.state.sessions) {
      if (timingSafeHexEqual(candidateHash, s.secretHash)) {
        if (s.revokedAt || s.expiresAt <= now) {
          return { valid: false };
        }
        // 避免高频请求频繁刷盘：距上次记录超过 60 秒才在锁内基于最新磁盘状态更新 lastSeenAt
        if (now - s.lastSeenAt >= 60_000) {
          const matchedId = s.id;
          this.tryUpdateMetadataUnderLock((fresh) => {
            const target = fresh.sessions.find((item) => item.id === matchedId && !item.revokedAt && item.expiresAt > now);
            if (!target || now - target.lastSeenAt < 60_000) return false;
            target.lastSeenAt = now;
            return true;
          });
        }
        return { valid: true, sessionId: s.id };
      }
    }
    return { valid: false };
  }

  public revokeSession(sessionId: string): boolean {
    const targetId = String(sessionId || '').trim();
    if (!targetId) return false;
    return this.withWriteLockAndFreshState((next) => {
      const idx = next.sessions.findIndex((s) => s.id === targetId && !s.revokedAt);
      if (idx < 0) return { result: false };
      next.sessions.splice(idx, 1);
      return { nextState: next, result: true };
    });
  }

  public revokeAllSessions(options: { exceptSessionId?: string } = {}): number {
    const keepId = String(options.exceptSessionId || '').trim();
    const res = this.revokeAllCredentials({
      exceptSessionId: keepId || undefined,
      revokeUserShortcutTokens: !keepId,
    });
    return res.revokedSessions;
  }

  public revokeAllCredentials(
    options: { exceptSessionId?: string; revokeUserShortcutTokens?: boolean } = {}
  ): { revokedSessions: number; revokedShortcutTokens: number } {
    const keepId = String(options.exceptSessionId || '').trim();
    const revokeShortcuts = options.revokeUserShortcutTokens ?? !keepId;
    return this.withWriteLockAndFreshState((next) => {
      const beforeSessions = next.sessions.length;
      next.sessions = keepId
        ? next.sessions.filter((s) => !s.revokedAt && s.id === keepId)
        : [];
      const revokedSessions = beforeSessions - next.sessions.length;

      let revokedShortcutTokens = 0;
      if (revokeShortcuts) {
        const userTokens = next.shortcutTokens.filter((t) => !t.internalHealthProbe && !t.revokedAt);
        revokedShortcutTokens = userTokens.length;
        next.shortcutTokens = next.shortcutTokens.filter((t) => t.internalHealthProbe);
      }

      if (revokedSessions > 0 || revokedShortcutTokens > 0) {
        return {
          nextState: next,
          result: { revokedSessions, revokedShortcutTokens },
        };
      }
      return { result: { revokedSessions, revokedShortcutTokens } };
    });
  }

  public createShortcutToken(options: {
    name: string;
    scopes: ShortcutTokenScope[];
    expiresAt?: number | null;
  }): { id: string; token: string; view: ShortcutTokenPublicView } {
    const scopes = sanitizeScopes(options.scopes);
    if (scopes.length === 0) {
      throw new Error('至少需要选择一个快捷指令权限范围');
    }
    const now = this.now();
    const { record, plainToken } = this.buildShortcutTokenRecord(
      options.name,
      scopes,
      options.expiresAt ?? null,
      now
    );
    return this.withWriteLockAndFreshState((next) => {
      next.shortcutTokens.push(record);
      if (next.shortcutTokens.length > MAX_STORED_SHORTCUT_TOKENS) {
        const preserved = next.shortcutTokens.filter((t) => t.internalHealthProbe);
        const regular = next.shortcutTokens.filter((t) => !t.internalHealthProbe);
        const keepRegular = Math.max(1, MAX_STORED_SHORTCUT_TOKENS - preserved.length);
        next.shortcutTokens = [...preserved, ...regular.slice(-keepRegular)];
      }
      return {
        nextState: next,
        result: {
          id: record.id,
          token: plainToken,
          view: this.toShortcutPublicView(record, now),
        },
      };
    });
  }

  public verifyShortcutToken(
    token?: string | null,
    requiredScope?: ShortcutTokenScope
  ): {
    valid: boolean;
    tokenId?: string;
    matchedToken?: boolean;
    reason?: 'invalid' | 'revoked' | 'expired' | 'forbidden_scope';
  } {
    const raw = String(token || '').trim();
    if (!raw) return { valid: false, matchedToken: false, reason: 'invalid' };
    if (!this.syncFromDiskForRead()) return { valid: false, matchedToken: false, reason: 'invalid' };
    const candidateHash = sha256Hex(raw);
    const now = this.now();

    for (const item of this.state.shortcutTokens) {
      if (!timingSafeHexEqual(candidateHash, item.tokenHash)) continue;
      if (item.revokedAt) {
        return { valid: false, matchedToken: true, tokenId: item.id, reason: 'revoked' };
      }
      if (item.expiresAt !== null && item.expiresAt <= now) {
        return { valid: false, matchedToken: true, tokenId: item.id, reason: 'expired' };
      }
      if (!requiredScope || !item.scopes.includes(requiredScope)) {
        return { valid: false, matchedToken: true, tokenId: item.id, reason: 'forbidden_scope' };
      }
      if (!item.lastUsedAt || now - item.lastUsedAt >= 60_000) {
        const matchedId = item.id;
        this.tryUpdateMetadataUnderLock((fresh) => {
          const target = fresh.shortcutTokens.find(
            (t) => t.id === matchedId && !t.revokedAt && (t.expiresAt === null || t.expiresAt > now)
          );
          if (!target) return false;
          if (target.lastUsedAt && now - target.lastUsedAt < 60_000) return false;
          target.lastUsedAt = now;
          return true;
        });
      }
      return { valid: true, matchedToken: true, tokenId: item.id };
    }
    return { valid: false, matchedToken: false, reason: 'invalid' };
  }

  public revokeShortcutToken(id: string): boolean {
    const targetId = String(id || '').trim();
    if (!targetId) return false;
    return this.withWriteLockAndFreshState((next) => {
      const idx = next.shortcutTokens.findIndex(
        (t) => t.id === targetId && !t.revokedAt && !t.internalHealthProbe
      );
      if (idx < 0) return { result: false };
      next.shortcutTokens[idx].revokedAt = this.now();
      return { nextState: next, result: true };
    });
  }

  private toShortcutPublicView(t: StoredShortcutToken, now: number): ShortcutTokenPublicView {
    return {
      id: t.id,
      name: t.name,
      prefixMasked: t.prefixMasked,
      scopes: [...t.scopes],
      createdAt: new Date(t.createdAt).toISOString(),
      lastUsedAt: t.lastUsedAt ? new Date(t.lastUsedAt).toISOString() : null,
      expiresAt: t.expiresAt !== null ? new Date(t.expiresAt).toISOString() : null,
      legacyMigrated: Boolean(t.legacyMigrated),
      expired: t.expiresAt !== null && t.expiresAt <= now,
    };
  }

  public listState(currentSessionId?: string): DashboardAuthStateSnapshot {
    if (!this.syncFromDiskForRead()) {
      throw new Error('认证状态文件不可读或已损坏，拒绝读取');
    }
    const now = this.now();
    const hasExpired = this.state.sessions.some((s) => Boolean(s.revokedAt) || s.expiresAt <= now);
    if (hasExpired) {
      this.tryUpdateMetadataUnderLock((fresh) => this.pruneExpiredInState(fresh));
    }
    const sessions: DeviceSessionPublicView[] = this.state.sessions
      .filter((s) => !s.revokedAt && s.expiresAt > now)
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
      .map((s) => ({
        id: s.id,
        deviceLabel: s.deviceLabel,
        createdAt: new Date(s.createdAt).toISOString(),
        lastSeenAt: new Date(s.lastSeenAt).toISOString(),
        expiresAt: new Date(s.expiresAt).toISOString(),
        isCurrent: Boolean(currentSessionId && s.id === currentSessionId),
      }));

    const shortcutTokens: ShortcutTokenPublicView[] = this.state.shortcutTokens
      .filter((t) => !t.revokedAt && !t.internalHealthProbe)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((t) => this.toShortcutPublicView(t, now));

    return {
      bootTokenRotatedAt: new Date(this.state.bootTokenRotatedAt).toISOString(),
      activeSessionCount: sessions.length,
      sessions,
      shortcutTokens,
      persistSessions: this.persistSessions,
      revokeSessionsOnRestart: this.revokeSessionsOnRestart,
    };
  }
}

export function createRuntimeDashboardAuthStore(options: {
  cloudMode: boolean;
  envToken?: string;
  revokeSessionsOnRestart?: boolean;
}): DashboardAuthStore {
  const envToken = String(options.envToken ?? process.env.DASHBOARD_ACCESS_TOKEN ?? '').trim();
  const dataDir = getDataDir();
  const authPath = options.cloudMode ? path.join(dataDir, 'dashboard-auth.json') : undefined;
  const legacyTokenPath = options.cloudMode ? path.join(dataDir, 'dashboard-token.txt') : undefined;
  const probeTokenPath = options.cloudMode ? path.join(dataDir, 'health-probe-token.txt') : undefined;

  return new DashboardAuthStore({
    filePath: authPath,
    legacyTokenFilePath: legacyTokenPath,
    healthProbeTokenFilePath: probeTokenPath,
    envBootToken: envToken || undefined,
    persistSessions: options.cloudMode,
    revokeSessionsOnRestart:
      options.revokeSessionsOnRestart ?? process.env.DASHBOARD_REVOKE_SESSIONS_ON_RESTART === '1',
  });
}
