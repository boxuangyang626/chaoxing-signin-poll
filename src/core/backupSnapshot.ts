import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { atomicWriteFileSync, getDataDir } from '../utils/storagePath';

export const BACKUP_FORMAT_VERSION = 'chaoxing-signin-backup-v1';
export const MIN_BACKUP_PASSPHRASE_LENGTH = 12;
export const MIN_LEGACY_BACKUP_PASSPHRASE_LENGTH = 6;

const COMMON_WEAK_PASSPHRASE_RE =
  /^(password|passw0rd|pass1234|qwerty|qwertyuiop|asdfgh|zxcvbn|admin|root|chaoxing|xuexitong|iloveyou|welcome|letmein|abc|test|demo|guest|user|student)[0-9!@#$%^&*._-]*$/i;

const KEYBOARD_ROWS = ['1234567890', '0987654321', 'qwertyuiop', 'poiuytrewq', 'asdfghjkl', 'lkjhgfdsa', 'zxcvbnm', 'mnbvcxz'];

function isSequentialOrKeyboardWeak(pwd: string): boolean {
  const lower = pwd.toLowerCase();
  // 检测连续递增/递减字符（覆盖纯数字序列与纯字母序列）
  let ascSteps = 0;
  let descSteps = 0;
  for (let i = 1; i < lower.length; i += 1) {
    const diff = lower.charCodeAt(i) - lower.charCodeAt(i - 1);
    if (diff === 1) ascSteps += 1;
    if (diff === -1) descSteps += 1;
  }
  const threshold = Math.max(5, Math.floor((lower.length - 1) * 0.7));
  if (ascSteps >= threshold || descSteps >= threshold) {
    return true;
  }

  // 检测键盘相邻行序列占比过高（例如 qwertyuiop12）
  for (const row of KEYBOARD_ROWS) {
    for (let len = row.length; len >= 6; len -= 1) {
      for (let start = 0; start <= row.length - len; start += 1) {
        const sub = row.slice(start, start + len);
        if (lower.includes(sub) && len >= lower.length - 3) {
          return true;
        }
      }
    }
  }
  return false;
}

export function validateNewBackupPassphrase(passphrase: string): void {
  const pwd = String(passphrase || '');
  const trimmed = pwd.trim();
  if (pwd.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
    throw new Error(`加密口令长度不能少于 ${MIN_BACKUP_PASSPHRASE_LENGTH} 位`);
  }
  if (trimmed.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
    throw new Error(`加密口令有效长度不能少于 ${MIN_BACKUP_PASSPHRASE_LENGTH} 位（请勿用首尾空格凑位）`);
  }

  const uniqueChars = new Set(Array.from(trimmed));
  if (uniqueChars.size < 4) {
    throw new Error('加密口令过于简单（字符重复度过高），请更换为至少 12 位强口令');
  }

  let categories = 0;
  if (/[a-z]/.test(trimmed)) categories += 1;
  if (/[A-Z]/.test(trimmed)) categories += 1;
  if (/[0-9]/.test(trimmed)) categories += 1;
  if (/[^a-zA-Z0-9\s]/.test(trimmed)) categories += 1;
  if (categories < 2) {
    throw new Error('加密口令复杂度不足：请至少包含大小写字母、数字、符号中的两类');
  }

  if (COMMON_WEAK_PASSPHRASE_RE.test(trimmed) || isSequentialOrKeyboardWeak(trimmed)) {
    throw new Error('检测到常见弱口令或连续键盘序列，请更换为更安全的 12 位以上口令');
  }
}

export const ALLOWED_BACKUP_FILES = [
  'storage.json',
  'signed.json',
  'schedule-hints.json',
  'device-profile.json',
  'schedule-reminder-state.json',
  'sign-history.jsonl',
  'homework-radar.json',
  'helper.json',
] as const;

const ALLOWED_BACKUP_FILE_SET = new Set<string>(ALLOWED_BACKUP_FILES);

const MIN_SCRYPT_N = 1024;
const MAX_SCRYPT_N = 131072;
const MAX_SCRYPT_R = 16;
const MAX_SCRYPT_P = 4;

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

export function validateBackupKdfParams(kdfParams: any): { N: number; r: number; p: number; keyLen: number } {
  const N = Number(kdfParams?.N ?? 16384);
  const r = Number(kdfParams?.r ?? 8);
  const p = Number(kdfParams?.p ?? 1);
  const keyLen = Number(kdfParams?.keyLen ?? 32);

  if (keyLen !== 32) {
    throw new Error('备份快照 KDF 参数非法：keyLen 必须为 32');
  }
  if (!isPowerOfTwo(N) || N < MIN_SCRYPT_N || N > MAX_SCRYPT_N) {
    throw new Error(`备份快照 KDF 参数非法：N 必须为 ${MIN_SCRYPT_N}~${MAX_SCRYPT_N} 之间的 2 的幂`);
  }
  if (!Number.isInteger(r) || r < 1 || r > MAX_SCRYPT_R) {
    throw new Error(`备份快照 KDF 参数非法：r 必须在 1~${MAX_SCRYPT_R} 之间`);
  }
  if (!Number.isInteger(p) || p < 1 || p > MAX_SCRYPT_P) {
    throw new Error(`备份快照 KDF 参数非法：p 必须在 1~${MAX_SCRYPT_P} 之间`);
  }
  return { N, r, p, keyLen };
}

export interface EncryptedBackupEnvelope {
  format: typeof BACKUP_FORMAT_VERSION;
  appVersion: string;
  createdAt: string;
  kdf: 'scrypt';
  kdfParams: { N: number; r: number; p: number; keyLen: number };
  cipher: 'aes-256-gcm';
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
  fileNames: string[];
}

export interface BackupPlainBundle {
  appVersion: string;
  exportedAt: string;
  files: Record<string, string>;
}

export function encryptBackupSnapshot(
  bundle: BackupPlainBundle,
  passphrase: string
): EncryptedBackupEnvelope {
  const pwd = String(passphrase || '');
  validateNewBackupPassphrase(pwd);

  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const kdfParams = { N: 16384, r: 8, p: 1, keyLen: 32 };
  const key = crypto.scryptSync(pwd, salt, kdfParams.keyLen, {
    N: kdfParams.N,
    r: kdfParams.r,
    p: kdfParams.p,
  });

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(bundle), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    format: BACKUP_FORMAT_VERSION,
    appVersion: bundle.appVersion,
    createdAt: bundle.exportedAt,
    kdf: 'scrypt',
    kdfParams,
    cipher: 'aes-256-gcm',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
    fileNames: Object.keys(bundle.files),
  };
}

