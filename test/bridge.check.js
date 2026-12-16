/* The real Premiere bridge (lib/premiere.js) driven against the behavioural fake in fake-hosts.js. */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { mergeConfig } = require("../lib/config.js");
const { REGISTRY } = require("../lib/providers.js");
const B = require("../lib/breakdown.js");
const P = require("../lib/pipeline.js");
const D = require("../lib/design.js");
const C = require("../lib/cut.js");
const U = require("../lib/util.js");
const { memoryIO } = require("./helpers.js");
const { fakeUxp, fakePremiere, installHosts } = require("./fake-hosts.js");

let n = 0;
REGISTRY.tts.br = async (req) => ({ bytes: U.pcmToWav(new Uint8Array(Math.round(req.text.length / 10 * 24000) * 2), 24000), ext: "wav" });
REGISTRY.image.br = async () => ({ bytes: Uint8Array.from([++n]), ext: "png" });
REGISTRY.video.br = async () => ({ bytes: Uint8Array.from([++n]), ext: "mp4" });

async function world(opts = {}) {
  const config = mergeConfig({
    tts: { provider: "br", providers: { br: {} } },
    image: { provider: "br", providers: { br: {} } },
    video: { provider: "br", trimEndFrames: 0, providers: { br: { minSeconds: 2, maxSeconds: 10 } } }, // these tests are about other things: every frame of a clip is used (see growth.check.js for the frames left off)
  });
  const project = P.newProject("Wand");
  project.shots = B.parseScript("INT. TOWER - NIGHT\nMERLIN reads.\nMERLIN: Ten letters!\n> And so it began.\nSHOT: Forest\nTrees sway.\nSHOT: River\nWater flows.");
  D.syncEntities(project);
  const io = memoryIO();
  const durations = (p) => {
    const rel = p.replace("/tmp/story/", "");
    if (/\.wav$/.test(p)) return U.wavDuration(io.files.get(rel));
    const take = project.shots.flatMap((s) => P.takesOf(s, "video")).find((t) => t.file === rel);
    return take ? take.duration : 5;
  };
  const premiere = fakePremiere({ mediaDuration: durations, ...opts });
  const restore = installHosts(fakeUxp(), premiere);
  const file = path.join(__dirname, "../lib/premiere.js");
  delete require.cache[file]; // the bridge caches the host module
  const bridge = require(file);
  const logs = [];
  return { config, project, io, premiere, bridge, logs, log: (m) => logs.push(m), ctx: { log() {} }, restore };
}

test("the fake enforces Premiere's locking rules", async () => {
  const w = await world();
  try {
    const seq = await w.premiere.project.createSequence("x");
    assert.throws(() => seq.createSetSettingsAction({}), /Script action failed to execute/);
    assert.throws(() => w.premiere.project.executeTransaction(() => {}), /outside lockedAccess/);
    let leaked;
    w.premiere.module.TrackItemSelection.createEmptySelection((s) => { leaked = s; });
    assert.throws(() => leaked.addItem({}), /no longer valid/);
  } finally { w.restore(); }
});

