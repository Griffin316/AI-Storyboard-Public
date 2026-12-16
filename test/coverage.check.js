/* Coverage: a scene cut into camera setups (wide master, shot and reverse shot, reactions, inserts)
 * with every line kept, and the two sides of a place, so that a reverse shot is drawn against the
 * side of the room it looks at. */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { mergeConfig } = require("../lib/config.js");
const { REGISTRY } = require("../lib/providers.js");
const B = require("../lib/breakdown.js");
const P = require("../lib/pipeline.js");
const D = require("../lib/design.js");
const U = require("../lib/util.js");
const Staging = require("../lib/staging.js");
const Coverage = require("../lib/coverage.js");
const { memoryIO } = require("./helpers.js");
const { boot, JSDOM } = require("./panel-boot.js");

const seen = [];
REGISTRY.image.angles = async (req) => { seen.push(req); return { bytes: Uint8Array.from([seen.length]), ext: "png" }; };
REGISTRY.tts.fake = async () => ({ bytes: U.pcmToWav(new Uint8Array(4800), 24000), ext: "wav" });
REGISTRY.video.fake = async () => ({ bytes: Uint8Array.from([2]), ext: "mp4" });
REGISTRY.score.fake = async () => { throw new Error("no score in this test"); };

const SCRIPT = `INT. KITCHEN - NIGHT
LINDA, fifties, in a cardigan, waits at the table. DOUG comes in with an envelope.
DOUG: I got the letter.
LINDA: And?
DOUG: We got in. Both of us.

EXT. GARDEN - NIGHT
The lights of the house go out one by one.`;

function setup(over = {}) {
  const config = mergeConfig(U.deepMerge({
    llm: { provider: "cover", providers: { cover: {} } },
    image: { provider: "angles", providers: { angles: { useCharacterRefs: true, usePreviousShot: false, maxRefImages: 14, maxRefMB: 7 } } },
    video: { provider: "fake", providers: { fake: { minSeconds: 2, maxSeconds: 10 } } },
  }, over));
  const project = P.newProject("Letters");
  project.shots = B.parseScript(SCRIPT);
  D.syncEntities(project);
  return { config, project, io: memoryIO(), ctx: { log() {} } };
}

const COVER = { shots: [
  { title: "Kitchen master", framing: "Wide master from the doorway", view: "front", who: ["Linda", "Doug"], action: "Doug comes in; Linda waits at the table.", motion: "Doug walks to the table.", lines: [], seconds: 3 },
  { title: "Doug", framing: "Medium over-the-shoulder on Doug, from behind Linda", view: "reverse", who: ["doug"], action: "Doug holds up the envelope.", motion: "He lifts the envelope.", lines: [1], seconds: 2.5 },
  { title: "Linda", framing: "Close-up on Linda", view: "front", who: ["Linda"], action: "Linda looks up.", lines: [2], seconds: 30 },
  { title: "The letter", framing: "Insert: the letter in Doug's hands", view: "reverse", who: [], action: "The letter unfolds.", lines: [3], seconds: 3 },
] };

