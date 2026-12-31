import fs from 'fs';
import {
  atomicWriteFileSync,
  backupCorruptFileSync,
  resolveRuntimeReadPath,
  resolveRuntimeWritePath,
} from '../../utils/storagePath';
import { resolveAccountKey } from '../chaoxingProtocol';
import { cookieSerialize, request } from '../request';

export const DEFAULT_COURSE_SCHEDULE_API_URL =
  'https://kb.chaoxing.com/mate/curriculum/getCourseTable';

export type CourseTimeWindowSource = 'api' | 'manual' | 'learned';

export interface CourseTimeWindow {
  courseId: string;
  courseName?: string;
  weekday: number; // 1=周一..7=周日
  startMinute: number; // 0..1439
  endMinute: number; // 0..1439
  weeks?: string | number[];
  source: CourseTimeWindowSource;
  hits?: number;
  updatedAt?: number;
}

export interface ScheduleStoreOptions {
  filePath?: string;
  readPath?: string;
  writePath?: string;
}

interface PersistedScheduleFile {
  version: number;
  updatedAt: number;
  windows: CourseTimeWindow[];
}

interface SectionTimeSlot {
  startMinute: number;
  endMinute: number;
}

// 国内高校通用 1~12 节参考作息表（接口未返回自定义作息表时兜底）
const DEFAULT_SECTION_SLOTS: Record<number, SectionTimeSlot> = {
  1: { startMinute: 8 * 60, endMinute: 8 * 60 + 45 },
  2: { startMinute: 8 * 60 + 55, endMinute: 9 * 60 + 40 },
  3: { startMinute: 10 * 60, endMinute: 10 * 60 + 45 },
  4: { startMinute: 10 * 60 + 55, endMinute: 11 * 60 + 40 },
  5: { startMinute: 14 * 60, endMinute: 14 * 60 + 45 },
  6: { startMinute: 14 * 60 + 55, endMinute: 15 * 60 + 40 },
  7: { startMinute: 16 * 60, endMinute: 16 * 60 + 45 },
  8: { startMinute: 16 * 60 + 55, endMinute: 17 * 60 + 40 },
  9: { startMinute: 19 * 60, endMinute: 19 * 60 + 45 },
  10: { startMinute: 19 * 60 + 55, endMinute: 20 * 60 + 40 },
  11: { startMinute: 20 * 60 + 50, endMinute: 21 * 60 + 35 },
  12: { startMinute: 21 * 60 + 40, endMinute: 22 * 60 + 25 },
};

const CHINESE_WEEKDAY_MAP: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  日: 7,
  天: 7,
  末: 7,
};

const ENGLISH_WEEKDAY_MAP: Record<string, number> = {
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
  sun: 7,
  sunday: 7,
};

export function clampMinute(minute: number): number {
  if (!Number.isFinite(minute)) return 0;
  return Math.max(0, Math.min(1439, Math.round(minute)));
}

export function getWeekdayAndMinute(date: Date = new Date()): {
  weekday: number;
  minuteOfDay: number;
} {
  const jsDay = date.getDay(); // 0=周日..6=周六
  const weekday = jsDay === 0 ? 7 : jsDay;
  const minuteOfDay = date.getHours() * 60 + date.getMinutes();
  return { weekday, minuteOfDay };
}

/**
 * 解析教学周次规格，支持：
 * - "1-16" / "1-16周"
 * - "1-16单" / "1-16(单)" / "1-16odd"
 * - "2-16双" / "2-16(双)" / "2-16even"
 * - "1,3,5-8" 或数字数组 [1, 3, 5]
 * 留空返回 null（代表每周生效）。
 */
export function parseWeeksSpec(weeks?: string | number[] | null): Set<number> | null {
  if (weeks === undefined || weeks === null) return null;
  const result = new Set<number>();

  if (Array.isArray(weeks)) {
    if (weeks.length === 0) return null;
    for (const item of weeks) {
      const n = Math.trunc(Number(item));
      if (Number.isFinite(n) && n >= 1 && n <= 52) {
        result.add(n);
      }
    }
    return result.size > 0 ? result : null;
  }

  const raw = String(weeks).trim();
  if (!raw) return null;

  const segments = raw.split(/[,，、;；\s]+/).filter(Boolean);
  for (const seg of segments) {
    const cleaned = seg.replace(/第|周|[()（）]/g, '').trim();
    if (!cleaned) continue;

    let parity: 'odd' | 'even' | 'all' = 'all';
    let body = cleaned;
    if (/(?:单|odd)$/i.test(body)) {
      parity = 'odd';
      body = body.replace(/(?:单|odd)$/i, '').trim();
    } else if (/(?:双|even)$/i.test(body)) {
      parity = 'even';
      body = body.replace(/(?:双|even)$/i, '').trim();
    }

    const rangeMatch = body.match(/^(\d{1,2})\s*[-~～至]\s*(\d{1,2})$/);
    if (rangeMatch) {
      let start = Number(rangeMatch[1]);
      let end = Number(rangeMatch[2]);
      if (start > end) {
        const tmp = start;
        start = end;
        end = tmp;
      }
      start = Math.max(1, start);
      end = Math.min(52, end);
      for (let w = start; w <= end; w++) {
        if (parity === 'odd' && w % 2 === 0) continue;
        if (parity === 'even' && w % 2 !== 0) continue;
        result.add(w);
      }
      continue;
    }

    const singleMatch = body.match(/^(\d{1,2})$/);
    if (singleMatch) {
      const w = Number(singleMatch[1]);
      if (w >= 1 && w <= 52) {
        if (parity === 'odd' && w % 2 === 0) continue;
        if (parity === 'even' && w % 2 !== 0) continue;
        result.add(w);
      }
    }
  }

  return result.size > 0 ? result : null;
}

