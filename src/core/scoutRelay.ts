export type ScoutFindingKind =
  | 'general'
  | 'location'
  | 'password'
  | 'gesture'
  | 'qr_static'
  | 'qr_dynamic';

export interface RelayAccountRef {
  accountKey: string;
  label?: string;
  courses: CourseType[];
}

export interface ScoutFinding {
  activeId: string;
  courseId: string;
  classId: string;
  kind: ScoutFindingKind;
  scoutAccountKey: string;
  title?: string;
  signCode?: string;
  gestureCode?: string;
  enc?: string;
  isStaticQRCode?: boolean;
  activityCenter?: {
    lat?: string | number | null;
    lon?: string | number | null;
    address?: string | null;
    ifopenAddress?: number | string | null;
  } | null;
}

export interface RelayHandlers {
  isAlreadySigned: (accountKey: string, activeId: string) => boolean;
  onRelaySign: (accountKey: string, finding: ScoutFinding) => Promise<boolean>;
}

export interface ScoutRelayOptions {
  staggerMinMs?: number;
  staggerMaxMs?: number;
  maxConcurrency?: number;
  rng?: () => number;
}

export interface ScoutAssignmentResult {
  scoutAssignments: Map<string, CourseType[]>;
  courseGroups: Map<string, string[]>;
  courseScouts: Map<string, string>;
  totalRawPolls: number;
  scoutPolls: number;
  savedPollRatio: number;
}

export interface RelayExecutionOutcome {
  accountKey: string;
  ok: boolean;
  skipped?: boolean;
  delayMs: number;
  error?: string;
}

export interface PublishFindingResult {
  activeId: string;
  kind: ScoutFindingKind;
  dispatched: string[];
  skipped: string[];
  results: RelayExecutionOutcome[];
}

export interface ScoutRelayStats {
  groupCount: number;
  totalRawPolls: number;
  scoutPolls: number;
  savedPollCount: number;
  savedPollRatio: number;
  relayDispatched: number;
  relaySuccess: number;
  relayFailure: number;
  relaySkipped: number;
  pendingDynamicQrCount: number;
  pendingDynamicQrByActiveId: Record<string, number>;
  pendingTimersCount: number;
}

interface PendingTimerEntry {
  timer: NodeJS.Timeout;
  cancel: () => void;
}

const DEFAULT_STAGGER_MIN_MS = 3000;
const DEFAULT_STAGGER_MAX_MS = 18000;
const DEFAULT_MAX_CONCURRENCY = 2;

export function buildRelayCourseKey(courseId: string | number, classId: string | number): string {
  return `${String(courseId).trim()}_${String(classId).trim()}`;
}

function buildPairKey(accountKey: string, activeId: string): string {
  return `${String(accountKey)}::${String(activeId)}`;
}

/**
 * 多账号“一人踩点，全员错峰联动”协调器：
 * 1. 按 courseId_classId 聚合多账号，每门课仅选派 1 个侦察哨（负载均衡 + 轮换），大幅削减轮询请求量
 * 2. 普通/位置/签到码/手势/静态码活动发现后，按随机错峰延迟窗口与受控并发（默认 <= 2）自动向同课未签账号联动
 * 3. 动态刷新二维码（qr_dynamic）严禁同 enc 群发：严格按队列每帧新 enc 仅分发给下 1 个未签账号，旧 enc 永不复用
 */
export class ScoutRelayCoordinator {
  private staggerMinMs: number;
  private staggerMaxMs: number;
  private readonly maxConcurrency: number;
  private readonly rng: () => number;

  private readonly courseGroups = new Map<string, string[]>();
  private readonly courseScouts = new Map<string, string>();
  private readonly dispatchedPairs = new Set<string>();
  private readonly pendingDynamicQrQueue = new Map<string, string[]>();
  private readonly consumedDynamicEncs = new Map<string, Set<string>>();
  private readonly completedDynamicPairs = new Set<string>();

  private readonly pendingTimers = new Set<PendingTimerEntry>();
  private activeConcurrency = 0;
  private readonly semaphoreWaiters: Array<(acquired: boolean) => void> = [];

  private stopped = false;
  private rotationCursor = 0;
  private totalRawPolls = 0;
  private scoutPolls = 0;
  private relayDispatched = 0;
  private relaySuccess = 0;
  private relayFailure = 0;
  private relaySkipped = 0;

  constructor(options: ScoutRelayOptions = {}) {
    const min = Math.max(0, Math.round(options.staggerMinMs ?? DEFAULT_STAGGER_MIN_MS));
    const max = Math.max(min, Math.round(options.staggerMaxMs ?? DEFAULT_STAGGER_MAX_MS));
    this.staggerMinMs = min;
    this.staggerMaxMs = max;
    this.maxConcurrency = Math.max(1, Math.round(options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY));
    this.rng = options.rng ?? Math.random;
  }

