import fs from 'fs';
import {
  atomicWriteFileSync,
  backupCorruptFileSync,
  resolveRuntimeReadPath,
  resolveRuntimeWritePath,
} from '../utils/storagePath';

export const SIGNED_TTL_MS = 2 * 60 * 60 * 1000; // 只保留最近 2 小时的已签记录

export interface SignedRecord {
  signedAt: number;
  time: string;
  status?: 'success' | 'failed' | 'fallback';
  result?: string;
}

export type SignedStore = Record<string, SignedRecord>;

export interface SignedStoreManagerOptions {
  ttlMs?: number;
  readPath?: () => string;
  writePath?: () => string;
  onWarn?: (message: string) => void;
  onError?: (message: string, err?: unknown) => void;
}

function formatDateTime(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function buildScopedSignedKey(activeId: string, accountKey?: string): string {
  const cleanId = String(activeId || '').trim();
  const cleanAccount = String(accountKey || '').trim();
  if (!cleanAccount) return cleanId;
  return `${cleanAccount}:${cleanId}`;
}

/**
 * 统一已签记录管理器（B5 多账号复合键隔离 + 平滑向后兼容）：
 * - 传入 accountKey 时以 `${accountKey}:${activeId}` 落盘隔离多账号；
 * - 未传 accountKey 时保持裸 `${activeId}` 键，完全兼容既有单账号调用与历史测试；
 * - 读取时对指定 accountKey 自动兼容识别历史遗留的裸 `${activeId}` 记录，避免升级后重复签到。
 */
export class SignedStoreManager {
  private store: SignedStore = {};
  private readonly ttlMs: number;
  private readonly getReadPath: () => string;
  private readonly getWritePath: () => string;
  private readonly onWarn?: (message: string) => void;
  private readonly onError?: (message: string, err?: unknown) => void;

  constructor(options: SignedStoreManagerOptions = {}) {
    this.ttlMs = options.ttlMs ?? SIGNED_TTL_MS;
    this.getReadPath = options.readPath ?? (() => resolveRuntimeReadPath('signed.json'));
    this.getWritePath = options.writePath ?? (() => resolveRuntimeWritePath('signed.json'));
    this.onWarn = options.onWarn;
    this.onError = options.onError;
  }

  private pruneObject(raw: Record<string, any>, now = Date.now()): SignedStore {
    const pruned: SignedStore = {};
    if (!raw || typeof raw !== 'object') return pruned;

    for (const [storeKey, value] of Object.entries(raw)) {
      const signedAt = typeof value === 'number' ? value : Number(value?.signedAt);
      if (!Number.isFinite(signedAt) || signedAt <= 0) continue;
      if (now - signedAt < this.ttlMs) {
        const record: SignedRecord = {
          signedAt,
          time:
            typeof value === 'object' && value?.time
              ? String(value.time)
              : formatDateTime(new Date(signedAt)),
        };
        if (typeof value === 'object' && value?.status) {
          record.status = value.status;
        }
        if (typeof value === 'object' && value?.result) {
          record.result = String(value.result);
        }
        pruned[String(storeKey)] = record;
      }
    }
    return pruned;
  }

  private persist(now = Date.now()): SignedStore {
    this.store = this.pruneObject(this.store, now);
    try {
      const writePath = this.getWritePath();
      atomicWriteFileSync(writePath, JSON.stringify(this.store, null, 2));
    } catch (err) {
      this.onError?.('写入已签记录文件失败', err);
    }
    return this.getSnapshot();
  }

  public load(now = Date.now()): SignedStore {
    const readPath = this.getReadPath();
    try {
      if (!fs.existsSync(readPath)) {
        this.store = {};
        return this.persist(now);
      }
      const content = fs.readFileSync(readPath, 'utf8').trim();
      if (!content) {
        this.store = {};
        return this.persist(now);
      }
      const parsed = JSON.parse(content);
      const rawCount = parsed && typeof parsed === 'object' ? Object.keys(parsed).length : 0;
      this.store = this.pruneObject(parsed, now);
      if (Object.keys(this.store).length !== rawCount) {
        return this.persist(now);
      }
      return this.getSnapshot();
    } catch (err: any) {
      const bak = backupCorruptFileSync(readPath);
      this.onWarn?.(
        `读取 signed.json 失败${bak ? `（已备份原文件至 ${bak}）` : ''}，已重置为空记录: ${err?.message || err}`
      );
      this.store = {};
      return this.persist(now);
    }
  }

  private checkSingleKey(key: string, now: number): boolean {
    const record = this.store[key];
    if (!record) return false;
    if (now - record.signedAt >= this.ttlMs) {
      delete this.store[key];
      return false;
    }
    return true;
  }

  public isSigned(activeId: string, accountKeyOrNow?: string | number, nowOverride?: number): boolean {
    const cleanId = String(activeId || '').trim();
    const accountKey = typeof accountKeyOrNow === 'string' ? accountKeyOrNow.trim() : '';
    const now = typeof accountKeyOrNow === 'number' ? accountKeyOrNow : (nowOverride ?? Date.now());

    if (accountKey) {
      const scopedKey = buildScopedSignedKey(cleanId, accountKey);
      if (this.checkSingleKey(scopedKey, now)) {
        return true;
      }
      // 平滑兼容历史遗留的裸 activeId 键
      return this.checkSingleKey(cleanId, now);
    }
    return this.checkSingleKey(cleanId, now);
  }

  public markSigned(
    activeId: string,
    meta?: { status?: 'success' | 'failed' | 'fallback'; result?: string | null },
    accountKeyOrNow?: string | number,
    nowOverride?: number
  ): SignedStore {
    const cleanId = String(activeId || '').trim();
    const accountKey = typeof accountKeyOrNow === 'string' ? accountKeyOrNow.trim() : '';
    const now = typeof accountKeyOrNow === 'number' ? accountKeyOrNow : (nowOverride ?? Date.now());

    const key = buildScopedSignedKey(cleanId, accountKey || undefined);
    const record: SignedRecord = {
      signedAt: now,
      time: formatDateTime(new Date(now)),
    };
    if (meta?.status) record.status = meta.status;
    if (meta?.result) record.result = String(meta.result);
    this.store[key] = record;
    return this.persist(now);
  }

  public clearRecord(activeId: string, accountKey?: string): boolean {
    const cleanId = String(activeId || '').trim();
    const cleanAccount = String(accountKey || '').trim();
    let deleted = false;

    if (cleanAccount) {
      const scopedKey = buildScopedSignedKey(cleanId, cleanAccount);
      if (scopedKey in this.store) {
        delete this.store[scopedKey];
        deleted = true;
      }
    } else if (cleanId in this.store) {
      delete this.store[cleanId];
      deleted = true;
    }

    if (deleted) {
      this.persist();
    }
    return deleted;
  }

  public prune(now = Date.now()): number {
    const beforeCount = Object.keys(this.store).length;
    this.store = this.pruneObject(this.store, now);
    const afterCount = Object.keys(this.store).length;
    if (afterCount !== beforeCount) {
      this.persist(now);
    }
    return afterCount;
  }

  public getSnapshot(): SignedStore {
    const snap: SignedStore = {};
    for (const [k, v] of Object.entries(this.store)) {
      snap[k] = { ...v };
    }
    return snap;
  }

  public getSignedIds(accountKeyOrNow?: string | number, nowOverride?: number): string[] {
    const accountKey = typeof accountKeyOrNow === 'string' ? accountKeyOrNow.trim() : '';
    const now = typeof accountKeyOrNow === 'number' ? accountKeyOrNow : (nowOverride ?? Date.now());
    const idSet = new Set<string>();
    const scopedPrefix = accountKey ? `${accountKey}:` : '';

    for (const [k, v] of Object.entries(this.store)) {
      if (now - v.signedAt >= this.ttlMs) continue;
      if (!accountKey) {
        idSet.add(k);
      } else if (k.startsWith(scopedPrefix)) {
        idSet.add(k.slice(scopedPrefix.length));
      } else if (!k.includes(':')) {
        // 兼容读取旧版无前缀裸 activeId
        idSet.add(k);
      }
    }
    return Array.from(idSet);
  }
}
