import path from 'path';
import { blue, green, red, yellow } from 'kolorist';
import prompts from 'prompts';
import { AttendanceLedger } from './core/attendanceLedger';
import { HomeworkRadar } from './core/homeworkRadar';
import {
  buildPersistableUserFields,
  buildPollConfigFromUser,
  deduplicateCourses,
  formatTime,
  PollConfig,
  PollRunner,
  SignRecordCallbackPayload,
  sleepMs,
} from './core/pollRunner';
import { PostSignVerifier } from './core/postVerifier';
import { ProtocolDriftSentinel } from './core/protocolSentinel';
import { AdaptiveScheduler } from './core/scheduler';
import { ScheduleReminderManager } from './core/scheduleReminder';
import { RelayHandlers, ScoutRelayCoordinator } from './core/scoutRelay';
import { SelfUpdater } from './core/selfUpdater';
import { SignedStoreManager } from './core/stateStore';
import { AsyncTaskRunner } from './core/taskRunner';
import { createRuntimeDashboardAuthStore } from './dashboard/authStore';
import { createRuntimeDashboardProvider, RuntimeAccountState } from './dashboard/provider';
import { DEFAULT_DASHBOARD_PORT, LocalDashboardServer } from './dashboard/server';
import { SignHelperServer } from './helper/gateway';
import { resolveBarkTarget } from './notify/bark';
import { NotificationRetryQueue, NotifierHub } from './notify/hub';
import { validateLocationCoords } from './protocol/actions/location';
import { fetchCourseScheduleFromApi, ScheduleStore } from './protocol/actions/schedule';
import {
  getAccountInfo,
  getCourses,
  getLocalUsers,
  syncUserIdentitySso,
  userLogin,
} from './protocol/actions/user';
import { getOrCreateDeviceProfile, resolveAccountKey } from './protocol/chaoxingProtocol';
import { ChaoxingImWatcher } from './protocol/imWatcher';
import { clearAccountCookieJar, destroyHttpAgents } from './protocol/request';
import { getJsonObject, getStoredUser, storeUser } from './utils/file';
import { addressPrompts, monitorPromptsQuestions, PromptsOptions } from './utils/prompts';
import { maskPhone } from './utils/redact';
import { atomicWriteFileSync, getDataDir } from './utils/storagePath';

if (!process.env.TZ) {
  process.env.TZ = 'Asia/Shanghai';
}

const APP_VERSION = 'v7.2.2';
const COURSE_INTERVAL_MS = (() => {
  const raw = Number(process.env.CHAOXING_COURSE_INTERVAL_MS);
  return Number.isFinite(raw) && raw >= 200 ? Math.round(raw) : 900;
})();
const GLOBAL_RATE_LIMIT_COOLDOWN_MS = 180 * 1000;
const COURSE_REFRESH_INTERVAL_MS = 30 * 60 * 1000;
const MAX_RECENT_SIGN_RECORDS = 200;

interface ManagedAccountContext {
  phone: string;
  alias?: string;
  accountKey: string;
  realname: string;
  params: UserCookieType & { phone?: string };
  config: PollConfig;
  courses: CourseType[];
  lastCourseRefresh: number;
  authAlertSent: boolean;
  runtimeState: RuntimeAccountState;
  runner?: PollRunner;
}

function isCloudDashboardMode(): boolean {
  return (
    process.env.DASHBOARD_CLOUD_MODE === '1' ||
    process.env.DASHBOARD_CLOUD_MODE === 'true'
  );
}

