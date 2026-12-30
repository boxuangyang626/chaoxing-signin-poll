import crypto from 'crypto';
import {
  DEFAULT_NOTIFY_TIMEOUT_MS,
  NotificationEvent,
  NotifyChannelResult,
  NotifyLevel,
  NotifierProvider,
  redactSensitiveText,
  sendCleanHttpRequest,
} from './types';

export type WebhookMode = 'ntfy' | 'json';

export interface WebhookNotifierConfig {
  enabled: boolean;
  url: string;
  mode?: WebhookMode;
  secret?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  name?: string;
}

const ASCII_HEADER_REGEX = /^[\x20-\x7E]*$/;

function encodeNtfyHeaderValue(value: string): string {
  const sanitized = String(value || '').replace(/[\r\n]+/g, ' ').trim();
  if (!sanitized) return '';
  if (ASCII_HEADER_REGEX.test(sanitized)) {
    return sanitized;
  }
  const b64 = Buffer.from(sanitized, 'utf8').toString('base64');
  return `=?UTF-8?B?${b64}?=`;
}

function mapNtfyPriority(level: NotifyLevel, hasActionUrl: boolean): string {
  if (level === 'critical') return 'urgent';
  if (level === 'error' || level === 'warn' || hasActionUrl) return 'high';
  if (level === 'success') return 'default';
  return 'low';
}

function mapNtfyTags(level: NotifyLevel): string {
  switch (level) {
    case 'critical':
      return 'rotating_light';
    case 'error':
      return 'x';
    case 'warn':
      return 'warning';
    case 'success':
      return 'white_check_mark';
    case 'info':
    default:
      return 'bell';
  }
}

export function resolveWebhookMode(url: string, explicitMode?: WebhookMode): WebhookMode {
  if (explicitMode === 'ntfy' || explicitMode === 'json') {
    return explicitMode;
  }
  if (String(url || '').toLowerCase().includes('ntfy.sh')) {
    return 'ntfy';
  }
  return 'json';
}

export class WebhookNotifier implements NotifierProvider {
  public readonly name: string;
  private readonly config: WebhookNotifierConfig;
  private readonly mode: WebhookMode;
  private readonly validUrl: string | null;

  constructor(config: WebhookNotifierConfig) {
    this.config = { ...config };
    this.mode = resolveWebhookMode(config.url, config.mode);
    this.name = String(config.name || '').trim() || (this.mode === 'ntfy' ? 'ntfy' : 'webhook');
    this.validUrl = this.parseUrl(config.url);
  }

  private parseUrl(rawUrl?: string): string | null {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed) return null;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
      }
      return parsed.toString();
    } catch {
      return null;
    }
  }

  public getMode(): WebhookMode {
    return this.mode;
  }

  public isEnabled(): boolean {
    return Boolean(this.config.enabled && this.validUrl);
  }

  public async send(event: NotificationEvent): Promise<NotifyChannelResult> {
    const start = Date.now();
    if (!this.isEnabled() || !this.validUrl) {
      return {
        channel: this.name,
        ok: false,
        latencyMs: Date.now() - start,
        error: 'Webhook 未启用或 URL 无效',
      };
    }

    const timeoutMs = Math.max(200, this.config.timeoutMs ?? DEFAULT_NOTIFY_TIMEOUT_MS);
    const headers: Record<string, string> = { ...(this.config.headers || {}) };
    let bodyText = '';

    if (this.mode === 'ntfy') {
      const bodyParts = [event.body, event.hint].map((p) => String(p || '').trim()).filter(Boolean);
      bodyText = bodyParts.join('\n') || event.title;
      headers['Content-Type'] = 'text/plain; charset=utf-8';
      headers['Title'] = encodeNtfyHeaderValue(event.title);
      headers['Priority'] = mapNtfyPriority(event.level, Boolean(event.actionUrl));
      headers['Tags'] = mapNtfyTags(event.level);
      if (event.actionUrl) {
        headers['Click'] = event.actionUrl.replace(/[\r\n]+/g, '');
      }
      if (this.config.secret && !headers['Authorization'] && !headers['authorization']) {
        headers['Authorization'] = `Bearer ${this.config.secret}`;
      }
    } else {
      const payload = {
        level: event.level,
        title: event.title,
        body: event.body,
        aid: event.aid,
        uid: event.uid,
        realname: event.realname,
        hint: event.hint,
        actionUrl: event.actionUrl,
        actionLabel: event.actionLabel,
        actionHint: event.actionHint,
        group: event.group,
        timestamp: new Date().toISOString(),
      };
      bodyText = JSON.stringify(payload);
      headers['Content-Type'] = 'application/json; charset=utf-8';
      if (this.config.secret) {
        const signature = crypto
          .createHmac('sha256', this.config.secret)
          .update(bodyText, 'utf8')
          .digest('hex');
        headers['X-Webhook-Signature'] = signature;
      }
    }

    try {
      const response = await sendCleanHttpRequest({
        url: this.validUrl,
        method: 'POST',
        headers,
        body: bodyText,
        timeoutMs,
      });

      const latencyMs = Date.now() - start;

      if (response.statusCode < 200 || response.statusCode >= 300) {
        const safeSnippet = redactSensitiveText(response.body.slice(0, 200), [this.config.secret]);
        return {
          channel: this.name,
          ok: false,
          latencyMs,
          error: `Webhook HTTP ${response.statusCode}${safeSnippet ? `: ${safeSnippet}` : ''}`,
        };
      }

      return {
        channel: this.name,
        ok: true,
        latencyMs,
      };
    } catch (err: any) {
      const safeErr = redactSensitiveText(err?.message || String(err), [this.config.secret]);
      return {
        channel: this.name,
        ok: false,
        latencyMs: Date.now() - start,
        error: `Webhook 推送异常: ${safeErr}`,
      };
    }
  }
}
