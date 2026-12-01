import { deflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { parseCredential } from '@/lib/server/credential-input';
import { ImageInputError, parseImageDataUrl } from '@/lib/server/image-data';
import { tinyPngBase64 } from './fixtures';
import { figureReportSchema, workspaceRecordSchema } from '@/lib/runtime-schemas';
import { comparisonModelOutputSchema, figureModelOutputSchema, parseModelOutput } from '@/lib/server/report-schemas';
import { normalizeReport, redactSensitiveText } from '@/lib/server/report-normalize';
import { createVisionProbes } from '@/lib/server/vision-probe';
import { rawFigureReport } from './fixtures';

function losslessWebpDataUrl(width: number, height: number, version = 0) {
  const widthBits = width - 1;
  const heightBits = height - 1;
  const bytes = Buffer.alloc(30);
  bytes.write('RIFF', 0, 'ascii');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WEBP', 8, 'ascii');
  bytes.write('VP8L', 12, 'ascii');
  bytes.writeUInt32LE(bytes.length - 20, 16);
  bytes[20] = 0x2f;
  bytes[21] = widthBits & 0xff;
  bytes[22] = ((widthBits >> 8) & 0x3f) | ((heightBits & 0x03) << 6);
  bytes[23] = (heightBits >> 2) & 0xff;
  bytes[24] = ((heightBits >> 10) & 0x0f) | ((version & 0x07) << 5);
  return `data:image/webp;base64,${bytes.toString('base64')}`;
}

function crc32(bytes: Buffer) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer) {
  const output = Buffer.alloc(12 + data.length);
  const typeBytes = Buffer.from(type);
  output.writeUInt32BE(data.length);
  output.set(typeBytes, 4);
  output.set(data, 8);
  output.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 8 + data.length);
  return output;
}