function readPublicBaseUrlFromEnv(): string | undefined {
  const raw = String(process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (raw.startsWith('http://') || raw.startsWith('https://')) {
    return raw;
  }
  return undefined;
}

function resolveDashboardAuth(cloudMode: boolean) {
  const authStore = createRuntimeDashboardAuthStore({
    cloudMode,
    envToken: process.env.DASHBOARD_ACCESS_TOKEN,
    revokeSessionsOnRestart: process.env.DASHBOARD_REVOKE_SESSIONS_ON_RESTART === '1',
  });
  return authStore;
}

function sleepInterruptible(
  ms: number,
  shutdownSignal: AbortSignal,
  wakeSignal: AbortSignal
): Promise<void> {
  if (ms <= 0 || shutdownSignal.aborted || wakeSignal.aborted) {
    return Promise.resolve();
  }
  const combined = new AbortController();
  const onAbort = () => combined.abort();
  shutdownSignal.addEventListener('abort', onAbort, { once: true });
  wakeSignal.addEventListener('abort', onAbort, { once: true });
  return sleepMs(ms, combined.signal).finally(() => {
    shutdownSignal.removeEventListener('abort', onAbort);
    wakeSignal.removeEventListener('abort', onAbort);
  });
}

function isHeadlessMode(): boolean {
  return (
    process.argv.includes('--headless') ||
    process.env.CHAOXING_HEADLESS === '1' ||
    process.env.CHAOXING_HEADLESS === 'true'
  );
}

function buildSchedulerTimingConfig(scheduleCfg?: ScheduleConfig) {
  const hotBaseMs =
    scheduleCfg?.activeIntervalSec && scheduleCfg.activeIntervalSec > 0
      ? scheduleCfg.activeIntervalSec * 1000
      : 6500;
  const normalBaseMs =
    scheduleCfg?.idleIntervalSec && scheduleCfg.idleIntervalSec > 0
      ? scheduleCfg.idleIntervalSec * 1000
      : 65000;
  return {
    enabled: scheduleCfg?.enabled ?? true,
    strictScheduleMode: Boolean(scheduleCfg?.strictScheduleMode),
    termStartDate: scheduleCfg?.termStartDate ? String(scheduleCfg.termStartDate).trim() : '',
    courseWhitelist: Array.isArray(scheduleCfg?.courseWhitelist) ? scheduleCfg.courseWhitelist : [],
    hotBaseMs,
    hotMinMs: Math.min(5000, hotBaseMs),
    hotMaxMs: Math.max(8000, Math.round(hotBaseMs * 1.3)),
    normalBaseMs,
    normalMinMs: Math.min(50000, normalBaseMs),
    normalMaxMs: Math.max(85000, Math.round(normalBaseMs * 1.3)),
  };
}

function buildNotifierHubFromConfig(config: PollConfig): NotifierHub {
  const barkCfg = config.notifications?.bark || config.bark;
  return NotifierHub.fromConfigs({
    mailing: config.mailing,
    bark: barkCfg,
    webhook: config.webhook,
    webhooks: config.notifications?.webhooks,
  });
}

async function configure(phone: string, headless: boolean): Promise<PollConfig> {
  const stored = getStoredUser(phone);
  if (headless) {
    return buildPollConfigFromUser(stored);
  }

  let useLocal = false;

  console.log(
    blue(`定时轮询自动签到 ${APP_VERSION} 支持 [普通/手势/拍照/签到码/位置/二维码远程代签 + 课表自适应 + Bark 推送 + 本地看板]`)
  );
  if (stored?.monitor) {
    useLocal = (
      await prompts(
        {
          type: 'confirm',
          name: 'local',
          message: '是否用本地缓存的签到信息?',
          initial: true,
        },
        PromptsOptions
      )
    ).local;
  }

  if (!useLocal) {
    const presetAddress = await addressPrompts();
    const response = await prompts(monitorPromptsQuestions, PromptsOptions);

    // 可选配置免费 iPhone Bark 毫秒推送（直接回车跳过）
    const extraResp = await prompts(
      [
        {
          type: 'text',
          name: 'barkPushUrl',
          message: '（可选）iPhone Bark 推送地址（如 https://api.day.app/你的Key，直接回车跳过）',
          initial: stored?.notifications?.bark?.deviceKey
            ? `${stored?.notifications?.bark?.serverUrl || 'https://api.day.app'}/${stored.notifications.bark.deviceKey}`
            : '',
        },
        {
          type: 'confirm',
          name: 'antiFirstEnabled',
          message: '是否启用防首签（反抢第一）随机延迟（普通/位置/拍照自动延迟 8~25 秒，二维码/手势自动豁免）?',
          initial: Boolean(stored?.monitor?.antiFirstPlace?.enabled),
        },
      ],
      PromptsOptions
    );

    const monitor: MonitorConfig = {
      delay: Number(response.delay) || 0,
      presetAddress,
      antiFirstPlace: extraResp.antiFirstEnabled
        ? {
          enabled: true,
          minSeconds: stored?.monitor?.antiFirstPlace?.minSeconds ?? 8,
          maxSeconds: stored?.monitor?.antiFirstPlace?.maxSeconds ?? 25,
          courseOverrides: stored?.monitor?.antiFirstPlace?.courseOverrides,
        }
        : {
          enabled: false,
          minSeconds: 8,
          maxSeconds: 25,
        },
    };
    const mailing: MailConfig = {
      enabled: Boolean(response.mail),
      host: response.host || '',
      ssl: Boolean(response.ssl),
      port: Number(response.port) || 465,
      user: response.user || '',
      pass: response.pass || '',
      to: response.to || '',
    };

    let barkConfig: BarkConfig | undefined = stored?.notifications?.bark || stored?.bark;
    const rawBarkInput = String(extraResp.barkPushUrl || '').trim();
    if (rawBarkInput) {
      const parsedBark = resolveBarkTarget({
        enabled: true,
        pushUrl: rawBarkInput.startsWith('http') ? rawBarkInput : undefined,
        deviceKey: rawBarkInput.startsWith('http') ? undefined : rawBarkInput,
      });
      if (parsedBark) {
        barkConfig = {
          enabled: true,
          serverUrl: parsedBark.serverUrl,
          deviceKey: parsedBark.deviceKey,
          group: barkConfig?.group || 'chaoxing-signin',
          sound: barkConfig?.sound,
        };
        console.log(green('[推送配置] 已启用 iPhone Bark 毫秒级推送提醒'));
      } else {
        console.log(yellow('[推送配置] Bark 地址格式无效，已跳过（稍后可在本地看板中修改）'));
      }
    }

    const updatedUser: User = {
      ...(stored || {}),
      phone,
      monitor,
      mailing,
      bark: barkConfig,
      notifications: {
        ...(stored?.notifications || {}),
        ...(barkConfig ? { bark: barkConfig } : {}),
      },
    };
    storeUser(phone, updatedUser);

    return buildPollConfigFromUser(updatedUser);
  }

  return buildPollConfigFromUser(stored);
}

process.on('uncaughtException', (err) => {
  console.error(red(`[${formatTime()}] [未捕获异常]`), err?.message || err);
});

process.on('unhandledRejection', (reason: any) => {
  console.error(red(`[${formatTime()}] [未处理异常]`), reason?.message || reason);
});

let isRunning = true;
let exiting = false;
const shutdownController = new AbortController();
let wakeController = new AbortController();
let manualWakePending = false;

const triggerWakeScan = () => {
  manualWakePending = true;
  if (!wakeController.signal.aborted) {
    wakeController.abort();
  }
};

const cloudModeAtBoot = isCloudDashboardMode();
const publicBaseUrlAtBoot = readPublicBaseUrlFromEnv();

let dashboardServer: LocalDashboardServer | null = null;
let postVerifier: PostSignVerifier | null = null;
let scoutRelay: ScoutRelayCoordinator | null = null;
const imWatchers = new Map<string, ChaoxingImWatcher>();

const helperServer = new SignHelperServer(undefined, {
  publicBaseUrl: publicBaseUrlAtBoot,
  onTunnelFailover: (event) => {
    dashboardServer?.publishEvent('tunnel_failover', event);
  },
  onTunnelUrlChange: (endpoint) => {
    dashboardServer?.publishEvent('tunnel_change', {
      provider: endpoint.provider,
      isPublic: endpoint.isPublic,
      timestamp: Date.now(),
    });
  },
});

const taskRunner = new AsyncTaskRunner({
  maxConcurrency: 4,
  onError: (key, err: any) => {
    console.error(red(`[${formatTime()}] [异步签到任务异常] key=${key}:`), err?.message || err);
  },
});

const handleGracefulExit = (signal: string) => {
  if (exiting) return;
  exiting = true;
  isRunning = false;
  shutdownController.abort();

  console.log(yellow(`\n[${formatTime()}] 收到退出信号 (${signal})，正在按序清理全部后台服务...`));

  const forceTimer = setTimeout(() => {
    process.exit(0);
  }, 3000);
  forceTimer.unref?.();

  void (async () => {
    try {
      taskRunner.abort();
      for (const watcher of imWatchers.values()) {
        watcher.stop();
      }
      imWatchers.clear();
      scoutRelay?.stop();
      postVerifier?.stop();
      if (dashboardServer) {
        await dashboardServer.stop();
      }
      helperServer.stop();
      destroyHttpAgents();
    } catch (err: any) {
      console.error(red(`[${formatTime()}] [退出清理异常]`), err?.message || err);
    } finally {
      console.log(yellow(`[${formatTime()}] 已彻底停止定时轮询、看板、核验器与穿透隧道。`));
      process.exit(0);
    }
  })();
};

process.on('SIGINT', () => handleGracefulExit('SIGINT'));
process.on('SIGTERM', () => handleGracefulExit('SIGTERM'));
process.on('SIGBREAK', () => handleGracefulExit('SIGBREAK'));

async function hydrateAccount(rawUser: {
  phone: string;
  alias?: string;
  params: UserCookieType;
  config: PollConfig;
}): Promise<ManagedAccountContext> {
  const params: UserCookieType & { phone?: string } = {
    ...rawUser.params,
    phone: rawUser.phone,
  };
  const accountKey = resolveAccountKey(params, rawUser.phone || 'default');
  let ssoInfo: { clientId?: string; fid?: string; name?: string; puid?: string } | null = null;

  try {
    ssoInfo = await syncUserIdentitySso(params, accountKey);
    if (ssoInfo?.fid && (!params.fid || params.fid === '-1')) {
      params.fid = ssoInfo.fid;
    }
    if (ssoInfo?.clientId) {
      console.log(
        blue(`[设备档案:${maskPhone(rawUser.phone)}] 已同步 clientId 与学校 fid（支持 7.0.7 反作弊与人脸签名）`)
      );
    } else {
      const cachedClientId = getOrCreateDeviceProfile(accountKey).clientId;
      if (cachedClientId) {
        console.log(
          yellow(`[设备档案:${maskPhone(rawUser.phone)}] 本次 SSO 未下发新 clientId，沿用本地缓存 clientId`)
        );
      } else {
        console.log(
          yellow(`[设备档案:${maskPhone(rawUser.phone)}] 未获取到 clientId，以降级兼容模式运行（人脸签到时自动重试 SSO）`)
        );
      }
    }
  } catch (err: any) {
    const cachedClientId = getOrCreateDeviceProfile(accountKey).clientId;
    console.log(
      yellow(
        `[设备档案:${maskPhone(rawUser.phone)}] SSO 同步失败 (${err?.message || err})，${
          cachedClientId ? '沿用本地缓存 clientId' : '暂以降级模式运行'
        }`
      )
    );
  }

  let realname = '';
  try {
    const fetchedName = await getAccountInfo(params);
    if (fetchedName && !fetchedName.includes('<') && fetchedName.length <= 50) {
      realname = fetchedName;
    }
  } catch (err: any) {
    console.log(
      yellow(`[${formatTime()}] [警告] 获取用户姓名失败，尝试使用 SSO 姓名兜底: ${err?.message || err}`)
    );
  }
  if (!realname && ssoInfo?.name) {
    realname = ssoInfo.name;
  }

  let courses: CourseType[] = [];
  let lastCourseRefresh = 0;
  let online = true;
  try {
    const fetchedCourses = await getCourses(params._uid, params._d, params.vc3);
    if (fetchedCourses === 'AuthFailed') {
      online = false;
      console.log(red(`[${maskPhone(rawUser.phone)}] 身份凭证已过期，请重新手动登录刷新凭证！`));
    } else if (Array.isArray(fetchedCourses)) {
      courses = deduplicateCourses(fetchedCourses);
      lastCourseRefresh = Date.now();
    } else {
      console.log(yellow(`[${maskPhone(rawUser.phone)}] 暂未获取到课程列表，将在轮询过程中自动重试...`));
    }
  } catch (err: any) {
    console.error(
      red(`[${formatTime()}] [警告] 初始获取课程失败，将在下次轮询重试:`),
      err?.message || err
    );
  }

  return {
    phone: rawUser.phone,
    alias: rawUser.alias,
    accountKey,
    realname,
    params,
    config: rawUser.config,
    courses,
    lastCourseRefresh,
    authAlertSent: !online,
    runtimeState: {
      accountKey,
      phone: rawUser.phone,
      alias: rawUser.alias,
      realname,
      enabled: true,
      online,
      statusText: online ? `已就绪 (${courses.length}门课)` : '登录态已失效',
      coursesCount: courses.length,
    },
  };
}

(async function main() {
  const startedAt = Date.now();
  const headless = isHeadlessMode();
  const selectedUsers: Array<{ phone: string; alias?: string; params: UserCookieType; config: PollConfig }> = [];

  // 1. 选择本地缓存账号、全账号联动托管或手动登录
  {
    const localData = getJsonObject('configs/storage.json');
    const storedUsers: User[] = Array.isArray(localData?.users) ? localData.users : [];
    const validUsers = storedUsers.filter((u) => u && u.phone && u.params && u.enabled !== false);

    if (headless) {
      const allowEmptyCloudStart =
        cloudModeAtBoot || process.env.CHAOXING_ALLOW_EMPTY_START === '1';
      if (validUsers.length === 0) {
        if (!allowEmptyCloudStart) {
          console.log(red('[无头模式][HEADLESS_NO_USER] 未找到本地缓存账号，请先交互运行一次完成登录配置！'));
          process.exit(1);
        }
        console.log(
          yellow('[云端无头模式] 暂未检测到本地缓存账号，将以待登录状态启动 PWA 看板，请在手机端「设置 -> 账号登录」完成登录。')
        );
      } else {
        const useMulti =
          process.env.CHAOXING_MULTI_ACCOUNT === '1' ||
          (validUsers.length > 1 && validUsers.some((u) => u.multiAccount?.enabled));
        const targets = useMulti ? validUsers : [validUsers[0]];
        for (const u of targets) {
          selectedUsers.push({
            phone: String(u.phone),
            alias: u.alias,
            params: u.params as UserCookieType,
            config: buildPollConfigFromUser(u),
          });
        }
        console.log(
          blue(
            `[无头模式] 已自动加载 ${selectedUsers.length} 个本地账号（${selectedUsers
              .map((u) => maskPhone(u.phone))
              .join(', ')}）`
          )
        );
      }
    } else {
      const choices = getLocalUsers();
      if (validUsers.length >= 2) {
        choices.unshift({
          title: `全部本地账号联动托管（共 ${validUsers.length} 个账号 · 侦察减载 + 错峰联动）`,
          value: -2,
        });
      }

      const { userItem } = await prompts(
        {
          type: 'select',
          name: 'userItem',
          message: '选择用户',
          choices,
          initial: 0,
        },
        PromptsOptions
      );

      if (userItem === -1) {
        const { phone } = await prompts({ type: 'text', name: 'phone', message: '手机号' }, PromptsOptions);
        const { password } = await prompts({ type: 'password', name: 'password', message: '密码' }, PromptsOptions);
        const loginResult = await userLogin(phone, password);
        if (typeof loginResult === 'string') {
          console.log(red('登录失败，程序退出'));
          process.exit(1);
        }
        const existing = getStoredUser(phone);
        storeUser(phone, { ...(existing || {}), phone, params: loginResult });
        const cfg = await configure(phone, false);
        selectedUsers.push({ phone, alias: existing?.alias, params: loginResult, config: cfg });
      } else if (userItem === -2) {
        const primaryConfig = await configure(String(validUsers[0].phone), false);
        for (let i = 0; i < validUsers.length; i++) {
          const u = validUsers[i];
          const cfg = i === 0 ? primaryConfig : buildPollConfigFromUser(u);
          selectedUsers.push({
            phone: String(u.phone),
            alias: u.alias,
            params: u.params as UserCookieType,
            config: cfg,
          });
        }
      } else {
        const user = storedUsers[userItem];
        const cfg = await configure(String(user.phone), false);
        selectedUsers.push({
          phone: String(user.phone),
          alias: user.alias,
          params: user.params as UserCookieType,
          config: cfg,
        });
      }
    }
  }

  // 2. 初始化已签状态管理器与账号上下文
  const signedManager = new SignedStoreManager({
    onWarn: (msg) => console.log(yellow(`[${formatTime()}] [警告] ${msg}`)),
    onError: (msg, err: any) => console.error(red(`[${formatTime()}] [警告] ${msg}:`), err?.message || err),
  });
  signedManager.load();

  const accounts: ManagedAccountContext[] = [];
  for (const raw of selectedUsers) {
    const ctx = await hydrateAccount(raw);
    accounts.push(ctx);
  }

  const allowEmptyCloudStart =
    cloudModeAtBoot || process.env.CHAOXING_ALLOW_EMPTY_START === '1';

  if (accounts.length === 1 && !accounts[0].runtimeState.online) {
    if (!allowEmptyCloudStart) {
      console.log(red('身份凭证已过期，请重新运行并选择“手动登录”刷新凭证！'));
      process.exit(1);
    }
    console.log(
      yellow('[云端无头模式] 检测到当前账号凭证已过期，将继续启动 PWA 看板，请在手机端「设置 -> 账号登录」一键刷新凭证！')
    );
  }

  let primaryPhone = accounts[0]?.phone || '';
  let primaryConfig: PollConfig = accounts[0]?.config || buildPollConfigFromUser(undefined);

  if (accounts.length === 0) {
    console.log(yellow('[云端待登录] 当前 0 个托管账号，等待通过手机 PWA 完成首次登录...'));
  } else {
    const primaryAccount = accounts[0];
    console.log(
      blue(
        accounts.length === 1
          ? `你好，${primaryAccount.realname || maskPhone(primaryAccount.phone)}`
          : `多账号联动托管已就绪：共 ${accounts.length} 个账号（主账号：${primaryAccount.realname || maskPhone(primaryAccount.phone)}）`
      )
    );
  }

  // 3. 初始化统一通知中心、课表存储与自适应调度器
  let primaryNotifierHub = buildNotifierHubFromConfig(primaryConfig);
  const scheduleStore = new ScheduleStore();

  // 启动时将 storage.json 中保存的手动课表时间窗同步回 ScheduleStore（完整保留真实 courseId）
  const savedManualWindows = primaryConfig.schedule?.windows;
  if (Array.isArray(savedManualWindows) && savedManualWindows.length > 0) {
    const manualEntries: Array<{
      courseId: string;
      courseName?: string;
      weekday: number;
      startMinute: number;
      endMinute: number;
      weeks?: string | number[];
    }> = [];
    savedManualWindows.forEach((win, idx) => {
      const mStart = /^(\d{2}):(\d{2})$/.exec(String(win.start || '').trim());
      const mEnd = /^(\d{2}):(\d{2})$/.exec(String(win.end || '').trim());
      if (!mStart || !mEnd) return;
      const startMinute = Number(mStart[1]) * 60 + Number(mStart[2]);
      const endMinute = Number(mEnd[1]) * 60 + Number(mEnd[2]);
      if (endMinute <= startMinute) return;
      const boundCourseId = String(win.courseId || '').trim();
      for (const day of win.days || []) {
        if (!Number.isInteger(day) || day < 1 || day > 7) continue;
        manualEntries.push({
          courseId: boundCourseId || `manual_${idx + 1}`,
          courseName: win.courseName || (boundCourseId ? `课程 ${boundCourseId}` : `手动热窗#${idx + 1}`),
          weekday: day,
          startMinute,
          endMinute,
          ...(win.weeks !== undefined && String(win.weeks).trim() !== '' ? { weeks: win.weeks } : {}),
        });
      }
    });
    if (manualEntries.length > 0) {
      scheduleStore.setManualWindows(manualEntries);
    }
  }

  // 启动静默并发拉取官方课表并合并到 ScheduleStore
  await Promise.allSettled(
    accounts.map(async (acc) => {
      const apiWindows = await fetchCourseScheduleFromApi(acc.params);
      if (apiWindows.length > 0) {
        scheduleStore.mergeApiWindows(apiWindows);
        console.log(
          blue(`[课表感知:${maskPhone(acc.phone)}] 已静默同步 ${apiWindows.length} 条上课时间窗`)
        );
      }
    })
  );

  const accountByKey = new Map<string, ManagedAccountContext>();
  for (const acc of accounts) {
    accountByKey.set(acc.accountKey, acc);
  }

  const scheduler = new AdaptiveScheduler({
    scheduleStore,
    ...buildSchedulerTimingConfig(primaryConfig.schedule),
  });
  const scheduleReminder = new ScheduleReminderManager();
  const notifyRetryQueue = new NotificationRetryQueue({
    filePath: path.join(getDataDir(), 'schedule-notify-queue.json'),
  });
  const markScheduleReminderAccepted = (dedupeKey: string) => {
    const m = /^schedule:([^:]+):(.*)$/.exec(dedupeKey);
    if (m) {
      scheduleReminder.markNotified(m[1] as any, m[2]);
    }
  };

  const checkAndNotifyScheduleReminder = async (): Promise<void> => {
    try {
      if (accounts.length === 0) return;
      await notifyRetryQueue.flushDue(primaryNotifierHub, Date.now(), (dedupeKey, outcome) => {
        markScheduleReminderAccepted(dedupeKey);
        console.log(green(`[${formatTime()}] [通知补发成功] ${outcome.summaryText}`));
      });
      const allCourses = deduplicateCourses(accounts.flatMap((a) => a.courses));
      const evalRes = scheduleReminder.evaluate({
        strictScheduleMode: Boolean(primaryConfig.schedule?.strictScheduleMode),
        termStartDate: primaryConfig.schedule?.termStartDate,
        courseWhitelist: primaryConfig.schedule?.courseWhitelist,
        courses: allCourses,
        windows: scheduler.getAllWindows(),
      });
      if (!evalRes.active || !evalRes.shouldNotify || !evalRes.reason) return;
      const base =
        publicBaseUrlAtBoot ||
        (dashboardServer ? dashboardServer.getBaseUrl() : '');
      const scheduleUrl = base ? `${base.replace(/\/+$/, '')}/?tab=schedule` : undefined;
      console.log(yellow(`[${formatTime()}] [课表催更提醒] ${evalRes.title}：${evalRes.message}`));
      const event = {
        level: 'warn' as const,
        title: `【请更新课表】${evalRes.title}`,
        body: evalRes.message,
        actionUrl: scheduleUrl,
        actionLabel: '一键去导入课表',
        group: 'chaoxing-schedule',
      };
      const outcome = await primaryNotifierHub.notifyWithOutcome(event);
      const dedupeKey = `schedule:${evalRes.reason}:${evalRes.fingerprint}`;
      if (outcome.status === 'accepted') {
        scheduleReminder.markNotified(evalRes.reason, evalRes.fingerprint);
        notifyRetryQueue.remove(dedupeKey);
        console.log(green(`[${formatTime()}] [课表催更提醒] ${outcome.summaryText}`));
      } else if (outcome.status === 'failed') {
        notifyRetryQueue.enqueue(dedupeKey, event, outcome.summaryText);
        console.log(yellow(`[${formatTime()}] [课表催更提醒] ${outcome.summaryText}，暂不进入 72h 冷却，已加入补发队列`));
      } else {
        console.log(yellow(`[${formatTime()}] [课表催更提醒] ${outcome.summaryText}，暂不进入 72h 冷却`));
      }
    } catch {
      // 催更检测异常不阻断主循环
    }
  };

  // 4. 初始化持久化出勤账本、作业/考试 DDL 雷达、签后二次核验器与协议漂移哨兵
  const attendanceLedger = new AttendanceLedger();
  const homeworkRadar = new HomeworkRadar({
    enabled: primaryConfig.homeworkRadar?.enabled ?? true,
    intervalHours: primaryConfig.homeworkRadar?.intervalHours ?? 6,
  });
  const recentSignRecords: SignRecordCallbackPayload[] = [];
  const pushSignRecord = (rec: SignRecordCallbackPayload) => {
    recentSignRecords.unshift(rec);
    if (recentSignRecords.length > MAX_RECENT_SIGN_RECORDS) {
      recentSignRecords.length = MAX_RECENT_SIGN_RECORDS;
    }
    attendanceLedger.append({
      activeId: rec.activeId,
      accountKey: rec.accountKey,
      accountLabel: rec.accountLabel,
      courseId: rec.courseId,
      classId: rec.classId,
      courseName: rec.courseName,
      signType: rec.signType,
      signedAt: rec.signedAt,
      status: rec.status,
      resultText: rec.resultText,
      diagnosticHint: rec.diagnosticHint,
    });
    const targetAcc = accounts.find((a) => a.accountKey === rec.accountKey);
    if (targetAcc) {
      targetAcc.runtimeState.lastSignAt = rec.signedAt;
    }
  };

  const falseSuccessRetried = new Set<string>();

  postVerifier = new PostSignVerifier({
    delayMinMs: 5000,
    delayMaxMs: 8000,
    onVerified: (record) => {
      console.log(
        green(
          `[${formatTime()}] [二次核验通过] activeId=${record.activeId} (${record.title || record.signType}) 已确认落库`
        )
      );
      attendanceLedger.recordVerifyOutcome({
        activeId: record.activeId,
        accountKey: record.accountKey,
        courseId: record.courseId,
        classId: record.classId,
        courseName: record.title,
        signType: record.signType,
        outcome: 'VERIFIED',
        detail: record.errorMessage || record.preSignStatus || '服务端已确认',
      });
      dashboardServer?.publishEvent('post_verify', record);
    },
    onFalseSuccess: (record) => {
      const targetAcc = accountByKey.get(record.accountKey);
      const fallbackPrimary = accounts[0];
      const targetRealname = targetAcc
        ? targetAcc.realname || maskPhone(targetAcc.phone)
        : fallbackPrimary
          ? fallbackPrimary.realname || maskPhone(fallbackPrimary.phone)
          : record.accountKey;
      const retryKey = `${record.accountKey}:${record.activeId}`;
      const isFirstFalseSuccess = !falseSuccessRetried.has(retryKey);

      if (isFirstFalseSuccess) {
        falseSuccessRetried.add(retryKey);
        signedManager.clearRecord(record.activeId, record.accountKey);
        console.log(
          red(
            `[${formatTime()}] [二次核验告警·假成功] account=${targetRealname} activeId=${record.activeId} (${record.title || record.signType}) 服务端仍为未签，已清理本地缓存并将在下轮自动补签 1 次！`
          )
        );
      } else {
        signedManager.markSigned(
          record.activeId,
          { status: 'failed', result: '[二次核验假成功]' },
          record.accountKey
        );
        console.log(
          red(
            `[${formatTime()}] [二次核验告警·二次假成功] account=${targetRealname} activeId=${record.activeId} (${record.title || record.signType}) 补签后仍未落库，已标记失败停止重试，请立即手动补签！`
          )
        );
      }

      attendanceLedger.recordVerifyOutcome({
        activeId: record.activeId,
        accountKey: record.accountKey,
        courseId: record.courseId,
        classId: record.classId,
        courseName: record.title,
        signType: record.signType,
        outcome: 'FALSE_SUCCESS',
        detail: record.errorMessage || record.preSignStatus || '服务端仍为未签',
      });
      dashboardServer?.publishEvent('post_verify', record);
      void primaryNotifierHub.notify({
        level: 'critical',
        title: isFirstFalseSuccess
          ? `【高优告警·假成功】${record.signType}`
          : `【高优告警·二次假成功】${record.signType}`,
        body: isFirstFalseSuccess
          ? `${record.title || record.activeId}（${targetRealname}）签到提交返回成功，但签后二次核验发现服务端未落库，已清理缓存等待自动补签！`
          : `${record.title || record.activeId}（${targetRealname}）二次补签后核验仍未落库，已停止自动重试！`,
        aid: record.activeId,
        uid: targetAcc?.params._uid || record.accountKey,
        realname: targetRealname,
        hint: isFirstFalseSuccess
          ? '程序将在下轮自动尝试补签 1 次，请同步打开手机学习通核实出勤状态！'
          : '请立即打开手机学习通核实该活动并手动补签！',
      });
    },
    onInconclusive: (record) => {
      dashboardServer?.publishEvent('post_verify', record);
    },
  });

  const protocolSentinel = new ProtocolDriftSentinel({
    onAlert: (alert) => {
      console.log(yellow(`[${formatTime()}] [协议哨兵:${alert.kind}] ${alert.summary}`));
      dashboardServer?.publishEvent('sentinel_alert', alert);
      void primaryNotifierHub.notify({
        level: alert.severity === 'critical' ? 'error' : 'warn',
        title: `【协议漂移预警】${alert.kind}`,
        body: alert.summary,
        hint: '已自动脱敏并开启 24 小时去重；如遇签到异常请检查本地看板并关注更新。',
      });
    },
  });

  // 5. 初始化多账号侦察协调器（多账号模式下自动减载与错峰联动）
  const multiCfg = primaryConfig.multiAccount;
  scoutRelay = new ScoutRelayCoordinator({
    staggerMinMs: (multiCfg?.staggerMinSec ?? 3) * 1000,
    staggerMaxMs: (multiCfg?.staggerMaxSec ?? 18) * 1000,
    maxConcurrency: multiCfg?.maxConcurrency ?? 2,
  });

  const relayHandlers: RelayHandlers = {
    isAlreadySigned: (accKey, activeId) => signedManager.isSigned(activeId, accKey),
    onRelaySign: async (accKey, finding) => {
      const target = accountByKey.get(accKey);
      if (!target?.runner) return false;
      return target.runner.executeRelaySign(finding);
    },
  };

  const attachPollRunner = (acc: ManagedAccountContext) => {
    const isPrimary = accounts[0] === acc || acc.phone === primaryPhone;
    const accHub = isPrimary ? primaryNotifierHub : buildNotifierHubFromConfig(acc.config);
    const handleAuthFailure = (reason: string) => {
      clearAccountCookieJar(acc.accountKey);
      acc.runtimeState.online = false;
      acc.runtimeState.statusText = '凭证失效';
      console.log(
        red(
          `[${formatTime()}] [凭证告警:${maskPhone(acc.phone)}] ${reason}，已清理内存 CookieJar，请在 PWA「设置 -> 账号登录」刷新凭证！`
        )
      );
      if (!acc.authAlertSent) {
        acc.authAlertSent = true;
        const base = publicBaseUrlAtBoot || (dashboardServer ? dashboardServer.getBaseUrl() : '');
        const configUrl = base ? `${base.replace(/\/+$/, '')}/?tab=config` : undefined;
        void (acc.runner?.getNotifierHub() ?? accHub).notify({
          level: 'critical',
          title: '【凭证过期】请重新登录刷新超星凭证',
          body: `账号 ${maskPhone(acc.phone)} 登录凭证异常（${reason}），请打开手机 PWA 一键刷新登录`,
          aid: 'AUTH_EXPIRED',
          uid: acc.params._uid,
          realname: acc.realname,
          actionUrl: configUrl,
          actionLabel: '打开 PWA 刷新登录',
          hint: '检测到超星返回登录态失效，请打开手机 PWA「设置 -> 账号登录」重新输入密码刷新凭证。',
        });
      }
    };

    acc.runner = new PollRunner({
      realname: acc.realname,
      params: acc.params,
      config: acc.config,
      signedManager,
      helperServer,
      taskRunner,
      onAuthFailure: handleAuthFailure,
      courseIntervalMs: COURSE_INTERVAL_MS,
      notifierHub: accHub,
      postVerifier: postVerifier ?? undefined,
      protocolSentinel,
      scheduleStore,
      scheduler,
      scoutRelay: accounts.length > 1 ? scoutRelay ?? undefined : undefined,
      relayHandlers: accounts.length > 1 ? relayHandlers : undefined,
      onSignRecord: pushSignRecord,
      onEvent: (eventName, payload) => {
        dashboardServer?.publishEvent(eventName, payload);
      },
    });
  };

  for (const acc of accounts) {
    attachPollRunner(acc);
  }

  // 6. 启动本地代签网页服务与多隧道热备（Static -> cpolar -> cloudflared）
  if (cloudModeAtBoot && publicBaseUrlAtBoot) {
    helperServer.enableEmbeddedMode();
    await helperServer.startCpolarTunnel(3000);
    console.log(
      blue(
        `[代签服务] 云端单端口托管模式已就绪（内嵌路由 + 过期清扫已激活）| 公网入口: ${publicBaseUrlAtBoot}`
      )
    );
  } else {
    const helperReady = await helperServer.start();
    if (helperReady) {
      if (helperServer.getTunnelMode() === 'always') {
        console.log(blue('[代签服务] 正在探测公网穿透隧道（Static / cpolar / cloudflared 自动热备）...'));
        await helperServer.startCpolarTunnel(20000);
      } else {
        console.log(blue('[代签服务] 当前为 on-demand 穿透模式，仅在遇到扫码/拍照/签到码/手势活动时按需拉起隧道'));
      }
      const helperEndpoint = helperServer.getPublicEndpoint();
      console.log(
        blue(
          `[代签服务] 本地监听: ${helperServer.getHost()}:${helperServer.getPort()} | 当前入口: ${helperEndpoint.baseUrl} (${
            helperEndpoint.isPublic ? `公网 ${helperEndpoint.source}` : '待穿透或局域网'
          })`
        )
      );
    } else {
      console.log(yellow(`[代签服务] 启动失败（端口 ${helperServer.getPort()} 可能被占用），轮询仍将继续运行`));
    }
  }

  // 7. 启动本地 / 云端 PWA 健康度看板
  if (process.env.CHAOXING_DASHBOARD !== '0') {
    const envDashPort = Number(process.env.DASHBOARD_PORT);
    const dashPort =
      Number.isFinite(envDashPort) && envDashPort > 0 ? envDashPort : DEFAULT_DASHBOARD_PORT;
    const dashHost = cloudModeAtBoot
      ? String(process.env.DASHBOARD_HOST || '').trim() || '0.0.0.0'
      : '127.0.0.1';
    let dashAuthStore;
    try {
      dashAuthStore = resolveDashboardAuth(cloudModeAtBoot);
    } catch (err: any) {
      console.error(red(`[云端看板][安全启动中止] ${String(err?.message || err)}`));
      process.exit(1);
    }
    const ignoredEnvTokenWarn = dashAuthStore.getIgnoredRevokedEnvTokenWarning();
    if (ignoredEnvTokenWarn) {
      console.warn(yellow(`[云端看板][安全告警] ${ignoredEnvTokenWarn}`));
    }
    if (cloudModeAtBoot && dashAuthStore.wasLegacyTokenMigrated()) {
      console.log(
        yellow(
          '[云端看板][安全升级] 已完成一次性认证升级：旧启动令牌、旧会话、旧过渡令牌与旧用户快捷令牌已全部作废，新启动令牌已写入 data/dashboard-token.txt (0600)。日志不输出明文，请运行 bash scripts/instabox-start.sh urls 获取新配对链接。'
        )
      );
    }
    const initialShortcutToken = dashAuthStore.consumeInitialShortcutToken();
    if (cloudModeAtBoot && initialShortcutToken) {
      try {
        const scPath = path.join(getDataDir(), 'shortcut-token-initial.txt');
        atomicWriteFileSync(scPath, `${initialShortcutToken}\n`, 0o600);
      } catch {
        // 忽略首次快捷令牌文件写入失败
      }
    }

    const loginOrRefreshAccount = async (req: {
      phone: string;
      password: string;
      alias?: string;
    }) => {
      const phone = String(req.phone || '').trim();
      const loginRes = await userLogin(phone, req.password);
      if (typeof loginRes === 'string') {
        return {
          ok: false,
          message: '超星登录失败，请核对手机号和密码（或确认未开启海外代理节点）',
        };
      }

      const existingStored = getStoredUser(phone);
      const mergedConfig: PollConfig = existingStored
        ? buildPollConfigFromUser(existingStored)
        : JSON.parse(JSON.stringify(primaryConfig));
      const finalAlias = req.alias || existingStored?.alias;

      storeUser(phone, {
        ...(existingStored || {}),
        phone,
        ...(finalAlias ? { alias: finalAlias } : {}),
        enabled: true,
        params: loginRes,
        ...buildPersistableUserFields(mergedConfig),
      });

      const hydrated = await hydrateAccount({
        phone,
        alias: finalAlias,
        params: loginRes,
        config: mergedConfig,
      });
      clearAccountCookieJar(hydrated.accountKey);

      const existingIdx = accounts.findIndex(
        (a) => a.phone === phone || a.accountKey === hydrated.accountKey
      );
      if (existingIdx >= 0) {
        const oldKey = accounts[existingIdx].accountKey;
        if (oldKey !== hydrated.accountKey) {
          accountByKey.delete(oldKey);
        }
        accounts[existingIdx] = hydrated;
      } else {
        accounts.push(hydrated);
      }
      accountByKey.set(hydrated.accountKey, hydrated);

      if (!primaryPhone) {
        primaryPhone = phone;
        primaryConfig = hydrated.config;
        primaryNotifierHub = buildNotifierHubFromConfig(primaryConfig);
        scheduler.updateConfig(buildSchedulerTimingConfig(primaryConfig.schedule));
      } else if (phone === primaryPhone) {
        hydrated.config = primaryConfig;
      }

      // 多账号数量变化时重新挂载 runner
      for (const acc of accounts) {
        attachPollRunner(acc);
      }

      const apiWindows = await fetchCourseScheduleFromApi(hydrated.params);
      if (apiWindows.length > 0) {
        scheduleStore.mergeApiWindows(apiWindows);
      }
      await checkAndNotifyScheduleReminder();
      triggerWakeScan();

      const profile = getOrCreateDeviceProfile(hydrated.accountKey);
      const accountHealth: 'ok' | 'warn' | 'error' = hydrated.runtimeState.online
        ? profile.clientId
          ? 'ok'
          : 'warn'
        : 'error';
      return {
        ok: true,
        message: `账号 ${maskPhone(phone)}（${hydrated.realname || '超星用户'}）登录成功，已同步 ${hydrated.courses.length} 门课程并立即生效`,
        coursesCount: hydrated.courses.length,
        account: {
          accountKey: hydrated.accountKey,
          alias: hydrated.alias || hydrated.realname,
          phoneMasked: maskPhone(hydrated.phone),
          enabled: true,
          online: hydrated.runtimeState.online,
          clientIdBound: Boolean(profile.clientId),
          statusText: hydrated.runtimeState.statusText,
          health: accountHealth,
        },
      };
    };

    const syncImWatchers = (enabled: boolean, strictIdlePaused = false) => {
      if (!enabled) {
        for (const w of imWatchers.values()) {
          w.stop();
        }
        imWatchers.clear();
        return;
      }
      for (const acc of accounts) {
        if (!acc.runtimeState.online) continue;
        let w = imWatchers.get(acc.accountKey);
        if (!w) {
          w = new ChaoxingImWatcher({
            accountKey: acc.accountKey,
            cookies: acc.params,
            enabled: true,
            onSignPush: (ev) => {
              console.log(
                blue(
                  `[${formatTime()}] [IM实时加速(实验性)] 收到签到推送 (courseId=${ev.courseId || '?'}, aid=${ev.activeId || '?'})，立即唤醒扫描`
                )
              );
              dashboardServer?.publishEvent('im_sign_push', ev);
              if (ev.courseId && acc.runner && acc.runtimeState.online) {
                const targetCourse = acc.courses.find((c) => String(c.courseId) === String(ev.courseId));
                if (targetCourse) {
                  void acc.runner.runSingleRound([targetCourse], { isRunning: () => isRunning });
                  return;
                }
              }
              triggerWakeScan();
            },
          });
          imWatchers.set(acc.accountKey, w);
          w.setStrictIdlePaused(strictIdlePaused);
          if (!strictIdlePaused) {
            void w.start();
          }
        } else {
          w.setStrictIdlePaused(strictIdlePaused);
        }
      }
    };

    // 进程启动即按持久化配置生效 homeworkRadar 与 imWatcher（不再依赖前端点击保存）
    homeworkRadar.setEnabled(primaryConfig.homeworkRadar?.enabled ?? true);
    const bootPlan = scheduler.planNextTick(deduplicateCourses(accounts.flatMap((a) => a.courses)), new Date());
    if (primaryConfig.imWatcher?.enabled) {
      syncImWatchers(true, bootPlan.strictIdle);
    }

    const handleBackupRestored = () => {
      signedManager.load();
      scheduleStore.reload();
      scheduleReminder.reload();
      attendanceLedger.reload();
      homeworkRadar.reload();

      const reloadedUser = primaryPhone ? getStoredUser(primaryPhone) : null;
      if (reloadedUser) {
        primaryConfig = buildPollConfigFromUser(reloadedUser);
        if (accounts[0]) {
          accounts[0].config = primaryConfig;
        }
      }
      primaryNotifierHub = buildNotifierHubFromConfig(primaryConfig);
      accounts[0]?.runner?.updateConfig(primaryConfig, primaryNotifierHub);
      scheduler.updateConfig(buildSchedulerTimingConfig(primaryConfig.schedule));
      homeworkRadar.setEnabled(primaryConfig.homeworkRadar?.enabled ?? true);
      const nextPlan = scheduler.planNextTick(deduplicateCourses(accounts.flatMap((a) => a.courses)), new Date());
      syncImWatchers(Boolean(primaryConfig.imWatcher?.enabled), nextPlan.strictIdle);
      scoutRelay?.updateStagger(
        (primaryConfig.multiAccount?.staggerMinSec ?? 3) * 1000,
        (primaryConfig.multiAccount?.staggerMaxSec ?? 18) * 1000
      );
    };

    const selfUpdater = new SelfUpdater({ version: APP_VERSION });

    const provider = createRuntimeDashboardProvider({
      version: APP_VERSION,
      startedAt,
      selfUpdater,
      getPrimaryPhone: () => primaryPhone,
      isRunning: () => isRunning,
      getAccounts: () => accounts.map((a) => a.runtimeState),
      getPrimaryConfig: () => primaryConfig,
      onConfigUpdated: (nextConfig) => {
        primaryConfig = nextConfig;
        if (accounts[0]) {
          accounts[0].config = nextConfig;
        }
        primaryNotifierHub = buildNotifierHubFromConfig(nextConfig);
        accounts[0]?.runner?.updateConfig(nextConfig, primaryNotifierHub);
        scheduler.updateConfig(buildSchedulerTimingConfig(nextConfig.schedule));
        homeworkRadar.setEnabled(nextConfig.homeworkRadar?.enabled ?? true);
        const curPlan = scheduler.planNextTick(deduplicateCourses(accounts.flatMap((a) => a.courses)), new Date());
        syncImWatchers(Boolean(nextConfig.imWatcher?.enabled), curPlan.strictIdle);
        scoutRelay?.updateStagger(
          (nextConfig.multiAccount?.staggerMinSec ?? 3) * 1000,
          (nextConfig.multiAccount?.staggerMaxSec ?? 18) * 1000
        );
      },
      onBackupRestored: handleBackupRestored,
      signedManager,
      helperServer,
      notifierHub: () => primaryNotifierHub,
      scheduler,
      scheduleStore,
      scheduleReminder,
      postVerifier,
      protocolSentinel,
      homeworkRadar,
      attendanceLedger,
      getRecentSignRecords: () => recentSignRecords,
      onSignRecord: pushSignRecord,
      triggerWakeScan,
      onAccountLogin: loginOrRefreshAccount,
      getManagedAccounts: () =>
        accounts.map((a) => ({
          accountKey: a.accountKey,
          phone: a.phone,
          realname: a.realname,
          params: a.params,
          courses: a.courses,
          config: a.config,
          online: a.runtimeState.online,
        })),
    });

    const dash = new LocalDashboardServer({
      host: dashHost,
      port: dashPort,
      provider,
      cloudMode: cloudModeAtBoot,
      publicBaseUrl: publicBaseUrlAtBoot,
      authStore: dashAuthStore,
      allowLegacyBootTokenApi: false,
      helperRequestHandler: (req, res) => helperServer.handleExternalRequest(req, res),
    });
    try {
      const info = await dash.start();
      dashboardServer = dash;
      if (cloudModeAtBoot) {
        const baseForPrint = publicBaseUrlAtBoot || dash.getBaseUrl();
        console.log(
          green(
            `[云端看板] PWA 移动控制台已就绪（监听 ${info.host}:${info.port}，按设备独立会话 + 单端口托管代签 + IP 失败限流保护）`
          )
        );
        console.log(blue(`[云端看板] 控制台基地址（不含明文令牌）: ${baseForPrint}`));
        console.log(
          blue('[云端看板] 安全保护：明文令牌不写入启动日志；如需获取配对入口或管理令牌，请在终端运行: bash scripts/instabox-start.sh urls')
        );
      } else {
        const localUrlFile = path.join(getDataDir(), 'local-launch-url.txt');
        try {
          atomicWriteFileSync(localUrlFile, `${info.launchUrl}\n`, 0o600);
        } catch {
          // 忽略写盘异常
        }
        console.log(green('[本地看板] Apple HIG 健康度看板已就绪（仅本机 127.0.0.1 可访问，按设备独立会话）'));
        console.log(blue(`[本地看板] 本机地址: ${dash.getBaseUrl()}（一次性配对链接已安全写入 ${localUrlFile}，权限 600，不输出到日志）`));
      }
    } catch (err: any) {
      console.log(yellow(`[本地看板] 启动失败（端口 ${dashPort} 可能被占用）: ${err?.message || err}`));
    }
  }

  // 8. 输出运行摘要并自检预设位置坐标
  const presetAddresses = Array.isArray(primaryConfig.monitor?.presetAddress)
    ? primaryConfig.monitor.presetAddress
    : [];
  const presetCount = presetAddresses.length;
  const delaySeconds = Number(primaryConfig.monitor?.delay) || 0;
  const cachedSignedCount = accounts[0]
    ? signedManager.getSignedIds(accounts[0].accountKey).length
    : 0;
  const enabledChannels = primaryNotifierHub
    .getChannelHealth()
    .filter((c) => c.enabled)
    .map((c) => c.channel);

  console.log(
    blue(
      `[轮询配置] 托管账号: ${accounts.length}个 | 主账号课程: ${accounts[0]?.courses.length ?? 0}门 | ` +
        `调度: 自适应三档(热窗5-8s/常态50-85s/休眠180-360s) | 签到延时: ${delaySeconds}秒 | ` +
        `预设位置: ${presetCount}个 | 推送渠道: ${enabledChannels.length > 0 ? enabledChannels.join('+') : '未开启'} | ` +
        `课表热窗: ${scheduleStore.getWindows().length}条 | 已签缓存(2h内): ${cachedSignedCount}条`
    )
  );
  await checkAndNotifyScheduleReminder();
  presetAddresses.forEach((item, idx) => {
    const warn = validateLocationCoords(item);
    if (warn) {
      console.log(yellow(`[坐标自检警告] 预设位置#${idx + 1} (${item?.address || '未填地址'}): ${warn}`));
    }
  });
  if (
    presetCount === 0 &&
    primaryConfig.monitor?.lon !== undefined &&
    primaryConfig.monitor?.lat !== undefined
  ) {
    const warn = validateLocationCoords({
      lon: String(primaryConfig.monitor.lon),
      lat: String(primaryConfig.monitor.lat),
      address: String(primaryConfig.monitor.address || ''),
    });
    if (warn) {
      console.log(yellow(`[坐标自检警告] 单点位置配置: ${warn}`));
    }
  }
  console.log(green(`[${formatTime()}] 定时轮询自动签到 ${APP_VERSION} 已启动，按 Ctrl+C 可随时优雅退出...\n`));

  let round = 0;

  // 9. 自适应定时轮询主循环
  while (isRunning) {
    round += 1;
    let nextDelayMs = 25000;

    try {
      const forceScanThisRound = manualWakePending;
      manualWakePending = false;

      if (accounts.length === 0) {
        nextDelayMs = 60_000;
        if (round === 1 || round % 10 === 0) {
          console.log(
            yellow(`[${formatTime()}] [等待登录] 暂无托管账号，请通过手机 PWA「设置 -> 账号登录」完成登录`)
          );
        }
      } else {
        // 先预评估是否处于严格课表待机：非上课时间窗且已有课程缓存时，彻底跳过 30 分钟刷课请求，确保真·0 请求！
        const preCourses = deduplicateCourses(accounts.flatMap((a) => a.courses));
        const prePlan = scheduler.planNextTick(preCourses, new Date());
        const skipCourseRefreshInStrictIdle =
          Boolean(prePlan.strictIdle) && !forceScanThisRound;

        // 仅在非严格待机、手动唤醒或账号尚无课程缓存时刷新过期课程列表
        let anyCoursesRefreshed = false;
        for (const acc of accounts) {
          if (!isRunning) break;
          if (!acc.runtimeState.online) continue;
          const needInitialLoad = acc.courses.length === 0;
          const isRefreshDue = Date.now() - acc.lastCourseRefresh >= COURSE_REFRESH_INTERVAL_MS;
          if (needInitialLoad || (!skipCourseRefreshInStrictIdle && isRefreshDue)) {
            try {
              const refreshed = await getCourses(acc.params._uid, acc.params._d, acc.params.vc3);
              if (refreshed === 'AuthFailed') {
                acc.runtimeState.online = false;
                acc.runtimeState.statusText = '凭证失效';
                clearAccountCookieJar(acc.accountKey);
              } else if (Array.isArray(refreshed)) {
                acc.courses = deduplicateCourses(refreshed);
                acc.lastCourseRefresh = Date.now();
                acc.authAlertSent = false;
                acc.runtimeState.online = true;
                acc.runtimeState.coursesCount = acc.courses.length;
                acc.runtimeState.statusText = `运行中 (${acc.courses.length}门课)`;
                anyCoursesRefreshed = true;
              }
            } catch (err: any) {
              console.error(
                yellow(`[${formatTime()}] [警告:${maskPhone(acc.phone)}] 刷新课程列表失败，沿用缓存:`),
                err?.message || err
              );
            }
          }
        }
        if (anyCoursesRefreshed) {
          await checkAndNotifyScheduleReminder();
        }

        // 多账号编组侦察减载，单账号直接扫描全课
        let scoutMap: Map<string, CourseType[]> | null = null;
        if (accounts.length > 1 && scoutRelay) {
          const assignment = scoutRelay.assignScouts(
            accounts.map((a) => ({
              accountKey: a.accountKey,
              label: a.realname || maskPhone(a.phone),
              courses: a.courses,
            }))
          );
          scoutMap = assignment.scoutAssignments;
          if (round === 1 && assignment.totalRawPolls > assignment.scoutPolls) {
            console.log(
              blue(
                `[多账号侦察] 已合并同课巡检：原始 ${assignment.totalRawPolls} 门次 -> 侦察 ${assignment.scoutPolls} 门次（减载 ${Math.round(
                  assignment.savedPollRatio * 100
                )}%）`
              )
            );
          }
        }

        const allUniqueCourses = anyCoursesRefreshed
          ? deduplicateCourses(accounts.flatMap((a) => a.courses))
          : preCourses;
        const plan = anyCoursesRefreshed
          ? scheduler.planNextTick(allUniqueCourses, new Date())
          : prePlan;
        nextDelayMs = plan.nextDelayMs;

        let effectiveCoursesToPoll = plan.coursesToPoll;
        if (forceScanThisRound && plan.strictIdle) {
          const wl = scheduler.getCourseWhitelist();
          const wlSet = wl.length > 0 ? new Set(wl) : null;
          effectiveCoursesToPoll = allUniqueCourses.filter((c) => !wlSet || wlSet.has(String(c.courseId)));
        }

        const pollCourseKeySet = new Set(
          effectiveCoursesToPoll.map((c) => `${c.courseId}_${c.classId}`)
        );

        let totalDispatched = 0;
        let totalSkippedSigned = 0;
        let totalSkippedInFlight = 0;
        let totalRateLimited = 0;
        let totalFailed = 0;
        let totalPolledCourses = 0;
        let anyAuthFailed = false;

        for (const acc of accounts) {
          if (!isRunning) break;
          if (!acc.runner || !acc.runtimeState.online) continue;
          const assignedCourses = scoutMap ? scoutMap.get(acc.accountKey) || [] : acc.courses;
          const coursesThisTick = assignedCourses.filter((c) =>
            pollCourseKeySet.has(`${c.courseId}_${c.classId}`)
          );
          if (coursesThisTick.length === 0) continue;

          totalPolledCourses += coursesThisTick.length;
          const stats = await acc.runner.runSingleRound(coursesThisTick, {
            isRunning: () => isRunning,
            onActivityOk: () => {
              acc.authAlertSent = false;
              acc.runtimeState.online = true;
            },
          });
          acc.runtimeState.lastCheckAt = new Date().toISOString();
          totalDispatched += stats.dispatchedCount;
          totalSkippedSigned += stats.skippedSignedCount;
          totalSkippedInFlight += stats.skippedInFlightCount;
          totalRateLimited += stats.rateLimitedCount;
          totalFailed += stats.failedCourseCount;
          if (stats.authFailed) anyAuthFailed = true;
        }

        if (totalRateLimited >= 3 && nextDelayMs < GLOBAL_RATE_LIMIT_COOLDOWN_MS) {
          nextDelayMs = GLOBAL_RATE_LIMIT_COOLDOWN_MS;
          console.log(
            yellow(
              `[${formatTime()}] [全局限流冷静] 本轮已有 ${totalRateLimited} 门课限流，下轮巡检自动拉长至 ${Math.round(
                nextDelayMs / 1000
              )}s`
            )
          );
        }

        // 严格课表待机避让：静默期内暂停 IM 连接，避免后台无谓重连消耗云主机休眠额度
        for (const w of imWatchers.values()) {
          w.setStrictIdlePaused(plan.strictIdle);
        }

        // 低频作业/考试 DDL 雷达定时巡检（严格遵守 strictIdle 0 请求红线）
        if (!plan.strictIdle && totalRateLimited === 0 && homeworkRadar.isDueForScheduledScan()) {
          const onlineForRadar = accounts
            .filter((a) => a.runtimeState.online && a.courses.length > 0)
            .map((a) => ({
              accountKey: a.accountKey,
              realname: a.realname,
              params: a.params,
              courses: a.courses,
            }));
          if (onlineForRadar.length > 0) {
            void homeworkRadar.scan(onlineForRadar, { notifierHub: primaryNotifierHub }).then((res) => {
              if (res.scannedCourses > 0) {
                dashboardServer?.publishEvent('academic_radar_updated', {
                  itemCount: res.items.length,
                  alertedCount: res.alertedCount,
                  ts: Date.now(),
                });
              }
            });
          }
        }

        if (allUniqueCourses.length === 0) {
          console.log(
            yellow(
              `[${formatTime()}] 第 ${round} 轮：暂无可用课程，${Math.round(nextDelayMs / 1000)} 秒后重试...`
            )
          );
        } else if (plan.strictIdle && !forceScanThisRound) {
          if (round === 1 || round % 10 === 0) {
            console.log(
              blue(
                `[${formatTime()}] [严格课表待机] 当前无上课时间窗，0 请求静默待机中（${Math.round(
                  nextDelayMs / 1000
                )}s 后复查时间窗，可随时在手机 PWA 手动扫描或由快捷指令唤醒）`
              )
            );
          }
        } else if (totalDispatched === 0 && !anyAuthFailed) {
          const hints: string[] = [];
          if (totalSkippedSigned > 0) hints.push(`跳过 ${totalSkippedSigned} 个已签旧活动`);
          if (totalSkippedInFlight > 0) hints.push(`${totalSkippedInFlight} 个执行中`);
          if (totalRateLimited > 0) hints.push(`${totalRateLimited} 门限流退避`);
          if (totalFailed > 0) hints.push(`${totalFailed} 门查询失败`);
          if (plan.skippedByBackoff.length > 0) hints.push(`${plan.skippedByBackoff.length} 门冷却中`);
          const extra = hints.length > 0 ? `，${hints.join('，')}` : '';
          console.log(
            `[${formatTime()}] 第 ${round} 轮轮询完成 [${plan.mode}]（扫描 ${totalPolledCourses}/${allUniqueCourses.length} 门课${extra}，下轮约 ${Math.round(
              nextDelayMs / 1000
            )}s）`
          );
        }
      }
    } catch (err: any) {
      console.error(
        red(`[${formatTime()}] [轮询异常] 第 ${round} 轮发生未知错误，等待下次轮询:`),
        err?.message || err
      );
    }

    if (isRunning) {
      await sleepInterruptible(nextDelayMs, shutdownController.signal, wakeController.signal);
      if (wakeController.signal.aborted && !shutdownController.signal.aborted) {
        wakeController = new AbortController();
      }
    }
  }
})();
