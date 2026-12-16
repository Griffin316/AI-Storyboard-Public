/* But / therefore: the beats of the script and their links, the "and then" links rewritten; and the
 * Assistant's box at the bottom of its chat. */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { mergeConfig } = require("../lib/config.js");
const { REGISTRY } = require("../lib/providers.js");
const Beats = require("../lib/beats.js");
const Ideas = require("../lib/ideas.js");
const U = require("../lib/util.js");
const { boot, JSDOM } = require("./panel-boot.js");

REGISTRY.tts.fake = async () => ({ bytes: U.pcmToWav(new Uint8Array(4800), 24000), ext: "wav" });

const SCRIPT = `INT. TOWER - NIGHT
MERLIN looks for his wand.
MERLIN: Where is it?

SHOT: The owl
OWL eats a mouse.

SHOT: The beard
The wand is in his beard.
MERLIN: Oh.`;
const NEW = `INT. TOWER - NIGHT
MERLIN looks for his wand.
MERLIN: Where is it?

SHOT: The owl
The OWL hoots and points a wing at Merlin's chin.

SHOT: The beard
Therefore he looks down: the wand is in his beard.
MERLIN: Oh.`;
const CHECK = { beats: [{ beat: "Merlin looks for his wand." }, { beat: "The owl eats a mouse.", link: "and then", why: "nothing to do with the wand" }, { beat: "The wand is in his beard.", link: "But", why: "it was there all along" }] };
const AFTER = { beats: [{ beat: "Merlin looks for his wand.", link: "" }, { beat: "The owl points at his chin.", link: "however", why: "the owl knows" }, { beat: "He finds the wand in his beard.", link: "so", why: "he looks where the owl points" }] };