  /**
   * 运行时热更新多账号错峰延迟区间
   */
  public updateStagger(minMs: number, maxMs: number): void {
    const safeMin = Number.isFinite(minMs) ? Math.max(0, Math.round(minMs)) : this.staggerMinMs;
    const safeMax = Number.isFinite(maxMs)
      ? Math.max(safeMin, Math.round(maxMs))
      : Math.max(safeMin, this.staggerMaxMs);
    this.staggerMinMs = safeMin;
    this.staggerMaxMs = safeMax;
  }

  /**
   * 判断指定账号与活动是否已进入本协调器联动派发队列/已完成，用于防止轮换侦察并发双签
   */
  public isDispatched(accountKey: string, activeId: string): boolean {
    const cleanAcc = String(accountKey || '').trim();
    const cleanAid = String(activeId || '').trim();
    if (!cleanAcc || !cleanAid) return false;
    const pairKey = buildPairKey(cleanAcc, cleanAid);
    return this.dispatchedPairs.has(pairKey) || this.completedDynamicPairs.has(pairKey);
  }

  /**
   * 按 courseId_classId 聚合多账号，每门课仅选派 1 名侦察哨（最低负载优先 + 轮换游标均衡）
   */
  public assignScouts(accounts: RelayAccountRef[]): ScoutAssignmentResult {
    this.courseGroups.clear();
    this.courseScouts.clear();

    const scoutAssignments = new Map<string, CourseType[]>();
    const loadCount = new Map<string, number>();
    const courseMeta = new Map<string, CourseType>();
    const orderedCourseKeys: string[] = [];

    let rawPollCount = 0;

    for (const account of accounts || []) {
      const accountKey = String(account.accountKey || '').trim();
      if (!accountKey) continue;
      if (!scoutAssignments.has(accountKey)) {
        scoutAssignments.set(accountKey, []);
        loadCount.set(accountKey, 0);
      }

      const seenForAccount = new Set<string>();
      for (const course of account.courses || []) {
        const key = buildRelayCourseKey(course.courseId, course.classId);
        if (seenForAccount.has(key)) continue;
        seenForAccount.add(key);
        rawPollCount += 1;

        if (!courseMeta.has(key)) {
          courseMeta.set(key, {
            courseId: String(course.courseId),
            classId: String(course.classId),
          });
          orderedCourseKeys.push(key);
        }

        let group = this.courseGroups.get(key);
        if (!group) {
          group = [];
          this.courseGroups.set(key, group);
        }
        if (!group.includes(accountKey)) {
          group.push(accountKey);
        }
      }
    }

    for (let idx = 0; idx < orderedCourseKeys.length; idx++) {
      const courseKey = orderedCourseKeys[idx];
      const members = this.courseGroups.get(courseKey) || [];
      if (members.length === 0) continue;

      const offset = (this.rotationCursor + idx) % members.length;
      let chosen = members[offset];
      let bestLoad = loadCount.get(chosen) ?? 0;

      for (let i = 1; i < members.length; i++) {
        const candidate = members[(offset + i) % members.length];
        const candidateLoad = loadCount.get(candidate) ?? 0;
        if (candidateLoad < bestLoad) {
          chosen = candidate;
          bestLoad = candidateLoad;
        }
      }

      this.courseScouts.set(courseKey, chosen);
      loadCount.set(chosen, bestLoad + 1);
      const assignedList = scoutAssignments.get(chosen);
      const meta = courseMeta.get(courseKey);
      if (assignedList && meta) {
        assignedList.push({ ...meta });
      }
    }

    this.rotationCursor += 1;
    this.totalRawPolls = rawPollCount;
    this.scoutPolls = orderedCourseKeys.length;

    const savedPollRatio =
      this.totalRawPolls > 0
        ? (this.totalRawPolls - this.scoutPolls) / this.totalRawPolls
        : 0;

    return {
      scoutAssignments,
      courseGroups: new Map(
        Array.from(this.courseGroups.entries()).map(([k, v]) => [k, [...v]])
      ),
      courseScouts: new Map(this.courseScouts),
      totalRawPolls: this.totalRawPolls,
      scoutPolls: this.scoutPolls,
      savedPollRatio,
    };
  }

  private sampleStaggerDelayMs(): number {
    if (this.staggerMaxMs <= this.staggerMinMs) {
      return this.staggerMinMs;
    }
    const rawU = Number(this.rng());
    const u = Number.isFinite(rawU) ? Math.max(0, Math.min(0.999999, rawU)) : 0.5;
    return this.staggerMinMs + Math.floor(u * (this.staggerMaxMs - this.staggerMinMs + 1));
  }

