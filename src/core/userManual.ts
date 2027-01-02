export type ManualJumpTarget = 'overview' | 'quick' | 'records' | 'schedule' | 'config' | 'assistant';

export interface ReleaseNoteItem {
  version: string;
  date: string;
  title: string;
  summary: string;
  highlights: string[];
}

export interface ManualStepItem {
  title: string;
  detail: string;
  tip?: string;
  actionLabel?: string;
  actionTarget?: ManualJumpTarget;
}

export interface ManualSection {
  id: string;
  title: string;
  subtitle: string;
  items: ManualStepItem[];
}

export interface UserManualPayload {
  ok: true;
  currentVersion: string;
  latestRelease: ReleaseNoteItem;
  releases: ReleaseNoteItem[];
  guideSections: ManualSection[];
}

export const RELEASE_NOTES: ReleaseNoteItem[] = [
  {
    version: 'v7.2.2',
    date: '2027-01-02',
    title: '一键更新全面提速 + 彻底修复更新后 429 自锁',
    summary: '手机点更新更快了，升级完旧页面不再把自己误封成白屏 429。',
    highlights: [
      '彻底修复更新后 429 自锁：旧登录凭证失效时，前端立刻停止自动刷接口和重连并跳回重新验证令牌；服务端对同一死凭证短时间并发请求只记 1 次并自动清掉死凭证，外部暴力猜解防线丝毫不降级。',
      '首页限流页告别裸英文：如果真的触发 429 临时保护，打开首页会看到清楚的苹果风倒计时提示页，不再白屏显示一串英文代码。',
      '一键更新大幅提速：依赖文件没变化时自动跳过重复安装（变化时依然严格校验锁文件），打包改成主内核极速并行构建，启动检测改成端口秒探就绪，通常几秒就能升级完。',
    ],
  },
  {
    version: 'v7.2.1',
    date: '2027-01-02',
    title: '阶段 0 第一批安全加固与学业雷达准确性大修',
    summary: '彻底堵住备份中途损坏、弱口令、令牌泄露、假送达冷却、断网清缓存和作业漏报/重复提醒问题。',
    highlights: [
      '备份搬家更稳更安全：恢复前先全量校验所有文件和内容，写入一半出错会自动完整回滚不留半截数据；新导出强制 12 位以上强口令并拦截常见弱口令，同时完全兼容老版本 6 位旧备份解密恢复。',
      '作业/考试截止雷达更准：多账号同课同作业不再互相覆盖；带 Z 或时区偏移的截止时间按真实时区计算不再早 8 小时；没有编号或同课重名的作业稳定区分不重复提醒；标题里带“已完成/已提交/已结束”但实际未交的作业不再被漏报。',
      '登录会话与提醒送达更可靠：按设备独立会话支持单独撤销，快捷指令改用权限受限的专用令牌，日志不再打印明文口令；推送服务商真正受理才进入冷却，没发出去自动排队补发；更新脚本严格校验依赖锁文件。',
    ],
  },
  {
    version: 'v7.2.0',
    date: '2027-01-01',
    title: '内置小白手把手说明书 + 大白话更新通告',
    summary: '刚上手也能 5 分钟把所有功能配齐，以后每次升级直接告诉你新加了啥好用功能。',
    highlights: [
      '顶栏和设置页新增「说明」入口，里面把 5 分钟开荒、6 种签到怎么用、隐藏省心技巧和常见故障急救都写成了大白话，点按钮还能直接跳到对应设置项。',
      '新增「大白话更新通告」：以后每次更新完重新打开页面，顶部会自动提示一次本次新加了什么好用的东西，不再只显示看不懂的英文记录。',
      '更新检查卡片也会优先把新版本的变化翻译成大白话，更新前一眼看懂值不值得升级。',
    ],
  },
  {
    version: 'v7.1.1',
    date: '2027-01-01',
    title: '悬浮球可以随便拖了 + 手机一键更新重启',
    summary: '告别挡字烦恼，以后升级再也不用打开云电脑黑框敲命令。',
    highlights: [
      '右下角的「向导助手」小球现在可以按住拖到屏幕左右任意位置；5 秒不点它会自动贴边变小、变透明，完全不挡屏幕；想彻底收起来，点抽屉右上角「隐藏球」，顶栏会留一个「向导」按钮随时叫回来。',
      '设置页最上方新增「云端版本与一键更新」：手机上直接点「检查更新」和「一键拉取并重启」，15 到 30 秒自动升级完，不会动你的账号和课表。',
      '更新日志自动隐藏私密口令，升级失败也会自动解锁按钮，不会卡死。',
    ],
  },
  {
    version: 'v7.1.0',
    date: '2026-12-31',
    title: '内置向导助手 + 万能投递箱',
    summary: '不用自己满屏找设置入口，把东西直接扔进助手聊天框，它帮你认出来并自动填好。',
    highlights: [
      '右下角新增「向导助手」：不知道下一步该干嘛时点开它，会直接告诉你当前还差哪一步没配好。',
      '支持直接丢文件或文字进去：课表文件、课表截图、提醒链接、教室坐标、自拍照、二维码截图、备份文件都能自动识别并预览，你点确认它就帮你保存好，填错了还能一键撤销。',
      '国内免代理 AI 可选接入（智谱清言等免费额度），不填任何钥匙也能用绝大部分功能。',
    ],
  },
  {
    version: 'v7.0.0',
    date: '2026-12-30',
    title: '拍照识课表 + 作业截止提醒 + 30 秒加密搬家',
    summary: '覆盖从上课签到、随堂测验提醒到换机器备份的全套日常场景。',
    highlights: [
      '支持把学校课表导出成文件或直接截图导入，自动识别单双周和上课时间。',
      '新增作业/考试截止提醒和随堂测验/抢答强提醒（只提醒不替你乱交卷），以及分课程出勤统计表。',
      '新增一键加密备份功能：换新云电脑时上传备份文件输入自己设的口令，30 秒把账号、课表、位置和记录全部还原。',
    ],
  },
];

