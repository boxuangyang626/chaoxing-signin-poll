import { CHAT_GROUP } from '../configs/api';
import {
  buildSignedLocationResultJson,
  jitterLocation,
  resolveAccountKey,
} from '../utils/chaoxingProtocol';
import { FaceSignContext } from '../utils/faceHelper';
import { delay } from '../utils/helper';
import { cookieSerialize, request } from '../utils/request';
import { executeSignSubmit } from '../utils/signEngine';
import { isSignSuccessResult } from '../utils/signFeedback';

export interface AddressItem {
  lon: string;
  lat: string;
  address: string;
}

export interface ActivityCenterLocation {
  lat?: string | number | null;
  lon?: string | number | null;
  address?: string | null;
  ifopenAddress?: number | string | null;
}

type PresetAddress = AddressItem[];
type CommonLocationExtras = {
  name: string;
  activeId: string;
  fid: string;
  courseId?: string;
  classId?: string;
  activityCenter?: ActivityCenterLocation | null;
  faceContext?: FaceSignContext | null;
  disableJitter?: boolean;
};
type CookieWithAddressItemArgs = BasicCookie & AddressItem & CommonLocationExtras;
type CookieWithPresetAddressArgs = BasicCookie & { presetAddress: PresetAddress } & CommonLocationExtras;

type LocationSignType = {
  (arg1: CookieWithAddressItemArgs): Promise<string>;
  (arg1: CookieWithPresetAddressArgs): Promise<string>;
};

export function isLocationSignSuccess(raw: string): boolean {
  return isSignSuccessResult(raw);
}

export function validateLocationCoords(item: Partial<AddressItem>): string | null {
  const lonStr = String(item?.lon ?? '').trim();
  const latStr = String(item?.lat ?? '').trim();
  if (!lonStr || !latStr) {
    return `坐标不能为空 (lon="${lonStr}", lat="${latStr}")`;
  }
  const lon = Number(lonStr);
  const lat = Number(latStr);
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
    return `坐标不是有效数字 (lon=${lonStr}, lat=${latStr})`;
  }
  if (lat === -1 && lon === -1) {
    return '坐标为占位值 (-1, -1)';
  }
  // 优先检测经纬度填反：国内经度约 73~135、纬度约 3~54
  if (lat > 70 && lat <= 140 && lon >= 0 && lon < 60) {
    return `疑似经纬度填反 (当前 lon=${lon}, lat=${lat}，中国地区应为 经度73~135, 纬度3~54)`;
  }
  if (lon < -180 || lon > 180 || lat < -90 || lat > 90) {
    return `坐标超出合法范围 (lon=${lon}, lat=${lat})`;
  }
  return null;
}

export function parsePresetAddressInput(
  raw: string
): { ok: true; value: AddressItem } | { ok: false; error: string } {
  const text = String(raw || '').trim();
  if (!text) {
    return { ok: false, error: '请输入“经度,纬度/地址”，例如：116.404000,39.915000/示例大学教学楼' };
  }
  const slashMatch = text.match(/[/／]/);
  if (!slashMatch || slashMatch.index === undefined) {
    return { ok: false, error: '格式错误：缺少斜杠 /，正确格式为 经度,纬度/详细地址' };
  }
  const coordPart = text.slice(0, slashMatch.index).trim();
  const addressPart = text.slice(slashMatch.index + 1).trim();
  if (!addressPart) {
    return { ok: false, error: '详细地址不能为空，请补充 / 后面的地址名称' };
  }
  const coords = coordPart.split(/[,，]/).map((s) => s.trim());
  if (coords.length !== 2) {
    return { ok: false, error: '经纬度格式错误：请使用“经度,纬度/地址”（支持中英文逗号）' };
  }
  const [lon, lat] = coords;
  const coordErr = validateLocationCoords({ lon, lat, address: addressPart });
  if (coordErr) {
    return { ok: false, error: coordErr };
  }
  return {
    ok: true,
    value: {
      lon,
      lat,
      address: addressPart,
    },
  };
}

function formatLocationResponse(raw: string): string {
  const text = String(raw || '').trim();
  if (text === 'success') return '[位置]签到成功';
  if (text.includes('已签到') || text.includes('签到过了')) return `[位置]${text}`;
  return `[位置]${text || '接口返回空响应'}`;
}

interface CandidatePoint extends AddressItem {
  label: string;
}

