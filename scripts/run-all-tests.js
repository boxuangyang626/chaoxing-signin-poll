'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const testFiles = [
  'build/test/test-sim.js',
  'build/test/stage2.test.js',
  'build/test/stage3.test.js',
  'build/test/stage4.test.js',
  'build/test/stage5.test.js',
  'build/test/stage6-integration.test.js',
  'build/test/stage7-pwa-cloud.test.js',
  'build/test/stage8-v62-upgrades.test.js',
  'build/test/stage9-v70-stage1.test.js',
  'build/test/stage10-v70-stage2.test.js',
  'build/test/stage11-v70-stage3.test.js',
  'build/test/stage12-blast-radius.test.js',
  'build/test/stage13-assistant-guide.test.js',
  'build/test/stage14-auth-sessions.test.js',
  'build/test/stage14-update-lockfile.test.js',
  'build/test/stage14-homework-cache-safety.test.js',
  'build/test/stage14-notify-delivery-cooldown.test.js',
  'build/test/stage14-backup-atomic-rollback.test.js',
  'build/test/stage14-version-sync.test.js',
  'build/test/stage14-backup-passphrase.test.js',
  'build/test/stage14-homework-multiaccount.test.js',
  'build/test/stage14-homework-timezone.test.js',
  'build/test/stage14-homework-stable-id.test.js',
  'build/test/stage14-homework-status-parse.test.js',
  'build/test/stage14-update-speed-and-401-guard.test.js',
  'build/test/stage14-batch1-auth-and-update.test.js',
];

let passed = 0;
let failed = 0;
const results = [];
const totalStart = Date.now();

console.log(`=== 开始运行全量自动化回归测试（共 ${testFiles.length} 个测试套件）===\n`);

const bundleScript = path.join(rootDir, 'scripts', 'bundle.js');
console.log('>>> 自动执行单文件打包（scripts/bundle.js）...');
const bundleRes = spawnSync(process.execPath, [bundleScript], {
  cwd: rootDir,
  stdio: 'inherit',
  env: process.env,
});
if (bundleRes.status !== 0) {
  console.error(`[FAIL] 自动打包失败（exit=${bundleRes.status}），中止测试`);
  process.exit(bundleRes.status || 1);
}
console.log('');

for (const relPath of testFiles) {
  const fullPath = path.join(rootDir, relPath);
  if (!fs.existsSync(fullPath)) {
    console.error(`[FAIL] 缺少编译后的测试文件: ${relPath}（请先运行 pnpm build）`);
    failed += 1;
    results.push({ relPath, ok: false, durationMs: 0, code: -1 });
    continue;
  }

  console.log(`>>> 运行 ${relPath} ...`);
  const start = Date.now();
  const res = spawnSync(process.execPath, [fullPath], {
    cwd: rootDir,
    stdio: 'inherit',
    env: process.env,
  });
  const durationMs = Date.now() - start;
  const ok = res.status === 0;
  if (ok) {
    passed += 1;
    console.log(`<<< [PASS] ${relPath} (${durationMs}ms)\n`);
  } else {
    failed += 1;
    console.error(`<<< [FAIL] ${relPath} (exit=${res.status}, ${durationMs}ms)\n`);
  }
  results.push({ relPath, ok, durationMs, code: res.status });
}

const totalMs = Date.now() - totalStart;
console.log('=== 全量回归测试汇总 ===');
for (const item of results) {
  console.log(
    `  [${item.ok ? 'PASS' : 'FAIL'}] ${item.relPath.padEnd(38)} ${String(item.durationMs).padStart(6)}ms`
  );
}
console.log(
  `\n总计: ${passed}/${testFiles.length} 通过, ${failed} 失败, 总耗时 ${totalMs}ms`
);

if (failed > 0) {
  process.exit(1);
}
