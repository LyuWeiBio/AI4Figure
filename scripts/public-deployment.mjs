const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

// Mirrors publicDeploymentMisconfigured() in lib/server/request-runtime.ts so a
// public origin without a trusted client IP fails at startup rather than on the
// first API call. Local use (SITE_ORIGIN empty or loopback) is unaffected.
export function publicDeploymentProblem(env = process.env) {
  const value = env.SITE_ORIGIN?.trim();
  if (!value) return null;
  let hostname;
  try {
    hostname = new URL(value).hostname.toLowerCase();
  } catch {
    return 'SITE_ORIGIN 不是有效的 URL，服务未启动。';
  }
  if (LOOPBACK_HOSTNAMES.has(hostname) || env.TRUST_CF_CONNECTING_IP === 'true') return null;
  return 'SITE_ORIGIN 指向公开主机名，但未设置 TRUST_CF_CONNECTING_IP=true。公开部署需要可信的客户端 IP 才能按客户端限流，否则所有访问者共享同一限流额度；服务未启动。仅本机使用时请清空 SITE_ORIGIN。';
}
