import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const LEASE_MAGIC = 'AI4FIGURE_DISTRIBUTION_LEASE_V2';
const PORT_BASE = 32_000;
const PORT_COUNT = 8_000;
const PROBE_TIMEOUT_MS = 500;
// The holder answers from its event loop, which a build or a large upload can
// block for a while; a silent connection is retried before anything is blamed.
const CLIENT_PROBE_TIMEOUT_MS = 1_000;
const UNRESPONSIVE_RETRIES = 3;
const MAX_PROBE_BYTES = 8 * 1_024;

export class DistributionLockError extends Error {
  constructor(message, readonlyOwner, options) {
    super(message, options);
    this.name = 'DistributionLockError';
    this.owner = readonlyOwner;
  }
}

function canonicalProjectRoot(projectRoot) {
  const absolute = resolve(projectRoot);
  try {
    return realpathSync.native(absolute);
  } catch (error) {
    // Keep the pure path helpers usable before a project is created. Actual
    // acquisition writes inside the root and will still fail if it is absent.
    if (error?.code === 'ENOENT') return absolute;
    throw error;
  }
}

export function distributionLockPath(projectRoot) {
  // This file is diagnostic only. The kernel-owned loopback listener below is
  // the lease authority, so a crash or npm ci cannot leave a stale lock that
  // blocks this explicitly local-only application.
  return join(canonicalProjectRoot(projectRoot), '.ai4figure-runtime', 'distribution.lock');
}

function physicalProjectKey(canonicalRoot) {
  const stat = statSync(canonicalRoot, { bigint: true });
  if (!stat.isDirectory()) throw new DistributionLockError(`本地项目路径不是目录：${canonicalRoot}。`);
  // Device + inode remains stable across symlink aliases and directory
  // renames, unlike a path string. That keeps one physical dist tree on one
  // authoritative lease even if its local spelling changes mid-process.
  return `${stat.dev}:${stat.ino}`;
}

function projectIdentity(physicalKey) {
  return createHash('sha256').update(physicalKey).digest('hex');
}

function projectPort(physicalKey) {
  const digest = createHash('sha256').update(physicalKey).digest();
  return PORT_BASE + (digest.readUInt32BE(0) % PORT_COUNT);
}

export function distributionLockPort(projectRoot) {
  const canonicalRoot = canonicalProjectRoot(projectRoot);
  return projectPort(physicalProjectKey(canonicalRoot));
}

function closeServer(server) {
  return new Promise((resolveClose, rejectClose) => {
    try {
      server.close((error) => {
        if (error) rejectClose(error);
        else resolveClose();
      });
    } catch (error) {
      if (error?.code === 'ERR_SERVER_NOT_RUNNING') resolveClose();
      else rejectClose(error);
    }
  });
}

