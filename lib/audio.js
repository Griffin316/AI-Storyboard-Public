/* Audio in plain JavaScript: decode FLAC and WAV, write WAV, and mix clips with levels, fades,
 * loops and ducking. No native code and no ffmpeg, so it runs the same in the CEP and UXP panels.
 *
 * ComfyUI saves audio as FLAC, MP3 or Opus, and Premiere does not import FLAC. So the score's
 * takes are decoded here once and kept as WAV, and what goes on the timeline is mixed from those. */

const { isWav, pcmToWav } = require("./util.js");

const ascii = (u8, off, n) => String.fromCharCode(...u8.subarray(off, off + n));

/* ---------------- FLAC ---------------- */

/** Bit reader over a byte array, most significant bit first. */
class Bits {
  constructor(u8, pos) { this.u8 = u8; this.pos = pos; this.buf = 0; this.n = 0; }
  /** Next `n` bits as an unsigned number (n up to 48). */
  u(n) {
    if (n === 0) return 0;
    if (n > 24) { const hi = this.u(n - 16); return hi * 65536 + this.u(16); }
    while (this.n < n) {
      if (this.pos > this.u8.length + 8) throw new Error("FLAC data ends in the middle of a frame");
      this.buf = ((this.buf << 8) | (this.u8[this.pos++] | 0)) >>> 0;
      this.n += 8;
    }
    const v = (this.buf >>> (this.n - n)) & ((1 << n) - 1);
    this.n -= n;
    this.buf &= (1 << this.n) - 1;
    return v;
  }
  /** Next `n` bits as a two's-complement number. */
  s(n) {
    const v = this.u(n), half = Math.pow(2, n - 1);
    return v >= half ? v - half * 2 : v;
  }
  /** Count 0 bits up to the next 1 bit, and consume that 1. */
  unary() {
    let count = 0;
    for (;;) {
      if (this.n === 0) {
        if (this.pos > this.u8.length + 8) throw new Error("FLAC data ends in the middle of a frame");
        this.buf = this.u8[this.pos++] | 0;
        this.n = 8;
      }
      if (this.buf === 0) { count += this.n; this.n = 0; continue; }
      const lead = Math.clz32(this.buf) - (32 - this.n);
      count += lead;
      this.n -= lead + 1;
      this.buf &= (1 << this.n) - 1;
      return count;
    }
  }
  /** Skip to the next whole byte. */
  align() { this.n -= this.n % 8; this.buf &= (1 << this.n) - 1; }
  /** Index of the next unread byte (after align). */
  bytePos() { return this.pos - (this.n >> 3); }
}

const FIXED = [[], [1], [2, -1], [3, -3, 1], [4, -6, 4, -1]];

function residual(b, n, order, out) {
  const method = b.u(2);
  if (method > 1) throw new Error("Unsupported FLAC residual coding");
  const paramBits = method === 0 ? 4 : 5, escape = method === 0 ? 15 : 31;
  const partOrder = b.u(4);
  let i = order;
  for (let p = 0, parts = 1 << partOrder; p < parts; p++) {
    const count = (n >> partOrder) - (p === 0 ? order : 0);
    const param = b.u(paramBits);
    if (param === escape) {
      const bits = b.u(5);
      for (let k = 0; k < count; k++) out[i++] = bits ? b.s(bits) : 0;
    } else {
      const mul = Math.pow(2, param);
      for (let k = 0; k < count; k++) {
        const v = param ? b.unary() * mul + b.u(param) : b.unary();
        out[i++] = v % 2 ? -(v + 1) / 2 : v / 2;
      }
    }
  }
}

/** Add the predictor back onto the residual held in out[order..]. */
function restore(out, coefs, shift) {
  const order = coefs.length, div = Math.pow(2, shift);
  for (let i = order; i < out.length; i++) {
    let sum = 0;
    for (let j = 0; j < order; j++) sum += coefs[j] * out[i - 1 - j];
    out[i] += Math.floor(sum / div);
  }
}

