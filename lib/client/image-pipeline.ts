const SUPPORTED_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
const MAX_INPUT_BYTES = 15 * 1024 * 1024;
const MAX_INPUT_PIXELS = 24_000_000;
const MAX_INPUT_SIDE = 10_000;
const TARGET_SIDE = 2_800;
const TARGET_BYTES = 4_500_000;

export type PreparedFigure = {
  dataUrl: string;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
  bytes: number;
  optimized: true;
};

function abortError() {
  return new DOMException('Aborted', 'AbortError');
}

const FILE_CHANGED_MESSAGE = '文件在选择后已被修改或移动，请重新选择图片。';
const DECODE_FAILED_MESSAGE = '浏览器无法解码这张图片（文件可能已损坏或不完整），请重新导出为 PNG 或 JPG。';

// Browser failures arrive as DOMExceptions with English text; show the cause in
// the UI's language and keep aborts intact for the callers' cancel handling.
function userFacingImageError(error: unknown) {
  if (error instanceof DOMException) {
    if (error.name === 'AbortError') return error;
    return new Error(error.name === 'NotReadableError' || error.name === 'NotFoundError' ? FILE_CHANGED_MESSAGE : DECODE_FAILED_MESSAGE);
  }
  return error instanceof Error ? error : new Error(DECODE_FAILED_MESSAGE);
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : abortError();
}

function fileToDataUrl(file: Blob, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    const onAbort = () => {
      reader.abort();
      cleanup();
      reject(signal?.reason instanceof Error ? signal.reason : abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    reader.onload = () => {
      cleanup();
      resolve(String(reader.result));
    };
    reader.onerror = () => {
      cleanup();
      reject(new Error('无法读取处理后的图片。'));
    };
    throwIfAborted(signal);
    reader.readAsDataURL(file);
  });
}

function u16be(bytes: Uint8Array, offset: number) { return bytes[offset] * 256 + bytes[offset + 1]; }
function u16le(bytes: Uint8Array, offset: number) { return bytes[offset] + bytes[offset + 1] * 256; }
function u24le(bytes: Uint8Array, offset: number) { return bytes[offset] + bytes[offset + 1] * 256 + bytes[offset + 2] * 65_536; }
function u32be(bytes: Uint8Array, offset: number) { return bytes[offset] * 16_777_216 + bytes[offset + 1] * 65_536 + bytes[offset + 2] * 256 + bytes[offset + 3]; }
function u32le(bytes: Uint8Array, offset: number) { return bytes[offset] + bytes[offset + 1] * 256 + bytes[offset + 2] * 65_536 + bytes[offset + 3] * 16_777_216; }

function jpegDimensions(bytes: Uint8Array) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) { offset += 1; continue; }
    const marker = bytes[offset + 1];
    offset += 2;
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0xd8) continue;
    const length = u16be(bytes, offset);
    if (length < 2 || offset + length > bytes.length) break;
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      return { height: u16be(bytes, offset + 3), width: u16be(bytes, offset + 5) };
    }
    offset += length;
  }
  return null;
}

function jpegOrientation(bytes: Uint8Array) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return 1;
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) { offset += 1; continue; }
    const marker = bytes[offset + 1];
    offset += 2;
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0xd8) continue;
    if (offset + 2 > bytes.length) break;
    const length = u16be(bytes, offset);
    if (length < 2 || offset + length > bytes.length) break;
    const payload = offset + 2;
    const segmentEnd = offset + length;
    const isExif = marker === 0xe1
      && payload + 14 <= segmentEnd
      && bytes[payload] === 0x45 && bytes[payload + 1] === 0x78 && bytes[payload + 2] === 0x69 && bytes[payload + 3] === 0x66
      && bytes[payload + 4] === 0 && bytes[payload + 5] === 0;
    if (isExif) {
      const tiff = payload + 6;
      const littleEndian = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
      const bigEndian = bytes[tiff] === 0x4d && bytes[tiff + 1] === 0x4d;
      if (littleEndian || bigEndian) {
        const read16 = littleEndian ? u16le : u16be;
        const read32 = littleEndian ? u32le : u32be;
        if (read16(bytes, tiff + 2) === 42) {
          const ifd = tiff + read32(bytes, tiff + 4);
          if (ifd + 2 <= segmentEnd) {
            const count = Math.min(read16(bytes, ifd), Math.floor((segmentEnd - ifd - 2) / 12));
            for (let index = 0; index < count; index += 1) {
              const entry = ifd + 2 + index * 12;
              if (read16(bytes, entry) !== 0x0112 || read16(bytes, entry + 2) !== 3 || read32(bytes, entry + 4) !== 1) continue;
              const orientation = read16(bytes, entry + 8);
              return orientation >= 1 && orientation <= 8 ? orientation : 1;
            }
          }
        }
      }
    }
    offset += length;
  }
  return 1;
}

