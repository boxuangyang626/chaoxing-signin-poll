import { execFile, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import { maskUrlToken } from '../utils/redact';
import { getDataDir, getRepoRootDir } from '../utils/storagePath';
import { humanizeCommitSummaries } from './userManual';

const execFileAsync = promisify(execFile);

export type SelfUpdateState = 'idle' | 'running' | 'restarting' | 'success' | 'failed';

export interface SystemUpdateStatus {
  ok: boolean;
  supported: boolean;
  canAutoRestart: boolean;
  unsupportedReason?: string;
  currentVersion: string;
  currentCommit: string;
  branch: string;
  remoteCommit?: string;
  behindCount: number;
  hasUpdate: boolean;
  commitsAheadSummary: string[];
  friendlyUpdates: string[];
  state: SelfUpdateState;
  lastCheckedAt: string | null;
  lastStartedAt: string | null;
  lastMessage: string;
  recentLogs: string[];
}

export interface SelfUpdateTriggerResult {
  ok: boolean;
  started: boolean;
  message: string;
  status: SystemUpdateStatus;
}

export interface SpawnedUpdateHandle {
  onExit?: (cb: (code: number | null, signal: NodeJS.Signals | null, err?: Error) => void) => void;
}

export interface SelfUpdaterOptions {
  version: string;
  repoDir?: string;
  dataDir?: string;
  platform?: NodeJS.Platform;
  staleLockMs?: number;
  execGit?: (args: string[], cwd: string) => Promise<{ stdout: string; stderr: string }>;
  spawnUpdateScript?: (scriptPath: string, repoDir: string, logPath: string) => void | SpawnedUpdateHandle;
}

const DEFAULT_GIT_TIMEOUT_MS = 15000;
const DEFAULT_STALE_LOCK_MS = 120_000;
const MAX_LOG_LINES = 25;
const MAX_LOG_BYTES = 512 * 1024;
const KEEP_LOG_BYTES = 64 * 1024;

export function sanitizeUpdateLogLine(line: string): string {
  let out = String(line || '').replace(/https?:\/\/[^\s"'<>]+/gi, (m) => maskUrlToken(m));
  out = out.replace(/([?&](?:access_token|token|key|secret|sign|auth)=)[^&#\s]+/gi, '$1***');
  out = out.replace(/(\b(?:DASHBOARD_ACCESS_TOKEN|Authorization|Bearer|X-Dashboard-Token|bootToken)\s*[:=]\s*)[^\s,;]+/gi, '$1***');
  out = out.replace(/(\bcx_dash_session=)[^;\s,"']+/gi, '$1***');
  out = out.replace(/\bcxst_[A-Za-z0-9_-]+/g, 'cxst_***');
  return out;
}

function trimLogFileIfNeeded(logPath: string): void {
  try {
    if (!fs.existsSync(logPath)) return;
    const stat = fs.statSync(logPath);
    if (stat.size <= MAX_LOG_BYTES) return;
    const buf = fs.readFileSync(logPath);
    const tail = buf.subarray(Math.max(0, buf.length - KEEP_LOG_BYTES));
    fs.writeFileSync(logPath, tail, { mode: 0o600 });
  } catch {
    // ignore trim error
  }
}

async function defaultExecGit(args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync('git', args, {
    cwd,
    timeout: DEFAULT_GIT_TIMEOUT_MS,
    maxBuffer: 512 * 1024,
    windowsHide: true,
  });
  return {
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || ''),
  };
}

function defaultSpawnUpdateScript(scriptPath: string, repoDir: string, logPath: string): SpawnedUpdateHandle {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  trimLogFileIfNeeded(logPath);
  const header = `\n===== [PWA 一键更新] ${new Date().toISOString()} =====\n`;
  fs.appendFileSync(logPath, header, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(logPath, 0o600);
  } catch {
    // Windows 或只读文件系统忽略 chmod
  }
  const outFd = fs.openSync(logPath, 'a', 0o600);
  try {
    const child = spawn('bash', [scriptPath, 'update'], {
      cwd: repoDir,
      detached: true,
      env: { ...process.env, INSTABOX_QUIET_URLS: '1' },
      stdio: ['ignore', outFd, outFd],
    });
    child.unref();
    return {
      onExit: (cb) => {
        let settled = false;
        const done = (code: number | null, signal: NodeJS.Signals | null, err?: Error) => {
          if (settled) return;
          settled = true;
          cb(code, signal, err);
        };
        child.once('exit', (code, signal) => done(code, signal));
        child.once('error', (err) => done(1, null, err));
      },
    };
  } finally {
    try {
      fs.closeSync(outFd);
    } catch {
      // ignore close error
    }
  }
}

export function readRecentUpdateLogs(logPath: string, maxLines = MAX_LOG_LINES): string[] {
  try {
    if (!fs.existsSync(logPath)) return [];
    const raw = fs.readFileSync(logPath, 'utf8');
    const lines = raw
      .split(/\r?\n/)
      .map((l) => sanitizeUpdateLogLine(l.trimEnd()))
      .filter((l) => l.length > 0);
    return lines.slice(-maxLines);
  } catch {
    return [];
  }
}

export class SelfUpdater {
  private readonly version: string;
  private readonly repoDir: string;
  private readonly dataDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly staleLockMs: number;
  private readonly execGit: (args: string[], cwd: string) => Promise<{ stdout: string; stderr: string }>;
  private readonly spawnUpdateScript: (
    scriptPath: string,
    repoDir: string,
    logPath: string
  ) => void | SpawnedUpdateHandle;

  private state: SelfUpdateState = 'idle';
  private lastCheckedAt: string | null = null;
  private lastStartedAt: string | null = null;
  private lastStartedMs = 0;
  private lastMessage = '尚未检查远程更新';
  private cachedRemoteCommit = '';
  private cachedBehindCount = 0;
  private cachedSummaries: string[] = [];

  constructor(options: SelfUpdaterOptions) {
    this.version = options.version;
    this.repoDir = path.resolve(options.repoDir || getRepoRootDir());
    this.dataDir = path.resolve(options.dataDir || getDataDir());
    this.platform = options.platform || process.platform;
    this.staleLockMs = Math.max(10, options.staleLockMs ?? DEFAULT_STALE_LOCK_MS);
    this.execGit = options.execGit || defaultExecGit;
    this.spawnUpdateScript = options.spawnUpdateScript || defaultSpawnUpdateScript;
  }

  private releaseStaleLockIfExpired(): void {
    if (
      (this.state === 'running' || this.state === 'restarting') &&
      this.lastStartedMs > 0 &&
      Date.now() - this.lastStartedMs >= this.staleLockMs
    ) {
      this.state = 'failed';
      this.lastMessage = '上次更新超时未完成重启，已自动解锁，请查看日志后重试';
    }
  }

  public getLogPath(): string {
    return path.join(this.dataDir, 'self-update.log');
  }

  private getScriptPath(): string {
    return path.join(this.repoDir, 'scripts', 'instabox-start.sh');
  }

  private detectEnvironment(): { hasGitRepo: boolean; hasScript: boolean; canAutoRestart: boolean; unsupportedReason?: string } {
    const hasGitRepo = fs.existsSync(path.join(this.repoDir, '.git'));
    const hasScript = fs.existsSync(this.getScriptPath());
    if (!hasGitRepo) {
      return {
        hasGitRepo,
        hasScript,
        canAutoRestart: false,
        unsupportedReason: '当前运行目录不是 Git 仓库，无法自动拉取更新',
      };
    }
    if (this.platform === 'win32') {
      return {
        hasGitRepo,
        hasScript,
        canAutoRestart: false,
        unsupportedReason: 'Windows 本机仅支持检查远程版本，云端一键重启适用于 Linux / InstaBox 环境',
      };
    }
    if (!hasScript) {
      return {
        hasGitRepo,
        hasScript,
        canAutoRestart: false,
        unsupportedReason: '未找到 scripts/instabox-start.sh，无法执行自动重启',
      };
    }
    return { hasGitRepo, hasScript, canAutoRestart: true };
  }

  public async getStatus(options: { fetchRemote?: boolean } = {}): Promise<SystemUpdateStatus> {
    this.releaseStaleLockIfExpired();
    const env = this.detectEnvironment();
    let currentCommit = 'unknown';
    let branch = 'main';

    if (env.hasGitRepo) {
      try {
        const rev = await this.execGit(['rev-parse', '--short', 'HEAD'], this.repoDir);
        currentCommit = rev.stdout.trim() || 'unknown';
      } catch {
        currentCommit = 'unknown';
      }
      try {
        const br = await this.execGit(['rev-parse', '--abbrev-ref', 'HEAD'], this.repoDir);
        branch = br.stdout.trim() || 'main';
      } catch {
        branch = 'main';
      }

      if (options.fetchRemote) {
        try {
          await this.execGit(['fetch', 'origin', 'main', '--quiet'], this.repoDir);
          const remoteRev = await this.execGit(['rev-parse', '--short', 'origin/main'], this.repoDir);
          const countRes = await this.execGit(['rev-list', '--count', 'HEAD..origin/main'], this.repoDir);
          const logRes = await this.execGit(['log', '--oneline', 'HEAD..origin/main', '-n', '5'], this.repoDir);
          this.cachedRemoteCommit = remoteRev.stdout.trim();
          this.cachedBehindCount = Math.max(0, Number.parseInt(countRes.stdout.trim(), 10) || 0);
          this.cachedSummaries = logRes.stdout
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean);
          this.lastCheckedAt = new Date().toISOString();
          this.lastMessage =
            this.cachedBehindCount > 0
              ? `发现 ${this.cachedBehindCount} 个新提交（${this.cachedRemoteCommit}），可一键更新`
              : '当前已是最新版本';
        } catch (err: any) {
          this.lastCheckedAt = new Date().toISOString();
          this.lastMessage = `检查远程更新失败：${String(err?.message || err).slice(0, 120)}`;
        }
      }
    } else if (options.fetchRemote) {
      this.lastCheckedAt = new Date().toISOString();
      this.lastMessage = env.unsupportedReason || '当前环境不支持检查更新';
    }

    const recentLogs = readRecentUpdateLogs(this.getLogPath());
    return {
      ok: true,
      supported: env.hasGitRepo,
      canAutoRestart: env.canAutoRestart,
      ...(env.unsupportedReason ? { unsupportedReason: env.unsupportedReason } : {}),
      currentVersion: this.version,
      currentCommit,
      branch,
      ...(this.cachedRemoteCommit ? { remoteCommit: this.cachedRemoteCommit } : {}),
      behindCount: this.cachedBehindCount,
      hasUpdate: this.cachedBehindCount > 0,
      commitsAheadSummary: [...this.cachedSummaries],
      friendlyUpdates: humanizeCommitSummaries(this.cachedSummaries),
      state: this.state,
      lastCheckedAt: this.lastCheckedAt,
      lastStartedAt: this.lastStartedAt,
      lastMessage: this.lastMessage,
      recentLogs,
    };
  }

  public async triggerSelfUpdate(): Promise<SelfUpdateTriggerResult> {
    this.releaseStaleLockIfExpired();
    const env = this.detectEnvironment();
    if (!env.canAutoRestart) {
      const status = await this.getStatus({ fetchRemote: false });
      return {
        ok: false,
        started: false,
        message: env.unsupportedReason || '当前环境不支持一键更新重启',
        status,
      };
    }

    if (this.state === 'running' || this.state === 'restarting') {
      const status = await this.getStatus({ fetchRemote: false });
      return {
        ok: false,
        started: false,
        message: '已有更新任务正在后台执行，请等待服务自动重启完成',
        status,
      };
    }

    this.state = 'restarting';
    this.lastStartedMs = Date.now();
    this.lastStartedAt = new Date(this.lastStartedMs).toISOString();
    this.lastMessage = '已启动后台更新（git pull --ff-only -> bundle -> 平滑重启），预计 15~30 秒自动恢复';

    try {
      const handle = this.spawnUpdateScript(this.getScriptPath(), this.repoDir, this.getLogPath());
      if (handle && typeof handle.onExit === 'function') {
        handle.onExit((code, signal, err) => {
          if (this.state !== 'restarting' && this.state !== 'running') return;
          if (err || (typeof code === 'number' && code !== 0) || signal) {
            const logs = readRecentUpdateLogs(this.getLogPath(), 5);
            const lastErrLine = logs.length > 0 ? logs[logs.length - 1] : '';
            const detail = err ? sanitizeUpdateLogLine(String(err.message || err)) : lastErrLine;
            this.state = 'failed';
            this.lastMessage = detail
              ? `后台更新失败（退出码 ${code ?? 'null'}）：${detail.slice(0, 120)}`
              : `后台更新失败（退出码 ${code ?? 'null'}），已自动解锁，请重试`;
          } else {
            this.state = 'success';
            this.lastMessage = '后台更新脚本已完成';
          }
        });
      }
    } catch (err: any) {
      this.state = 'failed';
      this.lastMessage = `启动更新脚本失败：${sanitizeUpdateLogLine(String(err?.message || err)).slice(0, 120)}`;
      const status = await this.getStatus({ fetchRemote: false });
      return {
        ok: false,
        started: false,
        message: this.lastMessage,
        status,
      };
    }

    const status = await this.getStatus({ fetchRemote: false });
    return {
      ok: true,
      started: true,
      message: '已触发云端一键更新，服务将在 15~30 秒内自动重启并刷新页面',
      status,
    };
  }
}
