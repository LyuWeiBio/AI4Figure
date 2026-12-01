import { z } from 'zod';

const confidence = z.enum(['高', '中', '低']);
const evidenceSource = z.enum(['截图可见', 'Legend 明示', '模型推断', '待确认']);
const text = z.string().trim().min(1).max(12_000);
const textArray = z.array(text).max(40);

const panel = z.object({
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
}).strict();

const panelId = z.string().trim().min(1).max(24);
const mappedPanel = panel.extend({ id: panelId, source_panel_ids: z.array(panelId).min(1).max(99) });

const figureFields = z.object({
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
  panels: z.array(panel).min(1).max(12),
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

export const comparisonDimensions = [
  '布局几何', '面板比例', '数据编码', '颜色', '坐标轴', '字体', '图例', '统计标注', '信息密度与导出质量',
] as const;
export function comparisonOverallScore(dimensions: ReadonlyArray<{ score: number | null }>) {
  if (!dimensions.length) return null;
  let total = 0;
  for (const { score } of dimensions) {
    if (score === null) return null;
    total += score;
  }
  return Math.round(total / dimensions.length);
}

const dimensionScore = z.number().int().min(0).max(100);
const comparisonDimension = z.object({
  name: text,
  score: dimensionScore,
  reference: text,
  candidate: text,
  fix: text,
  priority: confidence,
}).strict();

export const legacyComparisonSchema = z.object({
  overall_score: dimensionScore,
  summary: text,
  dimensions: z.array(comparisonDimension).min(1).max(12),
  blocking_issues: textArray,
  next_iteration: textArray,
  limitations: textArray,
}).strict();

type PanelCoverage = {
  overview: { panels_detected: number };
  panels: Array<{ id: string; source_panel_ids?: string[] }>;
};

export function panelCoverageProblem({ overview, panels }: PanelCoverage) {
  const key = (id: string) => id.normalize('NFKC').trim().replace(/^panel\s+/i, '').replace(/:$/, '').trim().toLowerCase();
  const ids = panels.map((p) => key(p.id));
  if (ids.includes('') || new Set(ids).size !== ids.length) return '面板编号缺失或重复。';
  const detected = overview.panels_detected;
  const sourceIds = panels.flatMap((p) => (p.source_panel_ids ?? [p.id]).map(key));
  if (sourceIds.includes('') || new Set(sourceIds).size !== sourceIds.length || sourceIds.length !== detected) {
    return '面板明细未唯一覆盖声明的全部原图面板。';
  }
  if (detected <= 12 && panels.length !== detected) return '12 个以内的原图面板须逐项列出。';
  if (panels.some((p, index) => p.source_panel_ids?.length === 1 && key(p.source_panel_ids[0]) !== ids[index])) {
    return '独立面板的编号须与原图编号一致。';
  }
  return null;
}

// Existing workspaces predate explicit membership of combined panels.
export const storedFigureFields = figureFields.extend({
  panels: z.array(panel.extend({ source_panel_ids: mappedPanel.shape.source_panel_ids.optional() })).min(1).max(12),
});

export const figureModelOutputSchema = figureFields.extend({
  panels: z.array(mappedPanel).min(1).max(12),
}).superRefine((value, ctx) => {
  if (!value.panels.length || value.panels.length > 12) return;
  const issue = panelCoverageProblem(value);
  if (issue) ctx.addIssue({ code: 'custom', path: ['panels'], message: issue });
});

export const evidenceReviewSchema = z.object({
  panels_detected: figureFields.shape.overview.shape.panels_detected,
  core_message: z.string().trim().min(1).max(2000),
  overall_confidence: confidence,
  panels: z.array(z.object({
    id: panelId,
    source_panel_ids: mappedPanel.shape.source_panel_ids,
    chart_type: z.string().trim().min(1).max(240),
    finding: z.string().trim().min(1).max(1500),
    confidence,
  }).strict()).min(1).max(12),
  uncertainties: z.array(z.string().trim().min(1).max(500)).max(12),
}).strict().superRefine((value, ctx) => {
  const issue = panelCoverageProblem({ overview: value, panels: value.panels });
  if (issue) ctx.addIssue({ code: 'custom', path: ['panels'], message: issue });
});

export const comparisonModelOutputSchema = legacyComparisonSchema.omit({ overall_score: true }).extend({
  dimensions: z.array(comparisonDimension.extend({
    name: z.enum(comparisonDimensions),
    score: dimensionScore.nullable(),
  })).length(comparisonDimensions.length).refine(
    (rows) => new Set(rows.map((row) => row.name)).size === comparisonDimensions.length,
    '每项对照维度必须恰好出现一次',
  ),
});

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

export type EvidenceReview = z.infer<typeof evidenceReviewSchema>;
export const EVIDENCE_REVIEW_JSON_SCHEMA = providerSchema(evidenceReviewSchema);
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
