import { photonWasmModule } from '@cf-wasm/photon';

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
  constructor(message: string, readonly status = 400, readonly code = 'IMAGE_INVALID', readonly retryable = false) {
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

function uint32le(bytes: Uint8Array, offset: number) {
  return bytes[offset] + bytes[offset + 1] * 256 + bytes[offset + 2] * 65_536 + bytes[offset + 3] * 16_777_216;
}

const CRC32_TABLE = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc >>> 0;
});

function crc32(bytes: Uint8Array, start: number, end: number) {
  let crc = 0xffffffff;
  for (let index = start; index < end; index += 1) crc = CRC32_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 45 || !signature.every((value, index) => bytes[index] === value)) return null;
  let offset = 8;
  let dimensions: { width: number; height: number } | null = null;
  let sawImageData = false;
  let chunkIndex = 0;
  while (offset + 12 <= bytes.length) {
    const length = uint32be(bytes, offset);
    const typeOffset = offset + 4;
    const dataOffset = offset + 8;
    const dataEnd = dataOffset + length;
    if (!Number.isSafeInteger(dataEnd) || dataEnd + 4 > bytes.length) return null;
    const type = String.fromCharCode(bytes[typeOffset], bytes[typeOffset + 1], bytes[typeOffset + 2], bytes[typeOffset + 3]);
    if (uint32be(bytes, dataEnd) !== crc32(bytes, typeOffset, dataEnd)) return null;
    if (chunkIndex === 0) {
      if (type !== 'IHDR' || length !== 13) return null;
      const width = uint32be(bytes, dataOffset);
      const height = uint32be(bytes, dataOffset + 4);
      const bitDepth = bytes[dataOffset + 8];
      const colorType = bytes[dataOffset + 9];
      const validDepths: Record<number, readonly number[]> = {
        0: [1, 2, 4, 8, 16],
        2: [8, 16],
        3: [1, 2, 4, 8],
        4: [8, 16],
        6: [8, 16],
      };
      if (!width || !height
        || !validDepths[colorType]?.includes(bitDepth)
        || bytes[dataOffset + 10] !== 0
        || bytes[dataOffset + 11] !== 0
        || (bytes[dataOffset + 12] !== 0 && bytes[dataOffset + 12] !== 1)) return null;
      dimensions = { width, height };
    } else if (type === 'IHDR') {
      return null;
    }
    if (type === 'IDAT') sawImageData = sawImageData || length > 0;
    offset = dataEnd + 4;
    chunkIndex += 1;
    if (type === 'IEND') return length === 0 && sawImageData && offset === bytes.length ? dimensions : null;
  }
  return null;
}

function jpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 16
    || bytes[0] !== 0xff || bytes[1] !== 0xd8
    || bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) return null;
  let offset = 2;
  let dimensions: { width: number; height: number } | null = null;
  let sawScan = false;
  while (offset + 4 <= bytes.length - 2) {
    if (bytes[offset] !== 0xff) {
      return null;
    }
    while (offset < bytes.length - 2 && bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset];
    offset += 1;
    if (marker === 0x00 || marker === 0xd9) return null;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length - 2) return null;
    const length = uint16be(bytes, offset);
    if (length < 2 || offset + length > bytes.length - 2) return null;
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      if (length < 8) return null;
      const height = uint16be(bytes, offset + 3);
      const width = uint16be(bytes, offset + 5);
      if (!width || !height || dimensions) return null;
      dimensions = { width, height };
    }
    if (marker === 0xda) {
      sawScan = true;
      offset += length;
      break;
    }
    offset += length;
  }
  return sawScan && dimensions && offset < bytes.length - 2 ? dimensions : null;
}

function webpDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const valid = bytes.length >= 30
    && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF'
    && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP'
    && uint32le(bytes, 4) + 8 === bytes.length;
  if (!valid) return null;
  let offset = 12;
  let canvas: { width: number; height: number } | null = null;
  let frame: { width: number; height: number } | null = null;
  let sawImagePayload = false;
  let firstChunk = true;
  while (offset + 8 <= bytes.length) {
    const chunk = String.fromCharCode(...bytes.slice(offset, offset + 4));
    const length = uint32le(bytes, offset + 4);
    const dataOffset = offset + 8;
    const dataEnd = dataOffset + length;
    const paddedEnd = dataEnd + (length & 1);
    if (!Number.isSafeInteger(dataEnd) || paddedEnd > bytes.length) return null;
    if (length & 1 && bytes[dataEnd] !== 0) return null;
    if (firstChunk && chunk !== 'VP8X' && chunk !== 'VP8 ' && chunk !== 'VP8L') return null;
    if (chunk === 'VP8X') {
      if (!firstChunk || length !== 10
        || (bytes[dataOffset] & 0xc1) !== 0
        || (bytes[dataOffset] & 0x02) !== 0
        || bytes[dataOffset + 1] !== 0 || bytes[dataOffset + 2] !== 0 || bytes[dataOffset + 3] !== 0) return null;
      canvas = { width: uint24le(bytes, dataOffset + 4) + 1, height: uint24le(bytes, dataOffset + 7) + 1 };
    } else if (chunk === 'VP8 ') {
      if (length < 10 || bytes[dataOffset + 3] !== 0x9d || bytes[dataOffset + 4] !== 0x01 || bytes[dataOffset + 5] !== 0x2a) return null;
      const nextFrame = { width: uint16le(bytes, dataOffset + 6) & 0x3fff, height: uint16le(bytes, dataOffset + 8) & 0x3fff };
      if (!nextFrame.width || !nextFrame.height || frame) return null;
      frame = nextFrame;
      sawImagePayload = true;
    } else if (chunk === 'VP8L') {
      if (length < 5 || bytes[dataOffset] !== 0x2f || (bytes[dataOffset + 4] & 0xe0) !== 0) return null;
      const nextFrame = {
        width: 1 + (((bytes[dataOffset + 2] & 0x3f) << 8) | bytes[dataOffset + 1]),
        height: 1 + (((bytes[dataOffset + 2] & 0xc0) >> 6) | (bytes[dataOffset + 3] << 2) | ((bytes[dataOffset + 4] & 0x0f) << 10)),
      };
      if (frame) return null;
      frame = nextFrame;
      sawImagePayload = true;
    } else if (chunk === 'ANMF') {
      // Animated frame payloads contain a nested chunk stream. Reject them at
      // this boundary rather than pretending a top-level length check proves
      // that every nested image is decodable; the browser path re-encodes
      // uploads to a static JPEG before they reach this parser.
      return null;
    }
    offset = paddedEnd;
    firstChunk = false;
  }
  if (offset !== bytes.length || !frame || !sawImagePayload) return null;
  if (canvas && (canvas.width !== frame.width || canvas.height !== frame.height)) return null;
  return canvas || frame;
}

function imageDimensions(mimeType: SupportedImageMime, bytes: Uint8Array) {
  if (mimeType === 'image/png') return pngDimensions(bytes);
  if (mimeType === 'image/jpeg') return jpegDimensions(bytes);
  return webpDimensions(bytes);
}

type PhotonDecoderExports = {
  memory: WebAssembly.Memory;
  __wbindgen_externrefs: WebAssembly.Table;
  __wbindgen_start(): void;
  __wbindgen_malloc(size: number, align: number): number;
  photonimage_new_from_byteslice(pointer: number, length: number): number;
  photonimage_get_width(image: number): number;
  photonimage_get_height(image: number): number;
  __wbg_photonimage_free(image: number, flags: number): void;
};

function createPhotonDecoder() {
  const instance: { exports?: PhotonDecoderExports } = {};
  const imports: Record<string, Record<string, (...args: unknown[]) => unknown>> = {};
  for (const entry of WebAssembly.Module.imports(photonWasmModule)) {
    // Byte decoding never touches the DOM, canvas or console bindings; if it
    // ever did, failing the decode is the safe outcome.
    (imports[entry.module] ??= {})[entry.name] = () => {
      throw new Error(`Photon import ${entry.name} is unavailable during validation.`);
    };
  }
  for (const bindings of Object.values(imports)) {
    if (!('__wbindgen_init_externref_table' in bindings)) continue;
    bindings.__wbindgen_init_externref_table = () => {
      const table = instance.exports!.__wbindgen_externrefs;
      const offset = table.grow(4);
      table.set(0, undefined);
      table.set(offset, undefined);
      table.set(offset + 1, null);
      table.set(offset + 2, true);
      table.set(offset + 3, false);
    };
  }
  const exports = new WebAssembly.Instance(photonWasmModule, imports as WebAssembly.Imports).exports as unknown as PhotonDecoderExports;
  instance.exports = exports;
  exports.__wbindgen_start();
  return exports;
}

