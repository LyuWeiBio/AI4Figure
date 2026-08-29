import { afterEach, describe, expect, it, vi } from 'vitest';
import { consumeAnalysisStream, requestConnectionValidation } from '@/lib/client/api';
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
