/* cep/host.jsx (the ExtendScript side) and cep/premiere.js (the panel side), run end to end:
 * bridge → evalScript string → host.jsx in an ES3-like engine → fake Premiere object model. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const acorn = require("acorn");
const { mergeConfig } = require("../lib/config.js");
const { REGISTRY } = require("../lib/providers.js");
const B = require("../lib/breakdown.js");
const P = require("../lib/pipeline.js");
const D = require("../lib/design.js");
const C = require("../lib/cut.js");
const U = require("../lib/util.js");
const { memoryIO } = require("./helpers.js");
const { fakeExtendScriptPremiere, extendScriptEngine } = require("./fake-extendscript.js");

const HOST = path.join(__dirname, "../cep/host.jsx");
let n = 0;
REGISTRY.tts.ce = async (req) => ({ bytes: U.pcmToWav(new Uint8Array(Math.round(req.text.length / 10 * 24000) * 2), 24000), ext: "wav" });
REGISTRY.image.ce = async () => ({ bytes: Uint8Array.from([++n]), ext: "png" });
REGISTRY.video.ce = async () => ({ bytes: Uint8Array.from([++n]), ext: "mp4" });

function world(opts = {}) {
  const config = mergeConfig({
    tts: { provider: "ce", providers: { ce: {} } },
    image: { provider: "ce", providers: { ce: {} } },
    video: { provider: "ce", trimEndFrames: 0, providers: { ce: { minSeconds: 2, maxSeconds: 10 } } }, // these tests are about other things: every frame of a clip is used (see growth.check.js for the frames left off)
  });
  const project = P.newProject("Wand");
  project.shots = B.parseScript("INT. TOWER - NIGHT\nMERLIN reads.\nMERLIN: Ten letters!\n> And so it began.\nSHOT: Forest\nTrees sway.\nSHOT: River\nWater flows.");
  D.syncEntities(project);
  const io = memoryIO();
  io.abs = (rel) => "C:\\Stories\\Wand\\" + rel.split("/").join("\\"); // Windows-style paths, as on the real target
  const mediaInfo = (p) => {
    const rel = p.replace("C:\\Stories\\Wand\\", "").split("\\").join("/");
    if (/\.wav$/.test(p)) return { duration: U.wavDuration(io.files.get(rel)) };
    if (/\.mp4$/.test(p)) { const t = project.shots.flatMap((s) => P.takesOf(s, "video")).find((x) => x.file === rel); return { duration: t ? t.duration : 5, width: 1280, height: 704, fps: 24 }; }
    return { width: 1280, height: 704 };
  };
  const premiere = fakeExtendScriptPremiere({ mediaInfo, ...opts });
  const engine = extendScriptEngine(premiere);
  const scripts = [];
  global.window = { __adobe_cep__: {
    evalScript(script, cb) { scripts.push(script); cb(engine.evalScript(script)); },
    getHostEnvironment: () => JSON.stringify({ appName: "PPRO", appVersion: "25.2.3", appId: "PPRO" }),
    getExtensionId: () => "com.wegenit.aistoryboard.panel",
  } };
  for (const f of ["../cep/premiere.js", "../cep/cep.js"]) delete require.cache[path.join(__dirname, f)];
  const bridge = require("../cep/premiere.js");
  const logs = [];
  return { config, project, io, premiere, engine, bridge, scripts, logs, log: (m) => logs.push(m), ctx: { log() {} }, done: () => { delete global.window; } };
}

test("host.jsx is valid ECMAScript 3 (what ExtendScript runs)", () => {
  const src = fs.readFileSync(HOST, "utf8");
  acorn.parse(src, { ecmaVersion: 3 });
  assert.ok(!/[^\x00-\x7f]/.test(src), "ASCII only");
  // The ES3 parser is the real check; these catch library calls it can't see.
  for (const banned of ["JSON.", ".forEach(", ".map(", ".filter(", ".indexOf(", "Object.keys", ".trim(", "Array.isArray", "Date.now", ".bind("]) {
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    assert.ok(!code.includes(banned), `no ${banned} in ExtendScript`);
  }
});

test("host call protocol: JSON replies, errors as data, non-ASCII safe both ways", async () => {
  const w = world();
  try {
    const info = await w.bridge.call("info");
    assert.deepEqual(info, { version: "25.2.3", build: "4", project: "Fake Project.prproj", activeSequence: "", canCreateFromClips: true });
    await assert.rejects(w.bridge.call("nope"), /Unknown host call nope/);
    await assert.rejects(w.bridge.call("goTo", { seconds: 1 }), /Open the sequence in the Timeline first/);

    // Unicode and quotes in names survive the round trip (and the script itself stays ASCII).
    await w.bridge.call("importMedia", { root: ["AI Storyboard", "Zoë’s “Wand” \\ story\u2028x"], groups: [{ bin: "Audio", files: [] }], scale: true });
    assert.ok(w.scripts.every((s) => !/[^\x00-\x7f]/.test(s)), "scripts sent to ExtendScript are ASCII");
    assert.equal(w.premiere.root.children[0].children[0].name, "Zoë’s “Wand” \\ story\u2028x");

    w.premiere.sandbox.app.project.rootItem = null;
    await assert.rejects(w.bridge.call("info"), /Open a Premiere project first/);
    w.engine.evalScript = () => "EvalScript error.";
    await assert.rejects(w.bridge.call("info"), /scripting host did not answer/);
  } finally { w.done(); }
});

test("assembleSequence: sized sequence, placeholders → voice → video, markers, muted video audio", async () => {
  const w = world();
  const { config, project, io, premiere, bridge, ctx } = w;
  try {
    await P.ensureCards({ project, config, io });
    const first = await bridge.assembleSequence({ project, io, config, name: "Wand – Animatic v1", log: w.log });
    const seq = premiere.project.activeSequence;
    assert.equal(seq.name, "Wand – Animatic v1");
    assert.deepEqual(seq.settings, { w: 1280, h: 704, fps: 24 }, "frame rate corrected from the still's default 30");
    assert.deepEqual(premiere.track("V1").map((c) => [c.start, c.end]), [[0, 5], [5, 10], [10, 15]], "the auto-placed clip was cleared, cards placed at planned lengths");
    assert.ok(premiere.track("V1").every((c) => /_card_v1\.png$/.test(c.name)));
    assert.deepEqual(seq.markerList.map((m) => [m.name, m.start.seconds, m.end.seconds, m.type]), [["1. MERLIN reads.", 0, 5, "Comment"], ["2. Forest", 5, 10, "Comment"], ["3. River", 10, 15, "Comment"]]);
    assert.match(seq.markerList[0].comments, /WHO: Merlin\nWHERE: Tower — Night/);
    assert.equal(first.guid, seq.sequenceID);
    assert.deepEqual(premiere.ops.filter((o) => o[0] === "bin").map((o) => o[1]), ["AI Storyboard", "Wand", "Placeholders"]);
    assert.ok(premiere.root.children[0].children[0].children[0].children.every((c) => c.scaled), "stills are scaled to the frame");
    assert.deepEqual(w.logs.filter((l) => /⚠|✖/.test(l)), []);

    const [tower, forest] = project.shots;
    for (const line of tower.lines) await P.generateLineAudio({ project, shot: tower, line, config, io, ctx });
    await P.generateShotImage({ project, shot: forest, config, io, ctx });
    await P.animateShot({ project, shot: forest, config, io, ctx });
    await P.ensureCards({ project, config, io });
    await bridge.assembleSequence({ project, io, config, name: "Wand – Animatic v2", log: w.log });
    assert.equal(premiere.project.sequences.length, 2, "earlier animatics are never touched");
    assert.deepEqual(premiere.project.activeSequence.settings, { w: 1280, h: 704, fps: 24 }, "built from the video clip: already the right format");
    assert.equal(premiere.ops.filter((o) => o[0] === "settings").length, 1, "settings only changed when they differ");
    assert.deepEqual(premiere.track("A2").map((c) => [c.start, c.end]), [[0.25, 1.45], [1.65, 3.25]], "dialogue on A2");
    const v1 = premiere.track("V1");
    assert.match(v1[1].name, /_vid_v1\.mp4$/);
    assert.deepEqual([v1[1].start, v1[1].end], [5, 10.04]);
    assert.deepEqual(premiere.track("A1").map((c) => c.name), [v1[1].name], "the video's own audio lands on A1…");
    assert.ok(premiere.project.activeSequence.muted.has("audio0") && !premiere.project.activeSequence.muted.has("audio1"), "…and A1 is muted");
    assert.deepEqual(premiere.ops.filter((o) => o[0] === "import").map((o) => o[2]), ["Placeholders", "Audio", "Video"], "cards reused, not imported twice");
    assert.deepEqual(w.logs.filter((l) => /⚠|✖/.test(l)), []);
  } finally { w.done(); }
});

test("read the edited cut back, then fill it in place without touching the editor's own clips", async () => {
  const w = world();
  const { config, project, io, premiere, bridge, ctx } = w;
  try {
    const [tower, forest, river] = project.shots;
    for (const line of tower.lines) await P.generateLineAudio({ project, shot: tower, line, config, io, ctx });
    await P.ensureCards({ project, config, io });
    await bridge.assembleSequence({ project, io, config, name: "Wand – Animatic v1", log: w.log });

    // The editor: trims Tower to 4 s, pulls Forest up, deletes River, slides Merlin's line, adds music and a title.
    const v1 = premiere.entries("V1");
    v1[0].start.seconds = 0; v1[0].end.seconds = 4;
    v1[1].start.seconds = 4; v1[1].end.seconds = 7;
    v1.length = 2;
    const a2 = premiere.entries("A2");
    a2[0].start.seconds = 1.0; a2[0].end.seconds = 2.2;
    a2[1].start.seconds = 2.3; a2[1].end.seconds = 4.0;
    premiere.addForeign("A3", "D:\\Music\\theme.wav", 0, 7);
    premiere.addForeign("V2", "D:\\GFX\\title.mov", 0, 2);

    const read = await bridge.readSequence();
    assert.equal(read.items.length, 6);
    const report = C.applyCut(project, config, io, read);
    assert.deepEqual([report.shots, report.missing, report.lines, report.otherClips], [2, ["River"], 2, 0]);
    assert.deepEqual([tower.cut.duration, forest.cut.start, forest.cut.duration], [4, 4, 3]);
    assert.ok(Math.abs(tower.lines[0].cutOffset - 1.0) < 1e-9);
    assert.equal(river.cutMissing, true);

    await P.generateShotImage({ project, shot: tower, config, io, ctx });
    await P.animateShot({ project, shot: tower, config, io, ctx });
    await P.generateShotImage({ project, shot: forest, config, io, ctx });
    tower.lines[0].text = "Ten!";
    await P.generateLineAudio({ project, shot: tower, line: tower.lines[0], config, io, ctx });

    const fill = C.planFill(project, config);
    const placed = await bridge.fillSequence({ story: project, io, config, ops: fill.ops, log: w.log });
    fill.done();
    assert.equal(placed, 3);
    assert.deepEqual(w.logs.filter((l) => /⚠|✖/.test(l)), []);
    assert.equal(premiere.project.sequences.length, 1, "no new sequence");
    assert.deepEqual(premiere.track("V1").map((c) => [c.name.replace(/S\d+_\w{4}_/, ""), c.start, c.end]), [["vid_v1.mp4", 0, 4], ["img_v1.png", 4, 7]], "pictures swapped in place at the cut's lengths");
    const voice = premiere.track("A2");
    assert.deepEqual(voice.map((c) => [c.start, c.end]), [[1, 1.4], [2.3, 4]], "the shorter re-voice replaced the old clip completely");
    assert.match(voice[0].name, /_v2\.wav$/);
    assert.deepEqual(premiere.track("A3"), [{ name: "theme.wav", start: 0, end: 7 }], "music untouched");
    assert.deepEqual(premiere.track("V2"), [{ name: "title.mov", start: 0, end: 2 }], "title untouched");
    assert.deepEqual(C.planFill(project, config).ops, []);

    const cards = premiere.root.children[0].children[0].children.find((b) => b.name === "Placeholders");
    await premiere.project.createNewSequenceFromClips("Something else", [cards.children[0]], premiere.root);
    tower.video = null;
    tower.cut.file = "x";
    await assert.rejects(bridge.fillSequence({ story: project, io, config, ops: C.planFill(project, config).ops, log: w.log }), /locked cut is “Wand – Animatic v1”, but “Something else” is open/);
  } finally { w.done(); }
});

test("selection, Source Monitor preview and playhead", async () => {
  const w = world();
  const { config, project, io, premiere, bridge } = w;
  try {
    assert.deepEqual(await bridge.selectedClips(), [], "no sequence yet");
    await P.ensureCards({ project, config, io });
    await bridge.assembleSequence({ project, io, config, log: w.log });
    premiere.select((name) => /^S002_/.test(name));
    assert.deepEqual(await bridge.selectedClips(), [{ path: io.abs(project.shots[1].card.file), start: 5 }]);
    assert.equal(bridge.onSelectionChanged(() => {}), null, "the panel polls in CEP");
    await bridge.previewFile("C:\\Stories\\Wand\\audio\\x.wav");
    assert.deepEqual(premiere.state.monitor, ["C:\\Stories\\Wand\\audio\\x.wav"]);
    await bridge.goTo(7.5);
    assert.equal(premiere.state.playhead, 7.5);
  } finally { w.done(); }
});

test("problems are reported, not swallowed: failed imports, missing tracks", async () => {
  const w = world({ importFails: (p) => /S002_/.test(p) });
  const { config, project, io, premiere, bridge } = w;
  try {
    await P.ensureCards({ project, config, io });
    config.premiere.dialogueTrack = 7; // more tracks than the sequence has
    for (const line of project.shots[0].lines) await P.generateLineAudio({ project, shot: project.shots[0], line, config, io, ctx: w.ctx });
    const realSleep = U.sleep;
    await bridge.assembleSequence({ project, io, config, log: w.log });
    assert.ok(w.logs.some((l) => /Premiere did not import cards\/S002_/.test(l)), w.logs.join("\n"));
    assert.ok(w.logs.some((l) => /The sequence has no A8 track; used A3 instead/.test(l)));
    assert.ok(w.logs.some((l) => /1 clip\(s\) could not be placed/.test(l)));
    assert.equal(premiere.track("A3").length, 2, "dialogue fell back to the last audio track");
    assert.equal(premiere.track("V1").length, 2, "the other shots were still placed");
    assert.equal(realSleep, U.sleep);
  } finally { w.done(); }
});

test("self-test passes every step on a conforming host and pinpoints a failing one", async () => {
  const w = world();
  const { config, io, premiere, bridge } = w;
  try {
    io.files.set("selftest/card.png", Uint8Array.from([1]));
    io.files.set("selftest/tone.wav", U.pcmToWav(new Uint8Array(48000), 24000));
    const media = { still: "selftest/card.png", audio: "selftest/tone.wav" };
    const steps = await bridge.selfTest({ io, config, media, log: w.log });
    assert.deepEqual(steps.filter((s) => !s.ok), []);
    assert.equal(steps.length, 10);
    assert.match(steps[0].detail, /Premiere 25\.2\.3/);
    assert.match(steps.find((s) => s.step === "Read sequence back").detail, /still 0\.00–2\.00s on V1, audio at 0\.25s on A2/);

    // A host that ignores clip in/out points: the read-back step says so.
    for (const bin of premiere.root.children[0].children[0].children) for (const c of bin.children) { c.out = null; c.setOutPoint = () => {}; }
    const again = await bridge.selfTest({ io, config, media, log: w.log });
    assert.deepEqual(again.filter((s) => !s.ok).map((s) => s.step), ["Read sequence back"]);
    assert.match(again.find((s) => !s.ok).detail, /still is 5\.00s long, expected 2s/);
  } finally { w.done(); }
});

/* ---------------- the score ---------------- */

