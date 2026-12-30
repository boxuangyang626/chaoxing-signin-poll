import { BarkNotifier, BarkNotifierConfig } from './bark';
import { MailAlertLevel, sendEmail } from './mailer';
import {
  NotificationEvent,
  NotifyChannelHealth,
  NotifyChannelResult,
  NotifyLevel,
  NotifierProvider,
} from './types';
import { WebhookNotifier, WebhookNotifierConfig } from './webhook';

function toMailAlertLevel(level: NotifyLevel): MailAlertLevel {
  if (level === 'critical') return 'error';
  return level;
}

export interface EmailNotifierAdapterOptions {
  mailing?: MailConfig | null;
  sendEmailImpl?: typeof sendEmail;
  name?: string;
}

/**
 * 包装现有 sendEmail（不改动 mailer.ts），接入统一 NotifierProvider 接口。
 */
export class EmailNotifierAdapter implements NotifierProvider {
  public readonly name: string;
  private readonly mailing: MailConfig | null;
  private readonly sendEmailImpl: typeof sendEmail;

  constructor(options: EmailNotifierAdapterOptions) {
    this.name = String(options.name || '').trim() || 'email';
    this.mailing = options.mailing ?? null;
    this.sendEmailImpl = options.sendEmailImpl ?? sendEmail;
  }

  public isEnabled(): boolean {
    const m = this.mailing;
    return Boolean(m && m.enabled && m.host && m.user && m.pass && m.to);
  }

  public async send(event: NotificationEvent): Promise<NotifyChannelResult> {
    const start = Date.now();
    if (!this.isEnabled() || !this.mailing) {
      return {
        channel: this.name,
        ok: false,
        latencyMs: Date.now() - start,
        error: '邮件通知未启用或配置不完整',
      };
    }

    try {
      const ok = await this.sendEmailImpl({
        mailing: this.mailing,
        aid: event.aid || '-',
        uid: event.uid || '-',
        realname: event.realname || '-',
        status: event.body,
        subject: event.title,
        level: toMailAlertLevel(event.level),
        hint: event.hint,
        actionUrl: event.actionUrl,
        actionLabel: event.actionLabel,
        actionHint: event.actionHint,
      });
      const latencyMs = Date.now() - start;
      return ok
        ? { channel: this.name, ok: true, latencyMs }
        : { channel: this.name, ok: false, latencyMs, error: '邮件发送返回失败' };
    } catch (err: any) {
      return {
        channel: this.name,
        ok: false,
        latencyMs: Date.now() - start,
        error: err?.message || String(err),
      };
    }
  }
}

interface ChannelStats {
  totalCount: number;
  successCount: number;
  failCount: number;
  lastOk: boolean | null;
  lastLatencyMs: number | null;
  lastError: string | null;
  lastSentAt: number | null;
}

export interface NotifierHubFactoryConfig {
  mailing?: MailConfig | null;
  bark?: BarkNotifierConfig | null;
  webhook?: WebhookNotifierConfig | null;
  webhooks?: WebhookNotifierConfig[];
  sendEmailImpl?: typeof sendEmail;
}

export class NotifierHub {
  private readonly providers: NotifierProvider[] = [];
  private readonly stats = new Map<string, ChannelStats>();

  constructor(providers: NotifierProvider[] = []) {
    for (const provider of providers) {
      this.register(provider);
    }
  }

  public static fromConfigs(config: NotifierHubFactoryConfig): NotifierHub {
    const providers: NotifierProvider[] = [];
    if (config.bark) {
      providers.push(new BarkNotifier(config.bark));
    }
    if (config.webhook) {
      providers.push(new WebhookNotifier(config.webhook));
    }
    if (Array.isArray(config.webhooks)) {
      config.webhooks.forEach((item, index) => {
        const namedConfig: WebhookNotifierConfig = {
          ...item,
          name: item.name || (config.webhooks && config.webhooks.length > 1 ? `webhook-${index + 1}` : undefined),
        };
        providers.push(new WebhookNotifier(namedConfig));
      });
    }
    if (config.mailing) {
      providers.push(
        new EmailNotifierAdapter({
          mailing: config.mailing,
          sendEmailImpl: config.sendEmailImpl,
        })
      );
    }
    return new NotifierHub(providers);
  }

