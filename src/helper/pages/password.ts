import { HelperTask } from '../taskStore';
import { escapeHtml, renderHelperPageShell } from './common';

const PASSWORD_EXTRA_STYLES = `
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
`;

export function renderPasswordPageHtml(task: HelperTask, nonce: string): string {
  const safeCodeLength =
    Number.isFinite(Number(task.codeLength)) && Number(task.codeLength) > 0
      ? Number(task.codeLength)
      : 0;
  const codeHintText =
    safeCodeLength > 0 ? `请输入老师公布的 ${safeCodeLength} 位签到码` : '请输入老师公布的签到码';

  const workAreaHtml = `<section class="panel">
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
        </section>`;

  const pageScriptBody = `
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
  `;

  return renderHelperPageShell({
    task,
    nonce,
    extraStyles: PASSWORD_EXTRA_STYLES,
    workAreaHtml,
    pageScriptBody,
  });
}
