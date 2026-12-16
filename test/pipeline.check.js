const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const { mergeConfig } = require("../lib/config.js");
const { REGISTRY } = require("../lib/providers.js");
const B = require("../lib/breakdown.js");
const P = require("../lib/pipeline.js");
const D = require("../lib/design.js");
const U = require("../lib/util.js");
const { memoryIO } = require("./helpers.js");

const seen = { tts: [], image: [], video: [] };
REGISTRY.tts.fake = async (req) => { seen.tts.push(req); return { bytes: U.pcmToWav(new Uint8Array(Math.round(48000 * req.text.length / 10)), 24000), ext: "wav" }; }; // 0.1 s per char
REGISTRY.image.fake = async (req) => { seen.image.push(req); return { bytes: Uint8Array.from([1, 2, 3]), ext: "png" }; };
REGISTRY.video.fake = async (req) => { seen.video.push(req); return { bytes: Uint8Array.from([9]), ext: "mp4" }; };

function setup(over = {}) {
  const config = mergeConfig(U.deepMerge({
    tts: { provider: "fake", providers: { fake: { defaultVoice: "Default", maxChars: 200 } } },
    image: { provider: "fake", locationRefs: "always", providers: { fake: { useCharacterRefs: true, usePreviousShot: false, maxRefImages: 14, maxRefMB: 7 } } },
    video: { provider: "fake", trimEndFrames: 0, providers: { fake: { minSeconds: 2, maxSeconds: 10, sizeMultiple: 32 } } }, // these tests are about other things: every frame of a clip is used (see growth.check.js for the frames left off)
  }, over));
  const project = P.newProject("Test");
  project.shots = B.parseScript(`INT. TOWER - NIGHT
MERLIN reads by candlelight.
MERLIN: Ten letters long!
OWL: Hoo.
SHOT: Forest
[where: Forest]
Trees sway.`);
  D.syncEntities(project);
  return { config, project, io: memoryIO(), ctx: { log() {} } };
}

test("voices: resolution per provider, versioned files, stale detection, TTS char limit", async () => {
  const { config, project, io, ctx } = setup();
  assert.deepEqual(project.cast.map((c) => c.name), ["Merlin", "Owl"]);
  assert.deepEqual(project.locations.map((c) => c.name), ["Tower", "Forest"]);
  project.cast[0].voices.fake = "Charon";
  const [merlin, owl] = project.shots[0].lines;
  assert.equal(P.resolveVoice(project, merlin, config), "Charon");
  assert.equal(P.resolveVoice(project, owl, config), "Default");

  await P.generateLineAudio({ project, shot: project.shots[0], line: merlin, config, io, ctx });
  assert.match(merlin.audio.file, /^audio\/S001_\w{4}_L01_merlin_\w{4}_v1\.wav$/);
  assert.ok(Math.abs(merlin.audio.duration - 1.7) < 1e-9); // 17 chars × 0.1 s
  assert.equal(P.lineStatus(project, merlin, config), "ok");
  merlin.text = "Changed text";
  assert.equal(P.lineStatus(project, merlin, config), "stale");

  owl.text = "x".repeat(201);
  await assert.rejects(P.generateLineAudio({ project, shot: project.shots[0], line: owl, config, io, ctx }), /accepts 200/);
  assert.ok(P.shotIssues(project, project.shots[0], config).some((i) => /longer than 200 characters/.test(i.msg)));
});