function listen(server, port) {
  return new Promise((resolveListen, rejectListen) => {
    const onError = (error) => {
      server.removeListener('listening', onListening);
      rejectListen(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolveListen();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen({ host: '127.0.0.1', port, exclusive: true });
  });
}

function probe(port) {
  return new Promise((resolveProbe) => {
    let settled = false;
    let connected = false;
    let body = '';
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.once('connect', () => { connected = true; });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveProbe(result);
    };
    socket.setEncoding('utf8');
    socket.setTimeout(CLIENT_PROBE_TIMEOUT_MS);
    socket.on('data', (chunk) => {
      body += chunk;
      if (body.length > MAX_PROBE_BYTES) finish({ state: 'occupied' });
    });
    socket.once('end', () => {
      try {
        const value = JSON.parse(body.trim());
        if (value?.magic === LEASE_MAGIC && typeof value.projectId === 'string') {
          finish({ state: 'lease', projectId: value.projectId, owner: value.owner });
          return;
        }
      } catch {
        // An unrelated listener owns the deterministic port. Fail closed.
      }
      finish({ state: 'occupied' });
    });
    // A listener that accepted but sent nothing may be this project's own busy
    // build or server, or a foreign program waiting for the client to speak.
    socket.once('timeout', () => finish({ state: connected && !body ? 'unresponsive' : 'occupied' }));
    socket.once('error', (error) => {
      if (error?.code === 'ECONNREFUSED') finish({ state: 'vacated' });
      else finish({ state: 'occupied' });
    });
  });
}

function diagnosticOwner(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function diagnosticToken(path) {
  const owner = diagnosticOwner(path);
  return typeof owner?.token === 'string' ? owner.token : null;
}

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function ownerAction(kind) {
  return kind === 'server' ? '生产服务正在运行' : kind === 'build' ? '另一个生产构建正在运行' : '分发目录正被另一个进程使用';
}

export async function acquireDistributionLock(projectRoot, kind) {
  if (kind !== 'build' && kind !== 'server') throw new TypeError('分发锁类型必须是 build 或 server。');
  let canonicalRoot;
  try {
    canonicalRoot = realpathSync.native(resolve(projectRoot));
  } catch (error) {
    throw new DistributionLockError(
      `无法解析本地项目目录 ${resolve(projectRoot)}，dist 互斥租约未建立。`,
      undefined,
      { cause: error },
    );
  }
  const lockPath = join(canonicalRoot, '.ai4figure-runtime', 'distribution.lock');
  const physicalKey = physicalProjectKey(canonicalRoot);
  const projectId = projectIdentity(physicalKey);
  const port = projectPort(physicalKey);
  const owner = {
    version: 2,
    kind,
    pid: process.pid,
    hostname: hostname(),
    startedAt: new Date().toISOString(),
    token: randomUUID(),
    port,
  };

  // A deterministic single port deliberately fails closed on an unrelated
  // collision. Trying fallback ports would permit two same-project processes
  // to acquire different listeners during an ownership race.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const sockets = new Set();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.setTimeout(PROBE_TIMEOUT_MS, () => socket.destroy());
      socket.end(`${JSON.stringify({ magic: LEASE_MAGIC, projectId, owner })}\n`);
    });

    try {
      await listen(server, port);
    } catch (error) {
      if (error?.code !== 'EADDRINUSE') throw error;
      let current = await probe(port);
      for (let retry = 0; current.state === 'unresponsive' && retry < UNRESPONSIVE_RETRIES; retry += 1) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 250 * (retry + 1)));
        current = await probe(port);
      }
      if (current.state === 'vacated') continue;
      if (current.state === 'lease' && current.projectId === projectId) {
        throw new DistributionLockError(
          `${ownerAction(current.owner?.kind)}，已拒绝修改或读取同一份 dist。租约端口：127.0.0.1:${port}。请先结束对应进程后重试。`,
          current.owner,
        );
      }
      if (current.state === 'unresponsive') {
        const recorded = diagnosticOwner(lockPath);
        if (recorded?.port === port && processAlive(recorded.pid)) {
          throw new DistributionLockError(
            `${ownerAction(recorded.kind)}（进程 ${recorded.pid}），但暂时没有响应租约检查，可能正忙。租约端口：127.0.0.1:${port}。请稍后重试，或先结束该进程。`,
            recorded,
          );
        }
        throw new DistributionLockError(
          `本机端口 127.0.0.1:${port} 已被占用且没有响应租约检查：可能是本项目正忙的构建或服务，也可能是其他程序。请稍后重试，或检查并结束占用该端口的进程。`,
        );
      }
      throw new DistributionLockError(
        `本机端口 127.0.0.1:${port} 已被其他程序占用，无法安全建立 dist 互斥租约。请结束占用后重试。`,
        current.state === 'lease' ? current.owner : undefined,
      );
    }

    const temporaryDiagnosticPath = `${lockPath}.${owner.token}.tmp`;
    try {
      mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
      writeFileSync(temporaryDiagnosticPath, `${JSON.stringify(owner)}\n`, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
      chmodSync(temporaryDiagnosticPath, 0o600);
      renameSync(temporaryDiagnosticPath, lockPath);
    } catch (error) {
      try { unlinkSync(temporaryDiagnosticPath); } catch { /* preserve the metadata error */ }
      for (const socket of sockets) socket.destroy();
      await closeServer(server);
      throw error;
    }

    let released = false;
    return {
      lockPath,
      owner,
      assertOwned() {
        if (released || !server.listening) throw new DistributionLockError('dist 互斥租约已丢失，操作已中止。', owner);
      },
      async release() {
        if (released) return;
        released = true;
        let releaseError;
        // Remove our diagnostic record before closing the authoritative
        // listener. A successor therefore cannot be created before this token
        // check, and a crashed process merely leaves harmless stale metadata.
        try {
          if (diagnosticToken(lockPath) === owner.token) {
            try { unlinkSync(lockPath); } catch (error) {
              if (error?.code !== 'ENOENT') throw error;
            }
          }
        } catch (error) {
          releaseError = error;
        } finally {
          for (const socket of sockets) socket.destroy();
          try { await closeServer(server); } catch (error) {
            releaseError ??= error;
          }
        }
        if (releaseError) throw releaseError;
      },
    };
  }

  throw new DistributionLockError(`端口 127.0.0.1:${port} 的占用状态持续变化，无法安全取得 dist 互斥租约，请稍后重试。`);
}
