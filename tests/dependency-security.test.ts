import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { analysisStreamEventSchema } from '@/lib/runtime-schemas';
import {
  COMPARISON_JSON_SCHEMA,
  comparisonDimensions,
  FIGURE_REPORT_JSON_SCHEMA,
  VISION_PROBE_JSON_SCHEMA,
  figureModelOutputSchema,
  parseModelOutput,
  visionProbeSchema,
} from '@/lib/server/report-schemas';
import { rawFigureReport } from './fixtures';

describe('security dependency updates preserve validation contracts', () => {
  // Captured from PR #2 baseline b70dcf3 with Zod 4.5.2, before upgrading.
  // JSON.stringify order is deliberate: the wire schema also feeds promptVersion.
  // Review a real schema change before updating these baseline digests.
  it.each([
    ['figure', FIGURE_REPORT_JSON_SCHEMA, '9eefbfe89907da757c53ba796bab9f31fcb5641b7aaa117e12cdd65a384a867a'],
    ['comparison', COMPARISON_JSON_SCHEMA, '4a515ecd92aa32392525b3a86e118cc87aedc4c652c5fd20810223cba09e716b'],
    ['vision probe', VISION_PROBE_JSON_SCHEMA, '0402db7689362f3f1543b0ef7cbc098bd71d44260fa77d8ddacd7151a1bdc0b0'],
  ] as const)('preserves the exact serialized %s provider schema', (_name, schema, serializeSHA256) => {
    expect(createHash('sha256').update(JSON.stringify(schema)).digest('hex')).toBe(serializeSHA256);
  });

  it('rejects an oversized invalid report array before accumulating element errors', () => {
    // A small bounded fixture proves early rejection without stressing the worker.
    // Before the Zod fix, every null panel produced another validation issue.
    const result = figureModelOutputSchema.safeParse({
      ...rawFigureReport,
      panels: Array(2_048).fill(null),
    });
    expect(result.success).toBe(false);
    if (result.success) throw new Error('Oversized panels unexpectedly passed validation');
    expect(result.error.issues).toEqual([
      expect.objectContaining({ code: 'too_big', path: ['panels'], maximum: 12 }),
    ]);
  });

  it('applies the vision probe length cap before validating invalid answers', () => {
    const result = visionProbeSchema.safeParse({ images: Array(2_048).fill(null) });
    expect(result.success).toBe(false);
    if (result.success) throw new Error('Oversized probe answers unexpectedly passed validation');
    expect(result.error.issues).toEqual([
      expect.objectContaining({ code: 'too_big', path: ['images'], maximum: 2 }),
    ]);
  });

  it('accepts twelve valid panels and rejects the thirteenth', () => {
    const panels = Array.from({ length: 13 }, (_, index) => ({
      ...rawFigureReport.panels[0],
      id: String(index + 1),
      source_panel_ids: [String(index + 1)],
    }));
    expect(figureModelOutputSchema.safeParse({ ...rawFigureReport, overview: { ...rawFigureReport.overview, panels_detected: 12 }, panels: panels.slice(0, 12) }).success).toBe(true);
    const result = figureModelOutputSchema.safeParse({ ...rawFigureReport, panels });
    expect(result.success).toBe(false);
    if (result.success) throw new Error('A thirteenth panel unexpectedly passed validation');
    expect(result.error.issues).toEqual([
      expect.objectContaining({ code: 'too_big', path: ['panels'], maximum: 12 }),
    ]);
  });

  it.each([1, 2, 3])('requires exactly two vision answers when given %i', (count) => {
    const answer = { top_left: 'red', bottom_right: 'blue', center_shape: 'circle' };
    const result = visionProbeSchema.safeParse({ images: Array.from({ length: count }, () => ({ ...answer })) });
    expect(result.success).toBe(count === 2);
  });

  it('continues rejecting unknown nested keys instead of stripping them', () => {
    for (const [value, path] of [
      [{ ...rawFigureReport, overview: { ...rawFigureReport.overview, unexpected: true } }, ['overview']],
      [{ ...rawFigureReport, panels: [{ ...rawFigureReport.panels[0], unexpected: true }] }, ['panels', 0]],
    ] as const) {
      const result = figureModelOutputSchema.safeParse(value);
      expect(result.success).toBe(false);
      if (result.success) throw new Error('An unknown nested key unexpectedly passed validation');
      expect(result.error.issues).toEqual([
        expect.objectContaining({ code: 'unrecognized_keys', path, keys: ['unexpected'] }),
      ]);
    }
  });

  it('preserves trimming while continuing to reject empty required text', () => {
    const parsed = parseModelOutput(figureModelOutputSchema, {
      ...rawFigureReport,
      overview: { ...rawFigureReport.overview, title: '  测试 Figure \n' },
      minimum_checklist: ['  真实数据  '],
    });
    expect(parsed.overview.title).toBe('测试 Figure');
    expect(parsed.minimum_checklist).toEqual(['真实数据']);
    expect(() => parseModelOutput(figureModelOutputSchema, {
      ...rawFigureReport,
      overview: { ...rawFigureReport.overview, title: ' \t\n' },
    })).toThrow(/结构校验/);
  });

  it('continues requiring exactly one result in a complete stream event', () => {
    const report = {
      ...rawFigureReport,
      meta: { provider: 'openai', model: 'test-model', generated_at: '2026-10-26T00:00:00.000Z' },
    };
    const comparison = {
      overall_score: 80,
      summary: '测试比较结果',
      dimensions: comparisonDimensions.map((name) => ({ name, score: 80, reference: '参考', candidate: '候选', fix: '调整间距', priority: '中' })),
      meta: { ...report.meta, prompt_version: 'sha256:0123456789abcdef', reference_sha256: 'a'.repeat(64), candidate_sha256: 'b'.repeat(64) },
      blocking_issues: [],
      next_iteration: [],
      limitations: [],
    };
    const complete = { type: 'complete', requestId: 'dependency-security-test' };
    expect(analysisStreamEventSchema.safeParse({ ...complete, report }).success).toBe(true);
    expect(analysisStreamEventSchema.safeParse({ ...complete, comparison }).success).toBe(true);
    for (const value of [complete, { ...complete, report, comparison }]) {
      const result = analysisStreamEventSchema.safeParse(value);
      expect(result.success).toBe(false);
      if (result.success) throw new Error('An ambiguous complete event unexpectedly passed validation');
      expect(result.error.issues).toEqual([
        expect.objectContaining({ code: 'custom', message: '完成事件必须且只能包含一种结果。' }),
      ]);
    }
  });

  it('keeps relative JSON Schema references working through the actual Ajv 8 consumer', () => {
    // Resolve from schema-utils, not the unrelated Ajv 6 used by ESLint.
    const require = createRequire(import.meta.url);
    const schemaUtilsRequire = createRequire(require.resolve('schema-utils'));
    const Ajv = schemaUtilsRequire('ajv') as new () => {
      addSchema(schema: object): unknown;
      compile(schema: object): (value: unknown) => boolean;
    };
    const ajv = new Ajv();
    ajv.addSchema({ $id: 'https://example.invalid/schemas/definitions/positive.json', type: 'integer', minimum: 1 });
    const validate = ajv.compile({
      $id: 'https://example.invalid/schemas/models/entry.json',
      type: 'object',
      properties: { count: { $ref: '../definitions/positive.json' } },
      required: ['count'],
      additionalProperties: false,
    });
    expect(validate({ count: 2 })).toBe(true);
    expect(validate({ count: 0 })).toBe(false);
    expect(validate({ count: '2' })).toBe(false);
    expect(validate({ count: 2, unexpected: true })).toBe(false);
  });
});