const Score = require("../lib/score.js");
const A = require("../lib/audio.js");

/** Music over the whole film, ambience over shots 2 and 3, one effect in shot 1; every cue has a take. */
function addScore({ project, config, io }) {
  Score.applySpotting(project, config, {
    music: [{ from: 1, to: 3, title: "Theme", prompt: "solo piano" }],
    ambience: [{ from: 2, to: 3, title: "Forest", prompt: "Birdsong." }],
    effects: [{ shot: 1, at: 1, seconds: 1, title: "Page", prompt: "A page turns." }],
  });
  const ch = new Float32Array(8000).fill(0.25);
  for (const [i, cue] of Score.cuesOf(project).entries()) {
    const file = `score/take${i}.wav`;
    io.files.set(file, A.encodeWav([ch, ch], 8000, 16));
    cue.audio = { file, duration: 1, key: Score.cueKey(cue, config), version: 1 };
    cue.audioTakes = [cue.audio];
  }
}
const spans = (list) => list.map((c) => [c.start, c.end]);

test("the score on a new sequence: tracks are added for it where Premiere allows, and shared where it does not", async () => {
  for (const qe of [true, false]) {
    const w = world({ qe });
    const { config, project, io, premiere, bridge } = w;
    try {
      await P.ensureCards({ project, config, io });
      await bridge.assembleSequence({ project, io, config, name: "No score yet", log: w.log, score: (audioTracks) => Score.prepareScore({ project, config, io, audioTracks, log: w.log }) });
      assert.equal(premiere.project.activeSequence.audioTracks.numTracks, 3, "a film without a score gets no extra tracks");

      addScore(w);
      await bridge.assembleSequence({ project, io, config, name: "Scored", log: w.log, score: (audioTracks) => Score.prepareScore({ project, config, io, audioTracks, log: w.log }) });
      const seq = premiere.project.activeSequence;
      assert.deepEqual(w.logs.filter((l) => /⚠|✖/.test(l)), []);
      assert.deepEqual(spans(premiere.track("V1")), [[0, 5], [5, 10], [10, 15]]);
      if (qe) {
        assert.equal(seq.audioTracks.numTracks, 4, "a fourth audio track was added");
        assert.deepEqual(spans(premiere.track("A3")), [[0, 15]], "music on A3");
        assert.deepEqual(spans(premiere.track("A4")), [[1, 2], [5, 15]], "the effect and the ambience on A4");
      } else {
        assert.equal(seq.audioTracks.numTracks, 3);
        assert.deepEqual(spans(premiere.track("A3")), [[0, 15]], "one track for everything: the cues are mixed into one clip");
      }
      assert.ok(premiere.track("A3").every((c) => /^theme_[0-9a-f]+\.wav$/.test(c.name)));
      assert.ok(w.logs.some((l) => new RegExp(`${qe ? 3 : 1} score clip\\(s\\)`).test(l)), w.logs.join("\n"));
      const bin = premiere.root.children[0].children[0].children.find((b) => b.name === "Score");
      assert.ok(bin && bin.children.every((c) => !c.scaled), "its files are in their own bin");
    } finally { w.done(); }
  }
});