function subframe(b, n, depth) {
  b.u(1);
  const type = b.u(6);
  const wasted = b.u(1) ? b.unary() + 1 : 0;
  depth -= wasted;
  const out = new Float64Array(n);
  if (type === 0) out.fill(b.s(depth));
  else if (type === 1) for (let i = 0; i < n; i++) out[i] = b.s(depth);
  else if (type >= 8 && type <= 12) {
    const order = type - 8;
    for (let i = 0; i < order; i++) out[i] = b.s(depth);
    residual(b, n, order, out);
    restore(out, FIXED[order], 0);
  } else if (type >= 32) {
    const order = type - 31;
    for (let i = 0; i < order; i++) out[i] = b.s(depth);
    const precision = b.u(4) + 1, shift = b.s(5);
    const coefs = [];
    for (let i = 0; i < order; i++) coefs.push(b.s(precision));
    residual(b, n, order, out);
    restore(out, coefs, Math.max(0, shift));
  } else throw new Error("Unsupported FLAC subframe");
  if (wasted) { const m = Math.pow(2, wasted); for (let i = 0; i < n; i++) out[i] *= m; }
  return out;
}

const isFlac = (u8) => !!u8 && u8.length > 42 && (ascii(u8, 0, 4) === "fLaC" || ascii(u8, 0, 3) === "ID3");

/** Decode a FLAC file to { sampleRate, channels: [Float32Array, ...] } (samples from -1 to 1). */
function decodeFlac(u8) {
  let p = 0;
  if (ascii(u8, 0, 3) === "ID3") p = 10 + ((u8[6] & 127) << 21 | (u8[7] & 127) << 14 | (u8[8] & 127) << 7 | (u8[9] & 127));
  if (ascii(u8, p, 4) !== "fLaC") throw new Error("Not a FLAC file");
  p += 4;
  let info = null;
  for (;;) {
    if (p + 4 > u8.length) throw new Error("FLAC file has no audio");
    const head = u8[p], len = (u8[p + 1] << 16) | (u8[p + 2] << 8) | u8[p + 3];
    p += 4;
    if ((head & 127) === 0) {
      info = {
        sampleRate: (u8[p + 10] << 12) | (u8[p + 11] << 4) | (u8[p + 12] >> 4),
        channels: ((u8[p + 12] >> 1) & 7) + 1,
        bits: (((u8[p + 12] & 1) << 4) | (u8[p + 13] >> 4)) + 1,
      };
    }
    p += len;
    if (head & 128) break;
  }
  if (!info || !info.sampleRate) throw new Error("FLAC file has no stream information");

  const blocks = info.channels === 1 ? [[]] : [[], []];
  const scale = 1 / Math.pow(2, info.bits - 1);
  const b = new Bits(u8, p);
  let total = 0;
  while (b.bytePos() + 6 < u8.length) {
    if (b.u(14) !== 0x3ffe) { if (total) break; throw new Error("FLAC frame not found"); }
    b.u(2);
    const sizeCode = b.u(4), rateCode = b.u(4), assign = b.u(4), depthCode = b.u(3);
    b.u(1);
    // The frame or sample number, UTF-8 style: its length is the count of leading 1 bits.
    const lead = b.u(8);
    let extra = 0;
    while (extra < 7 && lead & (0x80 >> extra)) extra++;
    for (let i = 1; i < extra; i++) b.u(8);
    const n = sizeCode === 1 ? 192 : sizeCode >= 2 && sizeCode <= 5 ? 576 << (sizeCode - 2)
      : sizeCode === 6 ? b.u(8) + 1 : sizeCode === 7 ? b.u(16) + 1 : sizeCode >= 8 ? 256 << (sizeCode - 8) : 0;
    if (!n) throw new Error("Unsupported FLAC block size");
    if (rateCode === 12) b.u(8); else if (rateCode === 13 || rateCode === 14) b.u(16);
    b.u(8); // header checksum
    const depth = depthCode === 0 ? info.bits : [0, 8, 12, 0, 16, 20, 24, 32][depthCode];
    if (!depth) throw new Error("Unsupported FLAC sample size");
    const count = assign < 8 ? assign + 1 : 2;
    const ch = [];
    for (let c = 0; c < count; c++) {
      const side = (assign === 8 && c === 1) || (assign === 9 && c === 0) || (assign === 10 && c === 1);
      ch.push(subframe(b, n, depth + (side ? 1 : 0)));
    }
    b.align();
    b.u(16); // frame checksum
    if (assign === 8) for (let i = 0; i < n; i++) ch[1][i] = ch[0][i] - ch[1][i];
    else if (assign === 9) for (let i = 0; i < n; i++) ch[0][i] += ch[1][i];
    else if (assign === 10) {
      for (let i = 0; i < n; i++) {
        const side = ch[1][i], mid = ch[0][i] * 2 + Math.abs(side % 2);
        ch[0][i] = (mid + side) / 2;
        ch[1][i] = (mid - side) / 2;
      }
    }
    for (let c = 0; c < blocks.length; c++) {
      const src = ch[Math.min(c, ch.length - 1)], out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = src[i] * scale;
      blocks[c].push(out);
    }
    total += n;
  }
  const channels = blocks.map((list) => {
    const out = new Float32Array(total);
    let at = 0;
    for (const part of list) { out.set(part, at); at += part.length; }
    return out;
  });
  return { sampleRate: info.sampleRate, channels };
}