export function decryptBackupSnapshot(
  envelope: EncryptedBackupEnvelope,
  passphrase: string
): BackupPlainBundle {
  const pwd = String(passphrase || '');
  if (pwd.length < MIN_LEGACY_BACKUP_PASSPHRASE_LENGTH) {
    throw new Error(`解密口令长度不能少于 ${MIN_LEGACY_BACKUP_PASSPHRASE_LENGTH} 位`);
  }
  if (!envelope || envelope.format !== BACKUP_FORMAT_VERSION || envelope.cipher !== 'aes-256-gcm') {
    throw new Error('不支持的备份快照格式或版本');
  }

  const salt = Buffer.from(String(envelope.salt || ''), 'base64');
  const iv = Buffer.from(String(envelope.iv || ''), 'base64');
  const tag = Buffer.from(String(envelope.tag || ''), 'base64');
  const ciphertext = Buffer.from(String(envelope.ciphertext || ''), 'base64');
  if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
    throw new Error('备份快照密文结构损坏');
  }

  const { N, r, p, keyLen } = validateBackupKdfParams(envelope.kdfParams);
  const key = crypto.scryptSync(pwd, salt, keyLen, { N, r, p });

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(decrypted) as BackupPlainBundle;
    if (!parsed || typeof parsed !== 'object' || !parsed.files || typeof parsed.files !== 'object') {
      throw new Error('解密后的快照内容结构异常');
    }
    return parsed;
  } catch (err: any) {
    if (String(err?.message || '').includes('结构异常')) {
      throw err;
    }
    throw new Error('解密失败：口令错误或快照文件已被篡改');
  }
}

