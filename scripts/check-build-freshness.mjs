import { readFileSync } from 'node:fs';
import { fingerprintDist, fingerprintSource, manifestPath } from './build-fingerprint.mjs';
import { assertInstalledDependencies } from './check-installed-dependencies.mjs';

try {
  assertInstalledDependencies();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

let recorded;
try {
  recorded = JSON.parse(readFileSync(manifestPath, 'utf8'));
} catch {
  console.error('缺少有效的生产构建指纹；请先运行 npm run build。');
  process.exit(1);
}

const source = fingerprintSource();
const dist = fingerprintDist();
if (recorded?.version !== 2
  || recorded?.source?.algorithm !== source.algorithm
  || recorded?.source?.digest !== source.digest
  || recorded?.dist?.algorithm !== dist.algorithm
  || recorded?.dist?.digest !== dist.digest) {
  console.error('生产构建已落后于当前源码、依赖或 dist 内容；请重新运行 npm run build。');
  process.exit(1);
}
