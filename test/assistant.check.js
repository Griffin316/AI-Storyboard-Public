const test = require("node:test");
const assert = require("node:assert/strict");
const { mergeConfig } = require("../lib/config.js");
const { runAgent, trimHistory } = require("../lib/agent.js");
const { createTools, systemPrompt } = require("../lib/assistant.js");
const B = require("../lib/breakdown.js");
const P = require("../lib/pipeline.js");
const D = require("../lib/design.js");
const { response, mockFetch } = require("./helpers.js");

function fixture() {
  const config = mergeConfig(null);
  const project = P.newProject("Wand");
  project.script = `INT. TOWER - NIGHT
MERLIN reads.
MERLIN: Where is my wand?
OWL: Hoo.
EXT. FOREST - DAWN
Trees sway.`;
  project.shots = B.parseScript(project.script);
  D.syncEntities(project);
  const calls = { confirm: [], generate: [], sheets: [], cut: [], saved: 0 };
  let approve = true;
  const app = {
    project: () => project, config: () => config,
    save: () => calls.saved++, saveConfig() {}, log() {},
    confirm: async (m) => { calls.confirm.push(m); return approve; },
    generate: async (kind, items, takes = 1) => { calls.generate.push([kind, items, takes]); return { done: items.length * takes, failed: 0 }; },
    generateSheets: async (list, ents) => { calls.sheets.push([list, ents.map((e) => e.name)]); return { done: ents.length, failed: 0 }; },
    syncAnimatic: async () => "Created “Wand – Animatic v1”",
    readCut: async () => { calls.cut.push("read"); project.cut = { name: "Wand – Animatic v1" }; return "Locked to “Wand – Animatic v1”: 2 shot(s)"; },
    fillCut: async () => { calls.cut.push("fill"); return "Updated “Wand – Animatic v1”: 1 clip(s) replaced in place"; },
    unlockCut: () => { calls.cut.push("unlock"); project.cut = null; },
    breakdown: async (method, mode) => `${method}/${mode}`,
    makeFilm: async () => { calls.film = (calls.film || 0) + 1; return { result: "Make film finished: 2 shots" }; },
  };
  const tools = createTools(app);
  const call = (name, args = {}) => tools.find((t) => t.name === name).run(args);
  return { config, project, calls, call, tools, setApprove: (v) => { approve = v; } };
}

test("Gemini loop: function call → tool → functionResponse; thought signatures echoed verbatim", async () => {
  const { config, project, tools } = fixture();
  const sig = "c2lnbmF0dXJl";
  let n = 0;
  const fetch = mockFetch([[":generateContent", () => (++n === 1
    ? response({ candidates: [{ content: { role: "model", parts: [
        { text: "thinking", thought: true },
        { functionCall: { id: "fc1", name: "update_shots", args: { edits: [{ shot: 2, framing: "wide, drone pull-back" }] } }, thoughtSignature: sig },
      ] } }] })
    : response({ candidates: [{ content: { role: "model", parts: [{ text: "Shot 2 is now a wide drone pull-back." }] } }] }))]]);
  const events = [];
  const history = [];
  const text = await runAgent({
    providerName: "gemini", cfg: config.llm.providers.gemini,
    ctx: { fetch, secret: async () => "k" }, tools, history,
    userText: "make shot 2 a wide drone shot", system: () => systemPrompt(project, config),
    onEvent: (e) => events.push(e),
  });
  assert.equal(text, "Shot 2 is now a wide drone pull-back.");
  assert.equal(project.shots[1].framing, "wide, drone pull-back");
  assert.deepEqual(events.map((e) => e.type), ["tool", "text"]);

  const first = JSON.parse(fetch.calls[0].init.body);
  assert.match(first.systemInstruction.parts[0].text, /Current project: .*"shots":2/);
  const decl = first.tools[0].functionDeclarations;
  assert.ok(decl.find((d) => d.name === "update_shots").parameters.properties.edits);
  assert.equal(decl.find((d) => d.name === "get_overview").parameters, undefined, "no empty OBJECT schemas");
  assert.equal(first.toolConfig.functionCallingConfig.mode, "AUTO");

  const second = JSON.parse(fetch.calls[1].init.body).contents;
  assert.deepEqual(second.map((c) => c.role), ["user", "model", "user"]);
  assert.equal(second[1].parts[1].thoughtSignature, sig, "signature returned untouched");
  const fr = second[2].parts[0].functionResponse;
  assert.deepEqual([fr.name, fr.id], ["update_shots", "fc1"]);
  assert.deepEqual(JSON.parse(fr.response.result), { updated: [2] });
});

test("OpenAI-compatible loop: tool_calls and tool messages", async () => {
  const { config, project, tools } = fixture();
  let n = 0;
  const fetch = mockFetch([["/chat/completions", () => (++n === 1
    ? response({ choices: [{ message: { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "get_shot", arguments: '{"shot":1}' } }] } }] })
    : response({ choices: [{ message: { content: "Shot 1 has 2 lines." } }] }))]]);
  const text = await runAgent({ providerName: "openai", cfg: config.llm.providers.openai, ctx: { fetch, secret: async () => "" }, tools, history: [], userText: "what's in shot 1", system: "sys" });
  assert.equal(text, "Shot 1 has 2 lines.");
  const msgs = JSON.parse(fetch.calls[1].init.body).messages;
  assert.deepEqual(msgs.map((m) => m.role), ["system", "user", "assistant", "tool"]);
  assert.equal(msgs[2].tool_calls[0].function.name, "get_shot");
  assert.equal(msgs[3].tool_call_id, "c1");
  assert.equal(JSON.parse(msgs[3].content).lines.length, 2);
  assert.equal(JSON.parse(fetch.calls[0].init.body).tools[0].type, "function");
});

