import { deflateSync } from 'zlib';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { resolve } from 'path';

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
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
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter none
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }
  const idat = deflateSync(raw);
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0))
  ]);
}

function drawShieldIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const nx = (x - cx) / (size * 0.44);
      const ny = (y - cy) / (size * 0.44);

      // Rounded square background badge
      const rx = Math.abs(x - cx) / (size * 0.46);
      const ry = Math.abs(y - cy) / (size * 0.46);
      const cornerDist = Math.hypot(Math.max(rx - 0.65, 0), Math.max(ry - 0.65, 0));
      const insideBg = rx <= 1 && ry <= 1 && cornerDist <= 0.35;

      if (!insideBg) {
        rgba[idx + 3] = 0;
        continue;
      }

      // Deep indigo-slate gradient background
      const t = (x + y) / (2 * size);
      let r = Math.round(15 + t * 20);
      let g = Math.round(23 + t * 35);
      let b = Math.round(62 + t * 75);

      // Shield silhouette inside
      const shieldWidth = ny < 0.05 ? 0.68 : Math.max(0, 0.68 * (1 - Math.pow((ny - 0.05) / 0.85, 1.35)));
      const inShield = ny >= -0.72 && ny <= 0.85 && Math.abs(nx) <= shieldWidth;

      if (inShield) {
        const edge = Math.min(
          shieldWidth - Math.abs(nx),
          ny + 0.72,
          0.85 - ny
        );
        if (edge < 0.1) {
          // Cyan-teal shield border
          r = 56;
          g = 189;
          b = 248;
        } else {
          // Inner shield gradient
          r = 30;
          g = 64;
          b = 175;
        }

        // Checkmark / lock accent in center
        const d1 = Math.abs((ny - 0.18) - (nx + 0.05) * 1.0);
        const d2 = Math.abs((ny - 0.18) + (nx + 0.05) * 1.15);
        const onCheck =
          (nx >= -0.32 && nx <= -0.04 && d1 < 0.11) ||
          (nx >= -0.05 && nx <= 0.34 && d2 < 0.11);
        if (onCheck) {
          r = 52;
          g = 211;
          b = 153;
        }
      }

      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = 255;
    }
  }
  return encodePng(size, size, rgba);
}

export function ensureIcons(iconsDir) {
  mkdirSync(iconsDir, { recursive: true });
  for (const size of [16, 48, 128]) {
    const outPath = resolve(iconsDir, `icon${size}.png`);
    if (!existsSync(outPath)) {
      writeFileSync(outPath, drawShieldIcon(size));
    }
  }
}
