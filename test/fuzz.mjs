import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const root = new URL('..', import.meta.url).pathname;
let checks = 0;

function crc32(bytes, start = 0, length = bytes.length - start) {
  let crc = 0xffffffff;
  for (const byte of bytes.subarray(start, start + length)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, body) {
  const out = Buffer.alloc(body.length + 12);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, 'ascii');
  Buffer.from(body).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
  return out;
}

function png(width, height, colourType, rows, extra = []) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    ...extra.map(([type, body]) => chunk(type, body)),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const source = readFileSync(join(root, 'main.ts'), 'utf8');
const start = source.indexOf('function decodePng(');
const end = source.indexOf('\nfunction chunk(', start);
const decoderSource = source.slice(start, end)
  .replace('function decodePng(data: Uint8Array): Image {', 'function decodePng(data) {')
  .replace('let palette: Uint8Array | null', 'let palette')
  .replace('let trns: Uint8Array | null', 'let trns')
  .replace('const idat: Uint8Array[]', 'const idat')
  .replaceAll('palette!', 'palette');
const decode = new Function('crc32', 'inflateSync', 'Buffer', 'Uint8Array', `${decoderSource}; return decodePng;`)(
  crc32,
  inflateSync,
  Buffer,
  Uint8Array,
);
function run(input, expectSuccess, expected) {
  if (expectSuccess) assert.deepEqual(Buffer.from(decode(input).rgba), Buffer.from(expected));
  else assert.throws(() => decode(input), Error);
  checks++;
}

// Eight independent valid cases cover all supported colour types and both tRNS paths.
  const cases = [
    { type: 0, rows: Buffer.from([0, 10, 30, 90, 1, 5, 15, 35]), expected: [10, 30, 90, 5, 20, 55].flatMap(v => [v, v, v, 255]) },
    { type: 2, rows: Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0, 10, 11, 12, 13, 14, 15, 16, 17, 18]), expected: Array.from({ length: 6 }, (_, i) => [i * 3 + 1, i * 3 + 2, i * 3 + 3, 255]).flat() },
    { type: 3, rows: Buffer.from([0, 0, 1, 2, 0, 2, 1, 0]), extra: [['PLTE', Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255])], ['tRNS', Buffer.from([255, 0, 64])]], expected: [0,1,2,2,1,0].flatMap(i => [[255,0,0,255],[0,255,0,0],[0,0,255,64]][i]) },
    { type: 4, rows: Buffer.from([0, 1, 255, 10, 128, 20, 64, 0, 30, 255, 40, 0, 50, 255]), expected: [[1,255],[10,128],[20,64],[30,255],[40,0],[50,255]].flatMap(([v,a]) => [v,v,v,a]) },
    { type: 6, rows: Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 0, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24]), expected: Array.from({ length: 24 }, (_, i) => i + 1) },
    { type: 2, rows: Buffer.from([0, 7, 8, 9, 1, 2, 3, 4, 5, 6, 0, 10, 11, 12, 13, 14, 15, 16, 17, 18]), extra: [['tRNS', Buffer.from([0, 7, 0, 8, 0, 9])]], expected: [7,8,9,0,1,2,3,255,4,5,6,255,10,11,12,255,13,14,15,255,16,17,18,255] },
    { type: 0, rows: Buffer.from([0, 7, 1, 2, 0, 3, 4, 5]), extra: [['tRNS', Buffer.from([0, 7])]], expected: [7,7,7,0,1,1,1,255,2,2,2,255,3,3,3,255,4,4,4,255,5,5,5,255] },
    { type: 6, rows: Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 0, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24]), expected: Array.from({ length: 24 }, (_, i) => i + 1) },
  ];
  for (const item of cases) {
    run(png(3, 2, item.type, item.rows, item.extra ?? []), true, item.expected);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6;
  const valid = png(1, 1, 6, Buffer.from([0, 1, 2, 3, 4]));
  const badCrc = Buffer.from(valid); badCrc[29] ^= 1;
  const invalidFilter = png(1, 1, 6, Buffer.from([5, 1, 2, 3, 4]));
  const tooLarge = Buffer.from(ihdr); tooLarge.writeUInt32BE(1281, 0);
  const header = Buffer.from([137,80,78,71,13,10,26,10]);
  const malformed = [
    ['short signature', Buffer.from([137,80,78])],
    ['signed chunk length loop', Buffer.concat([header, Buffer.from([0x80,0,0,0,73,68,65,84])])],
    ['truncated chunk body', Buffer.concat([header, Buffer.from([0,0,0,20,73,68,65,84,0])])],
    ['oversized dimensions', Buffer.concat([header, chunk('IHDR', tooLarge), chunk('IDAT', deflateSync(Buffer.from([0]))), chunk('IEND', Buffer.alloc(0))])],
    ['bad CRC', badCrc],
    ['invalid row filter', invalidFilter],
    ['unknown critical chunk', Buffer.concat([header, chunk('IHDR', ihdr), chunk('ABCD', Buffer.alloc(0)), chunk('IDAT', deflateSync(Buffer.from([0,1,2,3,4]))), chunk('IEND', Buffer.alloc(0))])],
    ['decompressed size mismatch', png(1, 1, 6, Buffer.from([0,1,2,3,4,5,6,7,8]))],
  ];
  for (const [name, input] of malformed) {
    try { run(input, false); }
    catch (error) { error.message = `${name}: ${error.message}`; throw error; }
  }
console.log(`PASS ${checks}/${checks}: 8 valid decode cases, ${malformed.length} malformed-input cases`);
