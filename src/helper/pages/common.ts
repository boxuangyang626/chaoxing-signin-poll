import { HelperTask, HelperTaskKind } from '../taskStore';

export const HELPER_FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect x="6" y="6" width="108" height="108" rx="26" fill="#141418" stroke="rgba(255,255,255,0.16)" stroke-width="2"/><g fill="none" stroke="#F5F5F7" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"><path d="M30 44V33q0-3 3-3h11"/><path d="M76 30h11q3 0 3 3v11"/><path d="M90 76v11q0 3-3 3H76"/><path d="M44 90H33q-3 0-3-3V76"/></g><path d="M46 61.5 55.5 71 75.5 49.5" fill="none" stroke="#FF5500" stroke-width="7.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="96" cy="24" r="4" fill="#FF5500"/></svg>';

export const HELPER_FAVICON_TAG = `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(HELPER_FAVICON_SVG)}" />`;

export function escapeHtml(input: string): string {
  return String(input || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function getDefaultSignTypeLabel(kind: HelperTaskKind): string {
  switch (kind) {
    case 'photo':
      return '拍照签到';
    case 'password':
      return '签到码签到';
    case 'gesture':
      return '手势签到';
    case 'qr':
    default:
      return '二维码签到';
  }
}

export function buildCommonSecurityHeaders(cspNonce?: string): Record<string, string> {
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

export function renderInvalidPageHtml(message: string, nonce: string): string {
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

/**
 * B12: 一次性任务已完成时直接服务端输出极简静态完成页，不渲染摄像头/表单/任务令牌脚本
 */
export function renderCompletedPageHtml(task: HelperTask, nonce: string): string {
  const safeSignType = escapeHtml(task.signType || getDefaultSignTypeLabel(task.kind));
  const heading = task.kind === 'gesture' ? '已完成手势代签' : '已完成签到';
  const desc = escapeHtml(
    task.resultMessage ||
      (task.kind === 'gesture'
        ? '本次手势代签链接已自动失效，可以关闭页面了，谢谢帮忙！'
        : '本次代签链接已自动失效，可以关闭页面了，谢谢帮忙！')
  );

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
      --border: rgba(17, 17, 17, 0.08);
      --ink: #111111;
      --muted: rgba(17, 17, 17, 0.56);
      --ok: #1d8f4e;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #08080a;
        --surface: #121215;
        --border: rgba(245, 245, 247, 0.12);
        --ink: #f5f5f7;
        --muted: rgba(245, 245, 247, 0.58);
        --ok: #30d158;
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
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "HarmonyOS Sans SC", "Noto Sans SC", sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    main {
      width: 100%;
      max-width: 400px;
      padding: 32px 24px;
      border-radius: 22px;
      background: var(--surface);
      border: 1px solid var(--border);
      text-align: center;
    }
    .done-icon {
      width: 52px;
      height: 52px;
      margin: 0 auto 14px;
      border-radius: 50%;
      display: grid;
      place-items: center;
      color: #ffffff;
      background: var(--ok);
    }
    .done-icon svg { width: 26px; height: 26px; }
    h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
    p { margin: 0; font-size: 14px; line-height: 1.6; color: var(--muted); word-break: break-word; }
  </style>
</head>
<body>
  <main data-status="completed">
    <div class="done-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 13l4 4L19 7"/></svg>
    </div>
    <h1>${heading}</h1>
    <p>${desc}</p>
  </main>
  <script nonce="${nonce}">
    (function () {
      if (window.history && window.history.replaceState) {
        try { window.history.replaceState({}, document.title, window.location.pathname); } catch (e) {}
      }
    })();
  </script>
</body>
</html>`;
}

export const SHARED_HELPER_STYLES = `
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
    .panel {
      padding: 20px;
      border-radius: 20px;
      background: var(--surface);
      border: 1px solid var(--border);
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
    .btn:focus-visible, textarea:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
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
`;

export function renderHelperPageShell(params: {
  task: HelperTask;
  nonce: string;
  extraStyles?: string;
  workAreaHtml: string;
  includeQrDecoder?: boolean;
  includeCanvas?: boolean;
  showWechatNotice?: boolean;
  pageScriptBody: string;
}): string {
  const {
    task,
    nonce,
    extraStyles = '',
    workAreaHtml,
    includeQrDecoder = false,
    includeCanvas = false,
    showWechatNotice = false,
    pageScriptBody,
  } = params;
  const safeToken = JSON.stringify(task.token);
  const safeTitle = escapeHtml(task.title || '课堂签到');
  const safeSignType = escapeHtml(task.signType || getDefaultSignTypeLabel(task.kind));

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  ${HELPER_FAVICON_TAG}
  <title>代签助手 · ${safeSignType}</title>
  <style nonce="${nonce}">
    ${SHARED_HELPER_STYLES}
    ${extraStyles}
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

    ${showWechatNotice ? `<div class="notice" id="wechatNotice">
      当前在微信内打开。若无法启动摄像头，请点右上角 <strong>···</strong> 选择「在浏览器打开」，或直接切到「选图」拍一张大屏照片。
    </div>` : ''}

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

  ${includeCanvas ? '<canvas id="workCanvas" hidden></canvas>' : ''}
  ${includeQrDecoder ? '<script src="/assets/qr-decoder.min.js?v=2"></script>' : ''}
  <script nonce="${nonce}">
    (function () {
      const TOKEN = ${safeToken};
      if (window.history && window.history.replaceState) {
        try { window.history.replaceState({}, document.title, '/help'); } catch (e) {}
      }
      let expiresAt = ${task.expiresAt};
      let submitting = false;
      let onStopCleanup = null;

      const timerEl = document.getElementById('timer');
      const statusBox = document.getElementById('statusBox');
      const workArea = document.getElementById('workArea');
      const doneView = document.getElementById('doneView');
      const doneMsg = document.getElementById('doneMsg');

      function setStatus(text, type) {
        statusBox.textContent = text;
        statusBox.className = 'status show' + (type ? ' ' + type : '');
      }

      function markDone(message) {
        if (typeof onStopCleanup === 'function') onStopCleanup();
        workArea.style.display = 'none';
        statusBox.className = 'status';
        doneMsg.textContent = message || '本次代签链接已自动失效，可以关闭页面了，谢谢帮忙！';
        doneView.classList.add('show');
      }

      function updateTimer() {
        const left = Math.max(0, expiresAt - Date.now());
        if (left <= 0) {
          timerEl.textContent = '已过期';
          if (typeof onStopCleanup === 'function') onStopCleanup();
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

      ${pageScriptBody}
    })();
  </script>
</body>
</html>`;
}
