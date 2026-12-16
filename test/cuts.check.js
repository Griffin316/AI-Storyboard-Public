/* Cuts (your own versions of the film from the same shots, each with its name, its arrangement and its
 * own score) and the text model's mix of the score (levels, volume moves, how songs' vocals play). */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const A = require("../lib/audio.js");
const P = require("../lib/pipeline.js");
const B = require("../lib/breakdown.js");
const D = require("../lib/design.js");
const Score = require("../lib/score.js");
const Cuts = require("../lib/cuts.js");
const Alts = require("../lib/alts.js");
const { mergeConfig } = require("../lib/config.js");
const { REGISTRY } = require("../lib/providers.js");
const { createTools } = require("../lib/assistant.js");
const { boot, JSDOM } = require("./panel-boot.js");

const tone = (seconds, amp = 0.4, rate = 16000) => { const ch = new Float32Array(Math.round(seconds * rate)); for (let i = 0; i < ch.length; i++) ch[i] = amp * Math.sin((2 * Math.PI * 330 * i) / rate); return A.encodeWav([ch, ch.slice()], rate, 16); };

const SCRIPT = [
  "EXT. ALLEY - NIGHT\nMILO leans on the Buick.\nMILO: Where on earth is he?",
  "EXT. ALLEY - NIGHT\nDWYER steps out of the dark.\nDWYER: License and registration.",
  "EXT. ALLEY - NIGHT\nA gun comes up. Blood on the hood.",
  "EXT. PIER - DAWN\nThe lights of the pier go out.",
].join("\n\n");

function film() {
  const project = P.newProject("The Alley");
  project.shots = B.parseScript(SCRIPT);
  D.syncEntities(project);
  for (const s of project.shots) for (const l of s.lines) l.audio = { file: `audio/${l.id}.wav`, duration: 1.5, key: "k", version: 1 };
  return project;
}
const nums = (project, ids) => ids.map((id) => project.shots.findIndex((s) => s.id === id) + 1);

test("a cut plays the film's own shots in its order; shots added later join it next to their neighbours", () => {
  const project = film();
  const [s1, s2, s3, s4] = project.shots;
  const trailer = Cuts.newCut(project, { name: "Trailer", shots: Cuts.parseShotsText(project, "3, 1-2") });
  const fixed = Cuts.newCut(project, { name: "Fixed", shots: [s4.id], newShots: false });
  Cuts.ensureCuts(project).push(trailer, fixed);
  assert.deepEqual(nums(project, trailer.shots), [3, 1, 2]);
  assert.equal(Cuts.shotsText(project, trailer), "3, 1-2");
  assert.deepEqual(Cuts.parseShotsText(project, "4-2, 9, x"), [s4.id, s3.id, s2.id], "a range backwards plays backwards; no such shot is skipped");

  // A shot added after shot 1: in the trailer it comes right after shot 1; the fixed cut does not take it.
  const added = { ...JSON.parse(JSON.stringify(s1)), id: "shot_new", lines: [] };
  project.shots.splice(1, 0, added);
  assert.equal(Cuts.updateCuts(project), 1);
  assert.deepEqual(trailer.shots, [s3.id, s1.id, "shot_new", s2.id]);
  assert.deepEqual(fixed.shots, [s4.id]);
  assert.equal(Cuts.updateCuts(project), 0, "only once");
  // A shot taken out of a cut stays out; one deleted from the film leaves every cut.
  trailer.shots = trailer.shots.filter((id) => id !== s1.id);
  project.shots = project.shots.filter((s) => s.id !== s3.id);
  Cuts.updateCuts(project);
  assert.deepEqual(trailer.shots, ["shot_new", s2.id]);
  assert.ok(!trailer.known.includes(s3.id));
});

test("a cut's score: each cue over the shots of its stretch it keeps, hits and volume moves on them", () => {
  const project = film();
  const [s1, s2, s3, s4] = project.shots;
  const music = Score.newCue("music", { title: "Theme", shot: s1.id, toShot: s3.id, at: 1, prompt: "x", hits: [{ shot: s2.id, at: 1 }], rides: [{ shot: s3.id, at: 0, db: 4, over: 2 }] });
  music.audio = { file: "score/m.wav", duration: 30, key: "", version: 1 };
  const boom = Score.newCue("sfx", { title: "Shot", shot: s3.id, prompt: "a gunshot" });
  boom.audio = { file: "score/b.wav", duration: 1, key: "", version: 1 };
  const dawn = Score.newCue("ambience", { shot: s4.id, toShot: s4.id, prompt: "gulls" });
  dawn.audio = { file: "score/d.wav", duration: 9, key: "", version: 1 };
  Score.ensureScore(project).cues.push(music, boom, dawn);
  const cut = Cuts.newCut(project, { shots: [s3.id, s2.id] });
  const cues = Cuts.cutCues(project, cut);
  assert.deepEqual(cues.map((c) => c.title), ["Theme", "Shot"], "the pier's sound has no shot in the cut");
  const [m] = cues;
  assert.deepEqual([m.shot, m.toShot, m.at, m.hits.length, m.rides.length], [s3.id, s2.id, 0, 1, 1]);
  assert.equal(music.shot, s1.id, "the film's cue is not changed");
});