export const USER_GUIDE_SECTIONS: ManualSection[] = [
  {
    id: 'quickstart',
    title: '一、新手 5 分钟上手（只做这 4 步就能用）',
    subtitle: '第一次打开别被满屏按钮吓到，按顺序做完下面 4 件事，平时就基本不用管它了。',
    items: [
      {
        title: '第 1 步：登录你的学习通账号',
        detail: '打开「设置」，找到「超星账号登录」，输入手机号和密码点「登录并同步课程」。看到总览页显示「在线」且拉出了你的课程列表，第一步就成了。',
        tip: '密码只用来换取登录凭证，不会明文存下来；以后凭证过期了回来重新点一次就行。',
        actionLabel: '去登录超星账号',
        actionTarget: 'config',
      },
      {
        title: '第 2 步：把手机提醒接上（强烈建议）',
        detail: '苹果手机去商店装一个免费的 Bark 软件，打开复制里面的链接，直接发给右下角「向导助手」（或去设置页粘贴）。这样签成功了、或者遇到需要你点一下的手势/二维码签到，手机会立刻弹窗叫你。',
        tip: '如果你懒得找框，把整条 Bark 链接直接丢给右下角「向导助手」，它会自动帮你提取钥匙并保存，还能发一条测试消息。',
        actionLabel: '找向导助手一键绑提醒',
        actionTarget: 'assistant',
      },
      {
        title: '第 3 步：导入课表，并打开「只按课表扫」',
        detail: '把学校课表导出的 .ics 文件（或课表截图）直接扔给「向导助手」，或者去「课表与联动」里导入。导入后把「严格按课表扫课」打开，同时去设置页勾选本学期还在上的课。',
        tip: '这一步最关键！打开之后，没课的时间它完全休息、零请求，只有上课前 10 分钟到课后 5 分钟才干活，几乎不会被超星限制。',
        actionLabel: '去导入课表',
        actionTarget: 'schedule',
      },
      {
        title: '第 4 步：核对状态，以后躺平就行',
        detail: '回到「总览」页，看到账号在线、下次上课倒计时正常跳动，就全部配好了。平时上课前它会自己醒来盯签到，签完自动给你发手机通知。',
        actionLabel: '回总览看状态',
        actionTarget: 'overview',
      },
    ],
  },
  {
    id: 'sign-types',
    title: '二、遇到 6 种不同签到怎么接招',
    subtitle: '老师发的不同签到，有的全自动搞定，有的需要你提前存个素材或花 5 秒点一下。',
    items: [
      {
        title: '1. 普通签到 / 手势签到 / 签到码签到',
        detail: '普通签到和大部分手势签到会自动完成。如果老师开了必须填数字码或特殊手势，手机会立刻收到推送，点进「快捷签」输入数字或画一下手势，3 秒搞定。',
        actionLabel: '打开快捷签',
        actionTarget: 'quick',
      },
      {
        title: '2. 位置签到（定位打卡）',
        detail: '如果老师划了教室范围，系统会优先自动用老师设的中心点打卡；万一老师没给范围，系统会依次用你提前存好的「位置坐标预设」。建议把常去的 1 到 2 栋教学楼经纬度提前存进设置页（直接把经纬度发给向导助手也能存）。',
        actionLabel: '去存教学楼位置',
        actionTarget: 'config',
      },
      {
        title: '3. 二维码签到（最怕过期快）',
        detail: '同学在群里发了签到二维码截图？保存图片后，直接点「快捷签 -> 上传二维码截图」，或者直接把截图扔给右下角「向导助手」，它会自动识别二维码并立刻帮你补签。',
        tip: '二维码一般 10 秒到 60 秒就过期，拿到截图直接往里丢最快。',
        actionLabel: '去传二维码截图',
        actionTarget: 'quick',
      },
      {
        title: '4. 拍照签到 / 人脸识别签到',
        detail: '提前把一张清晰正面自拍（人脸用）或教室/课本图（拍照用）发给右下角「向导助手」，按提示存成底图。以后触发拍照或人脸签到时会自动用你存好的图完成，不用每次现拍。',
        actionLabel: '去存自拍或底图',
        actionTarget: 'assistant',
      },
    ],
  },
  {
    id: 'pro-tips',
    title: '三、5 个用起来超爽的隐藏省心功能',
    subtitle: '配完基础功能后，把下面几个顺手用上，体验直接拉满。',
    items: [
      {
        title: '1. 懒人神器：右下角「向导助手」万能投递',
        detail: '不用记住每个设置在哪个页面！不管是课表文件、提醒链接、教室坐标、自拍照、二维码截图还是备份文件，直接点右下角小球丢进去，它会自己认出来给你预览，你点确认就填好了，弄错了还能点「撤销上次」。',
        tip: '觉得小球挡字？按住它可以随便拖到左右边，5 秒不动会自动半透明躲边上，也可以在抽屉右上角点「隐藏球」收进顶栏。',
        actionLabel: '立刻试试向导助手',
        actionTarget: 'assistant',
      },
      {
        title: '2. 临时调课/补课：一键「立即扫描」或「保活 45 分钟」',
        detail: '如果今天临时换了上课时间（课表里没写），打开「快捷签」点一下「课中保活 45 分钟」或「立即扫描」，就会马上进入盯梢状态，不怕漏签。',
        actionLabel: '去快捷签唤醒',
        actionTarget: 'quick',
      },
      {
        title: '3. 作业/考试截止提醒 + 随堂测验强提醒',
        detail: '在设置页打开「学业截止提醒」后，快到期的超星作业和考试会提前发手机提醒；上课突然冒出随堂测验或抢答也会立刻弹窗叫你（放心，绝不会乱替你交卷）。',
        actionLabel: '去开作业提醒',
        actionTarget: 'config',
      },
      {
        title: '4. 换云电脑不重配：30 秒加密搬家',
        detail: '在「设置 -> 加密快照一键迁机」里自己设一个 12 位以上强口令，点「一键加密导出快照」存到手机里。以后换新机器时上传这个文件、输同一个口令，账号、课表、位置和记录 30 秒原样复活（老备份的 6 位旧口令仍可正常恢复）。',
        actionLabel: '去导出加密备份',
        actionTarget: 'config',
      },
      {
        title: '5. 以后升级不用开电脑：手机一键更新',
        detail: '在「设置」最上方点「检查更新」，看到有新版本和大白话介绍，直接点「一键拉取并重启」，等 15 到 30 秒页面自动刷新就升好了，你的账号和课表原封不动。',
        actionLabel: '去检查有没有新版',
        actionTarget: 'config',
      },
    ],
  },
  {
    id: 'faq',
    title: '四、翻车急救速查（遇到问题看这里）',
    subtitle: '常见小毛病基本 10 秒就能自己修好，不用慌。',
    items: [
      {
        title: '问：升级后打开页面提示需要新令牌，旧令牌失效怎么办？',
        detail: '为了堵住老版本共用钥匙的安全隐患，首次升级会自动作废旧启动令牌、旧登录状态、旧过渡令牌和旧快捷指令令牌（后续普通重启不会再反复作废）。日志不会打印明文令牌，请按下面方法安全拿到新令牌：云端在网页终端运行 bash scripts/instabox-start.sh urls，直接点第 1 条链接打开；电脑本地则打开 data/dashboard-token.txt 查看（仅自己可读）。如果在 instabox.env 或环境变量里手工写过旧 DASHBOARD_ACCESS_TOKEN，记得一起删掉或改成新值。',
      },
      {
        title: '问：为什么上课了它一直没动静？',
        detail: '先看 3 件事：① 总览页账号是不是「离线/过期」（去设置重登一下）；② 课表里有没有把这门课的时间配进去、开学第一周日期对不对；③ 临时调课的话，直接点「快捷签 -> 立即扫描」或「课中保活 45 分钟」。',
        actionLabel: '去快捷签点立即扫描',
        actionTarget: 'quick',
      },
      {
        title: '问：提示「频繁/限流」怎么办？',
        detail: '多半是没开「只按课表扫」，或者把已经结课的旧课也勾在扫描列表里了。去「课表与联动」打开「严格按课表扫课」，再去「设置 -> 本学期课程白名单」只勾本学期还在上的课，过几分钟就自动恢复。',
        actionLabel: '去勾选本学期课程',
        actionTarget: 'config',
      },
      {
        title: '问：手机一直收不到推送通知？',
        detail: '去设置页确认「启用 Bark 推送」已经打开、钥匙填的是纯字符串（没有多出斜杠或汉字），或者把完整 Bark 链接丢给右下角「向导助手」让它自动清洗并测发一条。',
        actionLabel: '找向导助手测发提醒',
        actionTarget: 'assistant',
      },
      {
        title: '问：我不知道自己还漏了哪项配置，怎么查？',
        detail: '直接点开右下角「向导助手」，顶部进度条和体检卡片会直接告诉你还缺什么，很多问题点一下卡片上的按钮就能自动修好；或者去「设置」最下面点「一键运行自检」。',
        actionLabel: '打开向导助手体检',
        actionTarget: 'assistant',
      },
    ],
  },
];

