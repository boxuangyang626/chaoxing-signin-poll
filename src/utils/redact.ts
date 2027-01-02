export function maskPhone(phone?: string | null): string {
  const raw = String(phone || '').trim();
  if (!raw) return '***';
  if (raw.length >= 7) {
    return `${raw.slice(0, 3)}****${raw.slice(-4)}`;
  }
  if (raw.length >= 3) {
    return `${raw.slice(0, 1)}***${raw.slice(-1)}`;
  }
  return '***';
}

export function maskSecret(value?: string | null, visiblePrefix = 4, visibleSuffix = 4): string {
  const raw = String(value || '').trim();
  if (!raw) return '***';
  if (raw.length <= visiblePrefix + visibleSuffix) {
    return '***';
  }
  return `${raw.slice(0, visiblePrefix)}***${raw.slice(-visibleSuffix)}`;
}

const SENSITIVE_PATH_PREFIXES = new Set([
  'hook',
  'hooks',
  'webhook',
  'webhooks',
  'push',
  'notify',
  'bot',
  'trigger',
]);

const SAFE_SINGLE_SEGMENTS = new Set([
  'health',
  'help',
  'sign',
  'login',
  'status',
  'metrics',
  'ping',
  'api',
  'events',
  'overview',
  'notify',
  'webhook',
  'send',
]);

function maskSensitiveSegment(seg: string): string {
  if (seg.length >= 8) {
    return `${seg.slice(0, 3)}***${seg.slice(-3)}`;
  }
  return '***';
}

export function maskUrlToken(url?: string | null): string {
  const raw = String(url || '').trim();
  if (!raw) return '';

  const maskQuery = (text: string): string =>
    text.replace(/([?&](?:access_token|token|key|secret|sign|auth)=)[^&#\s]+/gi, '$1***');

  try {
    const parsed = new URL(raw);
    const hostLower = parsed.hostname.toLowerCase();
    const isBarkHost = hostLower === 'api.day.app' || hostLower.endsWith('.day.app') || hostLower.includes('bark');
    const segments = parsed.pathname.split('/');
    const nonEmptyIndices: number[] = [];
    for (let i = 0; i < segments.length; i++) {
      if (segments[i]) nonEmptyIndices.push(i);
    }

    let pathChanged = false;
    for (let idx = 0; idx < nonEmptyIndices.length; idx++) {
      const segIdx = nonEmptyIndices[idx];
      const seg = segments[segIdx];
      const prevSeg = segIdx > 0 ? segments[segIdx - 1].toLowerCase() : '';

      const isBarkKeySegment = isBarkHost && idx === 0 && seg.length >= 8;
      const isAfterSensitivePrefix = SENSITIVE_PATH_PREFIXES.has(prevSeg) && seg.length >= 8;
      const isStandaloneSecretSegment =
        nonEmptyIndices.length === 1 &&
        seg.length >= 8 &&
        !seg.includes('.') &&
        !SAFE_SINGLE_SEGMENTS.has(seg.toLowerCase());
      const isHighEntropyTokenSegment =
        seg.length >= 20 &&
        /^[A-Za-z0-9_-]+$/.test(seg) &&
        /[A-Za-z]/.test(seg) &&
        /\d/.test(seg);

      if (
        isBarkKeySegment ||
        isAfterSensitivePrefix ||
        isStandaloneSecretSegment ||
        isHighEntropyTokenSegment
      ) {
        segments[segIdx] = maskSensitiveSegment(seg);
        pathChanged = true;
      }
    }

    const maskedPath = pathChanged ? segments.join('/') : parsed.pathname;
    const maskedSearch = maskQuery(parsed.search);
    const authPrefix = parsed.username
      ? `${parsed.username}:${parsed.password ? '***' : ''}@`
      : '';
    return `${parsed.protocol}//${authPrefix}${parsed.host}${maskedPath}${maskedSearch}${parsed.hash}`;
  } catch {
    return maskQuery(raw);
  }
}

export function sanitizeCpolarLogLine(line: string): string {
  return String(line || '')
    .replace(/("User"\\?:\\?")[^"\\]+/gi, '$1***')
    .replace(/(authtoken[=:\s"']+)[^\s"',}]+/gi, '$1***')
    .replace(/("AuthToken"\\?:\\?")[^"\\]+/gi, '$1***')
    .replace(/(\bcx_dash_session=)[^;\s,"']+/gi, '$1***')
    .replace(/\bcxst_[A-Za-z0-9_-]+/g, 'cxst_***')
    .replace(/(token[=:\s"']+)[^\s"',}]+/gi, '$1***');
}
