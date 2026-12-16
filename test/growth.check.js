/* Ideas before the script, a song in the score, a clip before the film at render time, and the
 * vertical Short: the logic of each, and the Premiere side against the ExtendScript fake. */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { mergeConfig } = require("../lib/config.js");
const { ComfyClient } = require("../lib/comfy.js");
const { REGISTRY, getProvider } = require("../lib/providers.js");
const { makeCancel } = require("../lib/net.js");
const B = require("../lib/breakdown.js");
const P = require("../lib/pipeline.js");
const D = require("../lib/design.js");
const U = require("../lib/util.js");
const Ideas = require("../lib/ideas.js");
const Score = require("../lib/score.js");
const Shorts = require("../lib/shorts.js");
const Publish = require("../lib/publish.js");
const YT = require("../lib/youtube.js");
const { renderShortBackground } = require("../lib/card.js");
const { response, mockFetch, memoryIO } = require("./helpers.js");
const { fakeExtendScriptPremiere, extendScriptEngine } = require("./fake-extendscript.js");

const IDEAS = { ideas: [
  { title: "The Wizard Who Lost His Wand", logline: "An old wizard tears his tower apart for his wand. It was in his beard all along.", hook: "A wizard screams at an empty wand stand.", why: "Short fantasy comedies are being watched.", keywords: ["Funny Wizard", "#lost wand", "funny wizard", "short film comedy"], thumbnail: "A wizard's shocked face beside an empty stand.", short: "The beard reveal." },
  { title: "the wizard who lost his wand", logline: "A copy of the first." },
  { title: "No Logline" },
  { title: "Owl Court", logline: "An owl judges a mouse. The mouse wins on a technicality.", keywords: "owl, court, comedy" },
  "nonsense",
] };

test("ideas: what is popular and searched for on YouTube is read, and the text model's premises are kept in order", async () => {
  const fetch = mockFetch([
    ["videoCategoryId=99", () => response({ error: { code: 400, message: "videoChartNotFound" } }, { status: 400 })],
    ["youtube/v3/videos?", () => response({ items: [
      { snippet: { title: "  I Built a Castle   in 24 Hours ", channelTitle: "Builder", tags: ["castle", "build", "a", "b", "c", "d", "e"] }, statistics: { viewCount: "2400000" } },
      { snippet: { title: "", channelTitle: "Nobody" } },
      { snippet: { title: "Short Film: The Last Train", channelTitle: "Tiny Films" }, statistics: { viewCount: "88000" } },
    ] })],
    ["suggestqueries.google.com", () => response(JSON.stringify(["wizard comedy", ["wizard comedy", "wizard comedy short film", " wizard comedy skit ", "wizard comedy animation"], [], {}]))],
  ]);
  const popular = await Ideas.fetchPopular({ fetch, token: async () => "at-1", region: "us", categoryId: "1" });
  assert.deepEqual(popular, [
    { id: "", title: "I Built a Castle in 24 Hours", channel: "Builder", views: 2400000, likes: 0, comments: 0, published: "", tags: ["castle", "build", "a", "b", "c", "d", "e"] },
    { id: "", title: "Short Film: The Last Train", channel: "Tiny Films", views: 88000, likes: 0, comments: 0, published: "", tags: [] },
  ]);
  assert.match(fetch.calls[0].url, /chart=mostPopular&maxResults=25&regionCode=US&videoCategoryId=1$/);
  assert.equal(fetch.calls[0].init.headers.Authorization, "Bearer at-1");
  // A category without a chart of its own: nothing, so that the chart of everything is read instead.
  assert.deepEqual(await Ideas.fetchPopular({ fetch, token: async () => "at-1", categoryId: "99" }), []);

  assert.deepEqual(await Ideas.fetchSuggestions({ fetch, query: " wizard  comedy " }), ["wizard comedy short film", "wizard comedy skit", "wizard comedy animation"]);
  assert.match(fetch.calls.at(-1).url, /ds=yt&q=wizard%20comedy$/);
  assert.deepEqual(await Ideas.fetchSuggestions({ fetch, query: "" }), []);
  // The search box cannot be asked: the ideas are made without it.
  assert.deepEqual(await Ideas.fetchSuggestions({ fetch: async () => { throw new Error("offline"); }, query: "x" }), []);
  assert.deepEqual(await Ideas.fetchSuggestions({ fetch: async () => response("<html>", { status: 200 }), query: "x" }), []);

  const prompt = Ideas.buildIdeasPrompt({ brief: "a wizard comedy", seconds: 90, look: "2D cartoon", channel: "Example Films", popular, searches: ["wizard comedy skit"], earlier: ["Rise to the Occasion"] });
  assert.match(prompt, /WHAT THE CHANNEL OWNER ASKS FOR: a wizard comedy\n\nLENGTH OF THE FILM: about 90 seconds\n\nLOOK OF THE CHANNEL'S FILMS: 2D cartoon\n\nCHANNEL: Example Films/);
  assert.match(prompt, /propose something else\):\n- Rise to the Occasion/);
  assert.match(prompt, /- I Built a Castle in 24 Hours \| Builder \| 2\.4M\n- Short Film: The Last Train \| Tiny Films \| 88K/);
  assert.match(prompt, /SEARCH ABOUT THE TOPIC:\n- wizard comedy skit$/);
  assert.match(Ideas.buildIdeasPrompt({}), /^WHAT THE CHANNEL OWNER ASKS FOR: \(nothing in particular[^]*about 60 seconds$/, "with nothing looked up, only the brief and the length");
  // What is popular is read for what people want, never copied.
  assert.match(Ideas.IDEAS_SYSTEM, /Never copy a video, never use a real person, a real brand/);

  const list = Ideas.normalizeIdeas(IDEAS);
  assert.deepEqual(list.map((i) => i.title), ["The Wizard Who Lost His Wand", "Owl Court"], "an idea needs a title and a logline; a repeat is dropped");
  assert.deepEqual(list[0].keywords, ["funny wizard", "lost wand", "short film comedy"], "search phrases: lower case, no #, each once");
  assert.deepEqual(list[1].keywords, ["owl", "court", "comedy"]);
  assert.deepEqual(Ideas.normalizeIdeas(null), []);
});

test("ideas: five premises are kept with the story; the one picked becomes its title and script, and the Publish text is written towards its searches", async () => {
  const config = mergeConfig({ llm: { provider: "idea", providers: { idea: {} } } });
  const project = P.newProject("Rise to the Occasion");
  const asked = [];
  REGISTRY.llm.idea = async (req) => { asked.push(req); return req.json ? JSON.stringify(IDEAS) : "```\nINT. TOWER - NIGHT\nMERLIN, an old wizard with a long white beard, stares at an empty wand stand.\nMERLIN: Where is it?\n\nSHOT: The beard\nThe wand pokes out of his beard.\n> It had been there all along.\n```"; };
  const ctx = { log() {}, cancel: makeCancel() };

  const list = await Ideas.findIdeas({ project, config, ctx, brief: " a wizard comedy ", seconds: 45, sources: { popular: [{ title: "A", channel: "B", views: 1 }], searches: ["wizard skit"] } });
  assert.equal(list.length, 2);
  assert.equal(asked[0].system, Ideas.IDEAS_SYSTEM);
  assert.match(asked[0].prompt, /propose something else\):\n- Rise to the Occasion/, "the film that is there is not proposed again");
  assert.deepEqual({ brief: project.ideas.brief, seconds: project.ideas.seconds, popular: project.ideas.popular, searches: project.ideas.searches }, { brief: "a wizard comedy", seconds: 45, popular: ["A"], searches: ["wizard skit"] });
  REGISTRY.llm.idea = async () => "{\"ideas\":[]}";
  await assert.rejects(() => Ideas.findIdeas({ project, config, ctx }), /held no usable idea/);
  assert.equal(project.ideas.list.length, 2, "the ideas that were there stay");

  REGISTRY.llm.idea = async (req) => { asked.push(req); return "```\nINT. TOWER - NIGHT\nMERLIN, an old wizard with a long white beard, stares at an empty wand stand.\nMERLIN: Where is it?\n\nSHOT: The beard\nThe wand pokes out of his beard.\n> It had been there all along.\n```"; };
  const script = await Ideas.writeScript({ idea: list[0], config, ctx, seconds: 45, look: "2D cartoon" });
  assert.match(script, /^INT\. TOWER - NIGHT\n[^]*all along\.$/, "the model's wrapping is taken off");
  const req = asked.at(-1);
  assert.equal(req.system, Ideas.SCRIPT_SYSTEM);
  assert.match(req.prompt, /^TITLE: The Wizard Who Lost His Wand\nTHE FILM: An old wizard[^]*\nTHE FIRST SHOT \(the hook\): A wizard screams at an empty wand stand\.\nA MOMENT THAT MUST WORK ON ITS OWN \(it becomes a Short\): The beard reveal\.\nLOOK: 2D cartoon\nLENGTH: about 45 seconds, so about 8 shots$/);
  // The script is in the format the plugin reads: it breaks down into shots with their lines.
  Ideas.adoptIdea(project, list[0], script);
  assert.equal(project.title, "The Wizard Who Lost His Wand");
  project.shots = B.parseScript(project.script);
  assert.deepEqual(project.shots.map((s) => [s.location, s.lines.map((l) => l.speaker)]), [["Tower", ["Merlin"]], ["Tower", [B.NARRATOR]]]);
  assert.deepEqual(project.idea.keywords, ["funny wizard", "lost wand", "short film comedy"]);
  assert.match(Publish.buildPublishPrompt(project, config), /PHRASES PEOPLE SEARCH FOR THAT THIS FILM ANSWERS[^]*\n- funny wizard\n- lost wand\n- short film comedy\n\nTHE FILM, SHOT BY SHOT:/);
  // A reply that is no script is not put in the story's place.
  REGISTRY.llm.idea = async () => "I cannot write that.";
  await assert.rejects(() => Ideas.writeScript({ idea: list[0], config, ctx }), /did not write a script/);
  await assert.rejects(() => Ideas.writeScript({ idea: { title: "x" }, config, ctx }), /no idea to write from/);
});

