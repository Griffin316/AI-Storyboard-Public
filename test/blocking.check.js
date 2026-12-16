/* Blocking: where everyone is in a scene, decided once before its shots are staged, and the angles of
 * every place drawn before the pictures of the shots that face them. */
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
const Blocking = require("../lib/blocking.js");
const Coverage = require("../lib/coverage.js");
const { memoryIO } = require("./helpers.js");
const { boot, JSDOM } = require("./panel-boot.js");

const drawn = [];
REGISTRY.image.blockfake = async (req) => { drawn.push(req); return { bytes: Uint8Array.from([drawn.length]), ext: "png" }; };
REGISTRY.tts.fake = async () => ({ bytes: U.pcmToWav(new Uint8Array(4800), 24000), ext: "wav" });
REGISTRY.video.fake = async () => ({ bytes: Uint8Array.from([2]), ext: "mp4" });
REGISTRY.score.fake = async () => { throw new Error("no score in this test"); };

const SCRIPT = `INT. KITCHEN - NIGHT
LINDA sits at the table. DOUG comes in.
DOUG: I got the letter.

SHOT: Linda
[framing: close-up] [who: Linda]
LINDA: And?

SHOT: Doug
[framing: close-up] [view: left] [who: Doug]
DOUG: We got in.

INT. GARAGE - NIGHT
DOUG opens the car door.

SHOT: Title
[who: nobody] [where: Black]
"THE END"`;

const KITCHEN = {
  layout: "The entrance is in the left half of the entrance wall; a round table stands in the middle, the window is on the far wall",
  positions: [{ name: "Linda", where: "seated at the table on the far-wall side", faces: "the entrance" }, { name: "Doug", where: "standing at the table on the entrance side, across from Linda", faces: "Linda" }],
  moves: "Doug comes in from the entrance to the table in beat 1",
  shots: [{ beat: 1, view: "front" }, { beat: 2, view: "reverse" }, { beat: 3, view: "front" }, { beat: 9, view: "left" }],
};
const GARAGE = { layout: "A single garage", positions: [{ name: "Doug", where: "by the driver's door", faces: "the car" }], moves: "none", shots: [{ beat: 1, view: "right" }] };

test("blocking: once per scene, kept on every shot, the views it gives, and the staging follows it", async () => {
  const config = mergeConfig({ llm: { provider: "blk", providers: { blk: {} } } });
  const project = P.newProject("Letters");
  project.shots = B.parseScript(SCRIPT);
  D.syncEntities(project);
  const [kitchen, garage, title] = P.scenesOf(project);
  assert.deepEqual([kitchen, garage, title].map((sc) => Blocking.needsBlocking(project, sc)), [true, true, false], "a title card has nobody to place");

  const asked = [];
  REGISTRY.llm.blk = async (req) => { asked.push(req); return JSON.stringify(/Garage/.test(req.prompt) ? GARAGE : KITCHEN); };
  const before = kitchen.shots.map((s) => D.stagingSource(s));
  const text = await Blocking.blockScene({ project, config, scene: kitchen, ctx: {} });
  assert.match(asked[0].system, /four walls, named as seen from its entrance/);
  assert.match(asked[0].prompt, /The place: Kitchen, Night\.[^]*People in the scene:\n- Doug[^]*- Linda[^]*BEAT 3: Doug \(close-up\) \[view given: left\]/);
  assert.equal(text, "The entrance is in the left half of the entrance wall; a round table stands in the middle, the window is on the far wall. Linda: seated at the table on the far-wall side, facing the entrance. Doug: standing at the table on the entrance side, across from Linda, facing Linda. Moves: Doug comes in from the entrance to the table in beat 1.");
  assert.ok(kitchen.shots.every((s) => s.blocking === text), "every shot of the scene has it");
  assert.deepEqual(kitchen.shots.map((s) => s.view), ["front", "reverse", "left"], "a view the script gave is kept; a beat that is not there is ignored");
  assert.ok(kitchen.shots.every((s, i) => D.stagingSource(s) !== before[i]), "a blocked shot is staged again");
  assert.equal(Blocking.needsBlocking(project, kitchen), false);

  // A shot added to the scene later gets the scene's blocking.
  const extra = B.newShot("Reaction");
  extra.location = "Kitchen"; extra.time = "Night"; extra.characters = ["Linda"];
  project.shots.splice(3, 0, extra);
  assert.equal(Blocking.spreadBlocking(P.scenesOf(project)[0]), 1);
  assert.equal(extra.blocking, text);

  await Blocking.blockScene({ project, config, scene: garage, ctx: {} });
  assert.equal(garage.shots[0].blocking, "A single garage. Doug: by the driver's door, facing the car.", "no moves: nothing said about them");
  assert.equal(garage.shots[0].view, "right");

  // The staging is told where everyone is, once per scene.
  const prompt = Staging.buildStagingPrompt(project, config, project.shots.slice(0, 5));
  assert.match(prompt, /Blocking \(where everyone is\):\n- Kitchen: The entrance is in the left half[^\n]*\n- Garage: A single garage/);
  assert.equal((prompt.match(/- Kitchen: The entrance/g) || []).length, 1);
  assert.match(Staging.STAGING_SYSTEM, /facing the far wall, the left-hand side of the room is frame-left; facing the entrance, it is frame-right/);

  REGISTRY.llm.blk = async () => "{}";
  await assert.rejects(Blocking.blockScene({ project, config, scene: P.scenesOf(project)[2], ctx: {} }), /no blocking/);

  // Coverage decides the blocking with the shots.
  const p2 = P.newProject("x");
  p2.shots = B.parseScript("INT. KITCHEN - NIGHT\nLINDA waits.\nLINDA: Hi.");
  D.syncEntities(p2);
  REGISTRY.llm.blk = async () => JSON.stringify({ blocking: { layout: "A kitchen", positions: [{ name: "Linda", where: "at the sink", faces: "the window" }] }, shots: [{ title: "Linda", framing: "Medium", view: "Right wall", who: ["Linda"], lines: [1] }] });
  await Coverage.coverScene({ project: p2, config, scene: P.scenesOf(p2)[0], ctx: {} });
  assert.deepEqual([p2.shots[0].blocking, p2.shots[0].view], ["A kitchen. Linda: at the sink, facing the window.", "right"]);
});

