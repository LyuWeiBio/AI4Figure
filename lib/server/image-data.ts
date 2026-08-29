export type SupportedImageMime = 'image/png' | 'image/jpeg' | 'image/webp';

export type ValidatedImage = {
  mimeType: SupportedImageMime;
  base64: string;
  dataUrl: string;
  decodedBytes: number;
  width: number;
  height: number;
};

export class ImageInputError extends Error {
  constructor(message: string, readonly status = 400, readonly code = 'IMAGE_INVALID') {
    super(message);
  }
}

function uint16be(bytes: Uint8Array, offset: number) {
  return bytes[offset] * 256 + bytes[offset + 1];
}

function uint16le(bytes: Uint8Array, offset: number) {
  return bytes[offset] + bytes[offset + 1] * 256;
}

function uint24le(bytes: Uint8Array, offset: number) {
  return bytes[offset] + bytes[offset + 1] * 256 + bytes[offset + 2] * 65_536;
}

function uint32be(bytes: Uint8Array, offset: number) {
  return bytes[offset] * 16_777_216 + bytes[offset + 1] * 65_536 + bytes[offset + 2] * 256 + bytes[offset + 3];
}

function jpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1];
    offset += 2;
    if (marker === 0xd8 || marker === 0xd9) continue;
    if (marker === 0xda) break;
    if (offset + 2 > bytes.length) break;
    const length = uint16be(bytes, offset);
    if (length < 2 || offset + length > bytes.length) break;
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      return { height: uint16be(bytes, offset + 3), width: uint16be(bytes, offset + 5) };
    }
    offset += length;
  }
  return null;
}

function imageDimensions(mimeType: SupportedImageMime, bytes: Uint8Array) {
  if (mimeType === 'image/png') {
    const valid = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    return valid && bytes.length >= 24 ? { width: uint32be(bytes, 16), height: uint32be(bytes, 20) } : null;
  }
  if (mimeType === 'image/jpeg') return jpegDimensions(bytes);

  const valid = bytes.length >= 30
    && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF'
    && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP';
  if (!valid) return null;
  const chunk = String.fromCharCode(...bytes.slice(12, 16));
  if (chunk === 'VP8X') return { width: uint24le(bytes, 24) + 1, height: uint24le(bytes, 27) + 1 };
  if (chunk === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
    return { width: uint16le(bytes, 26) & 0x3fff, height: uint16le(bytes, 28) & 0x3fff };
  }
  if (chunk === 'VP8L' && bytes[20] === 0x2f) {
    if ((bytes[24] & 0xe0) !== 0) return null;
    const width = 1 + (((bytes[22] & 0x3f) << 8) | bytes[21]);
    const height = 1 + (((bytes[22] & 0xc0) >> 6) | (bytes[23] << 2) | ((bytes[24] & 0x0f) << 10));
    return { width, height };
  }
  return null;
}

export function parseImageDataUrl(value: string, options?: { maxBytes?: number; maxPixels?: number; maxSide?: number }): ValidatedImage {
  const match = value.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) throw new ImageInputError('图片格式无效，请使用 PNG、JPG 或 WebP。', 415, 'IMAGE_TYPE_UNSUPPORTED');
  const mimeType = match[1] as SupportedImageMime;
  const base64 = match[2];
  if (base64.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)) {
    throw new ImageInputError('图片编码无效，请重新导出截图。');
  }
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const decodedBytes = (base64.length / 4) * 3 - padding;
  const maxBytes = options?.maxBytes ?? 4_800_000;
  if (decodedBytes > maxBytes) throw new ImageInputError('图片处理后仍然过大，请上传更小的截图。', 413, 'IMAGE_TOO_LARGE');

  const prefixLength = Math.min(base64.length, 1_400_000);
  const alignedLength = prefixLength - (prefixLength % 4);
  const prefix = atob(base64.slice(0, alignedLength));
  const bytes = Uint8Array.from(prefix, (character) => character.charCodeAt(0));
  const dimensions = imageDimensions(mimeType, bytes);
  if (!dimensions || !dimensions.width || !dimensions.height) {
    throw new ImageInputError('无法读取图片尺寸或图片内容与声明格式不一致，请重新导出。');
  }
  const maxSide = options?.maxSide ?? 6_000;
  const maxPixels = options?.maxPixels ?? 20_000_000;
  if (dimensions.width > maxSide || dimensions.height > maxSide || dimensions.width * dimensions.height > maxPixels) {
    throw new ImageInputError('图片像素尺寸过大，请先缩小后重试。', 413, 'IMAGE_DIMENSIONS_TOO_LARGE');
  }
  return { mimeType, base64, dataUrl: value, decodedBytes, ...dimensions };
}
