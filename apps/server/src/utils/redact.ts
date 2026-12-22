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

export function maskUrlToken(url?: string | null): string {
  const raw = String(url || '').trim();
  if (!raw) return '';
  return raw.replace(/([?&]token=)[^&#\s]+/gi, '$1***');
}

export function sanitizeCpolarLogLine(line: string): string {
  return String(line || '')
    .replace(/("User"\\?:\\?")[^"\\]+/gi, '$1***')
    .replace(/(authtoken[=:\s"']+)[^\s"',}]+/gi, '$1***')
    .replace(/("AuthToken"\\?:\\?")[^"\\]+/gi, '$1***')
    .replace(/(token[=:\s"']+)[^\s"',}]+/gi, '$1***');
}