function dimensions(type: string, bytes: Uint8Array) {
  if (type === 'image/png') {
    const valid = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    return valid && bytes.length >= 24 ? { width: u32be(bytes, 16), height: u32be(bytes, 20) } : null;
  }
  if (type === 'image/jpeg') return jpegDimensions(bytes);
  const riff = bytes.length >= 30 && new TextDecoder().decode(bytes.slice(0, 4)) === 'RIFF' && new TextDecoder().decode(bytes.slice(8, 12)) === 'WEBP';
  if (!riff) return null;
  const chunk = new TextDecoder().decode(bytes.slice(12, 16));
  if (chunk === 'VP8X') return { width: u24le(bytes, 24) + 1, height: u24le(bytes, 27) + 1 };
  if (chunk === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) return { width: u16le(bytes, 26) & 0x3fff, height: u16le(bytes, 28) & 0x3fff };
  if (chunk === 'VP8L' && bytes[20] === 0x2f) {
    if ((bytes[24] & 0xe0) !== 0) return null;
    return {
      width: 1 + (((bytes[22] & 0x3f) << 8) | bytes[21]),
      height: 1 + (((bytes[22] & 0xc0) >> 6) | (bytes[23] << 2) | ((bytes[24] & 0x0f) << 10)),
    };
  }
  return null;
}

export async function inspectFigure(file: File, signal?: AbortSignal) {
  throwIfAborted(signal);
  if (!SUPPORTED_TYPES.includes(file.type as (typeof SUPPORTED_TYPES)[number])) throw new Error('请上传 PNG、JPG 或 WebP 格式的 Figure。');
  if (file.size > MAX_INPUT_BYTES) throw new Error('图片超过 15 MB，请先导出更小的截图。');
  let prefix: Uint8Array;
  // PNG and WebP sizes sit at fixed early offsets. A JPEG's SOF and EXIF can
  // follow megabytes of ICC/XMP segments, so read the whole (≤15 MB) file.
  const headerBytes = file.type === 'image/jpeg' ? file.size : Math.min(file.size, 1_050_000);
  try {
    prefix = new Uint8Array(await file.slice(0, headerBytes).arrayBuffer());
  } catch (error) {
    throw userFacingImageError(error);
  }
  throwIfAborted(signal);
  const size = dimensions(file.type, prefix);
  if (!size) throw new Error('图片内容损坏、格式声明不一致，或尺寸头无法读取。请重新导出。');
  if (size.width > MAX_INPUT_SIDE || size.height > MAX_INPUT_SIDE || size.width * size.height > MAX_INPUT_PIXELS) {
    throw new Error('图片像素尺寸过大；为避免浏览器内存耗尽，请先缩小到 24 百万像素以内。');
  }
  const orientation = file.type === 'image/jpeg' ? jpegOrientation(prefix) : 1;
  return orientation >= 5
    ? { width: size.height, height: size.width, orientation }
    : { ...size, orientation };
}

function canvasBlob(canvas: HTMLCanvasElement, type: 'image/png' | 'image/jpeg', quality?: number) {
  return new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
}

// For downsampling, use the intrinsic dimensions of the same HTML image
// element as the preview. PNG and WebP metadata support varies by browser.
async function previewSize(file: File, signal?: AbortSignal) {
  throwIfAborted(signal);
  const image = new Image();
  const url = URL.createObjectURL(file);
  let onAbort: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      onAbort = () => reject(signal?.reason ?? abortError());
      signal?.addEventListener('abort', onAbort, { once: true });
      image.onload = () => resolve();
      image.onerror = () => reject(new Error(DECODE_FAILED_MESSAGE));
      image.src = url;
    });
    return { width: image.naturalWidth, height: image.naturalHeight };
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    image.onload = image.onerror = null;
    image.removeAttribute('src');
    URL.revokeObjectURL(url);
  }
}