test("four sides of a place: each drawn from the ones before it, and a shot facing a side wall is drawn against it", async () => {
  const config = mergeConfig({ image: { provider: "blockfake", locationRefs: "auto", providers: { blockfake: { maxRefImages: 14, usePreviousShot: false } } } });
  const project = P.newProject("Letters");
  project.shots = B.parseScript(SCRIPT);
  D.syncEntities(project);
  const io = memoryIO(), ctx = { log() {} };
  const kitchen = project.locations.find((l) => l.name === "Kitchen");
  assert.deepEqual(D.locationViews(config), ["front", "reverse", "left", "right"]);
  assert.deepEqual(D.locationViews(mergeConfig({ image: { locationViews: ["left"] } })), ["front", "left"]);
  assert.deepEqual(D.locationViews(mergeConfig({ image: { locationAngles: false } })), ["front"]);
  const files = {};
  for (const v of D.locationViews(config)) files[v] = await D.generateSheet({ project, entity: kitchen, kind: "location", config, io, ctx, view: v });
  assert.match(files.left, /_left_v3\.png$/);
  assert.deepEqual(drawn.at(-1).refs.map((r) => r.file), [files.front, files.reverse, files.left], "the last side sees all the others");
  assert.match(drawn.at(-1).prompt, /looking at the right-hand wall of the place \(right as seen from the entrance\)/);
  const look = D.currentLook(project, config).tag;
  for (const v of ["reverse", "left", "right"]) assert.equal(D.entityRef(kitchen, look, v), files[v]);
  assert.equal(D.entityRef(kitchen, look), files.front);

  const shot = project.shots[2];
  shot.framing = "Wide";
  assert.equal(shot.view, "left");
  assert.deepEqual(D.planRefs(project, shot, config).refs.filter((r) => r.kind === "location").map((r) => r.file), [files.left]);
  assert.match(D.buildShotPrompt(project, shot, config, D.planRefs(project, shot, config).refs), /Kitchen/);
  // Old 0.29 picks of the far-end view still count.
  kitchen.approvedReverse = { [look]: files.reverse };
  delete kitchen.approvedViews;
  assert.equal(D.entityRef(kitchen, look, "reverse"), files.reverse);
});