/**
 * 严格按北京时间（UTC+8）计算当前所处教学周次（开学第一周周一所在周为第 1 周）。
 * 未配置或日期格式不合法时返回 null。
 */
export function getBeijingAcademicWeek(
  now: Date = new Date(),
  termStartDate?: string
): number | null {
  const raw = String(termStartDate || '').trim();
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const startYear = Number(match[1]);
  const startMonth = Number(match[2]);
  const startDay = Number(match[3]);
  if (startMonth < 1 || startMonth > 12 || startDay < 1 || startDay > 31) return null;

  const startDayUtc = Date.UTC(startYear, startMonth - 1, startDay);
  // 严格转换到北京时间（UTC+8）取公历日，不受宿主机本地时区影响
  const bjDate = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  const nowDayUtc = Date.UTC(
    bjDate.getUTCFullYear(),
    bjDate.getUTCMonth(),
    bjDate.getUTCDate()
  );
  const diffDays = Math.floor((nowDayUtc - startDayUtc) / (24 * 60 * 60 * 1000));
  return Math.floor(diffDays / 7) + 1;
}

/**
 * 判断某时间窗在当前教学周是否生效：
 * - 未设置 weeks 或未设置开学日期（currentWeek === null）时默认生效
 * - 否则仅当 currentWeek 命中解析出的周次集合时生效
 */
export function isWeekInSpec(
  weeks: string | number[] | undefined,
  currentWeek: number | null
): boolean {
  if (currentWeek === null) return true;
  const parsed = parseWeeksSpec(weeks);
  if (!parsed) return true;
  return parsed.has(currentWeek);
}

export function parseTimeStringToMinute(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const val = Math.round(raw);
    if (val >= 0 && val <= 1439) return val;
    return null;
  }
  const str = String(raw ?? '').trim();
  if (!str) return null;
  const match = str.match(/^(\d{1,2})\s*[:：]\s*(\d{1,2})(?:\s*[:：]\s*\d{1,2})?$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return hour * 60 + minute;
}

export function parseWeekdayValue(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const n = Math.trunc(raw);
    if (n >= 1 && n <= 7) return n;
    if (n === 0) return 7;
    return null;
  }
  const str = String(raw ?? '').trim();
  if (!str) return null;

  if (/^\d+$/.test(str)) {
    const n = Number(str);
    if (n >= 1 && n <= 7) return n;
    if (n === 0) return 7;
    return null;
  }

  const lower = str.toLowerCase();
  if (ENGLISH_WEEKDAY_MAP[lower]) {
    return ENGLISH_WEEKDAY_MAP[lower];
  }

  const cnMatch = str.match(/(?:星期|周|礼拜)?([一二三四五六日天末])/);
  if (cnMatch && CHINESE_WEEKDAY_MAP[cnMatch[1]]) {
    return CHINESE_WEEKDAY_MAP[cnMatch[1]];
  }
  return null;
}

export function isTimeInWindow(
  window: Pick<CourseTimeWindow, 'weekday' | 'startMinute' | 'endMinute'>,
  weekday: number,
  minuteOfDay: number,
  leadMinutes = 0,
  trailMinutes = 0
): boolean {
  if (window.weekday < 1 || window.weekday > 7) return false;
  const lead = Math.max(0, Math.round(leadMinutes));
  const trail = Math.max(0, Math.round(trailMinutes));
  const rawStart = window.startMinute - lead;
  const rawEnd = window.endMinute + trail;

  if (weekday === window.weekday) {
    const start = Math.max(0, rawStart);
    const end = Math.min(1439, rawEnd);
    if (minuteOfDay >= start && minuteOfDay <= end) {
      return true;
    }
  }

  // 处理提前量跨越 00:00 到前一天末尾的场景
  if (rawStart < 0) {
    const prevWeekday = window.weekday === 1 ? 7 : window.weekday - 1;
    if (weekday === prevWeekday && minuteOfDay >= 1440 + rawStart) {
      return true;
    }
  }

  // 处理延迟量跨越 23:59 到次日凌晨的场景
  if (rawEnd > 1439) {
    const nextWeekday = window.weekday === 7 ? 1 : window.weekday + 1;
    if (weekday === nextWeekday && minuteOfDay <= rawEnd - 1440) {
      return true;
    }
  }

  return false;
}

export function normalizeWeeksField(weeks?: unknown): string | number[] | undefined {
  if (weeks === undefined || weeks === null) return undefined;
  if (Array.isArray(weeks)) {
    const nums = Array.from(
      new Set(
        weeks
          .map((item) => Math.trunc(Number(item)))
          .filter((n) => Number.isFinite(n) && n >= 1 && n <= 52)
      )
    ).sort((a, b) => a - b);
    return nums.length > 0 ? nums : undefined;
  }
  const str = String(weeks).trim();
  if (!str) return undefined;
  return parseWeeksSpec(str) ? str : undefined;
}

function getWeeksDedupeKey(weeks?: string | number[]): string {
  const parsed = parseWeeksSpec(weeks);
  if (!parsed) return '';
  return Array.from(parsed)
    .sort((a, b) => a - b)
    .join(',');
}

function normalizeWindow(
  input: Partial<CourseTimeWindow>,
  fallbackSource: CourseTimeWindowSource = 'manual'
): CourseTimeWindow | null {
  const courseId = String(input.courseId ?? '').trim();
  if (!courseId) return null;

  const weekday = parseWeekdayValue(input.weekday);
  if (!weekday) return null;

  const rawStart = Number(input.startMinute);
  const rawEnd = Number(input.endMinute);
  if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) return null;

  const startMinute = clampMinute(rawStart);
  const endMinute = clampMinute(rawEnd);
  if (endMinute <= startMinute) return null;

  const source: CourseTimeWindowSource =
    input.source === 'api' || input.source === 'manual' || input.source === 'learned'
      ? input.source
      : fallbackSource;

  const courseName = input.courseName ? String(input.courseName).trim() : undefined;
  const weeks = normalizeWeeksField(input.weeks);
  const hits =
    typeof input.hits === 'number' && Number.isFinite(input.hits) && input.hits > 0
      ? Math.trunc(input.hits)
      : undefined;
  const updatedAt =
    typeof input.updatedAt === 'number' && Number.isFinite(input.updatedAt)
      ? input.updatedAt
      : Date.now();

  return {
    courseId,
    ...(courseName ? { courseName } : {}),
    weekday,
    startMinute,
    endMinute,
    ...(weeks !== undefined ? { weeks } : {}),
    source,
    ...(hits !== undefined ? { hits } : {}),
    updatedAt,
  };
}

