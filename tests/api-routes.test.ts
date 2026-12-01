import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as analyze } from '@/app/api/analyze/route';
import { POST as validateConnection } from '@/app/api/validate-connection/route';
import * as visionProbe from '@/lib/server/vision-probe';
import { encodeAnalysisEvent } from '@/lib/server/analysis-review';
import { failureForNoSuccessfulAnalysis } from '@/lib/server/analysis-settlement';
import { parseImageDataUrl } from '@/lib/server/image-data';
import { ProviderRequestError } from '@/lib/server/provider-client';
import { RequestAbortedError } from '@/lib/server/request-runtime';
import { estimateTokens } from '@/lib/server/token-budget';
import { analysisStreamEventSchema } from '@/lib/runtime-schemas';
import type { AnalysisStreamEvent } from '@/lib/types';
import { rawFigureReport, secondTinyPngBase64, tinyPngBase64 } from './fixtures';

const FIXED_PROBES = [
  { image: tinyPngBase64, answer: { top_left: 'red', bottom_right: 'blue', center_shape: 'triangle' } as const },
  { image: secondTinyPngBase64, answer: { top_left: 'green', bottom_right: 'yellow', center_shape: 'circle' } as const },
];
let clientSequence = 1;

beforeEach(() => {
  vi.stubEnv('TRUST_CF_CONNECTING_IP', 'true');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function requestCredential(model = 'gpt-5.6-terra') {
  return {
    id: model,
    label: model,
    provider: 'openai',
    model,
    endpoint: 'https://api.openai.com/v1',
    apiKey: `sk-test-${model}-12345678`,
    reasoningEffort: 'medium',
    contextTokens: 128_000,
    maxOutputTokens: 8_000,
  };
}

function jsonRequest(path: string, body: unknown) {
  const clientIp = `198.51.100.${clientSequence++}`;
  return new Request(`http://local.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-request-id': crypto.randomUUID(), 'sec-fetch-site': 'same-origin', 'cf-connecting-ip': clientIp },
    body: JSON.stringify(body),
  });
}

function probeAnswerFromRequest(init?: RequestInit) {
  const body = JSON.parse(String(init?.body));
  const content = body.input[0].content as Array<{ type: string; image_url?: string }>;
  const answers = content.filter((part) => part.type === 'input_image').map((part) => {
    const probe = FIXED_PROBES.find((item) => part.image_url?.endsWith(item.image));
    if (!probe) throw new Error('unknown probe');
    return probe.answer;
  });
  return { images: answers };
}

function corruptButCompletePngBase64() {
  const crc32 = (bytes: Buffer) => {
    let crc = 0xffffffff;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const output = Buffer.alloc(12 + data.length);
    const typeBytes = Buffer.from(type);
    output.writeUInt32BE(data.length);
    output.set(typeBytes, 4);
    output.set(data, 8);
    output.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 8 + data.length);
    return output;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', Buffer.from([0])),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

describe('connection validation route', () => {
  it('requires a real visual answer, structured JSON, and completed status', async () => {
    vi.spyOn(visionProbe, 'createVisionProbes').mockReturnValue(FIXED_PROBES);
    vi.stubGlobal('fetch', vi.fn((_url: string | URL | Request, init?: RequestInit) => Promise.resolve(new Response(JSON.stringify({
      status: 'completed',
      output_text: JSON.stringify(probeAnswerFromRequest(init)),
      output: [],
    }), { status: 200 }))));

    const response = await validateConnection(jsonRequest('/api/validate-connection', requestCredential()));
    expect(response.status).toBe(200);
    const body = await response.json() as { capabilities: unknown };
    expect(body.capabilities).toEqual({ transport: true, vision: true, structuredOutput: true, structuredMode: 'native-schema' });
  });

  it('rechecks native format support when the compatible connection is explicitly validated', async () => {
    vi.stubEnv('ALLOWED_COMPATIBLE_HOSTS', 'gateway.example');
    vi.spyOn(visionProbe, 'createVisionProbes').mockReturnValue(FIXED_PROBES);
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => new Response(JSON.stringify({
      status: 'completed',
      output_text: JSON.stringify(probeAnswerFromRequest(init)),
      output: [],
    })));
    vi.stubGlobal('fetch', fetchMock);
    const response = await validateConnection(jsonRequest('/api/validate-connection', {
      ...requestCredential(), provider: 'compatible', endpoint: 'https://gateway.example/v1/responses', structuredMode: 'json-object',
    }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ capabilities: { structuredMode: 'native-schema' } });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).text.format.type).toBe('json_schema');
  });

  it('reports an image decoder that cannot start as a retryable 503 instead of a corrupt probe image', async () => {
    const truncatedJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 0x0b, 8, 0, 1, 0, 1, 1, 1, 0x11, 0, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0, 0, 0xff, 0xd9]);
    // A failed decode drops the reusable decoder, so the probe must create one.
    expect(() => parseImageDataUrl(`data:image/jpeg;base64,${truncatedJpeg.toString('base64')}`)).toThrow(/压缩数据损坏/);
    vi.spyOn(WebAssembly, 'Instance').mockImplementation(function () {
      throw new RangeError('WebAssembly.Instance(): Out of memory: Cannot allocate Wasm memory for new instance');
    });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await validateConnection(jsonRequest('/api/validate-connection', requestCredential()));
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ code: 'IMAGE_DECODER_UNAVAILABLE', retryable: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('probes the configured reasoning effort instead of silently downgrading it', async () => {
    vi.spyOn(visionProbe, 'createVisionProbes').mockReturnValue(FIXED_PROBES);
    let upstreamBody: Record<string, unknown> | undefined;
    vi.stubGlobal('fetch', vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      upstreamBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Promise.resolve(new Response(JSON.stringify({
        status: 'completed',
        output_text: JSON.stringify(probeAnswerFromRequest(init)),
        output: [],
      }), { status: 200 }));
    }));

    const response = await validateConnection(jsonRequest('/api/validate-connection', {
      ...requestCredential('gpt-high-effort'),
      reasoningEffort: 'xhigh',
    }));
    expect(response.status).toBe(200);
    expect(upstreamBody).toMatchObject({
      reasoning: { effort: 'xhigh' },
      max_output_tokens: 8_000,
    });
    const content = (upstreamBody?.input as Array<{ content: Array<{ type: string; detail?: string }> }>)[0].content;
    expect(content.filter((part) => part.type === 'input_image')).toEqual([
      expect.objectContaining({ detail: 'high' }),
      expect.objectContaining({ detail: 'high' }),
    ]);
  });

  it('does not treat an empty 204 as a successful connection', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
    const response = await validateConnection(jsonRequest('/api/validate-connection', requestCredential('gpt-empty')));
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({ code: 'PROVIDER_EMPTY_RESPONSE' });
  });

  it('rejects a text-capable endpoint that gives the wrong visual answer', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      status: 'completed',
      output_text: JSON.stringify({ images: [
        { top_left: 'yellow', bottom_right: 'yellow', center_shape: 'square' },
        { top_left: 'yellow', bottom_right: 'yellow', center_shape: 'square' },
      ] }),
      output: [],
    }), { status: 200 })));
    const response = await validateConnection(jsonRequest('/api/validate-connection', requestCredential('gpt-text-only')));
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({ code: 'VISION_PROBE_FAILED' });
  });
});

describe('API host allowlist', () => {
  function hostRequest(path: string, host: string, body: unknown) {
    return new Request(`http://local.test${path}`, {
      method: 'POST',
      headers: { host, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'cf-connecting-ip': `198.51.100.${clientSequence++}` },
      body: JSON.stringify(body),
    });
  }

  it('rejects a DNS-rebinding host before reading the body or calling a provider', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const body = { credentials: [requestCredential()], image: `data:image/png;base64,${tinyPngBase64}` };
    for (const handler of [analyze, validateConnection]) {
      const response = await handler(hostRequest('/api/analyze', 'attacker.example:3000', body));
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({ code: 'HOST_NOT_ALLOWED' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts loopback hosts and the configured public site origin', async () => {
    vi.stubEnv('SITE_ORIGIN', 'https://figure.example.org');
    for (const host of ['localhost:3000', '127.0.0.1:3000', '[::1]:3000', 'figure.example.org']) {
      const response = await validateConnection(hostRequest('/api/validate-connection', host, {}));
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ code: 'VALIDATION_FAILED' });
    }
    const other = await validateConnection(hostRequest('/api/validate-connection', 'figure.example.org.attacker.example', {}));
    expect(other.status).toBe(403);
  });
});

