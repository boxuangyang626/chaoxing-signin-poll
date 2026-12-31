import http, { ClientRequestArgs } from 'http';
import https from 'https';
import zlib from 'zlib';
import { SIGN_HOSTS } from './api';
import { buildChaoxingUserAgent, getOrCreateDeviceProfile } from './chaoxingProtocol';

enum RequestMethod {
  GET = 'GET',
  POST = 'POST',
  PUT = 'PUT',
  DELETE = 'DELETE',
}

type RequestMethodType = RequestMethod | string;

export interface RequestOptions {
  headers?: ClientRequestArgs['headers'];
  method?: RequestMethodType;
  gzip?: boolean;
  timeout?: number;
  maxResponseBytes?: number;
  responseType?: 'text' | 'buffer';
  userKey?: string;
  disableSignRoute?: boolean;
  disableCookieJar?: boolean;
}

export interface ResponseType {
  data: any;
  headers: http.IncomingHttpHeaders;
  statusCode?: number;
  routedVia?: string;
}

interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  expiresAt: number; // Infinity 表示会话 Cookie
  updatedAt: number;
}

const MAX_COOKIES_PER_ACCOUNT = 200;
const MAX_COOKIE_ACCOUNTS = 50;
const DEFAULT_MAX_TEXT_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_BUFFER_BYTES = 15 * 1024 * 1024;
const SIGN_ROUTE_FAILURE_THRESHOLD = 3;
const SIGN_ROUTE_COOLDOWN_MS = 5 * 60 * 1000;

// B10: 复用 Keep-Alive HTTP/HTTPS 连接池，减少高频轮询与连续签到的 TCP/TLS 握手开销
let sharedHttpAgent: http.Agent | null = null;
let sharedHttpsAgent: https.Agent | null = null;

function getSharedHttpAgent(): http.Agent {
  if (!sharedHttpAgent) {
    sharedHttpAgent = new http.Agent({
      keepAlive: true,
      maxSockets: 16,
      keepAliveMsecs: 30000,
    });
  }
  return sharedHttpAgent;
}

function getSharedHttpsAgent(): https.Agent {
  if (!sharedHttpsAgent) {
    sharedHttpsAgent = new https.Agent({
      keepAlive: true,
      maxSockets: 16,
      keepAliveMsecs: 30000,
    });
  }
  return sharedHttpsAgent;
}

export function destroyHttpAgents(): void {
  if (sharedHttpAgent) {
    sharedHttpAgent.destroy();
    sharedHttpAgent = null;
  }
  if (sharedHttpsAgent) {
    sharedHttpsAgent.destroy();
    sharedHttpsAgent = null;
  }
}

export function getHttpAgentsForTest(): { httpAgent: http.Agent; httpsAgent: https.Agent } {
  return {
    httpAgent: getSharedHttpAgent(),
    httpsAgent: getSharedHttpsAgent(),
  };
}

// 按账号隔离的内存 CookieJar（复刻 ChaoxingHttpCookieJar.kt 域名归一化行为 + RFC 安全约束）
const accountCookieJars = new Map<string, Map<string, StoredCookie>>();

const PROTECTED_AUTH_COOKIES = new Set(['_uid', 'UID', '_d', 'vc3', 'uf']);

// 域前置熔断器状态（连续连接失败或网关拒接后冷却直连，避免每次请求白等超时/403）
const signRouteBreaker = {
  consecutiveFailures: 0,
  openUntil: 0,
};

interface SignRouteTestOverride {
  originHost: string;
  frontHost: string;
  frontPort?: number;
  allowHttp?: boolean;
}

let signRouteTestOverride: SignRouteTestOverride | null = null;

export function setSignRouteTestOverride(override: SignRouteTestOverride | null): void {
  signRouteTestOverride = override;
}

export function resetSignRouteCircuitBreakerForTest(): void {
  signRouteBreaker.consecutiveFailures = 0;
  signRouteBreaker.openUntil = 0;
}

function recordSignRouteFailure(): void {
  signRouteBreaker.consecutiveFailures += 1;
  if (signRouteBreaker.consecutiveFailures >= SIGN_ROUTE_FAILURE_THRESHOLD) {
    signRouteBreaker.openUntil = Date.now() + SIGN_ROUTE_COOLDOWN_MS;
  }
}