test("a song in the score: a music cue with words is sung, and nothing changes for the cues without", async () => {
  const config = mergeConfig({ llm: { provider: "lyr", providers: { lyr: {} } }, score: { provider: "comfyui" } });
  const project = P.newProject("Wand");
  project.shots = B.parseScript("INT. TOWER - NIGHT\nMERLIN packs a small bag.\nSHOT: The door\nHe looks back once.\nMERLIN: Goodbye, old friend.\nSHOT: The road\nHe walks into the dawn.");
  D.syncEntities(project);
  const [a, , c] = project.shots;
  const cue = Score.newCue("music", { shot: a.id, toShot: c.id, title: "Leaving", prompt: "slow folk ballad, fingerpicked guitar, warm strings, instrumental only, no vocals, tender", bpm: 72, key: "G major", why: "He leaves home" });
  Score.ensureScore(project).cues.push(cue);

  // Words as the model takes them: a line per line, tags on their own, nothing else changed.
  assert.equal(Score.lyricsOf(cue), "");
  assert.equal(Score.lyricsOf({ kind: "music", lyrics: " [Verse]\r\n  The road   is long \n\n\n\n[Chorus]\nI go\n " }), "[Verse]\nThe road is long\n\n[Chorus]\nI go");
  assert.equal(Score.lyricsOf({ kind: "sfx", lyrics: "la" }), "", "only music is sung");
  // A cue without words keeps the key it had before songs existed, so its takes stay good.
  const before = Score.cueKey(cue, config);
  assert.equal(before, U.hash([config.score.provider, "music", "slow folk ballad, fingerpicked guitar, warm strings, instrumental only, no vocals, tender", "72|G major"].join("|")));

  const asked = [];
  REGISTRY.llm.lyr = async (req) => { asked.push(req); return JSON.stringify({ lyrics: "[Verse]\nThe door behind me closes slow\nThe road ahead is all I know", voice: "warm male baritone, close and plain" }); };
  await Score.writeLyrics({ project, cue, config, ctx: { log() {}, cancel: makeCancel() } });
  assert.equal(cue.lyrics, "[Verse]\nThe door behind me closes slow\nThe road ahead is all I know");
  assert.equal(cue.voice, "warm male baritone, close and plain");
  assert.equal(cue.by, "user", "a song is the director's: spotting again leaves it alone");
  assert.equal(asked[0].system, Score.LYRICS_SYSTEM);
  assert.match(asked[0].prompt, /The music of this cue: slow folk ballad[^]*The story beat it starts on: He leaves home/);
  assert.match(asked[0].prompt, /Length of the song: \d+ seconds\./);
  assert.match(asked[0].prompt, /What the film shows while it plays:\n- MERLIN packs a small bag\.\n- He looks back once\.\n- He walks into the dawn\./);
  assert.match(asked[0].prompt, /People speak 1 line\(s\) during this stretch\. Nobody speaks, and the song is heard, from 0s to \d+s, from \d+s to \d+s \(\d+ seconds in all\)\./);
  assert.match(Score.LYRICS_SYSTEM, /only heard where nobody speaks[^]*Write the sung lines for the gaps[^]*\[Instrumental\]/);
  assert.notEqual(Score.cueKey(cue, config), before, "with words it is another piece: the take it had is out of date");
  await assert.rejects(() => Score.writeLyrics({ project, cue: Score.newCue("sfx"), config, ctx: {} }), /Only music can be sung/);

  // What the music model is sent: the words, a description that names the voice and no longer says "instrumental".
  let n = 0;
  const wav = U.pcmToWav(new Uint8Array(48000 * 2 * 4), 48000);
  const fetch = mockFetch([
    ["/prompt", () => response({ prompt_id: `s${++n}`, node_errors: {} })],
    [/\/history\/s\d/, (url) => { const id = /history\/(s\d)/.exec(url)[1]; return response({ [id]: { status: { status_str: "success", completed: true }, outputs: { 10: { audio: [{ filename: "m.wav", subfolder: "aistoryboard", type: "output" }] } } } }); }],
    ["/view?", () => response(wav)],
  ]);
  const ctx = { comfy: new ComfyClient({ baseUrl: "http://127.0.0.1:8188", fetch, pollMs: 1 }), cancel: makeCancel(), log() {}, onProgress() {} };
  const sent = () => JSON.parse(fetch.calls.filter((x) => x.url.endsWith("/prompt")).at(-1).init.body).prompt;
  const io = memoryIO();
  const take = await Score.generateCue({ project, cue, config, io, ctx });
  assert.equal(take.sung, true);
  assert.equal(sent()[5].inputs.lyrics, cue.lyrics);
  assert.equal(sent()[5].inputs.tags, "slow folk ballad, fingerpicked guitar, warm strings, tender, warm male baritone, close and plain");
  assert.equal(take.key, Score.cueKey(cue, config), "the take is this cue's, words and all");
  cue.lyrics += "\nAnd I will not look back";
  assert.equal(Score.cueStatus(project, config, cue).reason, "description changed", "other words: the take is out of date");

  // MiniMax Music 3 is led by a caption in parts: it says "song", and who sings.
  config.score.providers.comfyui.musicModel = "minimax-music-3";
  await getProvider(config, "score").run({ kind: "music", prompt: "slow folk ballad, no vocals", duration: 20, seed: 1, bpm: 72, key: "G major", lyrics: "[Verse]\nI go", voice: "" }, ctx);
  assert.equal(sent()[5].inputs.lyrics, "[Verse]\nI go");
  assert.equal(sent()[5].inputs.caption, "Global Metadata: Song for a film, 72 BPM, G major. Style and mood: slow folk ballad, clear, expressive lead singer\n\n"
    + "Vocal Details: Clear, expressive lead singer. The words are sung clearly and carry the melody.\n\n"
    + "Arrangement: One continuous song that keeps its tempo from the first bar to the last; the voice leads and the instruments leave it room. Instruments and how the piece develops: slow folk ballad, clear, expressive lead singer");
  // Without words everything is as it was: "[Instrumental]", and the description untouched.
  await getProvider(config, "score").run({ kind: "music", prompt: "solo piano, no vocals", duration: 20, seed: 1, bpm: 70, key: "A minor" }, ctx);
  assert.equal(sent()[5].inputs.lyrics, "[Instrumental]");
  assert.match(sent()[5].inputs.caption, /^Global Metadata: Instrumental film score, 70 BPM, A minor\. Style and mood: solo piano, no vocals\n\nVocal Details: Instrumental: no vocals of any kind/);
  // Ambience and effects never get words, whatever a cue carries.
  await getProvider(config, "score").run({ kind: "sfx", prompt: "A door closes.", duration: 2, seed: 1, lyrics: "la la" }, ctx);
  assert.ok(!JSON.stringify(sent()).includes("la la"));
});