function corruptButCompletePng() {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', Buffer.from([0])),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('image input validation', () => {
  const png = `data:image/png;base64,${tinyPngBase64}`;

  it('reads actual image dimensions from a valid PNG', () => {
    expect(parseImageDataUrl(png)).toMatchObject({ mimeType: 'image/png', width: 48, height: 48 });
  });

  it('validates the same image on runtimes without Node Buffer', () => {
    const native = parseImageDataUrl(png);
    vi.stubGlobal('Buffer', undefined);
    try {
      expect(parseImageDataUrl(png)).toEqual(native);
    } finally { vi.unstubAllGlobals(); }
  });

  it('rejects a MIME declaration that does not match the bytes', () => {
    expect(() => parseImageDataUrl(png.replace('image/png', 'image/jpeg'))).toThrow(ImageInputError);
  });

  it('rejects forged oversized dimensions before any model call', () => {
    const bytes = Buffer.from(tinyPngBase64, 'base64');
    bytes.writeUInt32BE(20_000, 16);
    const forged = `data:image/png;base64,${bytes.toString('base64')}`;
    expect(() => parseImageDataUrl(forged)).toThrow(/无法读取图片尺寸/);
  });

  it('rejects truncated PNG, JPEG, and WebP containers instead of trusting dimension bytes', () => {
    const truncatedPng = Buffer.alloc(24);
    truncatedPng.set([0x89, 0x50, 0x4e, 0x47]);
    truncatedPng.writeUInt32BE(64, 16);
    truncatedPng.writeUInt32BE(64, 20);
    const truncatedJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x40, 0x00, 0x40, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const truncatedWebp = Buffer.alloc(30);
    truncatedWebp.write('RIFF', 0, 'ascii');
    truncatedWebp.write('WEBP', 8, 'ascii');
    truncatedWebp.write('VP8L', 12, 'ascii');
    truncatedWebp[20] = 0x2f;
    for (const [mime, bytes] of [
      ['image/png', truncatedPng],
      ['image/jpeg', truncatedJpeg],
      ['image/webp', truncatedWebp],
    ] as const) {
      expect(() => parseImageDataUrl(`data:${mime};base64,${bytes.toString('base64')}`)).toThrow(/无法读取图片尺寸/);
    }
  });

  it('accepts a complete JPEG container with scan data and EOI', () => {
    const jpeg = '/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAwADADASIAAhEBAxEB/8QAGgAAAgIDAAAAAAAAAAAAAAAAAAgEBQYHCf/EADsQAAAFAgMDARkBAAAAAAAAAAABAgMEBREGEmEhMVEHCBMUFRcYIiMyMzRBUmVmcXKRk6GipKXB4uP/xAAXAQEBAQEAAAAAAAAAAAAAAAAGBQQH/8QALhEAAQMBBAcIAwAAAAAAAAAAAQACAxEEBSExBhNBUWKh4RIUFjJhY3HBouLw/9oADAMBAAIRAxEAPwCGAAAeXYUBtQoFUnM02nSJkk7NMoNZ66es9warCldh4mw3Tq1TV5ok5lLyOKbltSepHcj1IxRsA8x+EN0scKxN24/StQAAKCIJSgBtRVYrrsPDOG6jWqkvLEgsqeXxVYtiS1M7EWpkJ3cOLl1THxZ7P5fqkQ5YK33ijsK4PP2+lP79w21zGWOvDsFz3fKmQMx/EbL5KIvbMLXiuuzMTYkqNaqS80uc8p5fBNz2JLQisRaEQg0+W5BmsSmDs40olFroN0ETYwGE4b0ZvC2vtszpnDPIbvRdTABI6fLbnQmJTB3bdSSi00EgLm6MBwDhNgeHqjpvUg0LOfROoMA5Z8ATOUfDbFFj17pREJ4npFovPzfsXYp7tNiI9vjuZFusM/ACirpVetG9NvxP+w0r1OfOn2/9DooErCG4bDBa9Zr21pSmJGddym3haJIezqzStfpU+GKO5RIS4q5fRLebMjteTLfeW8xcAAGkUTIWCNgoB/bVDe8vcXOzK//Z';
    expect(parseImageDataUrl(`data:image/jpeg;base64,${jpeg}`)).toMatchObject({ width: 48, height: 48 });
  });

  it('reads the full lossless WebP height bit field and rejects a pixel bomb', () => {
    const validTallWebp = 'UklGRiYAAABXRUJQVlA4TBkAAAAvAQA4BAdQiirUo/8BIUHC//NGI/of9j8QAA==';
    expect(parseImageDataUrl(`data:image/webp;base64,${validTallWebp}`)).toMatchObject({ width: 2, height: 4_321 });
    expect(() => parseImageDataUrl(losslessWebpDataUrl(5_000, 5_000))).toThrow(/像素尺寸过大/);
  });

  it('rejects complete containers whose compressed image payload cannot decode', () => {
    const corruptJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 0x0b, 8, 0, 1, 0, 1, 1, 1, 0x11, 0, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0, 0, 0xff, 0xd9]);
    const corruptWebp = Buffer.from(losslessWebpDataUrl(1, 1).split(',')[1], 'base64');
    for (const [mime, bytes] of [
      ['image/png', corruptButCompletePng()],
      ['image/jpeg', corruptJpeg],
      ['image/webp', corruptWebp],
    ] as const) {
      expect(() => parseImageDataUrl(`data:${mime};base64,${bytes.toString('base64')}`)).toThrow(/压缩数据损坏/);
    }
  });

  it('keeps decoding valid images after thousands of corrupt payloads', () => {
    // A trapped Photon decode leaks its instance's stack and heap; with one
    // shared instance about 4,350 failures broke every later decode.
    const corrupt = `data:image/png;base64,${corruptButCompletePng().toString('base64')}`;
    for (let attempt = 0; attempt < 4_500; attempt += 1) {
      expect(() => parseImageDataUrl(corrupt)).toThrow(/压缩数据损坏/);
    }
    expect(parseImageDataUrl(png)).toMatchObject({ width: 48, height: 48 });
  }, 30_000);

  it('reuses one decoder after clean decodes and replaces it after a failure', () => {
    const corrupt = `data:image/png;base64,${corruptButCompletePng().toString('base64')}`;
    expect(parseImageDataUrl(png)).toMatchObject({ width: 48, height: 48 });
    const NativeInstance = WebAssembly.Instance;
    const instantiate = vi.spyOn(WebAssembly, 'Instance').mockImplementation(function (...args: ConstructorParameters<typeof WebAssembly.Instance>) {
      return Reflect.construct(NativeInstance, args);
    });
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        expect(parseImageDataUrl(png)).toMatchObject({ width: 48, height: 48 });
      }
      expect(instantiate).not.toHaveBeenCalled();
      expect(() => parseImageDataUrl(corrupt)).toThrow(/压缩数据损坏/);
      expect(parseImageDataUrl(png)).toMatchObject({ width: 48, height: 48 });
      expect(instantiate).toHaveBeenCalledTimes(1);
    } finally {
      instantiate.mockRestore();
    }
  });

  it('reports a decoder that cannot be created as a retryable server error, not a corrupt image', () => {
    expect(() => parseImageDataUrl(`data:image/png;base64,${corruptButCompletePng().toString('base64')}`)).toThrow(/压缩数据损坏/);
    const instantiate = vi.spyOn(WebAssembly, 'Instance').mockImplementation(function () {
      throw new RangeError('WebAssembly.Instance(): Out of memory: Cannot allocate Wasm memory for new instance');
    });
    let failure: unknown;
    try {
      parseImageDataUrl(png);
    } catch (error) {
      failure = error;
    } finally {
      instantiate.mockRestore();
    }
    expect(failure).toBeInstanceOf(ImageInputError);
    expect(failure).toMatchObject({ status: 503, code: 'IMAGE_DECODER_UNAVAILABLE', retryable: true });
    expect(parseImageDataUrl(png)).toMatchObject({ width: 48, height: 48 });
  });

  it('keeps lowercase cell-line and compound identifiers while removing key-shaped tokens', () => {
    const identifiers = [
      'pd.read_csv("data/sk-n-sh_scrna_counts.csv"); adata.obs["gsk_j4_treatment_group"]; sk-mel-28_vemurafenib_resistant.csv; xai-grok_style_panel_labels',
      'pd.read_csv("data/sk-mel-28_BRAF_V600E_counts.csv"); peaks = "gsk_j4_KDM6B_H3K27me3_peaks.bed"; sk-n-sh_MYCN_knockdown_rep1.csv; sk-mel-28_DMSO_vs_PLX4720.csv',
    ].join('\n');
    expect(redactSensitiveText(identifiers)).toBe(identifiers);
    const leaked = [
      `sk-proj-${'Ab3'.repeat(16)}`,
      `sk-ant-api03-${'xY7'.repeat(30)}`,
      `AIzaSy${'Bq4'.repeat(11)}`,
      `gsk_${'mN2'.repeat(17)}`,
    ];
    for (const key of leaked) expect(redactSensitiveText(`key: ${key} end`)).toBe('key: [API_KEY_REMOVED] end');
    expect(redactSensitiveText('own sk-lowercaseonlysecretvalue here', ['sk-lowercaseonlysecretvalue'])).toBe('own [API_KEY_REMOVED] here');
  });

  it('rejects unsupported lossless WebP bitstream versions', () => {
    expect(() => parseImageDataUrl(losslessWebpDataUrl(320, 240, 1))).toThrow(/无法读取图片尺寸/);
  });

  it('rejects malformed base64', () => {
    expect(() => parseImageDataUrl('data:image/png;base64,abc=def')).toThrow(/编码无效/);
    expect(() => parseImageDataUrl('data:image/png;base64,AB=C')).toThrow(/编码无效/);
    expect(() => parseImageDataUrl('data:image/png;base64,A===')).toThrow(/编码无效/);
  });

  it('accepts a valid multi-megabyte upload near the server size limit', () => {
    // Uncompressed noise keeps the PNG above 4 MB, inside the 4.8 MB limit and
    // the 4.5 MB browser re-encode target that real uploads can reach.
    const width = 1_400;
    const height = 1_000;
    const scanlines = Buffer.alloc(height * (1 + width * 3));
    for (let index = 0; index < scanlines.length; index += 1) scanlines[index] = (Math.imul(index, 2_654_435_761) >>> 13) & 0xff;
    for (let row = 0; row < height; row += 1) scanlines[row * (1 + width * 3)] = 0;
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header[8] = 8;
    header[9] = 2;
    const bytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', header),
      pngChunk('IDAT', deflateSync(scanlines, { level: 0 })),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
    expect(bytes.length).toBeGreaterThan(4_000_000);
    expect(parseImageDataUrl(`data:image/png;base64,${bytes.toString('base64')}`)).toMatchObject({ width, height, decodedBytes: bytes.length });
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

  it('requires unique coverage of each source panel, including grouped reports', () => {
    const panel = rawFigureReport.panels[0];
    const withPanels = (count: number, panels: Array<typeof panel>) => ({
      ...rawFigureReport, overview: { ...rawFigureReport.overview, panels_detected: count }, panels,
    });
    expect(figureModelOutputSchema.safeParse(withPanels(2, [panel])).success).toBe(false);
    expect(figureModelOutputSchema.safeParse(withPanels(2, [panel, { ...panel, id: 'ａ', source_panel_ids: ['ａ'] }])).success).toBe(false);
    expect(figureModelOutputSchema.safeParse(withPanels(2, [panel, { ...panel, id: 'B' }])).success).toBe(false);
    const group = { ...panel, id: 'group1', source_panel_ids: Array.from('ABCDEFGHIJKLM') };
    expect(figureModelOutputSchema.safeParse(withPanels(13, [group])).success).toBe(true);
    expect(figureModelOutputSchema.safeParse(withPanels(14, [group])).success).toBe(false);
  });

  it('rejects incomplete live reports while keeping old workspaces readable with a coverage notice', () => {
    const { source_panel_ids, ...legacyPanel } = rawFigureReport.panels[0];
    expect(source_panel_ids).toEqual(['A']);
    const report = {
      ...rawFigureReport, panels: [legacyPanel], overview: { ...rawFigureReport.overview, panels_detected: 2 },
      meta: { provider: 'openai', model: 'test-model', generated_at: new Date().toISOString() },
    };
    expect(figureReportSchema.safeParse(report).success).toBe(false);
    const restored = workspaceRecordSchema.parse({
      version: 1, report, referenceImage: `data:image/png;base64,${tinyPngBase64}`,
      credentialId: 'model', activeTab: 'overview', checkedItems: [],
      comparison: { candidateImage: '', candidateName: '', comparison: null },
      updatedAt: report.meta.generated_at,
    });
    expect(restored.report.meta.notices).toContainEqual(expect.stringContaining('面板覆盖待核对'));
    expect(workspaceRecordSchema.parse(restored)).toEqual(restored);
  });

  it('rejects missing and extra keys instead of fabricating defaults', () => {
    expect(() => parseModelOutput(figureModelOutputSchema, {})).toThrow(/结构校验/);
    expect(() => parseModelOutput(figureModelOutputSchema, { ...rawFigureReport, unexpected: true })).toThrow(/结构校验：root 含有未声明的字段$/);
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

  it('drops duplicate list entries and evidence tags so they cannot collide in the UI', () => {
    const raw = parseModelOutput(figureModelOutputSchema, {
      ...rawFigureReport,
      panels: [{ ...rawFigureReport.panels[0], source_tags: ['截图可见', '截图可见', '模型推断'] }],
      minimum_checklist: ['真实数据', ' 真实数据 ', '统计单位'],
    });
    const report = normalizeReport(raw, 'openai', 'gpt-5.6-terra', 'sk-test-12345678');
    expect(report.minimum_checklist).toEqual(['真实数据', '统计单位']);
    expect(report.panels[0].source_tags).toEqual(['截图可见', '模型推断']);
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

  it('rejects API keys that cannot travel in an HTTP header with a key-specific message', () => {
    for (const apiKey of ['sk-test-12345678\u200b', '“sk-test-12345678”', 'sk-proj-abcd…wxyz', 'sk-test 12345678', 'sk-test-1234\n5678', 'ｓｋ-test-12345678']) {
      expect(() => parseCredential({ ...base, apiKey })).toThrow(/API Key 含有/);
    }
    expect(parseCredential({ ...base, apiKey: '  sk-test-12345678  ' }).apiKey).toBe('sk-test-12345678');
  });

  it('keeps a safety margin between input and output budgets', () => {
    expect(() => parseCredential({ ...base, contextTokens: 12_000 })).toThrow(/32,768/);
    expect(() => parseCredential({ ...base, contextTokens: 32_768, maxOutputTokens: 20_000 })).toThrow(/16,000/);
  });

  it('rejects model IDs containing control or query characters', () => {
    expect(() => parseCredential({ ...base, model: 'model?leak=true' })).toThrow(/模型 ID/);
  });

  it('accepts the longest model ID intact and rejects a longer ID instead of changing it', () => {
    const model = 'a'.repeat(160);
    expect(parseCredential({ ...base, model }).model).toBe(model);
    expect(() => parseCredential({ ...base, model: model + 'b' })).toThrow(/模型 ID.*160/);
  });
});
