import type { ComparisonReport, FigureReport, ProviderId } from '../types';
import { comparisonOverallScore, type ComparisonModelOutput, type FigureModelOutput } from './report-schemas';

// Generated keys contain a long unbroken run mixing upper case, lower case and
// digits. Identifiers a model writes are short words joined by '_' or '-'
// (sk-n-sh_counts, sk-mel-28_BRAF_V600E, gsk_j4_KDM6B_H3K27me3) and must
// survive in code and lists.
function looksLikeGeneratedKey(tail: string) {
  return tail.length >= 20 && tail.split(/[-_]/).some((segment) => (
    segment.length >= 12 && /[a-z]/.test(segment) && /[A-Z]/.test(segment) && /[0-9]/.test(segment)
  ));
}

export function redactSensitiveText(value: string, secrets: string[] = []): string {
  // The request's own key is removed exactly below; these patterns are only a
  // net for other well-formed keys.
  let redacted = value.replace(/\b(?:sk-|AIza|gsk_|xai-)([A-Za-z0-9_-]{12,})\b/g, (match, tail: string) => (
    looksLikeGeneratedKey(tail) ? '[API_KEY_REMOVED]' : match
  ));
  for (const secret of secrets) {
    if (secret.length >= 8) redacted = redacted.split(secret).join('[API_KEY_REMOVED]');
  }
  return redacted;
}

function clean(value: string, secrets: string[], max = 12_000) {
  const normalized = redactSensitiveText(value.trim(), secrets);
  return normalized.slice(0, max);
}

function cleanList(values: string[], secrets: string[], maxItems = 40, maxLength = 2_000) {
  // Repeated entries add nothing and would collide as React keys and checklist IDs.
  return [...new Set(values.slice(0, maxItems).map((value) => clean(value, secrets, maxLength)).filter(Boolean))];
}

function boundPrompt(value: string) {
  const suffix = '\n\n[内容因长度限制已截断。请确认缺失信息，不得编造数据或统计结果。]';
  return value.length <= 32_000 ? value : `${value.slice(0, 32_000 - suffix.length)}${suffix}`;
}