/* ---------------- WAV ---------------- */

/** Decode a PCM WAV (8/16/24/32-bit int or 32-bit float) to { sampleRate, channels: [Float32Array, ...] } (at most two channels). */
function decodeWav(u8) {
  if (!isWav(u8)) throw new Error("Not a WAV file");
  const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let off = 12, fmt = null;
  while (off + 8 <= u8.length) {
    const id = ascii(u8, off, 4);
    let size = v.getUint32(off + 4, true);
    if (id === "fmt ") {
      fmt = { format: v.getUint16(off + 8, true), channels: v.getUint16(off + 10, true), sampleRate: v.getUint32(off + 12, true), bits: v.getUint16(off + 22, true) };
      if (fmt.format === 0xfffe && size >= 26) fmt.format = v.getUint16(off + 32, true); // WAVE_FORMAT_EXTENSIBLE
    } else if (id === "data") {
      if (!fmt || !fmt.channels) throw new Error("WAV has no format chunk");
      const remaining = u8.length - (off + 8);
      if (size === 0 || size === 0xffffffff || size > remaining) size = remaining;
      const bytes = fmt.bits / 8, frame = bytes * fmt.channels, n = Math.floor(size / frame);
      const keep = Math.min(2, fmt.channels);
      const channels = Array.from({ length: keep }, () => new Float32Array(n));
      const read = fmt.format === 3 ? (p) => v.getFloat32(p, true)
        : fmt.bits === 16 ? (p) => v.getInt16(p, true) / 32768
        : fmt.bits === 24 ? (p) => ((v.getInt8(p + 2) << 16) | v.getUint16(p, true)) / 8388608
        : fmt.bits === 32 ? (p) => v.getInt32(p, true) / 2147483648
        : fmt.bits === 8 ? (p) => (v.getUint8(p) - 128) / 128 : null;
      if (!read) throw new Error(`Unsupported WAV bit depth ${fmt.bits}`);
      for (let i = 0, p = off + 8; i < n; i++, p += frame) {
        for (let c = 0; c < keep; c++) channels[c][i] = read(p + c * bytes);
      }
      return { sampleRate: fmt.sampleRate, channels };
    }
    off += 8 + size + (size % 2);
  }
  throw new Error("WAV has no data chunk");
}

/** Write channels (Float32Array each, -1 to 1) as a 16- or 24-bit PCM WAV. */
function encodeWav(channels, sampleRate, bits = 16) {
  const count = channels.length, n = channels[0].length, bytes = bits === 24 ? 3 : 2;
  const pcm = new Uint8Array(n * count * bytes);
  const max = bits === 24 ? 8388607 : 32767;
  let p = 0;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < count; c++) {
      const x = channels[c][i];
      const s = Math.round((x > 1 ? 1 : x < -1 ? -1 : x) * max);
      pcm[p++] = s & 255;
      pcm[p++] = (s >> 8) & 255;
      if (bytes === 3) pcm[p++] = (s >> 16) & 255;
    }
  }
  return pcmToWav(pcm, sampleRate, count, bits);
}

/** Decode what can be decoded here (WAV, FLAC). Returns null for other formats (MP3, Opus…). */
function decodeAudio(u8) {
  if (isWav(u8)) return decodeWav(u8);
  if (isFlac(u8)) return decodeFlac(u8);
  return null;
}

const seconds = (audio) => audio.channels[0].length / audio.sampleRate;

function peakOf(audio) {
  let peak = 0;
  for (const ch of audio.channels) for (let i = 0; i < ch.length; i++) { const a = ch[i] < 0 ? -ch[i] : ch[i]; if (a > peak) peak = a; }
  return peak;
}

/* ---------------- mixing ---------------- */

const smooth = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));
const fromDb = (db) => Math.pow(10, db / 20);

