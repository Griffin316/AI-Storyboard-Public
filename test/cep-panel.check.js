/* Boots the CEP extension the way Premiere does - cep/index.html + boot.js for the panel, and
 * cep/toolbar.html + toolbar.js for the toolbar strip in a second page - against the ExtendScript
 * fake, real files in a temp folder, and a shared CEP event bus. Then works through the flow. */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const vm = require("node:vm");
const { REGISTRY } = require("../lib/providers.js");
const U = require("../lib/util.js");
const { fakeExtendScriptPremiere, extendScriptEngine } = require("./fake-extendscript.js");

let JSDOM = null;
try {
  ({ JSDOM } = require(require.resolve("jsdom", { paths: [process.env.JSDOM_PATH, path.join(__dirname, ".."), path.join(__dirname, "../..")].filter(Boolean) })));
} catch { /* skipped below */ }

const ROOT = path.join(__dirname, "..");

test("CEP extension: boot, panel menu, toolbar strip, plan → voice → takes → read cut → fill, self-test", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-cep-"));
  const story = path.join(tmp, "Wand");
  fs.mkdirSync(story);
  process.env.AISB_CONFIG_DIR = path.join(tmp, "config");
  fs.mkdirSync(process.env.AISB_CONFIG_DIR);
  fs.writeFileSync(path.join(process.env.AISB_CONFIG_DIR, "config.json"), JSON.stringify({
    tts: { provider: "fake" },
    image: { provider: "fake", providers: { fake: { maxRefImages: 14 } } },
    video: { provider: "fake", providers: { fake: { minSeconds: 2, maxSeconds: 10 } } },
    score: { provider: "fake" },
  }));

  let imgN = 0;
  const scoreAsked = [];
  REGISTRY.score.fake = async (req) => {
    scoreAsked.push(req);
    const ch = new Float32Array(Math.round(req.duration * 8000)).fill(0.2);
    return { bytes: require("../lib/audio.js").encodeWav([ch, ch], 8000, 16), ext: "wav" };
  };
  REGISTRY.tts.fake = async (req) => ({ bytes: U.pcmToWav(new Uint8Array(Math.round(req.text.length / 10 * 24000) * 2), 24000), ext: "wav" });
  REGISTRY.image.fake = async () => ({ bytes: Uint8Array.from([++imgN]), ext: "png" });
  REGISTRY.video.fake = async (req) => ({ bytes: Uint8Array.from([req.frames]), ext: "mp4" });

  const mediaInfo = (p) => {
    if (/\.wav$/.test(p)) return { duration: U.wavDuration(new Uint8Array(fs.readFileSync(p))) };
    if (/\.mp4$/.test(p)) return { duration: fs.readFileSync(p)[0] / 24, width: 1280, height: 704, fps: 24 };
    return { width: 1280, height: 704 };
  };
  const premiere = fakeExtendScriptPremiere({ mediaInfo });
  const engine = extendScriptEngine(premiere);

  // One CEP runtime, two pages: events dispatched by one reach the listeners of both.
  const bus = [];
  const flyout = [];
  const opened = [];
  const makeCep = (extensionId) => ({
    evalScript: (script, cb) => setTimeout(() => cb(engine.evalScript(script)), 0),
    getHostEnvironment: () => JSON.stringify({ appName: "PPRO", appVersion: "25.2.3", appId: "PPRO" }),
    getExtensionId: () => extensionId,
    invokeSync: (name, arg) => { if (name === "setPanelFlyoutMenu") flyout.push(arg); },
    requestOpenExtension: (id) => opened.push(id),
    addEventListener: (type, fn) => bus.push({ type, fn }),
    dispatchEvent: (ev) => { for (const l of bus.filter((x) => x.type === ev.type)) setTimeout(() => l.fn(ev), 0); },
  });
  const emit = (type, data) => { for (const l of bus.filter((x) => x.type === type)) l.fn({ type, data: JSON.stringify(data) }); };

  const page = (file) => new JSDOM(fs.readFileSync(path.join(ROOT, "cep", file), "utf8").replace(/<script[^>]*><\/script>/, ""), { url: `file://${ROOT}/cep/${file}`, runScripts: "outside-only" }).window;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // --- the toolbar page starts first, while the main panel is still closed ---
  const tb = page("toolbar.html");
  tb.__adobe_cep__ = makeCep("com.wegenit.aistoryboard.toolbar");
  tb.eval(fs.readFileSync(path.join(ROOT, "cep/toolbar.js"), "utf8")); // runs inside the toolbar page, like a <script>
  const strip = tb.document.getElementById("strip");
  assert.match(strip.textContent, /Open the AI Storyboard panel/);
  strip.querySelector("[data-open]").click();
  assert.deepEqual(opened, ["com.wegenit.aistoryboard.panel"]);

  // --- the main panel boots through cep/boot.js ---
  const win = page("index.html");
  win.__adobe_cep__ = makeCep("com.wegenit.aistoryboard.panel");
  win.cep = { fs: { showOpenDialogEx: (multi, folder) => ({ err: 0, data: folder ? [story] : [] }) } };
  win.cep_node = { require };
  const played = [];
  global.Audio = class { constructor(src) { this.src = src; this.dataset = {}; } play() { played.push(this.src); return Promise.resolve(); } pause() {} addEventListener() {} };
  for (const k of ["document", "localStorage"]) global[k] = win[k];
  global.window = win;
  try {
    for (const f of ["main.js", "lib/platform.js", "cep/host.js", "cep/cep.js", "cep/io.js", "cep/premiere.js"]) delete require.cache[path.join(ROOT, f)];
    vm.runInThisContext(fs.readFileSync(path.join(ROOT, "cep/boot.js"), "utf8"), { filename: "boot.js" });
    const doc = win.document;
    assert.doesNotMatch(doc.getElementById("app").textContent, /could not start/, doc.getElementById("app").textContent);
    const S = globalThis.aiStoryboard.S;
    const idle = async () => { for (let i = 0; i < 600; i++) { await sleep(10); if (!S.jobs.size && i > 5) return; } throw new Error("jobs never finished"); };
    const q = (sel, root = doc) => root.querySelector(sel);
    const click = async (sel, root = doc) => { const el = q(sel, root); assert.ok(el, `element ${sel} exists`); el.click(); await idle(); };
    const text = () => doc.getElementById("app").textContent;
    const logText = () => S.logs.map((l) => l.msg).join("\n");
    const noErrors = () => assert.doesNotMatch(logText(), /✖/, logText());
    const type = (el, value) => { el.value = value; el.dispatchEvent(new win.Event("input", { bubbles: true })); };
    const shot = (i) => S.project.shots[i];
    await idle();
    assert.equal(require("../lib/platform.js").isCep, true);
    assert.match(logText(), /AI Storyboard \d+\.\d+\.\d+ ready$/m);
    const { VERSION } = require("../lib/version.js");
    assert.equal(VERSION, require("../manifest.json").version, "the version shown is the version built");
    assert.equal(doc.querySelector(".folderline .version").textContent, `v${VERSION}`, "the header says which build is installed");

    /* panel menu */
    assert.equal(flyout.length, 1);
    assert.match(flyout[0], /<MenuItem Id="syncAnimatic" Label="Sync Animatic to Premiere"/);
    assert.match(flyout[0], /<MenuItem Label="---" \/>/);

    /* 1. plan */
    await click('[data-action="chooseFolder"]');
    assert.equal(S.folder.rootPath, story);
    type(q('[data-bind="project.script"]'), "INT. TOWER - NIGHT\nMERLIN reads.\nMERLIN: Hello there.\n> And so it began.\nSHOT: Forest\n[where: Forest]\nTrees sway.");
    await click('[data-action="breakdown"][data-method="rules"]');
    assert.equal(doc.querySelector('[data-tab="shots"]').textContent, "Shots2", "tab shows the shot count");
    emit("com.adobe.csxs.events.flyoutMenuClicked", { menuId: "syncAnimatic" }); // ☰ > Sync Animatic to Premiere
    await idle();
    noErrors();
    assert.ok(fs.existsSync(path.join(story, shot(0).card.file)), "placeholder card written to the story folder");
    assert.equal(premiere.project.activeSequence.name, "Wand – Animatic v1");
    assert.deepEqual(premiere.project.activeSequence.settings, { w: 1280, h: 704, fps: 24 });
    assert.deepEqual(premiere.track("V1").map((c) => [c.start, c.end]), [[0, 5], [5, 10]]);

    /* 2. the toolbar strip mirrors the panel and drives it */
    await sleep(30);
    assert.match(strip.textContent, /Voices2.*Images2.*Sync.*Read cut/s, "toolbar shows the panel's buttons and counts");
    assert.match(strip.textContent, /✓ Sync animatic/, "…and its status line");
    strip.querySelector('[data-action="batchTts"]').click();
    await sleep(30);
    await idle();
    assert.equal(shot(0).lines.filter((l) => l.audio).length, 2, "a click in the toolbar page ran the action in the panel");
    assert.ok(fs.existsSync(path.join(story, shot(0).lines[0].audio.file)));
    await sleep(30);
    assert.doesNotMatch(strip.textContent, /Voices2/, "toolbar updated after the job");

    /* voice preview plays inside the panel */
    await click('[data-action="preview"]');
    assert.equal(played.length, 1);
    assert.match(played[0], /^file:\/\/\/.*\/audio\/S001_\w{4}_L01_merlin_\w{4}_v1\.wav$/);
    assert.deepEqual(premiere.state.monitor, [], "Source Monitor not needed for voice clips");

    /* previews load from disk */
    await click(`[data-action="genImage"][data-shot="${shot(0).id}"][data-takes="3"]`);
    assert.deepEqual(shot(0).imageTakes.map((t) => t.version), [1, 2, 3]);
    assert.equal(q(`img[data-thumb="${shot(0).image.file}"]`).src, `file://${story}/${shot(0).image.file}`);
    await click(`[data-action="animate"][data-shot="${shot(0).id}"]`);
    await click(`[data-action="preview"][data-file="${shot(0).video.file}"]`);
    assert.deepEqual(premiere.state.monitor, [path.join(story, shot(0).video.file)], "video takes play in the Source Monitor");

    /* 3. timeline selection (polled) → selection bar; right-click menu is the panel's own */
    await click('[data-action="syncAnimatic"]');
    premiere.select((name) => /_vid_v1\.mp4$/.test(name));
    for (let i = 0; i < 300 && !S.selection.length; i++) await sleep(10);
    assert.deepEqual(S.selection, [shot(0).id], "selection picked up by polling");
    assert.match(q(".selbar").textContent, /Timeline: #1/);
    premiere.select(() => false);
    q(`[data-card="${shot(1).id}"]`).dispatchEvent(new win.MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 50 }));
    await sleep(30);
    assert.ok(q(".ctxmenu .ctxitem"), "HTML context menu");

    doc.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    /* 4. edit in Premiere, read the cut, fill in place */
    const v1 = premiere.entries("V1");
    v1[0].start.seconds = 0; v1[0].end.seconds = 4;
    v1[1].start.seconds = 4; v1[1].end.seconds = 10;
    premiere.addForeign("A3", path.join(tmp, "music.wav"), 0, 10);
    await click('[data-action="readCut"]');
    noErrors();
    assert.match(text(), /Locked to “Wand – Animatic v2”/);
    assert.deepEqual([shot(0).cut.duration, shot(1).cut.duration], [4, 6]);
    await click(`[data-action="toggleShot"][data-shot="${shot(1).id}"]`);
    if (!q(`[data-action="genImage"][data-shot="${shot(1).id}"]`)) await click(`[data-action="toggleShot"][data-shot="${shot(1).id}"]`);
    await click(`[data-action="genImage"][data-shot="${shot(1).id}"]:not([data-takes])`);
    await click(`[data-action="animate"][data-shot="${shot(1).id}"]:not([data-takes])`);
    assert.equal(shot(1).video.frames, 153, "rendered to the 6 s cut, and two frames more for the ones left off its end (on the model's 8n+1 grid)");
    await click('[data-action="fillCut"]');
    noErrors();
    assert.equal(premiere.project.sequences.length, 2, "filled in place");
    assert.deepEqual(premiere.track("V1").map((c) => [c.name.replace(/S\d+_\w{4}_/, ""), c.start, c.end]), [["vid_v1.mp4", 0, 4], ["vid_v1.mp4", 4, 10]]);
    assert.deepEqual(premiere.track("A3"), [{ name: "music.wav", start: 0, end: 10 }], "the editor's music is untouched");

    /* 4b. extra takes for every shot: added beside the existing ones, each shot's pick kept */
    await click('[data-tab="shots"]');
    // With one clip selected in the timeline the buttons act on that shot only.
    if (S.selection.length) assert.match(doc.querySelector(".takesbar").textContent, /Add takes to the 1 selected shot:/);
    premiere.select(() => false);
    for (let i = 0; i < 400 && S.selection.length; i++) await sleep(10);
    assert.match(doc.querySelector(".takesbar").textContent, /Add takes to every shot:/);
    const counts = (kind) => S.project.shots.map((s) => (s[`${kind}Takes`] || []).length);
    const picks = (kind) => S.project.shots.map((s) => (s[kind] ? s[kind].file : ""));
    const imagesBefore = counts("image"), picksBefore = picks("image");
    const addImages = '[data-action="allTakes"][data-kind="image"][data-takes="3"]';
    q(addImages).click();
    await sleep(30);
    assert.match(q(addImages).textContent, /^Make 6 images\? Click again$/, "asks before a batch this size");
    assert.deepEqual(counts("image"), imagesBefore, "nothing runs on the first click");
    await click(addImages);
    assert.deepEqual(counts("image"), imagesBefore.map((n) => n + 3), "three takes added to every shot");
    assert.deepEqual(picks("image").map((f, k) => (picksBefore[k] ? f === picksBefore[k] : !!f)), [true, true], "a shot's pick stays; a shot without one gets the newest");
    assert.ok(S.project.shots.every((s) => s.imageTakes.every((t) => fs.existsSync(path.join(story, t.file)))), "every take is its own file");
    const videosBefore = counts("video"), videoPicks = picks("video");
    const addVideos = '[data-action="allTakes"][data-kind="video"][data-takes="1"]';
    q(addVideos).click();
    await sleep(30);
    await click(addVideos);
    assert.deepEqual(counts("video"), videosBefore.map((n) => n + 1));
    assert.deepEqual(picks("video").map((f, k) => (videoPicks[k] && S.project.shots[k].video ? true : !!f)), [true, true]);
    assert.match(logText(), /Adding 3 image takes to 2 shot\(s\): 6 in all\..*Existing takes are kept\./);

    /* 4c. the score: spotted by the text model, generated, and filled into the locked cut beside the editor's music */
    const Score = require("../lib/score.js");
    const realLlm = REGISTRY.llm[S.config.llm.provider];
    REGISTRY.llm[S.config.llm.provider] = async (req) => {
      assert.match(req.prompt, /SHOT 1 \(4\.0s\)/, "the model is told the lengths of the locked cut");
      return JSON.stringify({
        music: [{ from: 1, to: 2, title: "Tower theme", prompt: "slow solo harp, intimate, no drums", bpm: 66, key: "E minor" }],
        ambience: [{ from: 2, to: 2, title: "Forest", prompt: "Wind in tall trees, distant birds." }],
        effects: [{ shot: 1, at: 3.2, seconds: 0.5, title: "Page", prompt: "A parchment page turns.", loudness: "soft" }],
      });
    };
    try {
      await click('[data-tab="score"]');
      assert.match(text(), /No score yet/);
      await click('[data-action="batchScore"]'); // spots first, then generates every cue
    } finally { REGISTRY.llm[S.config.llm.provider] = realLlm; }
    noErrors();
    assert.match(logText(), /Score spotted: 1 music cue, 1 ambience, 1 effect\./);
    const cues = Score.cuesOf(S.project);
    assert.deepEqual(cues.map((c) => [c.kind, !!c.audio]), [["music", true], ["ambience", true], ["sfx", true]]);
    assert.deepEqual(scoreAsked.map((r) => [r.kind, r.duration, r.bpm, r.key]), [["music", 15, 66, "E minor"], ["ambience", 6, 0, ""], ["sfx", 1, 0, ""]]);
    assert.ok(cues.every((c) => fs.existsSync(path.join(story, c.audio.file)) && /^score\//.test(c.audio.file)));
    assert.equal(doc.querySelectorAll(".cue").length, 3, "one row per cue on the Score tab");
    assert.equal(q(`[data-bind="cue.${cues[0].id}.title"]`).value, "Tower theme");
    await sleep(30);
    assert.doesNotMatch(strip.textContent, /Score\d/, "nothing left to generate, so the toolbar's Score button has no count");
    // The editor's own music lies on A3 for the whole film and the sequence has three audio tracks: the score stays off it.
    await click('[data-action="fillCut"]');
    assert.deepEqual(premiere.track("A3"), [{ name: "music.wav", start: 0, end: 10 }], "the editor's music is untouched");
    assert.match(logText(), /3 score clip\(s\) were not placed: your own clips lie where they would go/);
    // With a fourth audio track in the sequence, reading the cut again and filling puts the score there.
    premiere.project.activeSequence.addAudioTrack();
    await click('[data-action="readCut"]');
    await click('[data-action="fillCut"]');
    noErrors();
    assert.deepEqual(premiere.track("A4").map((c) => [c.start, c.end]), [[0, 10]], "music, ambience and the effect, mixed into one clip on the free track");
    assert.match(premiere.track("A4")[0].name, /^tower-theme_[0-9a-f]+\.wav$/);
    assert.deepEqual(premiere.track("A3"), [{ name: "music.wav", start: 0, end: 10 }]);
    // Muting a cue changes the mix: Fill cut swaps the clip.
    const before4 = premiere.track("A4")[0].name;
    const mute = q(`[data-bind="cue.${cues[1].id}.muted"]`);
    mute.checked = true;
    mute.dispatchEvent(new win.Event("change", { bubbles: true }));
    await idle();
    await click('[data-action="fillCut"]');
    assert.deepEqual(premiere.track("A4").map((c) => [c.start, c.end]), [[0, 10]]);
    assert.notEqual(premiere.track("A4")[0].name, before4);
    // A hit: a moment the music should land on. The next take's tempo is fitted to it.
    await click(`[data-action="addHit"][data-cue="${cues[0].id}"]`);
    assert.deepEqual(cues[0].hits, [{ shot: shot(0).id, at: 2, note: "" }]);
    type(q(`[data-bind="cue.${cues[0].id}.hit.0.at"]`), "3.2");
    assert.equal(cues[0].hits[0].at, 3.2);
    await click(`[data-action="genCue"][data-cue="${cues[0].id}"]`);
    assert.equal(scoreAsked[scoreAsked.length - 1].bpm, 72, "as close to four beats in 3.2 seconds as a tenth faster gets");
    assert.match(logText(), /Tower theme: 72 bpm instead of 66/);
    await click(`[data-action="delHit"][data-cue="${cues[0].id}"][data-idx="0"]`);
    assert.deepEqual(cues[0].hits, []);
    // A second take of the effect is added beside the first.
    await click(`[data-action="genCue"][data-cue="${cues[2].id}"]`);
    assert.equal(cues[2].audioTakes.length, 2);
    await click('[data-tab="shots"]');

    /* 5. project and keys on disk */
    await sleep(800);
    const saved = JSON.parse(fs.readFileSync(path.join(story, "storyboard.json"), "utf8"));
    assert.equal(saved.shots.length, 2);
    assert.equal(saved.cut.name, "Wand – Animatic v2");
    await click('[data-tab="settings"]');
    assert.match(text(), /Premiere Pro 25\.2\.3 · CEP extension/);
    assert.match(text(), /only your account can read/);
    type(doc.getElementById("secret-GEMINI_API_KEY"), "abc-key");
    await click('[data-action="saveSecret"][data-name="GEMINI_API_KEY"]');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmp, "config", "secrets.json"), "utf8")), { GEMINI_API_KEY: "abc-key" });
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    assert.ok(!walk(story).some((f) => /\.json$/.test(f) && fs.readFileSync(f, "utf8").includes("abc-key")), "key never written into the story folder");

    /* 6. assistant goes out through Node networking (stubbed here) */
    let turn = 0;
    const calls = [];
    require("../cep/host.js").fetch = async (url, init) => {
      calls.push([url, init.headers["x-goog-api-key"]]);
      const parts = ++turn === 1 ? [{ functionCall: { name: "update_shots", args: { edits: [{ shot: 2, framing: "wide" }] } } }] : [{ text: "Shot 2 is wide now." }];
      const body = JSON.stringify({ candidates: [{ content: { role: "model", parts } }] });
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => JSON.parse(body), text: async () => body };
    };
    const cmd = doc.getElementById("assistant-input");
    type(cmd, "make shot 2 wide");
    cmd.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    for (let i = 0; i < 200 && (S.assistant.running || !turn); i++) await sleep(10);
    assert.equal(shot(1).framing, "wide");
    assert.deepEqual(calls[0], ["https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent", "abc-key"]);

    /* 7. self-test */
    await click('[data-tab="settings"]');
    q('[data-action="selfTest"]').click();
    const diag = path.join(story, "diagnostics.json");
    for (let i = 0; i < 600 && !fs.existsSync(diag); i++) await sleep(10);
    await idle();
    const report = JSON.parse(fs.readFileSync(diag, "utf8"));
    assert.deepEqual(report.steps.filter((s) => !s.ok), []);
    assert.deepEqual([report.host.version, report.host.runtime], ["25.2.3", "CEP extension"]);
    assert.match(report.steps[0].detail, /Premiere 25\.2\.3/);

    /* 8. changing to a new, empty folder starts a new story; the one being left is saved and stays whole */
    const before = { shots: S.project.shots.length, cast: S.project.cast.length, script: S.project.script };
    assert.ok(before.shots > 0 && before.cast > 0);
    S.project.shots[0].framing = "changed a moment before leaving"; // a change still waiting for its delayed save
    const second = path.join(tmp, "Second story");
    fs.mkdirSync(second);
    win.cep.fs.showOpenDialogEx = (multi, folder) => ({ err: 0, data: folder ? [second] : [] });
    await click('[data-action="chooseFolder"]');
    assert.deepEqual([S.project.title, S.project.shots.length, S.project.cast.length, S.project.locations.length], ["Second story", 0, 0, 0], "nothing that points at the other folder's media comes along");
    assert.equal(S.project.script, before.script, "the script text does");
    assert.match(logText(), /New story in .*Second story\. The script text came along; shots, cast and media stay with the previous story in /);
    const left = JSON.parse(fs.readFileSync(path.join(story, "storyboard.json"), "utf8"));
    assert.deepEqual([left.shots.length, left.cast.length, left.shots[0].framing], [before.shots, before.cast, "changed a moment before leaving"], "the story being left was written out first");
    // Going back opens it as it was; its media is all there, so nothing is dropped.
    win.cep.fs.showOpenDialogEx = (multi, folder) => ({ err: 0, data: folder ? [story] : [] });
    await click('[data-action="chooseFolder"]');
    assert.equal(S.project.shots.length, before.shots);
    assert.doesNotMatch(logText().split("New story in").pop(), /not in this folder/);
  } finally {
    delete global.Audio;
    delete global.window;
    delete process.env.AISB_CONFIG_DIR;
    try { win.dispatchEvent(new win.Event("pagehide")); } catch { /* closed already */ }
    win.close();
    tb.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("toolbar.js and cep.js agree on event names and extension ids", () => {
  const toolbar = fs.readFileSync(path.join(ROOT, "cep/toolbar.js"), "utf8");
  const { EVENTS, EXTENSIONS } = require("../cep/cep.js");
  const manifest = fs.readFileSync(path.join(ROOT, "CSXS/manifest.xml"), "utf8");
  for (const v of [EVENTS.toolbarState, EVENTS.toolbarAction, EVENTS.toolbarHello, EXTENSIONS.panel]) assert.ok(toolbar.includes(`"${v}"`), v);
  for (const id of Object.values(EXTENSIONS)) assert.ok(manifest.includes(`<Extension Id="${id}"`), id);
  assert.doesNotMatch(toolbar.replace(/\/\*[\s\S]*?\*\//g, ""), /\brequire\(/, "the toolbar page has no Node.js");
});
