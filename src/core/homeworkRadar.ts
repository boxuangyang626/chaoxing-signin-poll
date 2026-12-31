import crypto from 'crypto';
import fs from 'fs';
import { NotifierHub } from '../notify/hub';
import { resolveAccountKey } from '../protocol/chaoxingProtocol';
import { cookieSerialize, request } from '../protocol/request';
import {
  atomicWriteFileSync,
  resolveRuntimeReadPath,
  resolveRuntimeWritePath,
} from '../utils/storagePath';

export type AcademicDdlKind = 'homework' | 'exam';

export interface AcademicDdlItem {
  id: string;
  kind: AcademicDdlKind;
  courseId: string;
  classId: string;
  courseName: string;
  title: string;
  dueAt: string;
  dueTimestampMs: number;
  remainingHours: number;
  statusText: string;
  urgency: 'critical' | 'warning' | 'normal';
}

interface RadarAlertRecord {
  warn24hSentAt?: number;
  warn3hSentAt?: number;
}

interface PersistedRadarState {
  lastScanAt: number;
  items: AcademicDdlItem[];
  alerts: Record<string, RadarAlertRecord>;
}

export interface HomeworkRadarAccountInput {
  accountKey: string;
  realname?: string;
  params: BasicCookie & { fid?: string };
  courses: CourseType[];
}

export interface HomeworkRadarOptions {
  filePath?: string;
  intervalHours?: number;
  enabled?: boolean;
  onNotify?: (item: AcademicDdlItem, tier: '24h' | '3h') => void;
}

const DEFAULT_RADAR_FILENAME = 'homework-radar.json';
// 已验证超星单课作业列表与移动端考试列表接口（按 courseId + classId + cpi 隔离查询）
const WORK_LIST_URL = 'https://mooc1-api.chaoxing.com/mooc-ans/work/task-list';
const EXAM_LIST_URL = 'https://mooc1-api.chaoxing.com/exam/phone/examcode';

function parseFlexibleTimestampMs(raw: unknown, nowMs = Date.now()): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  const text = String(raw || '').trim();
  if (!text) return null;

  if (/^\d{10,13}$/.test(text)) {
    const n = Number(text);
    return text.length === 10 ? n * 1000 : n;
  }

  // 解析相对剩余时间：如 "剩余 12小时30分" / "剩余 2天4小时"
  const relMatch =
    /剩余\s*(?:(\d+)\s*天)?\s*(?:(\d+)\s*(?:小时|时))?\s*(?:(\d+)\s*(?:分钟|分))?/.exec(text);
  if (relMatch && (relMatch[1] || relMatch[2] || relMatch[3])) {
    const days = Number(relMatch[1] || 0);
    const hours = Number(relMatch[2] || 0);
    const mins = Number(relMatch[3] || 0);
    return nowMs + ((days * 24 + hours) * 60 + mins) * 60 * 1000;
  }

  // 兼容 YYYY-MM-DD HH:mm(:ss)（按北京时间 UTC+8 解析）
  const dtMatch = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[\sT]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(text);
  if (dtMatch) {
    const y = Number(dtMatch[1]);
    const mo = Number(dtMatch[2]);
    const d = Number(dtMatch[3]);
    const h = Number(dtMatch[4] ?? 23);
    const mi = Number(dtMatch[5] ?? 59);
    const s = Number(dtMatch[6] ?? 0);
    return Date.UTC(y, mo - 1, d, h - 8, mi, s);
  }

  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function isSubmittedOrFinishedStatus(statusRaw: unknown): boolean {
  const s = String(statusRaw || '').trim().toLowerCase();
  if (!s) return false;
  return (
    s.includes('已完成') ||
    s.includes('已提交') ||
    s.includes('已交') ||
    s.includes('已批阅') ||
    s.includes('待批阅') ||
    s.includes('已结束') ||
    s.includes('已过期') ||
    s === 'submitted' ||
    s === 'completed' ||
    s === 'finished' ||
    s === '3' ||
    s === '4'
  );
}

