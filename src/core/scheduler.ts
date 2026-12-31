import {
  CourseTimeWindow,
  ScheduleStore,
  getBeijingAcademicWeek,
  getWeekdayAndMinute,
  isTimeInWindow,
  isWeekInSpec,
} from '../protocol/actions/schedule';

export type ScheduleMode = 'HOT_WINDOW' | 'NORMAL' | 'SLEEP';

export interface AdaptiveSchedulerOptions {
  enabled?: boolean;
  strictScheduleMode?: boolean;
  termStartDate?: string;
  courseWhitelist?: string[];
  hotLeadMinutes?: number;
  hotTrailMinutes?: number;
  hotBaseMs?: number;
  hotMinMs?: number;
  hotMaxMs?: number;
  normalBaseMs?: number;
  normalMinMs?: number;
  normalMaxMs?: number;
  sleepBaseMs?: number;
  sleepMinMs?: number;
  sleepMaxMs?: number;
  sleepStartMinute?: number;
  sleepEndMinute?: number;
  nonHotCheckIntervalMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  rng?: () => number;
  scheduleStore?: ScheduleStore;
  windows?: CourseTimeWindow[];
}

export interface SchedulePlan {
  mode: ScheduleMode;
  hotCourseIds: string[];
  coursesToPoll: CourseType[];
  nextDelayMs: number;
  nextRunAt: number;
  skippedByBackoff: string[];
  skippedNonHot: string[];
  skippedByWhitelist?: string[];
  strictIdle?: boolean;
}

export interface CourseBackoffRecord {
  courseId: string;
  failures: number;
  backoffMs: number;
  until: number;
}

export interface NextScheduledWindowInfo {
  courseId: string;
  courseName: string;
  weekday: number;
  startMinute: number;
  endMinute: number;
  startHHMM: string;
  wakeHHMM: string;
  startAtMs: number;
  wakeAtMs: number;
  academicWeek: number | null;
}

export interface SchedulerStatusSnapshot {
  mode: ScheduleMode;
  strictScheduleMode: boolean;
  strictIdle: boolean;
  courseWhitelistCount: number;
  termStartDate?: string;
  currentAcademicWeek: number | null;
  now: number;
  hotCourseIds: string[];
  activeWindows: CourseTimeWindow[];
  nextWindow: NextScheduledWindowInfo | null;
  backedOffCourses: Array<CourseBackoffRecord & { remainingMs: number }>;
  nextRunAt: number | null;
  lastDelayMs: number | null;
  totalWindowsCount: number;
  keepaliveRemainingSec?: number;
}

const DEFAULT_HOT_LEAD_MINUTES = 10;
const DEFAULT_HOT_TRAIL_MINUTES = 5;
const DEFAULT_HOT_BASE_MS = 6500;
const DEFAULT_HOT_MIN_MS = 4500;
const DEFAULT_HOT_MAX_MS = 9500;
const DEFAULT_NORMAL_BASE_MS = 65000;
const DEFAULT_NORMAL_MIN_MS = 50000;
const DEFAULT_NORMAL_MAX_MS = 85000;
const DEFAULT_SLEEP_BASE_MS = 260000;
const DEFAULT_SLEEP_MIN_MS = 180000;
const DEFAULT_SLEEP_MAX_MS = 360000;
const DEFAULT_SLEEP_START_MINUTE = 22 * 60 + 30;
const DEFAULT_SLEEP_END_MINUTE = 7 * 60 + 30;
const DEFAULT_NON_HOT_CHECK_INTERVAL_MS = 90000;
const DEFAULT_BACKOFF_BASE_MS = 30000;
const DEFAULT_BACKOFF_MAX_MS = 300000;

/**
 * 泊松仿人抖动算法：
 * 基于指数分布采样 -ln(u) 制造贴近真实人类操作的非等距延迟，
 * 均值为 baseMs 且严格夹紧在 [minMs, maxMs]。
 */
