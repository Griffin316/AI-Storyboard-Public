/* The JSON script format: the files people fill in, and the reader and writer behind them. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const B = require("../lib/breakdown.js");
const D = require("../lib/design.js");

const dir = path.join(__dirname, "..", "script-format");
const read = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
const schema = read("script.schema.json");
const props = (node) => Object.keys(node.properties);
const SHOT = schema.properties.shots.items, LINE = SHOT.properties.lines.items;
const CHAR = schema.properties.characters.items, LOC = schema.properties.locations.items;

/** Every key in `value` must be a property of `node` (recursively): the schema allows nothing else. */
function conforms(value, node, where = "script") {
  if (node.type === "array") return value.forEach((v, i) => conforms(v, node.items, `${where}[${i}]`));
  if (node.type !== "object") {
    if (node.enum) assert.ok(node.enum.includes(value), `${where}: ${value} is one of ${node.enum}`);
    return assert.equal(typeof value, node.type === "number" ? "number" : node.type, where);
  }
  for (const [k, v] of Object.entries(value)) {
    assert.ok(node.properties[k], `${where}.${k} is in the schema`);
    conforms(v, node.properties[k], `${where}.${k}`);
  }
  for (const k of node.required || []) assert.ok(k in value, `${where}.${k} is required`);
}

test("the template and the example follow the schema, and every field has a description", () => {
  conforms(read("script.template.json"), schema);
  conforms(read("script.example.json"), schema);
  const walk = (node, where) => {
    if (where) assert.ok(node.description && node.description.length > 10, `${where} is described`);
    if (node.items) walk(node.items, "");
    for (const [k, v] of Object.entries(node.properties || {})) walk(v, `${where || "script"}.${k}`);
  };
  walk(schema, "");
  // The template shows every field there is, so nothing has to be looked up.
  const tpl = read("script.template.json");
  assert.deepEqual(Object.keys(tpl.characters[0]).sort(), props(CHAR).filter((k) => k !== "noSheet").sort());
  assert.deepEqual(Object.keys(tpl.locations[0]).sort(), props(LOC).filter((k) => k !== "noSheet").sort());
  assert.deepEqual(Object.keys(tpl.shots[0]).sort(), props(SHOT).sort());
  assert.deepEqual(Object.keys(tpl.shots[0].lines[0]).sort(), props(LINE).filter((k) => k !== "voice").sort());
});

