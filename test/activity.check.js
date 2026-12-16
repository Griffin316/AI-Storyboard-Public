/* The Activity page: what is running, what waits its turn, and everything that was made, with a
 * preview of each result. Booted like the CEP extension against the ExtendScript fake. */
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SCRIPT = "INT. TOWER - NIGHT\nMERLIN reads by candlelight.\nMERLIN: Where did I leave that wand?\nSHOT: Forest\n[where: Forest]\nTrees sway in the mist.\nSHOT: The river\n[where: Forest]\n[who: Merlin]\nMerlin kneels at the water.\nMERLIN: There you are.";

async function boot(tmp, story, config = null) {
  process.env.AISB_CONFIG_DIR = path.join(tmp, "config");
  fs.mkdirSync(process.env.AISB_CONFIG_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.AISB_CONFIG_DIR, "config.json"), JSON.stringify(config || {
    llm: { provider: "none" }, tts: { provider: "fake" }, score: { provider: "fake" }, image: { provider: "fake", staging: false, providers: { fake: { maxRefImages: 14 } } },
    video: { provider: "fake", defaultMode: "motion", providers: { fake: { minSeconds: 2, maxSeconds: 10 } } }, premiere: { followProject: false },
  }));
  const mediaInfo = (p) => (/\.wav$/.test(p) ? { duration: 1 } : /\.mp4$/.test(p) ? { duration: 5, width: 1280, height: 704, fps: 24 } : { width: 1280, height: 704 });
  const premiere = fakeExtendScriptPremiere({ mediaInfo });
  const engine = extendScriptEngine(premiere);
  const bus = [];
  const win = new JSDOM(fs.readFileSync(path.join(ROOT, "cep/index.html"), "utf8").replace(/<script[^>]*><\/script>/, ""), { url: `file://${ROOT}/cep/index.html`, runScripts: "outside-only" }).window;
  win.__adobe_cep__ = {
    evalScript: (script, cb) => setTimeout(() => cb(engine.evalScript(script)), 0),
    getHostEnvironment: () => JSON.stringify({ appName: "PPRO", appVersion: "25.2.3", appId: "PPRO" }),
    getExtensionId: () => "com.wegenit.aistoryboard.panel",
    invokeSync() {}, requestOpenExtension() {},
    addEventListener: (type, fn) => bus.push({ type, fn }),
    dispatchEvent: (ev) => { for (const l of bus.filter((x) => x.type === ev.type)) setTimeout(() => l.fn(ev), 0); },
  };
  win.cep = { fs: { showOpenDialogEx: (multi, folder) => ({ err: 0, data: folder ? [story] : [] }) } };
  win.cep_node = { require };
  for (const k of ["document", "localStorage"]) global[k] = win[k];
  global.window = win;
  for (const f of ["main.js", "lib/platform.js", "cep/host.js", "cep/cep.js", "cep/io.js", "cep/premiere.js"]) delete require.cache[path.join(ROOT, f)];
  vm.runInThisContext(fs.readFileSync(path.join(ROOT, "cep/boot.js"), "utf8"), { filename: "boot.js" });
  const S = globalThis.aiStoryboard.S;
  const doc = win.document;
  const idle = async () => { for (let i = 0; i < 1500; i++) { await sleep(10); if (!S.jobs.size && i > 8) return; } throw new Error("jobs never finished"); };
  await idle();
  return {
    S, doc, win, idle, premiere,
    click: async (sel) => { const el = doc.querySelector(sel); assert.ok(el, `element ${sel} exists`); el.click(); await idle(); },
    press: (sel) => { const el = doc.querySelector(sel); assert.ok(el, `element ${sel} exists`); el.click(); },
    type: (sel, value) => { const el = doc.querySelector(sel); el.value = value; el.dispatchEvent(new win.Event("input", { bubbles: true })); },
    section: (title) => [...doc.querySelectorAll(".card.group")].find((c) => c.querySelector("h3").textContent.startsWith(title)),
    close: () => { try { win.dispatchEvent(new win.Event("pagehide")); } catch { /* closed already */ } delete global.window; delete process.env.AISB_CONFIG_DIR; win.close(); },
  };
}

