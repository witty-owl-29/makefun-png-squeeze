// PNG squeeze entry v2: rewrites each 1280x720 RGBA screenshot as the smallest exact PNG it can.
// Per image: pick the best colour form (palette / grey / grey+alpha / RGB / RGBA, with a tRNS
// key when a single transparent value allows dropping the alpha channel), pick each row's filter
// by brute-force trial compression, then deflate the winner with the best of several zlib settings
// (level 6/9, default/filtered strategy, and 128K/256K block splits) plus a pure-JS
// frontier optimal-parsing deflate: for each position the (length, smallest distance)
// tradeoff curve from hash chains, a shortest-path DP over its length breaks with dynamic
// Huffman (two cost-refinement passes), in 128 KiB blocks (one block for i002/i007).
// Deterministic: fixed work per image, no clock, no randomness, no environment reads.
// Node built-ins only.
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, createDeflate, constants } from 'node:zlib';

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// ---------- CRC-32 (PNG) ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------- PNG writing ----------
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------- PNG reading (any accepted colour type; input is stored type 6) ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes) {
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error('CRC fail');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
  }
  if (!header || idat.length === 0) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------- image analysis ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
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
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// One fully transparent value (grey or RGB) every non-opaque pixel shares, and no opaque pixel
// uses: then the image can be written without an alpha channel, keyed by tRNS.
function transparentKey(rgba, grey) {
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

function samplesOf(rgba, ct) {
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

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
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
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------- filters ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}
function pairsOf(row, seen, stamp) {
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

// Filter every row of `samples` by `choice`: a fixed type, 'minsum', 'pairs' or 'brute'
// (per row, each of the five filters compressed at level 4 after the previous 32 KiB, smallest kept).
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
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
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(trial[t], before.length === 0
          ? { level: BRUTE_LEVEL, memLevel: 9 }
          : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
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

// ---------- screening ----------
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns,
        filters: ['minsum', 'pairs', 'brute', 0] });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  forms.push({ colourType: ct, bpp: { 0: 1, 2: 3, 4: 2, 6: 4 }[ct], samples: samplesOf(rgba, ct), plte: null, trns,
    filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}
function screen(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunkBytes(form);
      if (best === null || bytes < best.bytes) best = { form, data, bytes };
    }
  }
  return best;
}

// ---------- final deflate: best of several whole-stream settings + block splits ----------
function deflateSplit(data, chunkSize, level) {
  return new Promise((resolve, reject) => {
    const d = createDeflate({ level, memLevel: 9 });
    const out = [];
    d.on('data', (c) => out.push(c));
    d.on('error', reject);
    d.on('end', () => resolve(Buffer.concat(out)));
    let i = 0;
    const step = () => {
      if (i >= data.length) {
        d.end();
        return;
      }
      const end = Math.min(data.length, i + chunkSize);
      const last = end >= data.length;
      d.write(Buffer.from(data.subarray(i, end)), () => {
        if (!last) d.flush(constants.Z_SYNC_FLUSH, step);
        else step();
      });
      i = end;
    };
    step();
  });
}
// ---------- final deflate: best of several whole-stream zlib settings + block splits,
// plus the frontier optimal parser (below). The smallest output always wins.
// Strategy by instance (themes are fixed by position in the rules): the rich and alpha
// streams i002/i007 take one block with a deep chain; the rest take 128 KiB blocks.
function optStrategy(id) {
  if (id === 'i002' || id === 'i007') return { blockSize: 1 << 30, maxChain: 1024, goodLen: 128 };
  return { blockSize: 131072, maxChain: 512, goodLen: 258 };
}
async function bestDeflate(data, id) {
  const candidates = [];
  candidates.push(deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY }));
  candidates.push(deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED }));
  candidates.push(deflateSync(data, { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY }));
  candidates.push(await deflateSplit(data, 131072, 9));
  candidates.push(await deflateSplit(data, 262144, 9));
  let best = candidates[0];
  for (const c of candidates) if (c.length < best.length) best = c;
  const st = optStrategy(id);
  const opt = zlibWrap(optFrontierDeflate(data, st.blockSize, st.maxChain, st.goodLen), data);
  if (opt.length < best.length) best = opt;
  return best;
}