export function getLatestReleaseNote(): ReleaseNoteItem {
  return RELEASE_NOTES[0];
}

export function getUserManualPayload(currentVersion: string): UserManualPayload {
  return {
    ok: true,
    currentVersion,
    latestRelease: getLatestReleaseNote(),
    releases: RELEASE_NOTES,
    guideSections: USER_GUIDE_SECTIONS,
  };
}

export function humanizeCommitSummaries(commits: string[]): string[] {
  const out: string[] = [];
  for (const raw of commits) {
    const line = String(raw || '').trim();
    if (!line) continue;
    const withoutHash = line.replace(/^[0-9a-f]{6,12}\s+/i, '').trim();
    if (!withoutHash) continue;

    // 匹配已知版本标签，直接展开该版本的大白话亮点
    const verMatch = withoutHash.match(/v\d+\.\d+\.\d+/i);
    if (verMatch) {
      const matched = RELEASE_NOTES.find(
        (r) => r.version.toLowerCase() === verMatch[0].toLowerCase()
      );
      if (matched) {
        out.push(`${matched.version}：${matched.title}（${matched.summary}）`);
        continue;
      }
    }

    const friendly = withoutHash
      .replace(/^feat(\([^)]+\))?:\s*/i, '新增功能：')
      .replace(/^fix(\([^)]+\))?:\s*/i, '问题修复：')
      .replace(/^docs(\([^)]+\))?:\s*/i, '说明书更新：')
      .replace(/^refactor(\([^)]+\))?:\s*/i, '体验优化：')
      .replace(/^perf(\([^)]+\))?:\s*/i, '速度优化：')
      .replace(/^chore(\([^)]+\))?:\s*/i, '日常维护：')
      .replace(/draggable auto-hide assistant fab/gi, '向导悬浮球支持自由拖动与自动贴边隐藏')
      .replace(/one-click cloud self-updater/gi, '手机端云端一键更新重启')
      .replace(/built-in guide assistant/gi, '内置向导助手')
      .replace(/universal intake with undo/gi, '万能投递箱与一键撤销')
      .replace(/unified domestic AI provider/gi, '国内免代理 AI 接入');

    out.push(friendly);
  }
  return out;
}
