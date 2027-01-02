import assert from 'assert';
import fs from 'fs';
import path from 'path';

function countRegisteredTestSuites(runAllTestsSource: string): number {
  const arrMatch = runAllTestsSource.match(/const\s+testFiles\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(arrMatch, '未在 scripts/run-all-tests.js 中找到 testFiles 数组');
  const entries = arrMatch[1].match(/['"]build\/test\/[^'"]+\.js['"]/g) || [];
  return entries.length;
}

function validateVersionSync(params: {
  pkgVersion: string;
  mainSource: string;
  readmeSource: string;
  userManualSource: string;
  runAllTestsSource: string;
}): { suiteCount: number } {
  const pkgVersion = String(params.pkgVersion || '').trim();
  assert.match(pkgVersion, /^\d+\.\d+\.\d+$/, `package.json 版本号格式异常：${pkgVersion}`);

  const mainMatch = params.mainSource.match(/const\s+APP_VERSION\s*=\s*['"]v(\d+\.\d+\.\d+)['"]/);
  assert.ok(mainMatch, '未在 src/main.ts 中找到 APP_VERSION 声明');
  const mainVersion = mainMatch[1];

  const readmeMatch = params.readmeSource.match(/<h1[^>]*>[^<]*\bv(\d+\.\d+\.\d+)\b[^<]*<\/h1>/i);
  assert.ok(readmeMatch, '未在 README.md 的 h1 标题中找到 vX.Y.Z 版本号');
  const readmeVersion = readmeMatch[1];

  const manualMatch = params.userManualSource.match(
    /export\s+const\s+RELEASE_NOTES\s*:[^=]*=\s*\[\s*\{[\s\S]*?version\s*:\s*['"]v(\d+\.\d+\.\d+)['"]/
  );
  assert.ok(manualMatch, '未在 src/core/userManual.ts 的 RELEASE_NOTES[0] 中找到版本号');
  const manualVersion = manualMatch[1];

  if (mainVersion !== pkgVersion) {
    throw new Error(`版本不一致：src/main.ts (v${mainVersion}) !== package.json (${pkgVersion})`);
  }
  if (readmeVersion !== pkgVersion) {
    throw new Error(`版本不一致：README.md (v${readmeVersion}) !== package.json (${pkgVersion})，请同步更新 README.md！`);
  }
  if (manualVersion !== pkgVersion) {
    throw new Error(`版本不一致：userManual.ts RELEASE_NOTES[0] (v${manualVersion}) !== package.json (${pkgVersion})`);
  }

  const suiteCount = countRegisteredTestSuites(params.runAllTestsSource);
  const readmeSuiteMatch = params.readmeSource.match(/运行全部\s*(\d+)\s*组自动化回归测试/);
  assert.ok(readmeSuiteMatch, '未在 README.md 中找到「运行全部 N 组自动化回归测试」说明');
  const readmeSuiteCount = Number(readmeSuiteMatch[1]);
  if (readmeSuiteCount !== suiteCount) {
    throw new Error(
      `测试套件数不一致：README.md 写为 ${readmeSuiteCount} 组，实际 scripts/run-all-tests.js 为 ${suiteCount} 组`
    );
  }

  assert.ok(
    params.readmeSource.includes('https://linux.do/') && /LINUX\s*DO/i.test(params.readmeSource),
    'README.md 缺少必须保留的 LINUX DO 友情链接'
  );
  assert.ok(
    /免责声明/.test(params.readmeSource) && /商业代签/.test(params.readmeSource),
    'README.md 缺少显著的个人研究免责声明（严禁商业代签）'
  );

  return { suiteCount };
}

function run() {
  console.log('=== Stage14 版本一致性与 README 门禁校验 ===');

  const rootDir = path.resolve(__dirname, '..');
  // 编译后运行在 build/test/，向上两级才是仓库根目录
  const repoRoot = path.basename(rootDir) === 'build' ? path.resolve(rootDir, '..') : rootDir;

  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const mainSource = fs.readFileSync(path.join(repoRoot, 'src/main.ts'), 'utf8');
  const readmeSource = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  const userManualSource = fs.readFileSync(path.join(repoRoot, 'src/core/userManual.ts'), 'utf8');
  const runAllTestsSource = fs.readFileSync(path.join(repoRoot, 'scripts/run-all-tests.js'), 'utf8');

  // 1. 正向校验当前仓库状态
  const { suiteCount } = validateVersionSync({
    pkgVersion: pkg.version,
    mainSource,
    readmeSource,
    userManualSource,
    runAllTestsSource,
  });
  console.log(
    `  [PASS] 1. package.json / src/main.ts / README.md / userManual.ts 版本一致（v${pkg.version}），测试套件数一致（${suiteCount} 组）`
  );

  // 2. 反向自测：模拟发版时漏更 README（仍停在 v6.1.0），门禁必须直接报错拦截
  assert.throws(
    () =>
      validateVersionSync({
        pkgVersion: pkg.version,
        mainSource,
        readmeSource: readmeSource.replace(
          new RegExp(`v${pkg.version.replace(/\./g, '\\.')}`, 'g'),
          'v6.1.0'
        ),
        userManualSource,
        runAllTestsSource,
      }),
    /README\.md.*v6\.1\.0|版本不一致/i,
    '当 README.md 版本号落后时，门禁必须报错拦截'
  );
  console.log('  [PASS] 2. 反向自测通过：README.md 停留在 v6.1.0 时被立即拦截');

  // 3. 反向自测：src/main.ts 与 package.json 不一致必须被拦截
  assert.throws(
    () =>
      validateVersionSync({
        pkgVersion: pkg.version,
        mainSource: mainSource.replace(`APP_VERSION = 'v${pkg.version}'`, 'APP_VERSION = \'v7.0.0\''),
        readmeSource,
        userManualSource,
        runAllTestsSource,
      }),
    /src\/main\.ts.*v7\.0\.0|版本不一致/i,
    '当 src/main.ts 版本号不一致时，门禁必须报错拦截'
  );
  console.log('  [PASS] 3. 反向自测通过：src/main.ts 版本号失配被立即拦截');

  // 4. 反向自测：userManual.ts RELEASE_NOTES[0] 不一致必须被拦截
  assert.throws(
    () =>
      validateVersionSync({
        pkgVersion: pkg.version,
        mainSource,
        readmeSource,
        userManualSource: userManualSource.replace(`version: 'v${pkg.version}'`, 'version: \'v7.2.0\''),
        runAllTestsSource,
      }),
    /userManual\.ts.*v7\.2\.0|版本不一致/i,
    '当 userManual.ts 首条更新日志版本号不一致时，门禁必须报错拦截'
  );
  console.log('  [PASS] 4. 反向自测通过：userManual.ts 版本号失配被立即拦截');

  // 5. 反向自测：README 测试套件数失配必须被拦截
  assert.throws(
    () =>
      validateVersionSync({
        pkgVersion: pkg.version,
        mainSource,
        readmeSource: readmeSource.replace(/运行全部\s*\d+\s*组自动化回归测试/, '运行全部 19 组自动化回归测试'),
        userManualSource,
        runAllTestsSource,
      }),
    /测试套件数不一致/i,
    '当 README 测试套件数与实际不一致时，门禁必须报错拦截'
  );
  console.log('  [PASS] 5. 反向自测通过：README 测试套件数失配被立即拦截');

  // 6. 反向自测：误删 LINUX DO 友链或免责声明必须被拦截
  assert.throws(
    () =>
      validateVersionSync({
        pkgVersion: pkg.version,
        mainSource,
        readmeSource: readmeSource.replace(/https:\/\/linux\.do\//g, 'https://example.invalid/'),
        userManualSource,
        runAllTestsSource,
      }),
    /LINUX DO/i,
    '误删 LINUX DO 友链时必须被拦截'
  );
  assert.throws(
    () =>
      validateVersionSync({
        pkgVersion: pkg.version,
        mainSource,
        readmeSource: readmeSource.replace(/商业代签/g, '其他用途'),
        userManualSource,
        runAllTestsSource,
      }),
    /免责声明|商业代签/i,
    '误删免责声明时必须被拦截'
  );
  console.log('  [PASS] 6. 反向自测通过：误删 LINUX DO 友链或免责声明被立即拦截');

  console.log('=== Stage14 版本一致性门禁全部通过 ===');
}

run();
