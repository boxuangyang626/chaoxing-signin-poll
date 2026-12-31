import { ChildProcess, spawn } from 'child_process';
import { randomBytes } from 'crypto';
import fs from 'fs';
import http, { IncomingMessage, ServerResponse } from 'http';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { parseChaoxingQRCode, ParsedChaoxingQRCode } from '../protocol/actions/qrcode';
import {
  StaticUrlProvider,
  TunnelFailoverEvent,
  TunnelHealthSnapshot,
  TunnelManager,
} from '../tunnel/manager';
import { TunnelEndpoint } from '../tunnel/types';
import { sanitizeCpolarLogLine } from '../utils/redact';
import { getRepoRootDir, resolveRuntimeReadPath } from '../utils/storagePath';
import {
  buildCommonSecurityHeaders,
  getDefaultSignTypeLabel,
  renderCompletedPageHtml,
  renderInvalidPageHtml,
} from './pages/common';
import { renderDemoQrPageHtml } from './pages/demoQr';
import { renderGesturePageHtml } from './pages/gesture';
import { renderPasswordPageHtml } from './pages/password';
import { renderPhotoPageHtml } from './pages/photo';
import { renderQrPageHtml } from './pages/qr';
import {
  CreateHelperTaskInput,
  HelperSignResult,
  HelperTask,
  HelperTaskKind,
  HelperTaskStore,
  HelperTunnelMode,
  isValidImageMagicBytes,
  validateGestureCode,
} from './taskStore';

export {
  CreateHelperTaskInput,
  getDefaultSignTypeLabel,
  HelperSignResult,
  HelperTaskKind,
  HelperTunnelMode,
  isValidImageMagicBytes,
  parseChaoxingQRCode,
  ParsedChaoxingQRCode,
  validateGestureCode,
};

interface HelperFileConfig {
  port?: number;
  host?: string;
  publicUrl?: string;
  tunnelMode?: HelperTunnelMode;
}

interface RateBucket {
  general: number[];
  submit: number[];
  lastSeen: number;
}

const DEFAULT_HELPER_PORT = 5055;
const DEFAULT_HELPER_HOST = '127.0.0.1';
const MAX_QR_BODY_BYTES = 64 * 1024;
const MAX_PHOTO_BODY_BYTES = 5 * 1024 * 1024;
const MAX_PREAUTH_BODY_BYTES = 64 * 1024;
const BODY_READ_TIMEOUT_MS = 15000;
const CPOLAR_LOG_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CPOLAR_MAX_RECONNECTS = 5;
const CPOLAR_LINE_BUFFER_MAX_BYTES = 64 * 1024;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_GENERAL = 120;
const RATE_LIMIT_MAX_SUBMIT = 25;
const DEFAULT_MAX_RATE_BUCKETS = 2000;

export function isLoopbackAddress(address?: string | null): boolean {
  const normalized = String(address || '').trim().toLowerCase();
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === '::ffff:127.0.0.1';
}

export function isPrivateOrLoopbackAddress(address?: string | null): boolean {
  const raw = String(address || '').trim().toLowerCase();
  if (!raw) return false;
  if (isLoopbackAddress(raw)) return true;
  const v4 = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
  if (
    /^127\./.test(v4) ||
    /^10\./.test(v4) ||
    /^192\.168\./.test(v4) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(v4)
  ) {
    return true;
  }
  if (/^f[cd][0-9a-f]{2}:/.test(raw) || /^fe[89ab][0-9a-f]:/.test(raw)) {
    return true;
  }
  return false;
}

/**
 * B2: 当直连来源为本地回环或内网反代（如 cpolar/nginx/InstaBox 容器网关）时解析 X-Forwarded-For，
 * 并优先取最右非回环且非私网 IP（避免客户端伪造前置 XFF 绕过限流，也避免云端反代共享单桶）；
 * 公网直连一律以 remoteAddress 为准。
 */
export function resolveClientIp(
  remoteAddress?: string | null,
  xForwardedFor?: string | string[] | null
): string {
  const remote = String(remoteAddress || '').trim() || 'unknown';
  if (!isPrivateOrLoopbackAddress(remote)) {
    return remote;
  }
  const rawXff = Array.isArray(xForwardedFor) ? xForwardedFor.join(',') : String(xForwardedFor || '');
  const parts = rawXff
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    return remote;
  }
  for (let i = parts.length - 1; i >= 0; i--) {
    if (!isPrivateOrLoopbackAddress(parts[i])) {
      return parts[i];
    }
  }
  for (let i = parts.length - 1; i >= 0; i--) {
    if (!isLoopbackAddress(parts[i])) {
      return parts[i];
    }
  }
  return parts[parts.length - 1];
}

/**
 * B4: cpolar stdout/stderr 逐行缓冲解析器，消除 URL 跨 chunk 截断漏匹，并限制单缓冲最大 64 KB 防 OOM。
 */
export class CpolarStreamLineBuffer {
  private buf = '';
  private readonly maxBytes: number;

  constructor(maxBytes = CPOLAR_LINE_BUFFER_MAX_BYTES) {
    this.maxBytes = Math.max(1024, maxBytes);
  }

  public push(chunk: Buffer | string): string[] {
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
    if (!text) return [];
    this.buf += text;

    const lines: string[] = [];
    let newlineIdx = this.buf.indexOf('\n');
    while (newlineIdx >= 0) {
      const line = this.buf.slice(0, newlineIdx).replace(/\r$/, '');
      lines.push(line);
      this.buf = this.buf.slice(newlineIdx + 1);
      newlineIdx = this.buf.indexOf('\n');
    }

    if (Buffer.byteLength(this.buf, 'utf8') > this.maxBytes) {
      const trimmed = Buffer.from(this.buf, 'utf8');
      this.buf = trimmed.subarray(trimmed.length - this.maxBytes).toString('utf8');
    }
    return lines;
  }

  public flush(): string[] {
    if (!this.buf) return [];
    const remaining = this.buf.replace(/\r$/, '');
    this.buf = '';
    return remaining ? [remaining] : [];
  }

  public getBufferedLength(): number {
    return Buffer.byteLength(this.buf, 'utf8');
  }
}