/* ---------------- Premiere: a clip before the film ---------------- */

function world(opts = {}) {
  const config = mergeConfig({ tts: { provider: "g", providers: { g: {} } }, image: { provider: "g", providers: { g: {} } }, video: { provider: "g", providers: { g: { minSeconds: 2, maxSeconds: 10 } } } });
  const project = P.newProject("Wand");
  project.shots = B.parseScript("INT. TOWER - NIGHT\nMERLIN reads.\nSHOT: Forest\nTrees sway.");
  D.syncEntities(project);
  const io = memoryIO();
  io.abs = (rel) => "C:\\Stories\\Wand\\" + rel.split("/").join("\\");
  const mediaInfo = (p) => (/stinger/i.test(p) ? { duration: 3, width: 1920, height: 1080, fps: 24 } : /logo/i.test(p) ? { duration: 1.5 } : /\.mp4$/.test(p) ? { duration: 5, width: 1280, height: 704, fps: 24 } : { width: 1280, height: 704 });
  const premiere = fakeExtendScriptPremiere({ mediaInfo, ...opts });
  const engine = extendScriptEngine(premiere);
  global.window = { __adobe_cep__: {
    evalScript(script, cb) { cb(engine.evalScript(script)); },
    getHostEnvironment: () => JSON.stringify({ appName: "PPRO", appVersion: "25.2.3", appId: "PPRO" }),
    getExtensionId: () => "com.wegenit.aistoryboard.panel", getSystemPath: () => "",
  } };
  for (const f of ["../cep/premiere.js", "../cep/cep.js"]) delete require.cache[path.join(__dirname, f)];
  const bridge = require("../cep/premiere.js");
  const logs = [];
  return { config, project, io, premiere, bridge, logs, log: (m) => logs.push(m), done: () => { delete global.window; } };
}

