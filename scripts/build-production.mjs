import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fingerprintDist, fingerprintSource, manifestPath, projectRoot } from './build-fingerprint.mjs';
import { assertInstalledDependencies } from './check-installed-dependencies.mjs';
import { acquireDistributionLock } from './distribution-lock.mjs';
import { monitorParentLifecycle } from './parent-lifecycle.mjs';

let lock;
const parentGuard = monitorParentLifecycle(() => {
  console.error('构建启动进程已结束；已中止后台构建。');
  try {
    if (lock) rmSync(manifestPath, { force: true });
  } finally {
    process.exit(143);
  }
});

const originalArgv = process.argv;
try {
  lock = await acquireDistributionLock(projectRoot, 'build');
  rmSync(manifestPath, { force: true });
  assertInstalledDependencies();
  const sourceBefore = fingerprintSource();
  const { createBuilder } = await import('vite');

  // Vinext enables its production lifecycle and dotenv loading when it sees
  // the Vite build invocation. Await the build in the process holding the lock.
  process.argv = [process.execPath, join(projectRoot, 'node_modules/vite/bin/vite.js'), 'build'];
  const builder = await createBuilder({ root: projectRoot }, null);
  await builder.buildApp();

  lock.assertOwned();
  assertInstalledDependencies();
  const sourceAfter = fingerprintSource();
  if (sourceAfter.digest !== sourceBefore.digest) {
    throw new Error('构建期间源码、配置或依赖锁文件发生变化；已拒绝给产物写入有效指纹，请重新运行 npm run build。');
  }
  const dist = fingerprintDist();
  writeFileSync(manifestPath, `${JSON.stringify({ version: 2, source: sourceAfter, dist }, null, 2)}\n`, { mode: 0o644 });
  chmodSync(manifestPath, 0o644);
} catch (error) {
  console.error(error instanceof Error ? error.message : '生产构建失败。');
  process.exitCode = 1;
} finally {
  process.argv = originalArgv;
  parentGuard.stop();
  await lock?.release();
}
