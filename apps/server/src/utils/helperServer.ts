import { ChildProcess, spawn } from 'child_process';
import { randomBytes } from 'crypto';
import fs from 'fs';
import http, { IncomingMessage, ServerResponse } from 'http';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { parseChaoxingQRCode, ParsedChaoxingQRCode } from '../functions/qrcode';
import { sanitizeCpolarLogLine } from './redact';
import { resolveRuntimeReadPath } from './storagePath';

export type HelperTaskKind = 'qr' | 'photo' | 'password' | 'gesture';
export type HelperTunnelMode = 'always' | 'on-demand';

export interface HelperSignResult {
  ok: boolean;
  message: string;
}

export interface CreateHelperTaskInput {
  kind: HelperTaskKind;
  activeId: string;
  title: string;
  signType: string;
  codeLength?: number;
  ttlMs?: number;
  isDemo?: boolean;
  onSignQR?: (enc: string, parsed?: ParsedChaoxingQRCode) => Promise<HelperSignResult>;
  onSignPhoto?: (buffer: Buffer) => Promise<HelperSignResult>;
  onSignPassword?: (signCode: string) => Promise<HelperSignResult>;
  onSignGesture?: (gestureCode: string) => Promise<HelperSignResult>;
  onExpireOrExhaust?: (reason: 'expired' | 'exhausted', taskMeta: { activeId: string; title: string; signType: string }) => void;
}

interface HelperTask extends CreateHelperTaskInput {
  token: string;
  createdAt: number;
  expiresAt: number;
  used: boolean;
  submitting: boolean;
  attempts: number;
  maxAttempts: number;
  resultMessage: string | null;
  terminalNotified: boolean;
}

interface HelperFileConfig {
  port?: number;
  host?: string;
  publicUrl?: string;
  tunnelMode?: HelperTunnelMode;
}

const DEFAULT_HELPER_PORT = 5055;
const DEFAULT_HELPER_HOST = '127.0.0.1';
const DEFAULT_TTL_MS = 15 * 60 * 1000;
const MAX_QR_BODY_BYTES = 64 * 1024;
const MAX_PHOTO_BODY_BYTES = 5 * 1024 * 1024;
const MAX_PREAUTH_BODY_BYTES = 64 * 1024;
const BODY_READ_TIMEOUT_MS = 15000;
const CPOLAR_LOG_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CPOLAR_MAX_RECONNECTS = 5;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_GENERAL = 120;
const RATE_LIMIT_MAX_SUBMIT = 25;

function getBuildBaseDir(): string {
  const parentDir = path.basename(path.dirname(__dirname));
  if (parentDir === 'build') {
    return path.dirname(__dirname);
  }
  return path.resolve(__dirname, '../../build');
}

export function isValidImageMagicBytes(buf: Buffer): boolean {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return true;
  }
  // WebP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return true;
  }
  return false;
}

function getQrDecoderAssetPath(): string {
  const candidates = [
    path.join(path.dirname(__dirname), 'assets', 'qr-decoder.min.js'),
    path.join(getBuildBaseDir(), 'assets', 'qr-decoder.min.js'),
    path.resolve(__dirname, '../assets/qr-decoder.min.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

export function validateGestureCode(raw: unknown): {
  valid: boolean;
  normalized: string;
  message?: string;
} {
  const normalized = String(raw ?? '').replace(/\s+/g, '');
  if (!normalized) {
    return { valid: false, normalized: '', message: '手势图案不能为空，请至少连接 2 个点' };
  }
  if (!/^[1-9]+$/.test(normalized)) {
    return { valid: false, normalized, message: '手势码只能包含 1-9 的数字' };
  }
  if (normalized.length < 2 || normalized.length > 9) {
    return { valid: false, normalized, message: '手势码长度须为 2 至 9 位' };
  }
  if (new Set(normalized).size !== normalized.length) {
    return { valid: false, normalized, message: '手势码不能包含重复数字，请重新绘制' };
  }
  return { valid: true, normalized };
}

export { parseChaoxingQRCode, ParsedChaoxingQRCode };

function readHelperFileConfig(): HelperFileConfig {
  try {
    const cfgPath = resolveRuntimeReadPath('helper.json');
    if (!fs.existsSync(cfgPath)) return {};
    const raw = fs.readFileSync(cfgPath, 'utf8').trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function extractCpolarHttpsUrl(text: string): string | null {
  const normalized = String(text || '').replace(/\\\//g, '/').replace(/\\"/g, '"');
  // 优先匹配 cpolar NewTunnel JSON 中的 "Url":"https://..."
  const jsonUrlMatches = Array.from(normalized.matchAll(/"Url"\s*:\s*"(https:\/\/[^"\s]+)"/gi)).map((m) => m[1]);
  const validJsonUrls = jsonUrlMatches.filter((u) => !/^https:\/\/www\.cpolar\.com\b/i.test(u));
  if (validJsonUrls.length > 0) {
    return validJsonUrls[validJsonUrls.length - 1].replace(/\/+$/, '');
  }

  const matches = normalized.match(
    /https:\/\/(?!www\.cpolar\.com\b)[a-zA-Z0-9.-]+\.(?:cpolar\.[a-zA-Z]{2,10}|trycloudflare\.com|ngrok-free\.app|pinggy\.link)/g
  );
  if (!matches || matches.length === 0) return null;
  return matches[matches.length - 1].replace(/\/+$/, '');
}

export function readCpolarPublicUrl(): string | null {
  try {
    const logPath = resolveRuntimeReadPath('cpolar.log');
    if (!fs.existsSync(logPath)) return null;
    const stat = fs.statSync(logPath);
    if (Date.now() - stat.mtimeMs > CPOLAR_LOG_MAX_AGE_MS) return null;
    const content = fs.readFileSync(logPath, 'utf8');
    return extractCpolarHttpsUrl(content);
  } catch {
    return null;
  }
}

function getLocalLanIp(): string {
  const interfaces = os.networkInterfaces();
  const candidates: string[] = [];
  for (const list of Object.values(interfaces)) {
    if (!list) continue;
    for (const item of list) {
      if (item.family === 'IPv4' && !item.internal) {
        candidates.push(item.address);
      }
    }
  }
  const preferred =
    candidates.find((ip) => ip.startsWith('192.168.')) ||
    candidates.find((ip) => ip.startsWith('10.')) ||
    candidates.find((ip) => /^172\.(1[6-9]|2\d|3[01])\./.test(ip));
  return preferred || candidates[0] || '127.0.0.1';
}

export function resolveHelperBaseUrl(
  port: number,
  livePublicUrl?: string | null,
  skipCpolarLog = false
): { baseUrl: string; isPublic: boolean; source: string } {
  // eslint-disable-next-line turbo/no-undeclared-env-vars
  const envUrl = String(process.env.HELPER_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (envUrl.startsWith('http://') || envUrl.startsWith('https://')) {
    return { baseUrl: envUrl, isPublic: true, source: 'env' };
  }

  if (livePublicUrl && (livePublicUrl.startsWith('http://') || livePublicUrl.startsWith('https://'))) {
    return { baseUrl: livePublicUrl.replace(/\/+$/, ''), isPublic: true, source: 'cpolar' };
  }

  if (!skipCpolarLog) {
    const cpolarUrl = readCpolarPublicUrl();
    if (cpolarUrl) {
      return { baseUrl: cpolarUrl, isPublic: true, source: 'cpolar.log' };
    }
  }

  const fileConfig = readHelperFileConfig();
  const cfgUrl = String(fileConfig.publicUrl || '').trim().replace(/\/+$/, '');
  if (cfgUrl.startsWith('http://') || cfgUrl.startsWith('https://')) {
    return { baseUrl: cfgUrl, isPublic: true, source: 'helper.json' };
  }

  return {
    baseUrl: `http://${getLocalLanIp()}:${port}`,
    isPublic: false,
    source: 'lan',
  };
}

function escapeHtml(input: string): string {
  return String(input || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildCommonSecurityHeaders(cspNonce?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
  };
  if (cspNonce) {
    headers['Content-Security-Policy'] =
      `default-src 'self'; script-src 'self' 'nonce-${cspNonce}'; style-src 'self' 'nonce-${cspNonce}'; img-src 'self' data: blob:; connect-src 'self'; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`;
  } else {
    headers['Content-Security-Policy'] = 'default-src \'none\'; frame-ancestors \'none\'';
  }
  return headers;
}

function sendJson(res: ServerResponse, statusCode: number, data: Record<string, any>) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    ...buildCommonSecurityHeaders(),
  });
  res.end(body);
}

function sendHtml(res: ServerResponse, statusCode: number, html: string, cspNonce?: string) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    ...buildCommonSecurityHeaders(cspNonce),
  });
  res.end(html);
}

class BodyTooLargeError extends Error {
  public readonly statusCode = 413;
  constructor(message = '请求数据过大') {
    super(message);
  }
}

class BadJsonBodyError extends Error {
  public readonly statusCode = 400;
  constructor(message = '请求体格式错误') {
    super(message);
  }
}

function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    const timer = setTimeout(() => {
      req.destroy();
      finishReject(new BadJsonBodyError('请求体读取超时'));
    }, BODY_READ_TIMEOUT_MS);

    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        finishReject(new BodyTooLargeError('请求数据过大'));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new BadJsonBodyError('请求体格式错误'));
      }
    });

    req.on('aborted', () => finishReject(new BadJsonBodyError('请求连接已中断')));
    req.on('error', (err) => finishReject(err));
  });
}

const HELPER_FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect x="6" y="6" width="108" height="108" rx="26" fill="#141418" stroke="rgba(255,255,255,0.16)" stroke-width="2"/><g fill="none" stroke="#F5F5F7" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"><path d="M30 44V33q0-3 3-3h11"/><path d="M76 30h11q3 0 3 3v11"/><path d="M90 76v11q0 3-3 3H76"/><path d="M44 90H33q-3 0-3-3V76"/></g><path d="M46 61.5 55.5 71 75.5 49.5" fill="none" stroke="#FF5500" stroke-width="7.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="96" cy="24" r="4" fill="#FF5500"/></svg>';
const HELPER_FAVICON_TAG = `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(HELPER_FAVICON_SVG)}" />`;