test("the score in a locked cut: moved with its cue, and never laid over the editor's own audio", async () => {
  const w = world({ qe: true });
  const { config, project, io, premiere, bridge } = w;
  const fillScore = async () => {
    let fill = null;
    const placed = await bridge.fillSequence({ story: project, io, config, ops: [], log: w.log, score: async (read) => (fill = await Score.prepareScoreFill({ project, config, io, audioTracks: read.audioTracks, items: read.items, log: w.log })) });
    fill.done();
    return placed;
  };
  try {
    await P.ensureCards({ project, config, io });
    addScore(w);
    const out = await bridge.assembleSequence({ project, io, config, name: "Scored", log: w.log, score: (audioTracks) => Score.prepareScore({ project, config, io, audioTracks, log: w.log }) });
    project.score.placedIn = out.guid;
    const report = C.applyCut(project, config, io, await bridge.readSequence());
    assert.deepEqual(report.score, { clips: 3, moved: 0, removed: 0 });
    assert.equal(C.cutStatus(project, config).scoreUpdates, 0);

    // The effect is set a second later: its old clip goes, the new one is placed; nothing else is touched.
    Score.cuesOf(project).find((c) => c.kind === "sfx").at = 2;
    assert.equal(C.cutStatus(project, config).scoreUpdates, 2);
    assert.equal(await fillScore(), 1);
    assert.deepEqual(spans(premiere.track("A4")), [[2, 3], [5, 15]]);
    assert.deepEqual(spans(premiere.track("A3")), [[0, 15]]);
    assert.equal(C.cutStatus(project, config).scoreUpdates, 0);
    assert.deepEqual(w.logs.filter((l) => /⚠|✖/.test(l)), []);
  } finally { w.done(); }

  // A cut the editor already put music into, on the track the score would use.
  const v = world();
  try {
    const { config, project, io, premiere, bridge } = v;
    await P.ensureCards({ project, config, io });
    await bridge.assembleSequence({ project, io, config, name: "Edit", log: v.log });
    premiere.addForeign("A3", "D:\\Music\\theme.wav", 0, 7);
    C.applyCut(project, config, io, await bridge.readSequence());
    addScore(v);
    const fill = async () => {
      let f = null;
      const placed = await bridge.fillSequence({ story: project, io, config, ops: [], log: v.log, score: async (read) => (f = await Score.prepareScoreFill({ project, config, io, audioTracks: read.audioTracks, items: read.items, log: v.log })) });
      f.done();
      return placed;
    };
    assert.equal(await fill(), 0);
    assert.deepEqual(premiere.track("A3"), [{ name: "theme.wav", start: 0, end: 7 }], "the editor's music is not written over");
    assert.ok(v.logs.some((l) => /3 score clip\(s\) were not placed: your own clips lie where they would go/.test(l)), v.logs.join("\n"));
    // With a track added in Premiere, the score goes there.
    premiere.project.activeSequence.addAudioTrack();
    assert.equal(await fill(), 1);
    assert.deepEqual(premiere.track("A3"), [{ name: "theme.wav", start: 0, end: 7 }]);
    assert.deepEqual(spans(premiere.track("A4")), [[0, 15]], "music and sound share the new track");
  } finally { v.done(); }
});

