import type { ProviderId, ReasoningEffort, StructuredOutputMode } from '../types';
import type { ValidatedImage } from './image-data';
import { authorizeProviderEndpoint } from './provider-security';
import { sha256Hex } from './report-provenance';
import { AsyncInFlightGate, createChildSignal, RequestAbortedError, safeLog, ServerBusyError, type RequestContext } from './request-runtime';

export type ProviderCredential = {
  id: string;
  label: string;
  provider: ProviderId;
  model: string;
  endpoint: string;
  apiKey: string;
  reasoningEffort: ReasoningEffort;
  contextTokens: number;
  maxOutputTokens: number;
  structuredMode?: StructuredOutputMode;
};

export type ProviderTask<T> = {
  name: 'figure_report' | 'evidence_review' | 'comparison_report' | 'vision_probe';
  schema: Record<string, unknown>;
  parse(value: unknown): T;
  systemPrompt: string;
  prompt: string;
  images: ValidatedImage[];
  maxOutputTokens?: number;
  imageDetail?: 'low' | 'high';
  reasoningEffort?: ReasoningEffort;
};

export type ProviderResult<T> = {
  data: T;
  meta: {
    latencyMs: number;
    responseBytes: number;
    upstreamRequestId?: string;
    finishReason?: string;
    usage?: unknown;
    structuredMode: StructuredOutputMode;
  };
};

export class ProviderRequestError extends Error {
  readonly retryable: boolean;
  constructor(
    message: string,
    readonly status: number,
    readonly code = 'PROVIDER_REQUEST_FAILED',
    retryable?: boolean,
  ) {
    super(message);
    const deterministic = new Set(['PROVIDER_REDIRECT', 'PROVIDER_RESPONSE_TOO_LARGE', 'PROVIDER_INVALID_RESPONSE', 'PROVIDER_EMPTY_RESPONSE', 'PROVIDER_EMPTY_OUTPUT', 'MODEL_JSON_INVALID']);
    this.retryable = retryable ?? ((status === 429 || status >= 500) && !deterministic.has(code));
  }
}

const outboundGate = new AsyncInFlightGate(8);
const MAX_PROVIDER_RESPONSE_BYTES = 2_000_000;
const COMPATIBLE_MODE_TTL_MS = 10 * 60_000;
const MAX_COMPATIBLE_MODE_ENTRIES = 128;
const compatibleModes = new Map<string, { mode: StructuredOutputMode; expiresAt: number }>();

// Map only machine-readable fields of an error body; provider text is never echoed.
function providerErrorReason(errorBody: string): 'invalid-key' | 'region' | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(errorBody);
  } catch {
    return null;
  }
  const root = objectValue(Array.isArray(parsed) ? parsed[0] : parsed);
  const error = objectValue(root.error);
  const reasons = (Array.isArray(error.details) ? error.details : []).map((detail) => textValue(objectValue(detail).reason));
  if (reasons.includes('API_KEY_INVALID') || reasons.includes('API_KEY_EXPIRED')) return 'invalid-key';
  // Google reports unsupported locations and regions that require billing as
  // FAILED_PRECONDITION; OpenAI uses a dedicated error code.
  if (textValue(error.status) === 'FAILED_PRECONDITION' || textValue(error.code) === 'unsupported_country_region_territory') return 'region';
  return null;
}

function providerErrorMessage(status: number, errorBody = ''): string {
  const reason = status === 400 || status === 403 ? providerErrorReason(errorBody) : null;
  if (reason === 'invalid-key') return 'API Key 无效或已过期，请重新复制完整密钥后再试。';
  if (reason === 'region') return '提供商拒绝了来自当前地区的请求，或该地区需要先开通计费；请确认账户与网络所在地区受支持。';
  if (status === 400 || status === 404 || status === 422) return '提供商拒绝了请求，请检查模型 ID、图片能力、结构化输出和推理参数。';
  if (status === 401) return 'API Key 无效、已撤销或没有访问该模型的权限。';
  if (status === 402) return '提供商账户余额或计费状态异常。';
  if (status === 403) return '该 API Key 没有访问所选模型的权限。';
  if (status === 413) return '提供商拒绝了图片大小，请上传更小的 Figure。';
  if (status === 429) return '已达到提供商的速率或额度限制，请稍后重试。';
  if (status >= 500) return '模型提供商暂时不可用，请稍后重试。';
  return `模型提供商返回 HTTP ${status}，请求未完成。`;
}

