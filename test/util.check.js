const test = require("node:test");
const assert = require("node:assert/strict");
const U = require("../lib/util.js");

test("base64 round-trips binary and matches Buffer", () => {
  for (const len of [0, 1, 2, 3, 4, 5, 255, 1000]) {
    const u8 = Uint8Array.from({ length: len }, (_, i) => (i * 37 + 11) & 255);
    const b64 = U.b64encode(u8);
    assert.equal(b64, Buffer.from(u8).toString("base64"));
    assert.deepEqual(U.b64decode(b64), u8);
  }
});

test("pcmToWav produces a parseable WAV with the right duration", () => {
  const pcm = new Uint8Array(24000 * 2 * 3); // 3 s mono 16-bit @24k
  const wav = U.pcmToWav(pcm, 24000);
  assert.ok(U.isWav(wav));
  assert.equal(wav.length, pcm.length + 44);
  assert.equal(U.wavDuration(wav), 3);
  assert.equal(U.wavDuration(new Uint8Array(10)), null);
});

test("wavDuration tolerates streaming headers with a 0xFFFFFFFF data size", () => {
  const wav = U.pcmToWav(new Uint8Array(48000), 24000);
  new DataView(wav.buffer).setUint32(40, 0xffffffff, true);
  assert.equal(U.wavDuration(wav), 1);
});

test("fillTemplate keeps types for whole placeholders and leaves unknown ones", () => {
  const wf = { "1": { inputs: { seed: "{{seed}}", text: "a {{prompt}} b", other: "{{nope}}", list: ["{{frames}}"] } } };
  const out = U.fillTemplate(wf, { seed: 42, prompt: "cat", frames: 121 });
  assert.deepEqual(out, { "1": { inputs: { seed: 42, text: "a cat b", other: "{{nope}}", list: [121] } } });
  assert.equal(wf["1"].inputs.seed, "{{seed}}", "input not mutated");
  assert.deepEqual([...U.findPlaceholders(wf)].sort(), ["frames", "nope", "prompt", "seed"]);
});

test("frameCount follows the 8n+1 rule", () => {
  assert.equal(U.frameCount(5, 24, "8n+1"), 121);
  assert.equal(U.frameCount(3, 25, "8n+1"), 73);
  assert.equal(U.frameCount(5, 24, ""), 120);
  for (const s of [1, 2.5, 7, 10]) assert.equal((U.frameCount(s, 24) - 1) % 8, 0);
});

test("mapLimit respects the limit and captures errors", async () => {
  let inFlight = 0, peak = 0;
  const res = await U.mapLimit([1, 2, 3, 4, 5], 2, async (n) => {
    inFlight++; peak = Math.max(peak, inFlight);
    await U.sleep(5);
    inFlight--;
    if (n === 3) throw new Error("boom");
    return n * 2;
  });
  assert.equal(peak, 2);
  assert.deepEqual(res.map((r) => r.ok), [true, true, false, true, true]);
  assert.equal(res[4].value, 10);
});

test("getPath and deepMerge", () => {
  assert.equal(U.getPath({ a: [{ b: "x" }] }, "a[0].b"), "x");
  assert.deepEqual(U.deepMerge({ a: 1, b: { c: 2, d: 3 } }, { b: { c: 9 } }), { a: 1, b: { c: 9, d: 3 } });
});

test("mergeConfig never shares objects with the defaults", () => {
  const { mergeConfig, DEFAULT_CONFIG } = require("../lib/config.js");
  const a = mergeConfig(null);
  a.video.providers.comfyui.maxSeconds = 3;
  a.image.providers.gemini.model = "x";
  assert.equal(DEFAULT_CONFIG.video.providers.comfyui.maxSeconds, 10);
  assert.equal(mergeConfig(null).image.providers.gemini.model, "gemini-3.1-flash-image");
});
