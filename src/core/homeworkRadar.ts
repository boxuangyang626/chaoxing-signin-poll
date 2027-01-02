import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { NotificationRetryQueue, NotifierHub } from '../notify/hub';
import { resolveAccountKey } from '../protocol/chaoxingProtocol';
import { cookieSerialize, request } from '../protocol/request';
import {
  atomicWriteFileSync,
  getDataDir,
  resolveRuntimeReadPath,
  resolveRuntimeWritePath,
} from '../utils/storagePath';

export type AcademicDdlKind = 'homework' | 'exam';

export interface AcademicDdlItem {
  id: string;
  accountKey?: string;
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

export interface AcademicPartitionCache {
  partitionKey: string;
  accountKey: string;
  classId: string;
  courseId: string;
  kind: AcademicDdlKind;
  items: AcademicDdlItem[];
  lastAttemptAt: number;
  lastSuccessAt: number;
  lastError: string | null;
  consecutiveFailures: number;
}

interface PersistedRadarState {
  lastScanAt: number;
  lastAttemptAt?: number;
  lastSuccessAt?: number;
  lastError?: string | null;
  consecutiveFailures?: number;
  nextRetryAt?: number;
  items: AcademicDdlItem[];
  partitions?: Record<string, AcademicPartitionCache>;
  alerts: Record<string, RadarAlertRecord>;
}

export interface AcademicListParseResult {
  ok: boolean;
  items: AcademicDdlItem[];
  reason?: string;
}

export interface HomeworkRadarAccountInput {
  accountKey: string;
  realname?: string;
  params: BasicCookie & { fid?: string };
  courses: CourseType[];
}

export interface HomeworkRadarOptions {
  filePath?: string;
  retryQueueFilePath?: string;
  intervalHours?: number;
  retryBaseMs?: number;
  enabled?: boolean;
  onNotify?: (item: AcademicDdlItem, tier: '24h' | '3h') => void;
}

const DEFAULT_RADAR_FILENAME = 'homework-radar.json';
const DEFAULT_RETRY_BASE_MS = 5 * 60 * 1000; // 5 分钟起退避
const MAX_RETRY_BACKOFF_MS = 60 * 60 * 1000; // 最高 60 分钟
// 已验证超星单课作业列表与移动端考试列表接口（按 courseId + classId + cpi 隔离查询）
const WORK_LIST_URL = 'https://mooc1-api.chaoxing.com/mooc-ans/work/task-list';
const EXAM_LIST_URL = 'https://mooc1-api.chaoxing.com/exam/phone/examcode';

function buildPartitionKey(
  accountKey: string,
  classId: string,
  courseId: string,
  kind: AcademicDdlKind
): string {
  return `${accountKey}::${classId}::${courseId}::${kind}`;
}

function detectLoginOrErrorPage(text: string): string | null {
  const lower = text.toLowerCase();
  if (lower.includes('passport2.chaoxing.com') || lower.includes('/fanyalogin')) {
    return '返回了超星登录跳转页（登录态可能已过期）';
  }
  if (/<form[^>]*>/i.test(text) && /(登录|账号|密码|login|password)/i.test(text)) {
    return '返回了登录表单页面（登录态可能已过期）';
  }
  if (/(请先登录|登录已过期|登录超时|重新登录|未登录|会话已失效)/.test(text)) {
    return '提示登录态已失效，请重新登录';
  }
  if (/(请求过于频繁|访问过于频繁|请求似乎有些频繁|操作过于频繁|系统繁忙|服务不可用)/.test(text)) {
    return '超星返回限流或系统繁忙页面';
  }
  if (/(403\s*forbidden|502\s*bad\s*gateway|500\s*internal\s*server\s*error|503\s*service\s*unavailable)/i.test(text)) {
    return '返回了 HTTP 错误页面';
  }
  return null;
}

function hasExplicitEmptyMarker(text: string): boolean {
  return /(暂无作业|暂无考试|暂无待办|暂无任务|没有作业|没有考试|暂无数据|当前无作业|当前无考试|空列表|暂无记录)/.test(text);
}

function hasRecognizedListContainer(text: string): boolean {
  return (
    /<li\b/i.test(text) ||
    /(?:class|id)\s*=\s*["'][^"']*(?:work[-_]?list|exam[-_]?list|task[-_]?list|ddl[-_]?list|ullist|bottomlist|contentlist)[^"']*["']/i.test(text)
  );
}

function isValidCalendarDateTime(
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  s: number
): boolean {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  if (h < 0 || h > 23 || mi < 0 || mi > 59 || s < 0 || s > 59) return false;
  const probe = new Date(Date.UTC(y, mo - 1, d));
  return (
    probe.getUTCFullYear() === y &&
    probe.getUTCMonth() === mo - 1 &&
    probe.getUTCDate() === d
  );
}

const STRICT_RELATIVE_TIME_RE =
  /剩余\s*(?:(\d+)\s*天)?\s*(?:(\d+)\s*(?:小时|时))?\s*(?:(\d+)\s*(?:分钟|分))?/g;

function matchStrictRelativeRemaining(text: string): { raw: string; days: number; hours: number; mins: number } | null {
  const re = new RegExp(STRICT_RELATIVE_TIME_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text || '')) !== null) {
    if (m[1] || m[2] || m[3]) {
      return {
        raw: m[0],
        days: Number(m[1] || 0),
        hours: Number(m[2] || 0),
        mins: Number(m[3] || 0),
      };
    }
    if (m[0].length === 0) {
      re.lastIndex += 1;
    }
  }
  return null;
}