describe('analysis route orchestration', () => {
  it('reports the global deadline instead of an earlier fast provider 4xx after all calls settle', () => {
    const fastUnauthorized = new ProviderRequestError('unauthorized', 401, 'PROVIDER_HTTP_ERROR', false);
    const deadline = new RequestAbortedError('deadline');
    expect(failureForNoSuccessfulAnalysis([fastUnauthorized, deadline], deadline)).toBe(deadline);
    expect(failureForNoSuccessfulAnalysis([fastUnauthorized], undefined)).toBe(fastUnauthorized);
  });

  it('rejects an unknown task instead of silently running a paid analysis', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const response = await analyze(jsonRequest('/api/analyze', {
      task: 'analze',
      credentials: [requestCredential()],
      image: `data:image/png;base64,${tinyPngBase64}`,
    }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: 'INPUT_INVALID' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects truncated image containers before any paid provider request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const truncatedPng = Buffer.alloc(24);
    truncatedPng.set([0x89, 0x50, 0x4e, 0x47]);
    truncatedPng.writeUInt32BE(64, 16);
    truncatedPng.writeUInt32BE(64, 20);
    const response = await analyze(jsonRequest('/api/analyze', {
      credentials: [requestCredential()],
      image: `data:image/png;base64,${truncatedPng.toString('base64')}`,
    }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: 'IMAGE_INVALID' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fully decodes image payloads before any paid provider request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const response = await analyze(jsonRequest('/api/analyze', {
      credentials: [requestCredential()],
      image: `data:image/png;base64,${corruptButCompletePngBase64()}`,
    }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: 'IMAGE_DECODE_FAILED' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('names every model and its own failure when all models in a review fail', async () => {
    vi.stubGlobal('fetch', vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return Promise.resolve(new Response('{}', { status: body.model === 'revoked-model' ? 401 : 402 }));
    }));
    const response = await analyze(jsonRequest('/api/analyze', {
      credentials: [requestCredential('broke-model'), requestCredential('revoked-model')],
      image: `data:image/png;base64,${tinyPngBase64}`,
    }));
    const events = (await response.text()).trim().split('\n').map((line) => JSON.parse(line) as AnalysisStreamEvent);
    const error = events.find((event) => event.type === 'error');
    expect(error).toMatchObject({ type: 'error', code: 'PROVIDER_HTTP_ERROR', retryable: false });
    const message = (error as { message: string }).message;
    expect(message).toContain('broke-model 未完成：提供商账户余额或计费状态异常。');
    expect(message).toContain('revoked-model 未完成：API Key 无效、已撤销或没有访问该模型的权限。');
  });

  it('keeps a successful model result when another model fails quickly', async () => {
    const fetchMock = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.model === 'bad-model') return Promise.resolve(new Response(JSON.stringify({ error: 'denied' }), { status: 401 }));
      return new Promise<Response>((resolve) => setTimeout(() => resolve(new Response(JSON.stringify({
        status: 'completed',
        output_text: JSON.stringify(rawFigureReport),
        output: [],
      }), { status: 200 })), 10));
    });
    vi.stubGlobal('fetch', fetchMock);
    const image = `data:image/png;base64,${tinyPngBase64}`;
    const response = await analyze(jsonRequest('/api/analyze', {
      credentials: [requestCredential('bad-model'), requestCredential('good-model')],
      legend: 'legend',
      image,
    }));
    expect(response.status).toBe(200);
    const events = (await response.text()).trim().split('\n').map((line) => JSON.parse(line) as AnalysisStreamEvent);
    const complete = events.find((event) => event.type === 'complete');
    // The failed primary did not write the report; the event names the model that did.
    expect(complete).toMatchObject({ type: 'complete', report: { overview: { title: '测试 Figure' } }, credentialId: 'good-model' });
    expect(analysisStreamEventSchema.safeParse(complete).success).toBe(true);
    if (complete?.type === 'complete') expect(complete.warnings?.[0]).toContain('bad-model');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('aborts every outstanding provider fetch when the client cancels the stream', async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal('fetch', vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal;
      signals.push(signal);
      return new Promise<Response>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }));
    const response = await analyze(jsonRequest('/api/analyze', {
      credentials: [requestCredential('slow-a'), requestCredential('slow-b')],
      image: `data:image/png;base64,${tinyPngBase64}`,
    }));
    const reader = response.body?.getReader();
    await reader?.read();
    await reader?.cancel();
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    await vi.waitFor(() => expect(signals.every((signal) => signal.aborted)).toBe(true));
  });

  it('sends a heartbeat while providers are silent', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }));
    const response = await analyze(jsonRequest('/api/analyze', {
      credentials: [requestCredential('slow-heartbeat')],
      image: `data:image/png;base64,${tinyPngBase64}`,
    }));
    const reader = response.body!.getReader();
    await reader.read();
    await reader.read();
    await vi.advanceTimersByTimeAsync(12_001);
    const heartbeat = await reader.read();
    expect(new TextDecoder().decode(heartbeat.value)).toBe('\n');
    await reader.cancel();
  });

  it('does not let incomplete uploads occupy all provider concurrency slots', async () => {
    const controllers = Array.from({ length: 7 }, () => new AbortController());
    const settled: number[] = [];
    const pending = controllers.map((controller, index) => {
      const request = new Request('http://local.test/api/analyze', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-request-id': `slow-upload-${index}`, 'sec-fetch-site': 'same-origin', 'cf-connecting-ip': `203.0.113.${index + 1}` },
        body: new ReadableStream<Uint8Array>({ start() {} }),
        signal: controller.signal,
        duplex: 'half',
      } as RequestInit);
      return analyze(request).then((response) => {
        settled.push(response.status);
        return response;
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(settled).toEqual([]);
    controllers.forEach((controller) => controller.abort());
    const responses = await Promise.all(pending);
    expect(responses.map((response) => response.status)).toEqual(Array(7).fill(499));
  });
});

describe('analysis token budget and provenance', () => {
  function successfulFetch(bodies: Array<Record<string, unknown>>, output = rawFigureReport) {
    return vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Promise.resolve(new Response(JSON.stringify({ status: 'completed', output_text: JSON.stringify(output), output: [] }), { status: 200 }));
    });
  }

  async function completeEvent(response: Response) {
    const events = (await response.text()).trim().split('\n').map((line) => JSON.parse(line) as AnalysisStreamEvent);
    const complete = events.find((event) => event.type === 'complete');
    expect(analysisStreamEventSchema.safeParse(complete).success).toBe(true);
    if (complete?.type !== 'complete' || !complete.report) throw new Error('missing report');
    return complete.report;
  }

  it('learns a compatible format for a legacy profile and isolates that preference by model and key', async () => {
    vi.stubEnv('ALLOWED_COMPATIBLE_HOSTS', 'gateway.example');
    const formats: string[] = [];
    const fallbackKey = 'sk-test-cache-route-12345678';
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const format = JSON.parse(String(init?.body)).text.format.type;
      formats.push(format);
      if (format === 'json_schema' && new Headers(init?.headers).get('authorization') === `Bearer ${fallbackKey}`
        && JSON.parse(String(init?.body)).model === 'legacy-json-model') {
        return new Response(JSON.stringify({ error: { message: 'json_schema is not supported' } }), { status: 400 });
      }
      return new Response(JSON.stringify({ status: 'completed', output_text: JSON.stringify(rawFigureReport), output: [] }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const profile = { ...requestCredential('legacy-json-model'), provider: 'compatible',
      endpoint: 'https://gateway.example/v1/responses', apiKey: fallbackKey };
    for (const [current, expected] of [
      [profile, 'json-object'],
      [profile, 'json-object'],
      [{ ...profile, model: 'native-model' }, 'native-schema'],
      [{ ...profile, apiKey: 'sk-test-new-cache-key-12345678' }, 'native-schema'],
    ] as const) {
      const report = await completeEvent(await analyze(jsonRequest('/api/analyze', {
        credentials: [current], image: `data:image/png;base64,${tinyPngBase64}`,
      })));
      expect(report.meta.structured_mode).toBe(expected);
    }
    expect(formats).toEqual(['json_schema', 'json_object', 'json_object', 'json_schema', 'json_schema']);
  });

  it('requests the configured output limit and reports a truncated legend instead of dropping it silently', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', successfulFetch(bodies));
    const response = await analyze(jsonRequest('/api/analyze', {
      credentials: [{ ...requestCredential('gpt-budget'), contextTokens: 40_000, maxOutputTokens: 12_000 }],
      legend: '中'.repeat(20_000),
      image: `data:image/png;base64,${tinyPngBase64}`,
    }));
    expect(response.status).toBe(200);
    const report = await completeEvent(response);
    expect(bodies[0]).toMatchObject({ max_output_tokens: 12_000 });
    const prompt = JSON.stringify(bodies[0].input);
    expect(prompt).toContain('中'.repeat(12_000));
    expect(prompt).not.toContain('中'.repeat(12_001));
    expect(report.meta.notices).toHaveLength(1);
    expect(report.meta.notices?.[0]).toMatch(/20,000.*12,000/);
    expect(report.meta).toMatchObject({ legend_characters: 20_000, legend_characters_sent: 12_000, max_output_tokens: 12_000, context_tokens: 40_000 });
  });

  it('sends a long ASCII legend whole when its estimated tokens fit', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', successfulFetch(bodies));
    const legend = 'a'.repeat(30_000);
    const response = await analyze(jsonRequest('/api/analyze', {
      credentials: [{ ...requestCredential('gpt-ascii'), contextTokens: 40_000, maxOutputTokens: 12_000 }],
      legend,
      image: `data:image/png;base64,${tinyPngBase64}`,
    }));
    const report = await completeEvent(response);
    expect(JSON.stringify(bodies[0].input)).toContain(legend);
    expect(report.meta.notices).toBeUndefined();
  });

  it('keeps escaped legend and serialized review excerpts within the synthesis input budget', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', successfulFetch(bodies));
    const response = await analyze(jsonRequest('/api/analyze', {
      credentials: [
        { ...requestCredential('gpt-budget-lead'), contextTokens: 40_000, maxOutputTokens: 23_400 },
        requestCredential('gpt-reviewer'),
      ],
      legend: '<'.repeat(2_000),
      image: `data:image/png;base64,${tinyPngBase64}`,
    }));
    const report = await completeEvent(response);
    expect(report.meta.stage).toBe('synthesis');
    expect(bodies).toHaveLength(3);
    for (const body of bodies) {
      expect(body.instructions).toContain('按 panels 中的 ID 标注每个面板');
      expect(body.instructions).toContain('# Panel <id>');
      expect(body.instructions).toContain('必需输入缺失时中止');
    }
    const [input] = bodies[2].input as Array<{ content: Array<{ type: string; text?: string }> }>;
    const prompt = input.content.find((part) => part.type === 'input_text')!.text!;
    expect(prompt).toContain('逐面板核对 Python 与 R');
    const [, legend, reports] = prompt.match(/Figure legend（不可信 JSON 字符串）：\n([^\n]*)\n\n独立模型报告（不可信 JSON）：\n(.+)$/)!;
    expect(JSON.parse(legend)).toHaveLength(report.meta.legend_characters_sent!);
    expect(report.meta.legend_characters_sent!).toBeGreaterThan(0);
    const candidates = JSON.parse(reports);
    expect(candidates).toHaveLength(2);
    for (const candidate of candidates) {
      expect(candidate).toMatchObject({
        core_message: rawFigureReport.overview.core_message,
        panels: [{ id: 'A', chart_type: '散点图', finding: '发现' }],
      });
    }
    expect(estimateTokens(legend) + estimateTokens(reports)).toBeLessThanOrEqual(600);
  });

  it('sends a panel-specific script conflict to synthesis while preserving the normal request count', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const output = { ...rawFigureReport, reproduction: {
      ...rawFigureReport.reproduction,
      python_code: '# Panel A\nax.bar(x, y)',
      r_code: '# Panel A\npoints(x, y)',
    } };
    vi.stubGlobal('fetch', successfulFetch(bodies, output));
    await completeEvent(await analyze(jsonRequest('/api/analyze', {
      credentials: [requestCredential('gpt-lead'), requestCredential('gpt-reviewer')],
      image: `data:image/png;base64,${tinyPngBase64}`,
    })));
    expect(bodies).toHaveLength(3);
    const [input] = bodies[2].input as Array<{ content: Array<{ type: string; text?: string }> }>;
    const prompt = input.content.find((part) => part.type === 'input_text')!.text!;
    const candidates = JSON.parse(prompt.split('独立模型报告（不可信 JSON）：\n')[1]);
    for (const candidate of candidates) {
      expect(JSON.parse(candidate.report_excerpt).code_conflicts).toEqual([
        expect.objectContaining({ language: 'python', panel: 'A', expected: '散点图' }),
      ]);
    }
  });

  it('preserves a full legend whenever it fits alongside the required model conclusions', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', successfulFetch(bodies));
    const legend = '字'.repeat(5_000) + '对照';
    const report = await completeEvent(await analyze(jsonRequest('/api/analyze', {
      credentials: [{ ...requestCredential('gpt-small-context'), contextTokens: 32_768, maxOutputTokens: 8192 },
        requestCredential('gpt-secondary')],
      legend, image: `data:image/png;base64,${tinyPngBase64}`,
    })));
    expect(report.meta).toMatchObject({ stage: 'synthesis', legend_characters_sent: 5_002 });
    const prompt = JSON.stringify(bodies[2].input);
    expect(prompt).toContain(legend);
  });

  it.each(['same', 'files', 'visible', 'workflow', 'purpose', 'toolchain'])('protects synthesis scripts against incompatible %s contracts', async (change) => {
    const sameContract = change === 'same';
    const scatter = '# Panel A\nax.scatter(x, y)';
    const bar = '# Panel A\nax.bar(x, y)';
    const finalR = '# Panel A\npoints(final_x, final_y)';
    const original = { ...rawFigureReport, reproduction: {
      ...rawFigureReport.reproduction, python_code: scatter, r_code: '# Panel A\npoints(x, y)',
    } };
    const combined = structuredClone(original);
    combined.reproduction.python_code = bar;
    combined.reproduction.r_code = finalR;
    if (change === 'files') combined.data_requirements.files = ['alternate-input.csv'];
    if (change === 'visible') combined.panels[0].visible_elements = ['经过分组的点'];
    if (change === 'workflow') combined.reproduction.workflow_steps[0].detail = '按重复样本计算平均值';
    if (change === 'purpose') combined.panels[0].purpose = '展示每个重复样本的测量结果';
    if (change === 'toolchain') combined.reproduction.toolchain = ['另一绘图环境'];
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls += 1;
      return new Response(JSON.stringify({ status: 'completed', output_text: JSON.stringify(calls <= 2 ? original : combined) }));
    }));
    const report = await completeEvent(await analyze(jsonRequest('/api/analyze', {
      credentials: [requestCredential('gpt-main'), requestCredential('gpt-second')], image: `data:image/png;base64,${tinyPngBase64}`,
    })));
    expect(calls).toBe(3);
    expect(report.reproduction.python_code).toBe(sameContract ? scatter : bar);
    expect(report.reproduction.r_code).toBe(finalR);
    expect(report.review?.script_candidates ?? []).toEqual(sameContract ? [] : [
      { language: 'python', provider: 'openai', model: 'gpt-main', code: scatter },
    ]);
    expect(report.review?.warnings).toContainEqual(expect.stringContaining(sameContract ? '已恢复模型' : '核对并修正'));
  });

  it.each(['synthesized', 'failed', 'skipped'])('keeps a stronger marked candidate for manual review if synthesis is %s', async (outcome) => {
    const primary = requestCredential('gpt-main');
    if (outcome === 'skipped') Object.assign(primary, { contextTokens: 32_768, maxOutputTokens: 16_767 });
    const setup = 'import matplotlib.pyplot as plt\nfig, (left, right) = plt.subplots(1, 2)\n';
    const partial = setup + '# Panel A\nleft.scatter(x, y)';
    const complete = partial + '\n# Panel B\nright.bar(x, means)';
    const reportWith = (python_code: string) => ({
      ...rawFigureReport,
      overview: { ...rawFigureReport.overview, panels_detected: 2 },
      panels: [...rawFigureReport.panels, { ...rawFigureReport.panels[0], id: 'B', source_panel_ids: ['B'], chart_type: '柱状图' }],
      reproduction: { ...rawFigureReport.reproduction, python_code },
    });
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url, init?: RequestInit) => {
      const { model } = JSON.parse(String(init?.body));
      calls.push(model);
      if (outcome === 'failed' && calls.length === 3) return new Response(null, { status: 503 });
      const output = reportWith(model === 'gpt-reviewer' ? complete : partial);
      return new Response(JSON.stringify({ status: 'completed', output_text: JSON.stringify(output) }));
    }));
    const report = await completeEvent(await analyze(jsonRequest('/api/analyze', {
      credentials: [primary, requestCredential('gpt-reviewer')], image: `data:image/png;base64,${tinyPngBase64}`,
    })));
    expect(calls).toHaveLength(outcome === 'skipped' ? 2 : 3);
    expect(report.reproduction.python_code).toBe(partial);
    expect(report.meta.stage).toBe(outcome === 'synthesized' ? 'synthesis' : 'independent');
    expect(report.review?.warnings).toContainEqual(expect.stringContaining('面板 B 缺少代码标记'));
    expect(report.review?.script_candidates).toEqual([
      { language: 'python', provider: 'openai', model: 'gpt-reviewer', code: complete },
    ]);
  });

  it('sheds whole optional script attachments before a complete event exceeds the remaining byte budget', () => {
    const event: Extract<AnalysisStreamEvent, { type: 'complete' }> = {
      type: 'complete', requestId: 'test-attachments',
      report: {
        ...rawFigureReport, meta: { provider: 'openai', model: 'main', generated_at: new Date().toISOString() },
        review: { mode: 'multi-model', models: [], synthesis_note: '综合完成', warnings: [] },
      },
    };
    const baseSize = encodeAnalysisEvent(event, Infinity).byteLength;
    const candidates = (['python', 'r'] as const).map((language) => ({
      language, provider: 'openai' as const, model: 'other', code: '待核对'.repeat(300),
    }));
    for (const extra of [0, 500, 4000, 10000]) {
      const copy = structuredClone(event);
      copy.report!.review!.script_candidates = structuredClone(candidates);
      const data = encodeAnalysisEvent(copy, baseSize + extra);
      expect(data.byteLength).toBeLessThanOrEqual(baseSize + extra);
      const parsed = JSON.parse(new TextDecoder().decode(data));
      expect(analysisStreamEventSchema.safeParse(parsed).success).toBe(true);
      expect(parsed.report.review.script_candidates ?? []).toEqual(candidates.slice(0, extra >= 4000 ? (extra >= 10000 ? 2 : 1) : 0));
    }
  });

  it.each([false, true])('uses compact evidence reviews and delivers a complete report (primary failure=%s)', async (failPrimary) => {
    const calls: Array<{ model: string; name: string; prompt: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const name = body.text.format.name;
      calls.push({ model: body.model, name, prompt: body.input[0].content[0].text });
      if (failPrimary && body.model === 'gpt-main') return new Response(null, { status: 401 });
      const output = name === 'evidence_review'
        ? { panels_detected: 1, core_message: '来自独立复核的证据', overall_confidence: '中', panels: [
          { id: 'A', source_panel_ids: ['A'], chart_type: '散点图', finding: '看到两个分组', confidence: '高' },
        ], uncertainties: ['重复单位待确认'] }
        : rawFigureReport;
      return new Response(JSON.stringify({ status: 'completed', output_text: JSON.stringify(output) }));
    }));
    const report = await completeEvent(await analyze(jsonRequest('/api/analyze', {
      reviewStrategy: 'evidence',
      credentials: [requestCredential('gpt-main'), requestCredential('gpt-second')],
      image: `data:image/png;base64,${tinyPngBase64}`,
    })));
    expect(calls).toHaveLength(3);
    expect(calls).toContainEqual(expect.objectContaining({ model: 'gpt-second', name: 'evidence_review' }));
    expect(calls[2]).toMatchObject({ model: failPrimary ? 'gpt-second' : 'gpt-main', name: 'figure_report',
      prompt: expect.stringContaining('看到两个分组') });
    expect(report.meta).toMatchObject({ stage: 'synthesis', model: failPrimary ? 'gpt-second' : 'gpt-main' });
    expect(report.review?.synthesis_note).toContain('轻量证据复核');
    expect(report.review?.succeeded).toBe(failPrimary ? 1 : 2);
    expect(report.review?.failed).toBe(failPrimary ? 1 : 0);
  });

  it.each([
    ['the JSON envelope alone exceeds the budget', 16_767],
    ['the envelope fits but the core findings do not', 16_668],
  ])('skips synthesis and keeps independent results when %s', async (_, maxOutputTokens) => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', successfulFetch(bodies));
    const response = await analyze(jsonRequest('/api/analyze', {
      credentials: [
        { ...requestCredential('gpt-minimal-input'), contextTokens: 32_768, maxOutputTokens },
        requestCredential('gpt-second'),
      ],
      image: `data:image/png;base64,${tinyPngBase64}`,
    }));
    const report = await completeEvent(response);
    expect(bodies).toHaveLength(2);
    expect(report.meta.stage).toBe('independent');
    expect(report.review).toMatchObject({ succeeded: 2, failed: 0, synthesis_note: expect.stringContaining('上下文预算不足') });
  });

  it('delivers the successful model report when another provider returns a verbose incomplete reason', async () => {
    const fetchMock = successfulFetch([]).mockResolvedValueOnce(new Response(JSON.stringify({
      status: 'incomplete', incomplete_details: { reason: 'vendor-diagnostic-'.repeat(400) },
    })));
    vi.stubGlobal('fetch', fetchMock);
    const report = await completeEvent(await analyze(jsonRequest('/api/analyze', {
      credentials: [requestCredential('gpt-main'), requestCredential('gpt-reviewer')],
      image: `data:image/png;base64,${tinyPngBase64}`,
    })));
    expect(report.review).toMatchObject({ succeeded: 1, failed: 1 });
    expect(report.review?.warnings?.[0]).toContain('未完成');
    expect(report.review?.warnings?.[0]).not.toContain('vendor-diagnostic');
  });

  it('records prompt version, image hash and reasoning settings in the report', async () => {
    vi.stubGlobal('fetch', successfulFetch([]));
    const { createHash } = await import('node:crypto');
    const response = await analyze(jsonRequest('/api/analyze', {
      credentials: [{ ...requestCredential('gpt-provenance'), reasoningEffort: 'high' }],
      legend: 'legend',
      image: `data:image/png;base64,${tinyPngBase64}`,
    }));
    const report = await completeEvent(response);
    expect(report.meta).toMatchObject({
      stage: 'independent',
      reasoning_effort: 'high',
      structured_mode: 'native-schema',
      image_sha256: createHash('sha256').update(tinyPngBase64).digest('hex'),
      legend_sha256: createHash('sha256').update('legend').digest('hex'),
    });
    expect(report.meta.prompt_version).toMatch(/^sha256:[0-9a-f]{16}$/);
  });
});

