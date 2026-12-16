/* Pictures, recordings and music of the user's own (from the PC or the phone), and the JSON each shot's
 * picture and video are made from: shown, copied, changed and made into a take. */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const A = require("../lib/audio.js");
const P = require("../lib/pipeline.js");
const D = require("../lib/design.js");
const B = require("../lib/breakdown.js");
const Score = require("../lib/score.js");
const { mergeConfig } = require("../lib/config.js");
const { REGISTRY } = require("../lib/providers.js");
const { createTools } = require("../lib/assistant.js");
const { memoryIO } = require("./helpers.js");
const { boot, JSDOM } = require("./panel-boot.js");

/** `seconds` of sound as a WAV; `bpm`: a drum on every beat (the first of four louder). */
function wav(seconds, { bpm = 0, rate = 16000 } = {}) {
  const n = Math.round(seconds * rate), ch = new Float32Array(n);
  for (let i = 0; i < n; i++) ch[i] = 0.05 * Math.sin((2 * Math.PI * 220 * i) / rate);
  if (bpm) {
    const beat = 60 / bpm;
    for (let b = 0; b * beat < seconds; b++) {
      const s = Math.round(b * beat * rate), one = b % 4 === 0;
      for (let i = 0; i < 0.2 * rate && s + i < n; i++) { const x = i / rate; ch[s + i] += (one ? 0.8 : 0.45) * Math.exp(-x * 22) * Math.sin(2 * Math.PI * (one ? 60 : 180) * x); }
    }
  }
  return A.encodeWav([ch, ch.slice()], rate, 16);
}

function film() {
  const project = P.newProject("Alley");
  project.shots = B.parseScript("EXT. BOARDWALK - NIGHT\nMILO leans on the Buick.\nMILO: Legal?\n\nEXT. PIER - NIGHT\nDWYER walks up.\nDWYER: License.\n\nEXT. BEACH - NIGHT\nThe pier lights go out.");
  D.syncEntities(project);
  return project;
}

test("a picture or a recording of the user's own is a take that stays: nothing makes it again", () => {
  const project = film(), config = mergeConfig({ tts: { provider: "kokoro" }, image: { provider: "comfyui" } });
  const shot = project.shots[0], line = shot.lines[0];
  const t = P.addOwnImage(project, shot, config, "uploads/me_1.jpg", { name: "me.jpg" });
  assert.deepEqual([t.version, t.user, t.provider, shot.image.file], [1, true, "yours", "uploads/me_1.jpg"]);
  shot.description = "Something else happens.";
  assert.equal(P.imageStatus(project, shot, config), "ok", "the shot changed, the picture is still the user's");
  assert.equal(P.videoStatus(project, shot, config).status, "missing", "and it is animated like any other");

  const a = P.addOwnLineAudio(project, line, config, "uploads/legal_1.wav", { bytes: wav(1.5), name: "legal.wav" });
  assert.deepEqual([a.duration, a.user, line.audio.file], [1.5, true, "uploads/legal_1.wav"]);
  line.text = "Is it legal?";
  assert.equal(P.lineStatus(project, line, config), "ok");
  assert.equal(P.addOwnLineAudio(project, line, config, "uploads/x.m4a", { duration: 2.25 }).duration, 2.25, "not a WAV: the length the phone measured");
  assert.equal(P.takesOf(line, "audio").length, 2);
});

