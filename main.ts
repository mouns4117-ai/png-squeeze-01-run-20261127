// png-squeeze-01-run-20261127: squeeze 1280x720 RGBA screenshots into the smallest
// lossless PNG. One program answers all 8 instances in a set in one run.
//
// Strategy: screen the lossless forms the contest's own scale compressor screens
// (palette by count / by luminance when at most 256 colours, grey / grey+alpha when
// every pixel is grey, RGB / RGBA otherwise, plus a tRNS transparent-key form),
// pick each row's filter by the screen's choices (fixed, minimum-sum, fewest
// distinct byte pairs, or per-row brute force weighed by zlib with the previous
// 32 KiB as dictionary), choose the form by zlib level 6 size, then write the
// winner with a purpose-built DEFLATE encoder: hash-chain LZ77 with lazy
// matching, optimal parsing against Huffman costs, block splitting with a fresh
// dynamic Huffman code per block, and the smallest of dynamic / fixed / stored
// per block. Everything deterministic: fixed iteration counts, no clock, no
// randomness, so two executions write the same bytes.
//
// Runtime: node /bot/main.ts on Node 22 (erasable TypeScript only), no network,
// /input read-only, /output writable, 60 s wall for the whole set of 8.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// PNG primitives: CRC-32, Adler-32, chunk assembly, decoding.
// ---------------------------------------------------------------------------

const CRC_TABLE: Int32Array = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const PNG_SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ascii = (s: string): Uint8Array => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = PNG_SIG.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(PNG_SIG, 0);
  let at = PNG_SIG.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredictor(left: number, up: number, upLeft: number): number {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return up;
  return upLeft;
}

/** Decode a bit-depth-8, non-interlaced PNG of any accepted colour type to RGBA. */
function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) throw new Error('not a PNG');
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatLen = 0;
  let seenIhdr = false;
  while (at + 8 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported PNG (bit depth / interlace)');
      colourType = data[9];
      seenIhdr = true;
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
      idatLen += len;
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  if (!seenIhdr) throw new Error('PNG without IHDR');
  const bpp = CHANNELS[colourType];
  if (bpp === undefined) throw new Error('unsupported colour type ' + colourType);
  const z = new Uint8Array(idatLen);
  let off = 0;
  for (const chunk of idat) {
    z.set(chunk, off);
    off += chunk.length;
  }
  const raw = inflateSync(z);
  const stride = width * bpp;
  if (raw.length !== height * (stride + 1)) throw new Error('unexpected inflated size');
  const samples = new Uint8Array(height * stride);
  let prev: Uint8Array | null = null;
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = samples.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const left = x >= bpp ? out[x - bpp] : 0;
      const up = prev !== null ? prev[x] : 0;
      const upLeft = prev !== null && x >= bpp ? prev[x - bpp] : 0;
      let v = row[x];
      if (f === 1) v = (v + left) & 0xff;
      else if (f === 2) v = (v + up) & 0xff;
      else if (f === 3) v = (v + ((left + up) >> 1)) & 0xff;
      else if (f === 4) v = (v + paethPredictor(left, up, upLeft)) & 0xff;
      else if (f !== 0) throw new Error('unknown filter ' + f);
      out[x] = v;
    }
    prev = out;
  }
  if (colourType === 6) return { width, height, rgba: samples };
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, s = 0; i < width * height; i++, s += bpp) {
    const d = i * 4;
    if (colourType === 0) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = trns !== null && samples[s] === trns[1] ? 0 : 255;
    } else if (colourType === 2) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] =
        trns !== null && samples[s] === trns[1] && samples[s + 1] === trns[3] && samples[s + 2] === trns[5] ? 0 : 255;
    } else if (colourType === 3) {
      const idx = samples[s];
      if (plte === null || idx * 3 + 2 >= plte.length) throw new Error('palette index out of range');
      rgba[d] = plte[idx * 3];
      rgba[d + 1] = plte[idx * 3 + 1];
      rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    } else {
      // colour type 4: grey + alpha
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis and the lossless forms.
// ---------------------------------------------------------------------------

interface Colour {
  rgba: [number, number, number, number];
  word: number;
  count: number;
}

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]] as [number, number, number, number], word: c, count: counts.get(c) as number };
  });
  return { opaque, grey, colours };
}