function extractCustomSectionSlots(payload: any): Record<number, SectionTimeSlot> {
  const slots: Record<number, SectionTimeSlot> = { ...DEFAULT_SECTION_SLOTS };
  const candidates = [
    payload?.lessonTimeConfig,
    payload?.timeTable,
    payload?.sectionTimes,
    payload?.data?.lessonTimeConfig,
    payload?.data?.timeTable,
    payload?.data?.sectionTimes,
  ];
  for (const list of candidates) {
    if (!Array.isArray(list)) continue;
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (!item || typeof item !== 'object') continue;
      const num = Number(item.section ?? item.index ?? item.number ?? item.node ?? i + 1);
      const start = parseTimeStringToMinute(item.startTime ?? item.beginTime ?? item.start);
      const end = parseTimeStringToMinute(item.endTime ?? item.finishTime ?? item.end);
      if (Number.isInteger(num) && num >= 1 && num <= 20 && start !== null && end !== null && end > start) {
        slots[num] = { startMinute: start, endMinute: end };
      }
    }
  }
  return slots;
}

function resolveSectionRange(
  item: Record<string, any>,
  slots: Record<number, SectionTimeSlot>
): { startMinute: number; endMinute: number } | null {
  let startSec: number | null = null;
  let endSec: number | null = null;

  const directStart = Number(
    item.beginNumber ??
      item.startSection ??
      item.beginSection ??
      item.startNode ??
      item.sectionStart ??
      item.startLesson
  );
  if (Number.isInteger(directStart) && directStart >= 1) {
    startSec = directStart;
  }

  const directEnd = Number(
    item.endNumber ??
      item.endSection ??
      item.endNode ??
      item.sectionEnd ??
      item.endLesson
  );
  if (Number.isInteger(directEnd) && directEnd >= 1) {
    endSec = directEnd;
  }

  const lengthVal = Number(item.length ?? item.sectionCount ?? item.step ?? item.durationSections);
  if (startSec !== null && endSec === null && Number.isInteger(lengthVal) && lengthVal >= 1) {
    endSec = startSec + lengthVal - 1;
  }

  if (startSec === null && Array.isArray(item.sections) && item.sections.length > 0) {
    const nums = item.sections.map((n: unknown) => Number(n)).filter((n: number) => Number.isInteger(n) && n >= 1);
    if (nums.length > 0) {
      startSec = Math.min(...nums);
      endSec = Math.max(...nums);
    }
  }

  if (startSec === null) {
    const sectionText = String(item.jc ?? item.node ?? item.section ?? item.sectionsText ?? '').trim();
    const match = sectionText.match(/(\d{1,2})\s*[-~至到]\s*(\d{1,2})/);
    if (match) {
      startSec = Number(match[1]);
      endSec = Number(match[2]);
    } else {
      const single = sectionText.match(/^第?\s*(\d{1,2})\s*节?$/);
      if (single) {
        startSec = Number(single[1]);
        endSec = startSec;
      }
    }
  }

  if (startSec === null) return null;
  if (endSec === null || endSec < startSec) endSec = startSec;

  const startSlot = slots[startSec];
  const endSlot = slots[endSec];
  if (startSlot && endSlot && endSlot.endMinute > startSlot.startMinute) {
    return {
      startMinute: startSlot.startMinute,
      endMinute: endSlot.endMinute,
    };
  }

  // 超出默认 12 节时线性推算兜底
  const fallbackStart = clampMinute(8 * 60 + (startSec - 1) * 55);
  const fallbackEnd = clampMinute(fallbackStart + (endSec - startSec + 1) * 50);
  return fallbackEnd > fallbackStart ? { startMinute: fallbackStart, endMinute: fallbackEnd } : null;
}

function resolveTimeRangeFromItem(
  item: Record<string, any>,
  slots: Record<number, SectionTimeSlot>
): { startMinute: number; endMinute: number } | null {
  const startMin = parseTimeStringToMinute(
    item.startMinute ?? item.startTime ?? item.beginTime ?? item.start
  );
  const endMin = parseTimeStringToMinute(
    item.endMinute ?? item.endTime ?? item.finishTime ?? item.end
  );
  if (startMin !== null && endMin !== null && endMin > startMin) {
    return { startMinute: startMin, endMinute: endMin };
  }

  const rangeText = String(item.timeRange ?? item.time ?? item.classTime ?? '').trim();
  const rangeMatch = rangeText.match(/(\d{1,2}[:：]\d{2})\s*[-~至到]\s*(\d{1,2}[:：]\d{2})/);
  if (rangeMatch) {
    const s = parseTimeStringToMinute(rangeMatch[1]);
    const e = parseTimeStringToMinute(rangeMatch[2]);
    if (s !== null && e !== null && e > s) {
      return { startMinute: s, endMinute: e };
    }
  }

  return resolveSectionRange(item, slots);
}