test("assembleSequence: sized sequence, placeholders → voice → video, markers, muted video audio", async () => {
  const w = await world({ importDelayMs: 500 }); // importFiles returns before the items exist
  const { config, project, io, premiere, bridge, ctx } = w;
  try {
    await P.ensureCards({ project, config, io });
    const first = await bridge.assembleSequence({ project, io, config, name: "Wand – Animatic v1", log: w.log });
    const seq = premiere.state.active;
    assert.deepEqual(seq.settings, { w: 1280, h: 704, fps: 24 }, "sequence matches the video size and rate");
    assert.deepEqual(premiere.track("V1").map((c) => [c.start, c.end]), [[0, 5], [5, 10], [10, 15]]);
    assert.ok(premiere.track("V1").every((c) => /_card_v1\.png$/.test(c.name)));
    assert.deepEqual(seq.markers.map((m) => [m.name, m.start, m.duration, m.type]), [["1. MERLIN reads.", 0, 5, "Comment"], ["2. Forest", 5, 5, "Comment"], ["3. River", 10, 5, "Comment"]]);
    assert.match(seq.markers[0].comments, /WHO: Merlin\nWHERE: Tower — Night/);
    assert.equal(first.guid, seq.__guid);
    assert.deepEqual(premiere.ops.filter((o) => o[0] === "bin").map((o) => o[1]), ["AI Storyboard", "Wand", "Placeholders"]);
    assert.ok(premiere.root.items[0].items[0].items[0].items.every((c) => c.scaled), "stills are scaled to the frame");
    assert.deepEqual(w.logs.filter((l) => /⚠|✖/.test(l)), []);

    const [tower, forest] = project.shots;
    for (const line of tower.lines) await P.generateLineAudio({ project, shot: tower, line, config, io, ctx });
    await P.generateShotImage({ project, shot: forest, config, io, ctx });
    await P.animateShot({ project, shot: forest, config, io, ctx });
    await P.ensureCards({ project, config, io });
    await bridge.assembleSequence({ project, io, config, name: "Wand – Animatic v2", log: w.log });
    assert.equal(premiere.state.sequences.length, 2, "earlier animatics are never touched");
    assert.deepEqual(premiere.track("A2").map((c) => [c.start, c.end]), [[0.25, 1.45], [1.65, 3.25]], "dialogue on A2");
    const v1 = premiere.track("V1");
    assert.match(v1[1].name, /_vid_v1\.mp4$/);
    assert.deepEqual([v1[1].start, v1[1].end], [5, 10.04], "121 frames at 24 fps");
    assert.deepEqual(premiere.track("A1").map((c) => c.name), [v1[1].name], "the video's own audio lands on A1…");
    assert.ok(premiere.state.active.muted.has("audio0"), "…and A1 is muted");
    assert.ok(!premiere.state.active.muted.has("audio1"));
    assert.deepEqual(premiere.ops.filter((o) => o[0] === "import").map((o) => o[2]), ["Placeholders", "Audio", "Video"], "cards are reused, not imported twice");
  } finally { w.restore(); }
});