  public register(provider: NotifierProvider): void {
    this.providers.push(provider);
    if (!this.stats.has(provider.name)) {
      this.stats.set(provider.name, {
        totalCount: 0,
        successCount: 0,
        failCount: 0,
        lastOk: null,
        lastLatencyMs: null,
        lastError: null,
        lastSentAt: null,
      });
    }
  }

  public getProviders(): ReadonlyArray<NotifierProvider> {
    return this.providers;
  }

  private async dispatchProvider(
    provider: NotifierProvider,
    event: NotificationEvent
  ): Promise<NotifyChannelResult> {
    const start = Date.now();
    try {
      const result = await provider.send(event);
      return {
        channel: result.channel || provider.name,
        ok: Boolean(result.ok),
        latencyMs: Number.isFinite(result.latencyMs) ? Math.max(0, result.latencyMs) : Date.now() - start,
        error: result.error,
      };
    } catch (err: any) {
      return {
        channel: provider.name,
        ok: false,
        latencyMs: Date.now() - start,
        error: err?.message || String(err),
      };
    }
  }

  private recordResult(channelName: string, result: NotifyChannelResult): void {
    let entry = this.stats.get(channelName);
    if (!entry) {
      entry = {
        totalCount: 0,
        successCount: 0,
        failCount: 0,
        lastOk: null,
        lastLatencyMs: null,
        lastError: null,
        lastSentAt: null,
      };
      this.stats.set(channelName, entry);
    }
    entry.totalCount += 1;
    if (result.ok) {
      entry.successCount += 1;
      entry.lastError = null;
    } else {
      entry.failCount += 1;
      entry.lastError = result.error || '未知发送失败';
    }
    entry.lastOk = result.ok;
    entry.lastLatencyMs = result.latencyMs;
    entry.lastSentAt = Date.now();
  }

  /**
   * 并行派发至所有已启用渠道（Promise.allSettled 强隔离，单渠道故障绝不影响其他渠道）。
   */
  public async notify(event: NotificationEvent): Promise<NotifyChannelResult[]> {
    const activeProviders = this.providers.filter((p) => {
      try {
        return p.isEnabled();
      } catch {
        return false;
      }
    });

    if (activeProviders.length === 0) {
      return [];
    }

    const settled = await Promise.allSettled(
      activeProviders.map((provider) => this.dispatchProvider(provider, event))
    );

    const results: NotifyChannelResult[] = [];
    settled.forEach((outcome, idx) => {
      const provider = activeProviders[idx];
      const result: NotifyChannelResult =
        outcome.status === 'fulfilled'
          ? outcome.value
          : {
            channel: provider.name,
            ok: false,
            latencyMs: 0,
            error: outcome.reason?.message || String(outcome.reason || '未知异常'),
          };
      this.recordResult(provider.name, result);
      results.push(result);
    });

    return results;
  }

  public getChannelHealth(): NotifyChannelHealth[] {
    return this.providers.map((provider) => {
      const stat = this.stats.get(provider.name) || {
        totalCount: 0,
        successCount: 0,
        failCount: 0,
        lastOk: null,
        lastLatencyMs: null,
        lastError: null,
        lastSentAt: null,
      };
      let enabled = false;
      try {
        enabled = provider.isEnabled();
      } catch {
        enabled = false;
      }
      const successRate =
        stat.totalCount > 0 ? Number((stat.successCount / stat.totalCount).toFixed(4)) : 0;

      return {
        channel: provider.name,
        enabled,
        totalCount: stat.totalCount,
        successCount: stat.successCount,
        failCount: stat.failCount,
        successRate,
        lastOk: stat.lastOk,
        lastLatencyMs: stat.lastLatencyMs,
        lastError: stat.lastError,
        lastSentAt: stat.lastSentAt,
      };
    });
  }
}
