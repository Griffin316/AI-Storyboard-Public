/* Placeholder "slate" cards: a PNG per shot showing who / where / action / dialogue,
 * so the animatic is readable before any image exists. Colour is keyed to the location,
 * so shots in the same place share a tint on the timeline. */

const FONT_DATA = require("./font-data.js");
const { b64decode, hash } = require("./util.js");
const { encodePNG } = require("./png.js");

const FONTS = {};
for (const [name, f] of Object.entries(FONT_DATA)) FONTS[name] = { ...f, bits: b64decode(f.data) };

const FALLBACK = { " ": " ", "\t": " ", "\n": " ", "→": "-" };

function glyph(font, ch) {
  return font.glyphs[ch] || font.glyphs[FALLBACK[ch]] || font.glyphs["?"];
}

function measure(font, text) {
  let w = 0;
  for (const ch of text) w += glyph(font, ch)[0];
  return w;
}

/** Word-wrap to maxWidth; at most maxLines lines, ending with "…" when truncated. */
function wrap(font, text, maxWidth, maxLines = 99) {
  const words = String(text || "").replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  const lines = [];
  let cur = "";
  for (const word of words) {
    const next = cur ? `${cur} ${word}` : word;
    if (measure(font, next) <= maxWidth) { cur = next; continue; }
    if (cur) lines.push(cur);
    cur = word;
    while (measure(font, cur) > maxWidth) { // hard-break very long words
      let cut = cur.length - 1;
      while (cut > 1 && measure(font, cur.slice(0, cut)) > maxWidth) cut--;
      lines.push(cur.slice(0, cut));
      cur = cur.slice(cut);
    }
  }
  if (cur) lines.push(cur);
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    let last = kept[maxLines - 1];
    while (last && measure(font, last + "…") > maxWidth) last = last.slice(0, -1);
    kept[maxLines - 1] = last.trimEnd() + "…";
    return kept;
  }
  return lines;
}

function hsl(h, s, l) {
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
}

class Raster {
  constructor(w, h) { this.w = w; this.h = h; this.px = new Uint8Array(w * h * 3); }
  rect(x, y, w, h, [r, g, b]) {
    const x0 = Math.max(0, x | 0), y0 = Math.max(0, y | 0);
    const x1 = Math.min(this.w, (x + w) | 0), y1 = Math.min(this.h, (y + h) | 0);
    for (let yy = y0; yy < y1; yy++) {
      for (let xx = x0, i = (yy * this.w + x0) * 3; xx < x1; xx++, i += 3) {
        this.px[i] = r; this.px[i + 1] = g; this.px[i + 2] = b;
      }
    }
  }
  /** Draw text with its top (ascent line) at y. Returns the x after the text. */
  text(font, str, x, y, [r, g, b]) {
    let pen = x;
    for (const ch of str) {
      const [adv, ox, oy, gw, gh, off] = glyph(font, ch);
      for (let j = 0; j < gh; j++) {
        const py = (y + oy + j) | 0;
        if (py < 0 || py >= this.h) continue;
        for (let i = 0; i < gw; i++) {
          const px = (pen + ox + i) | 0;
          if (px < 0 || px >= this.w) continue;
          const n = off + j * gw + i;
          const a = ((font.bits[n >> 1] >> (n & 1 ? 0 : 4)) & 15) / 15;
          if (!a) continue;
          const p = (py * this.w + px) * 3;
          this.px[p] += (r - this.px[p]) * a;
          this.px[p + 1] += (g - this.px[p + 1]) * a;
          this.px[p + 2] += (b - this.px[p + 2]) * a;
        }
      }
      pen += adv;
    }
    return pen;
  }
}

/**
 * spec: { index, total, title, duration, characters[], location, time, action, framing,
 *         lines:[{speaker,text}], story, note }
 */