test("coverage: a scene becomes camera setups, every line kept with its voice, in order; a bad answer changes nothing", async () => {
  const { config, project } = setup();
  const scene = P.scenesOf(project)[0];
  const [l1, l2, l3] = scene.shots.flatMap((s) => s.lines);
  l1.audio = { file: "audio/doug.wav", duration: 1.2 };
  const asked = [];
  REGISTRY.llm.cover = async (req) => { asked.push(req); return "```json\n" + JSON.stringify(COVER) + "\n```"; };

  const prompt = Coverage.buildCoveragePrompt(project, config, scene);
  assert.match(prompt, /Scene: Kitchen, Night\./);
  assert.match(prompt, /front = the camera faces the far wall, from the entrance; reverse = the camera faces the entrance, from the far end of the place; left = [^;]+; right = /);
  assert.match(prompt, /3 spoken line\(s\), numbered 1 to 3\./);
  assert.match(prompt, /\[1\] Doug: I got the letter\.  \(~\d\.\ds\)\n  \[2\] Linda: And\?/);

  const r = await Coverage.coverScene({ project, config, scene, ctx: {} });
  assert.deepEqual(r, { removed: 1, added: 4 });
  assert.match(asked[0].system, /shot and reverse shot/);
  assert.equal(asked[0].json, true);
  const shots = project.shots.slice(0, 4);
  assert.deepEqual(shots.map((s) => [s.framing.split(" ")[0], s.view, s.characters.join("+"), s.lines.length]), [["Wide", "front", "Linda+Doug", 0], ["Medium", "reverse", "Doug", 1], ["Close-up", "front", "Linda", 1], ["Insert:", "reverse", "", 1]]);
  assert.equal(shots[1].lines[0], l1, "the line itself is moved: its recorded voice stays with it");
  assert.equal(shots[1].lines[0].audio.file, "audio/doug.wav");
  assert.deepEqual([shots[2].lines[0], shots[3].lines[0]], [l2, l3]);
  assert.equal(shots[3].nobody, true, "an insert shows nobody");
  assert.deepEqual(shots.map((s) => s.duration), [3, 2.5, 10, 3], "clamped to the video model's length");
  assert.ok(shots.every((s) => s.location === "Kitchen" && s.time === "Night"));
  assert.equal(project.shots[4].location, "Garden", "the next scene is untouched");
  assert.equal(P.scenesOf(project).length, 2, "still one scene: the new shots share the place and the time");
  assert.equal(Coverage.isCovered(P.scenesOf(project)[0]), true);
  assert.equal(Coverage.isCovered(P.scenesOf(project)[1]), false);

  // A line left out, or two swapped: refused, and the story is as it was.
  const before = project.shots.slice();
  const again = P.scenesOf(project)[0];
  REGISTRY.llm.cover = async () => JSON.stringify({ shots: [{ title: "a", lines: [1, 3] }] });
  await assert.rejects(Coverage.coverScene({ project, config, scene: again, ctx: {} }), /does not keep the dialogue as written \(line 2 left out\)\. Nothing was changed/);
  REGISTRY.llm.cover = async () => JSON.stringify({ shots: [{ title: "a", lines: [2] }, { title: "b", lines: [1, 3] }] });
  await assert.rejects(Coverage.coverScene({ project, config, scene: again, ctx: {} }), /lines out of order/);
  REGISTRY.llm.cover = async () => JSON.stringify({ shots: [{ title: "a", lines: [1, 2, 2, 3] }] });
  await assert.rejects(Coverage.coverScene({ project, config, scene: again, ctx: {} }), /line 2 used twice/);
  assert.deepEqual(project.shots, before);
  project.cut = { sequence: "x" };
  await assert.rejects(Coverage.coverScene({ project, config, scene: again, ctx: {} }), /locked to a cut/);
});

test("angles: the other side of a place is drawn from its first picture; reverse shots are drawn against it, medium shots against the side behind them", async () => {
  const { config, project, io, ctx } = setup();
  const kitchen = project.locations.find((l) => l.name === "Kitchen");
  await assert.rejects(D.generateSheet({ project, entity: kitchen, kind: "location", config, io, ctx, view: "reverse" }), /has no picture yet/);
  const front = await D.generateSheet({ project, entity: kitchen, kind: "location", config, io, ctx });
  const back = await D.generateSheet({ project, entity: kitchen, kind: "location", config, io, ctx, view: "reverse" });
  assert.match(back, /^sheets\/loc_kitchen_\w{4}_reverse_v2\.png$/);
  assert.equal(seen.at(-1).refs[0].file, front, "the first picture goes with the request");
  assert.match(seen.at(-1).prompt, /Kitchen seen from another side: a single wide view taken from the far end of the place, looking back toward the entrance[^]*reference image 1 shows Kitchen where the camera faces the far wall, from the entrance: this picture is the same place/);
  assert.equal(kitchen.approvedSheet, front, "the picture of the other side does not replace the first");
  const look = D.currentLook(project, config).tag;
  assert.equal(D.entityRef(kitchen, look), front);
  assert.equal(D.entityRef(kitchen, look, "reverse"), back);
  assert.equal(D.hasSheet(kitchen, look, "reverse"), true);
  // A second version of the other side, picked: still only for that side.
  const back2 = await D.generateSheet({ project, entity: kitchen, kind: "location", config, io, ctx, view: "reverse" });
  assert.equal(D.entityRef(kitchen, look, "reverse"), back2, "the newest, until one is picked");
  D.approveSheet(kitchen, back);
  assert.equal(D.entityRef(kitchen, look, "reverse"), back);
  assert.equal(kitchen.approvedSheet, front);

  const shot = project.shots[0];
  const sent = () => D.planRefs(project, shot, config).refs.filter((r) => r.kind === "location");
  shot.framing = "Wide master";
  assert.deepEqual(sent().map((r) => r.file), [front]);
  shot.view = "reverse";
  assert.deepEqual(sent().map((r) => r.file), [back]);
  const key = P.imageKey(project, shot, config);
  shot.view = "front";
  assert.notEqual(P.imageKey(project, shot, config), key, "turning the camera round makes the picture out of date");

  // A medium shot: the side behind the characters, said to be much closer.
  shot.view = "reverse"; shot.framing = "Medium over-the-shoulder on Doug";
  const [bg] = sent();
  assert.equal(bg.file, back);
  assert.equal(bg.background, true);
  const { refs } = D.planRefs(project, shot, config);
  assert.match(D.buildShotPrompt(project, shot, config, refs), /Behind the characters is the place shown in reference image \d, seen from this same side: the camera is much closer than in that picture/);
  // A close-up: in words. An older shot that never said which way it looks: as before, in words.
  shot.framing = "Close-up on Doug";
  assert.deepEqual(sent(), []);
  delete shot.view; shot.framing = "Medium shot";
  assert.deepEqual(sent(), []);

  // No picture of the other side yet: in words, with the reason.
  kitchen.sheets = kitchen.sheets.filter((s) => D.viewOf(s) === "front");
  shot.view = "reverse"; shot.framing = "Wide";
  const plan = D.planRefs(project, shot, config);
  assert.deepEqual(plan.refs.filter((r) => r.kind === "location"), []);
  assert.match(plan.unsent.find((u) => u.name === "Kitchen").reason, /another side of the place \(from the far end\), which has no picture yet/);
  assert.match(D.buildShotPrompt(project, shot, config, plan.refs), /In this shot the camera faces the entrance, from the far end of the place\./);

  // Turned off: one view of each place, as before.
  const off = mergeConfig({ ...config, image: { ...config.image, locationAngles: false } });
  assert.deepEqual(D.planRefs(project, shot, off).refs.filter((r) => r.kind === "location").map((r) => r.file), [front]);
});

