/* Takes, collision-proof files, lip sync, retry/cancel/resume and the locked cut. */
const test = require("node:test");
const assert = require("node:assert/strict");
const { mergeConfig } = require("../lib/config.js");
const { REGISTRY, getProvider, supportsLipsync } = require("../lib/providers.js");
const { ComfyClient } = require("../lib/comfy.js");
const { retryingFetch, makeCancel, isCancel } = require("../lib/net.js");
const B = require("../lib/breakdown.js");
const P = require("../lib/pipeline.js");
const D = require("../lib/design.js");
const C = require("../lib/cut.js");
const U = require("../lib/util.js");
const { memoryIO, response, mockFetch } = require("./helpers.js");

let counter = 0;
const seen = { image: [], video: [] };
const wav = (secs) => U.pcmToWav(new Uint8Array(Math.round(secs * 24000) * 2).fill(40), 24000);
REGISTRY.tts.t2 = async (req) => ({ bytes: wav(req.text.length / 10), ext: "wav" });
REGISTRY.image.t2 = async (req) => { seen.image.push(req); return { bytes: Uint8Array.from([++counter]), ext: "png" }; };
REGISTRY.video.t2 = async (req) => { seen.video.push(req); return { bytes: Uint8Array.from([++counter]), ext: "mp4" }; };

function setup(over = {}) {
  const config = mergeConfig(U.deepMerge({
    tts: { provider: "t2", providers: { t2: { defaultVoice: "V" } } },
    image: { provider: "t2", providers: { t2: { maxRefImages: 4 } } },
    video: { provider: "t2", trimEndFrames: 0, providers: { t2: { minSeconds: 2, maxSeconds: 10 } } }, // these tests are about other things: every frame of a clip is used (see growth.check.js for the frames left off)
  }, over));
  const project = P.newProject("Test");
  project.shots = B.parseScript(`INT. TOWER - NIGHT
MERLIN reads.
MERLIN: Ten letters!
> Narration here.
SHOT: Forest
Trees sway.
SHOT: River
Water flows.`);
  D.syncEntities(project);
  return { config, project, io: memoryIO(), ctx: { log() {} } };
}

test("files never collide when shots are reordered, split or re-created", async () => {
  const { config, project, io, ctx } = setup();
  const [a, b] = project.shots;
  await P.generateShotImage({ project, shot: a, config, io, ctx });
  const aBytes = [...io.files.get(a.image.file)];
  [project.shots[0], project.shots[1]] = [b, a]; // B is now shot 1
  await P.generateShotImage({ project, shot: b, config, io, ctx }); // memoryIO throws on any overwrite
  assert.notEqual(a.image.file, b.image.file);
  assert.deepEqual([...io.files.get(a.image.file)], aBytes, "A's image is untouched");
  await P.ensureCards({ project, config, io });
  project.shots.reverse();
  await P.ensureCards({ project, config, io });
  for (const line of a.lines) await P.generateLineAudio({ project, shot: a, line, config, io, ctx });

  // Even an identical name is never overwritten.
  const first = await U.safeWrite(io, "x/same.png", Uint8Array.from([1]));
  const second = await U.safeWrite(io, "x/same.png", Uint8Array.from([2]));
  assert.deepEqual([first, second], ["x/same.png", "x/same_b.png"]);
  assert.deepEqual([...io.files.get("x/same.png")], [1]);
});