function buildCandidatePoints(
  primaryList: AddressItem[],
  activityCenter?: ActivityCenterLocation | null
): CandidatePoint[] {
  const candidates: CandidatePoint[] = [];
  const seen = new Set<string>();

  const pushUnique = (item: AddressItem, label: string) => {
    const lon = String(item?.lon ?? '').trim();
    const lat = String(item?.lat ?? '').trim();
    const address = String(item?.address ?? '').trim();
    const key = `${lon}|${lat}|${address}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ lon, lat, address, label });
  };

  // 若老师下发了有效范围中心坐标，优先将其排在第 1 位尝试
  if (activityCenter) {
    const centerLon = String(activityCenter.lon ?? '').trim();
    const centerLat = String(activityCenter.lat ?? '').trim();
    if (centerLon && centerLat && validateLocationCoords({ lon: centerLon, lat: centerLat }) === null) {
      const fallbackAddr = primaryList[0]?.address || '';
      pushUnique(
        {
          lon: centerLon,
          lat: centerLat,
          address: String(activityCenter.address || '').trim() || fallbackAddr || '签到位置',
        },
        '活动中心点'
      );
    }
  }

  primaryList.forEach((item, idx) => {
    pushUnique(
      item,
      primaryList.length === 1 && candidates.length === 0 ? '单点尝试' : `预设#${idx + 1}`
    );
  });

  return candidates;
}

async function submitSingleLocationPoint(params: {
  point: CandidatePoint;
  name: string;
  activeId: string;
  fid: string;
  courseId?: string;
  classId?: string;
  cookies: BasicCookie & { fid?: string };
  faceContext?: FaceSignContext | null;
  tightened: boolean;
  disableJitter: boolean;
}) {
  const { point, name, activeId, fid, courseId, classId, cookies, faceContext, tightened, disableJitter } = params;
  const jittered = jitterLocation(
    { lat: point.lat, lon: point.lon, address: point.address },
    { tightened, disableJitter }
  );

  const latStr = jittered ? jittered.latitudeStr : point.lat;
  const lonStr = jittered ? jittered.longitudeStr : point.lon;
  const accountKey = resolveAccountKey(cookies);
  const formFields: Record<string, string> = {
    name: String(name || ''),
    address: String(point.address || ''),
    activeId: String(activeId || ''),
    uid: String(cookies._uid || ''),
    clientip: '',
    latitude: latStr,
    longitude: lonStr,
    fid: String(fid || ''),
    appType: '15',
    ifTiJiao: '1',
    vpProbability: '',
    vpStrategy: '',
    currentFaceId: '',
    ifCFP: '0',
    faceEnc: '',
    faceCode: '',
    faceFailConfirmed: '0',
  };
  if (courseId) {
    formFields.courseId = String(courseId);
  }
  if (jittered) {
    formFields.locationResult = buildSignedLocationResultJson(jittered, accountKey);
  }

  const submitRes = await executeSignSubmit({
    cookies: { ...cookies, fid },
    activeId,
    courseId,
    classId,
    formFields,
    faceContext,
  });

  return { submitRes, latStr, lonStr };
}

