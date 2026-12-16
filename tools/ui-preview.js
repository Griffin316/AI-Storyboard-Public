#!/usr/bin/env node
/* Renders the panel with sample data and screenshots every view, so UI changes can be looked at
 * without Premiere. Boots the real CEP pages (cep/boot.js → main.js) in jsdom against the test
 * fakes, drives them into representative states, writes each state as a static HTML file, and
 * screenshots those in Chromium (the engine CEP panels run in).
 *
 *   node tools/ui-preview.js [outDir]        (default: ui-preview/, git-ignored)
 *
 * Needs the dev dependencies (jsdom) and Playwright with Chromium on the machine. */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const { JSDOM } = require("jsdom");
const { REGISTRY } = require("../lib/providers.js");
const U = require("../lib/util.js");
const { encodePNG } = require("../lib/png.js");
const { fakeExtendScriptPremiere, extendScriptEngine } = require("../test/fake-extendscript.js");

const OUT = path.resolve(process.argv[2] || path.join(ROOT, "ui-preview"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A plausible "generated image": sky-to-ground gradient with a sun, in a hue picked by `seed`. */
function scenePng(seed, w = 640, h = 352) {
  const px = new Uint8Array(w * h * 3);
  const hue = (seed * 67) % 360;
  const hsl = (hh, s, l) => {
    const k = (n) => (n + hh / 30) % 12, a = s * Math.min(l, 1 - l);
    const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
    return [f(0) * 255, f(8) * 255, f(4) * 255];
  };
  const sx = w * (0.25 + ((seed * 31) % 50) / 100), sy = h * 0.35;
  for (let y = 0; y < h; y++) {
    const t = y / h;
    const base = t < 0.62 ? hsl(hue, 0.55, 0.28 + t * 0.45) : hsl((hue + 150) % 360, 0.35, 0.3 - (t - 0.62) * 0.4);
    for (let x = 0; x < w; x++) {
      const d = Math.hypot(x - sx, y - sy);
      const glow = t < 0.62 ? Math.max(0, 1 - d / 150) : 0;
      const i = (y * w + x) * 3;
      px[i] = Math.min(255, base[0] + glow * 150);
      px[i + 1] = Math.min(255, base[1] + glow * 120);
      px[i + 2] = Math.min(255, base[2] + glow * 60);
    }
  }
  return encodePNG(w, h, px);
}

const SCRIPT = `INT. WIZARD TOWER - NIGHT
Candles flicker as MERLIN hunches over a cluttered desk, searching through scrolls. An OWL watches from its perch.
[framing: medium shot, slow push-in]

MERLIN
(muttering)
Where did I leave that wand? I had it only a moment ago.

OWL: Hoo.
> The tower had stood for a thousand years, and in all that time nothing had ever been tidy.

SHOT: The glow under the books
A faint blue light pulses from beneath a pile of books. Merlin freezes.
MERLIN: There you are.

EXT. ENCHANTED FOREST - DAWN
Mist drifts between ancient trees as the first light breaks through.
> By morning, the wand had other plans.

SHOT: The wand escapes
The wand zips between the trees, Merlin stumbling after it through the ferns in a long, breathless chase that winds past the old well, over the fallen oak, and down toward the river.
[duration: 14]`;

async function main() {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-ui-"));
  const story = path.join(tmp, "The Wizard's Wand");
  fs.mkdirSync(story);
  process.env.AISB_CONFIG_DIR = path.join(tmp, "config");
  fs.mkdirSync(process.env.AISB_CONFIG_DIR);
  fs.writeFileSync(path.join(process.env.AISB_CONFIG_DIR, "config.json"), JSON.stringify({
    llm: { provider: "none" }, tts: { provider: "fake" }, image: { provider: "fake", staging: false, providers: { fake: { maxRefImages: 14 } } },
    video: { provider: "fake", providers: { fake: { minSeconds: 2, maxSeconds: 10 } } },
  }));
  fs.writeFileSync(path.join(process.env.AISB_CONFIG_DIR, "secrets.json"), JSON.stringify({ GEMINI_API_KEY: "x" }));

  let n = 0, slow = false;
  REGISTRY.tts.fake = async (req) => ({ bytes: U.pcmToWav(new Uint8Array(Math.round(req.text.length / 14 * 24000) * 2), 24000), ext: "wav" });
  REGISTRY.image.fake = async () => ({ bytes: scenePng(++n), ext: "png" });
  REGISTRY.video.fake = async (req, cfg, ctx) => {
    if (slow) for (;;) { ctx.cancel.check(); ctx.onProgress("rendering… 42s"); await sleep(20); }
    return { bytes: Uint8Array.from([req.frames & 255]), ext: "mp4" };
  };

  // The score's audio model, standing in for ComfyUI: a soft tone of the length asked for.
  REGISTRY.score.comfyui = async (req) => {
    const ch = new Float32Array(Math.round(req.duration * 8000));
    for (let i = 0; i < ch.length; i++) ch[i] = 0.2 * Math.sin(i / 6);
    // Music gets a pulse at the tempo asked for, so the panel has a beat to find.
    if (req.kind === "music") for (let t = 0.3; t < req.duration; t += 60 / (req.bpm || 100)) for (let i = 0, s = Math.round(t * 8000); i < 1200 && s + i < ch.length; i++) ch[s + i] += 0.6 * Math.exp(-i / 150) * Math.sin(i / 9);
    return { bytes: require("../lib/audio.js").encodeWav([ch, ch], 8000, 16), ext: "wav" };
  };

  const premiere = fakeExtendScriptPremiere({ qe: true, mediaInfo: (p) => (/\.wav$/.test(p) ? { duration: U.wavDuration(new Uint8Array(fs.readFileSync(p))) } : { duration: 5, width: 1280, height: 704, fps: 24 }) });
  const engine = extendScriptEngine(premiere);
  const bus = [];
  const makeCep = (id) => ({
    evalScript: (script, cb) => setTimeout(() => cb(engine.evalScript(script)), 0),
    getHostEnvironment: () => JSON.stringify({ appName: "PPRO", appVersion: "25.2.3", appId: "PPRO" }),
    getExtensionId: () => id, invokeSync() {}, requestOpenExtension() {},
    addEventListener: (type, fn) => bus.push({ type, fn }),
    dispatchEvent: (ev) => { for (const l of bus.filter((x) => x.type === ev.type)) setTimeout(() => l.fn(ev), 0); },
  });
  const page = (file) => new JSDOM(fs.readFileSync(path.join(ROOT, "cep", file), "utf8").replace(/<script[^>]*><\/script>/, ""), { url: `file://${ROOT}/cep/${file}`, runScripts: "outside-only" }).window;

  const tb = page("toolbar.html");
  tb.__adobe_cep__ = makeCep("com.wegenit.aistoryboard.toolbar");
  tb.eval(fs.readFileSync(path.join(ROOT, "cep/toolbar.js"), "utf8"));

  const win = page("index.html");
  win.__adobe_cep__ = makeCep("com.wegenit.aistoryboard.panel");
  win.cep = { fs: { showOpenDialogEx: (m, folder) => ({ err: 0, data: folder ? [story] : [] }) } };
  win.cep_node = { require };
  for (const k of ["document", "localStorage"]) global[k] = win[k];
  global.window = win;
  vm.runInThisContext(fs.readFileSync(path.join(ROOT, "cep/boot.js"), "utf8"), { filename: "boot.js" });
  const doc = win.document;
  const S = globalThis.aiStoryboard.S;
  const idle = async () => { for (let i = 0; i < 800; i++) { await sleep(10); if (!S.jobs.size && i > 5) return; } throw new Error("jobs never finished"); };
  const click = async (sel) => { const el = doc.querySelector(sel); if (!el) throw new Error(`no element ${sel}`); el.click(); await idle(); };
  const type = (el, v) => { el.value = v; el.dispatchEvent(new win.Event("input", { bubbles: true })); };
  const shot = (i) => S.project.shots[i];

  // Stylesheets as the pages link them, inlined so each snapshot is one self-contained file.
  const css = (file) => [...fs.readFileSync(path.join(ROOT, "cep", file), "utf8").matchAll(/<link rel="stylesheet" href="([^"]+)"/g)]
    .map((m) => fs.readFileSync(path.join(ROOT, "cep", m[1]), "utf8")).join("\n");
  const shots = [];
  const snap = (name, { root = doc, cssFile = "index.html", width = 460, height = 1000, scrollTo, light = false } = {}) => {
    const html = `<!doctype html><html${light ? ' class="light" style="--bg:#f0f0f0"' : ""}><head><meta charset="utf-8"><style>${css(cssFile)}</style></head>${root.body.outerHTML}</html>`;
    fs.writeFileSync(path.join(OUT, `${name}.html`), html);
    shots.push({ name, width, height, scrollTo });
  };

  await idle();
  snap("01-empty");
  await click('[data-action="chooseFolder"]');
  type(doc.querySelector('[data-bind="project.script"]'), SCRIPT);
  await click('[data-action="tab"][data-tab="script"]');
  snap("02-script");
  await click('[data-action="breakdown"][data-method="rules"]');
  snap("03-shots-planned", { height: 1500 });

  await click('[data-action="batchTts"]');
  await click('[data-tab="cast"]');
  type(doc.querySelector('[data-bind="ent.cast.0.description"]'), "Elderly wizard, long silver beard, midnight-blue robe embroidered with stars.");
  type(doc.querySelector('[data-bind="ent.cast.0.trait.hair"]'), "long silver beard, wild eyebrows");
  type(doc.querySelector('[data-bind="ent.cast.0.voice"]'), "Charon");
  await click('[data-action="genMissingSheets"][data-list="cast"]');
  await click(`[data-action="genSheet"][data-idx="0"]`);
  snap("04-cast", { height: 1700 });
  await click('[data-tab="locations"]');
  await click('[data-action="genMissingSheets"][data-list="locations"]');
  snap("05-locations", { height: 1300 });

  await click('[data-tab="shots"]');
  await click('[data-action="expandAll"]');
  // A hand-added reference with a note, for the References section.
  fs.mkdirSync(path.join(story, "refs"), { recursive: true });
  fs.writeFileSync(path.join(story, "refs", "pose.png"), Buffer.from(scenePng(9)));
  (shot(0).refs = shot(0).refs || []).push({ file: "refs/pose.png", note: "Pose only: arm raised, weight on the back foot" });
  await click(`[data-action="genImage"][data-shot="${shot(0).id}"][data-takes="3"]`);
  await click(`[data-action="animate"][data-shot="${shot(0).id}"]:not([data-takes])`);
  await click(`[data-action="animate"][data-shot="${shot(0).id}"]:not([data-takes])`);
  await click(`[data-action="genImage"][data-shot="${shot(1).id}"]`);
  await click(`[data-action="genLine"][data-line="${shot(0).lines[0].id}"]`);
  await click('[data-action="syncAnimatic"]');
  premiere.select((name) => name === path.basename(shot(1).image.file));
  for (let i = 0; i < 400 && !S.selection.length; i++) await sleep(10);
  // A render in progress, for the busy state.
  slow = true;
  doc.querySelector(`[data-action="animate"][data-shot="${shot(1).id}"]`).click();
  await sleep(120);
  snap("06-shots-working", { height: 2600 });
  snap("07-shots-top", { height: 1000 });
  snap("14-shots-light", { height: 1000, light: true });
  snap("12-toolbar-strip", { root: tb.document, cssFile: "toolbar.html", width: 700, height: 90 });
  doc.querySelector('[data-action="abort"]').click();
  await idle();
  slow = false;
  premiere.select(() => false);
  for (let i = 0; i < 400 && S.selection.length; i++) await sleep(10);

  await click('[data-action="readCut"]');
  await click('[data-action="collapseAll"]');
  doc.querySelector(`[data-card="${shot(2).id}"]`).dispatchEvent(new win.MouseEvent("contextmenu", { bubbles: true, clientX: 150, clientY: 330 }));
  await sleep(40);
  snap("08-shots-collapsed-menu");
  // The same list under its scenes.
  S.menu = null;
  await click('[data-action="shotList"][data-mode="scene"]');
  snap("16-shots-by-scene", { height: 1100 });
  await click('[data-action="shotList"][data-mode="shot"]');
  doc.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  doc.getElementById("app").dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

  // Assistant: a short exchange with a pending approval.
  S.config.llm.provider = "gemini"; // answered by the stand-in below, never the network
  let turn = 0;
  require("../cep/host.js").fetch = async () => {
    const parts = ++turn === 1
      ? [{ functionCall: { name: "update_entity", args: { kind: "character", name: "Owl", description: "Snowy owl with gold eyes" } } }, { functionCall: { name: "generate_images", args: { shots: [1, 2], takes: 2 } } }]
      : [{ text: "Done. The owl is now a snowy owl with gold eyes, and shots 1 and 2 each have two new takes to choose from." }];
    const body = JSON.stringify({ candidates: [{ content: { role: "model", parts } }] });
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => JSON.parse(body), text: async () => body };
  };
  const cmd = doc.getElementById("assistant-input");
  type(cmd, "Make the owl a snowy owl with gold eyes and give me two new takes of shots 1 and 2");
  cmd.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await sleep(250);
  snap("09-assistant-approval");
  await click('[data-action="approve"][data-ok="1"]');
  for (let i = 0; i < 200 && S.assistant.running; i++) await sleep(20);
  snap("10-assistant-done");

  // The score: cues as the text model writes them, some generated, one with two takes, one still to make.
  const Score = require("../lib/score.js");
  Score.applySpotting(S.project, S.config, {
    music: [
      { from: 1, to: 2, title: "The tower at night", prompt: "intimate fantasy underscore, solo celesta and low strings, curious, unhurried, no drums", bpm: 72, key: "D minor" },
      { from: 2, at: 2.5, to: 4, why: "The wand wakes: Merlin freezes", title: "The chase", prompt: "light orchestral chase, pizzicato strings, celesta, woodwinds, playful, building, no vocals", bpm: 132, key: "D minor", hits: [{ shot: 3, at: 0, what: "Cut to the forest" }, { shot: 4, at: 2, what: "The wand shoots past" }] },
    ],
    ambience: [
      { from: 1, to: 2, title: "Tower room", prompt: "Quiet stone room at night, candles guttering, wind against a shutter, an owl shifting on its perch." },
      { from: 3, to: 4, title: "Forest at dawn", prompt: "Open forest at dawn, birdsong far and near, light wind in high leaves, a river in the distance." },
    ],
    effects: [
      { shot: 1, at: 1.5, seconds: 2, title: "Scrolls", prompt: "Parchment scrolls pushed aside on a wooden desk, close.", loudness: "soft" },
      { shot: 2, at: 0.5, seconds: 3, title: "The wand hums", prompt: "A soft magical hum that pulses, glassy, close." },
      { shot: 4, at: 2, seconds: 2, title: "Past the ferns", prompt: "Something small whips fast through ferns, left to right.", loudness: "loud" },
    ],
  });
  await click('[data-tab="score"]');
  for (const cue of Score.cuesOf(S.project).slice(0, 5)) await click(`[data-action="genCue"][data-cue="${cue.id}"]`);
  await click(`[data-action="genCue"][data-cue="${Score.cuesOf(S.project)[0].id}"]`);
  snap("15-score", { height: 1900 });

  const Cuts = require("../lib/cuts.js");
  // Cuts: a tab for each, one arranged out of order, with a score of its own.
  await click('[data-tab="cuts"]');
  await click('[data-action="addCut"]');
  await click('[data-action="addCut"]');
  const cut = S.project.cuts[1];
  cut.name = "Teaser"; S.project.cuts[0].name = "Festival cut";
  cut.shots = [S.project.shots[3].id, S.project.shots[1].id, S.project.shots[0].id];
  await click(`[data-action="cutScoreFromFilm"][data-cut="${cut.id}"]`);
  // Its own version of one shot, opened.
  const own = Cuts.setOwnVersion(S.project, cut, S.project.shots[1].id, true);
  own.description = "The glow flares red under the books."; S.altOpen.add(own.id);
  await click(`[data-action="cutTab"][data-cut="${cut.id}"]`);
  snap("15b-cuts", { height: 2200 });

  // The Publish tab: the YouTube text and a thumbnail.
  S.project.publish = {
    title: "The Wizard Who Lost His Wand | Fantasy Comedy Short", titles: ["The Wizard Who Lost His Wand | Fantasy Comedy Short", "Where Did I Leave That Wand? | Short Film", "An Old Wizard, One Lost Wand, No Patience"],
    description: "An old wizard tears his tower apart looking for the one thing he cannot work without: his wand.\n\nA short fantasy comedy about losing what is right in front of you, told in four shots.",
    tags: "wizard short film, fantasy comedy, lost wand, merlin, funny wizard, animated short", hashtags: "#shortfilm #fantasy #comedy",
    thumbText: "WHERE IS IT", thumbConcept: "Merlin stares wide-eyed at the empty wand stand, candles behind him, empty space on the right for the words.", thumbWho: ["Merlin"],
  };
  await click('[data-tab="publish"]');
  await click('[data-action="genThumb"][data-takes="1"]');
  await click('[data-action="genThumb"][data-takes="1"]');
  snap("17-publish", { height: 1500 });
  // The same tab with the rendered film, and YouTube in its three states.
  const reshow = async () => { await click('[data-tab="settings"]'); await click('[data-tab="publish"]'); };
  snap("18-youtube-setup", { height: 2700 });
  S.config.publish.youtube.clientId = "1234-abc.apps.googleusercontent.com";
  S.yt.secret = true;
  S.yt.device = { code: "ABCD-EFGH", url: "https://www.google.com/device" };
  await reshow();
  snap("19-youtube-code", { height: 2700 });
  S.yt.device = null; S.yt.token = true;
  S.config.publish.youtube.channel = { id: "UC1", title: "Example Films" };
  const pubNow = S.project.publish;
  pubNow.renderTakes = [{ file: "publish/The Wizard's Wand v1.mp4", version: 1, preset: "YouTube 2160p 4K Ultra HD", bytes: 312 * 1048576, seconds: 118, sequence: "Animatic v1", at: Date.now() }];
  pubNow.render = pubNow.renderTakes[0];
  pubNow.uploads = [{ id: "abc123", url: "https://youtu.be/abc123", studio: "https://studio.youtube.com/video/abc123/edit", title: pubNow.title, privacy: "private", channel: "Example Films", at: Date.now() }];
  S.config.video.upscale.enabled = true; // the Upscale button on the toolbar, and what is still owed
  S.config.video.upscale.model = "rtx-vsr"; S.upNodes["rtx-vsr"] = false; // NVIDIA's node pack is not in ComfyUI yet
  await reshow();
  snap("20-youtube-upload", { height: 2700 });
  S.config.video.upscale.enabled = false; S.config.video.upscale.model = "seedvr2-3b";

  // The Short, a clip before the film, and (Script tab) ideas for the next film.
  S.config.publish.render.intro = ["D:\\Channel\\stinger.mp4"];
  const r1 = { file: "publish/The Wizard's Wand Short v1.mp4", version: 1, bytes: 14 * 1048576, seconds: 31 };
  pubNow.shorts = [
    { id: "s1", n: 1, shots: S.project.shots.slice(1, 3).map((x) => x.id), caption: "He lost the one thing a wizard cannot lose", title: "Where is the wand?", notes: "Start on the beard, it's funnier. Shorter caption.", version: 1, render: r1, renderTakes: [r1] },
    { id: "s2", n: 2, shots: S.project.shots.slice(0, 1).map((x) => x.id), caption: "A wizard without his wand", title: "No wand, no magic", notes: "", version: 0 },
  ];
  pubNow.shortSel = 0;
  await reshow();
  snap("21-short", { height: 3300 });
  S.config.publish.render.intro = [];
  S.project.ideas = { brief: "wizard comedy", seconds: 60, popular: ["x"], searches: ["y"], list: [
    { title: "The Wizard Who Lost His Wand", logline: "An old wizard tears his tower apart for his wand. It was in his beard all along.", hook: "A wizard screams at an empty wand stand.", why: "Short fantasy comedies with one clear joke are being watched right now.", keywords: ["funny wizard", "lost wand", "short film comedy"], thumbnail: "A wizard's shocked face beside an empty stand.", short: "The beard reveal: ten seconds that make sense alone." },
    { title: "Owl Court", logline: "An owl judges a mouse for stealing a seed. The mouse wins on a technicality.", hook: "A gavel the size of an acorn comes down.", why: "Courtroom sketches are searched for.", keywords: ["owl comedy", "courtroom sketch"], thumbnail: "A tiny owl in a judge's wig glares down.", short: "The verdict." },
  ] };
  S.project.idea = S.project.ideas.list[0];
  S.yt.token = true;
  await click('[data-tab="script"]');
  snap("22-ideas", { height: 1500 });
  S.project.trends = { at: Date.now(), region: "US", categoryId: "1", query: "wizard comedy", notes: [],
    searches: ["wizard comedy movie", "wizard comedy short film", "wizard comedy skit", "wizard comedy animation", "wizard comedy anime", "wizard comedy series", "wizard comedy scene", "wizard comedy funny moments"],
    tags: [{ tag: "comedy", videos: 6, views: 9e6 }, { tag: "short film", videos: 4, views: 3e6 }, { tag: "funny", videos: 4, views: 2e6 }, { tag: "animation", videos: 3, views: 5e6 }, { tag: "fantasy", videos: 2, views: 1e6 }],
    words: [{ word: "wizard", videos: 3, views: 4e6 }, { word: "prank", videos: 2, views: 3e6 }],
    popular: [
      { id: "a1", title: "Wizard Prank Gone Wrong", channel: "Prank Lab", views: 3100000, likes: 90000, published: "2026-12-07T10:00:00Z", tags: ["prank", "wizard", "comedy"] },
      { id: "a2", title: "The Wizard Who Lost Everything | Short Film", channel: "Tiny Films", views: 480000, likes: 21000, published: "2026-12-05T10:00:00Z", tags: ["wizard", "short film", "fantasy"] },
    ] };
  S.ideaBrief = "wizard comedy";
  S.trendsOpen = true;
  await click('[data-tab="settings"]'); await click('[data-tab="script"]');
  snap("24-trends", { height: 2200 });
  S.trendsOpen = false;
  const song = Score.cuesOf(S.project).find((x) => x.kind === "music");
  if (song) { song.lyrics = "[Verse]\nEverything I look for\nIs closer than I know"; song.voice = "dry male tenor, half spoken"; }
  await click('[data-tab="score"]');
  snap("23-song", { height: 1200 });

  await click('[data-tab="settings"]');
  snap("11-settings", { height: 2400 });
  // The Activity page with work in hand: two pictures being drawn, more waiting.
  await click('[data-tab="log"]');
  for (const sh of S.project.shots) { sh.image = null; sh.imageTakes = []; }
  slow = true;
  doc.querySelector('[data-action="batchImage"]').click();
  await sleep(200);
  doc.querySelector('[data-tab="log"]').click();
  await sleep(60);
  snap("13-log", { height: 1500 });
  doc.querySelector('[data-action="abort"]').click();
  await idle();
  slow = false;

  win.close();
  tb.close();

  // Screenshots.
  let chromium;
  try { ({ chromium } = require("playwright")); } catch { console.log(`HTML snapshots written to ${OUT} (Playwright not available, so no screenshots).`); return; }
  const browser = await chromium.launch();
  for (const s of shots) {
    const pg = await browser.newPage({ viewport: { width: s.width, height: s.height }, deviceScaleFactor: Number(process.env.UI_PREVIEW_SCALE) || 1 });
    await pg.goto(`file://${path.join(OUT, `${s.name}.html`)}`);
    await pg.waitForTimeout(150);
    await pg.screenshot({ path: path.join(OUT, `${s.name}.png`) });
    await pg.close();
  }
  await browser.close();
  console.log(`${shots.length} views rendered to ${OUT}`);
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