test("each cut has its own score: spotted, mixed and placed on its arrangement; the film's is not touched", async () => {
  const project = film(), config = mergeConfig({ llm: { provider: "cutspot" } });
  const [s1, s2, s3, s4] = project.shots;
  const filmCue = Score.newCue("music", { title: "Film theme", shot: s1.id, toShot: s4.id, prompt: "strings" });
  Score.ensureScore(project).cues.push(filmCue);
  const cut = Cuts.newCut(project, { name: "Trailer", shots: [s4.id, s3.id, s1.id] });
  Cuts.ensureCuts(project).push(cut);
  // Moving a shot to a place.
  assert.equal(Cuts.moveShot(cut, s1.id, 0), true);
  assert.deepEqual(nums(project, cut.shots), [1, 4, 3]);
  Cuts.moveShot(cut, s1.id, 2);
  assert.deepEqual(nums(project, cut.shots), [4, 3, 1]);

  // Spotted on the cut's own arrangement: the text model sees its shots in its order.
  let prompt = "";
  REGISTRY.llm.cutspot = async (req) => { prompt = req.prompt; return JSON.stringify({ music: [{ from: 1, to: 3, title: "Trailer drive", prompt: "pounding drums" }], effects: [{ shot: 2, at: 0.5, title: "Click", prompt: "a hammer cocks" }] }); };
  const view = Cuts.cutView(project, cut);
  const r = await Score.spotScore(view, config, (req) => REGISTRY.llm.cutspot(req));
  assert.deepEqual([r.music, r.effects], [1, 1]);
  assert.match(prompt, /SHOT 1 \([\d.]+s\): The lights of the pier go out\./, "its first shot is the film's shot 4");
  assert.deepEqual(Score.cuesOf(cut).map((c) => c.title), ["Trailer drive", "Click"]);
  assert.deepEqual([Score.cuesOf(cut)[0].shot, Score.cuesOf(cut)[0].toShot, Score.cuesOf(cut)[1].shot], [s4.id, s1.id, s3.id]);
  assert.deepEqual(Score.cuesOf(project).map((c) => c.title), ["Film theme"], "the film's score is as it was");
  assert.equal(Cuts.cueOwner(project, Score.cuesOf(cut)[1].id).cut, cut);
  assert.equal(Cuts.cueOwner(project, filmCue.id), null);

  // Built with its own score, over its arrangement.
  for (const c of Score.cuesOf(cut)) c.audio = { file: `score/${c.id}.wav`, duration: 20, key: Score.cueKey(c, config), version: 1 };
  const { story, total } = Cuts.cutStory(project, config, cut);
  assert.deepEqual(story.shots.map((s) => s.id), [s4.id, s3.id, s1.id]);
  assert.ok(total > 0);
  const plan = Score.planScore(story, config, { audioTracks: 4 });
  const files = plan.clips.flatMap((c) => (c.members || []).map((m) => m.file));
  assert.ok(files.includes(`score/${Score.cuesOf(cut)[0].id}.wav`) && !files.some((f) => /Film/.test(f)));
  const spans = Score.shotSpans(story, config);
  assert.equal(spans.get(s4.id).start, 0, "the cut starts on the film's shot 4");

  // Started from the film's score instead: fitted, with new cues of its own.
  const fitted = Cuts.cutCues(project, cut);
  assert.deepEqual(fitted.map((c) => [c.title, c.shot, c.toShot]), [["Film theme", s4.id, s1.id]]);
  assert.notEqual(fitted[0].id, filmCue.id);
  // A copy is a version of its own: its own cue ids.
  const copy = Cuts.copyCut(project, cut, "Trailer 2");
  assert.equal(copy.name, "Trailer 2");
  assert.deepEqual(copy.shots, cut.shots);
  assert.ok(Score.cuesOf(copy).every((c, i) => c.id !== Score.cuesOf(cut)[i].id));
});

test("the mix: levels, volume moves inside the cue's shots, and how a song's vocals play; what the user set stays", () => {
  const project = film(), config = mergeConfig({});
  const [s1, s2, s3, s4] = project.shots;
  const music = Score.newCue("music", { title: "Theme", shot: s1.id, toShot: s3.id, prompt: "x" });
  music.audio = { file: "score/m.wav", duration: 30, key: "", version: 1, sung: true };
  const room = Score.newCue("ambience", { shot: s4.id, toShot: s4.id, prompt: "gulls", gain: -2, mixBy: "user" });
  const boom = Score.newCue("sfx", { shot: s3.id, prompt: "gunshot" });
  Score.ensureScore(project).cues.push(music, room, boom);
  const prompt = Score.buildMixPrompt(project, config);
  assert.match(prompt, /CUE 1: music cue, song \| shots 1 to 3 \| people speak through \d+% of it/);
  assert.match(prompt, /CUE 3: effect \| shot 3 at 0\.0s/);
  const r = Score.applyMix(project, config, { cues: [
    { cue: 1, gain: 9, vocals: "gaps", rides: [{ shot: 3, at: 0.5, db: 5, over: 2, why: "the gun" }, { shot: 4, at: 0, db: 3 }, { shot: 2, at: 1, db: -30, over: 0 }] },
    { cue: 2, gain: 5 }, { cue: 3, gain: 3, rides: [{ shot: 3, db: 4 }] },
  ] });
  assert.deepEqual([music.gain, music.vocals, music.rides.map((x) => [x.db, x.over])], [6, "gaps", [[-24, 1], [5, 2]]], "clamped, in order (no time given: a second), none outside its shots");
  assert.equal(music.rides[1].note, "the gun");
  assert.deepEqual([room.gain, boom.gain, boom.rides], [-2, 3, undefined], "the user's level stays; an effect has no moves");
  assert.deepEqual([r.cues, r.rides, r.split], [2, 2, [music]], "the song must be split for its vocals to go");

  // On the timeline the moves go with the music, at their moments in the mix.
  music.vocals = "";
  const plan = Score.planScore(project, config, { audioTracks: 4 });
  const m = plan.clips.flatMap((c) => c.members || []).find((x) => x.file === "score/m.wav");
  const spans = Score.shotSpans(project, config);
  assert.deepEqual(m.rides.map((x) => x[1]), [-24, 5]);
  assert.ok(Math.abs(m.rides[1][0] - (spans.get(s3.id).start + 0.5)) < 0.01);
  // And in the mix itself: the level moves.
  const audio = A.decodeAudio(tone(4, 0.5));
  const out = A.renderMix({ seconds: 4, sampleRate: 16000, members: [{ audio, offset: 0, duration: 4, level: 0, rides: [[1, -12, 0.5], [3, 0, 0.2]] }] });
  const peak = (a, b) => { let p = 0; for (let i = a * 16000; i < b * 16000; i++) p = Math.max(p, Math.abs(out[0][i])); return p; };
  assert.ok(peak(0, 0.9) > 0.95, "before: its level");
  assert.ok(Math.abs(peak(1.6, 2.9) - 0.251) < 0.02, "down 12 dB");
  assert.ok(peak(3.3, 3.9) > 0.95, "back");
});


