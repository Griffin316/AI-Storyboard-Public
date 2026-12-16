/* Staging: the text model directs each shot as one still frame (camera, positions, poses, sizes),
 * and pictures are made from that. Also: when a location's picture goes with a shot. */
const test = require("node:test");
const assert = require("node:assert/strict");
const D = require("../lib/design.js");
const P = require("../lib/pipeline.js");
const Staging = require("../lib/staging.js");
const Details = require("../lib/details.js");
const { mergeConfig } = require("../lib/config.js");

const ent = (name, extra = {}) => ({ name, description: "", traits: {}, refs: [], sheets: [], approvedSheet: "", ...extra });
const one = (file) => ({ sheets: [{ file, version: 1, single: true }], approvedSheet: file });
function story() {
  const project = {
    look: "", script: "",
    cast: [
      ent("Claire", { description: "Mother in her late 30s, auburn bob, red cardigan.", traits: { age: "late 30s", height: "about 168 cm tall", build: "slim" }, ...one("sheets/claire.png") }),
      ent("Owen", { description: "Nine-year-old boy, messy brown hair, reindeer sweater.", traits: { age: "9", height: "about 130 cm tall, chest-high to an adult" }, ...one("sheets/owen.png") }),
    ],
    locations: [
      ent("Hollis Kitchen", { description: "Warm 1990s family kitchen.", traits: { layout: "L-shaped counter, table by the window", props: "a round oak table with four chairs, a cookie jar", lighting: "a warm pendant lamp over the table" }, ...one("sheets/kitchen.png") }),
      ent("Black", { noSheet: true }),
    ],
    shots: [
      { id: "s1", title: "The house", characters: [], location: "Hollis Kitchen", time: "Night", framing: "wide establishing shot", description: "The empty kitchen, one lamp on.", imagePrompt: "", lines: [], refs: [] },
      { id: "s2", title: "Dinner", characters: ["Claire", "Owen"], location: "Hollis Kitchen", time: "Night", framing: "medium two-shot", description: "Claire sets a plate in front of Owen.", imagePrompt: "", lines: [{ speaker: "Claire", direction: "warm", text: "Eat up." }], refs: [] },
      { id: "s3", title: "His face", characters: ["Owen"], location: "Hollis Kitchen", time: "Night", framing: "close-up", description: "Owen looks at the plate.", imagePrompt: "", lines: [], refs: [] },
      { id: "s4", title: "Title", characters: [], location: "Black", time: "", framing: "", description: "", imagePrompt: "White text CHECKED TWICE on black", lines: [], refs: [] },
    ],
  };
  return project;
}

