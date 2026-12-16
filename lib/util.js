/* Shared helpers: base64, UTF-8, WAV, templating, concurrency.
 * Plain CommonJS with no host dependencies so it runs in both UXP and Node (tests). */

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_LOOKUP = (() => {
  const t = new Int16Array(256).fill(-1);
  for (let i = 0; i < B64.length; i++) t[B64.charCodeAt(i)] = i;
  t["-".charCodeAt(0)] = 62; // base64url
  t["_".charCodeAt(0)] = 63;
  return t;
})();

function b64decode(str) {
  const clean = String(str).replace(/[^A-Za-z0-9+/\-_]/g, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let o = 0, buf = 0, bits = 0;
  for (let i = 0; i < clean.length; i++) {
    buf = (buf << 6) | B64_LOOKUP[clean.charCodeAt(i)];
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (buf >> bits) & 0xff;
    }
  }
  return o === out.length ? out : out.slice(0, o);
}

function b64encode(u8) {
  let s = "";
  let i = 0;
  for (; i + 2 < u8.length; i += 3) {
    const n = (u8[i] << 16) | (u8[i + 1] << 8) | u8[i + 2];
    s += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
  }
  const rem = u8.length - i;
  if (rem === 1) {
    const n = u8[i] << 16;
    s += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + "==";
  } else if (rem === 2) {
    const n = (u8[i] << 16) | (u8[i + 1] << 8);
    s += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + "=";
  }
  return s;
}

function utf8(str) {
  if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(str);
  const s = unescape(encodeURIComponent(str));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function concatBytes(chunks) {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

function toBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw new Error("Expected binary data");
}

/* ---------- WAV ---------- */

function ascii(u8, off, len) {
  let s = "";
  for (let i = 0; i < len; i++) s += String.fromCharCode(u8[off + i]);
  return s;
}

function isWav(u8) {
  return u8 && u8.length >= 12 && ascii(u8, 0, 4) === "RIFF" && ascii(u8, 8, 4) === "WAVE";
}

/** Wrap raw little-endian PCM in a WAV header. */
function pcmToWav(pcm, sampleRate = 24000, channels = 1, bitsPerSample = 16) {
  const header = new Uint8Array(44);
  const v = new DataView(header.buffer);
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const w = (off, s) => { for (let i = 0; i < s.length; i++) header[off + i] = s.charCodeAt(i); };
  w(0, "RIFF");
  v.setUint32(4, 36 + pcm.length, true);
  w(8, "WAVE");
  w(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, channels, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, byteRate, true);
  v.setUint16(32, (channels * bitsPerSample) / 8, true);
  v.setUint16(34, bitsPerSample, true);
  w(36, "data");
  v.setUint32(40, pcm.length, true);
  return concatBytes([header, pcm]);
}

/** Duration in seconds of a WAV file, or null if it can't be parsed. */
function wavDuration(u8) {
  if (!isWav(u8)) return null;
  const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let off = 12, byteRate = 0;
  while (off + 8 <= u8.length) {
    const id = ascii(u8, off, 4);
    let size = v.getUint32(off + 4, true);
    if (id === "fmt ") byteRate = v.getUint32(off + 16, true);
    if (id === "data") {
      // Streaming encoders write 0 or 0xFFFFFFFF; fall back to the bytes actually present.
      const remaining = u8.length - (off + 8);
      if (size === 0 || size === 0xffffffff || size > remaining) size = remaining;
      return byteRate ? size / byteRate : null;
    }
    off += 8 + size + (size % 2);
  }
  return null;
}

/** Decode a PCM WAV (8/16/24/32-bit int or 32-bit float) to mono Float32 samples. */
function parseWav(u8) {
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
      if (!fmt) throw new Error("WAV has no format chunk");
      const remaining = u8.length - (off + 8);
      if (size === 0 || size === 0xffffffff || size > remaining) size = remaining;
      const bytes = fmt.bits / 8, frame = bytes * fmt.channels, n = Math.floor(size / frame);
      const samples = new Float32Array(n);
      for (let i = 0, p = off + 8; i < n; i++) {
        let sum = 0;
        for (let c = 0; c < fmt.channels; c++, p += bytes) {
          if (fmt.format === 3) sum += v.getFloat32(p, true);
          else if (fmt.bits === 16) sum += v.getInt16(p, true) / 32768;
          else if (fmt.bits === 24) sum += ((v.getInt8(p + 2) << 16) | v.getUint16(p, true)) / 8388608;
          else if (fmt.bits === 32) sum += v.getInt32(p, true) / 2147483648;
          else if (fmt.bits === 8) sum += (v.getUint8(p) - 128) / 128;
          else throw new Error(`Unsupported WAV bit depth ${fmt.bits}`);
        }
        samples[i] = sum / fmt.channels;
      }
      return { sampleRate: fmt.sampleRate, samples };
    }
    off += 8 + size + (size % 2);
  }
  throw new Error("WAV has no data chunk");
}

/**
 * Mix WAV clips onto one mono 16-bit track. clips: [{ bytes, offset (seconds) }].
 * Clips are resampled (linear) to `sampleRate`; the result is exactly `seconds` long (silence-padded).
 */
function mixWavs(clips, seconds, sampleRate = 24000) {
  const total = Math.max(1, Math.round(seconds * sampleRate));
  const mix = new Float32Array(total);
  for (const clip of clips) {
    const src = parseWav(clip.bytes);
    const ratio = src.sampleRate / sampleRate;
    const start = Math.round(Math.max(0, clip.offset) * sampleRate);
    const n = Math.min(total - start, Math.floor(src.samples.length / ratio));
    for (let i = 0; i < n; i++) {
      const pos = i * ratio, i0 = Math.floor(pos), frac = pos - i0;
      const a = src.samples[i0], b = i0 + 1 < src.samples.length ? src.samples[i0 + 1] : a;
      mix[start + i] += a + (b - a) * frac;
    }
  }
  const pcm = new Uint8Array(total * 2);
  const out = new DataView(pcm.buffer);
  for (let i = 0; i < total; i++) out.setInt16(i * 2, Math.round(Math.max(-1, Math.min(1, mix[i])) * 32767), true);
  return pcmToWav(pcm, sampleRate);
}

