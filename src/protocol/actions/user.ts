import { blue } from 'kolorist';
import { getJsonObject } from '../../utils/file';
import { ACCOUNTMANAGE, COURSELIST, LOGIN, PANTOKEN, USER_INFO_SSO } from '../api';
import {
  buildEncryptedDeviceInfo,
  encryptLoginFieldAES,
  getOrCreateDeviceProfile,
  resolveAccountKey,
  updateDeviceProfile,
} from '../chaoxingProtocol';
import { cookieSerialize, request } from '../request';

const DefaultParams: UserCookieType = {
  fid: '-1',
  pid: '-1',
  refer: 'http%3A%2F%2Fi.chaoxing.com',
  _blank: '1',
  t: true,
  vc3: '',
  _uid: '',
  _d: '',
  uf: '',
  lv: '',
};

/**
 * 向 sso.chaoxing.com 上报 RSA 加密的设备指纹，同步 clientId（供反作弊签名与环境校验使用）
 * 对齐 7.0.7 上游：GET ?ft=true&data=<encryptedData>；失败时静默尝试 ?ft=true 兜底拿基础信息（不覆盖已有 clientId）
 */
export const syncUserIdentitySso = async (
  cookies: BasicCookie & { fid?: string },
  accountKey?: string
): Promise<{ clientId?: string; fid?: string; name?: string; puid?: string } | null> => {
  const resolvedCookieKey = resolveAccountKey(cookies);
  const key = String(accountKey || '').trim() || resolvedCookieKey;
  const cookieHeader = cookieSerialize(cookies);

  const parseSsoResponse = (rawData: string, allowUpdateClientId: boolean) => {
    const parsed = JSON.parse(rawData);
    const msg = parsed?.msg;
    if (!msg || typeof msg !== 'object') return null;

    const returnedClientId = msg.clientId ? String(msg.clientId).trim() : undefined;
    const existingClientId = getOrCreateDeviceProfile(key).clientId;

    if (returnedClientId && allowUpdateClientId) {
      updateDeviceProfile(key, { clientId: returnedClientId });
      if (resolvedCookieKey !== 'default' && resolvedCookieKey !== key) {
        updateDeviceProfile(resolvedCookieKey, { clientId: returnedClientId });
      }
    }

    return {
      clientId: allowUpdateClientId ? returnedClientId || existingClientId : existingClientId || returnedClientId,
      fid: msg.fid !== undefined && msg.fid !== null ? String(msg.fid) : undefined,
      name: msg.name ? String(msg.name) : undefined,
      puid: msg.puid !== undefined && msg.puid !== null ? String(msg.puid) : undefined,
    };
  };

  try {
    const encryptedData = buildEncryptedDeviceInfo(key);
    const primaryUrl = new URL(USER_INFO_SSO.URL);
    primaryUrl.searchParams.set('ft', 'true');
    primaryUrl.searchParams.set('data', encryptedData);

    const res = await request(primaryUrl.toString(), {
      method: USER_INFO_SSO.METHOD,
      headers: {
        Cookie: cookieHeader,
      },
      userKey: key,
      disableSignRoute: true,
    });

    if (!res.statusCode || (res.statusCode >= 200 && res.statusCode < 300)) {
      const result = parseSsoResponse(res.data, true);
      if (result) return result;
    }
  } catch {
    // 主请求失败时进入不带 data 的兜底尝试
  }

  try {
    const fallbackUrl = new URL(USER_INFO_SSO.URL);
    fallbackUrl.searchParams.set('ft', 'true');
    const fallbackRes = await request(fallbackUrl.toString(), {
      method: USER_INFO_SSO.METHOD,
      headers: {
        Cookie: cookieHeader,
      },
      userKey: key,
      disableSignRoute: true,
    });
    if (!fallbackRes.statusCode || (fallbackRes.statusCode >= 200 && fallbackRes.statusCode < 300)) {
      return parseSsoResponse(fallbackRes.data, false);
    }
  } catch {
    // 兜底失败静默返回 null，不阻断主流程
  }

  return null;
};

export const userLogin = async (uname: string, password: string): Promise<string | UserCookieType> => {
  // 对齐 ChaoxingHttpClient.kt：AES/CBC/PKCS5Padding（key=iv=u2oh6Vu^HWe4_AES）同时加密账号与密码
  // 使用 URLSearchParams 完整编码 Base64 中的 + / = 等字符
  const formdata = new URLSearchParams({
    fid: '-1',
    uname: encryptLoginFieldAES(uname),
    password: encryptLoginFieldAES(password),
    refer: 'https://i.chaoxing.com',
    t: 'true',
    forbidotherlogin: '0',
    validate: '',
    doubleFactorLogin: '0',
    independentId: '0',
    independentNameId: '0',
  }).toString();

  const result = await request(
    LOGIN.URL,
    {
      method: LOGIN.METHOD,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
      },
      userKey: uname,
      disableSignRoute: true,
    },
    formdata
  );

  let parsed: any;
  try {
    parsed = JSON.parse(result.data);
  } catch {
    console.log('登录接口返回非 JSON 响应，请稍后重试');
    return 'AuthFailed';
  }
  if (parsed?.status) {
    const cookies = result.headers['set-cookie'];
    if (!cookies || cookies.length === 0) {
      console.log('网络异常，换个环境重试');
      return 'AuthFailed';
    }

    const map = new Map<string, string>();
    for (let i = 0; i < cookies.length; i++) {
      const cEqual = cookies[i].indexOf('=');
      if (cEqual < 0) continue;
      const cSemi = cookies[i].indexOf(';');
      const itemName = cookies[i].substring(0, cEqual);
      const itemValue = cSemi >= 0 ? cookies[i].substring(cEqual + 1, cSemi) : cookies[i].substring(cEqual + 1);
      map.set(itemName, itemValue);
    }
    const rtCookies = Object.fromEntries(map.entries());

    console.log('登陆成功');
    const loginResult: UserCookieType = Object.assign({ ...DefaultParams }, rtCookies);
    if (!loginResult._uid && loginResult.UID) {
      loginResult._uid = loginResult.UID;
    }

    // 静默同步 SSO 设备指纹与 clientId（不影响主登录流程）
    const ssoInfo = await syncUserIdentitySso(loginResult, resolveAccountKey(loginResult, uname));
    if (ssoInfo?.fid && (!loginResult.fid || loginResult.fid === '-1')) {
      loginResult.fid = ssoInfo.fid;
    }

    return loginResult;
  }

  console.log(`登陆失败${parsed?.msg2 ? `: ${parsed.msg2}` : ''}`);
  return 'AuthFailed';
};