/** The one fully transparent value the image may key by tRNS instead of an alpha channel. */
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

type PaletteOrder = 'count' | 'luminance';

function paletteForm(
  rgba: Uint8Array,
  colours: Colour[],
  order: PaletteOrder,
): { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array } {
  const lum = (c: Colour): number => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]) as number;
  return { plte, trns, indices };
}

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: (number | string)[];
}

const FILTERS_PALETTE: (number | string)[] = [0];
const FILTERS_PALETTE_LUM: (number | string)[] = [0, 'minsum', 'brute'];
const FILTERS_CHANNELS: (number | string)[] = [0, 4, 'minsum', 'brute'];

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS_PALETTE],
      ['luminance', FILTERS_PALETTE_LUM],
    ] as [PaletteOrder, (number | string)[]][]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS_CHANNELS });
  return forms;
}

// ---------------------------------------------------------------------------
// Filters and the screen: pick each row's filter, pick the form by zlib size.
// ---------------------------------------------------------------------------

function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let x = 0; x < n; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev !== null ? prev[x] : 0;
    const upLeft = prev !== null && x >= bpp ? prev[x - bpp] : 0;
    let v: number;
    if (type === 1) v = cur[x] - left;
    else if (type === 2) v = cur[x] - up;
    else if (type === 3) v = cur[x] - ((left + up) >> 1);
    else v = cur[x] - paethPredictor(left, up, upLeft);
    out[x] = v & 0xff;
  }
}

