import { CHAT_GROUP } from '../configs/api';
import { buildLocationDataJson, jitterLocation } from '../utils/chaoxingProtocol';
import { cookieSerialize, request } from '../utils/request';
import { executeSignSubmit } from '../utils/signEngine';
import { getGestureSignCode } from './activity';

export interface GeneralSignArgs extends BasicCookie {
  name: string;
  activeId: string;
  fid: string;
  courseId?: string;
  classId?: string;
  signCode?: string;
  location?: { lat: string | number; lon: string | number; address?: string } | null;
}

export const GeneralSign = async (args: GeneralSignArgs): Promise<string> => {
  const { name, activeId, fid, courseId, classId, signCode, location, ...cookies } = args;
  const jittered = location ? jitterLocation(location) : null;

  const formFields: Record<string, string> = {
    activeId: String(activeId || ''),
    uid: String(cookies._uid || ''),
    clientip: '',
    latitude: jittered ? jittered.latitudeStr : '-1',
    longitude: jittered ? jittered.longitudeStr : '-1',
    appType: '15',
    fid: String(fid || ''),
    name: String(name || ''),
    ifTiJiao: '1',
  };
  if (courseId) {
    formFields.courseId = String(courseId);
  }
  if (signCode !== undefined && signCode !== '') {
    formFields.signCode = String(signCode);
  }
  if (jittered) {
    formFields.location = buildLocationDataJson(jittered, false);
    formFields.locationResult = buildLocationDataJson(jittered, true);
  }

  const submitRes = await executeSignSubmit({
    cookies: { ...cookies, fid },
    activeId,
    courseId,
    classId,
    formFields,
  });

  const msg = submitRes.raw === 'success' ? '[通用]签到成功' : `[通用]${submitRes.raw}`;
  console.log(msg);
  return msg;
};

/**
 * 手势签到专用方法（复刻 ChaoxingGestureSigner.kt）：
 * 先从微信端签到页自动扣取老师设置的 signCode，再携带 signCode 与可选位置信息 POST 提交
 */
export const GestureSign = async (args: GeneralSignArgs): Promise<string> => {
  const { name, activeId, fid, courseId, classId, location, ...cookies } = args;
  let resolvedSignCode = args.signCode || '';

  if (!resolvedSignCode) {
    try {
      const fetchedCode = await getGestureSignCode({ activeId, ...cookies });
      if (fetchedCode) {
        resolvedSignCode = fetchedCode;
        console.log(`[手势] 已自动获取手势码 (${resolvedSignCode})`);
      } else {
        console.log('[手势] 未能从微信签到页提取手势码，将尝试直接提交...');
      }
    } catch (err: any) {
      console.log(`[手势] 提取手势码异常，将尝试直接提交: ${err?.message || err}`);
    }
  }

  const jittered = location ? jitterLocation(location) : null;
  const formFields: Record<string, string> = {
    activeId: String(activeId || ''),
    uid: String(cookies._uid || ''),
    clientip: '',
    latitude: jittered ? jittered.latitudeStr : '-1',
    longitude: jittered ? jittered.longitudeStr : '-1',
    appType: '15',
    fid: String(fid || ''),
    name: String(name || ''),
    ifTiJiao: '1',
  };
  if (courseId) {
    formFields.courseId = String(courseId);
  }
  if (resolvedSignCode) {
    formFields.signCode = resolvedSignCode;
  }
  if (jittered) {
    formFields.location = buildLocationDataJson(jittered, false);
    formFields.locationResult = buildLocationDataJson(jittered, true);
  }

  const submitRes = await executeSignSubmit({
    cookies: { ...cookies, fid },
    activeId,
    courseId,
    classId,
    formFields,
  });

  const msg = submitRes.raw === 'success' ? '[手势]签到成功' : `[手势]${submitRes.raw}`;
  console.log(msg);
  return msg;
};

/**
 * 群聊签到方式，无课程
 */
export const GeneralSign_2 = async (args: BasicCookie & { activeId: string }): Promise<string> => {
  const { activeId, ...cookies } = args;
  const url = `${CHAT_GROUP.SIGN.URL}?activeId=${activeId}&uid=${cookies._uid}&clientip=`;
  const result = await request(url, {
    headers: {
      Cookie: cookieSerialize(cookies),
    },
    userKey: cookies._uid,
  });
  const msg = result.data === 'success' ? '[通用]签到成功' : `[通用]${result.data}`;
  console.log(msg);
  return msg;
};
