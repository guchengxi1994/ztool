// 生成托盘图标 assets/tray-icon.png（32x32 圆角方块），零依赖，纯手写 PNG 编码
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SIZE = 32;
const RADIUS = 8;
const COLOR = { r: 0x4f, g: 0x8c, b: 0xff, a: 255 };

// --- PNG 编码 ---
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

// --- 像素：圆角方块 ---
const raw = Buffer.alloc(SIZE * (1 + SIZE * 4)); // 每行前置 filter 字节 0
let off = 0;
for (let y = 0; y < SIZE; y++) {
  raw[off++] = 0;
  for (let x = 0; x < SIZE; x++) {
    // 到圆角矩形内部的距离判断
    const dx = Math.max(RADIUS - x, x - (SIZE - 1 - RADIUS), 0);
    const dy = Math.max(RADIUS - y, y - (SIZE - 1 - RADIUS), 0);
    const inside = dx * dx + dy * dy <= RADIUS * RADIUS || (dx === 0 && dy === 0);
    if (inside) {
      raw[off++] = COLOR.r;
      raw[off++] = COLOR.g;
      raw[off++] = COLOR.b;
      raw[off++] = COLOR.a;
    } else {
      raw[off++] = 0; raw[off++] = 0; raw[off++] = 0; raw[off++] = 0;
    }
  }
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8;  // bit depth
ihdr[9] = 6;  // color type RGBA
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw)),
  chunk('IEND', Buffer.alloc(0)),
]);

const outDir = path.join(root, 'assets');
fs.mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, 'tray-icon.png');
fs.writeFileSync(out, png);
console.log(`已生成 ${out} (${png.length} bytes)`);
