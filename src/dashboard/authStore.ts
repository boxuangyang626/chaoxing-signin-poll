import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  atomicWriteFileSync,
  backupCorruptFileSync,
  getDataDir,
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

  constructor(options: DashboardAuthStoreOptions = {}) {
    this.filePath = options.filePath;
    this.legacyTokenFilePath = options.legacyTokenFilePath;
    this.healthProbeTokenFilePath = options.healthProbeTokenFilePath;
    this.revokedTokensFilePath = options.revokedTokensFilePath || (
      this.filePath ? path.join(path.dirname(this.filePath), REVOKED_TOKENS_FILENAME) : undefined
    );
    this.persistSessions = Boolean(options.persistSessions);
    this.revokeSessionsOnRestart = Boolean(options.revokeSessionsOnRestart);
    this.sessionTtlMs = Math.max(60_000, options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS);
    this.legacyMigrationTtlMs = Math.max(
      60_000,
      options.legacyMigrationTtlMs ?? DEFAULT_LEGACY_MIGRATION_TTL_MS
    );
    this.nowFn = options.now ?? (() => Date.now());

    this.state = this.initialize(options.initialBootToken, options.envBootToken);
    if (
      this.persistSessions &&
      this.revokeSessionsOnRestart &&
      (this.state.sessions.length > 0 || this.state.shortcutTokens.some((t) => !t.internalHealthProbe && !t.revokedAt))
    ) {
      const next = cloneState(this.state);
      next.sessions = [];
      next.shortcutTokens = next.shortcutTokens.filter((t) => t.internalHealthProbe);
      this.commitState(next);
    }
    this.ensureInternalHealthProbeTokenIfConfigured();
  }

  private now(): number {
    return this.nowFn();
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
   * 原子提交认证状态、独立作废记录与可选的启动令牌文件：
   * 任一步写盘失败则完整回滚前面已改/新建的文件并抛错，确保内存与磁盘零漂移。
   */
  private commitState(
    nextState: PersistedAuthState,
    options: { tokenFilePlain?: string; nextVolatileBootToken?: string } = {}
  ): void {
    const writes: Array<{ filePath: string; content: string; label: string }> = [];
    if (this.filePath) {
      writes.push({ filePath: this.filePath, content: this.serializeState(nextState), label: '认证状态文件' });
    }
    if (this.revokedTokensFilePath) {
      writes.push({
        filePath: this.revokedTokensFilePath,
        content: this.serializeRevokedStore(nextState.revokedLegacyBootTokenHashes),
        label: '独立作废记录文件',
      });
    }
    if (options.tokenFilePlain !== undefined && this.legacyTokenFilePath) {
      writes.push({
        filePath: this.legacyTokenFilePath,
        content: `${options.tokenFilePlain}\n`,
        label: '启动令牌文件',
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
  }

  private tryPersistBestEffort(targetState: PersistedAuthState): void {
    if (!this.filePath) return;
    try {
      atomicWriteFileSync(this.filePath, this.serializeState(targetState), 0o600);
    } catch (err: any) {
      console.warn(`[dashboard][auth] 认证活跃时间写盘失败: ${err?.message || err}`);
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
          this.commitState(migratedState, {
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
              this.commitState(nextState, {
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
          this.commitState(loadedState);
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
      this.commitState(fresh, {
        tokenFilePlain: this.legacyTokenFilePath ? bootToken : undefined,
        nextVolatileBootToken: bootToken,
      });
    } else {
      this.volatileBootToken = bootToken;
    }
    return fresh;
  }

  private ensureInternalHealthProbeTokenIfConfigured(): void {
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
      const check = this.verifyShortcutToken(existingPlain, 'health');
      if (check.valid) return;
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
    this.commitState(next);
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
    return timingSafeHexEqual(sha256Hex(raw), this.state.bootTokenHash);
  }

  public rotateBootToken(options: { revokeAllSessions?: boolean; newToken?: string } = {}): {
    bootToken: string;
    revokedSessions: number;
    revokedShortcutTokens: number;
  } {
    const now = this.now();
    const nextToken = String(options.newToken || '').trim() || crypto.randomBytes(32).toString('hex');
    const next = cloneState(this.state);
    next.revokedLegacyBootTokenHashes = addUniqueHash(
      next.revokedLegacyBootTokenHashes || [],
      next.bootTokenHash
    );
    next.bootTokenHash = sha256Hex(nextToken);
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

    this.commitState(next, {
      tokenFilePlain: this.legacyTokenFilePath ? nextToken : undefined,
      nextVolatileBootToken: nextToken,
    });
    return { bootToken: nextToken, revokedSessions, revokedShortcutTokens };
  }

  public createSession(deviceLabel?: string): {
    sessionId: string;
    sessionSecret: string;
    expiresAt: number;
  } {
    const now = this.now();
    const next = cloneState(this.state);
    this.pruneExpiredInState(next);
    const sessionId = `ses_${crypto.randomBytes(8).toString('hex')}`;
    const sessionSecret = crypto.randomBytes(32).toString('hex');
    const expiresAt = now + this.sessionTtlMs;
    const label = String(deviceLabel || '未知设备').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 48) || '未知设备';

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
    this.commitState(next);
    return { sessionId, sessionSecret, expiresAt };
  }

  public verifySession(sessionSecret?: string | null): { valid: boolean; sessionId?: string } {
    const raw = String(sessionSecret || '').trim();
    if (!raw) return { valid: false };
    const candidateHash = sha256Hex(raw);
    const now = this.now();
    for (const s of this.state.sessions) {
      if (timingSafeHexEqual(candidateHash, s.secretHash)) {
        if (s.revokedAt || s.expiresAt <= now) {
          return { valid: false };
        }
        // 避免高频请求频繁刷盘：距上次记录超过 60 秒才更新 lastSeenAt
        if (now - s.lastSeenAt >= 60_000) {
          s.lastSeenAt = now;
          this.tryPersistBestEffort(this.state);
        }
        return { valid: true, sessionId: s.id };
      }
    }
    return { valid: false };
  }

  public revokeSession(sessionId: string): boolean {
    const targetId = String(sessionId || '').trim();
    if (!targetId) return false;
    const idx = this.state.sessions.findIndex((s) => s.id === targetId && !s.revokedAt);
    if (idx < 0) return false;
    const next = cloneState(this.state);
    next.sessions.splice(idx, 1);
    this.commitState(next);
    return true;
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
    const next = cloneState(this.state);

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
      this.commitState(next);
    }
    return { revokedSessions, revokedShortcutTokens };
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
    const next = cloneState(this.state);
    next.shortcutTokens.push(record);
    if (next.shortcutTokens.length > MAX_STORED_SHORTCUT_TOKENS) {
      const preserved = next.shortcutTokens.filter((t) => t.internalHealthProbe);
      const regular = next.shortcutTokens.filter((t) => !t.internalHealthProbe);
      const keepRegular = Math.max(1, MAX_STORED_SHORTCUT_TOKENS - preserved.length);
      next.shortcutTokens = [...preserved, ...regular.slice(-keepRegular)];
    }
    this.commitState(next);
    return {
      id: record.id,
      token: plainToken,
      view: this.toShortcutPublicView(record, now),
    };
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
        item.lastUsedAt = now;
        this.tryPersistBestEffort(this.state);
      }
      return { valid: true, matchedToken: true, tokenId: item.id };
    }
    return { valid: false, matchedToken: false, reason: 'invalid' };
  }

  public revokeShortcutToken(id: string): boolean {
    const targetId = String(id || '').trim();
    if (!targetId) return false;
    const idx = this.state.shortcutTokens.findIndex(
      (t) => t.id === targetId && !t.revokedAt && !t.internalHealthProbe
    );
    if (idx < 0) return false;
    const next = cloneState(this.state);
    next.shortcutTokens[idx].revokedAt = this.now();
    this.commitState(next);
    return true;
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
    const now = this.now();
    const next = cloneState(this.state);
    const pruned = this.pruneExpiredInState(next);
    if (pruned) {
      this.tryPersistBestEffort(next);
      this.state = next;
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
