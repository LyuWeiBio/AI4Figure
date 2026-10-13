import { describe, expect, it } from 'vitest';
import { markdownTableCell, reportToMarkdown } from '@/lib/client/report-markdown';
import type { FigureReport } from '@/lib/types';
import { rawFigureReport } from './fixtures';

const report: FigureReport = {
  ...rawFigureReport,
  meta: { provider: 'openai', model: 'gpt-test-model', generated_at: '2026-10-13T00:00:00.000Z' },
  review: {
    mode: 'multi-model',
    models: [{ provider: 'anthropic', model: 'reviewer-model', confidence: '中', core_message: '复核模型的核心信息' }],
    synthesis_note: '综合说明：两个模型对面板 B 的解读不一致',
    warnings: ['primary-model 未完成：已达到提供商的速率或额度限制'],
    requested: 2,
    succeeded: 1,
    failed: 1,
  },
};

function leaves(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value === 'number') return [String(value)];
  if (Array.isArray(value)) return value.flatMap(leaves);
  if (value && typeof value === 'object') return Object.entries(value).filter(([key]) => key !== 'mode').flatMap(([, entry]) => leaves(entry));
  return [];
}

describe('Markdown export', () => {
  it('contains every field the report tabs show, including review warnings and caveats', () => {
    const markdown = reportToMarkdown(report);
    const missing = leaves(report).filter((leaf) => !markdown.includes(leaf) && !markdown.includes(markdownTableCell(leaf)));
    expect(missing).toEqual([]);
    expect(markdown).toContain('请求 2 个模型，成功 1 个，失败 1 个。');
  });

  it('keeps multi-line model text inside its list item and omits review for a single model', () => {
    const multiLine: FigureReport = {
      ...report,
      review: undefined,
      validation: { ...report.validation, numeric_checks: ['第一行\n第二行'] },
    };
    const markdown = reportToMarkdown(multiLine);
    expect(markdown).toContain('- 第一行\n  第二行');
    expect(markdown).not.toContain('多模型复核');
    expect(markdown).not.toContain('undefined');
  });
});
