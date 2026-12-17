/*
Copyright 2026 DoorDash, Inc.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

/**
 * Minimal, dependency-free PNG and ICNS writers (and readers for tests) for
 * the icon pipeline. PNGs are 8-bit RGBA with no ancillary chunks, so only the
 * DEFLATE encoding can vary between zlib builds for the same pixels.
 */

import zlib from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** Encodes 8-bit straight-alpha RGBA as a PNG with no timestamps or metadata. */
export function encodePng(width, height, rgba, level = 9) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    // Filter "Up" on every row: deterministic and compact for flat tiles.
    raw[y * (stride + 1)] = 2;
    for (let x = 0; x < stride; x++) {
      const above = y === 0 ? 0 : rgba[(y - 1) * stride + x];
      raw[y * (stride + 1) + 1 + x] = (rgba[y * stride + x] - above) & 0xff;
    }
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw, { level })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Width and height from a PNG's IHDR, validating the signature. */
export function pngSize(buffer) {
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('not a PNG');
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

/** Decodes 8-bit RGBA, non-interlaced PNGs (any filter) to straight RGBA. */
export function decodePng(buffer) {
  const { width, height } = pngSize(buffer);
  let offset = 8;
  const data = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const body = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR' && (body[8] !== 8 || body[9] !== 6 || body[12] !== 0)) {
      throw new Error('unsupported PNG layout');
    }
    if (type === 'IDAT') data.push(body);
    offset += 12 + length;
  }
  const raw = zlib.inflateSync(Buffer.concat(data));
  const stride = width * 4;
  const rgba = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const value = raw[y * (stride + 1) + 1 + x];
      const left = x >= 4 ? rgba[y * stride + x - 4] : 0;
      const up = y > 0 ? rgba[(y - 1) * stride + x] : 0;
      const upLeft = x >= 4 && y > 0 ? rgba[(y - 1) * stride + x - 4] : 0;
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        predicted = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      rgba[y * stride + x] = (value + predicted) & 0xff;
    }
  }
  return { width, height, rgba };
}

/** Assembles an ICNS container from PNG payloads keyed by element type. */
export function buildIcns(entries) {
  const elements = entries.map(({ type, png }) => {
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii');
    head.writeUInt32BE(png.length + 8, 4);
    return Buffer.concat([head, png]);
  });
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'ascii');
  head.writeUInt32BE(8 + elements.reduce((sum, element) => sum + element.length, 0), 4);
  return Buffer.concat([head, ...elements]);
}

/** The elements of an ICNS container, validating its declared lengths. */
export function parseIcns(buffer) {
  if (buffer.toString('ascii', 0, 4) !== 'icns') throw new Error('not an ICNS file');
  if (buffer.readUInt32BE(4) !== buffer.length) throw new Error('ICNS length mismatch');
  const entries = [];
  let offset = 8;
  while (offset < buffer.length) {
    const type = buffer.toString('ascii', offset, offset + 4);
    const length = buffer.readUInt32BE(offset + 4);
    if (length < 8 || offset + length > buffer.length) throw new Error('ICNS element overruns');
    entries.push({ type, data: buffer.subarray(offset + 8, offset + length) });
    offset += length;
  }
  return entries;
}

// Our writer emits one IDAT immediately after IHDR. Recompress only that
// chunk with the local zlib, preserving every other byte for comparison.
function normalizePng(buffer) {
  const start = PNG_SIGNATURE.length + 12 + 13;
  const length = buffer.readUInt32BE(start);
  const end = start + 12 + length;
  const data = buffer.subarray(start + 8, end - 4);
  if (!chunk('IDAT', data).equals(buffer.subarray(start, end))) {
    throw new Error('invalid IDAT chunk');
  }
  const raw = zlib.inflateSync(data, { maxOutputLength: (1024 * 4 + 1) * 1024 });
  return Buffer.concat([
    buffer.subarray(0, start),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    buffer.subarray(end),
  ]);
}

/** Compare with a fresh local render, allowing only PNG compression differences. */
export function matchesIcon(name, actual, expected) {
  if (actual.equals(expected)) return true;
  try {
    if (name.endsWith('.png')) return normalizePng(actual).equals(expected);
    if (name.endsWith('.icns')) {
      const entries = parseIcns(actual).map(({ type, data }) => ({
        type,
        png: normalizePng(data),
      }));
      return buildIcns(entries).equals(expected);
    }
  } catch {
    // A malformed asset needs regeneration too.
    return false;
  }
  return false;
}
