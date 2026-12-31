import { ProtocolDriftSentinel } from '../../core/protocolSentinel';
import {
  ACTIVELIST,
  CHECK_SIGN_CODE,
  PPTACTIVEINFO,
  PRESIGN,
  SIGN_DETAIL,
  WEIXIN_PRESIGN,
} from '../api';
import {
  buildChaoxingWebViewUserAgent,
  buildWebViewDocumentHeaders,
  buildWebViewXhrHeaders,
  getOrCreateDeviceProfile,
  resolveAccountKey,
} from '../chaoxingProtocol';
import { cookieSerialize, request } from '../request';

export type PreSignStatus = 'READY' | 'ALREADY_SIGNED' | 'EXPIRED' | 'NO_PERMISSION' | 'FORBIDDEN';

const SIGNED_STATUSES = new Set([1, 2, 3, 9]);
const PRIMARY_ATTEND_STATUS_PATTERN = /"primaryAttend"\s*:\s*\{[^{}]*?"status"\s*:\s*(\d+)/;
const SIGN_STATUS_PATTERN = /signstatus\s*=\s*(\d+)/;
const WEIXIN_SIGN_CODE_PATTERN = /id="signCode"\s+value="([^"]+)"/;

export interface ClassroomActivity {
  activeId: string;
  activeType: number;
  typeLabel: string;
  name: string;
  courseId: string;
  classId: string;
  courseName?: string;
  startTime?: number;
}

const CLASSROOM_ACTIVITY_TYPE_LABELS: Record<number, string> = {
  4: '抢答',
  11: '选人',
  14: '问卷/投票',
  23: '评分',
  27: '在线互动',
  42: '随堂测验',
  43: '投票',
};

export function getClassroomActivityTypeLabel(activeType: number): string {
  return CLASSROOM_ACTIVITY_TYPE_LABELS[activeType] || `随堂互动(type=${activeType})`;
}

export type CourseActivitiesResult =
  | { status: 'ok'; activities: Activity[]; classroomActivities?: ClassroomActivity[] }
  | { status: 'empty'; activities: []; classroomActivities?: ClassroomActivity[] }
  | { status: 'rate_limited'; activities: [] }
  | { status: 'auth_failed'; activities: [] };

/**
 * 获取单门课程当前全部有效未签活动（结构化返回，正常无活动不抛异常）
 */
export const getCourseActivities = async (
  args: BasicCookie & {
    course: CourseType;
    skipActiveIds?: Set<string> | string[];
    sentinel?: ProtocolDriftSentinel | null;
  }
): Promise<CourseActivitiesResult> => {
  const { course, skipActiveIds, sentinel, ...cookies } = args;
  const skipSet = skipActiveIds
    ? (skipActiveIds instanceof Set ? skipActiveIds : new Set(skipActiveIds.map((id) => String(id))))
    : null;

  const requestUrl = `${ACTIVELIST.URL}?fid=0&courseId=${course.courseId}&classId=${course.classId}&_=${new Date().getTime()}`;
  const result = await request(requestUrl, {
    headers: {
      Cookie: cookieSerialize(cookies),
    },
    userKey: resolveAccountKey(cookies),
  });

  const rawBody = String(result.data || '');
  sentinel?.inspectHttpResponse(
    requestUrl,
    result.statusCode || 200,
    result.headers as Record<string, string | string[] | undefined>,
    rawBody.slice(0, 512)
  );
  const lowerBody = rawBody.toLowerCase();
  const locationHeader = String(
    (result.headers as Record<string, string | string[] | undefined>)?.location || ''
  ).toLowerCase();
  const isLoginRedirect =
    result.statusCode === 302 ||
    result.statusCode === 401 ||
    locationHeader.includes('passport2.chaoxing.com') ||
    locationHeader.includes('/login') ||
    locationHeader.includes('mlogin');
  const isHtmlResponse = lowerBody.includes('<html') || lowerBody.includes('<!doctype');
  const hasLoginMarker =
    lowerBody.includes('passport2.chaoxing.com') ||
    lowerBody.includes('fanyalogin') ||
    lowerBody.includes('mlogin') ||
    lowerBody.includes('loginform') ||
    rawBody.includes('用户登录') ||
    rawBody.includes('请先登录') ||
    rawBody.includes('请登录');

  if (isLoginRedirect || (isHtmlResponse && hasLoginMarker)) {
    return { status: 'auth_failed', activities: [] };
  }

  if (result.statusCode === 403 || isHtmlResponse) {
    console.log(
      `[限流/风控] 课程 ${course.courseId} 返回 HTTP ${result.statusCode || 200} 拦截响应，已按限流退避（未误判为登录过期）`
    );
    return { status: 'rate_limited', activities: [] };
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
  const classroomActivities: ClassroomActivity[] = [];

  for (const item of activeList) {
    if (!item || Number(item.status) !== 1) continue;
    // 活动开始超过两小时则忽略
    if (item.startTime && (now - Number(item.startTime)) / 1000 >= 7200) continue;

    const activeId = String(item.id || '').trim();
    if (!activeId) continue;

    const hasExplicitType = item.activeType !== undefined && item.activeType !== null;
    const activeType = hasExplicitType ? Number(item.activeType) : 2;

    // 非签到类随堂活动（随堂测验/抢答/投票/选人等）：单独捕获用于强提醒，绝不走自动签到提交
    if (hasExplicitType && activeType !== 2) {
      if (!skipSet?.has(activeId)) {
        classroomActivities.push({
          activeId,
          activeType,
          typeLabel: getClassroomActivityTypeLabel(activeType),
          name: String(item.nameOne || item.name || getClassroomActivityTypeLabel(activeType)).trim(),
          courseId: course.courseId,
          classId: course.classId,
          courseName: course.courseName,
          startTime: item.startTime ? Number(item.startTime) : undefined,
        });
      }
      continue;
    }

    if (item.otherId === undefined || item.otherId === null || String(item.otherId).trim() === '') continue;
    const otherId = Number(item.otherId);
    if (Number.isNaN(otherId) || otherId < 0 || otherId > 5) continue;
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
    return {
      status: 'empty',
      activities: [],
      ...(classroomActivities.length > 0 ? { classroomActivities } : {}),
    };
  }
  return {
    status: 'ok',
    activities: matched,
    ...(classroomActivities.length > 0 ? { classroomActivities } : {}),
  };
};

/**
 * 根据 activeId 请求获得签到信息（非 JSON 时安全返回 null）
 */
export const getPPTActiveInfo = async ({
  activeId,
  sentinel,
  ...cookies
}: BasicCookie & { activeId: string; sentinel?: ProtocolDriftSentinel | null }) => {
  const requestUrl = `${PPTACTIVEINFO.URL}?activeId=${activeId}`;
  const result = await request(requestUrl, {
    headers: {
      Cookie: cookieSerialize(cookies),
    },
    userKey: resolveAccountKey(cookies),
  });

  const rawBody = String(result.data || '');
  sentinel?.inspectHttpResponse(
    requestUrl,
    result.statusCode || 200,
    result.headers as Record<string, string | string[] | undefined>,
    rawBody.slice(0, 512)
  );

  try {
    const parsed = JSON.parse(rawBody);
    const data = parsed?.data ?? null;
    if (data && typeof data === 'object') {
      sentinel?.inspectPptInfo(data as Record<string, unknown>, { activeId });
    }
    return data;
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
    if (json?.isOver === undefined && !json?.signCode) {
      return null;
    }
    return Number(json?.isOver) === 1 || (Boolean(json?.signCode) && String(json.signCode) !== String(code));
  } catch {
    return null;
  }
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
