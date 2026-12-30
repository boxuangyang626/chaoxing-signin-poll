export const KNOWN_PPT_INFO_KEYS: ReadonlySet<string> = new Set([
  'id',
  'activeId',
  'activeType',
  'otherId',
  'nameOne',
  'nameTwo',
  'nameFour',
  'status',
  'startTime',
  'starttime',
  'endTime',
  'endtime',
  'timeLong',
  'timelong',
  'courseId',
  'classId',
  'fid',
  'uid',
  'puid',
  'createrId',
  'createUid',
  'ifphoto',
  'ifrefreshewm',
  'ifopenAddress',
  'locationText',
  'locationRange',
  'locationLongitude',
  'locationLatitude',
  'signCode',
  'validate',
  'isface',
  'isFace',
  'ifFace',
  'needFace',
  'openCheckFaceFlag',
  'ifCFP',
  'allowReplace',
  'isSync',
  'isLook',
  'isLookResult',
  'manual',
  'source',
  'type',
  'title',
  'content',
  'picUrl',
  'objectId',
  'enc',
  'code',
  'attendNum',
  'attendPer',
  'releaseNum',
  'numberCount',
  'groupId',
  'appType',
  'createtime',
  'createTime',
  'updatetime',
  'updateTime',
  'isLate',
  'lateTime',
  'signInType',
  'isOpen',
  'isOpenRange',
  'address',
  'latitude',
  'longitude',
  'courseName',
  'className',
  'teacherName',
  'pptId',
  'ext',
  'version',
  'signMode',
]);

export const KNOWN_SIGN_RESPONSE_PATTERNS: readonly RegExp[] = [
  /^success$/i,
  /^success2$/i,
  /^fail$/i,
  /已签到/,
  /签到过了/,
  /签到成功/,
  /errorLocation/i,
  /locationAuthError/i,
  /LCR007/i,
  /validate/i,
  /同一设备不允许重复签到/,
  /checkface/i,
  /facefail/i,
  /CFR002/i,
  /fail-need-qrcode/i,
  /请重新扫描/,
  /签到已截止|已截止|已结束|下次早点哦|活动已过期/,
  /校验失败|未查询到活动数据/,
  /请求频繁|系统繁忙|服务器繁忙|请稍后/,
  /二维码已过期|二维码失效|手势错误|签到码错误/,
  /不在签到范围内|超出签到范围/,
  /请先登录|登录已失效/,
];

export type DriftAlertKind =
  | 'UNKNOWN_PPT_FIELD'
  | 'UNKNOWN_OTHER_ID'
  | 'UNKNOWN_SIGN_RESPONSE'
  | 'UNEXPECTED_REDIRECT'
  | 'UNEXPECTED_HTML_BODY';

export type DriftSeverity = 'info' | 'warn' | 'critical';

export interface DriftAlert {
  kind: DriftAlertKind;
  severity: DriftSeverity;
  fingerprint: string;
  summary: string;
  detectedAt: number;
  details: Record<string, string | number | boolean | string[]>;
}

export interface ProtocolDriftSentinelOptions {
  dedupeWindowMs?: number;
  maxAlerts?: number;
  knownPptInfoKeys?: Iterable<string>;
  knownSignResponsePatterns?: readonly RegExp[];
  now?: () => number;
  onAlert?: (alert: DriftAlert) => void;
}

export interface ProtocolDriftStats {
  totalEmitted: number;
  deduped: number;
  activeFingerprints: number;
  byKind: Record<DriftAlertKind, number>;
}

const DEFAULT_DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ALERTS = 200;

const SAFE_ERROR_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{1,23}$/;
const SENSITIVE_KEY_SUBSTRINGS = [
  'uid',
  'phone',
  'mobile',
  'cookie',
  'token',
  'enc',
  'secret',
  'pass',
  'auth',
  'vc3',
  'location',
  'latitude',
  'longitude',
  'address',
];

function isNonEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length > 0;
  return true;
}

function classifyValueType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function getSafeValueLength(value: unknown): number | undefined {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) return value.length;
  if (value && typeof value === 'object') return Object.keys(value as Record<string, unknown>).length;
  return undefined;
}

function isSensitiveCodeToken(candidate: string): boolean {
  const lower = candidate.toLowerCase();
  if (SENSITIVE_KEY_SUBSTRINGS.some((kw) => lower.includes(kw))) return true;
  if (/\d{7,}/.test(candidate)) return true;
  return false;
}

function extractSafeErrorCode(candidate: unknown): string | null {
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  if (!SAFE_ERROR_CODE_PATTERN.test(trimmed)) return null;
  if (isSensitiveCodeToken(trimmed)) return null;
  return trimmed;
}