function resetSignRouteFailure(): void {
  signRouteBreaker.consecutiveFailures = 0;
  signRouteBreaker.openUntil = 0;
}

export function getSignRouteCircuitState(): { consecutiveFailures: number; openUntil: number; isOpen: boolean } {
  return {
    consecutiveFailures: signRouteBreaker.consecutiveFailures,
    openUntil: signRouteBreaker.openUntil,
    isOpen: Date.now() < signRouteBreaker.openUntil,
  };
}

function canonicalCookieHost(hostname: string): string {
  const lower = hostname.toLowerCase();
  return lower === SIGN_HOSTS.DATA_XXT ? SIGN_HOSTS.ORIGIN : lower;
}

function isDomainAllowedForReqHost(cookieDomain: string, reqHost: string): boolean {
  const normalizedDomain = canonicalCookieHost(cookieDomain);
  const normalizedReq = canonicalCookieHost(reqHost);
  if (!normalizedDomain || !normalizedDomain.includes('.')) return false;
  return normalizedReq === normalizedDomain || normalizedReq.endsWith(`.${normalizedDomain}`);
}

function cookieMatchesHost(cookie: StoredCookie, reqHost: string): boolean {
  const host = canonicalCookieHost(reqHost);
  if (cookie.hostOnly) {
    return host === cookie.domain;
  }
  return host === cookie.domain || host.endsWith(`.${cookie.domain}`);
}

function cookieMatchesPath(cookie: StoredCookie, reqPath: string): boolean {
  if (!cookie.path || cookie.path === '/') return true;
  return reqPath === cookie.path || reqPath.startsWith(cookie.path.endsWith('/') ? cookie.path : `${cookie.path}/`);
}

function parseSetCookieHeader(rawHeader: string, reqHost: string): StoredCookie | null {
  const parts = String(rawHeader || '')
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;

  const eqIdx = parts[0].indexOf('=');
  if (eqIdx <= 0) return null;
  const name = parts[0].slice(0, eqIdx).trim();
  const value = parts[0].slice(eqIdx + 1).trim();
  if (!name) return null;

  let domain = canonicalCookieHost(reqHost);
  let hostOnly = true;
  let cookiePath = '/';
  let secure = false;
  let expiresAt = Number.POSITIVE_INFINITY;

  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i];
    const attrEq = seg.indexOf('=');
    const attrName = (attrEq >= 0 ? seg.slice(0, attrEq) : seg).trim().toLowerCase();
    const attrVal = attrEq >= 0 ? seg.slice(attrEq + 1).trim() : '';

    if (attrName === 'domain' && attrVal) {
      const normalized = attrVal.replace(/^\.+/, '').toLowerCase();
      // 严守 RFC 6265：只允许设置当前主机或其合法父域，拒绝跨站伪造域或单段 TLD
      if (normalized && isDomainAllowedForReqHost(normalized, reqHost)) {
        domain = canonicalCookieHost(normalized);
        hostOnly = false;
      }
    } else if (attrName === 'path' && attrVal) {
      cookiePath = attrVal;
    } else if (attrName === 'secure') {
      secure = true;
    } else if (attrName === 'max-age' && attrVal !== '') {
      const sec = Number(attrVal);
      if (Number.isFinite(sec)) {
        expiresAt = sec <= 0 ? 0 : Date.now() + sec * 1000;
      }
    } else if (attrName === 'expires' && attrVal) {
      const ts = Date.parse(attrVal);
      if (Number.isFinite(ts)) {
        expiresAt = ts;
      }
    }
  }

  return {
    name,
    value,
    domain,
    hostOnly,
    path: cookiePath,
    secure,
    expiresAt,
    updatedAt: Date.now(),
  };
}

function evictCookieJarIfNeeded(jar: Map<string, StoredCookie>, now: number): void {
  if (jar.size <= MAX_COOKIES_PER_ACCOUNT) return;
  for (const [key, item] of jar.entries()) {
    if (item.expiresAt <= now) {
      jar.delete(key);
    }
  }
  if (jar.size <= MAX_COOKIES_PER_ACCOUNT) return;
  const sorted = Array.from(jar.entries()).sort((a, b) => a[1].updatedAt - b[1].updatedAt);
  const removeCount = jar.size - MAX_COOKIES_PER_ACCOUNT;
  for (let i = 0; i < removeCount; i++) {
    jar.delete(sorted[i][0]);
  }
}

