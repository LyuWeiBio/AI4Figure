import { z } from 'zod';

const confidence = z.enum(['高', '中', '低']);
const evidenceSource = z.enum(['截图可见', 'Legend 明示', '模型推断', '待确认']);
const text = z.string().trim().min(1).max(12_000);
const textArray = z.array(text).max(40);

export const figureModelOutputSchema = z.object({
  overview: z.object({
    title: text,
    figure_type: text,
    panels_detected: z.number().int().min(1).max(99),
    overall_confidence: confidence,
    input_quality: text,
    summary: text,
    core_message: text,
  }).strict(),
  evidence_chain: z.object({
    question: text,
    comparison: text,
    observations: textArray.min(1),
    supported_conclusions: textArray,
    unsupported_conclusions: textArray,
    confounders: textArray,
  }).strict(),
  panels: z.array(z.object({
    id: text,
    chart_type: text,
    purpose: text,
    visible_elements: textArray,
    encodings: textArray,
    finding: text,
    interpretation: text,
    input_data: textArray,
    methods: textArray,
    source_tags: z.array(evidenceSource).max(4),
    confidence,
  }).strict()).min(1).max(12),
  visual_grammar: z.object({
    layout: text,
    typography: text,
    palette: textArray,
    axes: text,
    legends: text,
    annotations: text,
  }).strict(),
  data_requirements: z.object({
    modality: text,
    files: textArray,
    metadata_fields: textArray,
    preprocessing: textArray,
    qc: textArray,
    statistical_unit: text,
  }).strict(),
  reproduction: z.object({
    toolchain: textArray,
    workflow_steps: z.array(z.object({ title: text, detail: text, output: text }).strict()).min(1).max(30),
    parameters: z.array(z.object({
      name: text,
      recommended: text,
      range: text,
      impact: text,
      source: evidenceSource,
      confidence,
    }).strict()).max(40),
    python_code: z.string().trim().min(1).max(60_000),
    r_code: z.string().trim().min(1).max(60_000),
    export_spec: text,
    recommended_prompt: z.object({
      title: text,
      target: text,
      prompt: z.string().trim().min(120).max(32_000),
      required_inputs: textArray,
      expected_outputs: textArray,
      usage_notes: textArray,
    }).strict(),
  }).strict(),
  validation: z.object({
    numeric_checks: textArray,
    visual_checks: textArray,
    sensitivity_tests: textArray,
    common_failures: textArray,
  }).strict(),
  uncertainties: z.array(z.object({
    item: text,
    reason: text,
    resolution: text,
    importance: confidence,
  }).strict()).max(30),
  follow_up_questions: textArray,
  minimum_checklist: textArray,
}).strict();

export const comparisonModelOutputSchema = z.object({
  overall_score: z.number().int().min(0).max(100),
  summary: text,
  dimensions: z.array(z.object({
    name: text,
    score: z.number().int().min(0).max(100),
    reference: text,
    candidate: text,
    fix: text,
    priority: confidence,
  }).strict()).min(1).max(12),
  blocking_issues: textArray,
  next_iteration: textArray,
  limitations: textArray,
}).strict();

const visionProbeAnswerSchema = z.object({
  top_left: z.enum(['red', 'green', 'blue', 'yellow']),
  bottom_right: z.enum(['red', 'green', 'blue', 'yellow']),
  center_shape: z.enum(['triangle', 'circle', 'square']),
}).strict();

export const visionProbeSchema = z.object({
  images: z.array(visionProbeAnswerSchema).length(2),
}).strict();

function providerSchema(schema: z.ZodType) {
  const jsonSchema = z.toJSONSchema(schema, { target: 'draft-7' }) as Record<string, unknown>;
  delete jsonSchema.$schema;
  return jsonSchema;
}

export const FIGURE_REPORT_JSON_SCHEMA = providerSchema(figureModelOutputSchema);
export const COMPARISON_JSON_SCHEMA = providerSchema(comparisonModelOutputSchema);
export const VISION_PROBE_JSON_SCHEMA = providerSchema(visionProbeSchema);

export type FigureModelOutput = z.infer<typeof figureModelOutputSchema>;
export type ComparisonModelOutput = z.infer<typeof comparisonModelOutputSchema>;
export type VisionProbeOutput = z.infer<typeof visionProbeSchema>;

export class ModelOutputValidationError extends Error {
  readonly code = 'MODEL_OUTPUT_INVALID';
  constructor(readonly issues: string[]) {
    super(`模型输出未通过结构校验：${issues.slice(0, 4).join('；')}`);
  }
}

export function parseModelOutput<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new ModelOutputValidationError(
    result.error.issues.map((issue) =>
      `${issue.path.join('.') || 'root'} ${issue.code === 'unrecognized_keys' ? '含有未声明的字段' : issue.message}`),
  );
}
