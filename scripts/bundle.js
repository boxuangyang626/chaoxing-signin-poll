'use strict';

const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const srcAsset = path.join(rootDir, 'src', 'assets', 'qr-decoder.min.js');
const distAsset = path.join(distDir, 'assets', 'qr-decoder.min.js');

const entries = [
  { in: path.join(rootDir, 'src', 'main.ts'), out: path.join(distDir, 'main.cjs') },
  { in: path.join(rootDir, 'src', 'test-mail.ts'), out: path.join(distDir, 'test-mail.cjs') },
  { in: path.join(rootDir, 'src', 'test-helper.ts'), out: path.join(distDir, 'test-helper.cjs') },
];

async function run() {
  const start = Date.now();
  const mainOnly = process.argv.includes('--main-only');
  const targetEntries = mainOnly ? entries.slice(0, 1) : entries;
  fs.mkdirSync(distDir, { recursive: true });

  await Promise.all(
    targetEntries.map((entry) =>
      esbuild.build({
        entryPoints: [entry.in],
        outfile: entry.out,
        bundle: true,
        platform: 'node',
        target: 'node20',
        format: 'cjs',
        external: ['onnxruntime-node'],
        minifyWhitespace: true,
        minifySyntax: true,
        minifyIdentifiers: false,
        keepNames: true,
        logLevel: 'warning',
      })
    )
  );

  if (!fs.existsSync(srcAsset)) {
    throw new Error(`缺少二维码离线解码资源文件: ${srcAsset}`);
  }
  fs.mkdirSync(path.dirname(distAsset), { recursive: true });
  fs.copyFileSync(srcAsset, distAsset);

  const elapsedMs = Date.now() - start;
  console.log(`[bundle] ${mainOnly ? '主内核极速' : '单文件'}打包完成（耗时 ${elapsedMs}ms）：`);
  for (const entry of targetEntries) {
    const stat = fs.statSync(entry.out);
    const kb = (stat.size / 1024).toFixed(1);
    console.log(`  - ${path.relative(rootDir, entry.out)} (${kb} KB / ${stat.size} B)`);
  }
  const assetStat = fs.statSync(distAsset);
  console.log(
    `  - ${path.relative(rootDir, distAsset)} (${(assetStat.size / 1024).toFixed(1)} KB / ${assetStat.size} B)`
  );
}

run().catch((err) => {
  console.error('[bundle] 打包失败:', err && err.message ? err.message : err);
  process.exit(1);
});