test("takes: each generation adds one with its own seed; select and remove", async () => {
  const { config, project, io, ctx } = setup();
  const shot = project.shots[0];
  shot.seed = 100;
  for (let i = 0; i < 3; i++) await P.generateShotImage({ project, shot, config, io, ctx });
  assert.deepEqual(shot.imageTakes.map((t) => [t.version, t.seed]), [[1, 100], [2, 101], [3, 102]]);
  assert.equal(shot.image.version, 3, "newest take is selected");
  assert.equal(new Set(shot.imageTakes.map((t) => t.file)).size, 3);

  await P.animateShot({ project, shot, config, io, ctx });
  assert.equal(P.videoStatus(project, shot, config).status, "ok");
  P.selectTake(shot, "image", shot.imageTakes[0].file);
  assert.equal(shot.image.version, 1);
  assert.deepEqual(P.videoStatus(project, shot, config), { status: "stale", reason: "image changed" });
  assert.equal(P.pendingWork(project, config, "video").length, 1);

  P.removeTake(shot, "image", shot.imageTakes[0].file);
  assert.deepEqual([shot.imageTakes.length, shot.image.version], [2, 3], "removing the selected take selects the newest");
  assert.throws(() => P.selectTake(shot, "image", "nope.png"), /No such take/);

  // Survives a save/load round trip (selected take and list entry become separate objects).
  const loaded = D.migrateProject(JSON.parse(JSON.stringify(project)));
  P.selectTake(loaded.shots[0], "image", loaded.shots[0].imageTakes[0].file);
  assert.equal(loaded.shots[0].image.version, 2);
  assert.equal(P.nextVersion(loaded.shots[0], "image"), 4);

  const line = shot.lines[0];
  await P.generateLineAudio({ project, shot, line, config, io, ctx });
  await P.generateLineAudio({ project, shot, line, config, io, ctx });
  assert.deepEqual(line.audioTakes.map((t) => t.version), [1, 2]);
});