// 返回全部课程
export const getCourses = async (_uid: string, _d: string, vc3: string): Promise<CourseType[] | string> => {
  const formdata = 'courseType=1&courseFolderId=0&courseFolderSize=0';
  const result = await request(
    COURSELIST.URL,
    {
      method: COURSELIST.METHOD,
      headers: {
        Accept: 'text/html, */*; q=0.01',
        'Accept-Encoding': 'gzip, deflate',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8,en-GB;q=0.7,en-US;q=0.6',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8;',
        Cookie: `_uid=${_uid}; UID=${_uid}; _d=${_d}; vc3=${vc3}`,
      },
      userKey: _uid || 'default',
      disableSignRoute: true,
    },
    formdata
  );

  if (result.statusCode === 302) {
    console.log('身份过期，程序将关闭，请你使用手动填写用户名密码的方式登录！手动登录后身份信息刷新，之后可继续使用本地凭证！\n');
    return 'AuthFailed';
  }

  // 从 HTML 页面内容安全解析出所有 courseId、classId 以及尽量提取真实 courseName（避免 indexOf === -1 负切片）
  const data = String(result.data || '');
  const arr: CourseType[] = [];
  const seen = new Set<string>();
  const courseRegex = /course_(\d+)_(\d+)/g;
  let match: RegExpExecArray | null;
  while ((match = courseRegex.exec(data)) !== null) {
    const courseId = match[1];
    const classId = match[2];
    const key = `${courseId}_${classId}`;
    if (seen.has(key)) continue;
    seen.add(key);

    // 在当前 course_xxx_yyy 卡片片段内尝试提取课程名称
    const snippet = data.slice(match.index, Math.min(data.length, match.index + 1600));
    const nameMatch =
      snippet.match(/class=["'][^"']*course-name[^"']*["'][^>]*title=["']([^"']+)["']/i) ||
      snippet.match(/class=["'][^"']*course-name[^"']*["'][^>]*>([^<]+)</i) ||
      snippet.match(/class=["'][^"']*color1[^"']*["'][^>]*title=["']([^"']+)["']/i) ||
      snippet.match(/<span[^>]*title=["']([^"']{2,60})["'][^>]*>/i);
    const rawName = nameMatch?.[1]
      ? nameMatch[1]
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, '\'')
        .replace(/\s+/g, ' ')
        .trim()
      : undefined;

    arr.push({
      courseId,
      classId,
      ...(rawName ? { courseName: rawName } : {}),
    });
  }

  if (arr.length === 0) {
    console.log(`${blue('[提示]')}无课程可查.`);
    return 'NoCourse';
  }

  return arr;
};

// 获取用户名
export const getAccountInfo = async (cookies: BasicCookie): Promise<string> => {
  const result = await request(ACCOUNTMANAGE.URL, {
    headers: {
      Cookie: cookieSerialize(cookies),
    },
    userKey: resolveAccountKey(cookies),
    disableSignRoute: true,
  });
  const data = String(result.data || '');
  const match = data.match(/id="messageName"[^>]*value="([^"]*)"|messageName[^"]*value="([^"]*)"/i);
  if (match) {
    return (match[1] || match[2] || '').trim();
  }
  const idx = data.indexOf('messageName');
  if (idx < 0) return '';
  const start = idx + 20;
  const end = data.indexOf('"', start);
  if (end < 0) return '';
  return data.slice(start, end).trim();
};

// 获取用户鉴权token
export const getPanToken = async (cookies: BasicCookie) => {
  const result = await request(PANTOKEN.URL, {
    headers: {
      Cookie: cookieSerialize(cookies),
    },
    userKey: resolveAccountKey(cookies),
    disableSignRoute: true,
  });
  return result.data;
};

/**
 * 返回用户列表
 * @returns [ { title: '手机号码', value: 索引 } , ...]
 */
export const getLocalUsers = () => {
  const data = getJsonObject('configs/storage.json');
  const arr = [];
  for (let i = 0; i < data.users.length; i++) {
    arr.push({
      title: data.users[i].phone,
      value: i,
    });
  }
  arr.push({ title: '手动登录', value: -1 });
  return [...arr];
};