function saveResponseCookies(
  userKey: string,
  reqHost: string,
  setCookieHeaders: string | string[] | undefined
): void {
  if (!setCookieHeaders) return;
  const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : [setCookieHeaders];
  if (list.length === 0) return;

  let jar = accountCookieJars.get(userKey);
  if (!jar) {
    if (accountCookieJars.size >= MAX_COOKIE_ACCOUNTS) {
      const oldestKey = accountCookieJars.keys().next().value;
      if (oldestKey) accountCookieJars.delete(oldestKey);
    }
    jar = new Map<string, StoredCookie>();
    accountCookieJars.set(userKey, jar);
  }

  const now = Date.now();
  for (const raw of list) {
    const parsed = parseSetCookieHeader(raw, reqHost);
    if (!parsed) continue;
    const storageKey = `${parsed.domain}|${parsed.path}|${parsed.name}`;
    if (parsed.expiresAt <= now) {
      jar.delete(storageKey);
    } else if (PROTECTED_AUTH_COOKIES.has(parsed.name) && !String(parsed.value || '').trim()) {
      // 保护核心认证 Cookie 不被服务端空值 Set-Cookie 意外覆盖清空
      continue;
    } else {
      jar.set(storageKey, parsed);
    }
  }
  evictCookieJarIfNeeded(jar, now);
}

function parseCookieStringToMap(cookieHeader: string): Map<string, string> {
  const result = new Map<string, string>();
  const parts = String(cookieHeader || '').split(';');
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim();
    if (k && v !== 'undefined' && v !== 'null') {
      result.set(k, v);
    }
  }
  return result;
}

function mergeCookiesWithJar(
  userKey: string,
  targetUrl: URL,
  existingCookieHeader?: string
): string | undefined {
  const explicitCookies = parseCookieStringToMap(existingCookieHeader || '');
  const merged = new Map<string, string>(explicitCookies);
  const jar = accountCookieJars.get(userKey);
  const isHttps = targetUrl.protocol === 'https:';
  if (jar && jar.size > 0) {
    const now = Date.now();
    const reqHost = canonicalCookieHost(targetUrl.hostname);
    const reqPath = targetUrl.pathname || '/';
    const matched: StoredCookie[] = [];

    for (const [storageKey, cookie] of jar.entries()) {
      if (cookie.expiresAt <= now) {
        jar.delete(storageKey);
        continue;
      }
      if (cookie.secure && !isHttps) {
        continue;
      }
      if (cookieMatchesHost(cookie, reqHost) && cookieMatchesPath(cookie, reqPath)) {
        matched.push(cookie);
      }
    }

    // 域级 Cookie 先写，主机专属 Cookie 后写覆盖；核心认证 Cookie 严禁被 Jar 中空值覆写
    matched.sort((a, b) => Number(a.hostOnly) - Number(b.hostOnly));
    for (const cookie of matched) {
      const explicitVal = explicitCookies.get(cookie.name);
      if (
        PROTECTED_AUTH_COOKIES.has(cookie.name) &&
        explicitVal &&
        !String(cookie.value || '').trim()
      ) {
        continue;
      }
      merged.set(cookie.name, cookie.value);
    }
  }

  if (merged.size === 0) return existingCookieHeader;
  return Array.from(merged.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ')
    .concat(';');
}

export function clearAccountCookieJar(userKey?: string): void {
  if (userKey) {
    accountCookieJars.delete(userKey);
  } else {
    accountCookieJars.clear();
  }
}

export function getAccountCookieJarSnapshot(userKey = 'default'): Record<string, string> {
  const jar = accountCookieJars.get(userKey);
  const out: Record<string, string> = {};
  if (!jar) return out;
  const now = Date.now();
  for (const cookie of jar.values()) {
    if (cookie.expiresAt > now) {
      out[cookie.name] = cookie.value;
    }
  }
  return out;
}

function hasHeaderCaseInsensitive(
  headers: Record<string, any>,
  targetName: string
): boolean {
  const lower = targetName.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

function getHeaderCaseInsensitive(
  headers: Record<string, any>,
  targetName: string
): string | undefined {
  const lower = targetName.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) {
      const val = headers[k];
      return Array.isArray(val) ? val.join('; ') : val !== undefined ? String(val) : undefined;
    }
  }
  return undefined;
}

