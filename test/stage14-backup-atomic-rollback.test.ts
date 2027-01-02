import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  BACKUP_FORMAT_VERSION,
  encryptBackupSnapshot,
  EncryptedBackupEnvelope,
  importEncryptedDataDirBackup,
} from '../src/core/backupSnapshot';
import { atomicWriteFileSync } from '../src/utils/storagePath';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function run() {
  console.log('=== Stage14 第5条：备份全量预校验与原子回滚回归测试 ===');

  const tmpRoot = makeTempDir('cx-stage14-backup-');
  const passphrase = 'TestBackupPass!2027';

  try {
    // 1. 预校验拦截：包含损坏 JSON 时，必须在写盘前整体拒绝，前面合法文件也不能被写入
    {
      const dir = path.join(tmpRoot, 'case1-corrupt-json');
      fs.mkdirSync(dir, { recursive: true });
      const origStorage = JSON.stringify({ users: [{ phone: '13800000001', alias: '旧账号' }] });
      fs.writeFileSync(path.join(dir, 'storage.json'), origStorage, 'utf8');

      const badBundleEnv = encryptBackupSnapshot(
        {
          appVersion: 'v7.2.0',
          exportedAt: '2027-01-02T00:00:00.000Z',
          files: {
            'storage.json': JSON.stringify({ users: [{ phone: '13800009999', alias: '新账号' }] }),
            'schedule-hints.json': '{"windows": [未闭合坏JSON',
          },
        },
        passphrase
      );

      assert.throws(
        () =>
          importEncryptedDataDirBackup({
            envelope: badBundleEnv,
            passphrase,
            dataDir: dir,
          }),
        /JSON|格式|校验/i,
        '包含损坏 JSON 文件的备份必须在预校验阶段直接拒绝'
      );

      assert.strictEqual(
        fs.readFileSync(path.join(dir, 'storage.json'), 'utf8'),
        origStorage,
        '预校验失败后绝不能覆盖原有的 storage.json'
      );
      assert.strictEqual(
        fs.existsSync(path.join(dir, 'schedule-hints.json')),
        false,
        '预校验失败后绝不能写入损坏的 schedule-hints.json'
      );
      console.log('  [PASS] 1. 损坏 JSON 在写盘前被整包拦截，原目录零改动');
    }

    // 2. 预校验拦截：JSONL 第 2 行损坏、storage.json 根类型异常、空快照、非白名单/路径穿越文件名
    {
      const dir = path.join(tmpRoot, 'case2-invalid-entries');
      fs.mkdirSync(dir, { recursive: true });
      const origStorage = JSON.stringify({ users: [{ phone: '13800000002' }] });
      fs.writeFileSync(path.join(dir, 'storage.json'), origStorage, 'utf8');

      // 2a. JSONL 某行损坏
      const badJsonlEnv = encryptBackupSnapshot(
        {
          appVersion: 'v7.2.0',
          exportedAt: '2027-01-02T00:00:00.000Z',
          files: {
            'storage.json': JSON.stringify({ users: [] }),
            'sign-history.jsonl': '{"activeId":"1"}\n{broken-jsonl-line\n',
          },
        },
        passphrase
      );
      assert.throws(
        () => importEncryptedDataDirBackup({ envelope: badJsonlEnv, passphrase, dataDir: dir }),
        /sign-history\.jsonl|JSONL|行/i,
        '损坏的 JSONL 行必须在预校验阶段拒绝'
      );
      assert.strictEqual(fs.readFileSync(path.join(dir, 'storage.json'), 'utf8'), origStorage);

      // 2b. storage.json 根为数组而非对象
      const badRootEnv = encryptBackupSnapshot(
        {
          appVersion: 'v7.2.0',
          exportedAt: '2027-01-02T00:00:00.000Z',
          files: {
            'storage.json': '["not-an-object"]',
          },
        },
        passphrase
      );
      assert.throws(
        () => importEncryptedDataDirBackup({ envelope: badRootEnv, passphrase, dataDir: dir }),
        /storage\.json|对象|结构/i,
        'storage.json 根节点不是 JSON 对象时应拒绝'
      );

      // 2c. 空 files 对象拒绝
      const emptyEnv = encryptBackupSnapshot(
        {
          appVersion: 'v7.2.0',
          exportedAt: '2027-01-02T00:00:00.000Z',
          files: {},
        },
        passphrase
      );
      assert.throws(
        () => importEncryptedDataDirBackup({ envelope: emptyEnv, passphrase, dataDir: dir }),
        /不包含任何|为空|无有效/i,
        '空备份快照应拒绝恢复'
      );

      // 2d. 路径穿越或非白名单文件拒绝（不静默跳过）
      const traversalEnv = encryptBackupSnapshot(
        {
          appVersion: 'v7.2.0',
          exportedAt: '2027-01-02T00:00:00.000Z',
          files: {
            'storage.json': JSON.stringify({ users: [] }),
            '../evil.json': '{"pwn":true}',
          },
        },
        passphrase
      );
      assert.throws(
        () => importEncryptedDataDirBackup({ envelope: traversalEnv, passphrase, dataDir: dir }),
        /白名单|非法文件名|不允许/i,
        '包含路径穿越文件名的备份必须整包拒绝'
      );
      assert.strictEqual(fs.readFileSync(path.join(dir, 'storage.json'), 'utf8'), origStorage);

      const disallowedEnv = encryptBackupSnapshot(
        {
          appVersion: 'v7.2.0',
          exportedAt: '2027-01-02T00:00:00.000Z',
          files: {
            'storage.json': JSON.stringify({ users: [] }),
            'dashboard-auth.json': '{"bootTokenHash":"evil"}',
          },
        },
        passphrase
      );
      assert.throws(
        () => importEncryptedDataDirBackup({ envelope: disallowedEnv, passphrase, dataDir: dir }),
        /白名单|非法文件名|不允许/i,
        '包含非白名单机密文件名的备份必须整包拒绝'
      );
      assert.strictEqual(fs.readFileSync(path.join(dir, 'storage.json'), 'utf8'), origStorage);
      console.log('  [PASS] 2. 损坏 JSONL / 异常根结构 / 空快照 / 非白名单与路径穿越均整包拒绝');
    }

    // 3. 写盘中途失败原子回滚：混合覆盖已有文件 + 新建原本不存在文件 + 本机文件不受影响
    {
      const dir = path.join(tmpRoot, 'case3-mid-failure-rollback');
      fs.mkdirSync(dir, { recursive: true });

      const origStorageBytes = Buffer.from('{"users":[{"phone":"13800001111","alias":"原主号"}]}\n', 'utf8');
      const origSignedBytes = Buffer.from('{"old_active_1":1700000000000}\n', 'utf8');
      const localAuthBytes = Buffer.from('{"version":1,"sessions":[]}\n', 'utf8');

      fs.writeFileSync(path.join(dir, 'storage.json'), origStorageBytes);
      fs.writeFileSync(path.join(dir, 'signed.json'), origSignedBytes);
      fs.writeFileSync(path.join(dir, 'dashboard-auth.json'), localAuthBytes);

      const validEnv = encryptBackupSnapshot(
        {
          appVersion: 'v7.2.0',
          exportedAt: '2027-01-02T01:00:00.000Z',
          files: {
            'storage.json': JSON.stringify({ users: [{ phone: '13800002222', alias: '新主号' }] }),
            'schedule-hints.json': JSON.stringify({ strictScheduleMode: true, windows: [] }),
            'signed.json': JSON.stringify({ new_active_2: 1799999999999 }),
            'homework-radar.json': JSON.stringify({ items: [], partitions: {} }),
          },
        },
        passphrase
      );

      let writeCall = 0;
      assert.throws(
        () =>
          (importEncryptedDataDirBackup as any)({
            envelope: validEnv,
            passphrase,
            dataDir: dir,
            writeFileImpl: (dest: string, content: string | Buffer, mode?: number) => {
              writeCall += 1;
              if (writeCall === 3) {
                // 模拟第 3 个文件写到一半损坏并抛出磁盘满异常
                fs.writeFileSync(dest, '{"partial_corrupt', 'utf8');
                const err: any = new Error('ENOSPC: no space left on device');
                err.code = 'ENOSPC';
                throw err;
              }
              atomicWriteFileSync(dest, content, mode ?? 0o600);
            },
          }),
        /回滚|ENOSPC/i,
        '写盘中途失败必须抛出包含失败原因与回滚结果的错误'
      );

      assert.strictEqual(writeCall, 3, '应在触发第 3 个文件写盘失败后立即中止');
      assert.deepStrictEqual(
        fs.readFileSync(path.join(dir, 'storage.json')),
        origStorageBytes,
        '已覆盖的 storage.json 必须回滚到精确原字节'
      );
      assert.deepStrictEqual(
        fs.readFileSync(path.join(dir, 'signed.json')),
        origSignedBytes,
        '中途写坏的 signed.json 必须回滚到精确原字节'
      );
      assert.strictEqual(
        fs.existsSync(path.join(dir, 'schedule-hints.json')),
        false,
        '中途新创建的 schedule-hints.json 必须在回滚时被彻底删除'
      );
      assert.strictEqual(
        fs.existsSync(path.join(dir, 'homework-radar.json')),
        false,
        '未开始写入的 homework-radar.json 不应存在'
      );
      assert.deepStrictEqual(
        fs.readFileSync(path.join(dir, 'dashboard-auth.json')),
        localAuthBytes,
        '本机运行态文件 dashboard-auth.json 绝不能被恢复或回滚波及'
      );
      console.log('  [PASS] 3. 写盘中途失败原子回滚：旧文件原字节还原 + 新文件清理 + 本机文件无损');
    }

    // 4. 回滚本身失败时显式上报，绝不静默吞错
    {
      const dir = path.join(tmpRoot, 'case4-rollback-failure-report');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'storage.json'), JSON.stringify({ users: [] }), 'utf8');

      const validEnv = encryptBackupSnapshot(
        {
          appVersion: 'v7.2.0',
          exportedAt: '2027-01-02T01:30:00.000Z',
          files: {
            'storage.json': JSON.stringify({ users: [{ phone: '13800003333' }] }),
            'signed.json': JSON.stringify({ a: 1 }),
          },
        },
        passphrase
      );

      let n = 0;
      let caughtMsg = '';
      try {
        (importEncryptedDataDirBackup as any)({
          envelope: validEnv,
          passphrase,
          dataDir: dir,
          writeFileImpl: (dest: string, content: string | Buffer, mode?: number) => {
            n += 1;
            if (n === 2) {
              throw new Error('EIO: simulated disk write error');
            }
            atomicWriteFileSync(dest, content, mode ?? 0o600);
          },
          rollbackWriteFileImpl: () => {
            throw new Error('EROFS: read-only file system');
          },
        });
      } catch (err: any) {
        caughtMsg = String(err?.message || '');
      }

      assert.ok(caughtMsg.includes('EIO'), '报错必须保留原始写盘错误');
      assert.ok(
        caughtMsg.includes('回滚失败') && caughtMsg.includes('storage.json') && caughtMsg.includes('EROFS'),
        `回滚阶段若再次失败必须显式报告失败文件与原因，实际：${caughtMsg}`
      );
      console.log('  [PASS] 4. 回滚阶段二次失败显式上报，未静默吞错');
    }

    // 5. 旧版 v1 快照（6位旧口令 + 空 JSONL）向后兼容正常恢复，且保留本机运行态文件
    {
      const srcDir = path.join(tmpRoot, 'case5-legacy-src');
      const dstDir = path.join(tmpRoot, 'case5-legacy-dst');
      fs.mkdirSync(srcDir, { recursive: true });
      fs.mkdirSync(dstDir, { recursive: true });

      fs.writeFileSync(
        path.join(srcDir, 'storage.json'),
        JSON.stringify({ users: [{ phone: '13900001234', alias: '旧版v7.0主号' }] }),
        'utf8'
      );
      fs.writeFileSync(path.join(srcDir, 'signed.json'), '{}', 'utf8');
      fs.writeFileSync(path.join(srcDir, 'sign-history.jsonl'), '', 'utf8');

      // 模拟旧版 6 位口令生成的 v1 快照（绕过新版导出强口令校验，还原历史真实快照）
      const legacyBundle = {
        appVersion: 'v7.0.0',
        exportedAt: '2026-12-30T10:00:00.000Z',
        files: {
          'storage.json': fs.readFileSync(path.join(srcDir, 'storage.json'), 'utf8'),
          'signed.json': fs.readFileSync(path.join(srcDir, 'signed.json'), 'utf8'),
          'sign-history.jsonl': fs.readFileSync(path.join(srcDir, 'sign-history.jsonl'), 'utf8'),
        },
      };
      const salt = crypto.randomBytes(16);
      const iv = crypto.randomBytes(12);
      const key = crypto.scryptSync('old123', salt, 32, { N: 16384, r: 8, p: 1 });
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const ciphertext = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(legacyBundle), 'utf8')), cipher.final()]);
      const tag = cipher.getAuthTag();
      const legacyEnv: EncryptedBackupEnvelope = {
        format: BACKUP_FORMAT_VERSION,
        appVersion: 'v7.0.0',
        createdAt: legacyBundle.exportedAt,
        kdf: 'scrypt',
        kdfParams: { N: 16384, r: 8, p: 1, keyLen: 32 },
        cipher: 'aes-256-gcm',
        salt: salt.toString('base64'),
        iv: iv.toString('base64'),
        tag: tag.toString('base64'),
        ciphertext: ciphertext.toString('base64'),
        fileNames: Object.keys(legacyBundle.files),
      };
      assert.strictEqual(legacyEnv.format, BACKUP_FORMAT_VERSION);

      // 目标目录中已有本机认证文件与通知重试队列
      const authMarker = '{"version":1,"bootTokenHash":"keep-me"}';
      const queueMarker = '{"items":[]}';
      fs.writeFileSync(path.join(dstDir, 'dashboard-auth.json'), authMarker, 'utf8');
      fs.writeFileSync(path.join(dstDir, 'schedule-notify-queue.json'), queueMarker, 'utf8');

      const restored = importEncryptedDataDirBackup({
        envelope: legacyEnv,
        passphrase: 'old123',
        dataDir: dstDir,
      });

      assert.strictEqual(restored.appVersion, 'v7.0.0');
      assert.ok(restored.restoredFiles.includes('storage.json'));
      assert.ok(restored.restoredFiles.includes('signed.json'));
      assert.ok(restored.restoredFiles.includes('sign-history.jsonl'));
      const loadedStorage = JSON.parse(fs.readFileSync(path.join(dstDir, 'storage.json'), 'utf8'));
      assert.strictEqual(loadedStorage.users[0].alias, '旧版v7.0主号');
      assert.strictEqual(fs.readFileSync(path.join(dstDir, 'dashboard-auth.json'), 'utf8'), authMarker);
      assert.strictEqual(fs.readFileSync(path.join(dstDir, 'schedule-notify-queue.json'), 'utf8'), queueMarker);
      console.log('  [PASS] 5. 旧版 v1 快照（6位口令 + 空 JSONL）完全向后兼容，本机文件完整保留');
    }

    console.log('=== Stage14 第5条全部测试通过 ===');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('Stage14 第5条测试失败:', err);
  process.exit(1);
});
