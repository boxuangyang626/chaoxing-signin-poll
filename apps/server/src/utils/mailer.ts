import nodemailer from 'nodemailer';
import { request } from './request';

export function sendEmail(args: {
  aid: string;
  uid: string;
  realname: string;
  status: string | null;
  mailing: MailConfig;
  subject?: string;
  actionUrl?: string;
  actionLabel?: string;
  actionHint?: string;
}): Promise<boolean> {
  const { uid, realname, aid, status, mailing, subject, actionUrl, actionLabel, actionHint } = args;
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

  const actionHtml = actionUrl
    ? `<div style="margin-top:16px;padding:14px 16px;border-radius:12px;background:#f5f5f7;border:1px solid #e5e5ea;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;">
        <p style="margin:0 0 10px;font-size:14px;color:#111111;"><strong>转发给教室同学代签（一次性安全链接，15分钟有效）：</strong></p>
        <p style="margin:0 0 10px;"><a href="${actionUrl}" style="display:inline-block;padding:10px 18px;border-radius:10px;background:#0071e3;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;">${actionLabel || '打开代签页面'}</a></p>
        <p style="margin:0;font-size:13px;color:#555555;word-break:break-all;">可长按复制转发：${actionUrl}</p>
        ${actionHint ? `<p style="margin:8px 0 0;font-size:12px;color:#888888;">${actionHint}</p>` : ''}
      </div>`
    : '';

  return new Promise((resolve) => {
    transporter.sendMail(
      {
        from: `"CLI" <${mailing.user}>`,
        to: mailing.to,
        subject: subject || '服务器签到反馈',
        html: `<table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse;"><thead><tr><th>aid</th><th>uid</th><th>name</th><th>status</th></tr></thead><tbody><tr><td>${aid}</td><td>${uid}</td><td>${realname}</td><td>${status}</td></tr></tbody></table>${actionHtml}`,
      },
      (err) => {
        if (err) {
          console.error('[邮件推送失败]', err.message);
          transporter.close();
          resolve(false);
          return;
        }
        transporter.close();
        resolve(true);
      }
    );
  });
}

interface PushPlusType {
  token: string;
  title?: string;
  content: string;
  template?: 'html' | 'txt' | 'json' | 'markdown';
  channel?: 'wechat' | 'webhook' | 'mail' | 'sms';
}

export const pushplusSend = (args: PushPlusType) => {
  return request(
    'http://www.pushplus.plus/send',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
    },
    args
  );
};