function buildDdlItem(
  kind: AcademicDdlKind,
  course: CourseType,
  id: string,
  title: string,
  dueTimestampMs: number,
  statusText: string,
  nowMs: number
): AcademicDdlItem | null {
  if (!Number.isFinite(dueTimestampMs)) return null;
  const remainingHours = Number(((dueTimestampMs - nowMs) / 3600000).toFixed(2));
  // 忽略已经截止超过 2 小时或超过 60 天后的远期项
  if (remainingHours < -2 || remainingHours > 60 * 24) return null;

  const urgency: 'critical' | 'warning' | 'normal' =
    remainingHours <= 3 ? 'critical' : remainingHours <= 24 ? 'warning' : 'normal';

  return {
    id: `${kind}:${course.courseId}:${id}`,
    kind,
    courseId: String(course.courseId),
    classId: String(course.classId),
    courseName: course.courseName || `课程 ${course.courseId}`,
    title: title.trim() || (kind === 'exam' ? '未命名考试' : '未命名作业'),
    dueAt: new Date(dueTimestampMs).toISOString(),
    dueTimestampMs,
    remainingHours,
    statusText: statusText || (kind === 'exam' ? '待参加' : '未提交'),
    urgency,
  };
}

export function parseAcademicListPayload(
  rawBody: string,
  kind: AcademicDdlKind,
  course: CourseType,
  nowMs = Date.now()
): AcademicDdlItem[] {
  const text = String(rawBody || '').trim();
  if (!text) return [];
  const results: AcademicDdlItem[] = [];
  const seen = new Set<string>();

  // 1. 优先尝试 JSON 解析（兼容 mooc1-api JSON 列表）
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      const list: any[] = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.data?.list)
          ? parsed.data.list
          : Array.isArray(parsed?.data?.workList)
            ? parsed.data.workList
            : Array.isArray(parsed?.data?.examList)
              ? parsed.data.examList
              : Array.isArray(parsed?.data)
                ? parsed.data
                : Array.isArray(parsed?.list)
                  ? parsed.list
                  : [];

      for (let i = 0; i < list.length; i++) {
        const row = list[i];
        if (!row || typeof row !== 'object') continue;
        const statusText = String(row.statusName ?? row.statusText ?? row.stateName ?? row.status ?? '');
        if (isSubmittedOrFinishedStatus(statusText)) continue;
        if (row.submitted === true || row.isFinished === true) continue;

        const dueMs = parseFlexibleTimestampMs(
          row.endTime ?? row.deadline ?? row.dueTime ?? row.expireTime ?? row.remainingTimeText,
          nowMs
        );
        if (!dueMs) continue;
        const id = String(row.id ?? row.workId ?? row.examId ?? row.taskId ?? i);
        const title = String(row.title ?? row.name ?? row.workName ?? row.examName ?? '');
        const item = buildDdlItem(kind, course, id, title, dueMs, statusText, nowMs);
        if (item && !seen.has(item.id)) {
          seen.add(item.id);
          results.push(item);
        }
      }
      return results;
    } catch {
      // 回退 HTML 解析
    }
  }

  // 2. HTML 列表兜底解析（兼容超星移动端页面片段）
  const liRegex = /<li[^>]*>([\s\S]*?)<\/li>/gi;
  let match: RegExpExecArray | null;
  while ((match = liRegex.exec(text)) !== null) {
    const block = match[1];
    if (!block) continue;
    const plain = block.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (!plain) continue;
    if (isSubmittedOrFinishedStatus(plain)) continue;
    if (!plain.includes('未交') && !plain.includes('未提交') && !plain.includes('待完成') && !plain.includes('待考试') && !plain.includes('未开始') && !plain.includes('剩余')) {
      continue;
    }

    const titleMatch = /<(?:p|h\d|span)[^>]*class="[^"]*(?:tit|title|name|overHidden)[^"]*"[^>]*>([\s\S]*?)<\/(?:p|h\d|span)>/i.exec(block);
    const title = (titleMatch ? titleMatch[1].replace(/<[^>]+>/g, '') : plain.slice(0, 40)).trim();
    const dueMatch =
      /(20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?)/.exec(plain) ||
      /(剩余\s*(?:\d+\s*天)?\s*(?:\d+\s*(?:小时|时))?\s*(?:\d+\s*(?:分钟|分))?)/.exec(plain);
    if (!dueMatch) continue;
    const dueMs = parseFlexibleTimestampMs(dueMatch[1], nowMs);
    if (!dueMs) continue;

    const idMatch = /(?:workId|examId|id)=([A-Za-z0-9_-]+)/i.exec(block);
    const id = idMatch
      ? idMatch[1]
      : `h_${crypto
        .createHash('sha1')
        .update(`${kind}|${course.courseId}|${title}|${dueMs}`)
        .digest('hex')
        .slice(0, 12)}`;
    const item = buildDdlItem(kind, course, id, title, dueMs, kind === 'exam' ? '待考试' : '未提交', nowMs);
    if (item && !seen.has(item.id)) {
      seen.add(item.id);
      results.push(item);
    }
  }

  return results;
}