/**
 * Mix clips into one stereo track of `seconds` at `sampleRate`. Returns [left, right].
 * members: [{
 *   audio,              decoded audio ({ sampleRate, channels })
 *   offset, duration,   where it starts in the mix and how long it plays (seconds)
 *   level,              dB below full scale that its loudest peak ends up at (each clip is first
 *                       brought to full scale, so levels mean the same for every clip)
 *   fadeIn, fadeOut,    seconds
 *   loop,               repeat (with a crossfade) when the clip is shorter than `duration`
 *   duck: { windows: [[from, to], ...], depth, attack, release }
 *                       turn the clip down by `depth` dB inside the windows (mix time, seconds)
 *   skip,               seconds into the clip where it starts playing (not for looped clips)
 *   speed,              play faster (above 1) or slower: a little of it moves the beats of music to
 *                       where they are wanted; pitch moves with it (1% is a sixth of a semitone)
 * }]
 */
function renderMix({ seconds: length, sampleRate = 48000, members }) {
  const total = Math.max(1, Math.round(length * sampleRate));
  const left = new Float32Array(total), right = new Float32Array(total);
  for (const m of members) {
    const srcL = m.audio.channels[0], srcR = m.audio.channels[1] || srcL;
    const srcLen = srcL.length, srcRate = m.audio.sampleRate;
    if (srcLen < 2) continue;
    // A part of a piece (its vocals, its instrumental) is brought to level by the whole piece's peak.
    const peak = Number(m.peak) > 0 ? Number(m.peak) : peakOf(m.audio);
    const gain = fromDb(Number(m.level) || 0) * (peak > 0.002 ? 1 / peak : 1);
    const speed = Number(m.speed) > 0 ? Number(m.speed) : 1;
    const ratio = (srcRate / sampleRate) * speed;
    const looping = !!m.loop && m.duration > srcLen / srcRate + 0.05;
    const skip = looping ? 0 : Math.max(0, Math.round((Number(m.skip) || 0) * srcRate));
    const srcSeconds = looping ? srcLen / srcRate : Math.max(0, (srcLen - skip) / srcRate / speed);
    const cross = looping ? Math.max(1, Math.round(Math.min(1.5, srcSeconds * 0.2) * srcRate)) : 0;
    const loopLen = srcLen - cross;
    const playSeconds = looping ? m.duration : Math.min(m.duration, srcSeconds);
    const first = Math.max(0, Math.round(m.offset * sampleRate));
    const count = Math.min(total - first, Math.round(playSeconds * sampleRate));
    const fadeIn = Math.min(Number(m.fadeIn) || 0, playSeconds / 2), fadeOut = Math.min(Number(m.fadeOut) || 0, playSeconds / 2);
    const duck = m.duck && m.duck.depth > 0 && m.duck.windows.length ? m.duck : null;
    const windows = duck ? duck.windows.slice().sort((a, b) => a[0] - b[0]) : [];
    const attack = duck ? Math.max(0.01, duck.attack || 0.3) : 0, release = duck ? Math.max(0.01, duck.release || 0.5) : 0;
    const dip = (w, t) => (!w || t <= w[0] - attack || t >= w[1] + release ? 0 : t < w[0] ? (t - (w[0] - attack)) / attack : t <= w[1] ? 1 : 1 - (t - w[1]) / release);
    // Volume moves the mixer asked for: [[time in the mix, dB from the clip's level, seconds to get there]], in order.
    const rides = Array.isArray(m.rides) ? m.rides.slice().sort((a, b) => a[0] - b[0]) : [];
    const rideDb = (mixT) => {
      let v = 0;
      for (const [t0, db, over] of rides) {
        const len = Math.max(0.01, Number(over) || 0.01);
        if (mixT >= t0 + len) { v = db; continue; }
        if (mixT > t0) v += (db - v) * smooth((mixT - t0) / len);
        break;
      }
      return v;
    };
    let wi = 0, env = 0;
    const at = (src, pos) => {
      const i0 = Math.floor(pos), frac = pos - i0;
      const a = src[i0], b = i0 + 1 < srcLen ? src[i0 + 1] : a;
      return a + (b - a) * frac;
    };
    for (let i = 0; i < count; i++) {
      if ((i & 31) === 0) { // the envelope moves slowly: work it out every 32 samples
        const t = i / sampleRate;
        env = gain;
        if (fadeIn > 0 && t < fadeIn) env *= smooth(t / fadeIn);
        if (fadeOut > 0 && t > playSeconds - fadeOut) env *= smooth((playSeconds - t) / fadeOut);
        if (duck) {
          const mixT = m.offset + t;
          while (wi < windows.length - 1 && mixT > windows[wi][1] + release) wi++;
          const d = Math.max(dip(windows[wi], mixT), dip(windows[wi + 1], mixT));
          if (d > 0) env *= fromDb(-duck.depth * smooth(d));
        }
        if (rides.length) { const r = rideDb(m.offset + t); if (r) env *= fromDb(r); }
      }
      let pos = i * ratio, l, r;
      if (looping) {
        const seg = Math.floor(pos / loopLen);
        pos -= seg * loopLen;
        l = at(srcL, pos); r = at(srcR, pos);
        if (seg > 0 && pos < cross) { // the end of the last pass fades into the start of this one
          const w = pos / cross;
          l = l * w + at(srcL, pos + loopLen) * (1 - w);
          r = r * w + at(srcR, pos + loopLen) * (1 - w);
        }
      } else {
        pos += skip;
        if (pos > srcLen - 1) break;
        l = at(srcL, pos); r = at(srcR, pos);
      }
      left[first + i] += l * env;
      right[first + i] += r * env;
    }
  }
  return [left, right];
}