function renderCard(spec, { width = 1280, height = 720 } = {}) {
  const T = FONTS.title, L = FONTS.label, B = FONTS.body;
  const hue = parseInt(hash(String(spec.location || "none").toLowerCase()), 16) % 360;
  const bg = hsl(hue, 0.22, 0.13), band = hsl(hue, 0.3, 0.22), accent = hsl(hue, 0.65, 0.72);
  const fg = [240, 240, 240], muted = [160, 160, 160];
  const r = new Raster(width, height);
  const pad = Math.round(width * 0.035);
  r.rect(0, 0, width, height, bg);

  // Header band: SHOT n / total ........ 6.4 s
  const bandH = T.lineHeight + 28;
  r.rect(0, 0, width, bandH, band);
  r.rect(0, bandH, width, 4, accent);
  const shotLabel = `SHOT ${spec.index}${spec.total ? ` / ${spec.total}` : ""}`;
  const x = r.text(T, shotLabel, pad, 14, fg);
  const dur = spec.duration ? `${Number(spec.duration).toFixed(1)} s` : "";
  if (dur) r.text(T, dur, width - pad - measure(T, dur), 14, accent);
  const titleRoom = width - pad - measure(T, dur) - 30 - (x + 30);
  if (spec.title && titleRoom > 80) r.text(B, wrap(B, spec.title, titleRoom, 1)[0] || "", x + 30, 14 + (T.ascent - B.ascent), muted);

  // Labelled rows
  const labelW = Math.max(...["WHO", "WHERE", "ACTION", "FRAMING", "DIALOGUE"].map((s) => measure(L, s))) + 24;
  const valueX = pad + labelW;
  const valueW = width - valueX - pad;
  const footerH = L.lineHeight + 20;
  let y = bandH + 26;
  const bottom = height - footerH - 10;
  const row = (label, value, maxLines, color = fg) => {
    if (!value || y + B.lineHeight > bottom) return;
    const room = Math.max(1, Math.min(maxLines, Math.floor((bottom - y) / B.lineHeight)));
    r.text(L, label, pad, y + (B.ascent - L.ascent), accent);
    for (const line of wrap(B, value, valueW, room)) {
      r.text(B, line, valueX, y, color);
      y += B.lineHeight;
    }
    y += 12;
  };
  row("WHO", (spec.characters || []).join(", ") || "—", 2);
  row("WHERE", [spec.location, spec.time].filter(Boolean).join(" — ") || "—", 2);
  row("ACTION", spec.action, 5);
  row("FRAMING", spec.framing, 2, muted);
  const lines = (spec.lines || []).filter((l) => l.text);
  if (lines.length && y + B.lineHeight <= bottom) {
    r.text(L, "DIALOGUE", pad, y + (B.ascent - L.ascent), accent);
    for (const l of lines) {
      if (y + B.lineHeight > bottom) break;
      const who = `${String(l.speaker || "").toUpperCase()}: `;
      const wx = r.text(L, who, valueX, y + (B.ascent - L.ascent), muted);
      const [first = "", ...rest] = wrap(B, l.text, valueX + valueW - wx, 99);
      r.text(B, first, wx, y, fg);
      y += B.lineHeight;
      if (rest.length && y + B.lineHeight <= bottom) {
        r.text(B, wrap(B, rest.join(" "), valueW, 1)[0], valueX, y, fg);
        y += B.lineHeight;
      }
      y += 6;
    }
  }

  // Footer
  r.rect(0, height - footerH, width, footerH, band);
  const foot = ["PLACEHOLDER", spec.note, spec.story].filter(Boolean).join("  ·  ");
  r.text(L, wrap(L, foot, width - 2 * pad, 1)[0] || "", pad, height - footerH + 10, muted);

  return encodePNG(width, height, r.px);
}

/** Draw `src` (a Raster) into `dst` at (x, y), enlarged `k` times, with soft edges. */
function blit(dst, src, x, y, k) {
  for (let yy = 0; yy < src.h * k; yy++) {
    const dy = y + yy;
    if (dy < 0 || dy >= dst.h) continue;
    const fy = Math.min(src.h - 1, (yy + 0.5) / k - 0.5), y0 = Math.max(0, Math.floor(fy)), y1 = Math.min(src.h - 1, y0 + 1), wy = Math.max(0, fy - y0);
    for (let xx = 0; xx < src.w * k; xx++) {
      const dx = x + xx;
      if (dx < 0 || dx >= dst.w) continue;
      const fx = Math.min(src.w - 1, (xx + 0.5) / k - 0.5), x0 = Math.max(0, Math.floor(fx)), x1 = Math.min(src.w - 1, x0 + 1), wx = Math.max(0, fx - x0);
      const o = (dy * dst.w + dx) * 3;
      for (let c = 0; c < 3; c++) {
        const a = src.px[(y0 * src.w + x0) * 3 + c], b = src.px[(y0 * src.w + x1) * 3 + c], d = src.px[(y1 * src.w + x0) * 3 + c], e = src.px[(y1 * src.w + x1) * 3 + c];
        dst.px[o + c] = Math.round((a * (1 - wx) + b * wx) * (1 - wy) + (d * (1 - wx) + e * wx) * wy);
      }
    }
  }
}

