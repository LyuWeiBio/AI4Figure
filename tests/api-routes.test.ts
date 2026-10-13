import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as analyze } from '@/app/api/analyze/route';
import { POST as validateConnection } from '@/app/api/validate-connection/route';
import * as visionProbe from '@/lib/server/vision-probe';
import { failureForNoSuccessfulAnalysis } from '@/lib/server/analysis-settlement';
import { parseImageDataUrl } from '@/lib/server/image-data';
import { ProviderRequestError } from '@/lib/server/provider-client';
import { RequestAbortedError } from '@/lib/server/request-runtime';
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
