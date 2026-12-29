import fs from 'fs';
import {
  atomicWriteFileSync,
  backupCorruptFileSync,
  resolveRuntimeReadPath,
  resolveRuntimeWritePath,
} from './storagePath';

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

/**
 * 统一已签记录管理器：
 * 单一实例持有最新内存状态，所有写入走原子落盘，彻底杜绝异步代签回调闭包覆盖丢失已签记录的竞态问题。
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

    for (const [activeId, value] of Object.entries(raw)) {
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
        pruned[String(activeId)] = record;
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

  public isSigned(activeId: string, now = Date.now()): boolean {
    const key = String(activeId);
    const record = this.store[key];
    if (!record) return false;
    if (now - record.signedAt >= this.ttlMs) {
      delete this.store[key];
      return false;
    }
    return true;
  }

  public markSigned(
    activeId: string,
    meta?: { status?: 'success' | 'failed' | 'fallback'; result?: string | null },
    now = Date.now()
  ): SignedStore {
    const key = String(activeId);
    const record: SignedRecord = {
      signedAt: now,
      time: formatDateTime(new Date(now)),
    };
    if (meta?.status) record.status = meta.status;
    if (meta?.result) record.result = String(meta.result);
    this.store[key] = record;
    return this.persist(now);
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

  public getSignedIds(now = Date.now()): string[] {
    const ids: string[] = [];
    for (const [k, v] of Object.entries(this.store)) {
      if (now - v.signedAt < this.ttlMs) {
        ids.push(k);
      }
    }
    return ids;
  }
}