test("every field of the schema is read, and a story written out reads back the same", () => {
  const full = {
    title: "Checked Twice",
    characters: [{ name: "owen", description: "A boy.", age: "9", build: "slight", face: "freckles", hair: "red", outfit: "reindeer sweater", colours: "red, cream", details: "a crayon", voice: "light and high", voiceName: "Aiden" }, { name: "Announcer", noSheet: true }],
    locations: [{ name: "Hollis Kitchen", description: "A warm kitchen.", setting: "1990s", layout: "galley", props: "fridge calendar", lighting: "tungsten", colours: "amber", details: "string lights" }, { name: "Black", noSheet: true }],
    shots: [
      { title: "The drills", who: ["Claire", "Owen"], where: "Hollis Kitchen", when: "Night", framing: "medium", view: "reverse", duration: 3, action: "She drills him with flashcards.", image: "Kitchen table at night", motion: "handheld", video: "voice",
        lines: [{ speaker: "Claire", text: "What do you say?" }, { speaker: "owen", delivery: "quiet", text: "Thank you.", voice: "Ryan" }, { text: "(softly) He was ten." }] },
      { title: "Title card", who: [], where: "Black", duration: 2, image: "White text on black", video: "prompt" },
    ],
  };
  for (const key of props(SHOT)) assert.ok(full.shots.some((s) => key in s), `the test script uses shot.${key}`);
  const r = B.parseJsonScript(JSON.stringify(full));
  assert.equal(r.title, "Checked Twice");
  const [drills, card] = r.shots;
  assert.deepEqual([drills.title, drills.characters, drills.location, drills.time, drills.framing, drills.duration, drills.description, drills.imagePrompt, drills.motionPrompt, drills.videoMode],
    ["The drills", ["Claire", "Owen"], "Hollis Kitchen", "Night", "medium", 3, "She drills him with flashcards.", "Kitchen table at night", "handheld", "lipsync"]);
  assert.deepEqual(drills.lines.map((l) => [l.speaker, l.direction, l.text, l.voice]), [["Claire", "", "What do you say?", ""], ["Owen", "quiet", "Thank you.", "Ryan"], ["Narrator", "softly", "He was ten.", ""]], "no speaker = narration; a note in brackets is the delivery");
  assert.deepEqual([card.characters, card.videoMode, card.imagePrompt, card.motionPrompt], [[], "motion", "White text on black", "White text on black"], "an empty who stays empty; motion falls back to the image");
  assert.deepEqual(r.characters[0], { name: "Owen", description: "A boy.", traits: { age: "9", build: "slight", face: "freckles", hair: "red", outfit: "reindeer sweater", palette: "red, cream", details: "a crayon" }, voiceDesc: "light and high", voiceName: "Aiden" });
  assert.deepEqual(r.locations.map((l) => [l.name, l.noSheet === true, l.traits.palette || ""]), [["Hollis Kitchen", false, "amber"], ["Black", true, ""]]);

  // Into the project: the script's word replaces what was there; the voice name goes to the provider in use.
  const project = { shots: r.shots, cast: [{ name: "Owen", description: "old text", traits: { age: "12", hair: "" }, voices: {}, sheets: [], refs: [] }], locations: [] };
  D.syncEntities(project, r, { overwrite: true, ttsProvider: "qwen" });
  const owen = project.cast[0];
  assert.deepEqual([owen.description, owen.traits.age, owen.traits.hair, owen.voiceDesc, owen.voices], ["A boy.", "9", "red", "light and high", { qwen: "Aiden" }]);
  assert.deepEqual(project.cast.map((c) => c.name).sort(), ["Announcer", "Claire", "Narrator", "Owen"]);
  assert.equal(project.locations.find((l) => l.name === "Black").noSheet, true);
  // An AI draft, by contrast, only fills what is empty.
  const kept = { shots: [], cast: [{ name: "Owen", description: "mine", traits: { age: "12" }, sheets: [], refs: [] }], locations: [] };
  D.syncEntities(kept, r);
  assert.deepEqual([kept.cast[0].description, kept.cast[0].traits.age, kept.cast[0].traits.hair], ["mine", "12", "red"]);

  // Written out and read back: the same story.
  project.title = "Checked Twice";
  const out = B.toJsonScript(project, { ttsProvider: "qwen" });
  conforms(out, schema);
  assert.ok(!out.characters.some((c) => c.name === "Narrator"), "the narrator is not a character to design");
  const back = B.parseJsonScript(JSON.stringify(out, null, 2));
  const flat = (shots) => shots.map((s) => [s.title, s.characters, s.location, s.time, s.framing, s.duration, s.description, s.imagePrompt, s.motionPrompt, s.videoMode || "auto", s.lines.map((l) => [l.speaker, l.direction, l.text, l.voice])]);
  assert.deepEqual(flat(back.shots), flat(project.shots));
  assert.deepEqual(back.characters.find((c) => c.name === "Owen"), r.characters[0]);
});

test("what counts as a JSON script, the older field names, and mistakes", () => {
  assert.equal(B.parseJsonScript("SHOT: A\nOWEN: Hi."), null, "ordinary text is left to the text reader");
  assert.equal(B.parseJsonScript(""), null);
  assert.equal(B.parseJsonScript('```json\n{"shots":[{"title":"A"}]}\n```').shots[0].title, "A", "a pasted code block is fine");
  assert.equal(B.parseJsonScript('[{"title":"A"},{"title":"B"}]').shots.length, 2, "a bare list of shots is fine");
  // The names the AI breakdown uses keep working.
  const old = B.parseJsonScript(JSON.stringify({ shots: [{ title: "A", characters: "Merlin, Owl", location: "tower", time: "night", description: "d", imagePrompt: "i", motion_prompt: "m", videoMode: "motion", lines: [{ speaker: "MERLIN", direction: "tired", text: "Hm." }] }] })).shots[0];
  assert.deepEqual([old.characters, old.location, old.time, old.description, old.imagePrompt, old.motionPrompt, old.videoMode, old.lines[0].direction], [["Merlin", "Owl"], "Tower", "Night", "d", "i", "m", "motion", "tired"]);
  // "who" left out altogether: the speakers are taken as visible, as with a text script.
  assert.deepEqual(B.parseJsonScript('{"shots":[{"title":"A","lines":[{"speaker":"Dan","text":"Hi."}]}]}').shots[0].characters, ["Dan"]);
  assert.throws(() => B.parseJsonScript('{\n  "shots": [\n    { "title": "A" "who": [] }\n  ]\n}'), /looks like JSON but has a mistake near line 3/);
  assert.throws(() => B.parseJsonScript('{"title":"no shots"}'), /Expected \{"shots": \[\.\.\.\]\}/);
});

