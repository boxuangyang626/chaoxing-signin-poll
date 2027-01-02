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
export const DEFAULT_LEGACY_MIGRATION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 天过渡期
const SHORTCUT_TOKEN_PREFIX = 'cxst_';
const MAX_STORED_SESSIONS = 100;
const MAX_STORED_SHORTCUT_TOKENS = 50;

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
  version: 1;
  bootTokenHash: string;
  bootTokenRotatedAt: number;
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
  initialBootToken?: string;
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

function maskTokenPrefix(token: string): string {
  const raw = String(token || '').trim();
  if (raw.length <= 10) return `${raw.slice(0, 3)}***`;
  return `${raw.slice(0, 8)}***${raw.slice(-4)}`;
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
  private readonly persistSessions: boolean;
  private readonly revokeSessionsOnRestart: boolean;
  private readonly sessionTtlMs: number;
  private readonly legacyMigrationTtlMs: number;
  private readonly nowFn: () => number;

  private state: PersistedAuthState;
  private volatileBootToken?: string;
  private lastInitialShortcutToken?: string;
  private migratedLegacyToken = false;

  constructor(options: DashboardAuthStoreOptions = {}) {
    this.filePath = options.filePath;
    this.legacyTokenFilePath = options.legacyTokenFilePath;
    this.healthProbeTokenFilePath = options.healthProbeTokenFilePath;
    this.persistSessions = Boolean(options.persistSessions);
    this.revokeSessionsOnRestart = Boolean(options.revokeSessionsOnRestart);
    this.sessionTtlMs = Math.max(60_000, options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS);
    this.legacyMigrationTtlMs = Math.max(
      60_000,
      options.legacyMigrationTtlMs ?? DEFAULT_LEGACY_MIGRATION_TTL_MS
    );
    this.nowFn = options.now ?? (() => Date.now());

    this.state = this.initialize(options.initialBootToken);
    if (this.persistSessions && this.revokeSessionsOnRestart && this.state.sessions.length > 0) {
      this.state.sessions = [];
      this.saveState();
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
      return fs.readFileSync(this.legacyTokenFilePath, 'utf8').trim();
    } catch {
      return '';
    }
  }

  private initialize(initialBootToken?: string): PersistedAuthState {
    const now = this.now();
    const providedBoot = String(initialBootToken || '').trim();
    const fileBoot = providedBoot ? '' : this.readLegacyTokenFromFile();
    const effectiveLegacyBoot = providedBoot || fileBoot;

    if (this.filePath && fs.existsSync(this.filePath)) {
      try {
        const raw = fs.readFileSync(this.filePath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<PersistedAuthState>;
        if (parsed && typeof parsed === 'object' && typeof parsed.bootTokenHash === 'string' && parsed.bootTokenHash.length === 64) {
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

          const state: PersistedAuthState = {
            version: 1,
            bootTokenHash: parsed.bootTokenHash,
            bootTokenRotatedAt: Number(parsed.bootTokenRotatedAt) || now,
            sessions: loadedSessions,
            shortcutTokens: loadedShortcuts,
          };
          if (effectiveLegacyBoot) {
            this.volatileBootToken = effectiveLegacyBoot;
          }
          return state;
        }
      } catch {
        backupCorruptFileSync(this.filePath);
      }
    }

    // 全新初始化或从旧 dashboard-token.txt 迁移（方案 A：旧令牌降级为 7 天限权过渡快捷指令令牌）
    const bootToken = effectiveLegacyBoot || crypto.randomBytes(32).toString('hex');
    this.volatileBootToken = bootToken;
    const shortcutTokens: StoredShortcutToken[] = [];

    if (effectiveLegacyBoot) {
      this.migratedLegacyToken = true;
      shortcutTokens.push({
        id: `stk_legacy_${crypto.randomBytes(4).toString('hex')}`,
        name: '旧令牌 7 天过渡（仅保活与探活）',
        tokenHash: sha256Hex(effectiveLegacyBoot),
        prefixMasked: maskTokenPrefix(effectiveLegacyBoot),
        scopes: ['keepalive', 'health'],
        createdAt: now,
        expiresAt: now + this.legacyMigrationTtlMs,
        legacyMigrated: true,
      });
    }

    const defaultShortcut = this.buildShortcutTokenRecord(
      '默认快捷指令令牌',
      ['keepalive', 'health', 'widget', 'quick_intake'],
      null,
      now
    );
    shortcutTokens.push(defaultShortcut.record);
    this.lastInitialShortcutToken = defaultShortcut.plainToken;

    const fresh: PersistedAuthState = {
      version: 1,
      bootTokenHash: sha256Hex(bootToken),
      bootTokenRotatedAt: now,
      sessions: [],
      shortcutTokens,
    };

    if (this.filePath) {
      this.saveState(fresh);
    }
    return fresh;
  }

  private ensureInternalHealthProbeTokenIfConfigured(): void {
    if (!this.healthProbeTokenFilePath) return;
    let existingPlain = '';
    try {
      if (fs.existsSync(this.healthProbeTokenFilePath)) {
        existingPlain = fs.readFileSync(this.healthProbeTokenFilePath, 'utf8').trim();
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
    this.state.shortcutTokens = this.state.shortcutTokens.filter((t) => !t.internalHealthProbe);
    this.state.shortcutTokens.push({
      id: `stk_probe_${crypto.randomBytes(4).toString('hex')}`,
      name: '本机健康探活专用令牌（status 脚本自动管理）',
      tokenHash: sha256Hex(plainToken),
      prefixMasked: maskTokenPrefix(plainToken),
      scopes: ['health'],
      createdAt: now,
      expiresAt: null,
      internalHealthProbe: true,
    });
    this.saveState();
    try {
      atomicWriteFileSync(this.healthProbeTokenFilePath, `${plainToken}\n`, 0o600);
    } catch {
      // 写盘失败不影响主流程
    }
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

  private saveState(targetState: PersistedAuthState = this.state): void {
    if (!this.filePath) return;
    const toPersist: PersistedAuthState = {
      version: 1,
      bootTokenHash: targetState.bootTokenHash,
      bootTokenRotatedAt: targetState.bootTokenRotatedAt,
      sessions: this.persistSessions ? targetState.sessions.slice(-MAX_STORED_SESSIONS) : [],
      shortcutTokens: targetState.shortcutTokens.slice(-MAX_STORED_SHORTCUT_TOKENS),
    };
    try {
      atomicWriteFileSync(this.filePath, `${JSON.stringify(toPersist, null, 2)}\n`, 0o600);
    } catch (err: any) {
      console.warn(`[dashboard][auth] 认证状态写入失败: ${err?.message || err}`);
    }
  }

  private pruneExpired(): boolean {
    const now = this.now();
    const beforeLen = this.state.sessions.length;
    this.state.sessions = this.state.sessions.filter(
      (s) => !s.revokedAt && s.expiresAt > now
    );
    return this.state.sessions.length !== beforeLen;
  }

  public wasLegacyTokenMigrated(): boolean {
    return this.migratedLegacyToken;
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
  } {
    const now = this.now();
    const nextToken = String(options.newToken || '').trim() || crypto.randomBytes(32).toString('hex');
    this.state.bootTokenHash = sha256Hex(nextToken);
    this.state.bootTokenRotatedAt = now;
    this.volatileBootToken = nextToken;

    let revokedSessions = 0;
    if (options.revokeAllSessions) {
      revokedSessions = this.state.sessions.filter((s) => !s.revokedAt).length;
      this.state.sessions = [];
    }

    if (this.legacyTokenFilePath) {
      try {
        atomicWriteFileSync(this.legacyTokenFilePath, `${nextToken}\n`, 0o600);
      } catch {
        // 忽略旧令牌文件同步异常
      }
    }

    this.saveState();
    return { bootToken: nextToken, revokedSessions };
  }

  public createSession(deviceLabel?: string): {
    sessionId: string;
    sessionSecret: string;
    expiresAt: number;
  } {
    const now = this.now();
    this.pruneExpired();
    const sessionId = `ses_${crypto.randomBytes(8).toString('hex')}`;
    const sessionSecret = crypto.randomBytes(32).toString('hex');
    const expiresAt = now + this.sessionTtlMs;
    const label = String(deviceLabel || '未知设备').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 48) || '未知设备';

    this.state.sessions.push({
      id: sessionId,
      secretHash: sha256Hex(sessionSecret),
      deviceLabel: label,
      createdAt: now,
      lastSeenAt: now,
      expiresAt,
    });
    if (this.state.sessions.length > MAX_STORED_SESSIONS) {
      this.state.sessions = this.state.sessions.slice(-MAX_STORED_SESSIONS);
    }
    this.saveState();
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
          this.saveState();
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
    this.state.sessions.splice(idx, 1);
    this.saveState();
    return true;
  }

  public revokeAllSessions(options: { exceptSessionId?: string } = {}): number {
    const keepId = String(options.exceptSessionId || '').trim();
    const before = this.state.sessions.length;
    this.state.sessions = keepId
      ? this.state.sessions.filter((s) => !s.revokedAt && s.id === keepId)
      : [];
    const removed = before - this.state.sessions.length;
    if (removed > 0) {
      this.saveState();
    }
    return removed;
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
    this.state.shortcutTokens.push(record);
    if (this.state.shortcutTokens.length > MAX_STORED_SHORTCUT_TOKENS) {
      const preserved = this.state.shortcutTokens.filter((t) => t.internalHealthProbe);
      const regular = this.state.shortcutTokens.filter((t) => !t.internalHealthProbe);
      const keepRegular = Math.max(1, MAX_STORED_SHORTCUT_TOKENS - preserved.length);
      this.state.shortcutTokens = [...preserved, ...regular.slice(-keepRegular)];
    }
    this.saveState();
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
        this.saveState();
      }
      return { valid: true, matchedToken: true, tokenId: item.id };
    }
    return { valid: false, matchedToken: false, reason: 'invalid' };
  }

  public revokeShortcutToken(id: string): boolean {
    const targetId = String(id || '').trim();
    if (!targetId) return false;
    const item = this.state.shortcutTokens.find((t) => t.id === targetId && !t.revokedAt);
    if (!item) return false;
    item.revokedAt = this.now();
    this.saveState();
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
    const pruned = this.pruneExpired();
    if (pruned) {
      this.saveState();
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
    initialBootToken: envToken || undefined,
    persistSessions: options.cloudMode,
    revokeSessionsOnRestart:
      options.revokeSessionsOnRestart ?? process.env.DASHBOARD_REVOKE_SESSIONS_ON_RESTART === '1',
  });
}