test("lip sync: mode selection, mixed voice track, staleness", async () => {
  const workflow = { 1: { inputs: { image: "{{image}}", audio: "{{audio}}", text: "{{prompt}}", len: "{{frames}}" } } };
  const { config, project, io } = setup({ video: { provider: "comfyui", providers: { comfyui: { builtinWorkflows: false, workflow: { 1: { inputs: { image: "{{image}}" } } } } } } });
  const [tower, forest] = project.shots;
  assert.deepEqual(P.onScreenLines(project, tower).map((l) => l.speaker), ["Merlin"], "narration is never lip-synced");
  assert.equal(supportsLipsync(config), false);
  assert.equal(P.videoMode(project, tower, config), "motion", "auto falls back without a lip-sync workflow");
  assert.ok(P.shotIssues(project, tower, config).some((i) => /mouths won't match/.test(i.msg)));
  tower.videoMode = "lipsync";
  assert.ok(P.shotIssues(project, tower, config).some((i) => i.level === "warn" && /no audio-driven video workflow is available/.test(i.msg)));
  tower.videoMode = "auto";

  config.video.providers.comfyui.lipsyncWorkflow = workflow;
  assert.equal(P.videoMode(project, tower, config), "lipsync");
  assert.equal(P.videoMode(project, forest, config), "motion", "silent shot");
  tower.videoMode = "motion";
  assert.equal(P.videoMode(project, tower, config), "motion", "per-shot override");
  tower.videoMode = "auto";

  // Fake ComfyUI
  const uploads = [];
  let queued = null;
  const fetch = mockFetch([
    ["/upload/image", (url, init) => { const name = /filename="([^"]+)"/.exec(new TextDecoder().decode(init.body))[1]; uploads.push({ name, size: init.body.length }); return response({ name, subfolder: "aistoryboard" }); }],
    ["/prompt", (url, init) => { queued = JSON.parse(init.body).prompt; return response({ prompt_id: "p1" }); }],
    ["/history/p1", () => response({ p1: { status: { completed: true }, outputs: { 9: { images: [{ filename: "out.mp4", subfolder: "", type: "output" }] } } } })],
    ["/view?", () => response(Uint8Array.from([7]))],
  ]);
  const ctx = { log() {}, comfy: new ComfyClient({ fetch, pollMs: 1 }) };
  REGISTRY.image.t2 = async () => ({ bytes: Uint8Array.from([++counter]), ext: "png" });
  await P.generateShotImage({ project, shot: tower, config, io, ctx });
  await assert.rejects(P.animateShot({ project, shot: tower, config, io, ctx }), /voice-driven, so it needs the voice first/);

  for (const line of tower.lines) await P.generateLineAudio({ project, shot: tower, line, config, io, ctx });
  const take = await P.animateShot({ project, shot: tower, config, io, ctx });
  assert.equal(take.mode, "lipsync");
  assert.deepEqual(uploads.map((u) => u.name.split(".").pop()), ["png", "wav"]);
  assert.equal(queued[1].inputs.audio, `aistoryboard/${uploads[1].name}`);
  assert.equal(queued[1].inputs.len, take.frames);

  // The mix: exactly the clip length, Merlin's line at the lead-in, silence where the narrator speaks.
  const mix = io.files.get(take.mixFile);
  assert.ok(Math.abs(U.wavDuration(mix) - take.duration) < 0.001);
  const { samples } = U.parseWav(mix);
  const at = (t) => Math.abs(samples[Math.round(t * 24000)]) > 0.0001;
  const [merlin, narrator] = P.lineLayout(tower, config);
  assert.equal(at(0.1), false, "silent during lead-in");
  assert.equal(at(merlin.offset + 0.1), true, "Merlin's line is in the mix");
  assert.equal(at(narrator.offset + 0.3), false, "narration is left out");

  assert.equal(P.videoStatus(project, tower, config).status, "ok");
  await P.generateLineAudio({ project, shot: tower, line: tower.lines[0], config, io, ctx }); // new voice take
  assert.deepEqual(P.videoStatus(project, tower, config), { status: "stale", reason: "voice changed" });

  // A motion take is flagged once lip sync becomes possible.
  await P.generateShotImage({ project, shot: forest, config, io, ctx });
  const m = await P.animateShot({ project, shot: forest, config, io, ctx });
  assert.equal(m.mode, "motion");
  assert.equal(uploads.at(-1).name.endsWith(".png"), true, "no audio uploaded for motion shots");
});

test("retryingFetch: backs off on 429/5xx/network errors, honours Retry-After, stops on cancel", async () => {
  const waits = [];
  const wait = async (ms) => { waits.push(ms); };
  let n = 0;
  const flaky = async () => {
    n++;
    if (n === 1) return response("slow down", { status: 429, headers: { "Retry-After": "2" } });
    if (n === 2) throw new Error("socket hang up");
    if (n === 3) return response("overloaded", { status: 503 });
    return response({ ok: true });
  };
  const logs = [];
  const res = await retryingFetch(flaky, { baseMs: 100, wait, log: (m) => logs.push(m) })("https://api.example.com/x", { method: "POST" });
  assert.equal(res.status, 200);
  assert.equal(n, 4);
  assert.equal(waits[0], 2000, "Retry-After wins");
  assert.ok(waits[1] >= 150 && waits[1] <= 250 && waits[2] >= 300 && waits[2] <= 500, `exponential: ${waits}`);
  assert.match(logs[0], /HTTP 429 from api\.example\.com; retry 1\/4/);

  n = 0;
  const bad = await retryingFetch(async () => { n++; return response("nope", { status: 400 }); }, { wait })("u");
  assert.deepEqual([bad.status, n], [400, 1], "client errors are not retried");

  n = 0;
  const always = await retryingFetch(async () => { n++; return response("x", { status: 500 }); }, { retries: 2, wait })("u");
  assert.deepEqual([always.status, n], [500, 3], "gives up after the retry budget");

  n = 0;
  await retryingFetch(async () => { n++; return response("x", { status: 500 }); }, { wait, retryPost: false })("u", { method: "POST" });
  assert.equal(n, 1, "non-idempotent POSTs are not retried when asked");

  const cancel = makeCancel();
  let fired = 0;
  cancel.onCancel(() => fired++);
  const p = retryingFetch(async () => response("x", { status: 503 }), { cancel, wait: async () => { cancel.cancel(); } })("u");
  await assert.rejects(p, (e) => isCancel(e));
  assert.equal(fired, 1);
});

test("ComfyUI jobs: progress, cancel (dequeue/interrupt) and resume after a restart", async () => {
  const { config, project, io } = setup({ video: { provider: "comfyui", providers: { comfyui: { workflow: { 1: { inputs: { image: "{{image}}", seed: "{{seed}}" } } } } } } });
  const shot = project.shots[1];
  REGISTRY.image.t2 = async () => ({ bytes: Uint8Array.from([++counter]), ext: "png" });
  let state = "pending";
  const posts = [];
  let prompts = 0;
  const routes = [
    ["/upload/image", () => response({ name: "a.png", subfolder: "" })],
    ["/prompt", () => { prompts++; return response({ prompt_id: "job1" }); }],
    ["/interrupt", (u) => { posts.push("interrupt"); return response({}); }],
    ["/queue", (u, init) => {
      if (init.method === "POST") { posts.push(`delete ${JSON.parse(init.body).delete}`); return response({}); }
      return response({ queue_running: state === "running" ? [[0, "job1"]] : [[0, "other"]], queue_pending: state === "pending" ? [[1, "job1"]] : [] });
    }],
    ["/history/job1", () => (state === "done" ? response({ job1: { status: { completed: true }, outputs: { 9: { gifs: [{ filename: "v.mp4", subfolder: "", type: "output" }] } } } }) : response({}))],
    ["/view?", () => response(Uint8Array.from([42]))],
  ];
  const fetch = mockFetch(routes);
  const comfy = new ComfyClient({ fetch, pollMs: 1 });
  await P.generateShotImage({ project, shot, config, io, ctx: {} });

  // 1. Cancel while queued → removed from ComfyUI's queue, pending record dropped.
  const cancel = makeCancel();
  const progress = [];
  let persisted = 0;
  const ctx = { log() {}, comfy, cancel, persist: async () => { persisted++; }, onProgress: (t) => { progress.push(t); if (progress.length === 3) cancel.cancel(); } };
  await assert.rejects(P.animateShot({ project, shot, config, io, ctx }), (e) => isCancel(e));
  assert.ok(progress.includes("queued, 1 ahead"), progress.join("|"));
  assert.deepEqual(posts, ["delete job1"]);
  assert.deepEqual(project.pendingJobs, []);
  assert.ok(persisted >= 2, "saved when queued and when dropped");
  assert.equal(shot.video, null);

  // 2. Cancel while rendering → interrupt.
  state = "running";
  const c2 = makeCancel();
  await assert.rejects(P.animateShot({ project, shot, config, io, ctx: { ...ctx, cancel: c2, onProgress: () => c2.cancel() } }), (e) => isCancel(e));
  assert.equal(posts.at(-1), "interrupt");

  // 3. Panel "closes" mid-render: the record stays, and a later session collects the same job.
  state = "running";
  const dying = P.animateShot({ project, shot, config, io, ctx: { log() {}, persist: async () => {}, comfy: new ComfyClient({ fetch: async (url, init) => { if (url.includes("/history/")) throw new Error("panel closed"); return fetch(url, init); }, pollMs: 1 }) } });
  await assert.rejects(dying, /panel closed/);
  assert.equal(project.pendingJobs.length, 1, "kept for resume");
  const job = JSON.parse(JSON.stringify(project.pendingJobs))[0]; // as reloaded from storyboard.json
  assert.deepEqual([job.kind, job.shotId, job.promptId, job.meta.version], ["video", shot.id, "job1", 1], "cancelled renders don't use up take numbers");
  assert.equal(P.pendingWork(project, config, "video").length, 0, "not queued twice while a job is pending");

  state = "done";
  const before = prompts;
  project.pendingJobs = [job];
  const take = await P.animateShot({ project, shot, config, io, ctx: { log() {}, comfy }, resume: job });
  assert.equal(prompts, before, "resume does not queue a new render");
  assert.deepEqual([take.version, take.seed, [...io.files.get(take.file)]], [1, job.meta.seed, [42]]);
  assert.deepEqual(project.pendingJobs, []);

  // 4. ComfyUI lost the job (restarted): final error, record dropped.
  state = "gone";
  project.pendingJobs = [{ ...job, promptId: "lost" }];
  const lost = mockFetch([["/history/lost", () => response({})], ["/queue", () => response({ queue_running: [], queue_pending: [] })]]);
  await assert.rejects(P.animateShot({ project, shot, config, io, ctx: { log() {}, comfy: new ComfyClient({ fetch: lost, pollMs: 1 }) }, resume: project.pendingJobs[0] }), /no longer has this job/);
  assert.deepEqual(project.pendingJobs, []);
});

test("locked cut: read back trims, reorder, deleted shots and moved lines; then fill in place", async () => {
  const { config, project, io, ctx } = setup();
  const [tower, forest, river] = project.shots;
  await P.ensureCards({ project, config, io });
  for (const line of tower.lines) await P.generateLineAudio({ project, shot: tower, line, config, io, ctx });
  await P.generateShotImage({ project, shot: forest, config, io, ctx });
  const [l1, l2] = tower.lines;

  // The editor: moved Forest first and trimmed it to 3 s, cut Tower to 6.5 s, deleted River,
  // slid Merlin's line later, removed the narration, and added a title of their own.
  const abs = (rel) => io.abs(rel).toUpperCase().replace(/\//g, "\\"); // Windows-style paths still match
  const read = { name: "Test – Animatic v1", guid: "g-1", items: [
    { kind: "video", track: 0, path: abs(forest.image.file), start: 0, end: 3 },
    { kind: "video", track: 0, path: abs(tower.card.file), start: 3, end: 9.5 },
    { kind: "video", track: 0, path: "/elsewhere/title.mov", start: 9.5, end: 12 },
    { kind: "video", track: 1, path: "/elsewhere/overlay.png", start: 0, end: 12 },
    { kind: "audio", track: 1, path: abs(l1.audio.file), start: 5, end: 6.2 },
    { kind: "audio", track: 2, path: "/elsewhere/music.wav", start: 0, end: 12 },
  ] };
  const report = C.applyCut(project, config, io, read);
  assert.deepEqual(report, { sequence: "Test – Animatic v1", shots: 2, missing: ["River"], otherClips: 1, repeats: 0, lines: 1, mutedLines: 1 });
  assert.deepEqual(project.shots.map((s) => s.title), [forest.title, tower.title, "River"], "panel order follows the cut");
  assert.deepEqual([forest.cut.start, forest.cut.duration, tower.cut.start, tower.cut.duration], [0, 3, 3, 6.5]);
  assert.equal(river.cutMissing, true);
  assert.equal(P.shotLength(forest, config), 3, "the cut decides the length");
  assert.equal(P.targetDuration(tower, config), 6.5, "video renders to the cut length");
  assert.equal(l1.cutOffset, 2, "line keeps the editor's position within the shot");
  assert.equal(l2.cutMuted, true);
  assert.deepEqual(P.lineLayout(tower, config).map((x) => [x.line.id, x.offset]), [[l1.id, 2]]);
  assert.deepEqual(P.onScreenLines(project, tower).length, 1);

  // Nothing new selected yet → Forest already shows its image; Tower has only its card.
  assert.deepEqual(C.planFill(project, config).ops, []);
  assert.deepEqual(C.cutStatus(project, config), { name: "Test – Animatic v1", shots: 2, missing: 1, pictureUpdates: 0, voiceUpdates: 0, scoreUpdates: 0 });

  // New media arrives: Tower gets an image and a 4 s video; Merlin is re-voiced.
  await P.generateShotImage({ project, shot: tower, config, io, ctx });
  await P.animateShot({ project, shot: tower, config, io, ctx });
  tower.video.duration = 4;
  await P.generateLineAudio({ project, shot: tower, line: l1, config, io, ctx });
  const fill = C.planFill(project, config);
  assert.deepEqual(fill.ops.map((o) => [o.kind, o.file, o.start, +o.duration.toFixed(2), !!o.replace]), [
    ["video", tower.video.file, 3, 4, false],
    ["still", tower.image.file, 7, 2.5, false],
    ["audio", l1.audio.file, 5, +P.lineDuration(l1).toFixed(2), true],
  ]);
  assert.equal(C.cutStatus(project, config).pictureUpdates, 1);
  fill.done();
  assert.deepEqual(C.planFill(project, config).ops, [], "nothing left after the fill is recorded");

  // A new animatic built from the locked project reproduces the cut's timing.
  const plan = P.planTimeline(project, config);
  assert.deepEqual(plan.markers.slice(0, 2).map((m) => [m.start, m.duration]), [[0, 3], [3, 6.5]]);
  assert.equal(plan.clips.find((c) => c.kind === "audio").start, 5);

  // Wrong sequence → clear error, cut untouched... and unlock restores free timing.
  assert.throws(() => C.applyCut(project, config, io, { name: "Other", items: [{ kind: "video", track: 0, path: "/x.mov", start: 0, end: 1 }] }), /None of this story's clips are on V1 of “Other”/);
  assert.equal(project.cut, null);
  assert.equal(P.shotLength(forest, config), 5);
  assert.equal(l2.cutMuted, false);
});

test("applyCut merges a video and its still hold into one shot span and ignores repeats", () => {
  const { config, project, io } = setup();
  const [a, b] = project.shots;
  a.image = { file: "images/a.png", version: 1 }; a.imageTakes = [a.image];
  a.video = { file: "video/a.mp4", version: 1, duration: 4 }; a.videoTakes = [a.video];
  b.card = { file: "cards/b.png" };
  const r = C.applyCut(project, config, io, { name: "S", items: [
    { kind: "video", track: 0, path: io.abs("video/a.mp4"), start: 0, end: 4 },
    { kind: "video", track: 0, path: io.abs("images/a.png"), start: 4, end: 6 },
    { kind: "video", track: 0, path: io.abs("cards/b.png"), start: 6, end: 8 },
    { kind: "video", track: 0, path: io.abs("images/a.png"), start: 8, end: 9 },
  ] });
  assert.deepEqual([a.cut.start, a.cut.duration, a.cut.file], [0, 6, "video/a.mp4"]);
  assert.equal(r.repeats, 1);
});

test("one GPU for both: a local Ollama model is unloaded before a ComfyUI render starts", async () => {
  const { config, project, io } = setup({
    llm: { provider: "ollama" },
    video: { provider: "comfyui", providers: { comfyui: { workflow: { 1: { inputs: { image: "{{image}}" } } } } } },
  });
  const shot = project.shots[1];
  REGISTRY.image.t2 = async () => ({ bytes: Uint8Array.from([++counter]), ext: "png" });
  const order = [];
  const fetch = mockFetch([
    ["/api/generate", (u, init) => { order.push(`unload ${JSON.parse(init.body).model}`); return response({ done: true }); }],
    ["/upload/image", () => response({ name: "a.png", subfolder: "" })],
    ["/prompt", () => { order.push("queue render"); return response({ prompt_id: "r1" }); }],
    ["/history/r1", () => response({ r1: { status: { completed: true }, outputs: { 9: { images: [{ filename: "v.mp4", subfolder: "", type: "output" }] } } } })],
    ["/view?", () => response(Uint8Array.from([1]))],
  ]);
  const ctx = { log() {}, fetch, comfy: new ComfyClient({ fetch, pollMs: 1 }) };
  await P.generateShotImage({ project, shot, config, io, ctx });
  await P.animateShot({ project, shot, config, io, ctx });
  assert.deepEqual(order, ["unload qwen4:35b-a3b", "queue render"]);

  // With a cloud text model there is nothing to unload.
  order.length = 0;
  config.llm.provider = "anthropic";
  await P.animateShot({ project, shot, config, io, ctx });
  assert.deepEqual(order, ["queue render"]);

  // Pictures made in ComfyUI need the memory as well: a model of 37 GB does not fit beside the image model.
  config.llm.provider = "ollama";
  const real = REGISTRY.image.comfyui;
  REGISTRY.image.comfyui = async () => { order.push("draw"); return { bytes: Uint8Array.from([9]), ext: "png" }; };
  try {
    config.image.provider = "comfyui";
    order.length = 0;
    await P.generateShotImage({ project, shot, config, io, ctx });
    assert.deepEqual(order, ["unload qwen4:35b-a3b", "draw"]);
    order.length = 0;
    const D = require("../lib/design.js");
    await D.generateSheet({ project, entity: project.cast.find((e) => e.name !== P.NARRATOR) || project.locations[0], kind: project.cast.some((e) => e.name !== P.NARRATOR) ? "character" : "location", config, io, ctx });
    assert.deepEqual(order, ["unload qwen4:35b-a3b", "draw"]);
  } finally {
    REGISTRY.image.comfyui = real;
  }
});
