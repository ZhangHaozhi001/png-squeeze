// Squeeze: a lossless PNG recompressor for 1280x720 RGBA screenshots.
//
// For every input screenshot it picks, per image, the smallest exact encoding
// it can find: a colour form (palette / grey / grey+alpha / RGB / RGBA, with a
// tRNS key when one transparent value allows it), a per-row filter strategy
// (fixed filters, the minimum-sum heuristic, or the fewest-distinct-pairs
// heuristic), screened by real deflate size, and writes the winner as a PNG
// holding a single zlib stream. Every pixel decodes back exactly, including
// the colour of fully transparent pixels.
//
// Runs as `node main.ts` on Node 22: built-in modules only, no network, and
// every choice is a function of the input bytes alone, so two runs of the
// same set write the same bytes.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// CRC-32 (PNG chunk checksums)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes) {
  let c = -1;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG reading: the inputs are stored RGBA PNGs, but the unfiltering is the
// general one so any standards-conforming input of colour type 6 decodes.
// ---------------------------------------------------------------------------

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  const idat = [];
  let idatBytes = 0;
  for (let at = 8; at + 12 <= bytes.length;) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
    } else if (type === 'IDAT') {
      idat.push(data);
      idatBytes += len;
    } else if (type === 'IEND') break;
    at += 12 + len;
  }
  const stream = new Uint8Array(idatBytes);
  let off = 0;
  for (const part of idat) {
    stream.set(part, off);
    off += part.length;
  }
  const raw = inflateSync(stream);
  const bpp = 4;
  const stride = width * bpp;
  const rgba = new Uint8Array(width * height * bpp);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : rgba.subarray((y - 1) * stride, y * stride);
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? out[i - bpp] : 0;
      const up = prev === null ? 0 : prev[i];
      const upLeft = prev === null || i < bpp ? 0 : prev[i - bpp];
      let v = row[i];
      if (filter === 1) v += left;
      else if (filter === 2) v += up;
      else if (filter === 3) v += (left + up) >> 1;
      else if (filter === 4) v += paeth(left, up, upLeft);
      out[i] = v & 0xff;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis and the colour forms that can hold it exactly
// ---------------------------------------------------------------------------

function analyse(rgba) {
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let d = 0; d < rgba.length; d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = r * 16777216 + g * 65536 + b * 256 + a;
      const seen = counts.get(key);
      if (seen === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, seen + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.entries()].map(([key, count]) => ({
        key,
        count,
        r: Math.floor(key / 16777216),
        g: Math.floor(key / 65536) % 256,
        b: Math.floor(key / 256) % 256,
        a: key % 256,
      }));
  return { opaque, grey, colours };
}

