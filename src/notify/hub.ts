import fs from 'fs';
import path from 'path';
import { atomicWriteFileSync, backupCorruptFileSync, getDataDir } from '../utils/storagePath';
import { BarkNotifier, BarkNotifierConfig } from './bark';
import { MailAlertLevel, sendEmail } from './mailer';
import {
  NotificationEvent,
  NotifyChannelHealth,
  NotifyChannelResult,
  NotifyDeliverySummary,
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
        ...(result.accepted !== undefined ? { accepted: result.accepted } : {}),
        ...(result.deliveryState !== undefined ? { deliveryState: result.deliveryState } : {}),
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
   * 汇总单次通知派发的真实受理状态：
   * - unconfigured: 未启用任何渠道
   * - accepted: 至少一个渠道明确受理（文案诚实写“已送达推送服务商”）
   * - failed: 所有启用渠道均未受理
   */
  public static summarizeDelivery(results: NotifyChannelResult[]): NotifyDeliverySummary {
    const list = Array.isArray(results) ? results : [];
    if (list.length === 0) {
      return {
        status: 'unconfigured',
        acceptedChannels: [],
        failedChannels: [],
        summaryText: '未配置任何可用的推送渠道',
        results: [],
      };
    }
    const acceptedChannels = list.filter((r) => r.ok).map((r) => r.channel);
    const failedChannels = list.filter((r) => !r.ok).map((r) => r.channel);
    if (acceptedChannels.length > 0) {
      const failSuffix = failedChannels.length > 0 ? `；失败渠道：${failedChannels.join('、')}` : '';
      return {
        status: 'accepted',
        acceptedChannels,
        failedChannels,
        summaryText: `已送达推送服务商（${acceptedChannels.join('、')}）${failSuffix}`,
        results: list,
      };
    }
    const firstErr = list.find((r) => r.error)?.error || '全部渠道返回失败';
    return {
      status: 'failed',
      acceptedChannels: [],
      failedChannels,
      summaryText: `所有渠道均未受理（${failedChannels.join('、')}）：${firstErr}`,
      results: list,
    };
  }

  public async notifyWithOutcome(event: NotificationEvent): Promise<NotifyDeliverySummary> {
    const results = await this.notify(event);
    return NotifierHub.summarizeDelivery(results);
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

export interface NotificationRetryEntry {
  id: string;
  dedupeKey: string;
  event: NotificationEvent;
  attempts: number;
  maxAttempts: number;
  nextRetryAt: number;
  createdAt: number;
  lastError: string;
  abandoned?: boolean;
}

export interface NotificationRetryQueueOptions {
  filePath?: string;
  maxAttempts?: number;
  backoffMs?: number[];
  maxEntries?: number;
}

const DEFAULT_RETRY_BACKOFF_MS = [
  60_000,         // 1 分钟
  3 * 60_000,     // 3 分钟
  10 * 60_000,    // 10 分钟
  30 * 60_000,    // 30 分钟
  60 * 60_000,    // 60 分钟
];

/**
 * 持久化通知补发队列（单机运行态文件存于 getDataDir()/notify-retry-queue.json，避免污染迁机备份白名单）。
 * 只有当渠道明确受理后才出队并触发 onAccepted 回调写入冷却；超过重试上限后标记放弃防刷屏。
 */
export class NotificationRetryQueue {
  private readonly filePath: string;
  private readonly maxAttempts: number;
  private readonly backoffMs: number[];
  private readonly maxEntries: number;
  private entries: NotificationRetryEntry[] = [];

  constructor(options: NotificationRetryQueueOptions = {}) {
    this.filePath = options.filePath || path.join(getDataDir(), 'notify-retry-queue.json');
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 5);
    this.backoffMs =
      Array.isArray(options.backoffMs) && options.backoffMs.length > 0
        ? options.backoffMs
        : DEFAULT_RETRY_BACKOFF_MS;
    this.maxEntries = Math.max(10, options.maxEntries ?? 100);
    this.entries = this.load();
  }

  private load(): NotificationRetryEntry[] {
    try {
      if (!fs.existsSync(this.filePath)) return [];
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (e) =>
          e &&
          typeof e.dedupeKey === 'string' &&
          e.event &&
          typeof e.event === 'object' &&
          typeof e.nextRetryAt === 'number'
      );
    } catch {
      backupCorruptFileSync(this.filePath);
      return [];
    }
  }

  private save(): void {
    try {
      atomicWriteFileSync(this.filePath, `${JSON.stringify(this.entries, null, 2)}\n`, 0o600);
    } catch (err: any) {
      console.warn(`[通知补发队列] 持久化写入失败: ${err?.message || err}`);
    }
  }

  public getFilePath(): string {
    return this.filePath;
  }

  public getPendingCount(): number {
    return this.entries.filter((e) => !e.abandoned).length;
  }

  public getEntries(): ReadonlyArray<NotificationRetryEntry> {
    return this.entries;
  }

  public enqueue(
    dedupeKey: string,
    event: NotificationEvent,
    lastError: string,
    nowMs = Date.now()
  ): NotificationRetryEntry {
    const existing = this.entries.find((e) => e.dedupeKey === dedupeKey && !e.abandoned);
    if (existing) {
      existing.lastError = lastError || existing.lastError;
      existing.event = event;
      this.save();
      return existing;
    }
    const entry: NotificationRetryEntry = {
      id: `nrq_${nowMs}_${Math.random().toString(36).slice(2, 8)}`,
      dedupeKey,
      event,
      attempts: 1,
      maxAttempts: this.maxAttempts,
      nextRetryAt: nowMs + this.backoffMs[0],
      createdAt: nowMs,
      lastError: lastError || '全部渠道未受理',
    };
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries = this.entries.slice(-this.maxEntries);
    }
    this.save();
    return entry;
  }

  public remove(dedupeKey: string): boolean {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => e.dedupeKey !== dedupeKey);
    if (this.entries.length !== before) {
      this.save();
      return true;
    }
    return false;
  }

  public async flushDue(
    hub: NotifierHub,
    nowMs = Date.now(),
    onAccepted?: (dedupeKey: string, outcome: NotifyDeliverySummary) => void
  ): Promise<{ attempted: number; accepted: number; abandoned: number }> {
    let attempted = 0;
    let accepted = 0;
    let abandoned = 0;
    let dirty = false;
    const remaining: NotificationRetryEntry[] = [];

    for (const entry of this.entries) {
      if (entry.abandoned) {
        // 清理超过 24 小时的放弃条目
        if (nowMs - entry.createdAt < 24 * 3600 * 1000) {
          remaining.push(entry);
        } else {
          dirty = true;
        }
        continue;
      }
      if (nowMs < entry.nextRetryAt) {
        remaining.push(entry);
        continue;
      }
      attempted += 1;
      const outcome = await hub.notifyWithOutcome(entry.event);
      if (outcome.status === 'accepted') {
        accepted += 1;
        dirty = true;
        try {
          onAccepted?.(entry.dedupeKey, outcome);
        } catch {
          // 回调异常不阻断其他补发
        }
        continue;
      }
      if (outcome.status === 'unconfigured') {
        // 未配置渠道时不消耗重试次数，保留在队列中等待配置完成后自动补发
        remaining.push(entry);
        continue;
      }
      entry.attempts += 1;
      entry.lastError = outcome.summaryText;
      dirty = true;
      if (entry.attempts >= entry.maxAttempts) {
        entry.abandoned = true;
        abandoned += 1;
      } else {
        const idx = Math.min(this.backoffMs.length - 1, entry.attempts - 1);
        entry.nextRetryAt = nowMs + this.backoffMs[idx];
      }
      remaining.push(entry);
    }

    this.entries = remaining;
    if (dirty) {
      this.save();
    }
    return { attempted, accepted, abandoned };
  }
}
