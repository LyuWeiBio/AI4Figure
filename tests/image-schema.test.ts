import { describe, expect, it } from 'vitest';
import { parseCredential } from '@/lib/server/credential-input';
import { ImageInputError, parseImageDataUrl } from '@/lib/server/image-data';
import { tinyPngBase64 } from './fixtures';
import { comparisonModelOutputSchema, figureModelOutputSchema, parseModelOutput } from '@/lib/server/report-schemas';
import { createVisionProbes } from '@/lib/server/vision-probe';
import { rawFigureReport } from './fixtures';

function losslessWebpDataUrl(width: number, height: number, version = 0) {
  const widthBits = width - 1;
  const heightBits = height - 1;
  const bytes = Buffer.alloc(30);
  bytes.write('RIFF', 0, 'ascii');
  bytes.write('WEBP', 8, 'ascii');
  bytes.write('VP8L', 12, 'ascii');
  bytes[20] = 0x2f;
  bytes[21] = widthBits & 0xff;
  bytes[22] = ((widthBits >> 8) & 0x3f) | ((heightBits & 0x03) << 6);
  bytes[23] = (heightBits >> 2) & 0xff;
  bytes[24] = ((heightBits >> 10) & 0x0f) | ((version & 0x07) << 5);
  return `data:image/webp;base64,${bytes.toString('base64')}`;
}

describe('image input validation', () => {
  const png = `data:image/png;base64,${tinyPngBase64}`;

  it('reads actual image dimensions from a valid PNG', () => {
    expect(parseImageDataUrl(png)).toMatchObject({ mimeType: 'image/png', width: 48, height: 48 });
  });

  it('rejects a MIME declaration that does not match the bytes', () => {
    expect(() => parseImageDataUrl(png.replace('image/png', 'image/jpeg'))).toThrow(ImageInputError);
  });

  it('rejects forged oversized dimensions before any model call', () => {
    const bytes = Buffer.from(tinyPngBase64, 'base64');
    bytes.writeUInt32BE(20_000, 16);
    const forged = `data:image/png;base64,${bytes.toString('base64')}`;
    expect(() => parseImageDataUrl(forged)).toThrow(/像素尺寸过大/);
  });

  it('reads the full lossless WebP height bit field and rejects a pixel bomb', () => {
    expect(parseImageDataUrl(losslessWebpDataUrl(1_237, 4_321))).toMatchObject({ width: 1_237, height: 4_321 });
    expect(() => parseImageDataUrl(losslessWebpDataUrl(5_000, 5_000))).toThrow(/像素尺寸过大/);
  });

  it('rejects unsupported lossless WebP bitstream versions', () => {
    expect(() => parseImageDataUrl(losslessWebpDataUrl(320, 240, 1))).toThrow(/无法读取图片尺寸/);
  });

  it('rejects malformed base64', () => {
    expect(() => parseImageDataUrl('data:image/png;base64,abc=def')).toThrow(/编码无效/);
  });

  it('creates fresh, valid PNG probes for each connection test', () => {
    const probes = createVisionProbes(2);
    expect(probes).toHaveLength(2);
    for (const probe of probes) {
      expect(parseImageDataUrl(`data:image/png;base64,${probe.image}`, { maxBytes: 100_000, maxPixels: 10_000, maxSide: 100 })).toMatchObject({ width: 48, height: 48 });
    }
    expect(probes[0].image).not.toBe(probes[1].image);
  });
});

describe('strict model output validation', () => {
  it('accepts a complete report', () => {
    expect(parseModelOutput(figureModelOutputSchema, rawFigureReport).overview.title).toBe('测试 Figure');
  });

  it('rejects missing and extra keys instead of fabricating defaults', () => {
    expect(() => parseModelOutput(figureModelOutputSchema, {})).toThrow(/结构校验/);
    expect(() => parseModelOutput(figureModelOutputSchema, { ...rawFigureReport, unexpected: true })).toThrow(/结构校验/);
  });

  it('rejects structurally complete but empty scientific reports', () => {
    expect(() => parseModelOutput(figureModelOutputSchema, {
      ...rawFigureReport,
      overview: { ...rawFigureReport.overview, summary: '', core_message: '', panels_detected: 0 },
      panels: [],
      reproduction: { ...rawFigureReport.reproduction, workflow_steps: [] },
    })).toThrow(/结构校验/);
    expect(() => parseModelOutput(comparisonModelOutputSchema, {
      overall_score: 0,
      summary: '',
      dimensions: [],
      blocking_issues: [],
      next_iteration: [],
      limitations: [],
    })).toThrow(/结构校验/);
  });

  it('bounds repeated evidence and uncertainty fields to prevent oversized model output', () => {
    expect(() => parseModelOutput(figureModelOutputSchema, {
      ...rawFigureReport,
      panels: [{ ...rawFigureReport.panels[0], source_tags: Array(5).fill('截图可见') }],
    })).toThrow(/结构校验/);
    expect(() => parseModelOutput(figureModelOutputSchema, {
      ...rawFigureReport,
      uncertainties: Array(31).fill(rawFigureReport.uncertainties[0]),
    })).toThrow(/结构校验/);
  });
});

describe('credential bounds', () => {
  const base = {
    provider: 'openai',
    model: 'gpt-5.6-terra',
    endpoint: 'https://api.openai.com/v1',
    apiKey: 'sk-test-12345678',
    contextTokens: 128_000,
    maxOutputTokens: 8_000,
  };

  it('keeps a safety margin between input and output budgets', () => {
    expect(() => parseCredential({ ...base, contextTokens: 12_000 })).toThrow(/32,768/);
    expect(() => parseCredential({ ...base, contextTokens: 32_768, maxOutputTokens: 20_000 })).toThrow(/16,000/);
  });

  it('rejects model IDs containing control or query characters', () => {
    expect(() => parseCredential({ ...base, model: 'model?leak=true' })).toThrow(/模型 ID/);
  });
});
