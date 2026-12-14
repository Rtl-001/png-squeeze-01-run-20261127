// PNG squeezer: decode each stored screenshot, try the lossless layouts that fit
// (palette, grey, grey+alpha, RGB, RGBA, RGB+tRNS), filter each row with the
// filter whose signed bytes have the smallest absolute sum, deflate at level 9,
// and keep the smallest result.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const crcTable = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c;
}
function crc32(buf: Uint8Array, start: number, len: number): number {
  let c = 0xffffffff;
  for (let i = start; i < start + len; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

interface Image {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function decodePng(data: Uint8Array): Image {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  if (data.length < sig.length) throw new Error('truncated PNG signature');
  for (let i = 0; i < 8; i++) if (data[i] !== sig[i]) throw new Error('bad PNG signature');
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatLength = 0;
  let sawIHDR = false;
  let sawIDAT = false;
  let endedIDAT = false;
  let sawIEND = false;
  while (pos + 12 <= data.length) {
    const len = data[pos] * 0x1000000 + (data[pos + 1] << 16) + (data[pos + 2] << 8) + data[pos + 3];
    if (len > data.length - pos - 12) throw new Error('truncated PNG chunk');
    const type = String.fromCharCode(data[pos + 4], data[pos + 5], data[pos + 6], data[pos + 7]);
    const body = data.subarray(pos + 8, pos + 8 + len);
    const expectedCrc = data[pos + 8 + len] * 0x1000000 + (data[pos + 9 + len] << 16) + (data[pos + 10 + len] << 8) + data[pos + 11 + len];
    if (crc32(data, pos + 4, 4 + len) !== expectedCrc) throw new Error('bad PNG chunk CRC');
    if (!sawIHDR && type !== 'IHDR') throw new Error('IHDR must be first');
    if (sawIDAT && type !== 'IDAT') endedIDAT = true;
    if (type === 'IHDR') {
      if (sawIHDR || len !== 13) throw new Error('invalid IHDR');
      width = body[0] * 0x1000000 + (body[1] << 16) + (body[2] << 8) + body[3];
      height = body[4] * 0x1000000 + (body[5] << 16) + (body[6] << 8) + body[7];
      bitDepth = body[8];
      colourType = body[9];
      if (width < 1 || width > 1280 || height < 1 || height > 720) throw new Error('PNG dimensions exceed 1280x720');
      if (bitDepth !== 8 || ![0, 2, 3, 4, 6].includes(colourType) || body[10] !== 0 || body[11] !== 0 || body[12] !== 0) {
        throw new Error('unsupported PNG format');
      }
      sawIHDR = true;
    } else if (type === 'PLTE') {
      if (palette || sawIDAT || len < 3 || len > 768 || len % 3 !== 0) throw new Error('invalid PLTE');
      palette = body;
    } else if (type === 'tRNS') {
      if (trns || sawIDAT) throw new Error('invalid tRNS placement');
      trns = body;
    } else if (type === 'IDAT') {
      if (endedIDAT) throw new Error('non-consecutive IDAT chunks');
      sawIDAT = true;
      idatLength += len;
      idat.push(body);
    } else if (type === 'IEND') {
      if (len !== 0 || !sawIDAT) throw new Error('invalid IEND');
      sawIEND = true;
      pos += 12;
      break;
    } else if ((data[pos + 4] & 0x20) === 0) {
      throw new Error('unknown critical PNG chunk');
    }
    pos += 12 + len;
  }
  if (!sawIEND || pos !== data.length) throw new Error('missing IEND or trailing PNG data');
  if (colourType === 3 && !palette) throw new Error('indexed PNG is missing PLTE');
  if (palette && colourType === 3 && trns && trns.length > palette.length / 3) throw new Error('invalid indexed tRNS');
  if (trns && ((colourType === 0 && trns.length !== 2) || (colourType === 2 && trns.length !== 6) || ![0, 2, 3].includes(colourType))) {
    throw new Error('invalid tRNS');
  }
  const channels = colourType === 0 || colourType === 3 ? 1 : colourType === 2 ? 3 : colourType === 4 ? 2 : 4;
  const stride = width * channels;
  const expectedRawLength = height * (stride + 1);
  if (idatLength === 0) throw new Error('empty IDAT');
  const raw = inflateSync(Buffer.concat(idat.map((b) => Buffer.from(b))), { maxOutputLength: expectedRawLength + 1 });
  if (raw.length !== expectedRawLength) throw new Error('invalid PNG image data length');
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const rowOff = y * (stride + 1);
    const filter = raw[rowOff];
    if (filter > 4) throw new Error('invalid PNG row filter');
    const src = raw.subarray(rowOff + 1, rowOff + 1 + stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? cur[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v = src[x];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
      }
      cur[x] = v;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (colourType === 6) {
        rgba.set(cur.subarray(x * 4, x * 4 + 4), o);
      } else if (colourType === 2) {
        rgba[o] = cur[x * 3];
        rgba[o + 1] = cur[x * 3 + 1];
        rgba[o + 2] = cur[x * 3 + 2];
        rgba[o + 3] = trns && trns[0] === 0 && trns[2] === 0 && trns[4] === 0 &&
          cur[x * 3] === trns[1] && cur[x * 3 + 1] === trns[3] && cur[x * 3 + 2] === trns[5] ? 0 : 255;
      } else if (colourType === 0) {
        rgba[o] = rgba[o + 1] = rgba[o + 2] = cur[x];
        rgba[o + 3] = trns && trns[0] === 0 && cur[x] === trns[1] ? 0 : 255;
      } else if (colourType === 4) {
        rgba[o] = rgba[o + 1] = rgba[o + 2] = cur[x * 2];
        rgba[o + 3] = cur[x * 2 + 1];
      } else {
        const idx = cur[x];
        if (idx >= palette!.length / 3) throw new Error('palette index out of range');
        rgba[o] = palette![idx * 3];
        rgba[o + 1] = palette![idx * 3 + 1];
        rgba[o + 2] = palette![idx * 3 + 2];
        rgba[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    prev.set(cur);
  }
  return { width, height, rgba };
}

function chunk(type: string, body: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, 'ascii');
  out.set(body, 8);
  out.writeUInt32BE(crc32(out, 4, 4 + body.length), 8 + body.length);
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

// Filter every row. Mode 'msad' picks per row the filter with the smallest
// sum of absolute signed filtered bytes; mode 'entropy' picks the filter
// whose filtered bytes have the lowest histogram entropy.
function filterRows(rows: Uint8Array, width: number, height: number, bpp: number, mode: string): Buffer {
  const stride = width * bpp;
  const out = Buffer.alloc(height * (stride + 1));
  const cand = new Uint8Array(stride);
  const hist = new Int32Array(256);
  for (let y = 0; y < height; y++) {
    const row = rows.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? rows.subarray((y - 1) * stride, y * stride) : null;
    let bestFilter = 0;
    let bestScore = Infinity;
    let best: Uint8Array | null = null;
    const fixed = mode.startsWith('fixed') ? Number(mode[5]) : -1;
    const filters = fixed >= 0 ? [fixed] : [0, 1, 2, 3, 4];
    for (const f of filters) {
      let score = 0;
      if (mode === 'entropy') hist.fill(0);
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? row[x - bpp] : 0;
        const b = prev ? prev[x] : 0;
        const c = prev && x >= bpp ? prev[x - bpp] : 0;
        let pred = 0;
        if (f === 1) pred = a;
        else if (f === 2) pred = b;
        else if (f === 3) pred = (a + b) >> 1;
        else if (f === 4) pred = paeth(a, b, c);
        const v = (row[x] - pred) & 0xff;
        cand[x] = v;
        if (mode === 'entropy') hist[v]++;
        else if (mode === 'msad') {
          score += v < 128 ? v : 256 - v;
          if (score >= bestScore) break;
        }
      }
      if (mode === 'entropy') {
        let s = 0;
        for (let i = 0; i < 256; i++) if (hist[i] > 0) s += hist[i] * Math.log2(hist[i]);
        score = -s;
      } else if (mode === 'pairs') {
        const seenPairs = new Set<number>();
        for (let x = 1; x < stride; x++) seenPairs.add((cand[x - 1] << 8) | cand[x]);
        score = seenPairs.size;
      }
      if (score < bestScore) {
        bestScore = score;
        bestFilter = f;
        best = Uint8Array.from(cand);
      }
    }
    const o = y * (stride + 1);
    out[o] = bestFilter;
    out.set(best!, o + 1);
  }
  return out;
}

interface Layout {
  colourType: number;
  bpp: number;
  rows: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
}

// ---- Optimal-parse deflate (zopfli-style), written for this entry ----

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenCodeOf(len: number): number {
  for (let c = 28; c >= 0; c--) if (len >= LEN_BASE[c]) return c;
  return 0;
}
function distCodeOf(dist: number): number {
  for (let c = 29; c >= 0; c--) if (dist >= DIST_BASE[c]) return c;
  return 0;
}

const DIST_EXTRA_BY_DIST = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) DIST_EXTRA_BY_DIST[d] = DIST_EXTRA[distCodeOf(d)];

// Length-limited Huffman code lengths by package-merge.
function huffmanLengths(freq: ArrayLike<number>, maxBits: number): number[] {
  const n = freq.length;
  const lengths = new Array<number>(n).fill(0);
  const symbols: { w: number; syms: number[] }[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) symbols.push({ w: freq[i], syms: [i] });
  if (symbols.length === 0) return lengths;
  if (symbols.length === 1) {
    lengths[symbols[0].syms[0]] = 1;
    return lengths;
  }
  symbols.sort((a, b) => a.w - b.w);
  let list = symbols;
  for (let iter = 0; iter < maxBits - 1; iter++) {
    const packaged: { w: number; syms: number[] }[] = [];
    for (let i = 0; i + 1 < list.length; i += 2) {
      packaged.push({ w: list[i].w + list[i + 1].w, syms: list[i].syms.concat(list[i + 1].syms) });
    }
    const merged: { w: number; syms: number[] }[] = [];
    let a = 0;
    let b = 0;
    while (a < packaged.length || b < symbols.length) {
      if (b >= symbols.length || (a < packaged.length && packaged[a].w <= symbols[b].w)) merged.push(packaged[a++]);
      else merged.push(symbols[b++]);
    }
    list = merged;
  }
  const take = 2 * symbols.length - 2;
  for (let i = 0; i < take && i < list.length; i++) {
    for (const s of list[i].syms) lengths[s]++;
  }
  return lengths;
}

function canonicalCodes(lengths: number[]): Int32Array {
  const maxBits = Math.max(...lengths, 1);
  const blCount = new Array<number>(maxBits + 1).fill(0);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const next = new Array<number>(maxBits + 1).fill(0);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    next[bits] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) codes[i] = next[lengths[i]]++;
  }
  return codes;
}

function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>= 1;
  }
  return r;
}