function renderInvalidPageHtml(message: string, nonce: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  ${HELPER_FAVICON_TAG}
  <title>代签助手</title>
  <style nonce="${nonce}">
    :root {
      --bg: #ffffff;
      --surface: #f5f5f7;
      --border: rgba(17, 17, 17, 0.08);
      --ink: #111111;
      --muted: rgba(17, 17, 17, 0.56);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #08080a;
        --surface: #121215;
        --border: rgba(245, 245, 247, 0.12);
        --ink: #f5f5f7;
        --muted: rgba(245, 245, 247, 0.58);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px;
      background: var(--bg);
      color: var(--ink);
      font-family: "HarmonyOS Sans SC", "PingFang SC", "Noto Sans SC", -apple-system, BlinkMacSystemFont, sans-serif;
    }
    main {
      width: 100%;
      max-width: 400px;
      padding: 28px 24px;
      border-radius: 20px;
      background: var(--surface);
      border: 1px solid var(--border);
      text-align: center;
    }
    h1 { margin: 0 0 10px; font-size: 20px; font-weight: 600; }
    p { margin: 0; font-size: 14px; line-height: 1.6; color: var(--muted); }
  </style>
</head>
<body>
  <main>
    <h1>链接已失效</h1>
    <p>${escapeHtml(message)}</p>
  </main>
</body>
</html>`;
}

function renderHelperPageHtml(task: HelperTask, nonce: string): string {
  const safeToken = JSON.stringify(task.token);
  const safeKind = JSON.stringify(task.kind);
  const safeCodeLength = Number.isFinite(Number(task.codeLength)) && Number(task.codeLength) > 0
    ? Number(task.codeLength)
    : 0;
  const safeTitle = escapeHtml(task.title || '课堂签到');
  const defaultTypeLabel =
    task.kind === 'photo' ? '拍照签到' : task.kind === 'password' ? '签到码签到' : '二维码签到';
  const safeSignType = escapeHtml(task.signType || defaultTypeLabel);
  const isQr = task.kind === 'qr';
  const isPassword = task.kind === 'password';
  const codeHintText = safeCodeLength > 0
    ? `请输入老师公布的 ${safeCodeLength} 位签到码`
    : '请输入老师公布的签到码';
  const workAreaHtml = isQr
    ? `<div class="segmented" role="tablist" aria-label="扫码方式">
        <button class="seg-btn" type="button" role="tab" aria-selected="true" data-tab="camera">摄像头扫码</button>
        <button class="seg-btn" type="button" role="tab" aria-selected="false" data-tab="image">拍图/选图</button>
        <button class="seg-btn" type="button" role="tab" aria-selected="false" data-tab="paste">粘贴链接</button>
      </div>

      <section class="panel">
        <div class="tab-pane active" id="pane-camera">
          <div class="camera-box">
            <video id="video" playsinline muted autoplay></video>
            <div class="scan-frame" id="scanFrame"></div>
            <div class="camera-placeholder" id="cameraPlaceholder">点击下方按钮打开后置摄像头，对准教室大屏二维码即可自动提交</div>
          </div>
          <button class="btn" id="cameraBtn" type="button">打开摄像头扫码</button>
          <p class="hint">若遇到 5 秒刷新的动态码失败，不用关页面，继续对准下一帧二维码会自动重试。</p>
        </div>

        <div class="tab-pane" id="pane-image">
          <label class="upload-label" for="qrFileInput">
            <strong>拍照或从相册选二维码图片</strong>
            <span>选择后会自动识别并提交签到</span>
          </label>
          <input id="qrFileInput" type="file" accept="image/*" capture="environment" />
          <img id="qrPreview" class="preview-img" alt="二维码预览" />
        </div>

        <div class="tab-pane" id="pane-paste">
          <textarea id="qrTextInput" placeholder="把微信或相机扫出来的签到链接文字，或 enc 参数粘贴到这里"></textarea>
          <button class="btn" id="pasteSubmitBtn" type="button">提交签到</button>
        </div>
      </section>`
    : isPassword
      ? `<section class="panel">
          <label class="code-label" for="signCodeInput">${escapeHtml(codeHintText)}</label>
          <input
            id="signCodeInput"
            class="code-input"
            type="text"
            inputmode="text"
            autocomplete="one-time-code"
            placeholder="${safeCodeLength > 0 ? `共 ${safeCodeLength} 位` : '输入签到码'}"
            ${safeCodeLength > 0 ? `maxlength="${Math.max(safeCodeLength + 2, 12)}"` : 'maxlength="32"'}
          />
          <button class="btn" id="passwordSubmitBtn" type="button">验证并提交签到</button>
          <p class="hint">提交前会先核对签到码是否正确；签到成功后本链接会自动失效。</p>
        </section>`
      : `<section class="panel">
          <label class="upload-label" for="photoFileInput">
            <strong>拍摄教室照片或从相册选择</strong>
            <span>仅用于本次拍照签到，上传后立即失效</span>
          </label>
          <input id="photoFileInput" type="file" accept="image/*" capture="environment" />
          <img id="photoPreview" class="preview-img" alt="拍照预览" />
          <button class="btn" id="photoSubmitBtn" type="button" disabled>上传并完成拍照签到</button>
        </section>`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  ${HELPER_FAVICON_TAG}
  <title>代签助手 · ${safeSignType}</title>
  <style nonce="${nonce}">
    :root {
      --bg: #ffffff;
      --surface: #f5f5f7;
      --surface-strong: #ebebf0;
      --border: rgba(17, 17, 17, 0.08);
      --ink: #111111;
      --muted: rgba(17, 17, 17, 0.56);
      --accent: #0071e3;
      --accent-hover: #0066cc;
      --ok: #1d8f4e;
      --err: #d93025;
      --nav-bg: rgba(255, 255, 255, 0.82);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #08080a;
        --surface: #121215;
        --surface-strong: #1c1c21;
        --border: rgba(245, 245, 247, 0.12);
        --ink: #f5f5f7;
        --muted: rgba(245, 245, 247, 0.58);
        --accent: #2997ff;
        --accent-hover: #1482eb;
        --ok: #30d158;
        --err: #ff453a;
        --nav-bg: rgba(8, 8, 10, 0.8);
      }
    }
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; background: var(--bg); color: var(--ink); }
    body {
      min-height: 100vh;
      font-family: "HarmonyOS Sans SC", "PingFang SC", "Noto Sans SC", -apple-system, BlinkMacSystemFont, sans-serif;
      -webkit-font-smoothing: antialiased;
      padding-bottom: calc(28px + env(safe-area-inset-bottom));
    }
    header {
      position: sticky;
      top: 0;
      z-index: 10;
      padding: calc(12px + env(safe-area-inset-top)) 22px 12px;
      background: var(--nav-bg);
      backdrop-filter: blur(18px);
      -webkit-backdrop-filter: blur(18px);
      border-bottom: 1px solid var(--border);
    }
    .nav-inner {
      max-width: 460px;
      margin: 0 auto;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .brand {
      font-size: 16px;
      font-weight: 600;
      letter-spacing: -0.01em;
      white-space: nowrap;
    }
    .timer {
      font-size: 13px;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    main {
      max-width: 460px;
      margin: 0 auto;
      padding: 24px 22px 0;
    }
    h1 {
      margin: 0 0 8px;
      font-size: 24px;
      line-height: 1.25;
      font-weight: 600;
      letter-spacing: -0.02em;
    }
    .subtitle {
      margin: 0 0 20px;
      font-size: 14px;
      line-height: 1.55;
      color: var(--muted);
    }
    .notice {
      display: none;
      margin-bottom: 16px;
      padding: 12px 14px;
      border-radius: 14px;
      background: var(--surface);
      border: 1px solid var(--border);
      font-size: 13px;
      line-height: 1.55;
      color: var(--ink);
    }
    .notice.show { display: block; }
    .segmented {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 4px;
      padding: 4px;
      border-radius: 14px;
      background: var(--surface);
      border: 1px solid var(--border);
      margin-bottom: 18px;
    }
    .seg-btn {
      border: 0;
      background: transparent;
      color: var(--muted);
      font: inherit;
      font-size: 14px;
      font-weight: 500;
      padding: 9px 6px;
      border-radius: 10px;
      cursor: pointer;
      transition: background-color 180ms cubic-bezier(0.22, 1, 0.36, 1), color 180ms cubic-bezier(0.22, 1, 0.36, 1), transform 140ms ease-out;
    }
    .seg-btn:active { transform: scale(0.98); }
    .seg-btn:focus-visible, .btn:focus-visible, textarea:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    .seg-btn[aria-selected="true"] {
      background: var(--bg);
      color: var(--ink);
      font-weight: 600;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
    }
    .panel {
      padding: 20px;
      border-radius: 20px;
      background: var(--surface);
      border: 1px solid var(--border);
    }
    .tab-pane { display: none; }
    .tab-pane.active { display: block; }
    .camera-box {
      position: relative;
      width: 100%;
      aspect-ratio: 4 / 3;
      border-radius: 14px;
      overflow: hidden;
      background: #000000;
      margin-bottom: 16px;
      display: grid;
      place-items: center;
    }
    .camera-box video {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: none;
    }
    .camera-box video.on { display: block; }
    .camera-placeholder {
      padding: 0 20px;
      text-align: center;
      font-size: 14px;
      line-height: 1.55;
      color: rgba(255, 255, 255, 0.78);
    }
    .scan-frame {
      position: absolute;
      width: 62%;
      max-width: 220px;
      aspect-ratio: 1 / 1;
      border: 2px solid rgba(255, 255, 255, 0.72);
      border-radius: 16px;
      pointer-events: none;
      display: none;
    }
    .scan-frame.on { display: block; }
    .btn {
      width: 100%;
      border: 0;
      border-radius: 14px;
      padding: 13px 16px;
      font: inherit;
      font-size: 15px;
      font-weight: 600;
      color: #ffffff;
      background: var(--accent);
      cursor: pointer;
      transition: background-color 160ms ease-out, transform 140ms ease-out, opacity 160ms ease-out;
    }
    .btn:hover:not(:disabled) { background: var(--accent-hover); }
    .btn:active:not(:disabled) { transform: scale(0.985); }
    .btn:disabled { opacity: 0.48; cursor: not-allowed; }
    .btn-stop {
      background: var(--surface-strong);
      color: var(--ink);
    }
    .btn-stop:hover:not(:disabled) { background: var(--border); }
    .upload-label {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 8px;
      min-height: 150px;
      padding: 20px;
      border-radius: 14px;
      border: 1.5px dashed var(--border);
      background: var(--bg);
      text-align: center;
      cursor: pointer;
      margin-bottom: 14px;
      transition: border-color 180ms ease-out, background-color 180ms ease-out;
    }
    .upload-label:hover { border-color: var(--accent); }
    .upload-label strong { font-size: 15px; font-weight: 600; }
    .upload-label span { font-size: 13px; color: var(--muted); }
    input[type="file"] { display: none; }
    .preview-img {
      display: none;
      width: 100%;
      max-height: 260px;
      object-fit: contain;
      border-radius: 12px;
      background: #000000;
      margin-bottom: 14px;
    }
    .preview-img.show { display: block; }
    textarea {
      width: 100%;
      min-height: 108px;
      padding: 12px 14px;
      border-radius: 14px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--ink);
      font: inherit;
      font-size: 14px;
      line-height: 1.5;
      resize: vertical;
      margin-bottom: 14px;
    }
    .code-label {
      display: block;
      margin-bottom: 12px;
      font-size: 15px;
      font-weight: 600;
      color: var(--ink);
    }
    .code-input {
      width: 100%;
      padding: 14px 16px;
      border-radius: 14px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--ink);
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 24px;
      font-weight: 600;
      letter-spacing: 0.24em;
      text-align: center;
      margin-bottom: 14px;
    }
    .code-input:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    .status {
      margin-top: 16px;
      padding: 13px 15px;
      border-radius: 14px;
      font-size: 14px;
      line-height: 1.55;
      background: var(--surface);
      border: 1px solid var(--border);
      display: none;
    }
    .status.show { display: block; }
    .status.ok { color: var(--ok); border-color: rgba(29, 143, 78, 0.35); }
    .status.err { color: var(--err); border-color: rgba(217, 48, 37, 0.35); }
    .done-view {
      display: none;
      padding: 28px 20px;
      border-radius: 20px;
      background: var(--surface);
      border: 1px solid var(--border);
      text-align: center;
    }
    .done-view.show { display: block; }
    .done-icon {
      width: 52px;
      height: 52px;
      margin: 0 auto 14px;
      border-radius: 50%;
      display: grid;
      place-items: center;
      font-size: 26px;
      color: #ffffff;
      background: var(--ok);
    }
    .done-view h2 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
    .done-view p { margin: 0; font-size: 14px; line-height: 1.6; color: var(--muted); }
    .hint {
      margin-top: 14px;
      font-size: 13px;
      line-height: 1.55;
      color: var(--muted);
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { transition: none !important; }
    }
  </style>
</head>
<body>
  <header>
    <div class="nav-inner">
      <div class="brand">代签助手</div>
      <div class="timer" id="timer">加载中…</div>
    </div>
  </header>

  <main>
    <h1>帮同学完成${safeSignType}</h1>
    <p class="subtitle">活动：${safeTitle}${task.isDemo ? '（联调演练，不会提交真实超星签到）' : '，本链接仅用于本次签到，成功后自动失效。'}</p>

    <div class="notice" id="wechatNotice">
      当前在微信内打开。若无法启动摄像头，请点右上角 <strong>···</strong> 选择「在浏览器打开」，或直接切到「选图」拍一张大屏照片。
    </div>

    <div id="workArea">
      ${workAreaHtml}
    </div>

    <div class="status" id="statusBox" role="status" aria-live="polite"></div>

    <section class="done-view" id="doneView">
      <div class="done-icon">✓</div>
      <h2>已完成签到</h2>
      <p id="doneMsg">本次代签链接已自动失效，可以关闭页面了，谢谢帮忙！</p>
    </section>
  </main>

  <canvas id="workCanvas" hidden></canvas>
  <script src="/assets/qr-decoder.min.js?v=2"></script>
  <script nonce="${nonce}">
    (function () {
      const TOKEN = ${safeToken};
      const KIND = ${safeKind};
      if (window.history && window.history.replaceState) {
        try { window.history.replaceState({}, document.title, '/help'); } catch (e) {}
      }
      let expiresAt = ${task.expiresAt};
      let stream = null;
      let scanTimer = null;
      let submitting = false;
      let scanTick = 0;
      let lastFailedQr = '';
      let lastFailedAt = 0;
      let selectedPhotoDataUrl = '';

      const timerEl = document.getElementById('timer');
      const statusBox = document.getElementById('statusBox');
      const workArea = document.getElementById('workArea');
      const doneView = document.getElementById('doneView');
      const doneMsg = document.getElementById('doneMsg');
      const workCanvas = document.getElementById('workCanvas');
      const ctx = workCanvas.getContext('2d', { willReadFrequently: true });

      if (/MicroMessenger/i.test(navigator.userAgent) && KIND !== 'password') {
        document.getElementById('wechatNotice').classList.add('show');
      }

      function setStatus(text, type) {
        statusBox.textContent = text;
        statusBox.className = 'status show' + (type ? ' ' + type : '');
      }

      function markDone(message) {
        stopCamera();
        workArea.style.display = 'none';
        statusBox.className = 'status';
        doneMsg.textContent = message || '本次代签链接已自动失效，可以关闭页面了，谢谢帮忙！';
        doneView.classList.add('show');
      }

      function updateTimer() {
        const left = Math.max(0, expiresAt - Date.now());
        if (left <= 0) {
          timerEl.textContent = '已过期';
          stopCamera();
          setStatus('此代签链接已过期，请通知同学重新获取。', 'err');
          return;
        }
        const totalSec = Math.floor(left / 1000);
        const min = String(Math.floor(totalSec / 60)).padStart(2, '0');
        const sec = String(totalSec % 60).padStart(2, '0');
        timerEl.textContent = '剩余 ' + min + ':' + sec;
      }

      async function syncTaskStatus() {
        try {
          const res = await fetch('/api/task', {
            cache: 'no-store',
            headers: { 'X-Helper-Token': TOKEN },
          });
          const data = await res.json();
          if (!data.ok) {
            setStatus(data.message || '链接无效或已过期', 'err');
            workArea.style.display = 'none';
            return;
          }
          expiresAt = data.expiresAt;
          updateTimer();
          if (data.used) {
            markDone(data.resultMessage || '已完成签到，无需重复操作。');
          }
        } catch {
          updateTimer();
        }
      }

      updateTimer();
      setInterval(updateTimer, 1000);
      syncTaskStatus();

      function stopCamera() {
        if (scanTimer) {
          clearInterval(scanTimer);
          scanTimer = null;
        }
        if (stream) {
          stream.getTracks().forEach((t) => t.stop());
          stream = null;
        }
        const video = document.getElementById('video');
        const frame = document.getElementById('scanFrame');
        const placeholder = document.getElementById('cameraPlaceholder');
        const cameraBtn = document.getElementById('cameraBtn');
        if (video) {
          video.srcObject = null;
          video.classList.remove('on');
        }
        if (frame) frame.classList.remove('on');
        if (placeholder) placeholder.style.display = '';
        if (cameraBtn) {
          cameraBtn.textContent = '打开摄像头扫码';
          cameraBtn.classList.remove('btn-stop');
        }
      }

      const qrDecoder = window.QRDecoder ? new window.QRDecoder({ inversionAttempts: 'dontInvert' }) : null;

      function decodeCanvasPixels(w, h, tryInvert) {
        if (!qrDecoder) return null;
        try {
          const imgData = ctx.getImageData(0, 0, w, h);
          const decoded = qrDecoder.decode(imgData.data, w, h);
          if (decoded && decoded.data) return decoded.data;
          if (tryInvert) {
            const inv = new Uint8ClampedArray(imgData.data.length);
            for (let i = 0; i < imgData.data.length; i += 4) {
              inv[i] = 255 - imgData.data[i];
              inv[i + 1] = 255 - imgData.data[i + 1];
              inv[i + 2] = 255 - imgData.data[i + 2];
              inv[i + 3] = 255;
            }
            const invDecoded = qrDecoder.decode(inv, w, h);
            if (invDecoded && invDecoded.data) return invDecoded.data;
          }
          return null;
        } catch {
          return null;
        }
      }

      async function decodeSource(source, srcW, srcH, mode) {
        if (!srcW || !srcH) return null;

        if ('BarcodeDetector' in window) {
          try {
            const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
            const list = await detector.detect(source);
            if (list && list.length > 0 && list[0].rawValue) {
              return list[0].rawValue;
            }
          } catch {
            // 回退到内置 JS 解码器
          }
        }

        const isPhoto = mode === 'photo';
        const maxEdge = isPhoto ? 1280 : 720;
        const scale = Math.min(1, maxEdge / Math.max(srcW, srcH));
        const dw = Math.max(1, Math.round(srcW * scale));
        const dh = Math.max(1, Math.round(srcH * scale));
        workCanvas.width = dw;
        workCanvas.height = dh;
        ctx.drawImage(source, 0, 0, dw, dh);
        const fullResult = decodeCanvasPixels(dw, dh, isPhoto || mode === 'invert');
        if (fullResult) return fullResult;

        if (isPhoto || mode === 'crop' || mode === 'tight') {
          const ratios = isPhoto ? [0.7, 0.5] : [mode === 'tight' ? 0.48 : 0.68];
          for (let r = 0; r < ratios.length; r++) {
            const cropSize = Math.round(Math.min(srcW, srcH) * ratios[r]);
            const sx = Math.round((srcW - cropSize) / 2);
            const sy = Math.round((srcH - cropSize) / 2);
            const outSize = Math.min(640, cropSize);
            workCanvas.width = outSize;
            workCanvas.height = outSize;
            ctx.drawImage(source, sx, sy, cropSize, cropSize, 0, 0, outSize, outSize);
            const cropResult = decodeCanvasPixels(outSize, outSize, isPhoto);
            if (cropResult) return cropResult;
          }
        }

        return null;
      }

      async function submitQrText(qrText) {
        if (submitting) return;
        const clean = String(qrText || '').trim();
        if (!clean) {
          setStatus('请先扫码或输入二维码内容。', 'err');
          return;
        }
        submitting = true;
        setStatus('已识别二维码，正在提交签到…', '');
        try {
          const res = await fetch('/api/submit', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Helper-Token': TOKEN },
            body: JSON.stringify({ qrText: clean }),
          });
          const data = await res.json();
          if (data.ok) {
            if (navigator.vibrate) navigator.vibrate(60);
            markDone(data.message || '签到成功！本链接已自动失效。');
          } else {
            lastFailedQr = clean;
            lastFailedAt = Date.now();
            setStatus((data.message || '签到未成功') + '（如为动态二维码，请继续对准刷新后的新码）', 'err');
          }
        } catch (err) {
          setStatus('网络请求失败：' + (err && err.message ? err.message : '请检查手机网络后重试'), 'err');
        } finally {
          submitting = false;
        }
      }

      if (KIND === 'qr') {
        const tabs = document.querySelectorAll('.seg-btn');
        tabs.forEach((btn) => {
          btn.addEventListener('click', () => {
            const target = btn.getAttribute('data-tab');
            tabs.forEach((b) => b.setAttribute('aria-selected', String(b === btn)));
            document.querySelectorAll('.tab-pane').forEach((p) => {
              p.classList.toggle('active', p.id === 'pane-' + target);
            });
            if (target !== 'camera') stopCamera();
          });
        });

        const cameraBtn = document.getElementById('cameraBtn');
        const video = document.getElementById('video');
        const scanFrame = document.getElementById('scanFrame');
        const cameraPlaceholder = document.getElementById('cameraPlaceholder');

        cameraBtn.addEventListener('click', async () => {
          if (stream) {
            stopCamera();
            return;
          }
          if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            setStatus('当前浏览器不支持网页调起摄像头（需 HTTPS 链接），请切到「拍图/选图」拍照识别。', 'err');
            return;
          }
          try {
            setStatus('正在请求摄像头权限…', '');
            stream = await navigator.mediaDevices.getUserMedia({
              video: {
                facingMode: { ideal: 'environment' },
                width: { ideal: 1280 },
                height: { ideal: 720 },
              },
              audio: false,
            });
            video.srcObject = stream;
            await video.play();
            video.classList.add('on');
            scanFrame.classList.add('on');
            cameraPlaceholder.style.display = 'none';
            cameraBtn.textContent = '停止扫描';
            cameraBtn.classList.add('btn-stop');
            setStatus('摄像头已开启，请对准教室大屏二维码…', '');

            scanTimer = setInterval(async () => {
              if (submitting || !stream || video.readyState < 2) return;
              scanTick += 1;
              const modes = ['crop', 'full', 'tight', 'invert'];
              const mode = modes[scanTick % modes.length];
              const decoded = await decodeSource(video, video.videoWidth, video.videoHeight, mode);
              if (!decoded) return;
              if (decoded === lastFailedQr && Date.now() - lastFailedAt < 1800) return;
              await submitQrText(decoded);
            }, 180);
          } catch (err) {
            stopCamera();
            setStatus('无法打开摄像头：' + (err && err.message ? err.message : '权限被拒绝') + '。请改用「拍图/选图」。', 'err');
          }
        });

        const qrFileInput = document.getElementById('qrFileInput');
        const qrPreview = document.getElementById('qrPreview');
        qrFileInput.addEventListener('change', () => {
          const file = qrFileInput.files && qrFileInput.files[0];
          if (!file) return;
          const url = URL.createObjectURL(file);
          qrPreview.src = url;
          qrPreview.classList.add('show');
          setStatus('正在识别图片中的二维码…', '');
          const img = new Image();
          img.onload = async () => {
            const decoded = await decodeSource(img, img.naturalWidth, img.naturalHeight, 'photo');
            URL.revokeObjectURL(url);
            if (!decoded) {
              setStatus('未在图片中识别出二维码，请拍近一点、画面清晰后再试。', 'err');
              return;
            }
            await submitQrText(decoded);
          };
          img.onerror = () => {
            URL.revokeObjectURL(url);
            setStatus('图片读取失败，请重新拍摄。', 'err');
          };
          img.src = url;
          qrFileInput.value = '';
        });

        document.getElementById('pasteSubmitBtn').addEventListener('click', () => {
          const val = document.getElementById('qrTextInput').value;
          submitQrText(val);
        });
      } else if (KIND === 'password') {
        const codeInput = document.getElementById('signCodeInput');
        const submitBtn = document.getElementById('passwordSubmitBtn');

        async function submitPasswordCode() {
          if (submitting) return;
          const code = String(codeInput.value || '').trim();
          if (!code) {
            setStatus('请先输入老师公布的签到码。', 'err');
            codeInput.focus();
            return;
          }
          submitting = true;
          submitBtn.disabled = true;
          setStatus('正在核对签到码并提交签到…', '');
          try {
            const res = await fetch('/api/submit', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Helper-Token': TOKEN },
              body: JSON.stringify({ signCode: code }),
            });
            const data = await res.json();
            if (data.ok) {
              if (navigator.vibrate) navigator.vibrate(60);
              markDone(data.message || '签到码签到成功！本链接已自动失效。');
            } else {
              setStatus(data.message || '签到码校验未通过，请核对后重试。', 'err');
              submitBtn.disabled = false;
              codeInput.focus();
            }
          } catch (err) {
            setStatus('提交失败：' + (err && err.message ? err.message : '请检查网络后重试'), 'err');
            submitBtn.disabled = false;
          } finally {
            submitting = false;
          }
        }

        submitBtn.addEventListener('click', submitPasswordCode);
        codeInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            submitPasswordCode();
          }
        });
        codeInput.focus();
      } else {
        const photoFileInput = document.getElementById('photoFileInput');
        const photoPreview = document.getElementById('photoPreview');
        const photoSubmitBtn = document.getElementById('photoSubmitBtn');

        photoFileInput.addEventListener('change', () => {
          const file = photoFileInput.files && photoFileInput.files[0];
          if (!file) return;
          const url = URL.createObjectURL(file);
          const img = new Image();
          img.onload = () => {
            const maxEdge = 1280;
            const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
            const dw = Math.max(1, Math.round(img.naturalWidth * scale));
            const dh = Math.max(1, Math.round(img.naturalHeight * scale));
            workCanvas.width = dw;
            workCanvas.height = dh;
            ctx.drawImage(img, 0, 0, dw, dh);
            selectedPhotoDataUrl = workCanvas.toDataURL('image/jpeg', 0.82);
            photoPreview.src = selectedPhotoDataUrl;
            photoPreview.classList.add('show');
            photoSubmitBtn.disabled = false;
            setStatus('照片已就绪，点击下方按钮提交。', '');
            URL.revokeObjectURL(url);
          };
          img.onerror = () => {
            URL.revokeObjectURL(url);
            setStatus('照片读取失败，请重试。', 'err');
          };
          img.src = url;
        });

        photoSubmitBtn.addEventListener('click', async () => {
          if (submitting || !selectedPhotoDataUrl) return;
          submitting = true;
          photoSubmitBtn.disabled = true;
          setStatus('正在上传照片并完成签到…', '');
          try {
            const res = await fetch('/api/submit', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Helper-Token': TOKEN },
              body: JSON.stringify({ imageBase64: selectedPhotoDataUrl }),
            });
            const data = await res.json();
            if (data.ok) {
              markDone(data.message || '拍照签到成功！');
            } else {
              setStatus(data.message || '拍照签到失败，请重试。', 'err');
              photoSubmitBtn.disabled = false;
            }
          } catch (err) {
            setStatus('上传失败：' + (err && err.message ? err.message : '网络异常'), 'err');
            photoSubmitBtn.disabled = false;
          } finally {
            submitting = false;
          }
        });
      }
    })();
  </script>
</body>
</html>`;
}