export function mappedEffort(provider: ProviderId, effort: ReasoningEffort): string | null {
  if (effort === 'default') return null;
  // OpenAI-style reasoning effort tops out at xhigh; `max` is not a valid value.
  if (provider === 'openai') return effort === 'minimal' ? 'low' : effort === 'max' ? 'xhigh' : effort;
  if (provider === 'compatible') return effort === 'max' ? 'xhigh' : effort;
  if (provider === 'anthropic') return effort === 'minimal' ? 'low' : effort;
  if (provider === 'gemini') {
    if (effort === 'minimal' || effort === 'low' || effort === 'medium') return effort;
    return 'high';
  }
  if (provider === 'kimi') {
    if (effort === 'minimal' || effort === 'low') return 'low';
    if (effort === 'medium' || effort === 'high') return 'high';
    return 'max';
  }
  return effort;
}

function schemaName(name: ProviderTask<unknown>['name']) {
  return name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
}

function responseFormat(task: ProviderTask<unknown>, mode: 'native-schema' | 'json-object') {
  if (mode === 'json-object') return { type: 'json_object' };
  return {
    type: 'json_schema',
    json_schema: { name: schemaName(task.name), strict: true, schema: task.schema },
  };
}

const ANTHROPIC_UNSUPPORTED_SCHEMA_KEYS = new Set([
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf',
  'minLength', 'maxLength', 'pattern', 'format', 'minItems', 'maxItems', 'uniqueItems',
]);

// Anthropic rejects these keywords, but the reply is still validated against
// them. Restating each removed limit in the node's description keeps the model
// informed (as Anthropic's own SDK does) instead of failing a paid generation.
const ANTHROPIC_CONSTRAINT_HINTS: Record<string, (value: unknown) => string> = {
  minimum: (value) => `数值不小于 ${value}`,
  maximum: (value) => `数值不大于 ${value}`,
  exclusiveMinimum: (value) => `数值大于 ${value}`,
  exclusiveMaximum: (value) => `数值小于 ${value}`,
  multipleOf: (value) => `数值为 ${value} 的整数倍`,
  minLength: (value) => (value === 1 ? '不得为空' : `至少 ${value} 个字符`),
  maxLength: (value) => `最多 ${value} 个字符`,
  pattern: (value) => `须匹配正则 ${value}`,
  format: (value) => `格式为 ${value}`,
  minItems: (value) => `至少 ${value} 项`,
  maxItems: (value) => `最多 ${value} 项`,
  uniqueItems: (value) => (value ? '各项不得重复' : ''),
};

export function schemaForProvider(provider: ProviderId, schema: Record<string, unknown>): Record<string, unknown> {
  if (provider !== 'anthropic') return schema;
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== 'object') return value;
    const hints: string[] = [];
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (ANTHROPIC_UNSUPPORTED_SCHEMA_KEYS.has(key)) {
        const hint = ANTHROPIC_CONSTRAINT_HINTS[key]?.(entry);
        if (hint) hints.push(hint);
      } else if (key === 'properties' && entry && typeof entry === 'object' && !Array.isArray(entry)) {
        // Property names are data, not keywords: never strip a field that
        // happens to be called "format" or "pattern".
        output[key] = Object.fromEntries(Object.entries(entry as Record<string, unknown>).map(([name, child]) => [name, visit(child)]));
      } else {
        output[key] = visit(entry);
      }
    }
    if (hints.length) {
      output.description = [typeof output.description === 'string' ? output.description : '', hints.join('；')].filter(Boolean).join('；');
    }
    return output;
  };
  return visit(schema) as Record<string, unknown>;
}