function findBalancedElementByTagList(
  block: string,
  tagPattern: string,
  rejectContainerDiv: boolean
): { fullHtml: string; innerHtml: string; startIndex: number; endIndex: number } | null {
  const openTagRe = new RegExp(
    `<(${tagPattern})\\b[^>]*\\bclass\\s*=\\s*(?:"[^"]*(?:tit|title|name|overHidden)[^"]*"|'[^']*(?:tit|title|name|overHidden)[^']*')[^>]*>`,
    'gi'
  );
  let openMatch: RegExpExecArray | null;
  while ((openMatch = openTagRe.exec(block)) !== null) {
    const tagName = openMatch[1].toLowerCase();
    const contentStart = openMatch.index + openMatch[0].length;
    const nestedTagRe = new RegExp(`<(\\/?)${tagName}\\b[^>]*>`, 'gi');
    nestedTagRe.lastIndex = contentStart;

    let depth = 1;
    let tagMatch: RegExpExecArray | null;
    let endIndex = -1;
    let innerEnd = -1;
    while ((tagMatch = nestedTagRe.exec(block)) !== null) {
      const isClosing = tagMatch[1] === '/';
      const isSelfClosing = !isClosing && /\/\s*>$/.test(tagMatch[0]);
      if (isSelfClosing) continue;
      depth += isClosing ? -1 : 1;
      if (depth === 0) {
        innerEnd = tagMatch.index;
        endIndex = tagMatch.index + tagMatch[0].length;
        break;
      }
    }
    if (endIndex < 0) continue;

    const innerHtml = block.slice(contentStart, innerEnd);
    if (rejectContainerDiv && tagName === 'div' && /<(?:div|p|h[1-6]|ul|li)\b/i.test(innerHtml)) {
      continue;
    }
    return {
      fullHtml: block.slice(openMatch.index, endIndex),
      innerHtml,
      startIndex: openMatch.index,
      endIndex,
    };
  }
  return null;
}

function extractHtmlTitleElement(
  block: string
): { fullHtml: string; innerHtml: string; startIndex: number; endIndex: number } | null {
  // 第一优先：语义化叶子标题标签（p / h1-h6 / span）
  const primary = findBalancedElementByTagList(block, 'p|h[1-6]|span', false);
  if (primary) return primary;
  // 回落：仅接受不含块级子元素的独立标题 div，绝不吞掉 .work-name-box 等外层布局容器
  return findBalancedElementByTagList(block, 'div', true);
}

export function parseFlexibleTimestampMs(raw: unknown, nowMs = Date.now()): number | null {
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
  const rel = matchStrictRelativeRemaining(text);
  if (rel) {
    return nowMs + ((rel.days * 24 + rel.hours) * 60 + rel.mins) * 60 * 1000;
  }

  // 1. 优先解析带显式时区后缀的日期时间（Z / +08:00 / +0800 / -05:00 等）
  const tzMatch =
    /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})[\sT]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,3}))?\s*(Z|z|([+-])(\d{2}):?(\d{2}))$/.exec(
      text
    );
  if (tzMatch) {
    const y = Number(tzMatch[1]);
    const mo = Number(tzMatch[2]);
    const d = Number(tzMatch[3]);
    const h = Number(tzMatch[4]);
    const mi = Number(tzMatch[5]);
    const s = Number(tzMatch[6] ?? 0);
    const ms = tzMatch[7] ? Number(tzMatch[7].padEnd(3, '0')) : 0;
    if (!isValidCalendarDateTime(y, mo, d, h, mi, s)) return null;

    let offsetMs = 0;
    if (tzMatch[8].toUpperCase() !== 'Z') {
      const sign = tzMatch[9] === '-' ? -1 : 1;
      const offH = Number(tzMatch[10]);
      const offM = Number(tzMatch[11]);
      if (offH > 14 || offM > 59) return null;
      offsetMs = sign * (offH * 60 + offM) * 60 * 1000;
    }
    return Date.UTC(y, mo - 1, d, h, mi, s, ms) - offsetMs;
  }

  // 2. 无时区后缀的 YYYY-MM-DD (HH:mm(:ss)(.sss))：按北京时间 UTC+8 解析
  const dtMatch =
    /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[\sT]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,3}))?)?$/.exec(
      text
    );
  if (dtMatch) {
    const y = Number(dtMatch[1]);
    const mo = Number(dtMatch[2]);
    const d = Number(dtMatch[3]);
    const h = Number(dtMatch[4] ?? 23);
    const mi = Number(dtMatch[5] ?? 59);
    const s = Number(dtMatch[6] ?? 0);
    const ms = dtMatch[7] ? Number(dtMatch[7].padEnd(3, '0')) : 0;
    if (!isValidCalendarDateTime(y, mo, d, h, mi, s)) return null;
    return Date.UTC(y, mo - 1, d, h - 8, mi, s, ms);
  }

  // 防止 YYYY-MM-DD... 类非法日期被 Date.parse 悄悄溢出到下月
  if (/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/.test(text)) {
    return null;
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
  nowMs: number,
  accountKey?: string
): AcademicDdlItem | null {
  if (!Number.isFinite(dueTimestampMs)) return null;
  const remainingHours = Number(((dueTimestampMs - nowMs) / 3600000).toFixed(2));
  // 忽略已经截止超过 2 小时或超过 60 天后的远期项
  if (remainingHours < -2 || remainingHours > 60 * 24) return null;

  const urgency: 'critical' | 'warning' | 'normal' =
    remainingHours <= 3 ? 'critical' : remainingHours <= 24 ? 'warning' : 'normal';
  const normalizedAccKey = accountKey ? String(accountKey).trim() : '';
  const classIdStr = String(course.classId);
  const courseIdStr = String(course.courseId);
  const scopedId = normalizedAccKey
    ? `${kind}:${normalizedAccKey}:${classIdStr}:${courseIdStr}:${id}`
    : `${kind}:${classIdStr}:${courseIdStr}:${id}`;

  return {
    id: scopedId,
    ...(normalizedAccKey ? { accountKey: normalizedAccKey } : {}),
    kind,
    courseId: courseIdStr,
    classId: classIdStr,
    courseName: course.courseName || `课程 ${courseIdStr}`,
    title: title.trim() || (kind === 'exam' ? '未命名考试' : '未命名作业'),
    dueAt: new Date(dueTimestampMs).toISOString(),
    dueTimestampMs,
    remainingHours,
    statusText: statusText || (kind === 'exam' ? '待参加' : '未提交'),
    urgency,
  };
}