test("read the edited cut back, then fill it in place without touching the editor's own clips", async () => {
  const w = await world();
  const { config, project, io, premiere, bridge, ctx } = w;
  try {
    const [tower, forest, river] = project.shots;
    for (const line of tower.lines) await P.generateLineAudio({ project, shot: tower, line, config, io, ctx });
    await P.ensureCards({ project, config, io });
    await bridge.assembleSequence({ project, io, config, name: "Wand – Animatic v1", log: w.log });

    // The editor works in Premiere: trims Tower to 4 s, pulls Forest up, deletes River,
    // slides Merlin's line to 1.0 s, and adds music on A3 plus a title card on V2.
    const seq = premiere.state.active;
    const [cTower, cForest] = premiere.entries("V1");
    Object.assign(cTower, { start: 0, end: 4 });
    Object.assign(cForest, { start: 4, end: 7 });
    seq.video[0].length = 2;
    const [aMerlin, aNarr] = premiere.entries("A2");
    Object.assign(aMerlin, { start: 1.0, end: 2.2 });
    Object.assign(aNarr, { start: 2.3, end: 4.0 });
    seq.audio[2].push({ clip: { name: "music.wav", __path: "/music/music.wav", getMediaFilePath: async () => "/music/music.wav" }, start: 0, end: 7 });
    seq.video[1].push({ clip: { name: "title.mov", __path: "/gfx/title.mov", getMediaFilePath: async () => "/gfx/title.mov" }, start: 0, end: 2 });

    const read = await bridge.readSequence();
    assert.equal(read.items.length, 6);
    const report = C.applyCut(project, config, io, read);
    assert.deepEqual([report.shots, report.missing, report.lines, report.otherClips], [2, ["River"], 2, 0]);
    assert.deepEqual([tower.cut.duration, forest.cut.start, forest.cut.duration], [4, 4, 3]);
    assert.ok(Math.abs(tower.lines[0].cutOffset - 1.0) < 1e-9);
    assert.equal(river.cutMissing, true);

    // Generate into the locked timing, re-voice Merlin with a shorter line, then fill.
    await P.generateShotImage({ project, shot: tower, config, io, ctx });
    await P.animateShot({ project, shot: tower, config, io, ctx });
    assert.ok(Math.abs(tower.video.duration - 97 / 24) < 1e-9, "rendered to the 4 s cut (97 frames)");
    await P.generateShotImage({ project, shot: forest, config, io, ctx });
    tower.lines[0].text = "Ten!";
    await P.generateLineAudio({ project, shot: tower, line: tower.lines[0], config, io, ctx });

    const fill = C.planFill(project, config);
    const placed = await bridge.fillSequence({ story: project, io, config, ops: fill.ops, log: w.log });
    fill.done();
    assert.equal(placed, 3);
    assert.deepEqual(w.logs.filter((l) => /⚠|✖/.test(l)), []);
    assert.equal(premiere.state.sequences.length, 1, "no new sequence");
    assert.deepEqual(premiere.track("V1").map((c) => [c.name.replace(/S\d+_\w{4}_/, ""), c.start, c.end]), [["vid_v1.mp4", 0, 4], ["img_v1.png", 4, 7]], "pictures swapped in place at the cut's lengths");
    const a2 = premiere.track("A2");
    assert.deepEqual(a2.map((c) => [c.start, c.end]), [[1, 1.4], [2.3, 4]], "the shorter re-voice replaced the old clip completely");
    assert.match(a2[0].name, /_v2\.wav$/);
    assert.deepEqual(premiere.track("A3"), [{ name: "music.wav", start: 0, end: 7 }], "music untouched");
    assert.deepEqual(premiere.track("V2"), [{ name: "title.mov", start: 0, end: 2 }], "title untouched");
    assert.ok(premiere.ops.some((o) => o[0] === "remove" && /_v1\.wav$/.test(o[1])));
    assert.deepEqual(C.planFill(project, config).ops, []);

    // Filling into the wrong sequence is refused.
    await premiere.project.createSequence("Something else");
    tower.video = null;
    tower.cut.file = "x";
    await assert.rejects(bridge.fillSequence({ story: project, io, config, ops: C.planFill(project, config).ops, log: w.log }), /locked cut is “Wand – Animatic v1”, but “Something else” is open/);
  } finally { w.restore(); }
});

test("timeline selection, selection events, Source Monitor preview and playhead", async () => {
  const w = await world();
  const { config, project, io, premiere, bridge } = w;
  try {
    assert.deepEqual(await bridge.selectedClips(), [], "no sequence yet");
    await P.ensureCards({ project, config, io });
    await bridge.assembleSequence({ project, io, config, log: w.log });
    let fired = 0;
    const off = bridge.onSelectionChanged(() => fired++);
    premiere.select((name) => /^S002_/.test(name));
    assert.equal(fired, 1);
    const sel = await bridge.selectedClips();
    assert.deepEqual(sel.map((c) => [c.path, c.start]), [[io.abs(project.shots[1].card.file), 5]]);
    off();
    premiere.select(() => false);
    assert.equal(fired, 1, "unsubscribed");

    await bridge.previewFile("/tmp/story/audio/x.wav");
    assert.deepEqual(premiere.state.monitor, ["/tmp/story/audio/x.wav"]);
    await bridge.goTo(7.5);
    assert.equal(premiere.state.playhead, 7.5);
  } finally { w.restore(); }
});

