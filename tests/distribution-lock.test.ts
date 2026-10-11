import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireDistributionLock, distributionLockPath, distributionLockPort } from '@/scripts/distribution-lock.mjs';

const temporaryRoots: string[] = [];
const temporaryLinks: string[] = [];

afterEach(() => {
  for (const link of temporaryLinks.splice(0)) {
    try { unlinkSync(link); } catch { /* already absent */ }
  }
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root() {
  const value = mkdtempSync(join(tmpdir(), 'ai4figure-lock-test-'));
  temporaryRoots.push(value);
  return value;
}

function workerSource(holdMilliseconds: number) {
  return `
    const { acquireDistributionLock } = await import(process.argv[1]);
    try {
      const lock = await acquireDistributionLock(process.argv[2], 'build');
      process.stdout.write('acquired\\n');
      setTimeout(async () => {
        await lock.release();
        process.exit(0);
      }, ${holdMilliseconds});
    } catch {
      process.stdout.write('blocked\\n');
    }
  `;
}

function runWorker(moduleUrl: string, projectRoot: string, holdMilliseconds = 1_500) {
  return new Promise<string>((resolveWorker, rejectWorker) => {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', workerSource(holdMilliseconds), moduleUrl, projectRoot], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let error = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { error += chunk; });
    child.once('error', rejectWorker);
    child.once('exit', (code) => code === 0 ? resolveWorker(output.trim()) : rejectWorker(new Error(error || `worker exited ${code}`)));
  });
}

describe('distribution build/runtime lock', () => {
  it('stores diagnostic metadata outside node_modules so npm ci cannot remove it', () => {
    expect(distributionLockPath('/project')).toBe('/project/.ai4figure-runtime/distribution.lock');
  });

  it('rejects using the reserved lease port as the HTTP listen port', () => {
    const reservedPort = distributionLockPort(process.cwd());
    const result = spawnSync(process.execPath, [join(process.cwd(), 'scripts', 'start-production.mjs'), '--port', String(reservedPort)], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`端口 ${reservedPort} 保留给本项目`);
  });

  it('prevents a build and server from sharing one dist tree', async () => {
    const projectRoot = root();
    const build = await acquireDistributionLock(projectRoot, 'build');
    await expect(acquireDistributionLock(projectRoot, 'server')).rejects.toThrow(/生产构建正在运行/);
    await build.release();
    const server = await acquireDistributionLock(projectRoot, 'server');
    await expect(acquireDistributionLock(projectRoot, 'build')).rejects.toThrow(/生产服务正在运行/);
    await server.release();
  });

  it('treats symlink aliases of the same physical project as one lease', async () => {
    const projectRoot = root();
    const alias = `${projectRoot}-alias`;
    symlinkSync(projectRoot, alias, 'dir');
    temporaryLinks.push(alias);

    expect(distributionLockPath(alias)).toBe(distributionLockPath(projectRoot));
    const server = await acquireDistributionLock(projectRoot, 'server');
    await expect(acquireDistributionLock(alias, 'build')).rejects.toThrow(/生产服务正在运行/);
    await server.release();
  });

  it('keeps the same physical lease when a project directory is renamed', async () => {
    const container = root();
    const original = join(container, 'project');
    const renamed = join(container, 'renamed-project');
    mkdirSync(original);
    const originalPort = distributionLockPort(original);
    const server = await acquireDistributionLock(original, 'server');
    renameSync(original, renamed);

    expect(distributionLockPort(renamed)).toBe(originalPort);
    await expect(acquireDistributionLock(renamed, 'build')).rejects.toThrow(/生产服务正在运行/);
    await server.release();
    const recovered = await acquireDistributionLock(renamed, 'build');
    await recovered.release();
  });

  it('ignores stale diagnostic and reclaim files because the kernel lease is authoritative', async () => {
    const projectRoot = root();
    const lockPath = distributionLockPath(projectRoot);
    mkdirSync(dirname(lockPath), { recursive: true });
    writeFileSync(lockPath, '{"token":"stale-diagnostic"}\n');
    writeFileSync(`${lockPath}.reclaim`, '{"token":"orphaned-reclaim"}\n');

    const acquired = await acquireDistributionLock(projectRoot, 'build');
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).token).toBe(acquired.owner.token);
    await acquired.release();
  });

  it('allows exactly one winner under concurrent acquisition pressure', async () => {
    const projectRoot = root();
    const moduleUrl = pathToFileURL(join(process.cwd(), 'scripts', 'distribution-lock.mjs')).href;
    const results = await Promise.all(Array.from({ length: 24 }, () => runWorker(moduleUrl, projectRoot)));
    expect(results.filter((result) => result === 'acquired')).toHaveLength(1);
    expect(results.filter((result) => result === 'blocked')).toHaveLength(23);
  }, 10_000);

  it('recovers immediately after a SIGKILL without trusting stale metadata', async () => {
    const projectRoot = root();
    const moduleUrl = pathToFileURL(join(process.cwd(), 'scripts', 'distribution-lock.mjs')).href;
    const child = spawn(process.execPath, ['--input-type=module', '--eval', workerSource(60_000), moduleUrl, projectRoot], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise<void>((resolveReady, rejectReady) => {
      let output = '';
      child.stdout.on('data', (chunk) => {
        output += chunk;
        if (output.includes('acquired\n')) resolveReady();
      });
      child.once('error', rejectReady);
      child.once('exit', (code) => rejectReady(new Error(`worker exited before acquiring the lease (${code})`)));
    });
    child.kill('SIGKILL');
    await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));

    const recovered = await acquireDistributionLock(projectRoot, 'server');
    await recovered.release();
  }, 10_000);

  it('does not blame another program when its own busy holder accepts but does not answer', async () => {
    const projectRoot = root();
    const port = distributionLockPort(projectRoot);
    const sockets = new Set<import('node:net').Socket>();
    const silent = createServer((socket) => { sockets.add(socket); });
    await new Promise<void>((resolveListen) => silent.listen({ host: '127.0.0.1', port }, () => resolveListen()));
    try {
      await expect(acquireDistributionLock(projectRoot, 'build')).rejects.toThrow(/没有响应租约检查：可能是本项目正忙的构建或服务/);
      const lockPath = distributionLockPath(projectRoot);
      mkdirSync(dirname(lockPath), { recursive: true });
      writeFileSync(lockPath, JSON.stringify({ kind: 'server', pid: process.pid, port, token: 'busy-holder' }));
      await expect(acquireDistributionLock(projectRoot, 'build')).rejects.toThrow(/生产服务正在运行（进程 \d+），但暂时没有响应租约检查/);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolveClose) => silent.close(() => resolveClose()));
    }
  }, 30_000);
});