export function exportEncryptedDataDirBackup(options: {
  passphrase: string;
  appVersion: string;
  dataDir?: string;
}): EncryptedBackupEnvelope {
  const dir = options.dataDir || getDataDir();
  const files: Record<string, string> = {};

  for (const name of ALLOWED_BACKUP_FILES) {
    const full = path.join(dir, name);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      files[name] = fs.readFileSync(full, 'utf8');
    }
  }

  return encryptBackupSnapshot(
    {
      appVersion: options.appVersion,
      exportedAt: new Date().toISOString(),
      files,
    },
    options.passphrase
  );
}

const OBJECT_ROOT_JSON_FILES = new Set<string>([
  'storage.json',
  'schedule-hints.json',
  'device-profile.json',
  'schedule-reminder-state.json',
  'homework-radar.json',
  'helper.json',
]);

export function validateBackupBundleFiles(files: unknown): Array<[string, string]> {
  if (!files || typeof files !== 'object' || Array.isArray(files)) {
    throw new Error('备份快照文件集合结构非法：必须是对象');
  }
  const entries = Object.entries(files as Record<string, unknown>);
  if (entries.length === 0) {
    throw new Error('备份快照不包含任何可恢复的数据文件');
  }

  const validated: Array<[string, string]> = [];
  for (const [name, content] of entries) {
    if (
      !name ||
      name.includes('/') ||
      name.includes('\\') ||
      name.includes('..') ||
      !ALLOWED_BACKUP_FILE_SET.has(name)
    ) {
      throw new Error(`备份快照包含非白名单或非法文件名：${name}`);
    }
    if (typeof content !== 'string') {
      throw new Error(`备份快照文件内容类型非法：${name}`);
    }

    if (name.endsWith('.json')) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(content);
      } catch (err: any) {
        throw new Error(`备份快照 JSON 文件校验失败（${name}）：${err?.message || err}`);
      }
      if (parsed === null || typeof parsed !== 'object') {
        throw new Error(`备份快照 JSON 文件结构非法（${name}）：根节点必须是对象或数组`);
      }
      if (OBJECT_ROOT_JSON_FILES.has(name) && Array.isArray(parsed)) {
        throw new Error(`备份快照 JSON 文件结构非法（${name}）：根节点必须是对象`);
      }
    } else if (name.endsWith('.jsonl')) {
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i].trim();
        if (!line) continue;
        let parsedLine: unknown;
        try {
          parsedLine = JSON.parse(line);
        } catch (err: any) {
          throw new Error(`备份快照 JSONL 文件校验失败（${name} 第 ${i + 1} 行）：${err?.message || err}`);
        }
        if (parsedLine === null || typeof parsedLine !== 'object' || Array.isArray(parsedLine)) {
          throw new Error(`备份快照 JSONL 文件结构非法（${name} 第 ${i + 1} 行）：每行必须是 JSON 对象`);
        }
      }
    }

    validated.push([name, content]);
  }

  return validated;
}

export interface ImportBackupOptions {
  envelope: EncryptedBackupEnvelope;
  passphrase: string;
  dataDir?: string;
  writeFileImpl?: (filePath: string, content: string | Buffer, mode?: number) => void;
  rollbackWriteFileImpl?: (filePath: string, content: string | Buffer, mode?: number) => void;
  rollbackUnlinkImpl?: (filePath: string) => void;
}

interface SnapshotPlanItem {
  name: string;
  dest: string;
  content: string;
  existed: boolean;
  originalContent: Buffer | null;
  originalMode: number;
}

