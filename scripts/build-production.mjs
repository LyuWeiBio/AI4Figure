import { monitorParentLifecycle } from './parent-lifecycle.mjs';
import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fingerprintDist, fingerprintSource, manifestPath, projectRoot } from './build-fingerprint.mjs';
import { acquireDistributionLock } from './distribution-lock.mjs';

const originalExit = process.exit.bind(process);
let buildStarted = false;
const parentGuard = monitorParentLifecycle(() => {
  console.error('构建启动进程已结束；已中止后台构建。');
  try {
    if (buildStarted) rmSync(manifestPath, { force: true });
  } finally {
    process.exit = originalExit;
    originalExit(143);
  }
});

let lock;
try {
  lock = await acquireDistributionLock(projectRoot, 'build');
} catch (error) {
  console.error(error instanceof Error ? error.message : '生产构建无法取得 dist 互斥租约。');
  process.exitCode = 1;
}

if (!lock) {
  parentGuard.stop();
} else {
  const sourceBefore = fingerprintSource();
  const originalArgv = process.argv;
  let finalizing = false;

  buildStarted = true;
  rmSync(manifestPath, { force: true });

  async function finalizeBuild() {
    if (finalizing) return;
    finalizing = true;
    let finalCode = process.exitCode ?? 0;
    try {
      lock.assertOwned();
      if (finalCode !== 0) return;
      const sourceAfter = fingerprintSource();
      if (sourceAfter.digest !== sourceBefore.digest) {
        console.error('构建期间源码、配置或依赖锁文件发生变化；已拒绝给产物写入有效指纹，请重新运行 npm run build。');
        finalCode = 1;
        return;
      }
      const dist = fingerprintDist();
      writeFileSync(manifestPath, `${JSON.stringify({ version: 2, source: sourceAfter, dist }, null, 2)}\n`, { mode: 0o644 });
      chmodSync(manifestPath, 0o644);
    } catch (error) {
      console.error(error instanceof Error ? error.message : '无法完成生产构建指纹。');
      finalCode = 1;
    } finally {
      process.exit = originalExit;
      try {
        await lock.release();
      } catch (error) {
        console.error(error instanceof Error ? error.message : '无法释放 dist 互斥租约。');
        finalCode = 1;
      }
      parentGuard.stop();
      originalExit(finalCode);
    }
  }

  process.exit = ((code = 0) => {
    if (code !== 0) {
      // On a failed Vinext build the manifest is already absent. Exiting the
      // process releases the authoritative TCP lease even if cleanup cannot
      // run, while the diagnostic file is harmless and overwritten next time.
      parentGuard.stop();
      process.exit = originalExit;
      originalExit(code);
    }
    void finalizeBuild();
    return undefined;
  });

  try {
    // Run the Vinext CLI inside this lock-owning process. There is no child
    // build that can survive a killed wrapper and continue mutating dist.
    const vinextCli = join(projectRoot, 'node_modules', 'vinext', 'dist', 'cli.js');
    process.argv = [originalArgv[0], vinextCli, 'build'];
    await import(pathToFileURL(vinextCli).href);
  } catch (error) {
    console.error(error instanceof Error ? error.message : '无法启动生产构建。');
    process.exit = originalExit;
    process.exitCode = 1;
    try {
      await lock.release();
    } finally {
      parentGuard.stop();
    }
  } finally {
    process.argv = originalArgv;
  }
}