export const LocationSign: LocationSignType = async (args): Promise<string> => {
  const {
    name,
    activeId,
    fid,
    courseId,
    classId,
    activityCenter,
    faceContext,
    disableJitter = false,
  } = args;

  const baseList: AddressItem[] =
    'address' in args
      ? [{ lon: args.lon, lat: args.lat, address: args.address }]
      : Array.isArray(args.presetAddress)
        ? args.presetAddress
        : [];

  const cookies: BasicCookie & { fid?: string } = {
    _uid: args._uid,
    _d: args._d,
    uf: args.uf,
    vc3: args.vc3,
    fid,
  };

  const candidates = buildCandidatePoints(baseList, activityCenter);
  if (candidates.length === 0) {
    const emptyMsg = '[位置]未配置有效位置坐标，无法完成位置签到';
    console.log(emptyMsg);
    return emptyMsg;
  }

  let msg = '';
  let succeeded = false;
  const attempts: string[] = [];

  for (let i = 0; i < candidates.length; i++) {
    const point = candidates[i];
    const coordWarn = validateLocationCoords(point);
    if (coordWarn) {
      console.log(`[位置][${point.label} 坐标预警] ${coordWarn}`);
    }

    let { submitRes, latStr, lonStr } = await submitSingleLocationPoint({
      point,
      name,
      activeId,
      fid,
      courseId,
      classId,
      cookies,
      faceContext,
      tightened: false,
      disableJitter,
    });

    console.log(
      `[位置] ${point.label}/${candidates.length} (${point.address || '未填地址'} | lon=${lonStr}, lat=${latStr}) => ${submitRes.raw || '(空)'}`
    );

    // 复刻 ChaoxingLocationSigner：遇到 errorLocation 时收紧随机抖动到 ±0.00001 自动补试一次
    if (submitRes.status === 'error_location' && !disableJitter) {
      console.log(`[位置] 触发范围偏差 (${submitRes.raw})，收紧坐标抖动至 ±0.00001 自动重试...`);
      const retried = await submitSingleLocationPoint({
        point,
        name,
        activeId,
        fid,
        courseId,
        classId,
        cookies,
        faceContext,
        tightened: true,
        disableJitter: false,
      });
      submitRes = retried.submitRes;
      latStr = retried.latStr;
      lonStr = retried.lonStr;
      console.log(
        `[位置] ${point.label} 收紧重试 (lon=${lonStr}, lat=${latStr}) => ${submitRes.raw || '(空)'}`
      );
    }

    attempts.push(`${point.label}:${submitRes.raw || '空响应'}`);
    msg = formatLocationResponse(submitRes.raw);

    if (submitRes.ok || isLocationSignSuccess(submitRes.raw)) {
      succeeded = true;
      break;
    }

    if (i < candidates.length - 1) {
      await delay(1);
    }
  }

  if (!succeeded && attempts.length > 1) {
    msg = `${msg}（已依次尝试 ${attempts.length} 个位置点均未通过）`;
  }

  console.log(msg);
  return msg;
};

/**
 * 位置签到，无课程群聊版本
 */
export const LocationSign_2: LocationSignType = async (args): Promise<string> => {
  let msg = '';
  if ('address' in args) {
    const { address, activeId, lat, lon, ...cookies } = args;
    const jittered = jitterLocation({ lat, lon, address }, { disableJitter: Boolean(args.disableJitter) });
    const formdata = new URLSearchParams({
      address: String(address || ''),
      activeId: String(activeId || ''),
      uid: String(cookies._uid || ''),
      clientip: '',
      useragent: '',
      latitude: jittered ? jittered.latitudeStr : String(lat ?? '').trim(),
      longitude: jittered ? jittered.longitudeStr : String(lon ?? '').trim(),
      fid: '',
      ifTiJiao: '1',
    }).toString();
    const result = await request(
      CHAT_GROUP.SIGN.URL,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Cookie: cookieSerialize(cookies),
        },
        userKey: resolveAccountKey(cookies),
      },
      formdata
    );
    const raw = String(result.data ?? '').trim();
    msg = formatLocationResponse(raw);
  } else {
    const { activeId, presetAddress, ...cookies } = args;
    for (let i = 0; i < presetAddress.length; i++) {
      const item = presetAddress[i];
      const jittered = jitterLocation(
        { lat: item?.lat, lon: item?.lon, address: item?.address },
        { disableJitter: Boolean(args.disableJitter) }
      );
      const formdata = new URLSearchParams({
        address: String(item?.address || ''),
        activeId: String(activeId || ''),
        uid: String(cookies._uid || ''),
        clientip: '',
        useragent: '',
        latitude: jittered ? jittered.latitudeStr : String(item?.lat ?? '').trim(),
        longitude: jittered ? jittered.longitudeStr : String(item?.lon ?? '').trim(),
        fid: '',
        ifTiJiao: '1',
      }).toString();
      const result = await request(
        CHAT_GROUP.SIGN.URL,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            Cookie: cookieSerialize(cookies),
          },
          userKey: cookies._uid,
        },
        formdata
      );
      const raw = String(result.data ?? '').trim();
      console.log(`[位置-群聊] 预设#${i + 1}/${presetAddress.length} => ${raw || '(空)'}`);
      if (isLocationSignSuccess(raw)) {
        msg = formatLocationResponse(raw);
        break;
      } else {
        msg = formatLocationResponse(raw);
        if (i < presetAddress.length - 1) {
          await delay(1);
        }
      }
    }
  }
  console.log(msg);
  return msg;
};

export const presetAddressChoices = (presetAddress: any[] = []) => {
  const arr = [];
  for (let i = 0; i < presetAddress.length; i++) {
    arr.push({
      title: `${presetAddress[i].lon},${presetAddress[i].lat}/${presetAddress[i].address}`,
      value: i,
    });
  }
  arr.push({ title: '手动添加', value: -1 });
  return [...arr];
};