test("the assistant makes and arranges cuts only as told, scores them, and sets volume moves", async () => {
  const project = film(), config = mergeConfig({});
  const music = Score.newCue("music", { title: "Theme", shot: project.shots[0].id, toShot: project.shots[1].id, prompt: "x" });
  Score.ensureScore(project).cues.push(music);
  const scored = [];
  const tools = createTools({ project: () => project, config: () => config, save() {}, confirm: async () => true, buildCut: async (c, r) => ({ built: c.name, r }), scoreCut: async (c, what) => { scored.push([c.name, what]); return { ok: true }; } });
  const run = (n, a) => tools.find((t) => t.name === n).run(a);
  assert.ok(!tools.some((t) => t.name === "write_clean_lines"));
  assert.equal((await run("make_cut", { name: "Teaser", shots: "3, 1" })).shots, "3, 1");
  await run("make_cut", { copyOf: 1, name: "Teaser long" });
  await run("update_cut", { cut: 2, add: "4, 2", remove: "3" });
  await run("update_cut", { cut: 2, move: 2, to: 1 });
  const list = (await run("list_cuts", {})).cuts;
  assert.deepEqual(list.map((c) => [c.name, c.shots]), [["Teaser", "3, 1"], ["Teaser long", "2, 1, 4"]]);
  await run("score_cut", { cut: 2, do: "spot" });
  assert.deepEqual(scored, [["Teaser long", "spot"]]);
  assert.deepEqual(await run("build_cut", { cut: 2, render: true }), { built: "Teaser long", r: true });
  await assert.rejects(async () => run("update_cue", { cue: 1, rides: [{ shot: 4, db: 3 }] }), /not one of this cue's shots \(1 to 2\)/);
  await run("update_cue", { cue: 1, rides: [{ shot: 2, at: 1, db: -10, over: 1, why: "the badge" }] });
  assert.deepEqual([music.rides[0].db, music.mixBy], [-10, "user"]);
  const r = await run("update_cut", { cut: 2, own: "1" });
  assert.deepEqual(r.ownVersions, [1]);
  assert.ok(Cuts.versionOf(project, Cuts.cutsOf(project)[1], project.shots[0].id));
  await assert.rejects(async () => run("update_cut", { cut: 1, own: "4" }), /Shot 4 is not in this cut/);
  await run("update_cut", { cut: 2, shared: "1" });
  assert.equal(Cuts.versionOf(project, Cuts.cutsOf(project)[1], project.shots[0].id), null);
  await run("delete_cut", { cut: 1 });
  assert.deepEqual(Cuts.cutsOf(project).map((c) => c.name), ["Teaser long"]);
});

test("panel: each cut on its own tab, named and arranged by hand, scored for itself and built with its score; Mix with AI levels the film's score", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-cuts-"));
  const story = path.join(tmp, "Alley");
  fs.mkdirSync(story);
  const b = await boot(tmp, story, { config: {
    llm: { provider: "panelmix" }, tts: { provider: "fake" }, score: { provider: "fake", autoMix: false }, image: { provider: "fake", staging: false, providers: { fake: { maxRefImages: 14 } } },
    video: { provider: "fake", defaultMode: "motion", providers: { fake: { minSeconds: 2, maxSeconds: 10 } } }, premiere: { followProject: false },
  } });
  const { S } = b;
  REGISTRY.tts.fake = async () => ({ bytes: tone(1.2), ext: "wav" });
  REGISTRY.score.fake = async () => ({ bytes: tone(12), ext: "wav" });
  REGISTRY.llm.panelmix = async (req) => JSON.stringify(req.system === Score.MIX_SYSTEM ? { cues: [{ cue: 1, gain: 3, rides: [{ shot: 2, at: 0, db: 5, over: 1 }] }] }
    : req.system === Score.SCORE_SYSTEM ? { music: [{ from: 1, to: 2, title: "Cut drive", prompt: "drums" }] } : {});
  const change = async (sel, value) => { const el = b.doc.querySelector(sel); assert.ok(el, sel); el.value = value; el.dispatchEvent(new b.win.Event("change", { bubbles: true })); await b.idle(); };
  try {
    await b.click('[data-action="chooseFolder"]');
    S.project.shots = B.parseScript(SCRIPT);
    D.syncEntities(S.project);
    await b.click('[data-tab="cuts"]');
    assert.match(b.doc.querySelector(".body").textContent, /No cuts yet/);
    await b.click('[data-action="addCut"]');
    await b.click('[data-action="addCut"]');
    const [one, two] = S.project.cuts;
    assert.equal(b.doc.querySelectorAll(".cuttabs .tab").length, 2, "a tab for each cut");
    assert.equal(S.cutTab, two.id, "the new one is open");
    // Named and arranged by hand.
    await change(`input[data-bind="cutf.${two.id}.name"]`, "Festival cut");
    assert.match(b.doc.querySelector(".cuttabs").textContent, /Festival cut/);
    await change(`input[data-bind="cutf.${two.id}.shots"]`, "4, 2");
    assert.deepEqual(nums(S.project, two.shots), [4, 2]);
    await change(`select[data-bind="cutf.${two.id}.add"]`, S.project.shots[0].id);
    assert.deepEqual(nums(S.project, two.shots), [4, 2, 1], "added at the end");
    await change(`input[data-bind="cutpos.${two.id}.${S.project.shots[0].id}"]`, "1");
    assert.deepEqual(nums(S.project, two.shots), [1, 4, 2], "moved to the place typed");
    await b.click(`[data-action="cutMove"][data-cut="${two.id}"][data-shot="${S.project.shots[3].id}"][data-dir="1"]`);
    assert.deepEqual(nums(S.project, two.shots), [1, 2, 4]);
    // The other tab: the first cut, untouched.
    await b.click(`[data-action="cutTab"][data-cut="${one.id}"]`);
    assert.equal(b.doc.querySelectorAll(".cutrow").length, 4);
    await b.click(`[data-action="cutTab"][data-cut="${two.id}"]`);

    // Its own score: spotted for its arrangement, generated, then built into its sequence.
    await b.click(`[data-action="spotScore"][data-cut="${two.id}"]`);
    await b.until(() => !S.jobs.size && Score.cuesOf(two).length, "the cut's score is spotted");
    assert.deepEqual(Score.cuesOf(two).map((c) => c.title), ["Cut drive"]);
    assert.equal(Score.cuesOf(S.project).length, 0, "the film still has no score");
    assert.equal(Score.cuesOf(two)[0].shot, S.project.shots[0].id);
    await b.click(`[data-action="batchScore"][data-cut="${two.id}"]`);
    await b.until(() => !S.jobs.size && Score.cuesOf(two)[0].audio, "the cut's music is made");
    for (const s of S.project.shots) for (const l of s.lines) l.audio = { file: `audio/${l.id}.wav`, duration: 1.2, key: "k", version: 1 };
    fs.mkdirSync(path.join(story, "audio"), { recursive: true });
    for (const s of S.project.shots) for (const l of s.lines) fs.writeFileSync(path.join(story, l.audio.file), Buffer.from(tone(1.2)));
    const before = b.premiere.project.sequences.length;
    await b.click(`[data-action="buildCut"][data-cut="${two.id}"]:not([data-render])`);
    await b.until(() => !S.jobs.size, "the cut is built");
    assert.deepEqual([...S.errors.values()], []);
    assert.equal(b.premiere.project.sequences.length, before + 1);
    assert.match(b.premiere.project.activeSequence.name, / – Festival cut v1$/);
    assert.ok(b.premiere.track("A3").length >= 1, "its own music is on the music track");
    // A new film shot joins both, after its neighbour.
    S.project.shots.splice(1, 0, { ...JSON.parse(JSON.stringify(S.project.shots[0])), id: "shot_extra", lines: [] });
    await b.click('[data-tab="cuts"]');
    assert.deepEqual(two.shots.slice(0, 2), [S.project.shots[0].id, "shot_extra"]);

    // The film's score, mixed by the text model; a volume move by hand.
    const music = Score.newCue("music", { title: "Theme", shot: S.project.shots[0].id, toShot: S.project.shots[2].id, prompt: "x" });
    Score.ensureScore(S.project).cues.push(music);
    await b.click('[data-tab="score"]');
    await b.click('[data-action="mixScore"]:not([data-cut])');
    await b.until(() => !S.jobs.size && music.mixed, "mixed");
    assert.deepEqual([music.gain, music.rides.length], [3, 1]);
    assert.ok(b.doc.querySelector(`[data-bind="cue.${music.id}.ride.0.db"]`), "the move is on the cue");
    await b.click(`[data-action="addRide"][data-cue="${music.id}"]`);
    assert.equal(music.rides.length, 2);
    assert.equal(music.mixBy, "user", "mixing again leaves it alone");
    // Starting a cut's score from the film's.
    await b.click('[data-tab="cuts"]');
    await b.click(`[data-action="cutTab"][data-cut="${one.id}"]`);
    await b.click(`[data-action="cutScoreFromFilm"][data-cut="${one.id}"]`);
    assert.deepEqual(Score.cuesOf(one).map((c) => c.title), ["Theme"]);
    assert.notEqual(Score.cuesOf(one)[0].id, music.id);
  } finally {
    b.close();
  }
});

