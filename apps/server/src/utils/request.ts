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
}

export interface ResponseType {
  data: any;
  headers: http.IncomingHttpHeaders;
  statusCode?: number;
  routedVia?: string;
}

function hasHeaderCaseInsensitive(
  headers: Record<string, any>,
  targetName: string
): boolean {
  const lower = targetName.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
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
 * 2. 发往 mobilelearn.chaoxing.com 的请求自动域前置到 data-xxt.aichaoxing.com（带 Host: mobilelearn.chaoxing.com），
 *    遇网络错误或 404 时无缝回落直连原域名
 * 3. 支持文本与二进制 Buffer 两种响应模式
 */
const request = async (
  url: string,
  options: RequestOptions = {},
  payload?: any
): Promise<ResponseType> => {
  const method = String(options.method || 'GET').toUpperCase();
  const timeout = options.timeout ?? 15000;
  const responseType = options.responseType || 'text';
  const parsedUrl = new URL(url);

  const baseHeaders: Record<string, any> = { ...(options.headers || {}) };
  if (
    (isChaoxingDomain(parsedUrl.hostname) || isLocalhost(parsedUrl.hostname)) &&
    !hasHeaderCaseInsensitive(baseHeaders, 'User-Agent')
  ) {
    const profile = getOrCreateDeviceProfile(options.userKey || 'default');
    baseHeaders['User-Agent'] = buildChaoxingUserAgent(profile);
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

  return sendSingleRequest(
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