/**
 * 将 URL 或相对路径脱敏为 `host + pathname`（彻底剥离 query、hash、认证信息与疑似令牌路径段）
 */
export function sanitizeUrlToHostPath(rawUrl?: string | null): string {
  const text = String(rawUrl || '').trim();
  if (!text) return '<empty>';

  const sanitizePathname = (pathname: string): string => {
    const cleanPath = pathname.split(/[?#]/)[0] || '/';
    return cleanPath
      .split('/')
      .map((seg) => {
        if (!seg) return '';
        if (/^\d{8,}$/.test(seg)) return ':id';
        if (/^[A-Fa-f0-9]{16,}$/.test(seg)) return ':hex';
        if (seg.length >= 24 && /^[A-Za-z0-9_-]+$/.test(seg)) return ':token';
        return seg;
      })
      .join('/');
  };

  try {
    const parsed = new URL(text);
    const host = parsed.host.toLowerCase();
    const pathname = sanitizePathname(parsed.pathname);
    return `${host}${pathname}`;
  } catch {
    // 相对路径或无协议 URL：丢弃 ? 与 # 后续内容
    const withoutQuery = text.split(/[?#]/)[0].trim();
    if (!withoutQuery) return '<empty>';
    if (withoutQuery.startsWith('//')) {
      try {
        const parsed = new URL(`https:${withoutQuery}`);
        return `${parsed.host.toLowerCase()}${sanitizePathname(parsed.pathname)}`;
      } catch {
        return '<redacted-path>';
      }
    }
    return sanitizePathname(withoutQuery);
  }
}

function findHeaderIgnoreCase(
  headers: Record<string, string | string[] | undefined> | null | undefined,
  headerName: string
): string | null {
  if (!headers || typeof headers !== 'object') return null;
  const target = headerName.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      if (Array.isArray(v)) {
        return v[0] !== undefined ? String(v[0]) : null;
      }
      return v !== undefined && v !== null ? String(v) : null;
    }
  }
  return null;
}

function looksLikeHtml(bodyPreview: string): boolean {
  const lower = String(bodyPreview || '').trim().slice(0, 512).toLowerCase();
  return lower.includes('<!doctype') || lower.includes('<html');
}

/**
 * 超星协议漂移哨兵：
 * - 检测 getPPTActiveInfo 未知非空字段与异常 otherId
 * - 检测 stuSignajax 未知错误码/异常响应文本
 * - 检测预期 JSON 接口突现 302 重定向或 HTML 登录/风控页
 * - 严格脱敏（零敏感原文留存）+ 24 小时环境特征去重
 */
export class ProtocolDriftSentinel {
  private readonly dedupeWindowMs: number;
  private readonly maxAlerts: number;
  private readonly knownPptKeys: Set<string>;
  private readonly knownSignPatterns: readonly RegExp[];
  private readonly nowFn: () => number;
  private readonly onAlert?: (alert: DriftAlert) => void;

  private readonly seenFingerprints = new Map<string, number>();
  private readonly recentAlerts: DriftAlert[] = [];

  private totalEmitted = 0;
  private dedupedCount = 0;
  private readonly byKind: Record<DriftAlertKind, number> = {
    UNKNOWN_PPT_FIELD: 0,
    UNKNOWN_OTHER_ID: 0,
    UNKNOWN_SIGN_RESPONSE: 0,
    UNEXPECTED_REDIRECT: 0,
    UNEXPECTED_HTML_BODY: 0,
  };

  constructor(options: ProtocolDriftSentinelOptions = {}) {
    const windowMs = options.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS;
    this.dedupeWindowMs =
      Number.isFinite(windowMs) && windowMs >= 0 ? windowMs : DEFAULT_DEDUPE_WINDOW_MS;
    const max = options.maxAlerts ?? DEFAULT_MAX_ALERTS;
    this.maxAlerts = Number.isFinite(max) && max > 0 ? Math.floor(max) : DEFAULT_MAX_ALERTS;
    this.knownPptKeys = new Set(options.knownPptInfoKeys ?? KNOWN_PPT_INFO_KEYS);
    this.knownSignPatterns = options.knownSignResponsePatterns ?? KNOWN_SIGN_RESPONSE_PATTERNS;
    this.nowFn = options.now ?? (() => Date.now());
    this.onAlert = options.onAlert;
  }

  private pruneExpiredFingerprints(now: number): void {
    if (this.dedupeWindowMs <= 0) {
      this.seenFingerprints.clear();
      return;
    }
    for (const [fp, ts] of this.seenFingerprints.entries()) {
      if (now - ts >= this.dedupeWindowMs) {
        this.seenFingerprints.delete(fp);
      }
    }
  }

  private emitIfNotDeduped(
    kind: DriftAlertKind,
    severity: DriftSeverity,
    fingerprint: string,
    summary: string,
    details: Record<string, string | number | boolean | string[]>
  ): DriftAlert | null {
    const now = this.nowFn();
    this.pruneExpiredFingerprints(now);

    const lastSeen = this.seenFingerprints.get(fingerprint);
    if (lastSeen !== undefined && now - lastSeen < this.dedupeWindowMs) {
      this.dedupedCount++;
      return null;
    }

    this.seenFingerprints.set(fingerprint, now);

    const alert: DriftAlert = {
      kind,
      severity,
      fingerprint,
      summary,
      detectedAt: now,
      details,
    };

    this.totalEmitted++;
    this.byKind[kind]++;
    this.recentAlerts.push(alert);
    if (this.recentAlerts.length > this.maxAlerts) {
      this.recentAlerts.splice(0, this.recentAlerts.length - this.maxAlerts);
    }

    try {
      this.onAlert?.(alert);
    } catch {
      // 回调异常不影响协议哨兵运行
    }

    return alert;
  }

  /**
   * 检测 getPPTActiveInfo 响应中的未知非空字段及异常 otherId (< 0 || > 5)
   */
  public inspectPptInfo(
    pptInfo: Record<string, unknown> | null | undefined,
    meta?: { activeId?: string }
  ): DriftAlert[] {
    if (!pptInfo || typeof pptInfo !== 'object' || Array.isArray(pptInfo)) {
      return [];
    }

    const emitted: DriftAlert[] = [];
    const hasActiveId = Boolean(meta?.activeId);

    // 1. 异常 otherId 检测
    if (pptInfo.otherId !== undefined && pptInfo.otherId !== null && String(pptInfo.otherId).trim() !== '') {
      const otherIdNum = Number(pptInfo.otherId);
      if (Number.isNaN(otherIdNum) || otherIdNum < 0 || otherIdNum > 5) {
        const safeOtherId =
          Number.isInteger(otherIdNum) && otherIdNum >= -999 && otherIdNum <= 999
            ? String(otherIdNum)
            : 'out_of_range';
        const fp = `ppt_other_id:${safeOtherId}`;
        const alert = this.emitIfNotDeduped(
          'UNKNOWN_OTHER_ID',
          'critical',
          fp,
          `检测到未知签到类型 otherId=${safeOtherId}（超出 0~5 白名单）`,
          {
            field: 'otherId',
            valueType: classifyValueType(pptInfo.otherId),
            otherIdTag: safeOtherId,
            hasActiveId,
          }
        );
        if (alert) emitted.push(alert);
      }
    }

    // 2. 未知非空字段检测（绝不保留字段原始值）
    for (const [key, value] of Object.entries(pptInfo)) {
      if (this.knownPptKeys.has(key)) continue;
      if (!isNonEmptyValue(value)) continue;

      const valueType = classifyValueType(value);
      const valueLength = getSafeValueLength(value);
      const fp = `ppt_field:${key}:${valueType}`;
      const details: Record<string, string | number | boolean | string[]> = {
        field: key,
        valueType,
        hasActiveId,
      };
      if (valueLength !== undefined) {
        details.valueLength = valueLength;
      }

      const alert = this.emitIfNotDeduped(
        'UNKNOWN_PPT_FIELD',
        'warn',
        fp,
        `getPPTActiveInfo 出现未知非空字段 "${key}" (type=${valueType}${valueLength !== undefined ? `, len=${valueLength}` : ''})`,
        details
      );
      if (alert) emitted.push(alert);
    }

    return emitted;
  }

  /**
   * 检测签到接口（stuSignajax 等）未知错误码或异常响应文本
   */
  public inspectSignResponse(
    raw: string | null | undefined,
    statusCode = 200,
    meta?: { activeId?: string }
  ): DriftAlert | null {
    const text = String(raw ?? '').trim();
    const safeStatus = Number.isFinite(Number(statusCode)) ? Number(statusCode) : 0;
    const hasActiveId = Boolean(meta?.activeId);

    // 正常 200 且命中已知响应模式白名单，不告警
    if (safeStatus >= 200 && safeStatus < 300 && text.length > 0) {
      if (this.knownSignPatterns.some((pattern) => pattern.test(text))) {
        return null;
      }
    }

    let contentKind: 'empty' | 'html' | 'json' | 'text' = 'text';
    let safeErrorCode: string | null = null;
    let jsonKeys: string[] = [];

    if (!text) {
      contentKind = 'empty';
    } else if (looksLikeHtml(text)) {
      contentKind = 'html';
    } else if (text.startsWith('{') && text.endsWith('}')) {
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          contentKind = 'json';
          jsonKeys = Object.keys(parsed).sort().slice(0, 16);
          safeErrorCode =
            extractSafeErrorCode(parsed.code) ||
            extractSafeErrorCode(parsed.errCode) ||
            extractSafeErrorCode(parsed.errorCode);
        }
      } catch {
        contentKind = 'text';
      }
    } else {
      safeErrorCode = extractSafeErrorCode(text);
    }

    const sigPart =
      safeErrorCode ||
      (contentKind === 'json' ? `json:${jsonKeys.join(',')}` : `${contentKind}_len_${text.length > 0 ? 'nonempty' : '0'}`);
    const fp = `sign_resp:${safeStatus}:${sigPart}`;

    const details: Record<string, string | number | boolean | string[]> = {
      statusCode: safeStatus,
      contentKind,
      responseLength: text.length,
      hasActiveId,
    };
    if (safeErrorCode) {
      details.safeErrorCode = safeErrorCode;
    }
    if (jsonKeys.length > 0) {
      details.jsonKeys = jsonKeys;
    }

    const severity: DriftSeverity =
      safeStatus >= 500 || safeStatus === 403 || contentKind === 'html' ? 'critical' : 'warn';

    return this.emitIfNotDeduped(
      'UNKNOWN_SIGN_RESPONSE',
      severity,
      fp,
      `签到接口返回未知响应 (status=${safeStatus}, kind=${contentKind}${safeErrorCode ? `, code=${safeErrorCode}` : ''}, len=${text.length})`,
      details
    );
  }

  /**
   * 检测预期 JSON 接口突现异常 302/3xx 重定向或返回 HTML 页面（跳转目标仅保留 host+path）
   */
  public inspectHttpResponse(
    endpoint: string,
    statusCode: number,
    headers?: Record<string, string | string[] | undefined> | null,
    bodyPreview?: string | null
  ): DriftAlert | null {
    const safeStatus = Number.isFinite(Number(statusCode)) ? Number(statusCode) : 0;
    const sanitizedEndpoint = sanitizeUrlToHostPath(endpoint);
    const previewText = String(bodyPreview ?? '');

    if (safeStatus >= 300 && safeStatus < 400) {
      const rawLocation = findHeaderIgnoreCase(headers, 'location');
      const redirectHostPath = sanitizeUrlToHostPath(rawLocation);
      const fp = `http_redirect:${sanitizedEndpoint}:${safeStatus}:${redirectHostPath}`;

      return this.emitIfNotDeduped(
        'UNEXPECTED_REDIRECT',
        'critical',
        fp,
        `预期 JSON 接口 ${sanitizedEndpoint} 出现异常 ${safeStatus} 跳转 -> ${redirectHostPath}`,
        {
          endpoint: sanitizedEndpoint,
          statusCode: safeStatus,
          redirectHostPath,
          bodyLength: previewText.length,
        }
      );
    }

    if (safeStatus >= 200 && safeStatus < 300 && looksLikeHtml(previewText)) {
      const fp = `http_html:${sanitizedEndpoint}:${safeStatus}`;
      return this.emitIfNotDeduped(
        'UNEXPECTED_HTML_BODY',
        'warn',
        fp,
        `预期 JSON 接口 ${sanitizedEndpoint} 返回异常 HTML 页面 (status=${safeStatus}, len=${previewText.length})`,
        {
          endpoint: sanitizedEndpoint,
          statusCode: safeStatus,
          contentKind: 'html',
          bodyLength: previewText.length,
        }
      );
    }

    return null;
  }

  public getRecentAlerts(limit = 50): DriftAlert[] {
    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 50;
    if (this.recentAlerts.length <= safeLimit) {
      return this.recentAlerts.map((a) => ({
        ...a,
        details: { ...a.details },
      }));
    }
    return this.recentAlerts.slice(this.recentAlerts.length - safeLimit).map((a) => ({
      ...a,
      details: { ...a.details },
    }));
  }

  public getStats(): ProtocolDriftStats {
    this.pruneExpiredFingerprints(this.nowFn());
    return {
      totalEmitted: this.totalEmitted,
      deduped: this.dedupedCount,
      activeFingerprints: this.seenFingerprints.size,
      byKind: { ...this.byKind },
    };
  }

  public clear(): void {
    this.seenFingerprints.clear();
    this.recentAlerts.length = 0;
    this.totalEmitted = 0;
    this.dedupedCount = 0;
    for (const key of Object.keys(this.byKind) as DriftAlertKind[]) {
      this.byKind[key] = 0;
    }
  }
}
