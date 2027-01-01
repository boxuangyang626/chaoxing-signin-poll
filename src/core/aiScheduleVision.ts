import { DashboardScheduleWindow } from '../dashboard/server';
import { normalizeWeeksField, parseTimeStringToMinute } from '../protocol/actions/schedule';
import { callUnifiedAi, UnifiedAiFetchImpl, UnifiedAiFetchResponse } from './aiProvider';

export const DEFAULT_GEMINI_VISION_MODEL = 'gemini-2.5-flash';

export type GeminiVisionFetchResponse = UnifiedAiFetchResponse;
export type GeminiVisionFetchImpl = UnifiedAiFetchImpl;

export interface AvailableCourseMatchCandidate {
  courseId: string;
  courseName?: string;
}

export interface ImageScheduleParseRequest {
  imageBase64: string;
  mimeType?: string;
  apiKey?: string;
  model?: string;
  aiConfig?: AiConfig;
  termStartDate?: string;
  availableCourses?: AvailableCourseMatchCandidate[];
  timeoutMs?: number;
  fetchImpl?: GeminiVisionFetchImpl;
}

export interface ImageScheduleParseResult {
  ok: boolean;
  message: string;
  windows: DashboardScheduleWindow[];
  inferredTermStartDate?: string;
  matchedCourseCount: number;
  warnings: string[];
}

export interface ImageDataUrlParts {
  mimeType: string;
  base64: string;
}

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
]);

export function parseImageBase64Payload(
  rawInput: string,
  explicitMimeType?: string
): ImageDataUrlParts | null {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) return null;

  let mimeType = String(explicitMimeType || '').trim().toLowerCase();
  let base64 = trimmed;

  const dataUrlMatch = /^data:([a-zA-Z0-9/+.-]+);base64,([\s\S]+)$/.exec(trimmed);
  if (dataUrlMatch) {
    mimeType = dataUrlMatch[1].toLowerCase();
    base64 = dataUrlMatch[2];
  }

  base64 = base64.replace(/\s+/g, '');
  if (!base64 || base64.length < 32 || !/^[A-Za-z0-9+/=_-]+$/.test(base64)) {
    return null;
  }

  if (!mimeType) {
    if (base64.startsWith('iVBORw0KGgo')) {
      mimeType = 'image/png';
    } else if (base64.startsWith('/9j/')) {
      mimeType = 'image/jpeg';
    } else if (base64.startsWith('UklGR')) {
      mimeType = 'image/webp';
    } else if (base64.startsWith('R0lGOD')) {
      mimeType = 'image/gif';
    } else {
      mimeType = 'image/jpeg';
    }
  }

  if (mimeType === 'image/jpg') {
    mimeType = 'image/jpeg';
  }
  if (!ALLOWED_IMAGE_MIME_TYPES.has(mimeType)) {
    return null;
  }

  return { mimeType, base64 };
}

export function extractJsonObjectFromText(rawText: string): Record<string, any> | null {
  const text = String(rawText || '').trim();
  if (!text) return null;

  const tryParse = (candidate: string): Record<string, any> | null => {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, any>;
      }
      if (Array.isArray(parsed)) {
        return { windows: parsed };
      }
      return null;
    } catch {
      return null;
    }
  };

  const direct = tryParse(text);
  if (direct) return direct;

  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced && fenced[1]) {
    const fromFence = tryParse(fenced[1].trim());
    if (fromFence) return fromFence;
  }

  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const sliced = tryParse(text.slice(firstBrace, lastBrace + 1));
    if (sliced) return sliced;
  }

  const firstBracket = text.indexOf('[');
  const lastBracket = text.lastIndexOf(']');
  if (firstBracket >= 0 && lastBracket > firstBracket) {
    const sliced = tryParse(text.slice(firstBracket, lastBracket + 1));
    if (sliced) return sliced;
  }

  return null;
}

