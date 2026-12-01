import { afterEach, describe, expect, it } from 'vitest';
import { resolveProviderEndpoint } from '@/lib/provider-config';
import { authorizeProviderEndpoint, officialProviderHosts } from '@/lib/server/provider-security';

const originalCompatibleHosts = process.env.ALLOWED_COMPATIBLE_HOSTS;

afterEach(() => {
  if (originalCompatibleHosts === undefined) delete process.env.ALLOWED_COMPATIBLE_HOSTS;
  else process.env.ALLOWED_COMPATIBLE_HOSTS = originalCompatibleHosts;
});

describe('provider endpoint normalization', () => {
  it('appends only the protocol-specific endpoint', () => {
    expect(resolveProviderEndpoint('openai', 'https://api.openai.com/v1')).toBe('https://api.openai.com/v1/responses');
    expect(resolveProviderEndpoint('anthropic', 'https://api.anthropic.com/v1/messages')).toBe('https://api.anthropic.com/v1/messages');
  });

  it.each([
    'https://localhost/v1',
    'https://localhost./v1',
    'https://127.0.0.1/v1',
    'https://10.0.0.1/v1',
    'http://api.openai.com/v1',
    'https://user:pass@api.openai.com/v1',
  ])('rejects unsafe URL %s', (value) => {
    expect(() => resolveProviderEndpoint('openai', value)).toThrow();
  });

  it('drops an empty trailing ? or # so the saved endpoint matches the server echo', () => {
    expect(resolveProviderEndpoint('openai', 'https://api.openai.com/v1/responses#')).toBe('https://api.openai.com/v1/responses');
    expect(resolveProviderEndpoint('anthropic', 'https://api.anthropic.com/v1/messages?')).toBe('https://api.anthropic.com/v1/messages');
    expect(resolveProviderEndpoint('openai', 'https://api.openai.com/v1?')).toBe('https://api.openai.com/v1/responses');
    expect(resolveProviderEndpoint('compatible', 'https://gateway.example.com/v1#')).toBe('https://gateway.example.com/v1/chat/completions');
    expect(() => resolveProviderEndpoint('openai', 'https://api.openai.com/v1?debug=1')).toThrow(/查询参数/);
  });

  it('rejects a mismatched provider endpoint suffix', () => {
    expect(() => resolveProviderEndpoint('anthropic', 'https://api.anthropic.com/v1/responses')).toThrow(/messages/);
  });

  it('rejects a public proxy under a named provider and directs it to compatible mode', () => {
    expect(() => resolveProviderEndpoint('openai', 'https://proxy.example/v1')).toThrow(/兼容协议/);
  });
});

describe('server-side outbound authorization', () => {
  it('supports the official Kimi Code overseas endpoint and keeps named-provider authorization exact', () => {
    const endpoint = resolveProviderEndpoint('kimi', 'https://api.kimi.ai/coding/v1');
    expect(endpoint).toBe('https://api.kimi.ai/coding/v1/chat/completions');
    expect(authorizeProviderEndpoint('kimi', endpoint).hostname).toBe('api.kimi.ai');
    expect(() => authorizeProviderEndpoint('openai', endpoint)).toThrow(/官方/);
  });

  it('allows only exact official hostnames for named providers', () => {
    expect(authorizeProviderEndpoint('openai', 'https://api.openai.com/v1/responses').hostname).toBe('api.openai.com');
    expect(() => authorizeProviderEndpoint('openai', 'https://api.openai.com.evil.example/v1/responses')).toThrow(/官方/);
    expect(() => authorizeProviderEndpoint('openai', 'https://proxy.example/v1/responses')).toThrow(/兼容协议/);
  });

  it('requires an exact deployment allowlist entry for compatible endpoints', () => {
    process.env.ALLOWED_COMPATIBLE_HOSTS = 'gateway.example, second.example';
    expect(authorizeProviderEndpoint('compatible', 'https://gateway.example/v1/chat/completions').hostname).toBe('gateway.example');
    expect(() => authorizeProviderEndpoint('compatible', 'https://sub.gateway.example/v1/chat/completions')).toThrow(/未获本地部署授权/);
    expect(officialProviderHosts('compatible')).toEqual(['gateway.example', 'second.example']);
  });

  it('rejects compatible hosts when the deployment allowlist is empty', () => {
    delete process.env.ALLOWED_COMPATIBLE_HOSTS;
    expect(() => authorizeProviderEndpoint('compatible', 'https://gateway.example/v1/chat/completions')).toThrow(/ALLOWED_COMPATIBLE_HOSTS/);
  });
});
