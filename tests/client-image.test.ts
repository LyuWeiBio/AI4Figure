import { afterEach, describe, expect, it, vi } from 'vitest';
import { inspectFigure, prepareFigure } from '@/lib/client/image-pipeline';
import { tinyPngBase64 } from './fixtures';

function rotatedJpegFile() {
  const bytes = new Uint8Array(53);
  bytes.set([
    0xff, 0xd8,
    0xff, 0xe1, 0x00, 0x22,
    0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00,
    0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, 0x06, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x32, 0x00, 0x64, 0x00, 0x00, 0x00, 0x00,
    0xff, 0xd9,
  ]);
  return new File([bytes], 'rotated.jpg', { type: 'image/jpeg' });
}

function losslessWebpFile(width: number, height: number, alpha = false, version = 0) {
  const widthBits = width - 1;
  const heightBits = height - 1;
  const bytes = new Uint8Array(30);
  bytes.set(new TextEncoder().encode('RIFF'), 0);
  bytes.set(new TextEncoder().encode('WEBP'), 8);
  bytes.set(new TextEncoder().encode('VP8L'), 12);
  bytes[20] = 0x2f;
  bytes[21] = widthBits & 0xff;
  bytes[22] = ((widthBits >> 8) & 0x3f) | ((heightBits & 0x03) << 6);
  bytes[23] = (heightBits >> 2) & 0xff;
  bytes[24] = ((heightBits >> 10) & 0x0f) | (alpha ? 0x10 : 0) | ((version & 0x07) << 5);
  return new File([bytes], 'lossless.webp', { type: 'image/webp' });
}

class FakeFileReader {
  result: string | ArrayBuffer | null = null;
  onload: ((event: ProgressEvent<FileReader>) => void) | null = null;
  onerror: ((event: ProgressEvent<FileReader>) => void) | null = null;
  abort() {}
  readAsDataURL() {
    this.result = 'data:image/jpeg;base64,ZmFrZQ==';
    queueMicrotask(() => this.onload?.({} as ProgressEvent<FileReader>));
  }
}

afterEach(() => vi.unstubAllGlobals());

function jpegWithLargeMetadataFile() {
  // 20 APP2 (ICC) segments of 64 KiB put SOF and the EXIF orientation past 1.3 MB.
  const segment = new Uint8Array(65_537);
  segment.set([0xff, 0xe2, 0xff, 0xff]);
  const tail = [0xff, 0xe1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00,
    0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x32, 0x00, 0x64, 0x00, 0x00, 0x00, 0x00, 0xff, 0xd9];
  return new File([new Uint8Array([0xff, 0xd8]), ...Array.from({ length: 20 }, () => segment), new Uint8Array(tail)], 'icc-heavy.jpg', { type: 'image/jpeg' });
}

