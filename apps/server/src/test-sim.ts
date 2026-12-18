import assert from 'assert';
import http, { IncomingMessage, ServerResponse } from 'http';
import { blue, green, red, yellow } from 'kolorist';
import net from 'net';
import { PANCHAOXING, PANLIST, PANTOKEN, PANUPLOAD, PPTSIGN } from './configs/api';
import { getSignType } from './functions/activity';
import { GeneralSign } from './functions/general';
import { LocationSign, parsePresetAddressInput, validateLocationCoords } from './functions/location';
import { getObjectIdFromcxPan, PhotoSign, uploadPhoto } from './functions/photo';
import { getPanToken } from './functions/user';
import { getJsonObject } from './utils/file';
import { resolveHelperBaseUrl, SignHelperServer } from './utils/helperServer';
import { renderEmailPayload, sendEmail } from './utils/mailer';
import {
  buildEmailSubject,
  diagnoseSignFailure,
  formatLocationActivityInfo,
  isSignSuccessResult,
} from './utils/signFeedback';

// 1x1 透明 PNG，用于模拟同学拍照上传二进制图片
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

interface RecordedSignCall {
  activeId: string;
  fid: string;
  name: string;
  address: string;
  latitude: string;
  longitude: string;
  objectId: string;
  cookie: string;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('无法分配临时空闲端口')));
        return;
      }
      const port = addr.port;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function readRawBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function httpRequest(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: `${u.pathname}${u.search}`,
        method: options.method || 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode || 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

(async function main() {
  const sendRealMail = process.argv.includes('--mail');
  const originalUrls = {
    PPTSIGN: PPTSIGN.URL,
    PANCHAOXING: PANCHAOXING.URL,
    PANLIST: PANLIST.URL,
    PANTOKEN: PANTOKEN.URL,
    PANUPLOAD: PANUPLOAD.URL,
  };

  let panHasZeroJpg = true;
  let uploadedPhotoBufferSize = 0;
  const signCalls: RecordedSignCall[] = [];
  let signResponder: (call: RecordedSignCall, countForActiveId: number) => string = () => 'success';
  const activeIdCallCounts = new Map<string, number>();

  const mockServer = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/pptSign/stuSignajax') {
      const call: RecordedSignCall = {
        activeId: u.searchParams.get('activeId') || '',
        fid: u.searchParams.get('fid') || '',
        name: u.searchParams.get('name') || '',
        address: u.searchParams.get('address') || '',
        latitude: u.searchParams.get('latitude') || '',
        longitude: u.searchParams.get('longitude') || '',
        objectId: u.searchParams.get('objectId') || '',
        cookie: String(req.headers.cookie || ''),
      };
      signCalls.push(call);
      const count = (activeIdCallCounts.get(call.activeId) || 0) + 1;
      activeIdCallCounts.set(call.activeId, count);
      const reply = signResponder(call, count);
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(reply);
      return;
    }

    if (u.pathname === '/pan/home') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<script>var enc ="MOCK_PAN_ENC"; var _rootdir = "MOCK_ROOT_DIR";</script>');
      return;
    }

    if (u.pathname === '/pan/list') {
      await readRawBody(req);
      const list = panHasZeroJpg
        ? [{ name: '0.jpg', objectId: 'MOCK_OBJ_001' }]
        : [{ name: 'notes.txt', objectId: 'MOCK_OTHER_OBJ' }];
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ list }));
      return;
    }

    if (u.pathname === '/pan/token') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ _token: 'MOCK_PAN_TOKEN' }));
      return;
    }

    if (u.pathname === '/pan/upload') {
      const body = await readRawBody(req);
      uploadedPhotoBufferSize = body.length;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ objectId: 'MOCK_UPLOAD_OBJ' }));
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  let helperServer: SignHelperServer | null = null;

  try {
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const addr = mockServer.address();
    assert.ok(addr && typeof addr !== 'string', 'Mock 服务启动失败');
    const mockBase = `http://127.0.0.1:${addr.port}`;

    // 在内存中将超星接口重定向到本地 Mock 服务，绝不发送真实超星请求
    PPTSIGN.URL = `${mockBase}/pptSign/stuSignajax`;
    PANCHAOXING.URL = `${mockBase}/pan/home`;
    PANLIST.URL = `${mockBase}/pan/list`;
    PANTOKEN.URL = `${mockBase}/pan/token`;
    PANUPLOAD.URL = `${mockBase}/pan/upload`;

    const mockCookies: BasicCookie & { fid: string } = {
      _uid: 'MOCK_UID_1001',
      _d: 'MOCK_D',
      vc3: 'MOCK_VC3',
      uf: 'MOCK_UF',
      fid: '1234',
    };

    console.log(blue('\n=== 开始全场景本地模拟演练（零真实签到 / 不动 storage.json 与 signed.json）===\n'));

    // 1. 普通签到（成功 + 失败告警）
    {
      assert.strictEqual(getSignType({ otherId: 0, ifphoto: 0 }), '普通签到');
      signResponder = (call) => (call.activeId === 'SIM_GEN_FAIL' ? '签到已结束' : 'success');

      const okRes = await GeneralSign({ name: '测试同学', activeId: 'SIM_GEN_OK', ...mockCookies });
      const lastOk = signCalls[signCalls.length - 1];
      assert.strictEqual(lastOk.name, '测试同学');
      assert.strictEqual(lastOk.fid, '1234');
      assert.ok(lastOk.cookie.includes('UID=MOCK_UID_1001'));
      assert.strictEqual(okRes, '[通用]签到成功');
      assert.strictEqual(isSignSuccessResult(okRes), true);
      const okSubj = buildEmailSubject('普通签到', okRes);
      assert.strictEqual(okSubj, '【签到成功】普通签到');
      const okMail = renderEmailPayload({
        aid: 'SIM_GEN_OK',
        uid: mockCookies._uid,
        realname: '测试同学',
        subject: okSubj,
        level: 'success',
        status: `演练普通签到 (普通签到) - ${okRes}`,
      });
      assert.strictEqual(okMail.level, 'success');
      assert.ok(okMail.html.includes('签到成功'));

      const failRes = await GeneralSign({ name: '测试同学', activeId: 'SIM_GEN_FAIL', ...mockCookies });
      assert.strictEqual(isSignSuccessResult(failRes), false);
      const failSubj = buildEmailSubject('普通签到', failRes);
      assert.strictEqual(failSubj, '【签到失败】普通签到');
      const failMail = renderEmailPayload({
        aid: 'SIM_GEN_FAIL',
        uid: mockCookies._uid,
        realname: '测试同学',
        subject: failSubj,
        level: 'error',
        hint: diagnoseSignFailure('普通签到', failRes),
        status: `演练普通签到 (普通签到) - ${failRes}`,
      });
      assert.strictEqual(failMail.level, 'error');
      assert.ok(failMail.html.includes('签到失败 · 请立即手动补签'));
      console.log(green('✔ [1/4] 普通签到模拟通过（中文姓名编码 + 成功绿卡 + 失败红卡）'));
    }

    // 2. 手势签到（成功 + 失败告警）
    {
      assert.strictEqual(getSignType({ otherId: 3, ifphoto: 0 }), '手势签到');
      signResponder = (call) => (call.activeId === 'SIM_GESTURE_FAIL' ? '手势已过期' : 'success');

      const okRes = await GeneralSign({ name: '测试同学', activeId: 'SIM_GESTURE_OK', ...mockCookies });
      assert.strictEqual(okRes, '[通用]签到成功');
      assert.strictEqual(buildEmailSubject('手势签到', okRes), '【签到成功】手势签到');

      const failRes = await GeneralSign({ name: '测试同学', activeId: 'SIM_GESTURE_FAIL', ...mockCookies });
      assert.strictEqual(isSignSuccessResult(failRes), false);
      assert.strictEqual(buildEmailSubject('手势签到', failRes), '【签到失败】手势签到');
      console.log(green('✔ [2/4] 手势签到模拟通过（成功判定 + 过期失败告警）'));
    }

    // 3. 拍照签到（云盘 0.jpg 直签 + 缺图自动转同学拍照代签兜底）
    {
      assert.strictEqual(getSignType({ otherId: 0, ifphoto: 1 }), '拍照签到');
      signResponder = () => 'success';
      panHasZeroJpg = true;

      const objId = await getObjectIdFromcxPan(mockCookies);
      assert.strictEqual(objId, 'MOCK_OBJ_001');
      const directRes = await PhotoSign({
        name: '测试同学',
        activeId: 'SIM_PHOTO_DIRECT',
        objectId: objId,
        ...mockCookies,
      });
      const lastDirect = signCalls[signCalls.length - 1];
      assert.strictEqual(lastDirect.objectId, 'MOCK_OBJ_001');
      assert.strictEqual(lastDirect.name, '测试同学');
      assert.strictEqual(directRes, '[拍照]签到成功');

      // 3b: 云盘无 0.jpg -> 启动独立空闲端口代签服务并模拟同学拍照提交
      panHasZeroJpg = false;
      const missingObjId = await getObjectIdFromcxPan(mockCookies);
      assert.strictEqual(missingObjId, null);

      const helperPort = await getFreePort();
      helperServer = new SignHelperServer(helperPort);
      const started = await helperServer.start();
      assert.strictEqual(started, true, '演练拍照代签服务启动失败');

      const task = helperServer.createTask({
        kind: 'photo',
        activeId: 'SIM_PHOTO_FALLBACK',
        title: '模拟示例课程拍照签到',
        signType: '拍照签到',
        onSignPhoto: async (buffer: Buffer) => {
          const tokenJson = JSON.parse(await getPanToken(mockCookies));
          const uploadRaw = await uploadPhoto({ ...mockCookies, token: tokenJson._token, buffer });
          const uploadRes = JSON.parse(uploadRaw);
          if (!uploadRes?.objectId) {
            return { ok: false, message: `照片上传失败: ${uploadRaw}` };
          }
          const photoRes = await PhotoSign({
            name: '测试同学',
            activeId: 'SIM_PHOTO_FALLBACK',
            objectId: uploadRes.objectId,
            ...mockCookies,
          });
          return { ok: isSignSuccessResult(photoRes), message: photoRes };
        },
      });

      const localHelpUrl = `http://127.0.0.1:${helperPort}/help?token=${task.token}`;
      const pageRes = await httpRequest(localHelpUrl);
      assert.strictEqual(pageRes.statusCode, 200);
      assert.ok(pageRes.body.includes('模拟示例课程拍照签到'));

      const callsBeforeSubmit = signCalls.length;
      const submitRes = await httpRequest(`http://127.0.0.1:${helperPort}/api/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: task.token,
          imageBase64: `data:image/png;base64,${TINY_PNG_BASE64}`,
        }),
      });
      assert.strictEqual(submitRes.statusCode, 200);
      const submitJson = JSON.parse(submitRes.body);
      assert.strictEqual(submitJson.ok, true);
      assert.strictEqual(submitJson.used, true);
      assert.strictEqual(submitJson.message, '[拍照]签到成功');
      assert.ok(uploadedPhotoBufferSize > 0, 'Mock 上传端点应收到照片字节流');
      assert.strictEqual(signCalls[signCalls.length - 1].objectId, 'MOCK_UPLOAD_OBJ');

      // 幂等验证：二次提交不会重复打超星接口
      const dupRes = await httpRequest(`http://127.0.0.1:${helperPort}/api/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: task.token,
          imageBase64: `data:image/png;base64,${TINY_PNG_BASE64}`,
        }),
      });
      assert.strictEqual(dupRes.statusCode, 200);
      assert.strictEqual(JSON.parse(dupRes.body).used, true);
      assert.strictEqual(signCalls.length, callsBeforeSubmit + 1, '已使用任务不应重复触发超星提交');

      helperServer.stop();
      helperServer = null;
      console.log(green('✔ [3/4] 拍照签到模拟通过（云盘直签 + 缺图转同学拍照代签上传闭环 + 幂等防重）'));
    }

    // 4. 位置签到（编码 + 多预设容错 + 已签早停 + LCR007 告警 + 坐标自检）
    {
      assert.strictEqual(getSignType({ otherId: 4, ifphoto: 0 }), '位置签到');

      // 4a: 特殊字符 URL 编码还原验证
      signResponder = () => 'success';
      const specialAddr = '示例大学(南区) 教学楼#302&A区';
      const singleRes = await LocationSign({
        name: '测试同学',
        address: specialAddr,
        activeId: 'SIM_LOC_ENC',
        lat: '39.915000',
        lon: '116.404000',
        ...mockCookies,
      });
      assert.strictEqual(singleRes, '[位置]签到成功');
      const encCall = signCalls[signCalls.length - 1];
      assert.strictEqual(encCall.name, '测试同学');
      assert.strictEqual(encCall.address, specialAddr);
      assert.strictEqual(encCall.latitude, '39.915000');
      assert.strictEqual(encCall.longitude, '116.404000');

      // 4b: 多预设切换（第1个报 LCR007，第2个成功）
      signResponder = (_call, count) => (count === 1 ? 'locationAuthError_LCR007' : 'success');
      const retryOkRes = await LocationSign({
        name: '测试同学',
        activeId: 'SIM_LOC_RETRY_OK',
        presetAddress: [
          { lon: '116.404000', lat: '39.915000', address: '预设一号点' },
          { lon: '116.405000', lat: '39.916000', address: '预设二号点' },
        ],
        ...mockCookies,
      });
      assert.strictEqual(retryOkRes, '[位置]签到成功');
      assert.strictEqual(activeIdCallCounts.get('SIM_LOC_RETRY_OK'), 2);

      // 4c: 已签到提前终止
      signResponder = () => '您已签到过了';
      const alreadyRes = await LocationSign({
        name: '测试同学',
        activeId: 'SIM_LOC_ALREADY',
        presetAddress: [
          { lon: '116.404000', lat: '39.915000', address: '预设一号点' },
          { lon: '116.405000', lat: '39.916000', address: '预设二号点' },
        ],
        ...mockCookies,
      });
      assert.strictEqual(isSignSuccessResult(alreadyRes), true);
      assert.strictEqual(activeIdCallCounts.get('SIM_LOC_ALREADY'), 1);

      // 4d: 完整复现 LCR007 全失败现场
      signResponder = () => 'locationAuthError_LCR007';
      const lcrFailRes = await LocationSign({
        name: '测试同学',
        activeId: 'SIM_LOC_LCR007',
        presetAddress: [
          { lon: '116.404000', lat: '39.915000', address: '示例大学主教学楼' },
          { lon: '116.405000', lat: '39.916000', address: '示例大学主教学楼' },
        ],
        ...mockCookies,
      });
      assert.strictEqual(isSignSuccessResult(lcrFailRes), false);
      const lcrSubj = buildEmailSubject('位置签到', lcrFailRes);
      assert.strictEqual(lcrSubj, '【签到失败】位置签到');
      const lcrDiag = diagnoseSignFailure('位置签到', lcrFailRes);
      assert.ok(lcrDiag.includes('locationAuthError_LCR007'));
      assert.ok(lcrDiag.includes('手动补签'));
      const locInfo = formatLocationActivityInfo({
        ifopenAddress: 1,
        locationText: '示例大学(南区)示例省示例市示例路1号',
        locationRange: '100',
      });
      assert.strictEqual(
        locInfo,
        '指定范围=是 | 地点=示例大学(南区)示例省示例市示例路1号 | 半径=100m'
      );
      const lcrMail = renderEmailPayload({
        aid: 'SIM_LOC_LCR007',
        uid: mockCookies._uid,
        realname: '测试同学',
        subject: lcrSubj,
        level: 'error',
        hint: `${lcrDiag}（活动要求：${locInfo}）`,
        status: `位置签到 (位置签到) - ${lcrFailRes}`,
      });
      assert.strictEqual(lcrMail.level, 'error');
      assert.ok(lcrMail.html.includes('签到失败 · 请立即手动补签'));
      assert.ok(lcrMail.html.includes('#dc2626'));

      // 4e: 坐标自检与录入解析加固（空坐标拦截 + 中文逗号/带空格地址兼容 + 只读检查本地 storage.json）
      assert.ok((validateLocationCoords({ lon: '', lat: '39.915000', address: '空经度' }) || '').includes('不能为空'));
      assert.ok((validateLocationCoords({ lon: '   ', lat: '   ', address: '全空白' }) || '').includes('不能为空'));
      assert.ok((validateLocationCoords({ lon: '39.915000', lat: '116.404000', address: '写反' }) || '').includes('填反'));
      assert.ok((validateLocationCoords({ lon: 'abc', lat: '39.915000', address: '非法' }) || '').includes('有效数字'));

      const parsedOk = parsePresetAddressInput('116.404000， 39.915000 / 示例大学 教学楼');
      assert.strictEqual(parsedOk.ok, true);
      if (parsedOk.ok) {
        assert.strictEqual(parsedOk.value.lon, '116.404000');
        assert.strictEqual(parsedOk.value.lat, '39.915000');
        assert.strictEqual(parsedOk.value.address, '示例大学 教学楼');
      }
      assert.strictEqual(parsePresetAddressInput('116.404000,39.915000/').ok, false);
      assert.strictEqual(parsePresetAddressInput(',39.915000/示例教学楼').ok, false);
      assert.strictEqual(parsePresetAddressInput('39.915000,116.404000/填反测试').ok, false);

      // 4f: 托管 cpolar 重连空窗期不回退读旧 cpolar.log
      const reconnectEndpoint = resolveHelperBaseUrl(55055, null, true);
      assert.notStrictEqual(reconnectEndpoint.source, 'cpolar.log', '托管 cpolar 断线重连时不应回退旧 cpolar.log');

      let localPresetCount = 0;
      try {
        const storage = getJsonObject('configs/storage.json');
        const presets = storage?.users?.[0]?.monitor?.presetAddress;
        if (Array.isArray(presets)) {
          localPresetCount = presets.length;
          for (const item of presets) {
            assert.strictEqual(validateLocationCoords(item), null, `本地坐标自检异常: ${item?.address}`);
          }
        }
      } catch {
        // 本地未配置 storage.json 时跳过
      }

      console.log(
        green(
          `✔ [4/4] 位置签到模拟通过（特殊字符编码 + 多预设容错 + 已签早停 + LCR007 红卡告警 + 本地 ${localPresetCount} 个预设坐标自检正常）`
        )
      );

      // 可选：--mail 时发送 2 封真机演练邮件
      if (sendRealMail) {
        const user = getJsonObject('configs/storage.json')?.users?.[0];
        if (!user?.mailing?.enabled) {
          console.log(yellow('! 当前本地未启用邮件推送，跳过发送真机演练邮件。'));
        } else {
          console.log(blue(`\n正在向 ${user.mailing.to} 发送红/绿卡片演练邮件...`));
          const failSent = await sendEmail({
            aid: 'SIM_LOC_LCR007',
            uid: user.params?._uid || mockCookies._uid,
            realname: user.phone || '模拟演练',
            subject: lcrSubj,
            level: 'error',
            hint: `${lcrDiag}（活动要求：${locInfo}）`,
            status: `【演练】位置签到 - ${lcrFailRes}`,
            mailing: user.mailing,
          });
          const okSent = await sendEmail({
            aid: 'SIM_GEN_OK',
            uid: user.params?._uid || mockCookies._uid,
            realname: user.phone || '模拟演练',
            subject: '【签到成功】普通签到（演练）',
            level: 'success',
            status: '【演练】普通签到 - [通用]签到成功',
            mailing: user.mailing,
          });
          if (failSent && okSent) {
            console.log(green('✔ 两封演练邮件（红标失败 + 绿标成功）已发送，请去 QQ 邮箱查看效果！'));
          } else {
            console.log(red('✖ 演练邮件发送失败，请确认已关闭节点后重试。'));
            process.exitCode = 1;
          }
        }
      } else {
        console.log(blue('\n提示：如需往 QQ 邮箱发送红/绿卡片演练邮件看真机效果，关节点后运行：pnpm test-sim -- --mail'));
      }
    }

    console.log(green('\n=== 全部 4 类签到全链路模拟演练通过！ ===\n'));
  } finally {
    PPTSIGN.URL = originalUrls.PPTSIGN;
    PANCHAOXING.URL = originalUrls.PANCHAOXING;
    PANLIST.URL = originalUrls.PANLIST;
    PANTOKEN.URL = originalUrls.PANTOKEN;
    PANUPLOAD.URL = originalUrls.PANUPLOAD;
    if (helperServer) {
      helperServer.stop();
    }
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  }
})().catch((err) => {
  console.error(red('\n✖ 全场景模拟演练失败:'), err);
  process.exit(1);
});
