import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseImageDataUrl } from '@/lib/server/image-data';
import {
  buildProviderRequest,
  callProvider,
  ProviderRequestError,
  schemaForProvider,
  type ProviderCredential,
  type ProviderTask,
} from '@/lib/server/provider-client';
import {
  createRequestContext,
  clientId,
  InFlightGate,
  MemoryRateLimiter,
  RequestAbortedError,
} from '@/lib/server/request-runtime';
import { FIGURE_REPORT_JSON_SCHEMA } from '@/lib/server/report-schemas';
import { tinyPngBase64 } from './fixtures';

const originalCompatibleHosts = process.env.ALLOWED_COMPATIBLE_HOSTS;
const originalTrustCfIp = process.env.TRUST_CF_CONNECTING_IP;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  if (originalCompatibleHosts === undefined) delete process.env.ALLOWED_COMPATIBLE_HOSTS;
  else process.env.ALLOWED_COMPATIBLE_HOSTS = originalCompatibleHosts;
  if (originalTrustCfIp === undefined) delete process.env.TRUST_CF_CONNECTING_IP;
  else process.env.TRUST_CF_CONNECTING_IP = originalTrustCfIp;
});

function credential(overrides: Partial<ProviderCredential> = {}): ProviderCredential {
  return {
    id: 'model-1',
    label: 'Model',
    provider: 'openai',
    model: 'gpt-5.6-terra',
    endpoint: 'https://api.openai.com/v1/responses',
    apiKey: 'sk-test-12345678',
    reasoningEffort: 'medium',
    contextTokens: 128_000,
    maxOutputTokens: 8_000,
    ...overrides,
  };
}

const image = parseImageDataUrl(`data:image/png;base64,${tinyPngBase64}`);
const task: ProviderTask<{ ok: boolean }> = {
  name: 'vision_probe',
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { ok: { type: 'boolean' } },
    required: ['ok'],
  },
  parse(value) {
    if (!value || typeof value !== 'object' || (value as { ok?: unknown }).ok !== true) throw new Error('invalid');
    return { ok: true };
  },
  systemPrompt: 'system',
  prompt: 'prompt',
  images: [image],
  maxOutputTokens: 2_048,
};

describe('request runtime', () => {
  it('trusts the Cloudflare client address only behind an explicitly trusted proxy boundary', () => {
    const request = new Request('http://local.test', { headers: { 'cf-connecting-ip': '203.0.113.9' } });
    delete process.env.TRUST_CF_CONNECTING_IP;
    expect(clientId(request)).toBe('local-anonymous');
    process.env.TRUST_CF_CONNECTING_IP = 'true';
    expect(clientId(request)).toBe('203.0.113.9');
    expect(clientId(new Request('http://local.test', { headers: { 'cf-connecting-ip': 'forged-client' } }))).toBe('local-anonymous');
  });

  it('uses one request-level deadline and exposes its abort kind', async () => {
    vi.useFakeTimers();
    const context = createRequestContext(new Request('http://local.test'), 100);
    await vi.advanceTimersByTimeAsync(101);
    expect(context.signal.aborted).toBe(true);
    expect(() => context.throwIfAborted()).toThrow(RequestAbortedError);
    try {
      context.throwIfAborted();
    } catch (error) {
      expect((error as RequestAbortedError).kind).toBe('deadline');
    }
    context.dispose();
  });

  it('inherits a request that was already aborted before context creation', () => {
    const controller = new AbortController();
    controller.abort();
    const context = createRequestContext(new Request('http://local.test', { signal: controller.signal }), 5_000);
    expect(context.signal.aborted).toBe(true);
    expect(() => context.throwIfAborted()).toThrow(RequestAbortedError);
    context.dispose();
  });

  it('sweeps expired rate-limit buckets and bounds concurrent work', () => {
    const limiter = new MemoryRateLimiter(1_000, 2, 2);
    expect(limiter.consume('a', 0)).toBeNull();
    expect(limiter.consume('a', 1)).toBeNull();
    expect(limiter.consume('a', 2)).toBeGreaterThan(0);
    expect(limiter.consume('b', 3)).toBeNull();
    expect(limiter.consume('c', 4)).toBeGreaterThan(0);
    expect(limiter.consume('c', 1_001)).toBeNull();

    const gate = new InFlightGate(1);
    const release = gate.tryAcquire();
    expect(release).not.toBeNull();
    expect(gate.tryAcquire()).toBeNull();
    release?.();
    release?.();
    expect(gate.tryAcquire()).not.toBeNull();
  });
});

