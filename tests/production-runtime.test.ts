import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';

const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root() {
  const value = mkdtempSync(join(tmpdir(), 'ai4figure-production-test-'));
  temporaryRoots.push(value);
  return value;
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('等待子进程状态变化超时。');
}

describe('local production runtime', () => {
  it('loads production dotenv files with Next-compatible priority', () => {
    const projectRoot = root();
    writeFileSync(join(projectRoot, '.env'), 'AI4FIGURE_TEST_LAYER=base\n');
    writeFileSync(join(projectRoot, '.env.production'), 'AI4FIGURE_TEST_LAYER=production\n');
    writeFileSync(join(projectRoot, '.env.local'), 'AI4FIGURE_TEST_LAYER=local\n');
    writeFileSync(join(projectRoot, '.env.production.local'), 'AI4FIGURE_TEST_LAYER=production-local\nAI4FIGURE_TEST_EXPORTED=file\n');
    const moduleUrl = pathToFileURL(join(process.cwd(), 'scripts', 'production-environment.mjs')).href;
    const source = `
      const { loadProductionEnvironment } = await import(process.argv[1]);
      loadProductionEnvironment(process.argv[2]);
      process.stdout.write(JSON.stringify({ layer: process.env.AI4FIGURE_TEST_LAYER, exported: process.env.AI4FIGURE_TEST_EXPORTED }));
    `;
    const environment: NodeJS.ProcessEnv = { ...process.env, AI4FIGURE_TEST_EXPORTED: 'process' };
    delete environment.AI4FIGURE_TEST_LAYER;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', source, moduleUrl, projectRoot], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: environment,
    });

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ layer: 'production-local', exported: 'process' });
  });

  it('refuses to start a public origin without a trusted client IP and leaves local use alone', async () => {
    const moduleUrl = pathToFileURL(join(process.cwd(), 'scripts', 'public-deployment.mjs')).href;
    const { publicDeploymentProblem } = await import(moduleUrl) as { publicDeploymentProblem: (env: Record<string, string | undefined>) => string | null };
    expect(publicDeploymentProblem({})).toBeNull();
    expect(publicDeploymentProblem({ SITE_ORIGIN: '' })).toBeNull();
    expect(publicDeploymentProblem({ SITE_ORIGIN: 'http://localhost:3000' })).toBeNull();
    expect(publicDeploymentProblem({ SITE_ORIGIN: 'http://[::1]:3000' })).toBeNull();
    expect(publicDeploymentProblem({ SITE_ORIGIN: 'https://figure.example.org' })).toMatch(/TRUST_CF_CONNECTING_IP=true/);
    expect(publicDeploymentProblem({ SITE_ORIGIN: 'https://figure.example.org', TRUST_CF_CONNECTING_IP: 'false' })).toMatch(/服务未启动/);
    expect(publicDeploymentProblem({ SITE_ORIGIN: 'https://figure.example.org', TRUST_CF_CONNECTING_IP: 'true' })).toBeNull();
    expect(publicDeploymentProblem({ SITE_ORIGIN: 'not a url' })).toMatch(/有效的 URL/);
  });

  it('detects loss of an ancestor even while the direct parent remains alive', async () => {
    const projectRoot = root();
    const marker = join(projectRoot, 'parent-lost');
    const moduleUrl = pathToFileURL(join(process.cwd(), 'scripts', 'parent-lifecycle.mjs')).href;
    const childSource = `
      const { writeFileSync } = await import('node:fs');
      const { monitorParentLifecycle } = await import(process.argv[1]);
      monitorParentLifecycle(() => {
        writeFileSync(process.argv[2], 'lost');
        process.exit(42);
      }, 100);
      process.stdout.write('watched:' + process.pid + '\\n');
      setInterval(() => {}, 1000);
    `;
    const parentSource = `
      const { spawn } = await import('node:child_process');
      const child = spawn(process.execPath, ['--input-type=module', '--eval', process.argv[1], process.argv[2], process.argv[3]], { stdio: ['ignore', 'inherit', 'inherit'] });
      process.stdout.write('parent:' + process.pid + ' child:' + child.pid + '\\n');
      setInterval(() => {}, 1000);
    `;
    const grandparentSource = `
      const { spawn } = await import('node:child_process');
      const child = spawn(process.execPath, ['--input-type=module', '--eval', process.argv[1], process.argv[2], process.argv[3], process.argv[4]], { stdio: ['ignore', 'inherit', 'inherit'] });
      process.stdout.write('grandparent:' + process.pid + ' parent:' + child.pid + '\\n');
      setInterval(() => {}, 1000);
    `;
    const grandparent = spawn(process.execPath, [
      '--input-type=module',
      '--eval', grandparentSource,
      parentSource,
      childSource,
      moduleUrl,
      marker,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let parentPid = 0;
    let watchedPid = 0;
    grandparent.stdout.on('data', (chunk) => {
      output += chunk;
      parentPid ||= Number(output.match(/grandparent:\d+ parent:(\d+)/)?.[1] || 0);
      watchedPid ||= Number(output.match(/watched:(\d+)/)?.[1] || 0);
    });

    try {
      await waitUntil(() => parentPid > 0 && watchedPid > 0);
      grandparent.kill('SIGKILL');
      await waitUntil(() => existsSync(marker));
      expect(existsSync(marker)).toBe(true);
      await waitUntil(() => !alive(watchedPid));
    } finally {
      if (alive(grandparent.pid!)) grandparent.kill('SIGKILL');
      if (parentPid && alive(parentPid)) process.kill(parentPid, 'SIGKILL');
      if (watchedPid && alive(watchedPid)) process.kill(watchedPid, 'SIGKILL');
    }
  }, 10_000);

  it('ignores OS and editor junk files in the source fingerprint', async () => {
    const fixture = root();
    for (const directory of ['scripts', 'public', 'lib']) mkdirSync(join(fixture, directory));
    const modulePath = join(fixture, 'scripts/build-fingerprint.mjs');
    copyFileSync(join(process.cwd(), 'scripts/build-fingerprint.mjs'), modulePath);
    const { fingerprintSource } = await import(pathToFileURL(modulePath).href);
    const before = fingerprintSource().digest;
    writeFileSync(join(fixture, 'public', '.DS_Store'), 'junk');
    writeFileSync(join(fixture, 'lib', '.credential-limits.ts.swp'), 'junk');
    expect(fingerprintSource().digest).toBe(before);
  });

  it('rejects installed RSC version drift even with an unchanged build fingerprint', async () => {
    const fixture = root();
    const packages = {
      '': { dependencies: { 'react-server-dom-webpack': '19.3.1', '@vitejs/plugin-rsc': '0.5.38' } },
      'node_modules/react-server-dom-webpack': { version: '19.3.1' },
      'node_modules/@vitejs/plugin-rsc': { version: '0.5.38' },
      'node_modules/platform-specific': { version: '1.0.0', optional: true },
      'node_modules/dev-only': { version: '1.0.0', dev: true },
    };
    for (const directory of ['scripts', 'dist']) mkdirSync(join(fixture, directory));
    for (const name of ['build-fingerprint.mjs', 'check-installed-dependencies.mjs', 'check-build-freshness.mjs']) {
      copyFileSync(join(process.cwd(), 'scripts', name), join(fixture, 'scripts', name));
    }
    const writeJson = (file: string, value: object) => writeFileSync(join(fixture, file), JSON.stringify(value));
    writeJson('package.json', packages['']);
    writeJson('package-lock.json', { lockfileVersion: 3, packages });
    const rsc = 'node_modules/react-server-dom-webpack';
    const plugin = 'node_modules/@vitejs/plugin-rsc';
    const vendor = `${plugin}/dist/vendor/react-server-dom`;
    for (const path of [rsc, vendor]) mkdirSync(join(fixture, path), { recursive: true });
    writeJson(`${plugin}/package.json`, packages[plugin]);
    const rscManifest = { name: 'react-server-dom-webpack', version: '19.3.1' };
    writeJson(`${rsc}/package.json`, rscManifest);
    writeJson(`${vendor}/package.json`, rscManifest);
    writeFileSync(join(fixture, 'dist', 'server.js'), 'built');
    const { fingerprintSource, fingerprintDist, manifestPath } = await import(pathToFileURL(join(fixture, 'scripts', 'build-fingerprint.mjs')).href);
    writeFileSync(manifestPath, JSON.stringify({ version: 2, source: fingerprintSource(), dist: fingerprintDist() }));
    const check = () => spawnSync(process.execPath, [join(fixture, 'scripts', 'check-build-freshness.mjs')], { encoding: 'utf8' });
    expect(check().status).toBe(0);

    writeJson(`${rsc}/package.json`, { ...rscManifest, version: '19.2.8' });
    const stale = check();
    expect(stale.status).toBe(1);
    expect(stale.stderr).toMatch(/19\.2\.8.*npm ci/);
    writeJson(`${rsc}/package.json`, rscManifest);

    writeJson(`${vendor}/package.json`, { ...rscManifest, version: '19.2.8' });
    const staleBundle = check();
    expect(staleBundle.status).toBe(1);
    expect(staleBundle.stderr).toMatch(/内置 React.*19\.2\.8/);
  });

  it('computes the same source fingerprint under different locales', () => {
    const moduleUrl = pathToFileURL(join(process.cwd(), 'scripts', 'build-fingerprint.mjs')).href;
    const source = `const { fingerprintSource } = await import(process.argv[1]); process.stdout.write(fingerprintSource().digest);`;
    const digestUnder = (locale: string) => spawnSync(process.execPath, ['--input-type=module', '--eval', source, moduleUrl], {
      encoding: 'utf8',
      env: { ...process.env, LANG: locale, LC_ALL: locale },
    }).stdout;
    const english = digestUnder('en_US.UTF-8');
    expect(english).toMatch(/^[0-9a-f]{64}$/);
    expect(digestUnder('cs_CZ.UTF-8')).toBe(english);
  });
});