test("a shot is shared by every cut until a cut is given its own version: then that cut alone plays its changes", async () => {
  const project = film(), config = mergeConfig({ image: { provider: "ownver", staging: false, providers: { ownver: { maxRefImages: 4 } } } });
  const [s1, s2, s3] = project.shots;
  const red = Cuts.newCut(project, { name: "Red band", shots: [s1.id, s2.id, s3.id] });
  const other = Cuts.newCut(project, { name: "Festival", shots: [s2.id, s1.id] });
  Cuts.ensureCuts(project).push(red, other);
  // Shared: a change to the shot is in both.
  s2.description = "DWYER steps out of the dark, hand on his holster.";
  assert.equal(Cuts.playedShots(project, red)[1].description, s2.description);
  assert.equal(Cuts.playedShots(project, other)[0].description, s2.description);

  // Its own version in the red band cut.
  const alt = Cuts.setOwnVersion(project, red, s2.id, true);
  assert.deepEqual([alt.altOf, alt.altCut, project.alts.length], [s2.id, red.id, 1]);
  assert.notEqual(alt.id, s2.id);
  assert.notEqual(alt.lines[0].id, s2.lines[0].id, "its lines are its own");
  alt.description = "DWYER draws and fires.";
  alt.imagePrompt = "DWYER draws and fires.";
  alt.lines[0].text = "Get the hell out of the car.";
  assert.equal(s2.description, "DWYER steps out of the dark, hand on his holster.", "the film's shot is not changed");
  const played = Cuts.playedShots(project, red);
  assert.deepEqual([played[1].id, played[1].description, played[1].lines[0].text], [s2.id, "DWYER draws and fires.", "Get the hell out of the car."], "under the film shot's id, so the cut's score keeps its place");
  assert.equal(Cuts.playedShots(project, other)[0].description, s2.description, "the other cut keeps the shared shot");
  assert.equal(Cuts.cutView(project, red).shots[1].lines[0].text, "Get the hell out of the car.");

  // Made like any shot, in the film as the cut sees it: the same number and neighbours.
  const got = [];
  REGISTRY.image.ownver = async (req) => { got.push(req); return { bytes: Uint8Array.from([7]), ext: "png" }; };
  const io = { files: new Map(), async writeBytes(f, b) { this.files.set(f, b); }, async readBytes(f) { return this.files.get(f) || Uint8Array.from([1]); }, async exists(f) { return this.files.has(f); }, abs: (f) => `/s/${f}` };
  const take = await P.generateShotImage({ project, shot: alt, config, io, ctx: {} });
  assert.match(take.file, /^images\/S002_/, "numbered as shot 2");
  assert.match(got[0].prompt, /draws and fires/);
  assert.equal(P.imageStatus(project, alt, config), "ok");
  assert.ok(!s2.image, "the film's shot has no picture from it");
  const home = Alts.homeOf(project, alt);
  assert.equal(home.shots[1], alt);
  assert.equal(project.shots[1], s2);

  // Unticked: the shared shot again; the version is kept, and comes back when ticked again.
  assert.equal(Cuts.setOwnVersion(project, red, s2.id, false), null);
  assert.equal(Cuts.playedShots(project, red)[1].description, s2.description);
  assert.equal(Cuts.setOwnVersion(project, red, s2.id, true), alt, "the same version, with its changes");
  // A copy of the cut gets copies of its versions.
  const copy = Cuts.copyCut(project, red, "Red band 2");
  const copied = Cuts.versionOf(project, copy, s2.id);
  assert.ok(copied && copied !== alt && copied.description === "DWYER draws and fires.");
  copied.description = "Something else.";
  assert.equal(alt.description, "DWYER draws and fires.");
  // Versions nobody keeps any more, or of shots gone from the film, are dropped.
  Cuts.ensureCuts(project).push(copy);
  project.cuts = project.cuts.filter((c) => c !== copy);
  assert.equal(Alts.pruneAlts(project), 1);
  project.shots = project.shots.filter((s) => s !== s2);
  Cuts.updateCuts(project);
  assert.equal(Alts.pruneAlts(project), 1);
  assert.deepEqual(project.alts, []);
});

