import { CHAT_GROUP, PPTSIGN } from '../configs/api';
import { delay } from '../utils/helper';
import { cookieSerialize, request } from '../utils/request';

export interface AddressItem {
  lon: string;
  lat: string;
  address: string;
}
type PresetAddress = AddressItem[];
type CookieWithAddressItemArgs = BasicCookie & AddressItem & { name: string; activeId: string; fid: string; };
type CookieWithPresetAddressArgs = BasicCookie & { presetAddress: PresetAddress; name: string; activeId: string; fid: string; };

type LocationSignType = {
  (arg1: CookieWithAddressItemArgs): Promise<string>;
  (arg1: CookieWithPresetAddressArgs): Promise<string>;
};

export function isLocationSignSuccess(raw: string): boolean {
  const text = String(raw || '').trim();
  return text === 'success' || text.includes('已签到') || text.includes('签到过了');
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
  // 优先检测经纬度填反：国内经度约 73~135、纬度约 3~54，若把经度填到了 lat（如 113.x）会超过 90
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

function buildLocationSignUrl(params: {
  name: string;
  address: string;
  activeId: string;
  uid: string;
  lat: string;
  lon: string;
  fid: string;
}): string {
  const query = new URLSearchParams({
    name: String(params.name || ''),
    address: String(params.address || ''),
    activeId: String(params.activeId || ''),
    uid: String(params.uid || ''),
    clientip: '',
    latitude: String(params.lat ?? '').trim(),
    longitude: String(params.lon ?? '').trim(),
    fid: String(params.fid || ''),
    appType: '15',
    ifTiJiao: '1',
  });
  return `${PPTSIGN.URL}?${query.toString()}`;
}

function formatLocationResponse(raw: string): string {
  const text = String(raw || '').trim();
  if (text === 'success') return '[位置]签到成功';
  if (text.includes('已签到') || text.includes('签到过了')) return `[位置]${text}`;
  return `[位置]${text || '接口返回空响应'}`;
}

export const LocationSign: LocationSignType = async (args): Promise<string> => {
  let msg = '';
  if ('address' in args) {
    // 单个位置直接签
    const { name, address, activeId, lat, lon, fid, ...cookies } = args;
    const coordWarn = validateLocationCoords({ lon, lat, address });
    if (coordWarn) {
      console.log(`[位置][坐标预警] ${coordWarn}`);
    }
    const url = buildLocationSignUrl({
      name,
      address,
      activeId,
      uid: cookies._uid,
      lat,
      lon,
      fid,
    });
    const result = await request(url, {
      headers: {
        Cookie: cookieSerialize(cookies),
      },
    });
    const raw = String(result.data ?? '').trim();
    console.log(`[位置] 单点尝试 (${address || '未填地址'} | lon=${lon}, lat=${lat}) => ${raw || '(空)'}`);
    msg = formatLocationResponse(raw);
  } else {
    // 多个位置依次尝试
    const { name, activeId, presetAddress, fid, ...cookies } = args;
    const attempts: string[] = [];
    for (let i = 0; i < presetAddress.length; i++) {
      const item = presetAddress[i];
      const lon = String(item?.lon ?? '').trim();
      const lat = String(item?.lat ?? '').trim();
      const address = String(item?.address ?? '').trim();

      const coordWarn = validateLocationCoords({ lon, lat, address });
      if (coordWarn) {
        console.log(`[位置][预设#${i + 1} 坐标预警] ${coordWarn}`);
      }

      const url = buildLocationSignUrl({
        name,
        address,
        activeId,
        uid: cookies._uid,
        lat,
        lon,
        fid,
      });
      const result = await request(url, {
        headers: {
          Cookie: cookieSerialize(cookies),
        },
      });
      const raw = String(result.data ?? '').trim();
      console.log(`[位置] 预设#${i + 1}/${presetAddress.length} (${address || '未填地址'} | lon=${lon}, lat=${lat}) => ${raw || '(空)'}`);
      attempts.push(`#${i + 1}:${raw || '空响应'}`);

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
    if (!isLocationSignSuccess(msg.replace(/^\[位置\]/, '')) && attempts.length > 1 && !msg.includes('成功')) {
      msg = `${msg}（已依次尝试 ${attempts.length} 个预设位置均未通过）`;
    }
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
    // 单个位置直接签
    const { address, activeId, lat, lon, ...cookies } = args;
    const formdata = new URLSearchParams({
      address: String(address || ''),
      activeId: String(activeId || ''),
      uid: String(cookies._uid || ''),
      clientip: '',
      useragent: '',
      latitude: String(lat ?? '').trim(),
      longitude: String(lon ?? '').trim(),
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
      },
      formdata
    );
    const raw = String(result.data ?? '').trim();
    msg = formatLocationResponse(raw);
  } else {
    // 多个位置尝试
    const { activeId, presetAddress, ...cookies } = args;
    for (let i = 0; i < presetAddress.length; i++) {
      const item = presetAddress[i];
      const formdata = new URLSearchParams({
        address: String(item?.address || ''),
        activeId: String(activeId || ''),
        uid: String(cookies._uid || ''),
        clientip: '',
        useragent: '',
        latitude: String(item?.lat ?? '').trim(),
        longitude: String(item?.lon ?? '').trim(),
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