class BitWriter {
  bytes: number[] = [];
  acc = 0;
  accBits = 0;
  write(value: number, count: number): void {
    this.acc |= value << this.accBits;
    this.accBits += count;
    while (this.accBits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.accBits -= 8;
    }
  }
  writeCode(code: number, len: number): void {
    this.write(reverseBits(code, len), len);
  }
  finish(): Buffer {
    if (this.accBits > 0) this.bytes.push(this.acc & 0xff);
    return Buffer.from(this.bytes);
  }
}

function findMatches(data: Uint8Array): { len: Uint16Array; dist: Int32Array; len2: Uint16Array; dist2: Int32Array; len3: Uint16Array; dist3: Int32Array } {
  const n = data.length;
  const len = new Uint16Array(n);
  const dist = new Int32Array(n);
  const len2 = new Uint16Array(n);
  const dist2 = new Int32Array(n);
  const len3 = new Uint16Array(n);
  const dist3 = new Int32Array(n);
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    if (i + 2 < n) {
      const v = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
      const h = ((v >> 4) ^ v) & 0x7fff;
      let cand = head[h];
      let best = 0;
      let bestDist = 0;
      let near = 0;
      let nearDist = 0;
      let nearScore = -Infinity;
      let mid = 0;
      let midDist = 0;
      let steps = 0;
      const maxL = Math.min(258, n - i);
      while (cand >= 0 && i - cand <= 32768 && steps < 40) {
        if (data[cand + best] === data[i + best] || near === 0) {
          let l = 0;
          while (l < maxL && data[cand + l] === data[i + l]) l++;
          if (l >= 3) {
            const d = i - cand;
            const score = l * 4 - (5 + DIST_EXTRA_BY_DIST[d]);
            if (score > nearScore) {
              nearScore = score;
              near = l;
              nearDist = d;
            }
            if (d <= 4096 && l > mid) {
              mid = l;
              midDist = d;
            }
            if (l > best) {
              best = l;
              bestDist = d;
              if (l >= 96) break;
            }
          }
        }
        cand = prev[cand];
        steps++;
      }
      len[i] = best;
      dist[i] = bestDist;
      len2[i] = near;
      dist2[i] = nearDist;
      len3[i] = mid;
      dist3[i] = midDist;
      prev[i] = head[h];
      head[h] = i;
    }
  }
  return { len, dist, len2, dist2, len3, dist3 };
}