test("sheets: generated from traits + uploaded refs, approved sheet becomes the shot reference", async () => {
  const { config, project, io, ctx } = setup();
  const merlin = project.cast[0];
  merlin.description = "old wizard";
  merlin.traits = { hair: "long white beard", outfit: "blue robe with stars" };
  merlin.refs = ["refs/merlin_photo.png"];
  io.files.set("refs/merlin_photo.png", Uint8Array.from([5]));

  assert.match(D.sheetPrompt(merlin, "character", config), /^Photorealistic live-action film photography: .* Portrait of Merlin alone, standing and facing the camera, framed from head to knees\. old wizard\. Hair: long white beard\. Outfit: blue robe with stars\. Relaxed neutral pose/);
  const f1 = await D.generateSheet({ project, entity: merlin, kind: "character", config, io, ctx });
  assert.match(f1, /^sheets\/char_merlin_\w{4}_v1\.png$/);
  assert.equal(seen.image.at(-1).refs.length, 1);
  assert.deepEqual([seen.image.at(-1).aspectRatio, seen.image.at(-1).fitAspect], ["3:4", true], "a character is an upright portrait");
  assert.match(seen.image.at(-1).prompt, /no text\. reference image 1 shows Merlin: match this design\.$/);
  assert.equal(merlin.sheets[0].single, true, "recorded as one view, not a sheet of several");
  assert.equal(merlin.approvedSheet, f1, "first sheet auto-approved");
  const f2 = await D.generateSheet({ project, entity: merlin, kind: "character", config, io, ctx });
  assert.match(f2, /^sheets\/char_merlin_\w{4}_v2\.png$/);
  assert.equal(merlin.approvedSheet, f1, "later versions need explicit approval");

  const tower = project.locations[0];
  await D.generateSheet({ project, entity: tower, kind: "location", config, io, ctx });
  assert.match(seen.image.at(-1).prompt, /A single wide establishing view of Tower.*No people/);
  assert.equal(seen.image.at(-1).aspectRatio, "16:9");

  const shot = project.shots[0];
  const plan = D.planRefs(project, shot, config);
  assert.deepEqual(plan.refs.map((r) => [r.name, r.file]), [["Merlin", f1], ["Tower", tower.approvedSheet]]);
  assert.deepEqual(plan.missing, ["Owl"]);
  assert.ok(P.shotIssues(project, shot, config).some((i) => /No reference picture yet for Owl/.test(i.msg)));

  const before = P.imageKey(project, shot, config);
  await P.generateShotImage({ project, shot, config, io, ctx });
  const req = seen.image.at(-1);
  assert.equal(req.refs.length, 2);
  assert.equal(req.refs[0].label, "Merlin. Keep the same face, hair, build and outfit.");
  // One flowing caption with the references folded in: no headings, no list, no rules about what not to do.
  assert.match(req.prompt, /Merlin is the character shown in reference image 1: the same face, hair, build and outfit \(old wizard\)\. Only that character's look comes from the reference picture: pose, expression, position and size in the frame are as described here\. Everyone is at true-to-life size next to each other and the furniture and the room\. The scene takes place in Tower, Night, the place shown in reference image 2: the same setting/);
  assert.match(req.prompt, /The picture is one single continuous frame\.$/);
  assert.doesNotMatch(req.prompt, /\n|Characters in frame|Location:|Never|Not a collage/);
  assert.equal(req.negative, "", "nothing is added to the negative prompt");
  assert.equal(shot.image.key, before);
  merlin.approvedSheet = f2;
  assert.notEqual(P.imageKey(project, shot, config), before, "approving another sheet marks the image outdated");
});

test("reference limits: capped at maxRefImages, oversize files skipped", async () => {
  const { config, project, io, ctx } = setup({ image: { providers: { fake: { maxRefImages: 1, maxRefMB: 0.000001 } } } });
  for (const e of [...project.cast, ...project.locations]) { e.refs = [`refs/${e.name}.png`]; io.files.set(`refs/${e.name}.png`, Uint8Array.from([1, 2, 3])); }
  const plan = D.planRefs(project, project.shots[0], config);
  assert.equal(plan.refs.length, 1);
  assert.deepEqual(plan.dropped.map((d) => d.name), ["Owl", "Tower"]);
  assert.match(plan.dropped[0].reason, /takes 1 reference/);
  const logs = [];
  await P.generateShotImage({ project, shot: project.shots[0], config, io, ctx: { log: (m) => logs.push(m) } });
  assert.equal(seen.image.at(-1).refs.length, 0, "a ~1-byte limit skips the 3-byte file");
  assert.ok(logs.some((m) => /over the .* MB limit/.test(m)));
});

test("timing: video clamped to model max, issues flag it, splitShot divides lines into fitting shots", () => {
  const { config, project } = setup();
  const shot = project.shots[0];
  const words = (n) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ") + ".";
  shot.lines = [B.newLine("Merlin", words(20)), B.newLine("Owl", words(20)), B.newLine("Merlin", words(20))]; // ~7.7 s each
  shot.lines[1].audio = { file: "audio/x.wav", duration: 7.7, key: "k", version: 1 };
  shot.image = { file: "images/S001_img_v1.png", version: 1 };
  const len = P.shotLength(shot, config);
  assert.ok(len > 20);
  assert.equal(P.targetDuration(shot, config), 10);
  const issue = P.shotIssues(project, shot, config).find((i) => i.fix === "split");
  assert.match(issue.msg, /at most 10s per clip\. Split into 3 shots/);

  const parts = P.splitShot(project, shot, config);
  assert.equal(parts.length, 3);
  assert.equal(project.shots.length, 4);
  assert.deepEqual(parts.map((p) => p.title), ["MERLIN reads by candlelight. (1/3)", "MERLIN reads by candlelight. (2/3)", "MERLIN reads by candlelight. (3/3)"]);
  for (const p of parts) {
    assert.ok(P.shotLength(p, config) <= 10, `part fits: ${P.shotLength(p, config)}`);
    assert.deepEqual([p.location, p.time], ["Tower", "Night"]);
  }
  assert.equal(parts[1].lines[0].audio.file, "audio/x.wav", "whole lines keep their audio");
  assert.ok(parts[0].image && !parts[1].image, "first part keeps the still");
  assert.match(parts[1].framing, /coverage 2/i);
  assert.equal(P.shotIssues(project, parts[0], config).filter((i) => i.fix).length, 0);
});

test("splitShot breaks a single over-long speech at sentence boundaries", () => {
  const { config, project } = setup();
  const shot = project.shots[1];
  const sentence = (i) => `This is sentence number ${i} of a very long monologue indeed.`; // 11 words ≈ 4.2 s
  shot.lines = [B.newLine("Merlin", [1, 2, 3, 4, 5].map(sentence).join(" "))];
  const parts = P.splitShot(project, shot, config);
  assert.ok(parts.length >= 3);
  const texts = parts.flatMap((p) => p.lines.map((l) => l.text));
  assert.equal(texts.join(" "), [1, 2, 3, 4, 5].map(sentence).join(" "), "no words lost or reordered");
  for (const t of texts) assert.match(t, /\.$/, "breaks at sentence ends");
  for (const p of parts) assert.ok(P.shotLength(p, config) <= 10);
});

test("splitText falls back to clause and word breaks", () => {
  const chunks = P.splitText("alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu", 2);
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(" "), "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu");
  for (const c of chunks) assert.ok(P.estimateSpeech(c) <= 2);
});

