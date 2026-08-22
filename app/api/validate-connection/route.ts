import { KIMI_CODING_CHAT_ENDPOINT, validateCustomEndpoint } from '@/lib/provider-config';
import type { ProviderId, ReasoningEffort } from '@/lib/types';

export const dynamic = 'force-dynamic';

const MAX_REQUEST_BYTES = 24_000;
const RATE_WINDOW_MS = 10 * 60 * 1_000;
const RATE_LIMIT = 20;
const MAX_IN_FLIGHT_REQUESTS = 4;
const PROVIDER_TIMEOUT_MS = 60_000;
const rateBuckets = new Map<string, { count: number; resetAt: number }>();
let inFlightRequests = 0;

class ProviderRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

class RequestBodyTooLargeError extends Error {}

type ConnectionCredential = {
  provider: ProviderId;
  model: string;
  endpoint: string | null;
  apiKey: string;
  reasoningEffort: ReasoningEffort;
  contextTokens: number;
  maxOutputTokens: number;
};

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function textValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeEffort(value: unknown): ReasoningEffort {
  return value === 'minimal' || value === 'low' || value === 'medium' || value === 'high' || value === 'xhigh' || value === 'max' ? value : 'default';
}

function parseCredential(value: unknown): ConnectionCredential {
  const entry = objectValue(value);
  const provider = entry.provider;
  if (provider !== 'openai' && provider !== 'anthropic' && provider !== 'gemini' && provider !== 'kimi' && provider !== 'compatible') {
    throw new Error('模型提供商无效。');
  }

  const model = textValue(entry.model).slice(0, 160);
  const apiKey = textValue(entry.apiKey);
  const contextTokens = Number(entry.contextTokens);
  const maxOutputTokens = Number(entry.maxOutputTokens);
  if (!model) throw new Error('模型 ID 不能为空。');
  if (apiKey.length < 8 || apiKey.length > 4_096) throw new Error('API Key 格式无效。');
  if (!Number.isInteger(contextTokens) || contextTokens < 8_192 || contextTokens > 2_000_000) throw new Error('上下文预算无效。');
  if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 2_048 || maxOutputTokens > 131_072 || maxOutputTokens >= contextTokens) {
    throw new Error('最大输出 tokens 无效。');
  }

  const endpointInput = textValue(entry.endpoint);
  if (endpointInput.length > 2_048) throw new Error('兼容 API 地址过长。');
  return {
    provider,
    model,
    endpoint: provider === 'compatible' ? validateCustomEndpoint(endpointInput) : null,
    apiKey,
    reasoningEffort: normalizeEffort(entry.reasoningEffort),
    contextTokens,
    maxOutputTokens,
  };
}

