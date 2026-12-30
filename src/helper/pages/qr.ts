import { HelperTask } from '../taskStore';
import { renderHelperPageShell } from './common';

const QR_EXTRA_STYLES = `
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
    .seg-btn:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    .seg-btn[aria-selected="true"] {
      background: var(--bg);
      color: var(--ink);
      font-weight: 600;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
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
`;

export function renderQrPageHtml(task: HelperTask, nonce: string): string {
  const workAreaHtml = `<div class="segmented" role="tablist" aria-label="扫码方式">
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
      </section>`;

  const pageScriptBody = `
      let stream = null;
      let scanTimer = null;
      let scanTick = 0;
      let lastFailedQr = '';
      let lastFailedAt = 0;

      const workCanvas = document.getElementById('workCanvas');
      const ctx = workCanvas.getContext('2d', { willReadFrequently: true });

      if (/MicroMessenger/i.test(navigator.userAgent)) {
        const noticeEl = document.getElementById('wechatNotice');
        if (noticeEl) noticeEl.classList.add('show');
      }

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

      onStopCleanup = stopCamera;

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
  `;

  return renderHelperPageShell({
    task,
    nonce,
    extraStyles: QR_EXTRA_STYLES,
    workAreaHtml,
    includeQrDecoder: true,
    includeCanvas: true,
    showWechatNotice: true,
    pageScriptBody,
  });
}
