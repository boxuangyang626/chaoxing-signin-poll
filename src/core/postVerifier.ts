import { preSign, PreSignStatus } from '../protocol/actions/activity';

export type PostVerifyOutcome = 'VERIFIED' | 'FALSE_SUCCESS' | 'INCONCLUSIVE';

export interface PostVerifyInput {
  accountKey: string;
  activeId: string;
  courseId: string;
  classId: string;
  cookies: BasicCookie & { fid?: string };
  signType: string;
  title?: string;
}

export interface PostVerifyRecord {
  key: string;
  accountKey: string;
  activeId: string;
  courseId: string;
  classId: string;
  signType: string;
  title: string;
  outcome: PostVerifyOutcome;
  preSignStatus: PreSignStatus | null;
  errorMessage?: string;
  scheduledAt: number;
  verifiedAt: number;
  delayMs: number;
}

export interface PostVerifyStats {
  verified: number;
  falseSuccess: number;
  inconclusive: number;
  pending: number;
}

export interface PostSignVerifierOptions {
  delayMinMs?: number;
  delayMaxMs?: number;
  maxRecords?: number;
  queryStatus?: (input: PostVerifyInput) => Promise<PreSignStatus>;
  onVerified?: (record: PostVerifyRecord) => void | Promise<void>;
  onFalseSuccess?: (record: PostVerifyRecord) => void | Promise<void>;
  onInconclusive?: (record: PostVerifyRecord) => void | Promise<void>;
}

const DEFAULT_DELAY_MIN_MS = 5000;
const DEFAULT_DELAY_MAX_MS = 8000;
const DEFAULT_MAX_RECORDS = 200;

async function defaultQueryStatus(input: PostVerifyInput): Promise<PreSignStatus> {
  return preSign({
    ...input.cookies,
    activeId: input.activeId,
    courseId: input.courseId,
    classId: input.classId,
  });
}

function mapPreSignStatusToOutcome(status: PreSignStatus): PostVerifyOutcome {
  if (status === 'ALREADY_SIGNED') return 'VERIFIED';
  if (status === 'READY') return 'FALSE_SUCCESS';
  return 'INCONCLUSIVE';
}

/**
 * 签后二次核验器：
 * 签到提交返回成功后，异步延迟 5~8s 反查 preSign 真实落库状态，
 * 识别静默丢单（假成功 FALSE_SUCCESS）并回调通知上层，不阻塞主轮询链路。
 */
export class PostSignVerifier {
  private readonly delayMinMs: number;
  private readonly delayMaxMs: number;
  private readonly maxRecords: number;
  private readonly queryStatus: (input: PostVerifyInput) => Promise<PreSignStatus>;
  private readonly onVerified?: (record: PostVerifyRecord) => void | Promise<void>;
  private readonly onFalseSuccess?: (record: PostVerifyRecord) => void | Promise<void>;
  private readonly onInconclusive?: (record: PostVerifyRecord) => void | Promise<void>;

  private readonly pendingTimers = new Map<string, NodeJS.Timeout>();
  private readonly inFlightKeys = new Set<string>();
  private readonly records: PostVerifyRecord[] = [];
  private stopped = false;

  private verifiedCount = 0;
  private falseSuccessCount = 0;
  private inconclusiveCount = 0;

  constructor(options: PostSignVerifierOptions = {}) {
    const rawMin = options.delayMinMs ?? DEFAULT_DELAY_MIN_MS;
    const rawMax = options.delayMaxMs ?? DEFAULT_DELAY_MAX_MS;
    this.delayMinMs = Number.isFinite(rawMin) ? Math.max(0, rawMin) : DEFAULT_DELAY_MIN_MS;
    this.delayMaxMs = Number.isFinite(rawMax)
      ? Math.max(this.delayMinMs, rawMax)
      : Math.max(this.delayMinMs, DEFAULT_DELAY_MAX_MS);
    this.maxRecords =
      options.maxRecords !== undefined && Number.isFinite(options.maxRecords) && options.maxRecords > 0
        ? Math.floor(options.maxRecords)
        : DEFAULT_MAX_RECORDS;
    this.queryStatus = options.queryStatus ?? defaultQueryStatus;
    this.onVerified = options.onVerified;
    this.onFalseSuccess = options.onFalseSuccess;
    this.onInconclusive = options.onInconclusive;
  }