export class HomeworkRadar {
  private readonly customFilePath?: string;
  private intervalMs: number;
  private enabled: boolean;
  private readonly onNotify?: (item: AcademicDdlItem, tier: '24h' | '3h') => void;
  private state: PersistedRadarState;
  private scanning = false;

  constructor(options: HomeworkRadarOptions = {}) {
    this.customFilePath = options.filePath;
    this.intervalMs = Math.max(1, options.intervalHours ?? 6) * 3600 * 1000;
    this.enabled = options.enabled ?? true;
    this.onNotify = options.onNotify;
    this.state = this.loadState();
  }

  private getReadPath(): string {
    return this.customFilePath || resolveRuntimeReadPath(DEFAULT_RADAR_FILENAME);
  }

  private getWritePath(): string {
    return this.customFilePath || resolveRuntimeWritePath(DEFAULT_RADAR_FILENAME);
  }

  private loadState(): PersistedRadarState {
    try {
      const p = this.getReadPath();
      if (!fs.existsSync(p)) {
        return { lastScanAt: 0, items: [], alerts: {} };
      }
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      return {
        lastScanAt: Number(parsed?.lastScanAt) || 0,
        items: Array.isArray(parsed?.items) ? parsed.items : [],
        alerts: parsed?.alerts && typeof parsed.alerts === 'object' ? parsed.alerts : {},
      };
    } catch {
      return { lastScanAt: 0, items: [], alerts: {} };
    }
  }