function collectRawLessonItems(
  payload: unknown,
  inheritedWeekday?: number
): Array<{ item: Record<string, any>; inheritedWeekday?: number }> {
  if (!payload || typeof payload !== 'object') return [];

  if (Array.isArray(payload)) {
    const out: Array<{ item: Record<string, any>; inheritedWeekday?: number }> = [];
    for (const entry of payload) {
      if (Array.isArray(entry)) {
        out.push(...collectRawLessonItems(entry, inheritedWeekday));
      } else if (entry && typeof entry === 'object') {
        const record = entry as Record<string, any>;
        const nestedArray =
          record.lessonArray ??
          record.lessons ??
          record.courses ??
          record.courseList ??
          record.items;
        const entryDay = parseWeekdayValue(
          record.dayOfWeek ?? record.weekday ?? record.weekDay ?? record.day ?? record.xq
        );
        if (Array.isArray(nestedArray)) {
          out.push(...collectRawLessonItems(nestedArray, entryDay ?? inheritedWeekday));
        } else {
          out.push({ item: record, inheritedWeekday });
        }
      }
    }
    return out;
  }

  const obj = payload as Record<string, any>;
  const listFields = [
    'lessonArray',
    'courseList',
    'courses',
    'lessons',
    'curriculumList',
    'list',
    'rows',
    'items',
    'schedule',
  ];
  for (const field of listFields) {
    if (Array.isArray(obj[field])) {
      return collectRawLessonItems(obj[field], inheritedWeekday);
    }
  }

  if (obj.data && typeof obj.data === 'object') {
    const fromData = collectRawLessonItems(obj.data, inheritedWeekday);
    if (fromData.length > 0) return fromData;
  }

  // 兼容按星期键分组的对象，如 { monday: [...], tuesday: [...] } 或 { "1": [...] }
  const grouped: Array<{ item: Record<string, any>; inheritedWeekday?: number }> = [];
  for (const [key, value] of Object.entries(obj)) {
    const day = parseWeekdayValue(key);
    if (day && Array.isArray(value)) {
      grouped.push(...collectRawLessonItems(value, day));
    }
  }
  return grouped;
}

function deduplicateWindows(windows: CourseTimeWindow[]): CourseTimeWindow[] {
  const map = new Map<string, CourseTimeWindow>();
  for (const win of windows) {
    const weeksKey = getWeeksDedupeKey(win.weeks);
    const key = `${win.source}|${win.courseId}|${win.weekday}|${win.startMinute}|${win.endMinute}|${weeksKey}`;
    const existing = map.get(key);
    if (!existing) {
      map.set(key, { ...win });
    } else {
      map.set(key, {
        ...existing,
        courseName: win.courseName || existing.courseName,
        ...(win.weeks !== undefined ? { weeks: win.weeks } : {}),
        hits:
          existing.hits !== undefined || win.hits !== undefined
            ? Math.max(existing.hits || 0, win.hits || 0)
            : undefined,
        updatedAt: Math.max(existing.updatedAt || 0, win.updatedAt || 0),
      });
    }
  }
  return Array.from(map.values()).sort(
    (a, b) =>
      a.weekday - b.weekday ||
      a.startMinute - b.startMinute ||
      a.endMinute - b.endMinute ||
      a.courseId.localeCompare(b.courseId) ||
      getWeeksDedupeKey(a.weeks).localeCompare(getWeeksDedupeKey(b.weeks))
  );
}

/**
 * 纯函数解析课表 JSON 为标准 CourseTimeWindow[]（兼容多种常见字段命名，异常结构安全返回 []）
 */
export function parseCourseSchedulePayload(payload: unknown): CourseTimeWindow[] {
  if (!payload || typeof payload !== 'object') return [];
  const slots = extractCustomSectionSlots(payload);
  const rawItems = collectRawLessonItems(payload);
  const now = Date.now();
  const parsed: CourseTimeWindow[] = [];

  for (const { item, inheritedWeekday } of rawItems) {
    const courseId = String(
      item.courseId ??
        item.courseid ??
        item.moocCourseId ??
        item.clazzCourseId ??
        item.course?.courseId ??
        item.course?.id ??
        item.id ??
        ''
    ).trim();
    if (!courseId) continue;

    const courseNameRaw =
      item.courseName ??
      item.name ??
      item.title ??
      item.lessonName ??
      item.kcName ??
      item.course?.name ??
      '';
    const courseName = String(courseNameRaw || '').trim() || undefined;

    const weekday =
      parseWeekdayValue(
        item.dayOfWeek ?? item.weekday ?? item.weekDay ?? item.day ?? item.xq ?? item.xqj
      ) ?? inheritedWeekday;
    if (!weekday) continue;

    const range = resolveTimeRangeFromItem(item, slots);
    if (!range) continue;

    const rawWeeks =
      item.weeks ?? item.weekStr ?? item.weekDesc ?? item.zc ?? item.weekList ?? item.weekRange;

    const normalized = normalizeWindow(
      {
        courseId,
        courseName,
        weekday,
        startMinute: range.startMinute,
        endMinute: range.endMinute,
        weeks: rawWeeks,
        source: 'api',
        updatedAt: now,
      },
      'api'
    );
    if (normalized) {
      parsed.push(normalized);
    }
  }

  return deduplicateWindows(parsed);
}

/**
 * 安全获取超星课表时间窗：使用 disableSignRoute: true 走直连，
 * 任何网络异常、登录态失效、非 JSON 或字段不匹配均静默返回 []，绝不抛错阻断主流程。
 */
export async function fetchCourseScheduleFromApi(
  cookies: BasicCookie & Partial<UserParams>,
  apiUrl: string = DEFAULT_COURSE_SCHEDULE_API_URL
): Promise<CourseTimeWindow[]> {
  try {
    const result = await request(apiUrl, {
      method: 'GET',
      disableSignRoute: true,
      timeout: 10000,
      headers: {
        Cookie: cookieSerialize(cookies || {}),
        Accept: 'application/json, text/plain, */*',
      },
      userKey: resolveAccountKey(cookies),
    });

    if (result.statusCode && (result.statusCode < 200 || result.statusCode >= 300)) {
      return [];
    }

    const raw = String(result.data ?? '').trim();
    if (!raw || raw.startsWith('<')) {
      return [];
    }

    const json = JSON.parse(raw);
    return parseCourseSchedulePayload(json);
  } catch {
    return [];
  }
}