function setHeaderCaseInsensitive(
  headers: Record<string, any>,
  targetName: string,
  value: string
): void {
  const lower = targetName.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) {
      delete headers[k];
    }
  }
  headers[targetName] = value;
}

function removeHeaderCaseInsensitive(
  headers: Record<string, any>,
  targetName: string
): void {
  const lower = targetName.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) {
      delete headers[k];
    }
  }
}

function isChaoxingDomain(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === 'chaoxing.com' ||
    host.endsWith('.chaoxing.com') ||
    host === 'aichaoxing.com' ||
    host.endsWith('.aichaoxing.com')
  );
}

function isLocalhost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function isTrustedCookieScope(hostname: string): boolean {
  return isChaoxingDomain(hostname) || isLocalhost(hostname);
}

interface SingleRequestError extends Error {
  phase?: 'connect' | 'response';
  code?: string;
}

function createDecompressor(contentEncoding: string): zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null {
  const enc = String(contentEncoding || '').trim().toLowerCase();
  if (!enc || enc === 'identity') return null;
  if (enc.includes('br')) return zlib.createBrotliDecompress();
  if (enc.includes('gzip') || enc.includes('x-gzip')) return zlib.createGunzip();
  if (enc.includes('deflate')) return zlib.createInflate();
  return null;
}

function sendSingleRequest(
  targetUrl: URL,
  options: {
    method: string;
    headers: Record<string, any>;
    timeout: number;
    maxResponseBytes: number;
    responseType: 'text' | 'buffer';
    overrideConnectHost?: string;
    overrideConnectPort?: number;
    routedVia?: string;
  },
  payload?: any
): Promise<ResponseType> {
  const isHttps = targetUrl.protocol === 'https:';
  const protocol = isHttps ? https : http;
  const connectHost = options.overrideConnectHost || targetUrl.hostname;
  const port =
    options.overrideConnectPort ?? (targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80);
  const pathWithQuery = `${targetUrl.pathname}${targetUrl.search}`;

  const reqOpts: https.RequestOptions = {
    hostname: connectHost,
    port,
    path: pathWithQuery,
    method: options.method,
    headers: options.headers,
    agent: isHttps ? getSharedHttpsAgent() : getSharedHttpAgent(),
  };
  if (isHttps && options.overrideConnectHost) {
    reqOpts.servername = options.overrideConnectHost;
  }

  return new Promise<ResponseType>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let responseReceived = false;
    let wallTimer: NodeJS.Timeout | null = null;

    const cleanupTimers = () => {
      if (wallTimer) {
        clearTimeout(wallTimer);
        wallTimer = null;
      }
    };

    const safeResolve = (value: ResponseType) => {
      if (!settled) {
        settled = true;
        cleanupTimers();
        resolve(value);
      }
    };

    const safeReject = (err: unknown) => {
      if (!settled) {
        settled = true;
        cleanupTimers();
        const wrapped = (err instanceof Error ? err : new Error(String(err))) as SingleRequestError;
        if (!wrapped.phase) {
          wrapped.phase = responseReceived ? 'response' : 'connect';
        }
        reject(wrapped);
      }
    };

    const req = protocol.request(reqOpts, (res) => {
      responseReceived = true;
      const contentEncoding = String(res.headers['content-encoding'] || '').toLowerCase();
      const decompressor = createDecompressor(contentEncoding);

      const pushChunk = (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > options.maxResponseBytes) {
          req.destroy();
          safeReject(new Error(`Response exceeded maxResponseBytes (${options.maxResponseBytes}): ${targetUrl.pathname}`));
          return;
        }
        chunks.push(buf);
      };

      const finish = () => {
        const merged = Buffer.concat(chunks);
        const data = options.responseType === 'buffer' ? merged : merged.toString('utf8');
        safeResolve({
          data,
          headers: res.headers,
          statusCode: res.statusCode,
          routedVia: options.routedVia,
        });
      };

      res.on('aborted', () => safeReject(new Error('Response aborted before completion')));
      res.on('close', () => {
        if (!res.complete && !settled) {
          safeReject(new Error('Response connection closed prematurely'));
        }
      });

      if (decompressor) {
        let rawBytes = 0;
        res.on('data', (rawChunk: Buffer) => {
          rawBytes += rawChunk.length;
          if (rawBytes > options.maxResponseBytes) {
            req.destroy();
            decompressor.destroy();
            safeReject(new Error(`Compressed response exceeded limit (${options.maxResponseBytes})`));
          }
        });
        res.on('error', safeReject);
        decompressor.on('error', safeReject);
        decompressor.on('data', pushChunk);
        decompressor.on('end', finish);
        res.pipe(decompressor);
      } else {
        res.on('data', pushChunk);
        res.on('end', finish);
        res.on('error', safeReject);
      }
    });

    req.on('error', safeReject);

    if (options.timeout > 0) {
      req.setTimeout(options.timeout, () => {
        const timeoutErr = new Error(`Request idle timeout (${options.timeout}ms): ${targetUrl.hostname}${targetUrl.pathname}`) as SingleRequestError;
        timeoutErr.code = 'ETIMEDOUT';
        req.destroy(timeoutErr);
      });
      // 总墙钟上限（防止慢速滴流响应永久阻塞轮询）
      const wallTimeoutMs = Math.max(options.timeout * 2, options.timeout + 10000);
      wallTimer = setTimeout(() => {
        const wallErr = new Error(`Request total deadline exceeded (${wallTimeoutMs}ms): ${targetUrl.hostname}${targetUrl.pathname}`) as SingleRequestError;
        wallErr.code = 'ETIMEDOUT';
        req.destroy(wallErr);
        safeReject(wallErr);
      }, wallTimeoutMs);
      wallTimer.unref?.();
    }

    try {
      if (options.method !== RequestMethod.GET && payload !== undefined && payload !== null) {
        if (Buffer.isBuffer(payload) || typeof payload === 'string') {
          req.write(payload);
        } else if (Object.prototype.toString.call(payload) === '[object Object]') {
          req.write(JSON.stringify(payload));
        } else {
          req.write(String(payload));
        }
      }
      req.end();
    } catch (e) {
      safeReject(e);
    }
  });
}

