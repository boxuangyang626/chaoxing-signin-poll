import assert from 'assert';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getRepoRootDir } from '../src/utils/storagePath';

function findBashExecutable(): string | null {
  const candidates = process.platform === 'win32'
    ? [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
      'bash',
    ]
    : ['bash'];
  for (const bin of candidates) {
    const res = spawnSync(bin, ['--version'], { stdio: 'ignore' });
    if (res.status === 0) return bin;
  }
  return null;
}

function main() {
  console.log('=== Stage 14-2（TDD）：更新脚本严格依赖锁（禁止 || pnpm install）===');

  const rootDir = getRepoRootDir();
  const scriptPath = path.join(rootDir, 'scripts', 'instabox-start.sh');
  const scriptContent = fs.readFileSync(scriptPath, 'utf8');

  // 1. 纯 LF 换行校验
  assert.strictEqual(scriptContent.includes('\r'), false, 'scripts/instabox-start.sh 必须保持纯 LF 换行');

  // 2. 静态检查 cmd_update：必须使用 --frozen-lockfile，严禁 || pnpm install 回落
  const cmdUpdateMatch = /cmd_update\(\)\s*\{([\s\S]*?)^\}/m.exec(scriptContent);
  assert.ok(cmdUpdateMatch, '未找到 cmd_update 函数');
  const cmdUpdateBody = cmdUpdateMatch[1];
  assert.ok(cmdUpdateBody.includes('pnpm install --frozen-lockfile'), 'cmd_update 必须执行 pnpm install --frozen-lockfile');
  assert.strictEqual(
    /\|\|\s*pnpm\s+install\b/.test(cmdUpdateBody),
    false,
    'cmd_update 严禁使用 || pnpm install 绕过依赖锁校验'
  );

  // 3. 动态实跑验证：临时目录放置假 git + 假 pnpm（--frozen-lockfile 失败），确认只调用 1 次且非 0 中止，不运行 bundle/restart
  const bashBin = findBashExecutable();
  assert.ok(bashBin, '需要可用的 bash 可执行文件来实测 scripts/instabox-start.sh');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-s14-2-'));
  const fakeRepo = path.join(tmpRoot, 'repo');
  const fakeScripts = path.join(fakeRepo, 'scripts');
  const fakeBin = path.join(tmpRoot, 'bin');
  const fakeData = path.join(tmpRoot, 'data');
  const callLog = path.join(tmpRoot, 'calls.log');

  try {
    fs.mkdirSync(fakeScripts, { recursive: true });
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.mkdirSync(fakeData, { recursive: true });
    fs.copyFileSync(scriptPath, path.join(fakeScripts, 'instabox-start.sh'));
    fs.writeFileSync(callLog, '', 'utf8');

    const toPosix = (p: string) => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`);

    fs.writeFileSync(
      path.join(fakeBin, 'git'),
      `#!/usr/bin/env bash\necho "git $*" >> "${toPosix(callLog)}"\nexit 0\n`,
      { mode: 0o755 }
    );
    fs.writeFileSync(
      path.join(fakeBin, 'pnpm'),
      `#!/usr/bin/env bash\necho "pnpm $*" >> "${toPosix(callLog)}"\nif [[ "$1" == "install" ]]; then\n  echo "ERR_PNPM_OUTDATED_LOCKFILE" >&2\n  exit 1\nfi\nexit 0\n`,
      { mode: 0o755 }
    );
    fs.writeFileSync(
      path.join(fakeBin, 'node'),
      '#!/usr/bin/env bash\nif [[ "$1" == "-p" ]]; then echo 20; exit 0; fi\nif [[ "$1" == "-v" ]]; then echo v20.0.0; exit 0; fi\nexit 0\n',
      { mode: 0o755 }
    );

    const envPath = `${toPosix(fakeBin)}:/usr/bin:/bin`;
    const runRes = spawnSync(
      bashBin,
      ['-c', `PATH="${envPath}" CHAOXING_DATA_DIR="${toPosix(fakeData)}" bash "${toPosix(path.join(fakeScripts, 'instabox-start.sh'))}" update`],
      { encoding: 'utf8' }
    );

    const calls = fs
      .readFileSync(callLog, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const pnpmCalls = calls.filter((l) => l.startsWith('pnpm '));

    assert.notStrictEqual(runRes.status, 0, '依赖锁校验失败时 update 必须以非 0 退出码中止');
    assert.deepStrictEqual(
      pnpmCalls,
      ['pnpm install --frozen-lockfile'],
      `锁定失败后绝不能再次调用无锁 pnpm install 或 pnpm bundle，实际调用: ${JSON.stringify(pnpmCalls)}`
    );
    const combinedOut = `${runRes.stdout || ''}\n${runRes.stderr || ''}`;
    assert.ok(
      combinedOut.includes('依赖锁') || combinedOut.includes('frozen-lockfile') || combinedOut.includes('中止'),
      `应输出明确的依赖锁失败中文告警，实际输出: ${combinedOut}`
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  console.log('=== Stage 14-2 测试通过 ===');
}

main();
