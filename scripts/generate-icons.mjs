import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const SIZES = [16, 24, 32, 48, 128];
const OUT_DIR = path.resolve(import.meta.dirname, '..', 'public', 'icons');

// Build CRC32 lookup table
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type 0
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0))
  ]);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

// Signed distance to rounded rectangle centered at (cx, cy) with half-extents (hx, hy) and radius r
function sdRoundedBox(px, py, cx, cy, hx, hy, r) {
  const qx = Math.abs(px - cx) - hx + r;
  const qy = Math.abs(py - cy) - hy + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

// Distance to a line segment AB
function distToSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const denom = bax * bax + bay * bay || 1;
  const h = clamp((pax * bax + pay * bay) / denom, 0, 1);
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function samplePixel(nx, ny, size) {
  const px = nx * size;
  const py = ny * size;
  const pad = size * 0.06;
  const half = size * 0.5 - pad;
  const radius = size * 0.24;
  const boxDist = sdRoundedBox(px, py, size * 0.5, size * 0.5, half, half, radius);
  const bgAlpha = 1 - smoothstep(-0.85, 0.85, boxDist);

  if (bgAlpha <= 0.001) {
    return [0, 0, 0, 0];
  }

  // Diagonal Antigravity blue -> indigo -> cyan gradient
  const gradT = clamp(nx * 0.65 + ny * 0.55 - 0.1, 0, 1);
  let r = 37 + (99 - 37) * gradT;   // #2563eb -> #6366f1
  let g = 99 + (102 - 99) * gradT;
  let b = 235 + (241 - 235) * gradT;

  // Subtle cyan highlight at bottom-right
  const glow = Math.exp(-((nx - 0.78) ** 2 + (ny - 0.78) ** 2) * 5.0);
  r = r * (1 - glow * 0.25) + 6 * glow * 0.25;
  g = g * (1 - glow * 0.35) + 182 * glow * 0.35;
  b = b * (1 - glow * 0.2) + 212 * glow * 0.2;

  // Inner highlight rim near top
  const innerRim = Math.exp(-Math.abs(boxDist + 1.1) * 1.4) * (1 - ny * 0.75) * 0.28;
  r += (255 - r) * innerRim;
  g += (255 - g) * innerRim;
  b += (255 - b) * innerRim;

  // Stylized 'A' chevron + sparkle core in normalized coordinates
  const strokeW = Math.max(1.15, size * 0.088);
  const dLeft = distToSegment(px, py, size * 0.5, size * 0.22, size * 0.27, size * 0.76);
  const dRight = distToSegment(px, py, size * 0.5, size * 0.22, size * 0.73, size * 0.76);
  const dBar = distToSegment(px, py, size * 0.35, size * 0.60, size * 0.65, size * 0.60);

  // Small 4-point sparkle at upper-right
  const sx = px - size * 0.75;
  const sy = py - size * 0.27;
  const spR = size * 0.095;
  const dSpark = Math.min(
    Math.hypot(sx, sy * 2.2) - spR * 0.55,
    Math.hypot(sx * 2.2, sy) - spR * 0.55
  );

  const dGlyph = Math.min(dLeft - strokeW * 0.5, dRight - strokeW * 0.5, dBar - strokeW * 0.42);
  const glyphAlpha = 1 - smoothstep(-0.75, 0.75, dGlyph);
  const sparkAlpha = (1 - smoothstep(-0.65, 0.65, dSpark)) * 0.92;
  const fgAlpha = clamp(Math.max(glyphAlpha, sparkAlpha), 0, 1);

  r = r * (1 - fgAlpha) + 255 * fgAlpha;
  g = g * (1 - fgAlpha) + 255 * fgAlpha;
  b = b * (1 - fgAlpha) + 255 * fgAlpha;

  return [
    Math.round(clamp(r, 0, 255)),
    Math.round(clamp(g, 0, 255)),
    Math.round(clamp(b, 0, 255)),
    Math.round(clamp(bgAlpha * 255, 0, 255))
  ];
}

function renderIcon(size) {
  const buf = Buffer.alloc(size * size * 4);
  const subSamples = size <= 32 ? 3 : 2;
  const invTotal = 1 / (subSamples * subSamples);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let sa = 0;
      for (let sy = 0; sy < subSamples; sy++) {
        for (let sx = 0; sx < subSamples; sx++) {
          const nx = (x + (sx + 0.5) / subSamples) / size;
          const ny = (y + (sy + 0.5) / subSamples) / size;
          const [r, g, b, a] = samplePixel(nx, ny, size);
          sr += r;
          sg += g;
          sb += b;
          sa += a;
        }
      }
      const idx = (y * size + x) * 4;
      buf[idx] = Math.round(sr * invTotal);
      buf[idx + 1] = Math.round(sg * invTotal);
      buf[idx + 2] = Math.round(sb * invTotal);
      buf[idx + 3] = Math.round(sa * invTotal);
    }
  }
  return encodePng(size, size, buf);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const png = renderIcon(size);
  const outPath = path.join(OUT_DIR, `icon-${size}.png`);
  fs.writeFileSync(outPath, png);
  console.log(`Generated ${outPath} (${size}x${size}, ${png.length} bytes)`);
}
