import {
  ACTIVELIST,
  CHAT_GROUP,
  CHECK_SIGN_CODE,
  PPTACTIVEINFO,
  PRESIGN,
  SIGN_DETAIL,
  WEIXIN_PRESIGN,
} from '../configs/api';
import {
  buildChaoxingWebViewUserAgent,
  buildWebViewDocumentHeaders,
  buildWebViewXhrHeaders,
  getOrCreateDeviceProfile,
  resolveAccountKey,
} from '../utils/chaoxingProtocol';
import { cookieSerialize, request } from '../utils/request';

export type PreSignStatus = 'READY' | 'ALREADY_SIGNED' | 'EXPIRED' | 'NO_PERMISSION' | 'FORBIDDEN';

const SIGNED_STATUSES = new Set([1, 2, 3, 9]);
const PRIMARY_ATTEND_STATUS_PATTERN = /"primaryAttend"\s*:\s*\{[^{}]*?"status"\s*:\s*(\d+)/;
const SIGN_STATUS_PATTERN = /signstatus\s*=\s*(\d+)/;
const WEIXIN_SIGN_CODE_PATTERN = /id="signCode"\s+value="([^"]+)"/;

export type CourseActivitiesResult =
  | { status: 'ok'; activities: Activity[] }
  | { status: 'empty'; activities: [] }
  | { status: 'rate_limited'; activities: [] }
  | { status: 'auth_failed'; activities: [] };

/**
 * 返回一个签到信息对象 {activeId, name, courseId, classId, otherId}
 * @param {{courseId:string, classId:string}[]} courses
 */
export const traverseCourseActivity = async (args: BasicCookie & { courses: CourseType[] }): Promise<string | Activity> => {
  console.log('正在查询有效签到活动，等待时间视网络情况而定...');
  const { courses, ...cookies } = args;
  if (!Array.isArray(courses) || courses.length === 0) {
    console.log('未检测到有效签到活动！');
    return 'NoActivity';
  }

  const batchSize = 5;
  for (let i = 0; i < courses.length; i += batchSize) {
    const batch = courses.slice(i, i + batchSize);
    const results = await Promise.all(
      batch.map((course) =>
        getCourseActivities({ course, ...cookies }).catch(() => ({ status: 'empty' as const, activities: [] as Activity[] }))
      )
    );
    for (const res of results) {
      if (res.status === 'ok' && res.activities.length > 0) {
        return res.activities[0];
      }
    }
  }

  console.log('未检测到有效签到活动！');
  return 'NoActivity';
};

/**
 * 获取单门课程当前全部有效未签活动（结构化返回，正常无活动不抛异常）
 */
export const getCourseActivities = async (
  args: BasicCookie & { course: CourseType; skipActiveIds?: Set<string> | string[] }
): Promise<CourseActivitiesResult> => {
  const { course, skipActiveIds, ...cookies } = args;
  const skipSet = skipActiveIds
    ? (skipActiveIds instanceof Set ? skipActiveIds : new Set(skipActiveIds.map((id) => String(id))))
    : null;

  const result = await request(
    `${ACTIVELIST.URL}?fid=0&courseId=${course.courseId}&classId=${course.classId}&_=${new Date().getTime()}`,
    {
      headers: {
        Cookie: cookieSerialize(cookies),
      },
      userKey: resolveAccountKey(cookies),
    }
  );

  const rawBody = String(result.data || '');
  const lowerBody = rawBody.toLowerCase();
  if (
    result.statusCode === 302 ||
    result.statusCode === 401 ||
    result.statusCode === 403 ||
    lowerBody.includes('<html') ||
    lowerBody.includes('<!doctype') ||
    lowerBody.includes('passport2.chaoxing.com')
  ) {
    return { status: 'auth_failed', activities: [] };
  }

  let data: any;
  try {
    data = JSON.parse(rawBody);
  } catch {
    return { status: 'empty', activities: [] };
  }

  if (data?.data === null || data?.data === undefined) {
    console.log('请求似乎有些频繁，获取数据为空!');
    return { status: 'rate_limited', activities: [] };
  }

  const activeList: any[] = Array.isArray(data.data.activeList) ? data.data.activeList : [];
  const now = Date.now();
  const matched: Activity[] = [];

  for (const item of activeList) {
    if (!item || Number(item.status) !== 1) continue;
    // 仅匹配签到类活动（activeType === 2），避免把随堂测验/投票/抢答误判为普通签到
    if (item.activeType !== undefined && item.activeType !== null && Number(item.activeType) !== 2) continue;
    if (item.otherId === undefined || item.otherId === null || String(item.otherId).trim() === '') continue;
    const otherId = Number(item.otherId);
    if (Number.isNaN(otherId) || otherId < 0 || otherId > 5) continue;
    // 活动开始超过两小时则忽略
    if (item.startTime && (now - Number(item.startTime)) / 1000 >= 7200) continue;

    const activeId = String(item.id);
    if (skipSet?.has(activeId)) continue;

    console.log(`检测到活动：${item.nameOne}`);
    matched.push({
      activeId,
      name: item.nameOne,
      courseId: course.courseId,
      classId: course.classId,
      otherId,
    });
  }

  if (matched.length === 0) {
    return { status: 'empty', activities: [] };
  }
  return { status: 'ok', activities: matched };
};

