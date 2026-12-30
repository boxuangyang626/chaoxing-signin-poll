import { blue, green, red } from 'kolorist';
import { sendEmail } from './notify/mailer';
import { getJsonObject } from './utils/file';

(async function main() {
  const data = getJsonObject('configs/storage.json');
  const user = data?.users?.[0];

  if (!user) {
    console.log(red('未找到本地缓存账号，请先运行 pnpm poll 登录并配置邮箱。'));
    process.exit(1);
  }

  if (!user.mailing?.enabled) {
    console.log(red('当前本地配置未启用邮件推送（mailing.enabled = false）。'));
    process.exit(1);
  }

  console.log(
    blue(
      `正在测试邮件推送：${user.mailing.host}:${user.mailing.port} (SSL=${user.mailing.ssl}) -> ${user.mailing.to}`
    )
  );

  const ok = await sendEmail({
    aid: 'TEST-MAIL',
    uid: user.params?._uid || 'unknown',
    realname: user.phone || '测试账号',
    subject: '【测试成功】超星定时轮询自动签到邮件提醒',
    status: '这是一封测试邮件：QQ邮箱 SMTP 推送与动态标题已正常工作！',
    mailing: user.mailing,
  });

  if (ok) {
    console.log(green('✔ 测试邮件发送成功，请去 QQ 邮箱检查是否收到！'));
    process.exit(0);
  } else {
    console.log(red('✖ 测试邮件发送失败，请检查上方报错信息（关掉节点后再试，或核对 QQ 邮箱授权码）。'));
    process.exit(1);
  }
})();