test("the JSON of a shot's picture and video: what would be sent, and a take made from the user's own", async () => {
  const project = film(), config = mergeConfig({ image: { provider: "fake", staging: false, providers: { fake: { maxRefImages: 4 } } }, video: { provider: "fake", defaultMode: "motion", providers: { fake: { minSeconds: 2, maxSeconds: 10 } } } });
  REGISTRY.image.fake = async () => ({ bytes: Uint8Array.from([9]), ext: "png" });
  REGISTRY.video.fake = async () => ({ bytes: Uint8Array.from([7]), ext: "mp4" });
  const shot = project.shots[0];
  shot.seed = 100;
  const io = memoryIO();
  io.files.set("refs/pose.png", Uint8Array.from([1, 2]));
  io.files.set("refs/car.png", Uint8Array.from([3]));
  shot.refs = [{ file: "refs/pose.png", note: "his pose" }];
  const req = P.imageRequest(project, shot, config);
  assert.deepEqual(Object.keys(req), ["kind", "shot", "title", "provider", "model", "aspectRatio", "seed", "prompt", "negative", "references"]);
  assert.deepEqual([req.kind, req.shot, req.seed, req.provider], ["picture", 1, 100, "fake"]);
  assert.deepEqual(req.references, [{ name: "reference image 1", file: "refs/pose.png", what: "his pose" }]);
  assert.match(req.prompt, /Milo|MILO/);

  // As shown, it makes the same picture a plain take would.
  let got;
  REGISTRY.image.fake = async (r) => { got = r; return { bytes: Uint8Array.from([9]), ext: "png" }; };
  const plain = await P.generateShotImage({ project, shot, config, io, ctx: {} });
  assert.equal(got.prompt, req.prompt);
  assert.equal(got.seed, 100);
  // Changed: its prompt, seed and references, in its order.
  const mine = { ...P.imageRequest(project, shot, config), prompt: "Milo in a red coat, low angle.", seed: 5, references: [{ file: "refs/car.png", what: "the Buick" }, "refs/pose.png"] };
  const t = await P.generateShotImage({ project, shot, config, io, ctx: {}, custom: JSON.stringify(mine) });
  assert.deepEqual([got.prompt, got.seed, got.refs.map((r) => [r.file, r.label])], ["Milo in a red coat, low angle.", 5, [["refs/car.png", "the Buick"], ["refs/pose.png", "his pose"]]]);
  assert.deepEqual([t.version, t.custom, t.prompt, plain.custom], [2, true, "Milo in a red coat, low angle.", undefined]);
  assert.throws(() => P.readCustom("{ not json"), /That is not JSON/);
  assert.throws(() => P.readCustom({ references: ["../../secrets.json"] }), /must be a file in the story folder/);
  assert.throws(() => P.readCustom({ references: ["C:\\Users\\x.png"] }), /must be a file in the story folder/);
  assert.throws(() => P.readCustom({ prompt: " " }), /The prompt is empty/);
  assert.throws(() => P.readCustom({ mode: "dance" }), /"mode" is "lipsync" or "motion"/);

  // The video's.
  const v = P.videoRequest(project, shot, config);
  assert.deepEqual([v.kind, v.mode, v.image, v.seed, v.fps], ["video", "motion", shot.image.file, 100, config.video.fps]);
  assert.ok(v.frames > 0 && Math.abs(v.seconds - v.frames / v.fps) < 0.001);
  let vr;
  REGISTRY.video.fake = async (r) => { vr = r; return { bytes: Uint8Array.from([7]), ext: "mp4" }; };
  const vt = await P.animateShot({ project, shot, config, io, ctx: {}, custom: { ...v, prompt: "He turns his head slowly.", negative: "blur", seed: 9, frames: 49 } });
  assert.deepEqual([vr.prompt, vr.negative, vr.seed, vr.frames, vt.custom], ["He turns his head slowly.", "blur", 9, 49, true]);

  // ComfyUI: the workflow itself, filled in, its pictures uploaded, nothing queued and no take.
  const comfy = mergeConfig({ image: { provider: "comfyui", staging: false }, video: { provider: "comfyui" } });
  const uploads = [];
  const ctx = { comfy: { upload: async (b, name) => { uploads.push(name); return name; }, run: async () => { throw new Error("must not run"); }, queue: async () => { throw new Error("must not queue"); } } };
  const before = P.takesOf(shot, "image").length;
  const out = await P.generateShotImage({ project, shot, config: comfy, io, ctx, custom: { prompt: "Exactly this." }, dryRun: true });
  assert.ok(JSON.stringify(out.workflow).includes("Exactly this."));
  assert.ok(uploads.some((n) => /ref1\.png$/.test(n)), "the reference went up to ComfyUI");
  assert.equal(P.takesOf(shot, "image").length, before, "no take");
  const vw = await P.animateShot({ project, shot, config: comfy, io, ctx, custom: { prompt: "Waves.", mode: "motion" }, dryRun: true });
  assert.ok(JSON.stringify(vw.workflow).includes("Waves."));
  await assert.rejects(P.generateShotImage({ project, shot, config, io, ctx: {}, dryRun: true }), /Only ComfyUI makes pictures from a workflow/);
});

