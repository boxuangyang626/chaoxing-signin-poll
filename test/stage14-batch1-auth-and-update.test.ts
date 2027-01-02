import assert from 'assert';
import crypto from 'crypto';
import { ChildProcess, spawn, spawnSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import { DashboardAuthStore } from '../src/dashboard/authStore';
import {
  DashboardDataProvider,
  DashboardEditableConfig,
  DashboardOverview,
  LocalDashboardServer,
  SESSION_COOKIE_NAME,
} from '../src/dashboard/server';
import { renderDashboardHtml, renderUnauthorizedHtml } from '../src/dashboard/ui';
import { getUserManualPayload } from '../src/core/userManual';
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
        agent: false,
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

function extractSessionCookie(setCookieHeader?: string | string[]): string {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  for (const item of list) {
    const m = new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`).exec(item);
    if (m && m[1]) return decodeURIComponent(m[1]);
  }
  return '';
}

function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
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
        startedAt: '2027-01-02T10:00:00.000Z',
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
    async triggerKeepalive(durationMin: number, triggerScan: boolean) {
      return {
        ok: true,
        mode: 'HOT_WINDOW',
        keepaliveRemainingSec: durationMin * 60,
        scanTriggered: triggerScan,
        message: 'ok',
      };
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

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(url: string, token: string, timeoutMs = 6000): Promise<SimpleHttpResponse | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await httpReq(url, { headers: { 'X-Dashboard-Token': token } });
      if (res.statusCode === 200) return res;
    } catch {
      // 等待服务端口就绪
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

async function main() {
  console.log('=== Stage14 第一批（TDD）：令牌返工、写盘原子性、全部失效、前端Bug、更新轮询与严锁中止 ===');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-s14-b1-'));
  try {
    // 1. 首次从旧 v7.2.0 dashboard-token.txt 迁移：
    //    - 旧启动令牌立即作废（绝不保留 7 天过渡令牌）
    //    - 签发新启动令牌写入 dashboard-token.txt (POSIX 0600)
    //    - 再次重启时不得重复作废/轮换
    const migDir = path.join(tmpDir, 'mig-legacy-txt');
    fs.mkdirSync(migDir, { recursive: true });
    const migAuthPath = path.join(migDir, 'dashboard-auth.json');
    const migTokenPath = path.join(migDir, 'dashboard-token.txt');
    const migProbePath = path.join(migDir, 'health-probe-token.txt');
    const oldTxtToken = `old_txt_${crypto.randomBytes(24).toString('hex')}`;
    fs.writeFileSync(migTokenPath, `${oldTxtToken}\n`, { mode: 0o600 });

    const s1 = new DashboardAuthStore({
      filePath: migAuthPath,
      legacyTokenFilePath: migTokenPath,
      healthProbeTokenFilePath: migProbePath,
      persistSessions: true,
    });
    const newBoot1 = s1.getInitialBootTokenForMemory();
    assert.ok(newBoot1 && newBoot1 !== oldTxtToken, '首次迁移必须生成全新启动令牌并作废旧 dashboard-token.txt');
    assert.strictEqual(s1.verifyBootToken(oldTxtToken), false, '旧启动令牌必须立即失效');
    assert.strictEqual(s1.verifyShortcutToken(oldTxtToken, 'keepalive').valid, false, '旧令牌绝不能降级为 7 天过渡令牌');
    const writtenToken1 = fs.readFileSync(migTokenPath, 'utf8').trim();
    assert.strictEqual(writtenToken1, newBoot1, '新启动令牌必须回写至 dashboard-token.txt');
    if (process.platform !== 'win32') {
      const mode = fs.statSync(migTokenPath).mode & 0o777;
      assert.strictEqual(mode, 0o600, `dashboard-token.txt 权限必须为 0600，实际: ${mode.toString(8)}`);
    }
    const rawAuth1 = fs.readFileSync(migAuthPath, 'utf8');
    assert.strictEqual(rawAuth1.includes(oldTxtToken), false, 'auth 文件不得存明文旧令牌');
    assert.strictEqual(rawAuth1.includes(newBoot1), false, 'auth 文件不得存明文新令牌');
    const probe1 = fs.readFileSync(migProbePath, 'utf8').trim();
    assert.strictEqual(s1.verifyShortcutToken(probe1, 'health').valid, true, '内部健康探活令牌应可用');

    // 第 1b 条：再次重启绝不重复轮换！
    const s1Pair = s1.createSession('iPhone Safari');
    const s1Sc = s1.createShortcutToken({ name: '新快捷令牌', scopes: ['keepalive'] });
    const s2 = new DashboardAuthStore({
      filePath: migAuthPath,
      legacyTokenFilePath: migTokenPath,
      healthProbeTokenFilePath: migProbePath,
      persistSessions: true,
    });
    assert.strictEqual(s2.verifyBootToken(newBoot1), true, '已完成迁移后重启不得重复作废/轮换新启动令牌');
    assert.strictEqual(s2.verifySession(s1Pair.sessionSecret).valid, true, '已完成迁移后重启应保留合法设备会话');
    assert.strictEqual(s2.verifyShortcutToken(s1Sc.token, 'keepalive').valid, true, '已完成迁移后重启应保留新快捷令牌');
    console.log('  [PASS] 1a-1b. 首次迁移立即作废旧令牌且只执行一次，后续重启不重复轮换');

    // 1c. 从旧 version:1 dashboard-auth.json 迁移：同时撤销旧会话、过渡令牌与旧用户 cxst_*（保留内部探活）
    const v1Dir = path.join(tmpDir, 'mig-v1-auth');
    fs.mkdirSync(v1Dir, { recursive: true });
    const v1AuthPath = path.join(v1Dir, 'dashboard-auth.json');
    const v1TokenPath = path.join(v1Dir, 'dashboard-token.txt');
    const v1ProbePath = path.join(v1Dir, 'health-probe-token.txt');
    const oldV1Boot = `old_v1_boot_${crypto.randomBytes(16).toString('hex')}`;
    const oldV1Session = `old_v1_ses_${crypto.randomBytes(16).toString('hex')}`;
    const oldV1LegacySc = `old_v1_legsc_${crypto.randomBytes(16).toString('hex')}`;
    const oldV1UserSc = `cxst_old_user_${crypto.randomBytes(16).toString('hex')}`;
    const oldV1Probe = `cxst_hp_old_${crypto.randomBytes(16).toString('hex')}`;
    fs.writeFileSync(v1TokenPath, `${oldV1Boot}\n`, { mode: 0o600 });
    fs.writeFileSync(v1ProbePath, `${oldV1Probe}\n`, { mode: 0o600 });
    fs.writeFileSync(
      v1AuthPath,
      JSON.stringify({
        version: 1,
        bootTokenHash: sha256Hex(oldV1Boot),
        bootTokenRotatedAt: Date.now() - 10_000,
        sessions: [
          {
            id: 'ses_old1',
            secretHash: sha256Hex(oldV1Session),
            deviceLabel: '旧手机',
            createdAt: Date.now() - 10_000,
            lastSeenAt: Date.now() - 1000,
            expiresAt: Date.now() + 86400_000,
          },
        ],
        shortcutTokens: [
          {
            id: 'stk_leg',
            name: '旧令牌 7 天过渡',
            tokenHash: sha256Hex(oldV1LegacySc),
            prefixMasked: 'old***leg',
            scopes: ['keepalive', 'health'],
            createdAt: Date.now() - 10_000,
            expiresAt: Date.now() + 86400_000,
            legacyMigrated: true,
          },
          {
            id: 'stk_usr',
            name: '旧用户快捷令牌',
            tokenHash: sha256Hex(oldV1UserSc),
            prefixMasked: 'cxst_old***',
            scopes: ['keepalive', 'health'],
            createdAt: Date.now() - 10_000,
            expiresAt: null,
          },
          {
            id: 'stk_hp',
            name: '本机健康探活',
            tokenHash: sha256Hex(oldV1Probe),
            prefixMasked: 'cxst_hp***',
            scopes: ['health'],
            createdAt: Date.now() - 10_000,
            expiresAt: null,
            internalHealthProbe: true,
          },
        ],
      }, null, 2),
      { mode: 0o600 }
    );

    const migratedV1 = new DashboardAuthStore({
      filePath: v1AuthPath,
      legacyTokenFilePath: v1TokenPath,
      healthProbeTokenFilePath: v1ProbePath,
      persistSessions: true,
    });
    assert.strictEqual(migratedV1.verifyBootToken(oldV1Boot), false, 'v1 旧启动令牌必须立即作废');
    assert.strictEqual(migratedV1.verifySession(oldV1Session).valid, false, 'v1 旧设备会话必须同时撤销');
    assert.strictEqual(migratedV1.verifyShortcutToken(oldV1LegacySc, 'keepalive').valid, false, 'v1 旧 7 天过渡令牌必须立即撤销');
    assert.strictEqual(migratedV1.verifyShortcutToken(oldV1UserSc, 'keepalive').valid, false, 'v1 旧用户 cxst_* 快捷指令令牌必须同时撤销');
    assert.strictEqual(
      migratedV1.verifyShortcutToken(fs.readFileSync(v1ProbePath, 'utf8').trim(), 'health').valid,
      true,
      '迁移后内部只读健康探活令牌必须仍可用'
    );
    console.log('  [PASS] 1c. 旧 v1 dashboard-auth.json 升级时同时作废旧启动令牌、旧会话、过渡令牌与旧用户 cxst_*');

    // 1d. 外部环境变量 / instabox.env 里仍填已作废旧令牌时，不得崩溃退出：
    //     改为忽略旧环境令牌、输出醒目大白话告警（零明文），旧令牌仍严格 401，继续使用有效/新生成令牌启动
    const oldEnvWarnStore = new DashboardAuthStore({
      filePath: v1AuthPath,
      legacyTokenFilePath: v1TokenPath,
      healthProbeTokenFilePath: v1ProbePath,
      envBootToken: oldV1Boot,
      persistSessions: true,
    });
    const oldEnvWarn = String((oldEnvWarnStore as any).getIgnoredRevokedEnvTokenWarning?.() || '');
    assert.ok(oldEnvWarn, '收到已作废旧环境变量令牌时必须提供告警信息且不得崩溃退出');
    assert.strictEqual(oldEnvWarn.includes(oldV1Boot), false, '告警信息严禁包含明文旧令牌');
    assert.ok(
      oldEnvWarn.includes('instabox.env') &&
      oldEnvWarn.includes('DASHBOARD_ACCESS_TOKEN') &&
      oldEnvWarn.includes('instabox-start.sh urls') &&
      oldEnvWarn.includes('dashboard-token.txt') &&
      oldEnvWarn.includes('0600'),
      `告警信息必须给出普通用户可照做的修复指引，实际: ${oldEnvWarn}`
    );
    assert.strictEqual(oldEnvWarnStore.verifyBootToken(oldV1Boot), false, '被忽略的旧环境变量令牌必须仍无法通过启动鉴权');
    assert.strictEqual(oldEnvWarnStore.verifyShortcutToken(oldV1Boot, 'keepalive').valid, false, '被忽略的旧环境变量令牌必须仍无法通过快捷指令鉴权');
    const currentV1Token = fs.readFileSync(v1TokenPath, 'utf8').trim();
    assert.strictEqual(oldEnvWarnStore.verifyBootToken(currentV1Token), true, '忽略旧环境变量令牌后应继续保留并信任现有有效启动令牌');

    // 1d-2. 首次迁移时旧脚本把旧 dashboard-token.txt 导出为 DASHBOARD_ACCESS_TOKEN：不得崩溃，应自动生成新令牌并给出告警
    const firstMigEnvDir = path.join(tmpDir, 'mig-old-env-first');
    fs.mkdirSync(firstMigEnvDir, { recursive: true });
    const firstMigAuthPath = path.join(firstMigEnvDir, 'dashboard-auth.json');
    const firstMigTokPath = path.join(firstMigEnvDir, 'dashboard-token.txt');
    const firstMigProbePath = path.join(firstMigEnvDir, 'health-probe-token.txt');
    const oldFirstEnvTok = `old_first_env_${crypto.randomBytes(20).toString('hex')}`;
    fs.writeFileSync(firstMigTokPath, `${oldFirstEnvTok}\n`, { mode: 0o600 });
    const firstMigStore = new DashboardAuthStore({
      filePath: firstMigAuthPath,
      legacyTokenFilePath: firstMigTokPath,
      healthProbeTokenFilePath: firstMigProbePath,
      envBootToken: oldFirstEnvTok,
      persistSessions: true,
    });
    const firstMigWarn = String((firstMigStore as any).getIgnoredRevokedEnvTokenWarning?.() || '');
    assert.ok(firstMigWarn, '首次迁移收到旧 env 令牌时必须记录告警并继续启动');
    assert.strictEqual(firstMigWarn.includes(oldFirstEnvTok), false, '首次迁移告警不得包含明文旧令牌');
    const firstMigNewTok = firstMigStore.getInitialBootTokenForMemory();
    assert.ok(firstMigNewTok && firstMigNewTok !== oldFirstEnvTok, '首次迁移必须自动生成全新启动令牌');
    assert.strictEqual(firstMigStore.verifyBootToken(oldFirstEnvTok), false, '旧令牌必须立即失效');
    assert.strictEqual(fs.readFileSync(firstMigTokPath, 'utf8').trim(), firstMigNewTok, '新启动令牌必须落盘到 dashboard-token.txt');
    if (process.platform !== 'win32') {
      const mode = fs.statSync(firstMigTokPath).mode & 0o777;
      assert.strictEqual(mode, 0o600, `新令牌文件权限必须为 0600，实际: ${mode.toString(8)}`);
    }

    // 1e. 新令牌文件写入失败必须明确报错（把 tokenPath 设成一个已存在的目录）
    const failTokDir = path.join(tmpDir, 'fail-tok-write');
    fs.mkdirSync(path.join(failTokDir, 'dashboard-token.txt'), { recursive: true });
    let writeFailErr = '';
    try {
      new DashboardAuthStore({
        filePath: path.join(failTokDir, 'dashboard-auth.json'),
        legacyTokenFilePath: path.join(failTokDir, 'dashboard-token.txt'),
        persistSessions: true,
      });
    } catch (err: any) {
      writeFailErr = String(err?.message || err);
    }
    assert.ok(writeFailErr, '新令牌文件写入失败时必须明确抛错，严禁静默吞错');
    console.log('  [PASS] 1d-1e. 旧环境变量令牌改为告警忽略（零明文、零崩溃、仍 401），新令牌写盘失败明确报错');

    // 1f. 独立持久化作废记录：认证文件 dashboard-auth.json 损坏或删除时，绝不得重新接受已作废环境令牌；
    //     作废记录缺失/损坏导致无法确认时，一律忽略环境令牌并自动生成新令牌
    const revPersistDir = path.join(tmpDir, 'revoked-persist');
    fs.mkdirSync(revPersistDir, { recursive: true });
    const revAuthPath = path.join(revPersistDir, 'dashboard-auth.json');
    const revTokPath = path.join(revPersistDir, 'dashboard-token.txt');
    const revProbePath = path.join(revPersistDir, 'health-probe-token.txt');
    const revStorePath = path.join(revPersistDir, 'dashboard-revoked-tokens.json');
    const revOldTok = `rev_old_tok_${crypto.randomBytes(16).toString('hex')}`;
    const revNewTokInit = `rev_init_tok_${crypto.randomBytes(16).toString('hex')}`;
    fs.writeFileSync(revTokPath, `${revOldTok}\n`, { mode: 0o600 });
    const revInitStore = new DashboardAuthStore({
      filePath: revAuthPath,
      legacyTokenFilePath: revTokPath,
      healthProbeTokenFilePath: revProbePath,
      envBootToken: revNewTokInit,
      persistSessions: true,
    });
    assert.strictEqual(revInitStore.verifyBootToken(revOldTok), false);
    assert.strictEqual(revInitStore.verifyBootToken(revNewTokInit), true);
    assert.strictEqual(fs.existsSync(revStorePath), true, '作废记录必须独立持久化至 dashboard-revoked-tokens.json');
    const revStoreRaw = fs.readFileSync(revStorePath, 'utf8');
    assert.strictEqual(revStoreRaw.includes(revOldTok), false, '独立作废记录文件不得存明文令牌');
    assert.strictEqual(revStoreRaw.includes(sha256Hex(revOldTok)), true, '独立作废记录文件必须包含已作废旧令牌哈希');

    // 1f-1(a) 损坏 dashboard-auth.json（独立作废记录仍在）：带已作废 envBootToken 重启绝不接受旧令牌
    fs.writeFileSync(revAuthPath, '{corrupt json!!!', { mode: 0o600 });
    const corruptWithRevStore = new DashboardAuthStore({
      filePath: revAuthPath,
      legacyTokenFilePath: revTokPath,
      healthProbeTokenFilePath: revProbePath,
      envBootToken: revOldTok,
      persistSessions: true,
    });
    const corruptWarnA = String(corruptWithRevStore.getIgnoredRevokedEnvTokenWarning() || '');
    assert.ok(corruptWarnA, 'auth 文件损坏且传入已作废 env 令牌时必须记录告警');
    assert.strictEqual(corruptWarnA.includes(revOldTok), false, '告警严禁包含明文令牌');
    assert.strictEqual(corruptWithRevStore.verifyBootToken(revOldTok), false, 'auth 文件损坏后绝不得重新接受已作废 env 令牌');
    assert.notStrictEqual(corruptWithRevStore.getInitialBootTokenForMemory(), revOldTok, '必须自动生成全新启动令牌');

    // 1f-1(b) 损坏 dashboard-auth.json 且删除独立作废记录（无法确认状态）：带任意 envBootToken 必须忽略并生成新令牌
    const unverifiedEnvA = `unverified_env_a_${crypto.randomBytes(16).toString('hex')}`;
    fs.writeFileSync(revAuthPath, 'not-valid-json', { mode: 0o600 });
    if (fs.existsSync(revStorePath)) fs.unlinkSync(revStorePath);
    const corruptNoRevStore = new DashboardAuthStore({
      filePath: revAuthPath,
      legacyTokenFilePath: revTokPath,
      healthProbeTokenFilePath: revProbePath,
      envBootToken: unverifiedEnvA,
      persistSessions: true,
    });
    const corruptWarnB = String(corruptNoRevStore.getIgnoredRevokedEnvTokenWarning() || '');
    assert.ok(corruptWarnB, 'auth 文件损坏且无法确认作废记录时必须忽略 env 令牌并告警');
    assert.strictEqual(corruptWarnB.includes(unverifiedEnvA), false, '告警严禁包含明文 env 令牌');
    assert.strictEqual(corruptNoRevStore.verifyBootToken(unverifiedEnvA), false, 'auth 文件损坏无法确认时绝不得接受 env 令牌');
    assert.ok(corruptNoRevStore.getInitialBootTokenForMemory() && corruptNoRevStore.getInitialBootTokenForMemory() !== unverifiedEnvA);

    // 1f-2(a) 删除 dashboard-auth.json 与 dashboard-token.txt（仅留独立作废记录）：带已作废 envBootToken 重启仍必须拒绝
    const delDir = path.join(tmpDir, 'revoked-delete');
    fs.mkdirSync(delDir, { recursive: true });
    const delAuthPath = path.join(delDir, 'dashboard-auth.json');
    const delTokPath = path.join(delDir, 'dashboard-token.txt');
    const delProbePath = path.join(delDir, 'health-probe-token.txt');
    const delRevPath = path.join(delDir, 'dashboard-revoked-tokens.json');
    const delOldTok = `del_old_tok_${crypto.randomBytes(16).toString('hex')}`;
    fs.writeFileSync(delTokPath, `${delOldTok}\n`, { mode: 0o600 });
    new DashboardAuthStore({
      filePath: delAuthPath,
      legacyTokenFilePath: delTokPath,
      healthProbeTokenFilePath: delProbePath,
      persistSessions: true,
    });
    assert.strictEqual(fs.existsSync(delRevPath), true, '迁移后必须生成独立作废记录文件');
    fs.unlinkSync(delAuthPath);
    fs.unlinkSync(delTokPath);
    const afterDelAuthOnly = new DashboardAuthStore({
      filePath: delAuthPath,
      legacyTokenFilePath: delTokPath,
      healthProbeTokenFilePath: delProbePath,
      envBootToken: delOldTok,
      persistSessions: true,
    });
    assert.ok(afterDelAuthOnly.getIgnoredRevokedEnvTokenWarning(), '删除 auth 文件后遇到已作废 env 令牌必须告警并忽略');
    assert.strictEqual(afterDelAuthOnly.verifyBootToken(delOldTok), false, '删除 auth 文件后绝不得重新接受已作废 env 令牌');
    assert.notStrictEqual(afterDelAuthOnly.getInitialBootTokenForMemory(), delOldTok, '删除 auth 文件后必须生成全新启动令牌');

    // 1f-2(b) 删除 dashboard-auth.json 且独立作废记录损坏（无法确认）：带任意 envBootToken 必须忽略并生成新令牌
    const unverifiedEnvB = `unverified_env_b_${crypto.randomBytes(16).toString('hex')}`;
    fs.unlinkSync(delAuthPath);
    fs.writeFileSync(delRevPath, '{broken_revoked', { mode: 0o600 });
    const afterDelAndBrokenRev = new DashboardAuthStore({
      filePath: delAuthPath,
      legacyTokenFilePath: delTokPath,
      healthProbeTokenFilePath: delProbePath,
      envBootToken: unverifiedEnvB,
      persistSessions: true,
    });
    assert.ok(afterDelAndBrokenRev.getIgnoredRevokedEnvTokenWarning(), '作废记录损坏无法确认时必须忽略 env 令牌并告警');
    assert.strictEqual(afterDelAndBrokenRev.verifyBootToken(unverifiedEnvB), false, '作废记录损坏无法确认时绝不得接受 env 令牌');

    // 1f-2(c) 删除 dashboard-auth.json 与 dashboard-revoked-tokens.json（仅留 health-probe-token.txt 历史痕迹，无法确认）：
    //         带任意 envBootToken 必须忽略并生成新令牌
    const unverifiedEnvC = `unverified_env_c_${crypto.randomBytes(16).toString('hex')}`;
    fs.unlinkSync(delAuthPath);
    if (fs.existsSync(delTokPath)) fs.unlinkSync(delTokPath);
    if (fs.existsSync(delRevPath)) fs.unlinkSync(delRevPath);
    const afterDelAuthAndRev = new DashboardAuthStore({
      filePath: delAuthPath,
      legacyTokenFilePath: delTokPath,
      healthProbeTokenFilePath: delProbePath,
      envBootToken: unverifiedEnvC,
      persistSessions: true,
    });
    assert.ok(afterDelAuthAndRev.getIgnoredRevokedEnvTokenWarning(), '存在历史运行痕迹但 auth/作废文件缺失时无法确认，必须忽略 env 令牌并告警');
    assert.strictEqual(afterDelAuthAndRev.verifyBootToken(unverifiedEnvC), false, '无法确认时绝不得接受 env 令牌');
    console.log('  [PASS] 1f. 独立作废记录持久化：auth 文件损坏或删除（含作废记录损坏/缺失）均绝不接受已作废/未确认 env 令牌');

    // 2. 修改环境变量 DASHBOARD_ACCESS_TOKEN 后，旧启动令牌立即失效、新值立即生效
    const envDir = path.join(tmpDir, 'env-rotate');
    fs.mkdirSync(envDir, { recursive: true });
    const envAuthPath = path.join(envDir, 'dashboard-auth.json');
    const envTokenPath = path.join(envDir, 'dashboard-token.txt');
    const envTok1 = `env_token_one_${crypto.randomBytes(16).toString('hex')}`;
    const envTok2 = `env_token_two_${crypto.randomBytes(16).toString('hex')}`;
    const envStore1 = new DashboardAuthStore({
      filePath: envAuthPath,
      legacyTokenFilePath: envTokenPath,
      envBootToken: envTok1,
      persistSessions: true,
    });
    assert.strictEqual(envStore1.verifyBootToken(envTok1), true);

    const envStore2 = new DashboardAuthStore({
      filePath: envAuthPath,
      legacyTokenFilePath: envTokenPath,
      envBootToken: envTok2,
      persistSessions: true,
    });
    assert.strictEqual(envStore2.verifyBootToken(envTok1), false, '修改 DASHBOARD_ACCESS_TOKEN 后旧启动令牌必须立即失效');
    assert.strictEqual(envStore2.verifyBootToken(envTok2), true, '修改 DASHBOARD_ACCESS_TOKEN 后新环境变量令牌必须立即生效');
    assert.strictEqual(fs.readFileSync(envTokenPath, 'utf8').trim(), envTok2, 'dashboard-token.txt 应同步为新环境变量令牌');
    console.log('  [PASS] 2. 修改 DASHBOARD_ACCESS_TOKEN 后旧值立即失效、新值立即生效');

    // 3. 撤销/轮换/创建令牌写盘失败时，内存状态不得漂移，HTTP 接口必须返回 500 失败（绝不 200）
    const failDir = path.join(tmpDir, 'persist-fail');
    fs.mkdirSync(failDir, { recursive: true });
    const failAuthPath = path.join(failDir, 'dashboard-auth.json');
    const failTokPath = path.join(failDir, 'dashboard-token.txt');
    const failProbePath = path.join(failDir, 'health-probe-token.txt');
    const failStore = new DashboardAuthStore({
      filePath: failAuthPath,
      legacyTokenFilePath: failTokPath,
      healthProbeTokenFilePath: failProbePath,
      persistSessions: true,
    });
    const failBoot = failStore.getInitialBootTokenForMemory();
    const failServer = new LocalDashboardServer({
      host: '127.0.0.1',
      port: 0,
      provider: createFakeProvider(),
      cloudMode: true,
      authStore: failStore,
      allowLegacyBootTokenApi: false,
    });
    const failStarted = await failServer.start();
    const failBase = `http://127.0.0.1:${failStarted.port}`;

    try {
      const login1 = await httpReq(`${failBase}/?token=${failBoot}`);
      assert.strictEqual(login1.statusCode, 302);
      const sesA = extractSessionCookie(login1.headers['set-cookie']);
      const login2 = await httpReq(`${failBase}/?token=${failBoot}`);
      const sesB = extractSessionCookie(login2.headers['set-cookie']);
      const scCreated = await httpReq(`${failBase}/api/auth/shortcut-tokens`, {
        method: 'POST',
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${sesA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '保持有效令牌', scopes: ['keepalive', 'health'] }),
      });
      assert.strictEqual(scCreated.statusCode, 200);
      const scObj = JSON.parse(scCreated.body);

      const listBefore = JSON.parse(
        (await httpReq(`${failBase}/api/auth/sessions`, { headers: { Cookie: `${SESSION_COOKIE_NAME}=${sesA}` } })).body
      );
      const otherSes = listBefore.sessions.find((x: any) => !x.isCurrent);
      assert.ok(otherSes);

      // 3a. 制造“可读但写盘失败”（Windows 设文件只读 0o444，POSIX 设目录只读 0o555）：鉴权可读通过，写盘必须返回 500 且完整回滚、内存零漂移
      const failRevPath = path.join(failDir, 'dashboard-revoked-tokens.json');
      const origAuthBytes = fs.readFileSync(failAuthPath);
      const origRevBytes = fs.existsSync(failRevPath) ? fs.readFileSync(failRevPath) : null;
      const setWriteBlocked = (blocked: boolean) => {
        if (process.platform === 'win32') {
          fs.chmodSync(failAuthPath, blocked ? 0o444 : 0o666);
        } else {
          fs.chmodSync(failDir, blocked ? 0o555 : 0o755);
        }
      };
      setWriteBlocked(true);
      try {
        const revSesFail = await httpReq(`${failBase}/api/auth/sessions/revoke`, {
          method: 'POST',
          headers: { Cookie: `${SESSION_COOKIE_NAME}=${sesA}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: otherSes.id }),
        });
        assert.strictEqual(revSesFail.statusCode, 500, '撤销会话写盘失败必须返回 500，绝不假装 200');
        assert.strictEqual(failStore.verifySession(sesB).valid, true, '撤销会话写盘失败时内存状态不得漂移（sesB 必须仍有效）');

        const revScFail = await httpReq(`${failBase}/api/auth/shortcut-tokens/revoke`, {
          method: 'POST',
          headers: { Cookie: `${SESSION_COOKIE_NAME}=${sesA}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: scObj.id }),
        });
        assert.strictEqual(revScFail.statusCode, 500, '撤销快捷令牌写盘失败必须返回 500');
        assert.strictEqual(failStore.verifyShortcutToken(scObj.token, 'keepalive').valid, true, '撤销快捷令牌写盘失败时内存不得漂移');

        const rotFail = await httpReq(`${failBase}/api/auth/boot-token/rotate`, {
          method: 'POST',
          headers: { Cookie: `${SESSION_COOKIE_NAME}=${sesA}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ revokeAllSessions: true }),
        });
        assert.strictEqual(rotFail.statusCode, 500, '轮换启动令牌写盘失败必须返回 500');
        assert.strictEqual(failStore.verifyBootToken(failBoot), true, '轮换失败时旧启动令牌不得在内存中失效');
        assert.strictEqual(failStore.verifySession(sesA).valid, true, '轮换失败时当前会话不得被内存清空');
        assert.strictEqual(failStore.verifyShortcutToken(scObj.token, 'keepalive').valid, true, '轮换失败时快捷令牌不得被内存清空');

        const revAllAuthFail = await httpReq(`${failBase}/api/auth/sessions/revoke`, {
          method: 'POST',
          headers: { Cookie: `${SESSION_COOKIE_NAME}=${sesA}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ all: true, keepCurrent: false }),
        });
        assert.strictEqual(revAllAuthFail.statusCode, 500, '全部失效（auth 文件写盘失败）必须返回 500');
        assert.strictEqual(revAllAuthFail.headers['set-cookie'], undefined, '全部失效失败时不得下发清除 Cookie 头');
        assert.strictEqual(failStore.verifyBootToken(failBoot), true, '全部失效失败时旧启动令牌不得失效');
        assert.strictEqual(failStore.verifySession(sesA).valid, true, '全部失效失败时当前会话不得被内存清空');
        assert.strictEqual(failStore.verifyShortcutToken(scObj.token, 'keepalive').valid, true, '全部失效失败时快捷令牌不得被内存清空');
        if (origRevBytes) {
          assert.strictEqual(
            fs.readFileSync(failRevPath).equals(origRevBytes),
            true,
            'auth 写盘失败时必须完整回滚 dashboard-revoked-tokens.json'
          );
        }
      } finally {
        setWriteBlocked(false);
      }
      assert.strictEqual(fs.readFileSync(failAuthPath).equals(origAuthBytes), true, '写盘失败后 dashboard-auth.json 必须原样不变');

      // 3b. 磁盘状态读不出时（损坏 / 删除）：必须 fail-closed 拒绝全部鉴权与全部写入，绝不拿旧内存覆盖磁盘
      fs.writeFileSync(failAuthPath, '{corrupted_runtime_auth_json', { mode: 0o600 });
      assert.strictEqual(failStore.verifyBootToken(failBoot), false, '运行时 auth 文件损坏时 verifyBootToken 必须返回 false');
      assert.strictEqual(failStore.verifySession(sesA).valid, false, '运行时 auth 文件损坏时 verifySession 必须返回 false');
      assert.strictEqual(failStore.verifyShortcutToken(scObj.token, 'keepalive').valid, false, '运行时 auth 文件损坏时 verifyShortcutToken 必须返回 false');
      assert.strictEqual((await httpReq(`${failBase}/?token=${failBoot}`)).statusCode, 401, '运行时 auth 文件损坏时 /?token= 必须返回 401');
      assert.strictEqual(
        (await httpReq(`${failBase}/api/overview`, { headers: { Cookie: `${SESSION_COOKIE_NAME}=${sesA}` } })).statusCode,
        401,
        '运行时 auth 文件损坏时会话接口必须返回 401'
      );
      assert.strictEqual(
        (await httpReq(`${failBase}/api/keepalive?token=${scObj.token}&duration=15&scan=0`)).statusCode,
        401,
        '运行时 auth 文件损坏时快捷令牌接口必须返回 401'
      );
      assert.throws(() => failStore.createSession('ShouldFail'), 'auth 文件损坏时 createSession 必须抛错拒绝写入');
      assert.throws(() => failStore.revokeSession(otherSes.id), 'auth 文件损坏时 revokeSession 必须抛错拒绝写入');
      assert.throws(() => failStore.rotateBootToken({ revokeAllSessions: false }), 'auth 文件损坏时 rotateBootToken 必须抛错拒绝写入');
      assert.throws(() => failStore.createShortcutToken({ name: 'X', scopes: ['health'] }), 'auth 文件损坏时 createShortcutToken 必须抛错拒绝写入');
      assert.throws(() => failStore.listState(), 'auth 文件损坏时 listState 必须抛错绝不返回旧内存');
      assert.strictEqual(
        fs.readFileSync(failAuthPath, 'utf8'),
        '{corrupted_runtime_auth_json',
        'auth 文件损坏拒绝写入时绝不得用旧内存覆写磁盘'
      );

      fs.unlinkSync(failAuthPath);
      assert.strictEqual(failStore.verifyBootToken(failBoot), false, '运行时 auth 文件缺失时 verifyBootToken 必须返回 false');
      assert.strictEqual(failStore.verifySession(sesA).valid, false, '运行时 auth 文件缺失时 verifySession 必须返回 false');
      assert.strictEqual(
        (await httpReq(`${failBase}/api/overview`, { headers: { Cookie: `${SESSION_COOKIE_NAME}=${sesA}` } })).statusCode,
        401,
        '运行时 auth 文件缺失时 HTTP 鉴权必须返回 401'
      );
      assert.throws(() => failStore.createSession('ShouldFailMissing'), 'auth 文件缺失时 createSession 必须抛错拒绝写入');
      assert.throws(() => failStore.rotateBootToken({ revokeAllSessions: true }), 'auth 文件缺失时 rotateBootToken 必须抛错拒绝写入');
      assert.strictEqual(fs.existsSync(failAuthPath), false, 'auth 文件缺失拒绝写入后绝不得用旧内存重建磁盘文件');

      // 恢复原始 auth 文件，验证所有原凭证完好无损，然后测 dashboard-token.txt 写盘失败回滚
      fs.writeFileSync(failAuthPath, origAuthBytes, { mode: 0o600 });
      assert.strictEqual(failStore.verifyBootToken(failBoot), true, '恢复 auth 文件后原启动令牌应立即可用');
      assert.strictEqual(failStore.verifySession(sesA).valid, true, '恢复 auth 文件后原会话 sesA 应立即可用');
      const origAuthBeforeTokFail = fs.readFileSync(failAuthPath);
      fs.unlinkSync(failTokPath);
      fs.mkdirSync(failTokPath);

      const revAllTokFail = await httpReq(`${failBase}/api/auth/sessions/revoke`, {
        method: 'POST',
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${sesA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ all: true, keepCurrent: false }),
      });
      assert.strictEqual(revAllTokFail.statusCode, 500, '全部失效（token 文件写盘失败）必须返回 500');
      assert.strictEqual(revAllTokFail.headers['set-cookie'], undefined, 'token 文件写盘失败时不得下发清除 Cookie 头');
      assert.strictEqual(
        fs.readFileSync(failAuthPath).equals(origAuthBeforeTokFail),
        true,
        'token 文件写盘失败时必须完整回滚 dashboard-auth.json'
      );
      assert.strictEqual(failStore.verifyBootToken(failBoot), true, 'token 文件写盘失败时旧启动令牌必须仍有效');
      assert.strictEqual(failStore.verifySession(sesA).valid, true, 'token 文件写盘失败时旧会话必须仍有效');
      assert.strictEqual(failStore.verifyShortcutToken(scObj.token, 'keepalive').valid, true, 'token 文件写盘失败时旧快捷令牌必须仍有效');

      // 恢复 token 文件以便测 #4
      fs.rmdirSync(failTokPath);
      fs.writeFileSync(failTokPath, `${failBoot}\n`, { mode: 0o600 });
      console.log('  [PASS] 3. 写盘失败完整回滚 500 + 磁盘状态不可读/缺失严格 fail-closed 拒绝鉴权和写入');

      // 4. “全部失效”一次完成：更换启动令牌 + 撤销全部会话 + 撤销全部用户 cxst_*（仅保留内部只读健康探活令牌）
      const revokeAllRes = await httpReq(`${failBase}/api/auth/sessions/revoke`, {
        method: 'POST',
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${sesA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ all: true, keepCurrent: false }),
      });
      assert.strictEqual(revokeAllRes.statusCode, 200);
      const revokeAllJson = JSON.parse(revokeAllRes.body);
      assert.strictEqual(revokeAllJson.ok, true);
      assert.ok(revokeAllJson.bootToken && revokeAllJson.bootToken !== failBoot, '全部失效必须同时更换启动令牌');
      assert.ok(
        typeof revokeAllJson.launchUrl === 'string' && revokeAllJson.launchUrl.includes(`?token=${revokeAllJson.bootToken}`),
        '全部失效必须返回含新启动令牌的一次性配对链接 launchUrl'
      );
      assert.strictEqual(
        (await httpReq(`${failBase}/?token=${failBoot}`)).statusCode,
        401,
        '全部失效后旧启动令牌 HTTP 访问必须返回 401'
      );
      assert.strictEqual(
        (await httpReq(`${failBase}/api/overview`, { headers: { Cookie: `${SESSION_COOKIE_NAME}=${sesA}` } })).statusCode,
        401,
        '全部失效后旧会话 sesA HTTP 访问必须返回 401'
      );
      assert.strictEqual(
        (await httpReq(`${failBase}/api/overview`, { headers: { Cookie: `${SESSION_COOKIE_NAME}=${sesB}` } })).statusCode,
        401,
        '全部失效后旧会话 sesB HTTP 访问必须返回 401'
      );
      assert.strictEqual(
        (await httpReq(`${failBase}/api/keepalive?token=${scObj.token}&duration=15&scan=0`)).statusCode,
        401,
        '全部失效后旧用户 cxst_* HTTP 访问必须返回 401'
      );
      const probeAfterAll = fs.readFileSync(failProbePath, 'utf8').trim();
      assert.strictEqual(
        (await httpReq(`${failBase}/api/health`, { headers: { 'X-Dashboard-Token': probeAfterAll } })).statusCode,
        200,
        '全部失效后内部只读健康探活令牌访问 /api/health 必须仍返回 200'
      );
      assert.strictEqual(
        (await httpReq(`${failBase}/api/keepalive?token=${probeAfterAll}&duration=15&scan=0`)).statusCode,
        403,
        '内部健康探活令牌不得拥有 keepalive 越权'
      );
      const newLaunchParsed = new URL(revokeAllJson.launchUrl);
      const newLoginRes = await httpReq(`${failBase}${newLaunchParsed.pathname}${newLaunchParsed.search}`);
      assert.strictEqual(newLoginRes.statusCode, 302, '全部失效返回的新配对链接必须可正常登录换取会话');
      const newSesCookie = extractSessionCookie(newLoginRes.headers['set-cookie']);
      assert.ok(newSesCookie, '新配对链接必须签发新会话 Cookie');
      assert.strictEqual(
        (await httpReq(`${failBase}/api/overview`, { headers: { Cookie: `${SESSION_COOKIE_NAME}=${newSesCookie}` } })).statusCode,
        200,
        '使用新配对链接登录后访问 /api/overview 必须返回 200'
      );
      console.log('  [PASS] 4. 全部失效一次完成（换启动令牌+清全部会话+清用户 cxst_*），旧凭证全 401、新链接可登录');
    } finally {
      await failServer.stop();
    }

    // 4b. 前端 ui.ts 会话面板 Bug 修复 + 登录页/说明书大白话引导 + 更新轮询严谨契约（item 1, 4, 5）
    const dashHtml = renderDashboardHtml({ nonce: 'b1nonce', title: '测试看板', version: 'v7.2.2' });
    assert.strictEqual(/\bclearChildren\s*\(/.test(dashHtml), false, 'ui.ts 严禁调用未定义的 clearChildren');
    assert.strictEqual(/\bmakeEmptyRow\s*\(/.test(dashHtml), false, 'ui.ts 严禁调用未定义的 makeEmptyRow');
    assert.strictEqual(/\bformatDateTimeShort\s*\(/.test(dashHtml), false, 'ui.ts 严禁调用未定义的 formatDateTimeShort');
    assert.ok(dashHtml.includes('renderAuthSessions(res.data)'), 'refreshAuthSessions 必须传递 res.data');
    assert.ok(dashHtml.includes('btn-auth-revoke-all'), '会话卡片应提供「全部失效」操作按钮');
    assert.ok(dashHtml.includes('id="btn-auth-confirm-go-login"'), '全部失效后必须提供用户确认已保存后再跳转登录的按钮');
    assert.ok(dashHtml.includes('requireConfirmRedirect'), 'showAuthOneTimeSecret 应支持 requireConfirmRedirect 模式');
    assert.strictEqual(/\sstyle="/i.test(dashHtml), false, '严禁引入行内 style 属性');
    assert.strictEqual(/\sonclick=/i.test(dashHtml), false, '严禁引入内联 onclick 事件');
    const revokeAllIdx = dashHtml.indexOf('$("btn-auth-revoke-all").addEventListener');
    assert.ok(revokeAllIdx >= 0, '必须找到 btn-auth-revoke-all 事件绑定');
    const revokeAllBlock = dashHtml.slice(revokeAllIdx, revokeAllIdx + 1800);
    const nextBtnIdx = revokeAllBlock.indexOf('$("btn-auth-rotate-boot")');
    const revokeAllHandler = nextBtnIdx > 0 ? revokeAllBlock.slice(0, nextBtnIdx) : revokeAllBlock;
    assert.strictEqual(
      revokeAllHandler.includes('handleSessionExpired('),
      false,
      '全部失效成功后严禁调用 handleSessionExpired 在 700ms 后自动跳走'
    );
    assert.ok(
      revokeAllHandler.includes('requireConfirmRedirect: true') && revokeAllHandler.includes('showAuthOneTimeSecret('),
      '全部失效成功后必须展示一次性新配对链接并等待用户确认保存后再跳登录页'
    );
    assert.ok(
      dashHtml.includes('更新结果尚未确认') || dashHtml.includes('更新结果未确认'),
      '更新轮询遇 401 必须明确提示登录失效且更新结果未确认，不得判定成功'
    );
    assert.strictEqual(
      dashHtml.includes('云端已完成更新，正在前往重新验证令牌'),
      false,
      '严禁在更新轮询收到 401 时宣称云端已完成更新'
    );
    assert.ok(dashHtml.includes('expectedCommit'), 'pollUntilRestarted 必须校验预期 remoteCommit / 版本');
    assert.ok(dashHtml.includes('=== "failed"'), 'pollUntilRestarted 遇到更新 failed 状态必须立刻停止轮询并提示失败原因');

    const unauthHtml = renderUnauthorizedHtml({ nonce: 'b1unauth' });
    assert.ok(
      unauthHtml.includes('instabox-start.sh urls') && unauthHtml.includes('dashboard-token.txt'),
      '登录页必须用大白话说明云端和本机安全取得新令牌的方法'
    );
    const manual = getUserManualPayload('v7.2.2');
    const manualText = JSON.stringify(manual);
    assert.ok(manualText.includes('instabox-start.sh urls'), '说明书必须包含安全获取新令牌的大白话说明');
    console.log('  [PASS] 4b-5. 前端未定义函数清零、res.data 修复、大白话登录指引及更新轮询严谨契约通过');

    // 6. instabox-start.sh 严格冻结锁：缺 pnpm 仅有 npm、缺 pnpm-lock.yaml、--frozen-lockfile 失败均中止，
    //    且 instabox.env 里填旧令牌时拒绝启动，rotate-token --revoke-sessions 同步清空用户 cxst_*
    const rootDir = getRepoRootDir();
    const scriptPath = path.join(rootDir, 'scripts', 'instabox-start.sh');
    const scriptText = fs.readFileSync(scriptPath, 'utf8');
    assert.strictEqual(scriptText.includes('\r'), false, 'scripts/instabox-start.sh 必须保持纯 LF 换行');
    const bashBin = findBashExecutable();
    assert.ok(bashBin, '需要 bash 实测 instabox-start.sh');

    const shRoot = path.join(tmpDir, 'sh-tests');
    const fakeRepo = path.join(shRoot, 'repo');
    const fakeScripts = path.join(fakeRepo, 'scripts');
    const fakeData = path.join(shRoot, 'data');
    const binNpmOnly = path.join(shRoot, 'bin-npm-only');
    const callLog = path.join(shRoot, 'calls.log');
    fs.mkdirSync(fakeScripts, { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, 'node_modules', 'esbuild'), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, 'dist'), { recursive: true });
    fs.mkdirSync(fakeData, { recursive: true });
    fs.mkdirSync(binNpmOnly, { recursive: true });
    fs.copyFileSync(scriptPath, path.join(fakeScripts, 'instabox-start.sh'));
    fs.writeFileSync(path.join(fakeRepo, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
    fs.writeFileSync(path.join(fakeRepo, 'pnpm-lock.yaml'), 'lockfileVersion: 6.0\n');
    fs.writeFileSync(
      path.join(fakeScripts, 'bundle.js'),
      `require('fs').appendFileSync(${JSON.stringify(callLog)}, 'bundle.js\\n');\n`
    );

    const toPosix = (p: string) => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`);
    const realNode = toPosix(process.execPath);
    fs.writeFileSync(
      path.join(binNpmOnly, 'git'),
      `#!/usr/bin/env bash\necho "git $*" >> "${toPosix(callLog)}"\nexit 0\n`,
      { mode: 0o755 }
    );
    fs.writeFileSync(
      path.join(binNpmOnly, 'npm'),
      `#!/usr/bin/env bash\necho "npm $*" >> "${toPosix(callLog)}"\nexit 0\n`,
      { mode: 0o755 }
    );
    fs.writeFileSync(
      path.join(binNpmOnly, 'node'),
      `#!/usr/bin/env bash\nif [[ "$1" == *"dist/main.cjs" ]]; then echo "node dist/main.cjs" >> "${toPosix(callLog)}"; exit 0; fi\nexec "${realNode}" "$@"\n`,
      { mode: 0o755 }
    );

    // 6a. 缺少 pnpm 只有 npm 且依赖变化（无印记）-> 必须非 0 中止，不写印记、不打包、不重启
    fs.writeFileSync(callLog, '');
    const npmOnlyRes = spawnSync(
      bashBin,
      ['-c', `PATH="${toPosix(binNpmOnly)}:/usr/bin:/bin" CHAOXING_DATA_DIR="${toPosix(fakeData)}" bash "${toPosix(path.join(fakeScripts, 'instabox-start.sh'))}" update`],
      { encoding: 'utf8' }
    );
    const npmOnlyCalls = fs.readFileSync(callLog, 'utf8');
    assert.notStrictEqual(npmOnlyRes.status, 0, '依赖变更且缺少 pnpm 只有 npm 时必须中止更新');
    assert.strictEqual(npmOnlyCalls.includes('bundle.js'), false, '中止后严禁打包');
    assert.strictEqual(npmOnlyCalls.includes('dist/main.cjs'), false, '中止后严禁重启');
    assert.strictEqual(fs.existsSync(path.join(fakeData, '.deps-lock.sha256')), false, '中止后严禁写入锁印记');

    // 6b. 缺少 pnpm-lock.yaml 且依赖需要安装 -> 必须非 0 中止，不打包、不重启
    fs.unlinkSync(path.join(fakeRepo, 'pnpm-lock.yaml'));
    const binWithPnpm = path.join(shRoot, 'bin-with-pnpm');
    fs.mkdirSync(binWithPnpm, { recursive: true });
    fs.copyFileSync(path.join(binNpmOnly, 'git'), path.join(binWithPnpm, 'git'));
    fs.copyFileSync(path.join(binNpmOnly, 'node'), path.join(binWithPnpm, 'node'));
    fs.writeFileSync(
      path.join(binWithPnpm, 'pnpm'),
      `#!/usr/bin/env bash\necho "pnpm $*" >> "${toPosix(callLog)}"\nexit 0\n`,
      { mode: 0o755 }
    );
    fs.writeFileSync(callLog, '');
    const noLockRes = spawnSync(
      bashBin,
      ['-c', `PATH="${toPosix(binWithPnpm)}:/usr/bin:/bin" CHAOXING_DATA_DIR="${toPosix(fakeData)}" bash "${toPosix(path.join(fakeScripts, 'instabox-start.sh'))}" update`],
      { encoding: 'utf8' }
    );
    const noLockCalls = fs.readFileSync(callLog, 'utf8');
    assert.notStrictEqual(noLockRes.status, 0, '缺少 pnpm-lock.yaml 时必须中止更新');
    assert.strictEqual(noLockCalls.includes('bundle.js'), false, '缺锁文件中止后严禁打包');
    assert.strictEqual(noLockCalls.includes('dist/main.cjs'), false, '缺锁文件中止后严禁重启');

    // 6c. rotate-token --revoke-sessions 同时撤销用户快捷指令令牌并保留内部健康探活令牌
    const rotAuthPath = path.join(fakeData, 'dashboard-auth.json');
    fs.writeFileSync(
      rotAuthPath,
      JSON.stringify({
        version: 2,
        bootTokenHash: sha256Hex('old_boot'),
        bootTokenRotatedAt: Date.now(),
        legacyMigrationCompletedAt: Date.now(),
        sessions: [{ id: 's1', secretHash: sha256Hex('sec1'), deviceLabel: 'iPhone', createdAt: 1, lastSeenAt: 1, expiresAt: Date.now() + 999999 }],
        shortcutTokens: [
          { id: 'u1', name: '用户', tokenHash: sha256Hex('cxst_user'), prefixMasked: 'cxst***', scopes: ['keepalive'], createdAt: 1, expiresAt: null },
          { id: 'hp1', name: '探活', tokenHash: sha256Hex('cxst_hp'), prefixMasked: 'cxst_hp***', scopes: ['health'], createdAt: 1, expiresAt: null, internalHealthProbe: true },
        ],
      }),
      { mode: 0o600 }
    );
    const rotRes = spawnSync(
      bashBin,
      ['-c', `PATH="${toPosix(binWithPnpm)}:/usr/bin:/bin" CHAOXING_DATA_DIR="${toPosix(fakeData)}" bash "${toPosix(path.join(fakeScripts, 'instabox-start.sh'))}" rotate-token --revoke-sessions`],
      { encoding: 'utf8' }
    );
    assert.strictEqual(rotRes.status, 0, `rotate-token --revoke-sessions 应成功: ${rotRes.stderr}`);
    const afterRot = JSON.parse(fs.readFileSync(rotAuthPath, 'utf8'));
    assert.strictEqual(afterRot.sessions.length, 0, 'sessions 必须清空');
    assert.strictEqual(
      afterRot.shortcutTokens.filter((t: any) => !t.internalHealthProbe).length,
      0,
      'rotate-token --revoke-sessions 必须同时撤销全部用户快捷指令令牌'
    );
    assert.strictEqual(
      afterRot.shortcutTokens.filter((t: any) => t.internalHealthProbe).length,
      1,
      'rotate-token --revoke-sessions 必须保留内部只读健康探活令牌'
    );

    // 6d. cmd_rotate_token 原子性：任一步写失败完整回滚且返回非 0，不留分裂状态
    const atomDir = path.join(shRoot, 'atomic-rotate');
    const atomAuthPath = path.join(atomDir, 'dashboard-auth.json');
    const atomTokPath = path.join(atomDir, 'dashboard-token.txt');
    fs.mkdirSync(atomDir, { recursive: true });
    const atomOrigAuth = JSON.stringify({
      version: 2,
      bootTokenHash: sha256Hex('atom_orig_boot'),
      bootTokenRotatedAt: 1000,
      legacyMigrationCompletedAt: 1000,
      sessions: [{ id: 'keep_s1', secretHash: sha256Hex('keep_sec1'), deviceLabel: 'iPhone', createdAt: 1, lastSeenAt: 1, expiresAt: Date.now() + 999999 }],
      shortcutTokens: [],
    }, null, 2) + '\n';
    fs.writeFileSync(atomAuthPath, atomOrigAuth, { mode: 0o600 });
    fs.mkdirSync(atomTokPath);
    const atomFailTokRes = spawnSync(
      bashBin,
      ['-c', `PATH="${toPosix(binWithPnpm)}:/usr/bin:/bin" CHAOXING_DATA_DIR="${toPosix(atomDir)}" bash "${toPosix(path.join(fakeScripts, 'instabox-start.sh'))}" rotate-token --revoke-sessions`],
      { encoding: 'utf8' }
    );
    assert.notStrictEqual(atomFailTokRes.status, 0, 'token 文件写失败时 rotate-token 必须返回非 0');
    assert.strictEqual(
      fs.readFileSync(atomAuthPath, 'utf8'),
      atomOrigAuth,
      'token 文件写失败时 dashboard-auth.json 必须完整回滚，严禁留分裂状态'
    );

    const atomDir2 = path.join(shRoot, 'atomic-rotate-2');
    const atomAuthPath2 = path.join(atomDir2, 'dashboard-auth.json');
    const atomTokPath2 = path.join(atomDir2, 'dashboard-token.txt');
    fs.mkdirSync(atomDir2, { recursive: true });
    const atomOrigTok = `atom_orig_tok_${crypto.randomBytes(16).toString('hex')}\n`;
    fs.writeFileSync(atomTokPath2, atomOrigTok, { mode: 0o600 });
    fs.mkdirSync(atomAuthPath2);
    const atomFailAuthRes = spawnSync(
      bashBin,
      ['-c', `PATH="${toPosix(binWithPnpm)}:/usr/bin:/bin" CHAOXING_DATA_DIR="${toPosix(atomDir2)}" bash "${toPosix(path.join(fakeScripts, 'instabox-start.sh'))}" rotate-token`],
      { encoding: 'utf8' }
    );
    assert.notStrictEqual(atomFailAuthRes.status, 0, 'auth 文件写失败时 rotate-token 必须返回非 0');
    assert.strictEqual(
      fs.readFileSync(atomTokPath2, 'utf8'),
      atomOrigTok,
      'auth 文件写失败时 dashboard-token.txt 必须保持原样未被篡改'
    );

    // 6e. print_urls / cmd_urls 核对 bootTokenHash：绝不打印已作废的 instabox.env 旧令牌，均不匹配时非 0 退出
    const urlsDir = path.join(shRoot, 'urls-verify');
    fs.mkdirSync(urlsDir, { recursive: true });
    const urlsValidTok = `valid_tok_${crypto.randomBytes(16).toString('hex')}`;
    const urlsStaleEnvTok = `stale_env_tok_${crypto.randomBytes(16).toString('hex')}`;
    const urlsWrongTok = `wrong_file_tok_${crypto.randomBytes(16).toString('hex')}`;
    fs.writeFileSync(
      path.join(urlsDir, 'dashboard-auth.json'),
      JSON.stringify({
        version: 2,
        bootTokenHash: sha256Hex(urlsValidTok),
        bootTokenRotatedAt: Date.now(),
        legacyMigrationCompletedAt: Date.now(),
        revokedLegacyBootTokenHashes: [sha256Hex(urlsStaleEnvTok)],
        sessions: [],
        shortcutTokens: [],
      }),
      { mode: 0o600 }
    );
    fs.writeFileSync(path.join(urlsDir, 'dashboard-token.txt'), `${urlsValidTok}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(urlsDir, 'instabox.env'), `DASHBOARD_ACCESS_TOKEN=${urlsStaleEnvTok}\n`, { mode: 0o600 });
    const urlsOkRes = spawnSync(
      bashBin,
      ['-c', `PATH="${toPosix(binWithPnpm)}:/usr/bin:/bin" CHAOXING_DATA_DIR="${toPosix(urlsDir)}" bash "${toPosix(path.join(fakeScripts, 'instabox-start.sh'))}" urls`],
      { encoding: 'utf8' }
    );
    assert.strictEqual(urlsOkRes.status, 0, `urls 应优先返回匹配哈希的令牌: ${urlsOkRes.stderr}`);
    assert.ok(urlsOkRes.stdout.includes(`/?token=${urlsValidTok}`), 'urls 输出必须包含与 bootTokenHash 匹配的有效令牌');
    const urlsCombined = `${urlsOkRes.stdout}\n${urlsOkRes.stderr}`;
    assert.strictEqual(urlsCombined.includes(urlsStaleEnvTok), false, 'urls 严禁打印已作废的 instabox.env 旧令牌');
    assert.ok(
      urlsCombined.includes('instabox.env') && urlsCombined.includes('DASHBOARD_ACCESS_TOKEN'),
      '检测到 env 残留旧令牌时 urls 必须给出清理提示'
    );

    fs.writeFileSync(path.join(urlsDir, 'dashboard-token.txt'), `${urlsWrongTok}\n`, { mode: 0o600 });
    const urlsMismatchRes = spawnSync(
      bashBin,
      ['-c', `PATH="${toPosix(binWithPnpm)}:/usr/bin:/bin" CHAOXING_DATA_DIR="${toPosix(urlsDir)}" bash "${toPosix(path.join(fakeScripts, 'instabox-start.sh'))}" urls`],
      { encoding: 'utf8' }
    );
    assert.notStrictEqual(urlsMismatchRes.status, 0, 'env 与 token 文件均不匹配 bootTokenHash 时 urls 必须非 0 退出');
    const mismatchCombined = `${urlsMismatchRes.stdout}\n${urlsMismatchRes.stderr}`;
    assert.strictEqual(mismatchCombined.includes(urlsWrongTok), false, 'urls 不得打印不匹配的 token 文件内容');
    assert.strictEqual(mismatchCombined.includes(urlsStaleEnvTok), false, 'urls 不得打印已作废的 env 令牌');
    assert.ok(mismatchCombined.includes('rotate-token'), 'urls 失败时应指引用户执行 rotate-token');

    // 6f-1. rotate-token 停不掉运行中进程时必须中止，不得修改任何令牌或认证文件
    const stuckDir = path.join(shRoot, 'rotate-stuck-stop');
    fs.mkdirSync(stuckDir, { recursive: true });
    const stuckAuthPath = path.join(stuckDir, 'dashboard-auth.json');
    const stuckTokPath = path.join(stuckDir, 'dashboard-token.txt');
    const stuckPidPath = path.join(stuckDir, 'instabox.pid');
    const stuckOrigAuth = JSON.stringify({
      version: 2,
      bootTokenHash: sha256Hex('stuck_orig_boot'),
      bootTokenRotatedAt: 1000,
      legacyMigrationCompletedAt: 1000,
      sessions: [{ id: 'stuck_s1', secretHash: sha256Hex('stuck_sec1'), deviceLabel: 'iPhone', createdAt: 1, lastSeenAt: 1, expiresAt: Date.now() + 999999 }],
      shortcutTokens: [],
    }, null, 2) + '\n';
    const stuckOrigTok = 'stuck_orig_boot\n';
    fs.writeFileSync(stuckAuthPath, stuckOrigAuth, { mode: 0o600 });
    fs.writeFileSync(stuckTokPath, stuckOrigTok, { mode: 0o600 });
    fs.writeFileSync(stuckPidPath, '99999\n', { mode: 0o600 });
    const stuckRes = spawnSync(
      bashBin,
      [
        '-c',
        'kill() { if [[ "$1" == "-0" ]]; then return 0; fi; return 1; }; export -f kill; ' +
        `INSTABOX_STOP_MAX_WAIT_TICKS=2 INSTABOX_KILL_WAIT_TICKS=2 PATH="${toPosix(binWithPnpm)}:/usr/bin:/bin" CHAOXING_DATA_DIR="${toPosix(stuckDir)}" ` +
        `bash "${toPosix(path.join(fakeScripts, 'instabox-start.sh'))}" rotate-token --revoke-sessions`,
      ],
      { encoding: 'utf8', timeout: 15_000 }
    );
    assert.notStrictEqual(stuckRes.status, 0, '服务无法停止时 rotate-token 必须非 0 中止');
    assert.strictEqual(fs.readFileSync(stuckAuthPath, 'utf8'), stuckOrigAuth, '服务停不掉中止后 dashboard-auth.json 必须原样未改');
    assert.strictEqual(fs.readFileSync(stuckTokPath, 'utf8'), stuckOrigTok, '服务停不掉中止后 dashboard-token.txt 必须原样未改');
    assert.strictEqual(fs.existsSync(stuckPidPath), true, '服务停不掉时不得删除 instabox.pid 假装已停止');

    // 7 准备：若 dist/main.cjs 缺失则由测试自行触发打包，同时校验 scripts/run-all-tests.js 会自动打包
    const bundlePath = path.join(rootDir, 'dist', 'main.cjs');
    const qrAssetPath = path.join(rootDir, 'dist', 'assets', 'qr-decoder.min.js');
    if (!fs.existsSync(bundlePath)) {
      const autoBundleRes = spawnSync(
        process.execPath,
        [path.join(rootDir, 'scripts', 'bundle.js'), '--main-only'],
        { cwd: rootDir, encoding: 'utf8' }
      );
      assert.strictEqual(autoBundleRes.status, 0, `测试自备打包失败: ${autoBundleRes.stderr}`);
    }
    assert.ok(fs.existsSync(bundlePath), `缺少 ${bundlePath}`);
    const runAllScriptSrc = fs.readFileSync(path.join(rootDir, 'scripts', 'run-all-tests.js'), 'utf8');
    assert.ok(
      runAllScriptSrc.includes('scripts/bundle.js') || runAllScriptSrc.includes('\'bundle.js\''),
      'scripts/run-all-tests.js (test:all) 必须在跑测试前自动执行打包'
    );

    // 6f-2. 服务真实运行时执行 rotate-token --revoke-sessions：先停旧进程再换令牌再拉起新进程，
    //       旧进程不得覆盖新状态，重启后旧令牌/旧会话/旧快捷令牌均 401，新令牌可用
    const liveRotPort = await getFreePort();
    const liveRotRoot = path.join(tmpDir, 'live-rotate-running');
    const liveRotRepo = path.join(liveRotRoot, 'repo');
    const liveRotScripts = path.join(liveRotRepo, 'scripts');
    const liveRotData = path.join(liveRotRoot, 'data');
    const liveRotBin = path.join(liveRotRoot, 'bin');
    fs.mkdirSync(liveRotScripts, { recursive: true });
    fs.mkdirSync(path.join(liveRotRepo, 'dist', 'assets'), { recursive: true });
    fs.mkdirSync(liveRotData, { recursive: true });
    fs.mkdirSync(liveRotBin, { recursive: true });
    const liveRotScriptFile = path.join(liveRotScripts, 'instabox-start.sh');
    fs.copyFileSync(scriptPath, liveRotScriptFile);
    fs.copyFileSync(bundlePath, path.join(liveRotRepo, 'dist', 'main.cjs'));
    if (fs.existsSync(qrAssetPath)) {
      fs.copyFileSync(qrAssetPath, path.join(liveRotRepo, 'dist', 'assets', 'qr-decoder.min.js'));
    }
    fs.writeFileSync(
      path.join(liveRotBin, 'node'),
      `#!/usr/bin/env bash\nexec "${realNode}" "$@"\n`,
      { mode: 0o755 }
    );
    fs.writeFileSync(
      path.join(liveRotData, 'instabox.env'),
      [
        'DASHBOARD_HOST=127.0.0.1',
        `DASHBOARD_PORT=${liveRotPort}`,
        `PUBLIC_BASE_URL=http://127.0.0.1:${liveRotPort}`,
        'CHAOXING_ALLOW_EMPTY_START=1',
      ].join('\n') + '\n',
      { mode: 0o600 }
    );
    const liveRotEnvPrefix = `PATH="${toPosix(liveRotBin)}:/usr/bin:/bin" CHAOXING_DATA_DIR="${toPosix(liveRotData)}"`;
    const liveRotBase = `http://127.0.0.1:${liveRotPort}`;
    try {
      const startRes = spawnSync(
        bashBin,
        ['-c', `${liveRotEnvPrefix} bash "${toPosix(liveRotScriptFile)}" start`],
        { encoding: 'utf8', timeout: 20_000 }
      );
      assert.strictEqual(startRes.status, 0, `启动运行中测试服务失败: ${startRes.stdout}\n${startRes.stderr}`);
      const oldPid = fs.readFileSync(path.join(liveRotData, 'instabox.pid'), 'utf8').trim();
      assert.ok(/^\d+$/.test(oldPid), `应写入有效 PID，实际: ${oldPid}`);

      const liveProbeFile = path.join(liveRotData, 'health-probe-token.txt');
      let liveProbeTok = '';
      const probeDeadline = Date.now() + 5000;
      while (Date.now() < probeDeadline) {
        if (fs.existsSync(liveProbeFile)) {
          liveProbeTok = fs.readFileSync(liveProbeFile, 'utf8').trim();
          if (liveProbeTok) break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(liveProbeTok, '运行中服务应生成 health-probe-token.txt');
      assert.ok(await waitForHealth(`${liveRotBase}/api/health`, liveProbeTok, 6000), '运行中服务应通过健康探活');

      const oldBootTok = fs.readFileSync(path.join(liveRotData, 'dashboard-token.txt'), 'utf8').trim();
      const oldLoginRes = await httpReq(`${liveRotBase}/?token=${oldBootTok}`);
      assert.strictEqual(oldLoginRes.statusCode, 302);
      const oldSesCookie = extractSessionCookie(oldLoginRes.headers['set-cookie']);
      assert.ok(oldSesCookie);
      const oldScRes = await httpReq(`${liveRotBase}/api/auth/shortcut-tokens`, {
        method: 'POST',
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${oldSesCookie}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '轮换前快捷令牌', scopes: ['keepalive'] }),
      });
      assert.strictEqual(oldScRes.statusCode, 200);
      const oldScTok = JSON.parse(oldScRes.body).token;

      // 在服务运行中执行 rotate-token --revoke-sessions：必须先停旧进程、换令牌、再重启新进程
      const liveRotRes = spawnSync(
        bashBin,
        ['-c', `${liveRotEnvPrefix} bash "${toPosix(liveRotScriptFile)}" rotate-token --revoke-sessions`],
        { encoding: 'utf8', timeout: 25_000 }
      );
      assert.strictEqual(
        liveRotRes.status,
        0,
        `运行中执行 rotate-token --revoke-sessions 必须成功:\nSTDOUT:\n${liveRotRes.stdout}\nSTDERR:\n${liveRotRes.stderr}`
      );
      const rotTokMatch = /\/\?token=([0-9a-f]{32,})/.exec(liveRotRes.stdout);
      assert.ok(rotTokMatch && rotTokMatch[1], `rotate-token 应输出新配对链接:\n${liveRotRes.stdout}`);
      const newBootTok = rotTokMatch[1];
      assert.notStrictEqual(newBootTok, oldBootTok, '轮换后新令牌必须与旧令牌不同');

      const newPid = fs.readFileSync(path.join(liveRotData, 'instabox.pid'), 'utf8').trim();
      assert.ok(/^\d+$/.test(newPid) && newPid !== oldPid, `rotate-token 必须重启出新进程 (old=${oldPid}, new=${newPid})`);

      // 等 300ms 确认旧进程不会覆盖新状态
      await new Promise((r) => setTimeout(r, 300));
      const persistedAfterLiveRot = JSON.parse(fs.readFileSync(path.join(liveRotData, 'dashboard-auth.json'), 'utf8'));
      assert.strictEqual(
        persistedAfterLiveRot.bootTokenHash,
        sha256Hex(newBootTok),
        '运行中的旧进程不得覆盖新轮换的 dashboard-auth.json 状态'
      );
      const liveProbeAfter = fs.readFileSync(liveProbeFile, 'utf8').trim();
      assert.ok(await waitForHealth(`${liveRotBase}/api/health`, liveProbeAfter, 6000), '轮换重启后新服务必须正常就绪');

      assert.strictEqual((await httpReq(`${liveRotBase}/?token=${oldBootTok}`)).statusCode, 401, '重启后旧启动令牌必须 401');
      assert.strictEqual(
        (await httpReq(`${liveRotBase}/api/overview`, { headers: { Cookie: `${SESSION_COOKIE_NAME}=${oldSesCookie}` } })).statusCode,
        401,
        '重启后旧设备会话必须 401'
      );
      assert.strictEqual(
        (await httpReq(`${liveRotBase}/api/keepalive?token=${oldScTok}&duration=15&scan=0`)).statusCode,
        401,
        '重启后旧用户快捷令牌必须 401'
      );
      const newLoginRes = await httpReq(`${liveRotBase}/?token=${newBootTok}`);
      assert.strictEqual(newLoginRes.statusCode, 302, '重启后新启动令牌必须可正常登录');
      const newSesCookie = extractSessionCookie(newLoginRes.headers['set-cookie']);
      assert.strictEqual(
        (await httpReq(`${liveRotBase}/api/overview`, { headers: { Cookie: `${SESSION_COOKIE_NAME}=${newSesCookie}` } })).statusCode,
        200,
        '重启后使用新令牌登录的会话访问 /api/overview 必须返回 200'
      );
    } finally {
      spawnSync(
        bashBin,
        ['-c', `${liveRotEnvPrefix} bash "${toPosix(liveRotScriptFile)}" stop`],
        { encoding: 'utf8', timeout: 12_000 }
      );
      const livePidFile = path.join(liveRotData, 'instabox.pid');
      if (fs.existsSync(livePidFile)) {
        const p = Number(fs.readFileSync(livePidFile, 'utf8').trim());
        if (Number.isInteger(p) && p > 0) {
          try {
            process.kill(p, 'SIGKILL');
          } catch {
            // 进程已退出
          }
        }
      }
    }
    console.log('  [PASS] 6. 严锁中止 + rotate-token 原子回滚/运行中先停后换再启/停不掉中止 + urls 哈希核对通过');

    // 7. 端到端真实升级回归：用 commit 753835a 的旧 scripts/instabox-start.sh 执行 update 升级到当前代码
    const oldScriptRes = spawnSync('git', ['show', '753835a:scripts/instabox-start.sh'], {
      cwd: rootDir,
      encoding: 'utf8',
    });
    assert.strictEqual(oldScriptRes.status, 0, `无法读取 commit 753835a 的旧脚本: ${oldScriptRes.stderr}`);

    const e2ePort = await getFreePort();
    const e2eRoot = path.join(tmpDir, 'e2e-753835a-upgrade');
    const e2eRepo = path.join(e2eRoot, 'repo');
    const e2eScripts = path.join(e2eRepo, 'scripts');
    const e2eData = path.join(e2eRoot, 'data');
    const e2eBin = path.join(e2eRoot, 'bin');
    fs.mkdirSync(e2eScripts, { recursive: true });
    fs.mkdirSync(path.join(e2eRepo, 'dist', 'assets'), { recursive: true });
    fs.mkdirSync(path.join(e2eRepo, 'node_modules', 'esbuild'), { recursive: true });
    fs.mkdirSync(e2eData, { recursive: true });
    fs.mkdirSync(e2eBin, { recursive: true });

    const e2eScriptFile = path.join(e2eScripts, 'instabox-start.sh');
    fs.writeFileSync(e2eScriptFile, oldScriptRes.stdout.replace(/\r\n/g, '\n'), { mode: 0o755 });
    fs.writeFileSync(path.join(e2eRepo, 'package.json'), fs.readFileSync(path.join(rootDir, 'package.json')));
    fs.writeFileSync(path.join(e2eRepo, 'pnpm-lock.yaml'), fs.readFileSync(path.join(rootDir, 'pnpm-lock.yaml')));
    fs.writeFileSync(path.join(e2eScripts, 'bundle.js'), '// e2e no-op bundle (dist/main.cjs copied by fake git)\n');

    const oldUpgradeTok = `legacy7538_${crypto.randomBytes(20).toString('hex')}`;
    fs.writeFileSync(path.join(e2eData, 'dashboard-token.txt'), `${oldUpgradeTok}\n`, { mode: 0o600 });
    fs.writeFileSync(
      path.join(e2eData, 'instabox.env'),
      [
        'DASHBOARD_HOST=127.0.0.1',
        `DASHBOARD_PORT=${e2ePort}`,
        `PUBLIC_BASE_URL=http://127.0.0.1:${e2ePort}`,
        'CHAOXING_ALLOW_EMPTY_START=1',
      ].join('\n') + '\n',
      { mode: 0o600 }
    );

    const qrCopyLine = fs.existsSync(qrAssetPath)
      ? `cp "${toPosix(qrAssetPath)}" "${toPosix(path.join(e2eRepo, 'dist', 'assets', 'qr-decoder.min.js'))}"\n`
      : '';
    fs.writeFileSync(
      path.join(e2eBin, 'git'),
      '#!/usr/bin/env bash\n' +
      'if [[ "$1" == "pull" ]]; then\n' +
      `  cp "${toPosix(scriptPath)}" "${toPosix(e2eScriptFile)}.gitnew" && mv -f "${toPosix(e2eScriptFile)}.gitnew" "${toPosix(e2eScriptFile)}"\n` +
      `  cp "${toPosix(bundlePath)}" "${toPosix(path.join(e2eRepo, 'dist', 'main.cjs'))}.gitnew" && mv -f "${toPosix(path.join(e2eRepo, 'dist', 'main.cjs'))}.gitnew" "${toPosix(path.join(e2eRepo, 'dist', 'main.cjs'))}"\n` +
      qrCopyLine +
      '  exit 0\n' +
      'fi\n' +
      'exit 0\n',
      { mode: 0o755 }
    );
    fs.writeFileSync(path.join(e2eBin, 'pnpm'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(
      path.join(e2eBin, 'node'),
      `#!/usr/bin/env bash\nexec "${realNode}" "$@"\n`,
      { mode: 0o755 }
    );

    const e2eEnvPrefix = `PATH="${toPosix(e2eBin)}:/usr/bin:/bin" CHAOXING_DATA_DIR="${toPosix(e2eData)}"`;
    try {
      const updRes = spawnSync(
        bashBin,
        ['-c', `${e2eEnvPrefix} bash "${toPosix(e2eScriptFile)}" update`],
        { encoding: 'utf8', timeout: 25_000 }
      );
      assert.strictEqual(
        updRes.status,
        0,
        `commit 753835a 旧脚本执行 update 升级必须成功 (status=${updRes.status}):\nSTDOUT:\n${updRes.stdout}\nSTDERR:\n${updRes.stderr}`
      );

      const probeFile = path.join(e2eData, 'health-probe-token.txt');
      let e2eProbeTok = '';
      const probeWaitEnd = Date.now() + 5000;
      while (Date.now() < probeWaitEnd) {
        if (fs.existsSync(probeFile)) {
          e2eProbeTok = fs.readFileSync(probeFile, 'utf8').trim();
          if (e2eProbeTok) break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(e2eProbeTok, '升级启动后必须生成 health-probe-token.txt');
      const healthOk = await waitForHealth(`http://127.0.0.1:${e2ePort}/api/health`, e2eProbeTok, 6000);
      assert.ok(healthOk && healthOk.statusCode === 200, '升级后新服务必须正常启动并响应 /api/health 200');

      const e2eBase = `http://127.0.0.1:${e2ePort}`;
      assert.strictEqual(
        (await httpReq(`${e2eBase}/?token=${oldUpgradeTok}`)).statusCode,
        401,
        '升级后旧令牌访问 /?token= 必须返回 401'
      );
      assert.strictEqual(
        (await httpReq(`${e2eBase}/api/keepalive?token=${oldUpgradeTok}&duration=15&scan=0`)).statusCode,
        401,
        '升级后旧令牌访问 /api/keepalive 必须返回 401'
      );
      assert.strictEqual(
        (await httpReq(`${e2eBase}/api/health`, { headers: { 'X-Dashboard-Token': oldUpgradeTok } })).statusCode,
        401,
        '升级后旧令牌访问 /api/health 必须返回 401'
      );

      const e2eUrlsRes = spawnSync(
        bashBin,
        ['-c', `${e2eEnvPrefix} bash "${toPosix(e2eScriptFile)}" urls`],
        { encoding: 'utf8' }
      );
      assert.strictEqual(e2eUrlsRes.status, 0, `升级后 urls 命令应成功: ${e2eUrlsRes.stderr}`);
      const tokMatch = /\/\?token=([0-9a-f]{32,})/.exec(e2eUrlsRes.stdout);
      assert.ok(tokMatch && tokMatch[1], `urls 应输出有效新配对链接，实际:\n${e2eUrlsRes.stdout}`);
      const e2eNewTok = tokMatch[1];
      assert.notStrictEqual(e2eNewTok, oldUpgradeTok, '升级后新令牌必须与旧令牌不同');

      const e2eLog = fs.existsSync(path.join(e2eData, 'instabox.log'))
        ? fs.readFileSync(path.join(e2eData, 'instabox.log'), 'utf8')
        : '';
      assert.ok(
        e2eLog.includes('DASHBOARD_ACCESS_TOKEN') && e2eLog.includes('instabox.env'),
        `instabox.log 应记录忽略旧环境令牌的安全告警，实际:\n${e2eLog}`
      );
      assert.strictEqual(e2eLog.includes(oldUpgradeTok), false, 'instabox.log 严禁包含旧令牌明文');
      assert.strictEqual(e2eLog.includes(e2eNewTok), false, 'instabox.log 严禁包含新令牌明文');

      const e2eLogin = await httpReq(`${e2eBase}/?token=${e2eNewTok}`);
      assert.strictEqual(e2eLogin.statusCode, 302, '升级后新令牌应能正常登录换取会话');
      const e2eCookie = extractSessionCookie(e2eLogin.headers['set-cookie']);
      assert.ok(e2eCookie, '新令牌登录应下发 cx_dash_session Cookie');
      const e2eOverview = await httpReq(`${e2eBase}/api/overview`, {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${e2eCookie}` },
      });
      assert.strictEqual(e2eOverview.statusCode, 200, '登录后的新 Cookie 访问 /api/overview 必须返回 200');
      console.log('  [PASS] 7. commit 753835a 旧脚本真实 update 升级端到端回归通过（零崩溃、旧 401、零明文告警、新链接可登录）');
    } finally {
      spawnSync(
        bashBin,
        ['-c', `${e2eEnvPrefix} bash "${toPosix(e2eScriptFile)}" stop`],
        { encoding: 'utf8', timeout: 12_000 }
      );
      const pidFile = path.join(e2eData, 'instabox.pid');
      if (fs.existsSync(pidFile)) {
        const pidNum = Number(fs.readFileSync(pidFile, 'utf8').trim());
        if (Number.isInteger(pidNum) && pidNum > 0) {
          try {
            process.kill(pidNum, 'SIGKILL');
          } catch {
            // 已退出
          }
        }
      }
    }

    // 8. 不依赖 PID 文件的跨进程热重载验证：
    //    分别用 (a) node build/main.js 与 (b) bash scripts/instabox-start.sh fg 启动真实服务进程，
    //    运行中不重启直接执行 rotate-token --revoke-sessions：旧令牌/旧会话/旧快捷令牌立即 401、新令牌立即可用，
    //    且重启后结果不变（旧内存绝不覆盖新磁盘状态）
    const killProcessTree = async (child: ChildProcess | null): Promise<void> => {
      if (!child) return;
      if (child.exitCode === null && child.pid) {
        const pid = child.pid;
        if (process.platform === 'win32') {
          spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
        } else {
          try {
            process.kill(-pid, 'SIGTERM');
          } catch {
            try {
              child.kill('SIGTERM');
            } catch {
              // 忽略
            }
          }
        }
        const waitEnd = Date.now() + 4000;
        while (child.exitCode === null && Date.now() < waitEnd) {
          await new Promise((r) => setTimeout(r, 80));
        }
        if (child.exitCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // 忽略
          }
        }
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
    };

    const waitForFileText = async (filePath: string, timeoutMs: number): Promise<string> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (fs.existsSync(filePath)) {
          try {
            const txt = fs.readFileSync(filePath, 'utf8').trim();
            if (txt) return txt;
          } catch {
            // 重试
          }
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      return '';
    };

    const runNoPidLiveRotateScenario = async (mode: 'node-build' | 'instabox-fg'): Promise<void> => {
      const caseData = path.join(tmpDir, `live-nopid-${mode}`);
      fs.mkdirSync(path.join(caseData, 'configs'), { recursive: true });
      const casePort = await getFreePort();
      const caseBase = `http://127.0.0.1:${casePort}`;
      const buildMainEntry = path.join(rootDir, 'build', 'main.js');
      assert.strictEqual(fs.existsSync(buildMainEntry), true, `测试前置：缺少 ${buildMainEntry}`);
      assert.strictEqual(fs.existsSync(bundlePath), true, `测试前置：缺少 ${bundlePath}`);

      const spawnService = (): ChildProcess => {
        if (mode === 'node-build') {
          return spawn(process.execPath, [buildMainEntry], {
            cwd: rootDir,
            env: {
              ...process.env,
              CHAOXING_DATA_DIR: caseData,
              DASHBOARD_CLOUD_MODE: '1',
              CHAOXING_HEADLESS: '1',
              CHAOXING_ALLOW_EMPTY_START: '1',
              HELPER_SKIP_TUNNEL: '1',
              DASHBOARD_HOST: '127.0.0.1',
              DASHBOARD_PORT: String(casePort),
              PUBLIC_BASE_URL: caseBase,
              DASHBOARD_ACCESS_TOKEN: '',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        }
        const fgBin = path.join(tmpDir, `fg-bin-${mode}`);
        fs.mkdirSync(fgBin, { recursive: true });
        fs.writeFileSync(
          path.join(fgBin, 'node'),
          `#!/usr/bin/env bash\nexec "${realNode}" "$@"\n`,
          { mode: 0o755 }
        );
        const fgCmd =
          `PATH="${toPosix(fgBin)}:/usr/bin:/bin" ` +
          `CHAOXING_DATA_DIR="${toPosix(caseData)}" ` +
          `DASHBOARD_HOST=127.0.0.1 DASHBOARD_PORT=${casePort} ` +
          `PUBLIC_BASE_URL="${caseBase}" CHAOXING_ALLOW_EMPTY_START=1 ` +
          `DASHBOARD_ACCESS_TOKEN="" bash "${toPosix(scriptPath)}" fg`;
        return spawn(bashBin, ['-c', fgCmd], {
          cwd: rootDir,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      };

      const rotBin = path.join(tmpDir, `nopid-rot-bin-${mode}`);
      fs.mkdirSync(rotBin, { recursive: true });
      fs.writeFileSync(
        path.join(rotBin, 'node'),
        `#!/usr/bin/env bash\nexec "${realNode}" "$@"\n`,
        { mode: 0o755 }
      );
      const rotEnvPrefix =
        `PATH="${toPosix(rotBin)}:/usr/bin:/bin" ` +
        `CHAOXING_DATA_DIR="${toPosix(caseData)}" ` +
        `DASHBOARD_HOST=127.0.0.1 DASHBOARD_PORT=${casePort} ` +
        `PUBLIC_BASE_URL="${caseBase}" DASHBOARD_ACCESS_TOKEN=""`;

      let child1: ChildProcess | null = null;
      let child2: ChildProcess | null = null;
      try {
        child1 = spawnService();
        let child1Stderr = '';
        child1.stdout?.resume();
        child1.stderr?.on('data', (d) => {
          child1Stderr += d.toString('utf8');
        });
        child1.stderr?.resume();
        const probeFile = path.join(caseData, 'health-probe-token.txt');
        const probeTok = await waitForFileText(probeFile, 8000);
        assert.ok(probeTok, `[${mode}] 启动后必须生成 health-probe-token.txt，stderr:\n${child1Stderr}`);
        const health1 = await waitForHealth(`${caseBase}/api/health`, probeTok, 8000);
        assert.ok(health1 && health1.statusCode === 200, `[${mode}] 首次启动 /api/health 必须返回 200，stderr:\n${child1Stderr}`);
        assert.strictEqual(
          fs.existsSync(path.join(caseData, 'instabox.pid')),
          false,
          `[${mode}] 启动场景不应产生 instabox.pid（验证不依赖 PID 文件）`
        );

        const oldBoot = fs.readFileSync(path.join(caseData, 'dashboard-token.txt'), 'utf8').trim();
        assert.ok(oldBoot, `[${mode}] 启动后应存在初始启动令牌`);
        const pairOld = await httpReq(`${caseBase}/?token=${oldBoot}`);
        assert.strictEqual(pairOld.statusCode, 302, `[${mode}] 初始启动令牌应可登录配对`);
        const oldSes = extractSessionCookie(pairOld.headers['set-cookie']);
        assert.ok(oldSes, `[${mode}] 初始配对应下发会话 Cookie`);

        const scCreate = await httpReq(`${caseBase}/api/auth/shortcut-tokens`, {
          method: 'POST',
          headers: { Cookie: `${SESSION_COOKIE_NAME}=${oldSes}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: `nopid-${mode}`, scopes: ['keepalive', 'health'] }),
        });
        assert.strictEqual(scCreate.statusCode, 200, `[${mode}] 创建快捷令牌应返回 200`);
        const oldSc = JSON.parse(scCreate.body).token as string;
        assert.strictEqual(
          (await httpReq(`${caseBase}/api/overview`, { headers: { Cookie: `${SESSION_COOKIE_NAME}=${oldSes}` } })).statusCode,
          200
        );
        assert.strictEqual(
          (await httpReq(`${caseBase}/api/keepalive?token=${oldSc}&duration=15&scan=0`)).statusCode,
          200
        );

        // 不停止、不重启进程，直接执行 rotate-token --revoke-sessions
        const rotRes = spawnSync(
          bashBin,
          ['-c', `${rotEnvPrefix} bash "${toPosix(scriptPath)}" rotate-token --revoke-sessions`],
          { encoding: 'utf8', timeout: 15_000 }
        );
        assert.strictEqual(rotRes.status, 0, `[${mode}] rotate-token 必须返回 0: ${rotRes.stderr}`);
        assert.strictEqual(child1.exitCode, null, `[${mode}] rotate-token 后原前台进程仍在运行（不重启）`);
        const mNew = /\/\?token=([0-9a-f]{32,})/.exec(rotRes.stdout);
        assert.ok(mNew && mNew[1], `[${mode}] rotate-token 应输出新启动令牌，实际:\n${rotRes.stdout}`);
        const newBoot = mNew[1];
        assert.notStrictEqual(newBoot, oldBoot);

        // 不重启即刻验证：旧启动令牌、旧会话、旧快捷令牌全部立即 401，新令牌立即可用
        assert.strictEqual(
          (await httpReq(`${caseBase}/?token=${oldBoot}`)).statusCode,
          401,
          `[${mode}] 换令牌后不重启，旧启动令牌必须立即返回 401`
        );
        assert.strictEqual(
          (await httpReq(`${caseBase}/api/overview`, { headers: { Cookie: `${SESSION_COOKIE_NAME}=${oldSes}` } })).statusCode,
          401,
          `[${mode}] 换令牌后不重启，旧会话必须立即返回 401`
        );
        assert.strictEqual(
          (await httpReq(`${caseBase}/api/keepalive?token=${oldSc}&duration=15&scan=0`)).statusCode,
          401,
          `[${mode}] 换令牌后不重启，旧快捷令牌必须立即返回 401`
        );
        const pairNew = await httpReq(`${caseBase}/?token=${newBoot}`);
        assert.strictEqual(pairNew.statusCode, 302, `[${mode}] 换令牌后不重启，新启动令牌必须立即可配对登录`);
        const newSes = extractSessionCookie(pairNew.headers['set-cookie']);
        assert.ok(newSes);
        assert.strictEqual(
          (await httpReq(`${caseBase}/api/overview`, { headers: { Cookie: `${SESSION_COOKIE_NAME}=${newSes}` } })).statusCode,
          200,
          `[${mode}] 新会话访问 /api/overview 必须返回 200`
        );
        assert.strictEqual(
          (await httpReq(`${caseBase}/api/auth/sessions`, { headers: { Cookie: `${SESSION_COOKIE_NAME}=${newSes}` } })).statusCode,
          200,
          `[${mode}] 新会话访问 /api/auth/sessions 必须返回 200`
        );

        // 停止原进程，再用同一方式重新启动，验证重启后旧凭证仍 401、新凭证仍有效（无旧内存覆盖）
        await killProcessTree(child1);
        child1 = null;

        child2 = spawnService();
        child2.stdout?.resume();
        child2.stderr?.resume();
        const health2 = await waitForHealth(`${caseBase}/api/health`, probeTok, 8000);
        assert.ok(health2 && health2.statusCode === 200, `[${mode}] 重启后 /api/health 必须返回 200`);
        assert.strictEqual(
          (await httpReq(`${caseBase}/?token=${oldBoot}`)).statusCode,
          401,
          `[${mode}] 重启后旧启动令牌必须仍为 401`
        );
        assert.strictEqual(
          (await httpReq(`${caseBase}/api/overview`, { headers: { Cookie: `${SESSION_COOKIE_NAME}=${oldSes}` } })).statusCode,
          401,
          `[${mode}] 重启后旧会话必须仍为 401`
        );
        assert.strictEqual(
          (await httpReq(`${caseBase}/api/keepalive?token=${oldSc}&duration=15&scan=0`)).statusCode,
          401,
          `[${mode}] 重启后旧快捷令牌必须仍为 401`
        );
        assert.strictEqual(
          (await httpReq(`${caseBase}/api/overview`, { headers: { Cookie: `${SESSION_COOKIE_NAME}=${newSes}` } })).statusCode,
          200,
          `[${mode}] 重启后新会话必须仍为 200`
        );
        assert.strictEqual(
          (await httpReq(`${caseBase}/?token=${newBoot}`)).statusCode,
          302,
          `[${mode}] 重启后新启动令牌必须仍可 302 登录`
        );
      } finally {
        await killProcessTree(child1);
        await killProcessTree(child2);
      }
    };

    await runNoPidLiveRotateScenario('node-build');
    await runNoPidLiveRotateScenario('instabox-fg');
    console.log('  [PASS] 8. node build/main.js 与 instabox-start.sh fg 真实进程无 PID 热重载通过（换令牌不重启即刻 401/新令牌可用，重启后不回滚）');

    // 9. 并发写与三文件一致性 + lastSeenAt 不覆盖外部轮换 + 陈旧锁自愈 + 三文件半提交残留 fail-closed
    const syncDir = path.join(tmpDir, 'sync-concurrency');
    fs.mkdirSync(syncDir, { recursive: true });
    const syncAuthPath = path.join(syncDir, 'dashboard-auth.json');
    const syncTokPath = path.join(syncDir, 'dashboard-token.txt');
    const syncRevPath = path.join(syncDir, 'dashboard-revoked-tokens.json');
    const syncLockPath = path.join(syncDir, 'dashboard-auth.lock');
    let syncNow = Date.now();
    const storeA = new DashboardAuthStore({
      filePath: syncAuthPath,
      legacyTokenFilePath: syncTokPath,
      persistSessions: true,
      now: () => syncNow,
    });
    const bootA0 = storeA.getInitialBootTokenForMemory();
    const sesA0 = storeA.createSession('Device-A');

    // 9a. 外部 storeB 轮换并清空会话后，storeA 模拟时间推进 >60s 校验旧会话绝不能用旧内存 lastSeenAt 覆盖磁盘
    const storeB = new DashboardAuthStore({
      filePath: syncAuthPath,
      legacyTokenFilePath: syncTokPath,
      persistSessions: true,
      now: () => syncNow,
    });
    const rotB = storeB.rotateBootToken({ revokeAllSessions: true });
    syncNow += 120_000;
    assert.strictEqual(storeA.verifySession(sesA0.sessionSecret).valid, false, '外部轮换清空会话后旧实例校验旧会话必须返回 false');
    assert.strictEqual(storeA.verifyBootToken(bootA0), false, '外部轮换后旧实例校验旧启动令牌必须返回 false');
    assert.strictEqual(storeA.verifyBootToken(rotB.bootToken), true, '外部轮换后旧实例校验新启动令牌必须返回 true');
    const diskAfterA = JSON.parse(fs.readFileSync(syncAuthPath, 'utf8'));
    assert.strictEqual(diskAfterA.bootTokenHash, sha256Hex(rotB.bootToken), '旧实例不得覆盖外部轮换后的磁盘 bootTokenHash');
    assert.strictEqual(diskAfterA.sessions.length, 0, '旧实例不得把旧会话写回磁盘');

    // 9b. 陈旧锁自愈：30 秒前的孤儿锁应自动回收，不阻塞正常鉴权与写盘
    fs.writeFileSync(syncLockPath, JSON.stringify({ owner: 'stale-owner', pid: 999999, createdAt: Date.now() - 30_000 }), { mode: 0o600 });
    const oldTime = new Date(Date.now() - 30_000);
    fs.utimesSync(syncLockPath, oldTime, oldTime);
    const sesAfterStaleLock = storeA.createSession('After-Stale-Lock');
    assert.strictEqual(storeA.verifySession(sesAfterStaleLock.sessionSecret).valid, true, '陈旧锁自愈后应正常创建并验证会话');
    assert.strictEqual(fs.existsSync(syncLockPath), false, '写操作完成后不得残留 dashboard-auth.lock');

    // 9c. 三文件半提交崩溃残留（dashboard-revoked-tokens.json 已包含当前 dashboard-auth.json 的 bootTokenHash）：fail-closed
    const origSyncRevBytes = fs.readFileSync(syncRevPath);
    const tamperedRev = JSON.parse(origSyncRevBytes.toString('utf8'));
    tamperedRev.revokedBootTokenHashes = Array.from(new Set([...(tamperedRev.revokedBootTokenHashes || []), sha256Hex(rotB.bootToken)]));
    fs.writeFileSync(syncRevPath, JSON.stringify(tamperedRev, null, 2) + '\n', { mode: 0o600 });
    assert.strictEqual(storeA.verifyBootToken(rotB.bootToken), false, '三文件中间态残留（当前 bootHash 已在作废库）必须 fail-closed 拒绝鉴权');
    assert.strictEqual(storeA.verifySession(sesAfterStaleLock.sessionSecret).valid, false, '三文件不一致时必须拒绝会话鉴权');
    assert.throws(() => storeA.createSession('ShouldFailInconsistent'), '三文件不一致时必须拒绝写入');
    fs.writeFileSync(syncRevPath, origSyncRevBytes, { mode: 0o600 });

    // 9d. 多进程/并发写保护：并行触发 instabox-start.sh rotate-token 与多路 createSession，结束时三文件自洽且无锁残留
    const concBin = path.join(tmpDir, 'conc-bin');
    fs.mkdirSync(concBin, { recursive: true });
    fs.writeFileSync(
      path.join(concBin, 'node'),
      `#!/usr/bin/env bash\nexec "${realNode}" "$@"\n`,
      { mode: 0o755 }
    );
    const runRotateAsync = (): Promise<number> => new Promise((resolve) => {
      const p = spawn(
        bashBin,
        [
          '-c',
          `PATH="${toPosix(concBin)}:/usr/bin:/bin" CHAOXING_DATA_DIR="${toPosix(syncDir)}" DASHBOARD_ACCESS_TOKEN="" bash "${toPosix(scriptPath)}" rotate-token`,
        ],
        { stdio: 'ignore' }
      );
      p.on('close', (code) => resolve(code ?? 1));
    });
    const runCreateSessionsAsync = async (): Promise<void> => {
      for (let i = 0; i < 4; i += 1) {
        storeA.createSession(`Conc-${i}`);
        await new Promise((r) => setTimeout(r, 15));
      }
    };
    const [rotCode1, rotCode2] = await Promise.all([
      runRotateAsync(),
      runRotateAsync(),
      runCreateSessionsAsync(),
    ]);
    assert.strictEqual(rotCode1, 0, '并发 rotate-token #1 必须成功');
    assert.strictEqual(rotCode2, 0, '并发 rotate-token #2 必须成功');
    assert.strictEqual(fs.existsSync(syncLockPath), false, '并发写结束后绝不得残留 dashboard-auth.lock');
    const finalAuthJson = JSON.parse(fs.readFileSync(syncAuthPath, 'utf8'));
    const finalRevJson = JSON.parse(fs.readFileSync(syncRevPath, 'utf8'));
    const finalTokPlain = fs.readFileSync(syncTokPath, 'utf8').trim();
    assert.strictEqual(
      sha256Hex(finalTokPlain),
      finalAuthJson.bootTokenHash,
      '并发写结束后 dashboard-token.txt 必须与 dashboard-auth.json bootTokenHash 严格一致'
    );
    assert.strictEqual(
      Array.isArray(finalRevJson.revokedBootTokenHashes) && finalRevJson.revokedBootTokenHashes.includes(sha256Hex(rotB.bootToken)),
      true,
      '并发写结束后旧启动令牌哈希必须完整保留在 dashboard-revoked-tokens.json 中'
    );
    assert.strictEqual(storeA.verifyBootToken(finalTokPlain), true, '并发写结束后旧实例必须立即认可最终新令牌');
    console.log('  [PASS] 9. 并发写锁保护 + 三文件一致性 + lastSeenAt 不覆盖 + 陈旧锁自愈 + 半提交残留 fail-closed 验证通过');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('=== Stage14 第一批测试全部通过 ===');
}

main().catch((err) => {
  console.error('[FAIL] Stage14 Batch 1:', err);
  process.exit(1);
});