/** Pull "rate=24000" out of a mime type like "audio/L16;codec=pcm;rate=24000". */
function rateFromMime(mime, fallback = 24000) {
  const m = /rate=(\d+)/i.exec(mime || "");
  return m ? Number(m[1]) : fallback;
}

/* ---------- templating ---------- */

const WHOLE = /^\{\{\s*([\w:.-]+)\s*\}\}$/;
const ANY = /\{\{\s*([\w:.-]+)\s*\}\}/g;

/**
 * Deep-copy `value`, substituting {{name}} placeholders from `vars`.
 * A string that is exactly "{{name}}" is replaced by the raw value (keeps numbers as numbers);
 * placeholders embedded in longer strings are stringified. Unknown placeholders are left intact.
 */
function fillTemplate(value, vars) {
  if (typeof value === "string") {
    const whole = WHOLE.exec(value);
    if (whole && Object.prototype.hasOwnProperty.call(vars, whole[1])) return vars[whole[1]];
    return value.replace(ANY, (m, k) => (Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m));
  }
  if (Array.isArray(value)) return value.map((v) => fillTemplate(v, vars));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = fillTemplate(v, vars);
    return out;
  }
  return value;
}

/** All placeholder names used anywhere inside a template. */
function findPlaceholders(value, acc = new Set()) {
  if (typeof value === "string") {
    for (const m of value.matchAll(ANY)) acc.add(m[1]);
  } else if (Array.isArray(value)) {
    value.forEach((v) => findPlaceholders(v, acc));
  } else if (value && typeof value === "object") {
    Object.values(value).forEach((v) => findPlaceholders(v, acc));
  }
  return acc;
}

/** Read a dotted/bracketed path such as "data[0].audio". */
function getPath(obj, path) {
  if (!path) return obj;
  return String(path)
    .replace(/\[(\d+)\]/g, ".$1")
    .split(".")
    .filter(Boolean)
    .reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

/* ---------- misc ---------- */

let uidCounter = 0;
function uid(prefix = "id") {
  uidCounter = (uidCounter + 1) % 1e6;
  return `${prefix}_${Date.now().toString(36)}${uidCounter.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function slug(s, max = 24) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max) || "x";
}

function pad(n, w = 2) {
  return String(n).padStart(w, "0");
}

/** Small stable string hash (FNV-1a), used to detect stale generated media. */
function hash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}

/** Frame count for a clip length, honouring model frame rules (LTX wants 8n+1). */
function frameCount(seconds, fps, rule = "8n+1") {
  const raw = Math.max(1, Math.round(seconds * fps));
  const m = /^(\d+)n\+(\d+)$/.exec(String(rule || "").replace(/\s/g, ""));
  if (!m) return raw;
  const step = Number(m[1]), add = Number(m[2]);
  return Math.max(1, Math.round((raw - add) / step)) * step + add;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Run fn over items with at most `limit` in flight. Never rejects: returns per-item results. */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        results[i] = { ok: true, value: await fn(items[i], i) };
      } catch (error) {
        results[i] = { ok: false, error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}

function extOf(name) {
  const m = /\.([a-z0-9]+)$/i.exec(name || "");
  return m ? m[1].toLowerCase() : "";
}

const MIME_EXT = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp",
  "audio/wav": "wav", "audio/x-wav": "wav", "audio/mpeg": "mp3", "audio/mp3": "mp3",
  "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov",
};
const EXT_MIME = Object.fromEntries(Object.entries(MIME_EXT).map(([m, e]) => [e, m]));
EXT_MIME.jpeg = "image/jpeg";

function mimeToExt(mime, fallback = "bin") {
  return MIME_EXT[String(mime || "").split(";")[0].trim().toLowerCase()] || fallback;
}
function extToMime(ext) {
  return EXT_MIME[String(ext).toLowerCase()] || "application/octet-stream";
}

/** Short stable tag from an id, so filenames stay unique when items are reordered or renamed. */
const tag = (id) => String(id || "").slice(-4).replace(/[^a-z0-9]/gi, "x") || "0000";

/** Write without ever replacing an existing file: adds _b, _c… if the name is taken. Returns the path used. */
async function safeWrite(io, rel, bytes) {
  let out = rel;
  if (io.exists) {
    const m = /^(.*?)(\.[a-z0-9]+)$/i.exec(rel) || [rel, rel, ""];
    for (let i = 0; i < 24 && (await io.exists(out)); i++) out = `${m[1]}_${String.fromCharCode(98 + i)}${m[2]}`;
  }
  await io.writeBytes(out, bytes);
  return out;
}

function deepMerge(base, over) {
  if (Array.isArray(over)) return over.slice();
  if (!over || typeof over !== "object") return over === undefined ? base : over;
  const out = base && typeof base === "object" && !Array.isArray(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(over)) out[k] = deepMerge(out[k], v);
  return out;
}

module.exports = {
  b64decode, b64encode, utf8, concatBytes, toBytes,
  isWav, pcmToWav, wavDuration, rateFromMime, parseWav, mixWavs,
  fillTemplate, findPlaceholders, getPath,
  uid, slug, pad, hash, frameCount, sleep, mapLimit,
  extOf, mimeToExt, extToMime, deepMerge, tag, safeWrite,
};