function isPendingStatusText(statusRaw: unknown): boolean {
  const s = String(statusRaw || '').trim().toLowerCase();
  if (!s) return false;
  return (
    s.includes('未交') ||
    s.includes('未提交') ||
    s.includes('待完成') ||
    s.includes('待考试') ||
    s.includes('未开始') ||
    s.includes('待参加') ||
    s.includes('进行中') ||
    s.includes('待提交') ||
    s === 'pending' ||
    s === 'unsubmitted' ||
    s === 'todo'
  );
}

function extractHtmlItemStatus(
  liAttrs: string,
  nonTitleBlock: string,
  kind: AcademicDdlKind
): { statusText: string; explicit: boolean } | null {
  // 1. <li> 开标签上的结构化状态属性（优先级最高）
  const attrMatch = /\b(?:data-status|data-state|status)\s*=\s*["']([^"']+)["']/i.exec(liAttrs || '');
  if (attrMatch?.[1]) {
    const val = attrMatch[1].trim();
    if (isSubmittedOrFinishedStatus(val) || isPendingStatusText(val)) {
      return { statusText: val, explicit: true };
    }
  }

  // 2. 剔除标题后，优先查找带状态语义类名的叶子标签
  const statusClassTagRe =
    /<(?:span|p|em|i|div|b|strong)\b[^>]*\bclass\s*=\s*["'][^"']*(?:status|state|tag|badge|mark|fr|right)[^"']*["'][^>]*>([^<]+)<\/(?:span|p|em|i|div|b|strong)>/gi;
  let m: RegExpExecArray | null;
  while ((m = statusClassTagRe.exec(nonTitleBlock)) !== null) {
    const text = m[1].replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (isSubmittedOrFinishedStatus(text) || isPendingStatusText(text)) {
      return { statusText: text, explicit: true };
    }
  }

  // 3. 退一步扫描剔除标题后的无嵌套独立短标签（<= 20 字）
  const leafTagRe = /<(?:span|p|em|i|div|b|strong|a)\b[^>]*>([^<]+)<\/(?:span|p|em|i|div|b|strong|a)>/gi;
  while ((m = leafTagRe.exec(nonTitleBlock)) !== null) {
    const text = m[1].replace(/\s+/g, ' ').trim();
    if (!text || text.length > 20) continue;
    if (isSubmittedOrFinishedStatus(text) || isPendingStatusText(text)) {
      return { statusText: text, explicit: true };
    }
  }

  // 4. 仅当无任何显式状态标签，且非标题区域明确含有“剩余 X时间（至少命中天/时/分之一）”时视为待办
  const nonTitlePlain = nonTitleBlock.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  if (matchStrictRelativeRemaining(nonTitlePlain)) {
    return { statusText: kind === 'exam' ? '待考试' : '未提交', explicit: false };
  }

  return null;
}

function isRelativeRemainingText(raw: unknown): boolean {
  const s = String(raw || '').trim();
  return s.startsWith('剩余') && matchStrictRelativeRemaining(s) !== null;
}

function isValidExternalId(raw: string | undefined | null): string | null {
  const s = String(raw ?? '').trim();
  if (!s || s === '0' || s === '-1') return null;
  return s;
}

function firstValidMatch(text: string, regex: RegExp): string | null {
  const globalFlags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
  const re = new RegExp(regex.source, globalFlags);
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const valid = isValidExternalId(m[1]);
    if (valid) return valid;
  }
  return null;
}