test("panel: ticking Own version on a cut's shot opens its editor; its picture is made there and only that cut plays it", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-own-"));
  const story = path.join(tmp, "Alley");
  fs.mkdirSync(story);
  const b = await boot(tmp, story);
  const { S } = b;
  REGISTRY.tts.fake = async () => ({ bytes: tone(1.2), ext: "wav" });
  REGISTRY.image.fake = async (req) => ({ bytes: Uint8Array.from([1, 2, 3]), ext: "png", said: req.prompt });
  const change = async (sel, value, checked) => { const el = b.doc.querySelector(sel); assert.ok(el, sel); if (checked != null) el.checked = checked; else el.value = value; el.dispatchEvent(new b.win.Event("change", { bubbles: true })); await b.idle(); };
  try {
    await b.click('[data-action="chooseFolder"]');
    S.project.shots = B.parseScript(SCRIPT);
    D.syncEntities(S.project);
    await b.click('[data-tab="cuts"]');
    await b.click('[data-action="addCut"]');
    await b.click('[data-action="addCut"]');
    const [red, fest] = S.project.cuts;
    await b.click(`[data-action="cutTab"][data-cut="${red.id}"]`);
    const s2 = S.project.shots[1];
    await change(`input[data-bind="cutown.${red.id}.${s2.id}"]`, null, true);
    const alt = Cuts.versionOf(S.project, red, s2.id);
    assert.ok(alt, "the cut has its own version");
    assert.ok(b.doc.querySelector(`.versioncard [data-card="${alt.id}"]`), "its editor is open under the row");
    // Changed and made in its editor.
    await change(`.versioncard textarea[data-bind="shot.${alt.id}.description"]`, "DWYER draws and fires.");
    assert.equal(alt.description, "DWYER draws and fires.");
    assert.notEqual(s2.description, alt.description);
    await b.click(`.versioncard [data-action="genImage"][data-shot="${alt.id}"]`);
    await b.until(() => alt.image && !S.jobs.size, "its picture");
    assert.deepEqual([...S.errors.values()], []);
    assert.ok(!s2.image, "the shared shot has none");
    assert.equal(Cuts.playedShots(S.project, red)[1].image.file, alt.image.file);
    assert.ok(!Cuts.playedShots(S.project, fest)[1].image, "the other cut plays the shared shot");
    // Film-only actions are refused for it; the Shots tab says it has a version of its own.
    await b.click(`.versioncard [data-action="fitShot"][data-shot="${alt.id}"]`).catch(() => {});
    assert.equal(S.project.shots.length, 4);
    S.open.add(s2.id);
    await b.click('[data-tab="shots"]');
    assert.match(b.doc.querySelector(`[data-card="${s2.id}"]`).textContent, /Has its own version in “Cut 1”/);
    // Unticked: shared again.
    await b.click('[data-tab="cuts"]');
    await change(`input[data-bind="cutown.${red.id}.${s2.id}"]`, null, false);
    assert.equal(Cuts.versionOf(S.project, red, s2.id), null);
    assert.equal(red.parked[s2.id], alt.id, "kept for later");
  } finally {
    b.close();
  }
});

