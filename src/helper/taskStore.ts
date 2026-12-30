import { randomBytes } from 'crypto';
import { ParsedChaoxingQRCode } from '../protocol/actions/qrcode';

export type HelperTaskKind = 'qr' | 'photo' | 'password' | 'gesture';
export type HelperTunnelMode = 'always' | 'on-demand';

export interface HelperSignResult {
  ok: boolean;
  message: string;
}

export interface CreateHelperTaskInput {
  kind: HelperTaskKind;
  activeId: string;
  title: string;
  signType: string;
  codeLength?: number;
  ttlMs?: number;
  isDemo?: boolean;
  onSignQR?: (enc: string, parsed?: ParsedChaoxingQRCode) => Promise<HelperSignResult>;
  onSignPhoto?: (buffer: Buffer) => Promise<HelperSignResult>;
  onSignPassword?: (signCode: string) => Promise<HelperSignResult>;
  onSignGesture?: (gestureCode: string) => Promise<HelperSignResult>;
  onExpireOrExhaust?: (
    reason: 'expired' | 'exhausted',
    taskMeta: { activeId: string; title: string; signType: string }
  ) => void;
}

export interface HelperTask extends CreateHelperTaskInput {
  token: string;
  createdAt: number;
  expiresAt: number;
  used: boolean;
  submitting: boolean;
  attempts: number;
  maxAttempts: number;
  resultMessage: string | null;
  terminalNotified: boolean;
}

export const DEFAULT_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_ATTEMPTS = 15;
const TASK_GC_GRACE_MS = 10 * 60 * 1000;

export function isValidImageMagicBytes(buf: Buffer): boolean {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return true;
  }
  // WebP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return true;
  }
  return false;
}

export function validateGestureCode(raw: unknown): {
  valid: boolean;
  normalized: string;
  message?: string;
} {
  const normalized = String(raw ?? '').replace(/\s+/g, '');
  if (!normalized) {
    return { valid: false, normalized: '', message: '手势图案不能为空，请至少连接 2 个点' };
  }
  if (!/^[1-9]+$/.test(normalized)) {
    return { valid: false, normalized, message: '手势码只能包含 1-9 的数字' };
  }
  if (normalized.length < 2 || normalized.length > 9) {
    return { valid: false, normalized, message: '手势码长度须为 2 至 9 位' };
  }
  if (new Set(normalized).size !== normalized.length) {
    return { valid: false, normalized, message: '手势码不能包含重复数字，请重新绘制' };
  }
  return { valid: true, normalized };
}

export class HelperTaskStore {
  private readonly tasks = new Map<string, HelperTask>();

  public create(input: CreateHelperTaskInput, now = Date.now()): HelperTask {
    this.cleanupExpired(now);
    // 256-bit 随机令牌，杜绝暴力枚举
    const token = randomBytes(32).toString('hex');
    const expiresAt = now + (input.ttlMs || DEFAULT_TTL_MS);

    const task: HelperTask = {
      ...input,
      token,
      createdAt: now,
      expiresAt,
      used: false,
      submitting: false,
      attempts: 0,
      maxAttempts: DEFAULT_MAX_ATTEMPTS,
      resultMessage: null,
      terminalNotified: false,
    };
    this.tasks.set(token, task);
    return task;
  }

  public get(token: string): HelperTask | undefined {
    return this.tasks.get(token);
  }

  public notifyTerminal(task: HelperTask, reason: 'expired' | 'exhausted'): void {
    if (task.terminalNotified || task.used || task.isDemo) return;
    task.terminalNotified = true;
    try {
      task.onExpireOrExhaust?.(reason, {
        activeId: task.activeId,
        title: task.title,
        signType: task.signType,
      });
    } catch {
      // 通知回调异常不影响主服务
    }
  }

  public bumpAttemptAndCheckExhaust(task: HelperTask): boolean {
    task.attempts += 1;
    if (task.attempts >= task.maxAttempts && !task.used) {
      this.notifyTerminal(task, 'exhausted');
      return true;
    }
    return false;
  }

  public cleanupExpired(now = Date.now()): number {
    let removed = 0;
    for (const [token, task] of this.tasks.entries()) {
      if (now > task.expiresAt && !task.used) {
        this.notifyTerminal(task, 'expired');
      }
      if (now > task.expiresAt + TASK_GC_GRACE_MS) {
        this.tasks.delete(token);
        removed += 1;
      }
    }
    return removed;
  }

  public size(): number {
    return this.tasks.size;
  }

  public listActiveTasks(now = Date.now()): HelperTask[] {
    const active: HelperTask[] = [];
    for (const task of this.tasks.values()) {
      if (!task.used && now <= task.expiresAt && task.attempts < task.maxAttempts) {
        active.push(task);
      }
    }
    active.sort((a, b) => b.createdAt - a.createdAt);
    return active;
  }
}
