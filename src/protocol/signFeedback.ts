export type SignOutcomeCategory =
  | 'SUCCESS'
  | 'ALREADY_SIGNED'
  | 'RETRYABLE_FAILURE'
  | 'MANUAL_ACTION_REQUIRED'
  | 'EXPIRED'
  | 'FINAL_FAILURE';

const NEGATIVE_KEYWORDS = [
  '未成功',
  '不成功',
  '无法成功',
  '未能成功',
  '没有成功',
  '失败',
  '异常',
  '错误',
  '超时',
  '过期',
  '截止',
  '结束',
  '未通过',
  '拒绝',
  '无权',
  '未配置',
  '未找到',
  '暂不支持',
];

const RETRYABLE_PATTERNS = [
  /timeout/i,
  /timed\s*out/i,
  /econn/i,
  /ehostunreach/i,
  /enetunreach/i,
  /socket\s*hang\s*up/i,
  /aborted/i,
  /prematurely/i,
  /too\s*frequent/i,
  /请求频繁/,
  /系统繁忙/,
  /服务器繁忙/,
  /请稍后/,
  /空响应/,
  /\b502\b/,
  /\b503\b/,
  /\b504\b/,
];

const EXPIRED_PATTERNS = [
  /success2/i,
  /签到已截止/,
  /已截止/,
  /已结束/,
  /下次早点哦/,
  /活动已过期/,
];

const MANUAL_ACTION_PATTERNS = [
  /\[二维码\]/,
  /\[签到码\]/,
  /\[face\]/i,
  /checkface/i,
  /facefail/i,
  /validate/i,
  /fail-need-qrcode/i,
  /签到失败，请重新扫描/,
  /\bforbidden\b/i,
  /\b403\b/,
  /未配置位置/,
  /0\.jpg/,
  /人脸/,
];

function stripTypePrefix(raw: string): string {
  return String(raw || '').trim().replace(/^\[[^\]]+\]/, '').trim();
}

/**
 * 严格判定签到是否成功：彻底杜绝「未成功 / 无法成功」被 includes('成功') 误判为成功。
 */
export function isSignSuccessResult(result: string | null): boolean {
  const full = String(result || '').trim();
  if (!full) return false;
  if (NEGATIVE_KEYWORDS.some((kw) => full.includes(kw))) {
    return false;
  }
  const core = stripTypePrefix(full);
  if (
    core === 'success' ||
    core === '签到成功' ||
    core === '代签成功' ||
    core.startsWith('签到成功') ||
    core.endsWith('签到成功') ||
    core.includes('您已签到') ||
    core.includes('已签到') ||
    core.includes('签到过了')
  ) {
    return true;
  }
  return false;
}

export function classifySignOutcome(result: string | null): SignOutcomeCategory {
  const full = String(result || '').trim();
  if (!full) return 'RETRYABLE_FAILURE';

  if (isSignSuccessResult(full)) {
    const core = stripTypePrefix(full);
    if (core.includes('已签到') || core.includes('签到过了')) {
      return 'ALREADY_SIGNED';
    }
    return 'SUCCESS';
  }

  if (EXPIRED_PATTERNS.some((p) => p.test(full))) {
    return 'EXPIRED';
  }
  if (RETRYABLE_PATTERNS.some((p) => p.test(full))) {
    return 'RETRYABLE_FAILURE';
  }
  if (MANUAL_ACTION_PATTERNS.some((p) => p.test(full))) {
    return 'MANUAL_ACTION_REQUIRED';
  }
  return 'FINAL_FAILURE';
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
  if (lower.includes('checkface') || lower.includes('[face]') || lower.includes('facefail') || text.includes('人脸')) {
    return '本次签到活动开启了人脸识别校验，自动流程未能通过或已关闭自动人脸提交，请立即打开手机学习通完成人脸签到！';
  }
  if (lower.includes('success2') || text.includes('签到已截止') || text.includes('已结束')) {
    return '迟到或签到已结束，请打开学习通核对考勤记录！';
  }
  if (lower.includes('fail-need-qrcode') || text.includes('签到失败，请重新扫描')) {
    return '服务端拒绝当前二维码参数（动态码已刷新或缺少有效 enc），请让教室同学重新扫描最新二维码或手动补签！';
  }
  if (lower.includes('forbidden') || /\b403\b/.test(text)) {
    return '超星服务端返回 403 FORBIDDEN（请求被拒或会话触发风控），请先打开手机学习通手动补签，并检查/刷新登录凭证！';
  }
  if (text.includes('登录态已失效') || text.includes('凭证') || text.includes('无权')) {
    return '超星登录凭证可能已失效或无该活动权限，请先在手机学习通手动补签，随后重启脚本并选择“手动登录”刷新凭证。';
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
