/* The right voice and the right mouth: a character keeps one voice, and a voice-driven shot's prompt says
 * who speaks, where they are in the frame and what they say. */
const test = require("node:test");
const assert = require("node:assert/strict");
const { mergeConfig } = require("../lib/config.js");
const { REGISTRY } = require("../lib/providers.js");
const B = require("../lib/breakdown.js");
const P = require("../lib/pipeline.js");
const D = require("../lib/design.js");
const U = require("../lib/util.js");
const Staging = require("../lib/staging.js");
const Speakers = require("../lib/speakers.js");
const { memoryIO } = require("./helpers.js");

const SCRIPT = `INT. KITCHEN - NIGHT
[who: Doug, Linda]
DOUG: I got the letter.
LINDA: And?
DOUG: We got in.`;

function setup(over = {}) {
  const project = P.newProject("Letters");
  project.shots = B.parseScript(SCRIPT);
  D.syncEntities(project);
  const [doug, linda] = ["Doug", "Linda"].map((n) => project.cast.find((c) => c.name === n));
  doug.description = "A tall man in his fifties in a brown leather jacket. He is tired.";
  linda.description = "A small woman with grey curls in a green cardigan";
  return { project, shot: project.shots[0], doug, linda, config: mergeConfig(over) };
}

test("where each person is in the frame: from the staging's answer, or read from its words", () => {
  const { project, shot } = setup();
  assert.deepEqual(Speakers.framePositions(project, shot), {}, "no staging: not known");
  shot.staging = "Medium two-shot across the kitchen table. Doug stands frame-left, leaning on the counter, looking at Linda; Linda sits on the right of the frame at the table, eyes on the envelope.";
  shot.stagingFor = D.stagingSource(shot);
  assert.deepEqual(Speakers.framePositions(project, shot), { Doug: "left", Linda: "right" });
  // The staging model's own answer wins, while it belongs to this staging.
  Staging.applyStaging(project, { shots: [{ shot: 1, staging: shot.staging, frame: { doug: "Frame-Right", Linda: "center", Nobody: "up" } }] }, [shot]);
  assert.deepEqual(shot.framePos, { doug: "right", Linda: "centre" });
  assert.deepEqual(Speakers.framePositions(project, shot), { Doug: "right", Linda: "centre" });
  shot.title = "Changed";
  assert.deepEqual(Speakers.framePositions(project, shot), {}, "the staging no longer fits the shot");
  assert.match(Staging.STAGING_SYSTEM, /"frame": for each character in the frame, the side of the frame they are on/);
});

test("a voice-driven shot's prompt says who speaks, where, in what order, and who keeps quiet", async () => {
  const { project, shot } = setup();
  shot.staging = "Doug stands frame-left by the door. Linda sits frame-right at the table.";
  shot.stagingFor = D.stagingSource(shot);
  const lines = P.onScreenLines(project, shot);
  assert.equal(Speakers.speechPrompt(project, shot, lines), `The voices heard belong to these people, one after the other; only the one speaking moves their lips. Doug, frame-left (A tall man in his fifties in a brown leather jacket) says: "I got the letter." Then Linda, frame-right (A small woman with grey curls in a green cardigan) answers: "And?" Then Doug, frame-left (A tall man in his fifties in a brown leather jacket) answers: "We got in."`);
  assert.equal(Speakers.speechPrompt(project, shot, [lines[0]]), `Only Doug, frame-left (A tall man in his fifties in a brown leather jacket) speaks in this shot; the voice heard is theirs and only their lips move. Doug, frame-left (A tall man in his fifties in a brown leather jacket) says: "I got the letter." Linda, frame-right (A small woman with grey curls in a green cardigan) does not speak: mouth closed, listening.`);

  // It goes into the request of a voice-driven take.
  const seen = [];
  REGISTRY.tts.spk = async () => ({ bytes: U.pcmToWav(new Uint8Array(9600), 24000), ext: "wav" });
  REGISTRY.image.spk = async () => ({ bytes: Uint8Array.from([1]), ext: "png" });
  REGISTRY.video.spk = async (req) => { seen.push(req); return { bytes: Uint8Array.from([2]), ext: "mp4" }; };
  const config = mergeConfig({ tts: { provider: "spk", providers: { spk: { defaultVoice: "x" } } }, image: { provider: "spk", staging: false }, video: { provider: "spk", trimEndFrames: 0, providers: { spk: { minSeconds: 2, maxSeconds: 10 } } } });
  const io = memoryIO(), ctx = { log() {} };
  for (const l of shot.lines) await P.generateLineAudio({ project, shot, line: l, config, io, ctx });
  await P.generateShotImage({ project, shot, config, io, ctx });
  shot.videoMode = "lipsync";
  await P.animateShot({ project, shot, config, io, ctx });
  assert.equal(seen[0].mode, "lipsync");
  assert.match(seen[0].prompt, /\. The voices heard belong to these people[^]*Doug, frame-left[^]*says: "I got the letter\."[^]*Linda, frame-right[^]*answers: "And\?"/);
  shot.videoMode = "motion";
  await P.animateShot({ project, shot, config, io, ctx });
  assert.doesNotMatch(seen[1].prompt, /speaks|says:/, "a shot animated from its motion alone: nothing about speech");

  // The warnings on the shot.
  shot.videoMode = "lipsync";
  assert.ok(P.shotIssues(project, shot, config).some((i) => /2 people speak on screen in this shot[^]*one speaker per shot/.test(i.msg)));
  shot.staging = "";
  assert.ok(P.shotIssues(project, shot, config).some((i) => /Who is where in the frame is not known/.test(i.msg)));
});

test("a character keeps their voice: a delivery note is acted out and matched to the saved voice (expressive, the default) or not used (consistent); lines made before either are made again", () => {
  const { project, shot, doug } = setup();
  doug.voiceDesc = "a tired man in his fifties, low and rough";
  const [line] = shot.lines;
  line.direction = "whispering";
  const cfg = (mode) => mergeConfig({ tts: { provider: "qwen", providers: { qwen: mode ? { designedVoices: mode } : {} } } });
  assert.deepEqual([cfg().tts.providers.qwen.designedVoices, cfg().tts.providers.qwen.actedTries, cfg().tts.providers.qwen.likeness], ["expressive", 3, 0.7], "the default");
  // The key a line had before 0.33.2 (designed afresh, unchecked): no longer current in either mode.
  const U2 = require("../lib/util.js");
  const before = U2.hash(["qwen", "", doug.voiceDesc, "whispering", "", line.text].join("|"));
  const acted = P.audioKey(project, line, cfg("expressive"));
  const saved = P.audioKey(project, line, cfg("consistent"));
  assert.notEqual(acted, before);
  assert.notEqual(saved, before);
  assert.notEqual(acted, saved, "switching between the two makes the line again");
  assert.equal(P.audioKey(project, line, cfg("auto")), acted, "the old auto is expressive");
  // Lines with no delivery note, and preset voices, were in the saved voice all along: nothing to redo.
  line.direction = "";
  assert.equal(P.audioKey(project, line, cfg("consistent")), P.audioKey(project, line, cfg("expressive")));
  line.direction = "whispering";
  doug.voices = { qwen: "Ryan" };
  assert.equal(P.audioKey(project, line, cfg("consistent")), P.audioKey(project, line, cfg("expressive")));
});
