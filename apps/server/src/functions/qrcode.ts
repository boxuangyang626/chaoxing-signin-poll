import { buildLocationDataJson, jitterLocation } from '../utils/chaoxingProtocol';
import { executeSignSubmit } from '../utils/signEngine';

export const QRCodeSign = async (
  args: BasicCookie & {
    enc: string;
    name: string;
    fid: string;
    activeId: string;
    address: string;
    lat: string;
    lon: string;
    altitude?: string;
    courseId?: string;
    classId?: string;
  }
) => {
  const { enc, name, fid, activeId, lat, lon, address, courseId, classId, ...cookies } = args;
  const jittered = jitterLocation({ lat, lon, address });

  const formFields: Record<string, string> = {
    enc: String(enc || ''),
    name: String(name || ''),
    activeId: String(activeId || ''),
    uid: String(cookies._uid || ''),
    clientip: '',
    latitude: '-1',
    longitude: '-1',
    fid: String(fid || ''),
    appType: '15',
    vpProbability: '-1',
    vpStrategy: '',
  };
  if (courseId) {
    formFields.courseId = String(courseId);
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

  const msg = submitRes.raw === 'success' ? '[二维码]签到成功' : `[二维码]${submitRes.raw}`;
  console.log(msg);
  return msg;
};