  private computeDelayMs(): number {
    if (this.delayMaxMs <= this.delayMinMs) {
      return this.delayMinMs;
    }
    return Math.round(this.delayMinMs + Math.random() * (this.delayMaxMs - this.delayMinMs));
  }

  private pushRecord(record: PostVerifyRecord): void {
    this.records.push(record);
    if (this.records.length > this.maxRecords) {
      this.records.splice(0, this.records.length - this.maxRecords);
    }
  }

  private async runVerification(
    key: string,
    input: PostVerifyInput,
    scheduledAt: number,
    delayMs: number
  ): Promise<void> {
    if (this.stopped) return;
    this.inFlightKeys.add(key);

    let preSignStatus: PreSignStatus | null = null;
    let outcome: PostVerifyOutcome = 'INCONCLUSIVE';
    let errorMessage: string | undefined;

    try {
      preSignStatus = await this.queryStatus(input);
      outcome = mapPreSignStatusToOutcome(preSignStatus);
    } catch (err: any) {
      outcome = 'INCONCLUSIVE';
      errorMessage = String(err?.message || err || 'unknown error');
    } finally {
      this.inFlightKeys.delete(key);
    }

    if (this.stopped) return;

    const record: PostVerifyRecord = {
      key,
      accountKey: input.accountKey,
      activeId: input.activeId,
      courseId: input.courseId,
      classId: input.classId,
      signType: input.signType,
      title: String(input.title || ''),
      outcome,
      preSignStatus,
      ...(errorMessage ? { errorMessage } : {}),
      scheduledAt,
      verifiedAt: Date.now(),
      delayMs,
    };

    if (outcome === 'VERIFIED') {
      this.verifiedCount++;
    } else if (outcome === 'FALSE_SUCCESS') {
      this.falseSuccessCount++;
    } else {
      this.inconclusiveCount++;
    }

    this.pushRecord(record);

    try {
      if (outcome === 'VERIFIED') {
        await this.onVerified?.(record);
      } else if (outcome === 'FALSE_SUCCESS') {
        await this.onFalseSuccess?.(record);
      } else {
        await this.onInconclusive?.(record);
      }
    } catch {
      // 回调异常不破坏定时核验器稳定性
    }
  }

  /**
   * 异步调度单次签后核验：
   * - 不阻塞调用方，返回 true 表示成功挂起定时器，false 表示已停止或同一 accountKey:activeId 正在核验中去重跳过
   */
  public scheduleVerification(input: PostVerifyInput): boolean {
    if (this.stopped) return false;
    const accountKey = String(input.accountKey || '').trim() || 'default';
    const activeId = String(input.activeId || '').trim();
    if (!activeId) return false;

    const key = `${accountKey}:${activeId}`;
    if (this.pendingTimers.has(key) || this.inFlightKeys.has(key)) {
      return false;
    }

    const scheduledAt = Date.now();
    const delayMs = this.computeDelayMs();
    const normalizedInput: PostVerifyInput = {
      ...input,
      accountKey,
      activeId,
    };

    const timer = setTimeout(() => {
      this.pendingTimers.delete(key);
      void this.runVerification(key, normalizedInput, scheduledAt, delayMs);
    }, delayMs);
    timer.unref?.();

    this.pendingTimers.set(key, timer);
    return true;
  }

  public getRecentRecords(limit = 50): PostVerifyRecord[] {
    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 50;
    if (this.records.length <= safeLimit) {
      return this.records.map((r) => ({ ...r }));
    }
    return this.records.slice(this.records.length - safeLimit).map((r) => ({ ...r }));
  }

  public getStats(): PostVerifyStats {
    return {
      verified: this.verifiedCount,
      falseSuccess: this.falseSuccessCount,
      inconclusive: this.inconclusiveCount,
      pending: this.pendingTimers.size + this.inFlightKeys.size,
    };
  }

  /**
   * 停止核验器并清理全部挂起定时器，避免阻止 Node 进程退出
   */
  public stop(): void {
    this.stopped = true;
    for (const timer of this.pendingTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
    this.inFlightKeys.clear();
  }
}
