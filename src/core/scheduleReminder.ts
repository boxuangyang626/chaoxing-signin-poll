import fs from 'fs';
import {
  CourseTimeWindow,
  getBeijingAcademicWeek,
  parseWeeksSpec,
} from '../protocol/actions/schedule';
import {
  atomicWriteFileSync,
  backupCorruptFileSync,
  resolveRuntimeReadPath,
  resolveRuntimeWritePath,
} from '../utils/storagePath';

export type ScheduleReminderReason =
  | 'STRICT_EMPTY'
  | 'ALL_EXPIRED'
  | 'NEW_UNSCHEDULED_COURSES';

export interface ScheduleReminderCourseRef {
  courseId: string;
  courseName?: string;
}

export interface ScheduleReminderInput {
  strictScheduleMode: boolean;
  termStartDate?: string;
  courseWhitelist?: string[];
  courses: ScheduleReminderCourseRef[];
  windows: CourseTimeWindow[];
  now?: Date;
}

export interface ScheduleReminderEvaluation {
  active: boolean;
  shouldNotify: boolean;
  reason: ScheduleReminderReason | null;
  fingerprint: string;
  title: string;
  message: string;
  unscheduledCourses: Array<{ courseId: string; courseName: string }>;
  snoozedUntilMs: number | null;
}

interface PersistedReminderState {
  version: number;
  snoozeUntilMs: number;
  lastNotifiedAtByKey: Record<string, number>;
}

const DEFAULT_THROTTLE_MS = 72 * 60 * 60 * 1000; // 72 小时
const DEFAULT_SNOOZE_DAYS = 7;

export class ScheduleReminderManager {
  private readonly readPath: string;
  private readonly writePath: string;
  private readonly throttleMs: number;
  private state: PersistedReminderState;

  constructor(options: { filePath?: string; throttleMs?: number } = {}) {
    this.readPath = options.filePath || resolveRuntimeReadPath('schedule-reminder-state.json');
    this.writePath = options.filePath || resolveRuntimeWritePath('schedule-reminder-state.json');
    this.throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
    this.state = this.loadState();
  }

  public reload(): void {
    this.state = this.loadState();
  }

  private loadState(): PersistedReminderState {
    const empty: PersistedReminderState = {
      version: 1,
      snoozeUntilMs: 0,
      lastNotifiedAtByKey: {},
    };
    try {
      if (!fs.existsSync(this.readPath)) return empty;
      const raw = fs.readFileSync(this.readPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedReminderState>;
      if (!parsed || typeof parsed !== 'object') return empty;
      const map: Record<string, number> = {};
      if (parsed.lastNotifiedAtByKey && typeof parsed.lastNotifiedAtByKey === 'object') {
        for (const [k, v] of Object.entries(parsed.lastNotifiedAtByKey)) {
          if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
            map[k] = v;
          }
        }
      }
      return {
        version: 1,
        snoozeUntilMs:
          typeof parsed.snoozeUntilMs === 'number' && Number.isFinite(parsed.snoozeUntilMs)
            ? parsed.snoozeUntilMs
            : 0,
        lastNotifiedAtByKey: map,
      };
    } catch {
      backupCorruptFileSync(this.readPath);
      return empty;
    }
  }

  private saveState(): void {
    try {
      atomicWriteFileSync(this.writePath, JSON.stringify(this.state, null, 2));
    } catch {
      // 状态写入异常不阻断主流程
    }
  }

  public getSnoozeUntilMs(nowMs = Date.now()): number | null {
    return this.state.snoozeUntilMs > nowMs ? this.state.snoozeUntilMs : null;
  }

  public snooze(days = DEFAULT_SNOOZE_DAYS, nowMs = Date.now()): number {
    const safeDays = Math.max(1, Math.min(30, Math.round(Number(days) || DEFAULT_SNOOZE_DAYS)));
    const until = nowMs + safeDays * 24 * 60 * 60 * 1000;
    this.state.snoozeUntilMs = until;
    this.saveState();
    return until;
  }

  public clearSnooze(): void {
    if (this.state.snoozeUntilMs !== 0) {
      this.state.snoozeUntilMs = 0;
      this.saveState();
    }
  }

  public markNotified(reason: ScheduleReminderReason, fingerprint: string, nowMs = Date.now()): void {
    const key = `${reason}:${fingerprint}`;
    this.state.lastNotifiedAtByKey[key] = nowMs;
    this.state.lastNotifiedAtByKey[reason] = nowMs;
    this.saveState();
  }

