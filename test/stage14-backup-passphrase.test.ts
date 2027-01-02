import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import {
  BACKUP_FORMAT_VERSION,
  BackupPlainBundle,
  decryptBackupSnapshot,
  encryptBackupSnapshot,
  EncryptedBackupEnvelope,
  exportEncryptedDataDirBackup,
  importEncryptedDataDirBackup,
} from '../src/core/backupSnapshot';
import { LocalDashboardServer } from '../src/dashboard/server';

function buildLegacyV1Envelope(bundle: BackupPlainBundle, legacyPassphrase: string): EncryptedBackupEnvelope {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const kdfParams = { N: 16384, r: 8, p: 1, keyLen: 32 };
  const key = crypto.scryptSync(legacyPassphrase, salt, kdfParams.keyLen, {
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

function httpRequest(options: {
  port: number;
  method?: string;
  reqPath: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: string; json: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        path: options.reqPath,
        method: options.method || 'GET',
        headers: options.headers || {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: any = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 0, body: text, json });
        });
      }
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function run() {
  console.log('=== Stage14 第11条（TDD）：备份强口令校验与旧快照解密兼容 ===');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-stage14-pwd-'));

  try {
    const sampleBundle: BackupPlainBundle = {
      appVersion: 'v7.2.0',
      exportedAt: '2027-01-02T00:00:00.000Z',
      files: {
        'storage.json': JSON.stringify({ users: [{ phone: '13800001234', alias: '测试号' }] }),
      },
    };

    // 1. 新导出加密必须拒绝短于 12 位的口令
    for (const shortPwd of ['', '123456', 'Abc!23456', 'MyPass2027!']) {
      assert.throws(
        () => encryptBackupSnapshot(sampleBundle, shortPwd),
        /12|口令/,
        `新导出加密应拒绝少于 12 位的口令: ${JSON.stringify(shortPwd)}`
      );
    }
    console.log('  [PASS] 1. 新导出加密拦截所有短于 12 位的口令');

    // 2. 新导出加密必须拒绝常见弱口令、空白凑位、重复/连续/键盘序列、单一字符类
    const weakPassphrases = [
      '            ',
      '   Abc123   ',
      '  aaaabbbbcccc',
      '  aa11aa11aa11b',
      'aaaaaaaaaaaa',
      '111111111111',
      'abababababab',
      '123456789012',
      'abcdefghijkl',
      'qwertyuiop12',
      'qwertyuiopas',
      'password1234',
      'Password123456',
      'admin1234567',
      'chaoxing1234',
      'onlylowercasechars',
      '987654321098',
    ];
    for (const weak of weakPassphrases) {
      assert.throws(
        () => encryptBackupSnapshot(sampleBundle, weak),
        /弱口令|过于简单|复杂度|字符|12|口令|空白|空格/,
        `新导出加密应拒绝弱口令: ${JSON.stringify(weak)}`
      );
    }
    console.log('  [PASS] 2. 新导出加密拦截常见弱口令、空白凑位、重复/连续序列与单一字符类');

    // 3. 强口令导出与恢复正常通过
    const srcDir = path.join(tmpRoot, 'src');
    const dstDir = path.join(tmpRoot, 'dst');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(dstDir, { recursive: true });
    fs.writeFileSync(
      path.join(srcDir, 'storage.json'),
      JSON.stringify({ users: [{ phone: '13800005678', alias: '强口令账号' }] }),
      'utf8'
    );

    const strongPwd = 'HuaShui#2027!SafeKey';
    const strongEnv = exportEncryptedDataDirBackup({
      passphrase: strongPwd,
      appVersion: 'v7.2.0',
      dataDir: srcDir,
    });
    const strongRestored = importEncryptedDataDirBackup({
      envelope: strongEnv,
      passphrase: strongPwd,
      dataDir: dstDir,
    });
    assert.ok(strongRestored.restoredFiles.includes('storage.json'));
    const restoredJson = JSON.parse(fs.readFileSync(path.join(dstDir, 'storage.json'), 'utf8'));
    assert.strictEqual(restoredJson.users[0].alias, '强口令账号');
    console.log('  [PASS] 3. 强口令导出与恢复正常通过');

    // 4. 解密与恢复必须 100% 兼容老版本 6 位及常见弱口令加密的旧快照，绝不锁死老备份
    const legacyCases = ['old123', '123456', 'password', '123456789012'];
    for (let i = 0; i < legacyCases.length; i += 1) {
      const oldPwd = legacyCases[i];
      const legacyBundle: BackupPlainBundle = {
        appVersion: 'v7.0.0',
        exportedAt: '2026-12-30T10:00:00.000Z',
        files: {
          'storage.json': JSON.stringify({ users: [{ phone: `1390000000${i}`, alias: `旧备份${i}` }] }),
        },
      };
      const legacyEnv = buildLegacyV1Envelope(legacyBundle, oldPwd);

      const decrypted = decryptBackupSnapshot(legacyEnv, oldPwd);
      assert.strictEqual(decrypted.appVersion, 'v7.0.0');

      const legacyDst = path.join(tmpRoot, `legacy-dst-${i}`);
      const imported = importEncryptedDataDirBackup({
        envelope: legacyEnv,
        passphrase: oldPwd,
        dataDir: legacyDst,
      });
      assert.deepStrictEqual(imported.restoredFiles, ['storage.json']);
      const parsed = JSON.parse(fs.readFileSync(path.join(legacyDst, 'storage.json'), 'utf8'));
      assert.strictEqual(parsed.users[0].alias, `旧备份${i}`);
    }
    console.log('  [PASS] 4. 老版本 6 位/弱口令旧快照全部兼容解密与恢复，未锁死任何旧备份');

    // 5. HTTP /api/backup/export 拦截弱口令并返回 400；/api/backup/import 兼容旧 6 位口令返回 200
    const httpDst = path.join(tmpRoot, 'http-dst');
    fs.mkdirSync(httpDst, { recursive: true });
    const legacyHttpEnv = buildLegacyV1Envelope(
      {
        appVersion: 'v7.0.0',
        exportedAt: '2026-12-30T10:00:00.000Z',
        files: {
          'storage.json': JSON.stringify({ users: [{ phone: '13700001234', alias: '旧HTTP备份' }] }),
        },
      },
      'old123'
    );

    const server = new LocalDashboardServer({
      port: 0,
      bootToken: 'test_token_item11_abcdef',
      provider: {
        getOverview: () => ({} as any),
        getConfig: () => ({} as any),
        updateConfig: async () => ({ ok: true, message: 'ok' }),
        triggerManualScan: async () => ({ ok: true, message: 'ok' }),
        getLogs: () => [],
        getSignHistory: () => [],
        exportEncryptedBackup: async (req: any) => ({
          ok: true,
          message: 'ok',
          envelope: exportEncryptedDataDirBackup({
            passphrase: req.passphrase,
            appVersion: 'v7.2.0',
            dataDir: srcDir,
          }),
        }),
        importEncryptedBackup: async (req: any) => {
          const r = importEncryptedDataDirBackup({
            envelope: req.envelope,
            passphrase: req.passphrase,
            dataDir: httpDst,
          });
          return { ok: true, message: 'ok', restoredFiles: r.restoredFiles, exportedAt: r.exportedAt };
        },
      } as any,
    });
    const started = await server.start();
    try {
      const headers = {
        'Content-Type': 'application/json',
        'X-Dashboard-Token': 'test_token_item11_abcdef',
      };

      const weakExport = await httpRequest({
        port: started.port,
        method: 'POST',
        reqPath: '/api/backup/export',
        headers,
        body: JSON.stringify({ passphrase: 'password1234' }),
      });
      assert.strictEqual(weakExport.status, 400, 'HTTP /api/backup/export 应拒绝弱口令返回 400');
      assert.strictEqual(weakExport.json?.ok, false);
      assert.match(String(weakExport.json?.message || ''), /弱口令|12|口令|过于简单/);

      const shortExport = await httpRequest({
        port: started.port,
        method: 'POST',
        reqPath: '/api/backup/export',
        headers,
        body: JSON.stringify({ passphrase: '123456' }),
      });
      assert.strictEqual(shortExport.status, 400, 'HTTP /api/backup/export 应拒绝 6 位口令返回 400');
      assert.match(String(shortExport.json?.message || ''), /12/);

      const legacyImport = await httpRequest({
        port: started.port,
        method: 'POST',
        reqPath: '/api/backup/import',
        headers,
        body: JSON.stringify({ passphrase: 'old123', envelope: legacyHttpEnv }),
      });
      assert.strictEqual(legacyImport.status, 200, 'HTTP /api/backup/import 应兼容旧版 6 位口令快照');
      assert.strictEqual(legacyImport.json?.ok, true);
      assert.deepStrictEqual(legacyImport.json?.restoredFiles, ['storage.json']);
      console.log('  [PASS] 5. HTTP 导出拦截弱/短口令返回 400，导入兼容旧 6 位口令返回 200');
    } finally {
      await server.stop();
    }

    console.log('=== Stage14 第11条全部测试通过 ===');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('Stage14 第11条测试失败:', err);
  process.exit(1);
});
