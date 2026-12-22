import { randomBytes } from 'crypto';
import { CHAT_GROUP, PANCHAOXING, PANLIST, PANUPLOAD } from '../configs/api';
import { cookieSerialize, request } from '../utils/request';
import { executeSignSubmit } from '../utils/signEngine';
export {
  downloadFaceImageByObjectId,
  FaceSignContext,
  getUserProfileFaceObjectId,
  mutateImageForAntiDuplication,
  resolveFaceImageForSign,
} from '../utils/faceHelper';

export const PhotoSign = async (
  args: BasicCookie & {
    fid: string;
    objectId: string;
    name: string;
    activeId: string;
    courseId?: string;
    classId?: string;
  }
): Promise<string> => {
  const { name, activeId, fid, objectId, courseId, classId, ...cookies } = args;
  const formFields: Record<string, string> = {
    activeId: String(activeId || ''),
    uid: String(cookies._uid || ''),
    clientip: '',
    useragent: '',
    latitude: '-1',
    longitude: '-1',
    appType: '15',
    fid: String(fid || ''),
    objectId: String(objectId || ''),
    name: String(name || ''),
  };
  if (courseId) {
    formFields.courseId = String(courseId);
  }

  const submitRes = await executeSignSubmit({
    cookies: { ...cookies, fid },
    activeId,
    courseId,
    classId,
    formFields,
  });

  const msg = submitRes.raw === 'success' ? '[拍照]签到成功' : `[拍照]${submitRes.raw}`;
  console.log(msg);
  return msg;
};

export const PhotoSign_2 = async (
  args: BasicCookie & { objectId: string; activeId: string }
): Promise<string> => {
  const { activeId, objectId, ...cookies } = args;
  const url = `${CHAT_GROUP.SIGN.URL}?activeId=${activeId}&uid=${cookies._uid}&clientip=&useragent=&latitude=-1&longitude=-1&fid=0&objectId=${objectId}`;
  const result = await request(url, {
    headers: {
      Cookie: cookieSerialize(cookies),
    },
    userKey: cookies._uid,
  });
  const msg = result.data === 'success' ? '[拍照]签到成功' : `[拍照]${result.data}`;
  console.log(msg);
  return msg;
};

// 在 Termux 或终端中使用，从云盘获取图片
export const getObjectIdFromcxPan = async (cookies: BasicCookie) => {
  const result = await request(PANCHAOXING.URL, {
    headers: {
      Cookie: cookieSerialize(cookies),
    },
    userKey: cookies._uid,
    disableSignRoute: true,
  });
  const data = String(result.data || '');
  const encMatch = data.match(/enc\s*=\s*"([^"]+)"/);
  const rootdirMatch = data.match(/_rootdir\s*=\s*"([^"]+)"/);
  if (!encMatch?.[1] || !rootdirMatch?.[1]) {
    console.log('未能在云盘页面解析到 enc 或根目录参数，请检查登录状态！');
    return null;
  }
  const enc = encMatch[1];
  const parentId = rootdirMatch[1];

  const query = new URLSearchParams({
    puid: '0',
    shareid: '0',
    parentId,
    page: '1',
    size: '50',
    enc,
  }).toString();

  const resultPanlist = await request(
    `${PANLIST.URL}?${query}`,
    {
      method: PANLIST.METHOD,
      headers: {
        Cookie: cookieSerialize(cookies),
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      },
      userKey: cookies._uid,
      disableSignRoute: true,
    },
    query
  );
  let objectList: any[] = [];
  try {
    const parsed = JSON.parse(resultPanlist.data);
    objectList = Array.isArray(parsed?.list) ? parsed.list : [];
  } catch {
    return null;
  }
  for (let i = 0; i < objectList.length; i++) {
    if (objectList[i]?.name === '0.jpg' || objectList[i]?.name === '0.png') {
      return String(objectList[i].objectId || '');
    }
  }

  console.log('未查询到符合要求的图片，请去网盘检查检查！');
  return null;
};

function detectImageFileMeta(buffer: Buffer): { filename: string; contentType: string } {
  if (buffer.length >= 4 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return { filename: '1.png', contentType: 'image/png' };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { filename: '1.jpg', contentType: 'image/jpeg' };
  }
  return { filename: '1.png', contentType: 'application/octet-stream' };
}

/**
 * 纯原生 Buffer 构造 multipart/form-data（零 form-data 依赖、零临时磁盘文件读写）
 */
export function buildMultipartBuffer(params: {
  fileBuffer: Buffer;
  puid: string;
}): { boundary: string; body: Buffer } {
  const boundary = `----ChaoxingBoundary${randomBytes(12).toString('hex')}`;
  const { filename, contentType } = detectImageFileMeta(params.fileBuffer);
  const parts: Buffer[] = [
    Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
        `Content-Type: ${contentType}\r\n\r\n`,
      'utf8'
    ),
    params.fileBuffer,
    Buffer.from(
      `\r\n--${boundary}\r\n` +
        'Content-Disposition: form-data; name="puid"\r\n\r\n' +
        `${String(params.puid || '')}\r\n` +
        `--${boundary}--\r\n`,
      'utf8'
    ),
  ];
  return {
    boundary,
    body: Buffer.concat(parts),
  };
}

// 直接从内存上传图片获得 objectId（无临时文件、零外部 form-data 依赖）
export const uploadPhoto = async (args: BasicCookie & { buffer: Buffer; token: string }) => {
  const { token, buffer, ...cookies } = args;
  const { boundary, body } = buildMultipartBuffer({
    fileBuffer: buffer,
    puid: String(cookies._uid || ''),
  });

  const result = await request(
    `${PANUPLOAD.URL}?_from=mobilelearn&_token=${encodeURIComponent(token)}`,
    {
      method: PANUPLOAD.METHOD,
      headers: {
        Cookie: cookieSerialize(cookies),
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': String(body.length),
      },
      userKey: cookies._uid,
      disableSignRoute: true,
    },
    body
  );

  return result.data;
};
