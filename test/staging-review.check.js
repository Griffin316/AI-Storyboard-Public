/* Staging that goes against its shot: the director's note comes first, the issues logged for the film are
 * kept clear of, and a second look rewrites a staging that put someone in the wrong place. */
const test = require("node:test");
const assert = require("node:assert/strict");
const { mergeConfig } = require("../lib/config.js");
const { REGISTRY } = require("../lib/providers.js");
const B = require("../lib/breakdown.js");
const P = require("../lib/pipeline.js");
const D = require("../lib/design.js");
const Staging = require("../lib/staging.js");
const Blocking = require("../lib/blocking.js");
const QA = require("../lib/qa.js");

const SCRIPT = `EXT. BOARDWALK - NIGHT
[who: Dwyer, Milo]
Officer DWYER leans down into the Buick's driver's window shining his flashlight. MILO looks up at him from the driver's seat with a knowing grin.`;

function setup() {
  const project = P.newProject("The Alley");
  project.shots = B.parseScript(SCRIPT);
  D.syncEntities(project);
  return { project, shot: project.shots[0] };
}

test("the director's note and the logged issues go to the staging; a staging that goes against its shot is written again", async () => {
  const { project, shot } = setup();
  const config = mergeConfig({ llm: { provider: "stg", providers: { stg: { model: "small" } } } });
  shot.stagingNote = "Dwyer stands outside the car at the driver's window; Milo sits in the driver's seat";
  project.issues = [QA.newIssue("Dwyer's head goes through the car roof", "film"), QA.newIssue("The owl is grey", "film")];
  const prompt = Staging.buildStagingPrompt(project, config, [shot]);
  assert.match(prompt, /  director: Dwyer stands outside the car at the driver's window; Milo sits in the driver's seat\n  avoid: Dwyer's head goes through the car roof; The owl is grey/);
  assert.match(Staging.STAGING_SYSTEM, /A shot's "director" note is the director's own word on this frame: follow it exactly/);
  const before = D.stagingSource(shot);
  shot.stagingNote += ".";
  assert.notEqual(D.stagingSource(shot), before, "a changed note: staged again");

  const asked = [];
  REGISTRY.llm.stg = async (req, cfg) => {
    asked.push({ system: req.system, model: cfg.model, prompt: req.prompt });
    if (req.system === Staging.STAGING_SYSTEM) return JSON.stringify({ shots: [{ shot: 1, staging: "Medium shot. Milo stands frame-left against a shuttered pizza stand; Dwyer leans on the Buick frame-right, his head bent into the glass." }] });
    if (req.system === Staging.REVIEW_SYSTEM) return JSON.stringify({ fixes: [{ shot: 1, wrong: "Milo is out of the car", staging: "Medium two-shot from the street side. Milo sits in the driver's seat inside the Buick, seen through the open window; Dwyer stands outside the car frame-left, bent at the waist, head at the window below the roof line." }] });
    return "{}";
  };
  const r = await Staging.stageShots(project, config, (req) => REGISTRY.llm.stg(req, { model: "small" }), { only: [shot], force: true });
  assert.deepEqual(asked.map((a) => a.system === Staging.STAGING_SYSTEM ? "stage" : "review"), ["stage", "review"]);
  assert.match(asked[1].prompt, /director: Dwyer stands outside[^]*avoid: Dwyer's head goes through the car roof[^]*STAGING: Medium shot\. Milo stands frame-left against a shuttered pizza stand/);
  assert.deepEqual(r.revised.map((f) => f.wrong), ["Milo is out of the car"]);
  assert.match(shot.staging, /^Medium two-shot from the street side\. Milo sits in the driver's seat/);
  assert.equal(D.currentStaging(shot), shot.staging, "the rewritten staging is current");

  // A right staging is left as it is; a second look that fails leaves the first answer.
  REGISTRY.llm.stg = async (req) => (req.system === Staging.STAGING_SYSTEM ? JSON.stringify({ shots: [{ shot: 1, staging: "Good staging with Milo in the driver's seat and Dwyer outside the car at the window, head below the roof." }] }) : "not json");
  await Staging.stageShots(project, config, (req) => REGISTRY.llm.stg(req), { only: [shot], force: true });
  assert.match(shot.staging, /^Good staging/);
  // Switched off: one answer, no second look.
  let calls = 0;
  REGISTRY.llm.stg = async (req) => { calls++; return JSON.stringify({ shots: [{ shot: 1, staging: "Another staging of the shot, long enough to count as one." }] }); };
  await Staging.stageShots(project, mergeConfig({ ...config, image: { ...config.image, stagingReview: false } }), (req) => REGISTRY.llm.stg(req), { only: [shot], force: true });
  assert.equal(calls, 1);
});

test("a stronger model for the staging and the blocking only (image.stagingProvider / stagingModel)", async () => {
  const { project } = setup();
  const seen = [];
  REGISTRY.llm.big = async (req, cfg) => { seen.push(["big", cfg.model]); return JSON.stringify({ layout: "A boardwalk", positions: [{ name: "Milo", where: "in the driver's seat of the Buick", faces: "the window" }] }); };
  REGISTRY.llm.stg = async () => { seen.push(["text model"]); return "{}"; };
  const config = mergeConfig({ llm: { provider: "stg", providers: { stg: {}, big: { model: "pro-1" } } }, image: { stagingProvider: "big", stagingModel: "pro-2" } });
  await Blocking.blockScene({ project, config, scene: P.scenesOf(project)[0], ctx: {} });
  assert.deepEqual(seen, [["big", "pro-2"]]);
  assert.match(project.shots[0].blocking, /Milo: in the driver's seat of the Buick/);
});
