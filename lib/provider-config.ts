import type { ProviderId } from './types';

export const KIMI_CODING_BASE_URL = 'https://api.kimi.com/coding/v1';
export const KIMI_CODING_CHAT_ENDPOINT = `${KIMI_CODING_BASE_URL}/chat/completions`;

export const TRUSTED_COMPATIBLE_ENDPOINTS = [
  'https://openrouter.ai/api/v1/chat/completions',
  'https://api.x.ai/v1/chat/completions',
  'https://api.groq.com/openai/v1/chat/completions',
  'https://api.together.xyz/v1/chat/completions',
  'https://api.fireworks.ai/inference/v1/chat/completions',
  'https://api.mistral.ai/v1/chat/completions',
  'https://api.deepseek.com/v1/chat/completions',
  'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
  'https://api.siliconflow.cn/v1/chat/completions',
  'https://router.huggingface.co/v1/chat/completions',
  'https://api.moonshot.ai/v1/chat/completions',
  'https://api.moonshot.cn/v1/chat/completions',
  KIMI_CODING_CHAT_ENDPOINT,
] as const;

const TRUSTED_COMPATIBLE_HOSTS = new Set(TRUSTED_COMPATIBLE_ENDPOINTS.map((value) => new URL(value).hostname));

export const PROVIDERS: Record<ProviderId, { label: string; defaultModel: string; keyPrefix: string }> = {
  openai: { label: 'OpenAI', defaultModel: 'gpt-5.4', keyPrefix: 'sk-' },
  anthropic: { label: 'Anthropic Claude', defaultModel: 'claude-sonnet-5', keyPrefix: 'sk-ant-' },
  gemini: { label: 'Google Gemini', defaultModel: 'gemini-3.7-flash', keyPrefix: 'AIza' },
  kimi: { label: 'Kimi Coding Plan', defaultModel: 'k3', keyPrefix: 'sk-kimi-' },
  compatible: { label: '受信任兼容平台', defaultModel: '', keyPrefix: '' },
};

export function validateCustomEndpoint(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('自定义 API 地址无效。');
  }
  if (url.protocol !== 'https:') throw new Error('自定义 API 地址必须使用 HTTPS。');
  if (url.username || url.password) throw new Error('API 地址中不能包含用户名或密码。');
  if (url.port && url.port !== '443') throw new Error('兼容 API 地址只允许 HTTPS 443 端口。');

  const host = url.hostname.toLowerCase();
  const forbidden =
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host.includes(':') ||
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
  if (forbidden) throw new Error('自定义 API 地址必须使用公开 HTTPS 域名，不能使用 IP、本机或私有网络地址。');
  if (!TRUSTED_COMPATIBLE_HOSTS.has(host)) {
    throw new Error('该兼容 API 域名尚未加入受信任列表。当前支持 OpenRouter、xAI、Groq、Together、Fireworks、Mistral、DeepSeek、DashScope、SiliconFlow、Hugging Face、Kimi 开放平台与 Kimi Coding Plan。');
  }

  if (!/\/(responses|chat\/completions)\/?$/.test(url.pathname)) {
    const base = url.toString().replace(/\/$/, '');
    return base.endsWith('/v1') ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
  }
  return url.toString();
}