describe('client image preparation', () => {
  it('reads JPEG dimensions and orientation after more than 1 MB of ICC/XMP metadata', async () => {
    const file = jpegWithLargeMetadataFile();
    expect(file.size).toBeGreaterThan(1_300_000);
    await expect(inspectFigure(file)).resolves.toMatchObject({ width: 50, height: 100, orientation: 6 });
  });

  it('parses lossless WebP dimensions without treating the alpha bit as height data', async () => {
    await expect(inspectFigure(losslessWebpFile(1_237, 4_321, true))).resolves.toMatchObject({
      width: 1_237,
      height: 4_321,
    });
  });

  it('rejects a lossless WebP pixel bomb from its header before decoding', async () => {
    const decode = vi.fn();
    vi.stubGlobal('createImageBitmap', decode);
    await expect(inspectFigure(losslessWebpFile(9_000, 9_000))).rejects.toThrow(/24 百万像素/);
    expect(decode).not.toHaveBeenCalled();
  });

  it('rejects unsupported lossless WebP bitstream versions', async () => {
    await expect(inspectFigure(losslessWebpFile(320, 240, false, 1))).rejects.toThrow(/尺寸头无法读取/);
  });

  it('uses orientation-aware decoded bitmap dimensions instead of raw JPEG SOF dimensions', async () => {
    const canvas = {
      width: 0,
      height: 0,
      getContext: vi.fn().mockReturnValue({ fillStyle: '', fillRect: vi.fn(), drawImage: vi.fn() }),
      toBlob: (callback: BlobCallback) => callback(new Blob(['small'], { type: 'image/jpeg' })),
    };
    const close = vi.fn();
    const createBitmap = vi.fn().mockResolvedValue({ width: 50, height: 100, close });
    vi.stubGlobal('createImageBitmap', createBitmap);
    vi.stubGlobal('document', { createElement: vi.fn().mockReturnValue(canvas) });
    vi.stubGlobal('FileReader', FakeFileReader);

    const result = await prepareFigure(rotatedJpegFile());
    expect(result).toMatchObject({ width: 50, height: 100, originalWidth: 50, originalHeight: 100 });
    expect(canvas).toMatchObject({ width: 50, height: 100 });
    expect(createBitmap).toHaveBeenCalledWith(expect.any(File), expect.objectContaining({
      imageOrientation: 'from-image',
    }));
    expect(createBitmap.mock.calls[0][1]).not.toHaveProperty('resizeWidth');
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([
    [6, 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAICAIAAAB/FOjAAAAAGmVYSWZNTQAqAAAACAABARIAAwAAAAEABgAAAAAAANZnS2kAAAAjSURBVHicY/z//z8DKYCJJNUM6BoYGUnU8J+w8yh00qDQAABo8gUN+z8F9AAAAABJRU5ErkJggg=='],
    [8, 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAICAIAAAB/FOjAAAAAGmVYSWZNTQAqAAAACAABARIAAwAAAAEACAAAAAAAAIZYMDQAAAAjSURBVHicY/z//z8DKYCJJNUM6BoYGUnU8J+w8yh00qDQAABo8gUN+z8F9AAAAABJRU5ErkJggg=='],
  ] as const)('preserves the natural aspect of a PNG with EXIF orientation %i', async (_orientation, png) => {
    const decodedSize = { width: 8, height: 16 };
    const bitmap = vi.fn(async (_file: File, opts: ImageBitmapOptions) => ({
      width: opts.resizeWidth ?? decodedSize.width, height: opts.resizeHeight ?? decodedSize.height, close: vi.fn(),
    }));
    vi.stubGlobal('createImageBitmap', bitmap);
    const canvas = {
      width: 0, height: 0,
      getContext: () => ({ fillRect: vi.fn(), drawImage: vi.fn() }),
      toBlob: (callback: BlobCallback) => callback(new Blob(['small'], { type: 'image/png' })),
    };
    vi.stubGlobal('document', { createElement: () => canvas });
    vi.stubGlobal('FileReader', FakeFileReader);
    const file = new File([Buffer.from(png, 'base64')], 'oriented.png', { type: 'image/png' });
    await expect(inspectFigure(file)).resolves.toMatchObject({ width: 16, height: 8 });
    await expect(prepareFigure(file)).resolves.toMatchObject({ ...decodedSize, originalWidth: 8, originalHeight: 16 });
    expect(canvas).toMatchObject(decodedSize);
  });

  it('keeps a PNG lossless when it fits the upload budget and falls back to JPEG otherwise', async () => {
    const pngFile = () => new File([Buffer.from(tinyPngBase64, 'base64')], 'figure.png', { type: 'image/png' });
    const run = async (pngBytes: number) => {
      const types: string[] = [];
      const canvas = {
        width: 0,
        height: 0,
        getContext: vi.fn().mockReturnValue({ fillStyle: '', fillRect: vi.fn(), drawImage: vi.fn() }),
        toBlob: (callback: BlobCallback, type?: string) => {
          types.push(type || '');
          callback(type === 'image/png' ? new Blob([new Uint8Array(pngBytes)], { type }) : new Blob(['small'], { type: 'image/jpeg' }));
        },
      };
      vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue({ width: 48, height: 48, close: vi.fn() }));
      vi.stubGlobal('document', { createElement: vi.fn().mockReturnValue(canvas) });
      vi.stubGlobal('FileReader', FakeFileReader);
      const result = await prepareFigure(pngFile());
      return { types, result };
    };
    const lossless = await run(1_000);
    expect(lossless.types).toEqual(['image/png']);
    expect(lossless.result.bytes).toBe(1_000);
    const oversized = await run(4_600_000);
    expect(oversized.types).toEqual(['image/png', 'image/jpeg']);
    expect(oversized.result.bytes).toBe(5);
  });

  it('still encodes JPEG input as JPEG', async () => {
    const types: string[] = [];
    const canvas = {
      width: 0,
      height: 0,
      getContext: vi.fn().mockReturnValue({ fillStyle: '', fillRect: vi.fn(), drawImage: vi.fn() }),
      toBlob: (callback: BlobCallback, type?: string) => {
        types.push(type || '');
        callback(new Blob(['small'], { type: 'image/jpeg' }));
      },
    };
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue({ width: 50, height: 100, close: vi.fn() }));
    vi.stubGlobal('document', { createElement: vi.fn().mockReturnValue(canvas) });
    vi.stubGlobal('FileReader', FakeFileReader);
    await prepareFigure(rotatedJpegFile());
    expect(types).toEqual(['image/jpeg']);
  });

  it('does not continue into canvas work after preprocessing is cancelled', async () => {
    let resolveBitmap!: (bitmap: ImageBitmap) => void;
    const bitmapPromise = new Promise<ImageBitmap>((resolve) => { resolveBitmap = resolve; });
    const createElement = vi.fn();
    vi.stubGlobal('createImageBitmap', vi.fn().mockReturnValue(bitmapPromise));
    vi.stubGlobal('document', { createElement });
    const controller = new AbortController();
    const pending = prepareFigure(rotatedJpegFile(), controller.signal);
    await vi.waitFor(() => expect(createImageBitmap).toHaveBeenCalled());
    controller.abort();
    resolveBitmap({ width: 50, height: 100, close: vi.fn() } as unknown as ImageBitmap);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(createElement).not.toHaveBeenCalled();
  });

  it('rejects a decoder that ignores EXIF orientation instead of stretching the image', async () => {
    const close = vi.fn();
    const createElement = vi.fn();
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue({ width: 100, height: 50, close }));
    vi.stubGlobal('document', { createElement });
    await expect(prepareFigure(rotatedJpegFile())).rejects.toThrow(/图片朝向/);
    expect(createElement).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it('explains an undecodable small image in Chinese instead of showing the browser error', async () => {
    vi.stubGlobal('createImageBitmap', vi.fn().mockRejectedValue(new DOMException('The source image could not be decoded.', 'InvalidStateError')));
    vi.stubGlobal('document', { createElement: vi.fn() });
    await expect(prepareFigure(rotatedJpegFile())).rejects.toThrow('浏览器无法解码这张图片（文件可能已损坏或不完整），请重新导出为 PNG 或 JPG。');
  });

  it('tells the user to re-select a file that changed after it was picked', async () => {
    const file = rotatedJpegFile();
    vi.spyOn(file, 'slice').mockReturnValue({ arrayBuffer: () => Promise.reject(new DOMException('changed', 'NotReadableError')) } as unknown as Blob);
    await expect(inspectFigure(file)).rejects.toThrow('文件在选择后已被修改或移动，请重新选择图片。');
  });
});