function renderGesturePageHtml(task: HelperTask, cspNonce: string): string {
  const safeTitle = escapeHtml(task.title || '课堂签到');
  const safeSignType = escapeHtml(task.signType || '手势签到');
  const isUsed = Boolean(task.used);
  const isExpired = !isUsed && Date.now() > task.expiresAt;
  const isExhausted = !isUsed && !isExpired && task.attempts >= task.maxAttempts;
  const isTerminal = isUsed || isExpired || isExhausted;
  const safeToken = isTerminal ? '""' : JSON.stringify(task.token);

  const terminalTitle = isUsed ? '已完成手势代签' : '链接已不可用';
  const terminalDesc = isUsed
    ? '本次代签链接已自动失效，可以关闭页面了。'
    : isExpired
      ? '本次手势代签链接已超过有效时间，请联系同学重新获取。'
      : '尝试次数已达上限，本次手势代签链接已停用。';

  const nodesHtml = [1, 2, 3, 4, 5, 6, 7, 8, 9]
    .map(
      (n) =>
        `<button type="button" class="g-node" data-node="${n}" aria-label="手势点 ${n}" aria-pressed="false"><span class="g-dot">${n}</span></button>`
    )
    .join('');

  const terminalIconSvg = isUsed
    ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 13l4 4L19 7"/></svg>'
    : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><path d="M12 16.5h.01"/></svg>';

  const bodyHtml = isTerminal
    ? `<section class="terminal-card${isUsed ? ' is-done' : ' is-err'}">
        <div class="terminal-icon" aria-hidden="true">
          ${terminalIconSvg}
        </div>
        <h1>${terminalTitle}</h1>
        <p>${terminalDesc}</p>
      </section>`
    : `<header>
        <div class="nav-inner">
          <div class="brand">代签助手</div>
          <div class="timer" id="timer">加载中…</div>
        </div>
      </header>
      <main>
        <h1>${safeSignType}</h1>
        <p class="subtitle">活动：${safeTitle}${task.isDemo ? '（联调演练，不会提交真实签到）' : '，绘制后提交即可完成签到。'}</p>

        <section class="panel" id="workArea">
          <div class="pad-wrap">
            <div class="gesture-pad" id="gesturePad" role="group" aria-label="九宫格手势绘制区">
              <svg class="gesture-svg" id="gestureSvg" viewBox="0 0 300 300" aria-hidden="true">
                <polyline class="gesture-line" id="gesturePath" points="" />
                <line class="rubber-line" id="gestureRubber" x1="0" y1="0" x2="0" y2="0" />
              </svg>
              <div class="gesture-grid" id="gestureGrid">
                ${nodesHtml}
              </div>
            </div>
          </div>

          <div class="meta-row">
            <span class="meta-label" id="gestureMeta">在九宫格上滑动或逐个点选（2-9 个点）</span>
            <button type="button" class="text-btn" id="resetGestureBtn">重绘</button>
          </div>

          <div class="input-group">
            <label class="sr-only" for="gestureInput">手势数字序列</label>
            <input
              id="gestureInput"
              class="seq-input"
              type="text"
              inputmode="numeric"
              autocomplete="off"
              spellcheck="false"
              maxlength="9"
              placeholder="输入 1-9 手势序列，如 1235789"
            />
          </div>

          <div class="actions">
            <button type="button" class="btn" id="submitGestureBtn" disabled>提交手势签到</button>
          </div>
        </section>

        <div class="status" id="statusBox" role="status" aria-live="polite"></div>

        <section class="done-view" id="doneView">
          <div class="terminal-icon done-badge" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 13l4 4L19 7"/></svg>
          </div>
          <h2>已完成手势代签</h2>
          <p id="doneMsg">本次代签链接已自动失效，可以关闭页面了。</p>
        </section>
      </main>`;

  const scriptHtml = isTerminal
    ? `<script nonce="${cspNonce}">
    (function () {
      if (window.history && window.history.replaceState) {
        try { window.history.replaceState({}, document.title, window.location.pathname); } catch (e) {}
      }
    })();
  </script>`
    : `<script nonce="${cspNonce}">
    (function () {
      const TOKEN = ${safeToken};
      if (window.history && window.history.replaceState) {
        try { window.history.replaceState({}, document.title, window.location.pathname); } catch (e) {}
      }

      let expiresAt = ${task.expiresAt};
      let points = [];
      let isDrawing = false;
      let activePointerId = null;
      let completedBySwipe = false;
      let strokeAddedCount = 0;
      let submitting = false;
      let locked = false;

      const pad = document.getElementById('gesturePad');
      const pathEl = document.getElementById('gesturePath');
      const rubberEl = document.getElementById('gestureRubber');
      const nodeEls = Array.from(document.querySelectorAll('.g-node'));
      const inputEl = document.getElementById('gestureInput');
      const metaEl = document.getElementById('gestureMeta');
      const resetBtn = document.getElementById('resetGestureBtn');
      const submitBtn = document.getElementById('submitGestureBtn');
      const timerEl = document.getElementById('timer');
      const statusBox = document.getElementById('statusBox');
      const workArea = document.getElementById('workArea');
      const doneView = document.getElementById('doneView');
      const doneMsg = document.getElementById('doneMsg');

      const CENTERS = {
        1: { x: 50, y: 50 },
        2: { x: 150, y: 50 },
        3: { x: 250, y: 50 },
        4: { x: 50, y: 150 },
        5: { x: 150, y: 150 },
        6: { x: 250, y: 150 },
        7: { x: 50, y: 250 },
        8: { x: 150, y: 250 },
        9: { x: 250, y: 250 },
      };
      const HIT_RADIUS = 38;

      function setStatus(text, type) {
        if (!text) {
          statusBox.textContent = '';
          statusBox.className = 'status';
          return;
        }
        statusBox.textContent = text;
        statusBox.className = 'status show' + (type ? ' ' + type : '');
      }

      function markDone(message) {
        locked = true;
        isDrawing = false;
        hideRubber();
        workArea.classList.add('is-hidden');
        statusBox.className = 'status';
        doneMsg.textContent = message || '本次代签链接已自动失效，可以关闭页面了。';
        doneView.classList.add('show');
      }

      function markUnavailable(message) {
        locked = true;
        isDrawing = false;
        hideRubber();
        workArea.classList.add('is-hidden');
        setStatus(message || '当前链接已不可用，请联系同学重新获取。', 'err');
      }

      function getMidpoint(a, b) {
        if (a === b) return 0;
        const r1 = Math.floor((a - 1) / 3);
        const c1 = (a - 1) % 3;
        const r2 = Math.floor((b - 1) / 3);
        const c2 = (b - 1) % 3;
        if ((r1 + r2) % 2 === 0 && (c1 + c2) % 2 === 0) {
          return ((r1 + r2) / 2) * 3 + ((c1 + c2) / 2) + 1;
        }
        return 0;
      }

      function addNode(n) {
        if (points.indexOf(n) !== -1) return false;
        if (points.length > 0) {
          const prev = points[points.length - 1];
          const mid = getMidpoint(prev, n);
          if (mid && points.indexOf(mid) === -1) {
            points.push(mid);
          }
        }
        points.push(n);
        if (navigator.vibrate) {
          try { navigator.vibrate(12); } catch (e) {}
        }
        return true;
      }

      function hideRubber() {
        rubberEl.classList.remove('on');
      }

      function updateRubber(svgX, svgY) {
        if (!isDrawing || points.length === 0) {
          hideRubber();
          return;
        }
        const last = CENTERS[points[points.length - 1]];
        rubberEl.setAttribute('x1', String(last.x));
        rubberEl.setAttribute('y1', String(last.y));
        rubberEl.setAttribute('x2', String(Math.max(0, Math.min(300, svgX))));
        rubberEl.setAttribute('y2', String(Math.max(0, Math.min(300, svgY))));
        rubberEl.classList.add('on');
      }

      function renderPad(syncInput) {
        const activeSet = new Set(points);
        nodeEls.forEach((el) => {
          const id = Number(el.getAttribute('data-node'));
          const active = activeSet.has(id);
          const isStart = points.length > 0 && points[0] === id;
          el.classList.toggle('active', active);
          el.classList.toggle('is-start', isStart);
          el.setAttribute('aria-pressed', active ? 'true' : 'false');
        });

        const coords = points.map((n) => CENTERS[n].x + ',' + CENTERS[n].y).join(' ');
        pathEl.setAttribute('points', coords);

        if (syncInput !== false) {
          inputEl.value = points.join('');
        }

        if (points.length === 0) {
          metaEl.textContent = '在九宫格上滑动或逐个点选（2-9 个点）';
        } else if (points.length === 1) {
          metaEl.textContent = '已选 1 个点，至少需要连接 2 个点';
        } else {
          metaEl.textContent = '已连接 ' + points.length + ' 个点：' + points.join(' - ');
        }

        submitBtn.disabled = submitting || locked || points.length < 2;
      }

      function getSvgPoint(evt) {
        const rect = pad.getBoundingClientRect();
        if (!rect.width || !rect.height) return { x: -999, y: -999 };
        return {
          x: ((evt.clientX - rect.left) / rect.width) * 300,
          y: ((evt.clientY - rect.top) / rect.height) * 300,
        };
      }

      function hitTest(svgPt) {
        for (let n = 1; n <= 9; n++) {
          const c = CENTERS[n];
          const dx = svgPt.x - c.x;
          const dy = svgPt.y - c.y;
          if (dx * dx + dy * dy <= HIT_RADIUS * HIT_RADIUS) {
            return n;
          }
        }
        return 0;
      }

      function clearPattern() {
        if (submitting || locked) return;
        points = [];
        completedBySwipe = false;
        isDrawing = false;
        hideRubber();
        setStatus('', '');
        renderPad(true);
      }

      pad.addEventListener('pointerdown', (e) => {
        if (submitting || locked) return;
        if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return;
        e.preventDefault();
        activePointerId = e.pointerId;
        if (pad.setPointerCapture) {
          try { pad.setPointerCapture(e.pointerId); } catch (err) {}
        }
        const pt = getSvgPoint(e);
        const hit = hitTest(pt);

        if (completedBySwipe && hit) {
          points = [];
          completedBySwipe = false;
        }

        isDrawing = true;
        strokeAddedCount = 0;
        setStatus('', '');

        if (hit && addNode(hit)) {
          strokeAddedCount += 1;
          renderPad(true);
        }
        if (points.length > 0) {
          updateRubber(pt.x, pt.y);
        }
      });

      pad.addEventListener('pointermove', (e) => {
        if (!isDrawing || e.pointerId !== activePointerId || submitting || locked) return;
        e.preventDefault();
        const pt = getSvgPoint(e);
        const hit = hitTest(pt);
        if (hit && addNode(hit)) {
          strokeAddedCount += 1;
          renderPad(true);
        }
        if (points.length > 0) {
          updateRubber(pt.x, pt.y);
        }
      });

      function finishPointer(e) {
        if (!isDrawing || (activePointerId !== null && e.pointerId !== activePointerId)) return;
        isDrawing = false;
        activePointerId = null;
        hideRubber();
        if (strokeAddedCount >= 2) {
          completedBySwipe = true;
        }
        renderPad(true);
      }

      pad.addEventListener('pointerup', finishPointer);
      pad.addEventListener('pointercancel', finishPointer);

      inputEl.addEventListener('input', () => {
        if (submitting || locked) return;
        const raw = String(inputEl.value || '').replace(/\\s+/g, '');
        const clean = [];
        const seen = new Set();
        let hadInvalid = false;
        for (let i = 0; i < raw.length; i++) {
          const ch = raw[i];
          if (ch >= '1' && ch <= '9') {
            if (!seen.has(ch)) {
              seen.add(ch);
              clean.push(Number(ch));
            } else {
              hadInvalid = true;
            }
          } else {
            hadInvalid = true;
          }
        }
        points = clean.slice(0, 9);
        completedBySwipe = false;
        const joined = points.join('');
        if (inputEl.value !== joined) {
          inputEl.value = joined;
        }
        setStatus(hadInvalid ? '已自动过滤非 1-9 或重复数字。' : '', hadInvalid ? 'err' : '');
        renderPad(false);
      });

      inputEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          submitGesture();
        }
      });

      resetBtn.addEventListener('click', clearPattern);

      async function submitGesture() {
        if (submitting || locked) return;
        const code = points.join('');
        if (code.length < 2 || code.length > 9) {
          setStatus('请至少连接 2 个点（最多 9 个点）后再提交。', 'err');
          return;
        }
        submitting = true;
        submitBtn.disabled = true;
        resetBtn.disabled = true;
        inputEl.disabled = true;
        setStatus('正在校验手势并提交签到…', '');
        try {
          const res = await fetch('/api/submit-gesture', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Helper-Token': TOKEN,
            },
            body: JSON.stringify({ gestureCode: code }),
          });
          const data = await res.json();
          if (data.ok || data.used) {
            if (navigator.vibrate) {
              try { navigator.vibrate(50); } catch (e) {}
            }
            markDone(data.message || '已完成手势代签，本链接已自动失效。');
            return;
          }
          if (res.status === 410 || res.status === 429) {
            markUnavailable(data.message || '链接已失效或超过尝试上限。');
            return;
          }
          setStatus(data.message || '手势校验未通过，请核对后重绘。', 'err');
        } catch (err) {
          setStatus('网络请求失败：' + (err && err.message ? err.message : '请检查网络后重试'), 'err');
        } finally {
          submitting = false;
          if (!locked) {
            resetBtn.disabled = false;
            inputEl.disabled = false;
            submitBtn.disabled = points.length < 2;
          }
        }
      }

      submitBtn.addEventListener('click', submitGesture);

      function updateTimer() {
        if (locked) return;
        const left = Math.max(0, expiresAt - Date.now());
        if (left <= 0) {
          timerEl.textContent = '已过期';
          markUnavailable('此手势代签链接已过期，请联系同学重新获取。');
          return;
        }
        const totalSec = Math.floor(left / 1000);
        const min = String(Math.floor(totalSec / 60)).padStart(2, '0');
        const sec = String(totalSec % 60).padStart(2, '0');
        timerEl.textContent = '剩余 ' + min + ':' + sec;
      }

      async function syncTaskStatus() {
        try {
          const res = await fetch('/api/task', {
            cache: 'no-store',
            headers: { 'X-Helper-Token': TOKEN },
          });
          const data = await res.json();
          if (!data.ok) {
            markUnavailable(data.message || '链接无效或已过期');
            return;
          }
          expiresAt = data.expiresAt;
          updateTimer();
          if (data.used) {
            markDone('已完成手势代签，本次链接已自动失效。');
          }
        } catch (e) {
          updateTimer();
        }
      }

      renderPad(true);
      updateTimer();
      setInterval(updateTimer, 1000);
      syncTaskStatus();
    })();
  </script>`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  ${HELPER_FAVICON_TAG}
  <title>代签助手 · ${safeSignType}</title>
  <style nonce="${cspNonce}">
    :root {
      --bg: #ffffff;
      --surface: #f5f5f7;
      --surface-elev: #ffffff;
      --border: rgba(29, 29, 31, 0.1);
      --ink: #1d1d1f;
      --muted: rgba(29, 29, 31, 0.56);
      --accent: #0071e3;
      --accent-hover: #0066cc;
      --accent-soft: rgba(0, 113, 227, 0.14);
      --accent-line: rgba(0, 113, 227, 0.85);
      --accent-rubber: rgba(0, 113, 227, 0.42);
      --ok: #1d8f4e;
      --err: #d93025;
      --nav-bg: rgba(255, 255, 255, 0.82);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #08080a;
        --surface: #141417;
        --surface-elev: #1c1c21;
        --border: rgba(245, 245, 247, 0.12);
        --ink: #f5f5f7;
        --muted: rgba(245, 245, 247, 0.58);
        --accent: #2997ff;
        --accent-hover: #1482eb;
        --accent-soft: rgba(41, 151, 255, 0.22);
        --accent-line: rgba(41, 151, 255, 0.9);
        --accent-rubber: rgba(41, 151, 255, 0.46);
        --ok: #30d158;
        --err: #ff453a;
        --nav-bg: rgba(8, 8, 10, 0.82);
      }
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--ink);
    }
    body {
      min-height: 100vh;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "HarmonyOS Sans SC", "Noto Sans SC", sans-serif;
      -webkit-font-smoothing: antialiased;
      padding-bottom: calc(32px + env(safe-area-inset-bottom));
    }
    body.is-terminal {
      display: grid;
      place-items: center;
      padding: 24px;
    }
    header {
      position: sticky;
      top: 0;
      z-index: 10;
      padding: calc(12px + env(safe-area-inset-top)) 22px 12px;
      background: var(--nav-bg);
      backdrop-filter: blur(20px);
      -webkit-backdrop-filter: blur(20px);
      border-bottom: 1px solid var(--border);
    }
    .nav-inner {
      max-width: 440px;
      margin: 0 auto;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .brand {
      font-size: 16px;
      font-weight: 600;
      letter-spacing: -0.01em;
    }
    .timer {
      font-size: 13px;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
    }
    main {
      max-width: 440px;
      margin: 0 auto;
      padding: 28px 22px 0;
    }
    h1 {
      margin: 0 0 8px;
      font-size: 26px;
      line-height: 1.22;
      font-weight: 600;
      letter-spacing: -0.02em;
    }
    .subtitle {
      margin: 0 0 22px;
      font-size: 14px;
      line-height: 1.55;
      color: var(--muted);
    }
    .panel {
      padding: 22px 20px;
      border-radius: 22px;
      background: var(--surface);
      border: 1px solid var(--border);
    }
    .panel.is-hidden { display: none; }
    .pad-wrap {
      display: flex;
      justify-content: center;
      margin-bottom: 16px;
    }
    .gesture-pad {
      position: relative;
      width: 100%;
      max-width: 300px;
      aspect-ratio: 1 / 1;
      border-radius: 20px;
      background: var(--surface-elev);
      border: 1px solid var(--border);
      touch-action: none;
      user-select: none;
      -webkit-user-select: none;
      cursor: crosshair;
    }
    .gesture-svg {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
    }
    .gesture-line {
      fill: none;
      stroke: var(--accent-line);
      stroke-width: 5.5;
      stroke-linecap: round;
      stroke-linejoin: round;
    }
    .rubber-line {
      stroke: var(--accent-rubber);
      stroke-width: 4;
      stroke-linecap: round;
      stroke-dasharray: 6 6;
      opacity: 0;
    }
    .rubber-line.on { opacity: 1; }
    .gesture-grid {
      position: relative;
      z-index: 2;
      width: 100%;
      height: 100%;
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      grid-template-rows: repeat(3, 1fr);
      place-items: center;
    }
    .g-node {
      width: 58px;
      height: 58px;
      padding: 0;
      border: 1.5px solid var(--border);
      border-radius: 50%;
      background: var(--surface);
      color: var(--ink);
      display: grid;
      place-items: center;
      font: inherit;
      font-size: 16px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      cursor: pointer;
      touch-action: none;
      transition: transform 150ms cubic-bezier(0.22, 1, 0.36, 1), background-color 150ms ease, border-color 150ms ease, color 150ms ease, box-shadow 150ms ease;
    }
    .g-node:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 3px;
    }
    .g-node.active {
      background: var(--accent);
      border-color: var(--accent);
      color: #ffffff;
      box-shadow: 0 0 0 8px var(--accent-soft);
      transform: scale(1.06);
    }
    .g-node.is-start {
      box-shadow: 0 0 0 11px var(--accent-soft);
    }
    .g-dot {
      pointer-events: none;
    }
    .meta-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 12px;
    }
    .meta-label {
      font-size: 13px;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
    }
    .text-btn {
      border: 0;
      background: transparent;
      color: var(--accent);
      font: inherit;
      font-size: 14px;
      font-weight: 500;
      padding: 4px 6px;
      border-radius: 8px;
      cursor: pointer;
      white-space: nowrap;
    }
    .text-btn:hover:not(:disabled) {
      background: var(--accent-soft);
    }
    .text-btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    .sr-only {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      white-space: nowrap;
    }
    .input-group {
      margin-bottom: 14px;
    }
    .seq-input {
      width: 100%;
      padding: 13px 16px;
      border-radius: 14px;
      border: 1px solid var(--border);
      background: var(--surface-elev);
      color: var(--ink);
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 20px;
      font-weight: 600;
      letter-spacing: 0.22em;
      text-align: center;
    }
    .seq-input::placeholder {
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
      font-size: 14px;
      font-weight: 400;
      letter-spacing: 0;
      color: var(--muted);
    }
    .seq-input:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    .btn {
      width: 100%;
      border: 0;
      border-radius: 14px;
      padding: 13px 16px;
      font: inherit;
      font-size: 15px;
      font-weight: 600;
      color: #ffffff;
      background: var(--accent);
      cursor: pointer;
      transition: background-color 160ms ease, transform 140ms ease, opacity 160ms ease;
    }
    .btn:hover:not(:disabled) { background: var(--accent-hover); }
    .btn:active:not(:disabled) { transform: scale(0.985); }
    .btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .btn:focus-visible, .text-btn:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    .status {
      margin-top: 16px;
      padding: 13px 15px;
      border-radius: 14px;
      font-size: 14px;
      line-height: 1.55;
      background: var(--surface);
      border: 1px solid var(--border);
      display: none;
    }
    .status.show { display: block; }
    .status.ok { color: var(--ok); border-color: rgba(29, 143, 78, 0.35); }
    .status.err { color: var(--err); border-color: rgba(217, 48, 37, 0.35); }
    .done-view, .terminal-card {
      width: 100%;
      max-width: 400px;
      padding: 32px 24px;
      border-radius: 22px;
      background: var(--surface);
      border: 1px solid var(--border);
      text-align: center;
    }
    .done-view {
      display: none;
      margin: 0 auto;
    }
    .done-view.show { display: block; }
    .terminal-icon {
      width: 52px;
      height: 52px;
      margin: 0 auto 14px;
      border-radius: 50%;
      display: grid;
      place-items: center;
      color: #ffffff;
      background: var(--ok);
    }
    .terminal-card.is-err .terminal-icon {
      background: var(--muted);
    }
    .terminal-icon svg {
      width: 26px;
      height: 26px;
    }
    .terminal-card h1, .done-view h2 {
      margin: 0 0 8px;
      font-size: 20px;
      font-weight: 600;
    }
    .terminal-card p, .done-view p {
      margin: 0;
      font-size: 14px;
      line-height: 1.6;
      color: var(--muted);
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { transition: none !important; }
    }
  </style>
