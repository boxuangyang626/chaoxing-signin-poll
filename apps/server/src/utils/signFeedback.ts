export function isSignSuccessResult(result: string | null): boolean {
  const text = String(result || '').trim();
  if (!text) return false;
  return text.includes('成功') || text.includes('已签到') || text.includes('签到过了');
}

export function buildEmailSubject(signType: string, result: string | null): string {
  const text = String(result || '');
  if (text.includes('二维码') && !isSignSuccessResult(text)) return `【需手动扫码】${signType}`;
  if (isSignSuccessResult(text)) {
    return `【签到成功】${signType}`;
  }
  return `【签到失败】${signType}`;
}

export function diagnoseSignFailure(signType: string, result: string | null): string {
  const text = String(result || '');
  const lower = text.toLowerCase();
  if (lower.includes('locationautherror') || text.includes('LCR007')) {
    return '超星拒绝了本次位置签到（locationAuthError_LCR007）：已启用新版学习通协议字段与域前置提交，若仍被拒，常见原因是活动开启了特殊客户端定位/人脸/IP强校验，请立即打开学习通手动补签！';
  }
  if (lower.includes('errorlocation')) {
    const dist = text.match(/errorLocation_([\d.]+)/i)?.[1];
    return `位置不在老师设定范围内${dist ? `（距离签到点约 ${dist} 米）` : ''}，已自动收紧坐标抖动重试仍未通过，请立即打开学习通手动补签！`;
  }
  if (lower.includes('validate')) {
    return '本次签到触发了超星滑块验证码风控且自动滑块求解未通过，请立即打开学习通手动补签！';
  }
  if (text.includes('同一设备不允许重复签到')) {
    return '超星提示同一设备不允许重复签到，自动切换虚拟 deviceCode 重试后仍受限，请立即打开学习通手动补签！';
  }
  if (lower.includes('checkface') || lower.includes('[face]') || lower.includes('facefail')) {
    return '本次签到活动开启了人脸识别校验，自动脚本无法替代活体刷脸，请立即打开手机学习通完成人脸签到！';
  }
  if (lower.includes('success2') || text.includes('签到已截止') || text.includes('已结束')) {
    return '本次签到已截止或记为迟到状态（success2），请打开学习通确认考勤记录！';
  }
  if (lower.includes('fail-need-qrcode')) {
    return '服务端要求提交有效动态二维码参数（enc），请让教室同学重新扫描最新二维码或手动签到！';
  }
  if (text.includes('登录态已失效') || text.includes('凭证')) {
    return '超星登录凭证可能已失效，请先在手机学习通手动补签，随后重启脚本并选择“手动登录”刷新凭证。';
  }
  if (text.includes('未配置位置')) {
    return '本地尚未配置位置签到预设坐标且活动未下发中心点，请立即打开学习通手动补签，并在重配时补充预设位置。';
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