function normalizeCourseNameForMatch(name: string): string {
  return String(name || '')
    .toLowerCase()
    .replace(/[（(][^）)]*(?:20\d{2}|学期|春|秋|上|下|班)[^）)]*[）)]/g, '')
    .replace(/[\s\-_()（）【】[\]·•:：,，.。/\\]/g, '')
    .trim();
}

export function fuzzyMatchCourseId(
  courseName: string,
  availableCourses: AvailableCourseMatchCandidate[]
): AvailableCourseMatchCandidate | null {
  const target = normalizeCourseNameForMatch(courseName);
  if (!target || !Array.isArray(availableCourses) || availableCourses.length === 0) {
    return null;
  }

  let best: AvailableCourseMatchCandidate | null = null;
  let bestScore = 0;

  for (const item of availableCourses) {
    const cid = String(item.courseId || '').trim();
    const cname = normalizeCourseNameForMatch(item.courseName || '');
    if (!cid || !cname) continue;
    if (cname === target) {
      return item;
    }
    if ((cname.includes(target) || target.includes(cname)) && Math.min(cname.length, target.length) >= 2) {
      const score = Math.min(cname.length, target.length) / Math.max(cname.length, target.length);
      if (score > bestScore && score >= 0.3) {
        bestScore = score;
        best = item;
      }
      continue;
    }
    let common = 0;
    const seen = new Set<string>();
    for (const ch of target) {
      if (!seen.has(ch) && cname.includes(ch)) {
        common += 1;
        seen.add(ch);
      }
    }
    const overlap = common / Math.max(target.length, cname.length);
    if (overlap > bestScore && overlap >= 0.55) {
      bestScore = overlap;
      best = item;
    }
  }

  return best;
}

function normalizeHHMM(raw: unknown): string | null {
  const str = String(raw || '').trim().replace('：', ':');
  const m = /^(\d{1,2}):(\d{2})/.exec(str);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) {
    return null;
  }
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

function normalizeDaysArray(raw: unknown): number[] {
  const list = Array.isArray(raw) ? raw : raw !== undefined && raw !== null ? [raw] : [];
  const days = new Set<number>();
  const cnMap: Record<string, number> = {
    一: 1,
    二: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    日: 7,
    天: 7,
    mon: 1,
    tue: 2,
    wed: 3,
    thu: 4,
    fri: 5,
    sat: 6,
    sun: 7,
  };
  for (const item of list) {
    if (typeof item === 'number' && Number.isInteger(item) && item >= 1 && item <= 7) {
      days.add(item);
      continue;
    }
    const s = String(item || '').trim().toLowerCase();
    const num = Number(s);
    if (Number.isInteger(num) && num >= 1 && num <= 7) {
      days.add(num);
      continue;
    }
    for (const [k, v] of Object.entries(cnMap)) {
      if (s.includes(k)) {
        days.add(v);
      }
    }
  }
  return Array.from(days).sort((a, b) => a - b);
}