export function getQrDecoderAssetPath(): string {
  const repoRoot = getRepoRootDir();
  const candidates = [
    path.resolve(__dirname, './assets/qr-decoder.min.js'),
    path.resolve(__dirname, '../assets/qr-decoder.min.js'),
    path.join(repoRoot, 'dist', 'assets', 'qr-decoder.min.js'),
    path.join(repoRoot, 'build', 'assets', 'qr-decoder.min.js'),
    path.join(repoRoot, 'build', 'src', 'assets', 'qr-decoder.min.js'),
    path.join(repoRoot, 'src', 'assets', 'qr-decoder.min.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function readHelperFileConfig(): HelperFileConfig {
  try {
    const cfgPath = resolveRuntimeReadPath('helper.json');
    if (!fs.existsSync(cfgPath)) return {};
    const raw = fs.readFileSync(cfgPath, 'utf8').trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function extractCpolarHttpsUrl(text: string): string | null {
  const normalized = String(text || '').replace(/\\\//g, '/').replace(/\\"/g, '"');
  const jsonUrlMatches = Array.from(normalized.matchAll(/"Url"\s*:\s*"(https:\/\/[^"\s]+)"/gi)).map((m) => m[1]);
  const validJsonUrls = jsonUrlMatches.filter((u) => !/^https:\/\/www\.cpolar\.com\b/i.test(u));
  if (validJsonUrls.length > 0) {
    return validJsonUrls[validJsonUrls.length - 1].replace(/\/+$/, '');
  }

  const matches = normalized.match(
    /https:\/\/(?!www\.cpolar\.com\b)[a-zA-Z0-9.-]+\.(?:cpolar\.[a-zA-Z]{2,10}|trycloudflare\.com|ngrok-free\.app|pinggy\.link)/g
  );
  if (!matches || matches.length === 0) return null;
  return matches[matches.length - 1].replace(/\/+$/, '');
}

export function readCpolarPublicUrl(): string | null {
  try {
    const logPath = resolveRuntimeReadPath('cpolar.log');
    if (!fs.existsSync(logPath)) return null;
    const stat = fs.statSync(logPath);
    if (Date.now() - stat.mtimeMs > CPOLAR_LOG_MAX_AGE_MS) return null;
    const content = fs.readFileSync(logPath, 'utf8');
    return extractCpolarHttpsUrl(content);
  } catch {
    return null;
  }
}

function getLocalLanIp(): string {
  const interfaces = os.networkInterfaces();
  const candidates: string[] = [];
  for (const list of Object.values(interfaces)) {
    if (!list) continue;
    for (const item of list) {
      if (item.family === 'IPv4' && !item.internal) {
        candidates.push(item.address);
      }
    }
  }
  const preferred =
    candidates.find((ip) => ip.startsWith('192.168.')) ||
    candidates.find((ip) => ip.startsWith('10.')) ||
    candidates.find((ip) => /^172\.(1[6-9]|2\d|3[01])\./.test(ip));
  return preferred || candidates[0] || '127.0.0.1';
}

export function resolveHelperBaseUrl(
  port: number,
  livePublicUrl?: string | null,
  skipCpolarLog = false
): { baseUrl: string; isPublic: boolean; source: string } {
  const publicBaseUrl = String(process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (publicBaseUrl.startsWith('http://') || publicBaseUrl.startsWith('https://')) {
    return { baseUrl: publicBaseUrl, isPublic: true, source: 'env' };
  }

  const envUrl = String(process.env.HELPER_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (envUrl.startsWith('http://') || envUrl.startsWith('https://')) {
    return { baseUrl: envUrl, isPublic: true, source: 'env' };
  }

  if (livePublicUrl && (livePublicUrl.startsWith('http://') || livePublicUrl.startsWith('https://'))) {
    return { baseUrl: livePublicUrl.replace(/\/+$/, ''), isPublic: true, source: 'cpolar' };
  }

  if (!skipCpolarLog) {
    const cpolarUrl = readCpolarPublicUrl();
    if (cpolarUrl) {
      return { baseUrl: cpolarUrl, isPublic: true, source: 'cpolar.log' };
    }
  }

  const fileConfig = readHelperFileConfig();
  const cfgUrl = String(fileConfig.publicUrl || '').trim().replace(/\/+$/, '');
  if (cfgUrl.startsWith('http://') || cfgUrl.startsWith('https://')) {
    return { baseUrl: cfgUrl, isPublic: true, source: 'helper.json' };
  }

  return {
    baseUrl: `http://${getLocalLanIp()}:${port}`,
    isPublic: false,
    source: 'lan',
  };
}

function sendJson(res: ServerResponse, statusCode: number, data: Record<string, any>) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    ...buildCommonSecurityHeaders(),
  });
  res.end(body);
}

function sendHtml(res: ServerResponse, statusCode: number, html: string, cspNonce?: string) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    ...buildCommonSecurityHeaders(cspNonce),
  });
  res.end(html);
}

class BodyTooLargeError extends Error {
  public readonly statusCode = 413;
  constructor(message = '请求数据过大') {
    super(message);
  }
}

class BadJsonBodyError extends Error {
  public readonly statusCode = 400;
  constructor(message = '请求体格式错误') {
    super(message);
  }
}

function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    const timer = setTimeout(() => {
      req.destroy();
      finishReject(new BadJsonBodyError('请求体读取超时'));
    }, BODY_READ_TIMEOUT_MS);
    timer.unref?.();

    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        finishReject(new BodyTooLargeError('请求数据过大'));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new BadJsonBodyError('请求体格式错误'));
      }
    });

    req.on('aborted', () => finishReject(new BadJsonBodyError('请求连接已中断')));
    req.on('error', (err) => finishReject(err));
  });
}

function renderActiveTaskPage(task: HelperTask, nonce: string): string {
  switch (task.kind) {
    case 'gesture':
      return renderGesturePageHtml(task, nonce);
    case 'photo':
      return renderPhotoPageHtml(task, nonce);
    case 'password':
      return renderPasswordPageHtml(task, nonce);
    case 'qr':
    default:
      return renderQrPageHtml(task, nonce);
  }
}

/**
 * B11: 安全回收隧道子进程树（Windows 下通过 taskkill /T /F 兜底防孤儿进程残留）
 */
export function killProcessTree(child: ChildProcess | null | undefined): void {
  if (!child) return;
  const pid = child.pid;
  try {
    child.kill();
  } catch {
    // 忽略 kill 异常
  }
  if (process.platform === 'win32' && pid && Number.isInteger(pid) && pid > 0) {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.unref?.();
    } catch {
      // 忽略 taskkill 调用失败
    }
  }
}