/**
 * The background of a vertical Short: the film's picture lies across the middle (a band of
 * `pictureHeight`), the caption stands above it in large letters and a line under it says where the
 * whole film is. spec: { caption, footer }. Returns a PNG of width x height.
 */
function renderShortBackground(spec, { width = 1080, height = 1920, pictureHeight = 594 } = {}) {
  const T = FONTS.title;
  const bg = [12, 12, 16], fg = [245, 245, 245], accent = [255, 214, 92], muted = [170, 170, 178];
  const r = new Raster(width, height);
  r.rect(0, 0, width, height, bg);
  const top = Math.round((height - pictureHeight) / 2); // where the picture begins
  const bottom = top + pictureHeight;
  const pad = Math.round(width * 0.07);

  // The caption, twice the size of the title type, its last line just above the picture.
  const k = 2;
  const lines = wrap(T, String(spec.caption || "").toUpperCase(), (width - 2 * pad) / k, 4);
  if (lines.length) {
    const small = new Raster(Math.ceil(width / k), lines.length * T.lineHeight + 8);
    small.rect(0, 0, small.w, small.h, bg);
    lines.forEach((line, i) => small.text(T, line, Math.round((small.w - measure(T, line)) / 2), 4 + i * T.lineHeight, i === lines.length - 1 && lines.length > 1 ? accent : fg));
    blit(r, small, 0, Math.max(Math.round(height * 0.06), top - small.h * k - 36), k);
  }
  // Under the picture: one line, well above the part of the frame the app covers with its own buttons.
  const foot = wrap(T, String(spec.footer || ""), width - 2 * pad, 2);
  foot.forEach((line, i) => r.text(T, line, Math.round((width - measure(T, line)) / 2), bottom + 40 + i * T.lineHeight, muted));
  return encodePNG(width, height, r.px);
}

/**
 * A title card: lettering on a plain background, drawn here and not by an image model, so that every
 * letter is right. spec: { background, lines: [{ text, size: "large" | "small", color }] } (design.js
 * titleCardSpec). The type is set for a frame 1280 wide and enlarged for larger frames.
 */
function renderTitleCard(spec, { width = 1280, height = 720 } = {}) {
  const k = Math.max(1, Math.round(width / 1280));
  const W = Math.ceil(width / k), H = Math.ceil(height / k);
  const bg = spec.background || [0, 0, 0];
  const r = new Raster(W, H);
  r.rect(0, 0, W, H, bg);
  const room = W * 0.86;
  const rows = [];
  for (const line of spec.lines || []) {
    // Large lettering in the display face; a line too long for three rows of it is set smaller.
    let font = line.size === "small" ? FONTS.title : FONTS.display;
    let parts = wrap(font, line.text, room, 4);
    if (font === FONTS.display && parts.length > 3) { font = FONTS.title; parts = wrap(font, line.text, room, 6); }
    parts.forEach((text, i) => rows.push({ font, text, color: line.color || [255, 255, 255], gap: i === parts.length - 1 ? Math.round(FONTS.title.lineHeight * 0.55) : 0 }));
  }
  if (rows.length) rows[rows.length - 1].gap = 0;
  const total = rows.reduce((t, row) => t + row.font.lineHeight + row.gap, 0);
  let y = Math.max(0, Math.round((H - total) / 2));
  for (const row of rows) {
    r.text(row.font, row.text, Math.round((W - measure(row.font, row.text)) / 2), y, row.color);
    y += row.font.lineHeight + row.gap;
  }
  if (k === 1 && W === width && H === height) return encodePNG(width, height, r.px);
  const big = new Raster(width, height);
  big.rect(0, 0, width, height, bg);
  blit(big, r, 0, 0, k);
  return encodePNG(width, height, big.px);
}

module.exports = { renderCard, renderShortBackground, renderTitleCard, wrap, measure, FONTS };