test("beats: the links are read honestly, the ands are rewritten and the script keeps its format", async () => {
  assert.deepEqual(["But", "however", "So", "because of it", "and then", "next", ""].map(Beats.normLink), ["but", "however", "therefore", "therefore", "and", "and", ""]);
  const config = mergeConfig({ llm: { provider: "beat", providers: { beat: {} } } });
  const asked = [];
  REGISTRY.llm.beat = async (req) => { asked.push(req); return req.system === Beats.BEATS_SYSTEM ? JSON.stringify(CHECK) : "```\n" + NEW + "\n```"; };
  const r = await Beats.checkBeats({ script: SCRIPT, config, ctx: {} });
  assert.deepEqual(r.beats, [
    { text: "Merlin looks for his wand.", link: "", why: "" },
    { text: "The owl eats a mouse.", link: "and", why: "nothing to do with the wand" },
    { text: "The wand is in his beard.", link: "but", why: "it was there all along" },
  ]);
  assert.equal(r.for, Beats.scriptKey(SCRIPT));
  assert.equal(Beats.andCount(r.beats), 1);
  assert.match(asked[0].system, /"therefore": it happens because of the beat before[^]*"and": it only comes next/);
  assert.equal(asked[0].json, true);

  const out = await Beats.rewriteAnds({ script: SCRIPT, beats: r.beats, config, ctx: {} });
  assert.equal(out, NEW, "the fence is taken off");
  assert.match(asked[1].system, /never by "and then"[^]*Keep the script's format exactly/);
  assert.match(asked[1].prompt, /THE BEATS NOW:\n1\. Merlin looks for his wand\.\n2\. AND THEN The owl eats a mouse\. \(nothing to do with the wand\)\n3\. BUT The wand/);
  assert.match(asked[1].prompt, /THE LINKS TO FIX \(only "and"\):\n- beat 1 → beat 2: "Merlin looks for his wand\." AND THEN "The owl eats a mouse\."/);
  assert.match(asked[1].prompt, /THE SCRIPT:\nINT\. TOWER - NIGHT/);

  REGISTRY.llm.beat = async () => "Sure! Here it is.";
  await assert.rejects(Beats.rewriteAnds({ script: SCRIPT, beats: r.beats, config, ctx: {} }), /did not give back the whole script\. Nothing was changed/);
  REGISTRY.llm.beat = async () => JSON.stringify({ beats: [{ beat: "One thing" }] });
  await assert.rejects(Beats.checkBeats({ script: SCRIPT, config, ctx: {} }), /did not list the story's beats/);
  await assert.rejects(Beats.checkBeats({ script: "  ", config, ctx: {} }), /no script/);

  // New scripts are written to the rule.
  assert.match(Ideas.SCRIPT_SYSTEM, /Link every beat to the one before with BUT or THEREFORE, never AND THEN/);
});

test("panel: Check the beats shows the chain; Replace the ands rewrites the script and reads it again; Undo puts it back; the Assistant has a box at the bottom", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-beats-"));
  const story = path.join(tmp, "Wand");
  fs.mkdirSync(story);
  const asked = [];
  REGISTRY.llm.fake = async (req) => {
    asked.push(req);
    if (req.system === Beats.BEATS_SYSTEM) return JSON.stringify(/hoots/.test(req.prompt) ? AFTER : CHECK);
    if (req.system === Beats.REWRITE_SYSTEM) return NEW;
    return "Done: the owl is a snowy owl now.";
  };
  const b = await boot(tmp, story, { config: {
    llm: { provider: "fake" }, tts: { provider: "fake" }, image: { provider: "fake", staging: false }, video: { provider: "fake" }, score: { provider: "fake" }, premiere: { followProject: false },
  } });
  const { S, doc, click, card } = b;
  try {
    await click('[data-action="chooseFolder"]');
    await click('[data-tab="script"]');
    assert.equal(card("But / therefore"), undefined, "nothing to check without a script");
    b.type('[data-bind="project.script"]', SCRIPT);
    await click('[data-tab="script"]');
    await click('[data-action="checkBeats"]');
    assert.equal(S.errors.get("beats"), undefined);
    const beats = () => card("But / therefore");
    assert.deepEqual([...beats().querySelectorAll(".beat")].map((x) => x.textContent.replace(/\s+/g, " ").trim()), [
      "first 1. Merlin looks for his wand.", "and then 2. The owl eats a mouse. · nothing to do with the wand", "but 3. The wand is in his beard. · it was there all along",
    ]);
    assert.equal(beats().querySelectorAll(".beat.weak").length, 1, "the and-then link stands out");
    assert.match(beats().textContent, /1 “and then” link/);

    await click('[data-action="rewriteAnds"]');
    assert.equal(S.errors.get("rewrite"), undefined);
    assert.equal(S.project.script, NEW);
    assert.equal(doc.querySelector('[data-bind="project.script"]').value, NEW);
    assert.match(beats().textContent, /every link is but or therefore/);
    assert.deepEqual([...beats().querySelectorAll(".beat .link")].map((x) => x.textContent), ["first", "however", "therefore"]);

    // A change to the script: the beats are of the earlier one.
    b.type('[data-bind="project.script"]', NEW + "\nMERLIN: Ha.");
    await click('[data-tab="script"]');
    assert.match(beats().textContent, /The script has changed since these beats were read/);
    assert.equal(beats().querySelector('[data-action="rewriteAnds"]'), null);
    b.type('[data-bind="project.script"]', NEW);
    await click('[data-tab="script"]');

    await click('[data-action="undoRewrite"]');
    assert.equal(S.project.script, SCRIPT);
    assert.equal(Beats.andCount(S.project.beats.beats), 1, "the beats of the old script come back with it");
    assert.equal(doc.querySelector('[data-action="undoRewrite"]'), null);

    // The Assistant: a box at the bottom of the chat as well as the bar at the top.
    await click('[data-tab="assistant"]');
    const chat = doc.querySelector(".body #assistant-chat");
    assert.ok(chat, "a box at the bottom of the chat");
    assert.ok(doc.querySelector("#assistant-input"), "the bar at the top stays");
    chat.focus();
    chat.value = "make the owl a snowy owl";
    chat.dispatchEvent(new b.win.Event("input", { bubbles: true }));
    chat.dispatchEvent(new b.win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    assert.equal(S.assistant.transcript[0] && S.assistant.transcript[0].text, "make the owl a snowy owl", "Enter sends what was typed below");
    await b.until(() => !S.assistant.running, "the assistant finishes");
    assert.match(doc.querySelector(".body .msg.user").textContent, /make the owl a snowy owl/);
    assert.equal(doc.querySelector("#assistant-chat").value, "", "the box is emptied");
    assert.match(doc.querySelector("#assistant-chat").placeholder, /^Reply/);
  } finally { b.close(); }
});

test("panel: when the conversation no longer fits the local model, the request goes again on its own and is answered", { skip: !JSDOM && "jsdom not installed" }, async () => {
  REGISTRY.image.fake = async () => ({ bytes: Uint8Array.from([1]), ext: "png" });
  REGISTRY.video.fake = async () => ({ bytes: Uint8Array.from([2]), ext: "mp4" });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-fresh-"));
  const story = path.join(tmp, "Alley");
  fs.mkdirSync(story);
  const b = await boot(tmp, story, { config: {
    llm: { provider: "ollama" }, tts: { provider: "fake" }, image: { provider: "fake", staging: false }, video: { provider: "fake" }, score: { provider: "fake" }, premiere: { followProject: false },
  } });
  const { S } = b;
  const { response } = require("./helpers.js");
  const asked = [];
  b.host.fetch = async (url, init = {}) => {
    if (/\/api\/chat/.test(url)) {
      const body = JSON.parse(init.body);
      const users = body.messages.filter((m) => m.role === "user").length;
      asked.push(users);
      return response(users > 1 ? { message: { content: "" }, done_reason: "length", done: true } : { message: { role: "assistant", content: "Added shot 28: Milo finds out it's legal." }, done_reason: "stop", done: true });
    }
    return response({ models: [] });
  };
  try {
    await b.click('[data-action="chooseFolder"]');
    // A long conversation before this request.
    S.assistant.history.push({ role: "user", text: "earlier" }, { role: "assistant", text: "earlier answer" });
    S.assistant.transcript.push({ kind: "user", text: "earlier" }, { kind: "assistant", text: "earlier answer" });
    b.type("#assistant-input", "Add shot where Milo finds out it's legal");
    await b.click('[data-action="ask"]');
    await b.until(() => !S.assistant.running, "the assistant is done");
    const t = S.assistant.transcript.map((m) => `${m.kind}: ${m.text}`);
    assert.deepEqual(t.slice(2), [
      "user: Add shot where Milo finds out it's legal",
      "decision: The conversation was too long for the text model, so this request starts a fresh one (the story is unchanged).",
      "assistant: Added shot 28: Milo finds out it's legal.",
    ], "asked once in the chat, answered once");
    assert.equal(asked.at(-1), 1, "the fresh request carries only itself");
    assert.equal(S.assistant.history.filter((m) => m.role === "user").length, 1);
  } finally { b.close(); }
});
