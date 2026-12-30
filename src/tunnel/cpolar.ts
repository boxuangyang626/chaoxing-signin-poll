import { ChildProcess, spawn } from 'child_process';
import { sanitizeCpolarLogLine } from '../utils/redact';
import {
  killProcessTree,
  STREAM_LINE_BUFFER_MAX_BYTES,
  StreamLineBuffer,
  TunnelProvider,
  TunnelStatus,
} from './types';

export interface CpolarTunnelOptions {
  binaryPath?: string;
  maxReconnects?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  spawnImpl?: typeof spawn;
  logger?: (message: string) => void;
}

const DEFAULT_CPOLAR_MAX_RECONNECTS = 3;
const DEFAULT_CPOLAR_BASE_BACKOFF_MS = 3000;
const DEFAULT_CPOLAR_MAX_BACKOFF_MS = 60000;

export function extractCpolarUrl(text: string): string | null {
  const normalized = String(text || '').replace(/\\\//g, '/').replace(/\\"/g, '"');
  const jsonUrlMatches = Array.from(normalized.matchAll(/"Url"\s*:\s*"(https:\/\/[^"\s]+)"/gi)).map((m) => m[1]);
  const validJsonUrls = jsonUrlMatches.filter((u) => !/^https:\/\/www\.cpolar\.com\b/i.test(u));
  if (validJsonUrls.length > 0) {
    return validJsonUrls[validJsonUrls.length - 1].replace(/\/+$/, '');
  }

  const matches = normalized.match(
    /https:\/\/(?!www\.cpolar\.com\b)[a-zA-Z0-9.-]+\.cpolar\.[a-zA-Z]{2,10}/gi
  );
  if (!matches || matches.length === 0) return null;
  return matches[matches.length - 1].replace(/\/+$/, '');
}

export class CpolarTunnelProvider implements TunnelProvider {
  public readonly name = 'cpolar';
  private readonly binaryPath: string;
  private readonly maxReconnects: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly spawnImpl: typeof spawn;
  private readonly logger: (message: string) => void;

  private child: ChildProcess | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private status: TunnelStatus = 'idle';
  private currentUrl: string | null = null;
  private currentPort: number | null = null;
  private reconnectCount = 0;
  private stopping = false;
  private fatalBlocked = false;
  private waiters: Array<(url: string | null) => void> = [];
  private urlListeners: Array<(url: string | null) => void> = [];
  private statusListeners: Array<(status: TunnelStatus, reason?: string) => void> = [];

  constructor(options: CpolarTunnelOptions = {}) {
    this.binaryPath = options.binaryPath || 'cpolar';
    this.maxReconnects = Math.max(0, options.maxReconnects ?? DEFAULT_CPOLAR_MAX_RECONNECTS);
    this.baseBackoffMs = Math.max(50, options.baseBackoffMs ?? DEFAULT_CPOLAR_BASE_BACKOFF_MS);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? DEFAULT_CPOLAR_MAX_BACKOFF_MS);
    this.spawnImpl = options.spawnImpl ?? spawn;
    this.logger = options.logger ?? ((msg) => console.log(msg));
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

  private emitUrlChange(url: string | null): void {
    for (const listener of this.urlListeners) {
      try {
        listener(url);
      } catch {
        // 忽略监听器异常
      }
    }
  }

  private emitStatus(nextStatus: TunnelStatus, reason?: string): void {
    if (this.status === nextStatus && !reason) return;
    this.status = nextStatus;
    for (const listener of this.statusListeners) {
      try {
        listener(nextStatus, reason);
      } catch {
        // 忽略监听器异常
      }
    }
  }

  private resolveWaiters(url: string | null): void {
    const pending = this.waiters.splice(0);
    for (const waiter of pending) {
      waiter(url);
    }
  }

  public start(port: number, waitTimeoutMs = 8000): Promise<string | null> {
    if (this.status === 'online' && this.currentUrl && this.currentPort === port) {
      return Promise.resolve(this.currentUrl);
    }

    if (this.child && this.currentPort !== port) {
      this.stop();
    }

    this.stopping = false;
    this.fatalBlocked = false;
    this.reconnectCount = 0;
    this.currentPort = port;
    this.emitStatus('starting');
    this.spawnProcess(port);

    if (this.fatalBlocked || this.status === 'failed') {
      return Promise.resolve(null);
    }

    if (this.currentUrl && this.status === 'online') {
      return Promise.resolve(this.currentUrl);
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = (url: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const idx = this.waiters.indexOf(finish);
        if (idx >= 0) {
          this.waiters.splice(idx, 1);
        }
        resolve(url);
      };

      const timer = setTimeout(() => {
        finish(this.currentUrl);
      }, Math.max(100, waitTimeoutMs));
      timer.unref?.();

      this.waiters.push(finish);
    });
  }

  private processLogLine(rawLine: string): void {
    const line = rawLine.trim();
    if (!line) return;

    const foundUrl = extractCpolarUrl(line);
    if (foundUrl && foundUrl !== this.currentUrl) {
      this.currentUrl = foundUrl;
      this.reconnectCount = 0;
      this.emitStatus('online');
      this.emitUrlChange(foundUrl);
      this.resolveWaiters(foundUrl);
    }

    if (/(authtoken.*invalid|invalid authtoken|未实名|实名认证|authentication failed)/i.test(line)) {
      const safeLine = sanitizeCpolarLogLine(line);
      this.fatalBlocked = true;
      this.logger(`[tunnel:cpolar] 致命错误，停止重试: ${safeLine}`);
      this.currentUrl = null;
      this.emitUrlChange(null);
      this.emitStatus('failed', safeLine);
      this.resolveWaiters(null);
      if (this.child) {
        const toKill = this.child;
        this.child = null;
        killProcessTree(toKill);
      }
      return;
    }

    const isDebug = /level=debug/i.test(line);
    const isError =
      /level=(error|warn|fatal)/i.test(line) ||
      /(实名|unauthorized|authtoken.*invalid|tunnel.*limit|too many)/i.test(line);
    if (!isError || (isDebug && !/(实名|unauthorized|limit)/i.test(line))) {
      return;
    }
    this.logger(`[tunnel:cpolar] ${sanitizeCpolarLogLine(line)}`);
  }

  private spawnProcess(port: number): void {
    if (this.child || this.stopping || this.fatalBlocked) return;

    let child: ChildProcess;
    try {
      child = this.spawnImpl(this.binaryPath, ['http', '-log=stdout', String(port)], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err: any) {
      const reason = sanitizeCpolarLogLine(err?.message || String(err));
      this.fatalBlocked = true;
      this.logger(`[tunnel:cpolar] 启动失败: ${reason}`);
      this.emitStatus('failed', reason);
      this.resolveWaiters(null);
      return;
    }

    this.child = child;
    const stdoutBuf = new StreamLineBuffer(STREAM_LINE_BUFFER_MAX_BYTES);
    const stderrBuf = new StreamLineBuffer(STREAM_LINE_BUFFER_MAX_BYTES);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (this.child !== child) return;
      for (const line of stdoutBuf.push(chunk)) {
        this.processLogLine(line);
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (this.child !== child) return;
      for (const line of stderrBuf.push(chunk)) {
        this.processLogLine(line);
      }
    });

    child.on('error', (err: any) => {
      if (this.child !== child) return;
      this.child = null;
      const reason = err?.code === 'ENOENT' ? '未检测到 cpolar 命令 (ENOENT)' : sanitizeCpolarLogLine(err?.message || String(err));
      if (err?.code === 'ENOENT') {
        this.fatalBlocked = true;
      }
      this.logger(`[tunnel:cpolar] 进程异常: ${reason}`);
      this.currentUrl = null;
      this.emitUrlChange(null);
      this.emitStatus('failed', reason);
      this.resolveWaiters(null);
    });

    child.on('exit', (code, signal) => {
      if (this.child !== child) return;

      for (const line of stdoutBuf.flush()) {
        this.processLogLine(line);
      }
      for (const line of stderrBuf.flush()) {
        this.processLogLine(line);
      }

      if (this.child !== child) return;
      this.child = null;

      const hadUrl = Boolean(this.currentUrl);
      this.currentUrl = null;
      if (hadUrl) {
        this.emitUrlChange(null);
      }

      if (this.stopping) {
        this.resolveWaiters(null);
        return;
      }

      if (this.fatalBlocked) {
        this.emitStatus('failed', 'cpolar 遇到致命错误');
        this.resolveWaiters(null);
        return;
      }

      if (this.reconnectCount >= this.maxReconnects) {
        const reason = `cpolar 连续重连已达上限 (${this.maxReconnects} 次), exit=${code ?? signal ?? 'unknown'}`;
        this.logger(`[tunnel:cpolar] ${reason}`);
        this.emitStatus('failed', reason);
        this.resolveWaiters(null);
        return;
      }

      const backoffMs = Math.min(this.maxBackoffMs, this.baseBackoffMs * Math.pow(2, this.reconnectCount));
      this.reconnectCount += 1;
      this.emitStatus('reconnecting', `第 ${this.reconnectCount}/${this.maxReconnects} 次重连`);
      this.logger(`[tunnel:cpolar] 隧道断开，${backoffMs}ms 后进行第 ${this.reconnectCount}/${this.maxReconnects} 次重连`);

      if (this.restartTimer) {
        clearTimeout(this.restartTimer);
      }
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (!this.stopping && !this.fatalBlocked && this.currentPort !== null) {
          this.spawnProcess(this.currentPort);
        }
      }, backoffMs);
      this.restartTimer.unref?.();
    });
  }

  public stop(): void {
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const hadUrl = Boolean(this.currentUrl);
    this.currentUrl = null;
    if (hadUrl) {
      this.emitUrlChange(null);
    }
    if (this.child) {
      const toKill = this.child;
      this.child = null;
      killProcessTree(toKill);
    }
    this.emitStatus('stopped');
    this.resolveWaiters(null);
  }
}