test("scripts say which way the camera looks: tags, JSON scripts, the breakdown, the staging", () => {
  const shots = B.parseScript(`INT. KITCHEN - NIGHT
LINDA waits.
SHOT: Doug
[framing: over-the-shoulder] [view: reverse] [who: Doug]
LINDA: And?`);
  assert.equal(shots[0].view, undefined);
  assert.deepEqual([shots[1].view, shots[1].framing, shots[1].characters], ["reverse", "over-the-shoulder", ["Doug"]], "a line heard over someone else's shot");
  assert.equal(B.parseScript("SHOT: a\n[side: front]\nx")[0].view, "front");

  const project = P.newProject("x");
  project.shots = shots;
  const json = B.toJsonScript(project, mergeConfig({}));
  assert.equal(json.shots[1].view, "reverse");
  assert.equal(json.shots[0].view, undefined);
  const back = B.normalizeBreakdown({ shots: [{ title: "a", view: "Reverse" }, { title: "b", side: "front" }, { title: "c" }] });
  assert.deepEqual(back.shots.map((s) => s.view), ["reverse", "front", undefined]);
  assert.match(B.breakdownSystem({}), /shot and reverse shot[^]*"view":"front"/);

  // The staging decides the side only when the shot does not say.
  const s2 = P.newProject("y");
  s2.shots = B.parseScript("SHOT: a\nx\n\nSHOT: b\n[view: front]\ny");
  Staging.applyStaging(s2, { shots: [{ shot: 1, staging: "Camera low.", view: "reverse" }, { shot: 2, staging: "Camera high.", view: "reverse" }] }, s2.shots);
  assert.deepEqual(s2.shots.map((s) => s.view), ["reverse", "front"]);
  assert.match(Staging.buildStagingPrompt(s2, mergeConfig({}), s2.shots), /view: front \(the camera faces the far wall, from the entrance\)/);
});

