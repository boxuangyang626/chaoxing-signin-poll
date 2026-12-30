import filehandle from 'fs';
import path from 'path';
import {
  atomicWriteFileSync,
  backupCorruptFileSync,
  resolveRuntimeReadPath,
  resolveRuntimeWritePath,
} from './storagePath';

interface LocalData {
  users: User[];
}

function readStorageData(): LocalData {
  const readPath = resolveRuntimeReadPath('storage.json');
  if (!filehandle.existsSync(readPath)) {
    return { users: [] };
  }
  try {
    const raw = filehandle.readFileSync(readPath, 'utf8').trim();
    if (!raw) return { users: [] };
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.users)) {
      return parsed as LocalData;
    }
    return { users: [] };
  } catch (err: any) {
    const bak = backupCorruptFileSync(readPath);
    console.error(
      `[存储警告] 读取 storage.json 失败${bak ? `，已备份损坏文件至 ${bak}` : ''}: ${err?.message || err}`
    );
    return { users: [] };
  }
}

/**
 * 储存用户凭证（原子写入独立 DATA_DIR/storage.json，绝不破坏旧目录内已有文件）
 */
export const storeUser = (phone: string, user: User): User[] => {
  const data: LocalData = readStorageData();
  let i = 0;
  user.phone = phone;

  for (; i < data.users.length; i++) {
    if (String(data.users[i].phone) === String(phone)) {
      data.users[i] = user;
      break;
    }
  }
  if (i === data.users.length) {
    data.users.push(user);
  }
  const writePath = resolveRuntimeWritePath('storage.json');
  atomicWriteFileSync(writePath, JSON.stringify(data, null, 2));
  return data.users;
};

export const getStoredUser = (phone: string): User | null => {
  const data: User[] = readStorageData().users;
  for (let i = 0; i < data.length; i++) {
    if (String(data[i].phone) === String(phone)) {
      return JSON.parse(JSON.stringify(data[i]));
    }
  }
  return null;
};

export const getJsonObject = (fileURL: string) => {
  const normalized = String(fileURL || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (normalized === 'configs/storage.json' || normalized === 'storage.json') {
    return readStorageData();
  }
  return JSON.parse(filehandle.readFileSync(path.join(__dirname, '../' + fileURL), 'utf8'));
};
