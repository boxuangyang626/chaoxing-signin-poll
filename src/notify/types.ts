import http from 'http';
import https from 'https';
import { maskSecret, maskUrlToken } from '../utils/redact';

export type NotifyLevel = 'critical' | 'error' | 'warn' | 'success' | 'info';

export interface NotificationEvent {
  level: NotifyLevel;
  title: string;
  body: string;
  aid?: string;
  uid?: string;
  realname?: string;
  hint?: string;
  actionUrl?: string;
  actionLabel?: string;
  actionHint?: string;
  group?: string;
}

export type NotifyDeliveryState = 'accepted' | 'failed' | 'unconfigured';

export interface NotifyChannelResult {
  channel: string;
  ok: boolean;
  latencyMs: number;
  accepted?: boolean;
  deliveryState?: NotifyDeliveryState;
  error?: string;
}

export interface NotifyDeliverySummary {
  status: NotifyDeliveryState;
  acceptedChannels: string[];
  failedChannels: string[];
  summaryText: string;
  results: NotifyChannelResult[];
}

export interface NotifyChannelHealth {
  channel: string;
  enabled: boolean;
  totalCount: number;
  successCount: number;
  failCount: number;
  successRate: number;
  lastOk: boolean | null;
  lastLatencyMs: number | null;
  lastError: string | null;
  lastSentAt: number | null;
}

export interface NotifierProvider {
  readonly name: string;
  isEnabled(): boolean;
  send(event: NotificationEvent): Promise<NotifyChannelResult>;
}

export const NOTIFY_USER_AGENT = 'chaoxing-signin/6.0';
export const DEFAULT_NOTIFY_TIMEOUT_MS = 8000;

export interface CleanHttpRequestOptions {
  url: string;
  method?: 'POST' | 'PUT' | 'GET';
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
}

export interface CleanHttpResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/**
 * 过滤掉可能携带超星隐私凭据的敏感请求头，确保外部通知通道零 Cookie / 超星 UA 泄漏。
 */
export function sanitizeOutgoingHeaders(headers?: Record<string, string>): Record<string, string> {
  const clean: Record<string, string> = {};
  if (headers) {
    for (const [rawKey, rawValue] of Object.entries(headers)) {
      const key = String(rawKey || '').trim();
      if (!key) continue;
      const lower = key.toLowerCase();
      if (
        lower === 'cookie' ||
        lower === 'set-cookie' ||
        lower === 'user-agent' ||
        lower.startsWith('x-chaoxing')
      ) {
        continue;
      }
      clean[key] = String(rawValue ?? '').replace(/[\r\n]+/g, ' ');
    }
  }
  clean['User-Agent'] = NOTIFY_USER_AGENT;
  return clean;
}

export function redactSensitiveText(text: string, secrets: Array<string | undefined | null> = []): string {
  let result = maskUrlToken(String(text || ''));
  for (const secret of secrets) {
    const raw = String(secret || '').trim();
    if (!raw) continue;
    const masked = maskSecret(raw);
    result = result.split(raw).join(masked);
  }
  return result;
}

/**
 * 纯 Node 原生 http/https 请求封装，带超时控制与防 Cookie 泄漏保护。
 */
export function sendCleanHttpRequest(options: CleanHttpRequestOptions): Promise<CleanHttpResponse> {
  const timeoutMs = Math.max(200, options.timeoutMs ?? DEFAULT_NOTIFY_TIMEOUT_MS);
  const method = options.method ?? 'POST';

  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(options.url);
    } catch {
      reject(new Error('无效的通知请求地址'));
      return;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      reject(new Error(`不支持的协议: ${parsed.protocol}`));
      return;
    }

    const payloadBuf =
      options.body === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(options.body)
          ? options.body
          : Buffer.from(String(options.body), 'utf8');

    const headers = sanitizeOutgoingHeaders(options.headers);
    if (payloadBuf.length > 0 || method === 'POST' || method === 'PUT') {
      headers['Content-Length'] = String(payloadBuf.length);
    }

    const transport = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    let timer: NodeJS.Timeout | null = null;

    const finish = (err: Error | null, res?: CleanHttpResponse) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (err) {
        reject(err);
      } else if (res) {
        resolve(res);
      }
    };

    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        const maxResponseBytes = 256 * 1024;

        res.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes <= maxResponseBytes) {
            chunks.push(chunk);
          }
        });
        res.on('end', () => {
          finish(null, {
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', (err) => finish(err));
      }
    );

    timer = setTimeout(() => {
      req.destroy(new Error(`请求超时 (${timeoutMs}ms)`));
    }, timeoutMs);
    timer.unref?.();

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`请求超时 (${timeoutMs}ms)`));
    });

    req.on('error', (err) => finish(err));

    if (payloadBuf.length > 0) {
      req.write(payloadBuf);
    }
    req.end();
  });
}
