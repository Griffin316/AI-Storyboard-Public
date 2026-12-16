/* Several stories at once: AI Storyboard 2 to 4 are story panels of their own beside the first (each with
 * its story, its jobs, its log and its phone remote on the next port). No two panels open the same story;
 * a phone paired once reaches every one of them and switches between them. */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const crypto = require("node:crypto");
const { createRemote } = require("../cep/remote.js");
const { PAGE } = require("../cep/remote-page.js");
const { PANEL } = require("../cep/remote-panel.js");
const { REGISTRY } = require("../lib/providers.js");
const { boot, JSDOM } = require("./panel-boot.js");

const fresh = (k) => { for (const f of ["../cep/io.js"]) delete require.cache[require.resolve(f)]; return require("../cep/io.js"); };
const withPanel = (n, fn) => { const was = process.env.AISB_PANEL; process.env.AISB_PANEL = String(n); try { return fn(); } finally { if (was == null) delete process.env.AISB_PANEL; else process.env.AISB_PANEL = was; } };

test("each story panel remembers its own story, says which it has, and no two have the same", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-panels-"));
  const was = process.env.AISB_CONFIG_DIR;
  process.env.AISB_CONFIG_DIR = path.join(dir, "config");
  try {
    const io = fresh();
    const a = path.join(dir, "Alley"), b = path.join(dir, "Pier");
    fs.mkdirSync(a); fs.mkdirSync(b);
    withPanel(1, () => io.rememberFolder(a));
    withPanel(2, () => io.rememberFolder(b));
    assert.equal((await withPanel(1, () => io.restoreProjectFolder())).rootPath, a);
    assert.equal((await withPanel(2, () => io.restoreProjectFolder())).rootPath, b, "panel 2 keeps its own");
    assert.equal(await withPanel(3, () => io.restoreProjectFolder()), null, "panel 3 has none yet");
    withPanel(1, () => io.heartbeat(a, "The Alley", 8765));
    withPanel(2, () => io.heartbeat(b, "The Pier", 8766));
    assert.deepEqual(io.openPanels().map((p) => [p.panel, p.title, p.port]), [[1, "The Alley", 8765], [2, "The Pier", 8766]]);
    assert.equal(withPanel(2, () => io.openElsewhere(a)), 1, "the Alley is open in the first panel");
    assert.equal(withPanel(1, () => io.openElsewhere(a)), 0, "not elsewhere for the panel that has it");
    // A panel that stopped saying so is not open any more.
    const f = path.join(process.env.AISB_CONFIG_DIR, "open", "2.json");
    fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, "utf8")), at: Date.now() - 60000 }));
    assert.deepEqual(io.openPanels().map((p) => p.panel), [1]);
    withPanel(1, () => io.closing());
    assert.deepEqual(io.openPanels(), []);
  } finally {
    if (was == null) delete process.env.AISB_CONFIG_DIR; else process.env.AISB_CONFIG_DIR = was;
  }
});