  private saveState(): void {
    try {
      atomicWriteFileSync(this.getWritePath(), JSON.stringify(this.state, null, 2), 0o600);
    } catch {
      // 忽略落盘异常
    }
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  public reload(): void {
    this.state = this.loadState();
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public isDueForScheduledScan(nowMs = Date.now()): boolean {
    if (!this.enabled) return false;
    return nowMs - this.state.lastScanAt >= this.intervalMs;
  }

  public getSnapshot(nowMs = Date.now()): {
    enabled: boolean;
    lastScanAt: string | null;
    items: AcademicDdlItem[];
  } {
    const refreshed = this.state.items
      .map((item) => {
        const remainingHours = Number(((item.dueTimestampMs - nowMs) / 3600000).toFixed(2));
        const urgency: 'critical' | 'warning' | 'normal' =
          remainingHours <= 3 ? 'critical' : remainingHours <= 24 ? 'warning' : 'normal';
        return { ...item, remainingHours, urgency };
      })
      .filter((item) => item.remainingHours >= -2)
      .sort((a, b) => a.dueTimestampMs - b.dueTimestampMs);

    return {
      enabled: this.enabled,
      lastScanAt: this.state.lastScanAt > 0 ? new Date(this.state.lastScanAt).toISOString() : null,
      items: refreshed,
    };
  }

  public getUpcomingWidgetItems(limit = 2, nowMs = Date.now()): Array<{
    id: string;
    kind: AcademicDdlKind;
    courseName: string;
    title: string;
    dueAt: string;
    remainingHours: number;
  }> {
    return this.getSnapshot(nowMs)
      .items.filter((i) => i.remainingHours >= 0)
      .slice(0, Math.max(0, limit))
      .map((i) => ({
        id: i.id,
        kind: i.kind,
        courseName: i.courseName,
        title: i.title,
        dueAt: i.dueAt,
        remainingHours: i.remainingHours,
      }));
  }

  public async scan(
    accounts: HomeworkRadarAccountInput[],
    options: { notifierHub?: NotifierHub; force?: boolean; nowMs?: number } = {}
  ): Promise<{ ok: boolean; scannedCourses: number; items: AcademicDdlItem[]; alertedCount: number }> {
    const nowMs = options.nowMs ?? Date.now();
    if (this.scanning) {
      return { ok: true, scannedCourses: 0, items: this.getSnapshot(nowMs).items, alertedCount: 0 };
    }
    if (!options.force && !this.isDueForScheduledScan(nowMs)) {
      return { ok: true, scannedCourses: 0, items: this.getSnapshot(nowMs).items, alertedCount: 0 };
    }

    this.scanning = true;
    try {
      const collected = new Map<string, AcademicDdlItem>();
      let scannedCourses = 0;

      for (const acc of accounts) {
        const cookieHeader = cookieSerialize(acc.params);
        const userKey = resolveAccountKey(acc.params, acc.accountKey);
        for (const course of acc.courses || []) {
          if (course.ended) continue;
          scannedCourses += 1;
          const cpiQuery = course.cpi ? `&cpi=${encodeURIComponent(course.cpi)}` : '';
          const workUrl = `${WORK_LIST_URL}?courseId=${encodeURIComponent(course.courseId)}&classId=${encodeURIComponent(course.classId)}${cpiQuery}`;
          const examUrl = `${EXAM_LIST_URL}?courseId=${encodeURIComponent(course.courseId)}&classId=${encodeURIComponent(course.classId)}${cpiQuery}`;

          for (const [kind, url] of [
            ['homework', workUrl],
            ['exam', examUrl],
          ] as Array<[AcademicDdlKind, string]>) {
            try {
              const res = await request(url, {
                method: 'GET',
                headers: { Cookie: cookieHeader },
                userKey,
                disableSignRoute: true,
              });
              const parsedItems = parseAcademicListPayload(String(res.data || ''), kind, course, nowMs);
              for (const item of parsedItems) {
                collected.set(item.id, item);
              }
            } catch {
              // 单门课网络波动跳过，不影响其他课程巡检
            }
          }
        }
      }

      const items = Array.from(collected.values()).sort((a, b) => a.dueTimestampMs - b.dueTimestampMs);
      this.state.lastScanAt = nowMs;
      this.state.items = items;

      // 分级防刷屏提醒：<3h 紧急强提醒，<24h 预警提醒
      let alertedCount = 0;
      for (const item of items) {
        if (item.remainingHours < 0) continue;
        const rec = this.state.alerts[item.id] || {};
        let tierToSend: '24h' | '3h' | null = null;
        if (item.remainingHours <= 3 && !rec.warn3hSentAt) {
          tierToSend = '3h';
          rec.warn3hSentAt = nowMs;
          rec.warn24hSentAt = rec.warn24hSentAt || nowMs;
        } else if (item.remainingHours <= 24 && !rec.warn24hSentAt) {
          tierToSend = '24h';
          rec.warn24hSentAt = nowMs;
        }
        if (tierToSend) {
          this.state.alerts[item.id] = rec;
          alertedCount += 1;
          this.onNotify?.(item, tierToSend);
          if (options.notifierHub) {
            const kindText = item.kind === 'exam' ? '考试' : '作业';
            const remainText =
              item.remainingHours < 1
                ? `${Math.max(1, Math.round(item.remainingHours * 60))} 分钟`
                : `${item.remainingHours.toFixed(1)} 小时`;
            const title =
              tierToSend === '3h'
                ? `【紧急DDL不足3h】${item.courseName} ${kindText}`
                : `【DDL不足24h】${item.courseName} ${kindText}`;
            void options.notifierHub.notify({
              title,
              body: `${item.title} 距离截止仅剩约 ${remainText}，请尽快前往学习通提交。`,
              level: tierToSend === '3h' ? 'critical' : 'warn',
              group: 'chaoxing-ddl',
            });
          }
        }
      }

      // 清理过期超过 7 天的 alerts 键
      const sevenDaysAgo = nowMs - 7 * 24 * 3600 * 1000;
      for (const [k, v] of Object.entries(this.state.alerts)) {
        const last = Math.max(v.warn24hSentAt || 0, v.warn3hSentAt || 0);
        if (last > 0 && last < sevenDaysAgo) {
          delete this.state.alerts[k];
        }
      }

      this.saveState();
      return { ok: true, scannedCourses, items, alertedCount };
    } finally {
      this.scanning = false;
    }
  }
}