</head>
<body${isTerminal ? ' class="is-terminal"' : ''}>
  ${bodyHtml}
  ${scriptHtml}
</body>
</html>`;
}

function renderDemoQrPageHtml(initialEnc: string, nonce: string): string {
  const safeEnc = JSON.stringify(initialEnc);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  ${HELPER_FAVICON_TAG}
  <title>代签联调 · 模拟教室二维码</title>
  <style nonce="${nonce}">
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px;
      background: #ffffff;
      color: #111111;
      font-family: "HarmonyOS Sans SC", "PingFang SC", -apple-system, BlinkMacSystemFont, sans-serif;
    }
    main {
      width: 100%;
      max-width: 420px;
      padding: 28px 24px;
      border-radius: 22px;
      background: #f5f5f7;
      border: 1px solid rgba(17, 17, 17, 0.08);
      text-align: center;
    }
    h1 { margin: 0 0 8px; font-size: 22px; font-weight: 600; }
    p { margin: 0 0 18px; font-size: 14px; line-height: 1.55; color: rgba(17, 17, 17, 0.6); }
    .qr-wrap {
      display: inline-flex;
      padding: 16px;
      border-radius: 16px;
      background: #ffffff;
      border: 1px solid rgba(17, 17, 17, 0.08);
      margin-bottom: 16px;
    }
    #qrImg { width: 240px; height: 240px; image-rendering: pixelated; }
    .code {
      margin: 0 0 16px;
      font-size: 13px;
      color: rgba(17, 17, 17, 0.65);
      font-variant-numeric: tabular-nums;
      word-break: break-all;
    }
    button {
      border: 0;
      border-radius: 12px;
      padding: 11px 18px;
      background: #0071e3;
      color: #ffffff;
      font: inherit;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
    }
  </style>
</head>
<body>
  <main>
    <h1>模拟教室大屏签到码</h1>
    <p>请用手机打开代签链接，对着下方二维码扫码测试全流程。</p>
    <div class="qr-wrap"><img id="qrImg" alt="模拟签到二维码" /></div>
    <div class="code" id="encLabel"></div>
    <button type="button" id="refreshBtn">换一个动态 enc</button>
  </main>
  <script src="/assets/qr-decoder.min.js?v=2"></script>
  <script nonce="${nonce}">
    (function () {
      const qrImg = document.getElementById('qrImg');
      const encLabel = document.getElementById('encLabel');
      function render(enc) {
        const payload = 'SIGNIN:aid=DEMO9999&source=15&Code=DEMO9999&enc=' + enc;
        const encoder = new window.QREncoder();
        if (window.QRErrorCorrectionLevel) {
          encoder.setErrorCorrectionLevel(window.QRErrorCorrectionLevel.M);
        }
        encoder.write(new window.QRByte(payload));
        encoder.make();
        qrImg.src = encoder.toDataURL(8, 32);
        encLabel.textContent = '当前模拟 enc：' + enc;
      }
      render(${safeEnc});
      document.getElementById('refreshBtn').addEventListener('click', () => {
        const next = 'DEMO_' + Math.random().toString(36).slice(2, 10).toUpperCase();
        render(next);
      });
    })();
  </script>
</body>
</html>`;
}