export function samplePoissonJitterMs(
  baseMs: number,
  minMs: number,
  maxMs: number,
  rng: () => number = Math.random
): number {
  const lower = Math.max(0, Math.min(minMs, maxMs));
  const upper = Math.max(lower, Math.max(minMs, maxMs));
  const rawU = Number(rng());
  const u = Number.isFinite(rawU) ? Math.max(1e-6, Math.min(1, rawU)) : 0.5;
  const jittered = baseMs * (0.75 + -0.25 * Math.log(Math.max(1e-6, u)));
  return Math.round(Math.max(lower, Math.min(upper, jittered)));
}

function makeCourseKey(course: Pick<CourseType, 'courseId' | 'classId'>): string {
  return `${String(course.courseId)}_${String(course.classId)}`;
}

function isGlobalOrManualWindow(win: CourseTimeWindow): boolean {
  const cid = String(win.courseId || '').trim();
  return !cid || cid === '*' || cid.startsWith('manual_');
}

function normalizeWhitelist(list?: string[]): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const cid = String(item || '').trim();
    if (cid && !seen.has(cid)) {
      seen.add(cid);
      out.push(cid);
    }
  }
  return out;
}

export type AdaptiveSchedulerConfigPatch = Partial<
  Pick<
    AdaptiveSchedulerOptions,
    | 'enabled'
    | 'strictScheduleMode'
    | 'termStartDate'
    | 'courseWhitelist'
    | 'hotLeadMinutes'
    | 'hotTrailMinutes'
    | 'hotBaseMs'
    | 'hotMinMs'
    | 'hotMaxMs'
    | 'normalBaseMs'
    | 'normalMinMs'
    | 'normalMaxMs'
    | 'sleepBaseMs'
    | 'sleepMinMs'
    | 'sleepMaxMs'
    | 'nonHotCheckIntervalMs'
  >
>;

/**
 * 课表感知自适应调度器：
 * - 热窗（课前 10min ~ 课后 5min）：4.5~9.5s 高频优先扫有课课程，非热窗课程每隔 90s 顺带巡检
 * - 常态（白天无课）：50~85s 泊松抖动轮询（防多课触发超星限流）
 * - 深夜（22:30~07:30 无课）：180~360s 低功耗值守
 * - 单课程独立指数限流退避（30s -> 60s -> 120s -> 240s -> 300s），互不拖累
 */
export class AdaptiveScheduler {
  private enabled: boolean;
  private strictScheduleMode: boolean;
  private termStartDate?: string;
  private courseWhitelist: string[];
  private hotLeadMinutes: number;
  private hotTrailMinutes: number;
  private hotBaseMs: number;
  private hotMinMs: number;
  private hotMaxMs: number;
  private normalBaseMs: number;
  private normalMinMs: number;
  private normalMaxMs: number;
  private sleepBaseMs: number;
  private sleepMinMs: number;
  private sleepMaxMs: number;
  private readonly sleepStartMinute: number;
  private readonly sleepEndMinute: number;
  private nonHotCheckIntervalMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly rng: () => number;

  private scheduleStore?: ScheduleStore;
  private inlineWindows: CourseTimeWindow[];

  private readonly courseBackoffs = new Map<string, CourseBackoffRecord>();
  private readonly lastNonHotPolledAt = new Map<string, number>();

  private lastNextRunAt: number | null = null;
  private lastDelayMs: number | null = null;
  private keepaliveUntilMs = 0;