test("render with a clip before the film: a copy of the sequence gets it at its start, is exported and removed; the film's sequence is untouched", async () => {
  const exported = [];
  const w = world({ onExport: (out, preset, seq) => exported.push({ name: seq.name, v1: seq.videoTracks[0].clips.map((c) => [c.name, c.start.seconds, c.end.seconds]), a2: seq.audioTracks[1].clips.map((c) => c.start.seconds) }) });
  const { config, project, io, premiere, bridge } = w;
  const stinger = "D:\\Channel\\stinger.mp4", logo = "D:\\Channel\\logo.mov";
  try {
    assert.equal(await bridge.activeSequence(), null, "nothing is open yet");
    await P.ensureCards({ project, config, io });
    await bridge.assembleSequence({ project, io, config, name: "Wand – Animatic v1", log: w.log });
    assert.deepEqual(await bridge.activeSequence(), { name: "Wand – Animatic v1", id: premiere.project.activeSequence.sequenceID, width: 1280, height: 704 });
    const film = premiere.project.activeSequence;
    const before = premiere.track("V1");
    assert.deepEqual(before.map((c) => [c.start, c.end]), [[0, 5], [5, 10]]);

    const res = await bridge.exportSequence({ output: "C:\\out.mp4", preset: "C:\\p.epr", intro: [stinger, logo], config, title: "Wand", log: w.log });
    assert.deepEqual({ name: res.name, intro: res.intro, seconds: res.seconds, left: res.left }, { name: "Wand – Animatic v1", intro: 2, seconds: 14.5, left: "" });
    // What was exported: the copy, with the two clips first in the order given and the film moved along.
    assert.equal(exported.length, 1);
    assert.equal(exported[0].name, "Wand – Animatic v1 + intro");
    assert.deepEqual(exported[0].v1.map(([n, s, e]) => [n.replace(/_card.*/, "card"), s, e]), [["stinger.mp4", 0, 3], ["logo.mov", 3, 4.5], ["S001_1jmk5card", 4.5, 9.5], ["S002_dc5gcard", 9.5, 14.5]].map((x, i) => (i < 2 ? x : [exported[0].v1[i][0].replace(/_card.*/, "card"), x[1], x[2]])));
    // The film's own sequence: as it was, and open again. The copy is gone.
    assert.deepEqual(premiere.track("V1", film), before);
    assert.equal(premiere.project.activeSequence, film);
    assert.deepEqual([...premiere.project.sequences].map((s) => s.name), ["Wand – Animatic v1"]);
    assert.deepEqual(premiere.ops.filter((o) => ["clone", "insert", "export", "deleteSeq"].includes(o[0])).map((o) => o[0]), ["clone", "insert", "insert", "export", "deleteSeq"]);
    // The clips lie in a bin of their own in the project, and fit the frame.
    const intro = premiere.root.children[0].children[0].children.find((b) => b.name === "Intro");
    assert.deepEqual([...intro.children].map((c) => [c.name, c.scaled]), [["stinger.mp4", true], ["logo.mov", true]]);

    // Without clips nothing is copied.
    await bridge.exportSequence({ output: "C:\\out2.mp4", preset: "C:\\p.epr", intro: [], config, title: "Wand" });
    assert.equal(premiere.ops.filter((o) => o[0] === "clone").length, 1);
  } finally { w.done(); }

  // A file Premiere does not take: said before anything is copied or exported.
  const bad = world({ importFails: (p) => /stinger/.test(p) });
  try {
    await P.ensureCards({ project: bad.project, config: bad.config, io: bad.io });
    await bad.bridge.assembleSequence({ project: bad.project, io: bad.io, config: bad.config, name: "Edit", log: bad.log });
    await assert.rejects(() => bad.bridge.exportSequence({ output: "C:\\o.mp4", preset: "C:\\p.epr", intro: ["D:\\stinger.mp4"], config: bad.config, title: "Wand" }), /Premiere did not import D:\\stinger\.mp4/);
    assert.equal(bad.premiere.ops.filter((o) => o[0] === "clone" || o[0] === "export").length, 0);
  } finally { bad.done(); }

  // A Premiere that cannot copy a sequence from a script: the reason and what to do; an export that fails leaves no copy behind.
  const old = world({ canClone: false });
  try {
    await P.ensureCards({ project: old.project, config: old.config, io: old.io });
    await old.bridge.assembleSequence({ project: old.project, io: old.io, config: old.config, name: "Edit", log: old.log });
    await assert.rejects(() => old.bridge.exportSequence({ output: "C:\\o.mp4", preset: "C:\\p.epr", intro: ["D:\\stinger.mp4"], config: old.config, title: "Wand" }), /cannot copy a sequence from a plugin[^]*Put the clip on the timeline yourself, or take it off the list/);
  } finally { old.done(); }
  const fails = world({ exportFails: "Disk full" });
  try {
    await P.ensureCards({ project: fails.project, config: fails.config, io: fails.io });
    await fails.bridge.assembleSequence({ project: fails.project, io: fails.io, config: fails.config, name: "Edit", log: fails.log });
    await assert.rejects(() => fails.bridge.exportSequence({ output: "C:\\o.mp4", preset: "C:\\p.epr", intro: ["D:\\stinger.mp4"], config: fails.config, title: "Wand" }), /could not export the sequence: Disk full/);
    assert.deepEqual([...fails.premiere.project.sequences].map((s) => s.name), ["Edit"], "the copy is taken away again");
    assert.equal(fails.premiere.project.activeSequence.name, "Edit");
  } finally { fails.done(); }
});

/* ---------------- the Short ---------------- */

function film() {
  const config = mergeConfig({ llm: { provider: "cut", providers: { cut: {} } } });
  const project = P.newProject("The Wizard's Wand");
  project.shots = B.parseScript(["INT. TOWER - NIGHT\nMERLIN reads.", "SHOT: The stand\nThe wand stand is empty.\nMERLIN: Where is it?", "SHOT: The search\nHe throws books about.", "SHOT: The beard\nThe wand is in his beard.\nMERLIN: Oh.", "SHOT: The owl\nThe owl sighs.", "EXT. FOREST - DAWN\nTrees sway."].join("\n"));
  D.syncEntities(project);
  for (const [i, s] of project.shots.entries()) { s.video = { file: `video/s${i + 1}.mp4`, duration: 5, version: 1 }; s.videoTakes = [s.video]; }
  return { config, project };
}