export function importEncryptedDataDirBackup(
  options: ImportBackupOptions
): { restoredFiles: string[]; exportedAt: string; appVersion: string } {
  const bundle = decryptBackupSnapshot(options.envelope, options.passphrase);
  const validatedEntries = validateBackupBundleFiles(bundle.files);
  const resolvedDir = path.resolve(options.dataDir || getDataDir());
  fs.mkdirSync(resolvedDir, { recursive: true });

  // 写前全量目标路径校验与旧文件快照捕获（任一异常直接中止，磁盘 0 写入）
  const plan: SnapshotPlanItem[] = [];
  for (const [name, content] of validatedEntries) {
    const dest = path.resolve(resolvedDir, name);
    if (path.dirname(dest) !== resolvedDir || path.basename(dest) !== name) {
      throw new Error(`备份快照目标路径非法：${name}`);
    }

    let existed = false;
    let originalContent: Buffer | null = null;
    let originalMode = 0o600;
    try {
      const stat = fs.lstatSync(dest);
      if (stat.isSymbolicLink() || stat.isDirectory()) {
        throw new Error(`备份恢复目标不是普通文件（拒绝覆写）：${name}`);
      }
      existed = true;
      originalContent = fs.readFileSync(dest);
      originalMode = (stat.mode & 0o777) || 0o600;
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        throw err;
      }
    }

    plan.push({ name, dest, content, existed, originalContent, originalMode });
  }

  const writeFn = options.writeFileImpl || atomicWriteFileSync;
  const rollbackWriteFn = options.rollbackWriteFileImpl || atomicWriteFileSync;
  const rollbackUnlinkFn = options.rollbackUnlinkImpl || fs.unlinkSync;
  const touched: SnapshotPlanItem[] = [];
  const restoredFiles: string[] = [];

  for (const item of plan) {
    // 先记录到 touched，确保当前文件即便写入半截后抛错也能被完整回滚
    touched.push(item);
    try {
      writeFn(item.dest, item.content, 0o600);
      restoredFiles.push(item.name);
    } catch (writeErr: any) {
      const rollbackErrors: string[] = [];
      for (let i = touched.length - 1; i >= 0; i -= 1) {
        const prev = touched[i];
        try {
          if (prev.existed && prev.originalContent !== null) {
            rollbackWriteFn(prev.dest, prev.originalContent, prev.originalMode);
          } else if (fs.existsSync(prev.dest)) {
            rollbackUnlinkFn(prev.dest);
          }
        } catch (rbErr: any) {
          rollbackErrors.push(`${prev.name}: ${rbErr?.message || rbErr}`);
        }
      }
      const writeMsg = String(writeErr?.message || writeErr);
      if (rollbackErrors.length > 0) {
        throw new Error(
          `备份恢复写入 ${item.name} 失败（${writeMsg}），且部分文件回滚失败：${rollbackErrors.join('；')}`
        );
      }
      throw new Error(
        `备份恢复写入 ${item.name} 失败（${writeMsg}），已自动完整回滚全部已变更文件`
      );
    }
  }

  return {
    restoredFiles,
    exportedAt: bundle.exportedAt,
    appVersion: bundle.appVersion,
  };
}

export type GistFetchImpl = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string }
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export async function syncEncryptedBackupToPrivateGist(options: {
  envelope: EncryptedBackupEnvelope;
  githubToken: string;
  gistId?: string;
  fetchImpl?: GistFetchImpl;
}): Promise<{ ok: boolean; gistId?: string; htmlUrl?: string; message: string }> {
  const token = String(options.githubToken || '').trim();
  if (!token) {
    return { ok: false, message: '请提供具有 gist 权限的 GitHub Personal Access Token' };
  }
  const fetchFn: GistFetchImpl =
    options.fetchImpl || ((url, init) => (globalThis as any).fetch(url, init));
  const existingId = String(options.gistId || '').trim();
  const endpoint = existingId
    ? `https://api.github.com/gists/${encodeURIComponent(existingId)}`
    : 'https://api.github.com/gists';
  const method = existingId ? 'PATCH' : 'POST';

  const body = JSON.stringify({
    description: 'Chaoxing Signin Poll Encrypted Snapshot (AES-256-GCM)',
    public: false,
    files: {
      'chaoxing-backup.cxbackup.json': {
        content: JSON.stringify(options.envelope, null, 2),
      },
    },
  });

  try {
    const resp = await fetchFn(endpoint, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/vnd.github+json',
        'Authorization': `Bearer ${token}`,
        'User-Agent': 'chaoxing-signin-poll',
      },
      body,
    });
    const text = await resp.text();
    if (!resp.ok) {
      return { ok: false, message: `GitHub Gist 同步失败（HTTP ${resp.status}）` };
    }
    const parsed = JSON.parse(text);
    return {
      ok: true,
      gistId: String(parsed?.id || existingId),
      htmlUrl: typeof parsed?.html_url === 'string' ? parsed.html_url : undefined,
      message: '已加密同步至私有 GitHub Gist',
    };
  } catch (err: any) {
    return { ok: false, message: `GitHub Gist 网络异常：${err?.message || err}` };
  }
}
