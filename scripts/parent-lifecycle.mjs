import { execFileSync } from 'node:child_process';

function observedParent(pid) {
  if (pid === process.pid) return process.ppid;
  if (process.platform === 'win32') return null;
  const output = execFileSync('/bin/ps', ['-o', 'ppid=', '-p', String(pid)], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 1_000,
  }).trim();
  const value = Number(output);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function ancestorLinks(maxDepth = 8) {
  const links = [];
  let pid = process.pid;
  for (let depth = 0; depth < maxDepth; depth += 1) {
    const parentPid = observedParent(pid);
    if (!parentPid || parentPid <= 1) break;
    links.push({ pid, parentPid });
    pid = parentPid;
    if (process.platform === 'win32') break;
  }
  return links;
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

let initialLinks;
try {
  initialLinks = ancestorLinks();
} catch {
  initialLinks = process.ppid > 1 ? [{ pid: process.pid, parentPid: process.ppid }] : [];
}
const configuredParent = Number(process.env.AI4FIGURE_EXPECTED_PARENT_PID);
const expectedParentPid = Number.isSafeInteger(configuredParent) && configuredParent > 1 ? configuredParent : null;

export function monitorParentLifecycle(onLost, intervalMs = 500) {
  if (typeof onLost !== 'function') throw new TypeError('父进程生命周期回调无效。');
  const links = initialLinks;
  const directParent = links.find(({ pid }) => pid === process.pid)?.parentPid;
  const watchedPids = [...new Set([
    ...links.map(({ parentPid }) => parentPid),
    ...(expectedParentPid ? [expectedParentPid] : []),
  ])];
  let stopped = false;
  let timer;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer) clearInterval(timer);
  };
  const intact = () => (!directParent || process.ppid === directParent)
    && watchedPids.every(processExists);
  if (!intact()) {
    stopped = true;
    onLost();
  } else if (watchedPids.length) {
    timer = setInterval(() => {
      if (stopped) return;
      if (intact()) return;
      stop();
      onLost();
    }, Math.max(50, intervalMs));
  }
  return { links, expectedParentPid, stop };
}