  constructor(options: AdaptiveSchedulerOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.strictScheduleMode = Boolean(options.strictScheduleMode);
    this.termStartDate = options.termStartDate ? String(options.termStartDate).trim() : undefined;
    this.courseWhitelist = normalizeWhitelist(options.courseWhitelist);
    this.hotLeadMinutes = options.hotLeadMinutes ?? DEFAULT_HOT_LEAD_MINUTES;
    this.hotTrailMinutes = options.hotTrailMinutes ?? DEFAULT_HOT_TRAIL_MINUTES;
    this.hotBaseMs = options.hotBaseMs ?? DEFAULT_HOT_BASE_MS;
    this.hotMinMs = options.hotMinMs ?? DEFAULT_HOT_MIN_MS;
    this.hotMaxMs = options.hotMaxMs ?? DEFAULT_HOT_MAX_MS;
    this.normalBaseMs = options.normalBaseMs ?? DEFAULT_NORMAL_BASE_MS;
    this.normalMinMs = options.normalMinMs ?? DEFAULT_NORMAL_MIN_MS;
    this.normalMaxMs = options.normalMaxMs ?? DEFAULT_NORMAL_MAX_MS;
    this.sleepBaseMs = options.sleepBaseMs ?? DEFAULT_SLEEP_BASE_MS;
    this.sleepMinMs = options.sleepMinMs ?? DEFAULT_SLEEP_MIN_MS;
    this.sleepMaxMs = options.sleepMaxMs ?? DEFAULT_SLEEP_MAX_MS;
    this.sleepStartMinute = options.sleepStartMinute ?? DEFAULT_SLEEP_START_MINUTE;
    this.sleepEndMinute = options.sleepEndMinute ?? DEFAULT_SLEEP_END_MINUTE;
    this.nonHotCheckIntervalMs =
      options.nonHotCheckIntervalMs ?? DEFAULT_NON_HOT_CHECK_INTERVAL_MS;
    this.backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
    this.backoffMaxMs = options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
    this.rng = options.rng ?? Math.random;
    this.scheduleStore = options.scheduleStore;
    this.inlineWindows = (options.windows || []).map((w) => ({ ...w }));
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public activateKeepalive(durationMs: number, nowMs = Date.now()): number {
    const clampedMs = Math.max(60_000, Math.min(durationMs, 4 * 60 * 60 * 1000));
    this.keepaliveUntilMs = Math.max(this.keepaliveUntilMs, nowMs + clampedMs);
    return this.keepaliveUntilMs;
  }

  public getKeepaliveRemainingSec(nowMs = Date.now()): number {
    if (nowMs >= this.keepaliveUntilMs) return 0;
    return Math.ceil((this.keepaliveUntilMs - nowMs) / 1000);
  }

  public isStrictScheduleMode(): boolean {
    return this.strictScheduleMode;
  }

  public getCourseWhitelist(): string[] {
    return [...this.courseWhitelist];
  }

  public updateConfig(patch: AdaptiveSchedulerConfigPatch): void {
    if (!patch || typeof patch !== 'object') return;
    if (patch.enabled !== undefined) {
      this.enabled = Boolean(patch.enabled);
    }
    if (patch.strictScheduleMode !== undefined) {
      this.strictScheduleMode = Boolean(patch.strictScheduleMode);
    }
    if (patch.termStartDate !== undefined) {
      const cleaned = String(patch.termStartDate || '').trim();
      this.termStartDate = cleaned || undefined;
    }
    if (patch.courseWhitelist !== undefined) {
      this.courseWhitelist = normalizeWhitelist(patch.courseWhitelist);
    }
    if (patch.hotLeadMinutes !== undefined && Number.isFinite(patch.hotLeadMinutes) && patch.hotLeadMinutes >= 0) {
      this.hotLeadMinutes = patch.hotLeadMinutes;
    }
    if (patch.hotTrailMinutes !== undefined && Number.isFinite(patch.hotTrailMinutes) && patch.hotTrailMinutes >= 0) {
      this.hotTrailMinutes = patch.hotTrailMinutes;
    }
    if (patch.hotBaseMs !== undefined && Number.isFinite(patch.hotBaseMs) && patch.hotBaseMs > 0) {
      this.hotBaseMs = patch.hotBaseMs;
      if (patch.hotMinMs === undefined && this.hotMinMs > this.hotBaseMs) {
        this.hotMinMs = this.hotBaseMs;
      }
      if (patch.hotMaxMs === undefined && this.hotMaxMs < this.hotBaseMs) {
        this.hotMaxMs = this.hotBaseMs;
      }
    }
    if (patch.hotMinMs !== undefined && Number.isFinite(patch.hotMinMs) && patch.hotMinMs >= 0) {
      this.hotMinMs = patch.hotMinMs;
    }
    if (patch.hotMaxMs !== undefined && Number.isFinite(patch.hotMaxMs) && patch.hotMaxMs >= 0) {
      this.hotMaxMs = Math.max(this.hotMinMs, patch.hotMaxMs);
    }
    if (patch.normalBaseMs !== undefined && Number.isFinite(patch.normalBaseMs) && patch.normalBaseMs > 0) {
      this.normalBaseMs = patch.normalBaseMs;
      if (patch.normalMinMs === undefined && this.normalMinMs > this.normalBaseMs) {
        this.normalMinMs = this.normalBaseMs;
      }
      if (patch.normalMaxMs === undefined && this.normalMaxMs < this.normalBaseMs) {
        this.normalMaxMs = this.normalBaseMs;
      }
    }
    if (patch.normalMinMs !== undefined && Number.isFinite(patch.normalMinMs) && patch.normalMinMs >= 0) {
      this.normalMinMs = patch.normalMinMs;
    }
    if (patch.normalMaxMs !== undefined && Number.isFinite(patch.normalMaxMs) && patch.normalMaxMs >= 0) {
      this.normalMaxMs = Math.max(this.normalMinMs, patch.normalMaxMs);
    }
    if (patch.sleepBaseMs !== undefined && Number.isFinite(patch.sleepBaseMs) && patch.sleepBaseMs > 0) {
      this.sleepBaseMs = patch.sleepBaseMs;
      if (patch.sleepMinMs === undefined && this.sleepMinMs > this.sleepBaseMs) {
        this.sleepMinMs = this.sleepBaseMs;
      }
      if (patch.sleepMaxMs === undefined && this.sleepMaxMs < this.sleepBaseMs) {
        this.sleepMaxMs = this.sleepBaseMs;
      }
    }
    if (patch.sleepMinMs !== undefined && Number.isFinite(patch.sleepMinMs) && patch.sleepMinMs >= 0) {
      this.sleepMinMs = patch.sleepMinMs;
    }
    if (patch.sleepMaxMs !== undefined && Number.isFinite(patch.sleepMaxMs) && patch.sleepMaxMs >= 0) {
      this.sleepMaxMs = Math.max(this.sleepMinMs, patch.sleepMaxMs);
    }
    if (
      patch.nonHotCheckIntervalMs !== undefined &&
      Number.isFinite(patch.nonHotCheckIntervalMs) &&
      patch.nonHotCheckIntervalMs >= 0
    ) {
      this.nonHotCheckIntervalMs = patch.nonHotCheckIntervalMs;
    }
  }

  public setScheduleStore(store: ScheduleStore | undefined): void {
    this.scheduleStore = store;
  }

  public setWindows(windows: CourseTimeWindow[]): void {
    this.inlineWindows = (windows || []).map((w) => ({ ...w }));
  }

  public getAllWindows(): CourseTimeWindow[] {
    const storeWindows = this.scheduleStore ? this.scheduleStore.getWindows() : [];
    if (this.inlineWindows.length === 0) return storeWindows;
    if (storeWindows.length === 0) return this.inlineWindows.map((w) => ({ ...w }));
    return [...storeWindows, ...this.inlineWindows.map((w) => ({ ...w }))];
  }

  public isSleepMinute(minuteOfDay: number): boolean {
    if (this.sleepStartMinute === this.sleepEndMinute) return false;
    if (this.sleepStartMinute > this.sleepEndMinute) {
      return minuteOfDay >= this.sleepStartMinute || minuteOfDay < this.sleepEndMinute;
    }
    return minuteOfDay >= this.sleepStartMinute && minuteOfDay < this.sleepEndMinute;
  }

  private getMatchingWindows(now: Date): CourseTimeWindow[] {
    if (!this.enabled) return [];
    const { weekday, minuteOfDay } = getWeekdayAndMinute(now);
    const currentWeek = getBeijingAcademicWeek(now, this.termStartDate);
    return this.getAllWindows().filter(
      (win) =>
        isWeekInSpec(win.weeks, currentWeek) &&
        isTimeInWindow(win, weekday, minuteOfDay, this.hotLeadMinutes, this.hotTrailMinutes)
    );
  }

  private sampleDelayForMode(mode: ScheduleMode): number {
    if (mode === 'HOT_WINDOW') {
      return samplePoissonJitterMs(this.hotBaseMs, this.hotMinMs, this.hotMaxMs, this.rng);
    }
    if (mode === 'SLEEP') {
      return samplePoissonJitterMs(this.sleepBaseMs, this.sleepMinMs, this.sleepMaxMs, this.rng);
    }
    return samplePoissonJitterMs(this.normalBaseMs, this.normalMinMs, this.normalMaxMs, this.rng);
  }

  /**
   * 规划下一轮轮询计划：判定当前档位、筛选本轮应扫课程、应用白名单、严格课表静默、单课退避与非热窗节流
   */
  public planNextTick(allCourses: CourseType[], now: Date = new Date()): SchedulePlan {
    const nowMs = now.getTime();
    const { minuteOfDay } = getWeekdayAndMinute(now);
    const matchingWindows = this.getMatchingWindows(now);
    const isKeepaliveBoost = nowMs < this.keepaliveUntilMs;
    const hasGlobalWindow = matchingWindows.some((w) => isGlobalOrManualWindow(w));
    const matchingCourseIdSet = new Set(
      matchingWindows
        .filter((w) => !isGlobalOrManualWindow(w))
        .map((w) => String(w.courseId).trim())
    );

    const whitelistSet = this.courseWhitelist.length > 0 ? new Set(this.courseWhitelist) : null;
    const eligibleCourses: CourseType[] = [];
    const skippedByWhitelist: string[] = [];
    for (const course of allCourses) {
      const cid = String(course.courseId);
      if (whitelistSet && !whitelistSet.has(cid)) {
        skippedByWhitelist.push(cid);
      } else {
        eligibleCourses.push(course);
      }
    }

    const hotCourseIdSet = new Set<string>();
    const hotCourseIds: string[] = [];
    // 若存在具体课程的时间窗命中，优先精准锁定这些真实课程；仅当没有具体课程窗而存在全局/保活窗时才放宽到全部白名单课程
    const useSpecificCourseWindows = matchingCourseIdSet.size > 0;
    const expandToAllEligible =
      (!useSpecificCourseWindows && (hasGlobalWindow || isKeepaliveBoost)) ||
      (!this.strictScheduleMode && hasGlobalWindow);

    for (const course of eligibleCourses) {
      const cid = String(course.courseId);
      if ((expandToAllEligible || matchingCourseIdSet.has(cid)) && !hotCourseIdSet.has(cid)) {
        hotCourseIdSet.add(cid);
        hotCourseIds.push(cid);
      }
    }

    // 严格仅按课表模式：不在任何课表时间窗且无手动保活时，彻底 0 请求静默待机
    const strictIdle =
      this.strictScheduleMode &&
      !isKeepaliveBoost &&
      !hasGlobalWindow &&
      hotCourseIds.length === 0;

    let mode: ScheduleMode;
    if (strictIdle) {
      mode = 'SLEEP';
    } else if (isKeepaliveBoost || hasGlobalWindow || hotCourseIds.length > 0) {
      mode = 'HOT_WINDOW';
    } else if (this.isSleepMinute(minuteOfDay)) {
      mode = 'SLEEP';
    } else {
      mode = 'NORMAL';
    }

    const coursesToPoll: CourseType[] = [];
    const hotCoursesToPoll: CourseType[] = [];
    const nonHotCoursesToPoll: CourseType[] = [];
    const skippedByBackoff: string[] = [];
    const skippedNonHot: string[] = [];

    if (!strictIdle) {
      for (const course of eligibleCourses) {
        const cid = String(course.courseId);
        const courseKey = makeCourseKey(course);

        if (this.isCourseBackedOff(cid, now)) {
          skippedByBackoff.push(cid);
          continue;
        }

        if (mode === 'HOT_WINDOW') {
          if (hotCourseIdSet.has(cid)) {
            hotCoursesToPoll.push(course);
            this.lastNonHotPolledAt.set(courseKey, nowMs);
          } else if (this.strictScheduleMode) {
            // 严格课表模式下，绝不把其余非热窗课程拉进来陪跑
            skippedNonHot.push(cid);
          } else {
            const lastChecked = this.lastNonHotPolledAt.get(courseKey);
            if (lastChecked === undefined) {
              // 首次进入热窗，优先让热窗课全速抢签，标记基准时间等待 nonHotCheckIntervalMs 后顺带巡检
              this.lastNonHotPolledAt.set(courseKey, nowMs);
              skippedNonHot.push(cid);
            } else if (nowMs - lastChecked >= this.nonHotCheckIntervalMs) {
              nonHotCoursesToPoll.push(course);
              this.lastNonHotPolledAt.set(courseKey, nowMs);
            } else {
              skippedNonHot.push(cid);
            }
          }
        } else {
          coursesToPoll.push(course);
          this.lastNonHotPolledAt.set(courseKey, nowMs);
        }
      }

      if (mode === 'HOT_WINDOW') {
        coursesToPoll.push(...hotCoursesToPoll, ...nonHotCoursesToPoll);
      }
    }

    // 严格静默期每 60 秒本地检查一次时间窗（0 网络请求），既不发任何超星请求又能准点进入课表热窗
    const nextDelayMs = strictIdle ? 60_000 : this.sampleDelayForMode(mode);
    const nextRunAt = nowMs + nextDelayMs;

    this.lastNextRunAt = nextRunAt;
    this.lastDelayMs = nextDelayMs;

    return {
      mode,
      hotCourseIds,
      coursesToPoll,
      nextDelayMs,
      nextRunAt,
      skippedByBackoff,
      skippedNonHot,
      skippedByWhitelist,
      strictIdle,
    };
  }

  /**
   * 记录单课程触发限流：指数退避 30s -> 60s -> 120s -> 240s -> 上限 300s，不影响其他课程
   */
  public recordRateLimit(courseId: string, now: Date = new Date()): CourseBackoffRecord {
    const cid = String(courseId || '').trim();
    const prev = this.courseBackoffs.get(cid);
    const failures = (prev?.failures || 0) + 1;
    const rawBackoff = this.backoffBaseMs * Math.pow(2, failures - 1);
    const backoffMs = Math.min(this.backoffMaxMs, Math.round(rawBackoff));
    const record: CourseBackoffRecord = {
      courseId: cid,
      failures,
      backoffMs,
      until: now.getTime() + backoffMs,
    };
    this.courseBackoffs.set(cid, record);
    return { ...record };
  }

  /**
   * 单课程恢复正常后清零其退避计数
   */
  public recordCourseOk(courseId: string): void {
    const cid = String(courseId || '').trim();
    this.courseBackoffs.delete(cid);
  }

  /**
   * 检查单课程当前是否处于限流退避冷却期
   */
  public isCourseBackedOff(courseId: string, now: Date = new Date()): boolean {
    const cid = String(courseId || '').trim();
    const record = this.courseBackoffs.get(cid);
    if (!record) return false;
    return now.getTime() < record.until;
  }

  /**
   * 按北京时间计算下一节即将开始的上课时间窗（兼容单双周/分段周次与提前开扫时间）
   */
  public computeNextWindow(now: Date = new Date()): NextScheduledWindowInfo | null {
    const allWindows = this.getAllWindows();
    if (allWindows.length === 0) return null;

    const nowMs = now.getTime();
    const bjOffsetMs = 8 * 60 * 60 * 1000;
    const bjNow = new Date(nowMs + bjOffsetMs);
    const bjYear = bjNow.getUTCFullYear();
    const bjMonth = bjNow.getUTCMonth();
    const bjDate = bjNow.getUTCDate();
    const bjDayStartUtcMs = Date.UTC(bjYear, bjMonth, bjDate) - bjOffsetMs;
    const leadMinutes = Math.max(0, Math.round(this.hotLeadMinutes));

    const fmtHHMM = (min: number): string => {
      const m = ((Math.round(min) % 1440) + 1440) % 1440;
      const h = Math.floor(m / 60);
      const mm = m % 60;
      return `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
    };

    let best: NextScheduledWindowInfo | null = null;
    // 最多向前瞻看 60 天，足以跨过单双周、假期与分段周次
    for (let dayOffset = 0; dayOffset < 60; dayOffset++) {
      const dayMidnightMs = bjDayStartUtcMs + dayOffset * 24 * 60 * 60 * 1000;
      const probeDate = new Date(dayMidnightMs + 12 * 60 * 60 * 1000); // 当日北京时间 12:00
      const probeBj = new Date(probeDate.getTime() + bjOffsetMs);
      const jsDay = probeBj.getUTCDay();
      const weekday = jsDay === 0 ? 7 : jsDay;
      const academicWeek = getBeijingAcademicWeek(probeDate, this.termStartDate);

      for (const win of allWindows) {
        if (win.weekday !== weekday) continue;
        if (!isWeekInSpec(win.weeks, academicWeek)) continue;

        const startAtMs = dayMidnightMs + win.startMinute * 60 * 1000;
        const wakeAtMs = startAtMs - leadMinutes * 60 * 1000;
        // 仅选取尚未开始上课（startAtMs > nowMs）的最近一节
        if (startAtMs <= nowMs) continue;

        if (!best || startAtMs < best.startAtMs) {
          const cid = String(win.courseId || '').trim();
          best = {
            courseId: cid,
            courseName:
              win.courseName ||
              (!cid || cid === '*' || cid.startsWith('manual_') ? '上课热窗' : `课程 ${cid}`),
            weekday,
            startMinute: win.startMinute,
            endMinute: win.endMinute,
            startHHMM: fmtHHMM(win.startMinute),
            wakeHHMM: fmtHHMM(win.startMinute - leadMinutes),
            startAtMs,
            wakeAtMs,
            academicWeek,
          };
        }
      }
      if (best) break;
    }

    return best;
  }

  /**
   * 输出供仪表盘/日志展示的实时调度状态快照
   */
  public getStatusSnapshot(now: Date = new Date()): SchedulerStatusSnapshot {
    const nowMs = now.getTime();
    const { weekday, minuteOfDay } = getWeekdayAndMinute(now);
    const allWindows = this.getAllWindows();
    const activeWindows = this.getMatchingWindows(now);
    const activeHotIds = Array.from(new Set(activeWindows.map((w) => String(w.courseId))));
    const keepaliveRemainingSec = this.getKeepaliveRemainingSec(nowMs);
    const isKeepaliveBoost = keepaliveRemainingSec > 0;
    const strictIdle =
      this.strictScheduleMode && !isKeepaliveBoost && activeHotIds.length === 0;

    let mode: ScheduleMode;
    if (strictIdle) {
      mode = 'SLEEP';
    } else if (isKeepaliveBoost || activeHotIds.length > 0) {
      mode = 'HOT_WINDOW';
    } else if (this.isSleepMinute(minuteOfDay)) {
      mode = 'SLEEP';
    } else {
      mode = 'NORMAL';
    }

    const effectiveActiveWindows = activeWindows.map((w) => ({ ...w }));
    if (isKeepaliveBoost && effectiveActiveWindows.length === 0) {
      effectiveActiveWindows.push({
        courseId: '*',
        courseName: `临时保活热窗（剩余 ${Math.ceil(keepaliveRemainingSec / 60)} 分钟）`,
        weekday,
        startMinute: minuteOfDay,
        endMinute: Math.min(1439, minuteOfDay + Math.max(1, Math.ceil(keepaliveRemainingSec / 60))),
        source: 'manual',
      });
    }

    const backedOffCourses: Array<CourseBackoffRecord & { remainingMs: number }> = [];
    for (const record of this.courseBackoffs.values()) {
      const remainingMs = record.until - nowMs;
      if (remainingMs > 0) {
        backedOffCourses.push({
          ...record,
          remainingMs,
        });
      }
    }
    backedOffCourses.sort((a, b) => a.until - b.until);

    return {
      mode,
      strictScheduleMode: this.strictScheduleMode,
      strictIdle,
      courseWhitelistCount: this.courseWhitelist.length,
      ...(this.termStartDate ? { termStartDate: this.termStartDate } : {}),
      currentAcademicWeek: getBeijingAcademicWeek(now, this.termStartDate),
      now: nowMs,
      hotCourseIds: activeHotIds,
      activeWindows: effectiveActiveWindows,
      nextWindow: this.computeNextWindow(now),
      backedOffCourses,
      nextRunAt: this.lastNextRunAt,
      lastDelayMs: this.lastDelayMs,
      totalWindowsCount: allWindows.length,
      keepaliveRemainingSec,
    };
  }
}
