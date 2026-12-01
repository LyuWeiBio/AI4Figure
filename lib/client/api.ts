import type { AnalysisStreamEvent, ApiProblem, ConnectionResult, ProviderId } from '../types';
import { MAX_ANALYSIS_STREAM_BYTES } from '../types';
import { analysisStreamEventSchema, connectionResultSchema } from '../runtime-schemas';

export class ApiRequestError extends Error {
  constructor(readonly problem: ApiProblem, readonly status = 0) {
    super(problem.message);
  }
}

// Cancellation must reach callers unchanged: they test for AbortError or an
// aborted signal to stay silent.
function isAbort(error: unknown, signal?: AbortSignal | null) {
  return Boolean(signal?.aborted) || (error instanceof DOMException && error.name === 'AbortError');
}

/** fetch() for this app's own /api routes, with a localized error when the local server is unreachable. */
export async function fetchLocal(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (error) {
    if (isAbort(error, init.signal)) throw error;
    throw new ApiRequestError({ code: 'LOCAL_SERVER_UNREACHABLE', message: '无法连接本机 AI4Figure 服务（可能已停止或正在重启），请确认服务运行后重试。', retryable: true });
  }
}

async function readLocal(reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal | null | undefined, requestId: string | undefined) {
  try {
    return await reader.read();
  } catch (error) {
    if (isAbort(error, signal)) throw error;
    throw new ApiRequestError({ code: 'LOCAL_STREAM_INTERRUPTED', message: '与本机 AI4Figure 服务的连接已中断，未收到完整结果。请确认服务仍在运行后再试。', requestId, retryable: true });
  }
}

async function boundedResponseText(response: Response, maxBytes: number, signal?: AbortSignal | null) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  while (true) {
    const { done, value } = await readLocal(reader, signal, response.headers.get('x-request-id') || undefined);
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      throw new ApiRequestError({ code: 'RESPONSE_TOO_LARGE', message: '服务返回的数据超过安全上限。' }, response.status);
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

async function safeProblem(response: Response, signal?: AbortSignal | null): Promise<ApiProblem> {
  const requestId = response.headers.get('x-request-id') || undefined;
  let text = '';
  try {
    text = await boundedResponseText(response, 64_000, signal);
  } catch (error) {
    if (isAbort(error, signal)) throw error;
    if (error instanceof ApiRequestError) return { ...error.problem, requestId };
    return { code: `HTTP_${response.status}`, message: `服务返回 HTTP ${response.status}，且错误正文无法读取。`, requestId };
  }
  try {
    const value = JSON.parse(text) as Partial<ApiProblem>;
    return {
      code: typeof value.code === 'string' ? value.code : `HTTP_${response.status}`,
      message: typeof value.message === 'string' ? value.message : '请求失败，请稍后重试。',
      requestId: typeof value.requestId === 'string' ? value.requestId : requestId,
      phase: typeof value.phase === 'string' ? value.phase : undefined,
      retryable: value.retryable === true,
    };
  } catch {
    return { code: `HTTP_${response.status}`, message: `服务返回 HTTP ${response.status}，请稍后重试。`, requestId, retryable: response.status >= 500 };
  }
}

export async function requestJson<T>(url: string, init: RequestInit): Promise<T> {
  const response = await fetchLocal(url, init);
  if (!response.ok) throw new ApiRequestError(await safeProblem(response, init.signal), response.status);
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('json')) throw new ApiRequestError({ code: 'RESPONSE_TYPE_INVALID', message: '服务返回了非 JSON 响应。', requestId: response.headers.get('x-request-id') || undefined }, response.status);
  const text = await boundedResponseText(response, 256_000, init.signal);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiRequestError({ code: 'RESPONSE_JSON_INVALID', message: '服务返回了不完整的 JSON。', requestId: response.headers.get('x-request-id') || undefined }, response.status);
  }
}

