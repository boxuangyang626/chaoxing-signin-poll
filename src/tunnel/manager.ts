import fs from 'fs';
import { resolveRuntimeReadPath } from '../utils/storagePath';
import { CloudflaredTunnelOptions, CloudflaredTunnelProvider } from './cloudflared';
import { CpolarTunnelOptions, CpolarTunnelProvider } from './cpolar';
import { getLocalLanIp, TunnelEndpoint, TunnelProvider, TunnelStatus } from './types';

export type BuiltinTunnelProviderName = 'static' | 'cpolar' | 'cloudflared';

export interface TunnelFailoverEvent {
  fromProvider: string | null;
  toProvider: string | null;
  url: string | null;
  reason: string;
  timestamp: number;
}

export interface TunnelHealthSnapshot {
  activeProvider: string | null;
  activeUrl: string | null;
  isPublic: boolean;
  failoverCount: number;
  lastFailoverAt: number | null;
  lastFailoverReason: string | null;
  providers: Array<{
    name: string;
    status: TunnelStatus;
    url: string | null;
  }>;
}

export interface TunnelManagerOptions {
  providers?: TunnelProvider[];
  providerOrder?: BuiltinTunnelProviderName[];
  staticUrl?: string;
  cpolarOptions?: CpolarTunnelOptions;
  cloudflaredOptions?: CloudflaredTunnelOptions;
  defaultWaitTimeoutMs?: number;
  onFailover?: (event: TunnelFailoverEvent) => void;
  onUrlChange?: (endpoint: TunnelEndpoint) => void;
}

