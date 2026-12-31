import zlib from 'zlib';

const ICON_SIZE = 180;
let cachedAppleTouchIconPng: Buffer | null = null;

function buildCrc32Table(): Uint32Array {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
}

const CRC32_TABLE = buildCrc32Table();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function clamp01(v: number): number {
  if (v <= 0) return 0;
  if (v >= 1) return 1;
  return v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function distToSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  const abx = bx - ax;
  const aby = by - ay;
  const apx = px - ax;
  const apy = py - ay;
  const abLenSq = abx * abx + aby * aby;
  const t = abLenSq > 0 ? clamp01((apx * abx + apy * aby) / abLenSq) : 0;
  const cx = ax + abx * t;
  const cy = ay + aby * t;
  return Math.hypot(px - cx, py - cy);
}

function roundedRectSdf(px: number, py: number, size: number, radius: number): number {
  const half = size * 0.5;
  const dx = Math.abs(px - half) - (half - radius);
  const dy = Math.abs(py - half) - (half - radius);
  const outDist = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
  const inDist = Math.min(Math.max(dx, dy), 0);
  return outDist + inDist - radius;
}

function generateAppleTouchIconPng(): Buffer {
  const width = ICON_SIZE;
  const height = ICON_SIZE;
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);

  const cornerRadius = 40;
  const checkRadius = 10.5;

  for (let y = 0; y < height; y++) {
    const rowOffset = y * stride;
    raw[rowOffset] = 0; // PNG filter type 0 (None)

    for (let x = 0; x < width; x++) {
      const px = x + 0.5;
      const py = y + 0.5;

      // 圆角矩形外轮廓抗锯齿
      const sdf = roundedRectSdf(px, py, width, cornerRadius);
      const bgAlpha = 1 - smoothstep(-0.8, 0.8, sdf);
      if (bgAlpha <= 0) {
        continue;
      }

      // 苹果蓝对角渐变 (#0a84ff -> #0051d5) + 顶部柔光
      const gradT = clamp01((x * 0.45 + y * 0.55) / width);
      const glow = Math.max(0, 1 - Math.hypot((px - 56) / 110, (py - 34) / 88)) * 0.12;
      let r = 10 * (1 - gradT) + 0 * gradT + 255 * glow;
      let g = 132 * (1 - gradT) + 81 * gradT + 255 * glow;
      let b = 255 * (1 - gradT) + 213 * gradT + 255 * glow;

      // 居中 crisp 白色对勾（两段圆头胶囊线段）
      const d1 = distToSegment(px, py, 50, 95, 79, 124);
      const d2 = distToSegment(px, py, 79, 124, 133, 66);
      const dCheck = Math.min(d1, d2);
      const checkAlpha = 1 - smoothstep(checkRadius - 0.9, checkRadius + 0.9, dCheck);

      if (checkAlpha > 0) {
        r = r * (1 - checkAlpha) + 255 * checkAlpha;
        g = g * (1 - checkAlpha) + 255 * checkAlpha;
        b = b * (1 - checkAlpha) + 255 * checkAlpha;
      }

      const idx = rowOffset + 1 + x * 4;
      raw[idx] = Math.min(255, Math.max(0, Math.round(r)));
      raw[idx + 1] = Math.min(255, Math.max(0, Math.round(g)));
      raw[idx + 2] = Math.min(255, Math.max(0, Math.round(b)));
      raw[idx + 3] = Math.min(255, Math.max(0, Math.round(bgAlpha * 255)));
    }
  }

  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const compressed = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function buildManifestJson(title = '超星签到'): string {
  const manifest = {
    name: title,
    short_name: '超星签到',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#f5f5f7',
    theme_color: '#0071e3',
    icons: [
      {
        src: '/apple-touch-icon.png',
        sizes: '180x180',
        type: 'image/png',
        purpose: 'any maskable',
      },
    ],
  };
  return JSON.stringify(manifest, null, 2);
}

export function getAppleTouchIconPng(): Buffer {
  if (!cachedAppleTouchIconPng) {
    cachedAppleTouchIconPng = generateAppleTouchIconPng();
  }
  return cachedAppleTouchIconPng;
}

export function buildServiceWorkerJs(version = 'v7.0.0'): string {
  const safeVersion = String(version || 'v7.0.0').replace(/[^A-Za-z0-9._-]/g, '');
  return [
    `const CACHE_NAME = 'chaoxing-pwa-${safeVersion || 'v7.0.0'}';`,
    'const PRECACHE_URLS = [\'/manifest.json\', \'/apple-touch-icon.png\'];',
    '',
    'self.addEventListener(\'install\', (event) => {',
    '  event.waitUntil(',
    '    caches.open(CACHE_NAME)',
    '      .then((cache) => cache.addAll(PRECACHE_URLS))',
    '      .then(() => self.skipWaiting())',
    '  );',
    '});',
    '',
    'self.addEventListener(\'activate\', (event) => {',
    '  event.waitUntil(',
    '    caches.keys()',
    '      .then((keys) => Promise.all(',
    '        keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))',
    '      ))',
    '      .then(() => self.clients.claim())',
    '  );',
    '});',
    '',
    'self.addEventListener(\'fetch\', (event) => {',
    '  const req = event.request;',
    '  if (req.method !== \'GET\') return;',
    '  let url;',
    '  try {',
    '    url = new URL(req.url);',
    '  } catch (e) {',
    '    return;',
    '  }',
    '  if (url.origin !== self.location.origin) return;',
    '  if (',
    '    url.pathname.startsWith(\'/api/\') ||',
    '    url.pathname === \'/help\' ||',
    '    url.pathname.startsWith(\'/help/\') ||',
    '    url.pathname === \'/sw.js\'',
    '  ) {',
    '    return;',
    '  }',
    '  if (!PRECACHE_URLS.includes(url.pathname)) return;',
    '  event.respondWith(',
    '    caches.match(req).then((cached) => {',
    '      if (cached) return cached;',
    '      return fetch(req).then((res) => {',
    '        if (res && res.ok) {',
    '          const copy = res.clone();',
    '          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));',
    '        }',
    '        return res;',
    '      });',
    '    })',
    '  );',
    '});',
    '',
  ].join('\n');
}