interface Token {
  pos: number;
  len: number; // 0 = literal
  dist: number;
}

function parseOptimal(
  data: Uint8Array,
  matchLen: Uint16Array,
  matchDist: Int32Array,
  matchLen2: Uint16Array,
  matchDist2: Int32Array,
  matchLen3: Uint16Array,
  matchDist3: Int32Array,
  litCost: Float64Array,
  lenCost: Float64Array,
  distCost: Float64Array,
): Token[] {
  const n = data.length;
  const dp = new Float64Array(n + 1);
  const choice = new Uint16Array(n);
  const choiceDist = new Int32Array(n);
  dp[n] = 0;
  for (let i = n - 1; i >= 0; i--) {
    let best = litCost[data[i]] + dp[i + 1];
    let bestLen = 0;
    let bestDist = 0;
    const tryMatch = (ml: number, md: number) => {
      if (ml < 3) return;
      const dc = distCost[md];
      const tryLen = (L: number) => {
        if (L < 3 || L > ml) return;
        const c = lenCost[L] + dc + dp[i + L];
        if (c < best) {
          best = c;
          bestLen = L;
          bestDist = md;
        }
      };
      const upto = Math.min(ml, 10);
      for (let L = 3; L <= upto; L++) tryLen(L);
      for (let c = 8; c < 29; c++) tryLen(LEN_BASE[c]);
      tryLen(ml);
    };
    tryMatch(matchLen[i], matchDist[i]);
    if (matchDist2[i] !== matchDist[i]) tryMatch(matchLen2[i], matchDist2[i]);
    if (matchDist3[i] !== matchDist[i] && matchDist3[i] !== matchDist2[i]) tryMatch(matchLen3[i], matchDist3[i]);
    dp[i] = best;
    choice[i] = bestLen;
    choiceDist[i] = bestDist;
  }
  const tokens: Token[] = [];
  let i = 0;
  while (i < n) {
    const L = choice[i];
    if (L >= 3) {
      tokens.push({ pos: i, len: L, dist: choiceDist[i] });
      i += L;
    } else {
      tokens.push({ pos: i, len: 0, dist: 0 });
      i += 1;
    }
  }
  return tokens;
}