function readStaticHelperPublicUrl(): string | null {
  const publicBaseUrl = String(process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (publicBaseUrl.startsWith('http://') || publicBaseUrl.startsWith('https://')) {
    return publicBaseUrl;
  }

  const envUrl = String(process.env.HELPER_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (envUrl.startsWith('http://') || envUrl.startsWith('https://')) {
    return envUrl;
  }

  try {
    const cfgPath = resolveRuntimeReadPath('helper.json');
    if (!fs.existsSync(cfgPath)) return null;
    const raw = fs.readFileSync(cfgPath, 'utf8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const cfgUrl = String(parsed?.publicUrl || '').trim().replace(/\/+$/, '');
    if (cfgUrl.startsWith('http://') || cfgUrl.startsWith('https://')) {
      return cfgUrl;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * 静态公网地址提供商：读取显式配置、HELPER_PUBLIC_URL 或 helper.json 的 publicUrl。
 */
export class StaticUrlProvider implements TunnelProvider {
  public readonly name = 'static';
  private readonly explicitUrl: string | null;
  private currentUrl: string | null = null;
  private status: TunnelStatus = 'idle';
  private urlListeners: Array<(url: string | null) => void> = [];
  private statusListeners: Array<(status: TunnelStatus, reason?: string) => void> = [];

  constructor(explicitUrl?: string) {
    const normalized = String(explicitUrl || '').trim().replace(/\/+$/, '');
    this.explicitUrl =
      normalized.startsWith('http://') || normalized.startsWith('https://') ? normalized : null;
  }

  public start(_port: number, _waitTimeoutMs?: number): Promise<string | null> {
    void _port;
    void _waitTimeoutMs;
    const resolved = this.explicitUrl ?? readStaticHelperPublicUrl();
    if (!resolved) {
      this.currentUrl = null;
      this.status = 'failed';
      for (const listener of this.statusListeners) {
        try {
          listener('failed', '未配置静态公网 URL');
        } catch {
          // 忽略监听器异常
        }
      }
      return Promise.resolve(null);
    }

    this.currentUrl = resolved;
    this.status = 'online';
    for (const listener of this.statusListeners) {
      try {
        listener('online');
      } catch {
        // 忽略监听器异常
      }
    }
    for (const listener of this.urlListeners) {
      try {
        listener(resolved);
      } catch {
        // 忽略监听器异常
      }
    }
    return Promise.resolve(resolved);
  }

  public stop(): void {
    this.currentUrl = null;
    this.status = 'stopped';
    for (const listener of this.urlListeners) {
      try {
        listener(null);
      } catch {
        // 忽略监听器异常
      }
    }
    for (const listener of this.statusListeners) {
      try {
        listener('stopped');
      } catch {
        // 忽略监听器异常
      }
    }
  }

  public getUrl(): string | null {
    return this.currentUrl;
  }

  public getStatus(): TunnelStatus {
    return this.status;
  }

  public onUrlChange(cb: (url: string | null) => void): void {
    this.urlListeners.push(cb);
  }

  public onStatusChange(cb: (status: TunnelStatus, reason?: string) => void): void {
    this.statusListeners.push(cb);
  }
}

export class TunnelManager {
  private readonly providers: TunnelProvider[];
  private readonly defaultWaitTimeoutMs: number;
  private readonly failoverListeners: Array<(event: TunnelFailoverEvent) => void> = [];
  private readonly urlListeners: Array<(endpoint: TunnelEndpoint) => void> = [];

  private activeProvider: TunnelProvider | null = null;
  private activeUrl: string | null = null;
  private activePort: number | null = null;
  private stopped = false;
  private failoverInProgress = false;
  private failoverCount = 0;
  private lastFailoverAt: number | null = null;
  private lastFailoverReason: string | null = null;

  constructor(options: TunnelManagerOptions = {}) {
    this.defaultWaitTimeoutMs = Math.max(200, options.defaultWaitTimeoutMs ?? 8000);
    if (options.onFailover) {
      this.failoverListeners.push(options.onFailover);
    }
    if (options.onUrlChange) {
      this.urlListeners.push(options.onUrlChange);
    }

    if (Array.isArray(options.providers) && options.providers.length > 0) {
      this.providers = [...options.providers];
    } else {
      const order = options.providerOrder ?? ['static', 'cpolar', 'cloudflared'];
      this.providers = order.map((item) => {
        switch (item) {
          case 'static':
            return new StaticUrlProvider(options.staticUrl);
          case 'cpolar':
            return new CpolarTunnelProvider(options.cpolarOptions);
          case 'cloudflared':
          default:
            return new CloudflaredTunnelProvider(options.cloudflaredOptions);
        }
      });
    }

    this.attachProviderHooks();
  }

  private attachProviderHooks(): void {
    for (const provider of this.providers) {
      provider.onStatusChange?.((status, reason) => {
        if (this.stopped) return;
        if (this.activeProvider === provider && status === 'failed') {
          void this.handleActiveProviderFailure(provider, reason || `${provider.name} 运行中故障`);
        }
      });

      provider.onUrlChange?.((url) => {
        if (this.stopped) return;
        if (this.activeProvider !== provider) return;

        if (url) {
          this.activeUrl = url.replace(/\/+$/, '');
          this.emitUrlChange({
            baseUrl: this.activeUrl,
            isPublic: true,
            provider: provider.name,
          });
          return;
        }

        this.activeUrl = null;
        if (provider.getStatus() === 'failed') {
          void this.handleActiveProviderFailure(provider, `${provider.name} 连接断开并进入失败状态`);
        }
      });
    }
  }

  public onFailover(cb: (event: TunnelFailoverEvent) => void): void {
    this.failoverListeners.push(cb);
  }

  public onUrlChange(cb: (endpoint: TunnelEndpoint) => void): void {
    this.urlListeners.push(cb);
  }

  private emitFailover(event: TunnelFailoverEvent): void {
    this.failoverCount += 1;
    this.lastFailoverAt = event.timestamp;
    this.lastFailoverReason = event.reason;
    for (const listener of this.failoverListeners) {
      try {
        listener(event);
      } catch {
        // 忽略监听器异常
      }
    }
  }

  private emitUrlChange(endpoint: TunnelEndpoint): void {
    for (const listener of this.urlListeners) {
      try {
        listener(endpoint);
      } catch {
        // 忽略监听器异常
      }
    }
  }

  private async tryStartProvider(
    provider: TunnelProvider,
    port: number,
    waitTimeoutMs: number
  ): Promise<string | null> {
    try {
      const url = await provider.start(port, waitTimeoutMs);
      if (this.stopped) {
        provider.stop();
        return null;
      }
      if (url && (url.startsWith('http://') || url.startsWith('https://'))) {
        return url.replace(/\/+$/, '');
      }
      if (provider.getStatus() !== 'failed' && provider.getStatus() !== 'stopped') {
        provider.stop();
      }
      return null;
    } catch {
      if (provider.getStatus() !== 'failed' && provider.getStatus() !== 'stopped') {
        try {
          provider.stop();
        } catch {
          // 忽略清理异常
        }
      }
      return null;
    }
  }

  /**
   * 按序探测可用隧道提供商，主 Provider 启动失败或超时自动无缝切换下一个备用 Provider。
   */
  public async ensurePublicUrl(port: number, waitTimeoutMs?: number): Promise<string | null> {
    this.activePort = port;
    this.stopped = false;
    const timeout = Math.max(200, waitTimeoutMs ?? this.defaultWaitTimeoutMs);

    if (this.activeProvider && this.activeProvider.getStatus() === 'online') {
      const liveUrl = this.activeProvider.getUrl();
      if (liveUrl) {
        this.activeUrl = liveUrl.replace(/\/+$/, '');
        return this.activeUrl;
      }
    }

    let firstFailedProvider: string | null = null;
    for (const provider of this.providers) {
      if (this.stopped) return null;

      const url = await this.tryStartProvider(provider, port, timeout);
      if (url) {
        this.activeProvider = provider;
        this.activeUrl = url;
        if (firstFailedProvider) {
          this.emitFailover({
            fromProvider: firstFailedProvider,
            toProvider: provider.name,
            url,
            reason: `启动探测阶段 ${firstFailedProvider} 不可用，已切换至 ${provider.name}`,
            timestamp: Date.now(),
          });
        }
        this.emitUrlChange({
          baseUrl: url,
          isPublic: true,
          provider: provider.name,
        });
        return url;
      }

      if (!firstFailedProvider) {
        firstFailedProvider = provider.name;
      }
    }

    this.activeProvider = null;
    this.activeUrl = null;
    return null;
  }

  /**
   * 运行中活跃 Provider 进入 failed 时，自动热备切换至下一个可用候选 Provider。
   */
  private async handleActiveProviderFailure(failedProvider: TunnelProvider, reason: string): Promise<void> {
    if (this.stopped || this.failoverInProgress || this.activePort === null) {
      return;
    }

    this.failoverInProgress = true;
    const port = this.activePort;

    try {
      this.activeProvider = null;
      this.activeUrl = null;

      const failedIdx = this.providers.indexOf(failedProvider);
      const candidates =
        failedIdx >= 0
          ? [...this.providers.slice(failedIdx + 1), ...this.providers.slice(0, failedIdx)]
          : this.providers.filter((p) => p !== failedProvider);

      for (const candidate of candidates) {
        if (this.stopped) return;
        const url = await this.tryStartProvider(candidate, port, this.defaultWaitTimeoutMs);
        if (url) {
          this.activeProvider = candidate;
          this.activeUrl = url;
          this.emitFailover({
            fromProvider: failedProvider.name,
            toProvider: candidate.name,
            url,
            reason,
            timestamp: Date.now(),
          });
          this.emitUrlChange({
            baseUrl: url,
            isPublic: true,
            provider: candidate.name,
          });
          return;
        }
      }

      this.emitFailover({
        fromProvider: failedProvider.name,
        toProvider: null,
        url: null,
        reason: `${reason}（无可用备用隧道，已回退 LAN）`,
        timestamp: Date.now(),
      });
      this.emitUrlChange(this.getEndpoint(port));
    } finally {
      this.failoverInProgress = false;
    }
  }

  public getEndpoint(port?: number): TunnelEndpoint {
    const resolvedPort = port ?? this.activePort ?? 5055;
    if (this.activeProvider && this.activeProvider.getStatus() === 'online') {
      const url = this.activeProvider.getUrl() || this.activeUrl;
      if (url && (url.startsWith('http://') || url.startsWith('https://'))) {
        return {
          baseUrl: url.replace(/\/+$/, ''),
          isPublic: true,
          provider: this.activeProvider.name,
        };
      }
    }

    return {
      baseUrl: `http://${getLocalLanIp()}:${resolvedPort}`,
      isPublic: false,
      provider: 'lan',
    };
  }

  public getHealthSnapshot(): TunnelHealthSnapshot {
    const activeOnline = Boolean(
      this.activeProvider &&
      this.activeProvider.getStatus() === 'online' &&
      (this.activeProvider.getUrl() || this.activeUrl)
    );
    const activeUrl = activeOnline ? (this.activeProvider?.getUrl() || this.activeUrl) : null;

    return {
      activeProvider: activeOnline ? this.activeProvider?.name || null : null,
      activeUrl,
      isPublic: activeOnline,
      failoverCount: this.failoverCount,
      lastFailoverAt: this.lastFailoverAt,
      lastFailoverReason: this.lastFailoverReason,
      providers: this.providers.map((p) => ({
        name: p.name,
        status: p.getStatus(),
        url: p.getUrl(),
      })),
    };
  }

  public stop(): void {
    this.stopped = true;
    this.activeProvider = null;
    this.activeUrl = null;
    for (const provider of this.providers) {
      try {
        provider.stop();
      } catch {
        // 忽略单个 Provider 停止异常
      }
    }
  }
}
