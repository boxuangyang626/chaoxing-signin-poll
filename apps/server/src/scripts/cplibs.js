/* eslint-disable @typescript-eslint/no-var-requires */
const { execSync } = require('child_process');
const fs = require('fs');
const { join } = require('path');

const options = {
  windowsHide: true,
  stdio: 'inherit',
  cwd: join(__dirname, '../../'),
};

if (process.platform === 'win32') {
  execSync('copy .\\src\\utils\\websdk3.1.4.js .\\build\\utils\\websdk3.1.4.js', options);
} else {
  execSync('cp ./src/utils/websdk3.1.4.js ./build/utils/websdk3.1.4.js', options);
}

// 复制前端离线二维码识别脚本到 build/assets
const srcQrAsset = join(__dirname, '../assets/qr-decoder.min.js');
const buildAssetDir = join(__dirname, '../../build/assets');
if (fs.existsSync(srcQrAsset)) {
  fs.mkdirSync(buildAssetDir, { recursive: true });
  fs.copyFileSync(srcQrAsset, join(buildAssetDir, 'qr-decoder.min.js'));
}

// 仅在首次编译且 build/configs/storage.json 不存在时初始化，避免覆盖用户已保存的本地账号与配置
const buildStoragePath = join(__dirname, '../../build/configs/storage.json');
const srcStoragePath = join(__dirname, '../configs/storage.json');
if (!fs.existsSync(buildStoragePath) && fs.existsSync(srcStoragePath)) {
  fs.mkdirSync(join(__dirname, '../../build/configs'), { recursive: true });
  fs.copyFileSync(srcStoragePath, buildStoragePath);
}
