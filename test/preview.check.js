/* Small previews: a picture of 4 megapixels is shown in the panel as a copy at most 640 wide (a story of
 * fifty shots shown full size ran a panel out of memory). Checked in Chromium, where the panel draws. */
const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const { shrinkImage } = require("../lib/preview.js");

let chromium = null;
try { ({ chromium } = require("playwright")); } catch { chromium = null; }

/** A PNG of w x h (a gradient). */
function png(w, h) {
  const crc = (buf) => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = x % 256; raw[o + 1] = y % 256; raw[o + 2] = 128; } }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

test("a picture of 2304 x 1728 becomes a JPEG 640 wide, the same shape, far smaller", { skip: !chromium && "Playwright is not installed" }, async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const big = png(2304, 1728);
    const r = await page.evaluate(async ([src, b64]) => {
      // eslint-disable-next-line no-eval
      const shrink = eval(`(${src})`);
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const out = await shrink(bytes, "image/png", 640);
      return { width: out.width, height: out.height, size: out.bytes.length, jpeg: out.bytes[0] === 0xff && out.bytes[1] === 0xd8 };
    }, [shrinkImage.toString(), big.toString("base64")]);
    assert.deepEqual([r.width, r.height, r.jpeg], [640, 480, true]);
    assert.ok(r.size < big.length / 4, `${r.size} bytes from ${big.length}`);
    // A small picture stays its own size.
    const s = await page.evaluate(async ([src, b64]) => { const shrink = eval(`(${src})`); const out = await shrink(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), "image/png", 640); return [out.width, out.height]; }, [shrinkImage.toString(), png(300, 200).toString("base64")]);
    assert.deepEqual(s, [300, 200]);
  } finally {
    await browser.close();
  }
});
