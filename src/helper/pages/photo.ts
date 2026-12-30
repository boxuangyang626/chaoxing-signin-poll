import { HelperTask } from '../taskStore';
import { renderHelperPageShell } from './common';

export function renderPhotoPageHtml(task: HelperTask, nonce: string): string {
  const workAreaHtml = `<section class="panel">
          <label class="upload-label" for="photoFileInput">
            <strong>拍摄教室照片或从相册选择</strong>
            <span>仅用于本次拍照签到，上传后立即失效</span>
          </label>
          <input id="photoFileInput" type="file" accept="image/*" capture="environment" />
          <img id="photoPreview" class="preview-img" alt="拍照预览" />
          <button class="btn" id="photoSubmitBtn" type="button" disabled>上传并完成拍照签到</button>
        </section>`;

  const pageScriptBody = `
      let selectedPhotoDataUrl = '';
      const workCanvas = document.getElementById('workCanvas');
      const ctx = workCanvas.getContext('2d', { willReadFrequently: true });
      const photoFileInput = document.getElementById('photoFileInput');
      const photoPreview = document.getElementById('photoPreview');
      const photoSubmitBtn = document.getElementById('photoSubmitBtn');

      if (/MicroMessenger/i.test(navigator.userAgent)) {
        const noticeEl = document.getElementById('wechatNotice');
        if (noticeEl) noticeEl.classList.add('show');
      }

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
  `;

  return renderHelperPageShell({
    task,
    nonce,
    workAreaHtml,
    includeCanvas: true,
    showWechatNotice: true,
    pageScriptBody,
  });
}