test("loop handles unknown tools, tool errors, stop and step limit", async () => {
  const { config, tools } = fixture();
  const fetch = mockFetch([[":generateContent", () => response({ candidates: [{ content: { role: "model", parts: [
    { functionCall: { name: "nope", args: {} } }, { functionCall: { name: "get_shot", args: { shot: 99 } } },
  ] } }] })]]);
  const events = [];
  await runAgent({ providerName: "gemini", cfg: config.llm.providers.gemini, ctx: { fetch, secret: async () => "k" }, tools, history: [], userText: "x", system: "s", maxSteps: 2, onEvent: (e) => events.push(e) });
  assert.match(events[0].result.error, /Unknown tool nope/);
  assert.match(events[1].result.error, /no shot 99/);
  assert.equal(events.at(-1).type, "stopped");
  assert.equal(fetch.calls.length, 2);
  await assert.rejects(runAgent({ providerName: "comfyui", cfg: {}, ctx: {}, tools, history: [], userText: "x", system: "s" }), /supports LLM providers/);
});

test("edit tools: shots, lines (audio kept), add/move/delete, labels sync entities", async () => {
  const { project, call, calls } = fixture();
  project.shots[0].lines[0].audio = { file: "audio/a.wav", duration: 1, key: "k", version: 1 };
  const r = call("set_shot_lines", { shot: 1, lines: [
    { speaker: "Merlin", text: "Where is my wand?", direction: "panicked" },
    { speaker: "Cat", text: "Under you." },
  ] });
  assert.deepEqual(r, { shot: 1, lines: 2, keptAudio: 1 });
  assert.equal(project.shots[0].lines[0].direction, "panicked");
  assert.ok(D.findEntity(project.cast, "Cat"), "new speaker added to cast");

  call("update_shots", { edits: [{ shot: 2, characters: ["Merlin", "Narrator"], location: "Enchanted Forest", action: "Merlin walks." }] });
  assert.deepEqual(project.shots[1].characters, ["Merlin"]);
  assert.equal(project.shots[1].description, "Merlin walks.");
  assert.ok(D.findEntity(project.locations, "Enchanted Forest"));

  assert.deepEqual(call("add_shot", { after: 1, title: "Owl reacts", characters: ["Owl"], location: "Tower", lines: [{ speaker: "Owl", text: "Hoo hoo." }] }), { added: 2 });
  assert.equal(project.shots[1].imagePrompt, "Owl reacts");
  assert.deepEqual(call("move_shot", { shot: 2, to: 3 }), { moved: 2, to: 3 });
  assert.equal(project.shots[2].title, "Owl reacts");
  call("delete_shots", { shots: [3] });
  assert.equal(project.shots.length, 2);
  assert.throws(() => call("get_shot", { shot: 5 }), /no shot 5 \(there are 2\)/);
  assert.ok(calls.saved >= 5);
});

test("entity tools: upsert, rename propagates to shots and lines, approve sheet", () => {
  const { project, config, call } = fixture();
  assert.deepEqual(call("update_entity", { kind: "character", name: "Owl", newName: "Snowy", description: "white snowy owl", voice: "Leda", traits: { palette: "white, gold eyes" } }), { updated: "Snowy" });
  const owl = D.findEntity(project.cast, "Snowy");
  assert.equal(owl.voices[config.tts.provider], "Leda");
  assert.equal(owl.traits.palette, "white, gold eyes");
  assert.deepEqual(project.shots[0].characters, ["Merlin", "Snowy"]);
  assert.equal(project.shots[0].lines[1].speaker, "Snowy");
  assert.deepEqual(call("update_entity", { kind: "location", name: "Cave", description: "damp" }), { created: "Cave" });
  call("update_entity", { kind: "location", name: "Tower", newName: "Spire" });
  assert.equal(project.shots[0].location, "Spire");
  owl.sheets = [{ file: "sheets/a_v1.png", version: 1 }, { file: "sheets/a_v2.png", version: 2 }];
  call("approve_sheet", { kind: "character", name: "snowy", version: 2 });
  assert.equal(owl.approvedSheet, "sheets/a_v2.png");
  assert.throws(() => call("approve_sheet", { kind: "character", name: "Snowy", version: 9 }), /no sheet v9/);
  const ents = call("list_entities", { kind: "character" });
  assert.equal(ents.find((e) => e.name === "Snowy").sheets[1], "v2 (approved)");
});

test("settings tools: typed updates, secrets and workflows are off limits", () => {
  const { config, call } = fixture();
  assert.deepEqual(call("update_setting", { path: "video.providers.comfyui.maxSeconds", value: "8" }), { path: "video.providers.comfyui.maxSeconds", from: 10, to: 8 });
  assert.equal(config.video.providers.comfyui.maxSeconds, 8);
  call("update_setting", { path: "image.providers.gemini.usePreviousShot", value: "yes" });
  assert.equal(config.image.providers.gemini.usePreviousShot, true);
  call("update_setting", { path: "image.stylePrompt", value: "Watercolour" });
  assert.equal(config.image.stylePrompt, "Watercolour");
  assert.throws(() => call("update_setting", { path: "tts.providers.gemini.apiKeySecret", value: "x" }), /API keys/);
  assert.throws(() => call("update_setting", { path: "video.providers.comfyui.workflow", value: "{}" }), /Workflows/);
  assert.throws(() => call("update_setting", { path: "video.nope", value: "1" }), /Unknown setting/);
  assert.throws(() => call("update_setting", { path: "video.fps", value: "fast" }), /needs a number/);
  config.video.providers.comfyui.workflow = { 1: {} };
  assert.equal(call("get_settings", { section: "video" }).video.providers.comfyui.workflow, "(loaded)");
});

test("costly tools ask first; declined means nothing runs", async () => {
  const { project, call, calls, setApprove } = fixture();
  setApprove(false);
  assert.deepEqual(await call("generate_voices", {}), { declined: true });
  assert.equal(calls.generate.length, 0);
  assert.match(calls.confirm[0], /Generate 2 voice clip\(s\) with gemini\?/);

  setApprove(true);
  const r = await call("generate_voices", { shots: [1] });
  assert.deepEqual(r, { done: 2, failed: 0 });
  assert.equal(calls.generate[0][0], "tts");
  project.shots[0].lines.forEach((l) => { l.audio = { key: P.audioKey(project, l, mergeConfig(null)), version: 1 }; });
  assert.match((await call("generate_voices", { shots: [1] })).nothingToDo, /up to date/);
  assert.deepEqual(await call("generate_voices", { shots: [1], regenerate: true }), { done: 2, failed: 0 });

  assert.match((await call("animate_shots", {})).nothingToDo, /up to date/, "no stills yet → nothing to animate");
  await call("generate_images", { shots: [2] });
  assert.equal(calls.generate.at(-1)[1][0].shot, project.shots[1]);

  assert.deepEqual(await call("generate_sheets", { kind: "character" }), { done: 2, failed: 0 });
  assert.deepEqual(calls.sheets[0], ["cast", ["Merlin", "Owl"]], "narrator never gets a sheet");
  assert.match(calls.confirm.at(-1), /Generate 2 character sheet\(s\) \(Merlin, Owl\)/);
  assert.deepEqual(await call("sync_animatic"), { result: "Created “Wand – Animatic v1”" });

  project.shots[0].lines[0].audio = { file: "x" };
  setApprove(false);
  assert.deepEqual(await call("break_down_script", { method: "ai" }), { declined: true }, "replacing shots with media asks first");
  setApprove(true);
  assert.deepEqual(await call("break_down_script", { method: "rules", mode: "append", script: "New text" }), { result: "rules/append" });
  assert.equal(project.script, "New text");
});

