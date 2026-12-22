import Router from '@koa/router';
import { ChildProcess, fork } from 'child_process';
import { randomBytes, timingSafeEqual } from 'crypto';
import Koa from 'koa';
import bodyparser from 'koa-bodyparser';
import multiparty from 'multiparty';
import serverless from 'serverless-http';
import { preSign, traverseCourseActivity } from './functions/activity';
import { GeneralSign } from './functions/general';
import { LocationSign } from './functions/location';
import { PhotoSign, uploadPhoto } from './functions/photo';
import { parseChaoxingQRCode, QRCodeSign } from './functions/qrcode';
import { QrCodeScan } from './functions/tencent.qrcode';
import { getAccountInfo, getCourses, getPanToken, userLogin } from './functions/user';
import { getJsonObject } from './utils/file';
import { maskPhone } from './utils/redact';

const ENVJSON = getJsonObject('env.json');

// eslint-disable-next-line turbo/no-undeclared-env-vars
const SERVE_HOST = String(process.env.SERVE_HOST || '127.0.0.1').trim() || '127.0.0.1';
// eslint-disable-next-line turbo/no-undeclared-env-vars
const SERVE_PORT = Number(process.env.SERVE_PORT || 5000) || 5000;
// eslint-disable-next-line turbo/no-undeclared-env-vars
const SERVE_API_TOKEN = String(process.env.SERVE_API_TOKEN || '').trim() || randomBytes(24).toString('hex');
// eslint-disable-next-line turbo/no-undeclared-env-vars
const ALLOWED_CORS_ORIGINS = String(process.env.SERVE_CORS_ORIGIN || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const MAX_UPLOAD_FIELDS_BYTES = 64 * 1024;
const MONITOR_START_TIMEOUT_MS = 15000;

const app = new Koa();
const router = new Router();
const processMap = new Map<string, ChildProcess>();

function isAllowedCorsOrigin(origin?: string): boolean {
  if (!origin) return false;
  if (ALLOWED_CORS_ORIGINS.includes(origin)) return true;
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
}

function verifyApiToken(provided?: string): boolean {
  const token = String(provided || '').trim();
  if (!token) return false;
  const a = Buffer.from(token, 'utf8');
  const b = Buffer.from(SERVE_API_TOKEN, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function parseSingleFileMultipart(
  req: Koa.Request['req']
): Promise<{ fields: Record<string, string>; buffer: Buffer }> {
  return new Promise((resolve, reject) => {
    const form = new multiparty.Form({
      maxFieldsSize: MAX_UPLOAD_FIELDS_BYTES,
      maxFilesSize: MAX_UPLOAD_BYTES,
    });
    const fields: Record<string, string> = {};
    const chunks: Buffer[] = [];
    let fileBytes = 0;
    let fileCount = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    form.on('error', (err: Error) => fail(err));

    form.on('part', (part: any) => {
      if (part.filename !== undefined) {
        fileCount += 1;
        if (fileCount > 1) {
          part.resume();
          fail(new Error('仅允许上传单个文件'));
          return;
        }
        part.on('data', (chunk: Buffer) => {
          fileBytes += chunk.length;
          if (fileBytes > MAX_UPLOAD_BYTES) {
            part.resume();
            fail(new Error('上传文件超过 5MB 上限'));
            return;
          }
          chunks.push(chunk);
        });
        part.on('error', (err: Error) => fail(err));
        part.on('close', () => part.resume());
      } else {
        part.resume();
      }
    });

    form.on('field', (name: string, str: string) => {
      fields[name] = str;
    });

    form.on('close', () => {
      if (settled) return;
      settled = true;
      resolve({ fields, buffer: Buffer.concat(chunks) });
    });

    form.parse(req);
  });
}

router.get('/', async (ctx) => {
  ctx.body = '<h1 style="text-align: center">Welcome, chaoxing-sign-cli API service is running.</h1>';
});

router.post('/login', async (ctx) => {
  const { phone, password } = (ctx.request.body || {}) as any;
  const params = await userLogin(phone, password);
  if (typeof params === 'string') {
    ctx.body = params;
    return;
  }
  params.name = (await getAccountInfo(params)) || '获取失败';
  console.log(`[API] 用户登录成功: ${maskPhone(phone)}`);
  ctx.body = params;
});

router.post('/activity', async (ctx) => {
  const { uid, _d, vc3, uf } = (ctx.request.body || {}) as any;
  const courses = await getCourses(uid, _d, vc3);
  if (typeof courses === 'string') {
    ctx.body = courses;
    return;
  }
  const activity = await traverseCourseActivity({
    courses,
    uf,
    _d,
    _uid: uid,
    vc3,
  });
  if (typeof activity === 'string') {
    ctx.body = activity;
    return;
  }
  await preSign({
    uf,
    _d,
    vc3,
    _uid: uid,
    ...activity,
  });
  ctx.body = activity;
});

router.post('/qrcode', async (ctx) => {
  const { name, fid, uid, activeId, uf, _d, vc3, enc, lat, lon, address, altitude } = (ctx.request.body || {}) as any;
  const res = await QRCodeSign({
    enc,
    name,
    fid,
    _uid: uid,
    activeId,
    uf,
    _d,
    vc3,
    lat,
    lon,
    address,
    altitude,
  });
  ctx.body = res === 'success' ? 'success' : res;
});

router.post('/location', async (ctx) => {
  const { uf, _d, vc3, name, uid, lat, lon, fid, address, activeId } = (ctx.request.body || {}) as any;
  const res = await LocationSign({
    uf,
    _d,
    vc3,
    name,
    address,
    activeId,
    _uid: uid,
    lat,
    lon,
    fid,
  });
  ctx.body = res === 'success' ? 'success' : res;
});

router.post('/general', async (ctx) => {
  const { uf, _d, vc3, name, activeId, uid, fid } = (ctx.request.body || {}) as any;
  const res = await GeneralSign({
    uf,
    _d,
    vc3,
    name,
    activeId,
    _uid: uid,
    fid,
  });
  ctx.body = res === 'success' ? 'success' : res;
});

router.post('/uvtoken', async (ctx) => {
  const { uf, _d, uid, vc3 } = (ctx.request.body || {}) as any;
  const res = await getPanToken({
    uf,
    _d,
    _uid: uid,
    vc3,
  });
  ctx.body = JSON.parse(res);
});

router.post('/upload', async (ctx) => {
  try {
    const { fields, buffer } = await parseSingleFileMultipart(ctx.req);
    if (buffer.length === 0) {
      ctx.status = 400;
      ctx.body = { code: 400, msg: '未收到有效图片数据' };
      return;
    }
    const res = await uploadPhoto({
      uf: fields['uf'],
      _d: fields['_d'],
      _uid: fields['_uid'],
      vc3: fields['vc3'],
      token: ctx.query._token as string,
      buffer,
    });
    ctx.body = res;
  } catch (err: any) {
    ctx.status = 400;
    ctx.body = { code: 400, msg: err?.message || '上传解析失败' };
  }
});

router.post('/photo', async (ctx) => {
  const { uf, _d, uid, vc3, name, activeId, fid, objectId } = (ctx.request.body || {}) as any;
  const res = await PhotoSign({
    uf,
    _d,
    vc3,
    name,
    activeId,
    _uid: uid,
    fid,
    objectId,
  });
  ctx.body = res === 'success' ? 'success' : res;
});

router.post('/qrocr', async (ctx) => {
  try {
    const { buffer } = await parseSingleFileMultipart(ctx.req);
    if (buffer.length === 0) {
      ctx.status = 400;
      ctx.body = '识别失败';
      return;
    }
    const base64str = buffer.toString('base64');
    const res: any = await QrCodeScan(base64str, 'base64');
    const url = String(res?.CodeResults?.[0]?.Url || '');
    const parsed = parseChaoxingQRCode(url);
    ctx.body = parsed?.enc || '识别失败';
  } catch {
    ctx.body = '识别失败';
  }
});

// 200:监听中，201:未监听，202:登录失败
router.get('/monitor/status/:phone', (ctx) => {
  if (processMap.get(ctx.params.phone)) {
    ctx.body = { code: 200, msg: 'Monitoring' };
  } else {
    ctx.body = { code: 201, msg: 'Suspended' };
  }
});

router.post('/monitor/stop/:phone', (ctx) => {
  const phone = ctx.params.phone;
  const process_monitor = processMap.get(phone);
  if (process_monitor !== undefined) {
    process_monitor.kill('SIGTERM');
    processMap.delete(phone);
  }
  ctx.body = { code: 201, msg: 'Suspended' };
});

// 通过 IPC 传递敏感凭证与配置，严禁通过命令行 argv 暴露 Cookie / SMTP 授权码
router.post('/monitor/start/:phone', async (ctx) => {
  const phone = ctx.params.phone;
  if (processMap.get(phone) !== undefined) {
    ctx.body = { code: 200, msg: 'Already started' };
    return;
  }
  const rawPayload = String(ctx.request.rawBody || '').trim();
  if (!rawPayload) {
    ctx.status = 400;
    ctx.body = { code: 400, msg: 'Missing monitor payload' };
    return;
  }

  const process_monitor = fork(
    process.argv[1].endsWith('ts') ? 'monitor.ts' : 'monitor.js',
    ['--auth-ipc'],
    {
      cwd: __dirname,
      detached: false,
      stdio: [null, null, null, 'ipc'],
    }
  );

  const cleanupChild = () => {
    if (processMap.get(phone) === process_monitor) {
      processMap.delete(phone);
    }
  };
  process_monitor.on('exit', cleanupChild);
  process_monitor.on('error', cleanupChild);

  const response = await new Promise((resolve) => {
    let settled = false;
    const finish = (val: { code: number; msg: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    const timer = setTimeout(() => {
      try {
        process_monitor.kill('SIGTERM');
      } catch {
        // 忽略清理异常
      }
      cleanupChild();
      finish({ code: 504, msg: 'Monitor Startup Timeout' });
    }, MONITOR_START_TIMEOUT_MS);

    process_monitor.on('message', (msg) => {
      switch (msg) {
        case 'success': {
          processMap.set(phone, process_monitor);
          finish({ code: 200, msg: 'Started Successfully' });
          break;
        }
        case 'authfail': {
          cleanupChild();
          finish({ code: 202, msg: 'Authentication Failed' });
          break;
        }
        case 'notconfigured': {
          cleanupChild();
          finish({ code: 203, msg: 'Not Configured' });
          break;
        }
      }
    });

    process_monitor.once('exit', () => {
      finish({ code: 500, msg: 'Monitor Process Exited Unexpectedly' });
    });

    process_monitor.once('error', () => {
      finish({ code: 500, msg: 'Monitor Process Error' });
    });

    process_monitor.send({ type: 'init', phone, payload: rawPayload });
  });

  ctx.body = response;
});

app.use(async (ctx, next) => {
  try {
    await next();
  } catch (err: any) {
    console.error('[API 服务异常]', err?.message || err);
    ctx.status = 500;
    ctx.body = { code: 500, msg: 'Internal Server Error' };
  }
});

app.use(async (ctx, next) => {
  const origin = ctx.get('Origin');
  if (isAllowedCorsOrigin(origin)) {
    ctx.set('Access-Control-Allow-Origin', origin);
    ctx.set('Vary', 'Origin');
  }
  ctx.set('Access-Control-Allow-Headers', 'Content-Type, X-API-Token');
  ctx.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  ctx.set('X-Content-Type-Options', 'nosniff');
  ctx.set('X-Frame-Options', 'DENY');
  if (ctx.method === 'OPTIONS') {
    ctx.set('Access-Control-Max-Age', '300');
    ctx.status = 204;
    ctx.body = '';
    return;
  }
  if (ctx.path !== '/') {
    const providedToken = ctx.get('X-API-Token');
    if (!verifyApiToken(providedToken)) {
      ctx.status = 401;
      ctx.body = { code: 401, msg: 'Unauthorized: invalid or missing X-API-Token' };
      return;
    }
  }
  await next();
});

app.use(bodyparser({ enableTypes: ['json', 'form', 'text'], jsonLimit: '1mb', formLimit: '1mb', textLimit: '1mb' }));
app.use(router.routes());

const shutdown = () => {
  processMap.forEach((pcs) => {
    try {
      pcs.kill('SIGTERM');
    } catch {
      // 忽略清理异常
    }
  });
  processMap.clear();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGBREAK', shutdown);

if (!ENVJSON?.env?.SERVERLESS) {
  app.listen(SERVE_PORT, SERVE_HOST, () => {
    console.log(`API Server: http://${SERVE_HOST}:${SERVE_PORT}`);
    console.log(`[API 安全] 已启用 X-API-Token 鉴权（可通过环境变量 SERVE_API_TOKEN 自定义，当前长度 ${SERVE_API_TOKEN.length}）`);
  });
}

export const main = serverless(app);
export const handler = main;
export const main_handler = main;
