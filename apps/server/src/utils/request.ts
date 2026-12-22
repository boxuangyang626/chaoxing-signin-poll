import http, { ClientRequestArgs } from 'http';
import https from 'https';
import zlib from 'zlib';
import { SIGN_HOSTS } from '../configs/api';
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
  expiresAt: number; // Infinity 表示会话 Cookie
}

// 按账号隔离的内存 CookieJar（复刻 ChaoxingHttpCookieJar.kt 域名归一化行为）
const accountCookieJars = new Map<string, Map<string, StoredCookie>>();

function canonicalCookieHost(hostname: string): string {
  const lower = hostname.toLowerCase();
  return lower === SIGN_HOSTS.DATA_XXT ? SIGN_HOSTS.ORIGIN : lower;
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
  let expiresAt = Number.POSITIVE_INFINITY;

  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i];
    const attrEq = seg.indexOf('=');
    const attrName = (attrEq >= 0 ? seg.slice(0, attrEq) : seg).trim().toLowerCase();
    const attrVal = attrEq >= 0 ? seg.slice(attrEq + 1).trim() : '';

    if (attrName === 'domain' && attrVal) {
      const normalized = attrVal.replace(/^\.+/, '').toLowerCase();
      if (normalized) {
        domain = canonicalCookieHost(normalized);
        hostOnly = false;
      }
    } else if (attrName === 'path' && attrVal) {
      cookiePath = attrVal;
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
    expiresAt,
  };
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
    } else {
      jar.set(storageKey, parsed);
    }
  }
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
  const merged = parseCookieStringToMap(existingCookieHeader || '');
  const jar = accountCookieJars.get(userKey);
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
      if (cookieMatchesHost(cookie, reqHost) && cookieMatchesPath(cookie, reqPath)) {
        matched.push(cookie);
      }
    }

    // 域级 Cookie 先写，主机专属 Cookie 后写覆盖
    matched.sort((a, b) => Number(a.hostOnly) - Number(b.hostOnly));
    for (const cookie of matched) {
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

function sendSingleRequest(
  targetUrl: URL,
  options: {
    method: string;
    headers: Record<string, any>;
    gzip?: boolean;
    timeout: number;
    responseType: 'text' | 'buffer';
    overrideConnectHost?: string;
    routedVia?: string;
  },
  payload?: any
): Promise<ResponseType> {
  const isHttps = targetUrl.protocol === 'https:';
  const protocol = isHttps ? https : http;
  const connectHost = options.overrideConnectHost || targetUrl.hostname;
  const port = targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80;
  const pathWithQuery = `${targetUrl.pathname}${targetUrl.search}`;

  const reqOpts: https.RequestOptions = {
    hostname: connectHost,
    port,
    path: pathWithQuery,
    method: options.method,
    headers: options.headers,
  };
  if (isHttps && options.overrideConnectHost) {
    reqOpts.servername = options.overrideConnectHost;
  }

  return new Promise<ResponseType>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;

    const safeResolve = (value: ResponseType) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };

    const safeReject = (err: unknown) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    const req = protocol.request(reqOpts, (res) => {
      const contentEncoding = String(res.headers['content-encoding'] || '').toLowerCase();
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

      if (options.gzip && contentEncoding.includes('gzip')) {
        const gunzip = zlib.createGunzip();
        res.on('error', safeReject);
        gunzip.on('error', safeReject);
        res.pipe(gunzip);
        gunzip.on('data', (chunk: Buffer) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        gunzip.on('end', finish);
      } else {
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on('end', finish);
        res.on('error', safeReject);
      }
    });

    req.on('error', safeReject);

    if (options.timeout > 0) {
      req.setTimeout(options.timeout, () => {
        req.destroy(new Error(`Request timeout (${options.timeout}ms): ${targetUrl.toString()}`));
      });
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
 * 1. 自动注入带官方 schild 签名的学习通 Android User-Agent
 * 2. 按账号隔离的动态内存 CookieJar（归一化 data-xxt.aichaoxing.com 与 mobilelearn.chaoxing.com），
 *    自动保存 Set-Cookie 并透传到后续 stuSignajax 与验证码请求
 * 3. 发往 mobilelearn.chaoxing.com 的请求自动域前置到 data-xxt.aichaoxing.com，异常或 404 自动回落原域名
 * 4. 支持文本与二进制 Buffer 两种响应模式
 */
const request = async (
  url: string,
  options: RequestOptions = {},
  payload?: any
): Promise<ResponseType> => {
  const method = String(options.method || 'GET').toUpperCase();
  const timeout = options.timeout ?? 15000;
  const responseType = options.responseType || 'text';
  const userKey = String(options.userKey || 'default');
  const parsedUrl = new URL(url);

  const baseHeaders: Record<string, any> = { ...(options.headers || {}) };
  if (
    (isChaoxingDomain(parsedUrl.hostname) || isLocalhost(parsedUrl.hostname)) &&
    !hasHeaderCaseInsensitive(baseHeaders, 'User-Agent')
  ) {
    const profile = getOrCreateDeviceProfile(userKey);
    baseHeaders['User-Agent'] = buildChaoxingUserAgent(profile);
  }

  // 自动合并内存 CookieJar
  if (!options.disableCookieJar) {
    const existingCookie = getHeaderCaseInsensitive(baseHeaders, 'Cookie');
    const mergedCookie = mergeCookiesWithJar(userKey, parsedUrl, existingCookie);
    if (mergedCookie) {
      setHeaderCaseInsensitive(baseHeaders, 'Cookie', mergedCookie);
    }
  }

  // 复刻 ChaoxingSignRoute：仅针对 HTTPS 的 mobilelearn.chaoxing.com 启用 data-xxt 域前置
  const shouldUseSignRoute =
    !options.disableSignRoute &&
    parsedUrl.protocol === 'https:' &&
    parsedUrl.hostname.toLowerCase() === SIGN_HOSTS.ORIGIN;

  if (shouldUseSignRoute) {
    const routedHeaders: Record<string, any> = {
      ...baseHeaders,
      Host: SIGN_HOSTS.ORIGIN,
    };
    try {
      const routedRes = await sendSingleRequest(
        parsedUrl,
        {
          method,
          headers: routedHeaders,
          gzip: options.gzip,
          timeout,
          responseType,
          overrideConnectHost: SIGN_HOSTS.DATA_XXT,
          routedVia: SIGN_HOSTS.DATA_XXT,
        },
        payload
      );
      if (routedRes.statusCode !== 404) {
        if (!options.disableCookieJar) {
          saveResponseCookies(userKey, parsedUrl.hostname, routedRes.headers['set-cookie']);
        }
        return routedRes;
      }
    } catch {
      // 域前置通道异常时自动回落直连原域名
    }
  }

  const directHeaders: Record<string, any> = { ...baseHeaders };
  if (parsedUrl.hostname.toLowerCase() === SIGN_HOSTS.ORIGIN) {
    removeHeaderCaseInsensitive(directHeaders, 'Host');
  }

  const directRes = await sendSingleRequest(
    parsedUrl,
    {
      method,
      headers: directHeaders,
      gzip: options.gzip,
      timeout,
      responseType,
      routedVia: parsedUrl.hostname,
    },
    payload
  );
  if (!options.disableCookieJar) {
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
