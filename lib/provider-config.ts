import type { ProviderId } from './types';

export const PROVIDERS: Record<ProviderId, { label: string; defaultModel: string; keyPrefix: string }> = {
  openai: { label: 'OpenAI', defaultModel: 'gpt-5.4', keyPrefix: 'sk-' },
  anthropic: { label: 'Anthropic Claude', defaultModel: 'claude-sonnet-5', keyPrefix: 'sk-ant-' },
  gemini: { label: 'Google Gemini', defaultModel: 'gemini-3.7-flash', keyPrefix: 'AIza' },
  compatible: { label: 'OpenAI 兼容 / 自定义', defaultModel: '', keyPrefix: '' },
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

  const host = url.hostname.toLowerCase();
  const forbidden =
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host.endsWith('.local') ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host);
  if (forbidden) throw new Error('自定义 API 地址不能指向本机或私有网络。');

  if (!/\/(responses|chat\/completions)\/?$/.test(url.pathname)) {
    const base = url.toString().replace(/\/$/, '');
    return base.endsWith('/v1') ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
  }
  return url.toString();
}