// Scientific figures are mostly flat color, thin lines and small text, where
// JPEG ringing can blur exactly the details the model is asked to read. Keep a
// PNG lossless when the re-encoded image fits the upload budget, and fall
// back to JPEG only when it does not.
const JPEG_QUALITIES = [0.9, 0.84, 0.78, 0.7];

export async function prepareFigure(file: File, signal?: AbortSignal): Promise<PreparedFigure> {
  const inspected = await inspectFigure(file, signal);
  let originalWidth = inspected.width;
  let originalHeight = inspected.height;
  const initialScale = Math.min(1, TARGET_SIDE / Math.max(originalWidth, originalHeight));
  let bitmap: ImageBitmap | null = null;
  try {
    // A smaller image needs no explicit resize. Decoding at its intrinsic
    // aspect ratio lets us read back the actual displayed orientation.
    if (initialScale < 1 && file.type !== 'image/jpeg') {
      const size = await previewSize(file, signal);
      const same = size.width === originalWidth && size.height === originalHeight;
      const swapped = size.width === originalHeight && size.height === originalWidth;
      if (!same && !swapped) throw new Error('浏览器读取的图片尺寸与文件头不一致，请重新导出图片。');
      ({ width: originalWidth, height: originalHeight } = size);
    }
    let width = Math.max(1, Math.round(originalWidth * initialScale));
    let height = Math.max(1, Math.round(originalHeight * initialScale));
    throwIfAborted(signal);
    try {
      bitmap = await createImageBitmap(file, {
        imageOrientation: 'from-image',
        ...(initialScale < 1 && originalWidth >= originalHeight ? { resizeWidth: width } : {}),
        ...(initialScale < 1 && originalWidth < originalHeight ? { resizeHeight: height } : {}),
        resizeQuality: 'high',
      });
    } catch {
      throwIfAborted(signal);
      if (Math.max(originalWidth, originalHeight) > TARGET_SIDE) {
        // Browsers report corrupt data and allocation failures alike, so do
        // not claim to know which one happened.
        throw new Error('浏览器无法解码或降采样这张图片（文件可能已损坏，或图片过大），请重新导出或将最长边缩小到 2800 px 后重试。');
      }
      try {
        bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      } catch {
        bitmap = await createImageBitmap(file);
      }
    }
    throwIfAborted(signal);
    if (initialScale === 1 && file.type !== 'image/jpeg' && bitmap.width === originalHeight && bitmap.height === originalWidth) {
      width = originalWidth = bitmap.width;
      height = originalHeight = bitmap.height;
    }
    // Browsers can round the implicitly scaled short edge one pixel differently.
    const rounding = initialScale < 1 ? 1 : 0;
    if (Math.abs(bitmap.width - width) > rounding || Math.abs(bitmap.height - height) > rounding) {
      throw new Error('浏览器未按图片朝向和目标尺寸解码；请先导出已应用旋转的 PNG 或 JPG 后重试。');
    }
    for (let sizeAttempt = 0; sizeAttempt < 3; sizeAttempt += 1) {
      throwIfAborted(signal);
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d', { alpha: false });
      if (!context) throw new Error('浏览器无法创建图片处理画布。');
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, width, height);
      context.drawImage(bitmap, 0, 0, width, height);
      const attempts: Array<{ type: 'image/png' | 'image/jpeg'; quality?: number }> = [
        ...(file.type === 'image/png' ? [{ type: 'image/png' as const }] : []),
        ...JPEG_QUALITIES.map((quality) => ({ type: 'image/jpeg' as const, quality })),
      ];
      for (const attempt of attempts) {
        const blob = await canvasBlob(canvas, attempt.type, attempt.quality);
        throwIfAborted(signal);
        if (!blob) throw new Error('图片重编码失败。');
        if (blob.size <= TARGET_BYTES) {
          return {
            dataUrl: await fileToDataUrl(blob, signal),
            width,
            height,
            originalWidth,
            originalHeight,
            bytes: blob.size,
            optimized: true,
          };
        }
      }
      width = Math.max(1, Math.round(width * 0.82));
      height = Math.max(1, Math.round(height * 0.82));
    }
    throw new Error('图片重编码后仍超过 4.5 MB，请先裁剪空白区域或降低原图尺寸。');
  } catch (error) {
    throw userFacingImageError(error);
  } finally {
    bitmap?.close();
  }
}
