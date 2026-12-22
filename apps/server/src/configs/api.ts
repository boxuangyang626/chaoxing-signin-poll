export const SIGN_HOSTS = {
  ORIGIN: 'mobilelearn.chaoxing.com',
  DATA_XXT: 'data-xxt.aichaoxing.com',
};

export const LOGIN_PAGE = {
  URL: 'https://passport2.chaoxing.com/mlogin?fid=&newversion=true&refer=http%3A%2F%2Fi.chaoxing.com',
  METHOD: 'GET',
};
export const LOGIN = {
  URL: 'https://passport2.chaoxing.com/fanyalogin',
  METHOD: 'POST',
};
export const USER_INFO_SSO = {
  URL: 'https://sso.chaoxing.com/apis/login/userLogin4Uname.do',
  METHOD: 'POST',
};
export const PRESIGN = {
  URL: 'https://mobilelearn.chaoxing.com/newsign/preSign',
  METHOD: 'POST',
};
export const WEIXIN_PRESIGN = {
  URL: 'https://mobilewx.chaoxing.com/widget/weixin/sign/stuSignController/preSign',
  METHOD: 'GET',
};
export const CHECK_SIGN_CODE = {
  URL: 'https://mobilelearn.chaoxing.com/widget/sign/pcStuSignController/checkSignCode',
  METHOD: 'GET',
};
export const SIGN_DETAIL = {
  URL: 'https://mobilelearn.chaoxing.com/newsign/signDetail',
  METHOD: 'GET',
};
export const CHECK_FACE_RESULT = {
  URL: 'https://mobilelearn.chaoxing.com/pptSign/check-face-result',
  METHOD: 'GET',
};
export const FACE_PROFILE_PHOTO = {
  URL: 'https://mobilelearn.chaoxing.com/v2/apis/sign/collectionfilephotoEnc',
  METHOD: 'GET',
};
export const CLOUD_SHARED_IMAGE = {
  URL_TEMPLATE: 'https://p.cldisk.com/star4/%s/origin.jpg',
  METHOD: 'GET',
};
export const ANALYSIS = {
  URL: 'https://mobilelearn.chaoxing.com/pptSign/analysis',
  METHOD: 'GET',
};
export const ANALYSIS2 = {
  URL: 'https://mobilelearn.chaoxing.com/pptSign/analysis2',
  METHOD: 'GET',
};
export const PPTSIGN = {
  URL: 'https://mobilelearn.chaoxing.com/pptSign/stuSignajax',
  METHOD: 'POST',
};
export const PPTACTIVEINFO = {
  URL: 'https://mobilelearn.chaoxing.com/v2/apis/active/getPPTActiveInfo',
  METHOD: 'GET',
};
export const CAPTCHA_CONF = {
  URL: 'https://captcha.chaoxing.com/captcha/get/conf',
  METHOD: 'GET',
};
export const CAPTCHA_IMAGE = {
  URL: 'https://captcha.chaoxing.com/captcha/get/verification/image',
  METHOD: 'GET',
};
export const CAPTCHA_RESULT = {
  URL: 'https://captcha.chaoxing.com/captcha/check/verification/result',
  METHOD: 'GET',
};
export const COURSELIST = {
  URL: 'https://mooc1-1.chaoxing.com/visit/courselistdata',
  METHOD: 'POST',
};
export const BACKCLAZZDATA = {
  URL: 'https://mooc1-api.chaoxing.com/mycourse/backclazzdata',
  METHOD: 'GET',
};
export const ACTIVELIST = {
  URL: 'https://mobilelearn.chaoxing.com/v2/apis/active/student/activelist',
  METHOD: 'GET',
};
export const ACCOUNTMANAGE = {
  URL: 'https://passport2.chaoxing.com/mooc/accountManage',
  METHOD: 'GET',
};
export const PANCHAOXING = {
  URL: 'https://pan-yz.chaoxing.com',
  METHOD: 'GET',
};
export const PANLIST = {
  URL: 'https://pan-yz.chaoxing.com/opt/listres',
  METHOD: 'POST',
};
export const PANTOKEN = {
  URL: 'https://pan-yz.chaoxing.com/api/token/uservalid',
  METHOD: 'GET',
};
export const PANUPLOAD = {
  URL: 'https://pan-yz.chaoxing.com/upload',
  METHOD: 'POST',
};
export const WEBIM = {
  URL: 'https://im.chaoxing.com/webim/me',
  METHOD: 'GET',
};

// 无课程的群聊的一些 API
export const CHAT_GROUP = {
  PRESTUSIGN: {
    URL: 'https://mobilelearn.chaoxing.com/sign/preStuSign',
    METHOD: 'GET',
  },
  SIGN: {
    URL: 'https://mobilelearn.chaoxing.com/sign/stuSignajax',
    METHOD: 'POST',
  },
};