test("the format's files ship beside the installer", () => {
  const { scriptFormatFiles } = require("../tools/package.js");
  assert.deepEqual(scriptFormatFiles().map((f) => f.name), ["Script format/READ ME.txt", "Script format/llm-instructions.md", "Script format/script.example.json", "Script format/script.schema.json", "Script format/script.template.json"]);
});

test("an assistant's answer is accepted the way it arrives", () => {
  const body = '{\n  "title": "T",\n  "look": "Grainy 16mm film.",\n  "shots": [ { "title": "A", "who": [], "image": "He said “hello” twice." } ]\n}';
  const ok = (text, why) => { const r = B.parseJsonScript(text); assert.deepEqual([r.title, r.look, r.shots.length, r.shots[0].imagePrompt], ["T", "Grainy 16mm film.", 1, "He said “hello” twice."], why); };
  ok(body, "plain JSON; curly quotes inside a text are content and stay");
  ok("Here is your script:\n\n```json\n" + body + "\n```\n\nLet me know if you want changes.", "a code fence with chatter around it");
  ok("Sure! " + body + " Hope that helps.", "no fence, a sentence either side");
  ok("﻿" + body.replace(/ {2}/g, "  "), "a byte-order mark and non-breaking spaces");
  // What a phone keyboard or chat app does to the JSON itself: curly quotes as delimiters, a trailing comma.
  const mangled = '{ “title”: “T”, “look”: “Grainy 16mm film.”, “shots”: [ { “title”: “A”, “who”: [], }, ], }';
  const r = B.parseJsonScript(mangled);
  assert.deepEqual([r.title, r.look, r.shots[0].title], ["T", "Grainy 16mm film.", "A"]);
  // A text script that merely mentions braces is still a text script.
  assert.equal(B.parseJsonScript("SHOT: The {odd} sign\nOWEN: It says shots: [1, 2]."), null);
  // Beyond repair: the error points at the original text.
  assert.throws(() => B.parseJsonScript('{ "shots": [ { "title": "A" "who": [] } ] }'), /looks like JSON but has a mistake/);
});

test("a story's own look replaces the plugin-wide one in every prompt", () => {
  const { mergeConfig } = require("../lib/config.js");
  const config = mergeConfig(null);
  const project = { look: "Grainy 16mm film, cold blue winter light.", cast: [], locations: [], shots: [] };
  const shot = { title: "A", characters: [], location: "", time: "", framing: "", imagePrompt: "A snowy street", lines: [], refs: [] };
  assert.match(D.buildShotPrompt(project, shot, config, []), /^Grainy 16mm film, cold blue winter light\. A snowy street\.$/);
  assert.match(D.sheetPrompt({ name: "Owen", traits: {}, description: "" }, "character", config, project), /^Grainy 16mm film, cold blue winter light\. Portrait of Owen alone/);
  assert.match(D.buildShotPrompt({ ...project, look: "  " }, shot, config, []), /^Photorealistic live-action film photography/, "blank falls back to the setting");
  assert.equal(B.toJsonScript({ ...project, title: "T" }).look, "Grainy 16mm film, cold blue winter light.");
  assert.ok(!("look" in B.toJsonScript({ title: "T", cast: [], locations: [], shots: [] })));
  // The brief for assistants shows the same fields as the template, so the two cannot drift apart.
  const brief = fs.readFileSync(path.join(dir, "llm-instructions.md"), "utf8");
  const shown = JSON.parse(/```json\n([\s\S]*?)```/.exec(brief)[1]);
  conforms(shown, schema);
  const tpl = read("script.template.json");
  assert.deepEqual([Object.keys(shown), Object.keys(shown.characters[0]), Object.keys(shown.locations[0]), Object.keys(shown.shots[0])].map((k) => k.sort()),
    [Object.keys(tpl), Object.keys(tpl.characters[0]), Object.keys(tpl.locations[0]), Object.keys(tpl.shots[0])].map((k) => k.sort()));
});