test("a story panel's remote: pages of the same computer may call it, others may not; a phone paired in another panel is known", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-cors-"));
  const token = crypto.randomBytes(24).toString("hex");
  const hash = crypto.createHash("sha256").update(token).digest("hex");
  let shared = [];
  const remote = createRemote({ page: () => PAGE, getState: () => ({ title: "The Pier" }), root: () => dir, onAsk() {}, onApprove() {}, onAction() {}, phones: [], reloadPhones: async () => shared });
  const port = await remote.start(0, "127.0.0.1");
  try {
    const get = (headers = {}, method = "GET") => fetch(`http://127.0.0.1:${port}/api/state`, { method, headers: { "X-Remote-Token": token, ...headers } });
    assert.equal((await get()).status, 401, "not paired anywhere yet");
    shared = [{ name: "Phone", hash, at: 1 }]; // paired in the first panel
    const ok = await get({ Origin: "http://127.0.0.1:8765" });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).title, "The Pier");
    assert.equal(ok.headers.get("access-control-allow-origin"), "http://127.0.0.1:8765", "the phone page on another port of this computer");
    const other = await get({ Origin: "http://evil.example" });
    assert.equal(other.headers.get("access-control-allow-origin"), null, "another site is not let in");
    const pre = await fetch(`http://127.0.0.1:${port}/api/state`, { method: "OPTIONS", headers: { Origin: "http://127.0.0.1:8765", "Access-Control-Request-Headers": "x-remote-token" } });
    assert.equal(pre.status, 204);
    assert.match(pre.headers.get("access-control-allow-headers"), /X-Remote-Token/);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/state`, { method: "OPTIONS", headers: { Origin: "http://evil.example" } })).status, 403);
  } finally {
    await remote.stop();
  }
});

test("the phone page switches between the stories open on the PC; the story frame takes the key along", () => {
  assert.match(PAGE, /<select id="storypick" class="storypick hidden"/);
  assert.match(PAGE, /BASE = storyPort && storyPort !== here \? location\.protocol \+ "\/\/" \+ location\.hostname \+ ":" \+ storyPort : ""/);
  assert.match(PAGE, /fetch\(BASE \+ url/);
  assert.match(PAGE, /f\.src = BASE \+ "\/panel#t=" \+ encodeURIComponent\(token\)/);
  assert.match(PAGE, /if \(BASE\) \{ setStory\(0\); return; \}/, "a closed story's panel: back to the first story");
  assert.match(PANEL, /var hk = \/\[#&\]t=\(\[\^&\]\+\)\/\.exec\(location\.hash/);
  for (const page of [PAGE, PANEL]) for (const m of page.matchAll(/<script>([\s\S]*?)<\/script>/g)) new Function(m[1]);
});

test("panel 2: keeps the story chosen in it whatever project is in front, will not open one open in panel 1, runs its remote on the next port and lists the stories", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-panel2-"));
  const alley = path.join(tmp, "Alley"), pier = path.join(tmp, "Pier");
  fs.mkdirSync(alley); fs.mkdirSync(pier);
  fs.writeFileSync(path.join(pier, "storyboard.json"), JSON.stringify({ title: "The Pier", shots: [], cast: [], locations: [] }));
  const was = process.env.AISB_PANEL;
  process.env.AISB_PANEL = "2";
  REGISTRY.tts.fake = REGISTRY.tts.fake || (async () => ({ bytes: new Uint8Array(0), ext: "wav" }));
  // The first panel has the Alley open (it says so in the shared config folder).
  fs.mkdirSync(path.join(tmp, "config", "open"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "config", "open", "1.json"), JSON.stringify({ panel: 1, folder: alley, title: "The Alley", port: 8765, at: Date.now() }));
  const b = await boot(tmp, pier, { config: {
    llm: { provider: "none" }, tts: { provider: "fake" }, score: { provider: "fake" }, image: { provider: "fake", staging: false }, video: { provider: "fake" },
    premiere: { followProject: true }, remote: { enabled: true, port: 0 },
  } });
  const { S } = b;
  try {
    await b.until(() => S.panel === 2, "it knows it is panel 2");
    assert.equal(await globalThis.aiStoryboard.followProject(), false, "it does not follow Premiere's project");
    await b.click('[data-action="chooseFolder"]'); // the boot's folder dialog picks the Pier
    await b.until(() => S.folder && S.project.title === "The Pier", "its story");
    assert.match(b.doc.querySelector(".folderline").textContent, /Panel 2/);
    assert.ok(b.doc.querySelector('[data-action="newStoryPanel"]'));
    // The Alley is the first panel's: not opened here.
    const io = require("../cep/io.js");
    const ok = await (async () => { const { openFolder } = globalThis.aiStoryboard; return openFolder ? openFolder(io.folderIO(alley)) : null; })();
    if (ok !== null) assert.equal(ok, false);
    assert.equal(S.project.title, "The Pier", "the Pier stays open");
    // Its remote, and the stories the phone can pick from.
    await b.until(() => S.remote.server && S.remote.port, "its remote");
    const open = JSON.parse(fs.readFileSync(path.join(tmp, "config", "open", "2.json"), "utf8"));
    assert.deepEqual([open.panel, open.folder, open.title, open.port], [2, pier, "The Pier", S.remote.port]);
    const token = (await (await fetch(`http://127.0.0.1:${S.remote.port}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: S.remote.server.code().value }) })).json()).token;
    const st = await (await fetch(`http://127.0.0.1:${S.remote.port}/api/state`, { headers: { "X-Remote-Token": token } })).json();
    assert.equal(st.panel, 2);
    assert.deepEqual(st.stories.map((x) => [x.panel, x.title]), [[1, "The Alley"], [2, "The Pier"]]);
  } finally {
    if (S.remote.server) await S.remote.server.stop();
    b.close();
    if (was == null) delete process.env.AISB_PANEL; else process.env.AISB_PANEL = was;
  }
});

