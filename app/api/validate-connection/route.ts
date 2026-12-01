import { parseCredential } from '@/lib/server/credential-input';
import { ImageInputError, parseImageDataUrl } from '@/lib/server/image-data';
import { callProvider, ProviderRequestError } from '@/lib/server/provider-client';
import { parseModelOutput, visionProbeSchema, VISION_PROBE_JSON_SCHEMA } from '@/lib/server/report-schemas';
import { createVisionProbes } from '@/lib/server/vision-probe';
import {
  clientId,
  createChildSignal,
  createRequestContext,
  InFlightGate,
  isAllowedHost,
  MemoryRateLimiter,
  problemResponse,
  publicDeploymentMisconfigured,
  PUBLIC_DEPLOYMENT_MISCONFIGURED_MESSAGE,
  readLimitedJson,
  RequestAbortedError,
  RequestBodyTooLargeError,
  safeLog,
} from '@/lib/server/request-runtime';

export const dynamic = 'force-dynamic';

const MAX_REQUEST_BYTES = 24_000;
// Same split as /api/analyze: admission bounds raw traffic, the validation
// limit only counts well-formed credentials.
const admissionLimiter = new MemoryRateLimiter(10 * 60 * 1_000, 120);
const limiter = new MemoryRateLimiter(10 * 60 * 1_000, 20);
const inFlight = new InFlightGate(4);
const bodyInFlight = new InFlightGate(8);

function json(body: Record<string, unknown>, requestId: string, init?: ResponseInit) {
  const headers = new Headers(init?.headers);
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Request-Id', requestId);
  return Response.json(body, { ...init, headers });
}