describe('client disconnect propagation', () => {
  it('aborts the request context when the production server reports a closed connection', () => {
    const key = Symbol.for('ai4figure.clientAbortSignal');
    const transport = new AbortController();
    (globalThis as Record<symbol, unknown>)[key] = () => transport.signal;
    try {
      const context = createRequestContext(new Request('http://local.test'), 5_000);
      expect(context.signal.aborted).toBe(false);
      transport.abort();
      expect(context.signal.reason).toMatchObject({ kind: 'client' });
      context.dispose();
    } finally {
      delete (globalThis as Record<symbol, unknown>)[key];
    }
  });
});

describe('provider adapter', () => {
  it('sends the required request-scoped cache key only to Kimi chat completions', () => {
    const kimiBody = JSON.parse(String(buildProviderRequest(credential({
      provider: 'kimi',
      model: 'k3',
      endpoint: 'https://api.kimi.com/coding/v1/chat/completions',
    }), task, 'native-schema', 'request-123').body));
    expect(kimiBody.prompt_cache_key).toBe('ai4figure-request-123');
    const openAiBody = JSON.parse(String(buildProviderRequest(credential(), task, 'native-schema', 'request-123').body));
    expect(openAiBody).not.toHaveProperty('prompt_cache_key');
  });

  it('uses native OpenAI schema output and the same effort mapping for all tasks', () => {
    const init = buildProviderRequest(credential(), task);
    const body = JSON.parse(String(init.body));
    expect(body.reasoning).toEqual({ effort: 'medium' });
    expect(body.text.format).toMatchObject({ type: 'json_schema', strict: true, name: 'vision_probe' });
    expect(body.input[0].content.some((part: { type: string }) => part.type === 'input_image')).toBe(true);
    const minimalBody = JSON.parse(String(buildProviderRequest(credential({ reasoningEffort: 'minimal' }), task).body));
    expect(minimalBody.reasoning).toEqual({ effort: 'low' });
    const maxBody = JSON.parse(String(buildProviderRequest(credential({ reasoningEffort: 'max' }), task).body));
    expect(maxBody.reasoning).toEqual({ effort: 'xhigh' });
  });

  it('never sends the unsupported max effort to OpenAI-compatible chat completions', () => {
    const compatible = credential({ provider: 'compatible', reasoningEffort: 'max', endpoint: 'https://gateway.example.com/v1/chat/completions' });
    expect(JSON.parse(String(buildProviderRequest(compatible, task).body)).reasoning_effort).toBe('xhigh');
    expect(JSON.parse(String(buildProviderRequest({ ...compatible, reasoningEffort: 'high' }, task).body)).reasoning_effort).toBe('high');
  });

  it('checks non-empty completed responses before parsing model JSON', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      status: 'completed',
      output_text: JSON.stringify({ ok: true }),
      output: [],
    }), { status: 200, headers: { 'x-request-id': 'upstream-1' } })));
    const context = createRequestContext(new Request('http://local.test'), 5_000);
    await expect(callProvider(credential(), task, context, 4_000)).resolves.toMatchObject({
      data: { ok: true },
      meta: { structuredMode: 'native-schema', upstreamRequestId: 'upstream-1' },
    });
    context.dispose();
  });

  it('parses completed Anthropic, Gemini, and Kimi responses through the shared adapter', async () => {
    const cases = [
      {
        credential: credential({ provider: 'anthropic', endpoint: 'https://api.anthropic.com/v1/messages' }),
        response: { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] },
      },
      {
        credential: credential({ provider: 'gemini', endpoint: 'https://generativelanguage.googleapis.com/v1beta/interactions' }),
        response: { status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] }] },
      },
      {
        credential: credential({ provider: 'kimi', model: 'k3', endpoint: 'https://api.kimi.com/coding/v1/chat/completions' }),
        response: { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ ok: true }) } }] },
      },
    ];
    for (const entry of cases) {
      const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(entry.response), { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
      const context = createRequestContext(new Request('http://local.test'), 5_000);
      await expect(callProvider(entry.credential, task, context, 4_000)).resolves.toMatchObject({ data: { ok: true } });
      if (entry.credential.provider === 'kimi') {
        const body = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
        expect(body.prompt_cache_key).toBe(`ai4figure-${context.id}`);
      }
      context.dispose();
    }
  });

  it('rejects empty 2xx and incomplete responses', async () => {
    const emptyFetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', emptyFetch);
    let context = createRequestContext(new Request('http://local.test'), 5_000);
    await expect(callProvider(credential(), task, context, 4_000)).rejects.toMatchObject({ code: 'PROVIDER_EMPTY_RESPONSE' });
    context.dispose();

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }), { status: 200 })));
    context = createRequestContext(new Request('http://local.test'), 5_000);
    await expect(callProvider(credential(), task, context, 4_000)).rejects.toMatchObject({ code: 'PROVIDER_INCOMPLETE' });
    context.dispose();

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ output_text: JSON.stringify({ ok: true }), output: [] }), { status: 200 })));
    context = createRequestContext(new Request('http://local.test'), 5_000);
    await expect(callProvider(credential(), task, context, 4_000)).rejects.toMatchObject({ code: 'PROVIDER_INCOMPLETE' });
    context.dispose();
  });

  it('falls back only for explicitly allowlisted compatible gateways and still validates locally', async () => {
    process.env.ALLOWED_COMPATIBLE_HOSTS = 'gateway.example';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'schema unsupported' }), { status: 400 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ ok: true }) } }] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const context = createRequestContext(new Request('http://local.test'), 5_000);
    const result = await callProvider(credential({
      provider: 'compatible',
      endpoint: 'https://gateway.example/v1/chat/completions',
    }), task, context, 4_000);
    expect(result.meta.structuredMode).toBe('json-object');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const fallbackBody = JSON.parse(String((fetchMock.mock.calls[1][1] as RequestInit).body));
    expect(fallbackBody.response_format).toEqual({ type: 'json_object' });
    expect(fallbackBody.messages[0].content).toContain('"ok"');
    context.dispose();
  });

  it.each([false, true])('uses the saved JSON mode first even when gateway support changed (%s)', async (changed) => {
    process.env.ALLOWED_COMPATIBLE_HOSTS = 'gateway.example';
    const fetchMock = vi.fn();
    if (changed) fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      error: { message: 'response_format json_object is not supported' },
    }), { status: 422 }));
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ ok: true }) } }],
    })));
    vi.stubGlobal('fetch', fetchMock);
    const context = createRequestContext(new Request('http://local.test'), 5_000);
    try {
      const result = await callProvider(credential({
        provider: 'compatible',
        endpoint: 'https://gateway.example/v1/chat/completions',
        structuredMode: 'json-object',
      }), task, context, 4_000);
      const formats = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)).response_format.type);
      expect(formats).toEqual(changed ? ['json_object', 'json_schema'] : ['json_object']);
      expect(result.meta.structuredMode).toBe(changed ? 'native-schema' : 'json-object');
    } finally {
      context.dispose();
    }
  });

  it.each([
    [400, 'unknown model id'],
    [403, 'JSON schema is not supported for this account'],
  ] as const)('does not resend a compatible request after HTTP %s with diagnostic %s', async (status, message) => {
    process.env.ALLOWED_COMPATIBLE_HOSTS = 'gateway.example';
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { message } }), { status }));
    vi.stubGlobal('fetch', fetchMock);
    const context = createRequestContext(new Request('http://local.test'), 5_000);
    await expect(callProvider(credential({
      provider: 'compatible',
      endpoint: 'https://gateway.example/v1/chat/completions',
    }), task, context, 4_000)).rejects.toMatchObject({ status, code: 'PROVIDER_HTTP_ERROR' });
    expect(fetchMock).toHaveBeenCalledOnce();
    context.dispose();
  });

  it('names an invalid Gemini key and an unsupported region instead of blaming the model settings', async () => {
    const gemini = credential({ provider: 'gemini', endpoint: 'https://generativelanguage.googleapis.com/v1beta/interactions' });
    const cases = [
      { target: gemini, status: 400, body: { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'API key not valid. Please pass a valid API key.', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }] } }, message: /API Key 无效或已过期/ },
      { target: gemini, status: 400, body: [{ error: { code: 400, status: 'FAILED_PRECONDITION', message: 'User location is not supported for the API use.' } }], message: /当前地区/ },
      { target: credential(), status: 403, body: { error: { code: 'unsupported_country_region_territory', message: 'Country, region, or territory not supported' } }, message: /当前地区/ },
      { target: gemini, status: 400, body: { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Invalid value at contents' } }, message: /模型 ID/ },
    ];
    for (const entry of cases) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(entry.body), { status: entry.status })));
      const context = createRequestContext(new Request('http://local.test'), 5_000);
      const failure = await callProvider(entry.target, task, context, 4_000).catch((error: unknown) => error);
      expect(failure).toMatchObject({ status: entry.status, code: 'PROVIDER_HTTP_ERROR', retryable: false });
      expect((failure as Error).message).toMatch(entry.message);
      expect((failure as Error).message).not.toContain('API key not valid');
      context.dispose();
    }
  });

  it('removes Anthropic-unsupported constraints from the wire schema only', () => {
    const schema = {
      type: 'object',
      properties: {
        score: { type: 'integer', minimum: 0, maximum: 100 },
        label: { type: 'string', minLength: 1, maxLength: 20 },
      },
    };
    expect(JSON.stringify(schemaForProvider('anthropic', schema))).not.toMatch(/minimum|maximum|minLength|maxLength/);
    expect(JSON.stringify(schemaForProvider('openai', schema))).toContain('minimum');
    const body = JSON.parse(String(buildProviderRequest(credential({
      provider: 'anthropic',
      endpoint: 'https://api.anthropic.com/v1/messages',
    }), { ...task, schema }).body));
    expect(JSON.stringify(body.output_config.format.schema)).not.toMatch(/minimum|maximum|minLength|maxLength/);
  });

  it('restates the limits it strips for Anthropic so valid output is not rejected later', () => {
    const wire = schemaForProvider('anthropic', FIGURE_REPORT_JSON_SCHEMA) as {
      properties: {
        panels: { description?: string };
        reproduction: { properties: { recommended_prompt: { properties: { prompt: { description?: string } } } } };
      };
    };
    expect(JSON.stringify(wire)).not.toMatch(/"(?:minItems|maxItems|minLength|maxLength|minimum|maximum)"/);
    expect(wire.properties.panels.description).toContain('最多 12 项');
    expect(wire.properties.reproduction.properties.recommended_prompt.properties.prompt.description).toContain('至少 120 个字符');
    const named = schemaForProvider('anthropic', { type: 'object', properties: { format: { type: 'string' }, pattern: { type: 'string', maxLength: 5 } } }) as { properties: Record<string, { description?: string }> };
    expect(Object.keys(named.properties)).toEqual(['format', 'pattern']);
    expect(named.properties.pattern.description).toBe('最多 5 个字符');
  });

  it('classifies a stalled response body as a provider timeout', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new ReadableStream({ start() {} }), { status: 200 })));
    const context = createRequestContext(new Request('http://local.test'), 5_000);
    await expect(callProvider(credential(), task, context, 20)).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT', status: 504 });
    context.dispose();
  });

  it('cancels an invalid UTF-8 response and classifies it as invalid provider output', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(Uint8Array.of(0xff)); },
      cancel() { cancelled = true; },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(stream, { status: 200 })));
    const context = createRequestContext(new Request('http://local.test'), 5_000);
    await expect(callProvider(credential(), task, context, 4_000)).rejects.toMatchObject({ code: 'PROVIDER_INVALID_RESPONSE' });
    expect(cancelled).toBe(true);
    context.dispose();
  });

  it('reports a body that drops mid-read as a retryable network error, not invalid UTF-8', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"status":"comp'));
        controller.error(new TypeError('terminated'));
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(stream, { status: 200 })));
    const context = createRequestContext(new Request('http://local.test'), 5_000);
    await expect(callProvider(credential(), task, context, 4_000)).rejects.toMatchObject({ code: 'PROVIDER_NETWORK_ERROR', retryable: true });
    context.dispose();
  });

  it('classifies a truncated multi-byte sequence at end of body as invalid UTF-8', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(Uint8Array.of(0x7b, 0xe4, 0xb8), { status: 200 })));
    const context = createRequestContext(new Request('http://local.test'), 5_000);
    await expect(callProvider(credential(), task, context, 4_000)).rejects.toMatchObject({ code: 'PROVIDER_INVALID_RESPONSE', retryable: false });
    context.dispose();
  });

  it('does not call fetch for a request context that was already cancelled', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    controller.abort();
    const context = createRequestContext(new Request('http://local.test', { signal: controller.signal }), 5_000);
    await expect(callProvider(credential(), task, context, 4_000)).rejects.toBeInstanceOf(RequestAbortedError);
    expect(fetchMock).not.toHaveBeenCalled();
    context.dispose();
  });

  it('propagates client cancellation to the in-flight provider request', async () => {
    let providerSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      providerSignal = init?.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        providerSignal?.addEventListener('abort', () => reject(providerSignal?.reason), { once: true });
      });
    }));
    const context = createRequestContext(new Request('http://local.test'), 5_000);
    const pending = callProvider(credential(), task, context, 4_000);
    await vi.waitFor(() => expect(providerSignal).toBeDefined());
    context.abort('client');
    await expect(pending).rejects.toMatchObject({ name: 'RequestAbortedError', kind: 'client' });
    expect(providerSignal?.aborted).toBe(true);
    context.dispose();
  });

  it('classifies provider-side timeouts as retryable gateway failures', () => {
    expect(new ProviderRequestError('timeout', 504, 'PROVIDER_TIMEOUT').retryable).toBe(true);
  });
});