function extractIdFromUrlOrAttrs(text: string, allowBareQuery = true): string | null {
  if (!text) return null;
  const fromQuery = firstValidMatch(text, /[?&;](?:workId|examId|taskId|workAnswerId|jobId|id)=([A-Za-z0-9_-]+)/i);
  if (fromQuery) return fromQuery;
  const fromDataAttr = firstValidMatch(text, /\bdata-(?:work|exam|task|job|answer)?-?id\s*=\s*["']([A-Za-z0-9_-]+)["']/i);
  if (fromDataAttr) return fromDataAttr;
  const fromJsCall = firstValidMatch(
    text,
    /\b(?:openWork|goWork|doWork|openExam|goExam|toWork|enterExam|viewWork|viewExam)\s*\(\s*['"]?([A-Za-z0-9_-]+)['"]?/i
  );
  if (fromJsCall) return fromJsCall;
  if (allowBareQuery) {
    const fromBare = firstValidMatch(text, /(?:^|[\s"'&?])(?:workId|examId|taskId|workAnswerId|jobId|id)=([A-Za-z0-9_-]+)/i);
    if (fromBare) return fromBare;
  }
  return null;
}

function extractStableExternalIdFromJson(row: Record<string, any>): string | null {
  const candidates = [row.workId, row.examId, row.taskId, row.workAnswerId, row.jobId, row.id];
  for (const cand of candidates) {
    if (cand !== undefined && cand !== null) {
      const valid = isValidExternalId(String(cand));
      if (valid) return valid;
    }
  }
  const linkCandidates = [row.url, row.link, row.href, row.targetUrl];
  for (const link of linkCandidates) {
    if (typeof link === 'string' && link.trim()) {
      const extracted = extractIdFromUrlOrAttrs(link.replace(/&amp;/gi, '&'), true);
      if (extracted) return extracted;
    }
  }
  return null;
}

function extractStableExternalIdFromHtml(liOpenTagAttrs: string, block: string): string | null {
  const normalizedAttrs = (liOpenTagAttrs || '').replace(/&amp;/gi, '&');
  const fromLi = extractIdFromUrlOrAttrs(normalizedAttrs, true);
  if (fromLi) return fromLi;

  // 仅从 HTML 开标签属性上下文中提取，避免将标题/正文里的普通文本 "id=123" 误当成外部标识
  const tagAttrRe = /<[a-zA-Z][^>]*>/g;
  const attrChunks: string[] = [];
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = tagAttrRe.exec(block || '')) !== null) {
    attrChunks.push(tagMatch[0]);
  }
  const joinedAttrs = attrChunks.join(' ').replace(/&amp;/gi, '&');
  return extractIdFromUrlOrAttrs(joinedAttrs, false);
}

function buildStableFallbackId(params: {
  kind: AcademicDdlKind;
  courseId: string;
  classId: string;
  title: string;
  dueMs: number;
  isAbsoluteDue: boolean;
  publishHint?: string;
  baseKeyCounts: Map<string, number>;
}): string {
  const normalizedTitle = params.title.replace(/\s+/g, ' ').trim();
  const dueToken = params.isAbsoluteDue ? `abs:${Math.floor(params.dueMs / 60000)}` : 'rel';
  const pubToken = params.publishHint ? `pub:${params.publishHint.trim()}` : '';
  const baseMaterial = `${params.kind}|${params.classId}|${params.courseId}|${normalizedTitle}|${dueToken}|${pubToken}`;
  const hash = crypto.createHash('sha1').update(baseMaterial).digest('hex').slice(0, 12);
  const baseId = `h_${hash}`;
  const prevCount = params.baseKeyCounts.get(baseId) || 0;
  const nextCount = prevCount + 1;
  params.baseKeyCounts.set(baseId, nextCount);
  return nextCount === 1 ? baseId : `${baseId}#dup${nextCount}`;
}

export function parseAcademicListResponse(
  statusCode: number,
  rawBody: string,
  kind: AcademicDdlKind,
  course: CourseType,
  nowMs = Date.now(),
  accountKey?: string
): AcademicListParseResult {
  if (!Number.isFinite(statusCode) || statusCode < 200 || statusCode >= 300) {
    return {
      ok: false,
      items: [],
      reason: `HTTP 状态异常 (${statusCode || '无响应'})`,
    };
  }
  const text = String(rawBody || '').trim();
  if (!text) {
    return {
      ok: false,
      items: [],
      reason: '响应内容为空',
    };
  }

  const results: AcademicDdlItem[] = [];
  const seen = new Set<string>();

  // 1. 优先尝试 JSON 解析（兼容 mooc1-api JSON 列表）
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (!Array.isArray(parsed) && parsed && typeof parsed === 'object') {
        const msg = String(parsed.msg ?? parsed.message ?? parsed.error ?? '').trim();
        if (
          parsed.result === 0 ||
          parsed.status === false ||
          parsed.code === 401 ||
          parsed.code === 403 ||
          parsed.code === 500 ||
          (typeof parsed.error === 'string' && parsed.error.length > 0)
        ) {
          return {
            ok: false,
            items: [],
            reason: msg || `接口返回异常状态 (result=${parsed.result ?? ''}, code=${parsed.code ?? ''})`,
          };
        }
        if (msg && /(请先登录|登录已过期|重新登录|未登录|频繁)/.test(msg)) {
          return { ok: false, items: [], reason: msg };
        }
      }

      const list: any[] | null = Array.isArray(parsed)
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
                  : null;

      if (!list) {
        return {
          ok: false,
          items: [],
          reason: 'JSON 响应缺少可识别的作业/考试列表数组字段',
        };
      }

      const baseKeyCounts = new Map<string, number>();
      for (let i = 0; i < list.length; i++) {
        const row = list[i];
        if (!row || typeof row !== 'object') continue;
        const statusText = String(row.statusName ?? row.statusText ?? row.stateName ?? row.status ?? '');
        if (isSubmittedOrFinishedStatus(statusText)) continue;
        if (row.submitted === true || row.isFinished === true) continue;

        const rawTime = row.endTime ?? row.deadline ?? row.dueTime ?? row.expireTime ?? row.remainingTimeText;
        const dueMs = parseFlexibleTimestampMs(rawTime, nowMs);
        if (!dueMs) continue;
        const title = String(row.title ?? row.name ?? row.workName ?? row.examName ?? '');
        const externalId = extractStableExternalIdFromJson(row);
        const publishHint = String(row.startTime ?? row.publishTime ?? row.createTime ?? '').trim();
        const id =
          externalId ||
          buildStableFallbackId({
            kind,
            courseId: String(course.courseId),
            classId: String(course.classId),
            title,
            dueMs,
            isAbsoluteDue: !isRelativeRemainingText(rawTime),
            publishHint,
            baseKeyCounts,
          });
        const item = buildDdlItem(kind, course, id, title, dueMs, statusText, nowMs, accountKey);
        if (item && !seen.has(item.id)) {
          seen.add(item.id);
          results.push(item);
        }
      }
      return { ok: true, items: results };
    } catch {
      return { ok: false, items: [], reason: 'JSON 响应格式损坏无法解析' };
    }
  }

  // 2. HTML 列表响应：先排除登录页/错误页/限流页，再确认是否含列表容器或明确空态
  const badPageReason = detectLoginOrErrorPage(text);
  if (badPageReason) {
    return { ok: false, items: [], reason: badPageReason };
  }

  const hasContainer = hasRecognizedListContainer(text);
  const hasEmpty = hasExplicitEmptyMarker(text);
  if (!hasContainer && !hasEmpty) {
    return {
      ok: false,
      items: [],
      reason: '无法识别为有效的作业/考试列表页面（已保留旧缓存）',
    };
  }

  const baseKeyCounts = new Map<string, number>();
  const liRegex = /<li([^>]*)>([\s\S]*?)<\/li>/gi;
  let match: RegExpExecArray | null;
  while ((match = liRegex.exec(text)) !== null) {
    const liAttrs = match[1] || '';
    const block = match[2];
    if (!block) continue;
    const plain = block.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (!plain) continue;

    const titleEl = extractHtmlTitleElement(block);
    const title = (titleEl ? titleEl.innerHtml.replace(/<[^>]+>/g, '') : plain.slice(0, 40)).replace(/\s+/g, ' ').trim();
    const nonTitleBlock = titleEl
      ? `${block.slice(0, titleEl.startIndex)} ${block.slice(titleEl.endIndex)}`
      : block;
    const nonTitlePlain = nonTitleBlock.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

    // 仅依据结构化状态属性或剔除标题后的独立状态标签判定，绝不用整块纯文本子串误伤标题
    const statusInfo = extractHtmlItemStatus(liAttrs, nonTitleBlock, kind);
    if (!statusInfo) continue;
    if (isSubmittedOrFinishedStatus(statusInfo.statusText)) continue;

    const dueSource = nonTitlePlain || plain;
    const absDueMatch =
      /(20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}(?:[\sT]+\d{1,2}:\d{2}(?::\d{2})?(?:\.\d{1,3})?(?:\s*(?:Z|z|[+-]\d{2}:?\d{2}))?)?)/.exec(dueSource);
    const relDueMatch = absDueMatch ? null : matchStrictRelativeRemaining(dueSource);
    const dueRawText = absDueMatch ? absDueMatch[1] : relDueMatch ? relDueMatch.raw : '';
    if (!dueRawText) continue;
    const dueMs = parseFlexibleTimestampMs(dueRawText, nowMs);
    if (!dueMs) continue;

    const externalId = extractStableExternalIdFromHtml(liAttrs, block);
    const id =
      externalId ||
      buildStableFallbackId({
        kind,
        courseId: String(course.courseId),
        classId: String(course.classId),
        title,
        dueMs,
        isAbsoluteDue: !isRelativeRemainingText(dueRawText),
        baseKeyCounts,
      });
    const item = buildDdlItem(kind, course, id, title, dueMs, statusInfo.statusText, nowMs, accountKey);
    if (item && !seen.has(item.id)) {
      seen.add(item.id);
      results.push(item);
    }
  }

  return { ok: true, items: results };
}

export function parseAcademicListPayload(
  rawBody: string,
  kind: AcademicDdlKind,
  course: CourseType,
  nowMs = Date.now(),
  accountKey?: string
): AcademicDdlItem[] {
  const res = parseAcademicListResponse(200, rawBody, kind, course, nowMs, accountKey);
  return res.ok ? res.items : [];
}

export class HomeworkRadar {
  private readonly customFilePath?: string;
  private intervalMs: number;
  private readonly retryBaseMs: number;
  private enabled: boolean;
  private readonly onNotify?: (item: AcademicDdlItem, tier: '24h' | '3h') => void;
  private readonly retryQueue: NotificationRetryQueue;
  private state: PersistedRadarState;
  private scanning = false;

  constructor(options: HomeworkRadarOptions = {}) {
    this.customFilePath = options.filePath;
    this.intervalMs = Math.max(1, options.intervalHours ?? 6) * 3600 * 1000;
    this.retryBaseMs = Math.max(1000, options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS);
    this.enabled = options.enabled ?? true;
    this.onNotify = options.onNotify;
    this.retryQueue = new NotificationRetryQueue({
      filePath:
        options.retryQueueFilePath ||
        (options.filePath
          ? `${options.filePath}.notify-queue.json`
          : path.join(getDataDir(), 'homework-radar-notify-queue.json')),
    });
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
        return {
          lastScanAt: 0,
          lastAttemptAt: 0,
          lastSuccessAt: 0,
          lastError: null,
          consecutiveFailures: 0,
          nextRetryAt: 0,
          items: [],
          partitions: {},
          alerts: {},
        };
      }
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      const partitions: Record<string, AcademicPartitionCache> =
        parsed?.partitions && typeof parsed.partitions === 'object' ? parsed.partitions : {};
      return {
        lastScanAt: Number(parsed?.lastScanAt) || 0,
        lastAttemptAt: Number(parsed?.lastAttemptAt) || Number(parsed?.lastScanAt) || 0,
        lastSuccessAt: Number(parsed?.lastSuccessAt) || Number(parsed?.lastScanAt) || 0,
        lastError: typeof parsed?.lastError === 'string' ? parsed.lastError : null,
        consecutiveFailures: Number(parsed?.consecutiveFailures) || 0,
        nextRetryAt: Number(parsed?.nextRetryAt) || 0,
        items: Array.isArray(parsed?.items) ? parsed.items : [],
        partitions,
        alerts: parsed?.alerts && typeof parsed.alerts === 'object' ? parsed.alerts : {},
      };
    } catch {
      return {
        lastScanAt: 0,
        lastAttemptAt: 0,
        lastSuccessAt: 0,
        lastError: null,
        consecutiveFailures: 0,
        nextRetryAt: 0,
        items: [],
        partitions: {},
        alerts: {},
      };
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
    const failures = this.state.consecutiveFailures || 0;
    const nextRetryAt = this.state.nextRetryAt || 0;
    if (failures > 0 && nextRetryAt > 0) {
      return nowMs >= nextRetryAt;
    }
    return nowMs - this.state.lastScanAt >= this.intervalMs;
  }

  public getSnapshot(nowMs = Date.now()): {
    enabled: boolean;
    lastScanAt: string | null;
    lastAttemptAt: string | null;
    lastSuccessAt: string | null;
    lastError: string | null;
    consecutiveFailures: number;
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

    const lastSuccessMs = this.state.lastSuccessAt || 0;
    const lastAttemptMs = this.state.lastAttemptAt || this.state.lastScanAt || 0;
    return {
      enabled: this.enabled,
      lastScanAt: this.state.lastScanAt > 0 ? new Date(this.state.lastScanAt).toISOString() : null,
      lastAttemptAt: lastAttemptMs > 0 ? new Date(lastAttemptMs).toISOString() : null,
      lastSuccessAt: lastSuccessMs > 0 ? new Date(lastSuccessMs).toISOString() : null,
      lastError: this.state.lastError || null,
      consecutiveFailures: this.state.consecutiveFailures || 0,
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

  public getRetryQueue(): NotificationRetryQueue {
    return this.retryQueue;
  }

  public async flushPendingNotifications(
    notifierHub: NotifierHub,
    nowMs = Date.now()
  ): Promise<{ attempted: number; accepted: number; abandoned: number }> {
    const res = await this.retryQueue.flushDue(notifierHub, nowMs, (dedupeKey) => {
      const idx = dedupeKey.lastIndexOf(':');
      if (idx <= 0) return;
      const itemId = dedupeKey.slice(0, idx);
      const tier = dedupeKey.slice(idx + 1);
      const rec = this.state.alerts[itemId] || {};
      if (tier === '3h') {
        rec.warn3hSentAt = nowMs;
        rec.warn24hSentAt = rec.warn24hSentAt || nowMs;
      } else if (tier === '24h') {
        rec.warn24hSentAt = nowMs;
      }
      this.state.alerts[itemId] = rec;
    });
    if (res.accepted > 0) {
      this.saveState();
    }
    return res;
  }

  public async scan(
    accounts: HomeworkRadarAccountInput[],
    options: { notifierHub?: NotifierHub; force?: boolean; nowMs?: number } = {}
  ): Promise<{
    ok: boolean;
    partialFailure?: boolean;
    scannedCourses: number;
    succeededPartitions: number;
    failedPartitions: number;
    items: AcademicDdlItem[];
    alertedCount: number;
    errorSummary?: string;
  }> {
    const nowMs = options.nowMs ?? Date.now();
    if (this.scanning) {
      return {
        ok: true,
        scannedCourses: 0,
        succeededPartitions: 0,
        failedPartitions: 0,
        items: this.getSnapshot(nowMs).items,
        alertedCount: 0,
      };
    }
    if (!options.force && !this.isDueForScheduledScan(nowMs)) {
      return {
        ok: true,
        scannedCourses: 0,
        succeededPartitions: 0,
        failedPartitions: 0,
        items: this.getSnapshot(nowMs).items,
        alertedCount: 0,
      };
    }

    this.scanning = true;
    try {
      if (!this.state.partitions) {
        this.state.partitions = {};
      }
      const partitions = this.state.partitions;
      let scannedCourses = 0;
      let succeededPartitions = 0;
      let failedPartitions = 0;
      let firstError = '';

      for (const acc of accounts) {
        const cookieHeader = cookieSerialize(acc.params);
        const userKey = resolveAccountKey(acc.params, acc.accountKey);
        const accPartitionId = String(acc.accountKey || userKey);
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
            const pKey = buildPartitionKey(accPartitionId, String(course.classId), String(course.courseId), kind);
            const prevPartition = partitions[pKey];
            const fallbackLegacyItems = prevPartition
              ? prevPartition.items
              : this.state.items.filter(
                (it) =>
                  String(it.courseId) === String(course.courseId) &&
                  String(it.classId) === String(course.classId) &&
                  it.kind === kind &&
                  (!it.accountKey || it.accountKey === accPartitionId)
              );
            try {
              const res = await request(url, {
                method: 'GET',
                headers: { Cookie: cookieHeader },
                userKey,
                disableSignRoute: true,
              });
              const statusCode = typeof res?.statusCode === 'number' ? res.statusCode : 200;
              const parsedRes = parseAcademicListResponse(
                statusCode,
                String(res?.data || ''),
                kind,
                course,
                nowMs,
                accPartitionId
              );
              if (parsedRes.ok) {
                succeededPartitions += 1;
                partitions[pKey] = {
                  partitionKey: pKey,
                  accountKey: accPartitionId,
                  classId: String(course.classId),
                  courseId: String(course.courseId),
                  kind,
                  items: parsedRes.items,
                  lastAttemptAt: nowMs,
                  lastSuccessAt: nowMs,
                  lastError: null,
                  consecutiveFailures: 0,
                };
              } else {
                failedPartitions += 1;
                const reason = parsedRes.reason || '响应无法识别';
                if (!firstError) firstError = reason;
                partitions[pKey] = {
                  partitionKey: pKey,
                  accountKey: accPartitionId,
                  classId: String(course.classId),
                  courseId: String(course.courseId),
                  kind,
                  items: fallbackLegacyItems,
                  lastAttemptAt: nowMs,
                  lastSuccessAt: prevPartition ? prevPartition.lastSuccessAt : 0,
                  lastError: reason,
                  consecutiveFailures: (prevPartition?.consecutiveFailures || 0) + 1,
                };
              }
            } catch (err: any) {
              failedPartitions += 1;
              const reason = err?.message ? `网络异常: ${err.message}` : '网络请求异常';
              if (!firstError) firstError = reason;
              partitions[pKey] = {
                partitionKey: pKey,
                accountKey: accPartitionId,
                classId: String(course.classId),
                courseId: String(course.courseId),
                kind,
                items: fallbackLegacyItems,
                lastAttemptAt: nowMs,
                lastSuccessAt: prevPartition ? prevPartition.lastSuccessAt : 0,
                lastError: reason,
                consecutiveFailures: (prevPartition?.consecutiveFailures || 0) + 1,
              };
            }
          }
        }
      }

      const totalPartitions = succeededPartitions + failedPartitions;
      const allFailed = totalPartitions > 0 && succeededPartitions === 0;
      const partialFailure = succeededPartitions > 0 && failedPartitions > 0;

      // 仅当至少有一个分区成功时重算汇总列表（失败分区与未扫描到的旧版未分区条目均保留）；全失败或无待扫课程时保留现有缓存！
      let items: AcademicDdlItem[];
      if (totalPartitions === 0) {
        items = [...this.state.items];
      } else {
        const merged = new Map<string, AcademicDdlItem>();
        for (const p of Object.values(partitions)) {
          for (const item of p.items || []) {
            merged.set(item.id, item);
          }
        }
        // 兼容旧版未分区的缓存条目：只要对应课程+类型分区尚未确认成功，就绝不丢弃
        for (const oldItem of this.state.items) {
          const matchingSucceeded = Object.values(partitions).some(
            (p) =>
              p.consecutiveFailures === 0 &&
              p.lastSuccessAt >= nowMs &&
              p.courseId === String(oldItem.courseId) &&
              p.classId === String(oldItem.classId) &&
              p.kind === oldItem.kind &&
              (!oldItem.accountKey || p.accountKey === oldItem.accountKey)
          );
          if (!matchingSucceeded && !merged.has(oldItem.id)) {
            merged.set(oldItem.id, oldItem);
          }
        }
        if (allFailed && merged.size === 0 && this.state.items.length > 0) {
          items = [...this.state.items];
        } else {
          items = Array.from(merged.values()).sort((a, b) => a.dueTimestampMs - b.dueTimestampMs);
        }
      }

      this.state.lastAttemptAt = nowMs;
      this.state.items = items;

      if (allFailed) {
        const nextFailCount = (this.state.consecutiveFailures || 0) + 1;
        const backoff = Math.min(MAX_RETRY_BACKOFF_MS, this.retryBaseMs * Math.pow(3, nextFailCount - 1));
        this.state.consecutiveFailures = nextFailCount;
        this.state.lastError = firstError || '所有课程同步均失败';
        this.state.nextRetryAt = nowMs + backoff;
      } else if (succeededPartitions > 0) {
        this.state.lastScanAt = nowMs;
        this.state.lastSuccessAt = nowMs;
        this.state.consecutiveFailures = partialFailure ? 1 : 0;
        this.state.lastError = partialFailure ? `部分课程同步失败（已保留旧缓存）：${firstError}` : null;
        this.state.nextRetryAt = partialFailure ? nowMs + this.retryBaseMs : 0;
      } else if (totalPartitions === 0) {
        this.state.lastScanAt = nowMs;
      }

      // 先尝试补发此前因网络故障未受理的 DDL 提醒
      let alertedCount = 0;
      if (options.notifierHub) {
        const flushed = await this.flushPendingNotifications(options.notifierHub, nowMs);
        alertedCount += flushed.accepted;
      }

      // 分级防刷屏提醒：<3h 紧急强提醒，<24h 预警提醒
      // 核心原则：传入 notifierHub 时必须等待并确认至少一条渠道受理才写冷却，否则绝不进冷却！
      for (const item of items) {
        if (item.remainingHours < 0) continue;
        const rec = this.state.alerts[item.id] || {};
        let tierToSend: '24h' | '3h' | null = null;
        if (item.remainingHours <= 3 && !rec.warn3hSentAt) {
          tierToSend = '3h';
        } else if (item.remainingHours <= 24 && !rec.warn24hSentAt) {
          tierToSend = '24h';
        }
        if (!tierToSend) continue;

        if (!options.notifierHub) {
          // 未传 notifierHub（仅使用 onNotify 回调的旧单元测试模式）：保持原有回调与去重行为
          if (tierToSend === '3h') {
            rec.warn3hSentAt = nowMs;
            rec.warn24hSentAt = rec.warn24hSentAt || nowMs;
          } else {
            rec.warn24hSentAt = nowMs;
          }
          this.state.alerts[item.id] = rec;
          alertedCount += 1;
          this.onNotify?.(item, tierToSend);
          continue;
        }

        const kindText = item.kind === 'exam' ? '考试' : '作业';
        const remainText =
          item.remainingHours < 1
            ? `${Math.max(1, Math.round(item.remainingHours * 60))} 分钟`
            : `${item.remainingHours.toFixed(1)} 小时`;
        const title =
          tierToSend === '3h'
            ? `【紧急DDL不足3h】${item.courseName} ${kindText}`
            : `【DDL不足24h】${item.courseName} ${kindText}`;
        const event = {
          title,
          body: `${item.title} 距离截止仅剩约 ${remainText}，请尽快前往学习通提交。`,
          level: (tierToSend === '3h' ? 'critical' : 'warn') as 'critical' | 'warn',
          group: 'chaoxing-ddl',
        };
        const results = await options.notifierHub.notify(event);
        const outcome = NotifierHub.summarizeDelivery(results);

        if (outcome.status === 'accepted') {
          if (tierToSend === '3h') {
            rec.warn3hSentAt = nowMs;
            rec.warn24hSentAt = rec.warn24hSentAt || nowMs;
          } else {
            rec.warn24hSentAt = nowMs;
          }
          this.state.alerts[item.id] = rec;
          this.retryQueue.remove(`${item.id}:${tierToSend}`);
          alertedCount += 1;
          this.onNotify?.(item, tierToSend);
        } else if (outcome.status === 'failed') {
          // 全部渠道失败：绝不写冷却，入持久化补发队列按退避重发
          this.retryQueue.enqueue(`${item.id}:${tierToSend}`, event, outcome.summaryText, nowMs);
        }
        // unconfigured：绝不写冷却，待用户配置好渠道后自动触发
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
      return {
        ok: !allFailed,
        ...(partialFailure ? { partialFailure: true } : {}),
        scannedCourses,
        succeededPartitions,
        failedPartitions,
        items,
        alertedCount,
        ...(allFailed || partialFailure ? { errorSummary: this.state.lastError || undefined } : {}),
      };
    } finally {
      this.scanning = false;
    }
  }
}
