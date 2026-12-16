/* Model files of the built-in ComfyUI workflows: which ones a workflow names, and fetching the ones
 * ComfyUI does not have (resumable download into its models folder, then the workflow runs again). */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { downloadFile } = require("../cep/net-node.js");
const M = require("../lib/models.js");
const { builtinScoreWorkflows, builtinImageWorkflows, ltx25AudioDriven } = require("../lib/preset-workflows.js");
const { getProvider } = require("../lib/providers.js");
const { mergeConfig } = require("../lib/config.js");
const { ComfyClient } = require("../lib/comfy.js");
const { makeCancel } = require("../lib/net.js");
const { mockFetch, response } = require("./helpers.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DATA = Buffer.from(Array.from({ length: 200000 }, (_, i) => (i * 31 + 7) & 255));

/** A file server that honours Range, can stall or drop a transfer, and counts what it was asked. */
async function fileServer() {
  const state = { hits: [], dropAfter: 0, stallAfter: 0, noLength: false };
  const server = http.createServer((req, res) => {
    state.hits.push({ url: req.url, range: req.headers.range || "" });
    if (req.url === "/moved") { res.writeHead(302, { Location: "/file.bin" }); return res.end(); }
    if (req.url === "/locked") { res.writeHead(401); return res.end("login"); }
    if (req.url !== "/file.bin") { res.writeHead(404); return res.end(); }
    const m = /^bytes=(\d+)-$/.exec(req.headers.range || "");
    const from = m ? Number(m[1]) : 0;
    if (from >= DATA.length) { res.writeHead(416); return res.end(); }
    const body = DATA.subarray(from);
    res.writeHead(m ? 206 : 200, state.noLength ? {} : { "Content-Length": body.length });
    if (state.dropAfter) { const n = state.dropAfter; state.dropAfter = 0; res.write(body.subarray(0, n)); return setTimeout(() => res.destroy(), 20); }
    if (state.stallAfter) { res.write(body.subarray(0, state.stallAfter)); return; } // never ends: the client has to give up
    res.end(body);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { state, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

test("downloadFile: to disk through a .part file, following redirects, continuing an interrupted transfer, stopping on cancel", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-dl-"));
  const srv = await fileServer();
  try {
    // A new folder is made; the file appears under its name only when it is whole.
    const a = path.join(tmp, "models", "vae", "a.safetensors");
    const seen = [];
    assert.deepEqual(await downloadFile(`${srv.url}/moved`, a, { onProgress: (done, total) => seen.push([done, total]) }), { bytes: DATA.length, resumed: false });
    assert.ok(fs.readFileSync(a).equals(DATA));
    assert.ok(!fs.existsSync(`${a}.part`));
    assert.deepEqual(seen.at(-1), [DATA.length, DATA.length]);
    assert.deepEqual(srv.state.hits.map((h) => h.url), ["/moved", "/file.bin"]);

    // The connection drops: what arrived stays as .part, and the next call asks only for the rest.
    const b = path.join(tmp, "b.safetensors");
    srv.state.dropAfter = 50000;
    await assert.rejects(downloadFile(`${srv.url}/file.bin`, b), /connection was lost|aborted|socket hang up|ECONNRESET/i);
    assert.ok(!fs.existsSync(b), "an unfinished file never gets the real name");
    const had = fs.statSync(`${b}.part`).size;
    assert.ok(had > 0 && had < DATA.length);
    srv.state.hits.length = 0;
    assert.deepEqual(await downloadFile(`${srv.url}/file.bin`, b), { bytes: DATA.length, resumed: true });
    assert.equal(srv.state.hits[0].range, `bytes=${had}-`);
    assert.ok(fs.readFileSync(b).equals(DATA), "the two halves make the same file");

    // A .part that cannot be continued (it is already as long as the file) is started over.
    const c = path.join(tmp, "c.safetensors");
    fs.writeFileSync(`${c}.part`, Buffer.alloc(DATA.length + 10, 1));
    assert.deepEqual(await downloadFile(`${srv.url}/file.bin`, c), { bytes: DATA.length, resumed: false });
    assert.ok(fs.readFileSync(c).equals(DATA));

    // Cancel: the transfer stops at once and the .part stays for next time.
    const d = path.join(tmp, "d.safetensors");
    const cancel = makeCancel();
    srv.state.stallAfter = 30000;
    const run = downloadFile(`${srv.url}/file.bin`, d, { signal: cancel.signal });
    await sleep(80);
    cancel.cancel();
    await assert.rejects(run, { name: "AbortError" });
    assert.ok(!fs.existsSync(d) && fs.existsSync(`${d}.part`));
    // A server that stops sending is given up on.
    await assert.rejects(downloadFile(`${srv.url}/file.bin`, path.join(tmp, "e.safetensors"), { idleMs: 120 }), /stopped sending/);
    srv.state.stallAfter = 0;

    // Errors carry the status; nothing is left behind under the real name.
    await assert.rejects(downloadFile(`${srv.url}/locked`, path.join(tmp, "f.safetensors")), (e) => e.status === 401);
    await assert.rejects(downloadFile(`${srv.url}/nope`, path.join(tmp, "g.safetensors")), (e) => e.status === 404);
    assert.ok(!fs.existsSync(path.join(tmp, "f.safetensors")));
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("every model file of the built-in workflows that ComfyUI's templates link to is known, with its folder", () => {
  const score = builtinScoreWorkflows();
  assert.deepEqual(M.modelFilesIn(score.music), ["acestep_v1.5_xl_turbo_bf16.safetensors", "qwen_0.6b_ace15.safetensors", "qwen_4b_ace15.safetensors", "ace_1.5_vae.safetensors"]);
  assert.deepEqual(M.modelFilesIn(score.sound), ["stable_audio_3_medium.safetensors", "t5gemma_b_b_ul2.safetensors"]);
  const image = builtinImageWorkflows(true);
  assert.deepEqual(M.modelFilesIn(image.text).sort(), ["flux2-vae.safetensors", "flux3-image-klein-base-int8-convrot.safetensors", "qwen3.5_9b_flux3_prompt_upsampler_w4a8.safetensors", "qwen3vl_4b_int8_convrot.safetensors"]);
  assert.equal(M.modelFilesIn(ltx25AudioDriven()).length, 5);
  for (const [name, f] of Object.entries(M.MODEL_FILES)) {
    assert.match(f.url, /^https:\/\/huggingface\.co\/[\w.-]+\/[\w.-]+\/resolve\/main\//, name);
    assert.ok(f.url.endsWith(`/${name}`), name);
    assert.ok(["diffusion_models", "text_encoders", "vae", "checkpoints", "latent_upscale_models"].includes(f.dir), name);
  }
  assert.deepEqual(M.modelFilesIn({ 1: { inputs: { ckpt_name: "my_own_model.safetensors", text: "qwen_4b_ace15.safetensors is mentioned here" } } }), [], "only loader values, and only files that are known");
});

test("a built-in workflow ComfyUI turns down for a missing model file: the file is downloaded and the workflow runs again", async () => {
  const config = mergeConfig({ score: { provider: "comfyui" } });
  const rejected = { error: { type: "prompt_outputs_failed_validation", message: "Prompt outputs failed validation" }, node_errors: { 2: { errors: [{ type: "value_not_in_list", details: "clip_name1: 'qwen_0.6b_ace15.safetensors' not in ['gemma_3_12B_it.safetensors']" }] } } };
  const folders = { diffusion_models: ["C:\\ComfyUI\\models\\unet", "C:\\ComfyUI\\models\\diffusion_models"], text_encoders: ["C:\\ComfyUI\\models\\text_encoders", "C:\\ComfyUI\\models\\clip"], vae: ["C:\\ComfyUI\\models\\vae"], checkpoints: ["C:\\ComfyUI\\models\\checkpoints"] };
  // The VAE is already there, in a folder ComfyUI also reads.
  const disk = new Set(["C:\\ComfyUI\\models\\vae\\ace_1.5_vae.safetensors", "C:\\ComfyUI\\models\\clip\\qwen_4b_ace15.safetensors"]);
  const make = (extra = {}) => {
    const logs = [], progress = [], downloads = [];
    let queued = 0;
    const fetch = mockFetch([
      ["/internal/folder_paths", () => response(folders)],
      ["/prompt", () => (++queued, ["acestep_v1.5_xl_turbo_bf16.safetensors", "qwen_0.6b_ace15.safetensors"].every((n) => [...disk].some((f) => f.endsWith(`\\${n}`) || f.endsWith(`/${n}`))) ? response({ prompt_id: "p1" }) : response(rejected, { status: 400 }))],
      ["/history/p1", () => response({ p1: { status: { completed: true }, outputs: { 9: { audio: [{ filename: "a.flac", subfolder: "", type: "output" }] } } } })],
      ["/view?", () => response(Uint8Array.from([1, 2, 3]))],
    ]);
    const cancel = makeCancel();
    const ctx = {
      fetch, log: (m) => logs.push(m), onProgress: (t) => progress.push(t), cancel, comfy: new ComfyClient({ fetch, pollMs: 1 }),
      models: {
        local: true, auto: true, dir: "", exists: (f) => disk.has(f),
        download: async (url, dest, { onProgress }) => { downloads.push([url, dest]); onProgress(2.5e9, 5e9); disk.add(dest); return { bytes: 5e9, resumed: false }; },
        ...extra,
      },
    };
    return { ctx, logs, progress, downloads, queued: () => queued, cancel };
  };
  const req = { kind: "music", prompt: "solo harp", duration: 20, seed: 1, bpm: 70, key: "E minor" };
  const p = getProvider(config, "score");

  const a = make();
  const out = await p.run(req, a.ctx);
  assert.deepEqual([...out.bytes], [1, 2, 3]);
  assert.equal(a.queued(), 2, "turned down once, then accepted");
  assert.deepEqual(a.downloads, [
    ["https://huggingface.co/Comfy-Org/ace_step_1.5_ComfyUI_files/resolve/main/split_files/diffusion_models/acestep_v1.5_xl_turbo_bf16.safetensors", "C:\\ComfyUI\\models\\diffusion_models\\acestep_v1.5_xl_turbo_bf16.safetensors"],
    ["https://huggingface.co/Comfy-Org/ace_step_1.5_ComfyUI_files/resolve/main/split_files/text_encoders/qwen_0.6b_ace15.safetensors", "C:\\ComfyUI\\models\\text_encoders\\qwen_0.6b_ace15.safetensors"],
  ], "only what is missing, each into the folder of its kind");
  assert.match(a.logs.join("\n"), /ComfyUI does not have acestep_v1\.5_xl_turbo_bf16\.safetensors yet: downloading it to C:\\ComfyUI\\models\\diffusion_models\\acestep_v1\.5_xl_turbo_bf16\.safetensors \(1 of 2\)/);
  assert.match(a.logs.join("\n"), /✓ qwen_0\.6b_ace15\.safetensors is in ComfyUI's text_encoders folder\./);
  assert.ok(a.progress.includes("downloading acestep_v1.5_xl_turbo_bf16.safetensors (1 of 2): 2.5 GB of 5.0 GB (50%)"), a.progress.join(" | "));

  // A models folder set by hand is used as it is, without asking ComfyUI.
  for (const f of [...disk]) if (/acestep|0\.6b/.test(f)) disk.delete(f);
  const b = make({ dir: "D:/Comfy/models/", local: false });
  await p.run(req, b.ctx);
  assert.deepEqual(b.downloads.map((d) => d[1]), ["D:/Comfy/models/diffusion_models/acestep_v1.5_xl_turbo_bf16.safetensors", "D:/Comfy/models/text_encoders/qwen_0.6b_ace15.safetensors", "D:/Comfy/models/text_encoders/qwen_4b_ace15.safetensors", "D:/Comfy/models/vae/ace_1.5_vae.safetensors"]);
  for (const f of [...disk]) if (f.startsWith("D:/")) disk.delete(f);
  assert.ok(!b.ctx.fetch.calls.some((c) => /folder_paths/.test(c.url)));

  // When it cannot be done, the first error stands, with what the workflow needs and why nothing was fetched.
  const off = make({ auto: false });
  await assert.rejects(p.run(req, off.ctx), /HTTP 400.*The built-in music workflow needs the model files of ComfyUI's “ACE-Step 1\.5XL Turbo” template/);
  assert.match(off.logs.join("\n"), /The missing model file was not downloaded: autoDownloadModels is off/);
  assert.equal(off.downloads.length, 0);
  const remote = make({ local: false });
  await assert.rejects(p.run(req, remote.ctx), /HTTP 400/);
  assert.match(remote.logs.join("\n"), /ComfyUI runs on another computer/);
  const uxp = make();
  uxp.ctx.models = null;
  await assert.rejects(p.run(req, uxp.ctx), /HTTP 400/);
  // A file behind a login: said plainly, and the first error stands.
  const locked = make({ download: async () => { throw Object.assign(new Error("HTTP 401 from huggingface.co"), { status: 401 }); } });
  await assert.rejects(p.run(req, locked.ctx), /HTTP 400/);
  assert.match(locked.logs.join("\n"), /⚠ Downloading acestep_v1\.5_xl_turbo_bf16\.safetensors failed: HTTP 401 from huggingface\.co\. This file needs a Hugging Face login/);
  // A dropped connection is continued; Abort ends it and is not reported as a failure of the workflow.
  let tries = 0;
  const flaky = make({ download: async (url, dest) => { if (++tries < 3) throw new Error("socket hang up"); disk.add(dest); return { bytes: 1, resumed: true }; } });
  await p.run(req, flaky.ctx);
  assert.match(flaky.logs.join("\n"), /was interrupted \(socket hang up\); continuing it\./);
  for (const f of [...disk]) if (/acestep|0\.6b/.test(f)) disk.delete(f);
  const stopped = make();
  stopped.ctx.models.download = async () => { stopped.cancel.cancel(); throw Object.assign(new Error("The download was cancelled"), { name: "AbortError" }); };
  await assert.rejects(p.run(req, stopped.ctx), { name: "AbortError" });
  assert.doesNotMatch(stopped.logs.join("\n"), /failed/);
});
