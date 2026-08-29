export type VisionProbeAnswer = {
  top_left: 'red' | 'green' | 'blue' | 'yellow';
  bottom_right: 'red' | 'green' | 'blue' | 'yellow';
  center_shape: 'triangle' | 'circle' | 'square';
};

export type VisionProbe = { image: string; answer: VisionProbeAnswer };

const COLORS = {
  red: [226, 62, 54, 255],
  green: [42, 166, 87, 255],
  blue: [52, 101, 214, 255],
  yellow: [244, 196, 48, 255],
} as const;

const COLOR_NAMES = Object.keys(COLORS) as Array<keyof typeof COLORS>;
const SHAPES = ['triangle', 'circle', 'square'] as const;

function randomIndex(length: number) {
  return crypto.getRandomValues(new Uint32Array(1))[0] % length;
}

function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function uint32(value: number) {
  return new Uint8Array([(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]);
}

function concat(parts: Uint8Array[]) {
  const output = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function chunk(type: string, data: Uint8Array) {
  const typeBytes = new TextEncoder().encode(type);
  return concat([uint32(data.length), typeBytes, data, uint32(crc32(concat([typeBytes, data])))]);
}

function adler32(bytes: Uint8Array) {
  let a = 1;
  let b = 0;
  for (const byte of bytes) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// A zlib stream containing one uncompressed DEFLATE block. The probe is tiny,
// so avoiding a runtime compression dependency keeps it portable to Workers.
function deflateStored(bytes: Uint8Array) {
  if (bytes.length > 65_535) throw new Error('Vision probe payload is unexpectedly large.');
  const length = bytes.length;
  return concat([
    new Uint8Array([0x78, 0x01, 0x01, length & 255, length >>> 8, (~length) & 255, ((~length) >>> 8) & 255]),
    bytes,
    uint32(adler32(bytes)),
  ]);
}

function setPixel(pixels: Uint8Array, width: number, x: number, y: number, color: readonly number[]) {
  const offset = (y * width + x) * 4;
  pixels.set(color, offset);
}

function isInsideShape(shape: VisionProbeAnswer['center_shape'], x: number, y: number, center: number) {
  const dx = x - center;
  const dy = y - center;
  if (shape === 'circle') return dx * dx + dy * dy <= 64;
  if (shape === 'square') return Math.abs(dx) <= 7 && Math.abs(dy) <= 7;
  return dy >= -8 && dy <= 8 && Math.abs(dx) <= (dy + 8) / 2;
}

function createProbe(): VisionProbe {
  const width = 48;
  const height = 48;
  const topLeft = COLOR_NAMES[randomIndex(COLOR_NAMES.length)];
  let bottomRight = COLOR_NAMES[randomIndex(COLOR_NAMES.length)];
  if (bottomRight === topLeft) bottomRight = COLOR_NAMES[(COLOR_NAMES.indexOf(bottomRight) + 1) % COLOR_NAMES.length];
  const topRight = COLOR_NAMES[randomIndex(COLOR_NAMES.length)];
  const bottomLeft = COLOR_NAMES[randomIndex(COLOR_NAMES.length)];
  const shape = SHAPES[randomIndex(SHAPES.length)];
  const pixels = new Uint8Array(width * height * 4);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const color = y < height / 2
        ? x < width / 2 ? COLORS[topLeft] : COLORS[topRight]
        : x < width / 2 ? COLORS[bottomLeft] : COLORS[bottomRight];
      setPixel(pixels, width, x, y, color);
      if (isInsideShape(shape, x, y, 23)) setPixel(pixels, width, x, y, [18, 18, 18, 255]);
    }
  }

  // Random border marks make every probe byte-distinct without affecting the
  // three facts the model must read from the image.
  const salt = crypto.getRandomValues(new Uint8Array(12));
  for (let index = 0; index < salt.length; index += 1) {
    setPixel(pixels, width, 2 + index * 3, height - 2, [salt[index], salt[(index + 3) % salt.length], salt[(index + 7) % salt.length], 255]);
  }

  const scanlines = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * (1 + width * 4);
    scanlines[rowOffset] = 0;
    scanlines.set(pixels.subarray(y * width * 4, (y + 1) * width * 4), rowOffset + 1);
  }
  const header = concat([uint32(width), uint32(height), new Uint8Array([8, 6, 0, 0, 0])]);
  const png = concat([
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateStored(scanlines)),
    chunk('IEND', new Uint8Array()),
  ]);
  let binary = '';
  for (let offset = 0; offset < png.length; offset += 8_192) {
    binary += String.fromCharCode(...png.subarray(offset, offset + 8_192));
  }
  return {
    image: btoa(binary),
    answer: { top_left: topLeft, bottom_right: bottomRight, center_shape: shape },
  };
}

export function createVisionProbes(count = 2): VisionProbe[] {
  return Array.from({ length: count }, createProbe);
}