test("the phone starts another story: one the PC has had, or a new one by name; it opens in the next free story panel, which opens it as it starts", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-phonepanel-"));
  const alley = path.join(tmp, "Films", "Alley"), pier = path.join(tmp, "Films", "Pier");
  fs.mkdirSync(alley, { recursive: true }); fs.mkdirSync(pier, { recursive: true });
  fs.writeFileSync(path.join(pier, "storyboard.json"), JSON.stringify({ title: "The Pier", shots: [], cast: [], locations: [] }));
  REGISTRY.tts.fake = REGISTRY.tts.fake || (async () => ({ bytes: new Uint8Array(0), ext: "wav" }));
  const b = await boot(tmp, alley, { config: {
    llm: { provider: "none" }, tts: { provider: "fake" }, score: { provider: "fake" }, image: { provider: "fake", staging: false }, video: { provider: "fake" },
    premiere: { followProject: false }, remote: { enabled: true, port: 0 },
  } });
  const { S } = b;
  const opened = [];
  b.host.openPanel = (n) => { opened.push(n); return true; };
  const io = require("../cep/io.js");
  io.noteRecent(pier); // a story this PC has had
  const call = async (p, { method = "GET", token = "", body } = {}) => (await fetch(`http://127.0.0.1:${S.remote.port}${p}`, { method, headers: { "Content-Type": "application/json", ...(token ? { "X-Remote-Token": token } : {}) }, body: body ? JSON.stringify(body) : undefined })).json();
  try {
    await b.click('[data-action="chooseFolder"]');
    await b.until(() => S.remote.server && S.folder, "ready");
    const token = (await call("/api/pair", { method: "POST", body: { code: S.remote.server.code().value } })).token;
    const st = await call("/api/state", { token });
    assert.ok(st.known.some((k) => k.folder === pier && k.title === "The Pier"), JSON.stringify(st.known));
    // A story it has had.
    const r1 = await call("/api/action", { method: "POST", token, body: { name: "newStoryPanel", folder: pier } });
    assert.equal(r1.panel, 2);
    assert.deepEqual(opened, [2]);
    assert.match(r1.message, /Opening it in AI Storyboard 2/);
    // Panel 2, as it starts, takes the story it was asked to open (once).
    assert.equal(withPanel(2, () => io.takeRequest()), pier);
    assert.equal(withPanel(2, () => io.takeRequest()), "");
    // A folder the phone makes up is not opened.
    assert.match((await call("/api/action", { method: "POST", token, body: { name: "newStoryPanel", folder: "/etc" } })).message, /not one this PC knows/);
    // A new story by name: a folder beside this one, with a story in it, in the next free panel.
    io.heartbeat.call(null); // (this panel's own heartbeat is written by the panel)
    fs.mkdirSync(path.join(tmp, "config", "open"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "config", "open", "2.json"), JSON.stringify({ panel: 2, folder: pier, title: "The Pier", port: 0, at: Date.now() }));
    const r2 = await call("/api/action", { method: "POST", token, body: { name: "newStoryPanel", storyName: "Night: Shift" } });
    assert.equal(r2.panel, 3, "2 is busy with the Pier");
    const made = path.join(tmp, "Films", "Night Shift");
    assert.equal(JSON.parse(fs.readFileSync(path.join(made, "storyboard.json"), "utf8")).title, "Night Shift");
    assert.equal(withPanel(3, () => io.takeRequest()), made);
    // The Pier is open in panel 2 already: the phone is sent there.
    const r3 = await call("/api/action", { method: "POST", token, body: { name: "newStoryPanel", folder: pier } });
    assert.equal(r3.panel, 2);
    assert.match(r3.message, /open already in AI Storyboard 2/);
    const { PAGE } = require("../cep/remote-page.js");
    assert.match(PAGE, /<option value="new">\+ New story…<\/option>/);
    assert.match(PAGE, /req\.storyName = body\.name/);
  } finally {
    if (S.remote.server) await S.remote.server.stop();
    b.close();
  }
});

