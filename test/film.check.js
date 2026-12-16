/* "Make film": one press runs every step on the whole film, in order. Booted like the CEP extension
 * (cep/index.html + boot.js) against the ExtendScript fake, with stand-ins for every model. */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const vm = require("node:vm");
const { REGISTRY } = require("../lib/providers.js");
const U = require("../lib/util.js");
const A = require("../lib/audio.js");
const { fakeExtendScriptPremiere, extendScriptEngine } = require("./fake-extendscript.js");

let JSDOM = null;
try {
  ({ JSDOM } = require(require.resolve("jsdom", { paths: [process.env.JSDOM_PATH, path.join(__dirname, ".."), path.join(__dirname, "../..")].filter(Boolean) })));
} catch { /* skipped below */ }
const ROOT = path.join(__dirname, "..");
const SCRIPT = "INT. TOWER - NIGHT\nMERLIN reads by candlelight.\nMERLIN: Where did I leave that wand?\n> And so it began.\nSHOT: Forest\n[where: Forest]\nTrees sway in the mist.\nSHOT: The river\n[where: Forest]\n[who: Merlin]\nMerlin kneels at the water.\nMERLIN: There you are.";

test("Make film: every step at one press, in order; a failure is reported and the next press only does what is owed", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-film-"));
  const story = path.join(tmp, "Wand");
  fs.mkdirSync(story);
  process.env.AISB_CONFIG_DIR = path.join(tmp, "config");
  fs.mkdirSync(process.env.AISB_CONFIG_DIR);
  fs.writeFileSync(path.join(process.env.AISB_CONFIG_DIR, "config.json"), JSON.stringify({
    llm: { provider: "fake" }, tts: { provider: "fake" }, score: { provider: "fake" },
    image: { provider: "fake", providers: { fake: { maxRefImages: 14 } } },
    video: { provider: "fake", providers: { fake: { minSeconds: 2, maxSeconds: 10 } } },
  }));

  // Stand-ins for the models. `order` is the order work was asked for in; `broken` makes one of them fail.
  const order = [];
  const made = { tts: 0, image: 0, video: 0, score: 0, llm: [] };
  const broken = new Set();
  const failing = (what) => { if (broken.has(what)) throw new Error(`${what} server is not running`); };
  let S = null;
  REGISTRY.llm.fake = async (req) => {
    const sys = req.system || "";
    if (/casting director/.test(sys)) {
      made.llm.push("looks"); order.push("looks");
      return JSON.stringify({
        characters: S.project.cast.map((e) => ({ name: e.name, description: `${e.name}, an old wizard in a blue robe`, age: "about 70", height: "about 180 cm tall", hair: "long silver beard", voice: "an old man, low and warm" })),
        locations: S.project.locations.map((e) => ({ name: e.name, description: `${e.name}, seen wide`, setting: "a fairy-tale kingdom", lighting: "soft" })),
      });
    }
    if (/check the staging of shots/.test(sys)) {
      made.llm.push("review"); order.push("review");
      return JSON.stringify({ fixes: [] });
    }
    if (/decide its blocking/.test(sys)) {
      made.llm.push("blocking"); order.push("blocking");
      return JSON.stringify({ layout: "One room", positions: S.project.cast.map((e) => ({ name: e.name, where: "by the window", faces: "the door" })), shots: [] });
    }
    if (/write its staging/.test(sys)) {
      made.llm.push("staging"); order.push("staging");
      return JSON.stringify({ shots: S.project.shots.map((s, i) => ({ shot: i + 1, staging: `Medium shot. ${s.title}: everything in its place, seen from eye level.` })) });
    }
    if (/composer, sound designer/.test(sys)) {
      made.llm.push("spotting"); order.push("spotting");
      return JSON.stringify({
        music: [{ from: 1, to: S.project.shots.length, title: "Theme", prompt: "solo harp, slow", bpm: 70, key: "E minor" }],
        ambience: [{ from: 2, to: S.project.shots.length, title: "Forest", prompt: "Wind in tall trees." }],
        effects: [{ shot: 1, at: 1, seconds: 1, title: "Page", prompt: "A page turns." }],
      });
    }
    if (/re-recording mixer/.test(sys)) { // the mix that follows the spotting
      made.llm.push("mix"); order.push("mix");
      return JSON.stringify({ cues: [{ cue: 1, gain: 2, rides: [] }] });
    }
    made.llm.push("breakdown");
    throw new Error("the model could not be reached"); // the script is then broken down by the built-in rules
  };
  REGISTRY.tts.fake = async (req) => { failing("voice"); made.tts++; order.push("voice"); return { bytes: U.pcmToWav(new Uint8Array(Math.round(req.text.length / 10 * 24000) * 2), 24000), ext: "wav" }; };
  REGISTRY.image.fake = async () => { failing("image"); made.image++; order.push("picture"); return { bytes: Uint8Array.from([made.image]), ext: "png" }; };
  REGISTRY.video.fake = async (req) => { failing("video"); made.video++; order.push("video"); return { bytes: Uint8Array.from([req.frames & 255]), ext: "mp4" }; };
  REGISTRY.score.fake = async (req) => {
    failing("audio"); made.score++; order.push("score");
    const ch = new Float32Array(Math.round(req.duration * 8000)).fill(0.2);
    return { bytes: A.encodeWav([ch, ch], 8000, 16), ext: "wav" };
  };

  const mediaInfo = (p) => {
    if (/\.wav$/.test(p)) return { duration: U.wavDuration(new Uint8Array(fs.readFileSync(p))) };
    if (/\.mp4$/.test(p)) return { duration: 5, width: 1280, height: 704, fps: 24 };
    return { width: 1280, height: 704 };
  };
  const premiere = fakeExtendScriptPremiere({ mediaInfo, qe: true });
  const engine = extendScriptEngine(premiere);
  const bus = [];
  const flyout = [];
  const win = new JSDOM(fs.readFileSync(path.join(ROOT, "cep/index.html"), "utf8").replace(/<script[^>]*><\/script>/, ""), { url: `file://${ROOT}/cep/index.html`, runScripts: "outside-only" }).window;
  win.__adobe_cep__ = {
    evalScript: (script, cb) => setTimeout(() => cb(engine.evalScript(script)), 0),
    getHostEnvironment: () => JSON.stringify({ appName: "PPRO", appVersion: "25.2.3", appId: "PPRO" }),
    getExtensionId: () => "com.wegenit.aistoryboard.panel",
    invokeSync: (name, arg) => { if (name === "setPanelFlyoutMenu") flyout.push(arg); },
    requestOpenExtension() {},
    addEventListener: (type, fn) => bus.push({ type, fn }),
    dispatchEvent: (ev) => { for (const l of bus.filter((x) => x.type === ev.type)) setTimeout(() => l.fn(ev), 0); },
  };
  win.cep = { fs: { showOpenDialogEx: (multi, folder) => ({ err: 0, data: folder ? [story] : [] }) } };
  win.cep_node = { require };
  for (const k of ["document", "localStorage"]) global[k] = win[k];
  global.window = win;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    for (const f of ["main.js", "lib/platform.js", "cep/host.js", "cep/cep.js", "cep/io.js", "cep/premiere.js"]) delete require.cache[path.join(ROOT, f)];
    vm.runInThisContext(fs.readFileSync(path.join(ROOT, "cep/boot.js"), "utf8"), { filename: "boot.js" });
    const doc = win.document;
    S = globalThis.aiStoryboard.S;
    const idle = async () => { for (let i = 0; i < 1500; i++) { await sleep(10); if (!S.jobs.size && i > 5) return; } throw new Error("jobs never finished"); };
    const click = async (sel) => { const el = doc.querySelector(sel); assert.ok(el, `element ${sel} exists`); el.click(); await idle(); };
    const logText = () => S.logs.map((l) => l.msg).join("\n");
    const lastLog = () => S.logs[S.logs.length - 1].msg;
    const type = (el, value) => { el.value = value; el.dispatchEvent(new win.Event("input", { bubbles: true })); };
    const P = require("../lib/pipeline.js");
    const Score = require("../lib/score.js");
    await idle();
    assert.match(flyout[0], /<MenuItem Id="makeFilm" Label="Make Film \(run every step\)"/, "also in the panel menu");

    // Nothing to make a film from yet.
    await click('[data-action="chooseFolder"]');
    await click('[data-action="makeFilm"]');
    assert.match(lastLog(), /Write or paste a script first/);

    /* One press, from a pasted script to a sequence in Premiere. */
    type(doc.querySelector('[data-bind="project.script"]'), SCRIPT);
    await click('[data-action="makeFilm"]');
    const shots = S.project.shots;
    assert.equal(shots.length, 3);
    assert.match(logText(), /The text model did not break the script down, so the built-in rules are used instead/);
    assert.deepEqual(S.project.cast.filter((e) => e.name !== P.NARRATOR).map((e) => [e.name, !!e.description, e.sheets.length]), [["Merlin", true, 1]], "the look is written and a reference picture made");
    assert.deepEqual(S.project.locations.map((e) => [e.name, e.sheets.length]), [["Tower", 1], ["Forest", 1]]);
    assert.ok(shots.every((s) => s.lines.every((l) => l.audio)), "every line is voiced");
    assert.ok(shots.every((s) => s.staging && s.image && s.video), "every shot is staged, drawn and animated");
    assert.deepEqual(Score.cuesOf(S.project).map((c) => [c.kind, !!c.audio]), [["music", true], ["ambience", true], ["sfx", true]]);
    assert.deepEqual(made, { tts: 3, image: 6, video: 3, score: 3, llm: ["breakdown", "looks", "blocking", "blocking", "staging", "review", "spotting", "mix"] });
    // The order things were made in: each step has what it needs from the ones before it.
    const firstOf = (w) => order.indexOf(w), lastOf = (w) => order.lastIndexOf(w);
    assert.ok(firstOf("looks") < firstOf("voice"), "looks (which include how a voice sounds) before voices");
    assert.ok(lastOf("voice") < firstOf("picture") && lastOf("picture") < firstOf("video"), "voices before pictures, pictures before video");
    assert.ok(lastOf("voice") < firstOf("staging") && firstOf("staging") < firstOf("picture"), "staging before any picture: the text model has its turn once, then ComfyUI");
    assert.ok(lastOf("blocking") < firstOf("staging"), "where everyone is (one per scene) before the staging that follows it");
    assert.ok(shots.every((s) => /^One room\. Merlin: by the window, facing the door\./.test(s.blocking)));
    assert.ok(lastOf("video") < firstOf("spotting") && firstOf("spotting") < firstOf("score"), "the score is spotted from the finished shots");
    // On the timeline.
    const seq = premiere.project.activeSequence;
    assert.equal(seq.name, "Wand – Animatic v1");
    assert.ok(premiere.track("V1").length === 3 && premiere.track("V1").every((c) => /_vid_v1\.mp4$/.test(c.name)), "the videos are on V1");
    assert.equal(premiere.track("A2").length, 3, "the voices on A2");
    assert.equal(premiere.track("A3").length, 1, "the music on A3");
    assert.ok(premiere.track("A4").length >= 1, "ambience and effects on A4");
    assert.match(lastLog(), /^Make film finished: 3 shots · voices 3\/3 · reference pictures 3\/3 · images 3\/3 · videos 3\/3 · score 3\/3 · “Wand – Animatic v1” created\.$/);
    for (let n = 1; n <= 8; n++) assert.match(logText(), new RegExp(`Make film, step ${n} of 8: `));
    assert.doesNotMatch(logText().split("built-in rules are used instead")[1], /✖/, logText());

    /* Pressing again when everything is there: nothing is made twice. */
    const before = JSON.stringify(made);
    await click('[data-action="makeFilm"]');
    assert.equal(JSON.stringify({ ...made, llm: made.llm.filter((x) => x !== "breakdown") }), JSON.stringify({ ...JSON.parse(before), llm: JSON.parse(before).llm.filter((x) => x !== "breakdown") }));
    assert.match(lastLog(), /^Make film finished: 3 shots · “Wand – Animatic v2” created\.$/);

    /* A change, and a server that is down: the steps that can run do, and the summary says what is owed. */
    S.project.shots.push(...require("../lib/breakdown.js").parseScript("SHOT: Home\n[where: Tower]\n[who: Merlin]\nMerlin hangs the wand on its hook.\nMERLIN: And there you stay.", { cast: S.project.cast }));
    broken.add("video");
    const counts = { ...made };
    await click('[data-action="makeFilm"]');
    assert.deepEqual([made.tts - counts.tts, made.image - counts.image, made.video - counts.video], [1, 1, 0], "only the new shot's voice and picture were made");
    assert.match(lastLog(), /^Make film finished with 1 step incomplete: 4 shots · voices 1\/1 · images 1\/1 · videos 0\/1 · .*“Wand – Animatic v3” created\. Video: video server is not running\. Fix what the Log shows and press Make film again: it only does what is still missing\.$/);
    assert.equal(premiere.track("V1").length, 4, "the shot without a video is on the timeline as its still");
    broken.clear();
    await click('[data-action="makeFilm"]');
    assert.equal(made.video - counts.video, 1, "the next press makes what was owed");
    assert.match(lastLog(), /^Make film finished: 4 shots · videos 1\/1 · /);

    /* In a locked cut it fills the cut in place instead of building a new sequence. */
    await click('[data-action="readCut"]');
    const sequences = premiere.project.sequences.length;
    S.project.shots[1].image = null; S.project.shots[1].imageTakes = []; // a picture that has to be made again
    await click('[data-action="makeFilm"]');
    assert.equal(premiere.project.sequences.length, sequences, "no new sequence");
    assert.match(lastLog(), /^Make film finished: 4 shots · .*Updated “Wand – Animatic v4”/);

    /* Abort: one red button where Make film was, for as long as anything runs. */
    assert.ok(!doc.querySelector('[data-action="abort"]'), "no Abort while nothing runs");
    const fakeVideo = REGISTRY.video.fake;
    REGISTRY.video.fake = async (req, cfg, ctx) => { for (;;) { ctx.cancel.check(); await sleep(5); } };
    const clear = (...kinds) => { for (const s of S.project.shots) for (const k of kinds) { s[k] = null; s[`${k}Takes`] = []; } };
    clear("video");
    doc.querySelector('[data-action="makeFilm"]').click();
    for (let i = 0; i < 400 && ![...S.jobs.keys()].some((k) => k.startsWith("vid:")); i++) await sleep(10);
    assert.ok(S.jobs.has("film"));
    assert.ok(!doc.querySelector('[data-action="makeFilm"]'), "Make film gives way to Abort while the film runs");
    const abort = doc.querySelector('.toolbar-main [data-action="abort"]');
    assert.match(abort.textContent, /Abort/);
    assert.match(abort.className, /\babort\b/);
    abort.click();
    await idle();
    assert.match(logText(), /■ Abort: stopping all \d+ running jobs\. What is finished is kept\./);
    assert.match(lastLog(), /^Make film stopped\. So far: 4 shots.*Press Make film again to carry on from here/);
    assert.ok(!S.jobs.size);
    assert.ok(S.project.shots.every((s) => !s.video), "no take from an aborted render");
    await sleep(150);
    assert.match(lastLog(), /^Make film stopped/, "the film's own summary is the last word");
    assert.ok(!doc.querySelector('[data-action="abort"]') && doc.querySelector('[data-action="makeFilm"]'), "and Make film is back");

    // A single job is aborted the same way, and the Log says when nothing runs any more.
    doc.querySelector(`[data-action="animate"][data-shot="${S.project.shots[0].id}"]`) || doc.querySelector(`[data-action="toggleShot"][data-shot="${S.project.shots[0].id}"]`).click();
    doc.querySelector(`[data-action="animate"][data-shot="${S.project.shots[0].id}"]`).click();
    for (let i = 0; i < 400 && !S.jobs.size; i++) await sleep(10);
    assert.ok(doc.querySelector('[data-action="makeFilm"]') && doc.querySelector('[data-action="abort"]'), "Abort next to Make film while another job runs");
    globalThis.aiStoryboard.runCommand("stopAll"); // the panel menu's "Abort (Stop All Jobs)"
    await idle();
    await sleep(200);
    assert.match(logText(), /■ Abort: stopping the running job\. What is finished is kept\./);
    assert.match(lastLog(), /^Aborted: nothing is running any more\.$/);
    globalThis.aiStoryboard.actions.abort();
    assert.match(lastLog(), /^Nothing is running\.$/);
    REGISTRY.video.fake = fakeVideo;

    /* Scenes: runs of shots in one place at one time. */
    await click('[data-action="unlockCut"]');
    const scenes = P.scenesOf(S.project);
    assert.deepEqual(scenes.map((sc) => [sc.n, sc.location, sc.shots.map((s) => S.project.shots.indexOf(s) + 1)]), [[1, "Tower", [1]], [2, "Forest", [2, 3]], [3, "Tower", [4]]]);
    const making = () => order.filter((x) => x === "picture" || x === "video").join(" ");
    const pick = (sel, value) => { const el = doc.querySelector(sel); el.value = value; el.dispatchEvent(new win.Event("change", { bubbles: true })); };

    /* Make film, scene by scene: a scene is finished before the next one is begun. */
    clear("image", "video"); order.length = 0;
    assert.equal(doc.querySelector('[data-bind="cfg.film.order"]').value, "steps", "the whole film, one step at a time, unless asked otherwise");
    pick('[data-bind="cfg.film.order"]', "scene");
    assert.equal(S.config.film.order, "scene");
    await click('[data-action="makeFilm"]');
    assert.equal(making(), "picture video picture picture video video picture video");
    assert.match(logText(), /Make film works scene by scene: each scene gets its voices, reference pictures, images and video before the next begins\./);
    assert.match(logText(), /Make film, scene 2 of 3: Forest/);
    assert.match(logText(), /Prompt enhancement: the text model \(fake\) writes each shot's staging \(camera, positions, poses, sizes\)\./);
    assert.match(lastLog(), /^Make film finished: 4 shots · images 4\/4 · videos 4\/4 · .*created\.$/);

    /* Shot by shot. */
    clear("image", "video"); order.length = 0;
    pick('[data-bind="cfg.film.order"]', "shot");
    await click('[data-action="makeFilm"]');
    assert.equal(making(), "picture video picture video picture video picture video");
    assert.match(logText(), /Make film, shot 3 of 4: The river/);
    assert.match(lastLog(), /^Make film finished: 4 shots · images 4\/4 · videos 4\/4 · /);
    pick('[data-bind="cfg.film.order"]', "steps");
    clear("image", "video"); order.length = 0;
    await click('[data-action="makeFilm"]');
    assert.equal(making(), "picture picture picture picture video video video video", "and the whole film one step at a time again");

    /* The Shots tab by scene, and Make scene: what that scene still needs, and nothing else. */
    assert.ok(!doc.querySelector(".scene-head"), "one list of shots to begin with");
    await click('[data-action="shotList"][data-mode="scene"]');
    assert.equal(S.config.ui.shotList, "scene");
    const heads = [...doc.querySelectorAll(".scene-head")];
    assert.deepEqual(heads.map((h) => h.querySelector(".scene-title").textContent.replace(/\s+/g, " ").trim()), scenes.map((sc) => `Scene ${sc.n}${sc.title}`));
    assert.match(heads[1].textContent, /2 shots/);
    assert.equal(doc.querySelectorAll(".scene")[1].querySelectorAll("[data-card]").length, 2, "its shots are listed under it");
    assert.match(doc.querySelectorAll(".scene-media")[1].textContent, /2\/2 stills.*2\/2 videos/);
    await click(`[data-action="toggleScene"][data-scene="${scenes[1].id}"]`);
    assert.equal(doc.querySelectorAll(".scene")[1].querySelectorAll("[data-card]").length, 0, "folded away");
    assert.equal(doc.querySelectorAll("[data-card]").length, 2);
    await click(`[data-action="toggleScene"][data-scene="${scenes[1].id}"]`);

    clear("image", "video");
    const sequences2 = premiere.project.sequences.length, scored = made.score;
    await click(`[data-action="makeScene"][data-shot="${scenes[1].id}"]`);
    assert.deepEqual(S.project.shots.map((s) => [!!s.image, !!s.video]), [[false, false], [true, true], [true, true], [false, false]], "only the scene's shots");
    assert.match(lastLog(), /^Make scene 2 finished: images 2\/2 · videos 2\/2\. Sync, or Make film, puts it on the timeline\.$/);
    assert.equal(premiere.project.sequences.length, sequences2, "the timeline is the whole film's");
    assert.equal(made.score, scored, "and so is the score");
    await click(`[data-action="makeScene"][data-shot="${scenes[1].id}"]`);
    assert.match(lastLog(), /^Make scene 2: nothing to do, everything is up to date\.$/);

    /* Make shot, from the shot's menu. */
    const items = [];
    const realPopup = globalThis.aiStoryboard.S.config.ui.nativeMenus;
    S.config.ui.nativeMenus = false;
    doc.querySelector(`[data-action="menu"][data-menu="shot:${S.project.shots[3].id}"]`).click();
    await sleep(30);
    for (const el of doc.querySelectorAll(".ctxitem")) items.push(el.textContent.trim());
    assert.ok(items.includes("Make this shot (voices, image, video)"), items.join(" | "));
    assert.ok(!items.some((t) => /^Make scene/.test(t)), "a scene of one shot needs no second entry");
    [...doc.querySelectorAll(".ctxitem")].find((el) => /^Make this shot/.test(el.textContent.trim())).click();
    await idle();
    S.config.ui.nativeMenus = realPopup;
    assert.deepEqual(S.project.shots.map((s) => !!s.video), [false, true, true, true]);
    assert.match(lastLog(), /^Make shot 4 finished: images 1\/1 · videos 1\/1\./);
    await click('[data-action="shotList"][data-mode="shot"]');
    assert.ok(!doc.querySelector(".scene-head"));
  } finally {
    delete global.window;
    delete process.env.AISB_CONFIG_DIR;
    try { win.dispatchEvent(new win.Event("pagehide")); } catch { /* closed already */ }
    win.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
