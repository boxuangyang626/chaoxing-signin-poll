import { HELPER_FAVICON_TAG } from './common';

export function renderDemoQrPageHtml(initialEnc: string, nonce: string): string {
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