test("the Activity page: running, waiting, and what was made with its preview; failures can be made again", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-act-"));
  const story = path.join(tmp, "Wand");
  fs.mkdirSync(story);
  let gate = null; // while set, pictures wait for it
  let videoDown = false;
  REGISTRY.tts.fake = async (req) => ({ bytes: U.pcmToWav(new Uint8Array(4800), 24000), ext: "wav" });
  REGISTRY.image.fake = async (req, cfg, ctx) => { if (gate) await gate.promise; ctx.cancel.check(); return { bytes: Uint8Array.from([1]), ext: "png" }; };
  REGISTRY.video.fake = async (req) => { if (videoDown) throw new Error("the video server is not running"); return { bytes: Uint8Array.from([2]), ext: "mp4" }; };
  const hold = () => { let release; const promise = new Promise((r) => { release = r; }); gate = { promise, release: () => { gate = null; release(); } }; return gate; };
  let p = await boot(tmp, story);
  try {
    const { S, doc } = p;
    await p.click('[data-action="chooseFolder"]');
    p.type('[data-bind="project.script"]', SCRIPT);
    await p.click('[data-action="breakdown"][data-method="rules"]');
    assert.equal(S.project.shots.length, 3);

    /* The tab that was the Log is the Activity page; the status line at the bottom opens it. */
    const tab = doc.querySelector('[data-tab="log"].tab');
    assert.match(tab.textContent, /^Activity/);
    doc.querySelector(".status").click();
    await sleep(20);
    assert.equal(S.tab, "log");
    assert.match(p.section("Running now").textContent, /Nothing is running\./);
    assert.match(p.section("Waiting").textContent, /Nothing is waiting\./);
    // The log is the page's other view: every message as plain text, as before. The choice is remembered.
    assert.match(p.section("Latest messages").textContent, /Rules breakdown: 3 shot/);
    doc.querySelector('[data-action="actView"][data-view="log"]').click();
    await sleep(20);
    assert.deepEqual([S.activityView, S.config.ui.activityView], ["log", "log"]);
    assert.ok(doc.querySelector(".body > .log") && !p.section("Running now"), "the log alone");
    assert.equal(doc.querySelectorAll(".body > .log > div").length, S.logs.length, "every line of it");
    assert.match(doc.querySelector(".body .toolbar").textContent, /0 running · 0 waiting/);
    assert.ok(doc.querySelector('.body [data-action="clearLog"]'));
    doc.querySelector('[data-action="actView"][data-view="activity"]').click();
    await sleep(20);
    assert.ok(p.section("Running now"));

    /* A batch: two pictures are drawn at a time, the third waits its turn. */
    const g = hold();
    p.press('[data-action="batchImage"]');
    for (let i = 0; i < 300 && [...S.jobs.keys()].filter((k) => k.startsWith("img:")).length < 2; i++) await sleep(10);
    await sleep(30);
    const running = p.section("Running now"), waiting = p.section("Waiting");
    assert.deepEqual([...running.querySelectorAll(".act.running b")].map((b) => b.textContent), ["Image: MERLIN reads by candlelight.", "Image: Forest"]);
    assert.deepEqual([...waiting.querySelectorAll(".act.queued b")].map((b) => b.textContent), ["Image: The river"]);
    assert.match(waiting.querySelector(".act.queued").textContent, /waiting for its turn/);
    assert.match(doc.querySelector(".body .toolbar").textContent, /2 running · 1 waiting · 0 made/);
    assert.equal(doc.getElementById("act-count").textContent, "3", "the tab counts what is running and waiting");
    assert.ok(running.querySelector('[data-action="stopJob"]') && doc.querySelector('.body [data-action="abort"]'), "one job can be stopped, or everything");
    assert.ok(running.querySelector("[data-elapsed]"), "with the time it has been running");
    g.release();
    await p.idle();

    /* What was made: newest first, each with what came out of it and a picture to look at. */
    const made = () => p.section("Made");
    const rows = () => [...made().querySelectorAll(".act")];
    assert.equal(rows().filter((r) => r.classList.contains("done") && /^Image:/.test(r.querySelector("b").textContent)).length, 3);
    assert.match(rows()[0].textContent, /take v1 · \d+s · \d\d:\d\d/);
    assert.ok(rows().every((r) => !/^Image:/.test(r.querySelector("b").textContent) || r.querySelector(".act-pic img")), "a small picture of each");
    assert.match(doc.querySelector(".body .toolbar").textContent, /0 running · 0 waiting · 3 made/);
    assert.equal(doc.getElementById("act-count").style.display, "none");
    // Click it: the picture large, with the file it is.
    const river = rows().find((r) => /The river/.test(r.textContent));
    river.querySelector(".act-main").click();
    await sleep(20);
    const big = made().querySelector(".act-big");
    assert.ok(big && big.querySelector("img.thumb"));
    assert.match(big.textContent, /images\/S003_.*_img_v1\.png · take v1/);
    made().querySelector(".act-big").parentNode.querySelector(".act-main").click(); // and closed again
    await sleep(20);
    assert.equal(made().querySelector(".act-big"), null);

    /* A failure stays on the page with its reason, and can be made again from there. */
    videoDown = true;
    await p.click('[data-tab="shots"]');
    await p.click(`[data-action="toggleShot"][data-shot="${S.project.shots[1].id}"]`);
    await p.click(`[data-action="animate"][data-shot="${S.project.shots[1].id}"]`);
    await p.click('[data-tab="log"]');
    const failed = rows()[0];
    assert.ok(failed.classList.contains("failed"));
    assert.match(failed.textContent, /Video: Forest[^]*the video server is not running/);
    assert.match(doc.querySelector(".body .toolbar").textContent, /1 failed/);
    videoDown = false;
    failed.querySelector('[data-action="actRetry"]').click();
    await p.idle();
    const video = rows()[0];
    assert.ok(video.classList.contains("done"));
    assert.match(video.textContent, /Video: Forest[^]*take v1/);
    assert.match(video.querySelector('[data-action="preview"]').dataset.file, /^video\/S002_.*_vid_v1\.mp4$/, "Play sends it to the Source Monitor");
    assert.ok(video.querySelector(".act-pic img"), "a video shows the picture it was made from");

    /* Filters, and going to where a result belongs. */
    made().querySelector('[data-action="actFilter"][data-kind="video"]').click();
    await sleep(20);
    assert.deepEqual(rows().map((r) => r.querySelector("b").textContent), ["Video: Forest", "Video: Forest"]);
    made().querySelector('[data-action="actFilter"][data-kind="failed"]').click();
    await sleep(20);
    assert.equal(rows().length, 1);
    made().querySelector('[data-action="actFilter"][data-kind="all"]').click();
    await sleep(20);
    rows().find((r) => /Image: The river/.test(r.textContent)).querySelector('[data-action="actShow"]').click();
    await sleep(20);
    assert.equal(S.tab, "shots");
    assert.ok(S.open.has(S.project.shots[2].id), "its shot is open");

    /* Abort: what was waiting is withdrawn, not left on the page. */
    for (const s of S.project.shots) { s.image = null; s.imageTakes = []; }
    const g2 = hold();
    p.press('[data-action="batchImage"]');
    for (let i = 0; i < 300 && [...S.jobs.keys()].filter((k) => k.startsWith("img:")).length < 2; i++) await sleep(10);
    await p.click('[data-tab="log"]').catch(() => {});
    assert.equal(p.section("Waiting").querySelectorAll(".act.queued").length, 1);
    doc.querySelector('.body [data-action="abort"]').click();
    g2.release();
    await p.idle();
    await sleep(60);
    assert.equal(p.section("Waiting").querySelectorAll(".act").length, 0);
    assert.equal(p.section("Running now").querySelectorAll(".act").length, 0);
    assert.equal(rows().filter((r) => r.classList.contains("stopped")).length, 2, "the two that were being drawn are listed as stopped");

    /* Make film shows its steps: what is done, the one in hand, and how much the next ones have to make. */
    const g3 = hold();
    p.press('[data-action="makeFilm"]');
    // The reference pictures come first, and they are pictures too: the run waits there.
    for (let i = 0; i < 400 && ![...S.jobs.keys()].some((k) => k.startsWith("sheet:")); i++) await sleep(10);
    await sleep(40);
    const steps = doc.querySelector(".film-steps");
    assert.ok(steps, "the film's steps are on the page");
    assert.deepEqual([...steps.querySelectorAll(".fstep.done")].map((s) => s.textContent.trim()), ["shots", "looks", "voices"]);
    assert.equal(steps.querySelector(".fstep.now").textContent.trim(), "reference pictures");
    assert.match([...steps.querySelectorAll(".fstep.todo")].map((s) => s.textContent.trim()).join(" | "), /^images \(3\) \| video(?: \(\d\))? \| score \| timeline$/);
    assert.ok(p.section("Running now").querySelectorAll(".act.running").length >= 2, "the film itself and the pictures it is making");
    g3.release();
    await p.idle();
    assert.equal(doc.querySelector(".film-steps"), null);

    /* The record is the story's: it is there again after a restart. */
    await sleep(900);
    const saved = JSON.parse(fs.readFileSync(path.join(story, "storyboard.json"), "utf8")).activity;
    assert.ok(saved.length >= 10 && saved.every((e) => e.id && e.key && e.state && Array.isArray(e.outputs)));
    p.close();
    p = await boot(tmp, story);
    await p.click('[data-tab="log"]');
    assert.ok(p.section("Made").querySelectorAll(".act").length >= 10);
    assert.ok(p.section("Made").querySelector(".act-pic img"));
    // Clearing the list deletes no file.
    const files = fs.readdirSync(path.join(story, "images")).length;
    await p.click('[data-action="clearActivity"]');
    assert.equal(p.section("Made").querySelectorAll(".act").length, 0);
    assert.equal(fs.readdirSync(path.join(story, "images")).length, files);
  } finally {
    p.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Settings: the built-in image and music models are lists to choose from, right under the provider", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-set-"));
  const story = path.join(tmp, "Wand");
  fs.mkdirSync(story);
  const p = await boot(tmp, story, { llm: { provider: "none" }, tts: { provider: "fake" }, image: { provider: "comfyui" }, video: { provider: "comfyui" }, score: { provider: "comfyui" }, premiere: { followProject: false } });
  try {
    const { S, doc, win } = p;
    await p.click('[data-action="chooseFolder"]');
    await p.click('[data-tab="settings"]');
    const pick = (sel, value) => { const el = doc.querySelector(sel); el.value = value; el.dispatchEvent(new win.Event("change", { bubbles: true })); };
    const image = doc.querySelector('select[data-bind="cfg.image.providers.comfyui.imageModel"]');
    assert.deepEqual([...image.options].map((o) => o.textContent.trim()), ["FLUX 3 Klein (quick, 6 references)", "MiniMax-H3-Image (bigger and slower, 4 MP, 8 references)"]);
    assert.equal(image.value, "flux3-klein");
    // It sits straight after the provider, not among the text fields further down.
    const provider = doc.querySelector('select[data-bind="cfg.image.provider"]');
    assert.equal(provider.closest("label").nextElementSibling, image.closest("label"));
    assert.equal(doc.querySelector('input[data-bind="cfg.image.providers.comfyui.imageModel"]'), null, "no second, free-text field for it");
    pick('select[data-bind="cfg.image.providers.comfyui.imageModel"]', "minimax-h3-image");
    await sleep(30);
    assert.equal(S.config.image.providers.comfyui.imageModel, "minimax-h3-image");
    assert.match(doc.querySelector(".body").textContent, /built-in: MiniMax-H3-Image with up to 8 reference images/);
    const music = doc.querySelector('select[data-bind="cfg.score.providers.comfyui.musicModel"]');
    assert.equal(music.options.length, 3);
    assert.equal(doc.querySelector('input[data-bind="cfg.score.providers.comfyui.musicModel"]'), null);
    // The same choice shows on the Shots tab.
    await p.click('[data-tab="shots"]');
    assert.equal(doc.querySelector('.body select[data-bind="cfg.image.providers.comfyui.imageModel"]').value, "minimax-h3-image");
    // With a workflow of the user's own there is nothing to choose.
    S.config.image.providers.comfyui.workflow = { 1: { class_type: "X", inputs: { text: "{{prompt}}", image: "{{ref_image_1}}" } } };
    await p.click('[data-tab="settings"]');
    assert.equal(doc.querySelector('select[data-bind="cfg.image.providers.comfyui.imageModel"]'), null);
    assert.match(doc.querySelector(".body").textContent, /Image model: your own workflow/);
  } finally {
    p.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a new version of the film with another image model: both versions are kept, and one click shows either", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-ver-"));
  const story = path.join(tmp, "Wand");
  fs.mkdirSync(story);
  const real = { image: REGISTRY.image.comfyui, video: REGISTRY.video.comfyui, score: REGISTRY.score.comfyui };
  REGISTRY.tts.fake = async () => ({ bytes: U.pcmToWav(new Uint8Array(4800), 24000), ext: "wav" });
  REGISTRY.image.comfyui = async (req, cfg) => ({ bytes: Uint8Array.from([1]), ext: "png", model: cfg.imageModel === "minimax-h3-image" ? "minimax-h3-image" : "flux3-klein" });
  REGISTRY.video.comfyui = async () => ({ bytes: Uint8Array.from([2]), ext: "mp4" });
  REGISTRY.score.comfyui = async () => { throw new Error("no score in this test"); };
  const p = await boot(tmp, story, { llm: { provider: "none" }, tts: { provider: "fake" }, image: { provider: "comfyui", staging: false }, video: { provider: "comfyui", defaultMode: "motion" }, score: { provider: "comfyui" }, premiere: { followProject: false } });
  try {
    const { S, doc, win } = p;
    const P = require("../lib/pipeline.js");
    const logs = () => S.logs.map((l) => l.msg).join("\n");
    await p.click('[data-action="chooseFolder"]');
    p.type('[data-bind="project.script"]', SCRIPT);
    await p.click('[data-action="makeFilm"]');
    const shots = S.project.shots;
    assert.equal(shots.length, 3);
    assert.ok(shots.every((s) => s.image && s.image.model === "flux3-klein" && s.video), "the film as FLUX 3 Klein drew it");
    const first = shots.map((s) => [s.image.file, s.video.file]);
    const sequences = () => { const out = []; const list = p.premiere.project.sequences; for (let i = 0; i < list.numSequences; i++) out.push(list[i].name); return out; };
    assert.deepEqual(sequences(), ["Wand – Animatic v1"]);

    /* Choose the other model: nothing is out of date, and a button offers a new version with it. */
    await p.click('[data-tab="shots"]');
    const sel = doc.querySelector('.body select[data-bind="cfg.image.providers.comfyui.imageModel"]');
    sel.value = "minimax-h3-image";
    sel.dispatchEvent(new win.Event("change", { bubbles: true }));
    await sleep(30);
    assert.deepEqual(P.pendingWork(S.project, S.config, "image"), []);
    const again = doc.querySelector('[data-action="newVersion"]');
    assert.match(again.textContent, /New version with MiniMax-H3-Image/);
    assert.equal(doc.querySelector('[data-action="useVersion"]'), null, "one version so far: nothing to switch between");
    again.click();
    await sleep(20);
    assert.match(again.textContent, /Draw all 3 shots again with MiniMax-H3-Image\? Click again/);
    assert.equal(S.jobs.size, 0, "it asks first");
    again.click();
    await p.idle();

    /* Every shot has a second picture and a second video, shown; the first ones are still in the takes. */
    for (const [i, s] of shots.entries()) {
      assert.deepEqual(P.takesOf(s, "image").map((t) => t.model), ["flux3-klein", "minimax-h3-image"]);
      assert.equal(s.image.model, "minimax-h3-image");
      assert.equal(P.takesOf(s, "video").length, 2);
      assert.equal(s.video.fromImage, s.image.file, "its video was made from the new picture");
      assert.notEqual(s.image.file, first[i][0]);
    }
    /* ...and both versions are in Premiere: the earlier sequence was not touched, the new one sits beside it. */
    assert.deepEqual(sequences(), ["Wand – Animatic v1", "Wand – Animatic v2"]);
    assert.match(logs(), /New version with MiniMax-H3-Image: 3 picture\(s\), each added to its shot's takes and shown\./);

    /* One click shows either version in the panel. */
    const buttons = () => [...doc.querySelectorAll('[data-action="useVersion"]')];
    assert.deepEqual(buttons().map((b) => [b.textContent.replace(/\s+/g, " ").trim(), b.classList.contains("on")]), [["FLUX 3 Klein 3/3", false], ["MiniMax-H3-Image 3/3", true]]);
    buttons()[0].click();
    await sleep(40);
    assert.deepEqual(shots.map((s) => [s.image.file, s.video.file]), first, "the first version again: its pictures and the videos made from them");
    assert.deepEqual([P.pendingWork(S.project, S.config, "image").length, P.pendingWork(S.project, S.config, "video").length], [0, 0], "nothing has to be made again");
    assert.deepEqual(buttons().map((b) => b.classList.contains("on")), [true, false]);
    assert.match(logs(), /Showing the FLUX 3 Klein version: 3 shot\(s\) with its picture and video\. Sync puts this version on the timeline as a new sequence\./);
    buttons()[1].click();
    await sleep(40);
    assert.ok(shots.every((s) => s.image.model === "minimax-h3-image" && s.video.fromImage === s.image.file));

    /* A new look (the Script tab's "Look of this film", or the assistant's set_look) is a version as well:
     * Make film gives every character and place a reference picture in that look, then draws and animates the shots. */
    const D = require("../lib/design.js");
    const live = D.currentLook(S.project, S.config);
    const used = [...S.project.cast.filter((e) => e.name !== P.NARRATOR), ...S.project.locations].filter((e) => e.sheets.length);
    assert.ok(used.length >= 2 && used.every((e) => e.sheets.length === 1 && e.sheets[0].look === live.tag));
    S.project.look = "Raunchy adult 2D cartoon: bold black outlines, flat saturated colours.";
    const toon = D.currentLook(S.project, S.config).tag;
    await p.click('[data-tab="shots"]');
    await p.click('[data-action="makeFilm"]');
    assert.ok(used.every((e) => e.sheets.length === 2 && e.sheets[1].look === toon && D.entityRef(e, toon) === e.sheets[1].file), "a cartoon reference of each, used for the cartoon");
    assert.ok(used.every((e) => D.entityRef(e, live.tag) === e.sheets[0].file), "the live-action ones are still the live-action version's");
    assert.ok(shots.every((s) => s.image.look === toon && s.video.fromImage === s.image.file));
    assert.deepEqual(sequences(), ["Wand – Animatic v1", "Wand – Animatic v2", "Wand – Animatic v3"]);
    // Three versions now, called by model and look; showing an earlier one brings its look back.
    await p.click('[data-tab="shots"]');
    assert.deepEqual(buttons().map((b) => b.textContent.replace(/\s+/g, " ").trim()), [
      `FLUX 3 Klein · ${D.lookName(live.text)} 3/3`, `MiniMax-H3-Image · ${D.lookName(live.text)} 3/3`, "MiniMax-H3-Image · Raunchy adult 2D cartoon 3/3",
    ]);
    assert.deepEqual(buttons().map((b) => b.classList.contains("on")), [false, false, true]);
    buttons()[0].click();
    await sleep(40);
    assert.equal(D.currentLook(S.project, S.config).tag, live.tag, "the film is in its first look again");
    assert.deepEqual(shots.map((s) => [s.image.file, s.video.file]), first);
    assert.deepEqual([P.pendingWork(S.project, S.config, "image").length, P.pendingWork(S.project, S.config, "video").length], [0, 0]);
    // On the Cast tab the reference of the other look is marked as such.
    await p.click('[data-tab="cast"]');
    assert.ok(doc.querySelector(".chip.otherlook"), "the cartoon portrait is shown as belonging to another look");
    assert.equal(doc.querySelectorAll(".chip.on.otherlook").length, 0, "and is not the one in use");
  } finally {
    Object.assign(REGISTRY.image, { comfyui: real.image });
    Object.assign(REGISTRY.video, { comfyui: real.video });
    Object.assign(REGISTRY.score, { comfyui: real.score });
    p.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("the Publish tab: the YouTube text written, edited and copied, and a thumbnail drawn", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-pub-"));
  const story = path.join(tmp, "Wand");
  fs.mkdirSync(story);
  const drawn = [];
  REGISTRY.tts.fake = async () => ({ bytes: U.pcmToWav(new Uint8Array(4800), 24000), ext: "wav" });
  REGISTRY.image.fake = async (req) => { drawn.push(req); return { bytes: Uint8Array.from([1, 2, 3]), ext: "png" }; };
  REGISTRY.llm.fake = async (req) => {
    if (/prepare a short film or trailer for YouTube/.test(req.system || "")) {
      return JSON.stringify({
        titles: ["The Wizard Who Lost His Wand | Short Film", "Where Did I Leave That Wand?"], description: "An old wizard cannot find his wand.\n\nA short fantasy comedy.",
        tags: ["wizard short film", "fantasy comedy", "lost wand"], hashtags: ["#shortfilm", "#fantasy", "#comedy"],
        thumbnail: { text: "WHERE IS IT", concept: "Merlin looks under a pile of books in panic.", who: ["Merlin"] },
      });
    }
    throw new Error("not asked for in this test");
  };
  const p = await boot(tmp, story, { llm: { provider: "fake" }, tts: { provider: "fake" }, score: { provider: "fake" }, image: { provider: "fake", staging: false, providers: { fake: { maxRefImages: 14 } } }, video: { provider: "fake" }, premiere: { followProject: false } });
  try {
    const { S, doc, win } = p;
    const logs = () => S.logs.map((l) => l.msg).join("\n");
    await p.click('[data-action="chooseFolder"]');
    p.type('[data-bind="project.script"]', SCRIPT);
    await p.click('[data-action="breakdown"][data-method="rules"]');
    await p.click('[data-tab="publish"]');
    assert.match(doc.querySelector(".body").textContent, /Nothing for YouTube yet/);

    /* The text model writes everything; the fields hold it and can be changed. */
    await p.click('[data-action="writePublish"]');
    const val = (bind) => doc.querySelector(`[data-bind="${bind}"]`).value;
    assert.equal(val("publish.title"), "The Wizard Who Lost His Wand | Short Film");
    assert.match(val("publish.description"), /^An old wizard cannot find his wand\./);
    assert.equal(val("publish.tags"), "wizard short film, fantasy comedy, lost wand");
    assert.equal(val("publish.hashtags"), "#shortfilm #fantasy #comedy");
    assert.deepEqual([val("publish.thumbText"), val("publish.thumbWho")], ["WHERE IS IT", "Merlin"]);
    assert.ok(doc.querySelector(".body").textContent.includes(`${"The Wizard Who Lost His Wand | Short Film".length}/100`), "the title's length against YouTube's limit");
    assert.match(logs(), /YouTube text written: 2 title\(s\), a description of \d+ characters, 3 tag\(s\), 3 hashtag\(s\), and an idea for the thumbnail/);
    // Another of the suggested titles, at a click.
    await p.click('[data-action="pubTitle"]');
    assert.equal(S.project.publish.title, "Where Did I Leave That Wand?");
    p.type('[data-bind="publish.tags"]', "wizard, wand");
    assert.equal(S.project.publish.tags, "wizard, wand");
    // Writing again asks first: it replaces what is there.
    const again = doc.querySelector('[data-action="writePublish"]');
    again.click();
    await sleep(20);
    assert.match(again.textContent, /Replace what is written\? Click again/);
    assert.equal(S.project.publish.tags, "wizard, wand");

    /* Copy, for pasting into the upload page; and everything as a text file. */
    let copied = "";
    win.document.execCommand = () => { copied = win.document.querySelector("body > textarea").value; return true; };
    await p.click('[data-action="copyPublish"][data-what="description"]');
    assert.equal(copied, "An old wizard cannot find his wand.\n\nA short fantasy comedy.\n\n#shortfilm #fantasy #comedy");
    assert.match(logs(), /Copied the description\./);
    assert.equal(win.document.querySelector("body > textarea"), null, "nothing is left behind on the page");
    await p.click('[data-action="savePublish"]');
    assert.match(fs.readFileSync(path.join(story, "publish", "youtube.txt"), "utf8"), /^TITLE\nWhere Did I Leave That Wand\?\n[^]*TAGS \(paste into the Tags field\)\nwizard, wand/);

    /* The thumbnail: drawn at YouTube's size from the idea, shown, and listed on the Activity page. */
    await p.click('[data-action="genThumb"][data-takes="1"]');
    const req = drawn[drawn.length - 1];
    assert.deepEqual([req.width, req.height], [1280, 720]);
    assert.match(req.prompt, /A YouTube thumbnail in 16:9\. Merlin looks under a pile of books in panic\. Large lettering reads "WHERE IS IT"/);
    assert.ok(fs.existsSync(path.join(story, "publish", "thumbnail_v1.png")));
    assert.ok(doc.querySelector(".thumbwrap img"), "the thumbnail is shown");
    assert.match(doc.querySelector(".pub .path[title]").textContent, /Upload this file: .*publish.thumbnail_v1\.png/);
    await p.click('[data-action="genThumb"][data-takes="3"]');
    assert.equal(S.project.publish.thumbnailTakes.length, 4);
    assert.equal(doc.querySelectorAll('[data-action="useThumb"]').length, 4);
    doc.querySelector('[data-action="useThumb"]').click();
    await sleep(30);
    assert.equal(S.project.publish.thumbnail.version, 1, "an earlier take chosen again");
    await p.click('[data-tab="log"]');
    assert.match(p.section("Made").textContent, /Thumbnail[^]*thumbnail v4/);
    // It is the story's: there again after the story is saved.
    await sleep(900);
    const saved = JSON.parse(fs.readFileSync(path.join(story, "storyboard.json"), "utf8")).publish;
    assert.deepEqual([saved.title, saved.thumbnail.file, saved.thumbnailTakes.length], ["Where Did I Leave That Wand?", "publish/thumbnail_v1.png", 4]);
  } finally {
    p.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
