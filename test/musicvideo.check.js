/* Music video mode: a song of the user's own, its vocals isolated, cut into shots on its bars and at the gaps
 * in the singing; the shots with singing are voice-driven from that stretch of the vocals; the song is the
 * soundtrack, in step with the pictures. */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const A = require("../lib/audio.js");
const P = require("../lib/pipeline.js");
const Score = require("../lib/score.js");
const MV = require("../lib/musicvideo.js");
const { mergeConfig } = require("../lib/config.js");
const { REGISTRY } = require("../lib/providers.js");
const { boot, JSDOM } = require("./panel-boot.js");

const RATE = 16000;
/** A song: a drum on every beat at `bpm`, and "singing" (a tone) only in the stretches given. */
function song(seconds, { bpm = 120, sung = [], drums = true } = {}) {
  const n = Math.round(seconds * RATE), ch = new Float32Array(n), beat = 60 / bpm;
  if (drums) for (let b = 0; b * beat < seconds; b++) { const s0 = Math.round(b * beat * RATE); for (let i = 0; i < 0.15 * RATE && s0 + i < n; i++) ch[s0 + i] += (b % 4 === 0 ? 0.7 : 0.4) * Math.exp(-(i / RATE) * 25) * Math.sin(2 * Math.PI * 70 * (i / RATE)); }
  for (const [a, b] of sung) for (let i = Math.round(a * RATE); i < Math.min(n, Math.round(b * RATE)); i++) ch[i] += 0.3 * Math.sin(2 * Math.PI * 330 * (i / RATE));
  return { sampleRate: RATE, channels: [ch, ch.slice()] };
}

test("the song is cut into shots on its bars, at the gaps in the singing, no longer than a clip, on whole frames", () => {
  const vocals = song(30, { drums: false, sung: [[2, 7.5], [12, 20], [24, 28]] });
  const env = MV.vocalEnvelope(vocals);
  assert.ok(MV.sungShare(env, 3, 5) > 0.9 && MV.sungShare(env, 8, 11) < 0.05);
  const beat = { bpm: 120, down: 0, first: 0, confidence: 0.9 };
  const parts = MV.splitSong({ from: 0, to: 30, beat, env, target: 4, max: 6, fps: 24 });
  assert.equal(parts[0].start, 0);
  assert.equal(parts[parts.length - 1].end, 30);
  for (let i = 1; i < parts.length; i++) assert.equal(parts[i].start, parts[i - 1].end, "end to end");
  for (const p of parts) {
    assert.ok(p.end - p.start <= 6 + 1e-9 && p.end - p.start >= 1, JSON.stringify(p));
    assert.ok(Math.abs(p.start * 24 - Math.round(p.start * 24)) < 1e-6, "on a frame");
    assert.ok(Math.abs(p.start / 1 - Math.round(p.start)) < 1e-6, `on a half bar (1 s at 120 bpm): ${p.start}`);
  }
  assert.deepEqual(parts.map((p) => p.sings), parts.map((p) => MV.sungShare(env, p.start, p.end) > 0.2));
  assert.ok(parts.some((p) => p.sings) && parts.some((p) => !p.sings));
  // A cut is not put in the middle of a sung phrase when a gap is near: 8-11 s is a gap.
  assert.ok(parts.some((p) => p.end >= 7.5 && p.end <= 12), JSON.stringify(parts.map((p) => [p.start, p.end])));
  // Part of the song only.
  const part = MV.splitSong({ from: 10, to: 18, beat, env, target: 4, max: 6, fps: 24 });
  assert.deepEqual([part[0].start, part[part.length - 1].end], [10, 18]);
});

