/* Tiny PNG encoder (RGB, 8-bit) with a fixed-Huffman deflate and a two-candidate LZ77
 * (same pixel / pixel above). Flat-colour placeholder cards compress to a few tens of KB.
 * Pure JS: UXP has no zlib or canvas encoder we can rely on. */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(i + 5552, bytes.length);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

class BitWriter {
  constructor(size) { this.buf = new Uint8Array(size); this.pos = 0; this.bit = 0; this.cur = 0; }
  grow() { const n = new Uint8Array(this.buf.length * 2); n.set(this.buf); this.buf = n; }
  bits(value, count) { // LSB-first
    for (let i = 0; i < count; i++) {
      this.cur |= ((value >>> i) & 1) << this.bit;
      if (++this.bit === 8) {
        if (this.pos >= this.buf.length) this.grow();
        this.buf[this.pos++] = this.cur; this.bit = 0; this.cur = 0;
      }
    }
  }
  huff(code, len) { // Huffman codes are packed MSB-first
    let rev = 0;
    for (let i = 0; i < len; i++) rev |= ((code >>> i) & 1) << (len - 1 - i);
    this.bits(rev, len);
  }
  finish() { if (this.bit) { if (this.pos >= this.buf.length) this.grow(); this.buf[this.pos++] = this.cur; } return this.buf.subarray(0, this.pos); }
}

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function litLen(w, sym) {
  if (sym < 144) w.huff(0x30 + sym, 8);
  else if (sym < 256) w.huff(0x190 + sym - 144, 9);
  else if (sym < 280) w.huff(sym - 256, 7);
  else w.huff(0xc0 + sym - 280, 8);
}

function findIndex(base, v) {
  let i = base.length - 1;
  while (base[i] > v) i--;
  return i;
}

function deflateRaw(data, distances) {
  const w = new BitWriter(Math.max(1024, data.length >> 3));
  w.bits(1, 1); // BFINAL
  w.bits(1, 2); // fixed Huffman
  let i = 0;
  const n = data.length;
  while (i < n) {
    let bestLen = 0, bestDist = 0;
    for (const d of distances) {
      if (d > i || d > 32768) continue;
      let l = 0;
      const max = Math.min(258, n - i);
      while (l < max && data[i + l] === data[i + l - d]) l++;
      if (l > bestLen) { bestLen = l; bestDist = d; }
    }
    if (bestLen >= 3) {
      const li = findIndex(LEN_BASE, bestLen);
      litLen(w, 257 + li);
      w.bits(bestLen - LEN_BASE[li], LEN_EXTRA[li]);
      const di = findIndex(DIST_BASE, bestDist);
      w.huff(di, 5);
      w.bits(bestDist - DIST_BASE[di], DIST_EXTRA[di]);
      i += bestLen;
    } else {
      litLen(w, data[i++]);
    }
  }
  litLen(w, 256);
  return w.finish();
}

function zlib(data, distances) {
  const body = deflateRaw(data, distances);
  const out = new Uint8Array(body.length + 6);
  out[0] = 0x78; out[1] = 0x01;
  out.set(body, 2);
  const a = adler32(data);
  out[out.length - 4] = a >>> 24; out[out.length - 3] = (a >>> 16) & 255; out[out.length - 2] = (a >>> 8) & 255; out[out.length - 1] = a & 255;
  return out;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

/** rgb: Uint8Array of width*height*3. Returns PNG bytes. */
function encodePNG(width, height, rgb) {
  const stride = width * 3;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    raw.set(rgb.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width); v.setUint32(4, height);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts = [
    Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib(raw, [3, stride + 1])),
    chunk("IEND", new Uint8Array(0)),
  ];
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

module.exports = { encodePNG, crc32, adler32, deflateRaw };
