import { resolveAccountKey } from './chaoxingProtocol';
import { cookieSerialize, request } from './request';

export interface ImPushEvent {
  accountKey: string;
  courseId?: string;
  classId?: string;
  activeId?: string;
  title?: string;
  rawType: string;
  receivedAt: number;
}

export interface WebImCredentials {
  tuid: string;
  token: string;
  appKey: string;
  wsUrl: string;
}

export interface WebSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener?(type: string, listener: (event: any) => void): void;
  on?(type: string, listener: (...args: any[]) => void): void;
}

export type WebSocketCtorLike = new (url: string, protocols?: string | string[]) => WebSocketLike;

export interface ChaoxingImWatcherOptions {
  accountKey: string;
  cookies: BasicCookie;
  enabled?: boolean;
  debounceMs?: number;
  webSocketCtor?: WebSocketCtorLike | null;
  credentialsLoader?: () => Promise<WebImCredentials | null>;
  /** 可选自定义握手帧构造器（实验性：默认不发送自造 JSON 假协议帧） */
  handshakeBuilder?: (creds: WebImCredentials) => string | null;
  onSignPush: (event: ImPushEvent) => void;
  onStatusChange?: (status: ImWatcherStatus) => void;
}

export interface ImWatcherStatus {
  enabled: boolean;
  experimental: boolean;
  strictIdlePaused: boolean;
  state: 'disabled' | 'idle' | 'connecting' | 'connected' | 'backoff' | 'stopped';
  connectedAt: number | null;
  reconnectAttempts: number;
  eventsReceived: number;
  lastEventAt: number | null;
  lastError: string | null;
}

// 来源：学习通 WebIM 环信生产网关（实验性通道，未实现完整 MSYNC/XMPP 二进制握手，当前以课表轮询为主）
const WEBIM_ME_URL = 'https://im.chaoxing.com/webim/me';
const DEFAULT_EASEMOB_WS_URL = 'wss://im-api-vip6-v2.easecdn.com/ws';
const BACKOFF_SCHEDULE_MS = [5000, 10000, 20000, 60000, 300000];

export function parseWebImCredentials(rawBody: string): WebImCredentials | null {
  const text = String(rawBody || '').trim();
  if (!text) return null;

  // 1. 尝试 JSON 格式
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      const tuid = String(parsed?.tuid ?? parsed?.uid ?? parsed?.myTuid ?? '').trim();
      const token = String(parsed?.token ?? parsed?.myToken ?? parsed?.imToken ?? '').trim();
      const appKey = String(parsed?.appKey ?? parsed?.appkey ?? 'cx-dev#cxstudy').trim();
      const wsUrl = String(parsed?.wsUrl ?? DEFAULT_EASEMOB_WS_URL).trim() || DEFAULT_EASEMOB_WS_URL;
      if (tuid && token) {
        return { tuid, token, appKey, wsUrl };
      }
    } catch {
      // 回退正则提取
    }
  }

  // 2. HTML/JS 页面内嵌变量正则提取（零 jsdom）
  const tuidMatch =
    /(?:myTuid|tuid|im_uid)["']?\s*[:=]\s*["']?(\d{4,20})["']?/i.exec(text) ||
    /id="myTuid"[^>]*value="([^"]+)"/i.exec(text);
  const tokenMatch =
    /(?:myToken|imToken|token)["']?\s*[:=]\s*["']([A-Za-z0-9._-]{8,256})["']/i.exec(text) ||
    /id="myToken"[^>]*value="([^"]+)"/i.exec(text);
  if (!tuidMatch?.[1] || !tokenMatch?.[1]) {
    return null;
  }
  const appKeyMatch = /appKey["']?\s*[:=]\s*["']([^"']+)["']/i.exec(text);
  return {
    tuid: tuidMatch[1].trim(),
    token: tokenMatch[1].trim(),
    appKey: appKeyMatch?.[1]?.trim() || 'cx-dev#cxstudy',
    wsUrl: DEFAULT_EASEMOB_WS_URL,
  };
}

/**
 * 纯函数解析环信 / 超星 IM 下行帧，捕获 att_chat_course 签到推送
 */