export class SignHelperServer {
  private server: http.Server | null = null;
  private tasks = new Map<string, HelperTask>();
  private port: number;
  private host: string;
  private tunnelMode: HelperTunnelMode;
  private started = false;
  private stopping = false;
  private assetCache: Buffer | null = null;
  private assetGzipCache: Buffer | null = null;
  private cpolarProcess: ChildProcess | null = null;
  private cpolarRestartTimer: NodeJS.Timeout | null = null;
  private cpolarReconnectCount = 0;
  private cpolarFatalBlocked = false;
  private expirySweepTimer: NodeJS.Timeout | null = null;
  private exitHookRegistered = false;
  private livePublicUrl: string | null = null;
  private managedCpolarStarted = false;
  private publicUrlWaiters: Array<(url: string | null) => void> = [];
  private ipRateBuckets = new Map<string, { general: number[]; submit: number[] }>();

  constructor(port?: number, options?: { host?: string; tunnelMode?: HelperTunnelMode }) {
    const fileConfig = readHelperFileConfig();
    // eslint-disable-next-line turbo/no-undeclared-env-vars
    const envPort = Number(process.env.HELPER_PORT);
    this.port = port || (Number.isFinite(envPort) && envPort > 0 ? envPort : fileConfig.port || DEFAULT_HELPER_PORT);
    // eslint-disable-next-line turbo/no-undeclared-env-vars
    const envHost = String(process.env.HELPER_HOST || '').trim();
    this.host = options?.host || envHost || fileConfig.host || DEFAULT_HELPER_HOST;
    // eslint-disable-next-line turbo/no-undeclared-env-vars
    const envMode = String(process.env.HELPER_TUNNEL_MODE || '').trim().toLowerCase();
    const rawMode = options?.tunnelMode || (envMode === 'on-demand' || envMode === 'always' ? envMode : fileConfig.tunnelMode);
    this.tunnelMode = rawMode === 'on-demand' ? 'on-demand' : 'always';
  }