test("\"who\": [] means nobody is seen: a voice over a title card is heard, and its speaker is not drawn", () => {
  const P = require("../lib/pipeline.js");
  const { mergeConfig } = require("../lib/config.js");
  const config = mergeConfig({ image: { provider: "comfyui" }, video: { provider: "comfyui" } });
  const script = {
    characters: [{ name: "Doug", description: "A nervous man in a navy polo." }],
    locations: [{ name: "Black", noSheet: true }, { name: "Garage" }],
    shots: [
      { title: "Card", who: [], where: "Black", image: "A black screen with the words \"ONE SMALL PROBLEM\" in white capitals.", lines: [{ speaker: "Doug", text: "It's not small!" }] },
      { title: "Unlabelled", where: "Garage", image: "A man sits on a futon.", lines: [{ speaker: "Doug", text: "Come on, buddy." }] },
      { title: "Labelled", who: ["Doug"], where: "Garage", image: "Doug sits on a futon.", lines: [{ speaker: "Doug", text: "Please stop." }] },
    ],
  };
  const project = P.newProject();
  const result = B.parseJsonScript(JSON.stringify(script), { defaultDuration: 4 });
  project.shots = result.shots;
  D.syncEntities(project, result, { overwrite: true });
  const [card, unlabelled, labelled] = project.shots;
  assert.deepEqual([card.nobody, unlabelled.nobody, labelled.nobody], [true, undefined, undefined]);
  // The card: nobody in the picture, no reference of the speaker, and the voice does not drive a face.
  assert.deepEqual(D.shotCast(project, card), []);
  assert.doesNotMatch(D.buildShotPrompt(project, card, config, []), /Doug|nervous man/);
  assert.equal(P.onScreenLines(project, card).length, 0);
  assert.equal(P.videoMode(project, card, config), "motion");
  assert.ok(!P.shotIssues(project, card, config).some((i) => /Doug/.test(i.msg)), "no reference picture of Doug is asked for");
  // A shot that says nothing about who is in it still shows whoever speaks; one that names them does too.
  for (const s of [unlabelled, labelled]) {
    assert.deepEqual(D.shotCast(project, s).map((e) => e.name), ["Doug"]);
    assert.equal(P.onScreenLines(project, s).length, 1);
  }
  // Written out and read back, each shot says the same about who is in it.
  const again = B.parseJsonScript(JSON.stringify(B.toJsonScript(project)), { defaultDuration: 4 });
  assert.deepEqual(again.shots.map((s) => [s.characters, s.nobody]), [[[], true], [["Doug"], undefined], [["Doug"], undefined]]);
  // The text format's [who: none] says the same.
  const [t] = B.parseScript("SHOT: Card\n[who: none] [where: Black]\nDOUG: It's not small!", { cast: project.cast });
  assert.deepEqual([t.characters, t.nobody], [[], true]);
});