export async function POST(request: Request) {
  const context = createRequestContext(request, 45_000);
  if (!isAllowedHost(request)) {
    context.dispose();
    return problemResponse({ code: 'HOST_NOT_ALLOWED', message: '不接受来自未授权主机的模型验证。公开部署请在 SITE_ORIGIN 中配置站点地址。', requestId: context.id }, 403);
  }
  if (publicDeploymentMisconfigured()) {
    context.dispose();
    return problemResponse({ code: 'PUBLIC_DEPLOYMENT_MISCONFIGURED', message: PUBLIC_DEPLOYMENT_MISCONFIGURED_MESSAGE, requestId: context.id }, 503);
  }
  const contentType = request.headers.get('content-type') || '';
  if (contentType.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    context.dispose();
    return problemResponse({ code: 'CONTENT_TYPE_INVALID', message: '请求必须使用 JSON 格式。', requestId: context.id }, 415);
  }
  const contentLength = Number(request.headers.get('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES) {
    context.dispose();
    return problemResponse({ code: 'REQUEST_TOO_LARGE', message: '验证请求过大。', requestId: context.id }, 413);
  }
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'same-site' && fetchSite !== 'none') {
    context.dispose();
    return problemResponse({ code: 'CROSS_SITE_BLOCKED', message: '不接受跨站模型验证。', requestId: context.id }, 403);
  }
  const client = clientId(request);
  const admissionRetryAfter = admissionLimiter.consume(client);
  if (admissionRetryAfter !== null) {
    context.dispose();
    return problemResponse(
      { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后重试。', requestId: context.id, retryable: true },
      429,
      { 'Retry-After': String(admissionRetryAfter) },
    );
  }
  let credential: ReturnType<typeof parseCredential>;
  let bytes: number;
  const bodyRelease = bodyInFlight.tryAcquire();
  if (!bodyRelease) {
    context.dispose();
    return problemResponse({ code: 'UPLOAD_BUSY', message: '当前正在接收较多验证请求，请稍后重试。', requestId: context.id, retryable: true }, 503);
  }
  const bodyContext = createChildSignal(context, 10_000);
  try {
    const body = await readLimitedJson(request, MAX_REQUEST_BYTES, bodyContext.signal);
    credential = parseCredential(body.value);
    bytes = body.bytes;
  } catch (error) {
    bodyRelease();
    bodyContext.dispose();
    context.dispose();
    if (bodyContext.timedOut()) return problemResponse({ code: 'REQUEST_BODY_TIMEOUT', message: '验证请求上传超时。', requestId: context.id, retryable: true }, 408);
    if (error instanceof RequestBodyTooLargeError) return problemResponse({ code: 'REQUEST_TOO_LARGE', message: '验证请求过大。', requestId: context.id }, 413);
    if (error instanceof RequestAbortedError) return problemResponse({ code: error.kind === 'deadline' ? 'TOTAL_DEADLINE_EXCEEDED' : 'REQUEST_CANCELLED', message: error.message, requestId: context.id, retryable: error.kind === 'deadline' }, error.kind === 'deadline' ? 504 : 499);
    if (error instanceof SyntaxError || error instanceof TypeError) return problemResponse({ code: 'JSON_INVALID', message: '验证请求的 JSON 或 UTF-8 编码无效。', requestId: context.id }, 400);
    return problemResponse({ code: 'VALIDATION_FAILED', message: error instanceof Error ? error.message : '连通性验证失败。', requestId: context.id }, 400);
  }
  bodyRelease();
  bodyContext.dispose();

  const release = inFlight.tryAcquire();
  if (!release) {
    context.dispose();
    return problemResponse({ code: 'SERVER_BUSY', message: '当前验证请求较多，请稍后重试。', requestId: context.id, retryable: true }, 503);
  }

  const retryAfter = limiter.consume(client);
  if (retryAfter !== null) {
    release();
    context.dispose();
    return problemResponse(
      { code: 'RATE_LIMITED', message: '验证过于频繁，请稍后重试。', requestId: context.id, retryable: true },
      429,
      { 'Retry-After': String(retryAfter) },
    );
  }

  try {
    const probes = createVisionProbes(2);
    const images = probes.map((probe) => parseImageDataUrl(`data:image/png;base64,${probe.image}`, { maxBytes: 100_000, maxPixels: 10_000, maxSide: 100 }));
    safeLog({ requestId: context.id, event: 'start', task: 'vision_probe', requestBytes: bytes, provider: credential.provider });
    const result = await callProvider(
      { ...credential, structuredMode: undefined },
      {
        name: 'vision_probe',
        schema: VISION_PROBE_JSON_SCHEMA,
        parse: (output) => parseModelOutput(visionProbeSchema, output),
        systemPrompt: '你正在执行图像能力验证。必须只依据图片内容回答，不得猜测；只输出符合给定 Schema 的 JSON。',
        prompt: '按输入顺序观察两张小图。为每张图报告左上象限颜色、右下象限颜色和中央黑色形状。颜色只能是 red、green、blue、yellow；形状只能是 triangle、circle、square。images 数组顺序必须与输入图片一致。',
        images,
        // Use the same cap as a real first-pass analysis. The probe normally
        // emits only a tiny JSON object, but the configured limit itself must
        // be accepted or connection validation would be a false positive.
        maxOutputTokens: credential.maxOutputTokens,
        // Match the first-pass analysis contract. Some compatible gateways
        // accept low detail but reject high, which would otherwise make a
        // successful probe a false positive.
        imageDetail: 'high',
      },
      context,
      40_000,
    );
    const visualMatch = probes.every((probe, index) => {
      const answer = result.data.images[index];
      return answer?.top_left === probe.answer.top_left && answer.bottom_right === probe.answer.bottom_right && answer.center_shape === probe.answer.center_shape;
    });
    if (!visualMatch) {
      throw new ProviderRequestError('端点可以返回文本，但未通过实际图像识别测试。请确认模型支持图片输入。', 422, 'VISION_PROBE_FAILED', false);
    }
    const latencyMs = Math.max(1, Date.now() - context.startedAt);
    const endpoint = new URL(credential.endpoint);
    safeLog({ requestId: context.id, event: 'finish', task: 'vision_probe', durationMs: latencyMs, provider: credential.provider });
    return json({
      ok: true,
      provider: credential.provider,
      model: credential.model,
      endpoint: `${endpoint.origin}${endpoint.pathname}`,
      latencyMs,
      checkedAt: new Date().toISOString(),
      capabilities: {
        transport: true,
        vision: true,
        structuredOutput: true,
        structuredMode: result.meta.structuredMode,
      },
      note: `已通过鉴权、实际图片识别、结构化 JSON 与完成状态检查${result.meta.structuredMode === 'json-object' ? '（兼容端点使用 JSON 模式并经本地 Schema 校验）' : ''}。`,
    }, context.id);
  } catch (error) {
    safeLog({ requestId: context.id, event: 'error', task: 'vision_probe', errorCode: error instanceof ProviderRequestError ? error.code : error instanceof RequestAbortedError ? error.kind : 'VALIDATION_ERROR' });
    if (error instanceof RequestBodyTooLargeError) return problemResponse({ code: 'REQUEST_TOO_LARGE', message: '验证请求过大。', requestId: context.id }, 413);
    if (error instanceof RequestAbortedError) return problemResponse({ code: error.kind === 'deadline' ? 'TOTAL_DEADLINE_EXCEEDED' : 'REQUEST_CANCELLED', message: error.message, requestId: context.id, retryable: error.kind === 'deadline' }, error.kind === 'deadline' ? 504 : 499);
    if (error instanceof ProviderRequestError) return problemResponse({ code: error.code, message: error.message, requestId: context.id, phase: 'vision_probe', retryable: error.retryable }, error.status);
    if (error instanceof ImageInputError) return problemResponse({ code: error.code, message: error.message, requestId: context.id, retryable: error.retryable }, error.status);
    if (error instanceof SyntaxError || error instanceof TypeError) return problemResponse({ code: 'JSON_INVALID', message: '验证请求的 JSON 或 UTF-8 编码无效。', requestId: context.id }, 400);
    return problemResponse({ code: 'VALIDATION_FAILED', message: error instanceof Error ? error.message : '连通性验证失败。', requestId: context.id }, 400);
  } finally {
    release();
    context.dispose();
  }
}