test("render: the open sequence is exported with a preset file; a refusal by Premiere is passed on", async () => {
  const exported = [];
  const w = world({ appPath: "C:\\Program Files\\Adobe\\Adobe Premiere Pro 2025\\", onExport: (out, preset, seq) => exported.push([out, preset, seq.name]) });
  const { config, project, io, premiere, bridge } = w;
  try {
    // Nothing is open in the Timeline yet.
    await assert.rejects(bridge.exportSequence({ output: "C:\\out.mp4", preset: "C:\\p.epr" }), /Open the sequence in the Timeline first/);
    assert.deepEqual(await bridge.call("places"), { app: "C:\\Program Files\\Adobe\\Adobe Premiere Pro 2025\\", documents: "" });

    await P.ensureCards({ project, config, io });
    await bridge.assembleSequence({ project, io, config, name: "Wand – Animatic v1", log: w.log });
    const out = "C:\\Stories\\Wand\\publish\\Wand v1.mp4", preset = "C:\\Program Files\\Adobe\\Adobe Premiere Pro 2025\\MediaIO\\systempresets\\4E49434B_48323634\\YouTube 2160p 4K Ultra HD.epr";
    const res = await bridge.exportSequence({ output: out, preset });
    assert.deepEqual(exported, [[out, preset, "Wand – Animatic v1"]]);
    assert.deepEqual(premiere.ops.filter((o) => o[0] === "export"), [["export", "Wand – Animatic v1", out, preset, 0]], "the whole sequence, not the work area");
    assert.deepEqual({ name: res.name, width: res.width, height: res.height, seconds: res.seconds }, { name: "Wand – Animatic v1", width: 1280, height: 704, seconds: 15 });
  } finally { w.done(); }

  // Premiere says why it could not (a preset of another version, a full disk...).
  const bad = world({ exportFails: "Unknown preset" });
  try {
    await P.ensureCards({ project: bad.project, config: bad.config, io: bad.io });
    await bad.bridge.assembleSequence({ project: bad.project, io: bad.io, config: bad.config, name: "Edit", log: bad.log });
    await assert.rejects(bad.bridge.exportSequence({ output: "C:\\o.mp4", preset: "C:\\p.epr" }), /Premiere could not export the sequence: Unknown preset/);
  } finally { bad.done(); }
});