function tokenFreqs(tokens: Token[], data: Uint8Array): { lit: number[]; dist: number[] } {
  const lit = new Array<number>(288).fill(0);
  const dist = new Array<number>(30).fill(0);
  lit[256] = 1;
  for (const t of tokens) {
    if (t.len === 0) lit[data[t.pos]]++;
    else {
      lit[257 + lenCodeOf(t.len)]++;
      dist[distCodeOf(t.dist)]++;
    }
  }
  return { lit, dist };
}

function emitBlock(bw: BitWriter, tokens: Token[], data: Uint8Array, isFinal: boolean): void {
  const { lit, dist } = tokenFreqs(tokens, data);
  if (dist.every((d) => d === 0)) dist[0] = 1;
  const litLen = huffmanLengths(lit, 15);
  const distLen = huffmanLengths(dist, 15);
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  let hlit = 29;
  while (hlit > 0 && litLen[256 + hlit] === 0) hlit--;
  let hdist = 29;
  while (hdist > 0 && distLen[hdist] === 0) hdist--;
  const seq: number[] = [];
  for (let i = 0; i <= 256 + hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i <= hdist; i++) seq.push(distLen[i]);
  // RLE the length sequence.
  const rle: { sym: number; extra: number; extraBits: number }[] = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        rle.push({ sym: 18, extra: take - 11, extraBits: 7 });
        left -= take;
      }
      if (left >= 3) {
        rle.push({ sym: 17, extra: left - 3, extraBits: 3 });
        left = 0;
      }
      while (left-- > 0) rle.push({ sym: 0, extra: 0, extraBits: 0 });
    } else {
      rle.push({ sym: v, extra: 0, extraBits: 0 });
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        rle.push({ sym: 16, extra: take - 3, extraBits: 2 });
        left -= take;
      }
      while (left-- > 0) rle.push({ sym: v, extra: 0, extraBits: 0 });
    }
    i += run;
  }
  const clFreq = new Array<number>(19).fill(0);
  for (const r of rle) clFreq[r.sym]++;
  const clLen = huffmanLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLen);
  const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 18;
  while (hclen > 3 && clLen[order[hclen]] === 0) hclen--;

  bw.write(isFinal ? 1 : 0, 1);
  bw.write(2, 2);
  bw.write(hlit, 5);
  bw.write(hdist, 5);
  bw.write(hclen - 3, 4);
  for (let k = 0; k <= hclen; k++) bw.write(clLen[order[k]], 3);
  for (const r of rle) {
    bw.writeCode(clCodes[r.sym], clLen[r.sym]);
    if (r.extraBits > 0) bw.write(r.extra, r.extraBits);
  }
  for (const t of tokens) {
    if (t.len === 0) {
      const s = data[t.pos];
      bw.writeCode(litCodes[s], litLen[s]);
    } else {
      const lc = lenCodeOf(t.len);
      bw.writeCode(litCodes[257 + lc], litLen[257 + lc]);
      if (LEN_EXTRA[lc] > 0) bw.write(t.len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distCodeOf(t.dist);
      bw.writeCode(distCodes[dc], distLen[dc]);
      if (DIST_EXTRA[dc] > 0) bw.write(t.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  bw.writeCode(litCodes[256], litLen[256]);
}

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function deflateOptimal(data: Buffer): Buffer {
  const { len: matchLen, dist: matchDist, len2: matchLen2, dist2: matchDist2, len3: matchLen3, dist3: matchDist3 } = findMatches(data);
  const n = data.length;
  const byteFreq = new Float64Array(256);
  for (let i = 0; i < n; i++) byteFreq[data[i]]++;
  const litCost = new Float64Array(256);
  for (let b = 0; b < 256; b++) litCost[b] = byteFreq[b] > 0 ? Math.max(1, -Math.log2(byteFreq[b] / n)) : 16;
  let lenCost = new Float64Array(259);
  let distCost = new Float64Array(32769);
  for (let L = 3; L <= 258; L++) lenCost[L] = 8 + LEN_EXTRA[lenCodeOf(L)];
  for (let d = 1; d <= 32768; d++) distCost[d] = 8 + DIST_EXTRA[distCodeOf(d)];

  let tokens = parseOptimal(data, matchLen, matchDist, matchLen2, matchDist2, matchLen3, matchDist3, litCost, lenCost, distCost);
  for (let iter = 0; iter < 2; iter++) {
    const { lit, dist } = tokenFreqs(tokens, data);
    const litLen = huffmanLengths(lit, 15);
    const distLen = huffmanLengths(dist, 15);
    for (let b = 0; b < 256; b++) litCost[b] = litLen[b] > 0 ? litLen[b] : 16;
    lenCost = new Float64Array(259);
    for (let L = 3; L <= 258; L++) {
      const c = lenCodeOf(L);
      lenCost[L] = (litLen[257 + c] > 0 ? litLen[257 + c] : 16) + LEN_EXTRA[c];
    }
    distCost = new Float64Array(32769);
    for (let d = 1; d <= 32768; d++) {
      const c = distCodeOf(d);
      distCost[d] = (distLen[c] > 0 ? distLen[c] : 16) + DIST_EXTRA[c];
    }
    tokens = parseOptimal(data, matchLen, matchDist, matchLen2, matchDist2, matchLen3, matchDist3, litCost, lenCost, distCost);
  }

  const bw = new BitWriter();
  let block: Token[] = [];
  let blockBytes = 0;
  const flush = (isFinal: boolean) => {
    emitBlock(bw, block, data, isFinal);
    block = [];
    blockBytes = 0;
  };
  for (const t of tokens) {
    block.push(t);
    blockBytes += t.len === 0 ? 1 : t.len;
    if (blockBytes >= 1 << 18) flush(false);
  }
  flush(true);
  const body = bw.finish();
  const out = Buffer.alloc(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(body, 2);
  out.writeUInt32BE(adler32(data), 2 + body.length);
  return out;
}

// Brute-force row filtering: for each row and each filter, measure the
// deflate size of the filtered row with the already-chosen filtered bytes
// as dictionary, and keep the cheapest.
function filterBrute(rows: Uint8Array, width: number, height: number, bpp: number): Buffer {
  const stride = width * bpp;
  const out = Buffer.alloc(height * (stride + 1));
  const cand = Buffer.alloc(stride + 1);
  for (let y = 0; y < height; y++) {
    const row = rows.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? rows.subarray((y - 1) * stride, y * stride) : null;
    const dictStart = Math.max(0, y * (stride + 1) - 32768);
    const dict = out.subarray(dictStart, y * (stride + 1));
    let bestFilter = 0;
    let bestCost = Infinity;
    let best: Buffer | null = null;
    for (let f = 0; f <= 4; f++) {
      cand[0] = f;
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? row[x - bpp] : 0;
        const b = prev ? prev[x] : 0;
        const c = prev && x >= bpp ? prev[x - bpp] : 0;
        let pred = 0;
        if (f === 1) pred = a;
        else if (f === 2) pred = b;
        else if (f === 3) pred = (a + b) >> 1;
        else if (f === 4) pred = paeth(a, b, c);
        cand[x + 1] = (row[x] - pred) & 0xff;
      }
      const cost = deflateSync(cand, { level: 4, memLevel: 9, dictionary: dict }).length;
      if (cost < bestCost) {
        bestCost = cost;
        bestFilter = f;
        best = Buffer.from(cand);
      }
    }
    out.set(best!, y * (stride + 1));
    void bestFilter;
  }
  return out;
}

function encode(img: Image, layout: Layout): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(img.width, 0);
  ihdr.writeUInt32BE(img.height, 4);
  ihdr[8] = 8;
  ihdr[9] = layout.colourType;
  const head: Buffer[] = [
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
  ];
  if (layout.plte) head.push(chunk('PLTE', layout.plte));
  if (layout.trns) head.push(chunk('tRNS', layout.trns));
  const tail = chunk('IEND', new Uint8Array(0));
  let bestIdat: Buffer | null = null;
  for (const mode of ['msad']) {
    const filtered = filterRows(layout.rows, img.width, img.height, layout.bpp, mode);
    const idat = deflateSync(filtered, { level: 6, memLevel: 9 });
    if (!bestIdat || idat.length < bestIdat.length) bestIdat = idat;
  }
  return Buffer.concat([...head, chunk('IDAT', bestIdat!), tail]);
}

function encodeRefined(img: Image, layout: Layout): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(img.width, 0);
  ihdr.writeUInt32BE(img.height, 4);
  ihdr[8] = 8;
  ihdr[9] = layout.colourType;
  const head: Buffer[] = [
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
  ];
  if (layout.plte) head.push(chunk('PLTE', layout.plte));
  if (layout.trns) head.push(chunk('tRNS', layout.trns));
  const tail = chunk('IEND', new Uint8Array(0));
  const candidates: { filtered: Buffer; size: number }[] = [];
  const consider = (filtered: Buffer) => {
    const size = deflateSync(filtered, { level: 6, memLevel: 9 }).length;
    candidates.push({ filtered, size });
    candidates.sort((a, b) => a.size - b.size);
    if (candidates.length > 2) candidates.length = 2;
  };
  consider(filterRows(layout.rows, img.width, img.height, layout.bpp, 'msad'));
  for (const f of [0, 1, 4]) {
    consider(filterRows(layout.rows, img.width, img.height, layout.bpp, 'fixed' + f));
  }
  consider(filterRows(layout.rows, img.width, img.height, layout.bpp, 'pairs'));
  let bestIdat: Buffer | null = null;
  let bestFiltered: Buffer | null = null;
  for (const c of candidates) {
    const idat = deflateSync(c.filtered, { level: 9, memLevel: 9 });
    if (!bestIdat || idat.length < bestIdat.length) {
      bestIdat = idat;
      bestFiltered = c.filtered;
    }
  }
  return Buffer.concat([...head, chunk('IDAT', bestIdat!), tail]);
}

function squeeze(img: Image): Buffer {
  const { width, height, rgba } = img;
  const n = width * height;
  let alphaAll255 = true;
  let greyAll = true;
  const counts = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (a !== 255) alphaAll255 = false;
    if (r !== g || g !== b) greyAll = false;
    const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const layouts: Layout[] = [];

  if (counts.size <= 256) {
    const entries = [...counts.entries()].sort((x, y) => y[1] - x[1]);
    const indexOf = new Map<number, number>();
    const plte = new Uint8Array(entries.length * 3);
    let lastAlpha = -1;
    entries.forEach(([key], idx) => {
      indexOf.set(key, idx);
      plte[idx * 3] = key >>> 24;
      plte[idx * 3 + 1] = (key >>> 16) & 0xff;
      plte[idx * 3 + 2] = (key >>> 8) & 0xff;
      if ((key & 0xff) !== 255) lastAlpha = idx;
    });
    let trns: Uint8Array | null = null;
    if (lastAlpha >= 0) {
      trns = new Uint8Array(lastAlpha + 1);
      entries.forEach(([key], idx) => {
        if (idx <= lastAlpha) trns![idx] = key & 0xff;
      });
    }
    const rows = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const key = ((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>> 0;
      rows[i] = indexOf.get(key)!;
    }
    layouts.push({ colourType: 3, bpp: 1, rows, plte, trns });

    // Second palette ordering: first occurrence in scan order.
    const seen = new Map<number, number>();
    const plte2 = new Uint8Array(entries.length * 3);
    const alphaOf: number[] = [];
    const rows2 = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const key = ((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>> 0;
      let idx = seen.get(key);
      if (idx === undefined) {
        idx = seen.size;
        seen.set(key, idx);
        plte2[idx * 3] = key >>> 24;
        plte2[idx * 3 + 1] = (key >>> 16) & 0xff;
        plte2[idx * 3 + 2] = (key >>> 8) & 0xff;
        alphaOf.push(key & 0xff);
      }
      rows2[i] = idx;
    }
    let lastAlpha2 = -1;
    alphaOf.forEach((a, idx) => {
      if (a !== 255) lastAlpha2 = idx;
    });
    let trns2: Uint8Array | null = null;
    if (lastAlpha2 >= 0) {
      trns2 = new Uint8Array(lastAlpha2 + 1);
      for (let idx = 0; idx <= lastAlpha2; idx++) trns2[idx] = alphaOf[idx];
    }
    layouts.push({ colourType: 3, bpp: 1, rows: rows2, plte: plte2, trns: trns2 });

    // Third palette ordering: transparent entries first, then by luminance.
    const lum = (key: number) => 0.299 * (key >>> 24) + 0.587 * ((key >>> 16) & 0xff) + 0.114 * ((key >>> 8) & 0xff);
    const entries3 = [...counts.keys()].sort((x, y) => {
      const ax = x & 0xff;
      const ay = y & 0xff;
      if (ax !== 255 && ay === 255) return -1;
      if (ax === 255 && ay !== 255) return 1;
      return lum(x) - lum(y);
    });
    const index3 = new Map<number, number>();
    const plte3 = new Uint8Array(entries3.length * 3);
    let lastAlpha3 = -1;
    entries3.forEach((key, idx) => {
      index3.set(key, idx);
      plte3[idx * 3] = key >>> 24;
      plte3[idx * 3 + 1] = (key >>> 16) & 0xff;
      plte3[idx * 3 + 2] = (key >>> 8) & 0xff;
      if ((key & 0xff) !== 255) lastAlpha3 = idx;
    });
    let trns3: Uint8Array | null = null;
    if (lastAlpha3 >= 0) {
      trns3 = new Uint8Array(lastAlpha3 + 1);
      entries3.forEach((key, idx) => {
        if (idx <= lastAlpha3) trns3![idx] = key & 0xff;
      });
    }
    const rows3 = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const key = ((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>> 0;
      rows3[i] = index3.get(key)!;
    }
    layouts.push({ colourType: 3, bpp: 1, rows: rows3, plte: plte3, trns: trns3 });
  }

  if (greyAll) {
    if (alphaAll255) {
      const rows = new Uint8Array(n);
      for (let i = 0; i < n; i++) rows[i] = rgba[i * 4];
      layouts.push({ colourType: 0, bpp: 1, rows, plte: null, trns: null });
    } else {
      const rows = new Uint8Array(n * 2);
      for (let i = 0; i < n; i++) {
        rows[i * 2] = rgba[i * 4];
        rows[i * 2 + 1] = rgba[i * 4 + 3];
      }
      layouts.push({ colourType: 4, bpp: 2, rows, plte: null, trns: null });
    }
  }

  if (!alphaAll255) {
    // tRNS candidates: alpha only 0/255 and every transparent pixel shares
    // one colour that no opaque pixel uses.
    let binaryAlpha = true;
    let transKey = -1;
    let transGrey = -1;
    for (let i = 0; i < n; i++) {
      const a = rgba[i * 4 + 3];
      if (a !== 0 && a !== 255) {
        binaryAlpha = false;
        break;
      }
      if (a === 0) {
        const key = ((rgba[i * 4] << 16) | (rgba[i * 4 + 1] << 8) | rgba[i * 4 + 2]) >>> 0;
        if (transKey === -1) transKey = key;
        else if (transKey !== key) transKey = -2;
        if (transGrey === -1) transGrey = rgba[i * 4];
        else if (transGrey !== rgba[i * 4]) transGrey = -2;
      }
    }
    if (binaryAlpha && transKey >= 0) {
      let clash = false;
      for (let i = 0; i < n; i++) {
        if (rgba[i * 4 + 3] === 255) {
          const key = ((rgba[i * 4] << 16) | (rgba[i * 4 + 1] << 8) | rgba[i * 4 + 2]) >>> 0;
          if (key === transKey) {
            clash = true;
            break;
          }
        }
      }
      if (!clash) {
        const rows = new Uint8Array(n * 3);
        for (let i = 0; i < n; i++) {
          rows[i * 3] = rgba[i * 4];
          rows[i * 3 + 1] = rgba[i * 4 + 1];
          rows[i * 3 + 2] = rgba[i * 4 + 2];
        }
        const trns = new Uint8Array(6);
        trns[1] = (transKey >>> 16) & 0xff;
        trns[3] = (transKey >>> 8) & 0xff;
        trns[5] = transKey & 0xff;
        layouts.push({ colourType: 2, bpp: 3, rows, plte: null, trns });
      }
    }
    if (binaryAlpha && greyAll && transGrey >= 0) {
      let clash = false;
      for (let i = 0; i < n; i++) {
        if (rgba[i * 4 + 3] === 255 && rgba[i * 4] === transGrey) {
          clash = true;
          break;
        }
      }
      if (!clash) {
        const rows = new Uint8Array(n);
        for (let i = 0; i < n; i++) rows[i] = rgba[i * 4];
        const trns = new Uint8Array(2);
        trns[1] = transGrey;
        layouts.push({ colourType: 0, bpp: 1, rows, plte: null, trns });
      }
    }
  }

  if (alphaAll255) {
    const rows = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      rows[i * 3] = rgba[i * 4];
      rows[i * 3 + 1] = rgba[i * 4 + 1];
      rows[i * 3 + 2] = rgba[i * 4 + 2];
    }
    layouts.push({ colourType: 2, bpp: 3, rows, plte: null, trns: null });
  } else {
    layouts.push({ colourType: 6, bpp: 4, rows: rgba, plte: null, trns: null });
  }

  let best: Buffer | null = null;
  let bestLayout: Layout | null = null;
  for (const layout of layouts) {
    const png = encode(img, layout);
    if (!best || png.length < best.length) {
      best = png;
      bestLayout = layout;
    }
  }
  const refined = encodeRefined(img, bestLayout!);
  return refined.length < best!.length ? refined : best!;
}

for (const id of readdirSync(I).sort()) {
  const img = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(img));
}
