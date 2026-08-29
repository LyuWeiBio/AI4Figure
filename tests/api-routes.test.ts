import { afterEach, describe, expect, it, vi } from 'vitest';
import { POST as analyze } from '@/app/api/analyze/route';
import { POST as validateConnection } from '@/app/api/validate-connection/route';
import * as visionProbe from '@/lib/server/vision-probe';
import type { AnalysisStreamEvent } from '@/lib/types';
import { rawFigureReport, secondTinyPngBase64, tinyPngBase64 } from './fixtures';

const FIXED_PROBES = [
  { image: tinyPngBase64, answer: { top_left: 'red', bottom_right: 'blue', center_shape: 'triangle' } as const },
  { image: secondTinyPngBase64, answer: { top_left: 'green', bottom_right: 'yellow', center_shape: 'circle' } as const },
];

afterEach(() => {
  vi.unstubAllGlobals();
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
  return new Request(`http://local.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-request-id': crypto.randomUUID(), 'sec-fetch-site': 'same-origin' },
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

describe('analysis route orchestration', () => {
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
    expect(complete).toMatchObject({ type: 'complete', report: { overview: { title: '测试 Figure' } } });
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
        headers: { 'content-type': 'application/json', 'x-request-id': `slow-upload-${index}`, 'sec-fetch-site': 'same-origin' },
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