  public evaluate(input: ScheduleReminderInput): ScheduleReminderEvaluation {
    const now = input.now ?? new Date();
    const nowMs = now.getTime();
    const snoozedUntilMs = this.getSnoozeUntilMs(nowMs);
    const windows = Array.isArray(input.windows) ? input.windows : [];
    const courses = Array.isArray(input.courses) ? input.courses : [];
    const whitelist = Array.isArray(input.courseWhitelist)
      ? input.courseWhitelist.map((id) => String(id || '').trim()).filter(Boolean)
      : [];

    const emptyResult: ScheduleReminderEvaluation = {
      active: false,
      shouldNotify: false,
      reason: null,
      fingerprint: '',
      title: '',
      message: '',
      unscheduledCourses: [],
      snoozedUntilMs,
    };

    if (snoozedUntilMs !== null) {
      return emptyResult;
    }

    let reason: ScheduleReminderReason | null = null;
    let fingerprint = '';
    let title = '';
    let message = '';
    let unscheduledCourses: Array<{ courseId: string; courseName: string }> = [];

    // 条件 1：开启严格按课表模式但时间窗为空
    if (input.strictScheduleMode && windows.length === 0) {
      reason = 'STRICT_EMPTY';
      fingerprint = 'strict_empty';
      title = '已开启严格按课表扫课，但尚未配置任何时间窗';
      message = '当前处于 0 请求静默待机状态，不会自动扫描签到。请立即导入或添加本学期课表时间窗。';
    }

    // 条件 2：已有课表全部过期（当前北京时间教学周 > 所有时间窗的最大周次）
    if (!reason && windows.length > 0 && input.termStartDate) {
      const currentWeek = getBeijingAcademicWeek(now, input.termStartDate);
      if (currentWeek !== null && currentWeek >= 1) {
        let hasUnlimitedWindow = false;
        let maxWeekAcrossAll = 0;
        for (const win of windows) {
          const parsed = parseWeeksSpec(win.weeks);
          if (!parsed) {
            hasUnlimitedWindow = true;
            break;
          }
          for (const w of parsed) {
            if (w > maxWeekAcrossAll) maxWeekAcrossAll = w;
          }
        }
        if (!hasUnlimitedWindow && maxWeekAcrossAll > 0 && currentWeek > maxWeekAcrossAll) {
          reason = 'ALL_EXPIRED';
          fingerprint = `expired_${input.termStartDate}_${maxWeekAcrossAll}`;
          title = `课表已全部过期（当前第 ${currentWeek} 周，课表最大第 ${maxWeekAcrossAll} 周）`;
          message = '所有已配置的时间窗周次均已结束，系统已跳过扫描。请更新开学日期并导入新学期课表。';
        }
      }
    }

    // 条件 3：白名单或已拉取课程中出现尚未配置时间窗的新增课程
    if (!reason && courses.length > 0) {
      const boundCourseIds = new Set<string>();
      let hasGlobalWindow = false;
      for (const win of windows) {
        const cid = String(win.courseId || '').trim();
        if (!cid || cid === '*' || cid.startsWith('manual_')) {
          hasGlobalWindow = true;
        } else {
          boundCourseIds.add(cid);
        }
      }

      // 当用户已配置课程白名单，或已绑定具体课程时间窗（且无通配全局窗）时检查缺失课程
      const shouldCheckMissing =
        !hasGlobalWindow && (whitelist.length > 0 || boundCourseIds.size > 0);
      if (shouldCheckMissing) {
        const courseMap = new Map<string, string>();
        for (const c of courses) {
          const cid = String(c.courseId || '').trim();
          if (cid) courseMap.set(cid, String(c.courseName || '').trim() || `课程 ${cid}`);
        }
        const targetIds =
          whitelist.length > 0 ? whitelist : Array.from(courseMap.keys());
        const missing: Array<{ courseId: string; courseName: string }> = [];
        for (const cid of targetIds) {
          if (!boundCourseIds.has(cid)) {
            missing.push({
              courseId: cid,
              courseName: courseMap.get(cid) || `课程 ${cid}`,
            });
          }
        }
        if (missing.length > 0) {
          reason = 'NEW_UNSCHEDULED_COURSES';
          unscheduledCourses = missing;
          const sortedIds = missing.map((m) => m.courseId).sort().join(',');
          fingerprint = `missing_${sortedIds}`;
          const previewNames = missing
            .slice(0, 3)
            .map((m) => m.courseName)
            .join('、');
          const suffix = missing.length > 3 ? ` 等 ${missing.length} 门课程` : `（共 ${missing.length} 门）`;
          title = `发现 ${missing.length} 门课程尚未配置上课时间窗`;
          message = `${previewNames}${suffix} 尚未绑定课表时间窗，建议补充课表以防漏签。`;
        }
      }
    }

    if (!reason) {
      return emptyResult;
    }

    const key = `${reason}:${fingerprint}`;
    const lastSentAt = Math.max(
      this.state.lastNotifiedAtByKey[key] || 0,
      this.state.lastNotifiedAtByKey[reason] || 0
    );
    const shouldNotify = nowMs - lastSentAt >= this.throttleMs;

    return {
      active: true,
      shouldNotify,
      reason,
      fingerprint,
      title,
      message,
      unscheduledCourses,
      snoozedUntilMs: null,
    };
  }
}