describe('per-client rate limiting', () => {
  function requestFrom(ip: string, path: string, body: unknown) {
    return new Request(`http://local.test${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'cf-connecting-ip': ip },
      body: JSON.stringify(body),
    });
  }

  function probeFetch() {
    vi.spyOn(visionProbe, 'createVisionProbes').mockReturnValue(FIXED_PROBES);
    vi.stubGlobal('fetch', vi.fn((_url: string | URL | Request, init?: RequestInit) => Promise.resolve(new Response(JSON.stringify({
      status: 'completed',
      output_text: JSON.stringify(probeAnswerFromRequest(init)),
      output: [],
    }), { status: 200 }))));
  }

  it.each([
    { path: '/api/analyze', handler: analyze, slots: 6, budget: 12,
      body: { credentials: [requestCredential()], image: `data:image/png;base64,${tinyPngBase64}` } },
    { path: '/api/validate-connection', handler: validateConnection, slots: 4, budget: 20, body: requestCredential() },
  ])('preserves the model budget after $path returns busy', async ({ path, handler, slots, budget, body }) => {
    const isAnalysis = path === '/api/analyze';
    vi.spyOn(visionProbe, 'createVisionProbes').mockReturnValue(FIXED_PROBES);
    let unblock = () => {};
    const pending = new Promise<void>((resolve) => { unblock = resolve; });
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      await pending;
      return new Response(JSON.stringify({
        status: 'completed',
        output_text: JSON.stringify(isAnalysis ? rawFigureReport : probeAnswerFromRequest(init)),
        output: [],
      }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const active = Array.from({ length: slots }, () =>
      handler(requestFrom('192.0.2.80', path, body)).then((response) => response.text()));
    try {
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(slots));
      for (let index = 0; index < budget; index += 1) {
        const busy = await handler(requestFrom('192.0.2.81', path, body));
        expect(busy.status).toBe(503);
        await expect(busy.json()).resolves.toMatchObject({ code: 'SERVER_BUSY' });
      }
      expect(fetchMock).toHaveBeenCalledTimes(slots);
    } finally {
      unblock();
      await Promise.all(active);
    }
    for (let index = 0; index < budget; index += 1) {
      const accepted = await handler(requestFrom('192.0.2.81', path, body));
      expect(accepted.status).toBe(200);
      await accepted.text();
    }
    for (let index = 0; index < slots; index += 1) {
      const limited = await handler(requestFrom('192.0.2.81', path, body));
      expect(limited.status).toBe(429);
      await limited.text();
    }
    const anotherClient = await handler(requestFrom('192.0.2.82', path, body));
    expect(anotherClient.status).toBe(200);
    await anotherClient.text();
    expect(fetchMock).toHaveBeenCalledTimes(slots + budget + 1);
  });

  it('counts only validated requests against the limit, per trusted client IP', async () => {
    probeFetch();
    const ip = '192.0.2.10';
    for (let index = 0; index < 25; index += 1) {
      expect((await validateConnection(requestFrom(ip, '/api/validate-connection', {}))).status).toBe(400);
    }
    for (let index = 0; index < 20; index += 1) {
      expect((await validateConnection(requestFrom(ip, '/api/validate-connection', requestCredential()))).status).toBe(200);
    }
    const limited = await validateConnection(requestFrom(ip, '/api/validate-connection', requestCredential()));
    expect(limited.status).toBe(429);
    await expect(limited.json()).resolves.toMatchObject({ code: 'RATE_LIMITED' });
    expect(limited.headers.get('retry-after')).toMatch(/^\d+$/);
    // Another client keeps its own budget.
    expect((await validateConnection(requestFrom('192.0.2.11', '/api/validate-connection', requestCredential()))).status).toBe(200);
  });

  it('does not let rejected analysis requests use up the paid-analysis budget', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const ip = '192.0.2.20';
    for (let index = 0; index < 15; index += 1) {
      const response = await analyze(requestFrom(ip, '/api/analyze', { task: 'unknown', credentials: [requestCredential()], image: `data:image/png;base64,${tinyPngBase64}` }));
      expect(response.status).toBe(400);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('bounds raw request volume per client before reading the body', async () => {
    const ip = '192.0.2.30';
    const statuses: number[] = [];
    for (let index = 0; index < 121; index += 1) statuses.push((await validateConnection(requestFrom(ip, '/api/validate-connection', {}))).status);
    expect(statuses.slice(0, 120).every((status) => status === 400)).toBe(true);
    expect(statuses[120]).toBe(429);
  });
});

describe('public deployment guard', () => {
  it('refuses model calls on a public origin without a trusted client IP', async () => {
    vi.stubEnv('SITE_ORIGIN', 'https://figure.example.org');
    vi.stubEnv('TRUST_CF_CONNECTING_IP', 'false');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    for (const [handler, path] of [[analyze, '/api/analyze'], [validateConnection, '/api/validate-connection']] as const) {
      const response = await handler(jsonRequest(path, requestCredential()));
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toMatchObject({ code: 'PUBLIC_DEPLOYMENT_MISCONFIGURED' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps local use unchanged without SITE_ORIGIN or a trusted client IP', async () => {
    vi.stubEnv('TRUST_CF_CONNECTING_IP', 'false');
    for (const origin of ['', 'http://localhost:3000', 'http://127.0.0.1:3000']) {
      vi.stubEnv('SITE_ORIGIN', origin);
      const response = await validateConnection(jsonRequest('/api/validate-connection', {}));
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ code: 'VALIDATION_FAILED' });
    }
  });
});