function consumeRateLimit(request: Request) {
  const now = Date.now();
  const clientId = request.headers.get('cf-connecting-ip') || 'anonymous';
  const existing = rateBuckets.get(clientId);
  if (!existing || existing.resetAt <= now) {
    rateBuckets.set(clientId, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return null;
  }
  if (existing.count >= RATE_LIMIT) return Math.max(1, Math.ceil((existing.resetAt - now) / 1_000));
  existing.count += 1;
  return null;
}

async function readJsonBody(request: Request): Promise<unknown> {
  if (!request.body) throw new Error('请求正文为空。');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_REQUEST_BYTES) {
      await reader.cancel();
      throw new RequestBodyTooLargeError('请求过大。');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

function providerErrorMessage(provider: ProviderId, status: number): string {
  if (provider === 'kimi') {
    if (status === 400 || status === 404 || status === 422) return 'Kimi Coding Plan 拒绝了请求：请检查模型 ID（如 k3）和思考强度。';
    if (status === 401 || status === 403) return 'Kimi Coding Plan Key 无效，或当前会员档位无权使用该模型。请确认 Key 来自 Kimi Code Console，而不是 Kimi 开放平台。';
  }
  if (status === 400 || status === 404 || status === 422) return '提供商拒绝了验证请求，请检查模型 ID、思考强度和兼容端点。';
  if (status === 401) return 'API Key 无效、已撤销或没有访问该模型的权限。';
  if (status === 402) return '提供商账户余额或计费状态异常。';
  if (status === 403) return '该 API Key 没有访问所选模型的权限。';
  if (status === 429) return '已达到提供商的速率或额度限制，请稍后重试。';
  if (status >= 500) return '模型提供商暂时不可用，请稍后重试。';
  return `模型提供商返回 HTTP ${status}，连接未通过。`;
}

function kimiEffort(effort: ReasoningEffort) {
  if (effort === 'default') return null;
  if (effort === 'minimal' || effort === 'low') return 'low';
  if (effort === 'medium' || effort === 'high') return 'high';
  return 'max';
}

function anthropicEffort(effort: ReasoningEffort) {
  if (effort === 'default') return null;
  if (effort === 'minimal' || effort === 'low') return 'low';
  if (effort === 'medium') return 'medium';
  if (effort === 'high') return 'high';
  return 'max';
}

function geminiEffort(effort: ReasoningEffort) {
  if (effort === 'default') return null;
  if (effort === 'minimal') return 'minimal';
  if (effort === 'low') return 'low';
  if (effort === 'medium') return 'medium';
  return 'high';
}

async function sendProviderRequest(credential: ConnectionCredential): Promise<string> {
  let endpoint: string;
  let init: RequestInit;
  const { provider, model, apiKey, reasoningEffort } = credential;

  if (provider === 'openai') {
    endpoint = 'https://api.openai.com/v1/responses';
    init = {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        store: false,
        input: '这是连通性验证。只回复 OK。',
        max_output_tokens: 128,
        ...(reasoningEffort === 'default' ? {} : { reasoning: { effort: reasoningEffort } }),
      }),
    };
  } else if (provider === 'anthropic') {
    endpoint = 'https://api.anthropic.com/v1/messages';
    const effort = anthropicEffort(reasoningEffort);
    init = {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        max_tokens: 128,
        ...(effort ? { output_config: { effort } } : {}),
        messages: [{ role: 'user', content: '这是连通性验证。只回复 OK。' }],
      }),
    };
  } else if (provider === 'gemini') {
    endpoint = 'https://generativelanguage.googleapis.com/v1beta/interactions';
    const effort = geminiEffort(reasoningEffort);
    init = {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'Api-Revision': '2026-05-20', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        store: false,
        input: [{ type: 'text', text: '这是连通性验证。只回复 OK。' }],
        generation_config: { max_output_tokens: 128, ...(effort ? { thinking_level: effort } : {}) },
      }),
    };
  } else if (provider === 'kimi') {
    endpoint = KIMI_CODING_CHAT_ENDPOINT;
    const effort = kimiEffort(reasoningEffort);
    init = {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        max_completion_tokens: 256,
        ...(effort ? { reasoning_effort: effort } : {}),
        prompt_cache_key: 'figure-lens-connectivity',
        messages: [{ role: 'user', content: '这是连通性验证。只回复 OK。' }],
      }),
    };
  } else {
    if (!credential.endpoint) throw new Error('兼容提供商缺少 API 地址。');
    endpoint = credential.endpoint;
    const useResponses = /\/responses\/?$/.test(new URL(endpoint).pathname);
    init = useResponses
      ? {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model,
            store: false,
            input: '这是连通性验证。只回复 OK。',
            max_output_tokens: 128,
            ...(reasoningEffort === 'default' ? {} : { reasoning: { effort: reasoningEffort } }),
          }),
        }
      : {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model,
            max_tokens: 128,
            ...(reasoningEffort === 'default' ? {} : { reasoning_effort: reasoningEffort }),
            messages: [{ role: 'user', content: '这是连通性验证。只回复 OK。' }],
          }),
        };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);
  try {
    const response = await fetch(endpoint, { ...init, redirect: 'manual', signal: controller.signal });
    await response.text();
    if (!response.ok) throw new ProviderRequestError(providerErrorMessage(provider, response.status), response.status);
    return endpoint;
  } finally {
    clearTimeout(timeout);
  }
}

function json(body: Record<string, unknown>, init?: ResponseInit) {
  const headers = new Headers(init?.headers);
  headers.set('Cache-Control', 'no-store');
  return Response.json(body, { ...init, headers });
}

export async function POST(request: Request) {
  const contentType = request.headers.get('content-type') || '';
  if (!contentType.toLowerCase().startsWith('application/json')) return json({ error: '请求必须使用 JSON 格式。' }, { status: 415 });
  const contentLength = Number(request.headers.get('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES) return json({ error: '验证请求过大。' }, { status: 413 });
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'same-site' && fetchSite !== 'none') return json({ error: '不接受跨站模型验证。' }, { status: 403 });

  const retryAfter = consumeRateLimit(request);
  if (retryAfter !== null) return json({ error: '验证过于频繁，请稍后重试。' }, { status: 429, headers: { 'Retry-After': String(retryAfter) } });
  if (inFlightRequests >= MAX_IN_FLIGHT_REQUESTS) return json({ error: '当前验证请求较多，请稍后重试。' }, { status: 503 });

  inFlightRequests += 1;
  try {
    const credential = parseCredential(await readJsonBody(request));
    const startedAt = performance.now();
    const endpoint = await sendProviderRequest(credential);
    const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
    return json({
      ok: true,
      provider: credential.provider,
      model: credential.model,
      endpoint: new URL(endpoint).origin + new URL(endpoint).pathname,
      latencyMs,
      checkedAt: new Date().toISOString(),
      note: '密钥、端点、模型与思考参数已通过最小请求验证；上下文预算仅完成配置范围校验。',
    });
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) return json({ error: '验证请求过大。' }, { status: 413 });
    if (error instanceof ProviderRequestError) return json({ error: error.message }, { status: error.status >= 500 ? 502 : error.status });
    if (error instanceof SyntaxError) return json({ error: 'JSON 格式无效。' }, { status: 400 });
    if (error instanceof Error && error.name === 'AbortError') return json({ error: '连接模型提供商超时，请稍后重试。' }, { status: 504 });
    if (error instanceof TypeError) return json({ error: '无法连接模型提供商，请检查端点状态后重试。' }, { status: 502 });
    return json({ error: error instanceof Error ? error.message : '连通性验证失败。' }, { status: 400 });
  } finally {
    inFlightRequests -= 1;
  }
}
