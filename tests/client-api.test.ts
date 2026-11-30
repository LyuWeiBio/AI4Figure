import { afterEach, describe, expect, it, vi } from 'vitest';
import { consumeAnalysisStream, fetchLocal, requestConnectionValidation, requestJson } from '@/lib/client/api';
import { rawFigureReport } from './fixtures';

const requestId = '12345678-test-request';
const report = {
  ...rawFigureReport,
  meta: { provider: 'openai' as const, model: 'gpt-test', generated_at: '2026-08-29T00:00:00.000Z' },
};

afterEach(() => vi.unstubAllGlobals());

function streamResponse(lines: unknown[], headerRequestId = requestId) {
  return new Response(lines.map((line) => `${JSON.stringify(line)}\n`).join(''), {
    status: 200,
    headers: {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'x-request-id': headerRequestId,
    },
  });
}

describe('analysis stream validation', () => {
  it('accepts one matching complete event', async () => {
    const events: unknown[] = [];
    await consumeAnalysisStream(streamResponse([
      { type: 'progress', requestId, phase: 'analyzing', message: '处理中' },
      { type: 'complete', requestId, report },
    ]), (event) => events.push(event), new AbortController().signal);
    expect(events).toHaveLength(2);
  });

  it('rejects a clean EOF before a terminal event', async () => {
    await expect(consumeAnalysisStream(streamResponse([
      { type: 'progress', requestId, phase: 'analyzing', message: '处理中' },
    ]), vi.fn(), new AbortController().signal)).rejects.toMatchObject({ problem: { code: 'STREAM_INCOMPLETE' } });
  });

  it('rejects request-id mismatches and duplicate terminal events', async () => {
    await expect(consumeAnalysisStream(streamResponse([
      { type: 'complete', requestId: 'different-request', report },
    ]), vi.fn(), new AbortController().signal)).rejects.toMatchObject({ problem: { code: 'STREAM_REQUEST_MISMATCH' } });

    await expect(consumeAnalysisStream(streamResponse([
      { type: 'complete', requestId, report },
      { type: 'complete', requestId, report },
    ]), vi.fn(), new AbortController().signal)).rejects.toMatchObject({ problem: { code: 'STREAM_AFTER_TERMINAL' } });
  });
});

describe('connection result validation', () => {
  const expected = {
    provider: 'openai' as const,
    model: 'gpt-test',
    endpoint: 'https://api.openai.com/v1/responses',
  };
  const valid = {
    ok: true,
    ...expected,
    latencyMs: 125,
    checkedAt: '2026-08-30T12:00:00.000Z',
    note: '视觉探针通过。',
    capabilities: {
      transport: true,
      vision: true,
      structuredOutput: true,
      structuredMode: 'native-schema',
    },
  };

  it('accepts only a complete visual and structured-output attestation', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(valid), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));
    await expect(requestConnectionValidation({}, expected)).resolves.toMatchObject(valid);
  });

  it('rejects partial success JSON and a response for another draft', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ latencyMs: 1, checkedAt: 'x', note: 'ok' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));
    await expect(requestConnectionValidation({}, expected)).rejects.toMatchObject({ problem: { code: 'CONNECTION_RESULT_INVALID' } });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ ...valid, model: 'different-model' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));
    await expect(requestConnectionValidation({}, expected)).rejects.toMatchObject({ problem: { code: 'CONNECTION_RESULT_MISMATCH' } });
  });
});

describe('local server failures', () => {
  it.each([200, 503])('preserves cancellation while reading an HTTP %s response body', async (status) => {
    const controller = new AbortController();
    const reason = new Error('closed while reading');
    const body = new ReadableStream<Uint8Array>({
      pull(stream) {
        controller.abort(reason);
        stream.error(reason);
      },
    }, { highWaterMark: 0 });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, {
      status, headers: { 'content-type': 'application/json' },
    })));

    await expect(requestJson('/api/validate-connection', { signal: controller.signal })).rejects.toBe(reason);
  });

  it('reports an unreachable local server in Chinese and keeps cancellation unchanged', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expect(requestConnectionValidation({}, { provider: 'openai', model: 'm', endpoint: 'https://api.openai.com/v1/responses' }))
      .rejects.toMatchObject({ problem: { code: 'LOCAL_SERVER_UNREACHABLE', retryable: true } });

    const controller = new AbortController();
    controller.abort(new Error('custom reason'));
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('custom reason')));
    await expect(fetchLocal('/api/analyze', { signal: controller.signal })).rejects.toThrow('custom reason');
  });

  it('reports a stream that breaks mid-analysis as an interrupted local connection', async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`${JSON.stringify({ type: 'progress', requestId, phase: 'analyzing', message: '进行中' })}\n`));
      },
      pull(controller) {
        controller.error(new TypeError('network error'));
      },
    });
    const response = new Response(body, { status: 200, headers: { 'content-type': 'application/x-ndjson', 'x-request-id': requestId } });
    await expect(consumeAnalysisStream(response, () => undefined, new AbortController().signal))
      .rejects.toMatchObject({ problem: { code: 'LOCAL_STREAM_INTERRUPTED', requestId, retryable: true } });
  });
});
