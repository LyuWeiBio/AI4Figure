import { monitorParentLifecycle } from './parent-lifecycle.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { acquireDistributionLock, distributionLockPort } from './distribution-lock.mjs';
import { projectRoot } from './build-fingerprint.mjs';
import { loadProductionEnvironment } from './production-environment.mjs';
import { publicDeploymentProblem } from './public-deployment.mjs';

const parentGuard = monitorParentLifecycle(() => {
  console.error('服务启动进程已结束；正在停止本地生产服务。');
  process.kill(process.pid, 'SIGTERM');
});

const FORBIDDEN_FETCH_METHODS = new Set(['CONNECT', 'TRACE', 'TRACK']);
const METHOD_REJECTION_HEADERS = {
  'Content-Type': 'text/plain; charset=utf-8',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cache-Control': 'no-store',
  Allow: 'GET, HEAD, POST, OPTIONS, PUT, PATCH, DELETE',
};

function option(args, longName, shortName) {
  let value;
  for (let index = 0; index < args.length; index += 1) {
    const entry = args[index];
    if (entry.startsWith(`${longName}=`)) value = entry.slice(longName.length + 1);
    else if (entry === longName || entry === shortName) value = args[index + 1];
  }
  return value;
}

function startOptions() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('用法：npm start -- [--port 3000] [--hostname 127.0.0.1]');
    return null;
  }
  const portValue = option(args, '--port', '-p') ?? process.env.PORT ?? '3000';
  const port = Number(portValue);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('端口必须是 1–65535 之间的整数。');
  const requestedHost = option(args, '--hostname', '-H') ?? '127.0.0.1';
  if (requestedHost !== '127.0.0.1' && requestedHost !== 'localhost' && requestedHost !== '::1') {
    throw new Error('本地版本只允许监听 loopback；hostname 必须是 127.0.0.1、localhost 或 ::1。');
  }
  return { port, host: requestedHost === 'localhost' ? '127.0.0.1' : requestedHost };
}

// vinext builds each route's Request without a signal, so request.signal never
// aborts in production. Expose a per-request signal that fires when the client
// connection closes before the response finished; lib/server/request-runtime.ts
// reads it through this well-known global.
const clientAbortStorage = new AsyncLocalStorage();
globalThis[Symbol.for('ai4figure.clientAbortSignal')] = () => clientAbortStorage.getStore();

function installMethodGuard(server) {
  const listeners = server.listeners('request');
  server.removeAllListeners('request');
  server.on('request', (request, response) => {
    if (FORBIDDEN_FETCH_METHODS.has(request.method || '')) {
      request.resume();
      response.writeHead(405, METHOD_REJECTION_HEADERS);
      response.end('Method Not Allowed');
      return;
    }
    const clientAbort = new AbortController();
    response.once('close', () => {
      if (!response.writableFinished) clientAbort.abort();
    });
    clientAbortStorage.run(clientAbort.signal, () => {
      for (const listener of listeners) listener.call(server, request, response);
    });
  });
  server.on('connect', (_request, socket) => {
    const lines = Object.entries(METHOD_REJECTION_HEADERS).map(([key, value]) => `${key}: ${value}`).join('\r\n');
    socket.end(`HTTP/1.1 405 Method Not Allowed\r\n${lines}\r\nContent-Length: 18\r\nConnection: close\r\n\r\nMethod Not Allowed`);
  });
}

async function run() {
  let lock;
  let server;
  try {
    loadProductionEnvironment(projectRoot);
    const options = startOptions();
    if (!options) return;
    const deploymentProblem = publicDeploymentProblem();
    if (deploymentProblem) throw new Error(deploymentProblem);
    const leasePort = distributionLockPort(projectRoot);
    if (options.port === leasePort) {
      throw new Error(`端口 ${leasePort} 保留给本项目的本地 dist 互斥租约，请为站点选择其他端口。`);
    }
    lock = await acquireDistributionLock(projectRoot, 'server');
    if (options.port === lock.owner.port) {
      throw new Error(`端口 ${lock.owner.port} 保留给本项目的本地 dist 互斥租约，请为站点选择其他端口。`);
    }
    const freshness = spawnSync(process.execPath, [join(projectRoot, 'scripts', 'check-build-freshness.mjs')], {
      cwd: projectRoot,
      env: process.env,
      stdio: 'inherit',
    });
    if (freshness.error) throw freshness.error;
    if (freshness.status !== 0) throw new Error('生产构建未通过新鲜度校验，服务未启动。');
    const serverModulePath = join(projectRoot, 'node_modules', 'vinext', 'dist', 'server', 'prod-server.js');
    if (!existsSync(serverModulePath)) throw new Error('缺少 vinext 生产服务器依赖，请重新运行 npm ci。');
    const { startProdServer } = await import(pathToFileURL(serverModulePath).href);
    const started = await startProdServer({ ...options, outDir: join(projectRoot, 'dist') });
    server = started.server;
    installMethodGuard(server);
    await new Promise((resolve, reject) => {
      let shutdownTimer;
      const shutdown = (signal) => {
        process.exitCode = signal === 'SIGINT' ? 130 : 143;
        server.close();
        shutdownTimer ||= setTimeout(() => server.closeAllConnections?.(), 5_000);
        shutdownTimer.unref?.();
      };
      process.once('SIGINT', () => shutdown('SIGINT'));
      process.once('SIGTERM', () => shutdown('SIGTERM'));
      process.once('SIGHUP', () => shutdown('SIGTERM'));
      server.once('close', resolve);
      server.once('error', reject);
    });
  } finally {
    parentGuard.stop();
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    await lock?.release();
  }
}

run().catch((error) => {
  console.error(error instanceof Error ? error.message : '生产服务启动失败。');
  process.exitCode = 1;
});
