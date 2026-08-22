import type { ProviderId } from './types';

export const PROVIDERS: Record<ProviderId, { label: string; defaultModel: string; keyPrefix: string; endpointHint: string }> = {
  openai: { label: 'OpenAI Responses 协议', defaultModel: 'gpt-5.4', keyPrefix: 'sk-', endpointHint: '自动补全 /responses' },
  anthropic: { label: 'Anthropic Messages 协议', defaultModel: 'claude-sonnet-5', keyPrefix: 'sk-ant-', endpointHint: '自动补全 /messages' },
  gemini: { label: 'Gemini Interactions 协议', defaultModel: 'gemini-3.7-flash', keyPrefix: 'AIza', endpointHint: '自动补全 /interactions' },
  kimi: { label: 'Kimi / Coding Plan', defaultModel: 'k3', keyPrefix: 'sk-kimi-', endpointHint: '自动补全 /chat/completions' },
  compatible: { label: 'OpenAI 兼容协议', defaultModel: '', keyPrefix: '', endpointHint: '默认补全 /chat/completions' },
};

const ENDPOINT_SUFFIX: Record<Exclude<ProviderId, 'compatible'>, string> = {
  openai: 'responses',
  anthropic: 'messages',
  gemini: 'interactions',
  kimi: 'chat/completions',
};

const KNOWN_ENDPOINT_SUFFIXES = Object.values(ENDPOINT_SUFFIX);

function validatePublicHttpsUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('请输入有效的 API Base URL。');
  }
  if (url.protocol !== 'https:') throw new Error('API Base URL 必须使用 HTTPS。');
  if (url.username || url.password) throw new Error('API Base URL 中不能包含用户名或密码。');
  if (url.port && url.port !== '443') throw new Error('API Base URL 只允许 HTTPS 443 端口。');
  if (url.search || url.hash) throw new Error('API Base URL 不能包含查询参数或片段。');

  const host = url.hostname.toLowerCase();
  const forbidden =
    !host.includes('.') ||
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host.includes(':') ||
    /^\d+$/.test(host) ||
    /^\d+(?:\.\d+){3}$/.test(host) ||
    host.endsWith('.local') ||
    host.endsWith('.localhost') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa') ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host);
  if (forbidden) throw new Error('API Base URL 必须使用公开 HTTPS 域名，不能使用 IP、本机或私有网络地址。');
  return url;
}

function hasSuffix(pathname: string, suffix: string) {
  return pathname.replace(/\/$/, '').endsWith(`/${suffix}`);
}

export function resolveProviderEndpoint(provider: ProviderId, value: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error('请填写 API Base URL。');
  const url = validatePublicHttpsUrl(trimmed);
  const pathname = url.pathname.replace(/\/$/, '');

  if (provider === 'compatible') {
    if (hasSuffix(pathname, 'responses') || hasSuffix(pathname, 'chat/completions')) return url.toString().replace(/\/$/, '');
    return `${url.toString().replace(/\/$/, '')}/chat/completions`;
  }

  const expectedSuffix = ENDPOINT_SUFFIX[provider];
  const suppliedFullEndpoint = KNOWN_ENDPOINT_SUFFIXES.find((suffix) => hasSuffix(pathname, suffix));
  if (suppliedFullEndpoint && suppliedFullEndpoint !== expectedSuffix) {
    throw new Error(`当前协议需要 /${expectedSuffix} 端点，但你填写的是 /${suppliedFullEndpoint}。`);
  }
  if (suppliedFullEndpoint === expectedSuffix) return url.toString().replace(/\/$/, '');
  return `${url.toString().replace(/\/$/, '')}/${expectedSuffix}`;
}