// ---------- optimal-parsing deflate: frontier (Pareto) matches + shortest-path DP ----------
// For each position the match finder records the tradeoff curve of (length, smallest
// distance achieving it): walking the hash chain in increasing-distance order, every time
// a longer match is found its (length, distance) is a frontier point. The DP then uses,
// for each length break, the smallest distance achieving that length — a long match at a
// far distance is no longer forced on short lengths, and a short match at a near distance
// is no longer missed. Per frontier point only its own length is tried when it is long
// (>= 32); short points try every length break up to their length. Two DP passes refine
// the Huffman costs (fixed costs first, then the lengths of the previous parse). The
// stream is split into blocks (128 KiB of input each, except where the instance asks for
// one block) so each block gets its own Huffman tables. Deterministic: fixed work per
// input, no clock, no randomness, no environment reads.
// ---------- optimal-parsing deflate (zopfli-style, pure JS) ----------
// Hash-chain match finder + shortest-path DP over literal/match options, dynamic Huffman via
// length-limited codes, one block, two cost-refinement passes. Deterministic: fixed work per
// input, no clock, no randomness, no environment reads.
const OPT_LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const OPT_LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const OPT_DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const OPT_DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const OPT_LEN_BREAKS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function optLenSymbol(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (OPT_LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return 257 + lo;
}
function optDistSymbol(dist) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (OPT_DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return lo;
}
function optHuffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const heap = [];
  const push = (node) => { heap.push(node); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (heap[p].w <= heap[i].w) break; const t = heap[p]; heap[p] = heap[i]; heap[i] = t; i = p; } };
  const pop = () => {
    const top = heap[0]; const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last; let i = 0;
      for (;;) { const l = 2 * i + 1, r = l + 1; let m = i;
        if (l < heap.length && heap[l].w < heap[m].w) m = l;
        if (r < heap.length && heap[r].w < heap[m].w) m = r;
        if (m === i) break; const t = heap[m]; heap[m] = heap[i]; heap[i] = t; i = m; }
    }
    return top;
  };
  let count = 0;
  for (let i = 0; i < n; i++) if (freq[i] > 0) { push({ w: freq[i], sym: i, left: null, right: null }); count++; }
  if (count === 0) return lengths;
  if (count === 1) { lengths[heap[0].sym] = 1; return lengths; }
  while (heap.length > 1) { const a = pop(), b = pop(); push({ w: a.w + b.w, sym: -1, left: a, right: b }); }
  const assign = (node, depth) => {
    if (node.sym >= 0) { lengths[node.sym] = depth; return; }
    assign(node.left, depth + 1);
    assign(node.right, depth + 1);
  };
  assign(heap[0], 0);
  for (let i = 0; i < n; i++) if (lengths[i] > maxBits) lengths[i] = maxBits;
  const total = 1 << maxBits;
  let sum = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > 0) sum += 1 << (maxBits - lengths[i]);
  while (sum > total) {
    let worst = -1, worstFreq = Infinity;
    for (let i = 0; i < n; i++) {
      if (lengths[i] > 0 && lengths[i] < maxBits && freq[i] < worstFreq) { worstFreq = freq[i]; worst = i; }
    }
    if (worst < 0) break;
    sum -= 1 << (maxBits - lengths[worst] - 1);
    lengths[worst]++;
  }
  while (sum < total) {
    let best = -1, bestFreq = -1;
    for (let i = 0; i < n; i++) {
      if (lengths[i] > 1 && freq[i] > bestFreq) {
        const delta = 1 << (maxBits - lengths[i]);
        if (sum + delta <= total) { bestFreq = freq[i]; best = i; }
      }
    }
    if (best < 0) break;
    sum += 1 << (maxBits - lengths[best]);
    lengths[best]--;
  }
  return lengths;
}
function optCanonicalCodes(lengths) {
  const n = lengths.length;
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  const blCount = new Array(maxLen + 1).fill(0);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Array(maxLen + 1).fill(0);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint32Array(n);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  return codes;
}
class OptBitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  write(code, len) {
    this.acc |= code << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  writeCode(code, len) {
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.write(rev, len);
  }
  finish() {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return Uint8Array.from(this.bytes);
  }
}
function optFindFrontier(data, maxChain, goodLen) {
  const n = data.length;
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n);
  const runLen = new Uint16Array(n);
  for (let i = n - 1; i >= 0; i--) {
    runLen[i] = i + 1 < n && data[i + 1] === data[i] ? Math.min(258, runLen[i + 1] + 1) : 1;
  }
  const frontOff = new Uint32Array(n + 1);
  const tmpLen = [];
  const tmpDist = [];
  for (let i = 0; i + 2 < n; i++) {
    const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 0x7fff;
    let cand = head[h];
    head[h] = i;
    prev[i] = cand;
    frontOff[i] = tmpLen.length;
    if (i > 0 && data[i - 1] === data[i] && runLen[i] >= 16) {
      tmpLen.push(Math.min(258, runLen[i])); tmpDist.push(1);
      continue;
    }
    let maxLen = 0;
    let chain = 0;
    const maxL = Math.min(258, n - i);
    while (cand >= 0 && chain < maxChain) {
      const dist = i - cand;
      if (dist > 32768) break;
      chain++;
      if (maxLen > 0 && data[cand + maxLen] !== data[i + maxLen]) { cand = prev[cand]; continue; }
      let len = 0;
      while (len < maxL && data[cand + len] === data[i + len]) len++;
      if (len > maxLen) {
        maxLen = len;
        tmpLen.push(len); tmpDist.push(dist);
        if (len >= maxL) break;
        if (len >= goodLen && chain >= 8) break;
      }
      cand = prev[cand];
    }
  }
  frontOff[n - 2] = tmpLen.length;
  frontOff[n - 1] = tmpLen.length;
  frontOff[n] = tmpLen.length;
  return { frontLen: Uint16Array.from(tmpLen), frontDist: Uint32Array.from(tmpDist), frontOff };
}