test("a suggested film becomes a story of its own: its folder, the next free story panel, its script written there as it opens; the phone follows", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-ideapanel-"));
  const alley = path.join(tmp, "Films", "Alley");
  fs.mkdirSync(alley, { recursive: true });
  REGISTRY.tts.fake = REGISTRY.tts.fake || (async () => ({ bytes: new Uint8Array(0), ext: "wav" }));
  const asked = [];
  REGISTRY.llm.ideallm = async (req) => { asked.push(req.prompt); return "EXT. HARBOR - NIGHT\nA lighthouse keeper sees a second light.\nKEEPER: That's not ours."; };
  const b = await boot(tmp, alley, { config: {
    llm: { provider: "ideallm" }, tts: { provider: "fake" }, score: { provider: "fake" }, image: { provider: "fake", staging: false }, video: { provider: "fake" },
    premiere: { followProject: false }, remote: { enabled: true, port: 0 },
  } });
  const { S } = b;
  const opened = [];
  b.host.openPanel = (n) => { opened.push(n); return true; };
  const io = require("../cep/io.js");
  try {
    await b.click('[data-action="chooseFolder"]');
    await b.until(() => S.remote.server && S.folder, "ready");
    const idea = { title: "The Second Light", logline: "A lighthouse keeper sees a light that should not be there.", hook: "", why: "", thumbnail: "Two lights", short: "", keywords: [] };
    S.project.ideas = { list: [idea], seconds: 45 };
    S.project.script = "EXT. ALLEY - NIGHT\nMilo waits.";
    await b.click('[data-tab="script"]');
    assert.ok(b.doc.querySelector('[data-action="ideaPanel"][data-i="0"]'), "each idea has New story");
    await b.click('[data-action="ideaPanel"][data-i="0"]');
    assert.deepEqual(opened, [2]);
    const made = path.join(tmp, "Films", "The Second Light");
    const saved = JSON.parse(fs.readFileSync(path.join(made, "storyboard.json"), "utf8"));
    assert.deepEqual([saved.title, saved.pendingIdea.title, saved.ideas.seconds], ["The Second Light", "The Second Light", 45]);
    assert.equal(withPanel(2, () => io.takeRequest()), made);
    assert.equal(S.project.script, "EXT. ALLEY - NIGHT\nMilo waits.", "this story is as it was");
    // The phone is told to follow.
    const token = (await (await fetch(`http://127.0.0.1:${S.remote.port}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: S.remote.server.code().value }) })).json()).token;
    const st = await (await fetch(`http://127.0.0.1:${S.remote.port}/api/state`, { headers: { "X-Remote-Token": token } })).json();
    assert.equal(st.switchTo.panel, 2);
    // The panel that opens it writes its script at once (here: this one, standing in for AI Storyboard 2).
    await globalThis.aiStoryboard.openFolder(io.folderIO(made));
    await b.until(() => !S.jobs.size && S.project.script.includes("lighthouse"), "its script is written");
    assert.match(asked.at(-1), /The Second Light/);
    assert.equal(S.project.title, "The Second Light");
    assert.equal(S.project.pendingIdea, undefined, "written once");
    // A second idea of the same name gets a folder of its own.
    await b.click('[data-action="chooseFolder"]');
    await b.until(() => S.folder && S.folder.rootPath === alley, "back to the Alley");
    S.project.ideas = { list: [idea], seconds: 45 };
    fs.mkdirSync(path.join(tmp, "config", "open"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "config", "open", "2.json"), JSON.stringify({ panel: 2, folder: made, title: "The Second Light", port: 0, at: Date.now() }));
    await b.click('[data-tab="script"]');
    await b.click('[data-action="ideaPanel"][data-i="0"]');
    assert.deepEqual(opened, [2, 3]);
    assert.ok(fs.existsSync(path.join(tmp, "Films", "The Second Light 2", "storyboard.json")));
  } finally {
    if (S.remote.server) await S.remote.server.stop();
    b.close();
  }
});

test("a song becomes a music video of its own: the song goes into a new story, which isolates its vocals, cuts it into shots and writes the pictures as it opens", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const A = require("../lib/audio.js");
  const MV = require("../lib/musicvideo.js");
  const RATE = 16000;
  const tone = (seconds, sung) => { const n = seconds * RATE, ch = new Float32Array(n); for (let b = 0; b * 0.5 < seconds; b++) for (let i = 0; i < 0.1 * RATE && b * 0.5 * RATE + i < n; i++) ch[b * 0.5 * RATE + i] += 0.5 * Math.exp(-i / 800) * Math.sin(i / 20); for (const [a, z] of sung) for (let i = a * RATE; i < z * RATE; i++) ch[i] += 0.3 * Math.sin((2 * Math.PI * 330 * i) / RATE); return A.encodeWav([ch, ch.slice()], RATE, 16); };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-mvpanel-"));
  const alley = path.join(tmp, "Films", "Alley");
  fs.mkdirSync(path.join(alley, "uploads"), { recursive: true });
  fs.writeFileSync(path.join(alley, "uploads", "neon_rain.wav"), Buffer.from(tone(16, [[2, 7], [10, 14]])));
  REGISTRY.tts.fake = async () => ({ bytes: tone(1, []), ext: "wav" });
  REGISTRY.image.fake = REGISTRY.image.fake || (async () => ({ bytes: Uint8Array.from([1]), ext: "png" }));
  REGISTRY.llm.mvpanel = async (req) => JSON.stringify({ shots: [{ shot: 1, title: "Neon", location: "Neon Street", time: "Night", characters: [], description: "Neon in rain.", motion: "Slow push." }] });
  const b = await boot(tmp, alley, { config: {
    llm: { provider: "mvpanel" }, tts: { provider: "fake" }, score: { provider: "fake" }, image: { provider: "fake", staging: false }, video: { provider: "fake", providers: { fake: { minSeconds: 2, maxSeconds: 6 } } },
    premiere: { followProject: false },
  } });
  const { S } = b;
  const opened = [];
  b.host.openPanel = (n) => { opened.push(n); return true; };
  b.host.stemsInstalled = () => true;
  b.host.separateStems = async ({ outDir }) => {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "vocals.wav"), Buffer.from(tone(16, [[2, 7], [10, 14]])));
    fs.writeFileSync(path.join(outDir, "instrumental.wav"), Buffer.from(tone(16, [])));
    return { ok: true, vocals: path.join(outDir, "vocals.wav"), instrumental: path.join(outDir, "instrumental.wav"), peak: 0.8, model: "m" };
  };
  const io = require("../cep/io.js");
  try {
    await b.click('[data-action="chooseFolder"]');
    await b.until(() => S.folder, "ready");
    await b.click('[data-tab="script"]');
    assert.ok(b.doc.querySelector('[data-action="mvNewStory"][data-own="audio"]'), "on the Script tab, on the PC and the phone");
    await globalThis.aiStoryboard.actions.mvNewStory({ dataset: { file: "uploads/neon_rain.wav", name: "Neon Rain.wav" } });
    assert.deepEqual(opened, [2]);
    const made = path.join(tmp, "Films", "Neon Rain");
    const saved = JSON.parse(fs.readFileSync(path.join(made, "storyboard.json"), "utf8"));
    assert.deepEqual([saved.title, saved.pendingSong.file], ["Neon Rain", "uploads/neon_rain.wav"]);
    assert.ok(fs.existsSync(path.join(made, "uploads", "neon_rain.wav")), "the song is in the new story");
    assert.equal(withPanel(2, () => io.takeRequest()), made);
    assert.equal(S.project.musicVideo, undefined, "this story is as it was");
    // The panel that opens it sets the music video up by itself (here: this one, standing in for AI Storyboard 2).
    await globalThis.aiStoryboard.openFolder(io.folderIO(made));
    await b.until(() => !S.jobs.size && S.project.shots.length && S.project.shots[0].title === "Neon", "the music video is set up", 30000);
    assert.deepEqual([...S.errors.values()], []);
    const cue = MV.songCue(S.project);
    assert.ok(cue && cue.audio.stems, "its vocals are isolated");
    assert.ok(S.project.shots.every((x) => x.mv));
    assert.equal(S.project.pendingSong, undefined, "once");
    // From the phone too: a song sent to the story open now, then the new story.
    const { PAGE } = require("../cep/remote-page.js");
    assert.match(PAGE, /api\("POST", "\/api\/action", \{ name: "newStoryPanel", song: j\.file, songName: f\.name \|\| "" \}\)/);
  } finally {
    b.close();
  }
});