test("the text model stages the shots that need it, a few at a time, in story order", async () => {
  const project = story();
  const config = mergeConfig({ image: { provider: "comfyui", stagingReview: false } }); // the second look has a test of its own (staging-review)
  assert.deepEqual(project.shots.map((s) => Staging.stagingStatus(project, s)), ["missing", "missing", "missing", "none"], "a title card on Black has nothing to stage");
  assert.deepEqual(Staging.needsStaging(project).map((s) => s.id), ["s1", "s2", "s3"]);

  const asked = [];
  const reply = (shots) => JSON.stringify({ shots });
  const ask = async (req) => {
    asked.push(req);
    return asked.length === 1
      ? "```json\n" + reply([
        { shot: 1, staging: "Wide shot at eye level from the doorway. The kitchen is empty; the round oak table stands by the window under the lit pendant lamp." },
        { shot: 2, staging: "  Medium two-shot at eye level from across the table.\nOwen sits frame-left on a chair, hands flat on the table; Claire stands frame-right, leaning in to set a plate before him. Seated, his head is level with her waist.  " },
        { shot: 9, staging: "A shot nobody asked about." }, { shot: 4, staging: "Not asked about either." },
      ]) + "\n```"
      : reply([{ shot: 3, staging: "\"Close-up at Owen's eye level: head and shoulders, he looks down at the plate, lips pressed together.\"" }]);
  };
  const r = await Staging.stageShots(project, config, ask, { batch: 2 });
  assert.deepEqual([r.asked, r.staged.map((s) => s.id), asked.length], [3, ["s1", "s2", "s3"], 2]);
  assert.equal(project.shots[1].staging, "Medium two-shot at eye level from across the table. Owen sits frame-left on a chair, hands flat on the table; Claire stands frame-right, leaning in to set a plate before him. Seated, his head is level with her waist.", "one tidy paragraph");
  assert.equal(project.shots[2].staging, "Close-up at Owen's eye level: head and shoulders, he looks down at the plate, lips pressed together.");
  assert.equal(project.shots[3].staging, undefined, "answers for shots that were not asked about are ignored");
  assert.deepEqual(project.shots.map((s) => Staging.stagingStatus(project, s)), ["ok", "ok", "ok", "none"]);

  // What the model is given: the brief, who is how tall, what is in the room, the shots, and for continuity the shot before.
  assert.match(asked[0].system, /ONE still photograph[^]*where in the frame \(frame-left, frame-right[^]*nobody poses for the camera[^]*Scale: how big the characters are next to each other[^]*Do not describe faces, hair or clothes[^]*\{"shots":\[\{"shot":1,"staging":"","view":"front","frame":\{"Name":"left"\}\}\]\}$/);
  assert.equal(asked[0].json, true);
  assert.match(asked[0].prompt, /Characters:\n- Claire: Mother in her late 30s, auburn bob, red cardigan\.; age: late 30s; height: about 168 cm tall; build: slim\n- Owen: .*height: about 130 cm tall, chest-high to an adult/);
  assert.match(asked[0].prompt, /Locations:\n- Hollis Kitchen: Warm 1990s family kitchen\.; layout: L-shaped counter, table by the window; props: a round oak table with four chairs, a cookie jar; lighting: a warm pendant lamp over the table/);
  assert.match(asked[0].prompt, /SHOT 1: The house\n  who: nobody \| where: Hollis Kitchen \| when: Night \| framing: wide establishing shot\n  action: The empty kitchen, one lamp on\.\n\nSHOT 2: Dinner\n  who: Claire, Owen \| where: Hollis Kitchen \| when: Night \| framing: medium two-shot\n  action: Claire sets a plate in front of Owen\.\n  Claire \(warm\): Eat up\.$/);
  assert.doesNotMatch(asked[0].prompt, /SHOT 3|SHOT 4|The shot before/);
  assert.match(asked[1].prompt, /The shot before these \(shot 2, same place\) was staged as follows\. It is for the continuity of the place and of the sides of the frame only: where it disagrees with a shot.s own words or its director.s note, those win\. Medium two-shot at eye level from across the table\.[^]*SHOT 3: His face/);

  // Nothing left to do: the model is not asked again.
  assert.deepEqual((await Staging.stageShots(project, config, ask)).asked, 0);
  assert.equal(asked.length, 2);
});

test("a staging follows its shot: out of date when the shot changes, kept when the user wrote it", async () => {
  const project = story();
  const config = mergeConfig({ image: { provider: "comfyui" } });
  const [, dinner, face, title] = project.shots;
  const ask = async (req) => JSON.stringify({ shots: [...req.prompt.matchAll(/^SHOT (\d+):/gm)].map((m) => (Number(m[1]) === 4 ? { shot: 4, skip: true } : { shot: Number(m[1]), staging: `Staged frame of shot ${m[1]}.` })) });
  await Staging.stageShots(project, config, ask);

  // The picture is made from the staging, in place of the script's framing and action.
  const prompt = () => D.buildShotPrompt(project, dinner, config, D.planRefs(project, dinner, config).refs);
  assert.match(prompt(), /cinematic lighting\. Staged frame of shot 2\. Claire is the character shown in <ref_image_0>/);
  assert.doesNotMatch(prompt(), /medium two-shot|sets a plate/);
  const key = P.imageKey(project, dinner, config);

  // The shot changes: the staging no longer fits, so the picture goes back to the script's own words until it is staged again.
  dinner.description = "Claire sets a bowl of soup in front of Owen.";
  assert.equal(Staging.stagingStatus(project, dinner), "stale");
  assert.match(prompt(), /cinematic lighting\. medium two-shot\. Claire sets a bowl of soup in front of Owen\. Claire is/);
  assert.notEqual(P.imageKey(project, dinner, config), key);
  assert.deepEqual(Staging.needsStaging(project).map((s) => s.id), ["s2"]);
  await Staging.stageShots(project, config, ask);
  assert.equal(Staging.stagingStatus(project, dinner), "ok");

  // A staging the user wrote is theirs: used as it is, never rewritten, whatever the shot says later.
  face.staging = "Extreme close-up of Owen's eyes."; face.stagingBy = "user";
  face.description = "Owen looks up.";
  assert.equal(Staging.stagingStatus(project, face), "edited");
  assert.deepEqual(Staging.needsStaging(project), []);
  assert.match(D.buildShotPrompt(project, face, config, []), /cinematic lighting\. Extreme close-up of Owen's eyes\. /);
  // …unless that one shot is restaged on request.
  const forced = await Staging.stageShots(project, config, ask, { only: [face], force: true });
  assert.deepEqual([forced.staged.map((s) => s.id), face.staging, face.stagingBy], [["s3"], "Staged frame of shot 3.", undefined]);

  // A shot the model says has nothing to stage is not asked about again until it changes.
  title.location = "Hollis Kitchen"; title.description = "The kitchen."; // now drawable
  assert.equal(Staging.stagingStatus(project, title), "missing");
  const r = await Staging.stageShots(project, config, ask);
  assert.deepEqual([r.skipped.map((s) => s.id), Staging.stagingStatus(project, title), Staging.needsStaging(project)], [["s4"], "none", []]);
  title.description = "The kitchen at dawn.";
  assert.equal(Staging.stagingStatus(project, title), "missing");
});

test("a location's picture goes only with shots that show the place; closer shots get it in words", () => {
  const project = story();
  const config = mergeConfig({ image: { provider: "comfyui" } });
  const [wide, dinner, face] = project.shots;
  const names = (shot, cfg = config) => D.planRefs(project, shot, cfg).refs.map((r) => r.name);
  assert.deepEqual([names(wide), names(dinner), names(face)], [["Hollis Kitchen"], ["Claire", "Owen"], ["Owen"]]);
  const plan = D.planRefs(project, dinner, config);
  assert.deepEqual([plan.unsent, plan.missing, plan.dropped], [[{ name: "Hollis Kitchen", reason: "a close shot: the place is described in words, so its wide view does not set the framing" }], [], []]);
  for (const [framing, shows] of [["Wide shot", true], ["extreme wide, aerial", true], ["establishing", true], ["full shot of the room", true], ["medium wide", false], ["medium close-up", false], ["over-the-shoulder", false], ["insert", false]]) {
    assert.equal(D.showsThePlace({ ...dinner, framing }), shows, framing);
  }
  assert.equal(D.showsThePlace({ ...wide, framing: "" }), true, "no framing and nobody in it: a view of the place");
  assert.equal(D.showsThePlace({ ...dinner, framing: "" }), false, "no framing with people in it: a shot of the people");

  // In words: what the place is, what is in it and how it is lit. Sizes come from the characters' heights.
  assert.equal(D.buildShotPrompt(project, dinner, config, plan.refs),
    "Photorealistic live-action film photography: natural skin texture, real hair, fabric and materials, real-world cinematic lighting. medium two-shot. Claire sets a plate in front of Owen. "
    + "Claire is the character shown in <ref_image_0>: the same face, hair, build and outfit (Mother in her late 30s, auburn bob, red cardigan). "
    + "Owen is the character shown in <ref_image_1>: the same face, hair, build and outfit (Nine-year-old boy, messy brown hair, reindeer sweater). "
    + "Only the characters' looks come from their reference pictures: pose, expression, position and size in the frame are as described here. "
    + "Claire is about 168 cm tall; Owen is about 130 cm tall, chest-high to an adult. Everyone is at true-to-life size next to each other and the furniture and the room. "
    + "The scene takes place in Hollis Kitchen, Night: Warm 1990s family kitchen, with a round oak table with four chairs, a cookie jar, a warm pendant lamp over the table. "
    + "The picture is one single continuous frame.");
  assert.match(D.buildShotPrompt(project, wide, config, D.planRefs(project, wide, config).refs), /The scene takes place in Hollis Kitchen, Night, the place shown in <ref_image_0> \(Warm 1990s family kitchen\): the same setting/);

  // The setting decides: always, or never.
  const always = mergeConfig({ image: { provider: "comfyui", locationRefs: "always" } });
  const never = mergeConfig({ image: { provider: "comfyui", locationRefs: "never" } });
  assert.deepEqual([names(face, always), names(wide, never), D.planRefs(project, wide, never).unsent[0].reason], [["Owen", "Hollis Kitchen"], [], "location pictures are turned off (locationRefs)"]);
  // A place without a picture is still listed as missing, whatever the framing.
  project.locations[0].sheets = []; project.locations[0].approvedSheet = "";
  assert.deepEqual(D.planRefs(project, face, config).missing, ["Hollis Kitchen"]);
});

test("characters get a height from the text model, asked for once", () => {
  const project = story();
  project.cast[0].voiceDesc = "A woman in her late thirties, warm and low."; // she speaks; her voice is not what this is about
  delete project.cast[1].traits.height;
  assert.deepEqual(Details.incomplete(project).cast.map((e) => e.name), ["Owen"], "a finished design without a height is taken up again");
  assert.match(Details.DETAILS_SYSTEM, /"height" \(in centimetres, plus how that compares to an average adult/);
  assert.match(Details.buildDetailsPrompt(project, mergeConfig(null)), /- Owen \(shots 2, 3\)\n    already set: description: Nine-year-old boy[^\n]*; age: 9/);
  Details.applyDetails(project, { characters: [{ name: "Owen", height: "about 130 cm tall", description: "Someone else" }] });
  assert.deepEqual([project.cast[1].traits.height, project.cast[1].description], ["about 130 cm tall", "Nine-year-old boy, messy brown hair, reindeer sweater."]);
  assert.deepEqual(Details.incomplete(project).cast, []);
  // A model that leaves the height out is not asked again every time pictures are made.
  delete project.cast[0].traits.height;
  Details.applyDetails(project, { characters: [{ name: "Claire" }] });
  assert.deepEqual(Details.incomplete(project).cast, []);
});