test("the Short: which shots, in which order, how long; the text model's choice is checked against the film", async () => {
  const { config, project } = film();
  const ids = project.shots.map((s) => s.id);
  assert.deepEqual(Shorts.parseShots(project, "2-4, 6; 2  9 x 0"), [ids[1], ids[2], ids[3], ids[5]], "numbers and runs, each shot once, what is not a shot of the film left out");
  assert.deepEqual(Shorts.parseShots(project, "4-2"), [ids[1], ids[2], ids[3]]);
  const s = Shorts.ensureShort(project);
  s.shots = [ids[1], ids[2], ids[3], ids[5], "gone"];
  assert.equal(Shorts.shotsText(project), "2-4, 6");
  assert.deepEqual(Shorts.ensureShort(project).shots, [ids[1], ids[2], ids[3], ids[5]], "a shot that was deleted drops out");
  const len = project.shots.slice(1, 4).reduce((t, x) => t + P.timelineLength(x, config), 0) + P.timelineLength(project.shots[5], config);
  assert.equal(Shorts.lengthOf(project, config), len);
  // Without a text model: the film's opening, as much as a Short should hold.
  const opening = Shorts.defaultPick(project, config);
  assert.deepEqual(opening, ids.slice(0, opening.length));
  assert.ok(Shorts.lengthOf(project, config, opening.map((id) => project.shots.find((x) => x.id === id))) <= Shorts.BEST.max && opening.length >= 2);

  const asked = [];
  REGISTRY.llm.cut = async (req) => { asked.push(req); return JSON.stringify({ shots: [2, 3, 4, 4, 99, "x"], caption: "He lost the one thing a wizard cannot lose", title: "Where is the wand? #shorts #funny" }); };
  project.idea = { short: "The beard reveal." };
  assert.deepEqual(await Shorts.pickShort({ project, config, ctx: {} }), []);
  assert.deepEqual(Shorts.ensureShort(project).shots, [ids[1], ids[2], ids[3]]);
  assert.equal(s.caption, "He lost the one thing a wizard cannot lose");
  assert.equal(s.title, "Where is the wand?", "hashtags are the upload's business");
  assert.equal(asked[0].system, Shorts.SHORT_SYSTEM);
  assert.match(asked[0].prompt, /^FILM: The Wizard's Wand, \d+ seconds, 6 shots\n\nTHE MOMENT THE FILM WAS WRITTEN AROUND FOR ITS SHORT: The beard reveal\.\n\nSHOTS:\n1\. \[\d+\.\ds\] /);
  assert.match(asked[0].prompt, /\n2\. \[[\d.]+s\] The stand: The wand stand is empty\. Merlin: "Where is it\?"/);
  assert.match(asked[0].prompt, /\n1\. \[[\d.]+s\] MERLIN reads\.\n/, "a shot whose title is its action is given once");
  // An answer without shots: the opening, and the Log says so.
  REGISTRY.llm.cut = async () => "{}";
  assert.deepEqual(await Shorts.pickShort({ project, config, ctx: {} }), ["the text model named no shots, so the Short is the film's opening"]);
  assert.equal(s.caption, "He lost the one thing a wizard cannot lose", "what was written stays");
});

test("the Short as a sequence: tall, the pictures on the second track, one piece of the film's music under it; and what YouTube is told", async () => {
  const { config, project } = film();
  const ids = project.shots.map((s) => s.id);
  const s = Shorts.ensureShort(project);
  await assert.rejects(async () => Shorts.shortStory(project, config), /Choose the shots of the Short first/);
  s.shots = [ids[1], ids[2], ids[3]];
  s.caption = "He lost the one thing a wizard cannot lose";
  // The film's score: one piece under shots 1-2, another from shot 3 to the end, an effect in shot 4 and one in shot 6.
  const cues = Score.ensureScore(project).cues;
  const take = (f) => ({ file: f, duration: 30, key: "k", version: 1 });
  cues.push(Score.newCue("music", { shot: ids[0], toShot: ids[1], title: "Quiet", prompt: "a", audio: take("score/quiet.wav") }));
  cues.push(Score.newCue("music", { shot: ids[2], toShot: ids[5], title: "Chaos", prompt: "b", audio: take("score/chaos.wav"), hits: [{ shot: ids[3], at: 1 }] }));
  cues.push(Score.newCue("sfx", { shot: ids[3], title: "Twang", prompt: "c", audio: take("score/twang.wav") }));
  cues.push(Score.newCue("sfx", { shot: ids[5], title: "Birds", prompt: "d", audio: take("score/birds.wav") }));
  cues.push(Score.newCue("ambience", { shot: ids[0], toShot: ids[4], title: "Room", prompt: "e", audio: take("score/room.wav") }));

  const { story, config: cfg, total } = Shorts.shortStory(project, config);
  assert.deepEqual(story.shots.map((x) => x.id), [ids[1], ids[2], ids[3]]);
  assert.equal(total, Shorts.lengthOf(project, config));
  assert.deepEqual(P.sequenceSize(cfg), { width: 1080, height: 1920 });
  assert.deepEqual([cfg.premiere.videoTrack, cfg.premiere.addMarkers], [1, false]);
  assert.deepEqual([config.premiere.videoTrack, config.premiere.sequenceWidth], [0, 0], "the film's own settings are not touched");
  const plan = P.planTimeline(story, cfg);
  assert.deepEqual(plan.clips.filter((c) => c.kind === "video").map((c) => [c.file, c.track]), [["video/s2.mp4", 1], ["video/s3.mp4", 1], ["video/s4.mp4", 1]], "the pictures go on V2, over the background");
  // The music that plays under most of these shots in the film, laid under all of the Short from its start; the chosen shots' effects.
  assert.deepEqual(story.score.cues.map((c) => [c.kind, c.title]), [["sfx", "Twang"], ["music", "Chaos"]]);
  const music = story.score.cues[1];
  assert.deepEqual({ shot: music.shot, toShot: music.toShot, at: music.at, hits: music.hits }, { shot: ids[1], toShot: ids[3], at: 0, hits: [] });
  assert.equal(music.audio.file, "score/chaos.wav");
  assert.equal(cues[1].shot, ids[2], "the film's cue itself is as it was");
  assert.notEqual(story.score, project.score, "what is placed for the Short is not noted as the film's");

  // The background: a tall PNG, the picture's band left for the picture.
  assert.equal(Shorts.pictureHeight(config), 594);
  const io = memoryIO();
  const bg = await Shorts.writeBackground({ project, config, io, version: 2, total });
  assert.deepEqual(bg, { kind: "still", file: "publish/short_background_v2.png", start: 0, duration: total, track: 0 });
  const png = io.files.get(bg.file);
  assert.deepEqual([...png.slice(0, 4)], [137, 80, 78, 71]);
  const dv = new DataView(png.buffer, png.byteOffset);
  assert.deepEqual([dv.getUint32(16), dv.getUint32(20)], [1080, 1920]);
  assert.notDeepEqual(renderShortBackground({ caption: "A", footer: "" }), renderShortBackground({ caption: "B", footer: "" }));

  // On YouTube: its own title with #Shorts, the caption, and where the whole film is.
  project.publish.title = "The Wizard Who Lost His Wand | Fantasy Comedy";
  project.publish.hashtags = "#shortfilm #fantasy #comedy #wizard";
  project.publish.tags = "wizard, wand";
  s.title = "Where is the wand?";
  const base = YT.videoResource(project, config);
  const r = Shorts.shortResource(project, config, base, "https://youtu.be/abc");
  assert.equal(r.snippet.title, "Where is the wand? #Shorts");
  assert.equal(r.snippet.description, "He lost the one thing a wizard cannot lose\n\nThe whole film: https://youtu.be/abc\n\n#Shorts #shortfilm #fantasy #comedy");
  assert.deepEqual([r.snippet.tags, r.snippet.categoryId, r.status.privacyStatus], [["wizard", "wand"], "1", "private"]);
  assert.equal(base.snippet.title, "The Wizard Who Lost His Wand | Fantasy Comedy", "the film's own text is not changed");
  // No film uploaded yet: it names the film. A long title still ends in #Shorts within YouTube's 100 characters.
  s.title = "W".repeat(120);
  const r2 = Shorts.shortResource(project, config, base, "");
  assert.match(r2.snippet.description, /From “The Wizard Who Lost His Wand \| Fantasy Comedy”, on this channel\./);
  assert.ok(r2.snippet.title.length <= 100 && r2.snippet.title.endsWith(" #Shorts"));
});

/* ---------------- title cards drawn by the plugin, clips without their last frames, songs clear of the lines ---------------- */

const { renderTitleCard } = require("../lib/card.js");
const C = require("../lib/cut.js");

/** The pixel at (x, y) of a PNG made by lib/png.js is not read here: the cards are compared as wholes. */
const pngSize = (png) => { const dv = new DataView(png.buffer, png.byteOffset); return [dv.getUint32(16), dv.getUint32(20)]; };

test("a title card is drawn by the plugin: the quoted words on black, never by the image model and never animated", async () => {
  const config = mergeConfig({ image: { provider: "tc", providers: { tc: {} } }, video: { provider: "tc", providers: { tc: { minSeconds: 2, maxSeconds: 10 } } } });
  const script = {
    characters: [{ name: "Doug", description: "A nervous man." }],
    locations: [{ name: "Black", noSheet: true }, { name: "Garage", description: "A converted garage." }],
    shots: [
      { title: "Title", where: "Black", image: "A black screen with the title \"RISE TO THE OCCASION\" in large bold gold capitals, centered, with \"COMING SOON\" in small white capitals beneath.", video: "The title slowly rises.", duration: 4, lines: [{ speaker: "Narrator", text: "Rise to the Occasion." }] },
      { title: "Garage", who: ["Doug"], where: "Garage", image: "Doug sits on a futon." },
      { title: "One small problem", where: "Black", image: "A black screen with the words “HE HAS ONE SMALL PROBLEM” in bold white sans-serif capitals, centered." },
      { title: "Intermission", where: "Black", image: "A white screen, the word in red." },
    ],
  };
  const project = P.newProject("Rise");
  const parsed = B.parseJsonScript(JSON.stringify(script), { defaultDuration: 4 });
  project.shots = parsed.shots;
  D.syncEntities(project, parsed, { overwrite: true });
  const [title, garage, problem, plain] = project.shots;

  // What the card says: every quoted piece is a line; the words after it give its colour and whether it is a small line.
  assert.deepEqual(D.titleCardSpec(project, title), { background: [0, 0, 0], lines: [{ text: "RISE TO THE OCCASION", size: "large", color: [233, 190, 84] }, { text: "COMING SOON", size: "small", color: [255, 255, 255] }] });
  assert.deepEqual(D.titleCardSpec(project, problem).lines, [{ text: "HE HAS ONE SMALL PROBLEM", size: "large", color: [255, 255, 255] }], "“small” inside the words is part of the words");
  // Without quoted words the shot's title is the card; on a white screen the letters are dark.
  assert.deepEqual(D.titleCardSpec(project, plain), { background: [255, 255, 255], lines: [{ text: "Intermission", size: "large", color: [0, 0, 0] }] });
  assert.deepEqual(D.titleCardSpec({ title: "Rise" }, { title: "Title card", imagePrompt: "" }).lines.map((l) => l.text), ["Rise"]);

  // Drawn at the size of the frame, each card its own picture.
  const a = renderTitleCard(D.titleCardSpec(project, title), { width: 1280, height: 704 });
  assert.deepEqual(pngSize(a), [1280, 704]);
  assert.deepEqual(pngSize(renderTitleCard(D.titleCardSpec(project, title), { width: 2560, height: 1408 })), [2560, 1408]);
  assert.notDeepEqual(a, renderTitleCard(D.titleCardSpec(project, problem), { width: 1280, height: 704 }));
  assert.ok(a.length < renderTitleCard({ background: [0, 0, 0], lines: [{ text: "A B C D E F G H I J K L M N O P Q R S T U V W X Y Z ".repeat(4), size: "large", color: [255, 255, 255] }] }, { width: 1280, height: 704 }).length, "a long card is set smaller and still drawn");

  // A card an image model drew before is out of date; the new one is the plugin's.
  const io = memoryIO();
  const asked = [];
  REGISTRY.image.tc = async (req) => { asked.push(req); return { bytes: Uint8Array.from([1]), ext: "png" }; };
  REGISTRY.video.tc = async () => ({ bytes: Uint8Array.from([2]), ext: "mp4" });
  P.addTake(title, "image", { file: "images/old_ai_title.png", key: "old", version: 1, provider: "comfyui", model: "flux3-klein" });
  P.addTake(title, "video", { file: "video/old_title.mp4", version: 1, duration: 5.04, fromImage: "images/old_ai_title.png" });
  assert.equal(P.imageStatus(project, title, config), "stale");
  assert.deepEqual(P.pendingWork(project, config, "image").map((it) => it.shot), [title, garage, problem, plain]);
  const take = await P.generateShotImage({ project, shot: title, config, io, ctx: { log() {} } });
  assert.deepEqual({ file: take.file, version: take.version, provider: take.provider, titleCard: take.titleCard }, { file: "images/S001_" + take.file.split("_")[1] + "_title_v2.png", version: 2, provider: "title card", titleCard: true });
  assert.deepEqual(io.files.get(take.file), a, "the picture is the card as drawn");
  assert.deepEqual(asked, [], "the image model was not asked");
  assert.equal(P.imageStatus(project, title, config), "ok");
  await P.generateShotImage({ project, shot: garage, config, io, ctx: { log() {} } });
  assert.equal(asked.length, 1, "every other shot is drawn by the image model as before");
  // Other words, or a larger frame: the card is drawn again.
  title.imagePrompt = title.imagePrompt.replace("COMING SOON", "THIS SUMMER");
  assert.equal(P.imageStatus(project, title, config), "stale");
  await P.generateShotImage({ project, shot: title, config, io, ctx: { log() {} } });
  config.video.upscale.enabled = true;
  assert.equal(P.imageStatus(project, title, config), "stale", "with upscaling on the frame is larger");
  assert.deepEqual(pngSize(io.files.get((await P.generateShotImage({ project, shot: title, config, io, ctx: { log() {} } })).file)), [2560, 1408]);
  config.video.upscale.enabled = false;
  await P.generateShotImage({ project, shot: title, config, io, ctx: { log() {} } });

  // Not animated: no video is owed or made, and the timeline shows the card for the whole shot even though an old video exists.
  assert.deepEqual(P.videoStatus(project, title, config), { status: "ok", titleCard: true, reason: "a title card is shown as it is" });
  assert.deepEqual(P.pendingWork(project, config, "video").map((it) => it.shot), [garage]);
  const len = P.timelineLength(title, config);
  assert.equal(len, P.shotLength(title, config), "the old clip's length does not count");
  assert.deepEqual(P.pictureClips(title, 0, len, config).map((c) => [c.kind, c.file, c.duration]), [["still", title.image.file, len]]);
  // It is the same in every version of the film: it does not count as one.
  assert.deepEqual(P.versionsOf(project).map((v) => v.model).sort(), ["flux3-klein", "tc"]);
  assert.ok(!P.versionsOf(project).some((v) => v.model === "title card"));
  // With no words at all there is nothing to draw.
  await assert.rejects(() => P.generateShotImage({ project: { ...project, title: "" }, shot: { ...plain, title: "", imagePrompt: "A black screen." }, config, io, ctx: {} }), /has no words[^]*quotation marks/);
});

test("the last frames of a clip are left off: no flash at the end of a shot, and no shot loses length", async () => {
  const config = mergeConfig({ video: { provider: "fl", providers: { fl: { minSeconds: 2, maxSeconds: 10 } } }, image: { provider: "fl", providers: { fl: {} } } });
  assert.equal(config.video.trimEndFrames, 2);
  const project = P.newProject("Wand");
  project.shots = B.parseScript("INT. TOWER - NIGHT\nMERLIN reads.\nSHOT: Forest\nTrees sway.\nSHOT: River\nWater flows.");
  const [a, b, c] = project.shots;
  const clip = (file, duration, extra = {}) => ({ file, duration, fps: 24, version: 1, ...extra });
  a.image = { file: "images/a.png" }; a.video = clip("video/a.mp4", 121 / 24); // 5.04s: the model's 8n+1 frames
  b.image = { file: "images/b.png" }; b.video = clip("video/b.mp4", 5);
  c.image = { file: "images/c.png" }; c.video = clip("video/c.mp4", 3); // much shorter than its shot

  // Two frames of every clip are not shown.
  assert.equal(P.videoSeconds(a.video, config), 4.958);
  assert.equal(P.videoSeconds(b.video, config), 4.917);
  assert.equal(P.videoSeconds({ duration: 5, fps: 48 }, config), 4.958, "counted in the clip's own frame rate");
  assert.equal(P.videoSeconds(null, config), 0);
  // A shot ends where its clip now ends: nothing stands in for two frames, and the next shot follows at once.
  assert.equal(P.timelineLength(a, config), 119 / 24, "in whole frames: 121 made, 119 shown");
  assert.equal(P.timelineLength(b, config), 118 / 24, "a clip a hair shorter than the shot's planned 5s ends the shot");
  const plan = P.planTimeline(project, config);
  const pics = plan.clips.filter((x) => x.kind !== "audio").map((x) => [x.kind, x.file, +x.start.toFixed(3), +x.duration.toFixed(3)]);
  assert.deepEqual(pics, [
    ["video", "video/a.mp4", 0, 4.958],
    ["video", "video/b.mp4", 4.958, 4.917],
    // A clip that is really too short for its shot is followed by the still, as before (and without its own last frames).
    ["video", "video/c.mp4", 9.875, 2.917], ["still", "images/c.png", 12.792, 2.083],
  ]);
  assert.equal(+plan.total.toFixed(3), 14.875);
  // The score follows the same lengths.
  assert.equal(Score.shotSpans(project, config).get(b.id).start, 119 / 24);

  // Switched off: every frame, as before.
  const all = mergeConfig({ video: { provider: "fl", trimEndFrames: 0, providers: { fl: { minSeconds: 2, maxSeconds: 10 } } }, image: { provider: "fl", providers: { fl: {} } } });
  assert.equal(P.videoSeconds(a.video, all), 121 / 24);
  assert.equal(P.timelineLength(a, all), 121 / 24);

  // New clips are made two frames longer, so a shot keeps the length it was planned at.
  const asked = [];
  REGISTRY.video.fl = async (req) => { asked.push(req); return { bytes: Uint8Array.from([2]), ext: "mp4" }; };
  const io = memoryIO();
  io.files.set("images/b.png", Uint8Array.from([1]));
  delete b.video;
  const take = await P.animateShot({ project, shot: b, config, io, ctx: { log() {}, cancel: makeCancel() } });
  assert.equal(asked[0].frames, 129, "5s and two frames more, on the model's 8n+1 grid");
  assert.ok(P.videoSeconds(take, config) >= P.shotLength(b, config), "what is shown covers the shot");
  assert.equal(P.timelineLength(b, config), P.onFrames(P.videoSeconds(take, config), config));
  asked.length = 0;
  await P.animateShot({ project, shot: { ...b, video: null, videoTakes: [] }, config: all, io, ctx: { log() {}, cancel: makeCancel() } });
  assert.equal(asked[0].frames, 121);

  // A locked cut keeps the lengths the editor gave it: a clip cut to its full length stays that long there.
  a.cut = { start: 0, duration: 121 / 24, file: "video/a.mp4" };
  assert.equal(P.timelineLength(a, config), 121 / 24);
  assert.deepEqual(P.pictureClips(a, 0, 121 / 24, config).map((x) => [x.kind, +x.duration.toFixed(3)]), [["video", 5.042]], "no still for two frames");
  // ...and one the editor trimmed shorter loses nothing.
  assert.deepEqual(P.pictureClips(a, 0, 3, config).map((x) => [x.kind, x.duration]), [["video", 3]]);
  // ...and one stretched well past its clip holds the still after the clip's good frames.
  assert.deepEqual(P.pictureClips(a, 0, 8, config).map((x) => [x.kind, +x.duration.toFixed(3)]), [["video", 4.958], ["still", 3.042]]);
});

test("a song keeps clear of the lines: it is written for the gaps and turned right down while somebody speaks", () => {
  const config = mergeConfig(null);
  assert.equal(config.score.duckSong, 24);
  const project = P.newProject("Wand");
  project.shots = B.parseScript("INT. TOWER - NIGHT\nMERLIN packs a bag.\nSHOT: The door\nHe looks back.\nMERLIN: Goodbye, old friend. I will not be back before the snow.\nSHOT: The road\nHe walks into the dawn.\nSHOT: The hill\nThe tower is small behind him.");
  const ids = project.shots.map((s) => s.id);
  const take = (f, extra = {}) => ({ file: f, duration: 60, key: "k", version: 1, bpm: 80, beat: null, ...extra });
  const song = Score.newCue("music", { shot: ids[0], toShot: ids[3], title: "Leaving", prompt: "folk ballad", lyrics: "[Verse]\nI go", audio: take("score/song.wav", { sung: true }) });
  Score.ensureScore(project).cues.push(song);

  // Where nobody speaks while it plays: before the line and after it.
  const gaps = Score.songGaps(project, config, song);
  assert.equal(gaps.length, 2);
  assert.equal(gaps[0][0], 0);
  const spans = Score.shotSpans(project, config);
  const total = [...spans.values()].reduce((t, s) => t + s.len, 0);
  assert.equal(gaps[1][1], Math.round(total * 10) / 10);
  assert.ok(gaps[0][1] > spans.get(ids[1]).start && gaps[1][0] < spans.get(ids[2]).start + 0.5, "the gap in the middle is the line");
  const share = Score.spokenShare(project, config, song);
  assert.ok(share > 0.1 && share < 0.4, `the line covers part of the cue (${share})`);
  assert.match(Score.buildLyricsPrompt(project, config, song), /People speak 1 line\(s\) during this stretch\. Nobody speaks, and the song is heard, from 0s to \d+s, from \d+s to \d+s \(\d+ seconds in all\)\./);
  // A cue that is all talk has no gap to sing in.
  const talk = Score.newCue("music", { shot: ids[1], toShot: ids[1], seconds: 4, at: 0.3, prompt: "x" });
  assert.deepEqual(Score.songGaps(project, config, talk), []);
  assert.match(Score.buildLyricsPrompt(project, config, talk), /the song is heard, almost nowhere: there is hardly a gap\./);
  assert.ok(Score.spokenShare(project, config, talk) > 0.8);

  // In the mix a song drops by 24 dB around the line, a little before it and a little after; an instrumental piece by 9 dB as before.
  const mixOf = (cfg) => Score.planScore(project, cfg, { audioTracks: 4 }).clips.flatMap((x) => x.members || []).find((m) => m.file === "score/song.wav");
  const sung = mixOf(config).duck;
  assert.equal(sung.depth, 24);
  assert.deepEqual([sung.attack, sung.release], [0.45, 0.9]);
  song.audio = take("score/song.wav");
  const plain = mixOf(config).duck;
  assert.equal(plain.depth, 9);
  assert.deepEqual([plain.attack, plain.release], [0.3, 0.6]);
  assert.deepEqual(sung.windows.map(([x, y]) => [+(x + 0.25).toFixed(2), +(y - 0.25).toFixed(2)]), plain.windows, "the same lines, with a quarter second more room either side");
  // With ducking of instrumental music switched off, a song still gives way; only duckSong 0 leaves it up.
  song.audio = take("score/song.wav", { sung: true });
  assert.equal(mixOf(mergeConfig({ score: { duckMusic: 0 } })).duck.depth, 24);
  assert.equal(mixOf(mergeConfig({ score: { duckMusic: 0, duckSong: 0 } })).duck, undefined);
  song.audio = take("score/song.wav");
  assert.equal(mixOf(mergeConfig({ score: { duckMusic: 0 } })).duck, undefined, "and an instrumental piece is then left alone, as before");
});

test("several Shorts: a story with the one Short of 0.24/0.25 keeps it, its render and its uploads; new ones are numbered; notes go to the text model", () => {
  const { config, project } = film();
  const ids = project.shots.map((s) => s.id);
  // As 0.25.0 kept it.
  const old = { file: "publish/W Short v1.mp4", version: 1 };
  project.publish = { short: { shots: [ids[1], ids[2]], caption: "Old caption", title: "Old title", version: 1, sequence: "W – Short v1" }, shortRender: old, shortRenderTakes: [old], uploads: [{ kind: "short", id: "a" }, { id: "film" }] };
  const list = Shorts.shortsOf(project);
  assert.equal(list.length, 1);
  const [first] = list;
  assert.deepEqual({ shots: first.shots, caption: first.caption, n: first.n, render: first.render, takes: first.renderTakes, sequence: first.sequence, notes: first.notes }, { shots: [ids[1], ids[2]], caption: "Old caption", n: 1, render: old, takes: [old], sequence: "W – Short v1", notes: "" });
  assert.ok(!("short" in project.publish) && !("shortRender" in project.publish), "the old places are cleared");
  assert.equal(project.publish.uploads[0].shortId, first.id, "its upload is its");
  assert.equal(project.publish.uploads[1].shortId, undefined);
  assert.equal(Shorts.ensureShort(project), first);
  assert.equal(Shorts.shortName(first), "Short");

  // Another: numbered on, shown, the first left as it is.
  const second = Shorts.addShort(project);
  assert.deepEqual([second.n, Shorts.shortName(second), Shorts.ensureShort(project) === second, second.shots.length], [2, "Short 2", true, 0]);
  assert.equal(Shorts.shotsText(project, first), "2-3");
  // What the text model is told: the other Short's moment (to choose another), and the notes with the cut as it is.
  let prompt = Shorts.buildShortPrompt(project, config, second);
  assert.match(prompt, /OTHER SHORTS ALREADY CUT FROM THIS FILM \(choose a different moment\):\n- shots 2, 3: "Old caption"$/);
  assert.doesNotMatch(prompt, /NOTES/);
  first.notes = "  shorter, end on the beard ";
  prompt = Shorts.buildShortPrompt(project, config, first);
  assert.match(prompt, /THE CUT AS IT IS NOW: shots 2, 3 \(\d+ seconds\); caption "Old caption"; title "Old title"\n\nTHE DIRECTOR'S NOTES ON IT: shorter, end on the beard$/);
  assert.doesNotMatch(prompt, /OTHER SHORTS/, "the second has no shots yet");
  assert.match(Shorts.SHORT_SYSTEM, /director's notes on the cut as it is now, change what they ask for and keep the rest/);
  // The model's answer goes to the Short it was asked about.
  Shorts.applyShortPick(project, config, { shots: [5, 6], caption: "Owl", title: "T" }, second);
  assert.deepEqual([Shorts.shotsText(project, second), Shorts.shotsText(project, first)], ["5-6", "2-3"]);
  // Each Short's own sequence, background and upload text.
  assert.deepEqual(Shorts.shortStory(project, config, first).story.shots.map((s) => s.id), [ids[1], ids[2]]);
  assert.match(Shorts.shortResource(project, config, { snippet: {}, status: {} }, "", second).snippet.title, /^T #Shorts$/);

  // Removing: the shown one goes, the next is shown; the last one stays.
  project.publish.shortSel = 0;
  assert.equal(Shorts.removeShort(project, 0), first);
  assert.deepEqual([Shorts.shortsOf(project).length, Shorts.ensureShort(project)], [1, second]);
  assert.equal(Shorts.removeShort(project, 5), null);
  Shorts.removeShort(project, 0);
  assert.equal(Shorts.shortsOf(project).length, 1, "an empty one stands in: the card always has a Short to show");
});

test("trends: what people search for (the topic, and the topic with each letter), and the tags and title words of the popular videos ranked", async () => {
  const asked = [];
  const fetch = async (url) => {
    asked.push(url);
    if (/youtube\/v3\/videos/.test(url)) return response({ items: [
      { id: "v1", snippet: { title: "Wizard Prank Gone Wrong", channelTitle: "A", tags: ["Prank", "wizard", "comedy", "prank"], publishedAt: "2026-12-07T10:00:00Z" }, statistics: { viewCount: "3000000", likeCount: "90000", commentCount: "12" } },
      { id: "v2", snippet: { title: "The wizard who lost everything", channelTitle: "B", tags: ["wizard", "short film"] }, statistics: { viewCount: "500000" } },
      { id: "v3", snippet: { title: "Funniest prank of 2026", channelTitle: "C" }, statistics: { viewCount: "100000" } },
    ] });
    const q = decodeURIComponent(/q=([^&]+)$/.exec(url)[1]);
    if (q === "wizard") return response(JSON.stringify(["wizard", ["wizard", "wizard comedy", "wizard prank"]]));
    if (q === "wizard b") return response(JSON.stringify(["wizard b", ["wizard battle", "wizard prank"]]));
    if (q === "wizard z") return response("not json");
    return response(JSON.stringify([q, []]));
  };
  const t = await Ideas.gatherTrends({ fetch, token: async () => "at-1", region: "gb", categoryId: "23", query: " wizard " });
  assert.deepEqual([t.region, t.categoryId, t.query], ["GB", "23", "wizard"]);
  assert.equal(asked.filter((u) => /suggestqueries/.test(u)).length, 27);
  assert.deepEqual(t.searches, ["wizard comedy", "wizard prank", "wizard battle"], "each phrase once, in the order given");
  assert.deepEqual(t.tags.slice(0, 2), [{ tag: "wizard", videos: 2, views: 3500000 }, { tag: "prank", videos: 1, views: 3000000 }], "a tag counted once per video, most used first");
  assert.deepEqual(t.words, [{ word: "wizard", videos: 2, views: 3500000 }, { word: "prank", videos: 2, views: 3100000 }], "words in at least two titles; small words left out");
  assert.deepEqual({ id: t.popular[0].id, likes: t.popular[0].likes, published: t.popular[0].published }, { id: "v1", likes: 90000, published: "2026-12-07T10:00:00Z" });
  assert.deepEqual(t.notes, []);
  const text = Ideas.trendsText(t);
  assert.match(text, /SEARCHED FOR “wizard” \(3\)\nwizard comedy\nwizard prank\nwizard battle/);
  assert.match(text, /TAGS ON THE POPULAR VIDEOS\nwizard\t2 videos\t3\.5M views/);
  assert.match(text, /MOST POPULAR NOW\n1\. Wizard Prank Gone Wrong \| A \| 3\.0M views \| tags: Prank, wizard, comedy\n2\./);

  // Without a channel connected: the searches alone, and why; with deep off, the topic alone is asked.
  asked.length = 0;
  const bare = await Ideas.gatherTrends({ fetch, token: null, query: "wizard", deep: false });
  assert.deepEqual([bare.popular, bare.searches, asked.length], [[], ["wizard comedy", "wizard prank"], 1]);
  assert.match(bare.notes[0], /connect a YouTube channel/);
  // A chart YouTube will not give is said, and the rest still comes.
  const down = await Ideas.gatherTrends({ fetch: async (u) => (/videos/.test(u) ? response({}, { status: 403 }) : fetch(u)), token: async () => "x", query: "wizard", deep: false });
  assert.match(down.notes[0], /could not be read \(YouTube did not give its chart \(HTTP 403\)\)/);
  assert.equal(down.searches.length, 2);
});