/** Minimum-sum heuristic: the sum of the filtered bytes read as signed. */
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function filtered(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: number | string,
  raw: Uint8Array,
): Uint8Array {
  const stride = width * bpp;
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost =
          before.length === 0
            ? deflateSync(trial[t], { level: BRUTE_LEVEL, memLevel: 9 }).length
            : deflateSync(trial[t], { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

interface Screened {
  form: Form;
  data: Uint8Array;
  zlibBytes: number;
}

function screen(rgba: Uint8Array, width: number, height: number): Screened {
  let best: Screened | null = null;
  let spare: Uint8Array | null = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    for (const choice of form.filters) {
      const data =
        spare !== null && spare.length === size
          ? filtered(form.samples, width, height, form.bpp, choice, spare)
          : filtered(form.samples, width, height, form.bpp, choice, new Uint8Array(size));
      spare = null;
      const bytes = deflateSync(data, SCREEN_OPTS).length + chunks;
      if (best === null || bytes < best.zlibBytes) {
        if (best !== null) spare = best.data;
        best = { form, data, zlibBytes: bytes };
      }
    }
  }
  if (best === null) throw new Error('no form screened');
  return best;
}

// ---------------------------------------------------------------------------
// DEFLATE encoder: hash-chain LZ77, lazy matching, optimal parsing, dynamic
// Huffman with block splitting. All deterministic (fixed iteration counts).
// ---------------------------------------------------------------------------

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const LEN_MAX = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenSymbol(len: number): number {
  for (let s = 28; s >= 0; s--) if (len >= LEN_BASE[s]) return s;
  return 0;
}

function distSymbol(dist: number): number {
  for (let s = 29; s >= 0; s--) if (dist >= DIST_BASE[s]) return s;
  return 0;
}

/** Bit writer: DEFLATE packs bits LSB-first; Huffman codes are written MSB-first. */
class BitWriter {
  buf: Uint8Array;
  pos = 0;
  bitBuf = 0;
  bitCnt = 0;
  constructor(capacity: number) {
    this.buf = new Uint8Array(Math.max(1024, capacity));
  }
  ensure(nbytes: number): void {
    if (this.pos + nbytes > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + nbytes));
      nb.set(this.buf.subarray(0, this.pos));
      this.buf = nb;
    }
  }
  /** Write the low `count` bits of `value`, LSB-first. */
  writeBits(value: number, count: number): void {
    this.bitBuf |= (value & ((1 << count) - 1)) << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  /** Write a Huffman code (stored bit-reversed, so it goes out MSB-first). */
  writeCode(code: number, len: number): void {
    this.writeBits(code, len);
  }
  /** Align to the next byte boundary, flushing partial bits as zeros. */
  alignByte(): void {
    if (this.bitCnt > 0) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  bytes(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
  bitLength(): number {
    return this.pos * 8 + this.bitCnt;
  }
}

function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | ((code >> i) & 1);
  }
  return r;
}

/**
 * Huffman code lengths from frequencies, limited to `maxBits`, via a heap
 * tree plus the standard overflow fix (move codes up from the deepest
 * over-long length, then reassign lengths by frequency). Deterministic.
 */
function huffmanLengths(freqs: Uint32Array, maxBits: number): Uint8Array {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  // Heap of node ids, ordered by (freq, id) for determinism.
  const nodeFreq: number[] = [];
  const nodeLeft: number[] = [];
  const nodeRight: number[] = [];
  const nodeSym: number[] = [];
  const heap: number[] = [];
  const less = (a: number, b: number): boolean =>
    nodeFreq[a] < nodeFreq[b] || (nodeFreq[a] === nodeFreq[b] && a < b);
  const push = (id: number): void => {
    heap.push(id);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(heap[i], heap[p])) break;
      const t = heap[i];
      heap[i] = heap[p];
      heap[p] = t;
      i = p;
    }
  };
  const pop = (): number => {
    const top = heap[0];
    const last = heap.pop() as number;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === i) break;
        const t = heap[i];
        heap[i] = heap[m];
        heap[m] = t;
        i = m;
      }
    }
    return top;
  };
  for (const s of syms) {
    nodeFreq.push(freqs[s]);
    nodeLeft.push(-1);
    nodeRight.push(-1);
    nodeSym.push(s);
    push(nodeFreq.length - 1);
  }
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    nodeFreq.push(nodeFreq[a] + nodeFreq[b]);
    nodeLeft.push(a);
    nodeRight.push(b);
    nodeSym.push(-1);
    push(nodeFreq.length - 1);
  }
  const root = heap[0];
  const depth = new Int32Array(nodeFreq.length);
  const stack: number[] = [root];
  depth[root] = 0;
  while (stack.length > 0) {
    const id = stack.pop() as number;
    if (nodeSym[id] >= 0) {
      lengths[nodeSym[id]] = depth[id];
      continue;
    }
    depth[nodeLeft[id]] = depth[id] + 1;
    depth[nodeRight[id]] = depth[id] + 1;
    stack.push(nodeLeft[id], nodeRight[id]);
  }
  // Length limit: count codes per length, fix overflow the standard way.
  const blCount = new Int32Array(maxBits + 1);
  let overflow = 0;
  for (let i = 0; i < n; i++) {
    if (lengths[i] > 0) {
      if (lengths[i] > maxBits) {
        overflow++;
        lengths[i] = maxBits;
      }
      blCount[lengths[i]]++;
    }
  }
  if (overflow > 0) {
    // Fix overflow the standard (zlib gen_bitlen) way: each iteration moves
    // one code down a level (splitting it into two) and retires one overflow
    // code at maxBits, absorbing two overflow items per iteration.
    let o = overflow;
    while (o > 0) {
      let bits = maxBits - 1;
      while (bits > 0 && blCount[bits] === 0) bits--;
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxBits]--;
      o -= 2;
    }
    // Reassign lengths from blCount, most frequent first.
    const order = syms.slice().sort((a, b) => freqs[b] - freqs[a] || a - b);
    let k = 0;
    for (let len = 1; len <= maxBits; len++) {
      for (let j = 0; j < blCount[len]; j++) lengths[order[k++]] = len;
    }
  }
  return lengths;
}

/** Canonical Huffman codes from lengths (stored bit-reversed for the writer). */
function canonicalCodes(lengths: Uint8Array): Uint32Array {
  const n = lengths.length;
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len > 0) {
      codes[i] = reverseBits(nextCode[len], len);
      nextCode[len]++;
    }
  }
  return codes;
}

/** Fixed Huffman tables (RFC 1951). */
function fixedLitLengths(): Uint8Array {
  const l = new Uint8Array(288);
  for (let i = 0; i < 144; i++) l[i] = 8;
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  for (let i = 280; i < 288; i++) l[i] = 8;
  return l;
}
function fixedDistLengths(): Uint8Array {
  return new Uint8Array(30).fill(5);
}

// ---------------------------------------------------------------------------
// LZ77 matcher, optimal parsing, block emission.
// ---------------------------------------------------------------------------

