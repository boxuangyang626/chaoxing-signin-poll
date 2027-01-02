import assert from 'assert';
import crypto from 'crypto';
import { spawnSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import {
  DashboardDataProvider,
  DashboardEditableConfig,
  DashboardOverview,
  LocalDashboardServer,
  SESSION_COOKIE_NAME,
} from '../src/dashboard/server';
import { renderDashboardHtml } from '../src/dashboard/ui';
import { getRepoRootDir } from '../src/utils/storagePath';

interface SimpleHttpResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function httpReq(
  urlStr: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<SimpleHttpResponse> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method || 'GET',
        headers: options.headers || {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function createFakeProvider(): DashboardDataProvider {
  const cfg: DashboardEditableConfig = {
    presetAddress: [],
    signDelaySec: 0,
    antiFirstEnabled: false,
    antiFirstMinSec: 0,
    antiFirstMaxSec: 0,
    multiAccountEnabled: false,
    multiAccountStaggerMinSec: 0,
    multiAccountStaggerMaxSec: 0,
    scheduleEnabled: false,
    scheduleWindows: [],
  };
  return {
    getOverview(): DashboardOverview {
      return {
        version: 'v7.2.2',
        running: true,
        startedAt: '2027-01-02T07:00:00.000Z',
        schedulerMode: 'NORMAL',
        nextPollAt: Date.now() + 60_000,
        accounts: [],
        channels: [],
        tunnel: { activeProvider: 'none', connected: false },
        stats: {
          totalAttempts: 0,
          successCount: 0,
          failedCount: 0,
          attendanceRate: 0,
          verifiedCount: 0,
          complianceChecks: 0,
          activeAlerts: 0,
        },
      };
    },
    getAttendanceRecords() {
      return [];
    },
    getSentinelAlerts() {
      return [];
    },
    getConfig() {
      return { ...cfg };
    },
    async updateConfig() {
      return { ok: true, message: 'updated' };
    },
    async clearSignedRecord() {
      return { ok: true, message: 'cleared' };
    },
    async runDiagnostics() {
      return { checkedAt: new Date().toISOString(), overall: 'ok', checks: [] };
    },
  };
}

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

async function main() {
  console.log('=== Stage14 更新提速与 401/429 防自锁回归测试 ===');

  const bootToken = crypto.randomBytes(32).toString('hex');
  const server = new LocalDashboardServer({
    host: '127.0.0.1',
    port: 0,
    provider: createFakeProvider(),
    cloudMode: true,
    bootToken,
  });

  const started = await server.start();
  const base = `http://127.0.0.1:${started.port}`;

  try {
    // 1. 同一旧失效 Cookie 在页面切换/更新重启瞬间并发打 22 个 /api/* 请求，
    //    不得把自己封成 429，且响应应清除已失效 Cookie 并带 code=session_expired 标记
    const staleCookie = `stale_legacy_${crypto.randomBytes(16).toString('hex')}`;
    const burstPaths = [
      '/api/overview',
      '/api/records',
      '/api/alerts',
      '/api/active-tasks',
      '/api/academic/radar',
      '/api/ledger/summary',
      '/api/config',
      '/api/assistant/state',
      '/api/system/update-status',
      '/api/system/manual',
      '/api/auth/sessions',
    ];
    const burstResults: SimpleHttpResponse[] = [];
    for (let round = 0; round < 2; round++) {
      const roundRes = await Promise.all(
        burstPaths.map((p) =>
          httpReq(`${base}${p}`, {
            headers: {
              'X-Forwarded-For': '198.51.100.11',
              Cookie: `${SESSION_COOKIE_NAME}=${staleCookie}`,
            },
          })
        )
      );
      burstResults.push(...roundRes);
    }
    const any429OnStaleBurst = burstResults.some((r) => r.statusCode === 429);
    assert.strictEqual(
      any429OnStaleBurst,
      false,
      `同一旧失效 Cookie 短时间内并发 22 个 /api/* 不得误触发 429 自锁，实际状态码: ${burstResults.map((r) => r.statusCode).join(',')}`
    );
    const first401 = burstResults[0];
    assert.strictEqual(first401.statusCode, 401);
    const setCookieHeader = Array.isArray(first401.headers['set-cookie'])
      ? first401.headers['set-cookie'].join('; ')
      : String(first401.headers['set-cookie'] || '');
    assert.ok(
      setCookieHeader.includes(`${SESSION_COOKIE_NAME}=`) && setCookieHeader.includes('Max-Age=0'),
      `携带失效 Cookie 触发 401 时必须附带 Set-Cookie Max-Age=0 清除死 Cookie，实际: ${setCookieHeader}`
    );
    const first401Body = JSON.parse(first401.body);
    assert.strictEqual(
      first401Body.code,
      'session_expired',
      `携带失效 Cookie 触发 401 时应返回 code=session_expired，实际: ${first401.body}`
    );

    // 2. 紧接着用有效 bootToken 打开 /?token=... 必须能直接 302 配对成功（未被误封）
    const loginRes = await httpReq(`${base}/?token=${bootToken}`, {
      headers: { 'X-Forwarded-For': '198.51.100.11', 'User-Agent': 'iPhone Safari' },
    });
    assert.strictEqual(loginRes.statusCode, 302, '并发旧 Cookie 失效后，用正确启动令牌应能正常 302 登录');
    console.log('  [PASS] 1-2. 旧失效 Cookie 并发 401 折叠防自锁 + 自动清除死 Cookie + 正确令牌立即可登');

    // 3. 外部攻击者使用不同伪造令牌暴力爆破，依然在第 16 次立刻触发 429（安全防线 0 降级）
    //    且被封后访问 GET / 必须返回带重试提示的友好 HTML 页面（而非裸 JSON），/api/* 仍返回 JSON 429 + Retry-After
    const attackerIp = '198.51.100.22';
    let lastStatus = 0;
    let lastApiRes: SimpleHttpResponse | null = null;
    for (let i = 0; i < 16; i++) {
      const r = await httpReq(`${base}/api/health`, {
        headers: {
          'X-Forwarded-For': attackerIp,
          'X-Dashboard-Token': `wrong_guess_${i}_${crypto.randomBytes(8).toString('hex')}`,
        },
      });
      lastStatus = r.statusCode;
      lastApiRes = r;
    }
    assert.strictEqual(lastStatus, 429, '不同伪造令牌连续 16 次爆破必须触发 429 封禁');
    assert.ok(lastApiRes && Number(lastApiRes.headers['retry-after']) > 0, '429 响应应携带 Retry-After 响应头');
    const api429Json = JSON.parse(lastApiRes!.body);
    assert.strictEqual(api429Json.error, 'too_many_requests');

    const root429 = await httpReq(`${base}/`, {
      headers: { 'X-Forwarded-For': attackerIp, Accept: 'text/html' },
    });
    assert.strictEqual(root429.statusCode, 429, '被封 IP 访问首页仍应返回 HTTP 429');
    assert.ok(
      String(root429.headers['content-type'] || '').includes('text/html'),
      `被封 IP 访问 GET / 应返回友好 HTML 提示页而非裸 JSON，实际 Content-Type: ${root429.headers['content-type']}`
    );
    assert.ok(
      root429.body.includes('<!DOCTYPE html>') && root429.body.includes('鉴权失败次数过多'),
      'GET / 的 429 页面应包含友好提示 HTML'
    );
    console.log('  [PASS] 3. 暴力猜解防线 0 降级（16 次即 429 + Retry-After），GET / 返回友好 HTML 卡片');

    // 4. 前端脚本契约校验：收到 401 时必须立即熔断后续轮询与 SSE 并自动跳回登录页；更新轮询遇到 401 视为重启完成
    const html = renderDashboardHtml({ nonce: 'testnonce123', title: '超星签到', version: 'v7.2.2' });
    assert.ok(html.includes('authExpired'), '前端脚本必须包含 authExpired 全局 401 熔断状态');
    assert.ok(html.includes('handleSessionExpired'), '前端脚本必须包含 handleSessionExpired 熔断跳转处理');
    assert.ok(
      /res\.status\s*===\s*401/.test(html),
      '前端 apiRequest 与 pollUntilRestarted 必须显式处理 HTTP 401'
    );
    console.log('  [PASS] 4. 前端 401 全局熔断、停 SSE 与更新重启后自动跳登录页契约通过');
  } finally {
    await server.stop();
  }

  // 5. bundle.js 支持 --main-only 极速模式（只打包 main.cjs + 资产）且并行构建
  const rootDir = getRepoRootDir();
  const bundleScript = fs.readFileSync(path.join(rootDir, 'scripts', 'bundle.js'), 'utf8');
  assert.ok(bundleScript.includes('--main-only'), 'scripts/bundle.js 必须支持 --main-only 极速模式');
  assert.ok(bundleScript.includes('Promise.all'), 'scripts/bundle.js 必须使用 Promise.all 并行构建');

  // 6. instabox-start.sh 极速更新实跑：
  //    a) 首次无锁哈希印记时必须执行 1 次 pnpm install --frozen-lockfile 并写入 .deps-lock.sha256
  //    b) 依赖锁未变更且 node_modules/esbuild 存在时，跳过 pnpm install，直接调用 bundle.js --main-only
  //    c) 依赖锁文件变更后，必须严格调用 pnpm install --frozen-lockfile（绝不跳过）
  const scriptPath = path.join(rootDir, 'scripts', 'instabox-start.sh');
  const scriptText = fs.readFileSync(scriptPath, 'utf8');
  assert.strictEqual(scriptText.includes('\r'), false, 'scripts/instabox-start.sh 必须保持纯 LF 换行');

  const bashBin = findBashExecutable();
  assert.ok(bashBin, '需要可用的 bash 实测 instabox-start.sh 极速更新');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-s14-speed-'));
  const fakeRepo = path.join(tmpRoot, 'repo');
  const fakeScripts = path.join(fakeRepo, 'scripts');
  const fakeBin = path.join(tmpRoot, 'bin');
  const fakeData = path.join(tmpRoot, 'data');
  const callLog = path.join(tmpRoot, 'calls.log');

  try {
    fs.mkdirSync(fakeScripts, { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, 'node_modules', 'esbuild'), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, 'dist'), { recursive: true });
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.mkdirSync(fakeData, { recursive: true });
    fs.copyFileSync(scriptPath, path.join(fakeScripts, 'instabox-start.sh'));
    fs.writeFileSync(path.join(fakeRepo, 'package.json'), '{"name":"test","version":"1.0.0"}\n', 'utf8');
    fs.writeFileSync(path.join(fakeRepo, 'pnpm-lock.yaml'), 'lockfileVersion: 6.0\n', 'utf8');
    fs.writeFileSync(path.join(fakeRepo, 'dist', 'main.cjs'), 'setTimeout(()=>{}, 5000);\n', 'utf8');
    fs.writeFileSync(
      path.join(fakeScripts, 'bundle.js'),
      `const fs=require("fs");fs.appendFileSync(${JSON.stringify(callLog)},"bundle.js "+process.argv.slice(2).join(" ")+"\\n");\n`,
      'utf8'
    );
    fs.writeFileSync(callLog, '', 'utf8');

    const toPosix = (p: string) => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`);
    const realNode = toPosix(process.execPath);

    fs.writeFileSync(
      path.join(fakeBin, 'git'),
      `#!/usr/bin/env bash\necho "git $*" >> "${toPosix(callLog)}"\nexit 0\n`,
      { mode: 0o755 }
    );
    fs.writeFileSync(
      path.join(fakeBin, 'pnpm'),
      `#!/usr/bin/env bash\necho "pnpm $*" >> "${toPosix(callLog)}"\nexit 0\n`,
      { mode: 0o755 }
    );
    fs.writeFileSync(
      path.join(fakeBin, 'node'),
      `#!/usr/bin/env bash\nif [[ "$1" == *"dist/main.cjs" ]]; then\n  echo "node dist/main.cjs" >> "${toPosix(callLog)}"\n  sleep 3 &\n  exit 0\nfi\nexec "${realNode}" "$@"\n`,
      { mode: 0o755 }
    );

    const envPath = `${toPosix(fakeBin)}:/usr/bin:/bin`;
    const runUpdate = () =>
      spawnSync(
        bashBin,
        ['-c', `PATH="${envPath}" CHAOXING_DATA_DIR="${toPosix(fakeData)}" DASHBOARD_PORT=59999 bash "${toPosix(path.join(fakeScripts, 'instabox-start.sh'))}" update`],
        { encoding: 'utf8' }
      );

    // 第 1 次更新（无历史锁哈希印记）：必须执行 1 次 pnpm install --frozen-lockfile 并落盘锁印记
    const first = runUpdate();
    const firstCalls = fs.readFileSync(callLog, 'utf8').split(/\r?\n/).filter(Boolean);
    assert.ok(
      firstCalls.some((l) => l === 'pnpm install --frozen-lockfile'),
      `首次无锁印记时必须跑一次 pnpm install --frozen-lockfile，实际调用: ${JSON.stringify(firstCalls)}\nstdout: ${first.stdout}\nstderr: ${first.stderr}`
    );
    assert.ok(
      firstCalls.some((l) => l.includes('bundle.js --main-only')),
      `云端 update 应直接走 node scripts/bundle.js --main-only 极速打包，实际调用: ${JSON.stringify(firstCalls)}`
    );
    assert.ok(
      fs.existsSync(path.join(fakeData, '.deps-lock.sha256')),
      '首次锁安装成功后必须写入 .deps-lock.sha256 印记'
    );

    // 第 2 次更新（package.json 与 pnpm-lock.yaml 未变化）：必须跳过 pnpm install！
    fs.writeFileSync(callLog, '', 'utf8');
    runUpdate();
    const secondCalls = fs.readFileSync(callLog, 'utf8').split(/\r?\n/).filter(Boolean);
    assert.strictEqual(
      secondCalls.some((l) => l.startsWith('pnpm install')),
      false,
      `依赖锁未变化且 node_modules 完整时应跳过 pnpm install，实际调用: ${JSON.stringify(secondCalls)}`
    );
    assert.ok(
      secondCalls.some((l) => l.includes('bundle.js --main-only')),
      `跳过安装后仍必须执行 bundle.js --main-only 打包，实际调用: ${JSON.stringify(secondCalls)}`
    );

    // 第 3 次更新（修改 pnpm-lock.yaml）：锁哈希变化，必须重新触发 pnpm install --frozen-lockfile！
    fs.writeFileSync(path.join(fakeRepo, 'pnpm-lock.yaml'), 'lockfileVersion: 6.0\n# updated dep\n', 'utf8');
    fs.writeFileSync(callLog, '', 'utf8');
    runUpdate();
    const thirdCalls = fs.readFileSync(callLog, 'utf8').split(/\r?\n/).filter(Boolean);
    assert.ok(
      thirdCalls.some((l) => l === 'pnpm install --frozen-lockfile'),
      `pnpm-lock.yaml 变化后必须重新执行 pnpm install --frozen-lockfile，实际调用: ${JSON.stringify(thirdCalls)}`
    );
    console.log('  [PASS] 5-6. 极速更新实跑通过（无依赖变更跳过 pnpm install + --main-only 打包 + 依赖变更严格锁校验）');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  console.log('=== Stage14 更新提速与 401/429 防自锁回归测试全部通过 ===');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