export async function parseScheduleFromImageWithAi(
  req: ImageScheduleParseRequest
): Promise<ImageScheduleParseResult> {
  const img = parseImageBase64Payload(req.imageBase64, req.mimeType);
  if (!img) {
    return {
      ok: false,
      message: '图片内容无效或格式不受支持（仅支持 PNG / JPG / WebP）',
      windows: [],
      matchedCourseCount: 0,
      warnings: [],
    };
  }

  const effectiveAiConfig: AiConfig = req.aiConfig
    ? req.aiConfig
    : {
      provider: 'gemini',
      apiKey: String(req.apiKey || '').trim(),
      geminiApiKey: String(req.apiKey || '').trim(),
      visionModel: String(req.model || DEFAULT_GEMINI_VISION_MODEL).trim() || DEFAULT_GEMINI_VISION_MODEL,
      geminiModel: String(req.model || DEFAULT_GEMINI_VISION_MODEL).trim() || DEFAULT_GEMINI_VISION_MODEL,
    };

  const courseListHint =
    Array.isArray(req.availableCourses) && req.availableCourses.length > 0
      ? `已知学生本学期超星课程名列表（尽量优先对齐这些名称）：${req.availableCourses
        .map((c) => c.courseName || c.courseId)
        .filter(Boolean)
        .slice(0, 40)
        .join('、')}`
      : '';

  const prompt = [
    '你是一个精准的中国高校课表识别器。请从这张课表截图中提取所有课程的上课时间窗，并严格输出纯 JSON 对象（不要输出任何额外解释）。',
    '输出 JSON 格式必须为：',
    '{"termStartDate":"YYYY-MM-DD或空字符串","windows":[{"courseName":"课程名称","days":[1],"start":"08:00","end":"09:40","weeks":"1-16或1-16单或2-16双或空字符串"}]}',
    '规则：',
    '1. days 为星期数组，周一=1，周二=2，...，周日=7。',
    '2. start/end 必须为 24 小时制 HH:MM；若图中只写了节次（如1-2节、3-4节）没有具体时刻，按常见高校作息推算（1-2节 08:00-09:40，3-4节 10:00-11:40，5-6节 14:00-15:40，7-8节 16:00-17:40，9-10节 19:00-20:40）。',
    '3. weeks 保留单双周或分段周次，例如 "1-16"、"1-16单"、"2-16双"、"1,3,5-8"；如果每周都上可留空字符串。',
    '4. 如果图中能推算出开学第一周的周一日期，填入 termStartDate（YYYY-MM-DD），否则留空字符串。',
    courseListHint,
  ]
    .filter(Boolean)
    .join('\n');

  const aiResp = await callUnifiedAi({
    aiConfig: effectiveAiConfig,
    userPrompt: prompt,
    image: { mimeType: img.mimeType, base64: img.base64 },
    temperature: 0.1,
    expectJson: true,
    timeoutMs: req.timeoutMs || 35000,
    fetchImpl: req.fetchImpl,
  });

  if (!aiResp.ok) {
    return {
      ok: false,
      message: aiResp.errorMessage || 'AI 视觉识图失败，请检查配置与网络连接',
      windows: [],
      matchedCourseCount: 0,
      warnings: [],
    };
  }

  const extracted = extractJsonObjectFromText(aiResp.text);
  if (!extracted || !Array.isArray(extracted.windows)) {
    return {
      ok: false,
      message: 'AI 未能从截图中提取出有效课表 JSON，请裁剪只保留课表网格后重试',
      windows: [],
      matchedCourseCount: 0,
      warnings: [],
    };
  }

  const warnings: string[] = [];
  const availableCourses = req.availableCourses || [];
  const mergedMap = new Map<string, DashboardScheduleWindow>();
  let matchedCourseCount = 0;

  for (const item of extracted.windows) {
    if (!item || typeof item !== 'object') continue;
    const days = normalizeDaysArray((item as any).days ?? (item as any).weekday);
    const start = normalizeHHMM((item as any).start);
    const end = normalizeHHMM((item as any).end);
    if (days.length === 0 || !start || !end) {
      warnings.push(`跳过格式不完整条目：${String((item as any).courseName || '未命名课程')}`);
      continue;
    }
    const startMin = parseTimeStringToMinute(start);
    const endMin = parseTimeStringToMinute(end);
    if (startMin === null || endMin === null || endMin <= startMin) {
      warnings.push(`跳过时间区间无效条目：${String((item as any).courseName || '未命名课程')} (${start}-${end})`);
      continue;
    }

    const rawName = String((item as any).courseName || '').trim() || '识别课程';
    const matched = fuzzyMatchCourseId(rawName, availableCourses);
    const normalizedWeeks = normalizeWeeksField((item as any).weeks);
    const weeksKey = Array.isArray(normalizedWeeks)
      ? normalizedWeeks.join(',')
      : String(normalizedWeeks || '');
    const dedupeKey = `${matched?.courseId || rawName}|${start}|${end}|${weeksKey}`;

    const existing = mergedMap.get(dedupeKey);
    if (existing) {
      for (const d of days) {
        if (!existing.days.includes(d)) existing.days.push(d);
      }
      existing.days.sort((a, b) => a - b);
    } else {
      if (matched) matchedCourseCount += 1;
      mergedMap.set(dedupeKey, {
        days,
        start,
        end,
        ...(matched ? { courseId: matched.courseId, courseName: matched.courseName || rawName } : { courseName: rawName }),
        ...(normalizedWeeks !== undefined ? { weeks: normalizedWeeks } : {}),
      });
    }
  }

  const windows = Array.from(mergedMap.values()).sort((a, b) => {
    const dayDiff = (a.days[0] || 0) - (b.days[0] || 0);
    if (dayDiff !== 0) return dayDiff;
    return a.start.localeCompare(b.start);
  });

  const rawTermStart = String(extracted.termStartDate || req.termStartDate || '').trim();
  const inferredTermStartDate = /^\d{4}-\d{2}-\d{2}$/.test(rawTermStart) ? rawTermStart : undefined;

  if (windows.length === 0) {
    return {
      ok: false,
      message: 'AI 识别完成，但未提取出合法的上课时间窗，请确认截图清晰包含星期与上课时间',
      windows: [],
      inferredTermStartDate,
      matchedCourseCount: 0,
      warnings,
    };
  }

  return {
    ok: true,
    message: `AI 已识别 ${windows.length} 条课表时间窗（自动绑定 ${matchedCourseCount} 门超星课程），请核对后点击「保存课表与联动」生效`,
    windows,
    inferredTermStartDate,
    matchedCourseCount,
    warnings,
  };
}