/** The one fully transparent value an image may key by tRNS, or null. */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : rgba[d] * 65536 + rgba[d + 1] * 256 + rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : rgba[d] * 65536 + rgba[d + 1] * 256 + rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, colourType) {
  const n = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const ch = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    out[s] = rgba[d];
    if (ch >= 2) out[s + 1] = colourType === 4 ? rgba[d + 3] : rgba[d + 1];
    if (ch === 3) out[s + 2] = rgba[d + 2];
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
  const index = new Map(entries.map((c, i) => [c.key, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const indices = new Uint8Array(rgba.length >>> 2);
  for (let i = 0, d = 0; i < indices.length; i++, d += 4) {
    const key = rgba[d] * 16777216 + rgba[d + 1] * 65536 + rgba[d + 2] * 256 + rgba[d + 3];
    indices[i] = index.get(key);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

const CHANNEL_FILTERS = [0, 1, 2, 4, 'minsum', 'pairs'];

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push({ ...paletteForm(rgba, colours, 'count'), filters: [0, 'minsum'] });
    forms.push({ ...paletteForm(rgba, colours, 'luminance'), filters: [0, 'minsum', 'pairs'] });
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  if (grey) {
    if (opaque || key !== null) {
      forms.push({
        colourType: 0,
        bpp: 1,
        samples: samplesOf(rgba, 0),
        plte: null,
        trns: key === null ? null : Uint8Array.of(0, key),
        filters: CHANNEL_FILTERS,
      });
    } else {
      forms.push({ colourType: 4, bpp: 2, samples: samplesOf(rgba, 4), plte: null, trns: null, filters: CHANNEL_FILTERS });
    }
  } else if (opaque || key !== null) {
    forms.push({
      colourType: 2,
      bpp: 3,
      samples: samplesOf(rgba, 2),
      plte: null,
      trns: key === null ? null : Uint8Array.of(0, Math.floor(key / 65536), 0, Math.floor(key / 256) % 256, 0, key % 256),
      filters: CHANNEL_FILTERS,
    });
  } else {
    forms.push({ colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null, filters: CHANNEL_FILTERS });
  }
  return forms;
}

// ---------------------------------------------------------------------------
// Row filtering
// ---------------------------------------------------------------------------

function filterRow(type, cur, prev, bpp, out) {
  for (let i = 0; i < cur.length; i++) {
    const left = i >= bpp ? cur[i - bpp] : 0;
    const up = prev === null ? 0 : prev[i];
    const upLeft = prev === null || i < bpp ? 0 : prev[i - bpp];
    let v = cur[i];
    if (type === 1) v -= left;
    else if (type === 2) v -= up;
    else if (type === 3) v -= (left + up) >> 1;
    else if (type === 4) v -= paeth(left, up, upLeft);
    out[i] = v & 0xff;
  }
}

function signedSum(row) {
  let sum = 0;
  for (let i = 0; i < row.length; i++) sum += Math.abs(row[i] < 128 ? row[i] : row[i] - 256);
  return sum;
}

function filteredRaw(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride));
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
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t]);
      let cost;
      if (choice === 'minsum') {
        cost = signedSum(trials[t]);
      } else {
        stamp++;
        let n = 0;
        const row = trials[t];
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) {
            seen[pair] = stamp;
            n++;
          }
        }
        cost = n;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trials[type], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// PNG writing
// ---------------------------------------------------------------------------

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function pngBytes(width, height, form, idat) {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = form.colourType;
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk('IHDR', ihdr)];
  if (form.plte !== null) parts.push(chunk('PLTE', form.plte));
  if (form.trns !== null) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const part of parts) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}

const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// ---------------------------------------------------------------------------
// The squeeze: screen every form and filter strategy by real deflate size,
// then give the two most promising raw streams the strongest readily
// available treatment — level 9 under each compression strategy — and keep
// the smallest result. Every candidate stream is inflated and compared
// byte-for-byte with the raw data before it may be written, so a stream
// that does not decode back to exactly the same rows can never reach the
// output, whatever the compressor produced.
// ---------------------------------------------------------------------------

function verifiedStream(raw, options) {
  const stream = new Uint8Array(deflateSync(raw, options));
  const back = inflateSync(stream);
  if (back.length !== raw.length) return null;
  for (let i = 0; i < raw.length; i++) if (back[i] !== raw[i]) return null;
  return stream;
}

function squeeze(rgba, width, height) {
  const screened = [];
  for (const form of formsOf(rgba)) {
    for (const choice of form.filters) {
      const raw = filteredRaw(form.samples, width, height, form.bpp, choice);
      const stream = verifiedStream(raw, { level: 6, memLevel: 8 });
      if (stream !== null) screened.push({ form, raw, total: stream.length + chunkBytes(form), stream });
    }
  }
  screened.sort((a, b) => a.total - b.total);
  let best = screened[0];
  const strategies = [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED, constants.Z_RLE];
  for (const candidate of screened.slice(0, 2)) {
    for (const strategy of strategies) {
      const stream = verifiedStream(candidate.raw, { level: 9, strategy });
      if (stream === null) continue;
      const total = stream.length + chunkBytes(candidate.form);
      if (total < best.total) best = { form: candidate.form, raw: candidate.raw, total, stream };
    }
  }
  return pngBytes(width, height, best.form, best.stream);
}

// ---------------------------------------------------------------------------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(rgba, width, height));
}