const WSIZE = 32768;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_CHAIN = 128;
const NICE_LEN = 64;
const BLOCK_BYTES = 131072;
const OPT_ITERS = 2;

interface MatchTables {
  lens: Uint16Array;
  dists: Uint16Array;
}

/** Hash-chain longest match at every position of `data` (greedy longest). */
function findMatches(data: Uint8Array): MatchTables {
  const n = data.length;
  const lens = new Uint16Array(n);
  const dists = new Uint16Array(n);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    if (i + 2 < n) {
      const h = (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK) >>> 0;
      let best = 0;
      let bestDist = 0;
      let c = head[h];
      let chain = 0;
      let limit = MAX_CHAIN;
      while (c >= 0 && chain < limit) {
        const dist = i - c;
        if (dist > WSIZE) break;
        if (best === 0 || (c + best < n && i + best < n && data[c + best] === data[i + best])) {
          let l = 0;
          const maxL = Math.min(258, n - i);
          while (l < maxL && data[c + l] === data[i + l]) l++;
          if (l > best) {
            best = l;
            bestDist = dist;
            if (l >= NICE_LEN) break;
            if (l >= 32) limit = 32;
          }
        }
        c = prev[c];
        chain++;
      }
      if (best >= 3) {
        lens[i] = best;
        dists[i] = bestDist;
      }
      prev[i] = head[h];
      head[h] = i;
    }
  }
  return { lens, dists };
}

interface Token {
  lit: number; // literal byte, or -1 for a match
  len: number; // match length (0 for literal)
  dist: number; // match distance (0 for literal)
}

/** Lazy tokenisation over cached matches: take the match unless the next position's is longer. */
function lazyTokens(data: Uint8Array, m: MatchTables): Token[] {
  const tokens: Token[] = [];
  const n = data.length;
  let i = 0;
  while (i < n) {
    const l = m.lens[i];
    if (l >= 3 && i + 1 < n && m.lens[i + 1] > l) {
      tokens.push({ lit: data[i], len: 0, dist: 0 });
      i++;
    } else if (l >= 3) {
      tokens.push({ lit: -1, len: l, dist: m.dists[i] });
      i += l;
    } else {
      tokens.push({ lit: data[i], len: 0, dist: 0 });
      i++;
    }
  }
  return tokens;
}

function freqsOf(tokens: Token[]): { lit: Uint32Array; dist: Uint32Array } {
  const lit = new Uint32Array(288);
  const dist = new Uint32Array(30);
  for (const t of tokens) {
    if (t.lit >= 0) lit[t.lit]++;
    else {
      lit[257 + lenSymbol(t.len)]++;
      dist[distSymbol(t.dist)]++;
    }
  }
  lit[256]++;
  return { lit, dist };
}

/** Cost tables from Huffman lengths: literal cost, length cost per length, dist cost per dist. */
function costTables(
  litLens: Uint8Array,
  distLens: Uint8Array,
): { litCost: Float64Array; lenCost: Float64Array; distCost: Float64Array } {
  const litCost = new Float64Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = litLens[i] === 0 ? 12 : litLens[i];
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const s = lenSymbol(l);
    lenCost[l] = (litLens[257 + s] === 0 ? 12 : litLens[257 + s]) + LEN_EXTRA[s];
  }
  const distCost = new Float64Array(WSIZE + 1);
  for (let d = 1; d <= WSIZE; d++) {
    const s = distSymbol(d);
    distCost[d] = (distLens[s] === 0 ? 12 : distLens[s]) + DIST_EXTRA[s];
  }
  return { litCost, lenCost, distCost };
}

/**
 * Optimal parse by dynamic programming. At each position only the length-code
 * range maxima (plus the longest length itself) can be optimal for a fixed
 * distance, since a match's bit cost is constant inside a length-code range.
 */