/**
 * 课表时间窗与自学习热窗持久化存储（支持自定义临时路径与原子落盘）
 */
export class ScheduleStore {
  private readonly readPath: string;
  private readonly writePath: string;
  private windows: CourseTimeWindow[] = [];

  constructor(options?: string | ScheduleStoreOptions) {
    if (typeof options === 'string') {
      this.readPath = options;
      this.writePath = options;
    } else if (options?.filePath) {
      this.readPath = options.filePath;
      this.writePath = options.filePath;
    } else {
      this.readPath = options?.readPath || resolveRuntimeReadPath('schedule-hints.json');
      this.writePath = options?.writePath || resolveRuntimeWritePath('schedule-hints.json');
    }
    this.load();
  }

  public getFilePath(): string {
    return this.writePath;
  }

  public reload(): CourseTimeWindow[] {
    this.load();
    return this.getWindows();
  }

  private load(): void {
    this.windows = [];
    try {
      if (!fs.existsSync(this.readPath)) return;
      const raw = fs.readFileSync(this.readPath, 'utf8').trim();
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.windows)
          ? parsed.windows
          : null;
      if (!list) return;

      const valid: CourseTimeWindow[] = [];
      for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue;
        const normalized = normalizeWindow(entry as Partial<CourseTimeWindow>, 'manual');
        if (normalized) valid.push(normalized);
      }
      this.windows = deduplicateWindows(valid);
    } catch {
      backupCorruptFileSync(this.readPath);
      this.windows = [];
    }
  }

  private save(): void {
    const payload: PersistedScheduleFile = {
      version: 1,
      updatedAt: Date.now(),
      windows: this.windows,
    };
    atomicWriteFileSync(this.writePath, JSON.stringify(payload, null, 2));
  }

  public getWindows(courseId?: string): CourseTimeWindow[] {
    const filterId = courseId !== undefined ? String(courseId).trim() : '';
    const list = filterId
      ? this.windows.filter((w) => w.courseId === filterId)
      : this.windows;
    return list.map((w) => ({ ...w }));
  }

  public setManualWindows(
    windows: Array<Omit<CourseTimeWindow, 'source'> & { source?: CourseTimeWindowSource }>
  ): CourseTimeWindow[] {
    const kept = this.windows.filter((w) => w.source !== 'manual');
    const normalizedManual: CourseTimeWindow[] = [];
    const now = Date.now();
    for (const item of windows || []) {
      const normalized = normalizeWindow(
        {
          ...item,
          source: 'manual',
          updatedAt: item.updatedAt ?? now,
        },
        'manual'
      );
      if (normalized) normalizedManual.push(normalized);
    }
    this.windows = deduplicateWindows([...kept, ...normalizedManual]);
    this.save();
    return this.windows.filter((w) => w.source === 'manual').map((w) => ({ ...w }));
  }

  public mergeApiWindows(
    windows: Array<Omit<CourseTimeWindow, 'source'> & { source?: CourseTimeWindowSource }>
  ): CourseTimeWindow[] {
    const now = Date.now();
    const incoming: CourseTimeWindow[] = [];
    const incomingCourseIds = new Set<string>();
    for (const item of windows || []) {
      const normalized = normalizeWindow(
        {
          ...item,
          source: 'api',
          updatedAt: item.updatedAt ?? now,
        },
        'api'
      );
      if (normalized) {
        incoming.push(normalized);
        incomingCourseIds.add(normalized.courseId);
      }
    }

    if (incoming.length === 0) {
      return this.getWindows();
    }

    const kept = this.windows.filter(
      (w) => w.source !== 'api' || !incomingCourseIds.has(w.courseId)
    );
    this.windows = deduplicateWindows([...kept, ...incoming]);
    this.save();
    return this.getWindows();
  }

  /**
   * 每次检测到真实签到活动时，记录 (weekday, minuteOfDay - 15 ~ minuteOfDay + 45)
   * 并自动合并同课程、同星期重叠或相邻的自学习热窗，递增 hits 计数并原子落盘。
   */
  public recordActivityHit(
    courseId: string,
    date: Date = new Date(),
    courseName?: string
  ): CourseTimeWindow {
    const id = String(courseId || '').trim();
    if (!id) {
      throw new Error('recordActivityHit requires a non-empty courseId');
    }
    const { weekday, minuteOfDay } = getWeekdayAndMinute(date);
    let startMinute = clampMinute(minuteOfDay - 15);
    let endMinute = clampMinute(minuteOfDay + 45);
    if (endMinute <= startMinute) {
      startMinute = Math.max(0, endMinute - 1);
      endMinute = Math.min(1439, startMinute + 1);
    }

    const remaining: CourseTimeWindow[] = [];
    const overlapping: CourseTimeWindow[] = [];

    for (const win of this.windows) {
      const sameLearnedBucket =
        win.source === 'learned' && win.courseId === id && win.weekday === weekday;
      const isOverlappingOrAdjacent =
        sameLearnedBucket &&
        win.startMinute <= endMinute + 1 &&
        win.endMinute >= startMinute - 1;
      if (isOverlappingOrAdjacent) {
        overlapping.push(win);
      } else {
        remaining.push(win);
      }
    }

    let mergedStart = startMinute;
    let mergedEnd = endMinute;
    let mergedHits = 1;
    let resolvedName = courseName ? String(courseName).trim() : undefined;

    for (const win of overlapping) {
      mergedStart = Math.min(mergedStart, win.startMinute);
      mergedEnd = Math.max(mergedEnd, win.endMinute);
      mergedHits += win.hits && win.hits > 0 ? win.hits : 1;
      if (!resolvedName && win.courseName) {
        resolvedName = win.courseName;
      }
    }

    const mergedWindow: CourseTimeWindow = {
      courseId: id,
      ...(resolvedName ? { courseName: resolvedName } : {}),
      weekday,
      startMinute: mergedStart,
      endMinute: mergedEnd,
      source: 'learned',
      hits: mergedHits,
      updatedAt: date.getTime(),
    };

    this.windows = deduplicateWindows([...remaining, mergedWindow]);
    this.save();
    return { ...mergedWindow };
  }
}