test("cards: rendered per shot, valid PNG, re-rendered only when content changes", async () => {
  const { config, project, io } = setup();
  assert.equal(await P.ensureCards({ project, config, io }), 2);
  const card = project.shots[0].card;
  assert.match(card.file, /^cards\/S001_\w{4}_card_v1\.png$/);
  const png = io.files.get(card.file);
  assert.deepEqual([...png.subarray(1, 4)].map((c) => String.fromCharCode(c)).join(""), "PNG");
  const dv = new DataView(png.buffer, png.byteOffset);
  assert.deepEqual([dv.getUint32(16), dv.getUint32(20)], [1280, 704]);
  // IDAT inflates to the right number of bytes
  let o = 8; const idat = [];
  while (o < png.length) { const len = dv.getUint32(o); if (String.fromCharCode(...png.subarray(o + 4, o + 8)) === "IDAT") idat.push(Buffer.from(png.subarray(o + 8, o + 8 + len))); o += 12 + len; }
  assert.equal(zlib.inflateSync(Buffer.concat(idat)).length, (1280 * 3 + 1) * 704);
  assert.ok(png.length < 200000, `card is compact (${png.length} bytes)`);

  assert.equal(await P.ensureCards({ project, config, io }), 0, "unchanged → no re-render");
  project.shots[0].description = "Merlin sneezes.";
  assert.equal(await P.ensureCards({ project, config, io }), 1);
  assert.match(project.shots[0].card.file, /^cards\/S001_\w{4}_card_v2\.png$/);
  const spec = P.cardSpec(project, project.shots[0], config);
  assert.deepEqual([spec.index, spec.total, spec.location, spec.time], [1, 2, "Tower", "Night"]);
  assert.deepEqual(spec.characters, ["Merlin", "Owl"]);
});

