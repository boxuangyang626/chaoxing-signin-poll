import { blue } from 'kolorist';
import { ACCOUNTMANAGE, COURSELIST, LOGIN, PANTOKEN, USER_INFO_SSO, WEBIM } from '../configs/api';
import {
  buildEncryptedDeviceInfo,
  encryptLoginFieldAES,
  updateDeviceProfile,
} from '../utils/chaoxingProtocol';
import { getJsonObject } from '../utils/file';
import { cookieSerialize, request } from '../utils/request';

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
 * 向 sso.chaoxing.com 上报 RSA 加密的设备指纹，同步 clientId（供人脸签到签名与环境校验使用）
 */
export const syncUserIdentitySso = async (
  cookies: BasicCookie & { fid?: string },
  accountKey?: string
): Promise<{ clientId?: string; fid?: string; name?: string; puid?: string } | null> => {
  const key = String(accountKey || cookies._uid || 'default');
  try {
    const encryptedData = buildEncryptedDeviceInfo(key);
    const body = new URLSearchParams({ data: encryptedData }).toString();
    const res = await request(
      USER_INFO_SSO.URL,
      {
        method: USER_INFO_SSO.METHOD,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Cookie: cookieSerialize(cookies),
        },
        userKey: key,
        disableSignRoute: true,
      },
      body
    );
    const parsed = JSON.parse(res.data);
    const msg = parsed?.msg;
    if (!msg || typeof msg !== 'object') return null;

    const clientId = msg.clientId ? String(msg.clientId) : undefined;
    if (clientId) {
      updateDeviceProfile(key, { clientId });
      if (cookies._uid && String(cookies._uid) !== key) {
        updateDeviceProfile(String(cookies._uid), { clientId });
      }
    }
    return {
      clientId,
      fid: msg.fid !== undefined && msg.fid !== null ? String(msg.fid) : undefined,
      name: msg.name ? String(msg.name) : undefined,
      puid: msg.puid !== undefined && msg.puid !== null ? String(msg.puid) : undefined,
    };
  } catch {
    return null;
  }
};

export const userLogin = async (uname: string, password: string): Promise<string | UserCookieType> => {
  // 对齐 ChaoxingHttpClient.kt：AES/CBC/PKCS5Padding（key=iv=u2oh6Vu^HWe4_AES）同时加密账号与密码
  const encryptedUname = encryptLoginFieldAES(uname).replace(/\+/g, '%2B');
  const encryptedPassword = encryptLoginFieldAES(password)
    .replace(/\+/g, '%2B')
    .replace(/%20/g, '%2B')
    .replace(/ /g, '%2B');

  const formdata =
    `fid=-1&uname=${encryptedUname}&password=${encryptedPassword}` +
    '&refer=https%3A%2F%2Fi.chaoxing.com&t=true&forbidotherlogin=0&validate=&doubleFactorLogin=0&independentId=0&independentNameId=0';

  const result = await request(
    LOGIN.URL,
    {
      method: LOGIN.METHOD,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Requested-With': 'XMLHttpRequest',
      },
      userKey: uname,
      disableSignRoute: true,
    },
    formdata
  );

  const parsed = JSON.parse(result.data);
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
    const ssoInfo = await syncUserIdentitySso(loginResult, loginResult._uid || uname);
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
      gzip: true,
      method: COURSELIST.METHOD,
      headers: {
        Accept: 'text/html, */*; q=0.01',
        'Accept-Encoding': 'gzip, deflate',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8,en-GB;q=0.7,en-US;q=0.6',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8;',
        Cookie: `_uid=${_uid}; UID=${_uid}; _d=${_d}; vc3=${vc3}`,
      },
      userKey: _uid,
      disableSignRoute: true,
    },
    formdata
  );

  if (result.statusCode === 302) {
    console.log('身份过期，程序将关闭，请你使用手动填写用户名密码的方式登录！手动登录后身份信息刷新，之后可继续使用本地凭证！\n');
    return 'AuthFailed';
  }

  // 从 HTML 页面内容，解析出所有 courseId 和 classId，填充到数组返回
  const data = result.data;
  const arr: CourseType[] = [];
  let endOfCourseId;
  for (let i = 1; ; i++) {
    i = data.indexOf('course_', i);
    if (i === -1) break;
    endOfCourseId = data.indexOf('_', i + 7);
    arr.push({
      courseId: data.slice(i + 7, endOfCourseId),
      classId: data.slice(endOfCourseId + 1, data.indexOf('"', i + 1)),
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
    userKey: cookies._uid,
    disableSignRoute: true,
  });
  const data = result.data;
  const endOfMessageName = data.indexOf('messageName') + 20;
  const name = data.slice(endOfMessageName, data.indexOf('"', endOfMessageName));
  return name;
};

// 获取用户鉴权token
export const getPanToken = async (cookies: BasicCookie) => {
  const result = await request(PANTOKEN.URL, {
    headers: {
      Cookie: cookieSerialize(cookies),
    },
    userKey: cookies._uid,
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

/**
 * @returns { myName, myToken, myTuid, myPuid }
 */
export const getIMParams = async (cookies: BasicCookie): Promise<IMParamsType | 'AuthFailed'> => {
  const params = {
    myName: '',
    myToken: '',
    myTuid: '',
    myPuid: '',
  };
  const result = await request(WEBIM.URL, {
    headers: {
      Cookie: cookieSerialize(cookies),
    },
    userKey: cookies._uid,
    disableSignRoute: true,
  });
  const data = result.data;
  if (data === '') {
    console.log('身份凭证似乎过期，请手动登录');
    return 'AuthFailed';
  }
  let index = data.indexOf('id="myName"');
  params.myName = data.slice(index + 35, data.indexOf('<', index + 35));
  index = data.indexOf('id="myToken"');
  params.myToken = data.slice(index + 36, data.indexOf('<', index + 36));
  index = data.indexOf('id="myTuid"');
  params.myTuid = data.slice(index + 35, data.indexOf('<', index + 35));
  params.myPuid = cookies._uid;

  return { ...params };
};
