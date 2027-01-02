import fs from 'fs';
import path from 'path';

function findRepoRootDir(): string {
  // 单文件打包（dist/main.cjs）或便携包目录：优先认定 dist 的父目录为运行根目录
  if (path.basename(__dirname) === 'dist') {
    return path.resolve(__dirname, '..');
  }
  // 支持 src/utils、build/src/utils、build/utils 以及便携包目录定位项目根目录
  const candidates = [
    path.resolve(__dirname, '../..'),
    path.resolve(__dirname, '../../..'),
    path.resolve(__dirname, '..'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
  }
  const parent = path.basename(path.resolve(__dirname, '..'));
  const grandParent = path.basename(path.resolve(__dirname, '../..'));
  if (parent === 'src' && grandParent === 'build') {
    return path.resolve(__dirname, '../../..');
  }
  if (parent === 'src' || parent === 'build') {
    return path.resolve(__dirname, '../..');
  }
  return path.resolve(__dirname, '..');
}

export function getRepoRootDir(): string {
  return findRepoRootDir();
}

export function getLegacyConfigsDirs(): string[] {
  const root = findRepoRootDir();
  return [
    path.join(root, 'build', 'configs'),
    path.join(root, 'apps', 'server', 'build', 'configs'),
  ];
}

export function getLegacyConfigsDir(): string {
  return getLegacyConfigsDirs()[0];
}

export function getDataDir(): string {
  const envDir = String(process.env.CHAOXING_DATA_DIR || process.env.DATA_DIR || '').trim();
  if (envDir) {
    return path.resolve(envDir);
  }
  return path.join(findRepoRootDir(), 'data');
}

/**
 * 解析运行时数据文件只读路径：
 * - 若显式设置了 CHAOXING_DATA_DIR / DATA_DIR，严格隔离在该目录下（防止测试/容器穿透读取宿主配置）
 * - 默认依次查找：
 *   1) <repoRoot>/data/<fileName>
 *   2) <repoRoot>/build/configs/<fileName>
 *   3) <repoRoot>/apps/server/build/configs/<fileName>（无缝只读回退老账号配置，绝不修改旧文件）
 */
export function resolveRuntimeReadPath(fileName: string): string {
  const dataPath = path.join(getDataDir(), fileName);
  if (fs.existsSync(dataPath)) return dataPath;

  const hasExplicitEnvDir = Boolean(
    String(process.env.CHAOXING_DATA_DIR || process.env.DATA_DIR || '').trim()
  );
  if (!hasExplicitEnvDir) {
    for (const legacyDir of getLegacyConfigsDirs()) {
      const legacyPath = path.join(legacyDir, fileName);
      if (fs.existsSync(legacyPath)) {
        return legacyPath;
      }
    }
  }
  return dataPath;
}

export function resolveRuntimeWritePath(fileName: string): string {
  return path.join(getDataDir(), fileName);
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

export function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // 极短自旋兜底
    }
  }
}

export interface AtomicWriteOptions {
  mode?: number;
  maxRenameRetries?: number;
  retryDelayMs?: number;
  renameImpl?: (src: string, dst: string) => void;
}

/**
 * 原子写入文件：先写入同目录临时文件，再最多 3 次短延迟重试 rename 替换，
 * 应对 Windows 防病毒/索引器偶发短暂占用，仍失败时兜底 copyFileSync + 清理临时文件。
 */
export function atomicWriteFileSync(
  filePath: string,
  content: string | Buffer,
  modeOrOptions: number | AtomicWriteOptions = 0o600
): void {
  const opts: AtomicWriteOptions =
    typeof modeOrOptions === 'number' ? { mode: modeOrOptions } : modeOrOptions;
  const mode = opts.mode ?? 0o600;
  const maxRenameRetries = Math.max(1, opts.maxRenameRetries ?? 3);
  const retryDelayMs = opts.retryDelayMs ?? 20;
  const renameFn = opts.renameImpl ?? fs.renameSync;

  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    if (Buffer.isBuffer(content)) {
      fs.writeFileSync(tmpPath, content, { mode });
    } else {
      fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
    }
    let renamed = false;
    for (let attempt = 1; attempt <= maxRenameRetries; attempt++) {
      try {
        renameFn(tmpPath, filePath);
        renamed = true;
        break;
      } catch {
        if (attempt < maxRenameRetries) {
          sleepSyncMs(retryDelayMs * attempt);
        }
      }
    }
    if (!renamed) {
      fs.copyFileSync(tmpPath, filePath);
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // 忽略临时文件清理失败
      }
    }
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(filePath, mode);
      } catch {
        // 忽略权限设置失败
      }
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // 忽略清理异常
    }
    throw err;
  }
}

/**
 * 若 JSON 文件损坏，先备份为 .corrupt.<timestamp>.bak，防止静默覆写造成原始配置丢失。
 */
export function backupCorruptFileSync(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const backupPath = `${filePath}.corrupt.${Date.now()}.bak`;
    fs.copyFileSync(filePath, backupPath);
    return backupPath;
  } catch {
    return null;
  }
}
