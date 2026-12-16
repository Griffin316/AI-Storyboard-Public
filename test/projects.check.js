/* One story per Premiere project: the panel shows the story of the project file that is open, starts
 * a new one for a new project, and keeps what was chosen by hand. Booted like the CEP extension. */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const vm = require("node:vm");
const { REGISTRY } = require("../lib/providers.js");
const { fakeExtendScriptPremiere, extendScriptEngine } = require("./fake-extendscript.js");

let JSDOM = null;
try {
  ({ JSDOM } = require(require.resolve("jsdom", { paths: [process.env.JSDOM_PATH, path.join(__dirname, ".."), path.join(__dirname, "../..")].filter(Boolean) })));
} catch { /* skipped below */ }
const ROOT = path.join(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SCRIPT = "INT. TOWER - NIGHT\nMERLIN reads by candlelight.\nMERLIN: Where did I leave that wand?";

/** Start the panel in a Premiere whose open project file is `projectPath`. `pick` is the folder the folder dialog returns. */
async function boot(tmp, projectPath, config = {}) {
  process.env.AISB_CONFIG_DIR = path.join(tmp, "config");
  fs.mkdirSync(process.env.AISB_CONFIG_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.AISB_CONFIG_DIR, "config.json"), JSON.stringify({ llm: { provider: "none" }, tts: { provider: "fake" }, image: { provider: "fake" }, video: { provider: "fake" }, score: { provider: "fake" }, ...config }));
  const premiere = fakeExtendScriptPremiere({ projectPath });
  const engine = extendScriptEngine(premiere);
  const bus = [];
  const picker = { folder: null };
  const win = new JSDOM(fs.readFileSync(path.join(ROOT, "cep/index.html"), "utf8").replace(/<script[^>]*><\/script>/, ""), { url: `file://${ROOT}/cep/index.html`, runScripts: "outside-only" }).window;
  win.__adobe_cep__ = {
    evalScript: (script, cb) => setTimeout(() => cb(engine.evalScript(script)), 0),
    getHostEnvironment: () => JSON.stringify({ appName: "PPRO", appVersion: "25.2.3", appId: "PPRO" }),
    getExtensionId: () => "com.wegenit.aistoryboard.panel",
    invokeSync() {}, requestOpenExtension() {},
    addEventListener: (type, fn) => bus.push({ type, fn }),
    dispatchEvent: (ev) => { for (const l of bus.filter((x) => x.type === ev.type)) setTimeout(() => l.fn(ev), 0); },
  };
  win.cep = { fs: { showOpenDialogEx: (multi, folder) => ({ err: 0, data: folder && picker.folder ? [picker.folder] : [] }) } };
  win.cep_node = { require };
  for (const k of ["document", "localStorage"]) global[k] = win[k];
  global.window = win;
  for (const f of ["main.js", "lib/platform.js", "cep/host.js", "cep/cep.js", "cep/io.js", "cep/premiere.js"]) delete require.cache[path.join(ROOT, f)];
  vm.runInThisContext(fs.readFileSync(path.join(ROOT, "cep/boot.js"), "utf8"), { filename: "boot.js" });
  const app = globalThis.aiStoryboard;
  const S = app.S;
  const idle = async () => { for (let i = 0; i < 1500; i++) { await sleep(10); if (!S.jobs.size && i > 8) return; } throw new Error("jobs never finished"); };
  await idle();
  const doc = win.document;
  return {
    S, app, doc, premiere, picker, idle,
    logs: () => S.logs.map((l) => l.msg).join("\n"),
    click: async (sel) => { const el = doc.querySelector(sel); assert.ok(el, `element ${sel} exists`); el.click(); await idle(); },
    type: (sel, value) => { const el = doc.querySelector(sel); el.value = value; el.dispatchEvent(new win.Event("input", { bubbles: true })); },
    /** Premiere switches to another project file; the panel notices (it looks every few seconds). */
    switchTo: async (file) => { premiere.project.path = file; premiere.project.name = path.basename(file); await app.followProject(); await idle(); },
    close: () => { try { win.dispatchEvent(new win.Event("pagehide")); } catch { /* closed already */ } delete global.window; delete process.env.AISB_CONFIG_DIR; win.close(); },
  };
}

