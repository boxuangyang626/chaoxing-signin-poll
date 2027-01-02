import { maskSecret } from '../utils/redact';
import {
  DEFAULT_NOTIFY_TIMEOUT_MS,
  NotificationEvent,
  NotifyChannelResult,
  NotifierProvider,
  redactSensitiveText,
  sendCleanHttpRequest,
} from './types';

export interface BarkNotifierConfig {
  enabled: boolean;
  serverUrl?: string;
  deviceKey?: string;
  pushUrl?: string;
  group?: string;
  sound?: string;
  icon?: string;
  timeoutMs?: number;
}

const DEFAULT_BARK_SERVER_URL = 'https://api.day.app';

export interface ResolvedBarkTarget {
  serverUrl: string;
  pushEndpoint: string;
  deviceKey: string;
}

/**
 * 解析 Bark 配置：兼容完整 pushUrl（如 https://api.day.app/<key>）或分离的 serverUrl + deviceKey。
 */
export function resolveBarkTarget(config: BarkNotifierConfig): ResolvedBarkTarget | null {
  let serverUrl = String(config.serverUrl || '').trim().replace(/\/+$/, '');
  let deviceKey = String(config.deviceKey || '').trim();
  const rawPushUrl = String(config.pushUrl || '').trim();

  if (rawPushUrl) {
    try {
      const parsed = new URL(rawPushUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
      }
      const segments = parsed.pathname.split('/').filter(Boolean);
      if (segments.length > 0) {
        const lastSegment = segments[segments.length - 1];
        if (lastSegment.toLowerCase() === 'push') {
          const basePath = segments.slice(0, -1).join('/');
          serverUrl = serverUrl || `${parsed.origin}${basePath ? `/${basePath}` : ''}`;
        } else {
          if (!deviceKey) {
            deviceKey = decodeURIComponent(lastSegment);
          }
          const basePath = segments.slice(0, -1).join('/');
          serverUrl = serverUrl || `${parsed.origin}${basePath ? `/${basePath}` : ''}`;
        }
      } else {
        serverUrl = serverUrl || parsed.origin;
      }
    } catch {
      return null;
    }
  }

  if (!serverUrl) {
    serverUrl = DEFAULT_BARK_SERVER_URL;
  }

  try {
    const validated = new URL(serverUrl);
    if (validated.protocol !== 'http:' && validated.protocol !== 'https:') {
      return null;
    }
  } catch {
    return null;
  }

  if (!deviceKey) {
    return null;
  }

  const normalizedServer = serverUrl.replace(/\/+$/, '');
  return {
    serverUrl: normalizedServer,
    pushEndpoint: `${normalizedServer}/push`,
    deviceKey,
  };
}

export class BarkNotifier implements NotifierProvider {
  public readonly name = 'bark';
  private readonly config: BarkNotifierConfig;
  private readonly target: ResolvedBarkTarget | null;

  constructor(config: BarkNotifierConfig) {
    this.config = { ...config };
    this.target = resolveBarkTarget(this.config);
  }

  public isEnabled(): boolean {
    return Boolean(this.config.enabled && this.target);
  }

  public getMaskedDeviceKey(): string {
    return maskSecret(this.target?.deviceKey);
  }

  public getPushEndpoint(): string | null {
    return this.target?.pushEndpoint ?? null;
  }

  public async send(event: NotificationEvent): Promise<NotifyChannelResult> {
    const start = Date.now();
    if (!this.isEnabled() || !this.target) {
      return {
        channel: this.name,
        ok: false,
        latencyMs: Date.now() - start,
        error: 'Bark 未启用或配置不完整',
      };
    }

    const bodyParts = [event.body, event.hint].map((part) => String(part || '').trim()).filter(Boolean);
    const bodyText = bodyParts.join('\n') || event.title;
    const isUrgent =
      event.level === 'critical' ||
      event.level === 'error' ||
      event.level === 'warn' ||
      Boolean(event.actionUrl);

    const payload: Record<string, string | number> = {
      device_key: this.target.deviceKey,
      title: event.title,
      body: bodyText,
      group: event.group || this.config.group || 'chaoxing-signin',
    };

    if (isUrgent) {
      payload.level = 'timeSensitive';
      payload.isArchive = 1;
    }

    if (event.actionUrl) {
      payload.url = event.actionUrl;
    }

    if (this.config.sound) {
      payload.sound = this.config.sound;
    }

    if (this.config.icon) {
      payload.icon = this.config.icon;
    }

    const timeoutMs = Math.max(200, this.config.timeoutMs ?? DEFAULT_NOTIFY_TIMEOUT_MS);

    try {
      const response = await sendCleanHttpRequest({
        url: this.target.pushEndpoint,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify(payload),
        timeoutMs,
      });

      const latencyMs = Date.now() - start;

      if (response.statusCode < 200 || response.statusCode >= 300) {
        const safeSnippet = redactSensitiveText(response.body.slice(0, 200), [this.target.deviceKey]);
        return {
          channel: this.name,
          ok: false,
          latencyMs,
          error: `Bark HTTP ${response.statusCode}${safeSnippet ? `: ${safeSnippet}` : ''}`,
        };
      }

      const rawBody = response.body.trim();
      if (!rawBody) {
        return {
          channel: this.name,
          ok: false,
          accepted: false,
          deliveryState: 'failed',
          latencyMs,
          error: 'Bark 返回空响应体，无法确认是否已受理',
        };
      }

      let parsed: any;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        const safeSnippet = redactSensitiveText(rawBody.slice(0, 160), [this.target.deviceKey]);
        return {
          channel: this.name,
          ok: false,
          accepted: false,
          deliveryState: 'failed',
          latencyMs,
          error: `Bark 返回非 JSON 响应（可能是错误页或反代拦截）: ${safeSnippet}`,
        };
      }

      if (!parsed || typeof parsed !== 'object' || parsed.code !== 200) {
        const codeText = parsed && typeof parsed === 'object' && parsed.code !== undefined ? String(parsed.code) : '缺失';
        const safeMsg = redactSensitiveText(String(parsed?.message || '推送未被受理'), [this.target.deviceKey]);
        return {
          channel: this.name,
          ok: false,
          accepted: false,
          deliveryState: 'failed',
          latencyMs,
          error: `Bark 返回码 ${codeText}: ${safeMsg}`,
        };
      }

      return {
        channel: this.name,
        ok: true,
        accepted: true,
        deliveryState: 'accepted',
        latencyMs,
      };
    } catch (err: any) {
      const safeError = redactSensitiveText(err?.message || String(err), [this.target.deviceKey]);
      return {
        channel: this.name,
        ok: false,
        latencyMs: Date.now() - start,
        error: `Bark 推送异常 (${this.getMaskedDeviceKey()}): ${safeError}`,
      };
    }
  }
}