test("a new story by name opens on the chat: the assistant starts setting it up with what the phone said", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const { response } = require("./helpers.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-chatstart-"));
  const alley = path.join(tmp, "Films", "Alley");
  fs.mkdirSync(alley, { recursive: true });
  REGISTRY.tts.fake = REGISTRY.tts.fake || (async () => ({ bytes: new Uint8Array(0), ext: "wav" }));
  const b = await boot(tmp, alley, { config: {
    llm: { provider: "ollama" }, tts: { provider: "fake" }, score: { provider: "fake" }, image: { provider: "fake", staging: false }, video: { provider: "fake" },
    premiere: { followProject: false }, remote: { enabled: true, port: 0 },
  } });
  const { S } = b;
  const sent = [];
  b.host.fetch = async (url, init = {}) => {
    if (/\/api\/chat/.test(url)) { sent.push(JSON.parse(init.body)); return response({ message: { role: "assistant", content: "Who is in it, and how long should it be?" }, done_reason: "stop", done: true }); }
    return response({ models: [] });
  };
  b.host.openPanel = () => true;
  const io = require("../cep/io.js");
  try {
    await b.click('[data-action="chooseFolder"]');
    await b.until(() => S.remote.server && S.folder, "ready");
    const token = (await (await fetch(`http://127.0.0.1:${S.remote.port}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: S.remote.server.code().value }) })).json()).token;
    const r = await (await fetch(`http://127.0.0.1:${S.remote.port}/api/action`, { method: "POST", headers: { "Content-Type": "application/json", "X-Remote-Token": token }, body: JSON.stringify({ name: "newStoryPanel", storyName: "Night Shift", about: "a night nurse who hears a patient that is not there" }) })).json();
    assert.equal(r.panel, 2);
    const made = path.join(tmp, "Films", "Night Shift");
    assert.match(JSON.parse(fs.readFileSync(path.join(made, "storyboard.json"), "utf8")).pendingChat.text, /“Night Shift”: a night nurse/);
    // Its panel opens on the chat, with the assistant on it (here: this one, standing in for AI Storyboard 2).
    await globalThis.aiStoryboard.openFolder(io.folderIO(made));
    await b.until(() => !S.assistant.running && S.assistant.transcript.some((m) => m.kind === "assistant"), "the assistant answers");
    assert.equal(S.tab, "assistant");
    const first = sent[0].messages.find((m) => m.role === "user");
    assert.match(first.content, /I'm starting a new story, “Night Shift”: a night nurse/);
    assert.match(sent[0].messages[0].content, /A new story \(no script and no shots, just started\): set it up with the user in the chat first/);
    assert.ok(sent[0].tools.some((t) => t.function.name === "write_script"));
    // write_script puts the script and the title on the Script tab.
    const tools = require("../lib/assistant.js").createTools(globalThis.aiStoryboard.assistantApp());
    await tools.find((t) => t.name === "write_script").run({ script: "INT. WARD - NIGHT\nA bed rattles.\nNURSE: Hello?", title: "Night Shift" });
    assert.match(S.project.script, /^INT\. WARD - NIGHT/);
    const { PAGE } = require("../cep/remote-page.js");
    assert.match(PAGE, /id="newstory-about"/);
    assert.match(PAGE, /if \(toChat\) \{ var cb = document\.querySelector\('nav button\[data-tab="chat"\]'\)/);
  } finally {
    if (S.remote.server) await S.remote.server.stop();
    b.close();
  }
});

test("a story panel that stopped without closing says, as it starts again, what it was doing then (and keeps it)", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-crash-"));
  const story = path.join(tmp, "Song");
  fs.mkdirSync(story);
  fs.mkdirSync(path.join(tmp, "config", "panels"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "config", "panels", "1.json"), JSON.stringify({ clean: false, panel: 1, at: Date.now() - 60000, title: "flap_your_wings", shots: 46, tab: "shots", jobs: ["Image: Shot 12 (sampling 4/8)"], rssMB: 3900, jsHeapMB: 1800, log: ["…"] }));
  REGISTRY.tts.fake = REGISTRY.tts.fake || (async () => ({ bytes: new Uint8Array(0), ext: "wav" }));
  const b = await boot(tmp, story);
  const { S } = b;
  try {
    await b.until(() => S.logs.some((l) => /stopped without closing/.test(l.msg)), "the report");
    const said = S.logs.find((l) => /stopped without closing/.test(l.msg)).msg;
    assert.match(said, /with “flap_your_wings” open \(46 shots, the shots tab\), while Image: Shot 12 \(sampling 4\/8\)\. It was using 3900 MB \(1800 MB of it the page\)\./);
    const kept = fs.readdirSync(path.join(tmp, "config", "crashes"));
    assert.equal(kept.length, 1);
    // This start's own record is written as it runs, and marked clean when it closes.
    await b.click('[data-action="chooseFolder"]');
    globalThis.aiStoryboard.actions; // (the panel is up)
    await b.until(() => { try { return JSON.parse(fs.readFileSync(path.join(tmp, "config", "panels", "1.json"), "utf8")).clean === false && Date.now() - JSON.parse(fs.readFileSync(path.join(tmp, "config", "panels", "1.json"), "utf8")).at < 20000; } catch { return false; } }, "its own record");
    b.win.dispatchEvent(new b.win.Event("beforeunload"));
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, "config", "panels", "1.json"), "utf8")).clean, true);
  } finally {
    b.close();
  }
});

