import type { ApiProblem } from '../types';

export type AbortKind = 'client' | 'deadline' | 'peer';

export class RequestAbortedError extends Error {
  constructor(readonly kind: AbortKind) {
    super(kind === 'deadline' ? '任务超过总时限。' : kind === 'client' ? '任务已由客户端取消。' : '任务已取消。');
    this.name = 'RequestAbortedError';
  }
}

export class RequestBodyTooLargeError extends Error {}

export class ServerBusyError extends Error {}

export type RequestContext = {
  id: string;
  startedAt: number;
  deadlineAt: number;
  signal: AbortSignal;
  remainingMs(): number;
  throwIfAborted(): void;
  abort(kind: AbortKind): void;
  dispose(): void;
};

// scripts/start-production.mjs publishes a per-request "client disconnected"
// signal here, because the production server's Request objects carry an inert
// request.signal. Absent in dev and tests, where request.signal is used alone.
function transportAbortSignal(): AbortSignal | undefined {
  const getter = (globalThis as Record<symbol, unknown>)[Symbol.for('ai4figure.clientAbortSignal')];
  const signal = typeof getter === 'function' ? getter() : undefined;
  return signal && typeof (signal as AbortSignal).addEventListener === 'function' ? signal as AbortSignal : undefined;
}

export function createRequestContext(request: Request, totalMs: number): RequestContext {
  const controller = new AbortController();
  const startedAt = Date.now();
  const deadlineAt = startedAt + totalMs;
  let abortKind: AbortKind | null = null;

  const abort = (kind: AbortKind) => {
    if (controller.signal.aborted) return;
    abortKind = kind;
    controller.abort(new RequestAbortedError(kind));
  };
  const onClientAbort = () => abort('client');
  const clientSignals = [request.signal, transportAbortSignal()].filter((signal): signal is AbortSignal => Boolean(signal));
  for (const signal of clientSignals) {
    signal.addEventListener('abort', onClientAbort, { once: true });
    if (signal.aborted) onClientAbort();
  }
  const deadline = setTimeout(() => abort('deadline'), totalMs);

  return {
    id: request.headers.get('x-request-id')?.match(/^[A-Za-z0-9_-]{8,80}$/)?.[0] || crypto.randomUUID(),
    startedAt,
    deadlineAt,
    signal: controller.signal,
    remainingMs: () => Math.max(0, deadlineAt - Date.now()),
    throwIfAborted() {
      if (controller.signal.aborted) throw new RequestAbortedError(abortKind || 'peer');
    },
    abort,
    dispose() {
      clearTimeout(deadline);
      for (const signal of clientSignals) signal.removeEventListener('abort', onClientAbort);
    },
  };
}

export function createChildSignal(parent: RequestContext, capMs: number) {
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort(parent.signal.reason);
  parent.signal.addEventListener('abort', onParentAbort, { once: true });
  if (parent.signal.aborted) onParentAbort();
  const timeoutMs = Math.max(1, Math.min(capMs, parent.remainingMs()));
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException('Provider timeout', 'TimeoutError'));
  }, timeoutMs);
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose() {
      clearTimeout(timeout);
      parent.signal.removeEventListener('abort', onParentAbort);
    },
  };
}

export async function readLimitedJson(request: Request, maxBytes: number, signal: AbortSignal): Promise<{ value: unknown; bytes: number }> {
  if (!request.body) throw new SyntaxError('请求正文为空。');
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let bytes = 0;
  const onAbort = () => reader.cancel(signal.reason).catch(() => undefined);
  signal.addEventListener('abort', onAbort, { once: true });
  let completed = false;
  try {
    while (true) {
      if (signal.aborted) throw signal.reason;
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new RequestBodyTooLargeError('请求正文超过限制。');
      }
      text += decoder.decode(value, { stream: true });
    }
    if (signal.aborted) throw signal.reason;
    text += decoder.decode();
    return { value: JSON.parse(text), bytes };
  } catch (error) {
    if (!completed) await reader.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

type Bucket = { count: number; resetAt: number };

export class MemoryRateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private nextSweepAt = 0;

  constructor(
    private readonly windowMs: number,
    private readonly limit: number,
    private readonly maxBuckets = 10_000,
  ) {}

  consume(key: string, now = Date.now()): number | null {
    this.sweep(now);
    const existing = this.buckets.get(key);
    if (!existing || existing.resetAt <= now) {
      if (this.buckets.size >= this.maxBuckets) return Math.ceil(this.windowMs / 1_000);
      this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
      return null;
    }
    if (existing.count >= this.limit) return Math.max(1, Math.ceil((existing.resetAt - now) / 1_000));
    existing.count += 1;
    return null;
  }

  private sweep(now: number) {
    if (now < this.nextSweepAt && this.buckets.size < this.maxBuckets) return;
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
    this.nextSweepAt = now + 60_000;
  }
}