test("a cut plays part of a shot (in and out): its clip, its lines and the next shot follow, nothing is made again", () => {
  const project = film(), config = mergeConfig({ video: { fps: 24 }, premiere: { leadIn: 0.5, lineGap: 0.3, tail: 0.5 } });
  const [s1, s2] = project.shots;
  for (const s of [s1, s2]) s.video = { file: `video/${s.id}.mp4`, duration: 8, fromImage: "x", mode: "motion", version: 1 };
  s1.duration = 8;
  const full = P.timelineLength(s1, config);
  const cut = Cuts.newCut(project, { shots: [s1.id, s2.id] });
  assert.deepEqual(Cuts.setTrim(cut, s1.id, { in: 1 }), { in: 1, out: 0 });
  Cuts.setTrim(cut, s1.id, { out: 4 });
  const [p1] = Cuts.playedShots(project, cut);
  assert.deepEqual(p1.trim, { in: 1, out: 4 });
  assert.equal(P.timelineLength(p1, config), 3);
  assert.equal(P.timelineLength(s1, config), full, "the film's shot is as long as ever");
  // The line (0.5 to 2.0 s of the shot) starts before the in: it is cut at its start.
  const [line] = P.lineLayout(p1, config);
  assert.deepEqual([line.offset, +line.duration.toFixed(3), +line.skip.toFixed(3)], [0, 1, 0.5]);
  const plan = P.planTimeline({ ...project, shots: Cuts.playedShots(project, cut) }, config);
  const v1 = plan.clips.find((c) => c.kind === "video" && c.shotId === s1.id);
  assert.deepEqual([v1.start, v1.duration, v1.skip], [0, 3, 1], "the same clip, from 1 s in, for 3 s");
  const a1 = plan.clips.find((c) => c.kind === "audio" && c.lineId === s1.lines[0].id);
  assert.deepEqual([a1.start, +a1.duration.toFixed(3), +a1.skip.toFixed(3)], [0, 1, 0.5]);
  const v2 = plan.clips.find((c) => c.kind === "video" && c.shotId === s2.id);
  assert.equal(v2.start, 3, "the next shot follows on");
  assert.equal(v2.skip, undefined);
  // Out past the end is the end; in and out 0 is the whole shot again.
  Cuts.setTrim(cut, s1.id, { in: 0, out: 99 });
  assert.equal(P.timelineLength(Cuts.playedShots(project, cut)[0], config), full);
  Cuts.setTrim(cut, s1.id, { in: 0, out: 0 });
  assert.equal(Cuts.trimOfCut(cut, s1.id), null);
  assert.equal(cut.trims[s1.id], undefined);
});

test("panel: in and out on a cut's shot; its sequence plays the clip from the in, for the length kept", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-trim-"));
  const story = path.join(tmp, "Alley");
  fs.mkdirSync(story);
  const b = await boot(tmp, story);
  const { S } = b;
  REGISTRY.tts.fake = async () => ({ bytes: tone(1.2), ext: "wav" });
  const change = async (sel, value) => { const el = b.doc.querySelector(sel); assert.ok(el, sel); el.value = value; el.dispatchEvent(new b.win.Event("change", { bubbles: true })); await b.idle(); };
  try {
    await b.click('[data-action="chooseFolder"]');
    S.project.shots = B.parseScript(SCRIPT);
    D.syncEntities(S.project);
    fs.mkdirSync(path.join(story, "video"), { recursive: true });
    for (const s of S.project.shots) {
      s.lines = [];
      s.video = { file: `video/${s.id}.mp4`, duration: 5, fromImage: "x", mode: "motion", version: 1, frames: 121, fps: 24 };
      fs.writeFileSync(path.join(story, s.video.file), "mp4");
    }
    await b.click('[data-tab="cuts"]');
    await b.click('[data-action="addCut"]');
    const [cut] = S.project.cuts;
    const s3 = S.project.shots[2];
    await change(`input[data-bind="cuttrim.${cut.id}.${s3.id}.in"]`, "1.5");
    await change(`input[data-bind="cuttrim.${cut.id}.${s3.id}.out"]`, "3.5");
    assert.deepEqual(cut.trims[s3.id], { in: 1.5, out: 3.5 });
    assert.match(b.doc.querySelector(".cut-card").textContent, /Shot 3 A gun comes up\. · 2\.00s of [\d.]+s/);
    await b.click(`[data-action="buildCut"][data-cut="${cut.id}"]:not([data-render])`);
    await b.until(() => !S.jobs.size, "built");
    assert.deepEqual([...S.errors.values()], []);
    const v = b.premiere.track("V1").find((c) => c.name === `${s3.id}.mp4`);
    assert.ok(v, b.premiere.track("V1").map((c) => c.name).join(","));
    assert.deepEqual([v.inPoint, +(v.end - v.start).toFixed(2)], [1.5, 2]);
    const last = b.premiere.track("V1").find((c) => c.name === `${S.project.shots[3].id}.mp4`);
    assert.ok(Math.abs(last.start - v.end) < 0.05, "the next shot starts where it ends");
    assert.equal(last.inPoint, undefined, "from its start");
    // Back to the whole shot.
    await b.click(`[data-action="cutUntrim"][data-cut="${cut.id}"][data-shot="${s3.id}"]`);
    assert.equal(Cuts.trimOfCut(cut, s3.id), null);
  } finally {
    b.close();
  }
});