test("a second story panel in the same Node starts its own copy of the plugin (not the first panel's, already loaded)", () => {
  const vm = require("node:vm");
  const ext = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-twoboot-"));
  fs.mkdirSync(path.join(ext, "cep"));
  fs.copyFileSync(path.join(__dirname, "..", "cep", "boot.js"), path.join(ext, "cep", "boot.js"));
  fs.writeFileSync(path.join(ext, "main.js"), "globalThis.__aisbStarts = (globalThis.__aisbStarts || 0) + 1; require('./lib/x.js');");
  fs.mkdirSync(path.join(ext, "lib"));
  fs.writeFileSync(path.join(ext, "lib", "x.js"), "globalThis.__aisbX = (globalThis.__aisbX || 0) + 1;");
  const src = fs.readFileSync(path.join(ext, "cep", "boot.js"), "utf8");
  const page = () => {
    const app = { firstChild: null, innerHTML: "", appendChild() { this.firstChild = {}; } };
    return {
      document: { getElementById: () => app, documentElement: { style: { setProperty() {} } }, createElement: () => ({ style: {} }) },
      window: { addEventListener() {}, location: { pathname: path.join(ext, "cep", "index.html").replace(/\\/g, "/") }, cep_node: { require }, __adobe_cep__: { getHostEnvironment: () => "{}", addEventListener() {} } },
      setTimeout: () => 0, __dirname: path.join(ext, "cep"), require,
    };
  };
  globalThis.__aisbStarts = 0; globalThis.__aisbX = 0;
  for (let i = 0; i < 2; i++) { const ctx = page(); ctx.window.document = ctx.document; vm.runInNewContext(src, { ...ctx, globalThis }); }
  assert.equal(globalThis.__aisbStarts, 2, "both panels started");
  assert.equal(globalThis.__aisbX, 2, "with their own modules");
  delete globalThis.__aisbStarts; delete globalThis.__aisbX;
});

