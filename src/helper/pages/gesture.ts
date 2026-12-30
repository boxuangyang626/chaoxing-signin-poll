import { HelperTask } from '../taskStore';
import { escapeHtml, HELPER_FAVICON_TAG } from './common';

export function renderGesturePageHtml(task: HelperTask, cspNonce: string): string {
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
    html, body { margin: 0; padding: 0; background: var(--bg); color: var(--ink); }
    body {
      min-height: 100vh;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "HarmonyOS Sans SC", "Noto Sans SC", sans-serif;
      -webkit-font-smoothing: antialiased;
      padding-bottom: calc(32px + env(safe-area-inset-bottom));
    }
    body.is-terminal { display: grid; place-items: center; padding: 24px; }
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
    .nav-inner { max-width: 440px; margin: 0 auto; display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    .brand { font-size: 16px; font-weight: 600; letter-spacing: -0.01em; }
    .timer { font-size: 13px; color: var(--muted); font-variant-numeric: tabular-nums; }
    main { max-width: 440px; margin: 0 auto; padding: 28px 22px 0; }
    h1 { margin: 0 0 8px; font-size: 26px; line-height: 1.22; font-weight: 600; letter-spacing: -0.02em; }
    .subtitle { margin: 0 0 22px; font-size: 14px; line-height: 1.55; color: var(--muted); }
    .panel { padding: 22px 20px; border-radius: 22px; background: var(--surface); border: 1px solid var(--border); }
    .panel.is-hidden { display: none; }
    .pad-wrap { display: flex; justify-content: center; margin-bottom: 16px; }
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
    .gesture-svg { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
    .gesture-line { fill: none; stroke: var(--accent-line); stroke-width: 5.5; stroke-linecap: round; stroke-linejoin: round; }
    .rubber-line { stroke: var(--accent-rubber); stroke-width: 4; stroke-linecap: round; stroke-dasharray: 6 6; opacity: 0; }
    .rubber-line.on { opacity: 1; }
    .gesture-grid { position: relative; z-index: 2; width: 100%; height: 100%; display: grid; grid-template-columns: repeat(3, 1fr); grid-template-rows: repeat(3, 1fr); place-items: center; }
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
    .g-node:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
    .g-node.active { background: var(--accent); border-color: var(--accent); color: #ffffff; box-shadow: 0 0 0 8px var(--accent-soft); transform: scale(1.06); }
    .g-node.is-start { box-shadow: 0 0 0 11px var(--accent-soft); }
    .g-dot { pointer-events: none; }
    .meta-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
    .meta-label { font-size: 13px; color: var(--muted); font-variant-numeric: tabular-nums; }
    .text-btn { border: 0; background: transparent; color: var(--accent); font: inherit; font-size: 14px; font-weight: 500; padding: 4px 6px; border-radius: 8px; cursor: pointer; white-space: nowrap; }
    .text-btn:hover:not(:disabled) { background: var(--accent-soft); }
    .text-btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; }
    .input-group { margin-bottom: 14px; }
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
    .seq-input::placeholder { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; font-size: 14px; font-weight: 400; letter-spacing: 0; color: var(--muted); }
    .seq-input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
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
    .btn:focus-visible, .text-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .status { margin-top: 16px; padding: 13px 15px; border-radius: 14px; font-size: 14px; line-height: 1.55; background: var(--surface); border: 1px solid var(--border); display: none; }
    .status.show { display: block; }
    .status.ok { color: var(--ok); border-color: rgba(29, 143, 78, 0.35); }
    .status.err { color: var(--err); border-color: rgba(217, 48, 37, 0.35); }
    .done-view, .terminal-card { width: 100%; max-width: 400px; padding: 32px 24px; border-radius: 22px; background: var(--surface); border: 1px solid var(--border); text-align: center; }
    .done-view { display: none; margin: 0 auto; }
    .done-view.show { display: block; }
    .terminal-icon { width: 52px; height: 52px; margin: 0 auto 14px; border-radius: 50%; display: grid; place-items: center; color: #ffffff; background: var(--ok); }
    .terminal-card.is-err .terminal-icon { background: var(--muted); }
    .terminal-icon svg { width: 26px; height: 26px; }
    .terminal-card h1, .done-view h2 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
    .terminal-card p, .done-view p { margin: 0; font-size: 14px; line-height: 1.6; color: var(--muted); }
    @media (prefers-reduced-motion: reduce) { *, *::before, *::after { transition: none !important; } }
  </style>
</head>
<body${isTerminal ? ' class="is-terminal"' : ''}>
  ${bodyHtml}
  ${scriptHtml}
</body>
</html>`;
}
