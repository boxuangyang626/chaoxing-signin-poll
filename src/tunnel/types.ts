import { ChildProcess, spawn } from 'child_process';
import os from 'os';

export type TunnelStatus = 'idle' | 'starting' | 'online' | 'reconnecting' | 'failed' | 'stopped';

export interface TunnelEndpoint {
  baseUrl: string;
  isPublic: boolean;
  provider: string;
}

export interface TunnelProvider {
  readonly name: string;
  start(port: number, waitTimeoutMs?: number): Promise<string | null>;
  stop(): void;
  getUrl(): string | null;
  getStatus(): TunnelStatus;
  onUrlChange?(cb: (url: string | null) => void): void;
  onStatusChange?(cb: (status: TunnelStatus, reason?: string) => void): void;
}

export const STREAM_LINE_BUFFER_MAX_BYTES = 64 * 1024;

/**
 * 逐行拼接流式 chunk，消除公网 URL 跨 chunk 截断漏匹问题；单缓冲上限默认 64 KB 防 OOM。
 */
export class StreamLineBuffer {
  private buf = '';
  private readonly maxBytes: number;

  constructor(maxBytes = STREAM_LINE_BUFFER_MAX_BYTES) {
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

  public reset(): void {
    this.buf = '';
  }
}

/**
 * 安全回收隧道子进程树：Windows 下使用 taskkill /PID <pid> /T /F 兜底防孤儿进程，非 Windows 发送 SIGTERM。
 */
export function killProcessTree(child: ChildProcess | null | undefined): void {
  if (!child) return;
  const pid = child.pid;

  if (process.platform === 'win32') {
    try {
      child.kill();
    } catch {
      // 忽略普通 kill 异常
    }
    if (pid && Number.isInteger(pid) && pid > 0) {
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
    return;
  }

  try {
    child.kill('SIGTERM');
  } catch {
    // 忽略 SIGTERM 异常
  }
}

export function getLocalLanIp(): string {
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