  public getPort(): number {
    return this.port;
  }

  public getHost(): string {
    return this.host;
  }

  public getTunnelMode(): HelperTunnelMode {
    return this.tunnelMode;
  }

  public isStarted(): boolean {
    return this.started;
  }

  public getPublicEndpoint(): { baseUrl: string; isPublic: boolean; source: string } {
    return resolveHelperBaseUrl(this.port, this.livePublicUrl, this.managedCpolarStarted);
  }

  public startCpolarTunnel(waitTimeoutMs = 6000): Promise<string | null> {
    // 若已手动通过环境变量或 helper.json 指定公网地址，则不重复拉起 cpolar
    const existing = resolveHelperBaseUrl(this.port, this.livePublicUrl, this.managedCpolarStarted);
    if (existing.isPublic && (existing.source === 'env' || existing.source === 'helper.json')) {
      return Promise.resolve(existing.baseUrl);
    }

    if (this.livePublicUrl) {
      return Promise.resolve(this.livePublicUrl);
    }

    if (this.cpolarFatalBlocked) {
      return Promise.resolve(null);
    }

    this.stopping = false;
    this.spawnCpolarProcess();

    return new Promise((resolve) => {
      if (this.livePublicUrl) {
        resolve(this.livePublicUrl);
        return;
      }
      let done = false;
      const finish = (url: string | null) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          const idx = this.publicUrlWaiters.indexOf(finish);
          if (idx >= 0) {
            this.publicUrlWaiters.splice(idx, 1);
          }
          resolve(url);
        }
      };
      const timer = setTimeout(() => finish(this.livePublicUrl), waitTimeoutMs);
      this.publicUrlWaiters.push(finish);
    });
  }

  private spawnCpolarProcess(): void {
    if (this.cpolarProcess || this.stopping || this.cpolarFatalBlocked) return;

    let child: ChildProcess;
    try {
      child = spawn('cpolar', ['http', '-log=stdout', String(this.port)], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err: any) {
      console.log(`[代签穿透] 未能启动 cpolar：${err?.message || err}`);
      return;
    }

    this.cpolarProcess = child;
    this.managedCpolarStarted = true;
    if (!this.exitHookRegistered) {
      this.exitHookRegistered = true;
      process.once('exit', () => this.stop());
    }

    const handleOutput = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      const foundUrl = extractCpolarHttpsUrl(text);
      if (foundUrl && foundUrl !== this.livePublicUrl) {
        this.livePublicUrl = foundUrl;
        this.cpolarReconnectCount = 0;
        console.log(`[代签穿透] cpolar 公网 HTTPS 已就绪: ${foundUrl}`);
        const waiters = this.publicUrlWaiters.splice(0);
        for (const cb of waiters) cb(foundUrl);
      }

      // 只输出 cpolar 的关键错误/拦截提示（忽略正常 debug 噪声，并脱敏所有凭据字段）
      const lines = text.split(/\r?\n/);
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        if (/(authtoken.*invalid|invalid authtoken|未实名|实名认证)/i.test(line)) {
          this.cpolarFatalBlocked = true;
        }
        const isDebug = /level=debug/i.test(line);
        const isError =
          /level=(error|warn|fatal)/i.test(line) ||
          /(实名|unauthorized|authtoken.*invalid|tunnel.*limit|too many)/i.test(line);
        if (!isError || (isDebug && !/(实名|unauthorized|limit)/i.test(line))) continue;
        const safeLine = sanitizeCpolarLogLine(line);
        console.log(`[cpolar] ${safeLine}`);
      }
    };

    child.stdout?.on('data', handleOutput);
    child.stderr?.on('data', handleOutput);

    child.on('error', (err: any) => {
      this.cpolarProcess = null;
      if (err?.code === 'ENOENT') {
        this.cpolarFatalBlocked = true;
        console.log('[代签穿透] 未检测到 cpolar 命令，代签链接暂仅支持局域网访问');
      } else {
        console.log(`[代签穿透] cpolar 启动异常: ${err?.message || err}`);
      }
      const waiters = this.publicUrlWaiters.splice(0);
      for (const cb of waiters) cb(null);
    });

    child.on('exit', () => {
      this.cpolarProcess = null;
      this.livePublicUrl = null;
      if (this.stopping || this.cpolarFatalBlocked) {
        const waiters = this.publicUrlWaiters.splice(0);
        for (const cb of waiters) cb(null);
        return;
      }
      if (this.cpolarReconnectCount >= CPOLAR_MAX_RECONNECTS) {
        console.log(`[代签穿透] cpolar 连续重连已达上限 (${CPOLAR_MAX_RECONNECTS} 次)，暂停自动重连`);
        const waiters = this.publicUrlWaiters.splice(0);
        for (const cb of waiters) cb(null);
        return;
      }
      const backoffMs = Math.min(160000, 10000 * Math.pow(2, this.cpolarReconnectCount));
      this.cpolarReconnectCount += 1;
      console.log(
        `[代签穿透] cpolar 隧道已断开，${Math.round(backoffMs / 1000)} 秒后第 ${this.cpolarReconnectCount}/${CPOLAR_MAX_RECONNECTS} 次重连...`
      );
      if (this.cpolarRestartTimer) clearTimeout(this.cpolarRestartTimer);
      this.cpolarRestartTimer = setTimeout(() => {
        this.cpolarRestartTimer = null;
        this.spawnCpolarProcess();
      }, backoffMs);
    });
  }

  public start(): Promise<boolean> {
    if (this.started) return Promise.resolve(true);

    return new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        this.handleRequest(req, res).catch((err: any) => {
          if (err instanceof BodyTooLargeError) {
            if (!res.headersSent) sendJson(res, 413, { ok: false, message: '请求数据过大' });
            return;
          }
          if (err instanceof BadJsonBodyError) {
            if (!res.headersSent) sendJson(res, 400, { ok: false, message: err.message });
            return;
          }
          console.error('[代签服务内部异常]', err?.message || err);
          if (!res.headersSent) {
            sendJson(res, 500, { ok: false, message: '服务端处理异常，请稍后重试' });
          }
        });
      });

      server.requestTimeout = 30000;
      server.headersTimeout = 10000;

      server.on('error', (err: any) => {
        if (!this.started) {
          console.error('[代签服务启动失败]', err?.message || err);
          resolve(false);
        } else {
          console.error('[代签服务运行异常]', err?.message || err);
        }
      });

      server.listen(this.port, this.host, () => {
        this.server = server;
        this.started = true;
        if (!this.expirySweepTimer) {
          this.expirySweepTimer = setInterval(() => this.cleanupExpiredTasks(), 15000);
          this.expirySweepTimer.unref?.();
        }
        resolve(true);
      });
    });
  }

  public stop(): void {
    this.stopping = true;
    this.livePublicUrl = null;
    this.managedCpolarStarted = false;
    if (this.cpolarRestartTimer) {
      clearTimeout(this.cpolarRestartTimer);
      this.cpolarRestartTimer = null;
    }
    if (this.expirySweepTimer) {
      clearInterval(this.expirySweepTimer);
      this.expirySweepTimer = null;
    }
    const waiters = this.publicUrlWaiters.splice(0);
    for (const cb of waiters) cb(null);
    if (this.cpolarProcess) {
      try {
        this.cpolarProcess.kill();
      } catch {
        // 忽略清理异常
      }
      this.cpolarProcess = null;
    }
    if (this.server) {
      this.server.close();
      this.server = null;
      this.started = false;
    }
  }

  public createTask(input: CreateHelperTaskInput): {
    token: string;
    url: string;
    baseUrl: string;
    isPublic: boolean;
    source: string;
    expiresAt: number;
  } {
    this.cleanupExpiredTasks();
    // 256-bit 随机令牌，杜绝暴力枚举
    const token = randomBytes(32).toString('hex');
    const now = Date.now();
    const expiresAt = now + (input.ttlMs || DEFAULT_TTL_MS);

    const task: HelperTask = {
      ...input,
      token,
      createdAt: now,
      expiresAt,
      used: false,
      submitting: false,
      attempts: 0,
      maxAttempts: 15,
      resultMessage: null,
      terminalNotified: false,
    };
    this.tasks.set(token, task);

    const { baseUrl, isPublic, source } = this.getPublicEndpoint();
    return {
      token,
      url: `${baseUrl}/help?token=${token}`,
      baseUrl,
      isPublic,
      source,
      expiresAt,
    };
  }

  private notifyTaskTerminal(task: HelperTask, reason: 'expired' | 'exhausted'): void {
    if (task.terminalNotified || task.used || task.isDemo) return;
    task.terminalNotified = true;
    try {
      task.onExpireOrExhaust?.(reason, {
        activeId: task.activeId,
        title: task.title,
        signType: task.signType,
      });
    } catch {
      // 通知回调异常不影响主服务
    }
  }

  private cleanupExpiredTasks(): void {
    const now = Date.now();
    for (const [token, task] of this.tasks.entries()) {
      if (now > task.expiresAt && !task.used) {
        this.notifyTaskTerminal(task, 'expired');
      }
      // 过期 10 分钟后彻底清理内存
      if (now > task.expiresAt + 10 * 60 * 1000) {
        this.tasks.delete(token);
      }
    }
  }

  private getClientIp(req: IncomingMessage): string {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      return xff.split(',')[0].trim();
    }
    return req.socket?.remoteAddress || 'unknown';
  }

  private checkRateLimit(req: IncomingMessage, isSubmit: boolean): boolean {
    const ip = this.getClientIp(req);
    const now = Date.now();
    let bucket = this.ipRateBuckets.get(ip);
    if (!bucket) {
      if (this.ipRateBuckets.size > 2000) {
        this.ipRateBuckets.clear();
      }
      bucket = { general: [], submit: [] };
      this.ipRateBuckets.set(ip, bucket);
    }
    bucket.general = bucket.general.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    bucket.submit = bucket.submit.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);

    if (bucket.general.length >= RATE_LIMIT_MAX_GENERAL) {
      return false;
    }
    bucket.general.push(now);

    if (isSubmit) {
      if (bucket.submit.length >= RATE_LIMIT_MAX_SUBMIT) {
        return false;
      }
      bucket.submit.push(now);
    }
    return true;
  }

  private extractAuthToken(req: IncomingMessage, urlObj: URL): string {
    const headerVal = req.headers['x-helper-token'];
    if (typeof headerVal === 'string' && headerVal.trim()) {
      return headerVal.trim();
    }
    return (urlObj.searchParams.get('token') || urlObj.searchParams.get('t') || '').trim();
  }

  private extractHeaderOrQueryToken(req: IncomingMessage, urlObj: URL): string {
    return this.extractAuthToken(req, urlObj);
  }

  private async handleGestureSubmit(task: HelperTask, body: any, res: ServerResponse): Promise<void> {
    const validation = validateGestureCode(body?.gestureCode ?? body?.signCode ?? body?.code);
    if (!validation.valid) {
      sendJson(res, 400, { ok: false, message: validation.message || '手势码格式无效，请输入 2-9 位不重复的 1-9 数字' });
      return;
    }
    if (!task.onSignGesture) {
      sendJson(res, 500, { ok: false, message: '服务端未绑定手势签到处理器' });
      return;
    }

    task.submitting = true;
    try {
      const signRes = await task.onSignGesture(validation.normalized);
      if (signRes.ok) {
        task.used = true;
        task.resultMessage = signRes.message;
      } else {
        task.attempts += 1;
        if (task.attempts >= task.maxAttempts) {
          this.notifyTaskTerminal(task, 'exhausted');
        }
      }
      sendJson(res, 200, { ok: signRes.ok, used: task.used, message: signRes.message });
    } catch (err: any) {
      console.error('[代签服务][手势提交异常]', err?.message || err);
      task.attempts += 1;
      if (task.attempts >= task.maxAttempts) {
        this.notifyTaskTerminal(task, 'exhausted');
      }
      sendJson(res, 500, { ok: false, message: '手势签到提交失败，请重试或手动补签' });
    } finally {
      task.submitting = false;
    }
  }

  private serveQrAsset(req: IncomingMessage, res: ServerResponse): void {
    if (!this.assetCache) {
      const assetPath = getQrDecoderAssetPath();
      if (!fs.existsSync(assetPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('qr-decoder asset not found');
        return;
      }
      this.assetCache = fs.readFileSync(assetPath);
      this.assetGzipCache = zlib.gzipSync(this.assetCache);
    }

    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    if (acceptEncoding.includes('gzip') && this.assetGzipCache) {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Content-Encoding': 'gzip',
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(this.assetGzipCache);
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(this.assetCache);
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.cleanupExpiredTasks();
    const urlObj = new URL(req.url || '/', `http://127.0.0.1:${this.port}`);
    const pathname = urlObj.pathname;
    const isGestureSubmitRoute = req.method === 'POST' && pathname === '/api/submit-gesture';
    const isSubmitRoute = req.method === 'POST' && (pathname === '/api/submit' || pathname === '/api/submit-gesture');

    if (!this.checkRateLimit(req, isSubmitRoute)) {
      sendJson(res, 429, { ok: false, message: '请求过于频繁，请稍后再试' });
      return;
    }

    if (req.method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { ok: true, status: 'running' });
      return;
    }

    if (req.method === 'GET' && pathname === '/assets/qr-decoder.min.js') {
      this.serveQrAsset(req, res);
      return;
    }

    const pageNonce = randomBytes(16).toString('base64');

    if (req.method === 'GET' && (pathname === '/help' || pathname === '/sign')) {
      const token = this.extractAuthToken(req, urlObj);
      const task = this.tasks.get(token);
      if (!task) {
        sendHtml(res, 404, renderInvalidPageHtml('未找到对应的签到任务，链接可能已过期或程序已重启。', pageNonce), pageNonce);
        return;
      }
      if (task.kind === 'gesture') {
        if (!task.used && Date.now() > task.expiresAt) {
          this.notifyTaskTerminal(task, 'expired');
          sendHtml(res, 410, renderGesturePageHtml(task, pageNonce), pageNonce);
          return;
        }
        if (!task.used && task.attempts >= task.maxAttempts) {
          this.notifyTaskTerminal(task, 'exhausted');
          sendHtml(res, 429, renderGesturePageHtml(task, pageNonce), pageNonce);
          return;
        }
        sendHtml(res, 200, renderGesturePageHtml(task, pageNonce), pageNonce);
        return;
      }
      if (Date.now() > task.expiresAt) {
        this.notifyTaskTerminal(task, 'expired');
        sendHtml(res, 410, renderInvalidPageHtml('本次代签链接已超过有效时间，请联系同学重新获取。', pageNonce), pageNonce);
        return;
      }
      sendHtml(res, 200, renderHelperPageHtml(task, pageNonce), pageNonce);
      return;
    }

    if (req.method === 'GET' && pathname === '/demo-qr') {
      const token = this.extractHeaderOrQueryToken(req, urlObj);
      const task = this.tasks.get(token);
      if (!task || !task.isDemo) {
        sendHtml(res, 404, renderInvalidPageHtml('仅联调演练模式可用。', pageNonce), pageNonce);
        return;
      }
      if (Date.now() > task.expiresAt) {
        sendHtml(res, 410, renderInvalidPageHtml('演练链接已过期，请重新生成。', pageNonce), pageNonce);
        return;
      }
      const enc = `DEMO_${randomBytes(4).toString('hex').toUpperCase()}`;
      sendHtml(res, 200, renderDemoQrPageHtml(enc, pageNonce), pageNonce);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/task') {
      const token = this.extractHeaderOrQueryToken(req, urlObj);
      const task = this.tasks.get(token);
      if (!task) {
        sendJson(res, 404, { ok: false, message: '链接无效或已过期' });
        return;
      }
      if (Date.now() > task.expiresAt) {
        this.notifyTaskTerminal(task, 'expired');
        sendJson(res, 410, { ok: false, message: '链接已过期' });
        return;
      }
      if (task.used) {
        sendJson(res, 200, {
          ok: true,
          used: true,
          expiresAt: task.expiresAt,
          resultMessage:
            task.kind === 'gesture' ? '已完成手势代签，本次链接已失效。' : '已完成签到，本次链接已失效。',
        });
        return;
      }
      if (task.attempts >= task.maxAttempts) {
        this.notifyTaskTerminal(task, 'exhausted');
        sendJson(res, 429, { ok: false, message: '尝试次数过多，本次链接已停用' });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        kind: task.kind,
        title: task.title,
        signType: task.signType,
        codeLength: task.codeLength || null,
        expiresAt: task.expiresAt,
        used: false,
        resultMessage: null,
        isDemo: Boolean(task.isDemo),
      });
      return;
    }

    if (isGestureSubmitRoute) {
      const authToken = this.extractAuthToken(req, urlObj);
      let task: HelperTask | undefined;
      let body: any;

      if (authToken) {
        task = this.tasks.get(authToken);
        if (!task) {
          sendJson(res, 404, { ok: false, message: '链接无效或已过期' });
          return;
        }
        if (task.kind !== 'gesture') {
          sendJson(res, 400, { ok: false, message: '当前任务不支持手势提交' });
          return;
        }
        if (task.used) {
          sendJson(res, 200, { ok: true, used: true, message: '已完成手势代签，无需重复提交' });
          return;
        }
        if (Date.now() > task.expiresAt) {
          this.notifyTaskTerminal(task, 'expired');
          sendJson(res, 410, { ok: false, message: '本次代签链接已过期' });
          return;
        }
        if (task.attempts >= task.maxAttempts) {
          this.notifyTaskTerminal(task, 'exhausted');
          sendJson(res, 429, { ok: false, message: '尝试次数过多，本次链接已暂停使用' });
          return;
        }
        if (task.submitting) {
          sendJson(res, 409, { ok: false, message: '正在提交签到，请稍等 1 秒…' });
          return;
        }
        const contentLen = Number(req.headers['content-length'] || 0);
        if (Number.isFinite(contentLen) && contentLen > MAX_QR_BODY_BYTES) {
          sendJson(res, 413, { ok: false, message: '请求数据过大' });
          return;
        }
        body = await readJsonBody(req, MAX_QR_BODY_BYTES);
      } else {
        const contentLen = Number(req.headers['content-length'] || 0);
        if (Number.isFinite(contentLen) && contentLen > MAX_QR_BODY_BYTES) {
          sendJson(res, 401, { ok: false, message: '请通过 X-Helper-Token 请求头进行身份校验' });
          return;
        }
        body = await readJsonBody(req, MAX_QR_BODY_BYTES);
        const bodyToken = String(body?.token || '').trim();
        if (!bodyToken) {
          sendJson(res, 401, { ok: false, message: '缺少身份令牌，请通过 X-Helper-Token 请求头认证' });
          return;
        }
        task = this.tasks.get(bodyToken);
        if (!task) {
          sendJson(res, 404, { ok: false, message: '链接无效或已过期' });
          return;
        }
        if (task.kind !== 'gesture') {
          sendJson(res, 400, { ok: false, message: '当前任务不支持手势提交' });
          return;
        }
        if (task.used) {
          sendJson(res, 200, { ok: true, used: true, message: '已完成手势代签，无需重复提交' });
          return;
        }
        if (Date.now() > task.expiresAt) {
          this.notifyTaskTerminal(task, 'expired');
          sendJson(res, 410, { ok: false, message: '本次代签链接已过期' });
          return;
        }
        if (task.attempts >= task.maxAttempts) {
          this.notifyTaskTerminal(task, 'exhausted');
          sendJson(res, 429, { ok: false, message: '尝试次数过多，本次链接已暂停使用' });
          return;
        }
        if (task.submitting) {
          sendJson(res, 409, { ok: false, message: '正在提交签到，请稍等 1 秒…' });
          return;
        }
      }

      await this.handleGestureSubmit(task, body, res);
      return;
    }

    if (isSubmitRoute) {
      // 安全优先：先通过 X-Helper-Token / URL token 校验任务，再按 kind 限额读取请求体（防止未认证大包内存 DoS）
      const headerToken = this.extractHeaderOrQueryToken(req, urlObj);
      let task: HelperTask | undefined;
      let body: any;

      if (headerToken) {
        task = this.tasks.get(headerToken);
        if (!task) {
          sendJson(res, 404, { ok: false, message: '链接无效或已过期' });
          return;
        }
        if (task.used) {
          sendJson(res, 200, { ok: true, used: true, message: '已经完成签到，无需重复提交' });
          return;
        }
        if (Date.now() > task.expiresAt) {
          this.notifyTaskTerminal(task, 'expired');
          sendJson(res, 410, { ok: false, message: '本次代签链接已过期' });
          return;
        }
        if (task.attempts >= task.maxAttempts) {
          this.notifyTaskTerminal(task, 'exhausted');
          sendJson(res, 429, { ok: false, message: '尝试次数过多，本次链接已暂停使用' });
          return;
        }
        if (task.submitting) {
          sendJson(res, 409, { ok: false, message: '正在提交签到，请稍等 1 秒…' });
          return;
        }

        const kindLimit = task.kind === 'photo' ? MAX_PHOTO_BODY_BYTES : MAX_QR_BODY_BYTES;
        const contentLen = Number(req.headers['content-length'] || 0);
        if (Number.isFinite(contentLen) && contentLen > kindLimit) {
          sendJson(res, 413, { ok: false, message: '请求数据过大' });
          return;
        }
        body = await readJsonBody(req, kindLimit);
      } else {
        // 未带 X-Helper-Token 时禁止读取大请求体（拒绝未认证大包）
        const contentLen = Number(req.headers['content-length'] || 0);
        if (Number.isFinite(contentLen) && contentLen > MAX_PREAUTH_BODY_BYTES) {
          sendJson(res, 401, { ok: false, message: '大请求体必须通过 X-Helper-Token 请求头进行身份校验' });
          return;
        }
        body = await readJsonBody(req, MAX_PREAUTH_BODY_BYTES);
        const bodyToken = String(body.token || '').trim();
        task = this.tasks.get(bodyToken);
        if (!task) {
          sendJson(res, 404, { ok: false, message: '链接无效或已过期' });
          return;
        }
        if (task.used) {
          sendJson(res, 200, { ok: true, used: true, message: '已经完成签到，无需重复提交' });
          return;
        }
        if (Date.now() > task.expiresAt) {
          this.notifyTaskTerminal(task, 'expired');
          sendJson(res, 410, { ok: false, message: '本次代签链接已过期' });
          return;
        }
        if (task.attempts >= task.maxAttempts) {
          this.notifyTaskTerminal(task, 'exhausted');
          sendJson(res, 429, { ok: false, message: '尝试次数过多，本次链接已暂停使用' });
          return;
        }
        if (task.submitting) {
          sendJson(res, 409, { ok: false, message: '正在提交签到，请稍等 1 秒…' });
          return;
        }
      }

      if (!task) {
        sendJson(res, 404, { ok: false, message: '链接无效或已过期' });
        return;
      }
      const activeTask: HelperTask = task;

      const bumpAttemptAndCheckExhaust = (): boolean => {
        activeTask.attempts += 1;
        if (activeTask.attempts >= activeTask.maxAttempts && !activeTask.used) {
          this.notifyTaskTerminal(activeTask, 'exhausted');
          return true;
        }
        return false;
      };

      if (task.kind === 'qr') {
        const rawInput = String(body.qrText || body.enc || '');
        const parsedQr = parseChaoxingQRCode(rawInput);
        if (!parsedQr || (!parsedQr.enc && !parsedQr.code)) {
          bumpAttemptAndCheckExhaust();
          sendJson(res, 400, { ok: false, message: '未识别到有效签到参数（enc / code），请对准超星签到二维码重试' });
          return;
        }
        if (!task.onSignQR) {
          sendJson(res, 500, { ok: false, message: '服务端未绑定二维码签到处理器' });
          return;
        }

        task.attempts += 1;
        task.submitting = true;
        try {
          const signRes = await task.onSignQR(parsedQr.enc || '', parsedQr);
          if (signRes.ok) {
            task.used = true;
            task.resultMessage = signRes.message;
          } else if (task.attempts >= task.maxAttempts) {
            this.notifyTaskTerminal(task, 'exhausted');
          }
          sendJson(res, 200, { ok: signRes.ok, used: task.used, message: signRes.message });
        } catch (err: any) {
          console.error('[代签服务][二维码提交异常]', err?.message || err);
          if (task.attempts >= task.maxAttempts) {
            this.notifyTaskTerminal(task, 'exhausted');
          }
          sendJson(res, 500, { ok: false, message: '二维码签到提交失败，请重试或手动补签' });
        } finally {
          task.submitting = false;
        }
        return;
      }

      if (task.kind === 'password') {
        const signCode = String(body.signCode || body.code || '').trim();
        if (!signCode) {
          bumpAttemptAndCheckExhaust();
          sendJson(res, 400, { ok: false, message: '签到码不能为空，请输入老师公布的签到码' });
          return;
        }
        if (task.codeLength && task.codeLength > 0 && signCode.length !== task.codeLength) {
          bumpAttemptAndCheckExhaust();
          sendJson(res, 400, {
            ok: false,
            message: `签到码应为 ${task.codeLength} 位（当前输入了 ${signCode.length} 位），请核对后再提交`,
          });
          return;
        }
        if (!task.onSignPassword) {
          sendJson(res, 500, { ok: false, message: '服务端未绑定签到码处理器' });
          return;
        }

        task.attempts += 1;
        task.submitting = true;
        try {
          const signRes = await task.onSignPassword(signCode);
          if (signRes.ok) {
            task.used = true;
            task.resultMessage = signRes.message;
          } else if (task.attempts >= task.maxAttempts) {
            this.notifyTaskTerminal(task, 'exhausted');
          }
          sendJson(res, 200, { ok: signRes.ok, used: task.used, message: signRes.message });
        } catch (err: any) {
          console.error('[代签服务][签到码提交异常]', err?.message || err);
          if (task.attempts >= task.maxAttempts) {
            this.notifyTaskTerminal(task, 'exhausted');
          }
          sendJson(res, 500, { ok: false, message: '签到码提交失败，请核对后重试' });
        } finally {
          task.submitting = false;
        }
        return;
      }

      if (task.kind === 'photo') {
        const rawBase64 = String(body.imageBase64 || '');
        const cleanBase64 = rawBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
        if (!cleanBase64) {
          bumpAttemptAndCheckExhaust();
          sendJson(res, 400, { ok: false, message: '未收到有效照片数据' });
          return;
        }
        const buffer = Buffer.from(cleanBase64, 'base64');
        if (buffer.length === 0 || buffer.length > 4 * 1024 * 1024) {
          bumpAttemptAndCheckExhaust();
          sendJson(res, 400, { ok: false, message: '照片大小异常，请重新拍摄' });
          return;
        }
        if (!isValidImageMagicBytes(buffer)) {
          bumpAttemptAndCheckExhaust();
          sendJson(res, 400, { ok: false, message: '仅支持上传合法的 JPEG / PNG / WebP 图片文件' });
          return;
        }
        if (!task.onSignPhoto) {
          sendJson(res, 500, { ok: false, message: '服务端未绑定拍照签到处理器' });
          return;
        }

        task.attempts += 1;
        task.submitting = true;
        try {
          const signRes = await task.onSignPhoto(buffer);
          if (signRes.ok) {
            task.used = true;
            task.resultMessage = signRes.message;
          } else if (task.attempts >= task.maxAttempts) {
            this.notifyTaskTerminal(task, 'exhausted');
          }
          sendJson(res, 200, { ok: signRes.ok, used: task.used, message: signRes.message });
        } catch (err: any) {
          console.error('[代签服务][拍照提交异常]', err?.message || err);
          if (task.attempts >= task.maxAttempts) {
            this.notifyTaskTerminal(task, 'exhausted');
          }
          sendJson(res, 500, { ok: false, message: '拍照签到提交失败，请重试或手动补签' });
        } finally {
          task.submitting = false;
        }
        return;
      }

      if (task.kind === 'gesture') {
        await this.handleGestureSubmit(task, body, res);
        return;
      }
    }

    sendHtml(res, 404, renderInvalidPageHtml('请通过邮件中的完整代签链接访问。', pageNonce), pageNonce);
  }
}