/* ---------------- beats ---------------- */

/** In-place radix-2 FFT. */
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { const a = re[i]; re[i] = re[j]; re[j] = a; const b = im[i]; im[i] = im[j]; im[j] = b; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1, ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < half; k++) {
        const p = i + k, q = p + half;
        const vr = re[q] * cr - im[q] * ci, vi = re[q] * ci + im[q] * cr;
        re[q] = re[p] - vr; im[q] = im[p] - vi; re[p] += vr; im[p] += vi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

const ENV_RATE = 100; // onset envelope frames per second (about; see onsetEnvelope)

/**
 * How strongly something new starts at each moment: the rise of the spectrum from one short frame
 * to the next (spectral flux), with the slow average taken out. Returns { env, low, rate, t0 }:
 * env[f] is the onset strength at t0 + f / rate seconds; `low` is the same for the bass alone.
 */
function onsetEnvelope(audio) {
  const dec = Math.max(1, Math.round(audio.sampleRate / 8000));
  const sr = audio.sampleRate / dec;
  const L = audio.channels[0], R = audio.channels[1] || L;
  const n = Math.floor(L.length / dec);
  const x = new Float32Array(n);
  let peak = 0;
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let d = 0, at = i * dec; d < dec; d++) s += L[at + d] + R[at + d];
    x[i] = s / (2 * dec);
    const a = x[i] < 0 ? -x[i] : x[i];
    if (a > peak) peak = a;
  }
  const N = 256, H = Math.max(1, Math.round(sr / ENV_RATE));
  if (peak < 1e-4 || n < N + H * 8) return null;
  const frames = Math.floor((n - N) / H) + 1;
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1))) / peak / (N / 4);
  const re = new Float32Array(N), im = new Float32Array(N), prev = new Float32Array(N / 2);
  const env = new Float32Array(frames), low = new Float32Array(frames);
  const lowBins = Math.max(2, Math.round(180 / (sr / N)));
  for (let f = 0; f < frames; f++) {
    for (let i = 0, at = f * H; i < N; i++) { re[i] = x[at + i] * win[i]; im[i] = 0; }
    fft(re, im);
    let all = 0, bass = 0;
    for (let k = 1; k < N / 2; k++) {
      const mag = Math.log1p(100 * Math.sqrt(re[k] * re[k] + im[k] * im[k]));
      const d = mag - prev[k];
      if (d > 0 && f > 0) { all += d; if (k <= lowBins) bass += d; }
      prev[k] = mag;
    }
    env[f] = all; low[f] = bass;
  }
  // Take out the slow average, so that a loud passage does not count as one long onset.
  const detrend = (e) => {
    const out = new Float32Array(frames), w = Math.round((0.35 * sr) / H);
    let sum = 0, count = 0;
    for (let f = 0; f < Math.min(frames, w); f++) { sum += e[f]; count++; }
    for (let f = 0; f < frames; f++) {
      if (f + w < frames) { sum += e[f + w]; count++; }
      if (f - w - 1 >= 0) { sum -= e[f - w - 1]; count--; }
      const v = e[f] - sum / count;
      out[f] = v > 0 ? v : 0;
    }
    return out;
  };
  // A frame shows an onset once the onset has reached the middle of its window.
  return { env: detrend(env), low: detrend(low), rate: sr / H, t0: (0.5 * N) / sr };
}