test("a music video's shot: as long as its stretch of the song, voice-driven where the singer sings, from that stretch of the vocals", async () => {
  const project = P.newProject("Song");
  const config = mergeConfig({ video: { provider: "comfyui" } });
  const mv = MV.ensureMusicVideo(project);
  const cue = Score.newCue("music", { title: "My song", mv: true });
  cue.audio = { file: "uploads/song.wav", duration: 30, user: true, version: 1, stems: { vocals: "score/stems/x/vocals.wav", instrumental: "score/stems/x/instrumental.wav" } };
  Score.ensureScore(project).cues.push(cue);
  Object.assign(mv, { on: true, cue: cue.id, singer: "Milo" });
  const shots = MV.songShots(project, config, { duration: 30, beat: { bpm: 120, down: 0, first: 0, confidence: 0.9 }, env: MV.vocalEnvelope(song(30, { drums: false, sung: [[2, 9]] })), max: 6, fps: 24 });
  project.shots = shots;
  const sung = shots.find((s) => s.mv.sings), quiet = shots.find((s) => !s.mv.sings);
  assert.deepEqual(sung.characters, ["Milo"]);
  assert.equal(P.shotLength(sung, config), sung.mv.end - sung.mv.start);
  assert.equal(P.timelineLength(sung, config), sung.mv.end - sung.mv.start);
  sung.video = { file: "video/x.mp4", duration: 9.04, fromImage: "i.png", mode: "lipsync" };
  assert.equal(P.timelineLength(sung, config), sung.mv.end - sung.mv.start, "a longer clip does not stretch it: the song sets it");
  assert.equal(P.videoMode(project, sung, config), "lipsync");
  assert.equal(P.videoMode(project, quiet, config), "motion");
  assert.equal(P.videoMode(project, sung, mergeConfig({ video: { provider: "fake" } })), "motion", "no voice-driven workflow: prompt only");
  const k1 = P.speechKey(project, sung, config);
  mv.drive = "song";
  assert.notEqual(P.speechKey(project, sung, config), k1, "following the whole song instead is another voice track");
  mv.drive = "vocals";
  // The mouths' track: that stretch of the isolated vocals.
  const vocals = song(30, { drums: false, sung: [[2, 9]] });
  const io = { readBytes: async (f) => { assert.equal(f, "score/stems/x/vocals.wav"); return A.encodeWav(vocals.channels, RATE, 16); } };
  const wav = await P.buildSpeechMix({ project, shot: { ...sung, mv: { ...sung.mv, start: 3, end: 4 } }, config, io, duration: 1 });
  const got = A.decodeAudio(wav);
  assert.equal(got.sampleRate, 24000);
  assert.equal(got.channels[0].length, 24000);
  const peak = A.peakOf(got);
  assert.ok(peak > 0.2, `it sings: ${peak}`);
  const silent = A.decodeAudio(await P.buildSpeechMix({ project, shot: { ...sung, mv: { ...sung.mv, start: 12, end: 13 } }, config, io, duration: 1 }));
  assert.ok(A.peakOf(silent) < 0.01, "a stretch without singing is silent");
  // The prompt says the singer sings.
  const plan = P.planVideo(project, sung, config);
  assert.match(plan.prompt, /Milo sings, the mouth moving in time with the song's vocals\./);
  // The song under the pictures: from where the first shot starts in it, at full level.
  Object.assign(cue, { shot: shots[0].id, toShot: shots[shots.length - 1].id, from: shots[0].mv.start, gain: 12 });
  const clips = Score.planScore(project, config, { audioTracks: 4 }).clips;
  const m = clips.flatMap((c) => c.members || []).find((x) => x.file === "uploads/song.wav");
  assert.ok(m && m.level === 0 && !m.duck, JSON.stringify(m));
});

test("panel: Your song, its vocals isolated, Cut the song into shots, Write the pictures with AI", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-mv-"));
  const story = path.join(tmp, "Song");
  fs.mkdirSync(story);
  const b = await boot(tmp, story, { config: {
    llm: { provider: "mvwriter" }, tts: { provider: "fake" }, score: { provider: "fake" }, image: { provider: "fake", staging: false, providers: { fake: { maxRefImages: 14 } } },
    video: { provider: "fake", defaultMode: "motion", providers: { fake: { minSeconds: 2, maxSeconds: 6 } } }, premiere: { followProject: false },
  } });
  const { S } = b;
  const app = globalThis.aiStoryboard;
  REGISTRY.image.fake = async () => ({ bytes: Uint8Array.from([1]), ext: "png" });
  REGISTRY.video.fake = async () => ({ bytes: Uint8Array.from([2]), ext: "mp4" });
  REGISTRY.score.fake = async () => ({ bytes: A.encodeWav(song(4).channels, RATE, 16), ext: "wav" });
  REGISTRY.tts.fake = async () => ({ bytes: A.encodeWav(song(1, { drums: false }).channels, RATE, 16), ext: "wav" });
  let asked = "";
  REGISTRY.llm.mvwriter = async (req) => { asked = req.prompt; return JSON.stringify({ look: "neon night", shots: [{ shot: 1, title: "Neon alley", location: "Neon Alley", time: "Night", characters: [], description: "Rain on neon.", motion: "Slow push in." }, { shot: 2, title: "He sings", location: "Neon Alley", time: "Night", characters: [], description: "Close on Milo singing.", motion: "Slow orbit." }] }); };
  const calls = [];
  b.host.separateStems = async ({ input, outDir }) => {
    calls.push(input);
    fs.mkdirSync(outDir, { recursive: true });
    const voc = song(20, { drums: false, sung: [[2, 9], [13, 18]] });
    fs.writeFileSync(path.join(outDir, "vocals.wav"), Buffer.from(A.encodeWav(voc.channels, RATE, 16)));
    fs.writeFileSync(path.join(outDir, "instrumental.wav"), Buffer.from(A.encodeWav(song(20).channels, RATE, 16)));
    return { ok: true, vocals: path.join(outDir, "vocals.wav"), instrumental: path.join(outDir, "instrumental.wav"), peak: 0.8, model: "m" };
  };
  b.host.stemsInstalled = () => true;
  try {
    await b.click('[data-action="chooseFolder"]');
    await b.click('[data-tab="script"]');
    assert.ok(b.doc.querySelector('[data-action="mvSong"][data-own="audio"]'), "the phone opens its files for it too");
    fs.mkdirSync(path.join(story, "uploads"), { recursive: true });
    const full = song(20, { sung: [[2, 9], [13, 18]] });
    fs.writeFileSync(path.join(story, "uploads", "my_song.wav"), Buffer.from(A.encodeWav(full.channels, RATE, 16)));
    await app.actions.mvSong({ dataset: { file: "uploads/my_song.wav", name: "my_song.wav" } });
    await b.until(() => !S.jobs.size && MV.songCue(S.project) && MV.songCue(S.project).audio.stems, "the vocals are isolated");
    const cue = MV.songCue(S.project);
    assert.equal(calls[0], path.join(story, "uploads", "my_song.wav"));
    assert.deepEqual([cue.title, cue.gain, cue.vocals, S.project.musicVideo.on], ["my_song", 12, undefined, true], "the song plays whole, at full level");
    assert.equal(MV.driveFile(S.project), cue.audio.stems.vocals);
    S.project.musicVideo.singer = "Milo";
    await b.click('[data-tab="script"]');
    assert.match(b.doc.querySelector(".card.mv").textContent, /vocals isolated/);
    await b.click('[data-action="mvShots"]');
    await b.until(() => !S.jobs.size && S.project.shots.length, "cut");
    assert.deepEqual([...S.errors.values()], []);
    const shots = S.project.shots;
    assert.ok(shots.length >= 4 && shots.every((s) => s.mv && s.mv.end - s.mv.start <= 6 + 1e-9));
    assert.ok(shots.some((s) => s.mv.sings) && shots.some((s) => !s.mv.sings));
    assert.ok(S.project.cast.some((e) => e.name === "Milo"), "the singer is on the Cast tab");
    assert.deepEqual([cue.shot, cue.toShot, cue.from], [shots[0].id, shots.at(-1).id, 0]);
    // The text model writes the pictures; the singer stays in the shots where they sing.
    await b.click('[data-action="mvWrite"]');
    await b.until(() => !S.jobs.size && shots[1].title === "He sings", "written");
    assert.match(asked, /the singer sings/);
    assert.equal(shots[0].location, "Neon Alley");
    if (shots[1].mv.sings) assert.deepEqual(shots[1].characters, ["Milo"]);
    // The shot card shows its stretch of the song and whether it sings.
    S.open.add(shots[1].id);
    await b.click('[data-tab="shots"]');
    assert.ok(b.doc.querySelector(`input[data-bind="mvshot.${shots[1].id}.sings"]`), S.logs.slice(-4).map((l) => l.msg).join(" / ") + " TAB " + S.tab);
    // The timeline: the shots end to end, as long as their stretches of the song.
    const plan = P.planTimeline(S.project, S.config);
    assert.ok(Math.abs(plan.total - shots.at(-1).mv.end) < 1 / 24, `${plan.total} vs ${shots.at(-1).mv.end}`);
  } finally {
    b.close();
  }
});