test("fit_to_limits and overview", () => {
  const { project, call } = fixture();
  project.shots[0].duration = 25;
  const ov = call("get_overview");
  assert.ok(ov.shotsWithWarnings.includes(1));
  assert.deepEqual(ov.limits.clipSeconds, "2-10");
  assert.ok(call("get_shot", { shot: 1 }).warnings.some((w) => /at most 10s per clip/.test(w)));
  const r = call("fit_to_limits", {});
  assert.ok(r.addedShots >= 2);
  const tooLong = call("list_shots", {}).filter((s) => (s.warnings || []).some((w) => /per clip/.test(w)));
  assert.deepEqual(tooLong, []);
  assert.equal(call("list_shots", { from: 2, to: 3 }).length, 2);
});

test("trimHistory drops whole commands from the front", () => {
  const h = [];
  for (let i = 0; i < 10; i++) h.push({ role: "user", text: `u${i}` }, { role: "assistant", text: "a", calls: [] });
  trimHistory(h, 7);
  assert.ok(h.length <= 7);
  assert.equal(h[0].role, "user");
  assert.equal(h.at(-2).text, "u9");
});

test("takes, video mode and locked-cut tools", async () => {
  const { project, config, call, calls, setApprove } = fixture();
  const shot = project.shots[0];
  shot.image = { file: "images/a2.png", version: 2, key: "k" };
  shot.imageTakes = [{ file: "images/a1.png", version: 1, seed: 7 }, shot.image];
  shot.lines[0].audioTakes = [{ file: "audio/l1.wav", version: 1 }, { file: "audio/l2.wav", version: 2 }];
  shot.lines[0].audio = shot.lines[0].audioTakes[1];

  assert.deepEqual(call("list_takes", { shot: 1 }).image, [{ version: 1, selected: false, seed: 7 }, { version: 2, selected: true }]);
  assert.deepEqual(call("select_take", { shot: 1, kind: "image", version: 1 }), { selected: "image v1", shot: 1 });
  assert.equal(shot.image.file, "images/a1.png");
  call("select_take", { shot: 1, kind: "voice", version: 1, line: 1 });
  assert.equal(shot.lines[0].audio.file, "audio/l1.wav");
  assert.throws(() => call("select_take", { shot: 1, kind: "video", version: 3 }), /No video take v3 \(available: none\)/);
  assert.match(call("get_shot", { shot: 1 }).image, /^v1 .*of 2 take\(s\)$/);

  // Asking for several takes regenerates even when the shot is up to date, and asks once for the total.
  shot.image.key = require("../lib/pipeline.js").imageKey(project, shot, config);
  assert.match((await call("generate_images", { shots: [1] })).nothingToDo, /up to date/);
  assert.deepEqual(await call("generate_images", { shots: [1], takes: 3 }), { done: 3, failed: 0 });
  assert.match(calls.confirm.at(-1), /Generate 3 image\(s\)/);
  assert.equal(calls.generate.at(-1)[2], 3);

  call("update_shots", { edits: [{ shot: 1, videoMode: "motion" }] });
  assert.equal(shot.videoMode, "motion");
  assert.equal(call("get_shot", { shot: 1 }).videoMode, "motion");

  await assert.rejects(async () => call("fill_cut"), /No locked cut: read_cut first/);
  assert.match((await call("read_cut")).result, /Locked to/);
  assert.equal(call("get_overview").lockedCut, "Wand – Animatic v1");
  setApprove(false);
  assert.deepEqual(await call("fill_cut"), { declined: true });
  setApprove(true);
  assert.match((await call("fill_cut")).result, /replaced in place/);
  assert.deepEqual(call("unlock_cut"), { unlocked: true });
  assert.deepEqual(calls.cut, ["read", "fill", "unlock"]);

  assert.match(systemPrompt(project, config, [2]), /currently shot\(s\) 2/);
  assert.match(systemPrompt(project, config), /none are selected right now/);
});