// Photon's decoder panics on corrupt payloads, and a WASM trap never unwinds:
// the input buffer, decoder allocations and shadow stack of that instance leak
// for good. In the package's single shared instance a few thousand malformed
// uploads would exhaust it and break every later decode, valid images
// included. Decoding therefore uses a private instance of the precompiled
// module that is kept only after a clean decode and dropped after any failure,
// so a trap can only ever fail its own upload.
let reusableDecoder: PhotonDecoderExports | null = null;

function decodedImageDimensions(bytes: Uint8Array) {
  let decoder = reusableDecoder;
  reusableDecoder = null;
  if (!decoder) {
    try {
      decoder = createPhotonDecoder();
    } catch {
      // Instantiation fails only for server-side reasons (for example an
      // address-space limit), never because of the upload itself.
      throw new ImageInputError('服务器暂时无法校验图片，请稍后重试。', 503, 'IMAGE_DECODER_UNAVAILABLE', true);
    }
  }
  try {
    // Header/container checks bound memory before the WASM codec runs. Decoding
    // forces the compressed payload through the codec, so a forged but
    // well-shaped IDAT, JPEG scan, or VP8 bitstream cannot reach a provider.
    const pointer = decoder.__wbindgen_malloc(bytes.length, 1);
    new Uint8Array(decoder.memory.buffer, pointer, bytes.length).set(bytes);
    // The decoder takes ownership of the input buffer.
    const image = decoder.photonimage_new_from_byteslice(pointer, bytes.length);
    const dimensions = { width: decoder.photonimage_get_width(image) >>> 0, height: decoder.photonimage_get_height(image) >>> 0 };
    decoder.__wbg_photonimage_free(image, 0);
    reusableDecoder = decoder;
    return dimensions;
  } catch {
    return null;
  }
}

export function parseImageDataUrl(value: string, options?: { maxBytes?: number; maxPixels?: number; maxSide?: number }): ValidatedImage {
  const match = value.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) throw new ImageInputError('图片格式无效，请使用 PNG、JPG 或 WebP。', 415, 'IMAGE_TYPE_UNSUPPORTED');
  const mimeType = match[1] as SupportedImageMime;
  const base64 = match[2];
  // Keep this check linear: a grouped `(?:...{4})*` pattern overflows V8's
  // regexp backtracking stack on multi-megabyte uploads.
  if (base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
    throw new ImageInputError('图片编码无效，请重新导出截图。');
  }
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const decodedBytes = (base64.length / 4) * 3 - padding;
  const maxBytes = options?.maxBytes ?? 4_800_000;
  if (decodedBytes > maxBytes) throw new ImageInputError('图片处理后仍然过大，请上传更小的截图。', 413, 'IMAGE_TOO_LARGE');

  // The grammar and decoded size have already been checked. Use Node's native
  // decoder, with a preallocated byte array on runtimes without Buffer.
  let bytes: Uint8Array;
  if (typeof Buffer !== 'undefined') {
    bytes = Buffer.from(base64, 'base64');
  } else {
    const decoded = atob(base64);
    bytes = new Uint8Array(decoded.length);
    for (let index = 0; index < decoded.length; index++) bytes[index] = decoded.charCodeAt(index);
  }
  if (bytes.length !== decodedBytes) throw new ImageInputError('图片编码长度无效，请重新导出截图。');
  const dimensions = imageDimensions(mimeType, bytes);
  if (!dimensions || !dimensions.width || !dimensions.height) {
    throw new ImageInputError('无法读取图片尺寸或图片内容与声明格式不一致，请重新导出。');
  }
  const maxSide = options?.maxSide ?? 6_000;
  // The decoder materializes RGBA pixels. Keep the default safely below the
  // 128 MiB class of Worker memory ceilings; the browser pipeline already
  // downsamples normal uploads to at most 2800 px on the longest side.
  const maxPixels = options?.maxPixels ?? 12_000_000;
  if (dimensions.width > maxSide || dimensions.height > maxSide || dimensions.width * dimensions.height > maxPixels) {
    throw new ImageInputError('图片像素尺寸过大，请先缩小后重试。', 413, 'IMAGE_DIMENSIONS_TOO_LARGE');
  }
  const decodedDimensions = decodedImageDimensions(bytes);
  if (!decodedDimensions
    || decodedDimensions.width !== dimensions.width
    || decodedDimensions.height !== dimensions.height) {
    throw new ImageInputError('图片压缩数据损坏或尺寸信息不一致，请重新导出。', 400, 'IMAGE_DECODE_FAILED');
  }
  return { mimeType, base64, dataUrl: value, decodedBytes, ...decodedDimensions };
}
