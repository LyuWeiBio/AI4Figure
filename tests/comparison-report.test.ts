import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/analyze/route';
import { consumeAnalysisStream } from '@/lib/client/api';
import { reportToMarkdown } from '@/lib/client/report-markdown';
import { comparisonReportSchema, workspaceRecordSchema } from '@/lib/runtime-schemas';
import { comparisonDimensions, comparisonModelOutputSchema } from '@/lib/server/report-schemas';
import type { ComparisonReport, FigureReport } from '@/lib/types';
import { rawFigureReport, secondTinyPngBase64, tinyPngBase64 } from './fixtures';

const dimensions = comparisonDimensions.map((name, i) => ({
  name, score: 80 + i, reference: '参考图并排', candidate: '草稿并排', fix: '检查间距', priority: '中' as const,
}));
const raw = { summary: '两图比较', dimensions, blocking_issues: [], next_iteration: [], limitations: [] };
const report: FigureReport = {
  ...rawFigureReport, meta: { provider: 'gemini', model: 'author-model', generated_at: '2026-12-01T00:00:00.000Z' },
};
const workspace = {
  version: 1, report, activeTab: 'compare', checkedItems: [], credentialId: 'author',
  updatedAt: report.meta.generated_at, referenceImage: 'data:image/png;base64,' + tinyPngBase64,
};
afterEach(() => vi.unstubAllGlobals());

it.each([false, true])('binds assessment to its images and scoring model (partial coverage %s)', async (partial) => {
  const output = { ...raw, dimensions: dimensions.map((d, i) => partial && !i ? { ...d, score: null } : d) };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ status: 'completed', output_text: JSON.stringify(output) })));
  const response = await POST(new Request('http://localhost/api/analyze', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      task: 'compare', image: workspace.referenceImage, candidateImage: 'data:image/png;base64,' + secondTinyPngBase64,
      credentials: [{ id: 'judge', label: 'judge', provider: 'openai', model: 'judge-model', endpoint: 'https://api.openai.com/v1', apiKey: 'test-only-fixture' }],
    }),
  }));
  let received: ComparisonReport | undefined;
  await consumeAnalysisStream(response, (event) => {
    if (event.type === 'complete') received = event.comparison;
  }, new AbortController().signal);
  const comparison = comparisonReportSchema.parse(received);
  expect(comparison.overall_score).toBe(partial ? null : 84);
  expect(comparisonReportSchema.safeParse({ ...comparison, overall_score: 100 }).success).toBe(false);
  expect(comparison.meta).toMatchObject({
    provider: 'openai', model: 'judge-model',
    reference_sha256: createHash('sha256').update(tinyPngBase64).digest('hex'),
    candidate_sha256: createHash('sha256').update(secondTinyPngBase64).digest('hex'),
  });
  const saved = workspaceRecordSchema.parse({ ...workspace, comparison: {
    comparison, candidateImage: 'data:image/png;base64,' + secondTinyPngBase64, candidateName: 'draft.png',
  } });
  const markdown = reportToMarkdown(report, saved);
  expect(markdown).toContain('openai / judge-model');
  expect(markdown).toContain(comparison.meta.reference_sha256);
  expect(markdown).toContain(comparison.meta.candidate_sha256);
  expect(markdown).toContain(comparison.meta.generated_at);
  expect(markdown).toContain(partial ? '8 / 9' : '9 / 9');
  expect(markdown).toContain(partial ? '覆盖不足，未计算总分' : '84 / 100');
});

it('rejects omitted and duplicate dimensions and preserves old stored scores', () => {
  const short = { ...raw, dimensions: [dimensions[0]] };
  expect(comparisonModelOutputSchema.safeParse(short).success).toBe(false);
  expect(comparisonModelOutputSchema.safeParse({ ...raw, dimensions: Array(9).fill(dimensions[0]) }).success).toBe(false);
  const legacy = { ...short, overall_score: 100 };
  expect(comparisonReportSchema.safeParse(legacy).success).toBe(false);
  const saved = workspaceRecordSchema.parse({ ...workspace, comparison: {
    candidateName: 'legacy', candidateImage: workspace.referenceImage, comparison: legacy,
  } });
  expect(reportToMarkdown(report, saved)).toContain('历史评分未记录对照模型');
});