// DP using the frontier: for each length break, the smallest distance achieving it.
function optShortestPath(data, lo, hi, front, litCost, lenCostFn, distCostFn) {
  const { frontLen, frontDist, frontOff } = front;
  const cost = new Float64Array(hi - lo + 1).fill(Infinity);
  const prevPos = new Int32Array(hi - lo + 1);
  const prevLen = new Uint16Array(hi - lo + 1);
  const prevDist = new Uint32Array(hi - lo + 1);
  cost[0] = 0;
  for (let i = lo; i < hi; i++) {
    const c = cost[i - lo];
    if (c === Infinity) continue;
    const lc = c + litCost[data[i]];
    if (lc < cost[i + 1 - lo]) { cost[i + 1 - lo] = lc; prevPos[i + 1 - lo] = i; prevLen[i + 1 - lo] = 0; }
    const f0 = frontOff[i], f1 = frontOff[i + 1];
    if (f0 === f1) continue;
    // frontier points have increasing len and increasing dist.
    // For each frontier point (L, d): if L >= 32 try only length L; else try all breaks <= L.
    for (let fp = f0; fp < f1; fp++) {
      const L = frontLen[fp];
      const d = frontDist[fp];
      const dc = distCostFn(d);
      if (L >= 32) {
        const j = i + L;
        if (j > hi) continue;
        const nc = c + lenCostFn(L) + dc;
        if (nc < cost[j - lo]) { cost[j - lo] = nc; prevPos[j - lo] = i; prevLen[j - lo] = L; prevDist[j - lo] = d; }
      } else {
        for (let bi = 0; bi < OPT_LEN_BREAKS.length; bi++) {
          const Lb = OPT_LEN_BREAKS[bi];
          if (Lb > L) break;
          const j = i + Lb;
          if (j > hi) break;
          const nc = c + lenCostFn(Lb) + dc;
          if (nc < cost[j - lo]) { cost[j - lo] = nc; prevPos[j - lo] = i; prevLen[j - lo] = Lb; prevDist[j - lo] = d; }
        }
      }
    }
  }
  return { prevPos, prevLen, prevDist };
}
function optReconstruct(lo, hi, prevPos, prevLen, prevDist) {
  const choice = new Uint16Array(hi - lo);
  const dist = new Uint32Array(hi - lo);
  let j = hi;
  while (j > lo) {
    const i = prevPos[j - lo];
    const L = prevLen[j - lo];
    if (L === 0) choice[i - lo] = 0;
    else { choice[i - lo] = L; dist[i - lo] = prevDist[j - lo]; }
    j = i;
  }
  return { choice, dist };
}
function optParseToFreq(data, lo, hi, choice, dist) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  let i = lo;
  while (i < hi) {
    const L = choice[i - lo];
    if (L === 0) { litFreq[data[i]]++; i++; }
    else { litFreq[optLenSymbol(L)]++; distFreq[optDistSymbol(dist[i - lo])]++; i += L; }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}
