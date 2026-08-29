import nextEnvironment from '@next/env';

export function loadProductionEnvironment(projectRoot) {
  const { loadEnvConfig } = nextEnvironment;
  if (typeof loadEnvConfig !== 'function') throw new Error('缺少 Next.js production 环境变量加载器，请重新运行 npm ci。');
  process.env.NODE_ENV = 'production';
  // false selects production mode. forceReload is safe because this wrapper is
  // the first application loader in a fresh start process and preserves
  // already-exported environment variables over local dotenv files.
  return loadEnvConfig(projectRoot, false, console, true);
}