/**
 * 根据 activeId 请求获得签到信息（非 JSON 时安全返回 null）
 */
export const getPPTActiveInfo = async ({ activeId, ...cookies }: BasicCookie & { activeId: string }) => {
  const result = await request(`${PPTACTIVEINFO.URL}?activeId=${activeId}`, {
    headers: {
      Cookie: cookieSerialize(cookies),
    },
    userKey: resolveAccountKey(cookies),
  });

  try {
    const parsed = JSON.parse(String(result.data || ''));
    return parsed?.data ?? null;
  } catch {
    return null;
  }
};

/**
 * 新版预签到请求（对齐 ChaoxingSigner.kt）：
 * 走 POST /newsign/preSign（由 request.ts 自动经 data-xxt.aichaoxing.com 域前置），
 * 移除已被官方废弃的 analysis / analysis2 请求，并解析预签状态
 */
export const preSign = async (
  args: BasicCookie & { activeId: string; courseId: string; classId: string; ext?: string }
): Promise<PreSignStatus> => {
  const { activeId, classId, courseId, ext = '', ...cookies } = args;
  const accountKey = resolveAccountKey(cookies);
  const query = new URLSearchParams({
    courseId: String(courseId || '0'),
    classId: String(classId || '0'),
    activePrimaryId: String(activeId || ''),
    general: '1',
    sys: '1',
    ls: '1',
    appType: '15',
    uid: String(cookies._uid || cookies.UID || ''),
    isTeacherViewOpen: '0',
    ut: 's',
  });

  const res = await request(
    `${PRESIGN.URL}?${query.toString()}`,
    {
      method: 'POST',
      headers: buildWebViewDocumentHeaders(accountKey, {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Origin: 'null',
        Cookie: cookieSerialize(cookies),
      }),
      userKey: accountKey,
    },
    `ext=${encodeURIComponent(ext)}`
  );

  const body = String(res.data || '');
  console.log(`[预签]已请求 (route=${res.routedVia || 'direct'}, code=${res.statusCode || 200})`);

  if (res.statusCode === 403) {
    return 'FORBIDDEN';
  }
  if (res.statusCode === 302 || body.includes('校验失败，未查询到活动数据')) {
    return 'NO_PERMISSION';
  }
  if (body.includes('下次早点哦')) {
    return 'EXPIRED';
  }

  const primaryMatch = body.match(PRIMARY_ATTEND_STATUS_PATTERN) || body.match(SIGN_STATUS_PATTERN);
  if (primaryMatch && primaryMatch[1]) {
    const statusNum = Number(primaryMatch[1]);
    if (SIGNED_STATUSES.has(statusNum)) {
      return 'ALREADY_SIGNED';
    }
  }

  return 'READY';
};

/**
 * 从微信端签到页自动提取手势签到码（复刻 ChaoxingGestureSigner.getGestureSignCode）
 */