export async function parseScheduleFromImageWithGemini(
  req: ImageScheduleParseRequest
): Promise<ImageScheduleParseResult> {
  return parseScheduleFromImageWithAi(req);
}

export async function extractSignCodeFromImageWithAi(options: {
  imageBase64: string;
  mimeType?: string;
  apiKey?: string;
  model?: string;
  aiConfig?: AiConfig;
  fetchImpl?: GeminiVisionFetchImpl;
}): Promise<{ mode: 'password' | 'gesture'; code: string } | null> {
  const img = parseImageBase64Payload(options.imageBase64, options.mimeType);
  if (!img) return null;

  const effectiveAiConfig: AiConfig = options.aiConfig
    ? options.aiConfig
    : {
      provider: 'gemini',
      apiKey: String(options.apiKey || '').trim(),
      geminiApiKey: String(options.apiKey || '').trim(),
      visionModel: String(options.model || DEFAULT_GEMINI_VISION_MODEL).trim() || DEFAULT_GEMINI_VISION_MODEL,
      geminiModel: String(options.model || DEFAULT_GEMINI_VISION_MODEL).trim() || DEFAULT_GEMINI_VISION_MODEL,
    };

  const aiResp = await callUnifiedAi({
    aiConfig: effectiveAiConfig,
    userPrompt:
      '从这张课堂截图中提取超星签到码（4-8位数字/字母）或九宫格手势序号（1-9不重复数字）。仅返回 JSON：{"mode":"password或gesture或none","code":"提取出的码"}',
    image: { mimeType: img.mimeType, base64: img.base64 },
    temperature: 0,
    expectJson: true,
    timeoutMs: 18000,
    fetchImpl: options.fetchImpl,
  });

  if (!aiResp.ok) return null;
  const parsed = extractJsonObjectFromText(aiResp.text);
  const mode = String(parsed?.mode || '').trim().toLowerCase();
  const code = String(parsed?.code || '').trim();
  if ((mode === 'password' || mode === 'gesture') && code.length >= 2 && code.length <= 12) {
    return { mode, code };
  }
  return null;
}

export async function extractSignCodeFromImageWithGemini(options: {
  imageBase64: string;
  mimeType?: string;
  apiKey: string;
  model?: string;
  fetchImpl?: GeminiVisionFetchImpl;
}): Promise<{ mode: 'password' | 'gesture'; code: string } | null> {
  return extractSignCodeFromImageWithAi(options);
}