// ---------------- 零依赖 RFC 5545 (.ics) 课表导入解析器 ----------------

export interface IcsImportedWindow {
  days: number[];
  start: string;
  end: string;
  courseId?: string;
  courseName: string;
  weeks?: string;
}

export interface IcsParseResult {
  windows: IcsImportedWindow[];
  inferredTermStartDate?: string;
  totalEvents: number;
  matchedCourseCount: number;
  warnings: string[];
}

const ICS_BYDAY_MAP: Record<string, number> = {
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
  SU: 7,
};

function unescapeIcsText(raw: string): string {
  return String(raw || '')
    .replace(/\\n/gi, ' ')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .trim();
}

function formatYmdUtc(utcMidnightMs: number): string {
  const d = new Date(utcMidnightMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatMinuteHHMM(minute: number): string {
  const c = clampMinute(minute);
  return `${String(Math.floor(c / 60)).padStart(2, '0')}:${String(c % 60).padStart(2, '0')}`;
}

/**
 * 解析 ICS 日期时间为北京时间（UTC+8）的「公历日午夜 UTC 时间戳 + 当日分钟数 + 星期(1..7)」。
 * 全天日期（YYYYMMDD 无时间部分）返回 null，避免把节假日/考试倒计时误导入课表。
 */
function parseIcsDateTimeToBeijing(
  rawVal: string,
  paramsRaw = ''
): { dayUtcMs: number; minuteOfDay: number; weekday: number; instantMs: number } | null {
  const val = String(rawVal || '').trim();
  if (!val || /VALUE=DATE\b/i.test(paramsRaw)) return null;
  const match = val.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/i);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] || 0);
  const isUtc = Boolean(match[7]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) {
    return null;
  }

  const bjOffsetMs = 8 * 60 * 60 * 1000;
  let instantMs: number;
  if (isUtc) {
    instantMs = Date.UTC(year, month - 1, day, hour, minute, second);
  } else {
    // 浮动时间或 TZID=Asia/Shanghai 均直接视作北京时间（UTC+8）
    instantMs = Date.UTC(year, month - 1, day, hour, minute, second) - bjOffsetMs;
  }

  const bj = new Date(instantMs + bjOffsetMs);
  const dayUtcMs = Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate());
  const jsDay = bj.getUTCDay();
  const weekday = jsDay === 0 ? 7 : jsDay;
  const minuteOfDay = bj.getUTCHours() * 60 + bj.getUTCMinutes();
  return { dayUtcMs, minuteOfDay, weekday, instantMs };
}

function parseIcsUntilMs(rawUntil: string): number | null {
  const trimmed = String(rawUntil || '').trim();
  const dt = parseIcsDateTimeToBeijing(trimmed);
  if (dt) return dt.instantMs;
  const dateOnly = trimmed.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (dateOnly) {
    const bjOffsetMs = 8 * 60 * 60 * 1000;
    return (
      Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]), 23, 59, 59) -
      bjOffsetMs
    );
  }
  return null;
}

/**
 * 将排序后的周次数字压缩为人类可读且与 parseWeeksSpec 100% 互通的格式：
 * - [1..16] -> "1-16"
 * - [1,3,5,...,15] -> "1-15单"
 * - [2,4,6,...,16] -> "2-16双"
 * - [1,3,5,6,7,8] -> "1,3,5-8"
 */
export function formatWeeksCompact(weekNumbers: number[]): string {
  const sorted = Array.from(
    new Set(
      weekNumbers
        .map((n) => Math.trunc(Number(n)))
        .filter((n) => Number.isFinite(n) && n >= 1 && n <= 52)
    )
  ).sort((a, b) => a - b);

  if (sorted.length === 0) return '';
  if (sorted.length === 1) return String(sorted[0]);

  if (sorted.length >= 3) {
    let allStep2 = true;
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i] - sorted[i - 1] !== 2) {
        allStep2 = false;
        break;
      }
    }
    if (allStep2) {
      const suffix = sorted[0] % 2 === 1 ? '单' : '双';
      return `${sorted[0]}-${sorted[sorted.length - 1]}${suffix}`;
    }
  }

  const ranges: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    if (cur === prev + 1) {
      prev = cur;
    } else {
      ranges.push(start === prev ? String(start) : `${start}-${prev}`);
      start = cur;
      prev = cur;
    }
  }
  ranges.push(start === prev ? String(start) : `${start}-${prev}`);
  return ranges.join(',');
}

function normalizeTitleForCourseMatch(raw: string): string {
  return String(raw || '')
    .split(/[@＠]/)[0]
    .replace(/\[[^\]]*\]|【[^】]*】|\([^)]*\)|（[^）]*）/g, '')
    .toLowerCase()
    .replace(/[\s\-—_·.,，。:：/\\]+/g, '');
}