function optimalParse(
  data: Uint8Array,
  m: MatchTables,
  litCost: Float64Array,
  lenCost: Float64Array,
  distCost: Float64Array,
): Token[] {
  const n = data.length;
  const costs = new Float64Array(n + 1).fill(Infinity);
  const prevPos = new Int32Array(n + 1);
  const tokLen = new Int16Array(n + 1);
  const tokDist = new Int32Array(n + 1);
  costs[0] = 0;
  for (let i = 0; i < n; i++) {
    const ci = costs[i];
    if (ci === Infinity) continue;
    const lc = ci + litCost[data[i]];
    if (lc < costs[i + 1]) {
      costs[i + 1] = lc;
      prevPos[i + 1] = i;
      tokLen[i + 1] = 0;
    }
    const L = m.lens[i];
    if (L >= 3) {
      const dc = distCost[m.dists[i]];
      const base = ci + dc;
      // Candidate lengths: range maxima <= L, plus L itself.
      let prev = 0;
      for (let k = 0; k < LEN_MAX.length; k++) {
        const cl = LEN_MAX[k];
        if (cl > L) break;
        if (cl === prev) continue;
        prev = cl;
        const nc = base + lenCost[cl];
        if (nc < costs[i + cl]) {
          costs[i + cl] = nc;
          prevPos[i + cl] = i;
          tokLen[i + cl] = cl;
          tokDist[i + cl] = m.dists[i];
        }
      }
      if (L !== prev) {
        const nc = base + lenCost[L];
        if (nc < costs[i + L]) {
          costs[i + L] = nc;
          prevPos[i + L] = i;
          tokLen[i + L] = L;
          tokDist[i + L] = m.dists[i];
        }
      }
    }
  }
  const tokens: Token[] = [];
  let j = n;
  while (j > 0) {
    const p = prevPos[j];
    const l = tokLen[j];
    if (l === 0) tokens.push({ lit: data[p], len: 0, dist: 0 });
    else tokens.push({ lit: -1, len: l, dist: tokDist[j] });
    j = p;
  }
  tokens.reverse();
  return tokens;
}

// Code-length-code order for the dynamic header.
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** RLE-encode the literal+distance code lengths; returns the CL symbols and extras. */
function rleCodeLengths(lengths: Uint8Array): { syms: number[]; extras: number[]; freqs: Uint32Array } {
  const syms: number[] = [];
  const extras: number[] = [];
  const freqs = new Uint32Array(19);
  let i = 0;
  const n = lengths.length;
  while (i < n) {
    const v = lengths[i];
    if (v === 0) {
      let run = 0;
      while (i + run < n && lengths[i + run] === 0) run++;
      i += run;
      while (run >= 11) {
        const take = Math.min(run, 138);
        syms.push(18);
        extras.push(take - 11);
        freqs[18]++;
        run -= take;
      }
      if (run >= 3) {
        syms.push(17);
        extras.push(run - 3);
        freqs[17]++;
        run = 0;
      }
      while (run > 0) {
        syms.push(0);
        extras.push(0);
        freqs[0]++;
        run--;
      }
    } else {
      syms.push(v);
      extras.push(0);
      freqs[v]++;
      i++;
      let run = 0;
      while (i + run < n && lengths[i + run] === v) run++;
      let consumed = 0;
      while (run >= 3) {
        const take = Math.min(run, 6);
        syms.push(16);
        extras.push(take - 3);
        freqs[16]++;
        run -= take;
        consumed += take;
      }
      i += consumed;
      // Leftover single/double repeats of the same length are emitted literally.
      while (run > 0) {
        syms.push(v);
        extras.push(0);
        freqs[v]++;
        run--;
        i++;
      }
    }
  }
  return { syms, extras, freqs };
}

/** Bit cost of emitting `tokens` with the given literal/distance code lengths. */
function tokenBits(tokens: Token[], litLens: Uint8Array, distLens: Uint8Array): number {
  let bits = 0;
  for (const t of tokens) {
    if (t.lit >= 0) bits += litLens[t.lit] || 12;
    else {
      const s = lenSymbol(t.len);
      bits += (litLens[257 + s] || 12) + LEN_EXTRA[s];
      const ds = distSymbol(t.dist);
      bits += (distLens[ds] || 12) + DIST_EXTRA[ds];
    }
  }
  bits += litLens[256] || 12;
  return bits;
}