test("music of the user's own: placed over the shots chosen, started part way in, ending where it ends, on its beat", () => {
  const project = film(), config = mergeConfig({});
  const [s1, , s3] = project.shots;
  const cue = Score.newCue("music", { title: "My song", shot: s1.id, toShot: s3.id, at: 0, from: 0, by: "user" });
  Score.ensureScore(project).cues.push(cue);
  const t = Score.addOwnCueAudio(cue, "uploads/song_1.wav", { bytes: wav(30, { bpm: 120 }), name: "song.mp3" });
  assert.deepEqual([t.user, t.duration, t.sung], [true, 30, undefined]);
  assert.equal(Score.cueStatus(project, config, cue).status, "ok", "no description needed: it is the user's");
  assert.ok(Score.beatOf(t, config.score), "its beat is measured");
  assert.ok(Math.abs(Score.beatOf(t, config.score).bpm - 120) < 1.5);

  const spans = Score.shotSpans(project, config);
  const whole = Score.cueSpan(cue, spans);
  const film3 = spans.get(s3.id).start + spans.get(s3.id).len;
  assert.ok(whole.end <= film3 + 1e-6);
  // Begun 26 s in, 4 s are left: it stops there, not at the end of shot 3.
  cue.from = 26;
  const short = Score.cueSpan(cue, spans);
  assert.ok(Math.abs(short.end - short.start - 4) < 1e-6);
  // A plan starts the take at the point asked (on a bar of its beat at most one bar later).
  cue.from = 10;
  const item = Score.planScore(project, config, { audioTracks: 4 }).clips.flatMap((c) => c.members || []).find((m) => m.file === "uploads/song_1.wav");
  assert.ok(item && item.skip >= 10 - 1e-6 && item.skip < 10 + 2 + 1e-6, JSON.stringify(item));
  // Without a beat: exactly there.
  cue.audio.beat = null;
  const flat = Score.planScore(project, config, { audioTracks: 4 }).clips.flatMap((c) => c.members || []).find((m) => m.file === "uploads/song_1.wav");
  assert.equal(flat.skip, 10);
  // Not a WAV: placed from its start, and the plan says so.
  const mp3 = Score.newCue("music", { shot: s3.id, toShot: s3.id, from: 5, by: "user" });
  Score.addOwnCueAudio(mp3, "uploads/other.mp3", { duration: 60 });
  Score.ensureScore(project).cues.push(mp3);
  assert.match(Score.planScore(project, config, { audioTracks: 4 }).warnings.join("\n"), /starts at the beginning of its file, not 5\.0s in/);

  // The assistant sees it and places it.
  const app = { project: () => project, config: () => config, save() {}, confirm: async () => true };
  const tools = createTools(app);
  const run = (n, a) => tools.find((x) => x.name === n).run(a);
  return (async () => {
    const list = await run("list_cues", {});
    assert.deepEqual([list.cues[0].own, list.cues[0].ownSeconds, list.cues[0].songStart, list.cues[0].sung], ["song.mp3", 30, 10, false]);
    await run("update_cue", { cue: 1, from: 2, songStart: 3, sung: true });
    assert.deepEqual([cue.shot, cue.from, cue.audio.sung], [project.shots[1].id, 3, true]);
    assert.equal((await run("generate_score", {})).nothingToDo !== undefined, true, "the user's music is never made again");
  })();
});