test("panel and phone: Trim opens the shot's player; in and out are set where it stands, or as marked in Premiere's Source Monitor", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-trimplay-"));
  const story = path.join(tmp, "Alley");
  fs.mkdirSync(story);
  const b = await boot(tmp, story, { config: {
    llm: { provider: "none" }, tts: { provider: "fake" }, score: { provider: "fake" }, image: { provider: "fake", staging: false, providers: { fake: { maxRefImages: 14 } } },
    video: { provider: "fake", defaultMode: "motion", providers: { fake: { minSeconds: 2, maxSeconds: 10 } } }, premiere: { followProject: false }, remote: { enabled: true, port: 0 },
  } });
  const { S } = b;
  REGISTRY.tts.fake = async () => ({ bytes: tone(1.2), ext: "wav" });
  const call = async (p, { method = "GET", token = "", body } = {}) => (await fetch(`http://127.0.0.1:${S.remote.port}${p}`, { method, headers: { "Content-Type": "application/json", ...(token ? { "X-Remote-Token": token } : {}) }, body: body ? JSON.stringify(body) : undefined })).json();
  try {
    await b.click('[data-action="chooseFolder"]');
    await b.until(() => S.remote.server, "the remote starts");
    S.project.shots = B.parseScript(SCRIPT);
    D.syncEntities(S.project);
    fs.mkdirSync(path.join(story, "video"), { recursive: true });
    for (const s of S.project.shots) {
      s.lines = [];
      s.video = { file: `video/${s.id}.mp4`, duration: 5, fromImage: "x", mode: "motion", version: 1, frames: 121, fps: 24 };
      fs.writeFileSync(path.join(story, s.video.file), "mp4");
    }
    await b.click('[data-tab="cuts"]');
    await b.click('[data-action="addCut"]');
    const [cut] = S.project.cuts;
    const s2 = S.project.shots[1];
    await b.click(`[data-action="toggleTrim"][data-cut="${cut.id}"][data-shot="${s2.id}"]`);
    const box = b.doc.querySelector(`.trimedit[data-shot="${s2.id}"]`);
    assert.ok(box, "the editor is open under the row");
    const player = box.querySelector("video.trimplayer");
    assert.equal(player.dataset.video, s2.video.file, "with the shot's video");
    assert.ok(player.classList.contains("pc-hide"), "hidden in Premiere's panel, which cannot play it; shown on the phone");
    assert.ok(box.querySelector(".pc-only [data-action='trimInPremiere']"), "the PC marks it in Premiere instead");

    // The phone: its player's time comes with the button.
    const token = (await call("/api/pair", { method: "POST", body: { code: S.remote.server.code().value } })).token;
    await call("/api/do", { method: "POST", token, body: { action: "cutSetIn", data: { cut: cut.id, shot: s2.id, t: "1.25" } } });
    await call("/api/do", { method: "POST", token, body: { action: "cutSetOut", data: { cut: cut.id, shot: s2.id, t: "3.5" } } });
    await b.idle();
    assert.deepEqual(cut.trims[s2.id], { in: 1.25, out: 3.5 });
    const refused = await call("/api/do", { method: "POST", token, body: { action: "cutSetIn", data: { cut: cut.id, shot: s2.id, t: "4" } } });
    assert.equal(refused.ok, true);
    await b.idle();
    assert.equal(cut.trims[s2.id].in, 1.25, "an in after the out is not taken");
    const view = await call(`/api/view?tab=cuts`, { token });
    assert.match(view.html, /in <b>1\.25s<\/b> · out <b>3\.50s<\/b> · plays <b>2\.25s<\/b>/);
    const { PANEL } = require("../cep/remote-panel.js");
    assert.match(PANEL, /td\.t = pv\.currentTime\.toFixed\(3\)/, "the phone sends its player's time");
    assert.match(PANEL, /\.pc-hide \{ display: block !important; \}/);

    // The PC: the clip opens in the Source Monitor with the in and out marked; what is marked there is read back.
    await b.click(`[data-action="trimInPremiere"][data-cut="${cut.id}"][data-shot="${s2.id}"]`);
    await b.idle();
    const abs = path.join(story, s2.video.file);
    assert.ok(b.premiere.state.monitor.some((p) => p === abs), `open in the Source Monitor: ${JSON.stringify(b.premiere.state.monitor)} ${S.logs.slice(-3).map((l) => l.msg).join(" / ")}`);
    const item = (function find(bin) { for (const c of bin.children) { if (c.__path === abs) return c; if (c.children) { const f = find(c); if (f) return f; } } return null; })(b.premiere.root);
    assert.deepEqual([item.in, item.out], [1.25, 3.5], "marked as the cut has them");
    item.in = 0.5; item.out = 2.75; // the editor marks I and O
    await b.click(`[data-action="trimFromPremiere"][data-cut="${cut.id}"][data-shot="${s2.id}"]`);
    await b.until(() => cut.trims[s2.id].in === 0.5, "read back");
    assert.deepEqual(cut.trims[s2.id], { in: 0.5, out: 2.75 });
  } finally {
    if (S.remote.server) await S.remote.server.stop();
    b.close();
  }
});