/** Bit cost of the dynamic header for the given literal/distance lengths. */
function dynamicHeaderBits(litLens: Uint8Array, distLens: Uint8Array): number {
  let hlit = 29;
  while (hlit > 0 && litLens[256 + hlit] === 0) hlit--;
  const litCount = 257 + hlit;
  let hdist = 29;
  while (hdist > 0 && distLens[hdist] === 0) hdist--;
  const distCount = hdist + 1;
  const all = new Uint8Array(litCount + distCount);
  all.set(litLens.subarray(0, litCount), 0);
  all.set(distLens.subarray(0, distCount), litCount);
  const { freqs } = rleCodeLengths(all);
  const clLens = huffmanLengths(freqs, 7);
  let hclen = 18;
  while (hclen > 3 && clLens[CL_ORDER[hclen]] === 0) hclen--;
  const hclenCount = hclen + 1;
  let bits = 5 + 5 + 4 + hclenCount * 3;
  const { syms, extras } = rleCodeLengths(all);
  for (let i = 0; i < syms.length; i++) {
    bits += clLens[syms[i]];
    if (syms[i] === 16) bits += 2;
    else if (syms[i] === 17) bits += 3;
    else if (syms[i] === 18) bits += 7;
  }
  void extras;
  return bits;
}

function emitDynamicHeader(
  bw: BitWriter,
  litLens: Uint8Array,
  distLens: Uint8Array,
): { litCodes: Uint32Array; distCodes: Uint32Array } {
  let hlit = 29;
  while (hlit > 0 && litLens[256 + hlit] === 0) hlit--;
  const litCount = 257 + hlit;
  let hdist = 29;
  while (hdist > 0 && distLens[hdist] === 0) hdist--;
  const distCount = hdist + 1;
  const all = new Uint8Array(litCount + distCount);
  all.set(litLens.subarray(0, litCount), 0);
  all.set(distLens.subarray(0, distCount), litCount);
  const { syms, extras, freqs } = rleCodeLengths(all);
  const clLens = huffmanLengths(freqs, 7);
  const clCodes = canonicalCodes(clLens);
  let hclen = 18;
  while (hclen > 3 && clLens[CL_ORDER[hclen]] === 0) hclen--;
  bw.writeBits(hlit, 5);
  bw.writeBits(hdist, 5);
  bw.writeBits(hclen - 3, 4);
  for (let i = 0; i <= hclen; i++) bw.writeBits(clLens[CL_ORDER[i]], 3);
  for (let i = 0; i < syms.length; i++) {
    const s = syms[i];
    bw.writeCode(clCodes[s], clLens[s]);
    if (s === 16) bw.writeBits(extras[i], 2);
    else if (s === 17) bw.writeBits(extras[i], 3);
    else if (s === 18) bw.writeBits(extras[i], 7);
  }
  return { litCodes: canonicalCodes(litLens), distCodes: canonicalCodes(distLens) };
}