export class SignHelperServer {
  private server: http.Server | null = null;
  private readonly taskStore = new HelperTaskStore();
  private port: number;
  private host: string;
  private tunnelMode: HelperTunnelMode;
  private readonly maxRateBuckets: number;
  private started = false;
  private embeddedMode = false;
  private stopping = false;
  private assetCache: Buffer | null = null;
  private assetGzipCache: Buffer | null = null;
  private cpolarProcess: ChildProcess | null = null;
  private cpolarRestartTimer: NodeJS.Timeout | null = null;
  private cpolarReconnectCount = 0;
  private cpolarFatalBlocked = false;
  private expirySweepTimer: NodeJS.Timeout | null = null;
  private exitHookRegistered = false;
  private livePublicUrl: string | null = null;
  private activeTunnelSource: string | null = null;
  private managedCpolarStarted = false;
  private publicUrlWaiters: Array<(url: string | null) => void> = [];
  private ipRateBuckets = new Map<string, RateBucket>();
  private readonly tunnelManager: TunnelManager | null;
  private readonly explicitPublicUrl: string | null;
  private readonly onTunnelFailoverCb?: (event: TunnelFailoverEvent) => void;
  private readonly onTunnelUrlChangeCb?: (endpoint: TunnelEndpoint) => void;

  constructor(
    port?: number,
    options?: {
      host?: string;
      tunnelMode?: HelperTunnelMode;
      maxRateBuckets?: number;
      publicBaseUrl?: string;
      tunnelManager?: TunnelManager;
      useTunnelManager?: boolean;
      onTunnelFailover?: (event: TunnelFailoverEvent) => void;
      onTunnelUrlChange?: (endpoint: TunnelEndpoint) => void;
    }
  ) {
    const fileConfig = readHelperFileConfig();
    const envPort = Number(process.env.HELPER_PORT);
    this.port = port || (Number.isFinite(envPort) && envPort > 0 ? envPort : fileConfig.port || DEFAULT_HELPER_PORT);
    const envHost = String(process.env.HELPER_HOST || '').trim();
    this.host = options?.host || envHost || fileConfig.host || DEFAULT_HELPER_HOST;
    const envMode = String(process.env.HELPER_TUNNEL_MODE || '').trim().toLowerCase();
    const rawMode =
      options?.tunnelMode ||
      (envMode === 'on-demand' || envMode === 'always' ? envMode : fileConfig.tunnelMode);
    this.tunnelMode = rawMode === 'on-demand' ? 'on-demand' : 'always';
    this.maxRateBuckets = Math.max(10, options?.maxRateBuckets ?? DEFAULT_MAX_RATE_BUCKETS);
    const rawExplicit = String(options?.publicBaseUrl || '').trim().replace(/\/+$/, '');
    this.explicitPublicUrl =
      rawExplicit.startsWith('http://') || rawExplicit.startsWith('https://') ? rawExplicit : null;
    this.onTunnelFailoverCb = options?.onTunnelFailover;
    this.onTunnelUrlChangeCb = options?.onTunnelUrlChange;

    const enableTunnelManager = options?.useTunnelManager ?? true;
    const staticUrlOverride = this.explicitPublicUrl || fileConfig.publicUrl;
    if (options?.tunnelManager) {
      this.tunnelManager = options.tunnelManager;
    } else if (enableTunnelManager) {
      this.tunnelManager = new TunnelManager({
        providerOrder: ['static', 'cpolar', 'cloudflared'],
        staticUrl: staticUrlOverride,
      });
    } else {
      this.tunnelManager = null;
    }

    if (this.tunnelManager) {
      this.tunnelManager.onFailover((event) => {
        if (event.url && event.toProvider) {
          this.livePublicUrl = event.url;
          this.activeTunnelSource = event.toProvider;
          console.log(
            `[代签穿透] 隧道自动热备切换: ${event.fromProvider || 'none'} -> ${event.toProvider} (${event.url})`
          );
        } else {
          this.livePublicUrl = null;
          this.activeTunnelSource = null;
          console.log(`[代签穿透] 隧道故障降级: ${event.reason}`);
        }
        try {
          this.onTunnelFailoverCb?.(event);
        } catch {
          // 忽略外部回调异常
        }
      });

      this.tunnelManager.onUrlChange((endpoint) => {
        if (endpoint.isPublic) {
          this.livePublicUrl = endpoint.baseUrl;
          this.activeTunnelSource = endpoint.provider;
        } else {
          this.livePublicUrl = null;
          this.activeTunnelSource = null;
        }
        try {
          this.onTunnelUrlChangeCb?.(endpoint);
        } catch {
          // 忽略外部回调异常
        }
      });
    }
  }

  public getPort(): number {
    return this.port;
  }

  public getHost(): string {
    return this.host;
  }

  public getTunnelMode(): HelperTunnelMode {
    return this.tunnelMode;
  }

  public isStarted(): boolean {
    return this.started;
  }

  public isEmbeddedMode(): boolean {
    return this.embeddedMode;
  }

  /**
   * 云端单端口托管模式：不单独监听 5055 端口，由看板服务统一转发代签路由，
   * 但仍开启 started 状态与任务过期定时清扫，确保二维码/签到码/手势/拍照远程代签全链路可用。
   */
  public enableEmbeddedMode(): void {
    this.stopping = false;
    this.started = true;
    this.embeddedMode = true;
    if (!this.expirySweepTimer) {
      this.expirySweepTimer = setInterval(() => this.cleanupExpiredTasks(), 15000);
      this.expirySweepTimer.unref?.();
    }
  }

  public getRateBucketCountForTest(): number {
    return this.ipRateBuckets.size;
  }

  public getPublicEndpoint(): { baseUrl: string; isPublic: boolean; source: string } {
    if (this.explicitPublicUrl) {
      return {
        baseUrl: this.explicitPublicUrl,
        isPublic: true,
        source: 'static',
      };
    }
    if (this.tunnelManager) {
      const managed = this.tunnelManager.getEndpoint(this.port);
      if (managed.isPublic) {
        return {
          baseUrl: managed.baseUrl,
          isPublic: true,
          source: managed.provider,
        };
      }
    }
    const resolved = resolveHelperBaseUrl(this.port, this.livePublicUrl, this.managedCpolarStarted);
    if (resolved.isPublic && resolved.source === 'cpolar' && this.activeTunnelSource) {
      return {
        ...resolved,
        source: this.activeTunnelSource,
      };
    }
    return resolved;
  }

  public getTunnelHealth(): TunnelHealthSnapshot | null {
    if (!this.tunnelManager) {
      return null;
    }
    return this.tunnelManager.getHealthSnapshot();
  }

  public ensurePublicTunnel(waitTimeoutMs = 15000): Promise<string | null> {
    return this.startCpolarTunnel(waitTimeoutMs);
  }

