/* The panel as the CEP extension runs it, for tests: cep/boot.js in jsdom, Premiere played by the
 * ExtendScript fake. boot(tmp, story, { premiere: options of the fake, config: what config.json holds }). */
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const vm = require("node:vm");
const { fakeExtendScriptPremiere, extendScriptEngine } = require("./fake-extendscript.js");

let JSDOM = null;
try {
  ({ JSDOM } = require(require.resolve("jsdom", { paths: [process.env.JSDOM_PATH, path.join(__dirname, ".."), path.join(__dirname, "../..")].filter(Boolean) })));
} catch { /* skipped below */ }
const ROOT = path.join(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function boot(tmp, story, { premiere: premiereOpts = {}, config = null } = {}) {
  process.env.AISB_CONFIG_DIR = path.join(tmp, "config");
  fs.mkdirSync(process.env.AISB_CONFIG_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.AISB_CONFIG_DIR, "config.json"), JSON.stringify(config || {
    llm: { provider: "none" }, tts: { provider: "fake" }, score: { provider: "fake" }, image: { provider: "fake", staging: false, providers: { fake: { maxRefImages: 14 } } },
    video: { provider: "fake", defaultMode: "motion", providers: { fake: { minSeconds: 2, maxSeconds: 10 } } }, premiere: { followProject: false },
  }));
  const mediaInfo = (p) => (/\.wav$/.test(p) ? { duration: 1 } : /\.mp4$/.test(p) ? { duration: 5, width: 1280, height: 704, fps: 24 } : { width: 1280, height: 704 });
  const premiere = fakeExtendScriptPremiere({ mediaInfo, ...premiereOpts });
  const engine = extendScriptEngine(premiere);
  const bus = [], opened = [];
  const win = new JSDOM(fs.readFileSync(path.join(ROOT, "cep/index.html"), "utf8").replace(/<script[^>]*><\/script>/, ""), { url: `file://${ROOT}/cep/index.html`, runScripts: "outside-only" }).window;
  win.__adobe_cep__ = {
    evalScript: (script, cb) => setTimeout(() => cb(engine.evalScript(script)), 0),
    getHostEnvironment: () => JSON.stringify({ appName: "PPRO", appVersion: "25.2.3", appId: "PPRO" }),
    getExtensionId: () => "com.wegenit.aistoryboard.panel",
    getSystemPath: () => "",
    invokeSync() {}, requestOpenExtension() {},
    addEventListener: (type, fn) => bus.push({ type, fn }),
    dispatchEvent: (ev) => { for (const l of bus.filter((x) => x.type === ev.type)) setTimeout(() => l.fn(ev), 0); },
  };
  win.cep = { fs: { showOpenDialogEx: (multi, folder) => ({ err: 0, data: folder ? [story] : [] }) }, util: { openURLInDefaultBrowser: (url) => opened.push(url) } };
  win.cep_node = { require };
  for (const k of ["document", "localStorage"]) global[k] = win[k];
  global.window = win;
  for (const f of ["main.js", "lib/platform.js", "cep/host.js", "cep/cep.js", "cep/io.js", "cep/premiere.js"]) delete require.cache[path.join(ROOT, f)];
  vm.runInThisContext(fs.readFileSync(path.join(ROOT, "cep/boot.js"), "utf8"), { filename: "boot.js" });
  const S = globalThis.aiStoryboard.S;
  const doc = win.document;
  const idle = async () => { for (let i = 0; i < 3000; i++) { await sleep(10); if (!S.jobs.size && i > 8) return; } throw new Error("jobs never finished"); };
  await idle();
  return {
    S, doc, win, idle, premiere, opened,
    host: require(path.join(ROOT, "cep/host.js")),
    click: async (sel) => { const el = doc.querySelector(sel); assert.ok(el, `element ${sel} exists`); el.click(); await idle(); },
    press: (sel) => { const el = doc.querySelector(sel); assert.ok(el, `element ${sel} exists`); el.click(); },
    type: (sel, value, event = "input") => { const el = doc.querySelector(sel); assert.ok(el, `element ${sel} exists`); el.value = value; el.dispatchEvent(new win.Event(event, { bubbles: true })); },
    card: (title) => [...doc.querySelectorAll(".card.group")].find((c) => c.querySelector("h3").textContent.trim().startsWith(title)),
    until: async (fn, what) => { for (let i = 0; i < 800; i++) { const v = fn(); if (v) return v; await sleep(10); } throw new Error(`never happened: ${what}`); },
    // The page goes as a panel's does: pagehide first (its timers stop), then the window.
    close: () => { try { win.dispatchEvent(new win.Event("pagehide")); } catch { /* closed already */ } delete global.window; delete process.env.AISB_CONFIG_DIR; win.close(); },
  };
}

module.exports = { boot, JSDOM, sleep };