/**
 * 统一 HTTP/HTTPS 请求引擎：
 * 1. 自动注入带官方 schild 签名的学习通 Android User-Agent（仅限超星/本地测试域名）
 * 2. 按账号隔离的动态内存 CookieJar（归一化 data-xxt 与 mobilelearn，校验 Domain/Secure 与容量上限）
 * 3. 自动解压 gzip / deflate / br 响应，强制响应体大小上限与总超时截止
 * 4. 发往 mobilelearn.chaoxing.com 的请求自动域前置到 data-xxt.aichaoxing.com，带熔断冷却与非幂等 POST 防重投保护
 */
export type RequestMockHandler = (
  url: string,
  options: RequestOptions,
  payload?: any
) => Promise<ResponseType> | ResponseType;

let requestMockHandler: RequestMockHandler | null = null;

export function setRequestMockHandler(handler: RequestMockHandler | null): void {
  requestMockHandler = handler;
}

const request = async (
  url: string,
  options: RequestOptions = {},
  payload?: any
): Promise<ResponseType> => {
  if (requestMockHandler) {
    return await requestMockHandler(url, options, payload);
  }
  const method = String(options.method || 'GET').toUpperCase();
  const timeout = options.timeout ?? 15000;
  const responseType = options.responseType || 'text';
  const maxResponseBytes =
    options.maxResponseBytes ?? (responseType === 'buffer' ? DEFAULT_MAX_BUFFER_BYTES : DEFAULT_MAX_TEXT_BYTES);
  const userKey = String(options.userKey || 'default');
  const parsedUrl = new URL(url);
  const trustedScope = isTrustedCookieScope(parsedUrl.hostname);

  const baseHeaders: Record<string, any> = { ...(options.headers || {}) };
  if (trustedScope && !hasHeaderCaseInsensitive(baseHeaders, 'User-Agent')) {
    const profile = getOrCreateDeviceProfile(userKey);
    baseHeaders['User-Agent'] = buildChaoxingUserAgent(profile);
  }

  // 自动合并内存 CookieJar（仅限超星及本地测试域，绝不向第三方泄漏）
  if (!options.disableCookieJar && trustedScope) {
    const existingCookie = getHeaderCaseInsensitive(baseHeaders, 'Cookie');
    const mergedCookie = mergeCookiesWithJar(userKey, parsedUrl, existingCookie);
    if (mergedCookie) {
      setHeaderCaseInsensitive(baseHeaders, 'Cookie', mergedCookie);
    }
  }

  // 复刻 ChaoxingSignRoute：仅针对 HTTPS 的 mobilelearn.chaoxing.com 启用 data-xxt 域前置（熔断冷却期内跳过）
  const circuitOpen = Date.now() < signRouteBreaker.openUntil;
  const activeOriginHost = signRouteTestOverride ? signRouteTestOverride.originHost.toLowerCase() : SIGN_HOSTS.ORIGIN;
  const activeFrontHost = signRouteTestOverride ? signRouteTestOverride.frontHost : SIGN_HOSTS.DATA_XXT;
  const activeFrontPort = signRouteTestOverride?.frontPort;
  const protocolAllowed =
    parsedUrl.protocol === 'https:' || Boolean(signRouteTestOverride?.allowHttp && parsedUrl.protocol === 'http:');
  const shouldUseSignRoute =
    !options.disableSignRoute &&
    !circuitOpen &&
    protocolAllowed &&
    parsedUrl.hostname.toLowerCase() === activeOriginHost;

  if (shouldUseSignRoute) {
    const routedHeaders: Record<string, any> = {
      ...baseHeaders,
      Host: activeOriginHost,
    };
    const isNonIdempotent = method === 'POST' || method === 'PUT' || method === 'PATCH';
    try {
      const routedRes = await sendSingleRequest(
        parsedUrl,
        {
          method,
          headers: routedHeaders,
          timeout,
          maxResponseBytes,
          responseType,
          overrideConnectHost: activeFrontHost,
          overrideConnectPort: activeFrontPort,
          routedVia: activeFrontHost,
        },
        payload
      );
      const status = routedRes.statusCode || 0;
      const shouldFallbackOnStatus = isNonIdempotent
        ? status === 403 || status === 404
        : status === 403 || status === 404 || status === 502 || status === 503;

      if (shouldFallbackOnStatus) {
        recordSignRouteFailure();
      } else {
        resetSignRouteFailure();
        if (!options.disableCookieJar && trustedScope) {
          saveResponseCookies(userKey, parsedUrl.hostname, routedRes.headers['set-cookie']);
        }
        return routedRes;
      }
    } catch (err: any) {
      const singleErr = err as SingleRequestError;
      recordSignRouteFailure();
      // 非幂等写请求在已发送/等待响应阶段超时或断开时，禁止盲目向原域名二次提交
      const isPreConnectFail =
        singleErr?.code === 'ECONNREFUSED' ||
        singleErr?.code === 'ENOTFOUND' ||
        singleErr?.code === 'EHOSTUNREACH' ||
        singleErr?.code === 'ENETUNREACH';
      if (isNonIdempotent && !isPreConnectFail) {
        throw err;
      }
    }
  }

  const directHeaders: Record<string, any> = { ...baseHeaders };
  if (parsedUrl.hostname.toLowerCase() === activeOriginHost) {
    removeHeaderCaseInsensitive(directHeaders, 'Host');
  }

  const directRes = await sendSingleRequest(
    parsedUrl,
    {
      method,
      headers: directHeaders,
      timeout,
      maxResponseBytes,
      responseType,
      routedVia: parsedUrl.hostname,
    },
    payload
  );
  if (!options.disableCookieJar && trustedScope) {
    saveResponseCookies(userKey, parsedUrl.hostname, directRes.headers['set-cookie']);
  }
  return directRes;
};

const cookieSerialize = (args: Record<string, any> = {}): string => {
  const uid = args._uid || args.UID || '';
  const pairs: Array<[string, any]> = [
    ['fid', args.fid],
    ['uf', args.uf],
    ['_d', args._d],
    ['UID', uid],
    ['_uid', uid],
    ['vc3', args.vc3],
    ['lv', args.lv],
  ];
  return pairs
    .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
    .map(([k, v]) => `${k}=${v}`)
    .join('; ')
    .concat(';');
};

export { request, cookieSerialize };
