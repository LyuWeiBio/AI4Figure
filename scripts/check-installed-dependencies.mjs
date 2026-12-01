import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { projectRoot } from './build-fingerprint.mjs';

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function installedManifest(path) {
  try {
    return readJson(join(path, 'package.json'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

export function assertInstalledDependencies(root = projectRoot) {
  const lock = readJson(join(root, 'package-lock.json'));
  const dependencies = readJson(join(root, 'package.json')).dependencies ?? {};
  const locked = lock.packages?.['']?.dependencies ?? {};
  if (lock.lockfileVersion !== 3 || !lock.packages?.['']
    || Object.keys(dependencies).length !== Object.keys(locked).length
    || Object.entries(dependencies).some(([name, version]) => locked[name] !== version)) {
    throw new Error('package.json 与 package-lock.json 的生产依赖不一致，请更新锁文件后运行 npm ci。');
  }

  const problems = [];
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!path.startsWith('node_modules/') || entry.dev) continue;
    const installedPath = join(root, path);
    const manifest = installedManifest(installedPath);
    if (!manifest) {
      if (!entry.optional && !entry.devOptional) problems.push(`${path} 缺失`);
      continue;
    }
    if (entry.link) {
      const localPath = join(root, entry.resolved);
      if (realpathSync(installedPath) !== realpathSync(localPath)) {
        problems.push(`${path} 未指向锁文件指定的本地包`);
      }
    } else if (manifest.version !== entry.version) {
      problems.push(`${path} 需要 ${entry.version}，实际为 ${manifest.version ?? '未知版本'}`);
    }
  }

  // The RSC plugin bundles a copy that is invisible to npm's dependency tree.
  const rsc = lock.packages['node_modules/react-server-dom-webpack']?.version;
  const rscVendorPath = 'node_modules/@vitejs/plugin-rsc/dist/vendor/react-server-dom';
  const vendor = installedManifest(join(root, rscVendorPath));
  if (rsc && (vendor?.name !== 'react-server-dom-webpack' || vendor.version !== rsc)) {
    problems.push(`RSC 插件内置 React 需要 ${rsc}，实际为 ${vendor?.version ?? '缺失'}`);
  }

  if (problems.length) {
    const rest = problems.length > 5 ? `等 ${problems.length} 项` : '';
    throw new Error(`已安装依赖与锁文件不一致（${problems.slice(0, 5).join('，')}${rest}）。请运行 npm ci 后重新构建。`);
  }
}

if (import.meta.main) {
  try {
    assertInstalledDependencies();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