function emitTokens(
  bw: BitWriter,
  tokens: Token[],
  litLens: Uint8Array,
  distLens: Uint8Array,
  litCodes: Uint32Array,
  distCodes: Uint32Array,
): void {
  for (const t of tokens) {
    if (t.lit >= 0) {
      bw.writeCode(litCodes[t.lit], litLens[t.lit]);
    } else {
      const s = lenSymbol(t.len);
      bw.writeCode(litCodes[257 + s], litLens[257 + s]);
      if (LEN_EXTRA[s] > 0) bw.writeBits(t.len - LEN_BASE[s], LEN_EXTRA[s]);
      const ds = distSymbol(t.dist);
      bw.writeCode(distCodes[ds], distLens[ds]);
      if (DIST_EXTRA[ds] > 0) bw.writeBits(t.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.writeCode(litCodes[256], litLens[256]);
}

/** Compress one block; returns the raw deflate bytes (without BFINAL handling outside). */
/** Compress one block into the shared BitWriter. Blocks are NOT byte-aligned:
 * the next block header starts at the bit immediately following the
 * end-of-block code (only stored blocks align, and only after their 3-bit
 * header). Padding a block to a byte boundary corrupts the stream. */
function compressBlock(bw: BitWriter, data: Uint8Array, isLast: boolean): void {
  const n = data.length;
  const m = findMatches(data);
  let tokens = lazyTokens(data, m);
  let freq = freqsOf(tokens);
  let litLens = huffmanLengths(freq.lit, 15);
  let distLens = huffmanLengths(freq.dist, 15);
  if (freq.dist.every((v) => v === 0)) {
    distLens = new Uint8Array(30);
    distLens[0] = 1;
  }
  for (let iter = 0; iter < OPT_ITERS; iter++) {
    const costs = costTables(litLens, distLens);
    tokens = optimalParse(data, m, costs.litCost, costs.lenCost, costs.distCost);
    freq = freqsOf(tokens);
    litLens = huffmanLengths(freq.lit, 15);
    distLens = huffmanLengths(freq.dist, 15);
    if (freq.dist.every((v) => v === 0)) {
      distLens = new Uint8Array(30);
      distLens[0] = 1;
    }
  }
  // Dynamic vs fixed vs stored, by exact bit count.
  const dynBits = 3 + dynamicHeaderBits(litLens, distLens) + tokenBits(tokens, litLens, distLens);
  const fixedLit = fixedLitLengths();
  const fixedDist = fixedDistLengths();
  const fixBits = 3 + tokenBits(tokens, fixedLit, fixedDist);
  // Stored: 3 header bits + up to 7 alignment bits + 32 LEN/NLEN bits per
  // <=65535-byte chunk, then the raw bytes.
  const storedBits = 3 + Math.ceil(n / 65535) * 43 + n * 8;
  if (storedBits <= dynBits && storedBits <= fixBits) {
    // Stored: each <=65535-byte chunk carries its own header; only the last
    // chunk of the final block has BFINAL set.
    let at = 0;
    while (at < n) {
      const len = Math.min(65535, n - at);
      const lastChunk = at + len >= n;
      bw.writeBits(isLast && lastChunk ? 1 : 0, 1);
      bw.writeBits(0, 2);
      bw.alignByte();
      bw.ensure(5 + len);
      bw.buf[bw.pos++] = len & 0xff;
      bw.buf[bw.pos++] = len >>> 8;
      bw.buf[bw.pos++] = ~len & 0xff;
      bw.buf[bw.pos++] = (~len >>> 8) & 0xff;
      bw.buf.set(data.subarray(at, at + len), bw.pos);
      bw.pos += len;
      at += len;
    }
    return;
  }
  if (dynBits <= fixBits) {
    bw.writeBits(isLast ? 1 : 0, 1);
    bw.writeBits(2, 2);
    const { litCodes, distCodes } = emitDynamicHeader(bw, litLens, distLens);
    emitTokens(bw, tokens, litLens, distLens, litCodes, distCodes);
  } else {
    bw.writeBits(isLast ? 1 : 0, 1);
    bw.writeBits(1, 2);
    emitTokens(bw, tokens, fixedLit, fixedDist, canonicalCodes(fixedLit), canonicalCodes(fixedDist));
  }
}

/** Raw DEFLATE stream of `data`, split into blocks with fresh Huffman codes.
 * All blocks share one BitWriter: block boundaries are bit-aligned, not
 * byte-aligned, so per-block byte arrays must never be concatenated. */
function deflate(data: Uint8Array): Uint8Array {
  const bw = new BitWriter(data.length + 64);
  if (data.length === 0) {
    bw.writeBits(1, 1);
    bw.writeBits(1, 2);
    bw.writeCode(canonicalCodes(fixedLitLengths())[256], 7);
    bw.alignByte();
    return bw.bytes();
  }
  for (let at = 0; at < data.length; at += BLOCK_BYTES) {
    const end = Math.min(data.length, at + BLOCK_BYTES);
    compressBlock(bw, data.subarray(at, end), end >= data.length);
  }
  bw.alignByte();
  return bw.bytes();
}

function zlibWrap(rawDeflate: Uint8Array, raw: Uint8Array): Uint8Array {
  const out = new Uint8Array(2 + rawDeflate.length + 4);
  out[0] = 0x78;
  // FLG: FCHECK so (CMF*256+FLG) % 31 === 0, FLEVEL 2.
  out[1] = 0x9c;
  out.set(rawDeflate, 2);
  new DataView(out.buffer).setUint32(2 + rawDeflate.length, adler32(raw));
  return out;
}

// ---------------------------------------------------------------------------
// PNG encoding and the main driver.
// ---------------------------------------------------------------------------

function encodePng(screened: Screened, width: number, height: number): Uint8Array {
  const { form, data } = screened;
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', zlibWrap(deflate(data), data)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const screened = screen(image.rgba, image.width, image.height);
  const png = encodePng(screened, image.width, image.height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}
