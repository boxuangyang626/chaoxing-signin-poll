import fs from 'fs';
import path from 'path';

function getServerRootDir(): string {
  const parentName = path.basename(path.resolve(__dirname, '..'));
  if (parentName === 'build' || parentName === 'src') {
    return path.resolve(__dirname, '../..');
  }
  return path.resolve(__dirname, '..');
}

export function getLegacyConfigsDir(): string {
  const parentName = path.basename(path.resolve(__dirname, '..'));
  if (parentName === 'build') {
    return path.resolve(__dirname, '../configs');
  }
  return path.resolve(__dirname, '../../build/configs');
}

export function getDataDir(): string {
  // eslint-disable-next-line turbo/no-undeclared-env-vars
  const envDir = String(process.env.CHAOXING_DATA_DIR || process.env.DATA_DIR || '').trim();
  if (envDir) {
    return path.resolve(envDir);
  }
  return path.join(getServerRootDir(), 'data');
}

/**
 * 解析运行时数据文件读写路径：
 * - 若独立 DATA_DIR 下已存在该文件，直接读写 DATA_DIR；
 * - 若独立 DATA_DIR 下尚无该文件但旧路径 build/configs/<name> 已存在，
 *   保留旧文件不动（只读回退），写入时落盘到 DATA_DIR（或保持显式路径）。
 */
export function resolveRuntimeReadPath(fileName: string): string {
  const dataPath = path.join(getDataDir(), fileName);
  if (fs.existsSync(dataPath)) return dataPath;
  const legacyPath = path.join(getLegacyConfigsDir(), fileName);
  if (fs.existsSync(legacyPath)) return legacyPath;
  return dataPath;
}

export function resolveRuntimeWritePath(fileName: string): string {
  return path.join(getDataDir(), fileName);
}

/**
 * 原子写入文件：先写入同目录临时文件，再 rename 替换，避免中途断电/崩溃导致 JSON 截断损坏。
 */
export function atomicWriteFileSync(filePath: string, content: string, mode = 0o600): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
    try {
      fs.renameSync(tmpPath, filePath);
    } catch {
      // Windows 偶发目标被短暂占用时兜底覆盖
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
