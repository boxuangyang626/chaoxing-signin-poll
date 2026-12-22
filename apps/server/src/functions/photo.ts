import { randomBytes } from 'crypto';
import fs from 'fs';
import { tmpdir } from 'os';
import path from 'path';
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
  const data = result.data;
  const startOfEnc = data.indexOf('enc ="') + 6;
  const enc = data.slice(startOfEnc, data.indexOf('"', startOfEnc));
  const startOfRootdir = data.indexOf('_rootdir = "') + 12;
  const parentId = data.slice(startOfRootdir, data.indexOf('"', startOfRootdir));

  const resultPanlist = await request(
    `${PANLIST.URL}?puid=0&shareid=0&parentId=${parentId}&page=1&size=50&enc=${enc}`,
    {
      method: PANLIST.METHOD,
      headers: {
        Cookie: cookieSerialize(cookies),
      },
      userKey: cookies._uid,
      disableSignRoute: true,
    },
    `puid=0&shareid=0&parentId=${parentId}&page=1&size=50&enc=${enc}`
  );
  const objectList = JSON.parse(resultPanlist.data).list;
  for (let i = 0; i < objectList.length; i++) {
    if (objectList[i].name === '0.jpg' || objectList[i].name === '0.png') {
      return objectList[i].objectId as string;
    }
  }

  console.log('未查询到符合要求的图片，请去网盘检查检查！');
  return null;
};

// 直接上传图片获得 objectId
export const uploadPhoto = async (args: BasicCookie & { buffer: Buffer; token: string }) => {
  const { token, buffer, ...cookies } = args;
  const FormData = (await import('form-data')).default;
  const form = new FormData();
  const tempFilePath = path.join(tmpdir(), randomBytes(16).toString('hex') + '.jpg');

  fs.writeFileSync(tempFilePath, buffer);
  const file = fs.readFileSync(tempFilePath);
  form.append('file', file, { filename: '1.png' });
  form.append('puid', cookies._uid);

  const result = await request(
    `${PANUPLOAD.URL}?_from=mobilelearn&_token=${token}`,
    {
      method: PANUPLOAD.METHOD,
      headers: {
        Cookie: cookieSerialize(cookies),
        'Content-Type': `multipart/form-data;boundary=${form.getBoundary()}`,
      },
      userKey: cookies._uid,
      disableSignRoute: true,
    },
    form.getBuffer()
  );

  fs.unlink(tempFilePath, (err) => {
    err && console.error(err);
  });

  return result.data;
};