test("panel: isolating fails, then Try again; the shots cut from the whole song are marked again from the vocals, except those set by hand", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-mvretry-"));
  const story = path.join(tmp, "Song");
  fs.mkdirSync(path.join(story, "uploads"), { recursive: true });
  const b = await boot(tmp, story, { config: {
    llm: { provider: "none" }, tts: { provider: "fake" }, score: { provider: "fake" }, image: { provider: "fake", staging: false, providers: { fake: { maxRefImages: 14 } } },
    video: { provider: "fake", defaultMode: "motion", providers: { fake: { minSeconds: 2, maxSeconds: 6 } } }, premiere: { followProject: false },
  } });
  const { S } = b;
  const app = globalThis.aiStoryboard;
  REGISTRY.tts.fake = async () => ({ bytes: A.encodeWav(song(1, { drums: false }).channels, RATE, 16), ext: "wav" });
  REGISTRY.image.fake = async () => ({ bytes: Uint8Array.from([1]), ext: "png" });
  // The whole song: drums and a hum all the way through (it "sings" everywhere); the vocals only in 2-7 s.
  fs.writeFileSync(path.join(story, "uploads", "flap.wav"), Buffer.from(A.encodeWav(song(20, { sung: [[0, 20]] }).channels, RATE, 16)));
  let fail = true;
  b.host.stemsInstalled = () => true;
  b.host.separateStems = async ({ outDir }) => {
    if (fail) return { ok: false, reason: "ModuleNotFoundError: No module named 'audioread'" };
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "vocals.wav"), Buffer.from(A.encodeWav(song(20, { drums: false, sung: [[2, 7]] }).channels, RATE, 16)));
    fs.writeFileSync(path.join(outDir, "instrumental.wav"), Buffer.from(A.encodeWav(song(20).channels, RATE, 16)));
    return { ok: true, vocals: path.join(outDir, "vocals.wav"), instrumental: path.join(outDir, "instrumental.wav"), peak: 0.8, model: "m" };
  };
  try {
    await b.click('[data-action="chooseFolder"]');
    await app.actions.mvSong({ dataset: { file: "uploads/flap.wav", name: "flap.wav" } });
    await b.until(() => !S.jobs.size, "isolating ends");
    const cue = MV.songCue(S.project);
    assert.ok(!cue.audio.stems);
    await b.click('[data-tab="script"]');
    assert.match(b.doc.querySelector(".card.mv").textContent, /isolating failed/);
    assert.ok(b.doc.querySelector('.card.mv [data-action="mvSeparate"]'), "Try again");
    await b.click('[data-action="mvShots"]');
    await b.until(() => !S.jobs.size && S.project.shots.length, "cut from the whole song");
    const shots = S.project.shots;
    assert.ok(shots.every((x) => x.mv.sings), "the whole song sounds like singing everywhere");
    const last = shots.at(-1);
    last.mv.singsBy = "user"; // ticked by hand
    fail = false;
    await b.click('[data-action="mvSeparate"]');
    await b.until(() => !S.jobs.size && cue.audio.stems, "isolated");
    assert.ok(shots.filter((x) => x !== last).some((x) => !x.mv.sings), "marked again from the vocals");
    assert.ok(shots.find((x) => x.mv.start < 5).mv.sings, "where the vocals are");
    assert.equal(last.mv.sings, true, "the one set by hand stays");
    assert.equal(MV.driveFile(S.project), cue.audio.stems.vocals);
  } finally {
    b.close();
  }
});
