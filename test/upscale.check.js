/* Upscaling: the SeedVR2 graph as ComfyUI's own template wires it, the job that runs it for a shot,
 * what the timeline does with the result, and Make film with upscaling switched on. */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { mergeConfig } = require("../lib/config.js");
const { ComfyClient } = require("../lib/comfy.js");
const { REGISTRY } = require("../lib/providers.js");
const { seedvr2Upscale, UPSCALE_MODELS } = require("../lib/preset-workflows.js");
const { modelFilesIn, MODEL_FILES } = require("../lib/models.js");
const { upscaleShot } = require("../lib/upscale.js");
const { makeCancel } = require("../lib/net.js");
const B = require("../lib/breakdown.js");
const P = require("../lib/pipeline.js");
const C = require("../lib/cut.js");
const U = require("../lib/util.js");
const { response, mockFetch, memoryIO } = require("./helpers.js");
const { boot, JSDOM } = require("./panel-boot.js");

test("the SeedVR2 graph: wired like ComfyUI's template, every link to a node that is there", () => {
  const g = seedvr2Upscale();
  const types = Object.fromEntries(Object.entries(g).map(([id, n]) => [id, n.class_type]));
  assert.deepEqual(Object.values(types), ["LoadVideo", "GetVideoComponents", "ResizeImageMaskNode", "SeedVR2Preprocess", "VAELoader", "VAEEncode", "UNETLoader",
    "SeedVR2TemporalChunk", "SeedVR2Conditioning", "KSampler", "SeedVR2TemporalMerge", "VAEDecode", "SeedVR2PostProcessing", "CreateVideo", "SaveVideo"]);
  const by = (type) => Object.entries(g).find(([, n]) => n.class_type === type);
  const from = (type, input) => { const l = by(type)[1].inputs[input]; assert.ok(Array.isArray(l), `${type}.${input} is a link`); return `${types[l[0]]}:${l[1]}`; };
  for (const [id, n] of Object.entries(g)) for (const [k, v] of Object.entries(n.inputs)) if (Array.isArray(v)) assert.ok(g[v[0]], `${id}.${k} links to node ${v[0]}`);

  // The picture: frames → enlarged plainly → padded → encoded → split to fit memory → one sampling step → merged → decoded → colours matched to the clip.
  assert.equal(from("GetVideoComponents", "video"), "LoadVideo:0");
  assert.equal(from("ResizeImageMaskNode", "input"), "GetVideoComponents:0");
  assert.deepEqual([by("ResizeImageMaskNode")[1].inputs.resize_type, by("ResizeImageMaskNode")[1].inputs["resize_type.multiplier"], by("ResizeImageMaskNode")[1].inputs.scale_method], ["scale by multiplier", "{{scale}}", "lanczos"]);
  assert.equal(from("SeedVR2Preprocess", "resized_images"), "ResizeImageMaskNode:0");
  assert.equal(from("VAEEncode", "pixels"), "SeedVR2Preprocess:0");
  assert.equal(from("VAEEncode", "vae"), "VAELoader:0");
  assert.equal(from("SeedVR2TemporalChunk", "latent"), "VAEEncode:0");
  assert.equal(by("SeedVR2TemporalChunk")[1].inputs.chunking_mode, "auto", "as many frames at once as the card's free memory takes");
  assert.equal(from("SeedVR2Conditioning", "model"), "UNETLoader:0");
  assert.equal(from("SeedVR2Conditioning", "vae_conditioning"), "SeedVR2TemporalChunk:0");
  assert.deepEqual(["model", "positive", "negative", "latent_image"].map((k) => from("KSampler", k)), ["UNETLoader:0", "SeedVR2Conditioning:0", "SeedVR2Conditioning:1", "SeedVR2TemporalChunk:0"]);
  const k = by("KSampler")[1].inputs;
  assert.deepEqual([k.steps, k.cfg, k.sampler_name, k.scheduler, k.denoise, k.seed], [1, 1, "euler", "simple", 1, "{{seed}}"], "one step, as the model is made for");
  assert.equal(from("SeedVR2TemporalMerge", "latents"), "KSampler:0");
  assert.equal(from("SeedVR2TemporalMerge", "temporal_overlap"), "SeedVR2TemporalChunk:1", "the overlap the split really used");
  assert.equal(from("VAEDecode", "samples"), "SeedVR2TemporalMerge:0");
  assert.equal(from("SeedVR2PostProcessing", "images"), "VAEDecode:0");
  assert.equal(from("SeedVR2PostProcessing", "original_resized_images"), "ResizeImageMaskNode:0");
  assert.equal(by("SeedVR2PostProcessing")[1].inputs.color_correction_method, "lab", "the colours stay the clip's");
  // The sound and the frame rate of the clip pass through.
  assert.deepEqual(["images", "audio", "fps"].map((x) => from("CreateVideo", x)), ["SeedVR2PostProcessing:0", "GetVideoComponents:1", "GetVideoComponents:2"]);
  assert.equal(from("SaveVideo", "video"), "CreateVideo:0");
  assert.deepEqual([by("LoadVideo")[1].inputs.file, by("SaveVideo")[1].inputs.filename_prefix], ["{{video}}", "{{filename_prefix}}"]);

  // Its model files are known, so a ComfyUI without them gets them by itself.
  assert.deepEqual(modelFilesIn(g).sort(), ["seedvr2_3b_int8_convrot.safetensors", "seedvr2_ema_vae_fp16.safetensors"]);
  assert.equal(MODEL_FILES["seedvr2_3b_int8_convrot.safetensors"].dir, "diffusion_models");
  assert.match(MODEL_FILES["seedvr2_ema_vae_fp16.safetensors"].url, /^https:\/\/huggingface\.co\/Comfy-Org\/SeedVR2\/resolve\/main\/vae\//);
  assert.notEqual(seedvr2Upscale(), seedvr2Upscale(), "a fresh graph each time: filling one in changes no other");
  assert.equal(UPSCALE_MODELS["seedvr2-3b"].workflow, seedvr2Upscale);
});

function story() {
  const config = mergeConfig({ video: { provider: "up", providers: { up: { minSeconds: 2, maxSeconds: 10 } } }, image: { provider: "up", providers: { up: {} } }, tts: { provider: "up", providers: { up: {} } } });
  const project = P.newProject("Wand");
  project.shots = B.parseScript("INT. TOWER - NIGHT\nMERLIN reads.\nSHOT: Forest\nTrees sway.\nSHOT: River\nWater flows.");
  const io = memoryIO();
  return { config, project, io };
}

test("upscaling a shot: the clip goes to ComfyUI, comes back twice the size, and belongs to that take", async () => {
  const { config, project, io } = story();
  const [a, b] = project.shots;
  io.files.set("video/shot_001_v2.mp4", Uint8Array.from([1, 2, 3]));
  P.addTake(a, "video", { file: "video/shot_001_v2.mp4", version: 2, duration: 5 });
  const big = Uint8Array.from([9, 9, 9, 9, 9, 9]);
  const fetch = mockFetch([
    ["/upload/image", (url, init) => response({ name: /filename="([^"]+)"/.exec(new TextDecoder().decode(init.body))[1], subfolder: "aistoryboard", type: "input" })],
    ["/prompt", () => response({ prompt_id: "u1", node_errors: {} })],
    ["/history/u1", () => response({ u1: { status: { status_str: "success", completed: true }, outputs: { 15: { images: [{ filename: "shot_001_v2_x2_00001_.mp4", subfolder: "aistoryboard", type: "output" }], animated: [true] } } } })],
    ["/view?", () => response(big)],
  ]);
  const said = [];
  const ctx = { comfy: new ComfyClient({ baseUrl: "http://127.0.0.1:8188", fetch, pollMs: 1 }), cancel: makeCancel(), onProgress: (t) => said.push(t), log() {} };

  // Off: nothing is owed, and the timeline uses the clip as it is.
  assert.deepEqual(P.pendingWork(project, config, "upscale"), []);
  assert.deepEqual(P.sequenceSize(config), { width: 1280, height: 704 });
  config.video.upscale.enabled = true;
  assert.deepEqual(P.pendingWork(project, config, "upscale").map((it) => it.shot), [a], "only shots that have a video");
  assert.deepEqual(P.sequenceSize(config), { width: 2560, height: 1408 }, "new sequences are built at the larger size");
  assert.equal(P.videoFile(a, config), "video/shot_001_v2.mp4", "until the upscaled copy exists, the clip itself");
  assert.equal(P.videoFile(b, config), "");

  const up = await upscaleShot({ shot: a, config, io, ctx });
  assert.deepEqual({ file: up.file, scale: up.scale, model: up.model, bytes: up.bytes }, { file: "video/shot_001_v2_x2.mp4", scale: 2, model: "seedvr2-3b", bytes: 6 });
  assert.deepEqual(io.files.get("video/shot_001_v2_x2.mp4"), big);
  assert.equal(a.video.up, up);
  assert.equal(said[0], "uploading…");
  const upload = new TextDecoder().decode(fetch.calls.find((c) => c.url.endsWith("/upload/image")).init.body);
  assert.match(upload, /filename="shot_001_v2\.mp4"/);
  const sent = JSON.parse(fetch.calls.find((c) => c.url.endsWith("/prompt")).init.body).prompt;
  assert.equal(sent[1].inputs.file, "aistoryboard/shot_001_v2.mp4");
  assert.equal(sent[3].inputs["resize_type.multiplier"], 2, "the factor as a number");
  assert.equal(typeof sent[10].inputs.seed, "number");
  assert.equal(sent[15].inputs.filename_prefix, "aistoryboard/shot_001_v2_x2");

  // Done: nothing is owed, and the timeline takes the upscaled file (the hold of a still is untouched).
  assert.deepEqual(P.pendingWork(project, config, "upscale"), []);
  assert.equal(P.isUpscaled(a.video, config), true);
  assert.equal(P.videoFile(a, config), "video/shot_001_v2_x2.mp4");
  assert.equal(P.pictureClips(a, 0, 5, config)[0].file, "video/shot_001_v2_x2.mp4");
  // Switched off again: the clip itself, and the upscaled file is kept for later.
  config.video.upscale.enabled = false;
  assert.equal(P.pictureClips(a, 0, 5, config)[0].file, "video/shot_001_v2.mp4");
  config.video.upscale.enabled = true;

  // A new take of the video is not upscaled yet: it is owed again, and the timeline shows the new take.
  io.files.set("video/shot_001_v3.mp4", Uint8Array.from([4]));
  P.addTake(a, "video", { file: "video/shot_001_v3.mp4", version: 3, duration: 5 });
  assert.deepEqual(P.pendingWork(project, config, "upscale").map((it) => it.shot), [a]);
  assert.equal(P.videoFile(a, config), "video/shot_001_v3.mp4");
  // Going back to the earlier take brings its upscaled copy back with it.
  P.selectTake(a, "video", "video/shot_001_v2.mp4");
  assert.equal(P.videoFile(a, config), "video/shot_001_v2_x2.mp4");

  // A locked cut knows the upscaled file as this shot's, and fills it in where the plain clip lies.
  io.abs = (rel) => `/story/${rel}`;
  C.applyCut(project, config, io, { name: "Cut", guid: "g1", audioTracks: 2, items: [{ kind: "video", track: 0, path: "/story/video/shot_001_v2.mp4", start: 0, end: 5 }] });
  assert.equal(a.cut.file, "video/shot_001_v2.mp4");
  const fill = C.planFill(project, config);
  assert.deepEqual(fill.ops.map((o) => [o.kind, o.file, o.start]), [["video", "video/shot_001_v2_x2.mp4", 0]]);
  C.applyCut(project, config, io, { name: "Cut", guid: "g1", audioTracks: 2, items: [{ kind: "video", track: 0, path: "/story/video/shot_001_v2_x2.mp4", start: 0, end: 5 }] });
  assert.equal(a.cut.file, "video/shot_001_v2_x2.mp4", "read back from the sequence, the upscaled clip is still shot 1");
  assert.deepEqual(C.planFill(project, config).ops, []);

  await assert.rejects(() => upscaleShot({ shot: b, config, io, ctx }), /no video to upscale yet/);
});

test("upscaling: a ComfyUI without the nodes says to update; a missing model file is fetched and the clip run again", async () => {
  const { config, project, io } = story();
  const [a] = project.shots;
  io.files.set("video/shot_001_v1.mp4", Uint8Array.from([1]));
  P.addTake(a, "video", { file: "video/shot_001_v1.mp4", version: 1, duration: 5 });
  config.video.upscale.enabled = true;
  const old = mockFetch([
    ["/upload/image", () => response({ name: "shot_001_v1.mp4", subfolder: "aistoryboard", type: "input" })],
    ["/prompt", () => response({ error: { type: "invalid_prompt", message: "Cannot execute because node SeedVR2Preprocess does not exist.", details: "Node ID '#4'" }, node_errors: {} }, { status: 400 })],
  ]);
  const ctx = (fetch, extra = {}) => ({ comfy: new ComfyClient({ baseUrl: "http://127.0.0.1:8188", fetch, pollMs: 1 }), cancel: makeCancel(), onProgress() {}, log() {}, ...extra });
  await assert.rejects(() => upscaleShot({ shot: a, config, io, ctx: ctx(old) }), /does not have the SeedVR2 3B nodes yet[^]*version 0\.28[^]*Update ComfyUI/);
  assert.equal(a.video.up, undefined);

  // The model file is not there: it is downloaded into ComfyUI's folder, and the clip is queued again.
  let prompts = 0;
  const fetch = mockFetch([
    ["/upload/image", () => response({ name: "shot_001_v1.mp4", subfolder: "aistoryboard", type: "input" })],
    ["/internal/folder_paths", () => response({ diffusion_models: ["/comfy/models/diffusion_models"], vae: ["/comfy/models/vae"] })],
    ["/prompt", () => (++prompts === 1
      ? response({ error: { type: "prompt_outputs_failed_validation", message: "Prompt outputs failed validation" }, node_errors: { 7: { errors: [{ type: "value_not_in_list", message: "Value not in list", details: "unet_name: 'seedvr2_3b_int8_convrot.safetensors' not in ['ltx.safetensors']" }], class_type: "UNETLoader" } } }, { status: 400 })
      : response({ prompt_id: "u2", node_errors: {} }))],
    ["/history/u2", () => response({ u2: { status: { status_str: "success", completed: true }, outputs: { 15: { images: [{ filename: "x.mp4", subfolder: "aistoryboard", type: "output" }] } } } })],
    ["/view?", () => response(Uint8Array.from([7, 7]))],
  ]);
  const got = [];
  const models = { download: async (url, dest) => { got.push([url, dest]); return { bytes: 1, resumed: false }; }, exists: () => false, dir: "", auto: true, local: true };
  const up = await upscaleShot({ shot: a, config, io, ctx: ctx(fetch, { models, fetch }) });
  assert.equal(up.file, "video/shot_001_v1_x2.mp4");
  assert.equal(prompts, 2);
  // Both files of the model are looked for, so the next refusal (the VAE) does not cost another round.
  assert.deepEqual(got.map(([url, dest]) => [url.replace(/^.*\/main\//, ""), dest.replace(/\\/g, "/")]).sort(), [
    ["diffusion_models/seedvr2_3b_int8_convrot.safetensors", "/comfy/models/diffusion_models/seedvr2_3b_int8_convrot.safetensors"],
    ["vae/seedvr2_ema_vae_fp16.safetensors", "/comfy/models/vae/seedvr2_ema_vae_fp16.safetensors"],
  ]);
});

test("Make film with upscaling on: every clip is upscaled after it is made, and the sequence is built twice the size", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-x2-"));
  const story2 = path.join(tmp, "Wand");
  fs.mkdirSync(story2);
  REGISTRY.tts.fake = async () => ({ bytes: U.pcmToWav(new Uint8Array(4800), 24000), ext: "wav" });
  REGISTRY.image.fake = async () => ({ bytes: Uint8Array.from([1, 2, 3]), ext: "png" });
  REGISTRY.video.fake = async () => ({ bytes: Uint8Array.from([2]), ext: "mp4" });
  REGISTRY.score.fake = async () => { throw new Error("no score in this test"); };
  const b = await boot(tmp, story2);
  const { S, doc, click, type, card } = b;
  // ComfyUI, as far as upscaling talks to it: each clip comes back three bytes long.
  let n = 0;
  const uploaded = [], queued = [];
  b.host.fetch = mockFetch([
    ["/upload/image", (url, init) => { const name = /filename="([^"]+)"/.exec(new TextDecoder().decode(init.body))[1]; uploaded.push(name); return response({ name, subfolder: "aistoryboard", type: "input" }); }],
    ["/prompt", (url, init) => { queued.push(JSON.parse(init.body).prompt); return response({ prompt_id: `p${++n}`, node_errors: {} }); }],
    [/\/history\/p\d+/, (url) => { const id = /history\/(p\d+)/.exec(url)[1]; return response({ [id]: { status: { status_str: "success", completed: true }, outputs: { 15: { images: [{ filename: `${id}.mp4`, subfolder: "aistoryboard", type: "output" }] } } } }); }],
    ["/view?", () => response(Uint8Array.from([8, 8, 8]))],
    ["/queue", () => response({ queue_running: [], queue_pending: [] })],
  ]);
  const logs = () => S.logs.map((l) => l.msg).join("\n");
  try {
    await click('[data-action="chooseFolder"]');
    type('[data-bind="project.title"]', "Wand");
    type('[data-bind="project.script"]', "INT. TOWER - NIGHT\nMERLIN reads by candlelight.\nSHOT: Forest\n[where: Forest]\nTrees sway in the mist.");
    await click('[data-action="breakdown"][data-method="rules"]');

    // Off by default: no Upscale button, no extra step. The switch is where the final film is made.
    assert.equal(doc.querySelector('[data-action="batchUpscale"]'), null);
    await click('[data-tab="publish"]');
    const box = card("Video").querySelector('[data-bind="cfg.video.upscale.enabled"]');
    assert.equal(box.checked, false);
    assert.match(card("Video").textContent, /draws at 1280×704[^]*rebuilt at 2560×1408 in ComfyUI, by NVIDIA's RTX Video[^]*or by SeedVR2/);
    box.checked = true;
    box.dispatchEvent(new b.win.Event("change", { bubbles: true }));
    await b.idle();
    assert.equal(S.config.video.upscale.enabled, true);
    assert.match(card("Video").textContent, /No shot has a video yet\.[^]*Sync builds the sequence at 2560×1408/);

    await click('[data-action="makeFilm"]');
    assert.match(logs(), /Make film, step 7 of 9: upscale/);
    assert.match(logs(), /Make film finished[^]*videos 2\/2 · upscaled 2\/2/);
    assert.deepEqual(uploaded.sort(), S.project.shots.map((s) => s.video.file.split("/").pop()).sort(), "each shot's clip went to ComfyUI");
    assert.equal(queued.length, 2);
    assert.ok(queued.every((g) => g[8].class_type === "SeedVR2TemporalChunk" && g[3].inputs["resize_type.multiplier"] === 2));
    for (const s of S.project.shots) {
      assert.match(s.video.up.file, /^video\/.*_x2\.mp4$/);
      assert.deepEqual([...fs.readFileSync(path.join(story2, s.video.up.file))], [8, 8, 8]);
    }
    // The sequence: twice the size, with the upscaled clips on V1.
    const seq = b.premiere.project.activeSequence;
    assert.deepEqual([seq.settings.w, seq.settings.h], [2560, 1408]);
    assert.deepEqual(b.premiere.track("V1").map((c) => c.name), S.project.shots.map((s) => s.video.up.file.split("/").pop()));
    // On the Activity page each upscaled clip is listed with what it is.
    const made = S.project.activity.flatMap((a) => a.outputs).filter((o) => /_x2\.mp4$/.test(o.file));
    assert.equal(made.length, 2);
    assert.match(made[0].note, /^upscaled ×2 · SeedVR2 · take v1$/);

    // The toolbar has the button now; with everything upscaled nothing is owed, and the tab says so.
    assert.ok(doc.querySelector('[data-action="batchUpscale"]'));
    assert.equal(doc.querySelector('[data-action="batchUpscale"] .badge'), null);
    await click('[data-tab="publish"]');
    assert.match(card("Video").textContent, /All 2 clips are upscaled\./);

    // A new take of one video is owed again: the badge counts it, and Upscale makes just that one.
    await click('[data-tab="shots"]');
    const first = S.project.shots[0];
    globalThis.aiStoryboard.actions.animate({ dataset: { shot: first.id } });
    await b.idle();
    assert.equal(first.video.version, 2);
    assert.equal(first.video.up, undefined);
    assert.equal(doc.querySelector('[data-action="batchUpscale"] .badge').textContent, "1");
    await click('[data-action="batchUpscale"]');
    assert.equal(queued.length, 3);
    assert.match(first.video.up.file, /_v2_x2\.mp4$/);
    assert.match(logs(), /upscaled clips: 1\/1 done/);
  } finally {
    b.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/* ---------------- NVIDIA RTX Video: the second upscaler, from a node pack ---------------- */

const { rtxUpscale } = require("../lib/preset-workflows.js");
const NodePacks = require("../lib/nodepacks.js");

/** ComfyUI with a Manager, as far as installing a node pack talks to it. gen 3 = "/manager", 4 = "/v2/manager". */
function fakeComfyWithManager({ gen = 3, hasNode = false, security = false, busy = false, loads = true, restarts = true } = {}) {
  const base = gen === 4 ? "/v2/manager" : "/manager";
  const st = { node: hasNode, posts: [], polls: 0, down: 0, installed: false, rebooted: false };
  const routes = [
    ["/object_info/", (url) => response(st.node ? { [decodeURIComponent(url.split("/object_info/")[1])]: { input: {} } } : {})],
    ["/queue/status", () => response({ total_count: 1, done_count: ++st.polls > 2 ? 1 : 0, in_progress_count: st.polls > 2 ? 0 : 1, is_processing: st.polls <= 2 })],
    [/\/queue$/, () => response(busy ? { queue_running: [[0, "p1"]], queue_pending: [] } : { queue_running: [], queue_pending: [] })],
    ["/system_stats", () => { if (st.rebooted && st.down++ < 2) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }); return response({ system: {} }); }],
  ];
  if (gen) {
    routes.unshift(
      [`${base}/version`, () => response("V3.44")],
      [`${base}/queue/task`, (url, init) => { st.posts.push(["task", JSON.parse(init.body), init.headers["Content-Type"]]); return security ? response("A security error has occurred. Please check the terminal logs", { status: 403 }) : response(""); }],
      [`${base}/queue/install`, (url, init) => { st.posts.push(["install", JSON.parse(init.body), init.headers["Content-Type"]]); return security ? response("A security error has occurred. Please check the terminal logs", { status: 403 }) : response(""); }],
      [`${base}/queue/start`, (url, init) => { st.posts.push(["start", JSON.parse(init.body), init.headers["Content-Type"]]); st.installed = true; return response(""); }],
      [`${base}/reboot`, () => { st.posts.push(["reboot"]); if (restarts) { st.rebooted = true; if (loads) st.node = true; } return new Promise(() => {}); }],
    );
    if (gen === 3) routes.unshift(["/v2/manager/version", () => response("", { status: 404 })]);
  } else {
    routes.unshift([/manager\/version/, () => response("", { status: 404 })]);
  }
  const fetch = mockFetch(routes);
  return { st, fetch, comfy: new ComfyClient({ baseUrl: "http://127.0.0.1:8188", fetch, pollMs: 1 }) };
}
const RTX = UPSCALE_MODELS["rtx-vsr"];

test("the RTX graph: NVIDIA's node between loading and saving the clip, with the node's own input names", () => {
  const g = rtxUpscale();
  assert.deepEqual(Object.values(g).map((n) => n.class_type), ["LoadVideo", "GetVideoComponents", "RTXVideoSuperResolution", "CreateVideo", "SaveVideo"]);
  assert.deepEqual(g[3].inputs, { images: ["2", 0], resize_type: "scale by multiplier", "resize_type.scale": "{{scale}}", quality: "{{quality}}", strength: 1, image_encoding: "8-bit RGB" });
  assert.deepEqual(g[4].inputs, { images: ["3", 0], audio: ["2", 1], fps: ["2", 2] }, "the sound and the frame rate pass through");
  assert.deepEqual(modelFilesIn(g), [], "no model files: the effect is part of NVIDIA's package");
  assert.deepEqual([RTX.node, RTX.pack.id, RTX.pack.name], ["RTXVideoSuperResolution", "comfyui_nvidia_rtx_nodes", "ComfyUI Nvidia VFX Nodes"]);
  assert.equal(UPSCALE_MODELS["seedvr2-3b"].pack, undefined, "SeedVR2 is part of ComfyUI");
});

test("upscaling with RTX: without the node pack it says where to install; with it the clip is made, beside the SeedVR2 copy", async () => {
  const { config, project, io } = story();
  const [a] = project.shots;
  io.files.set("video/shot_001_v1.mp4", Uint8Array.from([1]));
  P.addTake(a, "video", { file: "video/shot_001_v1.mp4", version: 1, duration: 5 });
  Object.assign(config.video.upscale, { enabled: true, model: "rtx-vsr" });
  const mk = (fetch) => ({ comfy: new ComfyClient({ baseUrl: "http://127.0.0.1:8188", fetch, pollMs: 1 }), cancel: makeCancel(), onProgress() {}, log() {} });

  // The node pack is not in ComfyUI: nothing is sent, and the message says what to press.
  const without = mockFetch([["/object_info/", () => response({})]]);
  await assert.rejects(() => upscaleShot({ shot: a, config, io, ctx: mk(without) }), /does not have NVIDIA RTX Video's nodes yet[^]*“ComfyUI Nvidia VFX Nodes”[^]*press “Install” on the Publish tab/);
  assert.equal(without.calls.length, 1);

  let id = 0;
  const fetch = mockFetch([
    ["/object_info/", () => response({ RTXVideoSuperResolution: {} })],
    ["/upload/image", () => response({ name: "shot_001_v1.mp4", subfolder: "aistoryboard", type: "input" })],
    ["/prompt", () => response({ prompt_id: `r${++id}`, node_errors: {} })],
    [/\/history\/r\d/, (url) => { const p = /history\/(r\d)/.exec(url)[1]; return response({ [p]: { status: { status_str: "success", completed: true }, outputs: { 5: { images: [{ filename: "o.mp4", subfolder: "aistoryboard", type: "output" }] } } } }); }],
    ["/view?", () => response(Uint8Array.from([5, 5]))],
  ]);
  config.video.upscale.rtxQuality = "highbitrate_ultra";
  const up = await upscaleShot({ shot: a, config, io, ctx: mk(fetch) });
  assert.deepEqual({ file: up.file, model: up.model, scale: up.scale }, { file: "video/shot_001_v1_x2_rtx.mp4", model: "rtx-vsr", scale: 2 });
  const sent = JSON.parse(fetch.calls.find((c) => c.url.endsWith("/prompt")).init.body).prompt;
  assert.equal(sent[3].class_type, "RTXVideoSuperResolution");
  assert.deepEqual([sent[3].inputs["resize_type.scale"], sent[3].inputs.quality], [2, "HIGHBITRATE_ULTRA"]);
  assert.equal(sent[5].inputs.filename_prefix, "aistoryboard/shot_001_v1_x2_rtx");
  assert.equal(P.videoFile(a, config), "video/shot_001_v1_x2_rtx.mp4");

  // The other upscaler has not done this clip: with it chosen the clip is owed, and the timeline shows the plain one.
  config.video.upscale.model = "seedvr2-3b";
  assert.equal(P.isUpscaled(a.video, config), false);
  assert.deepEqual(P.pendingWork(project, config, "upscale").map((it) => it.shot), [a]);
  assert.equal(P.videoFile(a, config), "video/shot_001_v1.mp4");
  // A copy by each is kept: going back and forth costs nothing.
  a.video.ups["seedvr2-3b@2"] = { file: "video/shot_001_v1_x2.mp4", scale: 2, model: "seedvr2-3b" };
  assert.equal(P.videoFile(a, config), "video/shot_001_v1_x2.mp4");
  config.video.upscale.model = "rtx-vsr";
  assert.equal(P.videoFile(a, config), "video/shot_001_v1_x2_rtx.mp4");
  assert.deepEqual(P.pendingWork(project, config, "upscale"), []);
  // A clip upscaled before models were recorded (0.22.0) was SeedVR2's.
  const old = { file: "video/x.mp4", up: { file: "video/x_x2.mp4", scale: 2 } };
  assert.equal(P.upOf(old, config), null);
  config.video.upscale.model = "seedvr2-3b";
  assert.equal(P.upOf(old, config).file, "video/x_x2.mp4");
  // A locked cut knows every copy as the shot's.
  io.abs = (rel) => `/story/${rel}`;
  C.applyCut(project, config, io, { name: "Cut", guid: "g", audioTracks: 2, items: [{ kind: "video", track: 0, path: "/story/video/shot_001_v1_x2_rtx.mp4", start: 0, end: 5 }] });
  assert.ok(a.cut, "the RTX copy on the timeline is read as shot 1");

  // A graphics card NVIDIA's effects do not run on: the reason, and the way out.
  const noCuda = mockFetch([
    ["/object_info/", () => response({ RTXVideoSuperResolution: {} })],
    ["/upload/image", () => response({ name: "s.mp4", subfolder: "aistoryboard", type: "input" })],
    ["/prompt", () => response({ prompt_id: "e1", node_errors: {} })],
    ["/history/e1", () => response({ e1: { status: { status_str: "error", completed: false, messages: [["execution_error", { node_type: "RTXVideoSuperResolution", exception_message: "NVIDIA RTX Video Effects require a CUDA device." }]] }, outputs: {} } })],
  ]);
  config.video.upscale.model = "rtx-vsr";
  delete a.video.ups; delete a.video.up;
  await assert.rejects(() => upscaleShot({ shot: a, config, io, ctx: mk(noCuda) }), /could not run on this graphics card[^]*RTX graphics card[^]*SeedVR2 works without it/);
});

test("installing the node pack: queued with ComfyUI-Manager (either generation), ComfyUI restarted, the node is there", async () => {
  const noWait = async () => {};
  for (const gen of [3, 4]) {
    const f = fakeComfyWithManager({ gen });
    const said = [];
    const r = await NodePacks.installPack({ comfy: f.comfy, pack: RTX.pack, node: RTX.node, wait: noWait, onProgress: (t) => said.push(t) });
    assert.deepEqual(r, { installed: true });
    const item = { id: "comfyui_nvidia_rtx_nodes", version: "latest", selected_version: "latest", mode: "cache", channel: "default" };
    if (gen === 3) assert.deepEqual(f.st.posts[0], ["install", { ...item, ui_id: "comfyui_nvidia_rtx_nodes" }, "application/json"]);
    else assert.deepEqual(f.st.posts[0], ["task", { ui_id: "comfyui_nvidia_rtx_nodes", client_id: f.comfy.clientId, kind: "install", params: item }, "application/json"]);
    assert.deepEqual(f.st.posts.slice(1).map((p) => p[0]), ["start", "reboot"], "the Manager works through its queue, then ComfyUI is restarted");
    assert.equal(f.st.posts[1][2], "application/json", "the Manager only takes JSON");
    assert.ok(f.fetch.calls.filter((c) => c.url.includes(gen === 4 ? "/v2/manager/" : "/manager/")).length >= 5);
    assert.ok(said.some((t) => /^installing ComfyUI Nvidia VFX Nodes…/.test(t)) && said.some((t) => /^restarting ComfyUI…/.test(t)));
  }

  // Already there: nothing is installed and ComfyUI is not restarted.
  const there = fakeComfyWithManager({ hasNode: true });
  assert.deepEqual(await NodePacks.installPack({ comfy: there.comfy, pack: RTX.pack, node: RTX.node, wait: noWait }), { already: true });
  assert.deepEqual(there.st.posts, []);
  // ComfyUI is rendering: a restart would throw that away.
  const busy = fakeComfyWithManager({ busy: true });
  await assert.rejects(() => NodePacks.installPack({ comfy: busy.comfy, pack: RTX.pack, node: RTX.node, wait: noWait }), /working on something, and installing restarts it/);
  assert.deepEqual(busy.st.posts, []);
  // No Manager, or one that does not allow it: how to do it by hand.
  const none = fakeComfyWithManager({ gen: 0 });
  await assert.rejects(() => NodePacks.installPack({ comfy: none.comfy, pack: RTX.pack, node: RTX.node, wait: noWait }), /has no Manager to install with[^]*search for “ComfyUI Nvidia VFX Nodes”[^]*github\.com\/Comfy-Org\/ComfyUI_Nvidia_VFX_Nodes/);
  const locked = fakeComfyWithManager({ security: true });
  await assert.rejects(() => NodePacks.installPack({ comfy: locked.comfy, pack: RTX.pack, node: RTX.node, wait: noWait }), /security setting does not let another program install[^]*Manager window/);
  assert.deepEqual(locked.st.posts.map((p) => p[0]), ["install"], "nothing was started or restarted");
  // Installed, restarted, but the nodes did not load (no RTX card, an old PyTorch).
  let now = 0;
  const dud = fakeComfyWithManager({ loads: false });
  await assert.rejects(() => NodePacks.installPack({ comfy: dud.comfy, pack: RTX.pack, node: RTX.node, wait: async (ms) => { now += ms; }, now: () => now }), /was installed, but its nodes did not load[^]*RTX graphics card[^]*cu130/);
  // ComfyUI did not restart by itself.
  now = 0;
  const stuck = fakeComfyWithManager({ restarts: false });
  await assert.rejects(() => NodePacks.installPack({ comfy: stuck.comfy, pack: RTX.pack, node: RTX.node, wait: async (ms) => { now += ms; }, now: () => now }), /did not restart\. Restart it yourself/);
  // Stop ends the waiting.
  const cancel = makeCancel();
  const slow = fakeComfyWithManager();
  await assert.rejects(() => NodePacks.installPack({ comfy: slow.comfy, pack: RTX.pack, node: RTX.node, cancel, wait: async () => cancel.cancel() }), (e) => e.cancelled === true);
});

test("the Publish tab: choosing RTX finds the node pack missing, Install puts it in, and the clips are upscaled with it", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-rtx-"));
  const story2 = path.join(tmp, "Wand");
  fs.mkdirSync(story2);
  REGISTRY.tts.fake = async () => ({ bytes: U.pcmToWav(new Uint8Array(4800), 24000), ext: "wav" });
  REGISTRY.image.fake = async () => ({ bytes: Uint8Array.from([1, 2, 3]), ext: "png" });
  REGISTRY.video.fake = async () => ({ bytes: Uint8Array.from([2]), ext: "mp4" });
  REGISTRY.score.fake = async () => { throw new Error("no score in this test"); };
  const b = await boot(tmp, story2);
  const { S, doc, click, type, card, until } = b;
  const m = fakeComfyWithManager({ gen: 3 });
  const queued = [];
  let n = 0;
  const rest = mockFetch([
    ["/upload/image", () => response({ name: "c.mp4", subfolder: "aistoryboard", type: "input" })],
    ["/prompt", (url, init) => { queued.push(JSON.parse(init.body).prompt); return response({ prompt_id: `p${++n}`, node_errors: {} }); }],
    [/\/history\/p\d+/, (url) => { const id = /history\/(p\d+)/.exec(url)[1]; return response({ [id]: { status: { status_str: "success", completed: true }, outputs: { 5: { images: [{ filename: `${id}.mp4`, subfolder: "aistoryboard", type: "output" }] } } } }); }],
    ["/view?", () => response(Uint8Array.from([6, 6]))],
  ]);
  b.host.fetch = async (url, init) => (/\/(upload\/image|prompt|history\/|view\?)/.test(url) ? rest(url, init) : m.fetch(url, init));
  const change = (sel, value) => { const el = doc.querySelector(sel); if (el.type === "checkbox") el.checked = value; else el.value = value; el.dispatchEvent(new b.win.Event("change", { bubbles: true })); };
  try {
    await click('[data-action="chooseFolder"]');
    type('[data-bind="project.title"]', "Wand");
    type('[data-bind="project.script"]', "INT. TOWER - NIGHT\nMERLIN reads by candlelight.");
    await click('[data-action="breakdown"][data-method="rules"]');
    await click('[data-tab="publish"]');
    change('[data-bind="cfg.video.upscale.enabled"]', true);
    await b.idle();
    // SeedVR2 is part of ComfyUI: nothing to install, nothing is asked.
    assert.deepEqual([...card("Video").querySelectorAll('[data-bind="cfg.video.upscale.model"] option')].map((o) => o.textContent), ["SeedVR2 3B", "NVIDIA RTX Video"]);
    assert.equal(card("Video").querySelector('[data-action="installUpscaler"]'), null);
    assert.equal(m.fetch.calls.length, 0);

    change('[data-bind="cfg.video.upscale.model"]', "rtx-vsr");
    const install = await until(() => card("Video").querySelector('[data-action="installUpscaler"]'), "the missing node pack is noticed");
    assert.match(card("Video").textContent, /ComfyUI does not have NVIDIA RTX Video's nodes yet \(“ComfyUI Nvidia VFX Nodes”\)/);
    assert.match(card("Video").textContent, /seconds per clip; sharpens and cleans what is there, invents nothing/);
    install.click();
    await b.idle();
    assert.equal(S.errors.get("nodepack"), undefined, S.logs.map((l) => l.msg).join("\n"));
    assert.deepEqual(m.st.posts.map((p) => p[0]), ["install", "start", "reboot"]);
    assert.ok(S.logs.some((l) => /ComfyUI Nvidia VFX Nodes is installed and ComfyUI is running again\. NVIDIA RTX Video is ready\./.test(l.msg)));
    assert.equal(card("Video").querySelector('[data-action="installUpscaler"]'), null, "nothing left to install");

    await click('[data-action="makeFilm"]');
    assert.equal(queued.length, 1);
    assert.equal(queued[0][3].class_type, "RTXVideoSuperResolution");
    assert.equal(queued[0][3].inputs.quality, "ULTRA");
    const shot = S.project.shots[0];
    assert.match(shot.video.up.file, /_x2_rtx\.mp4$/);
    assert.deepEqual(b.premiere.track("V1").map((c) => c.name), [shot.video.up.file.split("/").pop()]);
    assert.match(S.project.activity.flatMap((a) => a.outputs).find((o) => /_x2_rtx\.mp4$/.test(o.file)).note, /^upscaled ×2 · RTX · take v1$/);
  } finally {
    b.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