  private waitStagger(delayMs: number): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false);
    if (delayMs <= 0) return Promise.resolve(true);

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const entry: PendingTimerEntry = {
        timer: setTimeout(() => {
          if (settled) return;
          settled = true;
          this.pendingTimers.delete(entry);
          resolve(!this.stopped);
        }, delayMs),
        cancel: () => {
          if (settled) return;
          settled = true;
          clearTimeout(entry.timer);
          this.pendingTimers.delete(entry);
          resolve(false);
        },
      };
      entry.timer.unref?.();
      this.pendingTimers.add(entry);
    });
  }

  private acquireSlot(): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false);
    if (this.activeConcurrency < this.maxConcurrency) {
      this.activeConcurrency += 1;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      this.semaphoreWaiters.push(resolve);
    });
  }

  private releaseSlot(): void {
    this.activeConcurrency = Math.max(0, this.activeConcurrency - 1);
    while (this.semaphoreWaiters.length > 0 && this.activeConcurrency < this.maxConcurrency) {
      const next = this.semaphoreWaiters.shift();
      if (!next) break;
      if (this.stopped) {
        next(false);
      } else {
        this.activeConcurrency += 1;
        next(true);
      }
    }
  }

  private async runWithConcurrency(
    accountKey: string,
    finding: ScoutFinding,
    handlers: RelayHandlers,
    delayMs: number
  ): Promise<RelayExecutionOutcome> {
    const acquired = await this.acquireSlot();
    if (!acquired || this.stopped) {
      this.relaySkipped += 1;
      return { accountKey, ok: false, skipped: true, delayMs };
    }

    try {
      if (handlers.isAlreadySigned(accountKey, finding.activeId)) {
        this.relaySkipped += 1;
        return { accountKey, ok: false, skipped: true, delayMs };
      }

      const ok = Boolean(await handlers.onRelaySign(accountKey, { ...finding }));
      if (ok) {
        this.relaySuccess += 1;
        return { accountKey, ok: true, delayMs };
      }
      this.relayFailure += 1;
      return { accountKey, ok: false, delayMs };
    } catch (err: any) {
      this.relayFailure += 1;
      return {
        accountKey,
        ok: false,
        delayMs,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      this.releaseSlot();
    }
  }

  /**
   * 侦察哨发现签到活动后发布联动事件：
   * - 非动态码：组内其余未签账号随机错峰 + 受控并发联动，同 (accountKey, activeId) 去重
   * - 动态码（qr_dynamic）：严禁同 enc 群发，每帧新 enc 严格仅弹出并分发给队列下 1 个未签账号，旧 enc 永不重放
   */
  public async publishFinding(
    finding: ScoutFinding,
    handlers: RelayHandlers
  ): Promise<PublishFindingResult> {
    const activeId = String(finding.activeId || '').trim();
    const courseKey = buildRelayCourseKey(finding.courseId, finding.classId);

    if (this.stopped || !activeId) {
      return {
        activeId,
        kind: finding.kind,
        dispatched: [],
        skipped: [],
        results: [],
      };
    }

    if (finding.kind === 'qr_dynamic') {
      return this.publishDynamicQrFrame(finding, activeId, courseKey, handlers);
    }

    const groupMembers = this.courseGroups.get(courseKey) || [];
    const targets: string[] = [];
    const skipped: string[] = [];

    // 同步原子段：先完成筛选与去重占位，防止并发重复派发
    for (const memberKey of groupMembers) {
      if (memberKey === finding.scoutAccountKey) {
        continue;
      }
      const pairKey = buildPairKey(memberKey, activeId);
      if (this.dispatchedPairs.has(pairKey)) {
        skipped.push(memberKey);
        this.relaySkipped += 1;
        continue;
      }
      if (handlers.isAlreadySigned(memberKey, activeId)) {
        skipped.push(memberKey);
        this.relaySkipped += 1;
        continue;
      }
      this.dispatchedPairs.add(pairKey);
      this.relayDispatched += 1;
      targets.push(memberKey);
    }

    const tasks = targets.map(async (memberKey): Promise<RelayExecutionOutcome> => {
      const delayMs = this.sampleStaggerDelayMs();
      const shouldContinue = await this.waitStagger(delayMs);
      if (!shouldContinue || this.stopped) {
        this.relaySkipped += 1;
        return { accountKey: memberKey, ok: false, skipped: true, delayMs };
      }
      return this.runWithConcurrency(memberKey, finding, handlers, delayMs);
    });

    const results = await Promise.all(tasks);
    return {
      activeId,
      kind: finding.kind,
      dispatched: targets,
      skipped,
      results,
    };
  }

  private async publishDynamicQrFrame(
    finding: ScoutFinding,
    activeId: string,
    courseKey: string,
    handlers: RelayHandlers
  ): Promise<PublishFindingResult> {
    const enc = String(finding.enc || '').trim();
    if (!enc) {
      return {
        activeId,
        kind: 'qr_dynamic',
        dispatched: [],
        skipped: [],
        results: [],
      };
    }

    let consumedSet = this.consumedDynamicEncs.get(activeId);
    if (!consumedSet) {
      consumedSet = new Set<string>();
      this.consumedDynamicEncs.set(activeId, consumedSet);
    }

    // 同步校验并拦截重复 enc，防止旧帧重放
    if (consumedSet.has(enc)) {
      this.relaySkipped += 1;
      return {
        activeId,
        kind: 'qr_dynamic',
        dispatched: [],
        skipped: [],
        results: [],
      };
    }

    let queue = this.pendingDynamicQrQueue.get(activeId);
    if (!queue) {
      const members = this.courseGroups.get(courseKey) || [];
      queue = members.length > 0 ? [...members] : [finding.scoutAccountKey];
      this.pendingDynamicQrQueue.set(activeId, queue);
    }

    const skipped: string[] = [];
    let targetAccount: string | null = null;

    // 同步弹出队列里下一个未签账号，跳过已签账号
    while (queue.length > 0) {
      const candidate = queue.shift() as string;
      const pairKey = buildPairKey(candidate, activeId);
      if (this.completedDynamicPairs.has(pairKey) || handlers.isAlreadySigned(candidate, activeId)) {
        skipped.push(candidate);
        this.relaySkipped += 1;
        continue;
      }
      targetAccount = candidate;
      break;
    }

    if (queue.length === 0) {
      this.pendingDynamicQrQueue.delete(activeId);
    }

    if (!targetAccount) {
      return {
        activeId,
        kind: 'qr_dynamic',
        dispatched: [],
        skipped,
        results: [],
      };
    }

    // 严格锁定：该帧 enc 立即标记已消费，绝不复用或群发给第二个账号
    consumedSet.add(enc);
    this.relayDispatched += 1;

    const outcome = await this.runWithConcurrency(
      targetAccount,
      { ...finding, enc },
      handlers,
      0
    );

    if (outcome.ok) {
      this.completedDynamicPairs.add(buildPairKey(targetAccount, activeId));
    } else if (!this.stopped && !outcome.skipped && !handlers.isAlreadySigned(targetAccount, activeId)) {
      // 单帧签到失败时将该账号重新放回队尾等待下一帧全新 enc，旧 enc 仍保持已消费
      let retryQueue = this.pendingDynamicQrQueue.get(activeId);
      if (!retryQueue) {
        retryQueue = [];
        this.pendingDynamicQrQueue.set(activeId, retryQueue);
      }
      retryQueue.push(targetAccount);
    }

    return {
      activeId,
      kind: 'qr_dynamic',
      dispatched: [targetAccount],
      skipped,
      results: [outcome],
    };
  }

  /**
   * 停止协调器并清除全部挂起的错峰定时器与等待队列
   */
  public stop(): void {
    this.stopped = true;
    for (const entry of Array.from(this.pendingTimers)) {
      entry.cancel();
    }
    this.pendingTimers.clear();

    while (this.semaphoreWaiters.length > 0) {
      const waiter = this.semaphoreWaiters.shift();
      if (waiter) waiter(false);
    }
  }

  /**
   * 输出多账号编组与联动统计指标
   */
  public getStats(): ScoutRelayStats {
    let pendingDynamicQrCount = 0;
    const pendingDynamicQrByActiveId: Record<string, number> = {};
    for (const [activeId, queue] of this.pendingDynamicQrQueue.entries()) {
      if (queue.length > 0) {
        pendingDynamicQrByActiveId[activeId] = queue.length;
        pendingDynamicQrCount += queue.length;
      }
    }

    const savedPollCount = Math.max(0, this.totalRawPolls - this.scoutPolls);
    const savedPollRatio =
      this.totalRawPolls > 0 ? savedPollCount / this.totalRawPolls : 0;

    return {
      groupCount: this.courseGroups.size,
      totalRawPolls: this.totalRawPolls,
      scoutPolls: this.scoutPolls,
      savedPollCount,
      savedPollRatio,
      relayDispatched: this.relayDispatched,
      relaySuccess: this.relaySuccess,
      relayFailure: this.relayFailure,
      relaySkipped: this.relaySkipped,
      pendingDynamicQrCount,
      pendingDynamicQrByActiveId,
      pendingTimersCount: this.pendingTimers.size,
    };
  }
}