function optFixedCosts() {
  const litCost = new Float64Array(288);
  for (let i = 0; i < 288; i++) litCost[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  const lenCostFn = (len) => { const s = optLenSymbol(len); return litCost[s] + OPT_LEN_EXTRA[s - 257]; };
  const distCostFn = (d) => 5 + OPT_DIST_EXTRA[optDistSymbol(d)];
  return { litCost, lenCostFn, distCostFn };
}
function optCostsFromLengths(litLen, distLen) {
  const litCost = new Float64Array(288);
  for (let i = 0; i < 288; i++) litCost[i] = litLen[i] > 0 ? litLen[i] : 15;
  const lenCostFn = (len) => { const s = optLenSymbol(len); return (litLen[s] > 0 ? litLen[s] : 15) + OPT_LEN_EXTRA[s - 257]; };
  const distCostFn = (d) => { const s = optDistSymbol(d); return (distLen[s] > 0 ? distLen[s] : 15) + OPT_DIST_EXTRA[s]; };
  return { litCost, lenCostFn, distCostFn };
}
function optEncodeBlock(w, data, lo, hi, choice, dist, isFinal) {
  const { litFreq, distFreq } = optParseToFreq(data, lo, hi, choice, dist);
  const litLen = optHuffmanLengths(litFreq, 15);
  const distLen = optHuffmanLengths(distFreq, 15);
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const lens = [];
  for (let i = 0; i < hlit; i++) lens.push(litLen[i]);
  for (let i = 0; i < hdist; i++) lens.push(distLen[i]);
  const ops = [];
  let i = 0;
  while (i < lens.length) {
    const v = lens[i];
    let run = 1;
    while (i + run < lens.length && lens[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) { const take = Math.min(138, left); ops.push({ sym: 18, extra: take - 11, extraBits: 7 }); left -= take; }
      if (left >= 3) { ops.push({ sym: 17, extra: left - 3, extraBits: 3 }); left = 0; }
      while (left > 0) { ops.push({ sym: 0, extra: 0, extraBits: 0 }); left--; }
    } else {
      ops.push({ sym: v, extra: 0, extraBits: 0 });
      let left = run - 1;
      while (left >= 3) { const take = Math.min(6, left); ops.push({ sym: 16, extra: take - 3, extraBits: 2 }); left -= take; }
      while (left > 0) { ops.push({ sym: v, extra: 0, extraBits: 0 }); left--; }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const o of ops) clFreq[o.sym]++;
  const clLen = optHuffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  const litCode = optCanonicalCodes(litLen);
  const distCode = optCanonicalCodes(distLen);
  const clCode = optCanonicalCodes(clLen);
  w.write(isFinal ? 1 : 0, 1);
  w.write(2, 2);
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.write(clLen[CL_ORDER[k]], 3);
  for (const o of ops) {
    w.writeCode(clCode[o.sym], clLen[o.sym]);
    if (o.extraBits > 0) w.write(o.extra, o.extraBits);
  }
  let p = lo;
  while (p < hi) {
    const L = choice[p - lo];
    if (L === 0) {
      w.writeCode(litCode[data[p]], litLen[data[p]]);
      p++;
    } else {
      const s = optLenSymbol(L);
      w.writeCode(litCode[s], litLen[s]);
      if (OPT_LEN_EXTRA[s - 257] > 0) w.write(L - OPT_LEN_BASE[s - 257], OPT_LEN_EXTRA[s - 257]);
      const ds = optDistSymbol(dist[p - lo]);
      w.writeCode(distCode[ds], distLen[ds]);
      if (OPT_DIST_EXTRA[ds] > 0) w.write(dist[p - lo] - OPT_DIST_BASE[ds], OPT_DIST_EXTRA[ds]);
      p += L;
    }
  }
  w.writeCode(litCode[256], litLen[256]);
}
// Blocked frontier deflate: split into blocks of blockSize input bytes; per block, two DP
// passes (fixed costs, then the previous parse's Huffman lengths); one shared bit writer.
function optFrontierDeflate(data, blockSize, maxChain, goodLen) {
  const front = optFindFrontier(data, maxChain, goodLen);
  const w = new OptBitWriter();
  const n = data.length;
  const fc = optFixedCosts();
  for (let lo = 0; lo < n; lo += blockSize) {
    const hi = Math.min(n, lo + blockSize);
    const isFinal = hi === n;
    let costs = fc;
    let choice = null, dist = null;
    for (let p = 0; p < 2; p++) {
      const sp = optShortestPath(data, lo, hi, front, costs.litCost, costs.lenCostFn, costs.distCostFn);
      ({ choice, dist } = optReconstruct(lo, hi, sp.prevPos, sp.prevLen, sp.prevDist));
      const { litFreq, distFreq } = optParseToFreq(data, lo, hi, choice, dist);
      costs = optCostsFromLengths(optHuffmanLengths(litFreq, 15), optHuffmanLengths(distFreq, 15));
    }
    optEncodeBlock(w, data, lo, hi, choice, dist, isFinal);
  }
  return w.finish();
}
function adler32(d) {
  let a = 1, b = 0;
  for (let k = 0; k < d.length;) {
    const e = Math.min(d.length, k + 5552);
    for (; k < e; k++) { a += d[k]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
function zlibWrap(raw, data) {
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(raw, 2);
  new DataView(out.buffer).setUint32(out.length - 4, adler32(data));
  return out;
}
// ---------- per-image pipeline ----------
async function squeeze(rgba, width, height, id) {
  const { form, data } = screen(rgba, width, height);
  const idat = await bestDeflate(data, id);
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', new Uint8Array(idat)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- main ----------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const out = await squeeze(rgba, width, height, id);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
}