/** Fold `count` frames of an envelope onto one beat of `period` frames: how much starts at each part of the beat. */
function foldBeat(env, count, period, bins, hist) {
  hist.fill(0);
  const k = bins / period;
  for (let f = 0; f < count; f++) {
    const v = env[f];
    if (v === 0) continue;
    const ph = (f % period) * k, b = Math.floor(ph), w = ph - b;
    hist[b % bins] += v * (1 - w);
    hist[(b + 1) % bins] += v * w;
  }
}

/**
 * The beat of a piece of music: its tempo and where its beats fall.
 * `bpm`: the tempo the music was asked for; the search stays within 8% of it (without it, 60 to 180).
 * Returns { bpm, first, down, confidence } or null when the piece is too short or silent:
 *   first       seconds to the first beat          down   seconds to the first downbeat (a guess:
 *   confidence  how much of what starts in the            the beat of four that the bass leans on)
 *               music starts on the beat: about 1 for music without a pulse, 3 and more for a clear one
 */
function findBeats(audio, { bpm = 0 } = {}) {
  if (!audio || !audio.channels[0] || seconds(audio) < 4) return null;
  const o = onsetEnvelope(audio);
  if (!o) return null;
  const { env, low, rate } = o;
  const BINS = 48, hist = new Float32Array(BINS);
  let total = 0;
  for (let f = 0; f < env.length; f++) total += env[f];
  if (total <= 0) return null;
  const sharp = (count, period) => { // how unevenly the onsets spread over the beat: high when they pile up on it
    foldBeat(env, count, period, BINS, hist);
    let sum = 0, sq = 0;
    for (let b = 0; b < BINS; b++) { sum += hist[b]; sq += hist[b] * hist[b]; }
    return sum > 0 ? (sq * BINS) / (sum * sum) : 0;
  };
  const lo = bpm > 0 ? bpm * 0.92 : 60, hi = bpm > 0 ? bpm * 1.08 : 180;
  // The longer the stretch, the more exactly the tempo shows; so find it on the opening first and narrow it down on more.
  let best = (rate * 60) / (bpm > 0 ? bpm : 110), range = 0;
  for (const span of [30, 120, Infinity]) {
    const count = Math.min(env.length, Math.round(span * rate));
    const step = 0.006 / (count / rate); // tempo steps that move the last beat of the stretch by 6 ms
    const from = range ? best * (1 - range) : (rate * 60) / hi, to = range ? best * (1 + range) : (rate * 60) / lo;
    let top = -1, pick = best;
    for (let p = from; p <= to; p *= 1 + step) {
      const s = sharp(count, p);
      if (s > top) { top = s; pick = p; }
    }
    best = pick;
    range = step * 2;
    if (count === env.length) break;
  }
  // Where in the beat the onsets pile up.
  foldBeat(env, env.length, best, BINS, hist);
  let at = 0, mean = 0;
  const sm = (b) => 0.25 * hist[(b + BINS - 1) % BINS] + 0.5 * hist[b] + 0.25 * hist[(b + 1) % BINS];
  for (let b = 0; b < BINS; b++) { mean += hist[b] / BINS; if (sm(b) > sm(at)) at = b; }
  const l = sm((at + BINS - 1) % BINS), c = sm(at), r = sm((at + 1) % BINS);
  const fine = l + r - 2 * c < 0 ? (0.5 * (l - r)) / (l + r - 2 * c) : 0;
  const period = best / rate;
  let first = (((at + fine) / BINS) * best) / rate + o.t0;
  first -= Math.floor(first / period) * period;
  // The downbeat: of the four beats of a bar, the one where the bass comes in most.
  let down = first;
  const beats = Math.floor((seconds(audio) - first) / period);
  if (beats >= 12) {
    const sums = [0, 0, 0, 0];
    for (let i = 0; i < beats; i++) {
      const f = Math.round((first + i * period - o.t0) * rate);
      for (let d = -2; d <= 2; d++) if (f + d >= 0 && f + d < env.length) sums[i % 4] += low[f + d] + 0.3 * env[f + d];
    }
    const order = [0, 1, 2, 3].sort((a, b) => sums[b] - sums[a]);
    if (sums[order[0]] > sums[order[1]] * 1.1) down = first + order[0] * period;
  }
  return { bpm: 60 / period, first, down, confidence: mean > 0 ? c / mean : 0 };
}

module.exports = { isFlac, decodeFlac, decodeWav, encodeWav, decodeAudio, renderMix, findBeats, onsetEnvelope, peakOf, seconds, fromDb };