export class InFlightGate {
  private count = 0;
  constructor(private readonly limit: number) {}

  tryAcquire(): (() => void) | null {
    if (this.count >= this.limit) return null;
    this.count += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.count = Math.max(0, this.count - 1);
    };
  }
}

type GateWaiter = {
  signal: AbortSignal;
  resolve: (release: () => void) => void;
  reject: (error: unknown) => void;
  onAbort: () => void;
};

export class AsyncInFlightGate {
  private count = 0;
  private readonly waiters: GateWaiter[] = [];

  constructor(private readonly limit: number, private readonly maxQueue = 32) {}

  acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (this.count < this.limit) {
      this.count += 1;
      return Promise.resolve(this.releaseOnce());
    }
    if (this.waiters.length >= this.maxQueue) return Promise.reject(new ServerBusyError('出站请求等待队列已满。'));
    return new Promise((resolve, reject) => {
      const waiter: GateWaiter = {
        signal,
        resolve,
        reject,
        onAbort: () => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(signal.reason);
        },
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  private releaseOnce() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.count = Math.max(0, this.count - 1);
      this.drain();
    };
  }

  private drain() {
    while (this.count < this.limit && this.waiters.length) {
      const waiter = this.waiters.shift()!;
      waiter.signal.removeEventListener('abort', waiter.onAbort);
      if (waiter.signal.aborted) {
        waiter.reject(waiter.signal.reason);
        continue;
      }
      this.count += 1;
      waiter.resolve(this.releaseOnce());
    }
  }
}

export function trustsClientIpHeader() {
  return process.env.TRUST_CF_CONNECTING_IP === 'true';
}

// Without a trusted client address every caller shares one rate-limit bucket.
// That is the intended single-user behavior on loopback, but on a public
// origin one client could lock every other user out, so the API refuses to
// run there until the operator confirms a trusted CF-Connecting-IP.
export function publicDeploymentMisconfigured() {
  const hostname = configuredSiteHostname();
  return Boolean(hostname) && !LOOPBACK_HOSTNAMES.has(hostname!) && !trustsClientIpHeader();
}

export const PUBLIC_DEPLOYMENT_MISCONFIGURED_MESSAGE = '公开部署（SITE_ORIGIN 为非本机地址）必须在 Cloudflare 后设置 TRUST_CF_CONNECTING_IP=true，以便按客户端限流；当前配置下拒绝模型调用。';

export function clientId(request: Request) {
  if (!trustsClientIpHeader()) return 'local-anonymous';
  const value = request.headers.get('cf-connecting-ip')?.trim() || '';
  const ipv4 = value.split('.');
  const isIpv4 = ipv4.length === 4 && ipv4.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
  const isIpv6 = value.length <= 45 && value.includes(':') && /^[0-9a-f:]+$/i.test(value) && !value.includes(':::');
  return isIpv4 || isIpv6 ? value : 'local-anonymous';
}

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

function configuredSiteHostname() {
  const value = process.env.SITE_ORIGIN?.trim();
  if (!value) return null;
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
}

// A DNS-rebinding page reaches this server as "same-origin", so Sec-Fetch-Site
// cannot stop it; its attacker-controlled Host name can. Browsers always send
// Host, so a request without one is not a rebinding attempt.
export function isAllowedHost(request: Request) {
  const host = request.headers.get('host');
  if (!host) return true;
  let hostname: string;
  try {
    hostname = new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return false;
  }
  return LOOPBACK_HOSTNAMES.has(hostname) || hostname === configuredSiteHostname();
}

export function problemResponse(problem: ApiProblem, status: number, headers?: HeadersInit) {
  const responseHeaders = new Headers(headers);
  responseHeaders.set('Cache-Control', 'no-store');
  responseHeaders.set('Content-Type', 'application/problem+json');
  if (problem.requestId) responseHeaders.set('X-Request-Id', problem.requestId);
  return Response.json(problem, { status, headers: responseHeaders });
}

export function safeLog(fields: Record<string, unknown>) {
  console.info(JSON.stringify({ service: 'ai4figure', ...fields }));
}
