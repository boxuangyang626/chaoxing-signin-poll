const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const srcAsset = path.join(rootDir, 'src', 'assets', 'qr-decoder.min.js');
const destAssets = [
  path.join(rootDir, 'build', 'assets', 'qr-decoder.min.js'),
  path.join(rootDir, 'build', 'src', 'assets', 'qr-decoder.min.js'),
];

if (!fs.existsSync(srcAsset)) {
  console.error(`[copy-assets] 缺少资源文件: ${srcAsset}`);
  process.exit(1);
}

for (const dest of destAssets) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(srcAsset, dest);
}

// 生成根目录薄入口垫片，使 build/main.js、build/test-mail.js、build/test-helper.js 可直接启动
const entryShims = [
  ['main.js', './src/main.js'],
  ['test-mail.js', './src/test-mail.js'],
  ['test-helper.js', './src/test-helper.js'],
];

for (const [entryFile, targetRel] of entryShims) {
  const destPath = path.join(rootDir, 'build', entryFile);
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, `'use strict';\nrequire('${targetRel}');\n`, 'utf8');
}