  public startCpolarTunnel(waitTimeoutMs = 6000): Promise<string | null> {
    const envPublicBase = String(process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
    const skipTunnel =
      process.env.HELPER_SKIP_TUNNEL === '1' ||
      Boolean(envPublicBase) ||
      Boolean(this.explicitPublicUrl);
    if (skipTunnel) {
      const staticProvider = new StaticUrlProvider(this.explicitPublicUrl || envPublicBase || undefined);
      return staticProvider.start(this.port, waitTimeoutMs).then((url) => {
        if (url) {
          this.livePublicUrl = url;
          this.activeTunnelSource = 'static';
          console.log(`[代签穿透] 已启用静态公网地址 (static，跳过隧道子进程): ${url}`);
        }
        return url;
      });
    }

    if (this.tunnelManager) {
      this.stopping = false;
      this.managedCpolarStarted = true;
      if (!this.exitHookRegistered) {
        this.exitHookRegistered = true;
        process.once('exit', () => this.stop());
      }
      return this.tunnelManager.ensurePublicUrl(this.port, waitTimeoutMs).then((url) => {
        if (url) {
          const ep = this.tunnelManager?.getEndpoint(this.port);
          this.livePublicUrl = url;
          this.activeTunnelSource = ep?.provider || 'tunnel';
          console.log(`[代签穿透] 公网 HTTPS 已就绪 (${this.activeTunnelSource}): ${url}`);
        }
        return url;
      });
    }

    const existing = resolveHelperBaseUrl(this.port, this.livePublicUrl, this.managedCpolarStarted);
    if (existing.isPublic && (existing.source === 'env' || existing.source === 'helper.json')) {
      return Promise.resolve(existing.baseUrl);
    }

    if (this.livePublicUrl) {
      return Promise.resolve(this.livePublicUrl);
    }

    if (this.cpolarFatalBlocked) {
      return Promise.resolve(null);
    }

    this.stopping = false;
    this.spawnCpolarProcess();

    return new Promise((resolve) => {
      if (this.livePublicUrl) {
        resolve(this.livePublicUrl);
        return;
      }
      let done = false;
      const finish = (url: string | null) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          const idx = this.publicUrlWaiters.indexOf(finish);
          if (idx >= 0) {
            this.publicUrlWaiters.splice(idx, 1);
          }
          resolve(url);
        }
      };
      const timer = setTimeout(() => finish(this.livePublicUrl), waitTimeoutMs);
      timer.unref?.();
      this.publicUrlWaiters.push(finish);
    });
  }

  private processCpolarLine(rawLine: string): void {
    const line = rawLine.trim();
    if (!line) return;

    const foundUrl = extractCpolarHttpsUrl(line);
    if (foundUrl && foundUrl !== this.livePublicUrl) {
      this.livePublicUrl = foundUrl;
      this.cpolarReconnectCount = 0;
      console.log(`[代签穿透] cpolar 公网 HTTPS 已就绪: ${foundUrl}`);
      const waiters = this.publicUrlWaiters.splice(0);
      for (const cb of waiters) cb(foundUrl);
    }

    if (/(authtoken.*invalid|invalid authtoken|未实名|实名认证)/i.test(line)) {
      this.cpolarFatalBlocked = true;
    }
    const isDebug = /level=debug/i.test(line);
    const isError =
      /level=(error|warn|fatal)/i.test(line) ||
      /(实名|unauthorized|authtoken.*invalid|tunnel.*limit|too many)/i.test(line);
    if (!isError || (isDebug && !/(实名|unauthorized|limit)/i.test(line))) return;
    const safeLine = sanitizeCpolarLogLine(line);
    console.log(`[cpolar] ${safeLine}`);
  }

  private spawnCpolarProcess(): void {
    if (this.cpolarProcess || this.stopping || this.cpolarFatalBlocked) return;

    let child: ChildProcess;
    try {
      child = spawn('cpolar', ['http', '-log=stdout', String(this.port)], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err: any) {
      console.log(`[代签穿透] 未能启动 cpolar：${err?.message || err}`);
      return;
    }

    this.cpolarProcess = child;
    this.managedCpolarStarted = true;
    if (!this.exitHookRegistered) {
      this.exitHookRegistered = true;
      process.once('exit', () => this.stop());
    }

    const stdoutLineBuf = new CpolarStreamLineBuffer(CPOLAR_LINE_BUFFER_MAX_BYTES);
    const stderrLineBuf = new CpolarStreamLineBuffer(CPOLAR_LINE_BUFFER_MAX_BYTES);

    child.stdout?.on('data', (chunk: Buffer) => {
      for (const line of stdoutLineBuf.push(chunk)) {
        this.processCpolarLine(line);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      for (const line of stderrLineBuf.push(chunk)) {
        this.processCpolarLine(line);
      }
    });

    child.on('error', (err: any) => {
      this.cpolarProcess = null;
      if (err?.code === 'ENOENT') {
        this.cpolarFatalBlocked = true;
        console.log('[代签穿透] 未检测到 cpolar 命令，代签链接暂仅支持局域网访问');
      } else {
        console.log(`[代签穿透] cpolar 启动异常: ${err?.message || err}`);
      }
      const waiters = this.publicUrlWaiters.splice(0);
      for (const cb of waiters) cb(null);
    });

    child.on('exit', () => {
      for (const line of stdoutLineBuf.flush()) {
        this.processCpolarLine(line);
      }
      for (const line of stderrLineBuf.flush()) {
        this.processCpolarLine(line);
      }
      this.cpolarProcess = null;
      this.livePublicUrl = null;
      if (this.stopping || this.cpolarFatalBlocked) {
        const waiters = this.publicUrlWaiters.splice(0);
        for (const cb of waiters) cb(null);
        return;
      }
      if (this.cpolarReconnectCount >= CPOLAR_MAX_RECONNECTS) {
        console.log(`[代签穿透] cpolar 连续重连已达上限 (${CPOLAR_MAX_RECONNECTS} 次)，暂停自动重连`);
        const waiters = this.publicUrlWaiters.splice(0);
        for (const cb of waiters) cb(null);
        return;
      }
      const backoffMs = Math.min(160000, 10000 * Math.pow(2, this.cpolarReconnectCount));
      this.cpolarReconnectCount += 1;
      console.log(
        `[代签穿透] cpolar 隧道已断开，${Math.round(backoffMs / 1000)} 秒后第 ${this.cpolarReconnectCount}/${CPOLAR_MAX_RECONNECTS} 次重连...`
      );
      if (this.cpolarRestartTimer) clearTimeout(this.cpolarRestartTimer);
      this.cpolarRestartTimer = setTimeout(() => {
        this.cpolarRestartTimer = null;
        this.spawnCpolarProcess();
      }, backoffMs);
      this.cpolarRestartTimer.unref?.();
    });
  }

  public async handleExternalRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      await this.handleRequest(req, res);
    } catch (err: any) {
      if (err instanceof BodyTooLargeError) {
        if (!res.headersSent) sendJson(res, 413, { ok: false, message: '请求数据过大' });
        return;
      }
      if (err instanceof BadJsonBodyError) {
        if (!res.headersSent) sendJson(res, 400, { ok: false, message: err.message });
        return;
      }
      console.error('[代签服务内部异常]', err?.message || err);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, message: '服务端处理异常，请稍后重试' });
      }
    }
  }

  public getActiveTasksSnapshot(): Array<{
    token: string;
    kind: HelperTaskKind;
    title: string;
    courseName?: string;
    signTypeLabel: string;
    createdAt: number;
    expiresAt: number;
    helpPath: string;
    numberCount?: number;
  }> {
    this.cleanupExpiredTasks();
    return this.taskStore.listActiveTasks().map((task) => ({
      token: task.token,
      kind: task.kind,
      title: task.title,
      courseName: task.title,
      signTypeLabel: task.signType || getDefaultSignTypeLabel(task.kind),
      createdAt: task.createdAt,
      expiresAt: task.expiresAt,
      helpPath: `/help?token=${task.token}`,
      numberCount: task.codeLength,
    }));
  }

  public async submitActiveTask(params: {
    taskToken?: string;
    kind: 'qr' | 'gesture' | 'password';
    qrText?: string;
    gestureCode?: string;
    signCode?: string;
  }): Promise<{ matched: boolean; ok: boolean; message: string; detail?: string }> {
    this.cleanupExpiredTasks();
    let task: HelperTask | undefined;
    if (params.taskToken) {
      const candidate = this.taskStore.get(params.taskToken.trim());
      if (candidate && candidate.kind === params.kind) {
        task = candidate;
      }
    } else {
      const active = this.taskStore.listActiveTasks();
      task = active.find((t) => t.kind === params.kind);
    }

    if (!task) {
      return { matched: false, ok: false, message: '未找到匹配的活跃代签任务' };
    }
    if (task.used) {
      return { matched: true, ok: true, message: task.resultMessage || '该签到任务已完成，无需重复提交' };
    }
    if (Date.now() > task.expiresAt) {
      this.taskStore.notifyTerminal(task, 'expired');
      return { matched: true, ok: false, message: '该代签任务已过期' };
    }
    if (task.attempts >= task.maxAttempts) {
      this.taskStore.notifyTerminal(task, 'exhausted');
      return { matched: true, ok: false, message: '该代签任务尝试次数已达上限' };
    }
    if (task.submitting) {
      return { matched: true, ok: false, message: '正在提交签到，请稍等 1 秒…' };
    }

    if (params.kind === 'qr') {
      const parsedQr = parseChaoxingQRCode(String(params.qrText || ''));
      if (!parsedQr || (!parsedQr.enc && !parsedQr.code)) {
        return { matched: true, ok: false, message: '未识别到有效签到二维码参数（enc / code）' };
      }
      if (!task.onSignQR) {
        return { matched: true, ok: false, message: '当前任务未绑定二维码签到处理器' };
      }
      task.attempts += 1;
      task.submitting = true;
      try {
        const res = await task.onSignQR(parsedQr.enc || '', parsedQr);
        if (res.ok) {
          task.used = true;
          task.resultMessage = res.message;
        } else if (task.attempts >= task.maxAttempts) {
          this.taskStore.notifyTerminal(task, 'exhausted');
        }
        return { matched: true, ok: res.ok, message: res.message, detail: `任务：${task.title}` };
      } finally {
        task.submitting = false;
      }
    }

    if (params.kind === 'gesture') {
      const validation = validateGestureCode(params.gestureCode);
      if (!validation.valid) {
        return { matched: true, ok: false, message: validation.message || '手势码格式无效' };
      }
      if (!task.onSignGesture) {
        return { matched: true, ok: false, message: '当前任务未绑定手势签到处理器' };
      }
      task.submitting = true;
      try {
        const res = await task.onSignGesture(validation.normalized);
        if (res.ok) {
          task.used = true;
          task.resultMessage = res.message;
        } else {
          this.taskStore.bumpAttemptAndCheckExhaust(task);
        }
        return { matched: true, ok: res.ok, message: res.message, detail: `任务：${task.title}` };
      } finally {
        task.submitting = false;
      }
    }

    const code = String(params.signCode || '').trim();
    if (!code) {
      return { matched: true, ok: false, message: '签到码不能为空' };
    }
    if (task.codeLength && task.codeLength > 0 && code.length !== task.codeLength) {
      return {
        matched: true,
        ok: false,
        message: `签到码应为 ${task.codeLength} 位（当前输入了 ${code.length} 位）`,
      };
    }
    if (!task.onSignPassword) {
      return { matched: true, ok: false, message: '当前任务未绑定签到码处理器' };
    }
    task.attempts += 1;
    task.submitting = true;
    try {
      const res = await task.onSignPassword(code);
      if (res.ok) {
        task.used = true;
        task.resultMessage = res.message;
      } else if (task.attempts >= task.maxAttempts) {
        this.taskStore.notifyTerminal(task, 'exhausted');
      }
      return { matched: true, ok: res.ok, message: res.message, detail: `任务：${task.title}` };
    } finally {
      task.submitting = false;
    }
  }

  public start(): Promise<boolean> {
    if (this.started) return Promise.resolve(true);

    return new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        this.handleRequest(req, res).catch((err: any) => {
          if (err instanceof BodyTooLargeError) {
            if (!res.headersSent) sendJson(res, 413, { ok: false, message: '请求数据过大' });
            return;
          }
          if (err instanceof BadJsonBodyError) {
            if (!res.headersSent) sendJson(res, 400, { ok: false, message: err.message });
            return;
          }
          console.error('[代签服务内部异常]', err?.message || err);
          if (!res.headersSent) {
            sendJson(res, 500, { ok: false, message: '服务端处理异常，请稍后重试' });
          }
        });
      });

      server.requestTimeout = 30000;
      server.headersTimeout = 10000;

      server.on('error', (err: any) => {
        if (!this.started) {
          console.error('[代签服务启动失败]', err?.message || err);
          resolve(false);
        } else {
          console.error('[代签服务运行异常]', err?.message || err);
        }
      });

      server.listen(this.port, this.host, () => {
        this.server = server;
        this.started = true;
        if (!this.expirySweepTimer) {
          this.expirySweepTimer = setInterval(() => this.cleanupExpiredTasks(), 15000);
          this.expirySweepTimer.unref?.();
        }
        resolve(true);
      });
    });
  }

  public stop(): void {
    this.stopping = true;
    this.livePublicUrl = null;
    this.activeTunnelSource = null;
    this.managedCpolarStarted = false;
    if (this.tunnelManager) {
      this.tunnelManager.stop();
    }
    if (this.cpolarRestartTimer) {
      clearTimeout(this.cpolarRestartTimer);
      this.cpolarRestartTimer = null;
    }
    if (this.expirySweepTimer) {
      clearInterval(this.expirySweepTimer);
      this.expirySweepTimer = null;
    }
    const waiters = this.publicUrlWaiters.splice(0);
    for (const cb of waiters) cb(null);
    if (this.cpolarProcess) {
      killProcessTree(this.cpolarProcess);
      this.cpolarProcess = null;
    }
    if (this.server) {
      this.server.close();
      this.server.closeAllConnections?.();
      this.server = null;
    }
    this.started = false;
    this.embeddedMode = false;
  }

  public createTask(input: CreateHelperTaskInput): {
    token: string;
    url: string;
    baseUrl: string;
    isPublic: boolean;
    source: string;
    expiresAt: number;
  } {
    this.cleanupExpiredTasks();
    const task = this.taskStore.create(input);
    const { baseUrl, isPublic, source } = this.getPublicEndpoint();
    return {
      token: task.token,
      url: `${baseUrl}/help?token=${task.token}`,
      baseUrl,
      isPublic,
      source,
      expiresAt: task.expiresAt,
    };
  }

  private cleanupRateLimitBuckets(now = Date.now()): void {
    for (const [ip, bucket] of this.ipRateBuckets.entries()) {
      bucket.general = bucket.general.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
      bucket.submit = bucket.submit.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
      if (bucket.general.length === 0 && bucket.submit.length === 0) {
        this.ipRateBuckets.delete(ip);
      }
    }
  }

  private evictOldestRateBuckets(): void {
    const evictCount = Math.max(1, Math.ceil(this.ipRateBuckets.size * 0.2));
    const sorted = Array.from(this.ipRateBuckets.entries()).sort(
      (a, b) => a[1].lastSeen - b[1].lastSeen
    );
    for (let i = 0; i < evictCount && i < sorted.length; i++) {
      this.ipRateBuckets.delete(sorted[i][0]);
    }
  }

  private cleanupExpiredTasks(now = Date.now()): void {
    this.taskStore.cleanupExpired(now);
    this.cleanupRateLimitBuckets(now);
  }

  private getClientIp(req: IncomingMessage): string {
    return resolveClientIp(req.socket?.remoteAddress, req.headers['x-forwarded-for']);
  }

  private checkRateLimit(req: IncomingMessage, isSubmit: boolean): boolean {
    const ip = this.getClientIp(req);
    const now = Date.now();
    let bucket = this.ipRateBuckets.get(ip);
    if (!bucket) {
      if (this.ipRateBuckets.size >= this.maxRateBuckets) {
        this.cleanupRateLimitBuckets(now);
        if (this.ipRateBuckets.size >= this.maxRateBuckets) {
          this.evictOldestRateBuckets();
        }
      }
      bucket = { general: [], submit: [], lastSeen: now };
      this.ipRateBuckets.set(ip, bucket);
    }
    bucket.general = bucket.general.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    bucket.submit = bucket.submit.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    bucket.lastSeen = now;

    if (bucket.general.length >= RATE_LIMIT_MAX_GENERAL) {
      return false;
    }
    bucket.general.push(now);

    if (isSubmit) {
      if (bucket.submit.length >= RATE_LIMIT_MAX_SUBMIT) {
        return false;
      }
      bucket.submit.push(now);
    }
    return true;
  }

  private extractAuthToken(req: IncomingMessage, urlObj: URL): string {
    const headerVal = req.headers['x-helper-token'];
    if (typeof headerVal === 'string' && headerVal.trim()) {
      return headerVal.trim();
    }
    return (urlObj.searchParams.get('token') || urlObj.searchParams.get('t') || '').trim();
  }

  private validateTaskExecutable(
    task: HelperTask | undefined,
    res: ServerResponse,
    usedMessage: string,
    requireKind?: HelperTaskKind
  ): task is HelperTask {
    if (!task) {
      sendJson(res, 404, { ok: false, message: '链接无效或已过期' });
      return false;
    }
    if (requireKind && task.kind !== requireKind) {
      sendJson(res, 400, { ok: false, message: '当前任务不支持此提交方式' });
      return false;
    }
    if (task.used) {
      sendJson(res, 200, { ok: true, used: true, message: usedMessage });
      return false;
    }
    if (Date.now() > task.expiresAt) {
      this.taskStore.notifyTerminal(task, 'expired');
      sendJson(res, 410, { ok: false, message: '本次代签链接已过期' });
      return false;
    }
    if (task.attempts >= task.maxAttempts) {
      this.taskStore.notifyTerminal(task, 'exhausted');
      sendJson(res, 429, { ok: false, message: '尝试次数过多，本次链接已暂停使用' });
      return false;
    }
    if (task.submitting) {
      sendJson(res, 409, { ok: false, message: '正在提交签到，请稍等 1 秒…' });
      return false;
    }
    return true;
  }

  private async handleGestureSubmit(task: HelperTask, body: any, res: ServerResponse): Promise<void> {
    const validation = validateGestureCode(body?.gestureCode ?? body?.signCode ?? body?.code);
    if (!validation.valid) {
      sendJson(res, 400, {
        ok: false,
        message: validation.message || '手势码格式无效，请输入 2-9 位不重复的 1-9 数字',
      });
      return;
    }
    if (!task.onSignGesture) {
      sendJson(res, 500, { ok: false, message: '服务端未绑定手势签到处理器' });
      return;
    }

    task.submitting = true;
    try {
      const signRes = await task.onSignGesture(validation.normalized);
      if (signRes.ok) {
        task.used = true;
        task.resultMessage = signRes.message;
      } else {
        this.taskStore.bumpAttemptAndCheckExhaust(task);
      }
      sendJson(res, 200, { ok: signRes.ok, used: task.used, message: signRes.message });
    } catch (err: any) {
      console.error('[代签服务][手势提交异常]', err?.message || err);
      this.taskStore.bumpAttemptAndCheckExhaust(task);
      sendJson(res, 500, { ok: false, message: '手势签到提交失败，请重试或手动补签' });
    } finally {
      task.submitting = false;
    }
  }

  private serveQrAsset(req: IncomingMessage, res: ServerResponse): void {
    if (!this.assetCache) {
      const assetPath = getQrDecoderAssetPath();
      if (!fs.existsSync(assetPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('qr-decoder asset not found');
        return;
      }
      this.assetCache = fs.readFileSync(assetPath);
      this.assetGzipCache = zlib.gzipSync(this.assetCache);
    }

    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    if (acceptEncoding.includes('gzip') && this.assetGzipCache) {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Content-Encoding': 'gzip',
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(this.assetGzipCache);
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(this.assetCache);
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.cleanupExpiredTasks();
    const urlObj = new URL(req.url || '/', `http://127.0.0.1:${this.port}`);
    const pathname = urlObj.pathname;
    const isGestureSubmitRoute = req.method === 'POST' && pathname === '/api/submit-gesture';
    const isSubmitRoute =
      req.method === 'POST' && (pathname === '/api/submit' || pathname === '/api/submit-gesture');

    if (!this.checkRateLimit(req, isSubmitRoute)) {
      sendJson(res, 429, { ok: false, message: '请求过于频繁，请稍后再试' });
      return;
    }

    if (req.method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { ok: true, status: 'running' });
      return;
    }

    if (req.method === 'GET' && pathname === '/assets/qr-decoder.min.js') {
      this.serveQrAsset(req, res);
      return;
    }

    const pageNonce = randomBytes(16).toString('base64');

    if (req.method === 'GET' && (pathname === '/help' || pathname === '/sign')) {
      const token = this.extractAuthToken(req, urlObj);
      const task = this.taskStore.get(token);
      if (!task) {
        sendHtml(
          res,
          404,
          renderInvalidPageHtml('未找到对应的签到任务，链接可能已过期或程序已重启。', pageNonce),
          pageNonce
        );
        return;
      }

      // B12: 已完成的一次性代签页直接输出极简静态完成页（不渲染摄像头/表单/任务令牌脚本）
      if (task.used) {
        sendHtml(res, 200, renderCompletedPageHtml(task, pageNonce), pageNonce);
        return;
      }

      if (Date.now() > task.expiresAt) {
        this.taskStore.notifyTerminal(task, 'expired');
        if (task.kind === 'gesture') {
          sendHtml(res, 410, renderGesturePageHtml(task, pageNonce), pageNonce);
        } else {
          sendHtml(
            res,
            410,
            renderInvalidPageHtml('本次代签链接已超过有效时间，请联系同学重新获取。', pageNonce),
            pageNonce
          );
        }
        return;
      }

      if (task.attempts >= task.maxAttempts) {
        this.taskStore.notifyTerminal(task, 'exhausted');
        if (task.kind === 'gesture') {
          sendHtml(res, 429, renderGesturePageHtml(task, pageNonce), pageNonce);
        } else {
          sendHtml(
            res,
            429,
            renderInvalidPageHtml('尝试次数已达上限，本次代签链接已停用。', pageNonce),
            pageNonce
          );
        }
        return;
      }

      sendHtml(res, 200, renderActiveTaskPage(task, pageNonce), pageNonce);
      return;
    }

    if (req.method === 'GET' && pathname === '/demo-qr') {
      const token = this.extractAuthToken(req, urlObj);
      const task = this.taskStore.get(token);
      if (!task || !task.isDemo) {
        sendHtml(res, 404, renderInvalidPageHtml('仅联调演练模式可用。', pageNonce), pageNonce);
        return;
      }
      if (Date.now() > task.expiresAt) {
        sendHtml(res, 410, renderInvalidPageHtml('演练链接已过期，请重新生成。', pageNonce), pageNonce);
        return;
      }
      const enc = `DEMO_${randomBytes(4).toString('hex').toUpperCase()}`;
      sendHtml(res, 200, renderDemoQrPageHtml(enc, pageNonce), pageNonce);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/task') {
      const token = this.extractAuthToken(req, urlObj);
      const task = this.taskStore.get(token);
      if (!task) {
        sendJson(res, 404, { ok: false, message: '链接无效或已过期' });
        return;
      }
      if (Date.now() > task.expiresAt) {
        this.taskStore.notifyTerminal(task, 'expired');
        sendJson(res, 410, { ok: false, message: '链接已过期' });
        return;
      }
      if (task.used) {
        sendJson(res, 200, {
          ok: true,
          used: true,
          expiresAt: task.expiresAt,
          resultMessage:
            task.kind === 'gesture' ? '已完成手势代签，本次链接已失效。' : '已完成签到，本次链接已失效。',
        });
        return;
      }
      if (task.attempts >= task.maxAttempts) {
        this.taskStore.notifyTerminal(task, 'exhausted');
        sendJson(res, 429, { ok: false, message: '尝试次数过多，本次链接已停用' });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        kind: task.kind,
        title: task.title,
        signType: task.signType,
        codeLength: task.codeLength || null,
        expiresAt: task.expiresAt,
        used: false,
        resultMessage: null,
        isDemo: Boolean(task.isDemo),
      });
      return;
    }

    if (isGestureSubmitRoute) {
      const authToken = this.extractAuthToken(req, urlObj);
      let task: HelperTask | undefined;
      let body: any;

      if (authToken) {
        task = this.taskStore.get(authToken);
        if (!this.validateTaskExecutable(task, res, '已完成手势代签，无需重复提交', 'gesture')) {
          return;
        }
        const contentLen = Number(req.headers['content-length'] || 0);
        if (Number.isFinite(contentLen) && contentLen > MAX_QR_BODY_BYTES) {
          sendJson(res, 413, { ok: false, message: '请求数据过大' });
          return;
        }
        body = await readJsonBody(req, MAX_QR_BODY_BYTES);
      } else {
        const contentLen = Number(req.headers['content-length'] || 0);
        if (Number.isFinite(contentLen) && contentLen > MAX_QR_BODY_BYTES) {
          sendJson(res, 401, { ok: false, message: '请通过 X-Helper-Token 请求头进行身份校验' });
          return;
        }
        body = await readJsonBody(req, MAX_QR_BODY_BYTES);
        const bodyToken = String(body?.token || '').trim();
        if (!bodyToken) {
          sendJson(res, 401, { ok: false, message: '缺少身份令牌，请通过 X-Helper-Token 请求头认证' });
          return;
        }
        task = this.taskStore.get(bodyToken);
        if (!this.validateTaskExecutable(task, res, '已完成手势代签，无需重复提交', 'gesture')) {
          return;
        }
      }

      await this.handleGestureSubmit(task, body, res);
      return;
    }

    if (isSubmitRoute) {
      const headerToken = this.extractAuthToken(req, urlObj);
      let task: HelperTask | undefined;
      let body: any;

      if (headerToken) {
        task = this.taskStore.get(headerToken);
        if (!this.validateTaskExecutable(task, res, '已经完成签到，无需重复提交')) {
          return;
        }
        const kindLimit = task.kind === 'photo' ? MAX_PHOTO_BODY_BYTES : MAX_QR_BODY_BYTES;
        const contentLen = Number(req.headers['content-length'] || 0);
        if (Number.isFinite(contentLen) && contentLen > kindLimit) {
          sendJson(res, 413, { ok: false, message: '请求数据过大' });
          return;
        }
        body = await readJsonBody(req, kindLimit);
      } else {
        const contentLen = Number(req.headers['content-length'] || 0);
        if (Number.isFinite(contentLen) && contentLen > MAX_PREAUTH_BODY_BYTES) {
          sendJson(res, 401, { ok: false, message: '大请求体必须通过 X-Helper-Token 请求头进行身份校验' });
          return;
        }
        body = await readJsonBody(req, MAX_PREAUTH_BODY_BYTES);
        const bodyToken = String(body?.token || '').trim();
        task = this.taskStore.get(bodyToken);
        if (!this.validateTaskExecutable(task, res, '已经完成签到，无需重复提交')) {
          return;
        }
      }

      if (task.kind === 'qr') {
        const rawInput = String(body.qrText || body.enc || '');
        const parsedQr = parseChaoxingQRCode(rawInput);
        if (!parsedQr || (!parsedQr.enc && !parsedQr.code)) {
          this.taskStore.bumpAttemptAndCheckExhaust(task);
          sendJson(res, 400, {
            ok: false,
            message: '未识别到有效签到参数（enc / code），请对准超星签到二维码重试',
          });
          return;
        }
        if (!task.onSignQR) {
          sendJson(res, 500, { ok: false, message: '服务端未绑定二维码签到处理器' });
          return;
        }

        task.attempts += 1;
        task.submitting = true;
        try {
          const signRes = await task.onSignQR(parsedQr.enc || '', parsedQr);
          if (signRes.ok) {
            task.used = true;
            task.resultMessage = signRes.message;
          } else if (task.attempts >= task.maxAttempts) {
            this.taskStore.notifyTerminal(task, 'exhausted');
          }
          sendJson(res, 200, { ok: signRes.ok, used: task.used, message: signRes.message });
        } catch (err: any) {
          console.error('[代签服务][二维码提交异常]', err?.message || err);
          if (task.attempts >= task.maxAttempts) {
            this.taskStore.notifyTerminal(task, 'exhausted');
          }
          sendJson(res, 500, { ok: false, message: '二维码签到提交失败，请重试或手动补签' });
        } finally {
          task.submitting = false;
        }
        return;
      }

      if (task.kind === 'password') {
        const signCode = String(body.signCode || body.code || '').trim();
        if (!signCode) {
          this.taskStore.bumpAttemptAndCheckExhaust(task);
          sendJson(res, 400, { ok: false, message: '签到码不能为空，请输入老师公布的签到码' });
          return;
        }
        if (task.codeLength && task.codeLength > 0 && signCode.length !== task.codeLength) {
          this.taskStore.bumpAttemptAndCheckExhaust(task);
          sendJson(res, 400, {
            ok: false,
            message: `签到码应为 ${task.codeLength} 位（当前输入了 ${signCode.length} 位），请核对后再提交`,
          });
          return;
        }
        if (!task.onSignPassword) {
          sendJson(res, 500, { ok: false, message: '服务端未绑定签到码处理器' });
          return;
        }

        task.attempts += 1;
        task.submitting = true;
        try {
          const signRes = await task.onSignPassword(signCode);
          if (signRes.ok) {
            task.used = true;
            task.resultMessage = signRes.message;
          } else if (task.attempts >= task.maxAttempts) {
            this.taskStore.notifyTerminal(task, 'exhausted');
          }
          sendJson(res, 200, { ok: signRes.ok, used: task.used, message: signRes.message });
        } catch (err: any) {
          console.error('[代签服务][签到码提交异常]', err?.message || err);
          if (task.attempts >= task.maxAttempts) {
            this.taskStore.notifyTerminal(task, 'exhausted');
          }
          sendJson(res, 500, { ok: false, message: '签到码提交失败，请核对后重试' });
        } finally {
          task.submitting = false;
        }
        return;
      }

      if (task.kind === 'photo') {
        const rawBase64 = String(body.imageBase64 || '');
        const cleanBase64 = rawBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
        if (!cleanBase64) {
          this.taskStore.bumpAttemptAndCheckExhaust(task);
          sendJson(res, 400, { ok: false, message: '未收到有效照片数据' });
          return;
        }
        const buffer = Buffer.from(cleanBase64, 'base64');
        if (buffer.length === 0 || buffer.length > 4 * 1024 * 1024) {
          this.taskStore.bumpAttemptAndCheckExhaust(task);
          sendJson(res, 400, { ok: false, message: '照片大小异常，请重新拍摄' });
          return;
        }
        if (!isValidImageMagicBytes(buffer)) {
          this.taskStore.bumpAttemptAndCheckExhaust(task);
          sendJson(res, 400, { ok: false, message: '仅支持上传合法的 JPEG / PNG / WebP 图片文件' });
          return;
        }
        if (!task.onSignPhoto) {
          sendJson(res, 500, { ok: false, message: '服务端未绑定拍照签到处理器' });
          return;
        }

        task.attempts += 1;
        task.submitting = true;
        try {
          const signRes = await task.onSignPhoto(buffer);
          if (signRes.ok) {
            task.used = true;
            task.resultMessage = signRes.message;
          } else if (task.attempts >= task.maxAttempts) {
            this.taskStore.notifyTerminal(task, 'exhausted');
          }
          sendJson(res, 200, { ok: signRes.ok, used: task.used, message: signRes.message });
        } catch (err: any) {
          console.error('[代签服务][拍照提交异常]', err?.message || err);
          if (task.attempts >= task.maxAttempts) {
            this.taskStore.notifyTerminal(task, 'exhausted');
          }
          sendJson(res, 500, { ok: false, message: '拍照签到提交失败，请重试或手动补签' });
        } finally {
          task.submitting = false;
        }
        return;
      }

      if (task.kind === 'gesture') {
        await this.handleGestureSubmit(task, body, res);
        return;
      }
    }

    sendHtml(res, 404, renderInvalidPageHtml('请通过邮件中的完整代签链接访问。', pageNonce), pageNonce);
  }
}