test("use_picture makes a picture from the chat a shot's own picture", async () => {
  const project = film(), config = mergeConfig({});
  const tools = createTools({ project: () => project, config: () => config, save() {}, confirm: async () => true, chatPictures: () => ["chat/a.jpg"] });
  const r = await tools.find((t) => t.name === "use_picture").run({ picture: 1, as: "shotPicture", shot: 2 });
  assert.match(r.added, /picture 1 as shot 2's picture \(take v1\)/);
  assert.deepEqual([project.shots[1].image.file, project.shots[1].image.user], ["chat/a.jpg", true]);
});

test("panel and phone: own pictures, recordings and music go to their shots; the JSON box copies and makes takes", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-own-"));
  const story = path.join(tmp, "Alley");
  fs.mkdirSync(story);
  const b = await boot(tmp, story, { config: {
    llm: { provider: "none" }, tts: { provider: "fake" }, score: { provider: "fake" }, image: { provider: "fake", staging: false, providers: { fake: { maxRefImages: 14 } } },
    video: { provider: "fake", defaultMode: "motion", providers: { fake: { minSeconds: 2, maxSeconds: 10 } } }, premiere: { followProject: false }, remote: { enabled: true, port: 0 },
  } });
  const { S } = b;
  REGISTRY.tts.fake = async () => ({ bytes: wav(1), ext: "wav" });
  REGISTRY.score.fake = async () => ({ bytes: wav(5), ext: "wav" });
  REGISTRY.video.fake = async () => ({ bytes: Uint8Array.from([7]), ext: "mp4" });
  let got = null;
  REGISTRY.image.fake = async (r) => { got = r; return { bytes: Uint8Array.from([1]), ext: "png" }; };
  const call = async (p, { method = "GET", token = "", body, raw, type = "application/json" } = {}) => (await fetch(`http://127.0.0.1:${S.remote.port}${p}`, { method, headers: { "Content-Type": type, ...(token ? { "X-Remote-Token": token } : {}) }, body: raw || (body ? JSON.stringify(body) : undefined) })).json();
  try {
    await b.click('[data-action="chooseFolder"]');
    await b.until(() => S.remote.server, "the remote starts");
    S.project.shots = B.parseScript("EXT. BOARDWALK - NIGHT\nMILO leans on the Buick.\nMILO: Legal?\n\nEXT. BEACH - NIGHT\nThe pier lights go out.");
    D.syncEntities(S.project);
    const [shot] = S.project.shots, line = shot.lines[0];
    await b.click('[data-tab="shots"]');
    const paired = await call("/api/pair", { method: "POST", body: { code: S.remote.server.code().value } });
    assert.ok(paired.token, JSON.stringify(paired));
    const token = paired.token;

    // The phone sends a picture's bytes, then presses the shot's "Yours…" button with it.
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 5, 6, 7]);
    const up = await call("/api/upload?purpose=own&mime=image%2Fjpeg&name=me.jpg", { method: "POST", token, raw: jpg, type: "application/octet-stream" });
    assert.match(String(up.file), /^uploads\/me_[\w-]+\.jpg$/, JSON.stringify(up));
    assert.deepEqual([...fs.readFileSync(path.join(story, up.file))], [...jpg], "kept as it is: not made smaller");
    await call("/api/do", { method: "POST", token, body: { action: "ownImage", data: { shot: shot.id, file: up.file, name: "me.jpg" } } });
    await b.until(() => shot.image && shot.image.user, "the picture is the shot's");
    assert.equal(shot.image.file, up.file);
    const refused = await call("/api/do", { method: "POST", token, body: { action: "ownImage", data: { shot: shot.id, file: "../secrets.json" } } });
    assert.equal(refused.ok, true);
    await b.idle();
    assert.equal(shot.image.file, up.file, "a file outside uploads/ is not taken");

    // A recording for the line (a WAV: its length is read).
    const rec = await call("/api/upload?purpose=own&mime=audio%2Fwav&name=legal.wav&duration=1.5", { method: "POST", token, raw: Buffer.from(wav(1.5)), type: "application/octet-stream" });
    assert.equal(rec.duration, 1.5);
    await call("/api/do", { method: "POST", token, body: { action: "ownLine", data: { shot: shot.id, line: line.id, file: rec.file } } });
    await b.until(() => line.audio && line.audio.user, "the line's take");
    assert.equal(line.audio.duration, 1.5);
    // A sound at the shot, and a song over the film.
    await call("/api/do", { method: "POST", token, body: { action: "ownSound", data: { shot: shot.id, file: rec.file, name: "crash.wav" } } });
    const song = await call("/api/upload?purpose=own&mime=audio%2Fwav&name=theme.wav", { method: "POST", token, raw: Buffer.from(wav(20, { bpm: 100 })), type: "application/octet-stream" });
    await call("/api/do", { method: "POST", token, body: { action: "ownMusic", data: { file: song.file, name: "theme.wav" } } });
    await b.until(() => Score.cuesOf(S.project).length === 2, "two cues");
    const [sfx, music] = Score.cuesOf(S.project);
    assert.deepEqual([sfx.kind, sfx.title, sfx.seconds, sfx.shot], ["sfx", "crash", 1.5, shot.id]);
    assert.deepEqual([music.kind, music.title, music.shot, music.toShot, music.audio.user], ["music", "theme", shot.id, S.project.shots.at(-1).id, true]);
    await b.click('[data-tab="score"]');
    assert.ok(b.doc.querySelector(`[data-bind="cue.${music.id}.from"]`), "where the song starts");
    assert.ok(b.doc.querySelector(`[data-bind="cue.${music.id}.sung"]`), "whether it is sung");
    assert.ok(b.doc.querySelector('[data-action="ownMusic"][data-own="audio"]'));

    // The shot's JSON box: shown, changed, made into a take.
    S.open.add(shot.id);
    await b.click('[data-tab="shots"]');
    assert.ok(b.doc.querySelector(`[data-action="ownImage"][data-own="image"][data-shot="${shot.id}"]`), "the phone opens its photos for this button");
    assert.ok(b.doc.querySelector(`[data-action="ownLine"][data-own="audio"][data-line="${line.id}"]`));
    await b.click(`[data-action="toggleJson"][data-shot="${shot.id}"][data-kind="image"]`);
    const box = b.doc.getElementById(`json-${shot.id}-image`);
    assert.ok(box, "the box is open");
    const shown = JSON.parse(box.value);
    assert.equal(shown.kind, "picture");
    await call("/api/bind", { method: "POST", token, body: { bind: `json.${shot.id}.image`, value: JSON.stringify({ ...shown, prompt: "From my phone." }) } });
    await b.click(`[data-action="jsonTake"][data-shot="${shot.id}"]`);
    await b.until(() => (got && P.takesOf(shot, "image").length === 2) || S.errors.size, "the take from the JSON");
    assert.deepEqual([...S.errors.values()], []);
    assert.equal(got.prompt, "From my phone.");
    assert.equal(shot.image.custom, true);
    // A JSON that is not: said on the shot, nothing made.
    S.json[`${shot.id}:image`].draft = "{ oops";
    await b.click(`[data-action="jsonTake"][data-shot="${shot.id}"]`);
    assert.match(S.errors.get(`img:${shot.id}`), /That is not JSON/);
    // The video's box too.
    await b.click(`[data-action="toggleJson"][data-shot="${shot.id}"][data-kind="video"]`);
    assert.equal(JSON.parse(b.doc.getElementById(`json-${shot.id}-video`).value).kind, "video");
    // The phone copies the box itself (no trip to the PC).
    const { PANEL } = require("../cep/remote-panel.js");
    assert.match(PANEL, /if \(a === "copyJson"\) return copy\(el\.dataset\.target\)/);
    assert.match(PANEL, /application\/octet-stream/);
  } finally {
    if (S.remote.server) await S.remote.server.stop();
    b.close();
  }
});