export function normalizeReport(raw: FigureModelOutput, provider: ProviderId, model: string, apiKey: string): FigureReport {
  const secrets = [apiKey];
  const panels = raw.panels.slice(0, 12).map((panel, index) => ({
    id: clean(panel.id, secrets, 24) || String.fromCharCode(65 + index),
    source_panel_ids: panel.source_panel_ids.map((id) => clean(id, secrets, 24)),
    chart_type: clean(panel.chart_type, secrets, 240) || '待确认',
    purpose: clean(panel.purpose, secrets),
    visible_elements: cleanList(panel.visible_elements, secrets),
    encodings: cleanList(panel.encodings, secrets),
    finding: clean(panel.finding, secrets),
    interpretation: clean(panel.interpretation, secrets),
    input_data: cleanList(panel.input_data, secrets),
    methods: cleanList(panel.methods, secrets),
    source_tags: [...new Set(panel.source_tags)].slice(0, 4),
    confidence: panel.confidence,
  }));
  const generatedPrompt = clean(raw.reproduction.recommended_prompt.prompt, secrets, 32_000);
  const fallbackPrompt = [
    '你是一名生物信息学、统计建模与期刊级科研可视化专家。',
    `请基于我提供的参考 Figure、完整 Figure legend 和真实数据，复现《${clean(raw.overview.title, secrets, 180) || '当前 Figure'}》。`,
    '先列出字段映射、缺失输入和待确认参数；不得根据截图伪造原始数值。',
    `核心科学信息：${clean(raw.overview.core_message, secrets)}`,
    `统计单位：${clean(raw.data_requirements.statistical_unit, secrets)}`,
    `视觉布局：${clean(raw.visual_grammar.layout, secrets)}`,
    '逐面板提供数据转换、统计方法、绘图代码、拼版与导出设置，并给出数值和视觉验收清单。',
    '信息不足时使用 <待填写：具体内容> 占位并先向我提问。',
  ].join('\n\n');

  return {
    meta: { provider, model: clean(model, secrets, 160), generated_at: new Date().toISOString() },
    overview: {
      title: clean(raw.overview.title, secrets, 240) || '未命名 Figure',
      figure_type: clean(raw.overview.figure_type, secrets, 240),
      panels_detected: Math.max(0, Math.min(99, raw.overview.panels_detected)),
      overall_confidence: raw.overview.overall_confidence,
      input_quality: clean(raw.overview.input_quality, secrets),
      summary: clean(raw.overview.summary, secrets),
      core_message: clean(raw.overview.core_message, secrets),
    },
    evidence_chain: {
      question: clean(raw.evidence_chain.question, secrets),
      comparison: clean(raw.evidence_chain.comparison, secrets),
      observations: cleanList(raw.evidence_chain.observations, secrets),
      supported_conclusions: cleanList(raw.evidence_chain.supported_conclusions, secrets),
      unsupported_conclusions: cleanList(raw.evidence_chain.unsupported_conclusions, secrets),
      confounders: cleanList(raw.evidence_chain.confounders, secrets),
    },
    panels,
    visual_grammar: {
      layout: clean(raw.visual_grammar.layout, secrets),
      typography: clean(raw.visual_grammar.typography, secrets),
      palette: cleanList(raw.visual_grammar.palette, secrets),
      axes: clean(raw.visual_grammar.axes, secrets),
      legends: clean(raw.visual_grammar.legends, secrets),
      annotations: clean(raw.visual_grammar.annotations, secrets),
    },
    data_requirements: {
      modality: clean(raw.data_requirements.modality, secrets),
      files: cleanList(raw.data_requirements.files, secrets),
      metadata_fields: cleanList(raw.data_requirements.metadata_fields, secrets),
      preprocessing: cleanList(raw.data_requirements.preprocessing, secrets),
      qc: cleanList(raw.data_requirements.qc, secrets),
      statistical_unit: clean(raw.data_requirements.statistical_unit, secrets),
    },
    reproduction: {
      toolchain: cleanList(raw.reproduction.toolchain, secrets),
      workflow_steps: raw.reproduction.workflow_steps.slice(0, 30).map((step) => ({
        title: clean(step.title, secrets, 400),
        detail: clean(step.detail, secrets),
        output: clean(step.output, secrets),
      })),
      parameters: raw.reproduction.parameters.slice(0, 40).map((parameter) => ({
        name: clean(parameter.name, secrets, 400),
        recommended: clean(parameter.recommended, secrets),
        range: clean(parameter.range, secrets),
        impact: clean(parameter.impact, secrets),
        source: parameter.source,
        confidence: parameter.confidence,
      })),
      python_code: clean(raw.reproduction.python_code, secrets, 60_000) || '# 待根据原始数据字段补充',
      r_code: clean(raw.reproduction.r_code, secrets, 60_000) || '# 待根据原始数据字段补充',
      export_spec: clean(raw.reproduction.export_spec, secrets),
      recommended_prompt: {
        title: clean(raw.reproduction.recommended_prompt.title, secrets, 180) || `复现 ${clean(raw.overview.title, secrets, 120)}`,
        target: clean(raw.reproduction.recommended_prompt.target, secrets, 240),
        prompt: boundPrompt(generatedPrompt.length >= 120 ? generatedPrompt : fallbackPrompt),
        required_inputs: cleanList(raw.reproduction.recommended_prompt.required_inputs, secrets, 16, 800),
        expected_outputs: cleanList(raw.reproduction.recommended_prompt.expected_outputs, secrets, 16, 800),
        usage_notes: cleanList(raw.reproduction.recommended_prompt.usage_notes, secrets, 16, 800),
      },
    },
    validation: {
      numeric_checks: cleanList(raw.validation.numeric_checks, secrets),
      visual_checks: cleanList(raw.validation.visual_checks, secrets),
      sensitivity_tests: cleanList(raw.validation.sensitivity_tests, secrets),
      common_failures: cleanList(raw.validation.common_failures, secrets),
    },
    uncertainties: raw.uncertainties.slice(0, 30).map((entry) => ({
      item: clean(entry.item, secrets),
      reason: clean(entry.reason, secrets),
      resolution: clean(entry.resolution, secrets),
      importance: entry.importance,
    })),
    follow_up_questions: cleanList(raw.follow_up_questions, secrets),
    minimum_checklist: cleanList(raw.minimum_checklist, secrets),
  };
}

export function normalizeComparison(raw: ComparisonModelOutput, apiKey: string, meta: NonNullable<ComparisonReport['meta']>): ComparisonReport {
  const secrets = [apiKey];
  return {
    meta: { ...meta, model: clean(meta.model, secrets, 160) },
    overall_score: comparisonOverallScore(raw.dimensions),
    summary: clean(raw.summary, secrets),
    dimensions: raw.dimensions.slice(0, 12).map((dimension) => ({
      name: clean(dimension.name, secrets, 400),
      score: dimension.score,
      reference: clean(dimension.reference, secrets),
      candidate: clean(dimension.candidate, secrets),
      fix: clean(dimension.fix, secrets),
      priority: dimension.priority,
    })),
    blocking_issues: cleanList(raw.blocking_issues, secrets),
    next_iteration: cleanList(raw.next_iteration, secrets),
    limitations: cleanList(raw.limitations, secrets),
  };
}