export function parseImFrameForSignPush(
  rawFrame: string,
  accountKey: string,
  nowMs = Date.now()
): ImPushEvent | null {
  const text = String(rawFrame || '').trim();
  if (!text) return null;
  if (!text.includes('att_chat_course') && !text.includes('attachmentType') && !text.includes('activeId')) {
    return null;
  }

  // 1. 尝试 JSON 帧解析
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const obj = JSON.parse(text);
      const attachment =
        obj?.ext?.attachment ||
        obj?.payload?.ext?.attachment ||
        obj?.attachment ||
        obj?.data?.attachment ||
        obj;
      const attType = String(
        attachment?.attachmentType ?? obj?.attachmentType ?? obj?.type ?? ''
      ).trim();
      const attInfo = attachment?.att_chat_course || obj?.att_chat_course || attachment;
      if (attType === 'att_chat_course' || text.includes('att_chat_course')) {
        const courseId = String(attInfo?.courseInfo?.courseid ?? attInfo?.courseId ?? attInfo?.courseid ?? '').trim() || undefined;
        const classId = String(attInfo?.courseInfo?.classid ?? attInfo?.classId ?? attInfo?.classid ?? '').trim() || undefined;
        const activeId = String(attInfo?.aid ?? attInfo?.activeId ?? '').trim() || undefined;
        const title = String(attInfo?.title ?? attInfo?.name ?? '').trim() || undefined;
        return {
          accountKey,
          courseId,
          classId,
          activeId,
          title,
          rawType: attType || 'att_chat_course',
          receivedAt: nowMs,
        };
      }
    } catch {
      // 回退文本正则提取
    }
  }

  // 2. XMPP / 混合文本帧正则兜底提取
  if (!text.includes('att_chat_course')) return null;
  const courseMatch = /["']?courseid["']?\s*[:=]\s*["']?(\d+)["']?/i.exec(text);
  const classMatch = /["']?classid["']?\s*[:=]\s*["']?(\d+)["']?/i.exec(text);
  const aidMatch = /["']?(?:aid|activeId)["']?\s*[:=]\s*["']?(\d+)["']?/i.exec(text);
  const titleMatch = /["']?title["']?\s*[:=]\s*["']([^"']{1,60})["']/i.exec(text);
  return {
    accountKey,
    courseId: courseMatch?.[1],
    classId: classMatch?.[1],
    activeId: aidMatch?.[1],
    title: titleMatch?.[1],
    rawType: 'att_chat_course',
    receivedAt: nowMs,
  };
}

export class ChaoxingImWatcher {
  private readonly accountKey: string;
  private readonly cookies: BasicCookie;
  private enabled: boolean;
  private readonly debounceMs: number;
  private readonly webSocketCtor: WebSocketCtorLike | null;
  private readonly credentialsLoader?: () => Promise<WebImCredentials | null>;
  private readonly handshakeBuilder?: (creds: WebImCredentials) => string | null;
  private readonly onSignPush: (event: ImPushEvent) => void;
  private readonly onStatusChange?: (status: ImWatcherStatus) => void;

  private ws: WebSocketLike | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private strictIdlePaused = false;
  private reconnectScheduled = false;

  private state: ImWatcherStatus['state'] = 'disabled';
  private connectedAt: number | null = null;
  private reconnectAttempts = 0;
  private eventsReceived = 0;
  private lastEventAt: number | null = null;
  private lastError: string | null = null;

  constructor(options: ChaoxingImWatcherOptions) {
    this.accountKey = options.accountKey;
    this.cookies = options.cookies;
    this.enabled = Boolean(options.enabled);
    this.debounceMs = Math.max(0, Math.min(450, options.debounceMs ?? 150));
    this.webSocketCtor =
      options.webSocketCtor !== undefined
        ? options.webSocketCtor
        : ((globalThis as any).WebSocket as WebSocketCtorLike | undefined) || null;
    this.credentialsLoader = options.credentialsLoader;
    this.handshakeBuilder = options.handshakeBuilder;
    this.onSignPush = options.onSignPush;
    this.onStatusChange = options.onStatusChange;
    this.state = this.enabled ? 'idle' : 'disabled';
  }

  public getStatus(): ImWatcherStatus {
    return {
      enabled: this.enabled,
      experimental: true,
      strictIdlePaused: this.strictIdlePaused,
      state: this.state,
      connectedAt: this.connectedAt,
      reconnectAttempts: this.reconnectAttempts,
      eventsReceived: this.eventsReceived,
      lastEventAt: this.lastEventAt,
      lastError: this.lastError,
    };
  }

  public setStrictIdlePaused(paused: boolean): void {
    const next = Boolean(paused);
    if (this.strictIdlePaused === next) return;
    this.strictIdlePaused = next;
    if (next) {
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.reconnectScheduled = false;
      if (this.ws) {
        try {
          this.ws.close(1000, 'strict_idle');
        } catch {
          // ignore
        }
        this.ws = null;
      }
      this.connectedAt = null;
      if (this.enabled && !this.stopped) {
        this.setState('idle', '严格课表静默待机中，已暂停 IM 连接（0 网络请求）');
      }
    } else if (this.enabled && !this.stopped && !this.ws) {
      void this.connectOnce();
    }
  }

  private setState(next: ImWatcherStatus['state'], errorMsg?: string | null): void {
    this.state = next;
    if (errorMsg !== undefined) {
      this.lastError = errorMsg;
    }
    this.onStatusChange?.(this.getStatus());
  }

  private async fetchCredentials(): Promise<WebImCredentials | null> {
    if (this.credentialsLoader) {
      return this.credentialsLoader();
    }
    const res = await request(WEBIM_ME_URL, {
      method: 'GET',
      headers: {
        Cookie: cookieSerialize(this.cookies),
        Referer: 'https://im.chaoxing.com/webim/me',
      },
      userKey: resolveAccountKey(this.cookies, this.accountKey),
      disableSignRoute: true,
    });
    return parseWebImCredentials(String(res.data || ''));
  }

  public async start(): Promise<boolean> {
    if (!this.enabled) {
      this.setState('disabled', null);
      return false;
    }
    if (this.strictIdlePaused) {
      this.setState('idle', '严格课表静默待机中，已暂停 IM 连接（0 网络请求）');
      return false;
    }
    if (!this.webSocketCtor) {
      this.setState('backoff', '当前 Node 运行时未提供原生 WebSocket，已自动由课表调度兜底');
      return false;
    }
    this.stopped = false;
    return this.connectOnce();
  }

  public stop(): void {
    this.stopped = true;
    this.reconnectScheduled = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, 'shutdown');
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.connectedAt = null;
    this.setState('stopped', null);
  }

  private scheduleReconnect(reason: string): void {
    if (this.stopped || !this.enabled || this.strictIdlePaused) return;
    // 幂等锁：防止同一连接周期内 error + close 连续触发导致双倍退避计数
    if (this.reconnectScheduled) return;
    this.reconnectScheduled = true;

    const idx = Math.min(this.reconnectAttempts, BACKOFF_SCHEDULE_MS.length - 1);
    const delayMs = BACKOFF_SCHEDULE_MS[idx];
    this.reconnectAttempts += 1;
    this.connectedAt = null;
    this.setState('backoff', reason);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.reconnectScheduled = false;
      if (!this.stopped && this.enabled && !this.strictIdlePaused) {
        void this.connectOnce();
      }
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private dispatchPushEvent(event: ImPushEvent): void {
    this.eventsReceived += 1;
    this.lastEventAt = event.receivedAt;
    if (this.debounceMs <= 0) {
      this.onSignPush(event);
      return;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (!this.stopped) {
        this.onSignPush(event);
      }
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }

  private async connectOnce(): Promise<boolean> {
    if (this.stopped || !this.enabled || this.strictIdlePaused || !this.webSocketCtor) return false;
    this.reconnectScheduled = false;
    this.setState('connecting', null);

    let creds: WebImCredentials | null = null;
    try {
      creds = await this.fetchCredentials();
    } catch (err: any) {
      this.scheduleReconnect(`拉取 WebIM 凭据异常: ${err?.message || err}`);
      return false;
    }
    if (!creds) {
      this.scheduleReconnect('未获取到有效 WebIM 凭据（可能未开启或登录态受限），已退避由课表调度兜底');
      return false;
    }

    try {
      const ws = new this.webSocketCtor(creds.wsUrl);
      this.ws = ws;

      const bindListener = (eventName: string, fn: (ev: any) => void) => {
        if (typeof ws.addEventListener === 'function') {
          ws.addEventListener(eventName, fn);
        } else if (typeof ws.on === 'function') {
          ws.on(eventName, (arg: any) => fn({ data: arg }));
        }
      };

      bindListener('open', () => {
        if (this.stopped || this.strictIdlePaused) return;
        this.reconnectAttempts = 0;
        this.reconnectScheduled = false;
        this.connectedAt = Date.now();
        this.setState('connected', null);
        // 仅在显式提供已验证握手帧构造器时发送（不发送自造 JSON 假协议帧）
        if (this.handshakeBuilder) {
          try {
            const frame = this.handshakeBuilder(creds!);
            if (frame) ws.send(frame);
          } catch {
            // 忽略发送异常，交由 close/error 处理
          }
        }
      });

      bindListener('message', (ev: any) => {
        if (this.stopped) return;
        const raw =
          typeof ev?.data === 'string'
            ? ev.data
            : Buffer.isBuffer(ev?.data)
              ? ev.data.toString('utf8')
              : ev?.data !== undefined
                ? String(ev.data)
                : '';
        const parsed = parseImFrameForSignPush(raw, this.accountKey, Date.now());
        if (parsed) {
          this.dispatchPushEvent(parsed);
        }
      });

      bindListener('error', () => {
        if (this.stopped) return;
        this.scheduleReconnect('IM WebSocket 通道异常，自动退避重连（课表调度兜底中）');
      });

      bindListener('close', () => {
        if (this.stopped) return;
        this.ws = null;
        this.scheduleReconnect('IM WebSocket 已断开，自动退避重连（课表调度兜底中）');
      });

      return true;
    } catch (err: any) {
      this.scheduleReconnect(`创建 WebSocket 连接失败: ${err?.message || err}`);
      return false;
    }
  }
}