export const getGestureSignCode = async (
  args: BasicCookie & { activeId: string }
): Promise<string | null> => {
  const { activeId, ...cookies } = args;
  const accountKey = resolveAccountKey(cookies);
  const profile = getOrCreateDeviceProfile(accountKey);
  const weixinUa = `${buildChaoxingWebViewUserAgent(profile)} MicroMessenger/8.0.50.2701(0x2800325B) WeChat/arm64 Weixin NetType/WIFI Language/zh_CN ABI/arm64`;
  const query = new URLSearchParams({
    activeId: String(activeId),
    puid: String(cookies._uid || cookies.UID || ''),
  });
  const res = await request(`${WEIXIN_PRESIGN.URL}?${query.toString()}`, {
    method: 'GET',
    headers: {
      'User-Agent': weixinUa,
      Cookie: cookieSerialize(cookies),
    },
    userKey: accountKey,
    disableSignRoute: true,
  });
  const body = String(res.data || '');
  const match = body.match(WEIXIN_SIGN_CODE_PATTERN);
  return match && match[1] ? match[1].trim() : null;
};

/**
 * 校验手势码或签到码是否正确
 */
export const checkSignCode = async (
  args: BasicCookie & { activeId: string; signCode: string }
): Promise<boolean> => {
  const { activeId, signCode, ...cookies } = args;
  const accountKey = resolveAccountKey(cookies);
  const query = new URLSearchParams({
    activeId: String(activeId),
    signCode: String(signCode),
  });
  const res = await request(`${CHECK_SIGN_CODE.URL}?${query.toString()}`, {
    method: 'GET',
    headers: buildWebViewXhrHeaders(accountKey, {
      Cookie: cookieSerialize(cookies),
    }),
    userKey: accountKey,
  });
  try {
    return Number(JSON.parse(res.data)?.result) === 1;
  } catch {
    return false;
  }
};

/**
 * 检查动态二维码是否已过期（复刻 ChaoxingQRCodeSigner.isQRCodeExpired）
 */
export const checkQRCodeExpired = async (
  args: BasicCookie & { activeId: string; code: string }
): Promise<boolean | null> => {
  const { activeId, code, ...cookies } = args;
  if (!code) return null;
  const accountKey = resolveAccountKey(cookies);
  const query = new URLSearchParams({
    activePrimaryId: String(activeId),
    type: '1',
    msg: String(code),
  });
  try {
    const res = await request(`${SIGN_DETAIL.URL}?${query.toString()}`, {
      method: 'GET',
      headers: {
        Cookie: cookieSerialize(cookies),
      },
      userKey: accountKey,
    });
    const json = JSON.parse(res.data);
    return Number(json?.isOver) === 1 || String(json?.signCode || '') !== String(code);
  } catch {
    return null;
  }
};

export const preSign2 = async (
  args: BasicCookie & { activeId: string; chatId: string; _uid: string; tuid: string }
) => {
  const { activeId, chatId, tuid, ...cookies } = args;
  const result = await request(
    `${CHAT_GROUP.PRESTUSIGN.URL}?activeId=${activeId}&code=&uid=${cookies._uid}&courseId=null&classId=0&general=0&chatId=${chatId}&appType=0&tid=${tuid}&atype=null&sys=0`,
    {
      headers: {
        Cookie: cookieSerialize(cookies),
      },
      userKey: resolveAccountKey(cookies),
    }
  );
  console.log('[预签]已请求');
  return result.data;
};

/**
 * 推测签到类型
 */
export const speculateType = (text: string) => {
  if (text.includes('拍照')) {
    return 'photo';
  } else if (text.includes('位置')) {
    return 'location';
  } else if (text.includes('二维码')) {
    return 'qr';
  }
  return 'general';
};

/**
 * 解析签到类型
 * @param iptPPTActiveInfo getPPTActiveInfo 的返回对象
 */
export const getSignType = (iptPPTActiveInfo: any) => {
  switch (iptPPTActiveInfo.otherId) {
    case 0:
      if (iptPPTActiveInfo.ifphoto === 1) { return '拍照签到'; } else { return '普通签到'; }
    case 2: return '二维码签到';
    case 3: return '手势签到';
    case 4: return '位置签到';
    case 5: return '签到码签到';
    default: return '未知';
  }
};