function systemPromptForMode(task: ProviderTask<unknown>, mode: StructuredOutputMode) {
  if (mode !== 'json-object') return task.systemPrompt;
  const contract = JSON.stringify(task.schema);
  return `${task.systemPrompt}\n\n当前使用 JSON 对象模式。你必须只输出一个满足以下 JSON Schema 的 JSON 对象，不要附加文字：\n${contract.slice(0, 50_000)}`;
}

export function buildProviderRequest(
  credential: ProviderCredential,
  task: ProviderTask<unknown>,
  mode: StructuredOutputMode = 'native-schema',
  requestCacheKey?: string,
): RequestInit {
  const { provider, model, apiKey } = credential;
  const effort = mappedEffort(provider, task.reasoningEffort ?? credential.reasoningEffort);
  const maxTokens = Math.min(task.maxOutputTokens ?? credential.maxOutputTokens, credential.maxOutputTokens);
  const endpointPath = new URL(credential.endpoint).pathname;
  const systemPrompt = systemPromptForMode(task, mode);

  if (provider === 'openai' || (provider === 'compatible' && /\/responses\/?$/.test(endpointPath))) {
    const format = mode === 'json-object'
      ? { type: 'json_object' }
      : { type: 'json_schema', name: schemaName(task.name), strict: true, schema: task.schema };
    return {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        store: false,
        instructions: systemPrompt,
        input: [{
          role: 'user',
          content: [
            { type: 'input_text', text: task.prompt },
            ...task.images.map((image) => ({ type: 'input_image', image_url: image.dataUrl, detail: task.imageDetail || 'high' })),
          ],
        }],
        max_output_tokens: maxTokens,
        ...(effort ? { reasoning: { effort } } : {}),
        text: { format },
      }),
    };
  }

  if (provider === 'anthropic') {
    return {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        max_tokens: maxTokens,
        output_config: {
          ...(effort ? { effort } : {}),
          format: { type: 'json_schema', schema: schemaForProvider(provider, task.schema) },
        },
        system: systemPrompt,
        messages: [{
          role: 'user',
          content: [
            ...task.images.map((image) => ({ type: 'image', source: { type: 'base64', media_type: image.mimeType, data: image.base64 } })),
            { type: 'text', text: task.prompt },
          ],
        }],
      }),
    };
  }

  if (provider === 'gemini') {
    return {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'Api-Revision': '2026-05-20', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        store: false,
        system_instruction: systemPrompt,
        input: [
          ...task.images.map((image) => ({ type: 'image', data: image.base64, mime_type: image.mimeType })),
          { type: 'text', text: task.prompt },
        ],
        generation_config: { max_output_tokens: maxTokens, ...(effort ? { thinking_level: effort } : {}) },
        response_format: { type: 'text', mime_type: 'application/json', schema: task.schema },
      }),
    };
  }

  return {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      max_completion_tokens: maxTokens,
      ...(provider === 'kimi' ? { prompt_cache_key: `ai4figure-${requestCacheKey || task.name}`.slice(0, 200) } : {}),
      ...(effort ? { reasoning_effort: effort } : {}),
      response_format: responseFormat(task, mode),
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: [
            { type: 'text', text: task.prompt },
            ...task.images.map((image) => ({ type: 'image_url', image_url: { url: image.dataUrl } })),
          ],
        },
      ],
    }),
  };
}

// Only the decoder may report invalid UTF-8. A body stream that errors mid-read
// (undici raises TypeError('terminated') on a dropped connection) is a network
// failure and must stay retryable.
function decodeUtf8(decoder: TextDecoder, chunk?: Uint8Array) {
  try {
    return chunk ? decoder.decode(chunk, { stream: true }) : decoder.decode();
  } catch {
    throw new ProviderRequestError('模型提供商返回了无效的 UTF-8 响应。', 502, 'PROVIDER_INVALID_RESPONSE', false);
  }
}

