import { describe, expect, it } from 'vitest';
import { markdownTableCell, reportToMarkdown } from '@/lib/client/report-markdown';
import type { FigureReport } from '@/lib/types';
import { rawFigureReport } from './fixtures';

// Replace every string leaf with a value derived from its path, so no value
// can be a substring of a heading or label the serializer always prints.
function sentinelize<T>(value: T, path = 'v'): T {
  if (typeof value === 'string') return `${path}-sentinel` as T;
  if (Array.isArray(value)) return value.map((entry, index) => sentinelize(entry, `${path}.${index}`)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, sentinelize(entry, `${path}.${key}`)])) as T;
  }
  return value;
}

const base = sentinelize(rawFigureReport);
const report: FigureReport = {
  ...base,
  overview: { ...base.overview, panels_detected: 7, overall_confidence: '中' },
  panels: base.panels.map((panel) => ({ ...panel, source_tags: ['截图可见'], confidence: '中' })),
  reproduction: {
    ...base.reproduction,
    parameters: base.reproduction.parameters.map((parameter) => ({ ...parameter, source: '模型推断', confidence: '中' })),
  },
  uncertainties: base.uncertainties.map((item) => ({ ...item, importance: '高' })),
  meta: { provider: 'openai', model: 'meta-model-sentinel', generated_at: '2026-10-13T00:00:00.000Z' },
  review: {
    mode: 'multi-model',
    models: [{ provider: 'anthropic', model: 'review-model-sentinel', confidence: '中', core_message: 'review-core-sentinel' }],
    synthesis_note: '请求 2 个模型，成功 1 个，失败 1 个。当前报告来自唯一成功模型。',
    warnings: ['review-warning-sentinel'],
    requested: 2,
    succeeded: 1,
    failed: 1,
  },
};

function leaves(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(leaves);
  if (value && typeof value === 'object') return Object.entries(value).filter(([key]) => key !== 'mode').flatMap(([, entry]) => leaves(entry));
  return [];
}

describe('Markdown export', () => {
  it('contains every text field the report tabs show', () => {
    const markdown = reportToMarkdown(report);
    const missing = leaves(report).filter((leaf) => !markdown.includes(leaf) && !markdown.includes(markdownTableCell(leaf)));
    expect(missing).toEqual([]);
  });

  it('puts each list under its own heading', () => {
    const markdown = reportToMarkdown(report);
    const first = (list: string[]) => list[0];
    expect(markdown).toContain(`### 观察\n- ${first(report.evidence_chain.observations)}`);
    expect(markdown).toContain(`### 支持的结论\n- ${first(report.evidence_chain.supported_conclusions)}`);
    expect(markdown).toContain(`### 不支持直接推出的结论\n- ${first(report.evidence_chain.unsupported_conclusions)}`);
    expect(markdown).toContain(`### 潜在混杂\n- ${first(report.evidence_chain.confounders)}`);
    expect(markdown).toContain(`### 数值核查\n- ${first(report.validation.numeric_checks)}`);
    expect(markdown).toContain(`### 视觉核查\n- ${first(report.validation.visual_checks)}`);
    expect(markdown).toContain(`### 敏感性分析\n- ${first(report.validation.sensitivity_tests)}`);
    expect(markdown).toContain(`### 常见失败点\n- ${first(report.validation.common_failures)}`);
    expect(markdown).toContain(`### 预处理路径\n1. ${first(report.data_requirements.preprocessing)}`);
    expect(markdown).toContain(`### 复核提示\n- review-warning-sentinel`);
    expect(markdown).toContain('- 面板：7');
  });

  it('states the model counts once even though the server note already carries them', () => {
    const markdown = reportToMarkdown(report);
    expect(markdown.split('请求 2 个模型，成功 1 个，失败 1 个。').length - 1).toBe(1);
    const handBuilt = reportToMarkdown({ ...report, review: { ...report.review!, synthesis_note: '综合说明' } });
    expect(handBuilt.split('请求 2 个模型，成功 1 个，失败 1 个。').length - 1).toBe(1);
  });

  it('keeps multi-line model text inside bullet, numbered and step items', () => {
    const multiLine: FigureReport = {
      ...report,
      review: undefined,
      validation: { ...report.validation, numeric_checks: ['第一行\n第二行'] },
      follow_up_questions: ['样本量是多少？\n\n若为技术重复，请说明。', '统计检验？'],
      reproduction: {
        ...report.reproduction,
        workflow_steps: [{ title: '读取', detail: '读取计数矩阵。\n\n注意：保留原始 barcode。', output: '数据框' }],
      },
    };
    const markdown = reportToMarkdown(multiLine);
    expect(markdown).toContain('- 第一行\n  第二行');
    expect(markdown).toContain('1. 样本量是多少？\n   \n   若为技术重复，请说明。\n2. 统计检验？');
    expect(markdown).toContain('1. **读取** — 读取计数矩阵。\n   \n   注意：保留原始 barcode。\n   - 输出：数据框');
    expect(markdown).not.toContain('多模型复核');
    expect(markdown).not.toContain('undefined');
  });

  it('marks generated code as unreviewed and records input notices and provenance', () => {
    const traced = reportToMarkdown({
      ...report,
      meta: {
        ...report.meta,
        notices: ['legend-notice-sentinel'],
        stage: 'independent',
        prompt_version: 'sha256:0123456789abcdef',
        reasoning_effort: 'high',
        context_tokens: 128_000,
        max_output_tokens: 32_000,
        structured_mode: 'native-schema',
        image_sha256: 'a'.repeat(64),
        legend_sha256: 'b'.repeat(64),
        legend_characters: 20,
        legend_characters_sent: 10,
      },
    });
    expect(traced).toMatch(/未经审查[\s\S]*## Python 框架/);
    expect(traced).toContain('## 输入提示\n\n- legend-notice-sentinel');
    expect(traced).toContain('sha256:0123456789abcdef');
    expect(traced).toContain('a'.repeat(64));
    expect(traced).toContain('发送 10 / 20 字');
    expect(traced).toContain('输出上限：32000 tokens');
    // Reports saved before provenance existed render without placeholders.
    const legacy = reportToMarkdown(report);
    expect(legacy).not.toContain('提示词版本');
    expect(legacy).not.toContain('输入提示');
    expect(legacy).toContain('未经审查');
  });
});