test("panel: the story switcher in the header opens a story this PC has had, or makes a new one beside this one, without a folder dialog", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-switch-"));
  const alley = path.join(tmp, "AI Stories", "the alley"), pier = path.join(tmp, "AI Stories", "the pier");
  fs.mkdirSync(alley, { recursive: true }); fs.mkdirSync(pier, { recursive: true });
  fs.writeFileSync(path.join(pier, "storyboard.json"), JSON.stringify({ title: "The Pier", shots: [], cast: [], locations: [] }));
  REGISTRY.tts.fake = REGISTRY.tts.fake || (async () => ({ bytes: new Uint8Array(0), ext: "wav" }));
  const b = await boot(tmp, alley);
  const { S } = b;
  const io = require("../cep/io.js");
  const change = async (sel, value) => { const el = b.doc.querySelector(sel); assert.ok(el, sel); el.value = value; el.dispatchEvent(new b.win.Event("change", { bubbles: true })); await b.idle(); };
  try {
    io.noteRecent(pier);
    await b.click('[data-action="chooseFolder"]');
    await b.until(() => S.folder && S.folder.rootPath === alley, "the alley");
    const pick = b.doc.querySelector('select[data-bind="ui.storyPick"]');
    assert.ok(pick, "a switcher in the header");
    assert.deepEqual([...pick.options].map((o) => o.textContent.trim()).slice(1), ["The Pier", "+ New story…", "Open a folder…"]);
    await change('select[data-bind="ui.storyPick"]', pier);
    await b.until(() => S.folder && S.folder.rootPath === pier && S.project.title === "The Pier", "the pier opens");
    // A new story by name: beside this one, open here.
    await change('select[data-bind="ui.storyPick"]', "new");
    assert.ok(b.doc.querySelector('input[data-bind="ui.newStoryName"]'));
    await change('input[data-bind="ui.newStoryName"]', "Night Shift");
    await b.click('[data-action="makeStory"]');
    const made = path.join(tmp, "AI Stories", "Night Shift");
    await b.until(() => S.folder && S.folder.rootPath === made, "the new story opens");
    assert.equal(S.project.title, "Night Shift");
    assert.equal(S.tab, "assistant", "on the chat, where it is set up");
  } finally {
    b.close();
  }
});