test("panel: Make film blocks every scene to come, then draws every side of every place those shots face, before any picture; the blocking is on the scene", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-block-"));
  const story = path.join(tmp, "Letters");
  fs.mkdirSync(story);
  const order = [];
  REGISTRY.llm.fake = async (req) => {
    if (req.system === Blocking.BLOCKING_SYSTEM) { order.push(`block ${/Garage/.test(req.prompt) ? "garage" : "kitchen"}`); return JSON.stringify(/Garage/.test(req.prompt) ? GARAGE : KITCHEN); }
    if (req.system === Staging.STAGING_SYSTEM) { order.push("stage"); const ns = [...req.prompt.matchAll(/^SHOT (\d+):/gm)].map((m) => Number(m[1])); return JSON.stringify({ shots: ns.map((n) => ({ shot: n, staging: `Staged ${n}.` })) }); }
    return JSON.stringify({ characters: [], locations: [] });
  };
  REGISTRY.image.blockfake = async (req) => { order.push(/loc_/.test(req.filenamePrefix) ? `place ${/_(reverse|left|right)_/.exec(req.filenamePrefix)?.[1] || "front"}` : /char_/.test(req.filenamePrefix) ? "portrait" : "picture"); drawn.push(req); return { bytes: Uint8Array.from([1]), ext: "png" }; };
  const b = await boot(tmp, story, { config: {
    llm: { provider: "fake" }, tts: { provider: "fake" }, image: { provider: "blockfake", providers: { blockfake: { maxRefImages: 14 } } }, video: { provider: "fake", defaultMode: "motion" }, score: { provider: "fake" }, premiere: { followProject: false },
    film: { order: "scene" },
  } });
  const { S, doc, click } = b;
  try {
    await click('[data-action="chooseFolder"]');
    await click('[data-tab="script"]');
    b.type('[data-bind="project.script"]', SCRIPT);
    await click('[data-action="makeFilm"]');
    const logs = S.logs.map((l) => l.msg).join("\n");
    assert.ok(S.project.shots.slice(0, 4).every((s) => s.blocking), logs);
    // Both scenes are blocked before anything is drawn, and the garage's angle (a scene still to come) is drawn before the kitchen's pictures.
    const firstPicture = order.indexOf("picture");
    assert.ok(firstPicture > 0, logs);
    assert.ok(order.indexOf("block garage") < order.indexOf("place front"), order.join(", "));
    const before = order.slice(0, firstPicture);
    assert.deepEqual(before.filter((x) => /^place/.test(x)).sort(), ["place front", "place front", "place front", "place left", "place reverse", "place right"], order.join(", "));
    const kitchen = S.project.locations.find((l) => l.name === "Kitchen"), garage = S.project.locations.find((l) => l.name === "Garage");
    assert.deepEqual(kitchen.sheets.map((s) => s.view || "front"), ["front", "reverse", "left"], "the sides the kitchen's shots face");
    assert.deepEqual(garage.sheets.map((s) => s.view || "front"), ["front", "right"]);
    assert.ok(drawn.find((r) => /Staged 3\./.test(r.prompt)), "the pictures are drawn from the staging");

    // The scene shows its blocking; an edit goes to every shot of it.
    await click('[data-tab="shots"]');
    await click('[data-action="shotList"][data-mode="scene"]');
    const box = doc.querySelector(".scene .blocking textarea");
    assert.match(box.value, /^The entrance is in the left half/);
    box.value = "Linda by the window, Doug at the door."; box.dispatchEvent(new b.win.Event("change", { bubbles: true }));
    await b.idle();
    assert.ok(S.project.shots.slice(0, 3).every((s) => s.blocking === "Linda by the window, Doug at the door."));
    assert.equal(Staging.needsStaging(S.project, S.project.shots.slice(0, 3)).length, 3, "changed blocking: staged again");
    // Block again asks the text model.
    const n = order.length;
    await click('.scene [data-action="reblock"]');
    assert.equal(order.slice(n)[0], "block kitchen");
    assert.match(S.project.shots[0].blocking, /^The entrance/);
  } finally { b.close(); }
});

test("the shot's own words come before the scene's blocking, and nobody passes through a car", () => {
  assert.match(Staging.STAGING_SYSTEM, /The shot's own words come first\. Where the shot puts someone \(in a seat, in a car, at a window[^]*the blocking says where people are when the shot does not/);
  assert.match(Staging.STAGING_SYSTEM, /A person at a vehicle's window from outside stands on the ground beside the door, bent at the waist, head and shoulders at the open window and below the roof line, the head outside the car/);
  assert.match(Staging.STAGING_SYSTEM, /everyone is where it puts them, unless the shot says otherwise/);
  assert.match(Blocking.BLOCKING_SYSTEM, /someone the script puts in a vehicle, a seat or a bed is there[^]*stands outside it/);
});
