import { z } from 'zod';
import { comparisonModelOutputSchema, comparisonOverallScore, panelCoverageProblem, storedFigureFields, legacyComparisonSchema } from './server/report-schemas';

const provider = z.enum(['openai', 'anthropic', 'gemini', 'kimi', 'compatible']);
const confidence = z.enum(['高', '中', '低']);
const phase = z.enum(['queued', 'preparing', 'analyzing', 'synthesizing', 'finalizing']);
const requestId = z.string().min(8).max(80);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const dataImage = z.string().max(6_500_000).refine((value) => /^data:image\/(?:png|jpeg|webp);base64,/.test(value), '图片存储格式无效');

export const connectionResultSchema = z.object({
  ok: z.literal(true),
  provider,
  model: z.string().trim().min(1).max(160),
  endpoint: z.url().max(2_048),
  latencyMs: z.number().int().positive().max(300_000),
  checkedAt: z.string().datetime(),
  note: z.string().trim().min(1).max(4_000),
  capabilities: z.object({
    transport: z.literal(true),
    vision: z.literal(true),
    structuredOutput: z.literal(true),
    structuredMode: z.enum(['native-schema', 'json-object']),
  }).strict(),
}).strict();

const reportFields = storedFigureFields.extend({
  meta: z.object({
    provider,
    model: z.string().trim().min(1).max(160),
    generated_at: z.string().min(1).max(80),
    notices: z.array(z.string().trim().min(1).max(4_000)).max(12).optional(),
    stage: z.enum(['independent', 'synthesis']).optional(),
    prompt_version: z.string().regex(/^sha256:[0-9a-f]{16}$/).optional(),
    reasoning_effort: z.enum(['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
    context_tokens: z.number().int().positive().max(10_000_000).optional(),
    max_output_tokens: z.number().int().positive().max(10_000_000).optional(),
    structured_mode: z.enum(['native-schema', 'json-object']).optional(),
    image_sha256: sha256.optional(),
    legend_sha256: sha256.optional(),
    legend_characters: z.number().int().nonnegative().max(10_000_000).optional(),
    legend_characters_sent: z.number().int().nonnegative().max(10_000_000).optional(),
  }).strict(),
  review: z.object({
    mode: z.literal('multi-model'),
    models: z.array(z.object({
      provider,
      model: z.string().trim().min(1).max(160),
      confidence,
      core_message: z.string().trim().min(1).max(12_000),
    }).strict()).max(3),
    synthesis_note: z.string().trim().min(1).max(4_000),
    script_candidates: z.array(z.object({
      language: z.enum(['python', 'r']),
      provider,
      model: z.string().trim().min(1).max(160),
      code: z.string().trim().min(1).max(60_000),
    }).strict()).max(2).optional(),
    warnings: z.array(z.string().trim().min(1).max(4_000)).max(12).optional(),
    requested: z.number().int().min(1).max(3).optional(),
    succeeded: z.number().int().min(1).max(3).optional(),
    failed: z.number().int().min(0).max(3).optional(),
  }).strict().optional(),
}).strict();

export const figureReportSchema = reportFields.superRefine((report, ctx) => {
  const issue = panelCoverageProblem(report);
  if (issue) ctx.addIssue({ code: 'custom', path: ['panels'], message: issue });
});

const storedFigureReportSchema = reportFields.transform((report) => {
  const issue = panelCoverageProblem(report);
  if (!issue) return report;
  const notice = `面板覆盖待核对：${issue}`;
  const notices = report.meta.notices ?? [];
  return notices.includes(notice) ? report : {
    ...report, meta: { ...report.meta, notices: [...notices.slice(0, 11), notice] },
  };
});

export const comparisonReportSchema = comparisonModelOutputSchema.extend({
  overall_score: z.number().int().min(0).max(100).nullable(),
  meta: z.object({
    provider,
    model: z.string().trim().min(1).max(160),
    generated_at: z.string().datetime(),
    prompt_version: z.string().regex(/^sha256:[0-9a-f]{16}$/),
    reference_sha256: sha256,
    candidate_sha256: sha256,
  }).strict(),
}).strict().refine((comparison) => comparison.overall_score === comparisonOverallScore(comparison.dimensions), {
  path: ['overall_score'], message: '总分须与分项评分和覆盖范围一致。',
});

export const analysisStreamEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('progress'),
    requestId,
    phase,
    message: z.string().trim().min(1).max(4_000),
    completed: z.number().int().nonnegative().optional(),
    total: z.number().int().positive().optional(),
  }).strict(),
  z.object({
    type: z.literal('complete'),
    requestId,
    report: figureReportSchema.optional(),
    comparison: comparisonReportSchema.optional(),
    warnings: z.array(z.string().trim().min(1).max(4_000)).max(12).optional(),
    credentialId: z.string().min(1).max(120).optional(),
  }).strict().superRefine((value, context) => {
    if (Boolean(value.report) === Boolean(value.comparison)) {
      context.addIssue({ code: 'custom', message: '完成事件必须且只能包含一种结果。' });
    }
  }),
  z.object({
    type: z.literal('error'),
    requestId,
    code: z.string().min(1).max(120),
    message: z.string().min(1).max(4_000),
    phase: z.string().max(120).optional(),
    retryable: z.boolean().optional(),
  }).strict(),
]);

export const workspaceRecordSchema = z.object({
  version: z.literal(1),
  report: storedFigureReportSchema,
  referenceImage: dataImage,
  credentialId: z.string().min(1).max(120),
  activeTab: z.enum(['overview', 'panels', 'methods', 'reproduce', 'prompt', 'validate', 'compare']),
  checkedItems: z.array(z.string().trim().min(1).max(2_000)).max(80),
  comparison: z.object({
    candidateImage: z.union([z.literal(''), dataImage]),
    candidateName: z.string().max(512),
    comparison: z.union([comparisonReportSchema, legacyComparisonSchema]).nullable(),
  }).strict(),
  updatedAt: z.string().min(1).max(80),
}).strict();