test("a title card is lettering on a plain screen: drawn as worded, with nothing of the film around it", async () => {
  const P = require("../lib/pipeline.js");
  const W = require("../lib/workflow.js");
  const S = require("../lib/staging.js");
  const { REGISTRY } = require("../lib/providers.js");
  const { mergeConfig } = require("../lib/config.js");
  const config = mergeConfig({ image: { provider: "comfyui" }, video: { provider: "comfyui" } });
  const script = {
    look: "Photorealistic live-action studio comedy, handheld documentary-style coverage.",
    characters: [{ name: "Doug", description: "A nervous man in a navy polo." }],
    locations: [{ name: "Black", noSheet: true }, { name: "Garage", description: "A converted garage." }],
    shots: [
      { title: "Card", who: [], where: "Black", framing: "wide", image: "A black screen with the words \"HE HAS ONE SMALL PROBLEM\" in bold white capitals, centered.", video: "prompt", lines: [{ speaker: "Doug", text: "It's not small!" }] },
      { title: "Garage", who: ["Doug"], where: "Garage", framing: "medium", image: "Doug sits on a futon." },
      { title: "Empty room", who: [], where: "Garage", framing: "wide", image: "The garage, empty." },
      { title: "The end", image: "A title card reading \"THE END\"." },
    ],
  };
  const project = P.newProject();
  const result = B.parseJsonScript(JSON.stringify(script), { defaultDuration: 4 });
  project.shots = result.shots;
  D.syncEntities(project, result, { overwrite: true });
  project.look = result.look;
  const [card, garage, empty, end] = project.shots;
  assert.deepEqual([card, garage, empty, end].map((s) => D.isTitleCard(project, s)), [true, false, false, true], "a place with nobody in it is still a place");

  // The request is the card as the script words it. None of this was on it before: the film's look (which
  // drew a live-action scene under the words), the framing, or "The scene takes place in Black." (which was written out on the card).
  const prompt = D.buildShotPrompt(project, card, config, []);
  assert.equal(prompt, "A black screen with the words \"HE HAS ONE SMALL PROBLEM\" in bold white capitals, centered. "
    + "A title card: a flat graphic design that is nothing but the solid background colour and the lettering, spelled exactly as quoted. The whole rest of the frame is the plain, empty background.");
  assert.doesNotMatch(prompt, /Photorealistic|handheld|takes place|Black\.|wide|Doug/);
  assert.match(D.buildShotPrompt(project, end, config, []), /^A title card reading "THE END"\. A title card: a flat graphic design/);
  // Every other shot is asked for as before.
  assert.match(D.buildShotPrompt(project, garage, config, []), /^Photorealistic live-action studio comedy.*The scene takes place in Garage/);
  assert.match(D.buildShotPrompt(project, empty, config, []), /^Photorealistic.*The scene takes place in Garage/);
  // It is not staged, and it sends no reference pictures.
  assert.deepEqual(S.needsStaging(project, [card, end]), []);
  assert.deepEqual(D.planRefs(project, card, config).refs, []);

  // It goes through the text workflow without the prompt upsampler, which would rewrite the card into a fuller scene.
  const cfg = config.image.providers.comfyui;
  const usual = W.pickImageWorkflow(cfg, 0).workflow, exact = W.pickImageWorkflow(cfg, 0, { exact: true }).workflow;
  const hasUpsampler = (wf) => Object.values(wf).some((n) => n.class_type === "ComfySwitchNode" && n.inputs.switch === true);
  assert.deepEqual([hasUpsampler(usual), hasUpsampler(exact)], [true, false]);
  assert.equal(W.pickImageWorkflow({ ...cfg, promptUpsampler: false }, 0, { exact: true }).workflow, W.pickImageWorkflow({ ...cfg, promptUpsampler: false }, 0).workflow, "nothing to leave out when it is off");
  const mine = { 1: { class_type: "X", inputs: { text: "{{prompt}}" } } };
  assert.equal(W.pickImageWorkflow({ ...cfg, workflow: mine }, 0, { exact: true }).workflow, mine, "a workflow of the user's own is used as it is");
  const asked = [];
  const real = REGISTRY.image.comfyui;
  REGISTRY.image.comfyui = async (req) => { asked.push(req); return { bytes: Uint8Array.from([1]), ext: "png" }; };
  try {
    const files = new Map();
    const io = { async writeBytes(f, b) { files.set(f, b); }, async readBytes(f) { return files.get(f); }, async exists(f) { return files.has(f); }, async writeText() {}, async readText() { return ""; }, abs: (f) => f, rootPath: "/story", root: { name: "story" } };
    await P.generateShotImage({ project, shot: card, config, io, ctx: { log() {} } });
    await P.generateShotImage({ project, shot: garage, config, io, ctx: { log() {} } });
  } finally {
    REGISTRY.image.comfyui = real;
  }
  // The card itself is no longer asked of the image model at all: the plugin draws it (see growth.check.js). Only the garage was.
  assert.deepEqual(asked.map((r) => [r.exact === true, r.prompt === D.buildShotPrompt(project, garage, config, [])]), [[false, true]]);
  assert.deepEqual([card.image.titleCard, card.image.provider, /^images\/.*_title_v1\.png$/.test(card.image.file)], [true, "title card", true]);

  // Staging: someone seen on a screen is in the screen, not also in the room.
  assert.match(S.STAGING_SYSTEM, /A character who is seen on a screen \(a TV, a monitor, a phone, a video call, a recording\) or in a picture on the wall is inside that screen or picture and nowhere else[^]*give that character no seat and no place in the room/);
});

test("what counts as a JSON script for the Script tab", () => {
  assert.equal(B.looksLikeJsonScript('{ "shots": [] }'), true);
  assert.equal(B.looksLikeJsonScript('Here you go:\n```json\n{ "shots": [] }\n```'), true);
  assert.equal(B.looksLikeJsonScript("SHOT: A\nOWEN: Hi."), false);
  assert.equal(B.looksLikeJsonScript(""), false);
});
