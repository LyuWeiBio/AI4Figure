import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fingerprintDist, fingerprintSource, manifestPath, projectRoot } from './build-fingerprint.mjs';

rmSync(manifestPath, { force: true });
const sourceBefore = fingerprintSource();
const vinextCli = join(projectRoot, 'node_modules', 'vinext', 'dist', 'cli.js');
const result = spawnSync(process.execPath, [vinextCli, 'build'], {
  cwd: projectRoot,
  env: process.env,
  stdio: 'inherit',
});

if (result.error) {
  console.error(`无法启动生产构建：${result.error.message}`);
  process.exit(1);
}
if (result.status !== 0) process.exit(result.status ?? 1);

const sourceAfter = fingerprintSource();
if (sourceAfter.digest !== sourceBefore.digest) {
  console.error('构建期间源码、配置或依赖锁文件发生变化；已拒绝给产物写入有效指纹，请重新运行 npm run build。');
  process.exit(1);
}

const dist = fingerprintDist();
writeFileSync(manifestPath, `${JSON.stringify({ version: 2, source: sourceAfter, dist }, null, 2)}\n`, { mode: 0o644 });
chmodSync(manifestPath, 0o644);