test("panel: hold a handle on the bar until it grows, then drag it: the in or out follows; a quick swipe moves nothing", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-trimdrag-"));
  const story = path.join(tmp, "Alley");
  fs.mkdirSync(story);
  const b = await boot(tmp, story);
  const { S } = b;
  REGISTRY.tts.fake = async () => ({ bytes: tone(1.2), ext: "wav" });
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const pointer = (el, type, x) => {
    const ev = new b.win.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: 10 });
    Object.defineProperty(ev, "pointerId", { value: 1 });
    el.dispatchEvent(ev);
  };
  try {
    await b.click('[data-action="chooseFolder"]');
    S.project.shots = B.parseScript(SCRIPT);
    D.syncEntities(S.project);
    for (const s of S.project.shots) { s.lines = []; s.duration = 4; }
    await b.click('[data-tab="cuts"]');
    await b.click('[data-action="addCut"]');
    const [cut] = S.project.cuts;
    const s1 = S.project.shots[0];
    await b.click(`[data-action="toggleTrim"][data-cut="${cut.id}"][data-shot="${s1.id}"]`);
    const bar = () => b.doc.querySelector(`.trimedit[data-shot="${s1.id}"] .trimbar`);
    const full = Number(b.doc.querySelector(`.trimedit[data-shot="${s1.id}"]`).dataset.full);
    assert.ok(full > 3, String(full));
    const stub = () => { bar().getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 22, right: 400, bottom: 22 }); };
    stub();
    // A quick swipe: nothing moves.
    pointer(bar(), "pointerdown", 20);
    pointer(bar(), "pointermove", 60);
    pointer(bar(), "pointerup", 60);
    await sleepMs(450);
    assert.equal(Cuts.trimOfCut(cut, s1.id), null);
    // Hold near the start: the in handle grows; drag it to a quarter of the bar.
    pointer(bar(), "pointerdown", 10);
    await sleepMs(420);
    assert.ok(b.doc.querySelector(`.trimedit[data-shot="${s1.id}"]`).classList.contains("moving"), "move mode");
    assert.ok(bar().querySelector('.h[data-h="in"]').classList.contains("moving"));
    pointer(bar(), "pointermove", 100);
    assert.match(b.doc.querySelector(`.trimedit[data-shot="${s1.id}"] .trimread`).textContent, new RegExp(`in ${(Math.round((full / 4) * 24) / 24).toFixed(2)}s`), "the numbers follow while it moves");
    pointer(bar(), "pointerup", 100);
    await b.idle();
    const tr = Cuts.trimOfCut(cut, s1.id);
    assert.ok(tr && Math.abs(tr.in - full / 4) < 1 / 24 + 1e-6, JSON.stringify(tr));
    // Hold near the end: the out.
    stub();
    pointer(bar(), "pointerdown", 395);
    await sleepMs(420);
    pointer(bar(), "pointermove", 300);
    pointer(bar(), "pointerup", 300);
    await b.idle();
    const tr2 = Cuts.trimOfCut(cut, s1.id);
    assert.ok(Math.abs(tr2.out - full * 0.75) < 1 / 24 + 1e-6 && Math.abs(tr2.in - tr.in) < 1e-9, JSON.stringify(tr2));
    const { PANEL } = require("../cep/remote-panel.js");
    assert.match(PANEL, /function trimDrag\(root, opts\)/, "the phone has the same handles");
    assert.match(PANEL, /run\("cutTrimTo"/);
  } finally {
    b.close();
  }
});

test("phone and PC: Render renders the film or the cut chosen (built with its own score, then rendered)", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-renderpick-"));
  const story = path.join(tmp, "Alley");
  fs.mkdirSync(story);
  const b = await boot(tmp, story, { config: {
    llm: { provider: "none" }, tts: { provider: "fake" }, score: { provider: "fake" }, image: { provider: "fake", staging: false, providers: { fake: { maxRefImages: 14 } } },
    video: { provider: "fake", defaultMode: "motion", providers: { fake: { minSeconds: 2, maxSeconds: 10 } } }, premiere: { followProject: false }, remote: { enabled: true, port: 0 },
  } });
  const { S } = b;
  REGISTRY.tts.fake = async () => ({ bytes: tone(1.2), ext: "wav" });
  const call = async (p, { method = "GET", token = "", body } = {}) => (await fetch(`http://127.0.0.1:${S.remote.port}${p}`, { method, headers: { "Content-Type": "application/json", ...(token ? { "X-Remote-Token": token } : {}) }, body: body ? JSON.stringify(body) : undefined })).json();
  try {
    await b.click('[data-action="chooseFolder"]');
    await b.until(() => S.remote.server, "the remote starts");
    S.project.shots = B.parseScript(SCRIPT);
    D.syncEntities(S.project);
    for (const s of S.project.shots) s.lines = [];
    await b.click('[data-tab="cuts"]');
    await b.click('[data-action="addCut"]');
    const [cut] = S.project.cuts;
    cut.name = "Teaser";
    const token = (await call("/api/pair", { method: "POST", body: { code: S.remote.server.code().value } })).token;
    const st = await call("/api/state", { token });
    assert.deepEqual(st.cuts, [{ id: cut.id, name: "Teaser", shots: 4 }], "the phone knows the cuts");
    const { PAGE } = require("../cep/remote-page.js");
    assert.match(PAGE, /<option value="">The film<\/option>/);
    assert.match(PAGE, /act\("renderFilm", \{ cut: id \}\)/);

    // The phone renders the Teaser: its sequence is built, then rendered (this build of Premiere cannot export: the render fails, after the build).
    const r = await call("/api/action", { method: "POST", token, body: { name: "renderFilm", cut: cut.id } });
    assert.match(r.message, /Building “Teaser” with its own score, then Premiere renders it/);
    await b.until(() => !S.jobs.size, "built");
    assert.equal(cut.version, 1, "its sequence was built");
    assert.match(b.premiere.project.activeSequence.name, / – Teaser v1$/);
    assert.match((await call("/api/action", { method: "POST", token, body: { name: "renderFilm", cut: "nope" } })).message, /That cut is not there any more/);

    // The PC: the Publish tab's picker.
    await b.click('[data-tab="publish"]');
    const sel = b.doc.querySelector('select[data-bind="ui.renderPick"]');
    assert.ok(sel, "a picker when there are cuts");
    sel.value = cut.id;
    sel.dispatchEvent(new b.win.Event("change", { bubbles: true }));
    await b.idle();
    assert.equal(S.renderPick, cut.id);
    assert.match(b.doc.querySelector('[data-action="renderFilm"]').textContent, /Render “Teaser”/);
  } finally {
    if (S.remote.server) await S.remote.server.stop();
    b.close();
  }
});