test("self-test passes every step on a conforming host and pinpoints a failing one", async () => {
  const w = await world();
  const { config, io, premiere, bridge } = w;
  try {
    io.files.set("selftest/card.png", Uint8Array.from([1]));
    io.files.set("selftest/tone.wav", U.pcmToWav(new Uint8Array(48000), 24000));
    const steps = await bridge.selfTest({ io, config, media: { still: "selftest/card.png", audio: "selftest/tone.wav" }, log: w.log });
    assert.deepEqual(steps.filter((s) => !s.ok), []);
    assert.equal(steps.length, 12);
    assert.match(steps.find((s) => s.step === "Read sequence back").detail, /still 0\.00–2\.00s on V1, audio at 0\.25s on A2/);
    assert.equal(steps.find((s) => s.step === "Sequence size + frame rate").detail, "1280×704");

    // A host where markers are broken: that step fails, the rest still run.
    premiere.module.Markers.getMarkers = async () => { throw new Error("markers unavailable"); };
    const again = await bridge.selfTest({ io, config, media: { still: "selftest/card.png", audio: "selftest/tone.wav" }, log: w.log });
    assert.deepEqual(again.filter((s) => !s.ok).map((s) => [s.step, s.detail]), [["Add marker", "markers unavailable"]]);
  } finally { w.restore(); }
});

test("the score: mixed onto the timeline of a new sequence, updated in place in a locked cut", async () => {
  const Score = require("../lib/score.js");
  const A = require("../lib/audio.js");
  const w = await world();
  const { config, project, io, premiere, bridge } = w;
  try {
    await P.ensureCards({ project, config, io });
    Score.applySpotting(project, config, {
      music: [{ from: 1, to: 3, title: "Theme", prompt: "solo piano" }],
      ambience: [{ from: 2, to: 3, title: "Forest", prompt: "Birdsong." }],
      effects: [{ shot: 1, at: 1, seconds: 1, title: "Page", prompt: "A page turns." }],
    });
    const ch = new Float32Array(8000).fill(0.25);
    for (const [i, cue] of Score.cuesOf(project).entries()) {
      io.files.set(`score/take${i}.wav`, A.encodeWav([ch, ch], 8000, 16));
      cue.audio = { file: `score/take${i}.wav`, duration: 1, key: Score.cueKey(cue, config), version: 1 };
      cue.audioTakes = [cue.audio];
    }
    const spans = (label) => premiere.track(label).map((c) => [c.start, c.end]);
    const out = await bridge.assembleSequence({ project, io, config, name: "Scored", log: w.log, score: (audioTracks) => Score.prepareScore({ project, config, io, audioTracks, log: w.log }) });
    project.score.placedIn = out.guid;
    assert.deepEqual(w.logs.filter((l) => /⚠|✖/.test(l)), []);
    assert.deepEqual(spans("A3"), [[0, 15]], "three audio tracks: music, ambience and the effect share A3 as one mixed clip");
    assert.match(premiere.track("A3")[0].name, /^theme_[0-9a-f]+\.wav$/);

    // The editor adds a track of their own music below; the cut is read, a cue changes, and Fill cut swaps the mix.
    premiere.state.active.audio.push([]);
    const report = C.applyCut(project, config, io, await bridge.readSequence());
    assert.deepEqual(report.score, { clips: 1, moved: 0, removed: 0 });
    Score.cuesOf(project).find((c) => c.kind === "sfx").gain = 6;
    assert.equal(C.cutStatus(project, config).scoreUpdates, 4, "four tracks now: the sound gets A4, so the shared clip goes out and three come in");
    let fill = null;
    const placed = await bridge.fillSequence({ story: project, io, config, ops: [], log: w.log, score: async (read) => (fill = await Score.prepareScoreFill({ project, config, io, audioTracks: read.audioTracks, items: read.items, log: w.log })) });
    fill.done();
    assert.equal(placed, 3);
    assert.deepEqual(w.logs.filter((l) => /⚠|✖/.test(l)), []);
    assert.deepEqual([spans("A3"), spans("A4")], [[[0, 15]], [[1, 2], [5, 15]]]);
    assert.equal(C.cutStatus(project, config).scoreUpdates, 0);
  } finally { w.restore(); }
});
