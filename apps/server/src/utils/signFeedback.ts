export function isSignSuccessResult(result: string | null): boolean {
  const text = String(result || '').trim();
  if (!text) return false;
  return text.includes('成功') || text.includes('已签到') || text.includes('签到过了');
}

export function buildEmailSubject(signType: string, result: string | null): string {
  const text = String(result || '');
  if (text.includes('二维码')) return `【需手动扫码】${signType}`;
  if (isSignSuccessResult(text)) {
    return `【签到成功】${signType}`;
  }
  return `【签到失败】${signType}`;
}

export function diagnoseSignFailure(signType: string, result: string | null): string {
  const text = String(result || '');
  const lower = text.toLowerCase();
  if (lower.includes('locationautherror') || text.includes('LCR007')) {
    return '超星拒绝了本次位置签到（locationAuthError_LCR007），常见原因：预设坐标不在老师指定范围内、坐标不是百度坐标系（BD-09）或经纬度写反，或本次活动开启了客户端定位校验。请立即打开学习通手动补签！';
  }
  if (text.includes('登录态已失效') || text.includes('凭证')) {
    return '超星登录凭证可能已失效，请先在手机学习通手动补签，随后重启脚本并选择“手动登录”刷新凭证。';
  }
  if (text.includes('未配置位置')) {
    return '本地尚未配置位置签到预设坐标，请立即打开学习通手动补签，并在重配时补充预设位置。';
  }
  if (text.includes('0.jpg')) {
    return '超星云盘根目录缺少 0.jpg / 0.png，请优先使用拍照代签链接或立即打开学习通手动补签。';
  }
  return `自动${signType}未返回成功状态（接口返回：${text || '空响应'}），请立即打开手机学习通确认并手动补签！`;
}

export function formatLocationActivityInfo(pptInfo: any): string | null {
  if (!pptInfo || typeof pptInfo !== 'object') return null;
  const parts: string[] = [];
  if (pptInfo.ifopenAddress !== undefined && pptInfo.ifopenAddress !== null) {
    parts.push(`指定范围=${Number(pptInfo.ifopenAddress) === 1 ? '是' : '否'}`);
  }
  if (pptInfo.locationText) {
    parts.push(`地点=${String(pptInfo.locationText)}`);
  }
  if (pptInfo.locationRange !== undefined && pptInfo.locationRange !== null && String(pptInfo.locationRange) !== '') {
    parts.push(`半径=${pptInfo.locationRange}m`);
  }
  if (pptInfo.locationLongitude && pptInfo.locationLatitude) {
    parts.push(`中心坐标=${pptInfo.locationLongitude},${pptInfo.locationLatitude}`);
  }
  return parts.length > 0 ? parts.join(' | ') : null;
}