function fuzzyMatchCourse(
  summary: string,
  courses: Array<{ courseId: string; courseName?: string }>
): { courseId: string; courseName?: string } | null {
  if (!courses || courses.length === 0) return null;
  const target = normalizeTitleForCourseMatch(summary);
  if (!target) return null;

  for (const c of courses) {
    const norm = normalizeTitleForCourseMatch(c.courseName || '');
    if (norm && norm === target) return c;
  }

  let best: { courseId: string; courseName?: string } | null = null;
  let bestScore = 0;
  for (const c of courses) {
    const norm = normalizeTitleForCourseMatch(c.courseName || '');
    if (!norm) continue;
    let score = 0;
    if (norm.includes(target) || target.includes(norm)) {
      score = Math.min(norm.length, target.length) * 10;
    } else {
      let common = 0;
      for (const ch of target) {
        if (norm.includes(ch)) common += 1;
      }
      if (common >= 2 && common / Math.max(target.length, 1) >= 0.6) {
        score = common;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

/**
 * 零依赖解析 WakeUp / 高校教务导出的 .ics（RFC 5545）日历文件，
 * 支持折行、TZID/UTC 时区、RRULE(FREQ=WEEKLY/INTERVAL/COUNT/UNTIL/BYDAY)、EXDATE，
 * 并自动推断开学第一周周一、聚合单双周/分段周次及模糊绑定真实 courseId。
 */
export function parseIcsSchedule(
  icsText: string,
  options: {
    termStartDate?: string;
    availableCourses?: Array<{ courseId: string; courseName?: string }>;
  } = {}
): IcsParseResult {
  const warnings: string[] = [];
  const raw = String(icsText || '');
  if (!raw.trim()) {
    return { windows: [], totalEvents: 0, matchedCourseCount: 0, warnings: ['ICS 内容为空'] };
  }

  // RFC 5545 行折叠还原
  const unfoldedLines = raw
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n[ \t]/g, '')
    .split('\n');

  interface RawEvent {
    summary: string;
    dtStartVal: string;
    dtStartParams: string;
    dtEndVal: string;
    dtEndParams: string;
    rrule: string;
    exdates: Array<{ val: string; params: string }>;
  }

  const events: RawEvent[] = [];
  let current: RawEvent | null = null;

  for (const line of unfoldedLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.toUpperCase() === 'BEGIN:VEVENT') {
      current = {
        summary: '',
        dtStartVal: '',
        dtStartParams: '',
        dtEndVal: '',
        dtEndParams: '',
        rrule: '',
        exdates: [],
      };
      continue;
    }
    if (trimmed.toUpperCase() === 'END:VEVENT') {
      if (current && current.dtStartVal) {
        events.push(current);
      }
      current = null;
      continue;
    }
    if (!current) continue;

    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;
    const keyAndParams = trimmed.slice(0, colonIdx);
    const val = trimmed.slice(colonIdx + 1);
    const semiIdx = keyAndParams.indexOf(';');
    const propName = (semiIdx >= 0 ? keyAndParams.slice(0, semiIdx) : keyAndParams).toUpperCase();
    const params = semiIdx >= 0 ? keyAndParams.slice(semiIdx + 1) : '';

    if (propName === 'SUMMARY') {
      current.summary = unescapeIcsText(val);
    } else if (propName === 'DTSTART') {
      current.dtStartVal = val.trim();
      current.dtStartParams = params;
    } else if (propName === 'DTEND') {
      current.dtEndVal = val.trim();
      current.dtEndParams = params;
    } else if (propName === 'RRULE') {
      current.rrule = val.trim();
    } else if (propName === 'EXDATE') {
      for (const part of val.split(',')) {
        const cleaned = part.trim();
        if (cleaned) current.exdates.push({ val: cleaned, params });
      }
    }
  }

  interface ExpandedOccurrence {
    summary: string;
    dayUtcMs: number;
    weekday: number;
    startMinute: number;
    endMinute: number;
  }

  const occurrences: ExpandedOccurrence[] = [];
  const DAY_MS = 24 * 60 * 60 * 1000;

  for (const ev of events) {
    const startDt = parseIcsDateTimeToBeijing(ev.dtStartVal, ev.dtStartParams);
    if (!startDt) continue;

    const endDt = ev.dtEndVal ? parseIcsDateTimeToBeijing(ev.dtEndVal, ev.dtEndParams) : null;
    const startMinute = startDt.minuteOfDay;
    let endMinute = endDt && endDt.dayUtcMs === startDt.dayUtcMs ? endDt.minuteOfDay : startMinute + 90;
    if (endMinute <= startMinute) {
      endMinute = Math.min(1439, startMinute + 90);
    }
    const summary = ev.summary || '未命名课程';

    const exdateSet = new Set<number>();
    for (const ex of ev.exdates) {
      const exParsed = parseIcsDateTimeToBeijing(ex.val, ex.params);
      if (exParsed) exdateSet.add(exParsed.dayUtcMs);
    }

    if (!ev.rrule) {
      if (!exdateSet.has(startDt.dayUtcMs)) {
        occurrences.push({
          summary,
          dayUtcMs: startDt.dayUtcMs,
          weekday: startDt.weekday,
          startMinute,
          endMinute,
        });
      }
      continue;
    }

    const rruleMap: Record<string, string> = {};
    for (const part of ev.rrule.split(';')) {
      const eq = part.indexOf('=');
      if (eq > 0) {
        rruleMap[part.slice(0, eq).trim().toUpperCase()] = part.slice(eq + 1).trim();
      }
    }

    if (rruleMap.FREQ && rruleMap.FREQ.toUpperCase() !== 'WEEKLY') {
      if (!exdateSet.has(startDt.dayUtcMs)) {
        occurrences.push({
          summary,
          dayUtcMs: startDt.dayUtcMs,
          weekday: startDt.weekday,
          startMinute,
          endMinute,
        });
      }
      continue;
    }

    const interval = Math.max(1, Math.min(8, Math.trunc(Number(rruleMap.INTERVAL) || 1)));
    const countLimit = rruleMap.COUNT ? Math.max(1, Math.min(200, Math.trunc(Number(rruleMap.COUNT)))) : null;
    const untilMs = rruleMap.UNTIL ? parseIcsUntilMs(rruleMap.UNTIL) : null;
    const byDays = rruleMap.BYDAY
      ? rruleMap.BYDAY.split(',')
        .map((d) => ICS_BYDAY_MAP[d.trim().slice(-2).toUpperCase()])
        .filter((n): n is number => Number.isInteger(n) && n >= 1 && n <= 7)
      : [startDt.weekday];
    const targetDays = Array.from(new Set(byDays.length > 0 ? byDays : [startDt.weekday])).sort(
      (a, b) => a - b
    );

    const startWeekMondayUtcMs = startDt.dayUtcMs - (startDt.weekday - 1) * DAY_MS;
    const maxWeeks = countLimit === null && untilMs === null ? 20 : 52;
    let emitted = 0;

    for (let weekIdx = 0; weekIdx < maxWeeks; weekIdx += interval) {
      let stoppedByUntil = false;
      for (const wd of targetDays) {
        const occDayUtcMs = startWeekMondayUtcMs + weekIdx * 7 * DAY_MS + (wd - 1) * DAY_MS;
        if (occDayUtcMs < startDt.dayUtcMs) continue;
        const occInstantMs = occDayUtcMs - 8 * 60 * 60 * 1000 + startMinute * 60 * 1000;
        if (untilMs !== null && occInstantMs > untilMs) {
          stoppedByUntil = true;
          break;
        }
        if (!exdateSet.has(occDayUtcMs)) {
          occurrences.push({
            summary,
            dayUtcMs: occDayUtcMs,
            weekday: wd,
            startMinute,
            endMinute,
          });
        }
        emitted += 1;
        if (countLimit !== null && emitted >= countLimit) {
          break;
        }
      }
      if (stoppedByUntil || (countLimit !== null && emitted >= countLimit)) {
        break;
      }
    }
  }

  if (occurrences.length === 0) {
    warnings.push('未在 .ics 文件中解析到任何带起止时间的课程事件（已跳过全天事件）');
    return {
      windows: [],
      totalEvents: events.length,
      matchedCourseCount: 0,
      warnings,
    };
  }

  // 确定开学第一周周一（优先使用传入值，否则按最早课程日期所在周的周一自动推断）
  const explicitStart = String(options.termStartDate || '').trim();
  let termStartMondayUtcMs: number;
  let inferredTermStartDate: string | undefined;

  const explicitMatch = explicitStart.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (explicitMatch) {
    termStartMondayUtcMs = Date.UTC(
      Number(explicitMatch[1]),
      Number(explicitMatch[2]) - 1,
      Number(explicitMatch[3])
    );
  } else {
    let minDayUtcMs = occurrences[0].dayUtcMs;
    for (const occ of occurrences) {
      if (occ.dayUtcMs < minDayUtcMs) minDayUtcMs = occ.dayUtcMs;
    }
    const minDate = new Date(minDayUtcMs);
    const jsDay = minDate.getUTCDay();
    const minWeekday = jsDay === 0 ? 7 : jsDay;
    termStartMondayUtcMs = minDayUtcMs - (minWeekday - 1) * DAY_MS;
    inferredTermStartDate = formatYmdUtc(termStartMondayUtcMs);
  }

  // 1. 按 (cleanName, weekday, start, end) 聚合命中的教学周次
  interface SlotBucket {
    courseName: string;
    weekday: number;
    start: string;
    end: string;
    weeksSet: Set<number>;
  }
  const slotMap = new Map<string, SlotBucket>();

  for (const occ of occurrences) {
    const cleanName = occ.summary.split(/[@＠]/)[0].trim() || occ.summary;
    const start = formatMinuteHHMM(occ.startMinute);
    const end = formatMinuteHHMM(occ.endMinute);
    const key = `${cleanName}|${occ.weekday}|${start}|${end}`;
    let bucket = slotMap.get(key);
    if (!bucket) {
      bucket = { courseName: cleanName, weekday: occ.weekday, start, end, weeksSet: new Set() };
      slotMap.set(key, bucket);
    }
    const diffDays = Math.floor((occ.dayUtcMs - termStartMondayUtcMs) / DAY_MS);
    const academicWeek = Math.floor(diffDays / 7) + 1;
    if (academicWeek >= 1 && academicWeek <= 52) {
      bucket.weeksSet.add(academicWeek);
    }
  }

  // 2. 合并同一门课、相同时段且相同周次的跨星期窗口
  const mergedMap = new Map<string, IcsImportedWindow>();
  const availableCourses = options.availableCourses || [];

  for (const bucket of slotMap.values()) {
    const weeksStr = formatWeeksCompact(Array.from(bucket.weeksSet));
    const matched = fuzzyMatchCourse(bucket.courseName, availableCourses);
    const courseId = matched?.courseId;
    const finalCourseName = matched?.courseName || bucket.courseName;
    const mergeKey = `${courseId || finalCourseName}|${bucket.start}|${bucket.end}|${weeksStr}`;

    const existing = mergedMap.get(mergeKey);
    if (existing) {
      if (!existing.days.includes(bucket.weekday)) {
        existing.days.push(bucket.weekday);
        existing.days.sort((a, b) => a - b);
      }
    } else {
      mergedMap.set(mergeKey, {
        days: [bucket.weekday],
        start: bucket.start,
        end: bucket.end,
        ...(courseId ? { courseId } : {}),
        courseName: finalCourseName,
        ...(weeksStr ? { weeks: weeksStr } : {}),
      });
    }
  }

  const windows = Array.from(mergedMap.values()).sort(
    (a, b) =>
      (a.days[0] || 0) - (b.days[0] || 0) ||
      a.start.localeCompare(b.start) ||
      a.courseName.localeCompare(b.courseName)
  );
  const matchedCourseCount = windows.filter((w) => Boolean(w.courseId)).length;

  return {
    windows,
    ...(inferredTermStartDate ? { inferredTermStartDate } : {}),
    totalEvents: events.length,
    matchedCourseCount,
    warnings,
  };
}