test("Claude loop: tool_use → one user message of tool_results; Claude's turns echoed unchanged; cached instructions", async () => {
  const { config, project, tools } = fixture();
  config.llm.provider = "anthropic";
  const thinking = { type: "thinking", thinking: "", signature: "c2lnbmVk" };
  let n = 0;
  const fetch = mockFetch([["/v1/messages", () => (++n === 1
    ? response({ role: "assistant", stop_reason: "tool_use", content: [
        thinking,
        { type: "text", text: "Updating both." },
        { type: "tool_use", id: "toolu_1", name: "update_shots", input: { edits: [{ shot: 2, framing: "wide" }] } },
        { type: "tool_use", id: "toolu_2", name: "get_shot", input: { shot: 99 } },
      ] })
    : response({ role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Shot 2 is wide; there is no shot 99." }] }))]]);
  const history = [];
  const events = [];
  const text = await runAgent({
    providerName: "anthropic", cfg: config.llm.providers.anthropic,
    ctx: { fetch, secret: async () => "sk-ant" }, tools, history,
    userText: "make shot 2 wide and show shot 99", system: () => systemPrompt(project, config),
    onEvent: (e) => events.push(e),
  });
  assert.equal(text, "Shot 2 is wide; there is no shot 99.");
  assert.equal(project.shots[1].framing, "wide");
  assert.deepEqual(events.map((e) => e.type), ["text", "tool", "tool", "text"]);

  const first = JSON.parse(fetch.calls[0].init.body);
  assert.equal(first.model, "claude-opus-5-5");
  assert.ok(!("tool_choice" in first), "tool choice stays automatic (forcing a tool is rejected on current models)");
  assert.deepEqual(Object.keys(first.tools[0]).sort(), ["description", "input_schema", "name"]);
  assert.equal(first.tools.find((t) => t.name === "get_overview").input_schema.type, "object");
  assert.equal(first.system.length, 2);
  assert.deepEqual(first.system[0].cache_control, { type: "ephemeral" });
  assert.match(first.system[0].text, /You are the assistant inside "AI Storyboard"/);
  assert.doesNotMatch(first.system[0].text, /Current project:/, "the changing project snapshot sits after the cache breakpoint");
  assert.match(first.system[1].text, /^Current project: \{/);

  const second = JSON.parse(fetch.calls[1].init.body).messages;
  assert.deepEqual(second.map((m) => m.role), ["user", "assistant", "user"]);
  assert.deepEqual(second[1].content[0], thinking, "thinking block returned untouched");
  assert.equal(second[1].content.length, 4);
  assert.deepEqual(second[2].content.map((b) => [b.type, b.tool_use_id, !!b.is_error]), [["tool_result", "toolu_1", false], ["tool_result", "toolu_2", true]], "both results in a single message, the failure flagged");
  assert.deepEqual(JSON.parse(second[2].content[0].content), { updated: [2] });
});

test("switching the text model mid-conversation: earlier turns are rebuilt for the new provider", () => {
  const { toAnthropic, toGemini } = require("../lib/agent.js");
  const history = [
    { role: "user", text: "make shot 1 wide" },
    { role: "assistant", text: "", calls: [{ name: "update_shots", args: { edits: [] } }], raw: { role: "model", parts: [{ functionCall: { name: "update_shots", args: {} }, thoughtSignature: "g" }] }, rawProvider: "gemini" },
    { role: "tool", results: [{ name: "update_shots", result: { updated: [1] } }] },
    { role: "assistant", text: "Done.", calls: [], raw: { role: "assistant", content: [{ type: "text", text: "Done." }] }, rawProvider: "anthropic" },
  ];
  const a = toAnthropic(history);
  assert.deepEqual(a[1], { role: "assistant", content: [{ type: "tool_use", id: "toolu_local_1_0", name: "update_shots", input: { edits: [] } }] }, "a Gemini turn becomes Claude blocks with an invented id");
  assert.equal(a[2].content[0].tool_use_id, "toolu_local_1_0", "…and its result points at the same id");
  assert.deepEqual(a[3], history[3].raw, "Claude's own turn is passed back as received");
  const g = toGemini(history);
  assert.deepEqual(g[1], history[1].raw, "Gemini's own turn keeps its thought signature");
  assert.deepEqual(g[3], { role: "model", parts: [{ text: "Done." }] }, "a Claude turn is rebuilt for Gemini, not sent raw");
});

test("Ollama loop: object arguments, one tool message per result, the model's turn echoed with its thinking", async () => {
  require("../lib/providers.js").resetOllamaRoom(); // each test starts with the contexts unknown
  const { config, project, tools } = fixture();
  let n = 0;
  const first = { role: "assistant", content: "", thinking: "two edits", tool_calls: [
    { function: { index: 0, name: "update_shots", arguments: { edits: [{ shot: 2, framing: "wide" }] } } },
    { function: { index: 1, name: "get_shot", arguments: "{\"shot\":1}" } }, // some models return a JSON string
  ] };
  const fetch = mockFetch([["/api/chat", () => (++n === 1
    ? response({ message: first, done: true, done_reason: "stop", prompt_eval_count: 4000 })
    : response({ message: { role: "assistant", content: "Shot 2 is wide." }, done: true, done_reason: "stop", prompt_eval_count: 4300 }))], ["/api/ps", () => response({ models: [] })]]);
  const chats = () => fetch.calls.filter((c) => /\/api\/chat/.test(c.url));
  const cfg = mergeConfig({ llm: { provider: "ollama" } }).llm.providers.ollama;
  const history = [];
  const text = await runAgent({ providerName: "ollama", cfg, ctx: { fetch, secret: async () => "", log() {} }, tools, history, userText: "make shot 2 wide", system: () => systemPrompt(project, config) });
  assert.equal(text, "Shot 2 is wide.");
  assert.equal(project.shots[1].framing, "wide");

  const req1 = JSON.parse(chats()[0].init.body);
  // The context is what the request needs (the tools, the instructions, room for the reply), from 16K up.
  const { estimateTokens } = require("../lib/providers.js");
  assert.deepEqual([req1.stream, req1.options.num_ctx], [false, Math.max(16384, 2 ** Math.ceil(Math.log2(estimateTokens(req1, cfg))))]);
  assert.deepEqual(Object.keys(req1.tools[0]), ["type", "function"]);
  assert.deepEqual([req1.tools[0].type, typeof req1.tools[0].function.parameters], ["function", "object"]);
  assert.equal(req1.messages[0].role, "system");

  const msgs = JSON.parse(chats()[1].init.body).messages;
  assert.deepEqual(msgs.map((m) => m.role), ["system", "user", "assistant", "tool", "tool"]);
  assert.deepEqual(msgs[2], first, "assistant turn sent back as received");
  assert.deepEqual([msgs[3].tool_name, JSON.parse(msgs[3].content)], ["update_shots", { updated: [2] }]);
  assert.equal(msgs[4].tool_name, "get_shot");
  assert.equal(JSON.parse(msgs[4].content).shot, 1, "string arguments were parsed");

  // A turn from another provider is rebuilt in Ollama's shape.
  const { toOllama } = require("../lib/agent.js");
  const rebuilt = toOllama([{ role: "assistant", text: "ok", calls: [{ id: "toolu_1", name: "get_overview", args: {} }], raw: { role: "assistant", content: [] }, rawProvider: "anthropic" }], "sys");
  assert.deepEqual(rebuilt[1], { role: "assistant", content: "ok", tool_calls: [{ type: "function", function: { index: 0, name: "get_overview", arguments: {} } }] });
});

test("the look of the film: set_look starts a new version, make_film makes it; the default style is not the story's look", async () => {
  const f = fixture();
  f.project.look = "Photorealistic live-action film photography.";
  const merlin = D.findEntity(f.project.cast, "Merlin");
  merlin.sheets.push({ file: "sheets/merlin.png", version: 1, single: true, look: D.lookTag(f.project.look) });
  merlin.approvedSheet = "sheets/merlin.png";

  // The instructions say how a restyle is done, and show the look in force.
  const sys = systemPrompt(f.project, f.config);
  assert.match(sys, /The look of the film[^]*set with set_look\. Never try to restyle a film by rewriting character or shot descriptions/);
  assert.match(sys, /"look":"Photorealistic live-action film photography\."/);
  assert.match(sys, /"Merlin \(sheet\)"/);

  // Changing the default style does not restyle a story that has its own look: the tool says so.
  const r = f.call("update_setting", { path: "image.stylePrompt", value: "Raunchy cartoon" });
  assert.match(r.note, /This story has its own look, which takes precedence[^]*Use set_look/);
  assert.equal(f.project.look, "Photorealistic live-action film photography.");

  // set_look changes the story's look; what was made before stays known under its own look.
  const before = D.lookTag(f.project.look);
  const set = f.call("set_look", { look: "Raunchy adult 2D cartoon: bold black outlines, flat saturated colours." });
  assert.equal(f.project.look, "Raunchy adult 2D cartoon: bold black outlines, flat saturated colours.");
  assert.deepEqual([set.from, set.to], ["Photorealistic live-action film photography.", f.project.look]);
  assert.equal(f.project.looks[before], "Photorealistic live-action film photography.");
  assert.deepEqual(set.toMake.characterSheets, f.project.cast.filter((e) => e.name !== P.NARRATOR).length, "every character needs a reference in the new look, Merlin too");
  assert.match(set.next, /make_film makes the new look's reference pictures/);
  assert.ok(f.calls.saved > 0);
  assert.deepEqual(f.call("set_look", { look: "  raunchy adult 2D cartoon:  bold black outlines, flat saturated colours. " }), { unchanged: "the film already has this look" });
  assert.throws(() => f.call("set_look", { look: " " }), /empty/);
  assert.doesNotMatch(systemPrompt(f.project, f.config), /"Merlin \(sheet\)"/, "his portrait is of the other look");

  // generate_sheets: missing means none in this look.
  await f.call("generate_sheets", { kind: "character" });
  assert.ok(f.calls.sheets[0][1].includes("Merlin"));

  // make_film asks first, then runs every step.
  f.setApprove(false);
  assert.deepEqual(await f.call("make_film"), { declined: true });
  assert.equal(f.calls.film, undefined);
  f.setApprove(true);
  assert.deepEqual(await f.call("make_film"), { result: "Make film finished: 2 shots" });
  assert.match(f.calls.confirm[f.calls.confirm.length - 1], /^Make film: /);
  assert.equal(f.calls.film, 1);
});

test("YouTube: write_youtube_text hands over to the panel; draw_thumbnail sets the fields, checks the cast and asks first", async () => {
  const f = fixture();
  const names = f.tools.map((t) => t.name);
  assert.ok(names.includes("write_youtube_text") && names.includes("draw_thumbnail"));
  assert.equal(f.tools.find((t) => t.name === "draw_thumbnail").costly, true);

  // Without the panel's side there is nothing to call.
  await assert.rejects(() => f.call("write_youtube_text"), /Publish tab is not available/);
  await assert.rejects(() => f.call("draw_thumbnail", { shows: "Merlin looks under the desk." }), /Publish tab is not available/);
});

test("YouTube: draw_thumbnail with the panel's side", async () => {
  const f = fixture();
  const drawn = [];
  let approve = true;
  // The panel's side, as main.js gives it.
  const tools = createTools({
    project: () => f.project, config: () => f.config, save() {}, saveConfig() {}, log() {},
    confirm: async () => approve,
    writePublish: async () => ({ title: "Where Is My Wand?" }),
    drawThumbnail: async (n) => { drawn.push(n); return { file: "/story/publish/thumbnail_v1.jpg", take: 1 }; },
  });
  const call = (name, args = {}) => tools.find((t) => t.name === name).run(args);
  assert.deepEqual(await call("write_youtube_text"), { title: "Where Is My Wand?" });

  // Nothing to draw yet.
  await assert.rejects(() => call("draw_thumbnail"), /Say what the thumbnail shows/);
  // A name that is not in the cast is refused, with the cast in the answer.
  await assert.rejects(() => call("draw_thumbnail", { shows: "A wizard.", who: ["Gandalf"] }), /Not in the cast: Gandalf[^]*MERLIN/i);

  const out = await call("draw_thumbnail", { words: "WHERE IS IT", shows: "Merlin stares at the empty wand stand.", who: ["merlin"], takes: 9 });
  assert.deepEqual(out, { file: "/story/publish/thumbnail_v1.jpg", take: 1 });
  assert.deepEqual(drawn, [4], "at most four takes at once");
  const p = f.project.publish;
  assert.equal(p.thumbText, "WHERE IS IT");
  assert.equal(p.thumbConcept, "Merlin stares at the empty wand stand.");
  assert.equal(p.thumbWho.length, 1);
  assert.match(p.thumbWho[0], /^merlin$/i, "the name as the cast spells it");

  // Declined: nothing is drawn.
  approve = false;
  assert.deepEqual(await call("draw_thumbnail"), { declined: true });
  assert.deepEqual(drawn, [4]);
});

test("YouTube: render_film and upload_to_youtube ask first; uploading needs a channel the user connected and a film", async () => {
  const f = fixture();
  let approve = true, yt = { connected: false, channel: "", privacy: "private", hasVideo: false };
  const done = [];
  const tools = createTools({
    project: () => f.project, config: () => f.config, save() {}, saveConfig() {}, log() {},
    confirm: async (m) => { done.push(`ask: ${m}`); return approve; },
    renderFilm: async () => { done.push("render"); yt.hasVideo = true; return { file: "/story/publish/Wand v1.mp4", megabytes: 300 }; },
    youtube: () => yt,
    uploadYouTube: async () => { done.push("upload"); return { url: "https://youtu.be/vid-1", privacy: "private" }; },
  });
  const call = (name, args = {}) => tools.find((t) => t.name === name).run(args);
  for (const name of ["render_film", "upload_to_youtube"]) assert.equal(tools.find((t) => t.name === name).costly, true, `${name} is asked about first`);

  // The assistant cannot sign in for the user: it says where that is done.
  await assert.rejects(() => call("upload_to_youtube"), /No YouTube channel is connected[^]*Publish tab/);
  yt = { ...yt, connected: true, channel: "Example Films" };
  await assert.rejects(() => call("upload_to_youtube"), /no rendered film yet: call render_film first/);
  assert.deepEqual(done, [], "nothing was asked or done yet");

  assert.deepEqual(await call("render_film"), { file: "/story/publish/Wand v1.mp4", megabytes: 300 });
  f.project.publish = { title: "Where Is My Wand?" };
  assert.deepEqual(await call("upload_to_youtube"), { url: "https://youtu.be/vid-1", privacy: "private" });
  assert.deepEqual(done, ["ask: Render the open sequence in Premiere? Premiere is busy until it is done.", "render", "ask: Upload “Where Is My Wand?” to Example Films as private?", "upload"]);

  approve = false;
  assert.deepEqual(await call("upload_to_youtube"), { declined: true });
  assert.deepEqual(await call("render_film"), { declined: true });
  assert.equal(done.filter((d) => d === "upload" || d === "render").length, 2, "declined: nothing more was done");
  assert.match(systemPrompt(f.project, f.config, []), /upload_to_youtube sends it to the user's channel[^]*Upload only when the user asks/);
});

test("ideas and the Short: find_ideas, use_idea (asks before replacing a script that has shots) and make_short (asks first)", async () => {
  const f = fixture();
  let approve = true;
  const done = [];
  const tools = createTools({
    project: () => f.project, config: () => f.config, save() {}, saveConfig() {}, log() {},
    confirm: async (m) => { done.push(`ask: ${m}`); return approve; },
    findIdeas: async (brief) => { done.push(`ideas: ${brief}`); return { ideas: [{ number: 1, title: "Owl Court" }] }; },
    useIdea: async (n) => { done.push(`use ${n}`); return { title: "Owl Court" }; },
    makeShort: async () => { done.push("short"); return { file: "/story/publish/Wand Short v1.mp4", shots: "1-2" }; },
  });
  const call = (name, args = {}) => tools.find((t) => t.name === name).run(args);
  assert.deepEqual(await call("find_ideas", { brief: "owls" }), { ideas: [{ number: 1, title: "Owl Court" }] });
  // The story has shots: another script is not put in its place without a yes.
  approve = false;
  assert.deepEqual(await call("use_idea", { number: 1 }), { declined: true });
  approve = true;
  assert.deepEqual(await call("use_idea", { number: 1 }), { title: "Owl Court" });
  assert.equal(tools.find((t) => t.name === "make_short").costly, true);
  assert.deepEqual(await call("make_short"), { file: "/story/publish/Wand Short v1.mp4", shots: "1-2" });
  approve = false;
  assert.deepEqual(await call("make_short"), { declined: true });
  assert.deepEqual(done.filter((d) => !d.startsWith("ask")), ["ideas: owls", "use 1", "short"]);
  assert.match(done[1], /^ask: Replace this story's script with idea 1\? Its \d+ shots stay/);
  // An empty story has nothing to cut a Short from.
  const empty = createTools({ project: () => ({ shots: [], cast: [], locations: [] }), config: () => f.config, save() {}, log() {}, confirm: async () => true, makeShort: async () => ({}) });
  await assert.rejects(() => empty.find((t) => t.name === "make_short").run({}), /no shots yet/);
  assert.match(systemPrompt(f.project, f.config, []), /find_ideas proposes five films[^]*make_short cuts its vertical Short[^]*Music is instrumental unless the user asks for a song/);
});

test("score tools: the assistant reads the cues, assigns one to a run of shots, rewrites it, and generates it after asking", async () => {
  const Score = require("../lib/score.js");
  const { project, calls, call, tools } = fixture();
  assert.equal(project.shots.length, 2);
  const generated = [];
  const app = { project: () => project, config: () => mergeConfig(null), save: () => calls.saved++, confirm: async (m) => { calls.confirm.push(m); return true; },
    spotScore: async (replace) => ({ spotted: true, replace }), generateCues: async (cues, takes) => { generated.push([cues.map((c) => c.title), takes]); return { done: cues.length, failed: 0 }; } };
  const t = createTools(app);
  const run = async (name, args = {}) => t.find((x) => x.name === name).run(args);
  for (const n of ["list_cues", "add_cue", "update_cue", "delete_cues", "spot_score", "generate_score"]) assert.ok(tools.some((x) => x.name === n), n);

  assert.deepEqual(await run("list_cues"), { shots: 2, cues: [] });
  const added = await run("add_cue", { kind: "music", prompt: "slow surf rock", title: "The Alley theme", from: 1, to: 2, bpm: 90, key: "e minor" });
  assert.deepEqual(added, { added: 1, kind: "music", from: 1, to: 2 });
  const fx = await run("add_cue", { kind: "sfx", prompt: "a door slams", from: 2, at: 1.5, seconds: 1 });
  assert.equal(fx.added, 2);
  let list = (await run("list_cues")).cues;
  assert.deepEqual(list.map((c) => [c.cue, c.kind, c.title, c.from, c.to, c.seconds, c.bpm, c.key, c.audio]), [[1, "music", "The Alley theme", 1, 2, undefined, 90, "E minor", "missing"], [2, "sfx", "", 2, undefined, 1, undefined, undefined, "missing"]]);

  // "A little more exciting, over the peak": rewritten and moved, by the assistant itself.
  assert.deepEqual(await run("update_cue", { cue: 1, prompt: "driving rock, distorted guitars, pounding drums", bpm: 140, from: 2, to: 2, lyrics: "Run, run, the alley's open" }), { updated: 1, audio: "missing" });
  const cue = Score.cuesOf(project)[0];
  assert.deepEqual([cue.prompt, cue.bpm, cue.shot, cue.toShot, cue.by, Score.lyricsOf(cue)], ["driving rock, distorted guitars, pounding drums", 140, project.shots[1].id, project.shots[1].id, "user", "Run, run, the alley's open"]);
  await assert.rejects(run("update_cue", { cue: 9 }), /There is no cue 9 \(the score has 2/);
  await assert.rejects(run("add_cue", { kind: "music", prompt: "x", from: 2, to: 1 }), /to comes before from/);

  // Generating asks first, then makes the cues that are due (or the ones named).
  assert.deepEqual(await run("generate_score", { cues: [1], takes: 2 }), { done: 1, failed: 0 });
  assert.match(calls.confirm.at(-1), /Generate 1 cue of the score \(The Alley theme\), 2 takes each\?/);
  assert.deepEqual(generated.at(-1), [["The Alley theme"], 2]);
  await run("generate_score");
  assert.equal(generated.at(-1)[0].length, 2, "every cue that is due");

  assert.deepEqual(await run("spot_score"), { spotted: true, replace: false });
  assert.deepEqual(await run("delete_cues", { cues: [2] }), { deleted: 1, left: 1 });
  list = (await run("list_cues")).cues;
  assert.equal(list.length, 1);
  assert.match(systemPrompt(project, mergeConfig(null)), /list_cues shows them by number[^]*Never ask the user to do on the Score tab what these tools do/);
});

test("a long conversation fits a local model: earlier tool results shrink, the history is trimmed by size, and Ollama gets more room twice", async () => {
  require("../lib/providers.js").resetOllamaRoom(); // each test starts with the contexts unknown
  const { compactHistory } = require("../lib/agent.js");
  const big = { shots: Array.from({ length: 48 }, (_, i) => ({ shot: i + 1, title: `Shot ${i + 1}`, action: "x".repeat(150) })) };
  const history = [
    { role: "user", text: "list them" }, { role: "assistant", text: "", calls: [{ id: "c1", name: "list_shots", args: {} }] }, { role: "tool", results: [{ id: "c1", name: "list_shots", result: big }, { id: "c2", name: "get_overview", result: { shots: 48 } }] },
    { role: "assistant", text: "48 shots." },
    { role: "user", text: "and now?" }, { role: "assistant", text: "", calls: [{ id: "c3", name: "list_shots", args: {} }] }, { role: "tool", results: [{ id: "c3", name: "list_shots", result: big }] },
  ];
  compactHistory(history);
  assert.match(history[2].results[0].result.omitted, /^list_shots result of an earlier request \(\d+ KB\): call list_shots again if it is needed now$/);
  assert.deepEqual(history[2].results[1].result, { shots: 48 }, "a short result stays");
  assert.equal(history[2].results[0].id, "c1", "every call keeps its answer");
  assert.equal(history[6].results[0].result, big, "the latest request keeps what it read");

  const long = Array.from({ length: 10 }, (_, i) => [{ role: "user", text: `ask ${i}` }, { role: "assistant", text: "y".repeat(30000) }]).flat();
  trimHistory(long, 60, 120000);
  assert.ok(long.length < 20 && long[0].role === "user", "the oldest whole requests go first");
  assert.equal(long.at(-1).text.length, 30000);

  // Ollama: a reply cut off is asked again with twice the room, twice if need be.
  const sizes = [];
  const fetch = mockFetch([
    ["/api/chat", (url, init) => { const n = JSON.parse(init.body).options.num_ctx; sizes.push(n); return response(n < 65536 ? { message: { content: "" }, done_reason: "length", done: true } : { message: { content: "fits" }, done_reason: "stop", done: true }); }],
    ["/api/ps", () => response({ models: [] })], ["/api/tags", () => response({ models: [] })], ["/api/generate", () => response({ done: true })],
  ]);
  const { getProvider } = require("../lib/providers.js");
  const out = await getProvider(mergeConfig({ llm: { provider: "ollama" } }), "llm").run({ prompt: "x" }, { fetch, secret: async () => "", log() {} });
  assert.equal(out, "fits");
  assert.deepEqual(sizes, [16384, 32768, 65536]);
});

test("Ollama refuses a request larger than its context (HTTP 400): it is sent again with room for it, and past 64K the conversation starts fresh", async () => {
  require("../lib/providers.js").resetOllamaRoom(); // each test starts with the contexts unknown
  const { getProvider } = require("../lib/providers.js");
  const sizes = [];
  let needs = 16392;
  const fetch = mockFetch([
    ["/api/chat", (url, init) => {
      const n = JSON.parse(init.body).options.num_ctx;
      sizes.push(n);
      return n < needs + 1
        ? response({ error: `request (${needs} tokens) exceeds the available context size (${n} tokens), try increasing it` }, { status: 400 })
        : response({ message: { content: "seen" }, done_reason: "stop", done: true });
    }],
    ["/api/ps", () => response({ models: [] })], ["/api/tags", () => response({ models: [] })], ["/api/generate", () => response({ done: true })],
  ]);
  const logs = [];
  const p = getProvider(mergeConfig({ llm: { provider: "ollama", providers: { ollama: { model: "too-long-test:1b" } } } }), "llm");
  assert.equal(await p.run({ prompt: "x" }, { fetch, secret: async () => "", log: (m) => logs.push(m) }), "seen");
  assert.deepEqual(sizes, [16384, 32768], "room for the request and the reply");
  assert.match(logs.join("\n"), /did not fit its context of 16384 tokens \(it needs 16392\), so it was sent again with 32768/);
  // The model keeps 32K; a request of 70K tokens is given 128K.
  needs = 70000; sizes.length = 0;
  assert.equal(await p.run({ prompt: "x" }, { fetch, secret: async () => "", log() {} }), "seen");
  assert.deepEqual(sizes, [32768, 131072]);
  // Larger than the most allowed (maxContextLength): an error the assistant answers by starting a fresh conversation.
  needs = 140000; sizes.length = 0;
  await assert.rejects(p.run({ prompt: "x" }, { fetch, secret: async () => "", log() {} }), (e) => e.cutOff === true && /larger than the most context the local model is given \(140000 tokens, at most 131072\)/.test(e.message));
  assert.deepEqual(sizes, [131072]);
});

test("Ollama's context is sized to the request before it is sent, kept, and lowered for good when the card cannot hold it", async () => {
  const P2 = require("../lib/providers.js");
  P2.resetOllamaRoom();
  const sizes = [], logs = [];
  let vram = 1;
  const fetch = mockFetch([
    ["/api/chat", (url, init) => { sizes.push(JSON.parse(init.body).options.num_ctx); return response({ message: { content: "ok" }, done_reason: "stop", done: true }); }],
    ["/api/ps", () => response({ models: [{ name: "grow-test:1b", model: "grow-test:1b", size: 40e9, size_vram: 40e9 * vram }] })],
    ["/api/tags", () => response({ models: [] })], ["/api/generate", () => response({ done: true })],
  ]);
  const ctx = { fetch, secret: async () => "", log: (m) => logs.push(m) };
  const p = P2.getProvider(mergeConfig({ llm: { provider: "ollama", providers: { ollama: { model: "grow-test:1b" } } } }), "llm");
  await p.run({ prompt: "short" }, ctx);
  assert.deepEqual(sizes, [16384], "a short request: the floor");
  // A long request with a picture: a larger context at once, no refusal first.
  await p.run({ prompt: "x".repeat(90000), images: [{ bytes: Uint8Array.from([1]), mime: "image/png" }] }, ctx);
  assert.equal(sizes.at(-1), 65536);
  assert.match(logs.join("\n"), /needs about \d+ tokens: it is given a context of 65536/);
  // Kept: a short request after it does not make Ollama load the model again at a smaller size.
  await p.run({ prompt: "short" }, ctx);
  assert.equal(sizes.at(-1), 65536);
  // At 128K the model spills off the card: never that large again.
  vram = 0.7;
  await p.run({ prompt: "x".repeat(250000) }, ctx);
  assert.equal(sizes.at(-1), 131072);
  assert.match(logs.join("\n"), /with a context of 131072 tokens does not fit on the graphics card \(70% of it there[^]*it is given at most 65536 from now on/);
  vram = 1;
  await p.run({ prompt: "x".repeat(250000) }, ctx);
  assert.equal(sizes.at(-1), 65536, "capped at what fits");
});

test("the assistant makes only what was asked: a new character gets its portrait alone, a redo needs names, and a big redo asks even with auto-approve", async () => {
  const { project, call } = fixture();
  const D2 = require("../lib/design.js");
  const config = mergeConfig(null);
  const look = D2.lookTag(D2.lookOf(project, config));
  for (const c of project.cast) if (c.name !== "Narrator") { c.sheets = [{ file: `sheets/${c.name}.png`, version: 1, look }]; c.approvedSheet = `sheets/${c.name}.png`; }
  // A character added since: only that one is missing.
  project.cast.push({ id: "c-pops", name: "Pops", description: "", traits: {}, refs: [], sheets: [], voices: {} });
  const asked = [], made = [];
  const tools = createTools({ project: () => project, config: () => config, save() {}, confirm: async (m, o = {}) => { asked.push([m, !!o.always]); return true; }, generateSheets: async (list, ents) => { made.push(ents.map((e) => e.name)); return { done: ents.length }; }, generate: async (k, items) => ({ done: items.length }) });
  const run = async (n, a) => tools.find((t) => t.name === n).run(a);
  await run("generate_sheets", { kind: "character" });
  assert.deepEqual(made.at(-1), ["Pops"], "only the one without a portrait");
  assert.deepEqual(asked.at(-1), ["Generate 1 character sheet(s) (Pops)?", false]);
  // Drawing everyone again needs their names, and more than one asks the user even with auto-approve.
  await assert.rejects(run("generate_sheets", { kind: "character", newVersion: true }), /Name the ones to draw again/);
  await run("generate_sheets", { kind: "character", names: ["Merlin", "Owl"], newVersion: true });
  assert.deepEqual(asked.at(-1), ["Generate 2 character sheet(s) (Merlin, Owl), 2 of them drawn again?", true]);
  await run("generate_sheets", { kind: "character", names: ["Merlin"], newVersion: true });
  assert.equal(asked.at(-1)[1], false, "one redraw: auto-approve may take it");
  // Pictures and videos: a redo names its shots.
  await assert.rejects(run("generate_images", { regenerate: true }), /Name the shots to make again/);
  await assert.rejects(run("animate_shots", { takes: 3 }), /Name the shots to make again/);
  assert.deepEqual(await run("generate_images", { shots: [1], regenerate: true }), { done: 1 });
  assert.equal(asked.at(-1)[1], false);
  // Everything due in the film (no shots named), more than a few: asks even with auto-approve.
  const film = P.newProject("Many");
  film.shots = B.parseScript("A: One.\n\nSHOT: b\nB: Two.\n\nSHOT: c\nA: Three.\n\nSHOT: d\nB: Four.\n\nSHOT: e\nA: Five.");
  D.syncEntities(film);
  const many = createTools({ project: () => film, config: () => config, save() {}, confirm: async (m, o = {}) => { asked.push([m, !!o.always]); return true; }, generate: async (k, items) => ({ done: items.length }) });
  await many.find((t) => t.name === "generate_voices").run({});
  assert.deepEqual(asked.at(-1), [`Generate 5 voice clip(s) with ${config.tts.provider}?`, true]);
  await many.find((t) => t.name === "generate_voices").run({ shots: [2] });
  assert.equal(asked.at(-1)[1], false, "a named shot: auto-approve takes it");
});

test("panel: with auto-approve on, a request that only the user should approve still waits for them", { skip: !require("./panel-boot.js").JSDOM && "jsdom not installed" }, async () => {
  const path = require("node:path"), fs = require("node:fs"), os = require("node:os");
  const { boot } = require("./panel-boot.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-ask-"));
  const story = path.join(tmp, "Alley");
  fs.mkdirSync(story);
  const b = await boot(tmp, story, { config: { llm: { provider: "none" }, tts: { provider: "comfyui" }, image: { provider: "comfyui", staging: false }, video: { provider: "comfyui" }, score: { provider: "comfyui" }, premiere: { followProject: false }, assistant: { autoApprove: true } } });
  try {
    const app = globalThis.aiStoryboard.assistantApp();
    assert.equal(await app.confirm("small"), true, "auto-approved");
    const big = app.confirm("redraw 9", { always: true });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(b.S.assistant.pending.message, "redraw 9", "waits for the user");
    b.S.assistant.pending.resolve(false);
    assert.equal(await big, false);
  } finally { b.close(); }
});
