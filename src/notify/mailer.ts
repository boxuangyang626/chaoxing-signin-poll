import nodemailer from 'nodemailer';

export type MailAlertLevel = 'success' | 'error' | 'warn' | 'info';

function escapeHtml(value: string): string {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function inferAlertLevel(subject?: string, explicitLevel?: MailAlertLevel): MailAlertLevel {
  if (explicitLevel) return explicitLevel;
  const text = String(subject || '');
  if (text.includes('失败') || text.includes('异常') || text.includes('过期')) return 'error';
  if (text.includes('需同学') || text.includes('需手动') || text.includes('警告')) return 'warn';
  if (text.includes('成功')) return 'success';
  return 'info';
}

const ALERT_THEMES: Record<MailAlertLevel, { badge: string; bg: string; border: string; accent: string }> = {
  success: {
    badge: '签到成功',
    bg: '#f0fdf4',
    border: '#bbf7d0',
    accent: '#15803d',
  },
  error: {
    badge: '签到失败 · 请立即手动补签',
    bg: '#fef2f2',
    border: '#fecaca',
    accent: '#dc2626',
  },
  warn: {
    badge: '需要处理',
    bg: '#fffbeb',
    border: '#fde68a',
    accent: '#d97706',
  },
  info: {
    badge: '签到提醒',
    bg: '#f5f5f7',
    border: '#e5e5ea',
    accent: '#0071e3',
  },
};

export interface EmailRenderInput {
  aid: string;
  uid: string;
  realname: string;
  status: string | null;
  subject?: string;
  level?: MailAlertLevel;
  hint?: string;
  actionUrl?: string;
  actionLabel?: string;
  actionHint?: string;
}

export function renderEmailPayload(args: EmailRenderInput): {
  subject: string;
  level: MailAlertLevel;
  html: string;
} {
  const { uid, realname, aid, status, subject, level, hint, actionUrl, actionLabel, actionHint } = args;
  const resolvedSubject = subject || '服务器签到反馈';
  const resolvedLevel = inferAlertLevel(resolvedSubject, level);
  const theme = ALERT_THEMES[resolvedLevel];
  const safeSubject = escapeHtml(resolvedSubject);
  const safeAid = escapeHtml(aid);
  const safeUid = escapeHtml(uid);
  const safeName = escapeHtml(realname);
  const safeStatus = escapeHtml(status || '');

  const hintHtml = hint
    ? `<div style="margin-top:14px;padding:12px 14px;border-radius:10px;background:${theme.bg};border:1px solid ${theme.border};color:${theme.accent};font-size:13px;line-height:1.6;">
        ${escapeHtml(hint)}
      </div>`
    : '';

  const actionHtml = actionUrl
    ? `<div style="margin-top:14px;padding:14px 16px;border-radius:12px;background:#f5f5f7;border:1px solid #e5e5ea;">
        <p style="margin:0 0 10px;font-size:14px;color:#111111;"><strong>转发给教室同学代签（一次性安全链接，15分钟有效）：</strong></p>
        <p style="margin:0 0 10px;"><a href="${escapeHtml(actionUrl)}" style="display:inline-block;padding:10px 18px;border-radius:10px;background:#0071e3;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;">${escapeHtml(actionLabel || '打开代签页面')}</a></p>
        <p style="margin:0;font-size:13px;color:#555555;word-break:break-all;">可长按复制转发：${escapeHtml(actionUrl)}</p>
        ${actionHint ? `<p style="margin:8px 0 0;font-size:12px;color:#888888;">${escapeHtml(actionHint)}</p>` : ''}
      </div>`
    : '';

  const html = `<div style="max-width:560px;margin:0 auto;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;color:#1d1d1f;">
    <div style="padding:14px 16px;border-radius:12px;background:${theme.bg};border:1px solid ${theme.border};margin-bottom:14px;">
      <div style="font-size:12px;font-weight:700;color:${theme.accent};letter-spacing:0.3px;">${theme.badge}</div>
      <div style="margin-top:4px;font-size:17px;font-weight:700;color:#1d1d1f;">${safeSubject}</div>
    </div>
    <table cellpadding="8" cellspacing="0" style="width:100%;border-collapse:collapse;font-size:13px;border:1px solid #e5e5ea;border-radius:10px;overflow:hidden;">
      <tbody>
        <tr style="border-bottom:1px solid #e5e5ea;"><td style="width:88px;background:#f5f5f7;color:#6e6e73;font-weight:600;">结果详情</td><td style="color:${resolvedLevel === 'error' ? '#dc2626' : '#1d1d1f'};font-weight:${resolvedLevel === 'error' ? '600' : '400'};word-break:break-all;">${safeStatus}</td></tr>
        <tr style="border-bottom:1px solid #e5e5ea;"><td style="background:#f5f5f7;color:#6e6e73;font-weight:600;">活动 ID</td><td>${safeAid}</td></tr>
        <tr style="border-bottom:1px solid #e5e5ea;"><td style="background:#f5f5f7;color:#6e6e73;font-weight:600;">账号姓名</td><td>${safeName}</td></tr>
        <tr><td style="background:#f5f5f7;color:#6e6e73;font-weight:600;">用户 UID</td><td>${safeUid}</td></tr>
      </tbody>
    </table>
    ${hintHtml}
    ${actionHtml}
  </div>`;

  return {
    subject: resolvedSubject,
    level: resolvedLevel,
    html,
  };
}

export function sendEmail(args: EmailRenderInput & { mailing: MailConfig }): Promise<boolean> {
  const { mailing } = args;
  const transporter = nodemailer.createTransport({
    host: mailing.host,
    port: mailing.port,
    secure: mailing.ssl,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
    auth: {
      user: mailing.user,
      pass: mailing.pass,
    },
  });

  const rendered = renderEmailPayload(args);

  return new Promise((resolve) => {
    transporter.sendMail(
      {
        from: `"CLI" <${mailing.user}>`,
        to: mailing.to,
        subject: rendered.subject,
        html: rendered.html,
      },
      (err, info: any) => {
        transporter.close();
        if (err) {
          console.error('[邮件推送失败]', err.message);
          resolve(false);
          return;
        }
        if (!info || typeof info !== 'object') {
          resolve(false);
          return;
        }
        const responseStr = typeof info.response === 'string' ? info.response.trim() : '';
        const hasAccepted = Array.isArray(info.accepted);
        if (!responseStr && !hasAccepted) {
          resolve(false);
          return;
        }
        if (responseStr && !/\b250\b/.test(responseStr)) {
          console.error('[邮件推送未被 SMTP 250 受理]', responseStr);
          resolve(false);
          return;
        }
        if (hasAccepted && info.accepted.length === 0) {
          console.error('[邮件推送无有效接收方]');
          resolve(false);
          return;
        }
        resolve(true);
      }
    );
  });
}