test("timeline: card → still → video with hold; dialogue drives shot length", async () => {
  const { config, project, io, ctx } = setup();
  await P.ensureCards({ project, config, io });
  const [s1, s2] = project.shots;
  s1.duration = 2;
  let plan = P.planTimeline(project, config);
  assert.deepEqual(plan.clips.map((c) => c.kind), ["card", "card"], "planning stage: placeholders only");

  for (const line of s1.lines) await P.generateLineAudio({ project, shot: s1, line, config, io, ctx });
  const span = P.audioSpan(s1, config);
  plan = P.planTimeline(project, config);
  const audio = plan.clips.filter((c) => c.kind === "audio");
  assert.deepEqual(audio.map((c) => +c.start.toFixed(2)), [0.25, +(0.25 + 1.7 + 0.2).toFixed(2)]);
  assert.ok(Math.abs(plan.clips.find((c) => c.kind === "card").duration - P.onFrames(span, config)) < 1e-9, "card stretches to the dialogue (in whole frames)");

  await P.generateShotImage({ project, shot: s1, config, io, ctx });
  await P.animateShot({ project, shot: s1, config, io, ctx });
  s1.video.duration = 2; // pretend the clip came back shorter
  plan = P.planTimeline(project, config);
  const pics = plan.clips.filter((c) => c.shotId === s1.id && c.kind !== "audio");
  assert.deepEqual(pics.map((c) => [c.kind, +c.start.toFixed(2), +c.duration.toFixed(2)]), [["video", 0, 2], ["still", 2, +(P.onFrames(span, config) - 2).toFixed(2)]]);
  assert.ok(pics[1].hold);
  assert.equal(plan.markers[0].comment, "WHO: Merlin, Owl\nWHERE: Tower — Night\nACTION: MERLIN reads by candlelight.");
  assert.ok(Math.abs(plan.markers[1].start - P.onFrames(span, config)) < 1e-9);
});

test("config issues: frame size must match the video model's multiple", () => {
  const { config } = setup();
  assert.deepEqual(P.configIssues(config), []);
  config.video.height = 720;
  assert.match(P.configIssues(config)[0], /multiple of 32/);
});

test("migrateProject upgrades v1 projects", () => {
  const p = D.migrateProject({ cast: [{ name: "Merlin", ref: "refs/m.png", voices: {} }], shots: [{ id: "s", lines: [] }] });
  assert.deepEqual(p.cast[0].refs, ["refs/m.png"]);
  assert.deepEqual(p.locations, []);
  assert.deepEqual(p.shots[0].characters, []);
  assert.equal(p.version, 3);
  const old = D.migrateProject({ shots: [{ id: "s", image: { file: "images/a.png", version: 2 }, lines: [{ id: "l", audio: { file: "audio/a.wav", version: 1 } }] }] });
  assert.deepEqual(old.shots[0].imageTakes, [{ file: "images/a.png", version: 2 }], "existing media become the first take");
  assert.equal(old.shots[0].lines[0].audioTakes.length, 1);
  assert.deepEqual([old.shots[0].videoTakes, old.pendingJobs, old.cut], [[], [], null]);
});

test("scenesOf: a scene is a run of shots in one place at one time", () => {
  const shot = (id, location, time) => ({ id, location, time });
  const scenes = (shots) => P.scenesOf({ shots }).map((sc) => [sc.n, sc.id, sc.title, sc.shots.map((s) => s.id).join("")]);
  assert.deepEqual(scenes([]), []);
  assert.deepEqual(scenes([shot("a"), shot("b")]), [[1, "a", "", "ab"]], "a script without sluglines is one scene");
  assert.deepEqual(scenes([
    shot("a", "Tower", "Night"), shot("b", "tower ", ""), shot("c", "", "night"), // the same place: no place named, or no time, stays in the scene
    shot("d", "Tower", "Day"), // the same place at another time
    shot("e", "Forest", ""), shot("f", "", "Dawn"), // the scene takes its time from the first shot that names one
    shot("g", "", "Dusk"),
    shot("h", "Tower", "Night"), // back in the tower: a new scene, not the first one again
  ]), [[1, "a", "Tower · Night", "abc"], [2, "d", "Tower · Day", "d"], [3, "e", "Forest · Dawn", "ef"], [4, "g", "Dusk", "g"], [5, "h", "Tower · Night", "h"]]);
});

test("splitShot keeps requested screen time: extra length becomes silent coverage shots", () => {
  const { config, project } = setup();
  const shot = project.shots[0]; // ~2.2 + 0.85 s of dialogue
  shot.duration = 25;
  const parts = P.splitShot(project, shot, config);
  const total = parts.reduce((t, p) => t + P.shotLength(p, config), 0);
  assert.ok(Math.abs(total - 25) < 0.6, `total ${total}`);
  assert.equal(parts[0].lines.length, 2);
  assert.ok(parts.slice(1).every((p) => p.lines.length === 0 && P.shotLength(p, config) <= 10));
  const silent = P.splitShot(project, project.shots.find((s) => s.title === "Forest"), config);
  assert.equal(silent.length, 1, "a 5 s silent shot is left alone");
});