export async function requestConnectionValidation(
  init: RequestInit,
  expected: { provider: ProviderId; model: string; endpoint: string },
): Promise<ConnectionResult> {
  const value = await requestJson<unknown>('/api/validate-connection', init);
  const parsed = connectionResultSchema.safeParse(value);
  if (!parsed.success) {
    throw new ApiRequestError({
      code: 'CONNECTION_RESULT_INVALID',
      message: '连接验证返回的数据不完整，配置未保存。',
    });
  }
  if (parsed.data.provider !== expected.provider
    || parsed.data.model !== expected.model
    || parsed.data.endpoint !== expected.endpoint) {
    throw new ApiRequestError({
      code: 'CONNECTION_RESULT_MISMATCH',
      message: '连接验证结果与当前模型配置不匹配，配置未保存。',
    });
  }
  return parsed.data as ConnectionResult;
}

export async function consumeAnalysisStream(
  response: Response,
  onEvent: (event: AnalysisStreamEvent) => void,
  signal: AbortSignal,
) {
  if (!response.ok) throw new ApiRequestError(await safeProblem(response, signal), response.status);
  if (!response.body || !(response.headers.get('content-type') || '').includes('application/x-ndjson')) {
    throw new ApiRequestError({ code: 'STREAM_UNAVAILABLE', message: '服务没有返回可读取的进度流。', requestId: response.headers.get('x-request-id') || undefined }, response.status);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let receivedBytes = 0;
  let terminalCount = 0;
  const expectedRequestId = response.headers.get('x-request-id') || '';
  const onAbort = () => reader.cancel(signal.reason).catch(() => undefined);
  signal.addEventListener('abort', onAbort, { once: true });
  const acceptLine = (line: string) => {
    let value: unknown;
    try { value = JSON.parse(line); }
    catch { throw new ApiRequestError({ code: 'STREAM_JSON_INVALID', message: '服务进度流包含无效 JSON。', requestId: expectedRequestId || undefined }); }
    const parsed = analysisStreamEventSchema.safeParse(value);
    if (!parsed.success) throw new ApiRequestError({ code: 'STREAM_EVENT_INVALID', message: '服务进度流包含结构无效的数据。', requestId: expectedRequestId || undefined });
    const event = parsed.data as AnalysisStreamEvent;
    if (expectedRequestId && event.requestId !== expectedRequestId) {
      throw new ApiRequestError({ code: 'STREAM_REQUEST_MISMATCH', message: '服务进度流与当前请求不匹配。', requestId: expectedRequestId });
    }
    if (terminalCount) throw new ApiRequestError({ code: 'STREAM_AFTER_TERMINAL', message: '服务在终态之后继续发送了数据。', requestId: expectedRequestId || undefined });
    if (event.type === 'complete' || event.type === 'error') terminalCount += 1;
    onEvent(event);
    if (event.type === 'error') throw new ApiRequestError(event);
  };
  try {
    while (true) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const { done, value } = await readLocal(reader, signal, expectedRequestId || undefined);
      if (done) break;
      receivedBytes += value.byteLength;
      if (receivedBytes > MAX_ANALYSIS_STREAM_BYTES) {
        await reader.cancel();
        throw new ApiRequestError({ code: 'STREAM_TOO_LARGE', message: '服务进度流超过安全上限。' });
      }
      buffer += decoder.decode(value, { stream: true });
      let lineEnd = buffer.indexOf('\n');
      while (lineEnd >= 0) {
        const line = buffer.slice(0, lineEnd).trim();
        buffer = buffer.slice(lineEnd + 1);
        if (line) acceptLine(line);
        lineEnd = buffer.indexOf('\n');
      }
    }
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    if (buffer.trim()) acceptLine(buffer);
    if (terminalCount !== 1) throw new ApiRequestError({ code: 'STREAM_INCOMPLETE', message: '服务进度流在完整结果前结束。', requestId: expectedRequestId || undefined });
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