async function readBoundedText(response: Response, maxBytes: number, signal: AbortSignal) {
  if (!response.body) return { text: '', bytes: 0 };
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let bytes = 0;
  const onAbort = () => reader.cancel(signal.reason).catch(() => undefined);
  signal.addEventListener('abort', onAbort, { once: true });
  let completed = false;
  try {
    while (true) {
      if (signal.aborted) throw signal.reason;
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new ProviderRequestError('模型提供商返回的数据超过安全上限。', 502, 'PROVIDER_RESPONSE_TOO_LARGE');
      }
      text += decodeUtf8(decoder, value);
    }
    if (signal.aborted) throw signal.reason;
    text += decodeUtf8(decoder);
    return { text, bytes };
  } catch (error) {
    if (!completed) await reader.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function readCompatibleErrorHint(response: Response, signal: AbortSignal) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  const timer = setTimeout(() => controller.abort(new DOMException('Error body timeout', 'TimeoutError')), 1_000);
  try {
    return (await readBoundedText(response, 8_192, controller.signal)).text;
  } catch {
    await response.body?.cancel().catch(() => undefined);
    return '';
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

function rejectedOutputMode(mode: StructuredOutputMode, errorHint: string) {
  if (providerErrorReason(errorHint)) return false;
  const normalized = errorHint.toLowerCase();
  const modePattern = mode === 'json-object'
    ? /\bjson[_ -]?object\b/
    : /(?:response[_ -]?format|json[_ -]?schema|\bschema\b|structured[_ -]?output)/;
  return modePattern.test(normalized)
    && /(?:unsupported|not supported|does not support|unknown|unrecognized|invalid|not allowed|unexpected)/.test(normalized);
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function textValue(value: unknown) {
  return typeof value === 'string' ? value : '';
}

function extractProviderText(provider: ProviderId, endpoint: string, payload: unknown) {
  const root = objectValue(payload);
  if (provider === 'openai' || (provider === 'compatible' && /\/responses\/?$/.test(new URL(endpoint).pathname))) {
    const status = textValue(root.status);
    if (status !== 'completed') {
      const reason = objectValue(root.incomplete_details).reason;
      const message = reason === 'max_output_tokens' ? '模型输出达到 token 上限，结构化报告被截断。' : '模型响应未完成，请检查提供商状态。';
      throw new ProviderRequestError(message, 422, 'PROVIDER_INCOMPLETE', false);
    }
    const output = Array.isArray(root.output) ? root.output.map(objectValue) : [];
    if (output.some((item) => Array.isArray(item.content) && item.content.map(objectValue).some((part) => part.type === 'refusal'))) {
      throw new ProviderRequestError('模型拒绝了这次请求。', 422, 'PROVIDER_REFUSAL', false);
    }
    const text = typeof root.output_text === 'string'
      ? root.output_text
      : output.flatMap((item) => Array.isArray(item.content) ? item.content : []).map(objectValue).filter((part) => part.type === 'output_text').map((part) => textValue(part.text)).join('');
    return { text, finishReason: status || 'completed', usage: root.usage };
  }

  if (provider === 'anthropic') {
    const stopReason = textValue(root.stop_reason);
    if (stopReason === 'max_tokens') throw new ProviderRequestError('模型输出达到 token 上限，结构化报告被截断。', 422, 'PROVIDER_TRUNCATED', false);
    if (stopReason === 'refusal') throw new ProviderRequestError('模型拒绝了这次请求。', 422, 'PROVIDER_REFUSAL', false);
    if (stopReason !== 'end_turn' && stopReason !== 'stop_sequence') throw new ProviderRequestError('模型响应未正常完成。', 422, 'PROVIDER_INCOMPLETE', false);
    const text = Array.isArray(root.content)
      ? root.content.map(objectValue).filter((item) => item.type === 'text').map((item) => textValue(item.text)).join('')
      : '';
    return { text, finishReason: stopReason || 'unknown', usage: root.usage };
  }

  if (provider === 'gemini') {
    const status = textValue(root.status);
    if (status !== 'completed') {
      throw new ProviderRequestError('Gemini 响应未完成。', 422, 'PROVIDER_INCOMPLETE', false);
    }
    const text = Array.isArray(root.steps)
      ? root.steps.map(objectValue).filter((step) => step.type === 'model_output' && Array.isArray(step.content)).flatMap((step) => step.content as unknown[]).map(objectValue).filter((part) => part.type === 'text').map((part) => textValue(part.text)).join('')
      : '';
    return { text, finishReason: status, usage: root.usage };
  }

  const choice = Array.isArray(root.choices) ? objectValue(root.choices[0]) : {};
  const finishReason = textValue(choice.finish_reason);
  if (finishReason === 'length') throw new ProviderRequestError('模型输出达到 token 上限，结构化报告被截断。', 422, 'PROVIDER_TRUNCATED', false);
  if (finishReason !== 'stop') throw new ProviderRequestError('模型响应未正常完成。', 422, 'PROVIDER_INCOMPLETE', false);
  const message = objectValue(choice.message);
  if (textValue(message.refusal)) throw new ProviderRequestError('模型拒绝了这次请求。', 422, 'PROVIDER_REFUSAL', false);
  const content = typeof message.content === 'string'
    ? message.content
    : Array.isArray(message.content) ? message.content.map(objectValue).filter((part) => part.type === 'text').map((part) => textValue(part.text)).join('') : '';
  return { text: content, finishReason: finishReason || 'unknown', usage: root.usage };
}

function upstreamRequestId(response: Response) {
  const value = response.headers.get('x-request-id') || response.headers.get('request-id') || response.headers.get('cf-ray') || '';
  return value.match(/^[A-Za-z0-9_.:-]{1,160}$/)?.[0];
}

export async function callProvider<T>(
  credential: ProviderCredential,
  task: ProviderTask<T>,
  context: RequestContext,
  perCallCapMs: number,
): Promise<ProviderResult<T>> {
  context.throwIfAborted();
  const endpoint = authorizeProviderEndpoint(credential.provider, credential.endpoint);
  // A probe tests its own small schema. Analysis and comparison learn from
  // actual task responses, separately for each schema and credential.
  const modeKey = credential.provider === 'compatible' && task.name !== 'vision_probe'
    ? await sha256Hex(JSON.stringify([
      endpoint.href, credential.model, credential.apiKey, credential.structuredMode,
      task.name, task.reasoningEffort ?? credential.reasoningEffort, credential.contextTokens,
      task.maxOutputTokens ?? credential.maxOutputTokens, credential.maxOutputTokens,
    ]))
    : undefined;
  let release: () => void;
  try {
    release = await outboundGate.acquire(context.signal);
  } catch (error) {
    context.throwIfAborted();
    if (error instanceof ServerBusyError) throw new ProviderRequestError('当前模型出站请求较多，请稍后重试。', 503, 'OUTBOUND_BUSY');
    throw error;
  }
  const child = createChildSignal(context, perCallCapMs);
  const startedAt = performance.now();

  const perform = async (mode: StructuredOutputMode) => {
    let response: Response;
    try {
      context.throwIfAborted();
      response = await fetch(endpoint, { ...buildProviderRequest(credential, task, mode, context.id), redirect: 'manual', signal: child.signal });
    } catch (error) {
      context.throwIfAborted();
      if (child.timedOut()) throw new ProviderRequestError('模型在本阶段时限内未完成。', 504, 'PROVIDER_TIMEOUT');
      if (error instanceof RequestAbortedError) throw error;
      throw new ProviderRequestError('无法连接模型提供商，请检查网络与端点状态。', 502, 'PROVIDER_NETWORK_ERROR');
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new ProviderRequestError('模型端点返回了重定向，已按安全策略拒绝。', 502, 'PROVIDER_REDIRECT');
    }
    if (!response.ok) {
      const mayFallback = credential.provider === 'compatible' && (response.status === 400 || response.status === 422);
      // 400/403 bodies name the real cause (an invalid key, an unsupported region).
      const readHint = mayFallback || response.status === 400 || response.status === 403;
      const errorHint = readHint ? await readCompatibleErrorHint(response, child.signal) : '';
      context.throwIfAborted();
      if (child.timedOut()) throw new ProviderRequestError('模型在本阶段时限内未完成。', 504, 'PROVIDER_TIMEOUT');
      if (!readHint) await response.body?.cancel().catch(() => undefined);
      return { response, body: { text: errorHint, bytes: new TextEncoder().encode(errorHint).byteLength }, mode, mayFallback, failed: true as const };
    }
    let body: { text: string; bytes: number };
    try {
      body = await readBoundedText(response, MAX_PROVIDER_RESPONSE_BYTES, child.signal);
    } catch (error) {
      context.throwIfAborted();
      if (child.timedOut()) throw new ProviderRequestError('模型在本阶段时限内未完成。', 504, 'PROVIDER_TIMEOUT');
      if (error instanceof ProviderRequestError) throw error;
      throw new ProviderRequestError('读取模型响应时连接中断。', 502, 'PROVIDER_NETWORK_ERROR');
    }
    if (!body.text.trim()) throw new ProviderRequestError('模型返回了空响应。', 502, 'PROVIDER_EMPTY_RESPONSE');
    let payload: unknown;
    try {
      payload = JSON.parse(body.text);
    } catch {
      throw new ProviderRequestError('模型提供商返回了无法解析的响应。', 502, 'PROVIDER_INVALID_RESPONSE');
    }
    return { response, body, payload, mode, failed: false as const };
  };

  try {
    const cachedMode = modeKey ? compatibleModes.get(modeKey) : undefined;
    const preferredMode = cachedMode && cachedMode.expiresAt > Date.now() ? cachedMode.mode : credential.structuredMode;
    const initialMode = credential.provider === 'compatible' ? preferredMode ?? 'native-schema' : 'native-schema';
    let attempt = await perform(initialMode);
    if (attempt.failed && attempt.mayFallback && rejectedOutputMode(initialMode, attempt.body.text)) {
      attempt = await perform(initialMode === 'native-schema' ? 'json-object' : 'native-schema');
    }
    if (attempt.failed) {
      throw new ProviderRequestError(providerErrorMessage(attempt.response.status, attempt.body.text), attempt.response.status, 'PROVIDER_HTTP_ERROR');
    }
    const extracted = extractProviderText(credential.provider, credential.endpoint, attempt.payload);
    if (!extracted.text.trim()) throw new ProviderRequestError('模型没有返回可读取的结构化内容。', 502, 'PROVIDER_EMPTY_OUTPUT');
    let parsed: unknown;
    try {
      parsed = JSON.parse(extracted.text);
    } catch {
      throw new ProviderRequestError('模型输出不是完整 JSON，可能已被截断。', 502, 'MODEL_JSON_INVALID');
    }
    const data = task.parse(parsed);
    if (modeKey) {
      compatibleModes.delete(modeKey);
      compatibleModes.set(modeKey, { mode: attempt.mode, expiresAt: Date.now() + COMPATIBLE_MODE_TTL_MS });
      if (compatibleModes.size > MAX_COMPATIBLE_MODE_ENTRIES) compatibleModes.delete(compatibleModes.keys().next().value!);
    }
    const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
    const requestId = upstreamRequestId(attempt.response);
    safeLog({
      requestId: context.id,
      event: 'provider_finish',
      task: task.name,
      provider: credential.provider,
      endpointHost: endpoint.hostname,
      durationMs: latencyMs,
      responseBytes: attempt.body.bytes,
      finishReason: extracted.finishReason,
      upstreamRequestId: requestId,
      structuredMode: attempt.mode,
    });
    return {
      data,
      meta: {
        latencyMs,
        responseBytes: attempt.body.bytes,
        upstreamRequestId: requestId,
        finishReason: extracted.finishReason,
        usage: extracted.usage,
        structuredMode: attempt.mode,
      },
    };
  } finally {
    child.dispose();
    release();
  }
}