test("each Premiere project has its own story: it shows by itself, and a new project starts a new one", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-proj-"));
  const filmA = path.join(tmp, "films", "Wand.prproj"), filmB = path.join(tmp, "films", "Occasion.prproj");
  const storyA = path.join(tmp, "films", "Wand Storyboard"), storyB = path.join(tmp, "films", "Occasion Storyboard");
  fs.mkdirSync(path.dirname(filmA), { recursive: true });
  REGISTRY.tts.fake = async () => ({ bytes: new Uint8Array(44), ext: "wav" });
  let p = await boot(tmp, filmA);
  try {
    const { S } = p;
    /* A project that has never had a story: one starts by itself, beside the project file, named after it. */
    assert.equal(S.folder.rootPath, storyA);
    assert.equal(S.project.title, "Wand");
    assert.match(p.logs(), /Premiere project “Wand” has no story yet: a new one starts here\. It is saved to .*Wand Storyboard as soon as there is something in it/);
    assert.ok(!p.doc.querySelector(".hero"), "nothing to choose");
    assert.match(p.doc.querySelector(".folderline .path").textContent, /^Wand · .*Wand Storyboard$/);
    // Nothing is written for a project that is only opened: no folder beside every project file.
    S.project.title = "The Wizard's Wand"; // a title alone is not a story yet
    await sleep(900);
    assert.ok(!fs.existsSync(storyA));
    // With the first content the story is saved there.
    await p.click('[data-tab="script"]');
    p.type('[data-bind="project.script"]', SCRIPT);
    await p.click('[data-action="breakdown"][data-method="rules"]');
    await sleep(900);
    assert.equal(JSON.parse(fs.readFileSync(path.join(storyA, "storyboard.json"), "utf8")).shots.length, 1);

    /* Another project: its own, empty story. Nothing of the first comes along. */
    await p.switchTo(filmB);
    assert.equal(S.folder.rootPath, storyB);
    assert.deepEqual([S.project.title, S.project.shots.length, S.project.script], ["Occasion", 0, ""]);
    assert.ok(!fs.existsSync(storyB));
    /* Back to the first: its story is there again. */
    await p.switchTo(filmA);
    assert.deepEqual([S.folder.rootPath, S.project.title, S.project.shots.length], [storyA, "The Wizard's Wand", 1]);
    assert.match(p.logs(), /Premiere project “Wand”: its story is open\./);
    const before = S.logs.length;
    await p.app.followProject();
    assert.equal(S.logs.length, before, "the same project again: nothing happens");

    /* A folder chosen by hand is that project's story from then on. */
    await p.switchTo(filmB);
    const elsewhere = path.join(tmp, "elsewhere", "Occasion story");
    fs.mkdirSync(elsewhere, { recursive: true });
    p.picker.folder = elsewhere;
    await p.click('[data-action="chooseFolder"]');
    assert.equal(S.folder.rootPath, elsewhere);
    assert.match(p.logs(), /This folder is now the story of the Premiere project “Occasion”/);
    await p.switchTo(filmA);
    await p.switchTo(filmB);
    assert.equal(S.folder.rootPath, elsewhere);

    /* A story is never swapped under running work: it changes when the work is done. */
    let release;
    const gate = new Promise((r) => { release = r; });
    REGISTRY.tts.fake = async () => { await gate; return { bytes: new Uint8Array(44), ext: "wav" }; };
    await p.switchTo(filmA);
    p.doc.querySelector('[data-action="batchTts"]').click();
    for (let i = 0; i < 300 && !S.jobs.size; i++) await sleep(10);
    assert.ok(S.jobs.size, "a voice is being made");
    p.premiere.project.path = filmB; p.premiere.project.name = "Occasion.prproj";
    await p.app.followProject();
    assert.equal(S.folder.rootPath, storyA, "still the story the work belongs to");
    assert.match(p.logs(), /Premiere is on the project “Occasion\.prproj” now\. Its story opens when the running work is done\./);
    release();
    await p.idle();
    await p.app.followProject();
    assert.equal(S.folder.rootPath, elsewhere);

    /* The pairs are kept: after a restart on the first project, its story is there at once. */
    p.close();
    p = await boot(tmp, filmA);
    assert.deepEqual([p.S.folder.rootPath, p.S.project.shots.length], [storyA, 1]);
    const state = JSON.parse(fs.readFileSync(path.join(tmp, "config", "state.json"), "utf8"));
    assert.deepEqual(Object.values(state.projects).sort(), [storyA, elsewhere].sort());
  } finally {
    p.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("updating from a version with one remembered folder: that story stays with the project that is open", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-proj-"));
  const film = path.join(tmp, "films", "Wand.prproj"), other = path.join(tmp, "films", "Other.prproj");
  const old = path.join(tmp, "stories", "My wand film");
  fs.mkdirSync(path.dirname(film), { recursive: true });
  fs.mkdirSync(old, { recursive: true });
  fs.mkdirSync(path.join(tmp, "config"), { recursive: true });
  fs.writeFileSync(path.join(old, "storyboard.json"), JSON.stringify({ title: "My wand film", script: "x", shots: [], cast: [], locations: [] }));
  fs.writeFileSync(path.join(tmp, "config", "state.json"), JSON.stringify({ folder: old }));
  let p = await boot(tmp, film);
  try {
    assert.deepEqual([p.S.folder.rootPath, p.S.project.title], [old, "My wand film"]);
    assert.match(p.logs(), /This story now belongs to the Premiere project “Wand”: it opens by itself whenever that project is open\. Another project gets a story of its own\./);
    await p.switchTo(other);
    assert.equal(p.S.folder.rootPath, path.join(tmp, "films", "Other Storyboard"));
    await p.switchTo(film);
    assert.equal(p.S.folder.rootPath, old);

    /* Switched off, or with no project file to go by, the panel keeps the folder it has. */
    p.close();
    p = await boot(tmp, other, { premiere: { followProject: false } });
    assert.equal(p.S.folder.rootPath, old, "the folder used last, as before");
    await p.switchTo(film);
    assert.equal(p.S.folder.rootPath, old);
    p.close();
    p = await boot(tmp, "");
    assert.equal(p.S.folder.rootPath, old);
  } finally {
    p.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
