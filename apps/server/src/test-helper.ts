import { blue, green, red, yellow } from 'kolorist';
import { getJsonObject } from './utils/file';
import { SignHelperServer } from './utils/helperServer';
import { sendEmail } from './utils/mailer';

(async function main() {
  const helperServer = new SignHelperServer();
  const ok = await helperServer.start();
  if (!ok) {
    console.log(red(`无法启动代签联调服务（端口 ${helperServer.getPort()} 可能被占用，请先关闭正在运行的 pnpm poll）`));
    process.exit(1);
  }

  console.log(blue('正在自动启动 cpolar 获取公网 HTTPS 地址（通常需 10～15 秒，最多等待 30 秒）...'));
  await helperServer.startCpolarTunnel(30000);

  let savedMailing: MailConfig | undefined;
  let savedUid = 'DEMO';
  let savedName = '联调演练';
  try {
    const user = getJsonObject('configs/storage.json')?.users?.[0];
    if (user?.mailing?.enabled) {
      savedMailing = user.mailing;
      savedUid = user.params?._uid || 'DEMO';
      savedName = user.phone || '联调演练';
    }
  } catch {
    // 忽略读取失败
  }

  const taskInfo = helperServer.createTask({
    kind: 'qr',
    activeId: 'DEMO-QR-001',
    title: '联调演练二维码签到',
    signType: '二维码签到',
    isDemo: true,
    ttlMs: 30 * 60 * 1000,
    onSignQR: async (enc: string) => {
      const msg = `演练成功！电脑已收到二维码参数 enc=${enc}（不会提交真实超星签到）`;
      console.log(green(`\n✔ [收到手机扫码回调] ${msg}\n`));
      if (savedMailing) {
        await sendEmail({
          aid: 'DEMO-QR-001',
          uid: savedUid,
          realname: savedName,
          subject: '【联调成功】手机扫码代签已跑通',
          status: msg,
          mailing: savedMailing,
        });
      }
      return { ok: true, message: msg };
    },
  });

  const demoQrUrl = `http://127.0.0.1:${helperServer.getPort()}/demo-qr?token=${taskInfo.token}`;
  const endpoint = helperServer.getPublicEndpoint();

  console.log(green('\n=== 代签全链路联调演练服务已启动 ==='));
  console.log(blue(`1) 电脑浏览器打开模拟教室大屏二维码：${demoQrUrl}`));
  console.log(blue(`2) 手机打开扫码代签链接：${taskInfo.url}`));
  if (endpoint.isPublic) {
    console.log(green(`   已自动识别公网入口（来源：${endpoint.source}），可用手机 4G/5G 直接测试！`));
  } else {
    console.log(
      yellow(
        `   当前未检测到公网穿透（cpolar），链接为局域网地址；请另开窗口启动 cpolar 指向端口 ${helperServer.getPort()} 后重新运行本命令。`
      )
    );
  }

  if (savedMailing) {
    console.log(blue(`3) 正在同步发送演练链接到邮箱 ${savedMailing.to} ...`));
    const mailOk = await sendEmail({
      aid: 'DEMO-QR-001',
      uid: savedUid,
      realname: savedName,
      subject: '【联调演练】点击测试同学扫码代签链接',
      status: '这是一封联调测试邮件，可转发链接给手机测试摄像头扫码回传。',
      mailing: savedMailing,
      actionUrl: taskInfo.url,
      actionLabel: '打开扫码代签演练页',
      actionHint: endpoint.isPublic
        ? '若微信内点开被拦截，请点右上角 ··· 选择「在浏览器打开」后对准电脑上的模拟二维码扫码。'
        : '提示：尚未检测到公网穿透，请先启动 cpolar 后再测 4G/5G 访问。',
    });
    if (mailOk) {
      console.log(green('   ✔ 演练邮件已发送，请去 QQ 邮箱点开链接测试！'));
    } else {
      console.log(yellow('   ! 演练邮件发送失败（若开着节点请关掉节点再试），也可直接复制上面第 2 条链接发手机测试。'));
    }
  }

  console.log(yellow('\n等待手机扫码提交中，测试完成后按 Ctrl+C 退出...\n'));

  process.on('SIGINT', () => {
    helperServer.stop();
    console.log(yellow('\n已停止联调演练服务。'));
    process.exit(0);
  });
})();