test("panel: Add coverage asks before replacing pictures, Cover per scene, the camera side in the shot, and the other side of a place on the Locations tab", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-cover-"));
  const story = path.join(tmp, "Letters");
  fs.mkdirSync(story);
  const GARDEN = { shots: [{ title: "The house", framing: "Wide, from the end of the garden", view: "front", who: [], action: "The house at night.", lines: [] }, { title: "Last light", framing: "Close-up on the kitchen window", view: "front", who: [], action: "The kitchen light goes out.", lines: [] }] };
  REGISTRY.llm.fake = async (req) => (!/director and the editor/.test(req.system) ? JSON.stringify({ shots: [] }) : /Scene: Garden/.test(req.prompt) ? JSON.stringify(GARDEN) : JSON.stringify(COVER));
  const b = await boot(tmp, story, { config: {
    llm: { provider: "fake" }, tts: { provider: "fake" }, image: { provider: "angles", staging: false, providers: { angles: { maxRefImages: 14 } } }, video: { provider: "fake" }, score: { provider: "fake" }, premiere: { followProject: false },
  } });
  const { S, doc, click } = b;
  try {
    await click('[data-action="chooseFolder"]');
    await click('[data-tab="script"]');
    b.type('[data-bind="project.script"]', SCRIPT);
    await click('[data-action="breakdown"][data-method="rules"]');
    assert.equal(S.project.shots.length, 2);
    S.project.shots[0].image = { file: "images/a.png" };
    await click('[data-tab="shots"]');
    const add = () => doc.querySelector('[data-action="coverAll"]');
    assert.ok(add(), "Add coverage in the Shots toolbar");
    await click('[data-action="coverAll"]');
    assert.equal(S.project.shots.length, 2, "a picture would be left behind: asked first");
    assert.match(add().textContent, /Replace the shots\?/);
    assert.match(add().title, /1 picture will not be used by the new shots/);
    await click('[data-action="coverAll"]');
    assert.equal(S.errors.get("cover"), undefined);
    assert.deepEqual(S.project.shots.map((s) => s.title), ["Kitchen master", "Doug", "Linda", "The letter", "The house", "Last light"], "every scene, one after the other");
    assert.equal(S.project.shots[1].lines[0].text, "I got the letter.");

    await click('[data-action="shotList"][data-mode="scene"]');
    assert.ok(doc.querySelector('.scene-head [data-action="coverScene"]'), "each scene has its own Cover button");
    assert.match(doc.querySelector('.scene-head [data-action="coverScene"]').textContent, /Cover again/);

    // The shot editor: the side the camera faces.
    const doug = S.project.shots[1];
    await click(`[data-action="toggleShot"][data-shot="${doug.id}"]`);
    const sel = doc.querySelector(`[data-bind="shot.${doug.id}.view"]`);
    assert.ok(sel, "the shot editor has the side the camera faces");
    assert.equal(sel.value, "reverse");
    sel.value = ""; sel.dispatchEvent(new b.win.Event("change", { bubbles: true }));
    await b.idle();
    assert.equal(doug.view, undefined, "Not set");
    doug.view = "reverse";

    // Locations: the other side, made from the reference view.
    await click('[data-tab="locations"]');
    const kitchenCard = () => [...doc.querySelectorAll(".card")].find((c) => c.querySelector('[data-bind$=".name"]')?.value === "Kitchen");
    assert.match(kitchenCard().textContent, /Angles[^]*From the far end[^]*Facing the left wall[^]*Facing the right wall[^]*drawn from the reference view: make it first/);
    kitchenCard().querySelector('[data-action="genSheet"]').click();
    await b.idle();
    assert.match(kitchenCard().textContent, /From the far end · 2 shots/);
    kitchenCard().querySelector('[data-action="genView"][data-view="reverse"]').click();
    await b.idle();
    const kitchen = S.project.locations.find((l) => l.name === "Kitchen");
    assert.equal(kitchen.sheets.filter((s) => s.view === "reverse").length, 1);
    assert.match(seen.at(-1).prompt, /seen from another side: a single wide view taken from the far end/);
    // The rest at one press, each drawn with the sides made before it.
    await click('[data-action="genAngles"]');
    assert.deepEqual(kitchen.sheets.map((s) => s.view || "front"), ["front", "reverse", "left", "right"]);
    assert.equal(seen.at(-1).refs.length, 3, "the right wall is drawn from the front, the far end and the left wall");
    assert.match(seen.at(-1).prompt, /facing the right|right-hand wall/);
    assert.equal(kitchenCard().querySelectorAll(".chip").length, 4, "one chip for each side");
    assert.equal(kitchenCard().querySelector('[data-action="genAngles"]'), null, "nothing left to draw");
  } finally { b.close(); }
});

test("Make film draws the other side of a place when a shot looks back at it", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-cover2-"));
  const story = path.join(tmp, "Letters");
  fs.mkdirSync(story);
  REGISTRY.llm.fake = async () => JSON.stringify({ shots: [] });
  const b = await boot(tmp, story, { config: {
    llm: { provider: "fake" }, tts: { provider: "fake" }, image: { provider: "angles", staging: false, providers: { angles: { maxRefImages: 14 } } }, video: { provider: "fake" }, score: { provider: "fake" }, premiere: { followProject: false },
    film: { steps: ["reference pictures"] },
  } });
  const { S, click } = b;
  try {
    await click('[data-action="chooseFolder"]');
    b.type('[data-bind="project.script"]', `INT. KITCHEN - NIGHT
LINDA waits.
SHOT: Doug
[view: reverse] [who: Doug]
DOUG: Hi.`);
    await click('[data-action="makeFilm"]');
    const kitchen = S.project.locations.find((l) => l.name === "Kitchen");
    assert.deepEqual(kitchen.sheets.map((s) => s.view || "front"), ["front", "reverse"], "the first view, then the other side made from it");
  } finally { b.close(); }
});
