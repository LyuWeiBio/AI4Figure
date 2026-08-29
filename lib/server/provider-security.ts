import type { ProviderId } from '../types';
import { OFFICIAL_PROVIDER_HOSTS } from '../provider-config';

const OFFICIAL_HOSTS = {
  openai: new Set(OFFICIAL_PROVIDER_HOSTS.openai),
  anthropic: new Set(OFFICIAL_PROVIDER_HOSTS.anthropic),
  gemini: new Set(OFFICIAL_PROVIDER_HOSTS.gemini),
  kimi: new Set(OFFICIAL_PROVIDER_HOSTS.kimi),
} satisfies Record<Exclude<ProviderId, 'compatible'>, ReadonlySet<string>>;

function configuredCompatibleHosts() {
  return new Set(
    (process.env.ALLOWED_COMPATIBLE_HOSTS || '')
      .split(',')
      .map((host) => host.trim().toLowerCase())
      .filter((host) => host && !host.endsWith('.') && !host.includes(':')),
  );
}

export function authorizeProviderEndpoint(provider: ProviderId, endpoint: string): URL {
  const url = new URL(endpoint);
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.port && url.port !== '443' || url.username || url.password || url.search || url.hash) {
    throw new Error('出站 API 只允许无凭据、无查询参数的 HTTPS 443 地址。');
  }
  if (host.endsWith('.')) throw new Error('出站 API 域名不能以句点结尾。');

  const allowed = provider === 'compatible'
    ? configuredCompatibleHosts()
    : OFFICIAL_HOSTS[provider];

  if (!allowed.has(host)) {
    if (provider === 'compatible') {
      throw new Error('该兼容 API 主机未获本地部署授权。请将精确域名加入 ALLOWED_COMPATIBLE_HOSTS 后重启服务。');
    }
    throw new Error('命名提供商只允许其官方 API 主机；代理或企业网关请改用“OpenAI 兼容协议”并配置主机白名单。');
  }
  return url;
}

export function officialProviderHosts(provider: ProviderId): string[] {
  return provider === 'compatible' ? [...configuredCompatibleHosts()] : [...OFFICIAL_HOSTS[provider]];
}
