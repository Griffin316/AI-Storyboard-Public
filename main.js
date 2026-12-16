/* AI Storyboard panel.
 * Plan (script → labelled shots → placeholder animatic) → voice (TTS re-times the cut)
 * → design (character/location sheets) → fill (image and video takes) → edit in Premiere →
 * read the cut back → fill the locked sequence in place. */

// Entry points must be registered synchronously, before anything slow loads (UXP rejects late calls).
// lib/platform.js picks the UXP modules (Premiere 25.6+) or the CEP ones (older Premiere).
const platform = require("./lib/platform.js");
const host = platform.host;
const COMMANDS = [
  { id: "makeFilm", label: "Make Film (run every step)", action: "makeFilm" },
  "-",
  { id: "syncAnimatic", label: "Sync Animatic to Premiere", action: "syncAnimatic" },
  { id: "readCut", label: "Read Cut from Active Sequence", action: "readCut" },
  { id: "fillCut", label: "Fill Locked Cut", action: "fillCut" },
  "-",
  { id: "generateVoices", label: "Generate Voices", action: "batchTts" },
  { id: "generateImages", label: "Generate Images", action: "batchImage" },
  { id: "animate", label: "Animate Shots", action: "batchVideo" },
  { id: "generateScore", label: "Generate Score", action: "batchScore" },
  "-",
  { id: "stopAll", label: "Abort (Stop All Jobs)", action: "abort" },
  { id: "selfTest", label: "Run Premiere Self-Test", action: "selfTest" },
];
const early = { strip: null, booted: false };
const entrypointsOk = host.setup({
  panelId: "aiStoryboard", toolbarPanelId: "aiStoryboardToolbar", commands: COMMANDS,
  onCommand: (id) => runCommand(id),
  onToolbarPanel: (root) => { early.strip = root; if (early.booted) renderStrip(); },
});

const { mergeConfig, DEFAULT_CONFIG, secretNames, activeSecretNames } = require("./lib/config.js");
const { parseScript, parseJsonScript, looksLikeJsonScript, toJsonScript, buildBreakdownPrompt, normalizeBreakdown, extractJson, breakdownSystem, newShot, newLine } = require("./lib/breakdown.js");
const { getProvider, providerNames, listVoices, TTS_INFO, qwenHealth, ollamaStatus, ensureOllama, releaseLocalLlm, releaseLocalTts } = require("./lib/providers.js");
const { ComfyClient } = require("./lib/comfy.js");
const { makeCancel, retryingFetch, isCancel } = require("./lib/net.js");
const P = require("./lib/pipeline.js");
const D = require("./lib/design.js");
const C = require("./lib/cut.js");
const W = require("./lib/workflow.js");
const { VERSION } = require("./lib/version.js");
const Details = require("./lib/details.js");
const Staging = require("./lib/staging.js");
const Score = require("./lib/score.js");
const Publish = require("./lib/publish.js");
const Render = require("./lib/render.js");
const YT = require("./lib/youtube.js");
const { upscaleShot, UPSCALE_MODELS } = require("./lib/upscale.js");
const NodePacks = require("./lib/nodepacks.js");
const Ideas = require("./lib/ideas.js");
const Shorts = require("./lib/shorts.js");
const Cuts = require("./lib/cuts.js");
const Alts = require("./lib/alts.js");
const MV = require("./lib/musicvideo.js");
const Update = require("./lib/update.js");
const Coverage = require("./lib/coverage.js");
const Blocking = require("./lib/blocking.js");
const Beats = require("./lib/beats.js");
const QA = require("./lib/qa.js");
const { mdLite } = require("./lib/markdown.js");
const { trimDrag } = require("./lib/trimdrag.js");
const { shrinkImage } = require("./lib/preview.js");
const { BUILTIN_IMAGE, BUILTIN_VIDEO, BUILTIN_SCORE, MUSIC_MODELS, IMAGE_MODELS } = require("./lib/preset-workflows.js");
const { renderCard } = require("./lib/card.js");
const { mapLimit, findPlaceholders, extOf, slug, b64encode, b64decode, extToMime, pcmToWav, uid, sleep, isWav, wavDuration } = require("./lib/util.js");
const Audio = require("./lib/audio.js");
const io = platform.io;
const premiere = platform.premiere;
const { runAgent, trimHistory } = require("./lib/agent.js");
const { createTools, systemPrompt } = require("./lib/assistant.js");

const PROJECT_FILE = "storyboard.json";
const KINDS = { cast: "character", locations: "location" };
const MAX_THUMBS = 60;

const S = {
  config: mergeConfig(null),
  folder: null,
  project: P.newProject(),
  tab: "script",
  jobs: new Map(), // key → { label, cancel, progress }
  errors: new Map(),
  errorLabels: new Map(), // what each failed job was called, for the error banner
  logs: [],
  breakdownMode: "replace",
  secretSet: {},
  jsonDraft: null,
  thumbMode: null, // overrides config.ui.thumbnails after a failed file: preview
  thumbs: new Map(), // file → data URL (most recent MAX_THUMBS; "data" mode only)
  thumbsLoading: new Set(),
  open: new Set(), // expanded shot ids
  closedScenes: new Set(), // folded scenes on the Shots tab, by the id of their first shot
  pulled: new Set(), // Ollama models whose download was started in this session
  film: null, // the Make film run in hand: { what, steps, step, where }
  update: { status: "", latest: null, checking: false, installed: "", restart: false, dismissed: "" }, // Settings → Updates
  trendsOpen: false, // the Trends view of the Ideas card is open
  ideaBrief: "", // what the user asks the next film to be about (Script tab, Ideas)
  lyricsOpen: new Set(), // music cues whose words are being written
  upNodes: {}, // upscale model → does ComfyUI have its nodes: true | false | null (being asked); absent = not asked yet
  yt: { secret: false, token: false, device: null }, // YouTube: is the client secret saved, is a channel connected, the code being typed at Google
  activityFilter: "all", // which kind of finished work the Activity page lists
  activityView: "activity", // the Activity tab shows the "activity" page or the plain "log"
  activityOpen: "", // the entry whose preview is open there
  premiereProject: "", // the Premiere project file whose story is shown
  premiereProjectName: "",
  unborn: false, // the story folder of a new Premiere project that does not exist yet: made when there is something to save
  selection: [], // shot ids selected in Premiere's timeline
  menu: null, // open context menu: { x, y, items }
  stopEpoch: 0,
  assistantDraft: "",
  chatSeen: -1, // messages in the Assistant chat when it was last drawn: a new one scrolls it to the bottom
  issueDraft: {}, issueScope: {}, // shot id → the issue being written, and for which pictures
  altOpen: new Set(), // cuts' own versions of shots whose editor is open (Cuts tab)
  panel: 1, // which story panel this is: 1, or 2 to 4 (AI Storyboard 2 to 4, each with a story of its own)
  renderPick: "", // what the Publish tab's Render renders: "" the film, or a cut's id
  trimOpen: new Set(), // "<cut id>:<shot id>": the in/out editor with its player open (Cuts tab)
  json: {}, // "<shot id>:image|video" → { draft (the user's own JSON, or null), workflow (ComfyUI's, filled in) }: the JSON boxes open
  chatAttach: [], // pictures waiting to go with the next message to the assistant: story-folder files (chat/…)
  remote: { server: null, port: 0, error: "", starting: false }, // the phone remote (Settings, Phone remote)
  assistant: { history: [], transcript: [], running: false, stop: false, pending: null, undo: [], note: "" },
};

/* ---------------- utils ---------------- */

const $app = document.getElementById("app");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const attr = esc;
/** A time in a song to a tenth: "1:04.5". */
const songClock = (t) => `${Math.floor(t / 60)}:${(Math.floor((t % 60) * 10) / 10).toFixed(1).padStart(4, "0")}`;
const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
const normPath = (p) => String(p || "").replace(/\\/g, "/").toLowerCase();

function log(msg, isErr = false) {
  const t = new Date().toTimeString().slice(0, 8);
  S.logs.push({ t, msg: String(msg), err: isErr });
  if (S.logs.length > 500) S.logs.shift();
  renderStatus();
  if (S.tab === "log") render();
}

let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveProject, 700);
}
/** Nothing has been put into this story yet. */
const pristine = (project) => !String(project.script || "").trim() && !project.shots.length && !project.locations.length && !project.cast.some((e) => e.name !== P.NARRATOR);

async function saveProject() {
  if (!S.folder) return;
  // The story of a Premiere project that has none yet is first written when there is something in it.
  if (S.unborn && pristine(S.project)) return;
  S.unborn = false;
  Cuts.updateCuts(S.project); // shots added to the film join the cuts that take new shots
  Alts.pruneAlts(S.project); // cuts' own versions of shots that are gone
  try {
    await S.folder.writeText(PROJECT_FILE, JSON.stringify(S.project, null, 2));
  } catch (e) {
    log(`Save failed: ${e.message}`, true);
  }
}

let cfgTimer = null, cfgStamp = 0;
function scheduleConfigSave() {
  clearTimeout(cfgTimer);
  cfgTimer = setTimeout(() => {
    cfgTimer = null;
    io.saveConfigJson(S.config).then(() => { if (io.configStamp) cfgStamp = io.configStamp(); }).catch((e) => log(`Config save failed: ${e.message}`, true));
  }, 500);
}

/**
 * The story switcher in the header: the stories this PC has had (one open in another panel says where), a new
 * story by name (set up in the chat), or a folder of your own.
 */
function renderStoryPick() {
  if (!io.knownStories || S.jobs.size) return ""; // a story is not changed under running work
  const here = S.folder ? S.folder.rootPath.toLowerCase() : "";
  const open = io.openPanels ? io.openPanels() : [];
  const where = (f) => { const p = open.find((x) => x.panel !== S.panel && x.folder && x.folder.toLowerCase() === f.toLowerCase()); return p ? ` (in ${p.panel === 1 ? "the first panel" : `panel ${p.panel}`})` : ""; };
  const others = io.knownStories().filter((k) => k.folder.toLowerCase() !== here);
  return `<select data-bind="ui.storyPick" class="storypick" title="Change the story of this panel: one you had, a new one, or a folder">
    <option value="">${esc(S.folder ? S.project.title || "This story" : "No story yet")}</option>
    ${others.map((k) => `<option value="${attr(k.folder)}">${esc(k.title)}${esc(where(k.folder))}</option>`).join("")}
    <option value="new">+ New story…</option>
    <option value="folder">Open a folder…</option>
  </select>`;
}

/** The story switcher's choice. */
async function pickStory(value) {
  S.storyPick = "";
  if (!value) return;
  if (value === "new") { S.newStoryOpen = true; render(); return; }
  if (value === "folder") return actions.chooseFolder();
  const known = io.knownStories().find((k) => k.folder === value);
  if (!known) return;
  if ((await openFolder(io.folderIO(known.folder))) === false) return;
  log(`“${known.title}” is open in this panel${S.panel === 1 && S.premiereProject ? ` (the Premiere project “${S.premiereProjectName || S.premiereProject}” keeps its own story: it comes back when you switch Premiere projects)` : ""}.`);
}

/**
 * Story panels (AI Storyboard 2 to 4 beside the first): each says which story it has, so no two open the
 * same one, and settings changed in another panel are taken here too.
 */
/** How much memory this panel uses, in MB (where it can be told). */
function memoryNow() {
  const out = {};
  try { if (typeof process !== "undefined" && process.memoryUsage) { const m = process.memoryUsage(); out.rssMB = Math.round(m.rss / 1048576); out.heapMB = Math.round(m.heapUsed / 1048576); } } catch { /* not here */ }
  try { if (typeof performance !== "undefined" && performance.memory) out.jsHeapMB = Math.round(performance.memory.usedJSHeapSize / 1048576); } catch { /* not here */ }
  return out;
}

/** What this panel is doing, kept for after a crash. clean: it is closing as it should. */
function recordPanel(clean = false) {
  if (!io.panelRecord) return;
  io.panelRecord({
    clean, version: VERSION, story: S.folder ? S.folder.rootPath : "", title: S.project.title || "", tab: S.tab,
    shots: S.project.shots.length, jobs: [...S.jobs.values()].map((j) => `${j.label}${j.progress ? ` (${j.progress})` : ""}`).slice(0, 12),
    assistant: !!S.assistant.running, phone: !!S.remote.server, ...memoryNow(), log: S.logs.slice(-15).map((l) => `${l.err ? "✖ " : ""}${l.msg}`),
  });
}

/** A panel that stopped without closing last time: say what it was doing then (here and on the phone), and keep it. */
function reportLastCrash() {
  if (!io.lastRecord) return;
  const rec = io.lastRecord();
  if (!rec || rec.clean || !rec.at || Date.now() - rec.at > 3 * 86400000) return;
  const kept = io.keepCrash ? io.keepCrash(rec) : "";
  const mem = rec.rssMB ? ` It was using ${rec.rssMB} MB${rec.jsHeapMB ? ` (${rec.jsHeapMB} MB of it the page)` : ""}.` : "";
  log(`${S.panel > 1 ? `AI Storyboard ${S.panel}` : "This panel"} stopped without closing at ${new Date(rec.at).toLocaleTimeString()}${rec.title ? `, with “${rec.title}” open (${rec.shots || 0} shots, the ${rec.tab} tab)` : ""}${rec.jobs && rec.jobs.length ? `, while ${rec.jobs.join("; ")}` : ""}.${mem}${kept ? ` What it was doing is kept in ${kept}.` : ""}`, true);
}

let panelClosed = false; // the panel's page is going: its timers stop
function storyPanelTick() {
  if (panelClosed) return;
  recordPanel(false);
  if (!io.heartbeat) return;
  io.heartbeat(S.folder ? S.folder.rootPath : "", S.project.title || "", S.remote.server ? S.remote.port : 0);
  if (io.configStamp && !cfgTimer) {
    const now = io.configStamp();
    if (cfgStamp && now > cfgStamp + 1) {
      cfgStamp = now;
      io.loadConfigJson().then((saved) => { if (saved && !panelClosed) { S.config = mergeConfig(saved); log("Settings were changed in another AI Storyboard panel: taken here too."); return refreshSecrets().then(render); } }).catch((e) => log(`Settings from another panel were not taken: ${e.message}`, true));
    } else if (!cfgStamp) cfgStamp = now;
  }
}

/* ---------------- two graphics cards ---------------- */

/** Jobs that draw pictures. */
const PICTURE_JOB = /^(img|sheet):|^(thumb|check)$/;
/** Are this job's pictures for the second ComfyUI (Settings, Graphics cards: pictures on the other card)? */
function picturesOnSecond(key) {
  const g = S.config.gpus || {};
  return !!(g.main && g.images && g.images !== g.main && S.config.image.provider === "comfyui" && PICTURE_JOB.test(String(key || "")));
}
/** The graphics card a job runs on, by its key: "" with one card. */
function cardOf(key) {
  const g = S.config.gpus || {};
  if (!g.main) return "";
  const k = String(key || "");
  if (PICTURE_JOB.test(k)) return picturesOnSecond(k) && !comfy2.up ? g.main : g.images || g.main;
  if (/^line:/.test(k) || k === "voices") return g.voices || g.main;
  if (/^stems:/.test(k)) return g.separator || g.main;
  return g.main;
}
/** The card a local server is started on: Ollama on the text model's, the voice server on the voices'. */
function serverCard(name) {
  const g = S.config.gpus || {};
  return g.main ? (name === "ollama" ? g.llm || g.main : g.voices || g.main) : "";
}
const startServer = (name, cfg) => host.startLocalServer(name, { ...cfg, gpu: serverCard(name) });
const cardName = (id) => ((S.config.gpus || {}).cards || []).find((c) => c.uuid === id)?.name || "other graphics card";
/** Progress text of a running job, before its context exists. */
function j0(key, text) {
  const j = S.jobs.get(key);
  if (j) { j.progress = text; renderStatus(); }
}

/** The second ComfyUI: up (answered within the last 20 s), and the one start that may be under way. */
const comfy2 = { up: false, at: 0, failedAt: 0, said: false, run: null, log: "" };
const comfy2Url = () => String((S.config.comfyui.second || {}).baseUrl || "http://127.0.0.1:8189").replace(/\/+$/, "");
async function comfyStats(base) {
  try {
    const res = await (host.fetch ? host.fetch(`${base}/system_stats`, { method: "GET" }) : fetch(`${base}/system_stats`, { method: "GET" }));
    return res && res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}
/** Make sure the second ComfyUI answers, starting it where this panel can. false: the pictures go to the first ComfyUI. */
function ensureComfy2() {
  if (comfy2.up && Date.now() - comfy2.at < 20000) return Promise.resolve(true);
  if (!comfy2.run) comfy2.run = startComfy2().finally(() => { comfy2.run = null; });
  return comfy2.run;
}
async function startComfy2() {
  const sec = S.config.comfyui.second || {}, url = comfy2Url(), g = S.config.gpus;
  const up = (yes) => { comfy2.up = yes; comfy2.at = Date.now(); return yes; };
  if (await comfyStats(url)) return up(true);
  const was = comfy2.up;
  up(false);
  const fallBack = (why) => {
    if (!comfy2.said || was) log(`The second ComfyUI (${url}) ${why}: the pictures are drawn by the first ComfyUI for now.`, true);
    comfy2.said = true; comfy2.failedAt = Date.now();
    return false;
  };
  if (!host.startComfy) return fallBack("is not running, and this build cannot start it");
  if (sec.autoStart === false) return fallBack("is not running (autoStart is off under Settings, Graphics cards)");
  if (comfy2.failedAt && Date.now() - comfy2.failedAt < 10 * 60000) return false; // tried a moment ago
  const first = await comfyStats(String(S.config.comfyui.baseUrl || "").replace(/\/+$/, ""));
  if (!first) return fallBack("was not started: the first ComfyUI is not answering, so how to start it is not known");
  const sys = first.system || {};
  const parent = (p) => String(p || "").replace(/[\\/]+$/, "").replace(/[\\/][^\\/]*$/, "");
  let root = String(sec.folder || "").trim() || parent(String(S.config.comfyui.modelsDir || "").trim());
  if (!root) {
    // Its models folder says where it is: <ComfyUI>/models/checkpoints.
    try {
      const raw = (u, i) => (host.fetch ? host.fetch(u, i) : fetch(u, i));
      const res = await raw(`${String(S.config.comfyui.baseUrl).replace(/\/+$/, "")}/internal/folder_paths`, { method: "GET" });
      const dirs = res && res.ok ? (await res.json()).checkpoints : null;
      if (Array.isArray(dirs) && dirs[0]) root = parent(parent(dirs[0]));
    } catch { /* main.py may be given in full */ }
  }
  const port = (() => { try { return Number(new URL(url).port) || 8189; } catch { return 8189; } })();
  const r = host.startComfy({ argv: sys.argv || [], embedded: !!sys.embedded_python, root, port, gpu: g.images, python: String(sec.python || "").trim() });
  if (!r.ok) return fallBack(`could not be started: ${r.reason}`);
  comfy2.log = r.log || "";
  log(`Starting a second ComfyUI on the ${cardName(g.images)} for the pictures (${url}; its log: ${r.log}). The first ComfyUI goes on with the videos meanwhile.`);
  for (let i = 0; i < 150; i++) { // up to five minutes: custom nodes take a while to load
    await sleep(i < 5 ? 400 : 2000);
    if (await comfyStats(url)) {
      log(`The second ComfyUI is up on the ${cardName(g.images)}: pictures are drawn there now.`);
      comfy2.said = false; comfy2.failedAt = 0;
      return up(true);
    }
  }
  return fallBack(`did not answer within five minutes (its log: ${r.log})`);
}

/**
 * The graphics cards of this PC (CEP): the list is refreshed at every start. The first time two NVIDIA cards are
 * found, the work is shared out: the larger renders video and runs the text model, the other draws the pictures
 * and does voices and vocal separation (when it has 8 GB or more). Settings, Graphics cards changes it.
 */
function setupGpus() {
  if (!host.listGpus) return;
  const cards = host.listGpus();
  if (!cards.length) return;
  const g = S.config.gpus;
  const before = JSON.stringify(g.cards || []);
  g.cards = cards.map(({ uuid, name, mb, index }) => ({ uuid, name, mb, index }));
  if (JSON.stringify(g.cards) !== before) scheduleConfigSave();
  if (g.setup || cards.length < 2) return;
  const big = cards.slice().sort((a, b) => b.mb - a.mb);
  const [main, second] = big;
  Object.assign(g, { setup: "auto", main: main.uuid, second: second.uuid, llm: main.uuid });
  const roomy = second.mb >= 8000;
  for (const k of ["images", "voices", "separator"]) g[k] = roomy ? second.uuid : main.uuid;
  scheduleConfigSave();
  const gb = (c) => `${c.name} (${Math.round(c.mb / 1024)} GB)`;
  log(roomy
    ? `Two graphics cards: the ${gb(main)} renders the videos and runs the text model; the ${gb(second)} draws the pictures (a second ComfyUI, started when it is needed) and does the voices and vocal separation, at the same time. Make film goes on with the next scene while the videos render. Settings, Graphics cards changes who does what.`
    : `Two graphics cards found: the ${gb(second)} is too small to help, so everything stays on the ${gb(main)}. Settings, Graphics cards can change that.`);
}

/** Provider context for one job: retrying network, cancel handle, live progress, immediate saves. */
function ctx(cancel, key) {
  // CEP routes requests through Node (no cross-origin limits); UXP uses its own fetch.
  const raw = (url, init) => (host.fetch ? host.fetch(url, init) : fetch(url, init));
  const r = S.config.retry || {};
  const g = S.config.gpus || {};
  // Two graphics cards: this job's pictures may be drawn by the second ComfyUI (see ensureComfy2).
  const second = picturesOnSecond(key) && comfy2.up;
  const comfyAt = (baseUrl) => new ComfyClient({ baseUrl, fetch: retryingFetch(raw, { retries: 2, baseMs: 500, cancel, log, retryPost: false }), pollMs: S.config.comfyui.pollMs, log });
  const onSecond = (service) => !!(g.main && comfy2.up && g.images && g.images !== g.main && (g[service] || g.main) === g.images);
  return {
    fetch: retryingFetch(raw, { retries: r.retries, baseMs: r.baseMs, cancel, log }),
    secret: io.getSecret, log, cancel,
    // The graphics card this job runs on ("" with one card): what shares it gives its memory back first (providers.js sharesCard).
    card: cardOf(key),
    // Where the host can start programs (the CEP panel), local voice servers are started on demand, on their card.
    startLocalServer: host.startLocalServer ? startServer : undefined,
    // ...and an Ollama model that is missing is downloaded, in its own window, once per session.
    pullModel: host.pullOllamaModel ? (model) => {
      if (S.pulled.has(model)) return { ok: true, already: true };
      const r = host.pullOllamaModel(model);
      if (r.ok) { S.pulled.add(model); log(`Downloading “${model}” for Ollama in its own window. Work goes on meanwhile.`); }
      return r;
    } : null,
    // Model files ComfyUI lacks are saved into its folder, where the host can write files (see lib/models.js).
    models: host.downloadFile ? {
      download: host.downloadFile, exists: host.fileExists,
      dir: S.config.comfyui.modelsDir, auto: S.config.comfyui.autoDownloadModels !== false,
      local: /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/i.test(String(S.config.comfyui.baseUrl || "")),
    } : null,
    // One graphics card often serves ComfyUI and a local text model: they take turns (see providers.js).
    comfyInUse: ["tts", "image", "video", "score"].some((k) => S.config[k]?.provider === "comfyui"),
    // ComfyUI is local: retry reads only, never re-queue a render.
    comfy: comfyAt(second ? comfy2Url() : S.config.comfyui.baseUrl),
    // The ComfyUI that shares a card with the text model, and with the voice server where that is the second one.
    ...(g.main ? { llmComfy: comfyAt(onSecond("llm") ? comfy2Url() : S.config.comfyui.baseUrl) } : {}),
    ...(onSecond("voices") ? { voicesComfy: comfyAt(comfy2Url()) } : {}),
    persist: saveProject,
    /** What this job made, for the Activity page: a file of the story folder, "image" | "video" | "audio", and a few words about it. */
    made: (file, kind, note = "", extra = {}) => {
      const j = key && S.jobs.get(key);
      if (j && j.entry && file) j.entry.outputs.push({ file, kind, ...(note ? { note } : {}), ...extra });
    },
    onProgress: (text) => {
      const j = key && S.jobs.get(key);
      if (!j || j.progress === text) return;
      j.progress = text;
      for (const el of document.querySelectorAll(`[data-job="${key}"]`)) el.textContent = text;
      renderStatus();
    },
  };
}

// A cut's own version of a shot (lib/alts.js) is found too: its buttons work like the film shot's.
const shotById = (id) => S.project.shots.find((s) => s.id === id) || Alts.altsOf(S.project).find((s) => s.id === id);
const lineById = (shot, id) => shot && shot.lines.find((l) => l.id === id);
const entityAt = (list, idx) => S.project[list]?.[Number(idx)];
const shotNumber = (shot) => S.project.shots.indexOf(shot) + 1;

function needFolder() {
  if (S.folder) return true;
  log("Choose a project folder first (top of the panel). Everything is saved there.", true);
  return false;
}

/** Run one unit of work with busy/error tracking, cancel and progress. Never throws. */
async function job(key, label, fn) {
  if (S.jobs.has(key)) return false;
  const cancel = makeCancel();
  const entry = actStart(key, label); // the Activity page's record of this job
  S.jobs.set(key, { label, cancel, progress: "", entry });
  S.errors.delete(key);
  render();
  try {
    if (picturesOnSecond(key)) { if (!comfy2.up) j0(key, "starting the second ComfyUI…"); await ensureComfy2(); }
    await fn(ctx(cancel, key));
    actFinish(entry, "done");
    log(`✓ ${label}`);
    return true;
  } catch (e) {
    if (isCancel(e) || cancel.aborted) {
      actFinish(entry, "stopped");
      log(`■ Stopped: ${label}`);
      return false;
    }
    actFinish(entry, "failed", e.message || String(e));
    S.errors.set(key, e.message || String(e));
    S.errorLabels.set(key, label);
    log(`✖ ${label}: ${e.message || e}`, true);
    return false;
  } finally {
    S.jobs.delete(key);
    scheduleSave();
    render();
  }
}

/* ---------------- activity: what is running, what waits, what was made ---------------- */

const ACT_KINDS = { line: "voice", img: "image", vid: "video", sheet: "reference", cue: "score", stems: "score" };
const ACT_LABELS = { all: "All", image: "Images", video: "Video", voice: "Voices", score: "Score", reference: "References", task: "Other", failed: "Failed" };
const ACT_KEEP = 300; // finished entries kept with the story
const actKind = (key) => ACT_KINDS[String(key).split(":")[0]] || "task";
const live = new Map(); // job key → the entry that is waiting or running
let actSeq = 0;
const actEntry = (key, label) => ({ id: `a${Date.now().toString(36)}${(actSeq++).toString(36)}`, key, kind: actKind(key), label, state: "queued", queuedAt: Date.now(), outputs: [] });

/** What each kind of job is called, in the Log and on the Activity page. */
const jobLabel = {
  line: (line) => `Voice: ${line.speaker} “${line.text.slice(0, 30)}”`,
  img: (shot) => `Image: ${shot.title}`,
  vid: (shot) => `Video: ${shot.title}`,
  up: (shot) => `Upscale: ${shot.title}`,
  cue: (cue) => `${Score.KINDS[cue.kind].label}: ${cue.title || String(cue.prompt).slice(0, 30)}`,
  sheet: (e, view) => `Design sheet: ${e.name}${view && view !== "front" ? ` (${D.VIEW_LABEL[view].toLowerCase()})` : ""}`,
};

function refreshActivity() {
  if (S.tab === "log") render();
  else renderTabCount();
}

/**
 * Announce work that will be done one piece after the other: each piece shows as waiting until its
 * turn comes (job() then takes it over). Returns a function that withdraws whatever never started.
 */
function announce(pieces) {
  const mine = [];
  for (const { key, label } of pieces) {
    if (live.has(key)) continue;
    const e = actEntry(key, label);
    live.set(key, e);
    mine.push(e);
  }
  if (mine.length) refreshActivity();
  return () => {
    let gone = 0;
    for (const e of mine) if (live.get(e.key) === e && e.state === "queued") { live.delete(e.key); gone++; }
    if (gone) refreshActivity();
  };
}

/** A job starts: the piece that was waiting under this key, or a new entry. */
function actStart(key, label) {
  let e = live.get(key);
  if (!e || e.state !== "queued") e = actEntry(key, label);
  e.label = label;
  e.state = "running";
  e.startedAt = Date.now();
  live.set(key, e);
  return e;
}

/** A job is over: it moves to the story's record of what was made (the newest ACT_KEEP are kept). */
function actFinish(e, state, error) {
  e.state = state;
  e.endedAt = Date.now();
  if (error) e.error = String(error);
  if (live.get(e.key) === e) live.delete(e.key);
  const list = Array.isArray(S.project.activity) ? S.project.activity : (S.project.activity = []);
  list.push({ id: e.id, key: e.key, kind: e.kind, label: e.label, state: e.state, startedAt: e.startedAt, endedAt: e.endedAt, ...(e.error ? { error: e.error } : {}), outputs: e.outputs });
  if (list.length > ACT_KEEP) list.splice(0, list.length - ACT_KEEP);
}

const fmtTook = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`; };
const fmtWhen = (t) => { const d = new Date(t), now = new Date(); const day = d.toDateString() === now.toDateString() ? "" : `${d.getDate()}.${d.getMonth() + 1}. `; return `${day}${d.toTimeString().slice(0, 5)}`; };

/** Where an entry's work lives: { tab, shot, cue, list, entity } from its job key. */
function actTarget(key) {
  const [type, id] = String(key).split(":");
  if (type === "img" || type === "vid") return { tab: "shots", shot: shotById(id) };
  if (type === "line") return { tab: "shots", shot: S.project.shots.find((s) => s.lines.some((l) => l.id === id)), line: id };
  if (type === "cue") { const h = cueHome(id); return h.cutId ? { tab: "cuts", cut: h.cutId, cue: h.cue } : { tab: "score", cue: h.cue }; }
  if (type === "sheet") {
    for (const list of ["cast", "locations"]) { const entity = S.project[list].find((e) => e.id === id); if (entity) return { tab: list, list, entity }; }
  }
  return {};
}

/** The film run as a row of steps: done, the one in hand, and what still waits (with how much there is to make). */
function renderFilmSteps() {
  const f = S.film;
  if (!f || !S.jobs.has("film")) return "";
  const c = S.config;
  const owed = { voices: P.pendingWork(S.project, c, "tts").length, images: P.pendingWork(S.project, c, "image").length, video: P.pendingWork(S.project, c, "video").length, score: Score.pendingCues(S.project, c).length };
  const at = f.steps.indexOf(f.step);
  return `<div class="card film-steps"><h3>${esc(f.what)}${f.where ? ` <span class="small muted">${esc(f.where)}</span>` : ""}</h3><div class="steps-row">${f.steps.map((name, i) => {
    const state = i < at ? "done" : i === at ? "now" : "todo";
    const n = state !== "done" && owed[name] ? ` <span class="small">(${owed[name]})</span>` : "";
    return `<span class="fstep ${state}">${state === "done" ? ico("check") : `<i></i>`}<span>${esc(name)}${n}</span></span>`;
  }).join("")}</div></div>`;
}

function renderActRow(e) {
  const running = e.state === "running", queued = e.state === "queued";
  const job = running ? S.jobs.get(e.key) : null;
  const target = actTarget(e.key);
  const first = e.outputs[0];
  const still = first ? (first.kind === "image" ? first.file : first.still || "") : "";
  const open = S.activityOpen === e.id;
  const icon = { image: "image", video: "video", voice: "voice", score: "music", reference: "image", task: "spark" }[e.kind] || "spark";
  const pic = still ? thumb(still, "mini", `data-action="actOpen" data-act="${e.id}" title="${open ? "Close the preview" : "Preview"}"`) : "";
  const made = e.outputs.map((o) => o.note).filter(Boolean).join(", ");
  const sub = running ? `<span data-job="${attr(e.key)}">${esc(job && job.progress ? job.progress : "working…")}</span> · <span data-elapsed="${e.startedAt}">${fmtTook(Date.now() - e.startedAt)}</span>`
    : queued ? "waiting for its turn"
    : e.state === "failed" ? `<span class="acterr">${esc(e.error || "failed")}</span>`
    : `${e.state === "stopped" ? "stopped" : made || "done"} · ${fmtTook((e.endedAt || 0) - (e.startedAt || e.endedAt || 0))} · ${fmtWhen(e.endedAt)}`;
  const playable = e.outputs.filter((o) => o.kind !== "image");
  const buttons = [
    running ? btn("stopJob", lab("stop", "Stop"), { key: e.key }, "small danger") : "",
    ...playable.slice(-1).map((o) => btn("preview", lab("play", "Play"), { file: o.file }, "small", o.kind === "video" ? "Play in Premiere's Source Monitor" : "Play")),
    !running && !queued && e.state === "failed" && ACT_KINDS[String(e.key).split(":")[0]] ? btn("actRetry", "Retry", { act: e.id }, "small primary", "Make it again") : "",
    target.tab ? btn("actShow", "Show", { act: e.id, key: e.key }, "small ghost", "Go to where this belongs") : "",
  ].join("");
  // The preview: every picture this job made, large; for video and sound the still (if any) and Play.
  const big = open ? `<div class="act-big">${e.outputs.map((o) => `<div class="act-out">${o.kind === "image" ? thumb(o.file) : o.still ? thumb(o.still) : ""}<div class="small muted path">${esc(o.file)}${o.note ? ` · ${esc(o.note)}` : ""}</div>${o.kind === "image" ? "" : btn("preview", lab("play", "Play"), { file: o.file }, "small")}</div>`).join("")}</div>` : "";
  return `
  <div class="act ${e.state}" data-act="${e.id}">
    <div class="act-row">
      <div class="act-pic">${pic || `<span class="act-ico">${ico(icon)}</span>`}</div>
      <div class="act-main"${first ? ` data-action="actOpen" data-act="${e.id}"` : ""}>
        <div class="path"><b>${esc(e.label)}</b></div>
        <div class="small muted path">${sub}</div>
      </div>
      <div class="act-buttons">${buttons}</div>
    </div>${big}
  </div>`;
}

function renderActivity() {
  const entries = [...live.values()];
  const running = entries.filter((e) => e.state === "running").sort((a, b) => a.startedAt - b.startedAt);
  const waiting = entries.filter((e) => e.state === "queued");
  const all = (Array.isArray(S.project.activity) ? S.project.activity : []).slice().reverse();
  const filter = S.activityFilter || "all";
  const fits = (e) => filter === "all" || (filter === "failed" ? e.state === "failed" : e.kind === filter);
  const done = all.filter(fits);
  const failed = all.filter((e) => e.state === "failed").length;
  const made = all.reduce((n, e) => n + e.outputs.length, 0);
  const kinds = ["all", ...["image", "video", "voice", "score", "reference", "task"].filter((k) => all.some((e) => e.kind === k)), ...(failed ? ["failed"] : [])];
  const busy = S.jobs.size > 0 || S.assistant.running;
  const section = (title, count, rows, empty) => `<div class="card group"><h3>${title}<span class="count">${count}</span></h3>${rows || `<div class="small muted note">${empty}</div>`}</div>`;
  const shownWaiting = waiting.slice(0, 30), shownDone = done.slice(0, 120);
  // Two views of the same work: the Activity page, and the plain log of everything that was said.
  const asLog = S.activityView === "log";
  const views = `<div class="seg viewseg" title="Activity: what is running, waiting and made, with previews. Log: every message in the order it came, as plain text.">${btn("actView", "Activity", { view: "activity" }, asLog ? "" : "on")}${btn("actView", `Log${S.logs.some((l) => l.err) ? ` <span class="acterr">●</span>` : ""}`, { view: "log" }, asLog ? "on" : "")}</div>`;
  const logLines = S.logs.slice().reverse().map((l) => `<div class="${l.err ? "err" : ""}"><span class="t">${l.t}</span>  ${esc(l.msg)}</div>`).join("") || '<span class="muted">Empty</span>';
  if (asLog) {
    return `
    <div class="toolbar">${views}${busy ? btn("abort", lab("stop", "Abort"), {}, "abort", "Stop everything now. What is finished is kept.") : ""}<span class="small"><b>${running.length}</b> running · <b>${waiting.length}</b> waiting</span><span class="grow"></span>${btn("clearLog", "Clear", {}, "ghost")}</div>
    <div class="log">${logLines}</div>`;
  }
  return `
    <div class="toolbar">
      ${views}
      ${busy ? btn("abort", lab("stop", "Abort"), {}, "abort", "Stop everything now. What is finished is kept.") : ""}
      <span class="small"><b>${running.length}</b> running · <b>${waiting.length}</b> waiting · <b>${made}</b> made${failed ? ` · <b class="acterr">${failed}</b> failed` : ""}</span>
      <span class="grow"></span>
      <span class="small muted" id="comfy-queue">${esc(comfyQueueText())}</span>
    </div>
    ${renderFilmSteps()}
    ${section("Running now", running.length, running.map(renderActRow).join(""), "Nothing is running.")}
    ${section("Waiting", waiting.length, shownWaiting.map(renderActRow).join("") + (waiting.length > shownWaiting.length ? `<div class="small muted note">and ${waiting.length - shownWaiting.length} more</div>` : ""), "Nothing is waiting. Work that is started in one go (Make film, a batch of voices, images or video) is listed here until its turn comes.")}
    <div class="card group">
      <h3>Made<span class="count">${all.length}</span></h3>
      ${all.length ? `<div class="toolbar actfilter"><div class="seg">${kinds.map((k) => btn("actFilter", ACT_LABELS[k], { kind: k }, k === filter ? "on" : "")).join("")}</div><span class="grow"></span>${btn("clearActivity", "Clear list", {}, "ghost small", "Empty this list. No file is deleted: the takes stay with their shots.")}</div>` : ""}
      ${shownDone.map(renderActRow).join("") || `<div class="small muted note">${all.length ? "Nothing of this kind yet." : "Everything the plugin makes for this story is listed here, newest first, with what came out of it. Click a picture to see it large; Play sends video and sound to the Source Monitor."}</div>`}
      ${done.length > shownDone.length ? `<div class="small muted note">and ${done.length - shownDone.length} older</div>` : ""}
    </div>
    <div class="card group"><h3>Latest messages</h3>
      <div class="log">${S.logs.slice(-4).reverse().map((l) => `<div class="${l.err ? "err" : ""}"><span class="t">${l.t}</span>  ${esc(l.msg)}</div>`).join("") || '<span class="muted">Empty</span>'}</div>
      <div class="toolbar">${btn("actView", `Open the log (${S.logs.length})`, { view: "log" }, "ghost small")}</div>
    </div>`;
}

/* ComfyUI's own queue, looked at while the Activity page is open. */
let comfyQueue = null; // { running, pending } | null when it does not answer
function comfyQueueText() {
  if (!comfyQueue) return "";
  const { running, pending } = comfyQueue;
  return running || pending ? `ComfyUI: ${running ? "rendering" : "idle"}${pending ? `, ${pending} waiting in its queue` : ""}` : "ComfyUI: idle";
}
async function pollComfyQueue() {
  if (S.tab !== "log" || !["tts", "image", "video", "score"].some((k) => S.config[k]?.provider === "comfyui")) return;
  let next = null;
  try {
    const q = await ctx(makeCancel()).comfy._json("/queue", { method: "GET", retry: false });
    next = { running: (q.queue_running || []).length, pending: (q.queue_pending || []).length };
  } catch { next = null; }
  comfyQueue = next;
  const el = document.getElementById("comfy-queue");
  if (el) el.textContent = comfyQueueText();
}
function watchActivity() {
  const tick = setInterval(() => {
    if (S.tab !== "log") return;
    for (const el of document.querySelectorAll("[data-elapsed]")) el.textContent = fmtTook(Date.now() - Number(el.dataset.elapsed));
  }, 1000);
  const poll = setInterval(() => { pollComfyQueue().catch(() => {}); }, 3000);
  for (const t of [tick, poll]) if (t && typeof t.unref === "function") t.unref();
}

/** The count beside the Activity tab's name, kept current without redrawing the page. */
function renderTabCount() {
  const el = document.getElementById("act-count");
  if (!el) return;
  const n = live.size;
  el.textContent = n ? String(n) : "";
  el.style.display = n ? "" : "none";
}

/* ---------------- thumbnails ---------------- */

const thumbMode = () => S.thumbMode || S.config.ui?.thumbnails || "file";

function thumb(file, cls = "thumb", extra = "") {
  if (!file || !S.folder || thumbMode() === "off") return "";
  if (thumbMode() === "data") {
    if (S.thumbs.has(file)) {
      const v = S.thumbs.get(file); // refresh recency
      S.thumbs.delete(file);
      S.thumbs.set(file, v);
    } else if (!S.thumbsLoading.has(file)) {
      S.thumbsLoading.add(file);
      S.folder.readBytes(file)
        .then((bytes) => {
          S.thumbs.set(file, `data:${extToMime(extOf(file))};base64,${b64encode(bytes)}`);
          while (S.thumbs.size > MAX_THUMBS) S.thumbs.delete(S.thumbs.keys().next().value);
          render();
        })
        .catch(() => {})
        .finally(() => S.thumbsLoading.delete(file));
    }
  }
  return `<img class="${cls}" data-thumb="${attr(file)}" alt="" ${extra}/>`;
}

/*
 * Small previews. A picture of 4 megapixels shown as it is costs the panel about 16 MB once decoded, for every
 * one on the page: a story of fifty shots, in two panels, ran a panel out of memory. So the panel shows a copy
 * at most PREVIEW_PX wide, made once (.thumbs/ in the story folder) and shown from then on. Where the panel
 * cannot draw (no canvas), the picture is shown as it is.
 */
const PREVIEW_PX = 640;
const previews = new Map(); // picture → its small copy (story-folder path), "" while it is made, null when it cannot be
let previewQueue = Promise.resolve();
const canShrink = () => typeof createImageBitmap === "function" && typeof document !== "undefined" && typeof Blob !== "undefined" && typeof CSS !== "undefined" && typeof CSS.escape === "function";
function previewOf(file) {
  if (!canShrink() || !/\.(png|jpe?g|webp)$/i.test(file)) return null;
  if (previews.has(file)) return previews.get(file);
  previews.set(file, "");
  const folder = S.folder;
  const rel = `.thumbs/${String(file).replace(/[^\w.-]+/g, "_").replace(/\.(png|jpe?g|webp)$/i, "")}_${PREVIEW_PX}.jpg`;
  previewQueue = previewQueue.then(async () => {
    if (S.folder !== folder) { previews.delete(file); return; }
    try {
      if (!(await folder.exists(rel))) {
        const small = await shrinkImage(await folder.readBytes(file), extToMime(extOf(file)), PREVIEW_PX);
        await folder.writeBytes(rel, small.bytes);
      }
      previews.set(file, rel);
      for (const img of document.querySelectorAll(`img[data-thumb="${CSS.escape(file)}"]`)) img.src = host.fileUrl(folder.abs(rel));
    } catch { previews.set(file, null); for (const img of document.querySelectorAll(`img[data-thumb="${CSS.escape(file)}"]`)) img.src = host.fileUrl(folder.abs(file)); }
  });
  return "";
}

/** Point every preview at its file. Images load straight from disk (a small copy of each); embedded copies are the fallback. */
function bindMedia(root) {
  const fileMode = thumbMode() === "file";
  for (const img of root.querySelectorAll("img[data-thumb]")) {
    let src;
    if (fileMode) {
      const small = previewOf(img.dataset.thumb);
      if (small === "") continue; // being made: it is shown when it is ready
      src = host.fileUrl(S.folder.abs(small || img.dataset.thumb));
    } else src = S.thumbs.get(img.dataset.thumb);
    if (!src) continue;
    if (fileMode) img.addEventListener("error", onThumbError);
    img.src = src;
  }
  for (const v of root.querySelectorAll("video[data-video]")) v.src = host.fileUrl(S.folder.abs(v.dataset.video));
}
function onThumbError() {
  if (thumbMode() !== "file") return;
  S.thumbMode = "data";
  log("Image previews: this Premiere build doesn't show file: images, switching to embedded previews.");
  render();
}

/* ---------------- generation runners ---------------- */

function runLine(shot, line) {
  return job(`line:${line.id}`, jobLabel.line(line), async (c) => {
    const t = await P.generateLineAudio({ project: S.project, shot, line, config: S.config, io: S.folder, ctx: c });
    c.made(t.file, "audio", `take v${t.version}${t.duration ? ` · ${t.duration.toFixed(1)}s` : ""}${t.how ? ` · ${t.how}` : ""}`);
    return t;
  });
}
/**
 * `keepPick`: these takes are extra choices. If the shot already has an up-to-date take selected,
 * that one stays selected and the new ones are added beside it; otherwise the newest becomes the pick.
 */
function runImage(shot, takes = 1, keepPick = false, opts = {}) {
  return job(`img:${shot.id}`, jobLabel.img(shot), async (c) => {
    const pick = keepPick && shot.image && P.imageStatus(S.project, shot, S.config) === "ok" ? shot.image.file : "";
    for (let i = 0; i < takes; i++) {
      c.cancel.check();
      if (takes > 1) c.onProgress(`take ${i + 1} of ${takes}…`);
      const t = await P.generateShotImage({ project: S.project, shot, config: S.config, io: S.folder, ctx: c, ...(opts.custom ? { custom: opts.custom } : {}) });
      c.made(t.file, "image", t.titleCard ? `title card v${t.version}` : `take v${t.version}${IMAGE_MODELS[t.model] ? ` · ${IMAGE_MODELS[t.model].short}` : ""}`);
      if (pick) P.selectTake(shot, "image", pick);
      render();
    }
  });
}
function runVideo(shot, takes = 1, resume = null, keepPick = false, opts = {}) {
  return job(`vid:${shot.id}`, `${resume ? "Resumed video" : "Video"}: ${shot.title}`, async (c) => {
    if (D.isTitleCard(S.project, shot)) throw new Error("A title card is not animated: it is shown as it is for the length of its shot.");
    const pick = keepPick && shot.video && P.videoStatus(S.project, shot, S.config).status === "ok" ? shot.video.file : "";
    for (let i = 0; i < takes; i++) {
      c.cancel.check();
      if (takes > 1) c.onProgress(`take ${i + 1} of ${takes}…`);
      const t = await P.animateShot({ project: S.project, shot, config: S.config, io: S.folder, ctx: c, resume: i === 0 ? resume : null, ...(opts.custom ? { custom: opts.custom } : {}) });
      c.made(t.file, "video", `take v${t.version}${t.duration ? ` · ${Number(t.duration).toFixed(1)}s` : ""}${t.mode === "lipsync" ? " · voice-driven" : ""}`, t.fromImage ? { still: t.fromImage } : {});
      if (pick) P.selectTake(shot, "video", pick);
      render();
    }
  });
}
/** Rebuild a shot's video at the larger size (lib/upscale.js). The timeline uses the result while upscaling is on. */
function runUpscale(shot) {
  return job(`up:${shot.id}`, jobLabel.up(shot), async (c) => {
    const take = shot.video;
    const up = await upscaleShot({ shot, config: S.config, io: S.folder, ctx: c });
    const model = UPSCALE_MODELS[up.model];
    c.made(up.file, "video", `upscaled ×${up.scale}${model ? ` · ${model.short}` : ""}${take && take.version ? ` · take v${take.version}` : ""}`, take && take.fromImage ? { still: take.fromImage } : {});
    scheduleSave();
    render();
  });
}
/** Characters nobody plays or speaks, or locations no shot is set in. The narrator always stays. */
/** The names (lower case) of the characters ("cast") or places ("locations") these shots use. */
function usedNames(list, shots) {
  const used = new Set();
  for (const s of shots) {
    if (list === "cast") for (const n of [...(s.characters || []), ...(s.lines || []).map((l) => l.speaker)]) used.add(String(n).trim().toLowerCase());
    else used.add(String(s.location || "").trim().toLowerCase());
  }
  return used;
}

function unusedEntities(list) {
  const used = usedNames(list, S.project.shots);
  return (S.project[list] || []).filter((e) => e.name !== P.NARRATOR && !used.has(String(e.name).trim().toLowerCase()));
}

function runSheet(list, e, approve = false, view = "front") {
  const other = view !== "front";
  return job(`sheet:${e.id}${other ? `:${view}` : ""}`, jobLabel.sheet(e, view), async (c) => {
    const file = await D.generateSheet({ project: S.project, entity: e, kind: KINDS[list], config: S.config, io: S.folder, ctx: c, approve, view });
    c.made(file, "image", list === "cast" ? "portrait" : other ? `the place, ${D.VIEW_LABEL[view].toLowerCase()}` : "view of the place");
    return file;
  });
}

/**
 * Where everyone is in each scene of these shots that has people and no blocking yet: the text model
 * decides it once per scene (and which wall each shot's camera faces). A text model that cannot be
 * reached is a note: the shots are staged without it. Returns how many scenes were blocked.
 */
const blockFailed = new Map(); // scene id → when the text model last failed to block it: not asked again for ten minutes
async function ensureBlocked(shots) {
  if (S.config.image.blocking === false || !shots.length) return 0;
  const set = new Set(shots);
  const scenes = P.scenesOf(S.project).filter((sc) => sc.shots.some((s) => set.has(s)));
  let spread = 0;
  for (const sc of scenes) spread += Blocking.spreadBlocking(sc);
  if (spread) scheduleSave();
  const todo = scenes.filter((sc) => Blocking.needsBlocking(S.project, sc) && !(Date.now() - (blockFailed.get(sc.id) || 0) < 600000));
  if (!todo.length || S.config.llm.provider === "none") return 0;
  if (S.jobs.has("blocking")) return 0;
  let done = 0;
  await job("blocking", `Blocking ${n1(todo.length, "scene")} with ${S.config.llm.provider}`, async (c) => {
    for (const [i, sc] of todo.entries()) {
      c.cancel.check();
      c.onProgress(`${i + 1} of ${todo.length}`);
      try {
        await Blocking.blockScene({ project: S.project, config: S.config, scene: sc, ctx: c });
        done++;
        scheduleSave(); render();
      } catch (e) {
        if (isCancel(e) || c.cancel.aborted) throw e;
        blockFailed.set(sc.id, Date.now());
        log(`Scene ${sc.n}: no blocking (${e.message || e}). Its shots are staged without it; Block on the scene tries again.`);
      }
    }
    if (done) log(`${n1(done, "scene")} blocked: where everyone is, and which wall each shot faces. Read or change it on the scene (Shots, By scene).`);
  });
  return done;
}

/* ---------------- the phone remote ---------------- */

/** What the phone page shows: jobs, the chat, what was made, the videos (the clips as made, not the upscaled copies). */
function remoteState() {
  const A = S.assistant;
  const pub = S.project.publish || {};
  const takes = (owner, kind) => P.takesOf(owner || {}, kind).slice().reverse();
  const films = takes(pub, "render").map((t) => ({ file: t.file, title: `${S.project.title || "The film"} v${t.version}`, seconds: t.seconds || 0, note: [t.preset, t.bytes ? Render.megabytes(t.bytes) : ""].filter(Boolean).join(" · ") }));
  const shorts = (Array.isArray(pub.shorts) ? pub.shorts : []).flatMap((s) => takes(s, "render").map((t) => ({ file: t.file, title: `${Shorts.shortName(s)} v${t.version}`, seconds: t.seconds || 0, note: s.title || "" })));
  // The cuts' renders go with the films: a trailer, a clean version… each under its name.
  films.push(...Cuts.cutsOf(S.project).flatMap((c) => takes(c, "render").map((t) => ({ file: t.file, title: `${c.name} v${t.version}`, seconds: t.seconds || 0, note: [c.rating === "clean" ? "clean" : "", t.preset].filter(Boolean).join(" · ") }))));
  const clips = S.project.shots.map((s, i) => (s.video && s.video.file ? { file: s.video.file, title: `${i + 1}. ${s.title}`, seconds: s.video.duration || 0, note: s.location || "" } : null)).filter(Boolean);
  const visual = (o) => o && o.file && (o.kind === "image" || o.kind === "video");
  return {
    title: S.project.title || "", version: VERSION, folder: !!S.folder, film: S.jobs.has("film"),
    jobs: [...S.jobs.entries()].map(([key, j]) => ({ key, label: j.label, progress: j.progress || "" })),
    queued: [...live.values()].filter((e) => e.state === "queued").length,
    assistant: {
      running: !!A.running, pending: A.pending ? { message: A.pending.message } : null,
      transcript: A.transcript.slice(-60).map((x) => ({ kind: x.kind, text: x.text || "", name: x.name || "", ...(x.pictures ? { pictures: x.pictures } : {}) })),
    },
    recent: (S.project.activity || []).slice(-20).reverse().map((e) => ({ id: e.id, label: e.label, state: e.state, at: e.endedAt || 0, error: e.error || "", outputs: (e.outputs || []).filter(visual).slice(0, 8).map((o) => ({ file: o.file, kind: o.kind })) })),
    videos: { films, shorts, clips },
    cuts: Cuts.cutsOf(S.project).map((c) => ({ id: c.id, name: c.name || "Untitled cut", shots: (c.shots || []).length })),
    // Every story panel open on this PC with a phone remote: the phone switches between them.
    panel: S.panel,
    ...(S.phoneSwitch ? { switchTo: S.phoneSwitch } : {}),
    known: io.knownStories ? io.knownStories().map((x) => ({ folder: x.folder, title: x.title })) : [],
    stories: (io.openPanels ? io.openPanels() : []).filter((x) => x.port).map((x) => ({ panel: x.panel, port: x.port, folder: x.folder, title: x.panel === S.panel ? (S.project.title || "") : x.title || `Story ${x.panel}` })),
    log: S.logs.slice(-12).map((l) => ({ msg: l.msg, err: !!l.err })),
    // The plugin on the PC: its version, a newer one, and the update going on.
    update: {
      version: VERSION, latest: S.update.latest ? S.update.latest.version : "", newer: !!(S.update.latest && Update.compareVersions(S.update.latest.version, VERSION) > 0 && !S.update.installed),
      checking: !!S.update.checking, installing: S.jobs.has("update"), installed: S.update.installed || "", restart: !!S.update.restart,
      status: S.update.status || "", error: S.errors.get("update") || "", canInstall: !!host.updater, canRestart: !!(premiere.saveProject && host.relaunchPremiere),
    },
  };
}

/** The buttons a phone may press. Long work is started and left running; the phone follows it in the state. */
/**
 * Another story in a story panel of its own (from the phone, or an idea): one this computer has had (folder,
 * from the list it knows) or a new one (storyName; idea: a suggested film whose script the new panel writes
 * as it starts). The new story's folder goes beside this one's. Returns { message, panel } or why not.
 */
function startStoryPanel({ folder = "", storyName = "", idea = null, song = null, about = "" } = {}) {
  if (!host.openPanel || !io.requestStory || !io.makeStory) return "Story panels need the extension for Premiere 25.5 and older";
  const open = io.openPanels ? io.openPanels() : [];
  let target = "";
  if (folder) {
    const known = io.knownStories().find((x) => x.folder === String(folder));
    if (!known) return "That story is not one this PC knows";
    target = known.folder;
    const where = open.find((p) => p.folder && p.folder.toLowerCase() === target.toLowerCase());
    if (where) return { message: `“${known.title}” is open already${where.panel > 1 ? ` in AI Storyboard ${where.panel}` : " in the first panel"}: switching to it.`, panel: where.panel };
  } else {
    const name = String(storyName || (idea && idea.title) || (song && String(song.name || "").replace(/\.[^.]*$/, "")) || "").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
    if (!name) return "Give the new story a name";
    const story = { ...P.newProject(name), title: name };
    // A new story by name is set up in the chat: its panel opens with the assistant on it.
    if (!idea && !song) story.pendingChat = { text: String(about || "").trim() ? `I'm starting a new story, “${name}”: ${String(about).trim().slice(0, 2000)}` : `I'm starting a new story, “${name}”. Help me set it up.` };
    // A suggested film: the new panel writes its script as it opens (the length chosen with the ideas goes along).
    if (idea) Object.assign(story, { pendingIdea: idea, ideas: { list: [idea], seconds: Number((S.project.ideas || {}).seconds) || Number((S.config.ideas || {}).seconds) || 60 } });
    // A music video: the song goes into the new story; the new panel isolates its vocals, cuts it into shots and writes the pictures.
    let copy = null;
    if (song) {
      const src = String(song.file || "");
      if (!/^uploads\/[\w.-]+$/.test(src) || !S.folder) return "That song is not one sent to this story";
      copy = { from: S.folder.abs(src), rel: src };
      story.pendingSong = { file: src, name: String(song.name || src.split("/").pop()).slice(0, 80) };
    }
    // A folder beside this story's (a second one of the same name for an idea or a song).
    const made = io.makeStory({ near: S.folder ? S.folder.rootPath : "", name, story, copy, rename: !!(idea || song) });
    if (made.error) return made.error;
    target = made.folder;
  }
  const free = [2, 3, 4].find((n) => n !== S.panel && !open.some((p) => p.panel === n));
  if (!free) return "All four story panels are open: close one on the PC first";
  io.requestStory(free, target);
  host.openPanel(free);
  S.phoneSwitch = { panel: free, id: uid("sw") }; // the phone follows to it
  const there = idea ? ", where its script is written" : song ? ", where its vocals are isolated, the song is cut into shots and the pictures are written" : "";
  log(`AI Storyboard ${free} is opening ${target}${there}.`);
  return { message: `Opening it in AI Storyboard ${free} on the PC${there}: the phone switches to it when it is ready.`, panel: free };
}

const REMOTE_ACTIONS = {
  makeFilm: () => { if (!S.folder) return "Choose the story folder on the PC first"; runFilm(); return ""; },
  abort: () => { actions.abort(); return ""; },
  stopAssistant: () => { actions.stopAssistant(); return ""; },
  /**
   * Another story, in a story panel of its own, from the phone: one this computer has had (body.folder, from
   * the list the phone was given) or a new one (body.storyName, a folder beside this story's). Returns the panel.
   */
  newStoryPanel: (body = {}) => startStoryPanel({ folder: body.folder, storyName: body.storyName, about: body.about, song: body.song ? { file: String(body.song), name: String(body.songName || "") } : null }),
  renderFilm: (body = {}) => {
    if (!S.folder) return "Choose the story folder on the PC first";
    // A cut: its sequence is built (its shots, its own score) and rendered. The film: the open sequence is rendered.
    const cut = body.cut ? cutById(String(body.cut)) : null;
    if (body.cut && !cut) return "That cut is not there any more";
    if (cut) {
      if (S.jobs.has(`cut:${cut.id}`)) return `“${cut.name}” is being made already`;
      runCutBuild(cut, true);
      return `Building “${cut.name}” with its own score, then Premiere renders it: it shows under Videos when it is done.`;
    }
    runRender();
    return "Premiere is rendering the open sequence: it shows under Videos when it is done.";
  },
  checkBeats: () => { if (!String(S.project.script || "").trim()) return "There is no script"; actions.checkBeats(); return ""; },
  // Updates of the plugin on the PC.
  checkUpdate: () => { runUpdateCheck(false); return ""; },
  installUpdate: () => {
    if (!S.update.latest || Update.compareVersions(S.update.latest.version, VERSION) <= 0) return "There is no newer version: check for updates first";
    const busy = [...S.jobs.keys()].filter((k) => k !== "update");
    if (busy.length) return "Something is still running on the PC: wait for it, or press Abort all, then update";
    runUpdateInstall();
    return `Installing ${S.update.latest.version}. The panel on the PC reloads, and this page comes back by itself in a few seconds.`;
  },
  restartPremiere: () => {
    if (!premiere.saveProject || !host.relaunchPremiere) return "This build cannot restart Premiere: restart it on the PC";
    if (S.jobs.size) return "Something is still running on the PC: wait for it, or press Abort all, then restart";
    if (S.restarting) return "Premiere is already restarting: this page comes back when the panel is open again";
    actions.restartPremiere({ dataset: { confirm: "1" }, textContent: "" });
    return "Premiere saves the project and starts again. This page comes back when the panel is open again (a minute or so).";
  },
};

/* The panel's own tabs on the phone: drawn as on the PC, with its buttons and fields acting here. */
const REMOTE_VIEWS = { script: () => renderScript(), shots: () => renderShots(), cast: () => renderEntities("cast"), locations: () => renderEntities("locations"), score: () => renderScore(), cuts: () => renderCuts(), publish: () => renderPublish() };
// What a phone may not press: what opens a file dialog on the PC, and what changes keys or the remote itself.
const REMOTE_BLOCKED = new Set(["chooseFolder", "addRef", "addShotRef", "loadWorkflow", "addIntro", "pickVideo", "saveSecret", "clearSecret", "remoteCode", "forgetPhone", "ytConnect", "ytDisconnect", "installUpdate", "undoUpdate", "restartPremiere"]);

function remoteView(tab) {
  if (!S.folder) return { html: `<div class="empty"><b>No story yet</b><div>Choose the story folder in the panel on the PC.</div></div>` };
  const draw = REMOTE_VIEWS[tab] || REMOTE_VIEWS.shots;
  try {
    return { html: `${renderToolbar()}${renderFailures()}${draw()}` };
  } catch (e) {
    return { html: `<div class="issue warn">${ico("warn")}<span>This tab could not be drawn: ${esc(e.message || String(e))}</span></div>` };
  }
}

/** A button pressed on the phone. Returns what the phone does next: play a file, show a menu, show the button asking once more, or say why not. */
async function remoteDo(name, data) {
  const d = Object.fromEntries(Object.entries(data || {}).filter(([k]) => /^[\w-]{1,40}$/.test(k)).map(([k, v]) => [k, String(v)]));
  // Voices and videos play on the phone, not in Premiere's Source Monitor.
  if (name === "preview" && d.file) return { play: d.file };
  if (name === "previewFilm") { const t = (S.project.publish || {}).render; return t ? { play: t.file, title: `${S.project.title || "The film"} v${t.version}` } : { message: "Not rendered yet" }; }
  if (name === "previewShort") {
    const sh = Shorts.ensureShort(S.project);
    if (!sh.render) return { message: "The Short is not rendered yet" };
    sh.previewed = sh.render.file; scheduleSave();
    return { play: sh.render.file, title: Shorts.shortName(sh) };
  }
  if (name === "menu") return { menu: menuItems(d.menu).filter((it) => it === "-" || !REMOTE_BLOCKED.has(it.action)).map((it) => (it === "-" ? "-" : { label: it.label, action: it.action, data: it.data || {} })) };
  const fn = actions[name];
  if (!fn || REMOTE_BLOCKED.has(name)) return { ok: false, message: "Do that in the panel on the PC" };
  // The button the action sees: its data-* values, and what it says (a button may change its words to ask once more).
  const el = {
    dataset: { ...d }, textContent: "", title: "", disabled: false, value: d.value || "",
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    closest: () => null, querySelector: () => null, setAttribute() {}, getAttribute: () => null, focus() {},
    getBoundingClientRect: () => ({ left: 20, top: 20, right: 40, bottom: 40, width: 20, height: 20 }),
  };
  const run = Promise.resolve().then(() => fn(el, null));
  run.catch((e) => log(e.message || String(e), true));
  // A quick action is over at once; a job goes on (the phone follows it on the next look).
  await Promise.race([run.catch(() => {}), sleep(400)]);
  render();
  const changed = Object.keys(el.dataset).some((k) => el.dataset[k] !== d[k]) || el.textContent;
  return changed ? { ok: true, dataset: el.dataset, text: el.textContent } : { ok: true };
}

/** A field changed on the phone: as if it were changed in the panel. Settings of keys and of the remote stay on the PC. */
function remoteBind(body) {
  const bind = String(body.bind || "");
  if (!bind || /^cfg\.remote\./.test(bind) || /secret|token|apikey|password/i.test(bind)) return { ok: false, message: "Change that in the panel on the PC" };
  onBind({ dataset: { bind }, value: body.value == null ? "" : String(body.value), checked: !!body.checked, type: String(body.type || "text") }, true);
  render();
  return { ok: true };
}

/** Start the phone remote when it is on (and stop it when it is off); `restart` after the port changed. */
async function applyRemote({ restart = false } = {}) {
  const want = !!(S.config.remote && S.config.remote.enabled);
  const R = S.remote;
  if (!host.createPhoneRemote) { R.error = want ? "The phone remote needs the extension for Premiere 25.5 and older." : ""; render(); return; }
  if (R.server && (!want || restart)) { await R.server.stop(); R.server = null; R.port = 0; if (!want) log("Phone remote is off."); }
  if (!want || R.server || R.starting) { render(); return; }
  R.starting = true; R.error = "";
  try {
    const name = S.config.remote.phonesName || "REMOTE_PHONES";
    let phones = [];
    try { phones = JSON.parse((await io.getSecret(name)) || "[]"); } catch { phones = []; }
    const server = host.createPhoneRemote({
      phones,
      onPhones: (list) => { io.setSecret(name, JSON.stringify(list), log); render(); },
      // Phones are paired once for every story panel: a phone paired in another panel is found in the shared list.
      reloadPhones: async () => { try { return JSON.parse((await io.getSecret(name)) || "[]"); } catch { return []; } },
      getState: remoteState,
      onView: remoteView, onDo: remoteDo, onBind: remoteBind,
      root: () => (S.folder ? S.folder.rootPath : ""),
      extraFiles: () => P.takesOf(S.project.publish || {}, "render").filter((t) => t.external).map((t) => t.file),
      onAsk: (text, phone, body = {}) => {
        if (S.assistant.running) return { ok: false, error: "The assistant is still working on the last message" };
        // Pictures the phone sent before (chat/…), by their files.
        const pictures = (Array.isArray(body.pictures) ? body.pictures : []).map(String).filter((f) => /^chat\/[\w.-]+\.(jpg|jpeg|png|webp)$/i.test(f));
        runAssistant(text, { pictures });
        return { ok: true };
      },
      onUpload: async (body) => {
        if (!S.folder) return { ok: false, error: "Choose the story folder on the PC first" };
        if (body.purpose === "own") {
          // A picture or a sound of the user's own, kept as it is (a sound as a WAV where it can be).
          const kind = /^audio\//.test(String(body.mime)) ? "audio" : /^image\//.test(String(body.mime)) ? "image" : "";
          if (!kind) return { ok: false, error: "Send a picture or a sound" };
          const bytes = body.bytes || b64decode(String(body.data || "").replace(/^data:[^,]+,/, ""));
          const own = await saveOwn(bytes, String(body.name || `phone.${kind === "image" ? "jpg" : "wav"}`), kind, body.duration);
          return { ok: true, file: own.file, duration: own.duration };
        }
        const mime = /^image\/(png|jpeg|webp)$/.test(String(body.mime)) ? String(body.mime) : "image/jpeg";
        const bytes = b64decode(String(body.data || "").replace(/^data:[^,]+,/, ""));
        return { ok: true, file: await saveChatPicture(bytes, mime) };
      },
      onApprove: (ok) => { if (S.assistant.pending) actions.approve({ dataset: { ok: ok ? "1" : "0" } }); return { ok: true }; },
      onAction: (name2, body) => {
        const fn = REMOTE_ACTIONS[name2];
        if (!fn) return { ok: false, message: "The remote cannot do that" };
        const r = fn(body || {});
        render();
        return { ok: true, message: r && typeof r === "object" ? r.message : r, ...(r && typeof r === "object" && r.panel ? { panel: r.panel } : {}) };
      },
      log,
    });
    // Each story panel has its own server: the first on the port set, AI Storyboard 2 on the next, and so on.
    const port = Number(S.config.remote.port);
    R.port = await server.start(Number.isFinite(port) && port > 0 ? port + (S.panel - 1) : Number.isFinite(port) && port === 0 ? 0 : 8765 + (S.panel - 1));
    storyPanelTick();
    R.server = server;
    server.newCode();
    const urls = server.urls();
    log(`Phone remote is on: ${urls.length ? urls.map((u) => `${u.url}${u.kind === "Tailscale" ? " (Tailscale)" : ""}`).join(", ") : `port ${R.port}`}. Pair a phone with the code under Settings, Phone remote.`);
  } catch (e) {
    R.error = e.message || String(e);
    log(`Phone remote did not start: ${R.error}`, true);
  } finally {
    R.starting = false;
    render();
  }
}

/** Settings, Graphics cards: which card does which work, and the second ComfyUI. */
function renderGpuSettings() {
  const g = S.config.gpus || {}, sec = S.config.comfyui.second || {};
  const note = (html) => `<div class="small muted note">${html}</div>`;
  const cards = g.cards || [];
  const gb = (c) => `${esc(c.name)} (${Math.round(c.mb / 1024)} GB)`;
  if (cards.length < 2) {
    return note(cards.length ? `One graphics card: ${gb(cards[0])}. Everything runs on it, taking turns.`
      : host.listGpus ? "No NVIDIA graphics card was found (nvidia-smi did not answer)." : "Reading the graphics cards needs the extension for Premiere 25.5 and older.");
  }
  if (!g.main) {
    return `${note(`${cards.map(gb).join(" and ")}. Everything runs on one of them just now.`)}
      <div class="toolbar">${btn("gpusAuto", "Use both cards", {}, "primary", "Share the work out between the two cards (the larger renders video)")}</div>`;
  }
  const opts = (v) => cards.map((c) => `<option value="${attr(c.uuid)}" ${c.uuid === v ? "selected" : ""}>${gb(c)}</option>`).join("");
  const pick = (k, label, title) => `<label class="field"><span>${esc(label)}</span><select data-bind="cfg.gpus.${k}" title="${attr(title)}">${opts(g[k] || g.main)}</select></label>`;
  const two = g.images && g.images !== g.main;
  const state = comfy2.up ? `answering at ${esc(comfy2Url())}` : comfy2.run ? "starting…" : `not running${sec.autoStart === false ? "" : ": it starts when the first picture is drawn"}`;
  return `
    ${note("Both cards work at once. A program a job needs is given back its memory only when it shares that job's card. Make film goes scene by scene then: while one scene's videos render, the next one's voices, reference pictures and images are made on the other card.")}
    <div class="fields">
      ${pick("main", "Video, upscaling, music (the ComfyUI you start)", "The card your ComfyUI runs on. It renders the videos, upscales and makes the score.")}
      ${pick("images", "Pictures and character sheets", "On the other card, a second ComfyUI draws them (started by itself, like yours, with its own output folders).")}
      ${pick("voices", "Voices (Qwen3-TTS)", "The voice server is started on this card (it restarts there when you change it).")}
      ${pick("separator", "Vocal separation", "Splitting songs into vocals and instrumental.")}
      ${pick("llm", "Text model (Ollama)", "Only when the panel starts Ollama itself: an Ollama already running stays where it is.")}
    </div>
    ${two ? `
    <div class="small"><b>Second ComfyUI</b> (pictures): ${state}${comfy2.log ? ` · log: <span class="sel">${esc(comfy2.log)}</span>` : ""}</div>
    <div class="fields">
      ${field("Address", "cfg.comfyui.second.baseUrl", sec.baseUrl)}
      ${field("ComfyUI folder (only if it is not found)", "cfg.comfyui.second.folder", sec.folder || "", "text", 'placeholder="the folder with main.py"')}
      ${field("Python (empty: the one your ComfyUI uses)", "cfg.comfyui.second.python", sec.python || "")}
      <label class="check"><input type="checkbox" data-bind="cfg.comfyui.second.autoStart" ${sec.autoStart !== false ? "checked" : ""}/> <span>Start it by itself when pictures are drawn</span></label>
    </div>
    <div class="toolbar">${comfy2.up ? "" : btn("startComfy2", "Start it now", {}, "", "Start the second ComfyUI now: it takes a minute or two")}</div>` : ""}
    <div class="toolbar">${btn("gpusOff", "Use one card", {}, "", "Everything on the first card again, taking turns")}</div>`;
}

/** Make film may run a scene's videos while the next is drawn: pictures on their own card, in a second ComfyUI. */
function filmPipelined() {
  const g = S.config.gpus || {};
  return !!(g.main && g.images && g.images !== g.main && S.config.image.provider === "comfyui");
}

function renderRemoteSettings() {
  const R = S.remote, c = S.config.remote || {};
  const note = (html) => `<div class="small muted note">${html}</div>`;
  if (!host.createPhoneRemote) return note("The phone remote is part of the extension for Premiere 25.5 and older (it serves a page from the panel). This build cannot do that.");
  const code = R.server ? R.server.code() : null;
  const urls = R.server ? R.server.urls() : [];
  const phones = R.server ? R.server.phones() : [];
  return `
    <label class="check"><input type="checkbox" data-bind="cfg.remote.enabled" ${c.enabled ? "checked" : ""}/> <span>On: a phone can talk to the assistant, follow the jobs and watch the videos</span></label>
    ${field("Port", "cfg.remote.port", c.port, "number", 'min="0" max="65535"')}
    ${R.error ? `<div class="issue warn">${ico("warn")}<span>${esc(R.error)}</span></div>` : ""}
    ${R.server ? `
    <div class="remote-urls">${urls.length ? urls.map((u) => `<div><span class="small muted">${u.kind === "Tailscale" ? "Away from home (Tailscale)" : "On this Wi-Fi"}</span> <b class="sel">${esc(u.url)}</b></div>`).join("") : `<div class="small">Port ${R.port}: this computer has no network address just now.</div>`}</div>
    <div class="remote-code">
      ${code ? `<span class="small muted">Pairing code</span><b class="code">${code.value.slice(0, 3)} ${code.value.slice(3)}</b><span class="small muted">for ${Math.max(1, Math.round((code.until - Date.now()) / 60000))} min, for one phone</span>` : `<span class="small muted">No pairing code just now.</span>`}
      ${btn("remoteCode", code ? "New code" : "Make a code", {}, code ? "small" : "small primary")}
    </div>
    ${phones.length ? `<h3>Paired phones</h3>${phones.map((p) => `<div class="row"><span class="grow">${esc(p.name)} <span class="small muted">· ${fmtWhen(p.at)}</span></span>${btn("forgetPhone", "Forget", { hash: p.hash }, "small ghost", "This phone has to pair again")}</div>`).join("")}${phones.length > 1 ? btn("forgetPhone", "Forget all phones", { hash: "" }, "small ghost") : ""}` : ""}` : ""}
    ${note("On the phone, open the address above in the browser and type the code. Add it to the home screen to use it like an app. Windows asks once whether the panel may be reached on the network: allow it for private networks. Away from home, install Tailscale on this PC and the phone (free): the Tailscale address then works over mobile data. Do not open the port on your router.")}`;
}

/* ---------------- issues: logged, checked for, corrected ---------------- */

/** Log what is wrong with a shot (from its Issues box); `fixNow`: correct its current picture at once. */
async function logIssue(el, fixNow) {
  const shot = shotById(el.dataset.shot);
  if (!shot) return;
  const text = String(S.issueDraft[shot.id] || "").trim();
  if (!text) return log("Write what is wrong first.", true);
  const scope = S.issueScope[shot.id] || "shot";
  const issue = QA.newIssue(text, scope, shot.id);
  if (scope === "always") {
    S.config.qa.always = [...(Array.isArray(S.config.qa.always) ? S.config.qa.always : []), { id: issue.id, text: issue.text, at: issue.at }];
    scheduleConfigSave();
  } else {
    S.project.issues = [...(Array.isArray(S.project.issues) ? S.project.issues : []), issue];
  }
  S.issueDraft[shot.id] = "";
  scheduleSave(); render();
  log(`Issue logged for ${QA.SCOPES[scope]}: “${issue.text}”. ${S.config.qa.enabled === false ? "Checks are off (Settings, qa)." : "Every new picture it concerns is checked for it."}`);
  if (fixNow && shot.image && needFolder()) {
    if (shot.image.qa) delete shot.image.qa;
    await runChecks([shot], { trust: issue.id });
  }
}

/**
 * Check pictures for the issues that concern them, and correct the ones that show one: drawn again with
 * the edit description the checking model wrote, then checked again, up to qa.maxFixes times. All the
 * looking is done before the drawing in each round (a local model that sees and ComfyUI share the GPU).
 * `trust`: an issue just logged for this picture: it is taken as there (the director saw it) and corrected.
 * Returns { checked, fixed, still } or null.
 */
async function runChecks(shots, { quiet = false, trust = "" } = {}) {
  const q = S.config.qa || {};
  if (q.enabled === false && !trust) return null;
  const todo = shots.filter((s) => s.image && !D.isTitleCard(S.project, s) && QA.issuesFor(S.project, S.config, s).length);
  if (!todo.length) return null;
  if (!q.provider && S.config.llm.provider === "none") { if (!quiet) log("Checking pictures needs a model that can see: set a text model (Settings), or qa.provider.", true); return null; }
  const max = Number.isFinite(Number(q.maxFixes)) ? Math.max(0, Number(q.maxFixes)) : 2;
  const out = { checked: 0, fixed: 0, still: 0 };
  const ok = await job("check", `Checking ${n1(todo.length, "picture")} for logged issues`, async (c) => {
    let round = todo;
    for (let r = 0; round.length; r++) {
      const bad = [];
      for (const [i, shot] of round.entries()) {
        c.cancel.check();
        c.onProgress(`${r ? "checking the correction" : "looking"}: ${i + 1} of ${round.length}`);
        try {
          let res = await QA.inspect({ project: S.project, config: S.config, shot, io: S.folder, ctx: c });
          if (r === 0 && trust && !res.found.some((f) => f.issue.id === trust)) {
            // The director has just said it is there: it is corrected even when the model did not see it.
            const issue = QA.allIssues(S.project, S.config).find((x) => x.id === trust);
            if (issue) res = { ...res, found: [...res.found, { issue, where: "", fix: `Correct this: ${issue.text}` }] };
          }
          if (r === 0) out.checked++;
          if (res.found.length) bad.push({ shot, found: res.found });
          else if (r > 0) log(`Shot ${shotNumber(shot)}: the correction is clear of the logged issues.`);
        } catch (e) {
          if (isCancel(e) || c.cancel.aborted) throw e;
          const why = e.message || String(e);
          log(`Shot ${shotNumber(shot)}: not checked (${why})${/image|vision|multimodal|support/i.test(why) ? ". The model has to see pictures: choose one under Settings, qa (provider, model), such as a Gemini model or a vision model in Ollama." : ""}`, true);
        }
        scheduleSave(); render();
      }
      if (!bad.length) break;
      if (r >= max) {
        out.still = bad.length;
        for (const b of bad) log(`⚠ Shot ${shotNumber(b.shot)} still shows ${b.found.map((f) => `“${f.issue.text}”`).join(", ")} after ${n1(max, "correction")}. Pick another take, or press Check on the shot to try again.`, true);
        break;
      }
      const mode = QA.fixMode(S.config);
      const fixedNow = [];
      for (const [i, { shot, found }] of bad.entries()) {
        c.cancel.check();
        c.onProgress(`correcting ${i + 1} of ${bad.length}`);
        const text = QA.fixText(found);
        log(`Shot ${shotNumber(shot)} shows ${found.map((f) => `“${f.issue.text}”${f.where ? ` (${f.where})` : ""}`).join(", ")}. ${mode === "edit" ? "Editing the picture" : "Drawing it again"}: ${text}`);
        try {
          const t = await P.generateShotImage({ project: S.project, shot, config: S.config, io: S.folder, ctx: c, fix: { file: shot.image.file, text, mode } });
          c.made(t.file, "image", `corrected v${t.version}`);
          out.fixed++;
          fixedNow.push(shot);
        } catch (e) {
          if (isCancel(e) || c.cancel.aborted) throw e;
          log(`Shot ${shotNumber(shot)}: the correction was not drawn (${e.message || e})`, true);
        }
        scheduleSave(); render();
      }
      round = fixedNow;
    }
    if (!quiet || out.fixed || out.still) log(`Checked ${n1(out.checked, "picture")} for logged issues: ${out.fixed ? `${n1(out.fixed, "correction")} drawn` : "nothing to correct"}${out.still ? `, ${out.still} still not right` : ""}.`);
  });
  return ok ? out : null;
}

/** The Issues box of a shot: what is logged for it (and for the film), what the last check saw, and a field to log another. */
function renderIssues(shot) {
  const d = { shot: shot.id };
  const list = QA.allIssues(S.project, S.config).filter((i) => (i.scope === "shot" ? i.shot === shot.id : QA.issuesFor(S.project, S.config, shot).includes(i) || i.closed));
  const mine = list.filter((i) => i.scope === "shot" || !i.closed);
  const state = { seen: ["stale", "seen in this picture"], clear: ["ok", "not in this picture"], unchecked: ["", "not checked yet"] };
  const q = shot.image && shot.image.qa;
  const scope = S.issueScope[shot.id] || "shot";
  return `
    <h3>Issues${mine.filter((i) => !i.closed).length ? ` <span class="count">${mine.filter((i) => !i.closed).length}</span>` : ""}</h3>
    ${mine.map((i) => {
      const [cls, said] = i.closed ? ["", "closed"] : state[QA.issueState(shot, i)];
      const f = q && (q.found || []).find((x) => x.id === i.id);
      return `<div class="issue-row${i.closed ? " closed" : ""}">
        <span class="grow">${esc(i.text)} <span class="small muted">· ${esc(QA.SCOPES[i.scope])}</span>${f && f.where ? `<br/><span class="small muted">${esc(f.where)}</span>` : ""}</span>
        ${pill(cls, said)}
        ${btn("closeIssue", i.closed ? "Reopen" : "Close", { issue: i.id }, "small ghost", i.closed ? "Check for it again" : "It is no longer checked for")}
        ${btn("delIssue", ico("x"), { issue: i.id }, "small icon", "Delete this issue")}
      </div>`;
    }).join("")}
    <div class="issue-add">
      <input type="text" class="grow" data-bind="issue.${shot.id}.text" value="${attr(S.issueDraft[shot.id] || "")}" placeholder="What is wrong in this picture? e.g. “Merlin's beard is brown, it should be white”"/>
      <select data-bind="issue.${shot.id}.scope" style="width:auto" title="Which pictures are checked for it">${Object.entries(QA.SCOPES).map(([k, v]) => `<option value="${k}" ${k === scope ? "selected" : ""}>${esc(v[0].toUpperCase() + v.slice(1))}</option>`).join("")}</select>
    </div>
    <div class="media">
      ${btn("logIssue", lab("plus", "Log it"), d, "small", "Kept with the story (or for every film): every new picture it concerns is checked for it after it is made")}
      ${shot.image ? jobBtn("check", "logFixIssue", lab("spark", "Log and fix now"), d, "small primary", "Log it, then correct this picture at once: drawn again with an edit description of the change, and checked") : ""}
      ${shot.image && list.some((i) => !i.closed) ? jobBtn("check", "checkShot", lab("eye", "Check"), d, "small ghost", "Look at this picture for the logged issues now, and correct it if one is there") : ""}
      ${q ? `<span class="small muted">Checked ${fmtWhen(q.at)}</span>` : ""}
    </div>`;
}

/** The model that stages (and blocks): image.stagingProvider / stagingModel, else the text model. */
function stagingModel() {
  const ic = S.config.image || {};
  const name = ic.stagingProvider || S.config.llm.provider;
  const base = (S.config.llm.providers || {})[name] || {};
  const cfg = { ...S.config, llm: { ...S.config.llm, provider: name, providers: { ...S.config.llm.providers, [name]: ic.stagingModel ? { ...base, model: ic.stagingModel } : base } } };
  return getProvider(cfg, "llm");
}

/* ---------------- pictures in the assistant's chat ---------------- */

const PICTURE_MAX = 1568; // longest side sent to a model that sees (larger is scaled down)

/** A picture made smaller (at most PICTURE_MAX on its longest side) as JPEG, where the panel can draw; else as it is. */
async function shrinkPicture(bytes, mime) {
  try {
    if (typeof createImageBitmap !== "function" || typeof document === "undefined") return { bytes, mime };
    const bmp = await createImageBitmap(new Blob([bytes], { type: mime }));
    const k = Math.min(1, PICTURE_MAX / Math.max(bmp.width, bmp.height));
    if (k >= 1 && /jpe?g/.test(mime) && bytes.length < 1500000) return { bytes, mime };
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    const g = c.getContext("2d");
    if (!g) return { bytes, mime };
    g.drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await new Promise((res) => c.toBlob(res, "image/jpeg", 0.86));
    return blob ? { bytes: new Uint8Array(await blob.arrayBuffer()), mime: "image/jpeg" } : { bytes, mime };
  } catch { return { bytes, mime }; }
}

/** A picture sent to the assistant, kept in the story folder (chat/…). Returns its file. */
async function saveChatPicture(bytes, mime = "image/png") {
  if (!S.folder) throw new Error("Choose a project folder first");
  if (!bytes || !bytes.length) throw new Error("The picture is empty");
  if (bytes.length > 25 * 1024 * 1024) throw new Error("The picture is over 25 MB");
  const small = await shrinkPicture(bytes, mime);
  const ext = /jpe?g/.test(small.mime) ? "jpg" : /webp/.test(small.mime) ? "webp" : "png";
  const file = `chat/${new Date().toISOString().slice(0, 10)}_${uid().slice(-8)}.${ext}`;
  await S.folder.writeBytes(file, small.bytes);
  return file;
}

/* ---------------- pictures and sounds of the user's own ---------------- */

const OWN_IMAGE = ["png", "jpg", "jpeg", "webp"];
const OWN_AUDIO = ["wav", "mp3", "m4a", "aac", "ogg", "opus", "flac", "webm"];

/** Sound the panel can decode, as a 16-bit WAV (`mono`: one channel); null when it cannot (the file is kept as it is). */
async function toWav(bytes, { mono = false } = {}) {
  if (isWav(bytes)) return bytes;
  try {
    const AC = typeof window !== "undefined" && (window.AudioContext || window.webkitAudioContext);
    if (!AC) return null;
    const ac = new AC();
    try {
      const copy = bytes.slice().buffer;
      const buf = await new Promise((res, rej) => { const p = ac.decodeAudioData(copy, res, rej); if (p && p.then) p.then(res, rej); });
      let chans = [];
      for (let c = 0; c < Math.min(2, buf.numberOfChannels); c++) chans.push(buf.getChannelData(c));
      if (mono && chans.length > 1) { const a = chans[0], b = chans[1], m = new Float32Array(a.length); for (let i = 0; i < a.length; i++) m[i] = (a[i] + b[i]) / 2; chans = [m]; }
      return Audio.encodeWav(chans, buf.sampleRate, 16);
    } finally { try { ac.close(); } catch { /* closed already */ } }
  } catch { return null; }
}

/** A file of the user's own, kept in the story folder (uploads/…). Returns { file, bytes, duration }. */
async function saveOwn(bytes, name, kind, duration = null) {
  if (!S.folder) throw new Error("Choose a project folder first");
  if (!bytes || !bytes.length) throw new Error("The file is empty");
  if (bytes.length > 300 * 1024 * 1024) throw new Error("The file is over 300 MB");
  let ext = String(extOf(name) || "").toLowerCase();
  if (kind === "image" && !OWN_IMAGE.includes(ext)) ext = bytes[0] === 0x89 ? "png" : bytes[0] === 0xff ? "jpg" : "webp";
  if (kind === "audio" && ext !== "wav") {
    const wav = await toWav(bytes);
    if (wav) { bytes = wav; ext = "wav"; } else if (!OWN_AUDIO.includes(ext)) ext = "m4a";
  }
  const base = slug(String(name).replace(/\.[^.]*$/, ""), 24) || (kind === "image" ? "picture" : "sound");
  const file = `uploads/${base}_${uid().slice(-6)}.${ext}`;
  await S.folder.writeBytes(file, bytes);
  return { file, bytes, duration: kind === "audio" ? (isWav(bytes) ? wavDuration(bytes) : Number(duration) || null) : null };
}

/** The file of the user's own an action uses: the one the phone sent (uploads/…), or one chosen on the PC. null = none chosen. */
async function ownFile(el, kind) {
  const f = String(el.dataset.file || "");
  if (f) {
    if (!/^uploads\/[\w.-]+$/.test(f)) throw new Error("That file is not one the phone sent");
    const bytes = await S.folder.readBytes(f);
    return { file: f, bytes, duration: isWav(bytes) ? wavDuration(bytes) : Number(el.dataset.duration) || null, name: String(el.dataset.name || f.split("/").pop()) };
  }
  const picked = await io.pickFileBytes(kind === "image" ? OWN_IMAGE : OWN_AUDIO);
  if (!picked) return null;
  return { ...(await saveOwn(picked.bytes, picked.name, kind)), name: picked.name };
}

/** Text to the clipboard; the box's text is selected for a copy by hand when that is all the panel allows. */
async function copyText(text, area) {
  try { if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); return true; } } catch { /* not allowed here */ }
  try { if (area) { area.focus(); area.select(); } return !!document.execCommand("copy"); } catch { return false; }
}

/** The request in a shot's JSON box (the user's own, or the shot's as it is now), read; null (and said why) when it is not JSON. */
function jsonFor(shot, kind) {
  const st = S.json[`${shot.id}:${kind}`];
  try {
    if (st && st.draft != null) return P.readCustom(st.draft);
    return P.readCustom(kind === "image" ? P.imageRequest(S.project, shot, S.config) : P.videoRequest(S.project, shot, S.config));
  } catch (e) {
    const key = `${kind === "image" ? "img" : "vid"}:${shot.id}`;
    S.errors.set(key, e.message); render();
    return null;
  }
}

/** A story-folder picture for a model that sees: { file, mime, data (base64) }, made smaller where the panel can. */
async function readPicture(file) {
  const bytes = await S.folder.readBytes(file);
  const small = await shrinkPicture(bytes, extToMime(extOf(file)));
  return { file, mime: small.mime, data: b64encode(small.bytes) };
}

/** Reload the panel (after an update or going back): the phone remote's server is closed first, so the new panel can take the port. */
async function reloadPanelsNow(root) {
  try { if (S.remote.server) { await S.remote.server.stop(); S.remote.server = null; } } catch { /* the new panel asks it to let go */ }
  return host.reloadPanels(root);
}

/** "1 shot", "3 shots". */
function n1(n, one, many = `${one}s`) { return `${n} ${n === 1 ? one : many}`; }

/** Scenes covered by the text model one after the other: each is replaced by its shots, cut the way a scene is shot. */
function runCover(scenes) {
  const what = scenes.length === 1 ? `Coverage: scene ${scenes[0].n}` : `Coverage: ${scenes.length} scenes`;
  return job("cover", what, async (c) => {
    let added = 0, removed = 0, done = 0;
    const failed = [];
    for (const [i, sc] of scenes.entries()) {
      c.onProgress && c.onProgress(`scene ${sc.n} (${i + 1}/${scenes.length})`);
      try {
        const r = await Coverage.coverScene({ project: S.project, config: S.config, scene: sc, ctx: c });
        added += r.added; removed += r.removed; done++;
        log(`Scene ${sc.n}${sc.title ? ` (${sc.title})` : ""}: ${n1(r.removed, "shot")} became ${n1(r.added, "shot")}.`);
        scheduleSave(); render();
      } catch (e) {
        // One scene the text model got wrong does not stop the others: it is left as it was.
        if (isCancel(e) || c.cancel?.aborted || scenes.length === 1) throw e;
        failed.push(sc.n);
        log(`Scene ${sc.n}: ${e.message || e}`, true);
      }
    }
    if (!done) throw new Error("No scene was covered: see the Log");
    if (done > 1) log(`Coverage: ${n1(removed, "shot")} became ${n1(added, "shot")} in ${done} scenes.`);
    if (failed.length) log(`Scene ${failed.join(", ")} kept ${failed.length === 1 ? "its" : "their"} shots: press Cover on ${failed.length === 1 ? "it" : "each"} to try again.`);
    log("Recorded voices are kept with their lines. Make film draws and animates the new shots (and the other side of a place for reverse shots).");
  });
}

/** Ask once more before covering scenes that already have pictures or videos (they are made again for the new shots). */
function coverAsk(el, scenes) {
  const m = scenes.map(Coverage.sceneMedia).reduce((a, b) => ({ images: a.images + b.images, videos: a.videos + b.videos }), { images: 0, videos: 0 });
  if ((m.images || m.videos) && el.dataset.confirm !== "1") {
    el.dataset.confirm = "1";
    el.textContent = "Replace the shots?";
    el.title = `${[m.images ? n1(m.images, "picture") : "", m.videos ? n1(m.videos, "video") : ""].filter(Boolean).join(" and ")} will not be used by the new shots (they stay in the story folder). Recorded voices are kept. Press again to go ahead.`;
    return false;
  }
  return true;
}

/** Shots the toolbar acts on: the timeline selection when there is one, else every shot. */
function scopeShots() {
  const sel = S.selection.map(shotById).filter(Boolean);
  return sel.length ? sel : S.project.shots;
}

async function runItems(kind, items, takes = 1, keepPick = false) {
  const epoch = S.stopEpoch;
  // A picture is made from the shot's staging: write the ones that are missing or out of date first.
  if (kind === "image") await ensureStaged(items.map((it) => it.shot));
  const run = {
    tts: (it) => runLine(it.shot, it.line),
    image: (it) => runImage(it.shot, takes, keepPick),
    video: (it) => runVideo(it.shot, takes, null, keepPick),
    upscale: (it) => runUpscale(it.shot),
  }[kind];
  const keys = items.map((it) => (kind === "tts" ? `line:${it.line.id}` : `${{ image: "img", video: "vid", upscale: "up" }[kind]}:${it.shot.id}`));
  // Everything in the batch shows as waiting on the Activity page until its turn comes.
  const withdraw = announce(items.map((it, i) => ({ key: keys[i], label: kind === "tts" ? jobLabel.line(it.line) : jobLabel[{ image: "img", video: "vid", upscale: "up" }[kind]](it.shot) })));
  const res = await mapLimit(items, S.config.concurrency[kind] || 1, (it) => (epoch === S.stopEpoch ? run(it) : false));
  withdraw();
  const errors = keys.map((k) => S.errors.get(k)).filter(Boolean);
  const done = res.filter((r) => r.ok && r.value).length;
  return { done, failed: res.length - done, ...(errors.length ? { errors: [...new Set(errors)].slice(0, 5) } : {}), ...(epoch !== S.stopEpoch ? { stopped: true } : {}) };
}

async function runBatch(kind) {
  if (!needFolder()) return;
  const scope = new Set(scopeShots());
  const epoch = S.stopEpoch;
  // Staging a shot changes what its picture is made from, so it comes before deciding which pictures are due.
  if (kind === "image") await ensureStaged([...scope]);
  if (epoch !== S.stopEpoch) return;
  const items = P.pendingWork(S.project, S.config, kind).filter((it) => scope.has(it.shot));
  const what = { tts: "voices", image: "images", video: "videos", upscale: "upscaled clips" }[kind];
  if (!items.length) return log(`Nothing to do: all ${what}${S.selection.length ? " in the selection" : ""} are up to date`);
  log(`Starting ${items.length} ${kind} job(s)…`);
  const r = await runItems(kind, items);
  log(`${what}: ${r.done}/${items.length} done${r.stopped ? " (stopped)" : ""}`);
}

/**
 * New takes for every shot (or the shots selected in the timeline), whether or not it already has
 * one. Takes are added to each shot's list; a shot's up-to-date pick stays selected.
 * Returns what would run: { items, skipped: [{ shot, why }] }.
 */
function planTakes(kind) {
  const items = [], skipped = [];
  for (const shot of scopeShots()) {
    if (kind === "video") {
      if (!shot.image) { skipped.push({ shot, why: "no image yet" }); continue; }
      if (P.videoMode(S.project, shot, S.config) === "lipsync" && P.onScreenLines(S.project, shot).some((l) => !l.audio)) { skipped.push({ shot, why: "voice not generated yet" }); continue; }
    }
    items.push({ shot });
  }
  return { items, skipped };
}

async function runTakes(kind, takes) {
  if (!needFolder()) return;
  const { items, skipped } = planTakes(kind);
  const what = kind === "image" ? "image" : "video";
  const why = [...new Set(skipped.map((s) => s.why))].map((w) => `${skipped.filter((s) => s.why === w).length} ${w}`).join(", ");
  if (!items.length) return log(`No shots to make ${what} takes for${why ? ` (${why})` : ""}.`, true);
  log(`Adding ${takes} ${what} take${takes === 1 ? "" : "s"} to ${items.length} shot(s): ${items.length * takes} in all.${why ? ` Skipped: ${why}.` : ""} Existing takes are kept.`);
  const r = await runItems(kind, items, takes, true);
  log(`${what} takes: ${r.done}/${items.length} shot(s) done${r.stopped ? " (stopped)" : ""}${r.failed && !r.stopped ? `, ${r.failed} failed` : ""}. Each shot's earlier pick is still selected; choose between takes on the shot.`, r.failed > 0 && !r.stopped);
}

/* ---------------- the score: music, ambience, sound effects ---------------- */

/**
 * Whose score: the film's (cutId "") or a cut's. A cut's is worked on through a view of the cut as a film
 * of its own (its shots, its score); what the score code writes lands in the cut.
 */
const scoreView = (cutId) => { const cut = cutId ? cutById(cutId) : null; return cut ? Cuts.cutView(S.project, cut) : S.project; };
/** A cue wherever it is: { cue, view (its film or cut), cutId }. */
function cueHome(id) {
  const own = Cuts.cueOwner(S.project, id);
  if (own) return { cue: own.cue, view: Cuts.cutView(S.project, own.cut), cutId: own.cut.id };
  return { cue: Score.cuesOf(S.project).find((c) => c.id === id), view: S.project, cutId: "" };
}
const cueById = (id) => cueHome(id).cue;
/** A job's key for the film's score, or for a cut's. */
const sk = (base, cutId) => (cutId ? `${base}:${cutId}` : base);
const scoreName = (cutId) => { const cut = cutId ? cutById(cutId) : null; return cut ? ` of “${cut.name}”` : ""; };

function runCue(cue, takes = 1) {
  return job(`cue:${cue.id}`, jobLabel.cue(cue), async (c) => {
    for (let i = 0; i < takes; i++) {
      c.cancel.check();
      if (takes > 1) c.onProgress(`take ${i + 1} of ${takes}…`);
      const t = await Score.generateCue({ project: cueHome(cue.id).view, cue, config: S.config, io: S.folder, ctx: c });
      c.made(t.file, "audio", `take v${t.version}${t.duration ? ` · ${t.duration.toFixed(1)}s` : ""}${MUSIC_MODELS[t.model] ? ` · ${MUSIC_MODELS[t.model].short}` : ""}`);
      render();
    }
  }).then((ok) => {
    // A cue whose vocals are set to go (or to stay out from under the lines): its new take is split too.
    if (ok && cue.kind === "music" && (cue.vocals === "off" || cue.vocals === "gaps") && cue.audio && !cue.audio.stems && S.config.stems.auto !== false && host.separateStems) return runStems(cue).then(() => ok);
    return ok;
  });
}

/**
 * The music video's shots: whether the singer sings in each, worked out again from the isolated vocals (cut
 * before they were isolated, from the whole song, drums and all). Shots ticked or unticked by hand stay.
 */
async function mvResing(vocalsFile) {
  const shots = S.project.shots.filter((s) => s.mv && s.mv.singsBy !== "user");
  if (!shots.length) return;
  let env = null;
  try { const a = Audio.decodeAudio(await S.folder.readBytes(vocalsFile)); if (a) env = MV.vocalEnvelope(a); } catch { env = null; }
  if (!env) return;
  const singer = MV.ensureMusicVideo(S.project).singer || "Singer";
  let changed = 0;
  for (const s of shots) {
    const sings = MV.sungShare(env, s.mv.start, s.mv.end) > 0.2;
    if (sings === !!s.mv.sings) continue;
    s.mv.sings = sings;
    if (sings && !(s.characters || []).some((n) => n.toLowerCase() === singer.toLowerCase())) s.characters = [singer, ...(s.characters || [])];
    changed++;
  }
  if (changed) log(`With the vocals isolated: ${n1(changed, "shot")} ${changed === 1 ? "is" : "are"} marked again for singing (${S.project.shots.filter((x) => x.mv && x.mv.sings).length} of ${S.project.shots.filter((x) => x.mv).length} shots sing). Shots you ticked yourself stay as they are.`);
}

/**
 * Split a music cue's take into its vocals and the instrumental (UVR's models, on this PC): take.stems.
 * The first time, the separator is set up in a Python of its own (a few GB).
 */
function runStems(cue) {
  const take = cue.audio;
  return job(`stems:${cue.id}`, `Vocals and instrumental: ${cue.title || "music"}`, async (c) => {
    if (!take) throw new Error("This cue has no take to split yet");
    if (!host.separateStems) throw new Error("Splitting vocals runs Python on this PC: it needs the extension for Premiere 25.5 and older.");
    // The separator wants the graphics card: a local text model and the voice server give their memory back.
    await releaseLocalLlm(S.config, c); await releaseLocalTts(S.config, c);
    if (!(host.stemsInstalled && host.stemsInstalled())) log("Setting up the vocal separator (once): its own Python, PyTorch and audio-separator, a few GB. The first song also downloads the model (about 600 MB).");
    const rel = `score/stems/${slug(cue.title || "music", 20) || "music"}_v${take.version || 1}_${uid().slice(-6)}`;
    const r = await host.separateStems({
      input: S.folder.abs(take.file), outDir: S.folder.abs(rel), model: S.config.stems.model || "",
      onLine: (line) => { const pct = /(\d{1,3})%\|/.exec(line); c.onProgress(pct ? `separating… ${pct[1]}%` : String(line).slice(0, 70)); },
      cancel: c.cancel, gpu: c.card,
    });
    c.cancel.check();
    if (!r.ok) throw new Error(`${r.reason}${r.log ? ` (its log: ${r.log})` : ""}`);
    let peak = Number(r.peak) || 0;
    if (!(peak > 0)) { try { peak = Audio.peakOf(Audio.decodeAudio(await S.folder.readBytes(take.file))); } catch { peak = 0; } }
    take.stems = { vocals: `${rel}/vocals.wav`, instrumental: `${rel}/instrumental.wav`, model: r.model || S.config.stems.model, ...(peak > 0 ? { peak: Math.round(peak * 100000) / 100000 } : {}), at: Date.now() };
    // A take whose beat could not be measured (not a WAV): measured on its instrumental.
    if (!take.beat) { try { const b = Score.measureBeat(Audio.decodeAudio(await S.folder.readBytes(take.stems.instrumental)), Number(cue.bpm) || 0); if (b) { take.beat = b; take.bpm = b.bpm; } } catch { /* stays without a beat */ } }
    if (!cue.vocals && !cue.mv) cue.vocals = "gaps"; // a music video's song plays whole: its vocals drive the mouths
    if (cue.mv) await mvResing(take.stems.vocals);
    c.made(take.stems.instrumental, "audio", `${cue.title || "music"}: instrumental`);
    c.made(take.stems.vocals, "audio", `${cue.title || "music"}: vocals`);
    log(`“${cue.title || "Music"}” is split. ${cue.vocals === "off" ? "Only its instrumental is placed." : cue.vocals === "gaps" ? "Its instrumental plays throughout and its vocals only between the lines." : "It is placed whole."} Change that on its cue; the next Sync places it.`);
    scheduleSave();
  });
}

/**
 * Have the text model spot the film: where music plays, what each place sounds like, which effects
 * the shots need. `replace`: cues it wrote earlier are written again (the user's own cues stay).
 */
function runSpotting({ quiet = false, replace = false, cutId = "" } = {}) {
  const key = sk("spot", cutId);
  S.spotRuns = S.spotRuns || {};
  if (S.jobs.has(key)) return S.spotRuns[key] || null;
  const view = scoreView(cutId);
  if (!view.shots.length) {
    if (!quiet) log(cutId ? "This cut has no shots yet: arrange it first." : "Break the script down into shots first: the score is spotted from the shots.", true);
    return null;
  }
  const llm = S.config.llm.provider;
  const run = job(key, `Spotting the score${scoreName(cutId)} with ${llm}`, async (c) => {
    const before = JSON.stringify(S.project);
    let r;
    try {
      r = await Score.spotScore(view, S.config, (req) => getProvider(S.config, "llm").run(req, c), { replace });
    } catch (e) {
      if (isCancel(e) || c.cancel.aborted || !quiet) throw e;
      log(`The score was not spotted (${llm}: ${e.message}). “Spot the score” on the Score tab tries again once the text model is set up; cues can also be added by hand there.`);
      return;
    }
    if (JSON.stringify(S.project) !== before) {
      S.assistant.undo.push({ label: "Spot the score", snapshot: before });
      if (S.assistant.undo.length > 10) S.assistant.undo.shift();
    }
    const n = r.music + r.ambience + r.effects;
    log(n ? `Score${scoreName(cutId)} spotted: ${r.music} music cue${r.music === 1 ? "" : "s"}, ${r.ambience} ambience, ${r.effects} effect${r.effects === 1 ? "" : "s"}. Read or change them ${cutId ? "on its tab" : "on the Score tab"}.` : `${llm} returned no cues for the score.`);
    scheduleSave(); render();
  }).then((ok) => (ok && S.config.score.autoMix !== false && Score.cuesOf(view).length ? runMix({ quiet: true, cutId }).then(() => ok) : ok));
  S.spotRuns[key] = run;
  if (!cutId) S.spotRun = run;
  return run;
}

/**
 * Have the text model mix the score: how loud each cue plays, its volume moves with the story, and how a
 * song's vocals play (a song whose vocals go is split, where this PC can). `only`: cue ids.
 */
function runMix({ only = null, quiet = false, cutId = "" } = {}) {
  const key = sk("mix", cutId);
  if (S.jobs.has(key)) return Promise.resolve(false);
  const llm = S.config.llm.provider;
  const view = scoreView(cutId);
  return job(key, `Mixing the score${scoreName(cutId)} with ${llm}`, async (c) => {
    let r;
    try {
      r = await Score.mixScore(view, S.config, (req) => getProvider(S.config, "llm").run(req, c), { only });
    } catch (e) {
      if (isCancel(e) || c.cancel.aborted || !quiet) throw e;
      log(`The score was not mixed (${llm}: ${e.message}). “Mix with AI” on the Score tab tries again.`);
      return;
    }
    log(r.cues ? `Score${scoreName(cutId)} mixed: ${n1(r.cues, "cue")} levelled${r.rides ? `, ${n1(r.rides, "volume move")}` : ""}${r.split.length ? `; ${n1(r.split.length, "song")} to split so ${r.split.length === 1 ? "its" : "their"} vocals can go` : ""}. Change any of it on the Score tab: what you change stays yours.` : `${llm} mixed nothing (the cues you levelled yourself stay as they are).`);
    scheduleSave(); render();
    if (r.split.length && host.separateStems && S.config.stems.auto !== false && S.folder) for (const cue of r.split) await runStems(cue);
  });
}

/** The shot a cut plays for a film shot: its own version, or the shared shot. */
const trimShot = (cut, shotId) => Cuts.versionOf(S.project, cut, shotId) || shotById(shotId);
/** The player of the in/out editor a button is in (in the panel; the phone sends its time instead). */
const trimPlayer = (el) => (el && el.closest ? (el.closest(".trimedit") || { querySelector: () => null }).querySelector("video.trimplayer") : null);

/** Set a shot's in or out in a cut at the player's time (or the time the phone sent). */
function setTrimAt(el, which) {
  const cut = cutById(el.dataset.cut);
  if (!cut) return;
  const v = trimPlayer(el);
  const t = el.dataset.t != null && el.dataset.t !== "" ? Number(el.dataset.t) : v ? v.currentTime : NaN;
  if (!Number.isFinite(t)) return log("Play the shot first, and stop where it should " + (which === "in" ? "start" : "end") + ".", true);
  const cur = Cuts.trimOfCut(cut, el.dataset.shot) || { in: 0, out: 0 };
  const shot = trimShot(cut, el.dataset.shot), full = shot ? P.timelineLength(shot, S.config) : 0;
  if (which === "in" && cur.out > 0 && t >= cur.out - 0.04) return log("The in has to come before the out.", true);
  if (which === "out" && t <= cur.in + 0.04) return log("The out has to come after the in.", true);
  Cuts.setTrim(cut, el.dataset.shot, which === "in" ? { in: Math.round(t * 1000) / 1000 } : { out: full && t >= full - 0.02 ? 0 : Math.round(t * 1000) / 1000 });
  scheduleSave(); render();
}

const cutById = (id) => Cuts.cutsOf(S.project).find((c) => c.id === id) || null;

/** Build a cut as a sequence of its own (its shots in its order, with its own score); `render`: then render it. */
function runCutBuild(cut, render = false) {
  return job(`cut:${cut.id}`, `${render ? "Making and rendering" : "Making"} “${cut.name}”`, async (c) => {
    Cuts.updateCuts(S.project);
    const cards = await P.ensureCards({ project: S.project, config: S.config, io: S.folder });
    if (cards) log(`Rendered ${cards} placeholder card(s)`);
    const { story, total } = Cuts.cutStory(S.project, S.config, cut);
    if (!Score.cuesOf(story).length) log(`“${cut.name}” has no score of its own yet: it is built without music. Score it on its tab (Spot with AI, or start from the film's score).`);
    c.onProgress("building its sequence…");
    const version = (Number(cut.version) || 0) + 1;
    const out = await premiere.assembleSequence({
      project: story, io: S.folder, config: S.config, log,
      name: `${S.project.title || "Story"} – ${cut.name} v${version}`,
      score: (audioTracks) => Score.prepareScore({ project: story, config: S.config, io: S.folder, audioTracks, log }),
    });
    cut.version = version;
    cut.sequence = out.name;
    scheduleSave();
    log(`Built “${out.name}”: ${n1(story.shots.length, "shot")}, ${fmtTime(total)}, with its own score. It is a sequence like any other: change what you like there.`);
    if (render) {
      c.cancel.check();
      await exportOpenSequence(c, { kind: "render", owner: cut, tall: false, size: "", name: String(cut.name).replace(/[\\/:*?"<>|]+/g, " ").trim(), sequence: out.name, intro: [] });
    }
  });
}

/** Generate every cue that is missing or out of date. A film that has no score yet is spotted first. */
async function runScoreBatch(cutId = "") {
  if (!needFolder()) return;
  const epoch = S.stopEpoch;
  let view = scoreView(cutId);
  if (!(view.score && view.score.spotted) && !Score.cuesOf(view).length) {
    const run = runSpotting({ cutId });
    if (run) await run;
    view = scoreView(cutId);
  }
  if (epoch !== S.stopEpoch) return { done: 0, total: 0, stopped: true };
  const items = Score.pendingCues(view, S.config);
  if (!items.length) { log(Score.cuesOf(view).length ? `Nothing to do: every cue of the score${scoreName(cutId)} is up to date` : `The score${scoreName(cutId)} has no cues yet. Spot it or add cues.`); return { done: 0, total: 0 }; }
  log(`Starting ${items.length} score job(s)…`);
  const withdraw = announce(items.map((cue) => ({ key: `cue:${cue.id}`, label: jobLabel.cue(cue) })));
  const res = await mapLimit(items, S.config.concurrency.score || 1, (cue) => (epoch === S.stopEpoch ? runCue(cue) : false));
  withdraw();
  const done = res.filter((r) => r.ok && r.value).length;
  log(`score: ${done}/${items.length} done${epoch !== S.stopEpoch ? " (stopped)" : ""}. The next Sync${S.project.cut ? " or Fill cut" : ""} puts it on the timeline, mixed under the dialogue.`);
  return { done, total: items.length, ...(epoch !== S.stopEpoch ? { stopped: true } : {}) };
}

/* ---------------- the whole film at one press ---------------- */

const FILM_STEPS = ["shots", "looks", "voices", "reference pictures", "images", "check", "video", "score", "timeline"];

/** How Make film works through the film (config.film.order). */
const FILM_ORDERS = { steps: "one step at a time", scene: "scene by scene", shot: "shot by shot" };

/** How a picture's prompt is worked on before the image model draws it, for the Log. Empty when nothing does. */
function enhancerNote() {
  const ic = S.config.image, parts = [];
  if (ic.staging !== false) parts.push(`the text model (${S.config.llm.provider}) writes each shot's staging (camera, positions, poses, sizes)`);
  if (ic.provider === "comfyui") {
    const cfg = ic.providers.comfyui, w = W.imageWorkflows(cfg);
    const model = IMAGE_MODELS[w.refsModel || w.textModel];
    if (cfg.promptUpsampler !== false && model && model.upsampler) parts.push("the image model's prompt upsampler in ComfyUI then expands it");
  }
  return parts.length ? `Prompt enhancement: ${parts.join(", and ")}.` : "";
}

/**
 * Make film: every step, on what is missing or out of date. The whole film is worked through one step
 * at a time, or one scene or one shot at a time (config.film.order): then each one gets its voices,
 * reference pictures, images and video before the next begins.
 * `only` ({ label, shots }) limits the run to those shots: Make scene, Make shot. Such a run leaves the
 * score alone, and reaches the timeline only when the story is locked to a cut (it fills that cut).
 */
async function runFilm(only) {
  if (!needFolder()) return;
  if (S.jobs.has("film")) { if (only) log(`${S.jobs.get("film").label} is running. Wait for it, or press Abort first.`, true); return; }
  if (!S.project.shots.length && !S.project.script.trim()) return log("Write or paste a script first (Script tab): Make film starts from it.", true);
  const what = only ? only.label : "Make film";
  const order = !only && FILM_ORDERS[S.config.film?.order] ? S.config.film.order : "steps";
  const epoch = S.stopEpoch;
  const fixed = new Map(); // step → { text, bad, why }: the steps that are not counted per shot
  const sums = new Map(); // step → { done, total, errors, stopped, noPicture, noVoice }, added up over the groups
  const count = (name, r) => {
    const a = sums.get(name) || { done: 0, total: 0, errors: [], stopped: false, noPicture: 0, noVoice: 0 };
    a.done += r.done || 0; a.total += r.total || 0;
    a.errors.push(...(r.errors || []));
    a.stopped = a.stopped || !!r.stopped;
    a.noPicture += r.noPicture || 0; a.noVoice += r.noVoice || 0;
    sums.set(name, a);
  };
  // The steps of this run, for the Activity page.
  // While upscaling is on, every clip is upscaled right after it is made.
  const upscaling = P.upscaleCfg(S.config).on;
  // The pictures are checked only when there are issues to look for.
  const checking = (S.config.qa || {}).enabled !== false && QA.allIssues(S.project, S.config).some((i) => !i.closed);
  const ALL_STEPS = (upscaling ? FILM_STEPS.flatMap((s) => (s === "video" ? ["video", "upscale"] : [s])) : FILM_STEPS).filter((s) => checking || s !== "check");
  const making = ["voices", "reference pictures", "images", ...(checking ? ["check"] : []), "video", ...(upscaling ? ["upscale"] : [])];
  const filmSteps = only ? ["looks", ...making, ...(S.project.cut ? ["timeline"] : [])] : ALL_STEPS;
  const ok = await job("film", what, async (c) => {
    const halted = () => epoch !== S.stopEpoch || c.cancel.aborted;
    const enter = (progress, line) => {
      if (halted()) c.cancel.cancel();
      c.cancel.check();
      c.onProgress(progress);
      if (line) log(line);
    };
    /** One step. `where` names the scene or shot it is run for; the Log then has one line per scene or shot, not per step. */
    const step = async (name, fn, where) => {
      S.film = { what, steps: filmSteps, step: name, where: where || "" };
      const n = ALL_STEPS.indexOf(name) + 1;
      if (where) enter(`${where}: ${name}`);
      else if (only) enter(name, `${what}: ${name}`);
      else enter(`step ${n} of ${ALL_STEPS.length}: ${name}`, `${what}, step ${n} of ${ALL_STEPS.length}: ${name}`);
      const r = await fn();
      if (!r) return;
      if (r.total === undefined) fixed.set(name, r); else count(name, r);
    };
    const of = (g) => g.shots || S.project.shots;
    const due = (kind, g) => {
      const set = g.shots && new Set(g.shots);
      return P.pendingWork(S.project, S.config, kind).filter((it) => !set || set.has(it.shot));
    };
    const tried = new Set(); // reference pictures asked for in this run: one that failed is not asked for again by the next scene
    let told = false;
    const passes = {
      voices: async (g) => {
        const items = due("tts", g);
        const r = items.length ? await runItems("tts", items) : null;
        // With the voices in, every shot has its real length: shots too long for one clip of the video model are split now, before anything is drawn for them.
        let made = 0;
        for (const shot of halted() ? [] : of(g).slice()) {
          if (shot.image || shot.video || shot.cut) continue;
          if (!P.shotIssues(S.project, shot, S.config).some((i) => i.fix === "split")) continue;
          const parts = P.splitShot(S.project, shot, S.config);
          made += parts.length - 1;
          if (g.shots) g.shots.splice(g.shots.indexOf(shot), 1, ...parts);
        }
        if (made) { log(`Added ${n1(made, "shot")} so that every shot fits one clip of the video model.`); scheduleSave(); render(); }
        return r && { ...r, total: items.length };
      },
      "reference pictures": async (g) => {
        // The shots are staged before the first picture of any kind: a local text model and ComfyUI share the
        // graphics card, and this way the text model has its turn once, not between two rounds of pictures.
        await ensureStaged(of(g));
        if (halted()) return null;
        let total = 0, done = 0;
        // Every place in the shots still to come is drawn now, from each side those shots face: the angles are known before the first picture.
        const upcoming = only ? only.shots : S.project.shots;
        await ensureBlocked(upcoming);
        if (halted()) return null;
        for (const list of ["cast", "locations"]) {
          const used = usedNames(list, list === "locations" ? upcoming : of(g));
          const lookNow = D.currentLook(S.project, S.config).tag;
          const todo = S.project[list].filter((e) => !D.hasSheet(e, lookNow) && !e.noSheet && e.name !== P.NARRATOR && used.has(String(e.name).trim().toLowerCase()) && !tried.has(e));
          for (const e of todo) tried.add(e);
          total += todo.length;
          const withdraw = announce(todo.map((e) => ({ key: `sheet:${e.id}`, label: jobLabel.sheet(e) })));
          const res = await mapLimit(todo, S.config.concurrency.image || 1, (e) => (halted() ? false : runSheet(list, e)));
          withdraw();
          done += res.filter((r) => r.ok && r.value).length;
        }
        // The other sides of each place that the shots to come look at, made from the place's first picture.
        const views = D.locationViews(S.config);
        if (views.length > 1 && !halted()) {
          const lookNow = D.currentLook(S.project, S.config).tag;
          const todo = [];
          for (const e of S.project.locations) {
            if (e.noSheet || !D.entityRef(e, lookNow)) continue;
            const here = upcoming.filter((s) => String(s.location || "").trim().toLowerCase() === String(e.name).trim().toLowerCase());
            for (const v of views.slice(1)) if (here.some((s) => s.view === v) && !D.hasSheet(e, lookNow, v) && !tried.has(`${e.id}:${v}`)) todo.push({ e, v });
          }
          for (const t of todo) tried.add(`${t.e.id}:${t.v}`);
          total += todo.length;
          const withdraw = announce(todo.map((t) => ({ key: `sheet:${t.e.id}:${t.v}`, label: jobLabel.sheet(t.e, t.v) })));
          // One side after the other for each place: a later side is drawn with the earlier ones beside it.
          const res = await mapLimit(todo, 1, (t) => (halted() ? false : runSheet("locations", t.e, false, t.v)));
          withdraw();
          done += res.filter((r) => r.ok && r.value).length;
        }
        return total ? { done, total, stopped: halted() } : null;
      },
      images: async (g) => {
        await ensureStaged(of(g));
        if (halted()) return null;
        const items = due("image", g);
        if (!items.length) return null;
        if (!told) { told = true; const note = enhancerNote(); if (note) log(note); }
        return { ...(await runItems("image", items)), total: items.length };
      },
      video: async (g) => {
        const voiceless = (shot) => P.videoMode(S.project, shot, S.config) === "lipsync" && P.onScreenLines(S.project, shot).some((l) => !l.audio);
        const all = due("video", g);
        const items = all.filter((it) => !voiceless(it.shot));
        const r = items.length ? await runItems("video", items) : { done: 0 };
        return { ...r, total: items.length, noPicture: of(g).filter((s) => !s.image).length, noVoice: all.length - items.length };
      },
      // The pictures are checked for the issues logged so far, and corrected, before they are animated.
      check: async (g) => {
        const items = of(g).filter((s) => QA.needsCheck(S.project, S.config, s));
        if (!items.length || (S.config.qa || {}).enabled === false) return null;
        const r = await runChecks(items, { quiet: true });
        return r ? { done: r.checked - r.still, total: r.checked, ...(r.still ? { errors: [`${n1(r.still, "picture")} still ${r.still === 1 ? "shows" : "show"} a logged issue`] } : {}) } : null;
      },
      upscale: async (g) => {
        const items = due("upscale", g);
        return items.length ? { ...(await runItems("upscale", items)), total: items.length } : null;
      },
    };
    for (const issue of P.configIssues(S.config)) log(`⚠ ${issue}`);

    if (!only) await step("shots", async () => {
      if (S.project.shots.length) return { text: n1(S.project.shots.length, "shot") };
      // The text model reads the script best; the built-in rules stand in when it cannot be reached.
      let made = await job("breakdown", "AI breakdown", async (cc) => { log(await doBreakdown("ai", cc)); });
      if (!made && !halted()) {
        log("The text model did not break the script down, so the built-in rules are used instead.");
        made = await job("breakdown", "Breakdown", async (cc) => { log(await doBreakdown("rules", cc)); });
      }
      if (halted()) return null;
      if (!S.project.shots.length) throw new Error("The script could not be broken down into shots (see the Log)");
      S.tab = "shots";
      return { text: n1(S.project.shots.length, "shot") };
    });

    await step("looks", async () => {
      const run = S.jobs.has("details") ? S.detailsRun : (S.detailsRun = runFillDetails(true));
      if (run) await run;
      const left = Details.incomplete(S.project);
      const open = left.cast.length + left.locations.length;
      return open ? { text: `looks: ${open} without details`, bad: true, why: `the text model (${S.config.llm.provider}) did not fill them in` } : null;
    });

    // The groups the four making steps run over: everything at once, or one scene or shot after the other.
    const groups = only ? [{ shots: only.shots.filter((s) => S.project.shots.includes(s)) }]
      : order === "scene" ? P.scenesOf(S.project).map((sc) => ({ kind: "scene", shots: sc.shots.slice(), title: sc.title }))
      : order === "shot" ? S.project.shots.map((s) => ({ kind: "shot", shots: [s], title: s.title }))
      : [{ shots: null }];
    // Two graphics cards, the pictures on the other one: while a scene's videos render, the next scene's voices,
    // reference pictures and images are made. The film then goes scene by scene (or shot by shot, as set).
    let pipelined = !only && filmPipelined();
    if (pipelined && !comfy2.up) c.onProgress("starting the second ComfyUI…");
    if (pipelined) pipelined = await ensureComfy2();
    if (pipelined && order === "steps") {
      groups.splice(0, groups.length, ...P.scenesOf(S.project).map((sc) => ({ kind: "scene", shots: sc.shots.slice(), title: sc.title })));
    }
    if (pipelined) {
      const gp = S.config.gpus;
      log(`${what} uses both graphics cards: while the ${cardName(gp.main)} renders a ${groups[0] && groups[0].kind === "shot" ? "shot" : "scene"}'s videos, the ${cardName(gp.images)} makes the next one's voices, reference pictures and images.`);
    } else if (order !== "steps") {
      log(`${what} works ${FILM_ORDERS[order]}: each ${order} gets its voices, reference pictures, images and video before the next begins.`);
    }
    if (pipelined || order !== "steps") {
      // Every shot is staged now, in one go: a local text model and ComfyUI share the graphics card, and would otherwise swap places at every scene or shot.
      if (!halted()) await ensureStaged(S.project.shots);
      // ...and with both cards busy, every place is blocked now too: the text model then waits for no render.
      if (pipelined && !halted()) await ensureBlocked(S.project.shots);
    }
    const later = new Set(pipelined ? ["check", "video", "upscale"] : []); // the steps that run behind, on the video card
    let behind = Promise.resolve(), failure = null;
    try {
      for (const [i, g] of groups.entries()) {
        // A shot's number is read now: shots split for an earlier scene move the later ones down.
        const where = !g.kind ? "" : g.kind === "scene" ? `scene ${i + 1} of ${groups.length}` : `shot ${shotNumber(g.shots[0])} of ${S.project.shots.length}`;
        if (where) enter(where, `${what}, ${where}${g.title ? `: ${g.title}` : ""}`);
        for (const name of making) if (!later.has(name)) await step(name, () => passes[name](g), where);
        if (!later.size) continue;
        // This group's videos wait for the group before it; the next group's pictures do not wait for them.
        behind = behind.then(async () => {
          if (failure) return;
          try {
            for (const name of making) if (later.has(name)) await step(name, () => passes[name](g), where);
          } catch (e) {
            failure = failure || e;
          }
        });
        if (failure) break;
      }
    } finally {
      await behind;
    }
    if (failure) throw failure;

    if (!only) await step("score", async () => {
      const r = await runScoreBatch();
      if (!r || !r.total) return Score.cuesOf(S.project).length ? null : { text: "no score", bad: true, why: `the text model (${S.config.llm.provider}) wrote no cues` };
      const failed = Score.cuesOf(S.project).map((cue) => S.errors.get(`cue:${cue.id}`)).filter(Boolean);
      return { ...r, errors: failed };
    });

    if (!only || S.project.cut) await step("timeline", async () => {
      let text = "";
      const fill = !!S.project.cut;
      const placed = await job("premiere", fill ? "Fill locked cut" : "Sync animatic", async () => { text = fill ? await doFillCut() : await doSyncAnimatic(); log(text); });
      return placed ? { text: text.replace(/^Created /, "").replace(/ \(.*$/, fill ? "" : " created") } : { text: "not on the timeline", bad: !halted(), why: S.errors.get("premiere") };
    });
    if (halted()) { c.cancel.cancel(); c.cancel.check(); }
  });

  S.film = null;
  const word = { voices: "voices", "reference pictures": "reference pictures", images: "images", check: "clear of issues", video: "videos", upscale: "upscaled", score: "score" };
  const report = ALL_STEPS.map((name) => {
    if (fixed.has(name)) return { name, ...fixed.get(name) };
    const a = sums.get(name);
    if (!a) return null;
    const out = { name, text: a.total ? `${word[name]} ${a.done}/${a.total}` : "", bad: a.done < a.total && !a.stopped, why: a.errors[0] };
    const owed = [a.noPicture ? `${n1(a.noPicture, "shot")} without a picture` : "", a.noVoice ? `${n1(a.noVoice, "shot")} waiting for a voice` : ""].filter(Boolean).join(", ");
    if (owed) { out.text = [out.text, `not animated: ${owed}`].filter(Boolean).join("; "); out.bad = true; }
    return out.text ? out : null;
  }).filter(Boolean);
  if (!ok && epoch === S.stopEpoch) return; // it broke off with an error, which the Log already shows
  const bad = report.filter((r) => r.bad);
  const line = report.map((r) => r.text).join(" · ");
  if (!ok) return log(`${what} stopped.${line ? ` So far: ${line}.` : ""} Press ${only ? "it" : what} again to carry on from here: what is finished is kept.`);
  if (!report.length) return log(`${what}: nothing to do, everything is up to date.`);
  const next = only && !S.project.cut ? " Sync, or Make film, puts it on the timeline." : "";
  if (!bad.length) return log(`${what} finished: ${line}.${next}`);
  log(`${what} finished with ${n1(bad.length, "step")} incomplete: ${line}.${bad.filter((r) => r.why).map((r) => ` ${r.name[0].toUpperCase()}${r.name.slice(1)}: ${r.why}.`).join("")} Fix what the Log shows and press ${only ? "it" : what} again: it only does what is still missing.`, true);
}

function resumePending() {
  for (const j of (S.project.pendingJobs || []).slice()) {
    const shot = shotById(j.shotId);
    if (!shot || j.kind !== "video") { P.dropPending(S.project, j); continue; }
    runVideo(shot, 1, j);
  }
}

/* ---------------- shared cores (buttons, menus and assistant) ---------------- */

function hasMedia(shots) {
  return shots.some((s) => s.image || s.video || s.lines.some((l) => l.audio));
}

/** Break the script down into shots. Returns a summary; throws on failure. */
/**
 * Have the text model work out where a ComfyUI workflow takes its prompt, seed, size and files, and
 * write the placeholders there. Its answer is checked against the graph; the built-in rules fill gaps.
 * `quiet`: this is the automatic check after loading, so a missing key is a note, not an error.
 */
function wireWithAi(kind, slot, source, quiet) {
  const key = `wire:${kind}:${slot}`;
  if (S.jobs.has(key)) return null;
  const llm = S.config.llm.provider;
  return job(key, `Checking the ${kind} workflow with ${llm}`, async (c) => {
    let r;
    try {
      r = await W.wireWithModel(source, kind, slot, (req) => getProvider(S.config, "llm").run(req, c));
    } catch (e) {
      if (isCancel(e) || c.cancel.aborted || !quiet) throw e;
      log(`The text model (${llm}) could not check the ${kind} workflow, so the built-in rules were used: ${e.message}`);
      return;
    }
    const cfg = S.config[kind].providers.comfyui;
    const ai = r.placed.filter((p) => p.by === "ai"), rules = r.placed.filter((p) => p.by === "rules");
    if (r.placed.length || quiet) cfg[slot] = r.workflow;
    for (const x of r.rejected) log(`Ignored a suggestion from ${llm}: {{${x.name}}} in ${x.id} ${x.input} (${x.why}).`);
    for (const n of r.notes) log(`${llm} on the ${kind} workflow: ${n}`);
    if (r.missing.length) log(`The ${kind} workflow still has no ${r.missing.map((n) => `{{${n}}}`).join(", ")}: type it into the node field in ComfyUI and export again.`, true);
    scheduleConfigSave(); render();
    if (!r.placed.length) log(`${llm} found nothing more to connect in the ${kind} workflow.`);
    else log(`${kind} workflow${ai.length ? `, placed by ${llm}: ${W.describePlaced(ai)}` : ""}${rules.length ? `${ai.length ? ";" : ","} placed by the built-in rules: ${W.describePlaced(rules)}` : ""}`);
  });
}

/**
 * Have the text model stage shots: for each, one paragraph saying where the camera is, where everyone
 * is in the frame, their poses and their sizes next to each other. Pictures are made from it.
 * `only`: the shots to look at (default all). `quiet`: an automatic run, where a text model that is
 * not set up is a note rather than an error. `force`: restage even shots that have a staging.
 * Returns a promise for the run (also for one already under way), or null when there is nothing to do.
 */
function runStaging(only, { quiet = false, force = false } = {}) {
  if (S.jobs.has("staging")) return S.stagingRun || null;
  const todo = force ? (only || S.project.shots) : Staging.needsStaging(S.project, only);
  if (!todo.length) {
    if (!quiet) log("Every shot that has something to stage is staged already. Clear a shot's staging to have it written again.");
    return null;
  }
  const llm = S.config.llm.provider;
  S.stagingRun = job("staging", `Staging ${todo.length} shot${todo.length === 1 ? "" : "s"} with ${llm}`, async (c) => {
    const before = JSON.stringify(S.project);
    let r;
    try {
      r = await Staging.stageShots(S.project, S.config, (req) => stagingModel().run(req, c), { only: todo, force, onProgress: (n, total) => c.onProgress(`${n} of ${total}`) });
      for (const f of r.revised || []) log(`Shot ${shotNumber(f.shot)}: the staging went against the shot${f.wrong ? ` (${f.wrong})` : ""}; it was written again.`);
    } catch (e) {
      if (isCancel(e) || c.cancel.aborted || !quiet) throw e;
      log(`Shots were not staged (${llm}: ${e.message}). Their pictures are made from the script's own description; “Stage with AI” on a shot tries again once the text model is set up.`);
      return;
    }
    if (JSON.stringify(S.project) !== before) {
      S.assistant.undo.push({ label: "Stage shots", snapshot: before });
      if (S.assistant.undo.length > 10) S.assistant.undo.shift();
    }
    const left = todo.length - r.staged.length - r.skipped.length;
    log(`${r.staged.length} shot${r.staged.length === 1 ? "" : "s"} staged (camera, positions, poses and sizes)${r.skipped.length ? `; ${r.skipped.length} had nothing to stage` : ""}${left ? `; ${llm} left out ${left}` : ""}. Read or change each staging on its shot.`);
    scheduleSave(); render();
  });
  return S.stagingRun;
}

/** Before pictures are made: characters get their heights (sizes are worked out from them) and the shots their staging. Never blocks pictures. */
async function ensureStaged(shots) {
  // Where everyone is comes first: the staging of each shot follows it.
  await ensureBlocked(shots);
  if (S.config.image.staging === false || !shots.length) return;
  if (!Staging.needsStaging(S.project, shots).length && !S.jobs.has("staging")) return;
  if (S.jobs.has("details")) await S.detailsRun;
  else { S.detailsRun = runFillDetails(true); if (S.detailsRun) await S.detailsRun; }
  const run = runStaging(shots, { quiet: true });
  if (run) await run;
}

/**
 * Have the text model read the script and write the look of every character and location into the
 * empty fields on the Cast and Locations tabs. `quiet`: the automatic run after a breakdown, where a
 * missing key is a note rather than an error.
 */
function runFillDetails(quiet) {
  if (S.jobs.has("details")) return null;
  const todo = Details.incomplete(S.project);
  if (!todo.cast.length && !todo.locations.length) {
    if (!quiet) log("Every character and location already has its details filled in. Clear a field to have it written again.");
    return null;
  }
  const llm = S.config.llm.provider;
  return job("details", `Filling in character and location details with ${llm}`, async (c) => {
    const before = JSON.stringify(S.project);
    let r;
    try {
      r = await Details.fillDetails(S.project, S.config, (req) => getProvider(S.config, "llm").run(req, c), { onProgress: (n, total) => c.onProgress(`${n} of ${total}`) });
    } catch (e) {
      if (isCancel(e) || c.cancel.aborted || !quiet) throw e;
      log(`Details were not filled in automatically (${llm}: ${e.message}). Use “Fill in details with AI” on the Cast tab once the text model is set up.`);
      return;
    }
    if (JSON.stringify(S.project) !== before) {
      S.assistant.undo.push({ label: "Fill in details", snapshot: before });
      if (S.assistant.undo.length > 10) S.assistant.undo.shift();
    }
    if (r.skipped.length) log(`Nothing to draw, so no design sheet is expected for: ${r.skipped.join(", ")}.`);
    log(r.names.length ? `Details written for ${r.names.join(", ")} (${r.fields} fields). Check them on the Cast and Locations tabs; Undo is on the Assistant tab.` : `${llm} returned no new details.`);
    scheduleSave(); render();
  });
}

async function doBreakdown(method, c) {
  let result, source, fromJson = false;
  // A script written in the JSON format is read as it is, whichever button was pressed: there is
  // nothing for a model to work out, and sending it one would only risk a cut-off or altered copy.
  const asJson = parseJsonScript(S.project.script, { defaultDuration: S.config.video.defaultDuration });
  if (asJson) {
    result = asJson;
    source = "JSON script";
    fromJson = true;
    if (method === "ai") log("This script is already in the JSON format, so it was read as written. No AI was needed.");
  } else if (method === "ai") {
    const p = getProvider(S.config, "llm");
    const lim = P.videoLimits(S.config);
    const text = await p.run({
      system: breakdownSystem({ maxSeconds: lim.max, minSeconds: lim.min }),
      prompt: buildBreakdownPrompt(S.project.script, S.project.cast, S.project.locations),
      json: true,
    }, c || ctx(makeCancel()));
    result = normalizeBreakdown(extractJson(text), { defaultDuration: S.config.video.defaultDuration });
    source = `AI (${p.name})`;
  } else {
    result = { shots: parseScript(S.project.script, { cast: S.project.cast, defaultDuration: S.config.video.defaultDuration }) };
    source = "Rules";
  }
  const { shots } = result;
  if (!shots.length) throw new Error("No shots found in the script");
  if (S.breakdownMode === "replace") {
    S.project.shots = shots;
    C.clearCut(S.project);
    // The score was written for the shots that are gone: only cues the user wrote stay (to be given a shot again).
    if (S.project.score) { S.project.score.cues = Score.cuesOf(S.project).filter((cue) => cue.by === "user"); S.project.score.spotted = false; }
    S.open = new Set([shots[0].id]);
  } else {
    S.project.shots.push(...shots);
  }
  const added = D.syncEntities(S.project, result, { overwrite: fromJson, ttsProvider: S.config.tts.provider });
  if (fromJson && result.look) S.project.look = result.look;
  // The script names its own film: in replace mode its title becomes the story's title.
  if (fromJson && result.title && (S.breakdownMode === "replace" || !S.project.title || S.project.title === "Untitled story")) S.project.title = result.title;
  const extra = [...added.cast, ...added.locations];
  const over = shots.filter((s) => P.shotIssues(S.project, s, S.config).some((i) => i.fix === "split")).length;
  scheduleSave();
  render();
  return `${source} breakdown: ${shots.length} shot(s)${extra.length ? `; new: ${extra.join(", ")}` : ""}${over ? `; ${over} over the clip limit (use “Fit to limits”)` : ""}`;
}

async function doSyncAnimatic() {
  if (!S.folder) throw new Error("Choose a project folder first");
  if (!S.project.shots.length) throw new Error("No shots to sync");
  const n = await P.ensureCards({ project: S.project, config: S.config, io: S.folder });
  if (n) log(`Rendered ${n} placeholder card(s)`);
  const version = (S.project.animaticVersion || 0) + 1;
  const out = await premiere.assembleSequence({
    project: S.project, io: S.folder, config: S.config, log,
    name: `${S.project.title || "Story"} – Animatic v${version}`,
    score: (audioTracks) => Score.prepareScore({ project: S.project, config: S.config, io: S.folder, audioTracks, log }),
  });
  S.project.animaticVersion = version;
  if (S.project.score) S.project.score.placedIn = out.guid || out.name;
  scheduleSave();
  return `Created “${out.name}” (${out.plan.total.toFixed(1)}s)`;
}

/** Adopt the active Premiere sequence as the locked cut. */
async function doReadCut() {
  if (!S.folder) throw new Error("Choose a project folder first");
  const read = await premiere.readSequence();
  const r = C.applyCut(S.project, S.config, S.folder, read);
  scheduleSave();
  return `Locked to “${r.sequence}”: ${r.shots} shot(s), ${r.lines} voice clip(s)` +
    (r.missing.length ? `; not in the cut: ${r.missing.join(", ")}` : "") +
    (r.mutedLines ? `; ${r.mutedLines} line(s) removed in the cut` : "") +
    (r.score && r.score.clips ? `; ${r.score.clips} score clip(s)${r.score.moved ? `, ${r.score.moved} moved by you` : ""}${r.score.removed ? `, ${r.score.removed} removed in the cut` : ""}` : "") +
    (r.otherClips ? `; ${r.otherClips} clip(s) of your own left alone` : "") +
    (r.repeats ? `; ${r.repeats} repeated use(s) ignored` : "");
}

/** Put the selected takes into the locked sequence, in place. */
async function doFillCut() {
  if (!S.project.cut) throw new Error("No locked cut. Use “Read cut” on your edited sequence first.");
  const fill = C.planFill(S.project, S.config);
  if (!fill.ops.length && !C.cutStatus(S.project, S.config).scoreUpdates) {
    // Score clips that have no place in this sequence are worth a word: nothing else would say why they are missing.
    for (const w of Score.planScoreFill(S.project, S.config).warnings) log(`⚠ ${w}`);
    return "The locked sequence already shows the selected takes";
  }
  let scoreFill = null;
  const placed = await premiere.fillSequence({
    story: S.project, io: S.folder, config: S.config, ops: fill.ops, log,
    score: async (read) => (scoreFill = await Score.prepareScoreFill({ project: S.project, config: S.config, io: S.folder, audioTracks: read.audioTracks, items: read.items, log })),
  });
  fill.done();
  if (scoreFill) scoreFill.done();
  scheduleSave();
  return `Updated “${S.project.cut.name}”: ${placed} clip(s) replaced in place`;
}

function shotStart(shot) {
  if (shot.cut) return shot.cut.start;
  const plan = P.planTimeline(S.project, S.config);
  return plan.markers[S.project.shots.indexOf(shot)]?.start || 0;
}

async function preview(file) {
  if (!needFolder()) return;
  const abs = S.folder.abs(file);
  try {
    // Voice clips can play right in the panel where the host allows it; video goes to the Source Monitor.
    if (host.playAudio && /\.(wav|mp3)$/i.test(file)) {
      try { await host.playAudio(abs); return; } catch { /* fall through to the Source Monitor */ }
    }
    await premiere.previewFile(abs);
  } catch (e) {
    log(`Preview failed: ${e.message}`, true);
  }
}

async function runSelfTest() {
  if (!needFolder()) return;
  await job("selftest", "Premiere self-test", async () => {
    const media = { still: "selftest/card.png", audio: "selftest/tone.wav" };
    if (!(await S.folder.exists(media.still))) {
      await S.folder.writeBytes(media.still, renderCard({ index: 0, total: 0, title: "Self-test", duration: 2, characters: ["Tester"], location: "Premiere", action: "Checks every Premiere call the plugin uses." }, { width: S.config.video.width, height: S.config.video.height }));
    }
    if (!(await S.folder.exists(media.audio))) {
      const pcm = new Uint8Array(24000 * 2);
      const dv = new DataView(pcm.buffer);
      for (let i = 0; i < 24000; i++) dv.setInt16(i * 2, Math.round(Math.sin(i / 24000 * 2 * Math.PI * 440) * 6000), true);
      await S.folder.writeBytes(media.audio, pcmToWav(pcm, 24000));
    }
    const steps = await premiere.selfTest({ io: S.folder, config: S.config, media, log });
    steps.push(await probeImage(host.fileUrl(S.folder.abs(media.still))));
    const f = host.features();
    steps.push({ step: "Host features", ok: true, detail: Object.entries(f).map(([k, v]) => `${k}: ${v ? "yes" : "no"}`).join(", ") });
    log(`✓ Host features: ${steps[steps.length - 1].detail}`);
    const report = { at: new Date().toISOString(), host: host.info(), features: host.features(), steps };
    await S.folder.writeText("diagnostics.json", JSON.stringify(report, null, 2));
    const failed = steps.filter((s) => !s.ok);
    log(failed.length ? `Self-test: ${failed.length} of ${steps.length} step(s) failed. See diagnostics.json in the project folder.` : `Self-test: all ${steps.length} steps passed. Report saved to diagnostics.json.`, failed.length > 0);
    S.tab = "log";
  });
}

/** Does an <img> pointed at a file: URL actually load in this host? */
function probeImage(url) {
  return new Promise((resolve) => {
    const step = "Image preview (file: URL)";
    let done = false;
    const finish = (ok, detail) => { if (done) return; done = true; log(`${ok ? "✓" : "✖"} ${step}: ${detail}`); resolve({ step, ok, detail }); };
    try {
      const img = document.createElement("img");
      img.addEventListener("load", () => finish(true, "loaded"));
      img.addEventListener("error", () => { S.thumbMode = "data"; finish(false, "not displayed; using embedded previews instead"); });
      img.src = url;
      setTimeout(() => finish(true, "no load event reported (if previews look blank, set ui.thumbnails to \"data\")"), 2500);
    } catch (e) {
      finish(false, e.message);
    }
  });
}

/* ---------------- actions ---------------- */

const actions = {
  tab: (el) => { S.tab = el.dataset.tab; render(); },

  /** Another story at the same time: the next free story panel (AI Storyboard 2 to 4) opens. */
  /** A new story made in this panel: its folder beside this one's; it opens on the chat, where the assistant sets it up. */
  async makeStory() {
    const name = String(S.newStoryName || "").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
    if (!name) return log("Give the new story a name.", true);
    if (!io.makeStory) return log("Making a story here needs the extension for Premiere 25.5 and older: choose an empty folder instead.", true);
    const about = String(S.newStoryAbout || "").trim();
    const story = { ...P.newProject(name), title: name, pendingChat: { text: about ? `I'm starting a new story, “${name}”: ${about.slice(0, 2000)}` : `I'm starting a new story, “${name}”. Help me set it up.` } };
    const made = io.makeStory({ near: S.folder ? S.folder.rootPath : "", name, story });
    if (made.error) return log(made.error, true);
    S.newStoryOpen = false; S.newStoryName = ""; S.newStoryAbout = "";
    if ((await openFolder(io.folderIO(made.folder))) === false) return;
    log(`New story “${name}” in ${made.folder}.`);
  },
  cancelNewStory() { S.newStoryOpen = false; render(); },
  newStoryPanel() {
    if (!host.openStoryPanel) return log("Story panels need the extension for Premiere 25.5 and older.", true);
    const open = io.openPanels ? io.openPanels() : [];
    const n = host.openStoryPanel(open);
    log(n ? `AI Storyboard ${n} is opening: choose its story there (Choose folder). Dock it beside this one; each panel has its own story, jobs and log.` : "All four story panels are open already (Window → Extensions → AI Storyboard 2 to 4).", !n);
  },
  async chooseFolder() {
    const f = await io.pickProjectFolder();
    if (!f) return;
    if ((await openFolder(f)) === false) return;
    // The folder chosen by hand is this Premiere project's story from now on.
    if (S.premiereProject && io.linkProject) {
      await io.linkProject(S.premiereProject, f);
      log(`This folder is now the story of the Premiere project “${S.premiereProjectName || S.premiereProject}”: it opens by itself whenever that project is open.`);
    }
  },

  async breakdown(el) {
    const method = el.dataset.method;
    if (!S.project.script.trim()) return log("Write or paste a script first", true);
    if (S.breakdownMode === "replace" && hasMedia(S.project.shots) && el.dataset.confirm !== "1") {
      el.dataset.confirm = "1";
      el.textContent = `Replace ${S.project.shots.length} shots and detach their media?`;
      return;
    }
    const ok = await job("breakdown", method === "ai" ? "AI breakdown" : "Breakdown", async (c) => {
      log(await doBreakdown(method, c));
      S.tab = "shots";
    });
    // The script says who is in the story; the text model works out what they look like, then stages each shot.
    if (ok) {
      S.detailsRun = runFillDetails(true);
      Promise.resolve(S.detailsRun).then(() => { if (S.config.image.staging !== false) runStaging(null, { quiet: true }); });
    }
  },
  /** Stage one shot again (or for the first time) with the text model. */
  stageShot(el) {
    const shot = shotById(el.dataset.shot);
    if (shot) runStaging([shot], { force: true });
  },
  fillDetails() {
    runFillDetails(false);
  },
  /** Write the story out in the JSON script format, next to the project file. */
  async saveJsonScript() {
    if (!needFolder()) return;
    if (!S.project.shots.length) return log("There are no shots to save yet: break down a script first.", true);
    const json = toJsonScript(S.project, { ttsProvider: S.config.tts.provider });
    await S.folder.writeText("script.json", JSON.stringify(json, null, 2));
    log(`Saved the story as ${S.folder.abs("script.json")} (${json.shots.length} shots, ${json.characters.length} characters, ${json.locations.length} locations). Edit it and paste it into the Script tab to load it back.`);
  },

  /* shots */
  toggleShot(el) {
    const id = el.dataset.shot;
    if (S.open.has(id)) S.open.delete(id); else S.open.add(id);
    render();
  },
  expandAll() { S.open = new Set(S.project.shots.map((s) => s.id)); S.closedScenes.clear(); render(); },
  /** Show one version of the film: the takes of one image model, in every shot. */
  useVersion(el) {
    const model = el.dataset.model;
    const r = P.useVersion(S.project, model, el.dataset.look === undefined ? undefined : el.dataset.look);
    const name = el.dataset.name || (IMAGE_MODELS[model] ? IMAGE_MODELS[model].label : model);
    log(`Showing the ${name} version: ${r.shots} shot(s) with its picture${r.videos < r.shots ? `, ${r.videos} of them with a video made from it (Make film animates the rest)` : " and video"}${r.without ? `; ${r.without} shot(s) have no picture by it and keep what they show` : ""}. Sync puts this version on the timeline as a new sequence.`);
    scheduleSave(); render();
  },
  /** A new version of the film: every shot drawn again with the image model chosen now, then animated and put on the timeline. */
  async newVersion(el) {
    if (!needFolder() || S.jobs.has("film")) return;
    const shots = S.project.shots;
    if (!shots.length) return log("There are no shots yet.", true);
    const iw = S.config.image.provider === "comfyui" ? W.imageWorkflows(S.config.image.providers.comfyui) : null;
    const model = iw ? IMAGE_MODELS[iw.refsModel || iw.textModel] : null;
    if (el.dataset.confirm !== "1") {
      el.dataset.confirm = "1";
      el.textContent = `Draw all ${shots.length} shots again${model ? ` with ${model.label}` : ""}? Click again`;
      return;
    }
    const epoch = S.stopEpoch;
    log(`New version${model ? ` with ${model.label}` : ""}: ${shots.length} picture(s), each added to its shot's takes and shown. What you have stays: the earlier pictures and videos are in the takes${S.project.cut ? "" : ", the earlier sequence in Premiere"}.`);
    if (S.project.cut) log("This story is locked to a cut, so the new version is put into that sequence in place of the clips there. To keep both on the timeline, duplicate the sequence in Premiere first, or press Unlock so that a new sequence is built.", true);
    const r = await runItems("image", shots.map((shot) => ({ shot })), 1, false);
    if (epoch !== S.stopEpoch || r.stopped) return log(`New version stopped: ${r.done}/${shots.length} picture(s) drawn. The shots drawn so far show the new picture; “Versions” on the Shots tab switches back.`);
    if (r.done < shots.length) log(`${shots.length - r.done} picture(s) of the new version failed; those shots keep the picture they had.`, true);
    // The new pictures have no video yet: Make film animates them and builds the new sequence.
    await runFilm();
  },
  /** The Shots tab: one list of shots, or the shots under their scenes. */
  shotList(el) {
    S.config.ui.shotList = el.dataset.mode === "scene" ? "scene" : "shot";
    scheduleConfigSave(); render();
  },
  toggleScene(el) {
    const id = el.dataset.scene;
    if (S.closedScenes.has(id)) S.closedScenes.delete(id); else S.closedScenes.add(id);
    render();
  },
  collapseAll() { S.open.clear(); render(); },
  addShot(el) {
    const s = newShot(`Shot ${S.project.shots.length + 1}`);
    s.duration = S.config.video.defaultDuration;
    const after = el && el.dataset.shot ? shotById(el.dataset.shot) : null;
    if (after) Object.assign(s, { characters: after.characters.slice(), location: after.location, time: after.time });
    S.project.shots.splice(after ? S.project.shots.indexOf(after) + 1 : S.project.shots.length, 0, s);
    S.open.add(s.id);
    scheduleSave(); render();
  },
  duplicateShot(el) {
    const src = shotById(el.dataset.shot);
    if (!src) return;
    const s = newShot(`${src.title} (copy)`);
    for (const k of ["characters", "location", "time", "framing", "description", "imagePrompt", "motionPrompt", "duration", "videoMode"]) {
      s[k] = Array.isArray(src[k]) ? src[k].slice() : src[k];
    }
    s.lines = src.lines.map((l) => Object.assign(newLine(l.speaker, l.text, l.direction), { voice: l.voice }));
    S.project.shots.splice(S.project.shots.indexOf(src) + 1, 0, s);
    S.open.add(s.id);
    scheduleSave(); render();
  },
  delShot(el) {
    const shot = shotById(el.dataset.shot);
    if (!shot) return;
    if (el.dataset.confirm !== "1" && el.dataset.sure !== "1") { el.dataset.confirm = "1"; el.textContent = "Delete?"; return; }
    if (shot.altOf) { // a cut's own version: the cut plays the shared shot again
      const cut = cutById(shot.altCut);
      if (cut) for (const key of ["versions", "parked"]) for (const [k, v] of Object.entries(cut[key] || {})) if (v === shot.id) delete cut[key][k];
      S.project.alts = Alts.altsOf(S.project).filter((a) => a !== shot);
      log(`${cut ? `“${cut.name}”` : "The cut"} plays the shared shot again; its own version is deleted.`);
      scheduleSave(); render();
      return;
    }
    S.project.shots.splice(S.project.shots.indexOf(shot), 1);
    Cuts.updateCuts(S.project); Alts.pruneAlts(S.project);
    scheduleSave(); render();
  },
  moveShot(el) {
    const shots = S.project.shots;
    const i = shots.findIndex((s) => s.id === el.dataset.shot);
    const j = i + Number(el.dataset.dir);
    if (i < 0 || j < 0 || j >= shots.length) return;
    [shots[i], shots[j]] = [shots[j], shots[i]];
    scheduleSave(); render();
  },
  reseed(el) {
    const shot = shotById(el.dataset.shot);
    if (shot) { shot.seed = P.randomSeed(); scheduleSave(); render(); }
  },
  fitShot(el) {
    const shot = shotById(el.dataset.shot);
    if (!shot) return;
    const parts = P.splitShot(S.project, shot, S.config);
    for (const p of parts) S.open.add(p.id);
    log(parts.length > 1 ? `Split “${shot.title}” into ${parts.length} shots` : `“${shot.title}” already fits`);
    scheduleSave(); render();
  },
  fitAll() {
    let made = 0;
    for (const shot of S.project.shots.slice()) {
      if (P.shotIssues(S.project, shot, S.config).some((i) => i.fix === "split")) made += P.splitShot(S.project, shot, S.config).length - 1;
    }
    log(made ? `Added ${made} shot(s) to fit model limits` : "Every shot already fits the model limits");
    scheduleSave(); render();
  },
  addLine(el) {
    const shot = shotById(el.dataset.shot);
    if (!shot) return;
    shot.lines.push(newLine(shot.lines[shot.lines.length - 1]?.speaker || P.NARRATOR, ""));
    scheduleSave(); render();
  },
  delLine(el) {
    const shot = shotById(el.dataset.shot);
    if (!shot) return;
    shot.lines = shot.lines.filter((l) => l.id !== el.dataset.line);
    scheduleSave(); render();
  },

  /* generation */
  genLine(el) {
    if (!needFolder()) return;
    const shot = shotById(el.dataset.shot);
    const line = lineById(shot, el.dataset.line);
    if (line) runLine(shot, line);
  },
  genShotAudio(el) {
    if (!needFolder()) return;
    const shot = shotById(el.dataset.shot);
    if (shot) runItems("tts", shot.lines.filter((l) => l.text.trim()).map((line) => ({ shot, line })));
  },
  async genImage(el) {
    if (!needFolder()) return;
    const s = shotById(el.dataset.shot);
    if (!s) return;
    const epoch = S.stopEpoch;
    await ensureStaged([s]);
    if (epoch !== S.stopEpoch) return;
    await runImage(s, Number(el.dataset.takes) || 1);
    if (epoch === S.stopEpoch && QA.needsCheck(S.project, S.config, s)) await runChecks([s], { quiet: true });
  },
  /* issues: what is wrong with a shot's picture, logged, checked for after generation and corrected */
  logIssue(el) { return logIssue(el, false); },
  logFixIssue(el) { return logIssue(el, true); },
  closeIssue(el) {
    const i = QA.allIssues(S.project, S.config).find((x) => x.id === el.dataset.issue);
    if (!i) return;
    const real = i.scope === "always" ? (S.config.qa.always || []).find((x) => x.id === i.id) : i;
    real.closed = !real.closed;
    if (i.scope === "always") scheduleConfigSave(); else scheduleSave();
    render();
  },
  delIssue(el) {
    const id = el.dataset.issue;
    if (Array.isArray(S.project.issues)) S.project.issues = S.project.issues.filter((x) => x.id !== id);
    if (S.config.qa && Array.isArray(S.config.qa.always) && S.config.qa.always.some((x) => x.id === id)) { S.config.qa.always = S.config.qa.always.filter((x) => x.id !== id); scheduleConfigSave(); }
    scheduleSave(); render();
  },
  checkShot(el) {
    const s = shotById(el.dataset.shot);
    if (!s || !needFolder()) return;
    if (s.image && s.image.qa) delete s.image.qa; // checked again, whatever was said before
    return runChecks([s]);
  },
  checkAll() {
    if (!needFolder()) return;
    const todo = S.project.shots.filter((s) => QA.needsCheck(S.project, S.config, s));
    if (!todo.length) return log("Every picture has been checked for the issues logged so far.");
    return runChecks(todo);
  },
  animate(el) { if (needFolder()) { const s = shotById(el.dataset.shot); if (s) runVideo(s, Number(el.dataset.takes) || 1); } },
  /* pictures and sounds of the user's own (from the PC, or sent from the phone: data-file) */
  async ownImage(el) {
    if (!needFolder()) return;
    const shot = shotById(el.dataset.shot);
    if (!shot) return;
    const own = await ownFile(el, "image");
    if (!own) return;
    const t = P.addOwnImage(S.project, shot, S.config, own.file, { name: own.name });
    log(`Shot ${S.project.shots.indexOf(shot) + 1}: your picture (${own.name}) is take v${t.version}. It is kept as it is; Animate makes the video from it.`);
    scheduleSave(); render();
  },
  async ownLine(el) {
    if (!needFolder()) return;
    const shot = shotById(el.dataset.shot), line = lineById(shot, el.dataset.line);
    if (!line) return;
    const own = await ownFile(el, "audio");
    if (!own) return;
    const t = P.addOwnLineAudio(S.project, line, S.config, own.file, { bytes: own.bytes, duration: own.duration, name: own.name });
    log(`${line.speaker || "Line"}: your recording (${own.name}${t.duration ? `, ${t.duration.toFixed(1)}s` : ""}) is take v${t.version}.${extOf(own.file) === "wav" ? "" : " It is not a WAV, so a voice-driven video cannot follow it: send it as a WAV for that."}`, extOf(own.file) !== "wav");
    scheduleSave(); render();
  },
  async ownSound(el) {
    if (!needFolder()) return;
    const shot = shotById(el.dataset.shot);
    if (!shot) return;
    const own = await ownFile(el, "audio");
    if (!own) return;
    const cue = Score.newCue("sfx", { title: String(own.name).replace(/\.[^.]*$/, "").slice(0, 40) || "My sound", shot: shot.id, toShot: shot.id, at: 0, by: "user" });
    const t = Score.addOwnCueAudio(cue, own.file, { bytes: own.bytes, duration: own.duration, name: own.name });
    cue.seconds = Math.round(Math.min(60, Math.max(0.3, t.duration || 2)) * 10) / 10;
    Score.ensureScore(S.project).cues.push(cue);
    log(`Your sound (${own.name}) is placed at the start of shot ${S.project.shots.indexOf(shot) + 1}. Move it on the Score tab (shot, seconds in, level).`);
    scheduleSave(); render();
  },
  /** A song or score of the user's own: a music cue from this shot (or the shots selected, or the first) to the end of the film; it ends where the song ends. */
  async ownMusic(el) {
    if (!needFolder()) return;
    const cutId = el.dataset.cut || "", view = scoreView(cutId);
    const shots = view.shots, sel = S.selection.map(shotById).filter((x) => x && shots.includes(x));
    const first = shotById(el.dataset.shot) || sel[0] || shots[0];
    if (!first) return log("Add or break down shots first: music is placed over shots.", true);
    const last = sel.length > 1 ? sel[sel.length - 1] : shots[shots.length - 1];
    const own = await ownFile(el, "audio");
    if (!own) return;
    const cue = Score.newCue("music", { title: String(own.name).replace(/\.[^.]*$/, "").slice(0, 40) || "My music", shot: first.id, toShot: last.id, at: 0, from: 0, by: "user" });
    const t = Score.addOwnCueAudio(cue, own.file, { bytes: own.bytes, duration: own.duration, name: own.name });
    Score.ensureScore(view).cues.push(cue);
    // Its level and volume moves are set by the text model as well, when there is one.
    if (S.config.score.autoMix !== false && S.config.llm.provider !== "none") setTimeout(() => runMix({ only: [cue.id], quiet: true, cutId }), 0);
    const beat = Score.beatOf(t, S.config.score);
    log(`Your music (${own.name}${t.duration ? `, ${Math.floor(t.duration / 60)}:${String(Math.round(t.duration % 60)).padStart(2, "0")}` : ""}) plays from shot ${shots.indexOf(first) + 1} until it ends or shot ${shots.indexOf(last) + 1} is over.${beat ? ` Its beat is ${beat.bpm.toFixed(1)} bpm: changes and hits are placed on it.` : ""} On the Score tab choose its shots, where in the song it starts and whether it is sung (it then gives way under dialogue); the next Sync places it.${extOf(own.file) === "wav" ? "" : " It is not a WAV, so it is placed as it is, from its start: send it as a WAV to trim, fade and beat-match it."}`);
    scheduleSave(); render();
  },
  separateStems(el) { if (!needFolder()) return; const cue = cueById(el.dataset.cue); if (cue) return runStems(cue); },
  /** A cue's take replaced by a file of the user's own. */
  async ownCueAudio(el) {
    if (!needFolder()) return;
    const cue = cueById(el.dataset.cue);
    if (!cue) return;
    const own = await ownFile(el, "audio");
    if (!own) return;
    const t = Score.addOwnCueAudio(cue, own.file, { bytes: own.bytes, duration: own.duration, name: own.name, sung: !!(cue.audio && cue.audio.sung) });
    if (cue.kind === "sfx" && t.duration) cue.seconds = Math.round(Math.min(60, Math.max(0.3, t.duration)) * 10) / 10;
    cue.by = "user";
    log(`${cue.title || Score.KINDS[cue.kind].label}: your file (${own.name}) is take v${t.version}.`);
    scheduleSave(); render();
  },
  /* the JSON a shot's picture or video is made from: shown, copied, changed and made into a take */
  toggleJson(el) {
    const k = `${el.dataset.shot}:${el.dataset.kind === "video" ? "video" : "image"}`;
    if (S.json[k]) delete S.json[k]; else S.json[k] = { draft: null, workflow: "" };
    render();
  },
  resetJson(el) {
    const st = S.json[`${el.dataset.shot}:${el.dataset.kind}`];
    if (st) { st.draft = null; st.workflow = ""; }
    render();
  },
  async copyJson(el) {
    const area = document.getElementById(el.dataset.target);
    if (!area) return;
    const ok = await copyText(area.value, area);
    log(ok ? "Copied." : "The text is selected: press Ctrl+C (Cmd+C) to copy it.", !ok);
  },
  jsonTake(el) {
    if (!needFolder()) return;
    const shot = shotById(el.dataset.shot), kind = el.dataset.kind === "video" ? "video" : "image";
    if (!shot) return;
    const custom = jsonFor(shot, kind);
    if (!custom) return;
    if (kind === "image") return runImage(shot, 1, false, { custom });
    return runVideo(shot, 1, null, false, { custom });
  },
  /** The ComfyUI workflow itself, filled in as it would be queued (its pictures uploaded to ComfyUI), shown and kept in json/. */
  comfyJson(el) {
    if (!needFolder()) return;
    const shot = shotById(el.dataset.shot), kind = el.dataset.kind === "video" ? "video" : "image";
    if (!shot) return;
    const custom = jsonFor(shot, kind);
    if (!custom) return;
    const st = S.json[`${shot.id}:${kind}`] || (S.json[`${shot.id}:${kind}`] = { draft: null, workflow: "" });
    return job(`wf:${shot.id}:${kind}`, `ComfyUI workflow: ${shot.title || "shot"} (${kind === "image" ? "picture" : "video"})`, async (c) => {
      const args = { project: S.project, shot, config: S.config, io: S.folder, ctx: c, custom, dryRun: true };
      const out = kind === "image" ? await P.generateShotImage(args) : await P.animateShot(args);
      st.workflow = JSON.stringify(out.workflow, null, 2);
      const file = `json/${P.shotNo(S.project, shot)}_${kind === "image" ? "picture" : "video"}_workflow.json`;
      await S.folder.writeBytes(file, new TextEncoder().encode(st.workflow));
      log(`The ${kind === "image" ? "picture" : "video"} workflow of shot ${S.project.shots.indexOf(shot) + 1} is filled in, its files uploaded to ComfyUI, and kept as ${file}: open or drop it in ComfyUI to run it there.`);
    });
  },
  batchTts() { return runBatch("tts"); },
  batchImage() { return runBatch("image"); },
  batchVideo() { return runBatch("video"); },
  /** Install the node pack of the chosen upscaler through ComfyUI-Manager; ComfyUI restarts. */
  installUpscaler() {
    const u = P.upscaleCfg(S.config);
    const model = UPSCALE_MODELS[u.model];
    if (!model || !model.pack) return;
    return job("nodepack", `Installing ${model.pack.name}`, async (c) => {
      const r = await NodePacks.installPack({ comfy: c.comfy, pack: model.pack, node: model.node, cancel: c.cancel, onProgress: c.onProgress, log });
      S.upNodes[u.model] = true;
      log(r.already ? `${model.pack.name} is already in ComfyUI.` : `${model.pack.name} is installed and ComfyUI is running again. ${model.label} is ready.`);
    }).then((ok) => { if (!ok) delete S.upNodes[u.model]; render(); return ok; });
  },
  batchUpscale() {
    if (!P.upscaleCfg(S.config).on) return log("Upscaling is switched off. Switch it on under Publish, Video (“Upscale the clips ×2”).", true);
    return runBatch("upscale");
  },
  batchScore(el) { return runScoreBatch((el && el.dataset && el.dataset.cut) || ""); },
  makeFilm() { return runFilm(); },
  /** Everything one scene needs: the scene is the one this shot is in. */
  makeScene(el) {
    const shot = shotById(el.dataset.shot);
    const sc = shot && P.scenesOf(S.project).find((x) => x.shots.includes(shot));
    if (sc) return runFilm({ label: `Make scene ${sc.n}`, shots: sc.shots.slice() });
  },
  coverScene(el) {
    const shot = shotById(el.dataset.shot);
    const sc = shot && P.scenesOf(S.project).find((x) => x.shots.includes(shot));
    if (!sc || !needFolder() || !coverAsk(el, [sc])) return;
    return runCover([sc]);
  },
  coverAll(el) {
    if (!needFolder()) return;
    // Scenes not covered yet, leaving out title cards.
    const scenes = P.scenesOf(S.project).filter((sc) => !Coverage.isCovered(sc) && sc.shots.some((s) => !D.isTitleCard(S.project, s)));
    if (!scenes.length) return log("Every scene is covered already. Cover a scene again from its own button (By scene).");
    if (!coverAsk(el, scenes)) return;
    return runCover(scenes);
  },
  makeShot(el) {
    const shot = shotById(el.dataset.shot);
    if (shot) return runFilm({ label: `Make shot ${shotNumber(shot)}`, shots: [shot] });
  },
  /** Spot the film. With cues already there it asks once more: the ones the text model wrote are written again. */
  spotScore(el) {
    const cutId = el.dataset.cut || "";
    const written = Score.cuesOf(scoreView(cutId)).filter((c) => c.by !== "user");
    if (written.length && el.dataset.confirm !== "1") {
      el.dataset.confirm = "1";
      el.textContent = `Write ${written.length} cue${written.length === 1 ? "" : "s"} again? Click again`;
      return;
    }
    runSpotting({ replace: true, cutId });
  },
  genCue(el) {
    if (!needFolder()) return;
    const cue = cueById(el.dataset.cue);
    if (cue) runCue(cue, Number(el.dataset.takes) || 1);
  },
  addCue(el) {
    const kind = Score.KINDS[el.dataset.kind] ? el.dataset.kind : "sfx";
    const view = scoreView(el.dataset.cut || "");
    const sel = S.selection.map(shotById).filter((x) => x && view.shots.includes(x));
    const first = sel[0] || view.shots[0];
    if (!first) return log("Add or break down shots first: a cue belongs to a shot.", true);
    const last = kind === "sfx" ? null : sel.length ? sel[sel.length - 1] : view.shots[view.shots.length - 1];
    Score.ensureScore(view).cues.push(Score.newCue(kind, { shot: first.id, toShot: last ? last.id : "", by: "user" }));
    scheduleSave(); render();
  },
  /** A moment inside a music cue that the music should land on: at the playhead's shot when one is selected. */
  addHit(el) {
    const { cue, view } = cueHome(el.dataset.cue);
    if (!cue) return;
    const shots = view.shots, from = shots.findIndex((s) => s.id === cue.shot), to = Math.max(from, shots.findIndex((s) => s.id === cue.toShot));
    const picked = S.selection.map(shotById).find((s) => s && shots.indexOf(s) >= from && shots.indexOf(s) <= to);
    const shot = picked || shots[Math.min(to, from + ((cue.hits || []).length ? 1 : 0))] || shots[from];
    if (!shot) return;
    (cue.hits = cue.hits || []).push({ shot: shot.id, at: shot.id === cue.shot ? (Number(cue.at) || 0) + 2 : 0, note: "" });
    cue.by = "user";
    scheduleSave(); render();
  },
  mixScore(el) { const cutId = (el && el.dataset && el.dataset.cut) || ""; if (!scoreView(cutId).shots.length) return log("There are no shots to mix the score over yet.", true); return runMix({ cutId }); },
  /** A volume move inside a cue: at the selected shot when it is one of the cue's, else a little after the start. */
  addRide(el) {
    const { cue, view } = cueHome(el.dataset.cue);
    if (!cue) return;
    const shots = view.shots, from = shots.findIndex((x) => x.id === cue.shot), to = Math.max(from, shots.findIndex((x) => x.id === (cue.toShot || cue.shot)));
    const picked = S.selection.map(shotById).find((x) => x && shots.indexOf(x) >= from && shots.indexOf(x) <= to);
    const shot = picked || shots[Math.min(to, from + 1)] || shots[from];
    if (!shot) return;
    (cue.rides = cue.rides || []).push({ shot: shot.id, at: 0, db: 4, over: 2, note: "" });
    cue.mixBy = "user";
    scheduleSave(); render();
  },
  delRide(el) {
    const cue = cueById(el.dataset.cue);
    if (!cue || !cue.rides) return;
    cue.rides.splice(Number(el.dataset.idx), 1);
    cue.mixBy = "user";
    scheduleSave(); render();
  },
  /* cuts: other versions of the film from the same shots */
  addCut(el) {
    const sel = el.dataset.from === "selection" ? S.selection.map(shotById).filter(Boolean) : null;
    if (sel && !sel.length) return log("Select the shots for the cut in the timeline strip (or on the Shots tab) first.", true);
    const cut = Cuts.newCut(S.project, { shots: sel ? S.project.shots.filter((x) => sel.includes(x)).map((x) => x.id) : null });
    Cuts.ensureCuts(S.project).push(cut);
    S.cutTab = cut.id;
    log(`${cut.name}: ${n1(cut.shots.length, "shot")}. Name it, arrange its shots, and give it its own score on its tab.`);
    scheduleSave(); render();
  },
  dupCut(el) {
    const c0 = cutById(el.dataset.cut);
    if (!c0) return;
    const copy = Cuts.copyCut(S.project, c0);
    const list = Cuts.ensureCuts(S.project);
    list.splice(list.indexOf(c0) + 1, 0, copy);
    S.cutTab = copy.id;
    scheduleSave(); render();
  },
  delCut(el) {
    if (el.dataset.confirm !== "1") { el.dataset.confirm = "1"; el.textContent = "Delete?"; return; }
    S.project.cuts = Cuts.cutsOf(S.project).filter((c) => c.id !== el.dataset.cut);
    scheduleSave(); render();
  },
  cutDrop(el) {
    const cut = cutById(el.dataset.cut);
    if (!cut) return;
    cut.shots = cut.shots.filter((id) => id !== el.dataset.shot);
    scheduleSave(); render();
  },
  cutMove(el) {
    const cut = cutById(el.dataset.cut);
    if (!cut) return;
    const i = cut.shots.indexOf(el.dataset.shot), j = i + Number(el.dataset.dir);
    if (i < 0 || j < 0 || j >= cut.shots.length) return;
    [cut.shots[i], cut.shots[j]] = [cut.shots[j], cut.shots[i]];
    scheduleSave(); render();
  },
  cutTab(el) { S.cutTab = el.dataset.cut || ""; render(); },
  /* music video mode: a song of the user's own becomes the film */
  async mvSong(el) {
    if (!needFolder()) return;
    const own = await ownFile(el, "audio");
    if (!own) return;
    const mv = MV.ensureMusicVideo(S.project);
    const old = MV.songCue(S.project);
    if (old) Score.ensureScore(S.project).cues = Score.cuesOf(S.project).filter((c) => c !== old);
    const cue = Score.newCue("music", { title: String(own.name).replace(/\.[^.]*$/, "").slice(0, 40) || "My song", shot: "", toShot: "", at: 0, from: 0, gain: 12, by: "user", mixBy: "user", mv: true });
    const t = Score.addOwnCueAudio(cue, own.file, { bytes: own.bytes, duration: own.duration, name: own.name, sung: true });
    Score.ensureScore(S.project).cues.push(cue);
    S.project.score.spotted = true; // the song is the score
    Object.assign(mv, { on: true, cue: cue.id });
    if (!mv.singer) { const lead = S.project.cast.find((e) => e.name !== P.NARRATOR); mv.singer = lead ? lead.name : "Singer"; }
    log(`Your song (${own.name}${t.duration ? `, ${fmtTime(t.duration)}` : ""}) is the music video's.${Score.beatOf(t, S.config.score) ? ` Its beat is ${Score.beatOf(t, S.config.score).bpm.toFixed(1)} bpm: shots are cut on its bars.` : ""} Its vocals are isolated next, so the singer's mouth can follow them; then “Cut the song into shots”.`);
    scheduleSave(); render();
    if (host.separateStems && extOf(own.file) === "wav") await runStems(cue);
    else if (!host.separateStems) log("Isolating the vocals needs the extension for Premiere 25.5 and older: until then the mouths follow the whole song.", true);
  },
  /** A song of your own as a music video of its own, in a new story panel (this story stays as it is). */
  async mvNewStory(el) {
    if (!needFolder()) return;
    const own = await ownFile(el, "audio");
    if (!own) return;
    const r = startStoryPanel({ song: { file: own.file, name: own.name } });
    log(typeof r === "string" ? r : r.message, typeof r === "string");
  },
  mvSeparate() { const cue = MV.songCue(S.project); if (cue && needFolder()) return runStems(cue); },
  async mvShots(el) {
    if (!needFolder()) return;
    const cue = MV.songCue(S.project);
    if (!cue || !cue.audio) return log("Add your song first.", true);
    if (S.project.shots.length && el.dataset.confirm !== "1") { el.dataset.confirm = "1"; el.textContent = `Replace the ${n1(S.project.shots.length, "shot")}? Click again`; return; }
    return job("mvshots", "Cutting the song into shots", async (c) => {
      const take = cue.audio;
      let env = null;
      const file = MV.driveFile(S.project);
      c.onProgress("listening for the singing…");
      try { const a = Audio.decodeAudio(await S.folder.readBytes(file)); if (a) env = MV.vocalEnvelope(a); } catch { env = null; }
      const { max } = P.videoLimits(S.config);
      const shots = MV.songShots(S.project, S.config, { duration: Number(take.duration) || 0, beat: Score.beatOf(take, S.config.score), env, max: Number.isFinite(max) ? max : 10, fps: P.fpsOf(S.config) });
      if (!shots.length) throw new Error("The song is too short, or its length is not known (add it again as a WAV)");
      C.clearCut(S.project);
      S.project.shots = shots;
      D.syncEntities(S.project);
      Object.assign(cue, { shot: shots[0].id, toShot: shots[shots.length - 1].id, at: 0, from: shots[0].mv.start });
      S.open = new Set([shots[0].id]);
      const sung = shots.filter((s) => s.mv.sings).length;
      log(`The song is cut into ${n1(shots.length, "shot")} (${sung} with singing: voice-driven from ${take.stems ? "the isolated vocals" : "the song"}). Write what each shows on the Shots tab, or press “Write the pictures with AI”; then Make film.`);
      scheduleSave();
    });
  },
  mvWrite() {
    if (!S.project.shots.some((s) => s.mv)) return log("Cut the song into shots first.", true);
    return job("mvwrite", `Writing the music video's pictures with ${S.config.llm.provider}`, async (c) => {
      const before = JSON.stringify(S.project);
      const n = await MV.writeVisuals({ project: S.project, config: S.config, ctx: c });
      D.syncEntities(S.project);
      S.assistant.undo.push({ label: "Write the music video's pictures", snapshot: before });
      log(`${n1(n, "shot")} written: places, people, what is seen and how it moves. Change any of it on the Shots tab; Undo is on the Assistant tab.`);
      scheduleSave();
    });
  },
  mvOff(el) {
    if (el.dataset.confirm !== "1") { el.dataset.confirm = "1"; el.textContent = "Leave music video mode? Click again"; return; }
    const mv = MV.ensureMusicVideo(S.project);
    mv.on = false;
    for (const s of S.project.shots) delete s.mv;
    log("Music video mode is off: the shots are ordinary shots now (their lines and lengths are theirs). The song stays on the Score tab.");
    scheduleSave(); render();
  },
  /** Open or close the editor of a cut's own version of a shot. */
  editVersion(el) {
    const id = el.dataset.alt;
    if (!id) return;
    if (S.altOpen.has(id)) S.altOpen.delete(id); else S.altOpen.add(id);
    render();
  },
  /** The film's score, fitted to this cut's shots, as the start of the cut's own score. */
  cutScoreFromFilm(el) {
    const cut = cutById(el.dataset.cut);
    if (!cut) return;
    const had = Score.cuesOf(cut).length;
    if (had && el.dataset.confirm !== "1") { el.dataset.confirm = "1"; el.textContent = `Replace its ${n1(had, "cue")}? Click again`; return; }
    const cues = Cuts.cutCues(S.project, cut);
    Cuts.ensureCutScore(cut).cues = cues;
    cut.score.spotted = true;
    log(cues.length ? `“${cut.name}” starts from the film's score: ${n1(cues.length, "cue")} over the shots it keeps, with the film's takes. Change them, add your own, or make new takes for this cut.` : `The film's score has nothing over the shots of “${cut.name}”.`);
    scheduleSave(); render();
  },
  toggleTrim(el) {
    const k = `${el.dataset.cut}:${el.dataset.shot}`;
    if (S.trimOpen.has(k)) S.trimOpen.delete(k); else S.trimOpen.add(k);
    render();
  },
  /** In or out where the player is (the phone sends its time: data-t). */
  cutSetIn(el) { return setTrimAt(el, "in"); },
  /** In or out dragged on the bar: data-which, data-t. */
  cutTrimTo(el) { return setTrimAt(el, el.dataset.which === "out" ? "out" : "in"); },
  cutSetOut(el) { return setTrimAt(el, "out"); },
  trimNudge(el) {
    const v = trimPlayer(el);
    if (v) { v.pause(); v.currentTime = Math.max(0, v.currentTime + Number(el.dataset.d) / P.fpsOf(S.config)); }
  },
  trimPreview(el) {
    const v = trimPlayer(el), box = el.closest && el.closest(".trimedit");
    if (!v || !box) return;
    const a = Number(box.dataset.in) || 0, b = Number(box.dataset.out) || v.duration;
    v.currentTime = a;
    const stop = () => { if (v.currentTime >= b - 0.02) { v.pause(); v.removeEventListener("timeupdate", stop); } };
    v.addEventListener("timeupdate", stop);
    const p = v.play(); if (p && p.catch) p.catch(() => {});
  },
  async trimInPremiere(el) {
    const cut = cutById(el.dataset.cut), shot = cut && trimShot(cut, el.dataset.shot);
    if (!shot || !shot.video) return;
    if (!premiere.markInOut) return log("This build cannot mark a clip in Premiere: set the in and out by the numbers.", true);
    const tr = Cuts.trimOfCut(cut, el.dataset.shot);
    try {
      await premiere.markInOut({ path: S.folder.abs(shot.video.file), in: tr ? tr.in : 0, out: tr && tr.out ? tr.out : 0, config: S.config, title: S.project.title });
      log(`Shot ${S.project.shots.findIndex((x) => x.id === el.dataset.shot) + 1} is open in Premiere's Source Monitor${tr ? " with this cut's in and out marked" : ""}. Mark the in (I) and out (O) there, then press “Use Premiere's in/out”.`);
    } catch (e) { log(`Could not open it in the Source Monitor: ${e.message}`, true); }
  },
  async trimFromPremiere(el) {
    const cut = cutById(el.dataset.cut), shot = cut && trimShot(cut, el.dataset.shot);
    if (!shot || !shot.video) return;
    if (!premiere.readInOut) return log("This build cannot read a clip's in and out from Premiere: set them by the numbers.", true);
    try {
      const r = await premiere.readInOut({ path: S.folder.abs(shot.video.file), config: S.config, title: S.project.title });
      const full = P.timelineLength(shot, S.config);
      const out = Number(r.out) > 0 && Number(r.out) < full - 0.02 ? Number(r.out) : 0;
      Cuts.setTrim(cut, el.dataset.shot, { in: Math.max(0, Number(r.in) || 0), out });
      log(`“${cut.name}” plays shot ${S.project.shots.findIndex((x) => x.id === el.dataset.shot) + 1} from ${(Number(r.in) || 0).toFixed(2)}s to ${(out || full).toFixed(2)}s, as marked in Premiere.`);
      scheduleSave(); render();
    } catch (e) { log(`Could not read the in and out from Premiere: ${e.message}`, true); }
  },
  cutUntrim(el) {
    const cut = cutById(el.dataset.cut);
    if (!cut) return;
    Cuts.setTrim(cut, el.dataset.shot, { in: 0, out: 0 });
    scheduleSave(); render();
  },
  cutAddRest(el) {
    const cut = cutById(el.dataset.cut);
    if (!cut) return;
    for (const x of S.project.shots) if (!cut.shots.includes(x.id)) cut.shots.push(x.id);
    scheduleSave(); render();
  },
  cutClear(el) {
    const cut = cutById(el.dataset.cut);
    if (!cut) return;
    if (el.dataset.confirm !== "1") { el.dataset.confirm = "1"; el.textContent = "Take every shot out? Click again"; return; }
    cut.shots = [];
    scheduleSave(); render();
  },
  buildCut(el) { const cut = cutById(el.dataset.cut); if (cut && needFolder()) return runCutBuild(cut, el.dataset.render === "1"); },
  delHit(el) {
    const cue = cueById(el.dataset.cue);
    if (!cue || !cue.hits) return;
    cue.hits.splice(Number(el.dataset.idx), 1);
    cue.by = "user";
    scheduleSave(); render();
  },
  delCue(el) {
    const cue = cueById(el.dataset.cue);
    if (!cue) return;
    if (P.takesOf(cue, "audio").length && el.dataset.confirm !== "1") { el.dataset.confirm = "1"; el.textContent = "Delete?"; return; }
    S.project.score.cues = S.project.score.cues.filter((c) => c !== cue);
    scheduleSave(); render();
  },
  /** Add takes to every shot. Asks once more first: this can be a hundred renders. */
  allTakes(el) {
    const kind = el.dataset.kind === "video" ? "video" : "image";
    const takes = Math.max(1, Number(el.dataset.takes) || 1);
    const { items } = planTakes(kind);
    const total = items.length * takes;
    if (total > 1 && el.dataset.confirm !== "1") {
      el.dataset.confirm = "1";
      el.textContent = `Make ${total} ${kind === "image" ? "images" : "videos"}? Click again`;
      return;
    }
    return runTakes(kind, takes);
  },

  stopJob(el) {
    if (el.dataset.key === "film") return actions.abort(); // the film is its steps: stopping it stops whatever it is doing
    S.jobs.get(el.dataset.key)?.cancel.cancel();
  },
  /**
   * Abort: everything stops now. Every job is cancelled (a request in flight is dropped, ComfyUI's
   * running render is interrupted and its queued ones are withdrawn), a Make film run does not start
   * its next step, and the assistant stops. What is finished stays.
   */
  abort() {
    const n = S.jobs.size + (S.assistant.running && !S.jobs.size ? 1 : 0);
    if (!n) return log("Nothing is running.");
    const film = S.jobs.has("film");
    S.stopEpoch++;
    for (const j of S.jobs.values()) j.cancel.cancel();
    if (S.assistant.running) actions.stopAssistant();
    log(`■ Abort: stopping ${n === 1 ? "the running job" : `all ${n} running jobs`}. What is finished is kept.`);
    // Say when it is really over. (A Make film run says so itself, with what it got done.)
    const since = Date.now();
    const settle = () => {
      if (!S.jobs.size) { if (!film) log("Aborted: nothing is running any more."); return; }
      if (Date.now() - since > 20000) return log(`Still finishing: ${[...S.jobs.values()].map((j) => j.label).slice(0, 3).join(", ")}. This part cannot be interrupted midway; it stops as soon as it returns.`, true);
      setTimeout(settle, 100);
    };
    setTimeout(settle, 30);
  },
  stopAll() { return actions.abort(); },
  resumeJobs() { if (needFolder()) resumePending(); },
  discardJobs() {
    S.project.pendingJobs = [];
    log("Discarded unfinished renders (ComfyUI may still finish them; their output is ignored)");
    scheduleSave(); render();
  },

  /* takes */
  useTake(el) {
    const shot = shotById(el.dataset.shot);
    const owner = el.dataset.cue ? cueById(el.dataset.cue) : el.dataset.line ? lineById(shot, el.dataset.line) : shot;
    if (!owner) return;
    P.selectTake(owner, el.dataset.kind, el.dataset.file);
    scheduleSave(); render();
  },
  delTake(el) {
    const shot = shotById(el.dataset.shot);
    const owner = el.dataset.cue ? cueById(el.dataset.cue) : el.dataset.line ? lineById(shot, el.dataset.line) : shot;
    if (!owner) return;
    P.removeTake(owner, el.dataset.kind, el.dataset.file);
    scheduleSave(); render();
  },
  preview(el) { return preview(el.dataset.file); },

  /* premiere */
  async syncAnimatic() {
    if (!needFolder()) return;
    await job("premiere", "Sync animatic", async () => { log(await doSyncAnimatic()); });
  },
  async readCut() {
    if (!needFolder()) return;
    await job("premiere", "Read cut", async () => { log(await doReadCut()); });
  },
  async fillCut() {
    if (!needFolder()) return;
    await job("premiere", "Fill locked cut", async () => { log(await doFillCut()); });
  },
  unlockCut() {
    C.clearCut(S.project);
    log("Cut unlocked: shot lengths follow the dialogue again");
    scheduleSave(); render();
  },
  async importMedia() {
    if (!needFolder()) return;
    await job("premiere", "Import into Premiere", async () => {
      await P.ensureCards({ project: S.project, config: S.config, io: S.folder });
      const files = [];
      for (const s of S.project.shots) {
        for (const m of [s.card, s.image, s.video]) if (m) files.push(m.file);
        for (const l of s.lines) if (l.audio) files.push(l.audio.file);
      }
      await premiere.importMedia({ io: S.folder, config: S.config, title: S.project.title, files, log });
    });
  },
  async goToShot(el) {
    const shot = shotById(el.dataset.shot);
    if (!shot) return;
    try { await premiere.goTo(shotStart(shot)); } catch (e) { log(`Could not move the playhead: ${e.message}`, true); }
  },
  showShot(el) {
    S.tab = "shots";
    S.open.add(el.dataset.shot);
    render();
    scrollToShot(el.dataset.shot);
  },
  selfTest: runSelfTest,

  /* context menus */
  menu(el, ev) {
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 20, bottom: 20 };
    openMenu(el.dataset.menu, ev && ev.clientX ? ev.clientX : r.left, ev && ev.clientY ? ev.clientY : r.bottom);
  },
  closeMenu() { S.menu = null; render(); },

  /* characters & locations */
  syncEntities() {
    const added = D.syncEntities(S.project);
    const all = [...added.cast, ...added.locations];
    log(all.length ? `Added: ${all.join(", ")}` : "Every character and location from the shots is already listed");
    scheduleSave(); render();
  },
  addEntity(el) {
    const list = el.dataset.list;
    S.project[list].push(D.newEntity(list === "cast" ? "New character" : "New location", KINDS[list]));
    scheduleSave(); render();
  },
  delEntity(el) {
    if (el.dataset.confirm !== "1") { el.dataset.confirm = "1"; el.textContent = "Delete?"; return; }
    S.project[el.dataset.list].splice(Number(el.dataset.idx), 1);
    scheduleSave(); render();
  },
  async addRef(el) {
    if (!needFolder()) return;
    const e = entityAt(el.dataset.list, el.dataset.idx);
    const file = await io.pickFileBytes(["png", "jpg", "jpeg", "webp"]);
    if (!e || !file) return;
    const rel = `refs/${slug(e.name, 20)}_${Date.now().toString(36)}.${extOf(file.name) || "png"}`;
    await S.folder.writeBytes(rel, file.bytes);
    e.refs.push(rel);
    scheduleSave(); render();
  },
  delRef(el) {
    const e = entityAt(el.dataset.list, el.dataset.idx);
    if (e) { e.refs = e.refs.filter((r) => r !== el.dataset.file); if (e.refNotes) delete e.refNotes[el.dataset.file]; scheduleSave(); render(); }
  },
  /** Add a reference picture to one shot; its note says what the image model should take from it. */
  async addShotRef(el) {
    if (!needFolder()) return;
    const shot = shotById(el.dataset.shot);
    const file = await io.pickFileBytes(["png", "jpg", "jpeg", "webp"]);
    if (!shot || !file) return;
    const rel = `refs/shot_${slug(shot.title, 16)}_${Date.now().toString(36)}.${extOf(file.name) || "png"}`;
    await S.folder.writeBytes(rel, file.bytes);
    (shot.refs = shot.refs || []).push({ file: rel, note: "" });
    S.open.add(shot.id);
    scheduleSave(); render();
  },
  delShotRef(el) {
    const shot = shotById(el.dataset.shot);
    if (shot && shot.refs) { shot.refs.splice(Number(el.dataset.idx), 1); scheduleSave(); render(); }
  },
  genSheet(el) {
    if (!needFolder()) return;
    const e = entityAt(el.dataset.list, el.dataset.idx);
    if (e) runSheet(el.dataset.list, e);
  },
  genView(el) {
    if (!needFolder()) return;
    const e = entityAt(el.dataset.list, el.dataset.idx);
    if (e) runSheet(el.dataset.list, e, false, el.dataset.view);
  },
  /** Every side of a place that has no picture yet in this look, one after the other. */
  async genAngles(el) {
    if (!needFolder()) return;
    const e = entityAt(el.dataset.list, el.dataset.idx);
    if (!e) return;
    const lookNow = D.currentLook(S.project, S.config).tag;
    const todo = D.locationViews(S.config).slice(1).filter((v) => !D.hasSheet(e, lookNow, v));
    const withdraw = announce(todo.map((v) => ({ key: `sheet:${e.id}:${v}`, label: jobLabel.sheet(e, v) })));
    for (const v of todo) if (!(await runSheet(el.dataset.list, e, false, v))) break;
    withdraw();
  },
  /** Decide a scene's blocking again (where everyone is): its shots are restaged from it. */
  async reblock(el) {
    const shot = shotById(el.dataset.shot);
    const sc = shot && P.scenesOf(S.project).find((x) => x.shots.includes(shot));
    if (!sc) return;
    for (const s of sc.shots) delete s.blocking;
    blockFailed.delete(sc.id);
    if (!(await ensureBlocked(sc.shots))) log(S.config.llm.provider === "none" ? "Blocking needs a text model (Settings)." : `Scene ${sc.n} was not blocked (see the Log).`);
  },
  async genMissingSheets(el) {
    if (!needFolder()) return;
    const list = el.dataset.list;
    const lookNow = D.currentLook(S.project, S.config).tag;
    const todo = S.project[list].filter((e) => !D.hasSheet(e, lookNow) && !e.noSheet && e.name !== P.NARRATOR);
    if (!todo.length) return log("Every entry already has a reference picture in this look");
    const withdraw = announce(todo.map((e) => ({ key: `sheet:${e.id}`, label: jobLabel.sheet(e) })));
    await mapLimit(todo, S.config.concurrency.image, (e) => runSheet(list, e));
    withdraw();
  },
  /** References made as sheets of several views get copied into shots as panels and repeated figures: make each one again as a single view. */
  async remakeLocationRefs(el) {
    if (!needFolder()) return;
    const list = el?.dataset?.list === "cast" ? "cast" : "locations";
    const what = list === "cast" ? "character" : "location";
    const todo = D.panelSheets(S.project, list);
    if (!todo.length) return log(`Every ${what} reference is already a single view`);
    await mapLimit(todo, S.config.concurrency.image, (e) => runSheet(list, e, true));
    const left = D.panelSheets(S.project, list).length;
    log(left ? `${todo.length - left} of ${todo.length} ${what} references remade; ${left} failed (see above).` : `All ${todo.length} ${what} references are single ${list === "cast" ? "portraits" : "views"} now. Shots that use them are marked outdated: press Images to redo them.`, left > 0);
  },
  /** Remove characters or locations that no shot uses any more. Asks once more first; can be undone. */
  removeUnused(el) {
    const list = el.dataset.list === "locations" ? "locations" : "cast";
    const unused = unusedEntities(list);
    if (!unused.length) return;
    if (el.dataset.confirm !== "1") {
      el.dataset.confirm = "1";
      el.textContent = `Remove ${unused.length} unused? Click again`;
      return;
    }
    const before = JSON.stringify(S.project);
    S.project[list] = S.project[list].filter((e) => !unused.includes(e));
    S.assistant.undo.push({ label: `Remove unused ${list}`, snapshot: before });
    if (S.assistant.undo.length > 10) S.assistant.undo.shift();
    log(`Removed ${unused.length} ${list === "cast" ? "character(s)" : "location(s)"} that no shot uses: ${unused.map((e) => e.name).join(", ")}. Their files stay on disk; Undo is on the Assistant tab.`);
    scheduleSave(); render();
  },
  approveSheet(el) {
    const e = entityAt(el.dataset.list, el.dataset.idx);
    if (e) { D.approveSheet(e, el.dataset.file); scheduleSave(); render(); }
  },
  delSheet(el) {
    const e = entityAt(el.dataset.list, el.dataset.idx);
    if (!e) return;
    e.sheets = e.sheets.filter((s) => s.file !== el.dataset.file);
    if (e.approvedSheet === el.dataset.file) e.approvedSheet = e.sheets.filter((s) => D.viewOf(s) === "front").pop()?.file || "";
    for (const side of Object.values(e.approvedViews || {})) for (const [k, f] of Object.entries(side || {})) if (f === el.dataset.file) delete side[k];
    scheduleSave(); render();
  },

  /* settings */
  async saveSecret(el) {
    const name = el.dataset.name;
    const input = document.getElementById(`secret-${name}`);
    await io.setSecret(name, input.value.trim(), log);
    input.value = "";
    await refreshSecrets();
    log(`Saved ${name}`);
    render();
  },
  async clearSecret(el) {
    await io.setSecret(el.dataset.name, "", log);
    await refreshSecrets();
    render();
  },
  async loadWorkflow(el) {
    const slot = el.dataset.slot || "workflow";
    const file = await io.pickFileText(["json"]);
    if (!file) return;
    try {
      let wf = JSON.parse(file.text);
      if (wf.nodes && wf.links) throw new Error("This is a UI-format workflow. In ComfyUI use Workflow → Export (API) and load that file.");
      const kind = el.dataset.kind;
      const original = wf;
      const unwired = W.missingPlaceholders(wf, kind, slot).length > 0;
      // A workflow straight out of ComfyUI has no placeholders: put them where they obviously belong.
      let placedNote = "";
      if (unwired) {
        const auto = W.autoPlaceholders(wf, kind, slot);
        wf = auto.workflow;
        if (auto.placed.length) placedNote = ` Placed automatically: ${W.describePlaced(auto.placed)}.`;
      }
      const ph = [...findPlaceholders(wf)];
      if (slot === "lipsyncWorkflow" && !ph.includes("audio")) throw new Error("An audio-driven workflow needs {{audio}} in its LoadAudio node (and {{image}} in LoadImage).");
      if ((kind === "image" || kind === "video" || kind === "score") && S.config[kind].providers.comfyui.builtinWorkflows !== false && W.matchesBuiltin(wf)) {
        S.config[kind].providers.comfyui[slot] = null;
        log(`${file.name} is a stock workflow that is already built in: using the built-in one.`);
        scheduleConfigSave(); render();
        return;
      }
      S.config[kind].providers.comfyui[slot] = wf;
      const miss = W.missingPlaceholders(wf, kind, slot);
      log(`Loaded ${file.name} (${kind} ${slot}). Placeholders: ${ph.join(", ") || "none"}.${placedNote}${miss.length ? ` Still missing: ${miss.map((n) => `{{${n}}}`).join(", ")}: type it into the node field in ComfyUI and export again.` : ""}`, miss.length > 0);
      scheduleConfigSave(); render();
      // Then let the text model read the untouched file and decide for itself; its checked answer replaces the rules' guess.
      if (unwired) wireWithAi(kind, slot, original, true);
    } catch (e) {
      log(`Workflow not loaded: ${e.message}`, true);
    }
  },
  /** Ask the text model where the placeholders belong in the workflow that is loaded. */
  aiWorkflow(el) {
    const kind = el.dataset.kind, slot = el.dataset.slot || "workflow";
    const wf = S.config[kind].providers.comfyui[slot];
    if (wf) wireWithAi(kind, slot, wf, false);
  },
  dismissError(el) {
    S.errors.delete(el.dataset.key);
    S.errorLabels.delete(el.dataset.key);
    render();
  },
  /** Start Ollama if needed and say what it has. */
  async checkOllama() {
    await job("ollama", "Ollama", async (c) => {
      const cfg = S.config.llm.providers.ollama;
      await ensureOllama(cfg, c);
      const st = await ollamaStatus(cfg, c);
      if (!st) throw new Error("It started but does not answer. Try again in a moment.");
      const has = st.models.some((m) => m === cfg.model || m === `${cfg.model}:latest`);
      log(`Ollama ${st.version} is running with ${st.models.length} model(s)${st.models.length ? `: ${st.models.slice(0, 8).join(", ")}${st.models.length > 8 ? "…" : ""}` : ""}. ${has ? `“${cfg.model}” is ready.` : `It does not have “${cfg.model}” yet: press “Download this model”, or set model to one it has.`}`, !has);
    });
  },
  /** Download the configured Ollama model in a console window. */
  pullOllama() {
    const model = S.config.llm.providers.ollama.model;
    if (!host.pullOllamaModel) return log(`Run this in a command prompt:  ollama pull ${model}`, true);
    const r = host.pullOllamaModel(model);
    if (r.ok) { S.pulled.add(model); return log(`Downloading “${model}” in its own window. When it finishes, press “Start / check Ollama”.`); }
    log(r.reason === "not-installed" ? "Ollama is not installed on this computer. Install it from ollama.com/download first." : `Could not start the download: ${r.reason}`, true);
  },
  /** Open the installer of the local voice server in its own window. */
  installQwen() {
    if (!host.openLocalServerInstaller) return log("This version of the plugin cannot start programs. Run install.bat from the plugin's qwen-tts folder yourself.", true);
    const r = host.openLocalServerInstaller("qwen");
    log(r.ok ? "The Qwen3-TTS installer opened in its own window. It downloads about 20 GB; when it says INSTALLED, come back and press “Start / check server”." : `Could not open the installer: ${r.reason}`, !r.ok);
  },
  /** Start the local voice server if needed and say what it reports. */
  async checkQwen() {
    await job("qwen", "Qwen3-TTS voice server", async (c) => {
      const cfg = S.config.tts.providers.qwen;
      let h = await qwenHealth(cfg, c);
      if (!h) {
        if (!host.startLocalServer) throw new Error("It is not running. Start it with start.bat in the qwen-tts folder.");
        c.onProgress("starting…");
        const r = await startServer("qwen", cfg);
        if (!r.ok) throw new Error(r.reason === "not-installed" ? "It is not installed yet: press “Install Qwen3-TTS…” first." : `It did not start: ${r.reason}${r.log ? ` (log: ${r.log})` : ""}`);
        h = await qwenHealth(cfg, c);
      }
      log(`Qwen3-TTS is running${h && h.device ? ` (${h.device}${h.loaded && h.loaded.length ? `; in memory: ${h.loaded.join(", ")}` : "; models load on the first line"})` : ""}.`);
    });
  },
  /** Fetch the voices of the selected text-to-speech provider. */
  async listVoices() {
    const provider = S.config.tts.provider;
    const search = (document.getElementById("voice-search")?.value || "").trim();
    await job("voices", `Voices of ${TTS_INFO[provider]?.label || provider}`, async (c) => {
      const list = await listVoices(S.config, c, search);
      S.voices = { provider, search, list };
      log(`${list.length} voice(s)${search ? ` matching “${search}”` : ""}: ${list.slice(0, 12).map((v) => v.name || v.id).join(", ")}${list.length > 12 ? "…" : ""}`);
    });
  },
  useVoice(el) {
    const provider = S.config.tts.provider;
    S.config.tts.providers[provider].defaultVoice = el.dataset.voice;
    log(`Default voice for ${TTS_INFO[provider]?.label || provider}: ${el.dataset.voice}`);
    scheduleConfigSave(); render();
  },
  /** Put the placeholders into a workflow that was loaded without them. */
  autoWorkflow(el) {
    const kind = el.dataset.kind, slot = el.dataset.slot || "workflow";
    const cfg = S.config[kind].providers.comfyui;
    if (!cfg[slot]) return;
    const auto = W.autoPlaceholders(cfg[slot], kind, slot);
    if (!auto.placed.length) return log(`Could not tell where the placeholders belong in the ${kind} workflow. Type ${W.missingPlaceholders(cfg[slot], kind, slot).map((n) => `{{${n}}}`).join(", ")} into the node fields in ComfyUI and export again.`, true);
    cfg[slot] = auto.workflow;
    log(`${kind} workflow: ${W.describePlaced(auto.placed)}${auto.missing.length ? `. Still missing: ${auto.missing.map((n) => `{{${n}}}`).join(", ")}` : ""}`, auto.missing.length > 0);
    scheduleConfigSave(); render();
  },
  clearWorkflow(el) {
    S.config[el.dataset.kind].providers.comfyui[el.dataset.slot || "workflow"] = null;
    scheduleConfigSave(); render();
  },
  async startComfy2() {
    comfy2.failedAt = 0; comfy2.said = false;
    const run = ensureComfy2();
    render();
    await run;
    render();
  },
  gpusOff() {
    Object.assign(S.config.gpus, { setup: "off", main: "", second: "", images: "", voices: "", separator: "", llm: "" });
    comfy2.up = false;
    scheduleConfigSave(); render();
    log("Graphics cards: everything runs on the first card again. A second ComfyUI that is running stays up until you close it.");
  },
  gpusAuto() {
    S.config.gpus.setup = "";
    setupGpus();
    render();
  },
  async testComfy() {
    await job("comfytest", "ComfyUI connection", async (c) => {
      let st;
      try {
        st = await c.comfy.stats();
      } catch (e) {
        throw new Error(`${e.message}. Is ComfyUI running at ${S.config.comfyui.baseUrl}? On macOS, Premiere can block plain http: try http://localhost:8188, or put ComfyUI behind https.`);
      }
      const dev = st.devices?.[0];
      log(`ComfyUI ${st.system?.comfyui_version || ""} – ${dev ? `${dev.name}, ${Math.round((dev.vram_free || 0) / 1e9)} GB VRAM free` : "connected"}`);
    });
  },
  applyJson() {
    try {
      S.config = mergeConfig(JSON.parse(S.jsonDraft ?? JSON.stringify(S.config)));
      S.jsonDraft = null;
      scheduleConfigSave();
      refreshSecrets().then(render);
      log("Config applied");
    } catch (e) {
      log(`Invalid JSON: ${e.message}`, true);
    }
  },
  resetConfig(el) {
    if (el.dataset.confirm !== "1") { el.dataset.confirm = "1"; el.textContent = "Really reset?"; return; }
    S.config = mergeConfig(null);
    S.jsonDraft = null;
    scheduleConfigSave(); render();
    log("Config reset to defaults (API keys kept)");
  },
  clearLog() { S.logs = []; render(); },
  /* the Publish tab */
  writePublish(el) {
    const pub = Publish.ensurePublish(S.project);
    if ((pub.title || pub.description || pub.tags) && el.dataset.confirm !== "1") {
      el.dataset.confirm = "1";
      el.textContent = "Replace what is written? Click again";
      return;
    }
    return runWritePublish();
  },
  genThumb(el) {
    if (!needFolder()) return;
    return runThumbnail(Math.max(1, Math.min(5, Number(el.dataset.takes) || 1)));
  },
  useThumb(el) {
    try { P.selectTake(Publish.ensurePublish(S.project), "thumbnail", el.dataset.file); } catch { return; }
    scheduleSave(); render();
  },
  pubTitle(el) {
    const pub = Publish.ensurePublish(S.project);
    const t = pub.titles[Number(el.dataset.i)];
    if (t) { pub.title = t; scheduleSave(); render(); }
  },
  copyPublish(el) {
    const pub = Publish.ensurePublish(S.project);
    const what = el.dataset.what;
    if (what === "title") return copyText(pub.title, "title");
    if (what === "tags") return copyText(pub.tags, "tags");
    if (what === "description") return copyText([pub.description, pub.hashtags].filter(Boolean).join("\n\n"), "description");
    return copyText(Publish.youtubeText(S.project), "YouTube text");
  },
  async savePublish() {
    if (!needFolder()) return;
    await S.folder.writeText("publish/youtube.txt", Publish.youtubeText(S.project));
    log(`Saved the YouTube text as ${S.folder.abs("publish/youtube.txt")}.`);
  },
  renderFilm() {
    if (!needFolder()) return;
    const cut = S.renderPick ? cutById(S.renderPick) : null;
    return cut ? runCutBuild(cut, true) : runRender();
  },
  /* clips that go before the film when it is rendered */
  async addIntro() {
    if (!io.pickFilePath) return log("Choosing a file is not available here.", true);
    const file = await io.pickFilePath(["mp4", "mov", "m4v", "mxf", "webm"], "Choose the clip that goes before the film");
    if (!file) return;
    if (!(await io.fileSize(file))) return log(`${file} could not be read.`, true);
    const r = S.config.publish.render;
    r.intro = [...(Array.isArray(r.intro) ? r.intro : []).filter((f) => f !== file), file];
    scheduleConfigSave(); render();
    log(`${file} goes before the film from the next render on. It is the same for every story until you take it off.`);
  },
  delIntro(el) {
    const r = S.config.publish.render;
    r.intro = (Array.isArray(r.intro) ? r.intro : []).filter((f, i) => i !== Number(el.dataset.i));
    scheduleConfigSave(); render();
  },
  /* ideas: what to make next */
  findIdeas() { return runIdeas(); },
  showTrends() {
    S.trendsOpen = !S.trendsOpen;
    render();
    if (S.trendsOpen && !trendsFresh()) return runTrends();
  },
  refreshTrends() { return runTrends(); },
  useTrend(el) {
    S.ideaBrief = String(el.dataset.text || "");
    render();
    const box = document.querySelector('[data-bind="ui.ideaBrief"]');
    if (box) box.focus();
  },
  copyTrends() { return copyText(Ideas.trendsText(S.project.trends), "trends"); },
  /** A suggested film as a story of its own, in a new story panel: this story stays as it is. */
  ideaPanel(el) {
    const idea = ((S.project.ideas || {}).list || [])[Number(el.dataset.i)];
    if (!idea) return;
    const r = startStoryPanel({ idea });
    log(typeof r === "string" ? r : r.message, typeof r === "string");
  },
  useIdea(el) {
    const idea = ((S.project.ideas || {}).list || [])[Number(el.dataset.i)];
    if (!idea) return;
    // A story that is already under way is not written over at one click.
    if ((S.project.shots.length || S.project.script.trim()) && el.dataset.confirm !== "1") {
      el.dataset.confirm = "1";
      el.textContent = S.project.shots.length ? "This story has shots. Click again to replace its script" : "Replace the script? Click again";
      return;
    }
    return runIdeaScript(idea);
  },
  /* updates */
  checkUpdate() { return runUpdateCheck(false); },
  installUpdate() { return runUpdateInstall(); },
  laterUpdate() { S.update.dismissed = (S.update.latest || {}).version || ""; render(); },
  async undoUpdate(el) {
    const u = host.updater && host.updater();
    if (!u) return;
    const back = Update.backupVersion(u);
    if (!back) return log("There is no earlier version to go back to.", true);
    if (el.dataset.confirm !== "1") { el.dataset.confirm = "1"; el.textContent = `Go back to ${back}? Click again`; return; }
    try {
      Update.restoreFiles(u);
      log(`AI Storyboard ${back} is back in place. The panel loads it now.`);
      await reloadPanelsNow(u.root);
    } catch (e) { log(e.message, true); }
  },
  async restartPremiere(el) {
    if (!premiere.saveProject || !host.relaunchPremiere) return log("Restart Premiere yourself: this build cannot do it.", true);
    if (S.jobs.size) return log("Something is still running. Wait for it, or press Abort, then restart.", true);
    if (el.dataset.confirm !== "1") { el.dataset.confirm = "1"; el.textContent = "Save the project and restart Premiere? Click again"; return; }
    if (S.restarting) return log("Premiere is already restarting.");
    S.restarting = true;
    try {
      await flushSave();
      const file = await premiere.saveProject();
      if (!file) { S.restarting = false; return log("The project has never been saved: save it (File, Save As) first, then restart.", true); }
      if (!host.relaunchPremiere(file)) { S.restarting = false; return log("Premiere's program could not be found to start it again: restart it yourself.", true); }
      log("Premiere closes now and starts again in a few seconds with this project.");
      await premiere.quitApp();
    } catch (e) { S.restarting = false; log(`Premiere could not be restarted: ${e.message}`, true); }
  },
  /* the Shorts */
  pickShort() { return runShortPick(); },
  makeShort() { if (needFolder()) return runShortMake(); },
  renderShort() {
    if (!needFolder()) return;
    const s = Shorts.ensureShort(S.project);
    return job("short", `Rendering ${Shorts.shortName(s)}`, (c) => exportOpenSequence(c, shortExport(s)));
  },
  uploadShort(el) {
    if (!needFolder()) return;
    const s = Shorts.ensureShort(S.project);
    // Played before it goes up: an upload of a render nobody has watched asks once more.
    if (s.render && s.previewed !== s.render.file && el && el.dataset && el.dataset.confirm !== "1") {
      el.dataset.confirm = "1";
      el.textContent = "Not previewed yet. Click again to upload anyway";
      return;
    }
    return runYouTubeUpload("short");
  },
  previewShort() {
    const s = Shorts.ensureShort(S.project);
    if (!s.render) return;
    s.previewed = s.render.file;
    scheduleSave(); render();
    log(`Playing ${Shorts.shortName(s)} in Premiere's Source Monitor. Write what to change in its Notes and press “Revise with AI”, or upload it.`);
    return preview(s.render.file);
  },
  previewFilm() {
    const t = Publish.ensurePublish(S.project).render;
    if (!t) return;
    if (t.external) return premiere.previewFile(t.file).catch((e) => log(`Preview failed: ${e.message}`, true));
    return preview(t.file);
  },
  selShort(el) {
    const list = Shorts.shortsOf(S.project);
    const i = Number(el.dataset.i);
    if (i >= 0 && i < list.length) { Publish.ensurePublish(S.project).shortSel = i; scheduleSave(); render(); }
  },
  newShort() {
    Shorts.addShort(S.project);
    scheduleSave(); render();
    // With a text model it chooses a different moment of the film at once.
    if (S.config.llm.provider !== "none" && S.project.shots.length) return runShortPick();
  },
  delShort(el) {
    const list = Shorts.shortsOf(S.project);
    if (list.length < 2) return;
    if (el.dataset.confirm !== "1") { el.dataset.confirm = "1"; el.textContent = "Remove it? Click again"; return; }
    const gone = Shorts.removeShort(S.project, Publish.ensurePublish(S.project).shortSel);
    scheduleSave(); render();
    if (gone) log(`${Shorts.shortName(gone)} is off the list. Its files stay in the story folder, and what was uploaded stays on YouTube.`);
  },
  /* songs */
  openLyrics(el) { S.lyricsOpen.add(el.dataset.cue); render(); },
  writeLyrics(el) {
    const { cue, view } = cueHome(el.dataset.cue);
    if (!cue) return;
    S.lyricsOpen.add(cue.id);
    return job(`lyr:${cue.id}`, `Words: ${cue.title || "music"}`, async (c) => {
      await Score.writeLyrics({ project: view, cue, config: S.config, ctx: c });
      scheduleSave();
      const share = Score.spokenShare(view, S.config, cue);
      if (share > 0.5) log(`People speak through ${Math.round(share * 100)}% of “${cue.title || "this cue"}”, and a song is turned down while they do: little of it will be heard. It sits better over shots without dialogue.`, true);
      log(`“${cue.title || "The cue"}” has words now, sung by: ${cue.voice || "a lead singer"}. Generate it (or + Take) to hear them.`);
    });
  },
  useRender(el) {
    try { P.selectTake(Publish.ensurePublish(S.project), "render", el.dataset.file); } catch { return; }
    scheduleSave(); render();
  },
  async pickVideo() {
    if (!io.pickFilePath) return log("Choosing a file is not available here.", true);
    const file = await io.pickFilePath(["mp4", "mov", "m4v", "mkv", "webm"], "Choose the video to upload");
    if (!file) return;
    const bytes = await io.fileSize(file);
    if (!bytes) return log(`${file} could not be read.`, true);
    const pub = Publish.ensurePublish(S.project);
    P.addTake(pub, "render", { file, external: true, version: P.nextVersion(pub, "render"), bytes, at: Date.now() });
    scheduleSave(); render();
    log(`The video to upload is now ${file} (${Render.megabytes(bytes)}).`);
  },
  openLink(el) {
    const url = String(el.dataset.url || "");
    if (!/^https:\/\//.test(url)) return;
    if (!host.openUrl || !host.openUrl(url)) copyText(url, "link (it could not be opened from here)");
  },
  copyLink(el) { return copyText(el.dataset.url, el.dataset.what || "link"); },
  ytConnect() { return runYouTubeConnect(); },
  async ytDisconnect() {
    const y = S.config.publish.youtube;
    const token = await io.getSecret(y.tokenName);
    await io.setSecret(y.tokenName, "", log);
    y.channel = null;
    scheduleConfigSave();
    await refreshSecrets();
    render();
    log("Disconnected from YouTube: the sign-in was deleted from this computer.");
    // Withdraw it at Google too, so the token is worth nothing anywhere. A failure here changes nothing above.
    if (token) { try { await ctx(makeCancel()).fetch("https://oauth2.googleapis.com/revoke", { method: "POST", retry: false, headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: `token=${encodeURIComponent(token)}` }); } catch { /* it is gone from here either way */ } }
  },
  ytUpload(el) {
    if (!needFolder()) return;
    const y = S.config.publish.youtube;
    // Private and unlisted can be taken back quietly; public is seen at once, so it asks first.
    if (y.privacy === "public" && el && el.dataset && el.dataset.confirm !== "1") {
      el.dataset.confirm = "1";
      el.textContent = "Public: everyone can see it at once. Click again to upload";
      return;
    }
    return runYouTubeUpload();
  },
  /* the Activity page */
  actFilter(el) { S.activityFilter = el.dataset.kind || "all"; render(); },
  actView(el) { S.activityView = el.dataset.view === "log" ? "log" : "activity"; S.config.ui.activityView = S.activityView; scheduleConfigSave(); render(); },
  actOpen(el) { S.activityOpen = S.activityOpen === el.dataset.act ? "" : el.dataset.act; render(); },
  clearActivity() { S.project.activity = []; S.activityOpen = ""; scheduleSave(); render(); },
  /** Go to where an entry's work lives: its shot, its cue, its character or place. */
  actShow(el) {
    const t = actTarget(el.dataset.key);
    if (!t.tab) return;
    S.tab = t.tab;
    if (t.cut) S.cutTab = t.cut;
    if (t.shot) S.open.add(t.shot.id);
    render();
    if (t.shot) scrollToShot(t.shot.id);
  },
  /** Make again what failed. */
  actRetry(el) {
    if (!needFolder()) return;
    const e = (S.project.activity || []).find((x) => x.id === el.dataset.act);
    if (!e) return;
    const t = actTarget(e.key), type = e.key.split(":")[0];
    if (type === "img" && t.shot) return runImage(t.shot);
    if (type === "vid" && t.shot) return runVideo(t.shot);
    if (type === "line" && t.shot) return runLine(t.shot, lineById(t.shot, t.line));
    if (type === "cue" && t.cue) return runCue(t.cue);
    if (type === "sheet" && t.entity) return runSheet(t.list, t.entity);
    log("What this was made for is no longer in the story.", true);
  },

  /* assistant */
  ask() { runAssistant(S.assistantDraft); },
  /* pictures for the assistant */
  async attachPicture() {
    if (!needFolder()) return;
    const file = await io.pickFileBytes(["png", "jpg", "jpeg", "webp"]);
    if (!file) return;
    try { S.chatAttach.push(await saveChatPicture(file.bytes, extToMime(extOf(file.name) || "png"))); } catch (e) { return log(`The picture was not added: ${e.message}`, true); }
    render(); document.getElementById("assistant-chat")?.focus();
  },
  dropAttach(el) { S.chatAttach = S.chatAttach.filter((f) => f !== el.dataset.file); render(); },
  /* the phone remote */
  remoteCode() { if (S.remote.server) { S.remote.server.newCode(); render(); } },
  forgetPhone(el) { if (S.remote.server) { S.remote.server.forget(el.dataset.hash || ""); render(); } },
  /* but / therefore */
  checkBeats() {
    return job("beats", "Beats: but / therefore", async (c) => {
      S.project.beats = await Beats.checkBeats({ script: S.project.script, config: S.config, ctx: c });
      const n = Beats.andCount(S.project.beats.beats);
      log(`${n1(S.project.beats.beats.length, "beat")}: ${n ? `${n1(n, "link")} only “and then”. Replace the ands rewrites them.` : "every link is a but or a therefore."}`);
      scheduleSave();
    });
  },
  rewriteAnds() {
    const b = S.project.beats;
    return job("rewrite", "Rewrite: replace the ands", async (c) => {
      const before = S.project.script;
      const out = await Beats.rewriteAnds({ script: before, beats: b && b.beats, config: S.config, ctx: c });
      if (S.project.script !== before) throw new Error("The script was changed while it was being rewritten: nothing was replaced");
      const snapshot = JSON.stringify(S.project);
      S.project.scriptBefore = before;
      S.project.beatsBefore = b || null;
      S.project.script = out;
      S.project.beats = null;
      S.assistant.undo.push({ label: "Replace the ands", snapshot });
      if (S.assistant.undo.length > 10) S.assistant.undo.shift();
      scheduleSave(); render();
      log(`The script was rewritten so every beat is a but, a however or a therefore.${S.project.shots.length ? " The shots are still those of the earlier script: Break down again (Replace shots) to use this one." : ""}`);
      // The new chain, to see what changed.
      try {
        S.project.beats = await Beats.checkBeats({ script: out, config: S.config, ctx: c });
        const n = Beats.andCount(S.project.beats.beats);
        if (n) log(`${n1(n, "link")} still only “and then”: Replace the ands again, or edit those beats by hand.`);
      } catch (e) {
        if (isCancel(e)) throw e;
        log(`The new beats were not read (${e.message}): Check again.`);
      }
      scheduleSave();
    });
  },
  undoRewrite() {
    if (!S.project.scriptBefore) return;
    S.project.script = S.project.scriptBefore;
    S.project.beats = S.project.beatsBefore || null;
    delete S.project.scriptBefore;
    delete S.project.beatsBefore;
    log("The script is back as it was before the rewrite.");
    scheduleSave(); render();
  },
  suggest(el) { S.assistantDraft = el.dataset.text; render(); (document.getElementById("assistant-chat") || document.getElementById("assistant-input"))?.focus(); },
  stopAssistant() {
    S.assistant.stop = true;
    S.assistant.pending?.resolve(false);
    S.assistant.pending = null;
    render();
  },
  approve(el) {
    const p = S.assistant.pending;
    if (!p) return;
    S.assistant.pending = null;
    S.assistant.transcript.push({ kind: "decision", text: el.dataset.ok === "1" ? `Approved: ${p.message}` : `Declined: ${p.message}` });
    p.resolve(el.dataset.ok === "1");
    render();
  },
  undoAssistant() {
    const u = S.assistant.undo.pop();
    if (!u) return;
    S.project = D.migrateProject(JSON.parse(u.snapshot));
    S.assistant.transcript.push({ kind: "decision", text: `↶ Undid “${u.label}” (generated files are kept on disk)` });
    S.assistant.note = `(Note: the user pressed Undo, restoring the project to before the command “${u.label}”.)`;
    scheduleSave(); render();
  },
  newConversation() {
    Object.assign(S.assistant, { history: [], transcript: [], note: "" });
    render();
  },
};

// What is done to the film's shots (their order, splitting, the timeline) is not done to a cut's own version.
for (const name of ["addShot", "duplicateShot", "moveShot", "fitShot", "goToShot", "showShot", "makeShot", "makeScene", "coverScene", "ownSound"]) {
  const fn = actions[name];
  if (!fn) continue;
  actions[name] = function filmOnly(el, ev) {
    const s = el && el.dataset && el.dataset.shot ? shotById(el.dataset.shot) : null;
    if (s && s.altOf) return log("That is done to the film's shots; this is a cut's own version of one.", true);
    return fn.call(this, el, ev);
  };
}

/* ---------------- context menus ---------------- */

/** Items for a right-click / “⋯” menu. target: "shot:<id>" | "line:<shotId>:<lineId>" */
function menuItems(target) {
  const [type, a, b] = String(target || "").split(":");
  const shot = shotById(a);
  if (!shot) return [];
  if (type === "line") {
    const line = lineById(shot, b);
    if (!line) return [];
    const d = { shot: shot.id, line: line.id };
    return [
      { label: line.audio ? "Generate another voice take" : "Generate voice", action: "genLine", data: d },
      line.audio && { label: "Play in Source Monitor", action: "preview", data: { file: line.audio.file } },
      "-",
      { label: "Delete line", action: "delLine", data: d },
    ].filter(Boolean);
  }
  const d = { shot: shot.id };
  if (shot.altOf) return [ // a cut's own version
    { label: shot.image ? "New image take" : "Generate image", action: "genImage", data: d },
    shot.image && { label: shot.video ? "New video take" : "Animate", action: "animate", data: d },
    shot.lines.length && { label: "Generate voices", action: "genShotAudio", data: d },
    shot.video && { label: "Play video", action: "preview", data: { file: shot.video.file } },
    "-",
    { label: "Delete this version (the cut plays the shared shot)", action: "delShot", data: { ...d, sure: 1 } },
  ].filter(Boolean);
  const fix = P.shotIssues(S.project, shot, S.config).some((i) => i.fix === "split");
  const scene = P.scenesOf(S.project).find((x) => x.shots.includes(shot));
  return [
    { label: "Make this shot (voices, image, video)", action: "makeShot", data: d },
    scene && scene.shots.length > 1 && { label: `Make scene ${scene.n} (${scene.shots.length} shots)`, action: "makeScene", data: d },
    "-",
    { label: shot.image ? "New image take" : "Generate image", action: "genImage", data: d },
    { label: "3 image takes", action: "genImage", data: { ...d, takes: 3 } },
    shot.image && { label: shot.video ? "New video take" : "Animate", action: "animate", data: d },
    shot.image && { label: "3 video takes", action: "animate", data: { ...d, takes: 3 } },
    shot.lines.length && { label: "Generate voices", action: "genShotAudio", data: d },
    "-",
    shot.video && { label: "Play video in Source Monitor", action: "preview", data: { file: shot.video.file } },
    { label: "Go to shot in timeline", action: "goToShot", data: d },
    fix && { label: "Fit to model limits (split)", action: "fitShot", data: d },
    "-",
    { label: "Add shot after", action: "addShot", data: d },
    { label: "Duplicate shot", action: "duplicateShot", data: d },
    { label: "Move up", action: "moveShot", data: { ...d, dir: -1 } },
    { label: "Move down", action: "moveShot", data: { ...d, dir: 1 } },
    "-",
    { label: "Delete shot", action: "delShot", data: { ...d, sure: 1 } },
  ].filter(Boolean);
}

function openMenu(target, x, y) {
  const items = menuItems(target);
  if (!items.length) return;
  // Prefer the host's native popup: HTML can't be drawn over text fields in UXP.
  const pick = (it) => dispatch(it.action, { dataset: Object.fromEntries(Object.entries(it.data || {}).map(([k, v]) => [k, String(v)])) });
  if (S.config.ui?.nativeMenus !== false && host.popupMenu(items, x, y, pick)) return;
  const w = window.innerWidth || 400, h = window.innerHeight || 600;
  const height = items.reduce((t, it) => t + (it === "-" ? 9 : 24), 8);
  S.menu = { items, x: Math.max(4, Math.min(x, w - 216)), y: Math.max(4, Math.min(y, h - height - 4)) };
  render();
}

/* ---------------- Premiere timeline selection ---------------- */

/* ---------------- one story per Premiere project ---------------- */

let followWaiting = "";
/**
 * Show the story that belongs to the Premiere project that is open. Each project file has its own
 * story folder: the one chosen for it, else a folder beside the project file named after it. A
 * project that has no story yet starts an empty one. Returns true when it decided which story shows.
 */
async function followProject() {
  if (S.config.premiere.followProject === false || !premiere.projectInfo || !io.folderForProject) return false;
  if (S.panel > 1) return false; // AI Storyboard 2 to 4 keep the story chosen in them, whichever project is in front
  if (S.jobs.has("premiere")) return false; // Premiere is busy placing clips: it is asked afterwards
  let info;
  try { info = await premiere.projectInfo(); } catch { return false; }
  const file = info && info.path;
  if (!file || file === S.premiereProject) return false;
  // A story is never swapped under work that is running: it changes when the work is done.
  if (S.jobs.size || S.assistant.running) {
    if (followWaiting !== file) { followWaiting = file; log(`Premiere is on the project “${info.name || file}” now. Its story opens when the running work is done.`); }
    return false;
  }
  followWaiting = "";
  const name = String(info.name || "").replace(/\.prproj$/i, "") || file;
  S.premiereProject = file;
  S.premiereProjectName = name;
  const shown = (folder) => !!S.folder && S.folder.rootPath === folder.rootPath;

  // The first run of a version that pairs stories with projects: the story used last stays with this project.
  if (!io.knowsProjects()) {
    const last = S.folder || await io.restoreProjectFolder();
    if (last) {
      if (!S.folder) await openFolder(last);
      await io.linkProject(file, last);
      log(`This story now belongs to the Premiere project “${name}”: it opens by itself whenever that project is open. Another project gets a story of its own.`);
      return true;
    }
  }
  const linked = await io.folderForProject(file);
  if (linked) {
    if (!shown(linked)) { await openFolder(linked, { fresh: true }); log(`Premiere project “${name}”: its story is open.`); }
    await io.linkProject(file, linked); // also the folder used last
    return true;
  }
  const beside = io.defaultFolderFor ? await io.defaultFolderFor(file) : null;
  if (beside) {
    const there = await beside.exists(PROJECT_FILE);
    if (!shown(beside)) await openFolder(beside, { fresh: true, unborn: !there });
    if (!there) { S.project.title = name; render(); } // a new story is called after its project
    await io.linkProject(file, beside);
    log(there ? `Premiere project “${name}”: its story (${beside.rootPath}) is open.`
      : `Premiere project “${name}” has no story yet: a new one starts here. It is saved to ${beside.rootPath} as soon as there is something in it. “Change folder” puts it somewhere else.`);
    return true;
  }
  // No folder can be opened without asking (the UXP plugin): close the other project's story and ask.
  if (S.folder) { clearTimeout(saveTimer); await saveProject(); }
  S.folder = null;
  S.unborn = false;
  S.project = P.newProject();
  S.selection = [];
  S.thumbs.clear();
  previews.clear();
  render();
  log(`Premiere project “${name}” has no story folder yet: choose one (it is remembered for this project).`);
  return true;
}

function watchProject() {
  const timer = setInterval(() => { followProject().catch(() => {}); }, 3000);
  if (timer && typeof timer.unref === "function") timer.unref(); // never keeps a Node process alive (tests)
}

let selectionTimer = null;
async function refreshSelection() {
  if (!S.folder || !S.project.shots.length) return;
  let clips;
  try { clips = await premiere.selectedClips(); } catch { return; }
  const index = C.fileIndex(S.project, S.folder);
  const ids = [...new Set(clips.map((c) => index.get(normPath(c.path))?.shot?.id).filter(Boolean))];
  if (ids.join() === S.selection.join()) return;
  S.selection = ids;
  for (const id of ids) S.open.add(id);
  render();
  if (ids.length && S.tab === "shots") scrollToShot(ids[0]);
}
function watchSelection() {
  const debounced = () => { clearTimeout(selectionTimer); selectionTimer = setTimeout(refreshSelection, 150); };
  const off = premiere.onSelectionChanged(debounced);
  // Older Premiere versions have no selection events: poll gently instead.
  if (!off) {
    const timer = setInterval(refreshSelection, 2000);
    if (timer && typeof timer.unref === "function") timer.unref(); // never keeps a Node process alive (tests)
  }
}

function scrollToShot(id) {
  const el = document.querySelector(`[data-card="${id}"]`);
  if (el && el.scrollIntoView) el.scrollIntoView();
}

/* ---------------- assistant ---------------- */

function assistantApp() {
  return {
    picture: (file) => readPicture(file),
    chatPictures: () => (Array.isArray(S.assistant.pictures) ? S.assistant.pictures.slice() : []),
    project: () => S.project,
    config: () => S.config,
    save: () => { scheduleSave(); render(); },
    saveConfig: () => { scheduleConfigSave(); refreshSecrets().then(render); },
    log,
    confirm: (message, { always = false } = {}) => {
      // Auto-approve covers making what is missing and small redos; redoing much of what exists always asks.
      if (S.config.assistant.autoApprove && !always) {
        S.assistant.transcript.push({ kind: "decision", text: `Auto-approved: ${message}` });
        return Promise.resolve(true);
      }
      if (S.assistant.stop) return Promise.resolve(false);
      return new Promise((resolve) => { S.assistant.pending = { message, resolve }; render(); });
    },
    generate: async (kind, items, takes = 1) => {
      if (!S.folder) throw new Error("Choose a project folder first");
      return runItems(kind, items, takes);
    },
    spotScore: async (replace) => {
      const run = runSpotting({ replace });
      if (run) await run;
      if (S.errors.get("spot")) throw new Error(S.errors.get("spot"));
      return { cues: Score.cuesOf(S.project).length, where: "the Score tab" };
    },
    mixScore: async (only) => {
      const ok = await runMix({ only });
      if (!ok) throw new Error(S.errors.get("mix") || "The score was not mixed");
      return { mixed: true, cues: Score.cuesOf(S.project).filter((c) => !only || only.includes(c.id)).map((c) => ({ cue: Score.cuesOf(S.project).indexOf(c) + 1, gain: c.gain || 0, rides: (c.rides || []).length, ...(c.vocals ? { vocals: c.vocals } : {}) })) };
    },
    scoreCut: async (cut, what) => {
      if (!S.folder && what === "generate") throw new Error("Choose a project folder first");
      if (what === "from_film") { cut.score = { ...Cuts.ensureCutScore(cut), cues: Cuts.cutCues(S.project, cut), spotted: true }; scheduleSave(); render(); return { cues: Score.cuesOf(cut).length }; }
      if (what === "spot") { const run = runSpotting({ replace: true, cutId: cut.id }); if (run) await run; if (S.errors.get(`spot:${cut.id}`)) throw new Error(S.errors.get(`spot:${cut.id}`)); return { cues: Score.cuesOf(cut).length }; }
      if (what === "mix") { const ok = await runMix({ cutId: cut.id }); if (!ok) throw new Error(S.errors.get(`mix:${cut.id}`) || "Not mixed"); return { mixed: Score.cuesOf(cut).length }; }
      if (what === "generate") { const r = await runScoreBatch(cut.id); return r || { done: 0 }; }
      throw new Error(`Unknown: ${what}`);
    },
    buildCut: async (cut, render) => {
      if (!S.folder) throw new Error("Choose a project folder first");
      const ok = await runCutBuild(cut, render);
      if (!ok) throw new Error(S.errors.get(`cut:${cut.id}`) || "The cut was not built");
      return { built: cut.sequence, ...(render ? { rendered: P.takesOf(cut, "render").slice(-1).map((t) => t.file)[0] || null } : {}) };
    },
    separateStems: async (cue) => {
      if (!S.folder) throw new Error("Choose a project folder first");
      const ok = await runStems(cue);
      return ok ? { ok: true } : { ok: false, error: S.errors.get(`stems:${cue.id}`) || "stopped" };
    },
    generateCues: async (cues, takes = 1) => {
      if (!S.folder) throw new Error("Choose a project folder first");
      const res = await mapLimit(cues, S.config.concurrency.score || 1, (cue) => runCue(cue, takes));
      const errors = cues.map((c) => S.errors.get(`cue:${c.id}`)).filter(Boolean);
      const done = res.filter((r) => r.ok && r.value).length;
      return { done, failed: res.length - done, ...(errors.length ? { errors: [...new Set(errors)].slice(0, 5) } : {}), next: "The next Sync (or Fill cut) puts it on the timeline, mixed under the dialogue." };
    },
    logIssue: async ({ text, scope, shot, fixNow }) => {
      const issue = QA.newIssue(text, scope, shot ? shot.id : "");
      if (!issue.text) throw new Error("Say what is wrong");
      if (scope === "always") { S.config.qa.always = [...(Array.isArray(S.config.qa.always) ? S.config.qa.always : []), { id: issue.id, text: issue.text, at: issue.at }]; scheduleConfigSave(); }
      else S.project.issues = [...(Array.isArray(S.project.issues) ? S.project.issues : []), issue];
      scheduleSave(); render();
      let fixed = null;
      if (fixNow && shot && shot.image && S.folder) { if (shot.image.qa) delete shot.image.qa; fixed = await runChecks([shot], { trust: issue.id }); }
      return { logged: issue.text, scope, ...(fixed ? { corrections: fixed.fixed, stillThere: fixed.still } : {}) };
    },
    issues: () => ({
      issues: QA.allIssues(S.project, S.config).map((i) => ({ text: i.text, scope: i.scope, ...(i.shot ? { shot: shotNumber(shotById(i.shot)) || null } : {}), ...(i.closed ? { closed: true } : {}) })),
      checks: S.project.shots.map((s, n) => (s.image && s.image.qa ? { shot: n + 1, seen: (s.image.qa.found || []).map((f) => (QA.allIssues(S.project, S.config).find((i) => i.id === f.id) || {}).text).filter(Boolean) } : null)).filter(Boolean),
    }),
    generateSheets: async (list, ents) => {
      if (!S.folder) throw new Error("Choose a project folder first");
      const res = await mapLimit(ents, S.config.concurrency.image, (e) => runSheet(list, e));
      const errors = ents.map((e) => S.errors.get(`sheet:${e.id}`)).filter(Boolean);
      const done = res.filter((r) => r.ok && r.value).length;
      return { done, failed: res.length - done, ...(errors.length ? { errors: [...new Set(errors)].slice(0, 5) } : {}) };
    },
    makeFilm: async () => {
      if (!S.folder) throw new Error("Choose a project folder first");
      await runFilm();
      const last = S.logs[S.logs.length - 1];
      return { result: last ? last.msg : "done" };
    },
    writePublish: async () => {
      if (!(await runWritePublish())) throw new Error(S.errors.get("publish") || "The YouTube text was not written");
      const p = S.project.publish;
      return { title: p.title, otherTitles: p.titles.filter((t) => t !== p.title), description: p.description, tags: p.tags, hashtags: p.hashtags, thumbnail: { words: p.thumbText, shows: p.thumbConcept, who: p.thumbWho }, where: "the Publish tab" };
    },
    findIdeas: async (brief) => {
      if (brief !== undefined) S.ideaBrief = String(brief || "");
      if (!(await runIdeas())) throw new Error(S.errors.get("ideas") || "No ideas were found");
      return { ideas: S.project.ideas.list.map((it, i) => ({ number: i + 1, title: it.title, logline: it.logline, hook: it.hook, why: it.why })), where: "the Script tab" };
    },
    useIdea: async (number) => {
      const idea = ((S.project.ideas || {}).list || [])[Number(number) - 1];
      if (!idea) throw new Error("There is no idea with that number: call find_ideas first");
      if (!(await runIdeaScript(idea))) throw new Error(S.errors.get("ideascript") || "The script was not written");
      return { title: S.project.title, script: S.project.script, next: "The script is on the Script tab. break_down_script or make_film makes the film." };
    },
    makeShort: async ({ notes, another } = {}) => {
      if (!S.folder) throw new Error("Choose a project folder first");
      if (another) Shorts.addShort(S.project);
      const s = Shorts.ensureShort(S.project);
      if (notes) s.notes = String(notes);
      if ((!s.shots.length || notes || another) && S.config.llm.provider !== "none") {
        if (!(await runShortPick())) throw new Error(S.errors.get("shortpick") || "The shots were not chosen");
      }
      if (!(await runShortMake())) throw new Error(S.errors.get("short") || "The Short was not made");
      return { short: Shorts.shortName(s), file: S.folder.abs(s.render.file), shots: Shorts.shotsText(S.project, s), caption: s.caption, sequence: s.sequence, next: "The user previews it on the Publish tab (Preview) and uploads it there." };
    },
    renderFilm: async () => {
      if (!S.folder) throw new Error("Choose a project folder first");
      if (!(await runRender())) throw new Error(S.errors.get("render") || "The film was not rendered");
      const t = S.project.publish.render;
      return { file: S.folder.abs(t.file), megabytes: Math.round(t.bytes / 1048576), preset: t.preset, sequence: t.sequence };
    },
    youtube: () => ({ connected: S.yt.token, channel: (S.config.publish.youtube.channel || {}).title || "", privacy: S.config.publish.youtube.privacy, hasVideo: !!(S.project.publish && S.project.publish.render) }),
    uploadYouTube: async () => {
      if (!S.folder) throw new Error("Choose a project folder first");
      const before = ((S.project.publish || {}).uploads || []).length;
      if (!(await runYouTubeUpload())) throw new Error(S.errors.get("ytupload") || "The video was not uploaded");
      const u = (S.project.publish.uploads || [])[before];
      return u ? { url: u.url, studio: u.studio, privacy: u.privacy, title: u.title, ...(u.thumbnailNote ? { thumbnail: u.thumbnailNote } : { thumbnail: u.thumbnail ? "set" : "none" }) } : { result: "uploaded" };
    },
    drawThumbnail: async (takes) => {
      if (!S.folder) throw new Error("Choose a project folder first");
      if (!(await runThumbnail(takes))) throw new Error(S.errors.get("thumb") || "The thumbnail was not drawn");
      const t = S.project.publish.thumbnail;
      return { file: S.folder.abs(t.jpg || t.file), take: t.version, where: "the Publish tab" };
    },
    syncAnimatic: doSyncAnimatic,
    readCut: doReadCut,
    fillCut: doFillCut,
    unlockCut: () => { C.clearCut(S.project); scheduleSave(); render(); },
    selection: () => S.selection.map(shotById).filter(Boolean).map(shotNumber),
    breakdown: (method, mode) => { S.breakdownMode = mode; return doBreakdown(method); },
  };
}

async function runAssistant(text, { again = false, pictures = null } = {}) {
  text = String(text || "").trim();
  const A = S.assistant;
  // Pictures that go with this message: those given (from the phone), else the ones attached in the panel.
  const pics = (pictures || (again ? A.lastPictures || [] : S.chatAttach)).filter(Boolean);
  if (!text && pics.length) text = "Look at this picture.";
  if (!text || A.running) return;
  let provider;
  try {
    provider = getProvider(S.config, "llm");
  } catch (e) {
    return log(e.message, true);
  }
  const before = JSON.stringify(S.project);
  if (!again) A.transcript.push({ kind: "user", text, ...(pics.length ? { pictures: pics } : {}) });
  if (!pictures && !again) S.chatAttach = [];
  A.lastPictures = pics;
  // Numbered in the conversation, so the assistant can name them (look_at, use_picture).
  if (!Array.isArray(A.pictures)) A.pictures = [];
  const numbered = pics.map((f) => { let i = A.pictures.indexOf(f); if (i < 0) { A.pictures.push(f); i = A.pictures.length - 1; } return `[picture ${i + 1}: ${f}]`; });
  A.running = true;
  A.stop = false;
  S.assistantDraft = "";
  S.tab = "assistant";
  render();
  const userText = [A.note, text, numbered.join(" ")].filter(Boolean).join("\n\n");
  A.note = "";
  let userImages = [];
  try { userImages = (await Promise.all(pics.map((f) => readPicture(f).catch(() => null)))).filter(Boolean); } catch { userImages = []; }
  let handedOver = false; // the request went again on its own: that run tidies up
  try {
    await runAgent({
      providerName: provider.name, cfg: provider.cfg, ctx: ctx(makeCancel()),
      tools: createTools(assistantApp()),
      history: A.history, userText, userImages,
      system: () => systemPrompt(S.project, S.config, assistantApp().selection()),
      maxSteps: S.config.assistant.maxSteps,
      shouldStop: () => A.stop,
      onEvent: (ev) => {
        if (ev.type === "text") A.transcript.push({ kind: "assistant", text: ev.text });
        else if (ev.type === "tool") {
          // Pictures a tool returned are shown, not kept as data in the chat.
          const shown = ev.result && ev.result._images ? ev.result._images.map((p) => p.file).filter(Boolean) : [];
          const result = ev.result && ev.result._images ? (({ _images, ...rest }) => rest)(ev.result) : ev.result;
          A.transcript.push({ kind: "tool", name: ev.name, args: ev.args, result, ...(shown.length ? { pictures: shown } : {}) });
        }
        else if (ev.type === "stopped") A.transcript.push({ kind: "decision", text: ev.reason ? `Stopped: ${ev.reason}` : "Stopped" });
        render();
      },
    });
  } catch (e) {
    // The conversation outgrew the model's context: once, the request goes again on its own, without the earlier ones.
    if ((e.cutOff || /cut off/i.test(e.message || "")) && !again && A.history.filter((m) => m.role === "user").length > 1) {
      A.history.length = 0; // start clean: the story itself is the memory
      A.transcript.push({ kind: "decision", text: "The conversation was too long for the text model, so this request starts a fresh one (the story is unchanged)." });
      A.running = false;
      render();
      handedOver = true;
      return await runAssistant(text, { again: true });
    }
    A.transcript.push({ kind: "error", text: e.message || String(e) });
    log(`Assistant: ${e.message || e}`, true);
  } finally {
    if (!handedOver) {
      A.running = false;
      A.pending = null;
      if (JSON.stringify(S.project) !== before) {
        A.undo.push({ label: text, snapshot: before });
        if (A.undo.length > 10) A.undo.shift();
      }
      trimHistory(A.history);
      scheduleSave();
      render();
    }
  }
}

/* ---------------- project folder ---------------- */

/**
 * `fresh`: the folder belongs to another Premiere project, so nothing of the story that was open comes along.
 * `unborn`: the folder does not exist yet; it is made when the story has something in it.
 */
async function openFolder(folder, { fresh = false, unborn = false } = {}) {
  // A story open in another story panel stays there: two panels writing one story would undo each other.
  const other = io.openElsewhere ? io.openElsewhere(folder.rootPath) : 0;
  if (other) {
    log(`The story ${folder.rootPath} is open in ${other === 1 ? "the first AI Storyboard panel" : `AI Storyboard ${other}`}: work on it there (a story is open in one panel at a time).`, true);
    render();
    return false;
  }
  const previous = S.folder;
  // Leaving a story: write it out first. Saves are normally delayed a moment, and the story in
  // memory is about to be replaced.
  if (previous) {
    clearTimeout(saveTimer);
    await saveProject();
  }
  S.folder = folder;
  S.unborn = unborn; // only now: the story that was open has been written
  S.thumbs.clear();
  previews.clear(); // another story: its own small copies
  S.selection = [];
  S.errors.clear();
  S.errorLabels.clear();
  if (await folder.exists(PROJECT_FILE)) {
    try {
      S.project = D.migrateProject({ ...P.newProject(), ...JSON.parse(await folder.readText(PROJECT_FILE)) });
      log(`Opened ${folder.rootPath}`);
      const repaired = D.repairLabels(S.project);
      if (repaired) { log(`Repaired ${repaired} shot(s) that an earlier version had read wrongly (labels taken as character names, “none” as a character, delivery notes inside the spoken text).`); scheduleSave(); }
      // Records of media that is not in this folder (a story carried over from another folder) are dropped.
      const gone = await P.pruneMissingMedia(S.project, folder);
      if (gone.length) {
        log(`This story pointed to ${gone.length} file(s) that are not in this folder (${gone.slice(0, 3).join(", ")}${gone.length > 3 ? "…" : ""}). Those records were removed; no file was deleted. Make the missing sheets and images again here.`);
        scheduleSave();
      }
    } catch (e) {
      log(`Could not read ${PROJECT_FILE}: ${e.message}`, true);
    }
  } else if (previous) {
    // Leaving one story for a new, empty folder starts a new story. Its shots, cast and media stay
    // where they are; only what is typed on the Script tab comes along.
    const carried = fresh ? {} : { script: S.project.script || "", look: S.project.look || "" };
    S.project = D.migrateProject({ ...P.newProject(folder.root.name || "Untitled story"), ...carried });
    await saveProject();
    if (!fresh) log(`New story in ${folder.rootPath}. ${carried.script.trim() ? "The script text came along; shots" : "Shots"}, cast and media stay with the previous story in ${previous.rootPath}.`);
  } else {
    if (fresh) S.project = D.migrateProject(P.newProject(folder.root.name || "Untitled story"));
    else if (S.project.title === "Untitled story") S.project.title = folder.root.name || S.project.title;
    await saveProject();
    if (!fresh) log(`New storyboard in ${folder.rootPath}`);
  }
  // Every picture knows the look it was made in. Ones from before that was recorded were made in the look the story has now.
  if (D.tagLooks(S.project, S.config)) scheduleSave();
  S.open = new Set(S.project.shots.slice(0, 1).map((s) => s.id));
  render();
  storyPanelTick(); // the other story panels (and the phone) know at once which story this panel has
  // A new story by name: the assistant starts setting it up with the user (on the Assistant tab, and the phone's Chat).
  if (S.project.pendingChat) {
    const kick = S.project.pendingChat;
    delete S.project.pendingChat;
    scheduleSave();
    S.tab = "assistant";
    if (S.config.llm.provider !== "none") setTimeout(() => runAssistant(kick.text), 0);
    else log("Choose a text model under Settings, then tell the assistant what the new story is about.", true);
  }
  // A music video opened as a story of its own: its song is taken, its vocals isolated, it is cut into shots and its pictures written.
  if (S.project.pendingSong) {
    const song = S.project.pendingSong;
    delete S.project.pendingSong;
    scheduleSave();
    (async () => {
      await actions.mvSong({ dataset: { file: song.file, name: song.name } });
      if (!MV.songCue(S.project)) return;
      await actions.mvShots({ dataset: { confirm: "1" }, textContent: "" });
      if (S.project.shots.some((x) => x.mv) && S.config.llm.provider !== "none") await actions.mvWrite();
    })().catch((e) => log(`The music video was not set up: ${e.message}`, true));
  }
  // A suggested film opened as a story of its own: its script is written now.
  if (S.project.pendingIdea) {
    const idea = S.project.pendingIdea;
    delete S.project.pendingIdea;
    scheduleSave();
    if (S.config.llm.provider !== "none") runIdeaScript(idea);
    else log(`“${idea.title}”: choose a text model under Settings, then press “Write this script” on the Script tab.`, true);
  }
  if (io.noteRecent) io.noteRecent(folder.rootPath);
  if (S.project.pendingJobs.length) {
    log(`Resuming ${S.project.pendingJobs.length} unfinished render(s) from last time…`);
    resumePending();
  }
  refreshSelection();
}

async function refreshSecrets() {
  const out = {};
  for (const n of secretNames(S.config)) out[n] = !!(await io.getSecret(n));
  S.secretSet = out;
  S.update.token = !!(await io.getSecret(S.config.update.tokenName));
  const y = S.config.publish.youtube;
  S.yt.secret = !!(await io.getSecret(y.clientSecretName));
  S.yt.token = !!(await io.getSecret(y.tokenName));
}

/* ---------------- binding & events ---------------- */

function setByPath(obj, path, value) {
  const keys = path.split(".");
  const last = keys.pop();
  let o = obj;
  for (const k of keys) { if (o[k] == null) o[k] = {}; o = o[k]; }
  o[last] = value;
}

function readInput(el) {
  if (el.type === "checkbox") return el.checked;
  if (el.type === "number") return el.value === "" ? null : Number(el.value);
  return el.value;
}

const toList = (v) => String(v || "").split(",").map((x) => x.trim()).filter(Boolean);

function onBind(el, final) {
  const b = el.dataset.bind;
  if (!b) return;
  const v = readInput(el);
  const [scope, ...rest] = b.split(".");
  if (scope === "project") {
    S.project[rest[0]] = v;
    scheduleSave();
    // The Script tab's buttons depend on whether the script is JSON: redraw when that flips (a paste).
    if (rest[0] === "script" && S.scriptShownAsJson !== looksLikeJsonScript(v)) render();
  } else if (scope === "shot") {
    const shot = shotById(rest[0]);
    if (shot) shot[rest[1]] = rest[1] === "characters" ? toList(v) : v;
    // A staging the user typed is theirs: it is not rewritten. Emptied, it is written again.
    if (shot && rest[1] === "staging") { if (String(v).trim()) shot.stagingBy = "user"; else { delete shot.stagingBy; delete shot.stagingFor; delete shot.stagingSkip; } }
    scheduleSave();
    if (shot && rest[1] === "view") { if (D.normView(v)) shot.view = D.normView(v); else delete shot.view; }
    if (final && (rest[1] === "videoMode" || rest[1] === "view")) render();
  } else if (scope === "json") {
    // json.<shot id>.image|video: the request as the user changed it
    const st = S.json[`${rest[0]}:${rest[1]}`];
    if (st) { st.draft = String(v); st.workflow = ""; }
  } else if (scope === "issue") {
    // issue.<shot id>.text | .scope: the issue being written on a shot
    if (rest[1] === "text") S.issueDraft[rest[0]] = String(v);
    if (rest[1] === "scope") S.issueScope[rest[0]] = String(v);
  } else if (scope === "scene") {
    // scene.<first shot id>.blocking: kept on every shot of the scene.
    const sc = P.scenesOf(S.project).find((x) => x.id === rest[0]);
    if (sc && rest[1] === "blocking") for (const s of sc.shots) { if (String(v).trim()) s.blocking = String(v).trim(); else delete s.blocking; }
    scheduleSave();
  } else if (scope === "shotref") {
    const ref = shotById(rest[0])?.refs?.[Number(rest[1])];
    if (ref) ref[rest[2]] = v;
    scheduleSave();
  } else if (scope === "line") {
    const line = lineById(shotById(rest[0]), rest[1]);
    if (line) line[rest[2]] = v;
    scheduleSave();
  } else if (scope === "cue") {
    const cue = cueById(rest[0]);
    if (cue) {
      const f = rest[1];
      if (f === "hit") { // cue.<id>.hit.<n>.<field>: a moment the music should land on
        const hit = (cue.hits || [])[Number(rest[2])];
        if (hit) hit[rest[3]] = rest[3] === "at" ? Math.max(0, Number(v) || 0) : v;
      } else if (f === "ride") { // cue.<id>.ride.<n>.<field>: a volume move
        const ride = (cue.rides || [])[Number(rest[2])];
        if (ride) ride[rest[3]] = rest[3] === "shot" || rest[3] === "note" ? v : rest[3] === "db" ? Math.max(-40, Math.min(12, Number(v) || 0)) : Math.max(rest[3] === "over" ? 0.05 : 0, Number(v) || 0);
        cue.mixBy = "user";
      } else if (f === "sung") { if (cue.audio) cue.audio.sung = !!v; }
      else cue[f] = ["at", "seconds", "gain", "bpm", "from"].includes(f) ? Math.max(f === "gain" ? -99 : 0, Number(v) || 0) : v;
      // A cue the user changed is theirs: spotting again leaves it alone; its level and vocals, mixing again too.
      if (f !== "muted") cue.by = "user";
      if (["gain", "vocals", "ride"].includes(f)) cue.mixBy = "user";
      scheduleSave();
      // Selects and the checkbox change at once (not on leaving the field), so a redraw swallows no click.
      if (final && (["shot", "toShot", "muted", "sung", "vocals"].includes(f) || ((f === "hit" || f === "ride") && rest[3] === "shot"))) render();
    }
  } else if (scope === "cutf") {
    // cutf.<cut id>.name | shots ("1-5, 9") | newShots | note | add (a shot id to put in, at its place in the film)
    const cut = cutById(rest[0]);
    if (cut) {
      const f = rest[1];
      if (f === "shots") cut.shots = Cuts.parseShotsText(S.project, v);
      else if (f === "newShots") cut.newShots = !!v;
      else if (f === "add") { // put at the end: the arrangement is yours
        const id = String(v);
        if (id && shotById(id) && !cut.shots.includes(id)) cut.shots.push(id);
      } else if (f === "name" || f === "note") cut[f] = String(v);
      scheduleSave();
      if (final && ["shots", "newShots", "add", "name"].includes(f)) render();
    }
  } else if (scope === "cutown") {
    // cutown.<cut id>.<film shot id>: this cut plays a version of its own of the shot (or the shared one again)
    const cut = cutById(rest[0]);
    if (cut && final) {
      const alt = Cuts.setOwnVersion(S.project, cut, rest[1], !!v);
      const n = S.project.shots.findIndex((x) => x.id === rest[1]) + 1;
      if (alt) { S.altOpen.add(alt.id); log(`Shot ${n} has a version of its own in “${cut.name}”: change it and make its takes there; the film and the other cuts keep the shared shot.`); }
      else log(`“${cut.name}” plays the shared shot ${n} again. Its own version is kept: tick the box again to have it back.`);
      scheduleSave(); render();
    }
  } else if (scope === "mv") {
    // mv.singer | from | to | target | drive | lyrics | look: the music video's settings
    const mv = MV.ensureMusicVideo(S.project);
    const f = rest[0];
    mv[f] = ["from", "to", "target"].includes(f) ? Math.max(0, Number(v) || 0) : String(v);
    scheduleSave();
    if (final && f === "drive") render();
  } else if (scope === "mvshot") {
    // mvshot.<shot id>.sings | words: one shot of the music video
    const shot = shotById(rest[0]);
    if (shot && shot.mv) {
      if (rest[1] === "sings") {
        shot.mv.sings = !!v;
        shot.mv.singsBy = "user"; // what you set stays when the vocals are worked out again
        const singer = MV.ensureMusicVideo(S.project).singer || "Singer";
        if (shot.mv.sings && !(shot.characters || []).some((n) => n.toLowerCase() === singer.toLowerCase())) shot.characters = [singer, ...(shot.characters || [])];
      } else if (rest[1] === "words") shot.mv.words = String(v);
      scheduleSave();
      if (final) render();
    }
  } else if (scope === "cuttrim") {
    // cuttrim.<cut id>.<shot id>.in|out: seconds of the shot this cut plays from and to
    const cut = cutById(rest[0]);
    if (cut && (rest[2] === "in" || rest[2] === "out")) {
      Cuts.setTrim(cut, rest[1], { [rest[2]]: v === "" || v == null ? 0 : Number(v) });
      scheduleSave();
      if (final) render();
    }
  } else if (scope === "cutpos") {
    // cutpos.<cut id>.<shot id>: the shot's place in the cut (1 = first)
    const cut = cutById(rest[0]);
    if (cut && final && Cuts.moveShot(cut, rest[1], Number(v) - 1)) { scheduleSave(); render(); }
  } else if (scope === "short") {
    const s = Shorts.ensureShort(S.project);
    if (rest[0] === "shots") s.shots = Shorts.parseShots(S.project, v); else s[rest[0]] = v;
    scheduleSave();
    if (final && rest[0] === "shots") render();
  } else if (scope === "publish") {
    const pub = Publish.ensurePublish(S.project);
    pub[rest[0]] = rest[0] === "thumbWho" ? toList(v) : v;
    scheduleSave();
  } else if (scope === "ent") {
    const [list, idx, field, key] = rest;
    const e = entityAt(list, idx);
    if (!e) return;
    if (field === "voice") { if (!e.voices) e.voices = {}; e.voices[S.config.tts.provider] = v; }
    else if (field === "trait") e.traits[key] = v;
    else if (field === "refnote") { if (!e.refNotes) e.refNotes = {}; if (e.refs[Number(key)]) e.refNotes[e.refs[Number(key)]] = v; }
    else e[field] = v;
    scheduleSave();
  } else if (scope === "cfg") {
    setByPath(S.config, rest.join("."), v);
    scheduleConfigSave();
    if (final && /\.provider$/.test(b)) refreshSecrets().then(render);
    else if (final && /^cfg\.update\./.test(b)) { S.update.latest = null; S.update.status = ""; render(); }
    else if (final && /^cfg\.ideas\.(region|category)$/.test(b)) render();
    else if (final && /^cfg\.remote\.(enabled|port)$/.test(b)) applyRemote({ restart: true });
    else if (final && /\.(musicModel|imageModel)$/.test(b)) render();
    else if (final && /^cfg\.(publish\.|video\.upscale\.)/.test(b)) render();
  } else if (scope === "ui") {
    S[rest[0]] = v;
    if (final && rest[0] === "renderPick") render();
    if (final && rest[0] === "storyPick") pickStory(String(v)).catch((e) => log(e.message, true));
  }
  // No re-render on typing: replacing the DOM mid-click would swallow the next button press.
}

function dispatch(name, el, ev) {
  const fn = actions[name];
  if (fn) Promise.resolve().then(() => fn(el, ev)).catch((e) => log(e.message || String(e), true));
}

$app.addEventListener("click", (ev) => {
  const el = ev.target.closest("[data-action]");
  const inMenu = ev.target.closest(".ctxmenu");
  if (S.menu && !(el && el.dataset.action === "menu")) {
    S.menu = null;
    if (!el || !inMenu) render(); // menu items re-render through their action
  }
  if (!el || el.disabled) return;
  dispatch(el.dataset.action, el, ev);
});
// Some UXP builds don't fire `contextmenu`; a right-button press opens the same menu.
let lastMenuAt = 0;
function onContext(ev) {
  const el = ev.target.closest && ev.target.closest("[data-menu]");
  if (!el || Date.now() - lastMenuAt < 300) return;
  lastMenuAt = Date.now();
  if (ev.preventDefault) ev.preventDefault();
  openMenu(el.dataset.menu, ev.clientX || 20, ev.clientY || 20);
}
$app.addEventListener("contextmenu", onContext);
// The in and out of a cut's shot, dragged on its bar (Cuts tab, Trim).
trimDrag($app, {
  fps: P.fpsOf(S.config),
  commit: (box, which, t) => dispatch("cutTrimTo", { dataset: { cut: box.dataset.cut, shot: box.dataset.shot, which, t: String(t) } }),
});
$app.addEventListener("mousedown", (ev) => { if (ev.button === 2) onContext(ev); });
$app.addEventListener("input", (ev) => onBind(ev.target, false));
$app.addEventListener("change", (ev) => onBind(ev.target, true));
$app.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && S.menu) { S.menu = null; render(); return; }
  if ((ev.target.id === "assistant-input" || ev.target.id === "assistant-chat") && ev.key === "Enter" && !ev.shiftKey) {
    ev.preventDefault();
    S.assistantDraft = ev.target.value;
    runAssistant(S.assistantDraft);
  }
});
// A picture pasted into the assistant's box, or dropped on the Assistant tab, goes with the next message.
$app.addEventListener("paste", (ev) => {
  if (!ev.target || (ev.target.id !== "assistant-input" && ev.target.id !== "assistant-chat")) return;
  const items = [...((ev.clipboardData && ev.clipboardData.items) || [])].filter((it) => it.kind === "file" && /^image\//.test(it.type));
  if (!items.length || !S.folder) return;
  ev.preventDefault();
  S.assistantDraft = ev.target.value;
  attachBlobs(items.map((it) => it.getAsFile()).filter(Boolean));
});
$app.addEventListener("dragover", (ev) => { if (S.tab === "assistant" && ev.dataTransfer && [...(ev.dataTransfer.types || [])].includes("Files")) ev.preventDefault(); });
$app.addEventListener("drop", (ev) => {
  if (S.tab !== "assistant" || !ev.dataTransfer || !ev.dataTransfer.files || !ev.dataTransfer.files.length) return;
  ev.preventDefault();
  if (!needFolder()) return;
  attachBlobs([...ev.dataTransfer.files].filter((f) => /^image\//.test(f.type)));
});
async function attachBlobs(blobs) {
  for (const b of blobs) {
    try { S.chatAttach.push(await saveChatPicture(new Uint8Array(await b.arrayBuffer()), b.type || "image/png")); } catch (e) { log(`The picture was not added: ${e.message}`, true); }
  }
  render();
}

/* ---------------- rendering ---------------- */

/* Icons are small inline SVGs drawn in the text colour, so the panel doesn't depend on which symbol
 * or emoji fonts a machine has. */
const ICONS = {
  eye: '<path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8s-2.4 4.5-6.5 4.5S1.5 8 1.5 8z"/><circle cx="8" cy="8" r="1.9"/>',
  film: '<rect x="2" y="2.5" width="12" height="11" rx="2"/><path d="M5 2.5v11M11 2.5v11M2 6h3M2 10h3M11 6h3M11 10h3"/>',
  voice: '<path d="M2.5 6.5v3M5.25 4v8M8 2.5v11M10.75 5v6M13.5 6.5v3"/>',
  music: '<path d="M6 12V3.9l7-1.7v8.2"/><circle cx="4.4" cy="12" r="1.6"/><circle cx="11.4" cy="10.4" r="1.6"/>',
  image: '<rect x="2" y="3" width="12" height="10" rx="2"/><circle cx="5.6" cy="6.4" r="1.1"/><path d="M2.6 11.4l3.1-2.9 2.3 2 2.2-2.2 3.2 3.1"/>',
  video: '<rect x="2" y="3" width="12" height="10" rx="2"/><path d="M6.8 5.9v4.2L10.3 8z" fill="currentColor"/>',
  sync: '<path d="M13 8a5 5 0 0 1-8.7 3.4M3 8a5 5 0 0 1 8.7-3.4"/><path d="M11.9 2v2.7H9.2M4.1 14v-2.7h2.7"/>',
  down: '<path d="M8 2.5V10M4.8 7L8 10.2 11.2 7M3 13.2h10"/>',
  up: '<path d="M8 10.5V3M4.8 6.2L8 3l3.2 3.2M3 13.2h10"/>',
  stop: '<rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" stroke="none"/>',
  more: '<circle cx="3.5" cy="8" r="1.2" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1.2" fill="currentColor" stroke="none"/><circle cx="12.5" cy="8" r="1.2" fill="currentColor" stroke="none"/>',
  x: '<path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6"/>',
  lock: '<rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.6 7V5.2a2.4 2.4 0 0 1 4.8 0V7"/>',
  warn: '<path d="M8 2.6l5.9 10.4H2.1z"/><path d="M8 6.6v3M8 11.3v.1"/>',
  info: '<circle cx="8" cy="8" r="5.8"/><path d="M8 7.4v3.4M8 5.2v.1"/>',
  spark: '<path d="M8 1.6l1.6 4.8 4.8 1.6-4.8 1.6L8 14.4 6.4 9.6 1.6 8l4.8-1.6z" fill="currentColor" stroke="none"/>',
  folder: '<path d="M2 4.6a1.1 1.1 0 0 1 1.1-1.1h2.8l1.5 1.6h5.5A1.1 1.1 0 0 1 14 6.2v5.7a1.1 1.1 0 0 1-1.1 1.1H3.1A1.1 1.1 0 0 1 2 11.9z"/>',
  play: '<path d="M5.2 3.4v9.2L12.4 8z" fill="currentColor" stroke="none"/>',
  plus: '<path d="M8 3.5v9M3.5 8h9"/>',
  code: '<path d="M5.6 3.2c-1.4 0-1.6.8-1.6 1.9s-.6 2.4-1.8 2.9c1.2.5 1.8 1.8 1.8 2.9s.2 1.9 1.6 1.9M10.4 3.2c1.4 0 1.6.8 1.6 1.9s.6 2.4 1.8 2.9c-1.2.5-1.8 1.8-1.8 2.9s-.2 1.9-1.6 1.9"/>',
  open: '<path d="M4 6l4 4 4-4"/>',
  closed: '<path d="M6 4l4 4-4 4"/>',
  shuffle: '<path d="M2 4.8h2.2c3.2 0 4.2 6.4 7.4 6.4H14M2 11.2h2.2c1 0 1.8-.6 2.5-1.5M9.2 6.3c.7-.9 1.4-1.5 2.4-1.5H14"/><path d="M12.2 3l1.8 1.8-1.8 1.8M12.2 9.4l1.8 1.8-1.8 1.8"/>',
  undo: '<path d="M6.3 3.8L3.5 6.6l2.8 2.8"/><path d="M3.8 6.6h5.4a3.3 3.3 0 0 1 0 6.6H6.5"/>',
  check: '<path d="M3.5 8.4l3 3 6-6.6"/>',
  tool: '<path d="M9.6 2.6a3.3 3.3 0 0 0-3.2 4.3L2.6 10.7a1.4 1.4 0 0 0 2 2l3.8-3.8a3.3 3.3 0 0 0 4.3-4.1L10.8 6.7 9.3 5.2z"/>',
};
const ico = (name, cls = "") => `<svg class="ic${cls ? ` ${cls}` : ""}" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
/** Icon followed by a text label, for buttons. */
const lab = (name, text) => `${ico(name)}<span>${text}</span>`;

const btn = (action, label, data = {}, cls = "", title = "") => {
  const d = Object.entries(data).map(([k, v]) => ` data-${k}="${attr(v)}"`).join("");
  return `<button class="${cls}" data-action="${action}"${d}${title ? ` title="${attr(title)}"` : ""}>${label}</button>`;
};
/** A button that turns into a Stop button while its job runs. */
const jobBtn = (key, action, label, data, cls, title) =>
  S.jobs.has(key) ? btn("stopJob", lab("stop", "Stop"), { key }, `danger${/\bsmall\b/.test(cls || "") ? " small" : ""}`) : btn(action, label, data, cls, title);

function field(label, bind, value, type = "text", extra = "") {
  if (type === "textarea") return `<label class="field wide"><span>${esc(label)}</span><textarea data-bind="${bind}" rows="2" ${extra}>${esc(value)}</textarea></label>`;
  return `<label class="field"><span>${esc(label)}</span><input type="${type}" data-bind="${bind}" value="${attr(value ?? "")}" ${extra}/></label>`;
}

const pill = (cls, text, title = "", extra = "") => `<span class="pill ${cls}" title="${attr(title)}" ${extra}><i></i>${esc(text)}</span>`;
/** Why one image, video or voice failed, in full: its pill only has room for "failed". */
const failure = (key) => (S.errors.has(key)
  ? `<div class="issue err">${ico("warn")}<span>${esc(S.errors.get(key))}</span>${btn("dismissError", ico("x"), { key }, "small icon", "Dismiss")}</div>` : "");
const jobPill = (key, fallback) => pill("busy", S.jobs.get(key)?.progress || fallback, "", `data-job="${attr(key)}"`);

function render() {
  const active = document.activeElement;
  const focusBind = active && active.dataset ? (active.id === "assistant-chat" ? active.id : active.dataset.bind || active.id) : null;
  const sel = active && typeof active.selectionStart === "number" ? [active.selectionStart, active.selectionEnd] : null;
  const scroll = document.querySelector(".body")?.scrollTop || 0;

  const count = S.project.shots.length;
  const tabs = [
    ["assistant", `${ico("spark")}<span>${S.assistant.running ? "Assistant…" : "Assistant"}</span>`], ["script", "Script"],
    ["shots", `Shots${count ? `<span class="count">${count}</span>` : ""}`], ["cast", "Cast"], ["locations", "Locations"], ["score", "Score"], ["cuts", `Cuts${Cuts.cutsOf(S.project).length ? `<span class="count">${Cuts.cutsOf(S.project).length}</span>` : ""}`], ["publish", "Publish"],
    ["", ""], ["settings", "Settings"], ["log", `Activity<span class="count" id="act-count"${live.size ? "" : ' style="display:none"'}>${live.size || ""}</span>`],
  ];
  const views = { assistant: renderAssistant, script: renderScript, shots: renderShots, cast: () => renderEntities("cast"), locations: () => renderEntities("locations"), score: renderScore, cuts: renderCuts, publish: renderPublish, settings: renderSettings, log: renderActivity };
  const noFolder = S.folder ? "" : `
    <div class="hero">
      <span class="hero-ico">${ico("folder")}</span>
      <div class="grow"><b>Choose a project folder</b><div class="small muted">Images, voice clips, videos and storyboard.json are saved there.</div></div>
      ${btn("chooseFolder", "Choose folder…", {}, "primary")}
    </div>`;
  $app.innerHTML = `
    ${renderUpdateBar()}
    <div class="header">
      <div class="row">
        <input type="text" class="grow title" data-bind="project.title" value="${attr(S.project.title)}" placeholder="Story title"/>
        ${btn("chooseFolder", lab("folder", S.folder ? "Change folder" : "Choose folder…"), {}, "ghost", "Where this story's media and storyboard.json are saved")}
        ${renderStoryPick()}
        ${host.openStoryPanel ? btn("newStoryPanel", lab("plus", "Story panel"), {}, "ghost", "Work on another story at the same time: opens AI Storyboard 2 (then 3, 4), a panel of its own to dock beside this one") : ""}
      </div>
      <div class="row folderline">${S.panel > 1 ? `<span class="pill" title="A story panel of its own: its story, jobs and log are its own">Panel ${S.panel}</span>` : ""}<span class="small muted path grow"${S.premiereProjectName && S.folder ? ` title="The story of the Premiere project “${attr(S.premiereProjectName)}”. It opens by itself whenever that project is open."` : ""}>${S.folder ? `${S.premiereProjectName ? `${esc(S.premiereProjectName)} · ` : ""}${esc(S.folder.rootPath)}` : "No project folder yet"}</span><span class="small version" title="The version of the AI Storyboard plugin that is installed">v${VERSION}</span></div>
      ${S.newStoryOpen ? `<div class="row newstory"><input type="text" class="grow" data-bind="ui.newStoryName" value="${attr(S.newStoryName || "")}" placeholder="Name of the new story"/><input type="text" class="grow" data-bind="ui.newStoryAbout" value="${attr(S.newStoryAbout || "")}" placeholder="What is it about? (optional: the assistant asks)"/>${btn("makeStory", "Make it", {}, "primary small", "A new story folder beside this one; it opens here, on the chat, where the assistant sets it up with you")}${btn("cancelNewStory", "Cancel", {}, "small ghost")}</div>` : ""}
      <div class="askbox${S.assistant.running ? " busy" : ""}">
        <span class="askico">${ico("spark")}</span>
        <input type="text" id="assistant-input" class="grow" data-bind="ui.assistantDraft" value="${attr(S.assistantDraft)}" placeholder="Tell the assistant… e.g. “make the owl a snowy owl and redo its shots”" ${S.assistant.running ? "disabled" : ""}/>
        ${S.assistant.running ? btn("stopAssistant", lab("stop", "Stop"), {}, "danger") : btn("ask", "Ask", {}, "primary")}
      </div>
    </div>
    ${renderToolbar()}
    ${renderSelectionBar()}
    <div class="tabs">${tabs.map(([id, l]) => (id ? `<div class="tab ${S.tab === id ? "active" : ""}" data-action="tab" data-tab="${id}">${l}</div>` : `<span class="grow"></span>`)).join("")}</div>
    <div class="body">${noFolder}${renderFailures()}${views[S.tab]()}</div>
    <div class="status" data-action="tab" data-tab="log" title="Open the Activity page: what is running, what waits and what was made"><i class="dot"></i><span class="grow path" id="status"></span></div>
    ${renderMenu()}
    <datalist id="voice-options">${S.voices && S.voices.provider === S.config.tts.provider ? S.voices.list.slice(0, 200).map((v) => `<option value="${attr(v.name || v.id)}">${esc(v.note || "")}</option>`).join("") : ""}</datalist>`;
  renderStatus();

  if (S.folder) bindMedia($app);
  renderStrip();
  const body = document.querySelector(".body");
  if (body) body.scrollTop = scroll;
  // The Assistant's chat: a new message scrolls to the bottom, where the box to answer in is.
  const said = S.assistant.transcript.length + (S.assistant.running ? 1 : 0) + (S.assistant.pending ? 1 : 0);
  if (body && S.tab === "assistant" && said !== S.chatSeen) body.scrollTop = body.scrollHeight;
  S.chatSeen = S.tab === "assistant" ? said : -1;
  if (focusBind) {
    const el = document.querySelector(`[data-bind="${focusBind}"]`) || document.getElementById(focusBind);
    if (el) {
      el.focus();
      if (sel && el.setSelectionRange) try { el.setSelectionRange(sel[0], sel[1]); } catch { /* not text */ }
    }
  }
}

/**
 * Failures of panel-wide jobs (breakdown, details, servers…), shown in full until dismissed or the
 * job is run again. The status line only has room for the first few words. Failures of one shot,
 * line or sheet are shown on that item instead.
 */
function renderFailures() {
  const general = [...S.errors].filter(([key]) => !/^(img|vid|line|sheet|cue):/.test(key));
  return general.map(([key, message]) => `
    <div class="issue err" data-failure="${attr(key)}">${ico("warn")}<span><b>${esc(S.errorLabels.get(key) || "Failed")}:</b> ${esc(message)}</span>${btn("dismissError", ico("x"), { key }, "small icon", "Dismiss")}</div>`).join("");
}

function renderStatus() {
  const jobs = [...S.jobs.values()];
  const last = S.logs[S.logs.length - 1];
  const text = jobs.length
    ? `Working (${jobs.length}): ${jobs.slice(0, 3).map((j) => (j.progress ? `${j.label} – ${j.progress}` : j.label)).join(" · ")}${jobs.length > 3 ? " …" : ""}`
    : last ? last.msg : "Ready";
  statusText = text;
  statusBusy = jobs.length > 0;
  const el = document.getElementById("status");
  if (el) {
    el.textContent = text;
    el.title = text; // the whole line on hover, when it does not fit
    if (el.parentNode) el.parentNode.className = `status${statusBusy ? " busy" : ""}`;
  }
  const strip = early.strip && early.strip.querySelector("#strip-status");
  if (strip) strip.textContent = text;
  if (host.publishStrip && early.booted) host.publishStrip(stripHtml());
}
let statusText = "Ready";
let statusBusy = false;

/** The pipeline buttons, shared by the panel's toolbar and the dockable toolbar panel. Acts on the timeline selection when there is one. */
function toolbarButtons(panel) {
  const c = S.config;
  const scope = new Set(scopeShots());
  const pend = (k) => P.pendingWork(S.project, c, k).filter((it) => scope.has(it.shot)).length;
  const cut = C.cutStatus(S.project, c);
  const updates = cut ? cut.pictureUpdates + cut.voiceUpdates + cut.scoreUpdates : 0;
  const busy = S.jobs.size > 0 || S.assistant.running;
  const tb = (action, icon, label, n, title, cls = "") => btn(action, `${ico(icon)}<span>${label}</span>${n ? `<span class="badge">${n}</span>` : ""}`, {}, `tool ${cls}`, title);
  const owed = pend("tts") + pend("image") + pend("video") + pend("upscale") + Score.pendingCues(S.project, c).length;
  const film = "Run every step on the whole film, one after the other: break the script down, write the looks, voice the lines, make the reference pictures, draw and animate the shots, score the film and put it on the timeline. It only does what is missing or out of date, so after a stop or a failure, pressing it again carries on from there.";
  const order = FILM_ORDERS[c.film?.order] ? c.film.order : "steps";
  const orders = { steps: "Whole film", scene: "Scene by scene", shot: "Shot by shot" };
  // Abort sits where Make film is, and is there whenever anything runs.
  return `
      <div class="seg">
        ${S.jobs.has("film") ? "" : tb("makeFilm", "film", "Make film", 0, film, owed || (!S.project.shots.length && S.project.script.trim()) ? "primary" : "")}
        ${busy ? btn("abort", lab("stop", "Abort"), {}, "tool abort", "Stop everything now: every running job, the render in ComfyUI and the ones waiting in its queue, and the Make film run. What is finished is kept.") : ""}
      </div>
      ${panel ? `<select class="tool-select" data-bind="cfg.film.order" title="How Make film works through the film. Whole film: one step at a time for every shot, which loads each model once and is the quickest overall. Scene by scene or Shot by shot: each one gets its voices, reference pictures, images and video before the next begins, so finished shots turn up sooner, and ComfyUI swaps between the image and the video model more often.">${Object.keys(orders).map((k) => `<option value="${k}" ${k === order ? "selected" : ""}>${orders[k]}</option>`).join("")}</select>` : ""}
      <div class="seg">
        ${tb("batchTts", "voice", "Voices", pend("tts"), "Generate missing or outdated voice clips")}
        ${tb("batchImage", "image", "Images", pend("image"), "Generate missing or outdated images")}
        ${tb("batchVideo", "video", "Video", pend("video"), "Animate shots whose video is missing or outdated")}
        ${P.upscaleCfg(c).on ? tb("batchUpscale", "up", "Upscale", pend("upscale"), "Rebuild the clips that are not upscaled yet at twice their size (SeedVR2, in ComfyUI). The next Sync builds the sequence at that size.") : ""}
        ${tb("batchScore", "music", "Score", Score.pendingCues(S.project, c).length, "Generate the music, ambience and sound effects that are missing or outdated. A film with no score yet is spotted first: the text model decides where music plays and which sounds the shots need.")}
      </div>
      <div class="seg">${S.jobs.has("premiere") ? btn("stopJob", lab("stop", "Stop"), { key: "premiere" }, "tool danger") : `
        ${tb("syncAnimatic", "sync", "Sync", 0, "Build a new animatic sequence in Premiere")}
        ${tb("readCut", "down", cut ? "Re-read cut" : "Read cut", 0, "Lock to the active sequence: adopt your trims, order and line timing")}
        ${cut ? tb("fillCut", "up", "Fill cut", updates, `Put the selected takes into “${cut.name}” in place`, updates ? "primary" : "") : ""}`}
      </div>
`;
}

function renderToolbar() {
  const cut = C.cutStatus(S.project, S.config);
  const updates = cut ? cut.pictureUpdates + cut.voiceUpdates + cut.scoreUpdates : 0;
  const waiting = (S.project.pendingJobs || []).filter((j) => !S.jobs.has(`vid:${j.shotId}`)).length;
  return `
    <div class="toolbar-main">${toolbarButtons(true)}</div>
    ${cut ? `<div class="cutbar small">${ico("lock")}<span class="grow path">Locked to “${esc(cut.name)}” · ${cut.shots} shot(s)${cut.missing ? ` · ${cut.missing} not in cut` : ""} · ${updates ? `<b>${updates} update(s) ready</b>` : "up to date"}</span>${btn("unlockCut", "Unlock", {}, "small")}</div>` : ""}
    ${waiting ? `<div class="cutbar small">${ico("info")}<span class="grow path">${waiting} unfinished render(s) from earlier</span>${btn("resumeJobs", "Resume", {}, "small")}${btn("discardJobs", "Discard", {}, "small")}</div>` : ""}`;
}

/** HTML of the separate “AI Storyboard Toolbar” panel: a thin strip to dock by the timeline. */
function stripHtml() {
  const shots = S.selection.map(shotById).filter(Boolean);
  const one = shots.length === 1 ? shots[0] : null;
  const sel = one
    ? `<span class="small path"><b>#${shotNumber(one)}</b> ${esc(one.title)}</span>
       ${jobBtn(`img:${one.id}`, "genImage", lab("plus", "Image take"), { shot: one.id }, "small")}
       ${one.image ? jobBtn(`vid:${one.id}`, "animate", lab("plus", "Video take"), { shot: one.id }, "small") : ""}`
    : shots.length ? `<span class="small">${shots.length} shots selected</span>` : "";
  return `<div class="strip"><div class="toolbar-main">${toolbarButtons()}</div><div class="strip-info${statusBusy ? " busy" : ""}">${sel}<i class="dot"></i><span class="small muted grow path" id="strip-status">${esc(statusText)}</span></div></div>`;
}

/** Draw the toolbar panel: into its own root in UXP (same script), or sent to it as HTML in CEP (separate page). */
function renderStrip() {
  if (host.publishStrip) host.publishStrip(stripHtml());
  const root = early.strip;
  if (!root) return;
  if (!root.dataset.bound) {
    root.dataset.bound = "1";
    root.addEventListener("click", (ev) => {
      const el = ev.target.closest("[data-action]");
      if (el && !el.disabled) dispatch(el.dataset.action, el, ev);
    });
  }
  root.innerHTML = stripHtml();
}

/** Run a command from the panel menu or Window > UXP Plugins. */
function runCommand(id) {
  const cmd = COMMANDS.find((c) => c !== "-" && c.id === id);
  if (!cmd) return;
  if (!early.booted) return void setTimeout(() => runCommand(id), 300);
  dispatch(cmd.action, { dataset: {} });
}

/** Actions for the clip(s) selected in Premiere's timeline. */
function renderSelectionBar() {
  const shots = S.selection.map(shotById).filter(Boolean);
  if (!shots.length) return "";
  if (shots.length === 1) {
    const s = shots[0];
    const d = { shot: s.id };
    return `<div class="selbar" data-menu="shot:${s.id}">
      <span class="small grow path">Timeline: <b>#${shotNumber(s)} ${esc(s.title)}</b></span>
      ${jobBtn(`img:${s.id}`, "genImage", s.image ? lab("plus", "Image take") : "Image", d, "small")}
      ${s.image ? jobBtn(`vid:${s.id}`, "animate", s.video ? lab("plus", "Video take") : "Animate", d, "small") : ""}
      ${s.lines.length ? btn("genShotAudio", "Voices", d, "small") : ""}
      ${btn("showShot", "Show", d, "small")}
      ${btn("menu", ico("more"), { menu: `shot:${s.id}` }, "small icon", "More actions")}
    </div>`;
  }
  return `<div class="selbar"><span class="small grow">Timeline: <b>${shots.length} shots selected</b> (${shots.map((s) => `#${shotNumber(s)}`).join(", ")}). The toolbar acts on these.</span></div>`;
}

function renderMenu() {
  if (!S.menu) return "";
  return `<div class="ctxmenu" style="left:${S.menu.x}px;top:${S.menu.y}px">${S.menu.items.map((it) =>
    it === "-" ? `<div class="ctxsep"></div>` : `<div class="ctxitem" data-action="${it.action}"${Object.entries(it.data || {}).map(([k, v]) => ` data-${k}="${attr(v)}"`).join("")}>${esc(it.label)}</div>`).join("")}</div>`;
}

/** Music video mode (Script tab): the song, its isolated vocals, the singer, and the shots cut from it. */
function renderMusicVideo() {
  const mv = S.project.musicVideo || {};
  const cue = MV.songCue(S.project), take = cue && cue.audio;
  if (!mv.on || !take) {
    return `<div class="card group mv"><h3>${ico("music")} Music video</h3><div class="small muted">Make a music video of a song of your own: its vocals are isolated, the song is cut into shots on its bars, and the singer's mouth follows the singing (voice-driven animation). The whole song is the soundtrack.</div>
      <div class="media">${btn("mvSong", lab("up", "Your song…"), { own: "audio" }, "primary", "Choose your song (a WAV keeps it exact; on the phone, any song from its files)")}${host.openPanel ? btn("mvNewStory", lab("plus", "Your song, as a new story…"), { own: "audio" }, "", "A music video of its own, in a new story panel: its vocals are isolated, the song is cut into shots and the pictures are written there; this story stays as it is") : ""}</div></div>`;
  }
  const stemKey = `stems:${cue.id}`;
  const vocals = take.stems ? pill("ok", "vocals isolated", take.stems.vocals) : S.jobs.has(stemKey) ? jobPill(stemKey, "isolating the vocals…") : S.errors.has(stemKey) ? `${pill("err", "isolating failed", S.errors.get(stemKey))}${btn("mvSeparate", lab("undo", "Try again"), {}, "small", "Isolate the vocals again (a missing part of the separator is installed first)")}` : host.separateStems ? btn("mvSeparate", lab("voice", "Isolate the vocals"), {}, "small primary", "Split the song into vocals and instrumental (UVR), so the mouths follow the singing alone") : pill("stale", "the mouths follow the whole song", "Isolating the vocals needs the extension for Premiere 25.5 and older");
  const beat = Score.beatOf(take, S.config.score);
  const shots = S.project.shots.filter((s) => s.mv);
  const castNames = S.project.cast.filter((e) => e.name !== P.NARRATOR).map((e) => e.name);
  return `
    <div class="card group mv">
      <h3>${ico("music")} Music video <span class="count">${shots.length ? n1(shots.length, "shot") : "no shots yet"}</span></h3>
      <div class="media"><b>${esc(cue.title || take.name || "Your song")}</b><span class="small muted">${take.duration ? fmtTime(take.duration) : ""}${beat ? ` · ${beat.bpm.toFixed(1)} bpm` : ""}</span>${btn("preview", lab("play", "Play"), { file: take.file }, "small")}${vocals}${take.stems ? btn("preview", lab("play", "Vocals"), { file: take.stems.vocals }, "small", "The isolated vocals") : ""}${btn("mvSong", lab("up", "Other song…"), { own: "audio" }, "small")}</div>
      <div class="two">
        <label class="field"><span>Who sings (a character of the Cast tab)</span><input type="text" data-bind="mv.singer" value="${attr(mv.singer || "")}" list="mv-singers" placeholder="e.g. Milo"/></label>
        <label class="field"><span>The mouths follow</span><select data-bind="mv.drive"><option value="vocals" ${mv.drive !== "song" ? "selected" : ""}>The isolated vocals</option><option value="song" ${mv.drive === "song" ? "selected" : ""}>The whole song</option></select></label>
      </div>
      <datalist id="mv-singers">${castNames.map((n) => `<option value="${attr(n)}"></option>`).join("")}</datalist>
      <div class="row">
        <span class="small muted">Use the song from</span><input type="number" class="num" min="0" step="0.5" data-bind="mv.from" value="${attr(mv.from || "")}" placeholder="0"/><span class="small muted">s to</span><input type="number" class="num" min="0" step="0.5" data-bind="mv.to" value="${attr(mv.to || "")}" placeholder="${attr(take.duration ? take.duration.toFixed(0) : "end")}"/><span class="small muted">s · shots of about</span><input type="number" class="num" min="1" step="0.5" data-bind="mv.target" value="${attr(mv.target || 4)}"/><span class="small muted">s</span>
      </div>
      <textarea rows="4" data-bind="mv.lyrics" placeholder="The lyrics (optional): the pictures are written from them">${esc(mv.lyrics || "")}</textarea>
      <input type="text" data-bind="mv.look" value="${attr(mv.look || "")}" placeholder="What the video should look like (optional): “neon-lit night city, rain, 90s film grain”"/>
      <div class="media">
        ${jobBtn("mvshots", "mvShots", lab("film", shots.length ? "Cut the song again" : "Cut the song into shots"), {}, shots.length ? "" : "primary", "Shots on the song's bars (half bars), cut where the singer is not singing when it can be, each no longer than a video clip can be. The ones with singing are voice-driven.")}
        ${shots.length ? jobBtn("mvwrite", "mvWrite", lab("spark", "Write the pictures with AI"), {}, "", `The text model (${S.config.llm.provider}) writes each shot: performance where the singer sings, the story of the song where they do not, in a few recurring places`) : ""}
        ${btn("mvOff", "Leave music video mode", {}, "small ghost")}
      </div>
      ${failure("mvshots")}${failure("mvwrite")}
      <div class="small muted note">Then <b>Make film</b>: pictures, then the videos (voice-driven from the vocals where the singer sings), and the song on the timeline under them.</div>
    </div>`;
}

function renderScript() {
  const lim = P.videoLimits(S.config);
  S.scriptShownAsJson = looksLikeJsonScript(S.project.script);
  const step = (n, name, text) => `<div class="step"><span class="step-n">${n}</span><div><b>${name}</b> <span class="muted">${text}</span></div></div>`;
  return `
    <div class="toolbar">
      ${S.scriptShownAsJson
        ? jobBtn("breakdown", "breakdown", "Load this JSON script", { method: "rules" }, "primary", "The script is in the JSON format: it is read exactly as written, with no AI")
        : `${jobBtn("breakdown", "breakdown", "Break down (rules)", { method: "rules" }, "primary")}
      ${S.jobs.has("breakdown") ? "" : btn("breakdown", lab("spark", `Break down with AI (${esc(S.config.llm.provider)})`), { method: "ai" })}`}
      <select data-bind="ui.breakdownMode" style="width:auto">
        <option value="replace" ${S.breakdownMode === "replace" ? "selected" : ""}>Replace shots</option>
        <option value="append" ${S.breakdownMode === "append" ? "selected" : ""}>Append shots</option>
      </select>
      ${S.project.shots.length ? btn("saveJsonScript", "Save as JSON", {}, "ghost", "Write the story out as script.json in the story folder, in the JSON script format") : ""}
    </div>
    <div class="small muted note"><b>Make film</b> (top of the panel) does all of it from this script at one press: shots, looks, voices, reference pictures, images, video, score and the Premiere timeline. Or go step by step with the buttons here and in the toolbar.</div>
    ${renderMusicVideo()}
    ${renderIdeas()}
    ${field("Look of this film (blank = the look under Settings → Image generation)", "project.look", S.project.look || "", "text", `placeholder="${attr(S.config.image.stylePrompt || "")}"`)}
    <textarea class="script" data-bind="project.script" placeholder="Paste your story script…">${esc(S.project.script)}</textarea>
    ${renderBeats()}
    <div class="card group">
      <h3>Workflow</h3>
      ${step(1, "Plan", "Break down the script, check the labels, then press <b>Sync</b> to get placeholder cards on a Premiere timeline.")}
      ${step(2, "Voice", "Generate voices; the next sync re-times every shot to the real dialogue.")}
      ${step(3, "Design", "Make character and location sheets (Cast / Locations tabs) and approve one each.")}
      ${step(4, "Edit", "Cut the animatic in Premiere, then <b>Read cut</b> so shot lengths and line timing follow your edit.")}
      ${step(5, "Fill", "Generate image and video takes, pick the best, and <b>Fill cut</b> to drop them into your sequence in place.")}
      <div class="small muted note">Select a clip in Premiere's timeline and its shot appears above the tabs. Right-click a shot or line (or use the ⋯ button) for more actions. The AI breakdown keeps shots within the video model's ${lim.min}–${lim.max}s clip length and drafts character and location designs.</div>
    </div>
    <div class="card group">
      <h3>Script format (rules mode)</h3>
      <div class="small muted format"><div><b>JSON</b> A script written in the plugin's JSON format (the <code>Script format</code> folder next to the installer has the schema and a template) is read exactly as written: paste it here and press <b>Break down (rules)</b>.</div></div>
      <div class="small muted format">
        <div><b>Shots</b> <code>INT. TOWER – NIGHT</code> (also sets where/when) <code>SHOT: title</code> <code>## Shot 3</code> <code>---</code> With none of these, each paragraph is a shot.</div>
        <div><b>Dialogue</b> <code>WIZARD: Hello.</code> or a CAPS name line with dialogue below. <code>(whispering)</code> sets delivery.</div>
        <div><b>Narration</b> <code>&gt; text</code></div>
        <div><b>Labels</b> <code>[who: Merlin, Owl]</code> <code>[where: Tower]</code> <code>[when: Night]</code> <code>[framing: close-up]</code> <code>[image: …]</code> <code>[motion: …]</code> <code>[duration: 6]</code></div>
      </div>
    </div>`;
}

/** But / therefore: the script's beats and how each is linked to the one before; the "and then" links can be rewritten. */
function renderBeats() {
  if (!String(S.project.script || "").trim()) return "";
  const b = S.project.beats;
  const fresh = !!b && b.for === Beats.scriptKey(S.project.script);
  const ands = b ? Beats.andCount(b.beats) : 0;
  const busy = S.jobs.has("beats") || S.jobs.has("rewrite");
  const word = { and: "and then", but: "but", however: "however", therefore: "therefore" };
  const chain = b ? b.beats.map((x, i) => `
      <div class="beat${x.link === "and" ? " weak" : ""}">
        ${x.link ? `<span class="link ${x.link}">${word[x.link]}</span>` : `<span class="link first">first</span>`}
        <span class="grow"><b>${i + 1}.</b> ${esc(x.text)}${x.why ? ` <span class="muted small">· ${esc(x.why)}</span>` : ""}</span>
      </div>`).join("") : "";
  return `
    <div class="card group beats">
      <h3>But / therefore <span class="small muted">· does each beat cause or complicate the next?</span></h3>
      <div class="small muted">A story holds together when every beat happens <b>because of</b> the one before (therefore) or goes <b>against</b> it (but, however). Beats that only follow one another (“and then”) are a list of events. The text model (${esc(S.config.llm.provider)}) reads the script and marks each link.</div>
      <div class="media">
        ${jobBtn("beats", "checkBeats", lab("spark", b ? "Check again" : "Check the beats"), {}, b && fresh ? "small" : "", "Have the text model list the story's beats and say how each follows from the one before")}
        ${b && fresh && ands ? jobBtn("rewrite", "rewriteAnds", lab("spark", `Replace the ands (${ands})`), {}, "primary", "Rewrite the script so every “and then” becomes a but, a however or a therefore. Only what the links need is changed; the format, the people, the places and the length stay. Undo puts the old script back.") : ""}
        ${S.project.scriptBefore && !busy ? btn("undoRewrite", lab("undo", "Undo rewrite"), {}, "ghost", "Put back the script as it was before the rewrite") : ""}
        ${b && fresh ? pill(ands ? "stale" : "ok", ands ? `${ands} “and then” link${ands === 1 ? "" : "s"}` : "every link is but or therefore") : ""}
      </div>
      ${b && !fresh ? `<div class="small muted">The script has changed since these beats were read: Check again.</div>` : ""}
      ${chain ? `<div class="beatlist">${chain}</div>` : ""}
    </div>`;
}

/** Ideas for the next film: what the user asks for, what YouTube shows, five premises to pick from. */
function renderIdeas() {
  const cfg = S.config.ideas || {};
  const got = S.project.ideas;
  const list = (got && got.list) || [];
  const secs = Number(cfg.seconds) || 60;
  const lengths = [30, 45, 60, 90, 120, 180];
  const from = got ? [got.popular && got.popular.length ? "what is popular on YouTube now" : "", got.searches && got.searches.length ? "what people search for" : ""].filter(Boolean).join(" and ") : "";
  const sources = S.yt.token
    ? `Looks first at what is popular on YouTube now (${esc(String(cfg.region || "US").toUpperCase())}, ${esc(YT.CATEGORIES[S.config.publish.youtube.categoryId] || "all categories")})${cfg.useSearches !== false ? " and at what people search for about your topic" : ""}.`
    : `Connect a YouTube channel on the Publish tab and the ideas also draw on what is popular there now.${cfg.useSearches !== false ? " What people search for about your topic is looked up either way." : ""}`;
  const chosen = S.project.idea ? S.project.idea.title : "";
  return `
    <div class="card group ideas">
      <h3>Ideas <span class="small muted">· what to make next</span></h3>
      <div class="row">
        <input type="text" class="grow" data-bind="ui.ideaBrief" value="${attr(S.ideaBrief)}" placeholder="What should it be about? A topic, a genre, a feeling (or leave empty)"/>
        <select data-bind="cfg.ideas.seconds" title="How long the film should be" style="width:auto">${[...new Set([...lengths, secs])].sort((a, b) => a - b).map((n) => `<option value="${n}" ${n === secs ? "selected" : ""}>${n < 60 ? `${n} s` : `${n / 60 === Math.round(n / 60) ? n / 60 : (n / 60).toFixed(1)} min`}</option>`).join("")}</select>
        ${jobBtn("ideas", "findIdeas", lab("spark", list.length ? "Other ideas" : "Find ideas"), {}, list.length || S.project.script.trim() ? "" : "primary", "The text model proposes five films this plugin can make, each with its hook, title and thumbnail")}
        ${btn("showTrends", lab("up", S.trendsOpen ? "Hide trends" : "Trends"), {}, S.trendsOpen ? "small on" : "small ghost", "What YouTube shows: the popular videos with their tags, and what people search for about your topic")}
      </div>
      <div class="small muted note">${sources}</div>
      ${S.trendsOpen ? renderTrends() : ""}
      ${list.length ? `<div class="small muted note">Five ideas${got.brief ? ` for “${esc(got.brief)}”` : ""}${from ? `, drawn from ${from}` : ""}. <b>Write this script</b> puts the script below; then press Make film.</div>` : ""}
      ${list.map((it, i) => `
      <div class="idea${it.title === chosen ? " on" : ""}">
        <div class="row"><b class="grow">${esc(it.title)}</b>${S.jobs.has("ideascript") ? "" : btn("useIdea", it.title === chosen ? "Write it again" : "Write this script", { i }, it.title === chosen ? "small ghost" : "small primary", "The text model writes the script of this idea, in the plugin's script format")}${host.openPanel ? btn("ideaPanel", lab("plus", "New story"), { i }, "small", "Make this idea a story of its own in a new story panel (AI Storyboard 2 to 4): its script is written there, and this story stays as it is") : ""}</div>
        <div class="small">${esc(it.logline)}</div>
        ${it.hook ? `<div class="small muted"><b>First seconds:</b> ${esc(it.hook)}</div>` : ""}
        ${it.why ? `<div class="small muted"><b>Why now:</b> ${esc(it.why)}</div>` : ""}
        ${it.thumbnail ? `<div class="small muted"><b>Thumbnail:</b> ${esc(it.thumbnail)}</div>` : ""}
        ${it.short ? `<div class="small muted"><b>Its Short:</b> ${esc(it.short)}</div>` : ""}
        ${it.keywords.length ? `<div class="small muted"><b>Searches:</b> ${it.keywords.map(esc).join(" · ")}</div>` : ""}
      </div>`).join("")}
      ${S.jobs.has("ideascript") ? `<div class="small">${jobPill("ideascript", "writing the script…")}</div>` : ""}
    </div>`;
}

/** The raw trends: what people search for, the tags and title words of the popular videos, and the videos. */
function renderTrends() {
  const t = S.project.trends, s = trendScope();
  const n = (x) => (x >= 1e6 ? `${(x / 1e6).toFixed(1)}M` : x >= 1e3 ? `${Math.round(x / 1e3)}K` : String(x));
  const cats = [["", `Same as uploads (${YT.CATEGORIES[S.config.publish.youtube.categoryId] || "all"})`], ["0", "All categories"], ...Object.entries(YT.CATEGORIES)];
  const cur = (S.config.ideas || {}).category == null ? "" : String(S.config.ideas.category);
  const head = `
      <div class="row trendbar">
        <label class="small">Country <input type="text" class="num" maxlength="2" data-bind="cfg.ideas.region" value="${attr(s.region)}" title="Two letters: US, GB, CA, AU, DE…"/></label>
        <label class="small">Chart <select data-bind="cfg.ideas.category">${cats.map(([k, v]) => `<option value="${k}" ${k === cur ? "selected" : ""}>${esc(v)}</option>`).join("")}</select></label>
        <span class="grow"></span>
        ${jobBtn("trends", "refreshTrends", lab("sync", "Refresh"), {}, "small", "Read them again for the topic above, the country and the chart")}
        ${t ? btn("copyTrends", "Copy all", {}, "small ghost", "Everything below as plain text") : ""}
      </div>`;
  if (!t) return `<div class="trends">${head}<div class="small muted note">${S.jobs.has("trends") ? "Reading YouTube…" : "Press Refresh."}</div></div>`;
  const chip = (text, sub, title) => `<button class="chip trend" data-action="useTrend" data-text="${attr(text)}" title="${attr(title || "Use it as the topic")}"><span>${esc(text)}</span>${sub ? `<span class="muted">${esc(sub)}</span>` : ""}</button>`;
  const stale = t.query !== s.query || t.region !== s.region || t.categoryId !== s.categoryId;
  return `
    <div class="trends">
      ${head}
      <div class="small muted note">Read ${esc(new Date(t.at).toLocaleString())} · ${esc(t.region)} · ${esc(t.categoryId ? YT.CATEGORIES[t.categoryId] || `category ${t.categoryId}` : "all categories")}${t.query ? ` · topic “${esc(t.query)}”` : ""}${stale ? ` · <span class="acterr">the topic, country or chart changed: press Refresh</span>` : ""}${t.notes.length ? ` · ${esc(t.notes.join("; "))}` : ""}. Click a phrase, a tag or a word to make it the topic.</div>
      <h4>What people search for${t.query ? ` about “${esc(t.query)}”` : ""} <span class="small muted">${t.searches.length}</span></h4>
      ${t.searches.length ? `<div class="chips">${t.searches.map((x) => chip(x)).join("")}</div>` : `<div class="small muted note">${t.query ? "YouTube suggested nothing for this topic." : "Type a topic above and press Refresh: YouTube's search box shows what people type about it."}</div>`}
      ${t.popular.length ? `
      <h4>Tags on the popular videos <span class="small muted">${t.tags.length}</span></h4>
      ${t.tags.length ? `<div class="chips">${t.tags.map((x) => chip(x.tag, `${x.videos}`, `${x.videos} of the popular videos use it · ${n(x.views)} views between them`)).join("")}</div>` : `<div class="small muted note">These videos show no tags.</div>`}
      ${t.words.length ? `<h4>Words in their titles</h4><div class="chips">${t.words.map((x) => chip(x.word, `${x.videos}`, `In ${x.videos} titles · ${n(x.views)} views between them`)).join("")}</div>` : ""}
      <h4>Most popular now <span class="small muted">${t.popular.length}</span></h4>
      <div class="trendlist">${t.popular.map((v, i) => `
        <div class="trendrow">
          <div class="small"><span class="muted">${i + 1}.</span> ${v.id ? `<span class="link" data-action="openLink" data-url="https://www.youtube.com/watch?v=${attr(v.id)}" title="Open on YouTube">${esc(v.title)}</span>` : esc(v.title)}</div>
          <div class="small muted">${esc(v.channel)} · ${n(v.views)} views${v.likes ? ` · ${n(v.likes)} likes` : ""}${v.published ? ` · ${esc(v.published.slice(0, 10))}` : ""}</div>
          ${v.tags.length ? `<div class="small muted tagline">${v.tags.map(esc).join(" · ")}</div>` : ""}
        </div>`).join("")}</div>` : ""}
    </div>`;
}

function renderShots() {
  const c = S.config;
  const shots = S.project.shots;
  const total = shots.reduce((s, sh) => s + (sh.cut ? P.shotLength(sh, c) : Math.max(P.shotLength(sh, c), sh.video?.duration || 0)), 0);
  const issues = shots.map((s) => P.shotIssues(S.project, s, c));
  const warnCount = issues.flat().filter((i) => i.level === "warn").length;
  const fixable = issues.filter((list) => list.some((i) => i.fix === "split")).length;
  const voiced = shots.reduce((n, s) => n + s.lines.filter((l) => l.audio).length, 0);
  const lines = shots.reduce((n, s) => n + s.lines.filter((l) => l.text.trim()).length, 0);
  const stills = shots.filter((s) => s.image).length;
  const videos = shots.filter((s) => s.video).length;
  const byScene = c.ui?.shotList === "scene";
  // The built-in image model is a choice: a take of a shot can be made with each and the better one kept.
  const iw = c.image.provider === "comfyui" ? W.imageWorkflows(c.image.providers.comfyui) : null;
  const imageModel = iw ? IMAGE_MODELS[iw.refsModel || iw.textModel] : null;
  const imagePick = imageModel ? `<div class="toolbar"><label class="musicmodel small" title="The model that draws the pictures. Changing it leaves the pictures you have alone: a new take of a shot (+1 image, or “New image take” on the shot) is made with the model chosen here, beside the ones already there, and you keep the better one. A model whose files ComfyUI does not have yet is downloaded the first time it is used.">Image model <select data-bind="cfg.image.providers.comfyui.imageModel">${Object.entries(IMAGE_MODELS).map(([id, m]) => `<option value="${id}" ${m === imageModel ? "selected" : ""}>${esc(m.label)} (${esc(m.about)})</option>`).join("")}</select></label></div>` : "";
  // Versions of the film: the takes of each image model. One click shows a version in every shot; another makes a new one.
  const versions = P.versionsOf(S.project);
  const manyLooks = new Set(versions.map((v) => v.look)).size > 1, manyModels = new Set(versions.map((v) => v.model)).size > 1;
  const lookLabel = (tag) => (S.project.looks && S.project.looks[tag] ? D.lookName(S.project.looks[tag]) : "earlier look");
  // Called by what tells the versions apart: the look, the model, or both.
  const vName = (v) => [manyModels || !manyLooks ? (IMAGE_MODELS[v.model] ? IMAGE_MODELS[v.model].label : v.model) : "", manyLooks ? lookLabel(v.look) : ""].filter(Boolean).join(" · ");
  const versionBar = shots.length && (versions.length > 1 || imageModel) ? `<div class="toolbar versions">
      ${versions.length > 1 ? `<span class="small muted">Versions:</span><div class="seg">${versions.map((v) => btn("useVersion", `${esc(vName(v))} <span class="small">${v.shots}/${shots.length}</span>`, { model: v.model, look: v.look, name: vName(v) }, v.selected === v.shots && v.selected > 0 ? "on" : "", `Show this version: in each of the ${v.shots} shot(s) that has a picture of it, that picture and the video made from it (${v.videos} have one) become the shot's${manyLooks ? ", and the film's look and reference pictures are this version's again" : ""}. The other version's takes stay in the lists.`)).join("")}</div>` : ""}
      ${imageModel && !S.jobs.has("film") ? btn("newVersion", lab("plus", `New version with ${esc(imageModel.label)}`), {}, "", `Draw every shot again with ${imageModel.label} and make it the shot's picture; then Make film animates the new pictures and builds a new sequence. What you have is kept: the earlier pictures and videos stay in each shot's takes, and the earlier sequence stays in Premiere.`) : ""}
    </div>` : "";
  const stat = (value, label, done, of) => `<div class="stat"><div class="stat-v"><b>${value}</b> <span>${label}</span></div>${of === undefined ? "" : `<div class="bar${of && done >= of ? " full" : ""}"><i style="width:${of ? Math.round((100 * Math.min(done, of)) / of) : 0}%"></i></div>`}</div>`;
  const head = `
    <div class="stats">
      ${stat(shots.length, shots.length === 1 ? "shot" : "shots")}${stat(fmtTime(total), "runtime")}
      ${stat(`${voiced}/${lines}`, "voiced", voiced, lines)}${stat(`${stills}/${shots.length}`, "stills", stills, shots.length)}${stat(`${videos}/${shots.length}`, "videos", videos, shots.length)}
    </div>
    ${P.configIssues(c).map((m) => `<div class="issue warn">${ico("warn")}<span>${esc(m)}</span></div>`).join("")}
    <div class="toolbar">
      ${btn("addShot", lab("plus", "Shot"))}
      ${fixable ? btn("fitAll", `Fit all to limits (${fixable})`) : ""}
      ${(() => { const n = shots.filter((sh) => QA.needsCheck(S.project, c, sh)).length; return n && (c.qa || {}).enabled !== false ? jobBtn("check", "checkAll", lab("eye", `Check pictures (${n})`), {}, "", "Look at the pictures for the issues logged so far, and correct the ones that show one") : ""; })()}
      ${shots.length && !S.project.cut ? jobBtn("cover", "coverAll", lab("spark", "Add coverage"), {}, "", `Have the text model (${c.llm.provider}) cut every scene not covered yet into camera setups: a wide master, shot and reverse shot for the dialogue, reactions and inserts. Every line is kept, with its recorded voice.`) : ""}
      ${shots.length ? `<div class="seg viewseg" title="List the shots one after the other, or under their scenes. A scene is a run of shots in one place at one time.">${btn("shotList", "By shot", { mode: "shot" }, byScene ? "" : "on")}${btn("shotList", "By scene", { mode: "scene" }, byScene ? "on" : "")}</div>` : ""}
      ${btn("expandAll", "Expand all", {}, "ghost")}${btn("collapseAll", "Collapse all", {}, "ghost")}
      ${jobBtn("premiere", "importMedia", "Import media only", {}, "ghost")}
      ${warnCount ? `<span class="grow"></span><span class="pill stale" title="Open the shots marked with a warning sign"><i></i>${warnCount} warning(s)</span>` : ""}
    </div>
    ${shots.length ? (() => {
      const sel = S.selection.map(shotById).filter(Boolean).length;
      const tk = (kind, takes, icon, label) => btn("allTakes", lab(icon, label), { kind, takes }, "", `${takes === 1 ? "One new take" : `${takes} new takes`} of the ${kind} for ${sel ? "each selected shot" : "every shot"}. Added to the takes already there; nothing is replaced.`);
      return `<div class="toolbar takesbar">
      <span class="small muted">Add takes to ${sel ? `the ${sel} selected shot${sel === 1 ? "" : "s"}` : "every shot"}:</span>
      ${tk("image", 1, "image", "+1 image")}${tk("image", 3, "image", "+3 images")}${tk("video", 1, "video", "+1 video")}${tk("video", 3, "video", "+3 videos")}
    </div>`;
    })() : ""}
    ${imagePick}
    ${versionBar}
    <div class="small muted providers">TTS: ${esc(c.tts.provider)} · Image: ${esc(c.image.provider)}${imageModel ? ` · ${esc(imageModel.label)}` : ""} (≤${D.maxRefs(c)} refs) · Video: ${esc(c.video.provider)} (${P.videoLimits(c).min}–${P.videoLimits(c).max}s clips)</div>`;
  if (!shots.length) return head + `<div class="empty"><span class="empty-ico">${ico("video")}</span><b>No shots yet</b><div>Break down a script on the Script tab, or add a shot.</div></div>`;
  const card = (shot, i) => (S.open.has(shot.id) ? renderShot(shot, i, issues[i]) : renderShotRow(shot, i, issues[i]));
  if (!byScene) return head + shots.map(card).join("");

  const owed = new Map(); // shot → what Make scene would still make for it
  for (const kind of ["tts", "image", "video"]) for (const it of P.pendingWork(S.project, c, kind)) owed.set(it.shot, (owed.get(it.shot) || 0) + 1);
  const scenes = P.scenesOf(S.project);
  return head + scenes.map((sc) => {
    // A scene folded away opens for a shot selected in the timeline: the selection is never hidden.
    const open = !S.closedScenes.has(sc.id) || sc.shots.some((s) => S.selection.includes(s.id));
    const len = sc.shots.reduce((t, s) => t + (s.cut ? P.shotLength(s, c) : Math.max(P.shotLength(s, c), s.video?.duration || 0)), 0);
    const said = sc.shots.reduce((n, s) => n + s.lines.filter((l) => l.text.trim()).length, 0);
    const heard = sc.shots.reduce((n, s) => n + s.lines.filter((l) => l.audio).length, 0);
    const drawn = sc.shots.filter((s) => s.image).length, moving = sc.shots.filter((s) => s.video).length;
    const todo = sc.shots.reduce((n, s) => n + (owed.get(s) || 0), 0);
    const warn = sc.shots.some((s) => issues[shots.indexOf(s)].some((x) => x.level === "warn"));
    const done = (a, b) => (b && a >= b ? "ok" : "");
    return `
  <div class="scene${open ? "" : " folded"}">
    <div class="scene-head">
      <div class="scene-title grow" data-action="toggleScene" data-scene="${sc.id}" title="${open ? "Fold this scene away" : "Show this scene's shots"}">
        ${ico(open ? "open" : "closed")}<b>Scene ${sc.n}</b><span class="path">${esc(sc.title || "no place named")}</span>
      </div>
      <span class="small muted scene-count">${sc.shots.length} shot${sc.shots.length === 1 ? "" : "s"} · ${fmtTime(len)}</span>
      ${S.jobs.has("film") || S.jobs.has("cover") || S.project.cut ? "" : btn("coverScene", lab("spark", Coverage.isCovered(sc) ? "Cover again" : "Cover"), { shot: sc.id }, "small ghost", `Have the text model (${c.llm.provider}) cut this scene the way it is shot: a wide master, shot and reverse shot for the dialogue, reactions and inserts. Every line is kept, with its recorded voice; the scene's shots are replaced.`)}
      ${S.jobs.has("film") ? "" : btn("makeScene", lab("film", "Make scene"), { shot: sc.id }, `small${todo ? " primary" : ""}`, `Everything this scene still needs, and nothing else: voices, reference pictures, images and video for its ${sc.shots.length === 1 ? "shot" : `${sc.shots.length} shots`}.${S.project.cut ? " The locked cut is then filled." : ""} The score and the timeline belong to the whole film: Make film does those.`)}
    </div>
    <div class="media scene-media">${warn ? `<span class="pill stale" title="A shot in this scene has a warning">${ico("warn")}</span>` : ""}${said ? pill(done(heard, said), `${heard}/${said} voiced`) : ""}${pill(done(drawn, sc.shots.length), `${drawn}/${sc.shots.length} stills`)}${pill(done(moving, sc.shots.length), `${moving}/${sc.shots.length} videos`)}</div>
    ${open && (Blocking.sceneBlocking(sc) || Blocking.needsBlocking(S.project, sc)) ? `<div class="blocking">
      <label class="field"><span>Where everyone is (blocking)</span><textarea rows="2" data-bind="scene.${sc.id}.blocking" placeholder="Decided by the text model before the scene is staged: the layout, where each character is and which way they face.">${esc(Blocking.sceneBlocking(sc))}</textarea></label>
      ${S.jobs.has("blocking") ? "" : btn("reblock", lab("spark", Blocking.sceneBlocking(sc) ? "Block again" : "Block"), { shot: sc.id }, "small ghost", `Have the text model (${c.llm.provider}) decide where everyone is in this scene, and which wall each shot faces. The scene's shots are staged again from it.`)}
    </div>` : ""}
    ${open ? sc.shots.map((shot) => card(shot, shots.indexOf(shot))).join("") : ""}
  </div>`;
  }).join("");
}

function statusPills(shot) {
  const c = S.config;
  const imgKey = `img:${shot.id}`, vidKey = `vid:${shot.id}`;
  const img = P.imageStatus(S.project, shot, c);
  const vid = P.videoStatus(S.project, shot, c);
  const one = (key, st, media, name, reason) => S.jobs.has(key) ? jobPill(key, `${name}: generating…`)
    : S.errors.has(key) ? pill("err", `${name}: failed`, S.errors.get(key))
    : media ? pill(st === "stale" ? "stale" : "ok", `${name} v${media.version}${st === "stale" ? ` (${reason || "outdated"})` : ""}`, media.file)
    : pill("", `no ${name.toLowerCase()}`);
  return {
    image: one(imgKey, img, shot.image, "Image", "outdated"),
    video: vid.titleCard ? pill("ok", "title card", "Drawn by the plugin, letter for letter, and shown as it is for the length of the shot: a title card is not animated.") : one(vidKey, vid.status, shot.video, "Video", vid.reason),
  };
}

function renderShotRow(shot, i, issues) {
  const pills = statusPills(shot);
  const voiced = shot.lines.filter((l) => l.audio).length;
  const warn = issues.some((x) => x.level === "warn");
  // A small frame makes the list read as a storyboard. Only in file mode: embedded copies of every shot would be heavy.
  const frame = thumbMode() === "file" ? thumb(shot.image ? shot.image.file : shot.card ? shot.card.file : "", "rowthumb") : "";
  const meta = [shot.characters.join(", "), shot.location].filter(Boolean).join(" · ");
  return `
  <div class="card row-card ${S.selection.includes(shot.id) ? "selected" : ""}" data-card="${shot.id}" data-menu="shot:${shot.id}">
    <div class="rowframe" data-action="toggleShot" data-shot="${shot.id}">${frame || `<span class="rowthumb none">${i + 1}</span>`}</div>
    <div class="rowmain">
      <div class="card-head" data-action="toggleShot" data-shot="${shot.id}">
        <span class="num">#${i + 1}</span>
        <span class="grow path"><b>${esc(shot.title)}</b></span>
        <span class="small muted dur">${P.shotLength(shot, S.config).toFixed(1)}s${shot.cut ? ico("lock") : ""}</span>
        ${btn("menu", ico("more"), { menu: `shot:${shot.id}` }, "icon", "More actions")}
      </div>
      ${meta ? `<div class="small muted path rowmeta">${esc(meta)}</div>` : ""}
      ${[`img:${shot.id}`, `vid:${shot.id}`].filter((k) => S.errors.has(k)).map((k) => `<div class="small rowerror path" title="${attr(S.errors.get(k))}">${esc(S.errors.get(k))}</div>`).join("")}
      <div class="media">${warn ? `<span class="pill stale" title="This shot has a warning: open it to see">${ico("warn")}</span>` : ""}${shot.lines.length ? pill(voiced === shot.lines.length ? "ok" : "", `${voiced}/${shot.lines.length} voiced`) : ""}${pills.image}${pills.video}</div>
    </div>
  </div>`;
}

function renderShot(shot, i, issues) {
  const c = S.config;
  const id = shot.id;
  const d = { shot: id };
  const imgKey = `img:${id}`, vidKey = `vid:${id}`;
  const len = P.shotLength(shot, c);
  const span = P.audioSpan(shot, c);
  const vlen = P.targetDuration(shot, c);
  const refs = D.planRefs(S.project, shot, c);
  const pills = statusPills(shot);
  const mode = P.videoMode(S.project, shot, c);
  const preview = shot.image ? thumb(shot.image.file) : shot.card ? thumb(shot.card.file) : "";
  // References: the ones added to this shot by hand (each with a note saying what it is for), then the design sheets.
  const sentRefs = D.orderRefs(c, refs.refs); // the order this image model gets them in
  const tokenOf = (file) => { const k = sentRefs.findIndex((r) => r.file === file); return k < 0 ? "" : D.refName(c, k); };
  const refRows = (shot.refs || []).map((r, k) => `
    <div class="refrow">
      ${thumb(r.file, "mini")}
      <div class="grow">
        <input type="text" data-bind="shotref.${id}.${k}.note" value="${attr(r.note || "")}" placeholder="What is this reference for? e.g. “pose only”, “the sword's design”"/>
        <div class="small muted">${tokenOf(r.file) ? `Called <code>${esc(tokenOf(r.file))}</code> in the prompt` : `<span class="warntext">Not sent: the image ${c.image.provider === "comfyui" ? "workflow" : "model"} takes ${D.maxRefs(c) || "no"} reference image${D.maxRefs(c) === 1 ? "" : "s"}</span>`}</div>
      </div>
      ${btn("delShotRef", ico("x"), { shot: id, idx: k }, "icon danger", "Remove this reference (the file stays on disk)")}
    </div>`).join("");
  const refChips = [
    ...refs.refs.filter((r) => r.kind !== "extra").map((r) => `<span class="ref ok" title="${attr(r.label)}">${ico("check")}${esc(r.name)} <code>${esc(tokenOf(r.file))}</code></span>`),
    ...refs.missing.map((n) => `<span class="ref no" title="No approved reference picture yet">${ico("x")}${esc(n)}</span>`),
    ...refs.dropped.map((x) => `<span class="ref" title="Not sent: ${attr(x.reason)}">${esc(x.name)} (not sent)</span>`),
    ...(refs.unsent || []).map((x) => `<span class="ref" title="Picture not sent: ${attr(x.reason)}">${esc(x.name)} (in words)</span>`),
  ].join("");
  const staged = Staging.stagingStatus(S.project, shot);
  const stagedNote = { ok: "Written by the text model from the fields above. The picture is made from this text; change it freely.", edited: "Yours: kept as written. Empty the field to have it written again.", stale: "Out of date: the shot changed. It is written again before the next picture.", missing: c.image.staging === false ? "Staging is turned off in Settings → Image generation." : "Not staged yet: it is written before the first picture.", none: "Nothing to stage in this shot." }[staged];

  const imageTakes = P.takesOf(shot, "image");
  const videoTakes = P.takesOf(shot, "video");
  const takeData = (kind, t) => ({ shot: id, kind, file: t.file });
  const imageStrip = imageTakes.length > 1 ? `<div class="takes">${imageTakes.map((t) => {
    const on = shot.image && t.file === shot.image.file;
    return `
      <span class="take ${on ? "on" : ""}">
        ${thumb(t.file, "mini", `data-action="useTake" data-shot="${id}" data-kind="image" data-file="${attr(t.file)}" title="Use take ${t.version}"`)}
        <span class="take-cap"><span class="small grow"${t.user ? ` title="Yours: ${attr(t.name || t.file)}"` : IMAGE_MODELS[t.model] ? ` title="Made with ${attr(IMAGE_MODELS[t.model].label)}"` : ""}>v${t.version}${t.user ? " · yours" : t.custom ? " · JSON" : IMAGE_MODELS[t.model] ? ` · ${esc(IMAGE_MODELS[t.model].short)}` : ""}${on ? ico("check") : ""}</span>${btn("delTake", ico("x"), takeData("image", t), "small icon", "Remove from the list (file stays on disk)")}</span>
      </span>`;
  }).join("")}</div>` : "";
  const videoList = videoTakes.length ? `<div class="takes">${videoTakes.map((t) => {
    const on = shot.video && t.file === shot.video.file;
    return `<span class="chip ${on ? "on" : ""}"><span>v${t.version} · ${t.duration.toFixed(1)}s${t.mode === "lipsync" ? " · voice-driven" : ""}</span>${on ? ico("check") : ""}
        ${btn("preview", ico("play"), { file: t.file }, "small icon", "Play in Premiere's Source Monitor")}
        ${on ? "" : btn("useTake", "Use", takeData("video", t), "small")}
        ${btn("delTake", ico("x"), takeData("video", t), "small icon", "Remove from the list (file stays on disk)")}</span>`;
  }).join("")}</div>` : "";

  return `
  <div class="card shot-card ${S.selection.includes(id) ? "selected" : ""}" data-card="${id}" data-menu="shot:${id}">
    <div class="card-head">
      <span class="num" data-action="toggleShot" data-shot="${id}" title="Collapse">${ico("open")}#${i + 1}</span>
      <input type="text" class="grow title" data-bind="shot.${id}.title" value="${attr(shot.title)}"/>
      ${btn("menu", ico("more"), { menu: `shot:${id}` }, "icon", "More actions")}
      ${btn("delShot", ico("x"), d, "icon danger", "Delete shot")}
    </div>
    ${preview ? `<div class="preview">${preview}</div>` : ""}
    <div class="two">
      ${field("Who (comma-separated)", `shot.${id}.characters`, (shot.characters || []).join(", "))}
      ${field("Where", `shot.${id}.location`, shot.location)}
    </div>
    <div class="two">
      ${field("When", `shot.${id}.time`, shot.time)}
      ${field("Framing / camera", `shot.${id}.framing`, shot.framing)}
    </div>
    <label class="field"><span>Camera faces</span><select data-bind="shot.${id}.view" title="The wall of the place the camera looks at, as seen from the entrance. The location's picture of that side is used, and the staging puts everyone on the side of the frame the scene's blocking gives them.">
      ${[["", "Not set (the far wall)"], ["front", "The far wall (from the entrance)"], ["reverse", "The entrance (from the far end)"], ["left", "The left wall"], ["right", "The right wall"]].map(([v, l]) => `<option value="${v}" ${(shot.view || "") === v ? "selected" : ""}>${l}</option>`).join("")}
    </select></label>
    ${shot.mv ? `<div class="mvshot row"><span class="small">${ico("music")} Song <b>${songClock(shot.mv.start)}–${songClock(shot.mv.end)}</b></span><label class="check small" title="The singer sings in this shot: it is voice-driven from the song's vocals"><input type="checkbox" data-bind="mvshot.${id}.sings" ${shot.mv.sings ? "checked" : ""}/> <span>Sings</span></label><input type="text" class="grow" data-bind="mvshot.${id}.words" value="${attr(shot.mv.words || "")}" placeholder="The words sung here (optional)"/></div>` : ""}
    ${field("Action", `shot.${id}.description`, shot.description, "textarea")}
    ${field("Image prompt", `shot.${id}.imagePrompt`, shot.imagePrompt, "textarea")}
    ${field("Director's note for the staging (followed before anything else)", `shot.${id}.stagingNote`, shot.stagingNote || "", "text", 'placeholder="e.g. Dwyer stands outside the car at the driver\'s window; Milo sits in the driver\'s seat"')}
    ${field("Staging: camera, where everyone is, poses, sizes", `shot.${id}.staging`, shot.staging || "", "textarea")}
    <div class="media stagingline"><span class="small muted grow">${esc(stagedNote)}</span>${jobBtn("staging", "stageShot", lab("spark", shot.staging ? "Restage" : "Stage with AI"), d, "small", `Have the text model (${c.llm.provider}) work out the frame: camera, positions, poses and how big everyone is`)}</div>
    ${field("Motion prompt (video)", `shot.${id}.motionPrompt`, shot.motionPrompt, "textarea")}
    <div class="two">
      ${field("Min. duration (s)", `shot.${id}.duration`, shot.duration, "number", `step="0.5" min="1" ${shot.cut ? "disabled" : ""}`)}
      <label class="field"><span>Seed</span><div class="row"><input type="number" data-bind="shot.${id}.seed" value="${attr(shot.seed ?? "")}" placeholder="random"/>${btn("reseed", ico("shuffle"), d, "icon", "New random seed")}</div></label>
    </div>
    <div class="facts small muted">
      <div>${shot.cut ? `${ico("lock")}Locked cut: ` : "On screen "}<b>${len.toFixed(1)}s</b>${span ? ` (dialogue ${span.toFixed(1)}s)` : ""} · video ${vlen.toFixed(1)}s${len > vlen + 0.01 ? `, still holds ${(len - vlen).toFixed(1)}s` : ""}</div>
    </div>
    ${issues.map((it) => `<div class="issue ${it.level}">${ico(it.level === "warn" ? "warn" : "info")}<span>${esc(it.msg)}</span>${it.fix === "split" && !shot.altOf ? btn("fitShot", "Fit to limits", d, "small") : ""}</div>`).join("")}
    ${shot.altOf ? "" : (() => { const own = Cuts.cutsOf(S.project).filter((x) => x.versions && x.versions[shot.id]); return own.length ? `<div class="small muted">Has its own version in ${own.map((x) => `“${esc(x.name)}”`).join(", ")} (Cuts tab): changes here do not reach ${own.length === 1 ? "it" : "them"}.</div>` : ""; })()}

    <h3>References</h3>
    ${refRows}
    <div class="refs small muted"><span>Sent with this shot:</span>${refChips || (refRows ? "" : " none")}</div>
    ${c.image.provider === "comfyui" ? (() => {
      const pick = W.pickImageWorkflow(c.image.providers.comfyui, refs.refs.length);
      return pick.workflow ? `<div class="small muted wfpick">Uses the ${pick.builtin ? "built-in" : "custom"} <b>${pick.withRefs ? "reference-image" : "text-to-image"}</b> workflow${pick.withRefs ? ` (${refs.refs.length} reference${refs.refs.length === 1 ? "" : "s"})` : " (no references to send)"}.</div>` : "";
    })() : ""}
    ${D.maxRefs(c) ? "" : `<div class="issue info">${ico("info")}<span>${c.image.provider === "comfyui" ? "No ComfyUI image workflow with reference slots is loaded. In Settings → Image generation, load one as the reference-image workflow or turn builtinWorkflows on." : `${esc(c.image.provider)} takes no reference images.`}</span></div>`}
    <div class="media">${btn("addShotRef", lab("plus", "Add reference image…"), d, "", "Add a picture to guide this shot (a pose, a prop, a palette…) and say what it is for")}</div>

    <h3>Image</h3>
    <div class="media">
      ${pills.image}
      ${jobBtn(imgKey, "genImage", shot.image ? lab("plus", "Take") : lab("image", "Generate image"), d, shot.image ? "" : "primary")}
      ${S.jobs.has(imgKey) ? "" : btn("genImage", "×3", { ...d, takes: 3 }, "", "Generate three takes to choose from")}
      ${btn("ownImage", lab("up", "Yours…"), { ...d, own: "image" }, "", "Use a picture of your own as this shot's take: from the PC, or from the phone's photos. It is kept as it is, and animated like any other.")}
      ${btn("toggleJson", lab("code", "JSON"), { ...d, kind: "image" }, S.json[`${id}:image`] ? "on" : "", "The JSON this shot's next picture is made from: copy it, or change it and make a take from it")}
    </div>
    ${failure(imgKey)}
    ${renderJsonBox(shot, "image")}
    ${imageStrip}
    ${renderIssues(shot)}

    <h3>Video</h3>
    <div class="media">
      ${pills.video}
      ${shot.image ? jobBtn(vidKey, "animate", shot.video ? lab("plus", "Take") : lab("video", "Animate"), d, shot.video ? "" : "primary") : `<span class="small muted">needs an image first</span>`}
      ${shot.image && !S.jobs.has(vidKey) ? btn("animate", "×3", { ...d, takes: 3 }, "", "Render three takes to choose from") : ""}
      ${btn("toggleJson", lab("code", "JSON"), { ...d, kind: "video" }, S.json[`${id}:video`] ? "on" : "", "The JSON this shot's next video is made from: copy it, or change it and make a take from it")}
      <select data-bind="shot.${id}.videoMode" style="width:auto" title="Voice-driven: the shot's voice track drives the performance. Prompt only: animated from the motion prompt, nobody speaks.">
        ${[["auto", `Auto (${mode === "lipsync" ? "voice-driven" : "prompt only"})`], ["lipsync", "Voice-driven"], ["motion", "Prompt only"]].map(([v, l]) => `<option value="${v}" ${(shot.videoMode || "auto") === v ? "selected" : ""}>${l}</option>`).join("")}
      </select>
    </div>
    ${(() => {
      // In one line: what will drive this shot's video.
      const talking = P.onScreenLines(S.project, shot);
      const comfy = c.video.provider === "comfyui" ? W.pickVideoWorkflow(c.video.providers.comfyui, mode) : null;
      const via = comfy && comfy.workflow ? ` (${comfy.builtin ? "built-in LTX 2.5 workflow" : "your workflow"})` : "";
      if (mode === "lipsync") return `<div class="small muted wfpick"><b>Voice-driven:</b> ${talking.length ? `the voice track of ${talking.map((l) => esc(l.speaker)).filter((n, k, a) => a.indexOf(n) === k).join(", ")} drives the animation` : "no visible character has a line in this shot, so there is no voice to follow"}${via}.</div>`;
      return `<div class="small muted wfpick"><b>Prompt only:</b> animated from the motion prompt${comfy && comfy.silent ? ", with a silent track so nobody speaks" : ""}${via}.${talking.length ? " A visible character has a line here: choose Voice-driven to have them say it." : ""}</div>`;
    })()}
    ${failure(vidKey)}
    ${renderJsonBox(shot, "video")}
    ${videoList}
    ${shot.video && S.config.ui?.inlinePlayer && host.features().video ? `<div class="preview"><video class="player" controls data-video="${attr(shot.video.file)}"></video></div>` : ""}

    <h3>Voice clips</h3>
    ${shot.lines.map((l) => renderLine(shot, l)).join("")}
    <div class="row">${btn("addLine", lab("plus", "Line"), d)}${shot.lines.length ? btn("genShotAudio", lab("voice", "Generate all in shot"), d) : ""}<span class="grow"></span>${shot.altOf ? "" : btn("ownSound", lab("up", "Sound of yours…"), { ...d, own: "audio" }, "", "Add a sound of your own at the start of this shot: it goes on the Score tab as an effect, where you can move it")}</div>
  </div>`;
}

/** A shot's JSON box: the request its next picture ("image") or video is made from, to copy, change and make a take from. */
function renderJsonBox(shot, kind) {
  const st = S.json[`${shot.id}:${kind}`];
  if (!st) return "";
  let text = st.draft;
  if (text == null) {
    try { text = JSON.stringify(kind === "image" ? P.imageRequest(S.project, shot, S.config) : P.videoRequest(S.project, shot, S.config), null, 2); } catch (e) { text = `{ "error": ${JSON.stringify(String(e.message || e))} }`; }
  }
  const id = `json-${shot.id}-${kind}`, d = { shot: shot.id, kind };
  const key = `${kind === "image" ? "img" : "vid"}:${shot.id}`, wfKey = `wf:${shot.id}:${kind}`;
  const comfy = (kind === "image" ? S.config.image.provider : S.config.video.provider) === "comfyui";
  const restage = kind === "image" && st.draft == null && ["missing", "stale"].includes(Staging.stagingStatus(S.project, shot)) && S.config.image.staging !== false;
  return `
    <div class="jsonbox">
      <div class="small muted">${kind === "image" ? "What is sent to make this shot's next picture." : "What is sent to make this shot's next video."} Copy it, or change the prompt, negative or seed${kind === "image" ? " (or the references: files of the story folder, in the order the prompt names them)" : ", the mode (lipsync or motion) or the frames"} and make a take from it.${st.draft != null ? " <b>Changed by you.</b>" : ""}${restage ? " The staging is written before the next picture, so a plain Take may say more than this." : ""}</div>
      <textarea class="json" id="${id}" rows="12" spellcheck="false" data-bind="json.${shot.id}.${kind}">${esc(text)}</textarea>
      <div class="media">
        ${btn("copyJson", lab("check", "Copy"), { target: id }, "small", "Copy this JSON")}
        ${kind === "video" && !shot.image ? `<span class="small muted">needs an image first</span>` : jobBtn(key, "jsonTake", lab("plus", "Make a take from this"), d, "small primary", "Make a take exactly from this JSON")}
        ${st.draft != null ? btn("resetJson", lab("undo", "Back to the shot's"), d, "small", "Forget your changes: show what the shot would send now") : ""}
        ${comfy ? jobBtn(wfKey, "comfyJson", lab("tool", "ComfyUI workflow"), d, "small", "The ComfyUI workflow itself, filled in from this JSON, with its pictures uploaded to ComfyUI: copy it, or open the file it is kept in (json/…) in ComfyUI to run it there") : ""}
      </div>
      ${failure(wfKey)}
      ${st.workflow ? `<textarea class="json" id="${id}-wf" rows="8" readonly spellcheck="false">${esc(st.workflow)}</textarea>
      <div class="media">${btn("copyJson", lab("check", "Copy workflow"), { target: `${id}-wf` }, "small", "Copy the filled-in ComfyUI workflow (API format)")}</div>` : ""}
    </div>`;
}

function renderLine(shot, line) {
  const key = `line:${line.id}`;
  const st = P.lineStatus(S.project, line, S.config);
  const voice = P.resolveVoice(S.project, line, S.config);
  const status = S.jobs.has(key) ? jobPill(key, "generating…")
    : S.errors.has(key) ? pill("err", "failed", S.errors.get(key))
    : line.cutMuted ? pill("stale", "removed in the cut", "This line was deleted from the locked sequence")
    : st === "ok" ? pill("ok", `${line.audio.duration ? line.audio.duration.toFixed(1) + "s" : "ok"} · v${line.audio.version}${line.audio.user ? " · yours" : ""}`, line.audio.file)
    : st === "stale" ? pill("stale", "text/voice changed", "Regenerate to update")
    : pill("", `~${P.lineDuration(line).toFixed(1)}s est.`);
  const b = `line.${shot.id}.${line.id}`;
  const d = { shot: shot.id, line: line.id };
  const takes = P.takesOf(line, "audio");
  const takeChips = takes.length > 1 ? takes.map((t) => {
    const on = line.audio && t.file === line.audio.file;
    return `<span class="chip ${on ? "on" : ""}"><span>v${t.version}${t.user ? " · yours" : ""}</span>${on ? ico("check") : ""}${btn("preview", ico("play"), { file: t.file }, "small icon", "Play")}${on ? "" : btn("useTake", "Use", { ...d, kind: "audio", file: t.file }, "small")}</span>`;
  }).join("") : "";
  return `
    <div class="line" data-menu="line:${shot.id}:${line.id}">
      <div class="row">
        <input type="text" class="speaker" data-bind="${b}.speaker" value="${attr(line.speaker)}" placeholder="Speaker"/>
        <input type="text" class="voice" data-bind="${b}.voice" value="${attr(line.voice)}" placeholder="${attr(voice || "voice")}" title="Voice override (blank = cast voice)" list="voice-options"/>
        <input type="text" class="grow" data-bind="${b}.direction" value="${attr(line.direction)}" placeholder="Delivery (e.g. whispering)"/>
        ${btn("delLine", ico("x"), d, "icon danger", "Delete line")}
      </div>
      <div class="row linetext"><textarea class="grow" rows="2" data-bind="${b}.text" placeholder="Line text">${esc(line.text)}</textarea></div>
      <div class="media">
        ${jobBtn(key, "genLine", line.audio ? lab("plus", "Take") : lab("voice", "Generate"), d)}
        ${btn("ownLine", lab("up", "Yours…"), { ...d, own: "audio" }, "", "Use a recording of your own for this line: from the PC, or recorded or chosen on the phone")}
        ${line.audio && takes.length < 2 ? btn("preview", lab("play", "Play"), { file: line.audio.file }, "", "Play in Premiere's Source Monitor") : ""}
        ${status}${takeChips}
      </div>
    </div>`;
}

/** The Score tab: every cue with its description, the shots it covers and its takes. */
/* ---------------- publish: the YouTube text and the thumbnail ---------------- */

/** The text model writes the title, description, tags, hashtags and an idea for the thumbnail. */
function runWritePublish() {
  return job("publish", `Writing the YouTube text with ${S.config.llm.provider}`, async (c) => {
    const notes = await Publish.writePublish({ project: S.project, config: S.config, ctx: c });
    for (const n of notes) log(`YouTube text: ${n}.`);
    const p = S.project.publish;
    log(`YouTube text written: ${p.titles.length} title(s), a description of ${p.description.length} characters, ${Publish.splitTags(p.tags).length} tag(s), ${p.hashtags.split(/\s+/).filter(Boolean).length} hashtag(s), and an idea for the thumbnail. Everything can be edited on the Publish tab.`);
  });
}

/**
 * A copy of a thumbnail take as JPG at exactly 1280x720 and under YouTube's 2 MB, where the panel can
 * draw pictures (a canvas). The take remembers it; without a canvas the take stays as it was drawn.
 */
async function thumbToJpeg(take) {
  if (typeof document === "undefined" || !S.folder || !take) return null;
  const { thumbWidth: W, thumbHeight: H, thumbBytes } = Publish.LIMITS;
  let url = "";
  try {
    const canvas = document.createElement("canvas");
    const g = canvas && typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
    if (!g || typeof Image === "undefined" || typeof Blob === "undefined" || !URL.createObjectURL) return null;
    const bytes = await S.folder.readBytes(take.file);
    url = URL.createObjectURL(new Blob([bytes], { type: extToMime(extOf(take.file)) }));
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      const timer = setTimeout(() => reject(new Error("the picture did not load")), 8000);
      i.onload = () => { clearTimeout(timer); resolve(i); };
      i.onerror = () => { clearTimeout(timer); reject(new Error("the picture could not be read")); };
      i.src = url;
    });
    canvas.width = W; canvas.height = H;
    // Fill the frame and crop what sticks out, so the file is 16:9 whatever size the model drew.
    const scale = Math.max(W / img.width, H / img.height);
    g.drawImage(img, (W - img.width * scale) / 2, (H - img.height * scale) / 2, img.width * scale, img.height * scale);
    for (const quality of [0.92, 0.85, 0.75, 0.6]) {
      const data = canvas.toDataURL("image/jpeg", quality);
      const raw = atob(data.slice(data.indexOf(",") + 1));
      if (raw.length > thumbBytes && quality > 0.6) continue;
      const out = new Uint8Array(raw.length);
      for (let k = 0; k < raw.length; k++) out[k] = raw.charCodeAt(k);
      const file = take.file.replace(/\.[^.]+$/, "") + ".jpg";
      await S.folder.writeBytes(file, out);
      take.jpg = file;
      take.jpgBytes = out.length;
      return file;
    }
  } catch (e) {
    log(`The thumbnail was kept as drawn; a JPG copy could not be made (${e.message}).`);
  } finally {
    if (url && URL.revokeObjectURL) URL.revokeObjectURL(url);
  }
  return null;
}

function runThumbnail(takes = 1) {
  return job("thumb", "Thumbnail", async (c) => {
    for (let i = 0; i < takes; i++) {
      c.cancel.check();
      if (takes > 1) c.onProgress(`take ${i + 1} of ${takes}…`);
      const t = await Publish.generateThumbnail({ project: S.project, config: S.config, io: S.folder, ctx: c });
      const jpg = await thumbToJpeg(t);
      c.made(t.file, "image", `thumbnail v${t.version}${IMAGE_MODELS[t.model] ? ` · ${IMAGE_MODELS[t.model].short}` : ""}`);
      log(jpg ? `Thumbnail v${t.version}: ${S.folder.abs(jpg)} (1280×720 JPG, ${Math.round(t.jpgBytes / 1024)} KB), ready to upload.` : `Thumbnail v${t.version}: ${S.folder.abs(t.file)}.`);
      render();
    }
  });
}

/* ---------------- render: the film as one file, exported by Premiere ---------------- */

/** Resolves with the size of a file once it is on disk and has stopped growing. */
async function waitForFile(abs, cancel, { appearMs = 180000, stillMs = 2500 } = {}) {
  const t0 = Date.now();
  let last = -1, since = Date.now();
  for (;;) {
    cancel.check();
    const size = await io.fileSize(abs);
    if (size !== last) { last = size; since = Date.now(); }
    else if (size > 0 && Date.now() - since >= stillMs) return size;
    if (!size && Date.now() - t0 > appearMs) throw new Error("Premiere wrote no file. Try exporting the sequence by hand (File, Export, Media), then “Choose a file” here.");
    await sleep(500);
  }
}

/** The export preset to render with: the user's own file, or Premiere's own for the size chosen. { path, name } */
async function findRenderPreset(wanted) {
  const r = S.config.publish.render;
  const own = wanted ? "" : String(r.preset || "").trim();
  if (own) {
    if (!(await io.fileSize(own))) throw new Error(`The export preset is not there: ${own}. Empty “preset” under Settings, Publish, to use Premiere's own.`);
    return { path: own, name: own.split(/[\\/]/).pop().replace(/\.epr$/i, "") };
  }
  const size = wanted || (Render.SIZES[r.size] ? r.size : "2160");
  const all = await premiere.exportPresets();
  const hit = Render.pickPreset(all, size);
  if (hit) return hit;
  throw new Error(all.length
    ? `None of Premiere's ${all.length} export presets fits “${Render.SIZES[size].label}”. Choose another size, or save a preset in Premiere's Export page and put the path of its .epr file under Settings, Publish, preset.`
    : "Premiere's export presets were not found on this computer. In Premiere's Export page choose the settings you want and save them as a preset, then put the path of that .epr file under Settings, Publish, preset. Or export by hand and use “Choose a file”.");
}

/**
 * Export the sequence that is open in the Timeline as a take of the Publish tab.
 * what: { kind ("render"), owner (where the take is kept: the Publish tab, or a Short), tall (it is a Short), sequence (the Short's own sequence), size (a preset size, or "" for the
 * setting), name ("" | "Short"), intro: [files that go before it] }. Returns the take.
 */
async function exportOpenSequence(c, what) {
  if (!premiere.exportSequence) throw new Error("This build cannot export from Premiere. Export by hand (File, Export, Media), then “Choose a file”.");
  const pub = Publish.ensurePublish(S.project);
  const owner = what.owner || pub; // the Short a render belongs to keeps it with its own takes
  // The film and its Short are both sequences: the right one has to be the one that is open.
  if (premiere.activeSequence) {
    const open = await premiere.activeSequence();
    if (!open) throw new Error("Open the sequence in the Timeline first");
    const tall = open.height > open.width;
    if (open.width && what.tall && !tall) throw new Error(`“${open.name}” is open, and it is not the Short. Open the Short's sequence in the Timeline (or press “Make the Short”), then render.`);
    if (open.width && !what.tall && tall) throw new Error(`The vertical sequence “${open.name}” is open. Open the film's sequence in the Timeline, then render.`);
    // With several Shorts, the one open has to be this one.
    if (what.sequence && open.name && open.name !== what.sequence && /\bShort\b/.test(open.name)) throw new Error(`“${open.name}” is open, but this is ${what.name}, whose sequence is “${what.sequence}”. Open that one in the Timeline, then render.`);
  }
  const intro = (what.intro || []).filter(Boolean);
  for (const f of intro) if (!(await io.fileSize(f))) throw new Error(`The clip that goes before the film is not there: ${f}. Put the file back, or take it off the list under Publish, Video.`);
  c.onProgress("finding the export preset…");
  const preset = await findRenderPreset(what.size);
  const version = P.nextVersion(owner, what.kind);
  const file = Render.renderFile(S.project, version, what.name);
  const abs = S.folder.abs(file);
  // The text for the upload page goes beside the film (and the folder Premiere writes into exists).
  await S.folder.writeText("publish/youtube.txt", Publish.youtubeText(S.project));
  c.onProgress(`Premiere is exporting with “${preset.name}”…`);
  log(`Rendering the open sequence with Premiere's preset “${preset.name}”${intro.length ? `, with ${intro.length === 1 ? "the clip" : `${intro.length} clips`} before it` : ""}. Premiere is busy until it is done and shows the progress itself.`);
  const t0 = Date.now();
  const seq = await premiere.exportSequence({ output: abs, preset: preset.path, waitForFile: () => waitForFile(abs, c.cancel), intro, config: S.config, title: S.project.title, log });
  const bytes = await waitForFile(abs, c.cancel, { appearMs: 20000 });
  const take = P.addTake(owner, what.kind, { file, version, preset: preset.name, sequence: seq.name, width: seq.width, height: seq.height, seconds: seq.seconds, bytes, ...(intro.length ? { intro: intro.length } : {}), at: Date.now() });
  c.made(file, "video", `${what.tall ? what.name : "render"} v${version} · ${preset.name}${intro.length ? " · with intro" : ""}`);
  log(`Rendered “${seq.name}” in ${fmtTime((Date.now() - t0) / 1000)}: ${abs} (${Render.megabytes(bytes)}).`);
  scheduleSave();
  return take;
}

function runRender() {
  const intro = Array.isArray(S.config.publish.render.intro) ? S.config.publish.render.intro : [];
  return job("render", "Rendering the film in Premiere", (c) => exportOpenSequence(c, { kind: "render", tall: false, size: "", name: "", intro }));
}

/* ---------------- updates ---------------- */

const updateSource = () => { const u = S.config.update; return { repo: u.repo, branch: u.branch, folder: u.folder }; };

/** Is there a newer release? `quiet`: the check when Premiere starts, which says nothing unless there is. */
function runUpdateCheck(quiet) {
  if (S.update.checking) return null;
  S.update.checking = true;
  if (!quiet) render();
  return (async () => {
    const token = await io.getSecret(S.config.update.tokenName);
    try {
      const latest = await Update.latestRelease({ fetch: ctx(makeCancel()).fetch, token, ...updateSource() });
      S.update.latest = latest;
      S.config.update.lastCheck = Date.now();
      scheduleConfigSave();
      const newer = latest && Update.compareVersions(latest.version, VERSION) > 0;
      S.update.status = newer ? `AI Storyboard ${latest.version} is available (this is ${VERSION}).` : `AI Storyboard ${VERSION} is the newest version.`;
      if (newer || !quiet) log(S.update.status);
      return newer ? latest : null;
    } catch (e) {
      S.update.status = e.message;
      if (!quiet) log(`Checking for updates: ${e.message}`, true);
      return null;
    } finally {
      S.update.checking = false;
      render();
    }
  })();
}

function runUpdateInstall() {
  return job("update", "Updating AI Storyboard", async (c) => {
    const u = host.updater && host.updater();
    const latest = S.update.latest;
    if (!latest || Update.compareVersions(latest.version, VERSION) <= 0) throw new Error("There is no newer version to install. Check for updates first.");
    if (!u) {
      // The UXP plugin is installed by Creative Cloud: show where the new one is.
      const s = updateSource();
      if (host.openUrl) host.openUrl(`https://github.com/${s.repo}/tree/${encodeURIComponent(s.branch)}/${s.folder}`);
      throw new Error(`This version of the plugin cannot install itself. Download AI-Storyboard-${latest.version}-Premiere-25.6-and-newer.zip from the page that opened, and install it as before.`);
    }
    for (const [key] of S.jobs) if (key !== "update") throw new Error("Something is still running. Wait for it, or press Abort, then update.");
    c.onProgress(`downloading ${latest.version}…`);
    const token = await io.getSecret(S.config.update.tokenName);
    const bytes = await Update.downloadRelease({ fetch: c.fetch, token, release: latest, ...updateSource() });
    c.onProgress("checking it…");
    const ext = Update.extensionFromZip(Update.readZip(bytes, u.inflateRaw), { version: latest.version });
    const before = u.fs.readFileSync(u.path.join(u.root, "CSXS", "manifest.xml"), "utf8");
    c.onProgress("installing…");
    await flushSave();
    const done = Update.installFiles({ ...u, files: ext.files });
    S.update.installed = ext.version;
    S.update.restart = Update.needsRestart(before, ext.manifest);
    log(`AI Storyboard ${ext.version} is installed (${done.written} files${done.removed ? `, ${done.removed} old ones removed` : ""}). ${S.update.restart ? "This update changes how Premiere loads the plugin: press “Restart Premiere” under Settings, Updates." : "The panel loads it now."} ${done.from} is kept: “Go back” under Settings, Updates restores it.`);
    if (!S.update.restart) await reloadPanelsNow(u.root);
  });
}

/** Everything the story has waiting to be saved, saved now (before files change under the panel). */
async function flushSave() {
  try { if (S.folder) await saveProject(); } catch { /* the save after the reload catches up */ }
}

/** The bar at the top that says a newer version is there. */
function renderUpdateBar() {
  const l = S.update.latest;
  if (!l || Update.compareVersions(l.version, VERSION) <= 0 || S.update.dismissed === l.version || S.update.installed) return "";
  return `<div class="issue info updatebar">${ico("up")}<span class="grow">AI Storyboard <b>${esc(l.version)}</b> is available.</span>${jobBtn("update", "installUpdate", host.updater ? "Update now" : "Download", {}, "small primary", host.updater ? "Downloads it, installs it over this version and loads it. This version is kept to go back to." : "Opens the release folder")}${S.jobs.has("update") ? "" : btn("laterUpdate", "Later", {}, "small ghost")}</div>`;
}

/** Settings → Updates: the key, the check, the install, going back, and restarting Premiere. */
function renderUpdateSettings() {
  const c = S.config.update;
  const u = host.updater ? host.updater() : null;
  const back = u ? Update.backupVersion(u) : "";
  // The version in the extension folder now (after an update, before the panel has loaded it, it is not this panel's own).
  let onDisk = VERSION;
  try { if (u) onDisk = Update.bundleVersion(u.fs.readFileSync(u.path.join(u.root, "CSXS", "manifest.xml"), "utf8")) || VERSION; } catch { /* keep this panel's */ }
  const l = S.update.latest;
  const newer = l && Update.compareVersions(l.version, VERSION) > 0 && !S.update.installed;
  const note = (html) => `<div class="small muted note">${html}</div>`;
  return `
      ${note(`This is AI Storyboard <b>${esc(VERSION)}</b>. New versions are read from the release folder of <code>${esc(c.repo)}</code> (branch <code>${esc(c.branch)}</code>) on GitHub. The plugin reads it with a key of your own.`)}
      ${S.update.token ? "" : `<ol class="steps small">
        <li>On GitHub, make a fine-grained key: ${btn("openLink", "Open", { url: "https://github.com/settings/personal-access-tokens/new" }, "ghost small", "github.com/settings/personal-access-tokens/new")}</li>
        <li>Name it (say “AI Storyboard updates”), and an expiry as long as you like. Repository access: <b>Only select repositories</b>, then <b>${esc(c.repo.split("/")[1] || c.repo)}</b>.</li>
        <li>Permissions, Repository permissions: <b>Contents</b>, <b>Read-only</b>. Nothing else. Press Generate and copy the key.</li>
        <li>Paste it below and press Save.</li>
      </ol>`}
      <label class="field"><span>GitHub key${S.update.token ? " (saved)" : ""}</span><span class="row"><input type="password" class="grow" id="secret-${attr(c.tokenName)}" placeholder="${S.update.token ? "saved: type to replace" : "github_pat_…"}"/>${btn("saveSecret", "Save", { name: c.tokenName }, "small")}</span></label>
      <div class="toolbar">
        ${btn("checkUpdate", lab("sync", S.update.checking ? "Checking…" : "Check for updates"), {}, newer ? "" : "primary")}
        ${newer ? jobBtn("update", "installUpdate", lab("up", u ? `Update to ${esc(l.version)}` : `Download ${esc(l.version)}`), {}, "primary", u ? "Downloads it, installs it over this version and loads it" : "Opens the release folder") : ""}
        ${S.jobs.has("update") ? jobPill("update", "updating…") : ""}
        ${u && premiere.saveProject ? btn("restartPremiere", lab("sync", "Restart Premiere"), {}, S.update.restart ? "primary" : "ghost", "Saves the project, closes Premiere and starts it again with this project") : ""}
        ${back && back !== onDisk ? btn("undoUpdate", `Go back to ${esc(back)}`, {}, "ghost", "Puts the version that was there before the last update back") : ""}
      </div>
      ${S.update.status ? note(esc(S.update.status)) : ""}
      ${S.update.restart ? `<div class="issue warn">${ico("warn")}<span>${esc(S.update.installed)} is installed. It changes how Premiere loads the plugin: press <b>Restart Premiere</b> (the project is saved first).</span></div>` : ""}
      ${note(u ? "An update writes the new files over this version and loads them; the version that was there is kept, and “Go back” restores it. Updates that change how Premiere loads the plugin need Premiere to start again: “Restart Premiere” saves the project first." : "This version of the plugin is installed by Creative Cloud and cannot install itself: an update shows where to download the new one.")}
      ${scalarFields(c, "update", ["tokenName", "lastCheck"])}`;
}

/* ---------------- ideas: what to make next, and its script ---------------- */

/** Which chart the trends are read from: the country, and the category ("" for all of them). */
function trendScope() {
  const cfg = S.config.ideas || {};
  const cat = cfg.category === "" || cfg.category == null ? String(S.config.publish.youtube.categoryId || "") : String(cfg.category);
  return { region: String(cfg.region || "US").toUpperCase(), categoryId: cat === "0" ? "" : cat, query: String(S.ideaBrief || "").trim() };
}

/** Are the trends kept with the story for this topic, country and category, and less than half an hour old? */
function trendsFresh() {
  const t = S.project.trends, s = trendScope();
  return !!t && Date.now() - t.at < 30 * 60000 && t.region === s.region && t.categoryId === s.categoryId && t.query === s.query && (!!t.popular.length || !S.yt.token || (S.config.ideas || {}).usePopular === false);
}

/** Read what is trending (the chart and the searches) and keep it with the story. */
async function gatherTrendsNow(c) {
  const cfg = S.config.ideas || {};
  const s = trendScope();
  const token = S.yt.token && cfg.usePopular !== false ? YT.tokenSource({ fetch: c.fetch, ...(await youtubeKeys()) }) : null;
  c.onProgress("looking at YouTube…");
  const t = await Ideas.gatherTrends({ fetch: c.fetch, token, ...s, query: cfg.useSearches === false ? "" : s.query, cancel: c.cancel, log });
  S.project.trends = t;
  scheduleSave();
  return t;
}

function runTrends() {
  return job("trends", "Reading YouTube trends", async (c) => {
    const t = await gatherTrendsNow(c);
    log(`Trends: ${t.popular.length} popular videos, ${t.tags.length} tags among them, ${t.searches.length} search phrases${t.query ? ` for “${t.query}”` : ""}.${t.notes.length ? ` (${t.notes.join("; ")})` : ""}`);
  });
}

function runIdeas() {
  return job("ideas", "Finding ideas", async (c) => {
    const cfg = S.config.ideas || {}, y = S.config.publish.youtube;
    const brief = String(S.ideaBrief || "").trim();
    // The trends read for the Trends view are used when they are fresh; otherwise they are read now.
    const t = trendsFresh() ? S.project.trends : await gatherTrendsNow(c);
    const sources = { popular: t.popular, searches: t.searches.slice(0, 30) };
    c.onProgress(`asking ${S.config.llm.provider}…`);
    const list = await Ideas.findIdeas({ project: S.project, config: S.config, ctx: c, brief, seconds: Number(cfg.seconds) || 60, look: D.lookOf(S.project, S.config), channel: y.channel ? y.channel.title : "", sources });
    scheduleSave();
    const from = [sources.popular.length ? `${sources.popular.length} videos that are popular on YouTube now` : "", sources.searches.length ? `${sources.searches.length} things people search for` : ""].filter(Boolean).join(" and ");
    log(`${list.length} ideas${from ? `, from ${from}` : ""}. Pick one on the Script tab and its script is written.`);
  });
}

function runIdeaScript(idea) {
  return job("ideascript", `Writing “${idea.title}”`, async (c) => {
    const seconds = Number((S.project.ideas || {}).seconds) || Number((S.config.ideas || {}).seconds) || 60;
    const script = await Ideas.writeScript({ idea, config: S.config, ctx: c, seconds, look: D.lookOf(S.project, S.config) });
    Ideas.adoptIdea(S.project, idea, script);
    const pub = Publish.ensurePublish(S.project);
    if (!pub.thumbConcept && idea.thumbnail) pub.thumbConcept = idea.thumbnail;
    scheduleSave();
    log(`The script of “${idea.title}” is on the Script tab. Read it, change what you like, then press Make film.`);
  });
}

/* ---------------- the Short: a vertical cut for YouTube Shorts ---------------- */

const shortExport = (s) => ({ kind: "render", owner: s, tall: true, size: "source", name: Shorts.shortName(s), sequence: s.sequence || "", intro: [] });

function runShortPick() {
  const s = Shorts.ensureShort(S.project);
  const revising = !!(s.shots.length && String(s.notes || "").trim());
  return job("shortpick", revising ? `Revising ${Shorts.shortName(s)}` : `Choosing ${Shorts.shortName(s)}`, async (c) => {
    const said = await Shorts.pickShort({ project: S.project, config: S.config, ctx: c, short: s });
    for (const n of said) log(`${Shorts.shortName(s)}: ${n}.`);
    scheduleSave();
    log(`${Shorts.shortName(s)}${revising ? ", revised to the notes" : ""}: shots ${Shorts.shotsText(S.project, s)} (${Math.round(Shorts.lengthOf(S.project, S.config, Shorts.shotsOf(S.project, s)))}s), under “${s.caption}”. Press “Make the Short” to build and render it.`);
  });
}

function runShortMake() {
  const s = Shorts.ensureShort(S.project);
  return job("short", `Making ${Shorts.shortName(s)}`, async (c) => {
    if (!S.project.shots.length) throw new Error("There are no shots yet: the Short is cut from the film.");
    if (!s.shots.length) {
      s.shots = Shorts.defaultPick(S.project, S.config);
      log("No shots were chosen for the Short, so it is the film's opening. “Pick with AI” chooses the strongest part.");
    }
    const { story, config: cfg, total } = Shorts.shortStory(S.project, S.config, s);
    if (total > Shorts.BEST.most) throw new Error(`The shots chosen run ${Math.round(total)} seconds; YouTube takes up to ${Shorts.BEST.most} as a Short. Take some off.`);
    c.onProgress("building its sequence…");
    await P.ensureCards({ project: S.project, config: S.config, io: S.folder });
    const version = (Number(s.version) || 0) + 1;
    const background = await Shorts.writeBackground({ project: S.project, config: S.config, io: S.folder, version, total, short: s });
    const out = await premiere.assembleSequence({
      project: story, io: S.folder, config: cfg, log,
      name: `${S.project.title || "Story"} – ${Shorts.shortName(s)} v${version}`,
      // The background card goes in with the score: under the pictures, for the whole length.
      score: async (audioTracks) => [background, ...(await Score.prepareScore({ project: story, config: cfg, io: S.folder, audioTracks, log }))],
    });
    s.version = version;
    s.sequence = out.name;
    scheduleSave();
    log(`Built “${out.name}” (${total.toFixed(1)}s, 1080×1920). It is a sequence like any other: change what you like there, then “Render again”.`);
    c.cancel.check();
    await exportOpenSequence(c, shortExport(s));
    log(`${Shorts.shortName(s)} is rendered. Press “Preview” to watch it before it goes up.`);
  });
}


/* ---------------- YouTube: connect a channel, upload the film ---------------- */

async function youtubeKeys() {
  const y = S.config.publish.youtube;
  return { clientId: String(y.clientId || "").trim(), clientSecret: await io.getSecret(y.clientSecretName), refreshToken: await io.getSecret(y.tokenName) };
}

function runYouTubeConnect() {
  return job("ytauth", "Connecting to YouTube", async (c) => {
    const y = S.config.publish.youtube;
    const k = await youtubeKeys();
    if (!k.clientId || !k.clientSecret) throw new Error("Enter the client ID and the client secret of your Google Cloud project first (the steps are on the Publish tab).");
    const device = await YT.deviceStart({ fetch: c.fetch, clientId: k.clientId });
    S.yt.device = { code: device.userCode, url: device.url };
    c.onProgress(`type ${device.userCode} at ${device.url.replace(/^https?:\/\//, "")}`);
    log(`To connect: open ${device.url} in any browser (on this PC or on your phone), sign in with the Google account of the channel, and type the code ${device.userCode}.`);
    if (host.openUrl) host.openUrl(device.url);
    render();
    try {
      const got = await YT.deviceWait({ fetch: c.fetch, clientId: k.clientId, clientSecret: k.clientSecret, device, cancel: c.cancel });
      await io.setSecret(y.tokenName, got.refreshToken, log);
      const token = YT.tokenSource({ fetch: c.fetch, ...k, refreshToken: got.refreshToken, first: got });
      let channel = null;
      try { channel = await YT.myChannel({ fetch: c.fetch, token }); } catch (e) { if (isCancel(e)) throw e; log(`Signed in, but the channel could not be read: ${e.message}`, true); }
      y.channel = channel ? { id: channel.id, title: channel.title } : null;
      scheduleConfigSave();
      log(channel ? `Connected to the YouTube channel “${channel.title}”.` : "Connected to YouTube.");
    } finally {
      S.yt.device = null;
      await refreshSecrets();
    }
  });
}

function runYouTubeUpload(kind = "film") {
  const short = kind === "short";
  return job(short ? "ytshort" : "ytupload", short ? "Uploading the Short to YouTube" : "Uploading to YouTube", async (c) => {
    const y = S.config.publish.youtube;
    const pub = Publish.ensurePublish(S.project);
    const theShort = short ? Shorts.ensureShort(S.project) : null;
    const take = short ? theShort.render : pub.render;
    if (!take) throw new Error(short ? "Make the Short first." : "Render the film first, or choose a video file.");
    const abs = take.external ? take.file : S.folder.abs(take.file);
    const k = await youtubeKeys();
    if (!k.refreshToken) throw new Error("Connect to YouTube first.");
    if (!io.fileSource) throw new Error("This build cannot read a video file for the upload.");
    const token = YT.tokenSource({ fetch: c.fetch, ...k });
    // The Short has its own title and says where the whole film is (the film's last upload, when there is one).
    const film = (pub.uploads || []).filter((u) => u.kind !== "short").slice(-1)[0];
    const resource = short ? Shorts.shortResource(S.project, S.config, YT.videoResource(S.project, S.config), film ? film.url : "", theShort) : YT.videoResource(S.project, S.config);
    c.onProgress("signing in…");
    await token();
    const source = await io.fileSource(abs);
    source.type = /\.mov$/i.test(abs) ? "video/quicktime" : /\.webm$/i.test(abs) ? "video/webm" : /\.mkv$/i.test(abs) ? "video/x-matroska" : "video/mp4";
    let video, shown = -1;
    try {
      video = await YT.uploadVideo({
        fetch: c.fetch, token, source, resource, notify: !!y.notifySubscribers, cancel: c.cancel, log,
        onProgress: (done, total) => {
          const pct = Math.floor(done / total * 100);
          if (pct !== shown) { shown = pct; c.onProgress(`${pct}% · ${Render.megabytes(done)} of ${Render.megabytes(total)}`); }
        },
      });
    } finally {
      await source.close();
    }
    const id = video && video.id;
    if (!id) throw new Error("YouTube took the video but did not say which one it is. Look in YouTube Studio.");
    const privacy = (video.status && video.status.privacyStatus) || resource.status.privacyStatus;
    const up = { id, url: YT.watchUrl(id), studio: YT.studioUrl(id), title: resource.snippet.title, privacy, file: take.file, channel: y.channel ? y.channel.title : "", at: Date.now(), ...(short ? { kind: "short", shortId: theShort.id } : {}) };
    pub.uploads = [...(pub.uploads || []), up];
    await saveProject();
    log(`Uploaded as ${privacy}: ${up.url}. YouTube is still working on it; the higher qualities appear after a while.`);
    if (privacy !== resource.status.privacyStatus) log(`YouTube made it ${privacy} instead of ${resource.status.privacyStatus}. It can be changed on the video's page in YouTube Studio.`, true);
    const th = short ? null : pub.thumbnail; // a Short shows a frame of itself
    if (th) {
      c.onProgress("setting the thumbnail…");
      try {
        const file = th.jpg || th.file;
        await YT.setThumbnail({ fetch: c.fetch, token, videoId: id, bytes: await S.folder.readBytes(file), mime: extToMime(extOf(file)) });
        up.thumbnail = file;
        log("The thumbnail is set.");
      } catch (e) {
        if (isCancel(e)) throw e;
        up.thumbnailNote = e.message || String(e);
        log(up.thumbnailNote, true);
      }
      await saveProject();
    }
    render();
  });
}

/** Put text on the clipboard, for pasting into YouTube's upload page. */
async function copyText(text, what) {
  if (!String(text || "").trim()) return log(`There is no ${what} to copy yet.`, true);
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); return log(`Copied the ${what}.`); }
  } catch { /* try the older way */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand && document.execCommand("copy");
    document.body.removeChild(ta);
    if (ok) return log(`Copied the ${what}.`);
  } catch { /* fall through */ }
  log(`The ${what} could not be copied from here. “Save as text file” writes everything to publish/youtube.txt in the story folder.`, true);
}

function renderPublish() {
  const p = Publish.ensurePublish(S.project), L = Publish.LIMITS;
  const takes = P.takesOf(p, "thumbnail");
  const tagList = Publish.splitTags(p.tags), tagChars = Publish.tagsLength(tagList);
  const hashes = p.hashtags.split(/\s+/).filter(Boolean);
  const count = (n, max, unit = "") => `<span class="small ${n > max ? "acterr" : "muted"}">${n}/${max}${unit}</span>`;
  const has = !!(p.title || p.description || p.tags);
  const copy = (what, label = "Copy") => btn("copyPublish", label, { what }, "small ghost", "Copy to the clipboard, for pasting into YouTube");
  const chosen = p.thumbnail;
  const thumbFile = chosen ? chosen.jpg || chosen.file : "";
  const strip = takes.length > 1 ? `<div class="takes">${takes.map((t) => {
    const on = chosen && t.file === chosen.file;
    return `<span class="take ${on ? "on" : ""}">${thumb(t.file, "mini", `data-action="useThumb" data-file="${attr(t.file)}" title="Use take ${t.version}"`)}<span class="take-cap"><span class="small grow">v${t.version}${IMAGE_MODELS[t.model] ? ` · ${esc(IMAGE_MODELS[t.model].short)}` : ""}${on ? ico("check") : ""}</span></span></span>`;
  }).join("")}</div>` : "";
  return `
    <div class="toolbar">
      ${jobBtn("publish", "writePublish", lab("spark", has ? `Write again with AI (${esc(S.config.llm.provider)})` : `Write with AI (${esc(S.config.llm.provider)})`), {}, has ? "" : "primary", "The text model reads the story and writes the title (five to choose from), the description, the tags, the hashtags, and an idea for the thumbnail. What is in the fields now is replaced.")}
      ${has ? btn("copyPublish", "Copy all", { what: "all" }, "", "Title, description with hashtags, and tags, as one text") : ""}
      ${has ? btn("savePublish", "Save as text file", {}, "ghost", "Writes publish/youtube.txt in the story folder") : ""}
    </div>
    ${Publish.publishIssues(S.project).map((i) => `<div class="issue ${i.level}">${ico(i.level === "warn" ? "warn" : "info")}<span>${esc(i.msg)}</span></div>`).join("")}
    ${!has && !chosen ? `<div class="empty"><span class="empty-ico">${ico("up")}</span><b>Nothing for YouTube yet</b><div>${S.project.shots.length ? "Press <b>Write with AI</b>: the text model reads the story and writes a title, a description, tags and hashtags, and suggests a thumbnail. Then <b>Thumbnail</b> draws it with your characters." : "Break down a script first: the text is written from the story."}</div></div>` : ""}
    <div class="card group pub">
      <h3>Title ${count(p.title.length, L.title)}</h3>
      <div class="row">${`<input type="text" class="grow" data-bind="publish.title" value="${attr(p.title)}" placeholder="The title of the video"/>`}${copy("title")}</div>
      ${p.titles.filter((t) => t !== p.title).length ? `<div class="small muted note">Other titles: click one to use it.</div><div class="titles">${p.titles.map((t, i) => (t === p.title ? "" : btn("pubTitle", esc(t), { i }, "ghost small"))).join("")}</div>` : ""}
    </div>
    <div class="card group pub">
      <h3>Description ${count(p.description.length, L.description)}</h3>
      <textarea data-bind="publish.description" rows="9" placeholder="The first two sentences show under the video and in search.">${esc(p.description)}</textarea>
      <div class="row"><span class="small muted">Hashtags ${count(hashes.length, L.hashtags)}</span><input type="text" class="grow" data-bind="publish.hashtags" value="${attr(p.hashtags)}" placeholder="#shortfilm #comedy #trailer"/>${copy("description")}</div>
      <div class="small muted note">Copy gives the description with the hashtags under it. The first three hashtags show above the title on YouTube.</div>
    </div>
    <div class="card group pub">
      <h3>Tags ${count(tagChars, L.tags, " characters")} <span class="small muted">· ${tagList.length} tag(s)</span></h3>
      <textarea data-bind="publish.tags" rows="3" placeholder="comma, separated, tags">${esc(p.tags)}</textarea>
      <div class="row"><span class="grow"></span>${copy("tags")}</div>
      <div class="small muted note">Paste them into the Tags field (under “Show more” on the upload page). YouTube itself says tags count for little: the title, the description and the thumbnail do the work.</div>
    </div>
    <div class="card group pub">
      <h3>Thumbnail <span class="small muted">· 1280×720</span></h3>
      <div class="fields">
        ${field("Words on it (2 to 4)", "publish.thumbText", p.thumbText)}
        ${field("Who is in it (comma-separated)", "publish.thumbWho", p.thumbWho.join(", "))}
        ${field("What it shows", "publish.thumbConcept", p.thumbConcept, "textarea", 'rows="3"')}
      </div>
      <div class="small muted note">Drawn by the image model in the film's look, with the reference pictures of the characters named. Leave the words empty for a thumbnail without lettering.</div>
      <div class="toolbar">
        ${jobBtn("thumb", "genThumb", lab("image", takes.length ? "+1 take" : "Draw thumbnail"), { takes: 1 }, takes.length ? "" : "primary")}
        ${S.jobs.has("thumb") ? "" : btn("genThumb", lab("image", "+3 takes"), { takes: 3 })}
      </div>
      ${chosen ? `<div class="thumbwrap">${thumb(chosen.file)}</div><div class="small muted path" title="${attr(S.folder ? S.folder.abs(thumbFile) : thumbFile)}">Upload this file: ${esc(S.folder ? S.folder.abs(thumbFile) : thumbFile)}${chosen.jpg ? ` · JPG, ${Math.round((chosen.jpgBytes || 0) / 1024)} KB` : ""}</div>` : ""}
      ${strip}
    </div>
    ${renderVideoCard(p)}
    ${renderYouTubeCard(p)}
    ${renderShortCard(p)}`;
}

/** The Shorts: one card, a tab for each Short; its shots, the words above the picture, notes for the AI, preview, render and upload. */
function renderShortCard(p) {
  const list = Shorts.shortsOf(S.project);
  const s = Shorts.ensureShort(S.project);
  const shots = Shorts.shotsOf(S.project, s);
  const seconds = Shorts.lengthOf(S.project, S.config, shots);
  const take = s.render;
  const busy = S.jobs.has("short") || S.jobs.has("shortpick");
  const ups = (p.uploads || []).filter((u) => u.kind === "short" && u.shortId === s.id);
  const tabs = `<div class="row shorttabs">${list.map((x, i) => {
    const up = (p.uploads || []).some((u) => u.kind === "short" && u.shortId === x.id);
    return btn("selShort", `${esc(Shorts.shortName(x).replace(/^Short$/, "Short 1"))}${up ? ` ${ico("check")}` : ""}`, { i }, x === s ? "small on" : "small ghost", x.caption || "");
  }).join("")}${busy ? "" : btn("newShort", lab("plus", "Another Short"), {}, "small ghost", "A Short from another moment of the film")}</div>`;
  const notes = String(s.notes || "").trim();
  const length = !shots.length ? "No shots chosen yet: “Pick with AI” chooses the strongest part, or type their numbers."
    : `${shots.length} shot(s), ${Math.round(seconds)} seconds.${seconds > Shorts.BEST.most ? ` YouTube takes up to ${Shorts.BEST.most} seconds as a Short: take some off.` : seconds > 60 ? " Under a minute is watched to the end more often." : ""}`;
  const film = (p.uploads || []).filter((u) => u.kind !== "short").slice(-1)[0];
  return `
    <div class="card group pub">
      <h3>Shorts <span class="small muted">· vertical cuts for YouTube Shorts</span></h3>
      <div class="small muted note">Strong moments of the film as 1080×1920 videos: the picture across the middle, your caption above it. Shorts are how a new channel gets found; each one's description points to the whole film.</div>
      ${tabs}
      <div class="fields">
        ${field("Shots (numbers, in order: 3-5, 9)", "short.shots", Shorts.shotsText(S.project, s), "text", 'placeholder="e.g. 3-6"')}
        ${field("Title of the Short", "short.title", s.title, "text", `placeholder="${attr(p.title || S.project.title || "")}"`)}
        ${field("Caption above the picture (at most eight words)", "short.caption", s.caption, "textarea", 'rows="2"')}
        ${field("Notes: what to change (the AI revises the cut to them)", "short.notes", s.notes, "textarea", 'rows="2" placeholder="e.g. start on the joke, end before the explanation, a punchier caption, under 30 seconds"')}
      </div>
      <div class="small ${seconds > Shorts.BEST.most ? "acterr" : "muted"} note">${esc(length)}</div>
      <div class="toolbar">
        ${jobBtn("shortpick", "pickShort", lab("spark", shots.length && notes ? `Revise with AI (${esc(S.config.llm.provider)})` : `Pick with AI (${esc(S.config.llm.provider)})`), {}, shots.length && notes ? "primary" : "", shots.length && notes ? "The text model changes the shots, the caption and the title to your notes, and keeps the rest" : "The text model chooses the shots and writes the caption and the title")}
        ${jobBtn("short", "makeShort", lab("film", take ? "Make the Short again" : "Make the Short"), {}, take || (shots.length && notes) ? "" : "primary", "Builds this Short's vertical sequence in Premiere and renders it")}
        ${take && !S.jobs.has("short") ? btn("renderShort", "Render again", {}, "ghost", "Render this Short's sequence as it is now in the Timeline, after changes of your own") : ""}
        ${S.jobs.has("short") ? jobPill("short", "working…") : ""}
        ${list.length > 1 && !busy ? btn("delShort", "Remove", {}, "small ghost", "Take this Short off the list (its files and uploads stay)") : ""}
      </div>
      ${take ? `<div class="small muted path" title="${attr(S.folder ? S.folder.abs(take.file) : take.file)}">${esc(Shorts.shortName(s))}: ${esc(S.folder ? S.folder.abs(take.file) : take.file)}</div><div class="small muted">v${take.version}${take.bytes ? ` · ${Render.megabytes(take.bytes)}` : ""}${take.seconds ? ` · ${fmtTime(take.seconds)}` : ""}${s.previewed === take.file ? " · previewed" : ""}</div>` : ""}
      ${take ? `<div class="toolbar">
        ${btn("previewShort", lab("play", "Preview"), {}, s.previewed === take.file ? "" : "primary", "Play it in Premiere's Source Monitor")}
        ${S.yt.token
        ? `${jobBtn("ytshort", "uploadShort", lab("up", `Upload as ${esc(YT.PRIVACY[S.config.publish.youtube.privacy] ? S.config.publish.youtube.privacy : "private")}`), {}, s.previewed === take.file ? "primary" : "", "Sends this Short with its title and caption")}${S.jobs.has("ytshort") ? jobPill("ytshort", "uploading…") : ""}`
        : `<span class="small muted">Connect a channel in the YouTube card above to upload it.</span>`}</div>
      <div class="small muted note">Watch it first: what you want changed goes in its <b>Notes</b>, then <b>Revise with AI</b> and <b>Make the Short again</b>. ${film ? `Its description links to the film (${esc(film.url)}); the link works for viewers once the film is public or unlisted.` : "Upload the film first: the Short's description then links to it."}</div>` : ""}
      ${ups.length ? `<div class="small muted note">Uploaded: ${ups.map((u) => `${btn("openLink", esc(u.privacy), { url: u.url }, "small ghost", u.url)}`).join(" ")}</div>` : ""}
    </div>`;
}

/** The film as one file: rendered by Premiere, or a file of the user's own. */
function renderVideoCard(p) {
  const r = S.config.publish.render;
  const takes = P.takesOf(p, "render");
  const chosen = p.render;
  const where = (t) => (t.external ? t.file : S.folder ? S.folder.abs(t.file) : t.file);
  const about = (t) => [t.external ? "your file" : `v${t.version}`, t.bytes ? Render.megabytes(t.bytes) : "", t.seconds ? fmtTime(t.seconds) : "", t.preset || "", t.intro ? "with intro" : ""].filter(Boolean).join(" · ");
  const size = Render.SIZES[r.size] ? r.size : "2160";
  const chips = takes.length > 1 ? `<div class="takes">${takes.map((t) => {
    const on = chosen && t.file === chosen.file;
    return `<span class="chip ${on ? "on" : ""}" title="${attr(where(t))}"><span>${esc(about(t))}</span>${on ? ico("check") : btn("useRender", "Use", { file: t.file }, "small")}</span>`;
  }).join("")}</div>` : "";
  return `
    <div class="card group pub">
      <h3>Video <span class="small muted">· the film as one file</span></h3>
      <div class="row">
        <label class="small" title="Which of Premiere's own export presets is used. 4K is recommended even for a film that was made smaller: from 1440p upwards YouTube compresses a video with its better codec, so the same film looks clearly better there.">Size <select data-bind="cfg.publish.render.size">${Object.entries(Render.SIZES).map(([k, s]) => `<option value="${k}" ${k === size ? "selected" : ""}>${esc(s.label)}</option>`).join("")}</select></label>
        ${(() => {
          // What to render: the film (the open sequence), or a cut (built with its own score, then rendered).
          const cuts = Cuts.cutsOf(S.project), pick = cuts.find((x) => x.id === S.renderPick) || null;
          const sel = cuts.length ? `<select data-bind="ui.renderPick" title="The film is the sequence open in the Timeline; a cut is built (its shots, its own score) and then rendered"><option value="">The film</option>${cuts.map((x) => `<option value="${attr(x.id)}" ${pick && pick.id === x.id ? "selected" : ""}>${esc(x.name || "Untitled cut")}</option>`).join("")}</select>` : "";
          const key = pick ? `cut:${pick.id}` : "render";
          return `${sel}${jobBtn(key, "renderFilm", lab("film", pick ? `Render “${esc(pick.name)}”` : takes.some((t) => !t.external) ? "Render again" : "Render the film"), {}, chosen && !pick ? "" : "primary", pick ? `Build “${pick.name}” as a sequence (its shots, its own score), then Premiere exports it. Its renders are on its tab and on the phone's Videos.` : "Premiere exports the sequence that is open in the Timeline, with its own export preset for YouTube. Premiere is busy until it is done.")}${S.jobs.has(key) ? jobPill(key, pick ? "building and rendering…" : "rendering…") : pick ? "" : btn("pickVideo", "Choose a file…", {}, "ghost", "Use a video you exported yourself")}`;
        })()}
      </div>
      <div class="small muted note">${esc(Render.SIZES[size].label)}: ${esc(Render.SIZES[size].about)}. The sequence that is open in the Timeline is exported with Premiere's own preset${String(r.preset || "").trim() ? " (yours, from the settings)" : ""}; Premiere shows the progress and is busy meanwhile.</div>
      ${renderIntroList()}
      ${renderUpscaleSwitch()}
      ${chosen ? `<div class="small muted path" title="${attr(where(chosen))}">To upload: ${esc(where(chosen))}</div><div class="row"><span class="small muted grow">${esc(about(chosen))}</span>${btn("previewFilm", lab("play", "Preview"), {}, "small ghost", "Play the rendered film in Premiere's Source Monitor")}</div>` : ""}
      ${chips}
    </div>`;
}

/** The clips that are put before the film at render time (a stinger, a channel intro). */
function renderIntroList() {
  const intro = Array.isArray(S.config.publish.render.intro) ? S.config.publish.render.intro : [];
  const name = (f) => String(f).split(/[\\/]/).pop();
  return `
      <div class="row intro"><span class="small" title="Put before the film when it is rendered: the film's sequence itself is not changed. The same for every story.">Before the film</span>
        ${intro.map((f, i) => `<span class="chip" title="${attr(f)}"><span>${esc(name(f))}</span>${btn("delIntro", ico("x"), { i }, "small icon", "Take it off")}</span>`).join("") || `<span class="small muted">nothing</span>`}
        ${btn("addIntro", lab("plus", intro.length ? "Another clip" : "Add a clip…"), {}, "small ghost", "A stinger or channel intro that goes in front of every film when it is rendered")}
      </div>`;
}

/** Ask ComfyUI, once, whether it has the nodes of an upscaler that comes as a node pack; the card is drawn again with the answer. */
function checkUpscaleNodes(id) {
  const model = UPSCALE_MODELS[id];
  if (!model || !model.pack || id in S.upNodes) return;
  S.upNodes[id] = null;
  NodePacks.hasNode(ctx(makeCancel()).comfy, model.node)
    .then((there) => { S.upNodes[id] = there; }, () => { delete S.upNodes[id]; S.upNodes[`${id}:unreachable`] = true; })
    .then(() => { if (S.tab === "publish") render(); });
}

/** Upscaling on or off, with what it means and how much is still to do. */
function renderUpscaleSwitch() {
  const u = P.upscaleCfg(S.config);
  const model = UPSCALE_MODELS[u.model] || UPSCALE_MODELS["seedvr2-3b"];
  if (u.on && model.pack && !S.upNodes[`${u.model}:unreachable`]) checkUpscaleNodes(u.model);
  const picker = `<label class="small" title="${attr(Object.values(UPSCALE_MODELS).map((m) => `${m.label}: ${m.about}.`).join("\n"))}">Upscaler <select data-bind="cfg.video.upscale.model">${Object.entries(UPSCALE_MODELS).map(([id, m]) => `<option value="${id}" ${id === u.model ? "selected" : ""}>${esc(m.label)}</option>`).join("")}</select></label>`;
  const install = u.on && model.pack && S.upNodes[u.model] === false
    ? `<div class="issue warn">${ico("warn")}<span>ComfyUI does not have ${esc(model.label)}'s nodes yet (“${esc(model.pack.name)}”). ${jobBtn("nodepack", "installUpscaler", "Install", {}, "small primary", "ComfyUI-Manager downloads the node pack and ComfyUI restarts. It needs to be idle.")} ${S.jobs.has("nodepack") ? jobPill("nodepack", "installing…") : ""}</span></div>`
    : u.on && model.pack && S.jobs.has("nodepack") ? `<div class="small">${jobPill("nodepack", "installing…")}</div>` : "";
  const size = P.sequenceSize({ ...S.config, video: { ...S.config.video, upscale: { ...S.config.video.upscale, enabled: true } } });
  const clips = S.project.shots.filter((s) => s.video);
  const done = clips.filter((s) => P.isUpscaled(s.video, S.config)).length;
  const left = clips.length - done;
  const state = !u.on ? "" : !clips.length ? "No shot has a video yet." : left ? `${done} of ${clips.length} clips are upscaled.` : `All ${clips.length} clips are upscaled.`;
  return `
      <label class="check" title="${attr(`${model.label}: ${model.about}.`)}"><input type="checkbox" data-bind="cfg.video.upscale.enabled" ${u.on ? "checked" : ""}/> <span>Upscale the clips ×${u.scale} first</span></label>
      ${u.on ? `<div class="row">${picker}</div><div class="small muted note">${esc(model.label)}: ${esc(model.about)}.</div>${install}` : ""}
      <div class="small muted note">${u.on
        ? `${esc(state)} ${left ? `${jobBtn("upbatch", "batchUpscale", `Upscale ${left} now`, {}, "small")} ` : ""}Make film upscales every clip after it is made, and <b>Sync</b> builds the sequence at ${size.width}×${size.height}. A sequence built before stays at its size: press Sync for a new one, then render.`
        : `The video model draws at ${S.config.video.width}×${S.config.video.height}. With this on, every clip is rebuilt at ${size.width}×${size.height} in ComfyUI, by NVIDIA's RTX Video (seconds per clip) or by SeedVR2 (slow, adds real detail), instead of stretching the picture.`}</div>`;
}

/** YouTube: the steps to connect a channel once, then the upload with its settings and what was uploaded. */
function renderYouTubeCard(p) {
  const y = S.config.publish.youtube;
  const link = (url, text) => btn("openLink", esc(text), { url }, "ghost small", url);
  const hasClient = !!String(y.clientId || "").trim() && S.yt.secret;
  const uploads = (p.uploads || []).slice().reverse();
  const list = uploads.length ? `<div class="uploads">${uploads.map((u) => `
      <div class="upload"><div class="small" title="${attr(u.url)}"><b>${esc(u.title)}</b>${u.kind === "short" ? " · Short" : ""} · ${esc(u.privacy)}${u.channel ? ` · ${esc(u.channel)}` : ""} · ${esc(new Date(u.at).toLocaleString())}${u.thumbnailNote ? ` · <span class="acterr" title="${attr(u.thumbnailNote)}">thumbnail not set</span>` : ""}</div><div class="row">${btn("openLink", "Open", { url: u.url }, "small")}${btn("openLink", "YouTube Studio", { url: u.studio }, "small ghost", "The video's page in YouTube Studio: change who can see it, check the text, publish")}${btn("copyLink", "Copy link", { url: u.url }, "small ghost")}</div></div>`).join("")}</div>` : "";

  let body;
  if (!hasClient) {
    // Once only: a Google Cloud project of the user's own. Google gives every project its own allowance and its own key.
    body = `
      <div class="small note">YouTube lets a program upload only through a Google Cloud project of your own (free). This is set up once:</div>
      <ol class="steps small">
        <li>Create a project (any name). ${link("https://console.cloud.google.com/projectcreate", "Open")}</li>
        <li>Switch on “YouTube Data API v3” for it. ${link("https://console.cloud.google.com/apis/library/youtube.googleapis.com", "Open")}</li>
        <li>Google Auth Platform: press Get started, give the app a name and your e-mail, audience “External”. Then under Audience press “Publish app” (while it stays in Testing, Google ends every sign-in after 7 days). ${link("https://console.cloud.google.com/auth/overview", "Open")}</li>
        <li>Clients: Create client, application type <b>TVs and Limited Input devices</b>. Copy its client ID and client secret into the two fields below. ${link("https://console.cloud.google.com/auth/clients", "Open")}</li>
      </ol>
      <div class="fields">
        ${field("Client ID", "cfg.publish.youtube.clientId", y.clientId || "", "text", 'placeholder="…apps.googleusercontent.com"')}
        <label class="field"><span>Client secret${S.yt.secret ? " (saved)" : ""}</span><span class="row"><input type="password" class="grow" id="secret-${attr(y.clientSecretName)}" placeholder="${S.yt.secret ? "saved: type to replace" : "GOCSPX-…"}"/>${btn("saveSecret", "Save", { name: y.clientSecretName }, "small")}</span></label>
      </div>
      <div class="small muted note">${esc(io.secretNote || "The secret is kept in the plugin's secure storage, never in storyboard.json or the config.")}</div>`;
  } else if (!S.yt.token) {
    const d = S.yt.device;
    body = d ? `
      <div class="device">
        <div class="small">In any browser (on this PC or on your phone) open <b>${esc(d.url.replace(/^https?:\/\//, ""))}</b>, sign in with the Google account of the channel, and type this code:</div>
        <div class="code">${esc(d.code)}</div>
        <div class="row">${btn("openLink", "Open the page", { url: d.url }, "primary")}${btn("copyLink", "Copy the code", { url: d.code, what: "code" })}${btn("stopJob", lab("stop", "Cancel"), { key: "ytauth" }, "ghost")}</div>
        <div class="small muted note">Google shows a warning that the app is not verified: it is your own project, so choose Advanced, then continue. Waiting for you here…</div>
      </div>` : `
      <div class="row">${jobBtn("ytauth", "ytConnect", lab("up", "Connect to YouTube"), {}, "primary", "Shows a code to type at google.com/device, in any browser")}<span class="grow"></span>${btn("clearSecret", "Change the Google Cloud project", { name: y.clientSecretName }, "ghost small", "Forget the client secret and show the set-up steps again")}</div>
      <div class="small muted note">You sign in at Google in a browser and type a short code; the plugin never sees your password.</div>`;
  } else {
    const privacy = YT.PRIVACY[y.privacy] ? y.privacy : "private";
    const cat = YT.CATEGORIES[y.categoryId] ? String(y.categoryId) : "1";
    const check = (key, text, title) => `<label class="check" title="${attr(title)}"><input type="checkbox" data-bind="cfg.publish.youtube.${key}" ${y[key] ? "checked" : ""}/> <span>${text}</span></label>`;
    const ready = !!p.render;
    body = `
      <div class="row"><span class="small grow">${ico("check")} Connected to <b>${esc(y.channel && y.channel.title ? y.channel.title : "your channel")}</b></span>${btn("ytDisconnect", "Disconnect", {}, "ghost small", "Delete the sign-in from this computer and withdraw it at Google")}</div>
      <div class="row">
        <label class="small">Who can see it <select data-bind="cfg.publish.youtube.privacy">${Object.entries(YT.PRIVACY).map(([k, v]) => `<option value="${k}" ${k === privacy ? "selected" : ""}>${esc(v)}</option>`).join("")}</select></label>
        <label class="small">Category <select data-bind="cfg.publish.youtube.categoryId">${Object.entries(YT.CATEGORIES).map(([k, v]) => `<option value="${k}" ${k === cat ? "selected" : ""}>${esc(v)}</option>`).join("")}</select></label>
      </div>
      ${check("synthetic", "Tell YouTube it holds realistic content made with AI", "YouTube's rule for a video that looks real and was made or altered with AI. It adds a label and is not a penalty. A cartoon does not need it.")}
      ${check("madeForKids", "Made for kids", "YouTube's audience setting. A film for adults or a general audience is not made for kids.")}
      ${check("notifySubscribers", "Notify subscribers", "Only matters for a public video.")}
      <div class="toolbar">${jobBtn("ytupload", "ytUpload", lab("up", `Upload as ${privacy}`), {}, ready ? "primary" : "", "Sends the video above with the title, description, hashtags, tags and thumbnail from this tab")}${S.jobs.has("ytupload") ? jobPill("ytupload", "uploading…") : ""}</div>
      <div class="small muted note">${ready ? "The video above goes up with the title, the description (hashtags under it), the tags and the thumbnail from this tab." : "Render the film first, or choose a video file."} A private video is seen by nobody else; check it in YouTube Studio and make it public there when you are happy.</div>`;
  }
  return `
    <div class="card group pub">
      <h3>YouTube <span class="small muted">· upload to your channel</span></h3>
      ${body}
      ${list}
    </div>
    <div class="small muted note">Uploading by hand instead: YouTube's upload page asks whether the video contains altered or synthetic content. For a film made with AI that looks real, answer yes.</div>`;
}

function renderScore(cutId = "") {
  const view = scoreView(cutId), dc = cutId ? { cut: cutId } : {};
  const c = S.config, sc = c.score, cues = Score.cuesOf(view);
  const pending = Score.pendingCues(view, c).length;
  const w = sc.provider === "comfyui" ? W.scoreWorkflows(sc.providers.comfyui) : null;
  // The built-in music model is a choice: a take can be made with each and the better one picked by ear.
  const musicPick = w && w.musicBuiltin ? `<label class="musicmodel small" title="The model that makes the music. Changing it leaves the music you have alone: + Take on a music cue makes a take with the model chosen here, beside the ones already there, and you pick by ear. A model whose files ComfyUI does not have yet is downloaded the first time it is used.">Music model <select data-bind="cfg.score.providers.comfyui.musicModel">${Object.entries(MUSIC_MODELS).map(([id, m]) => `<option value="${id}" ${id === w.musicModel ? "selected" : ""}>${esc(m.label)} (${esc(m.about)})</option>`).join("")}</select></label>` : "";
  const models = w ? `Music: ${w.musicBuiltin ? `${MUSIC_MODELS[w.musicModel].label} (built in)` : w.music ? "your workflow" : "no workflow"} · Sound: ${w.soundBuiltin ? "Stable Audio 3 Medium (built in)" : w.sound ? "your workflow" : "no workflow"}` : `Provider: ${esc(sc.provider)}`;
  const head = `
    <div class="toolbar">
      ${jobBtn(sk("spot", cutId), "spotScore", lab("spark", cues.length ? "Spot again" : `Spot the score with AI (${esc(c.llm.provider)})`), dc, cues.length ? "" : "primary", `The text model reads the shots${cutId ? " of this cut, in its order," : ""} and writes the cues: where music plays, the sound of each place, and the effects each shot needs. Cues you wrote or changed are kept.`)}
      ${btn("batchScore", `${ico("music")}<span>Generate score</span>${pending ? `<span class="badge">${pending}</span>` : ""}`, dc, pending ? "primary" : "", "Generate every cue that is missing or out of date")}
      ${cues.length ? jobBtn(sk("mix", cutId), "mixScore", lab("spark", "Mix with AI"), dc, "", `The text model (${c.llm.provider}) sets how loud each cue plays, where its volume swells or drops with the story, and whether a song's vocals play whole, only between the lines, or not at all. What you set by hand stays.`) : ""}
      ${musicPick}
      <span class="grow"></span>
      ${btn("addCue", lab("plus", "Music"), { kind: "music", ...dc }, "", "Add a music cue (over the shots selected in the timeline, or all of them)")}${btn("addCue", lab("plus", "Ambience"), { kind: "ambience", ...dc })}${btn("addCue", lab("plus", "Effect"), { kind: "sfx", ...dc }, "", "Add a sound effect to the shot selected in the timeline (or the first shot)")}${btn("ownMusic", lab("up", "Your music…"), { own: "audio", ...dc }, "", "Add a song or score of your own: it plays from the shot selected in the timeline (or the first) until it ends. Then choose its shots, where in the song it starts, and whether it is sung.")}
    </div>
    <div class="small muted providers">${models} · Levels: music ${sc.musicLevel} dB${sc.duckMusic > 0 ? ` (${sc.duckMusic} dB lower under dialogue)` : ""}, ambience ${sc.ambienceLevel} dB, effects ${sc.effectsLevel} dB · Timeline: music on A${Number(c.premiere.musicTrack) + 1}, sound on A${Number(c.premiere.soundTrack) + 1}</div>`;
  if (!cues.length) {
    return head + `<div class="empty"><span class="empty-ico">${ico("music")}</span><b>No score yet</b><div>${view.shots.length
      ? "Press <b>Your music…</b> to lay a song of your own over the shots, or <b>Spot the score</b>: the text model reads the shots and writes the music cues, the sound of each place and the effects each shot needs. Then <b>Generate score</b> makes them, and the next <b>Sync</b> puts them on the timeline under the dialogue."
      : "Break down a script first: the score is written from the shots."}</div></div>`;
  }
  const section = (kind, hint) => {
    const list = cues.filter((x) => x.kind === kind);
    if (!list.length) return "";
    return `<div class="card group"><h3>${Score.KINDS[kind].label}<span class="count">${list.length}</span></h3><div class="small muted note">${hint}</div>${list.map((cue) => renderCue(cue, view)).join("")}</div>`;
  };
  return head
    + section("music", "Instrumental underscore that follows the story's beats. A cue starts at its moment in its first shot and plays to the end of its last, or until the next cue takes over: that change comes on the beat. Hits are moments the music should land on; the tempo is fitted to them. It drops while somebody speaks.")
    + section("ambience", "The continuous sound of a place, under its shots. A short take is looped to fill them.")
    + section("sfx", "Single sounds, placed at a time inside a shot.");
}

/**
 * Watch a shot of a cut and set its in and out at the playhead. The player plays where it can (on the phone;
 * Premiere's panel cannot play these videos): on the PC the clip opens in Premiere's Source Monitor with
 * the in and out marked, and the ones marked there (I and O) are read back.
 */
function renderTrimEditor(cut, shot, shown, tr, full) {
  const d = { cut: cut.id, shot: shot.id };
  const a = tr ? tr.in : 0, b = tr && tr.out ? Math.min(tr.out, full) : full;
  const left = full > 0 ? Math.max(0, Math.min(100, (a / full) * 100)) : 0, width = full > 0 ? Math.max(0.5, Math.min(100 - left, ((b - a) / full) * 100)) : 100;
  const video = shown.video && shown.video.file;
  const plays = host.features().video;
  return `
    <div class="trimedit" data-cut="${attr(cut.id)}" data-shot="${attr(shot.id)}" data-in="${a}" data-out="${b}" data-full="${full}" data-key="${attr(`${cut.id}:${shot.id}`)}">
      ${video ? `<video class="player trimplayer${plays ? "" : " pc-hide"}" controls playsinline preload="metadata" data-video="${attr(video)}" data-key="${attr(`${cut.id}:${shot.id}`)}"></video>` : `<div class="small muted">This shot has no video yet: its picture holds for the length of the shot. Set the in and out by the numbers.</div>`}
      <div class="trimbar" title="Hold a handle (or the bar near it) until it grows, then drag it"><span class="range" style="left:${left.toFixed(2)}%;width:${width.toFixed(2)}%"></span><i class="h" data-h="in" style="left:${left.toFixed(2)}%"></i><i class="h" data-h="out" style="left:${(left + width).toFixed(2)}%"></i></div>
      <div class="small muted trimread">in <b>${a.toFixed(2)}s</b> · out <b>${b.toFixed(2)}s</b> · plays <b>${(b - a).toFixed(2)}s</b> of ${full.toFixed(2)}s</div>
      <div class="small muted">Hold a handle (or the bar near it) until it grows, then drag it.</div>
      ${video ? `<div class="media${plays ? "" : " pc-hide"}">
        ${btn("trimNudge", "−1 frame", { d: -1 }, "small", "One frame back")}${btn("trimNudge", "+1 frame", { d: 1 }, "small", "One frame on")}
        ${btn("cutSetIn", "Set in here", { ...d, player: 1 }, "small primary", "The cut starts the shot where the player is")}
        ${btn("cutSetOut", "Set out here", { ...d, player: 1 }, "small primary", "The cut ends the shot where the player is")}
        ${btn("trimPreview", lab("play", "Play in → out"), { player: 1 }, "small", "Play what the cut keeps")}
      </div>
      <div class="media pc-only">
        ${btn("trimInPremiere", lab("video", "Mark in Premiere"), d, "small", "Open the clip in Premiere's Source Monitor with this in and out marked: change them there with I and O, then press “Use Premiere's in/out”")}
        ${btn("trimFromPremiere", "Use Premiere's in/out", d, "small primary", "Take the in and out marked on the clip in Premiere's Source Monitor")}
      </div>` : ""}
    </div>`;
}

/**
 * The editor of a cut's own version of a shot: the Shots tab's editor, drawn in the film as that cut sees it
 * (the version in its shot's place: the same number, neighbours and scene).
 */
function renderVersionCard(alt, cut) {
  const home = Alts.homeOf(S.project, alt);
  const i = home.shots.indexOf(alt);
  const saved = S.project;
  S.project = home; // drawing only: nothing is changed while it is swapped
  let html;
  try { html = renderShot(alt, i, P.shotIssues(home, alt, S.config)); } finally { S.project = saved; }
  return `<div class="versioncard"><div class="small muted">Shot ${i + 1} as “${esc(cut.name)}” plays it. Changes here stay in this cut.</div>${html}</div>`;
}

/** The Cuts tab: a tab for each cut, with its name, its arrangement, its own score and its sequence. */
function renderCuts() {
  Cuts.updateCuts(S.project);
  const list = Cuts.cutsOf(S.project);
  const cur = list.find((x) => x.id === S.cutTab) || list[0] || null;
  const tabs = `<div class="tabs cuttabs">${list.map((x) => `<div class="tab${cur && x.id === cur.id ? " active" : ""}" data-action="cutTab" data-cut="${attr(x.id)}" title="${attr(`${n1(x.shots.length, "shot")} · ${fmtTime(Cuts.cutLength(S.project, S.config, x))}`)}">${esc(x.name || "Untitled cut")}</div>`).join("")}<span class="grow"></span>${btn("addCut", lab("plus", "New cut"), {}, list.length ? "small" : "primary", "A new cut, starting with every shot of the film in its order: name it and arrange it")}${list.length ? btn("addCut", lab("plus", "New cut of the selected shots"), { from: "selection" }, "small", "A new cut of the shots selected in the timeline strip or on the Shots tab") : ""}</div>`;
  if (!S.project.shots.length) return tabs + `<div class="empty"><span class="empty-ico">${ico("film")}</span><b>No shots yet</b><div>Break down a script first: a cut is arranged from the film's shots.</div></div>`;
  if (!cur) return tabs + `<div class="empty"><span class="empty-ico">${ico("film")}</span><b>No cuts yet</b><div>A cut is your own version of the film: name it, arrange its shots in any order, and it gets a score of its own. Press <b>New cut</b>.</div></div>`;
  return tabs + renderCutPage(cur);
}

function renderCutPage(cut) {
  const c = S.config, id = cut.id, d = { cut: id }, b = `cutf.${id}`;
  const mine = Cuts.shotsOfCut(S.project, cut);
  const len = Cuts.cutLength(S.project, c, cut);
  const key = `cut:${id}`;
  const left = S.project.shots.filter((x) => !cut.shots.includes(x.id));
  const renders = P.takesOf(cut, "render");
  const rows = mine.map((x, k) => {
    const n = S.project.shots.indexOf(x) + 1;
    const own = Cuts.versionOf(S.project, cut, x.id), shown = own || x;
    const pic = shown.image ? shown.image.file : shown.card ? shown.card.file : "";
    const full = P.timelineLength(shown, c), tr = Cuts.trimOfCut(cut, x.id);
    const played = tr ? P.timelineLength({ ...shown, trim: tr }, c) : full;
    return `
      <div class="cutrow${own ? " own" : ""}">
        <input type="number" class="num" min="1" max="${mine.length}" data-bind="cutpos.${id}.${attr(x.id)}" value="${k + 1}" title="Its place in this cut: type a number to move it there"/>
        ${pic ? thumb(pic, "mini") : `<span class="mini"></span>`}
        <span class="grow small"><b>Shot ${n}</b> ${esc(String(shown.title || "").slice(0, 60))} <span class="muted">· ${tr ? `${played.toFixed(2)}s of ${full.toFixed(2)}s` : `${full.toFixed(1)}s`}</span>${own ? ` <span class="pill ok"><i></i>own version</span>` : ""}</span>
        <span class="trim small" title="Play only part of the shot in this cut: from In to Out, in seconds of the shot. Nothing is made again: its clip is cut shorter."><span class="muted">in</span><input type="number" class="num" min="0" step="0.04" data-bind="cuttrim.${id}.${attr(x.id)}.in" value="${attr(tr && tr.in ? tr.in : "")}" placeholder="0"/><span class="muted">out</span><input type="number" class="num" min="0" step="0.04" data-bind="cuttrim.${id}.${attr(x.id)}.out" value="${attr(tr && tr.out ? tr.out : "")}" placeholder="${attr(full.toFixed(2))}"/>${tr ? btn("cutUntrim", ico("undo"), { ...d, shot: x.id }, "small icon", "Play the whole shot again") : ""}${btn("toggleTrim", S.trimOpen.has(`${id}:${x.id}`) ? "Close" : lab("play", "Trim"), { ...d, shot: x.id }, "small", "Watch the shot and set its in and out at the playhead")}</span>
        <label class="check small" title="Unticked, the shot is shared: change it (on the Shots tab) and every cut that plays it changes. Ticked, this cut has a version of its own to change and make apart; the film and the other cuts keep the shared shot."><input type="checkbox" data-bind="cutown.${id}.${attr(x.id)}" ${own ? "checked" : ""}/> <span>Own version</span></label>
        ${own ? btn("editVersion", S.altOpen.has(own.id) ? "Close" : "Edit", { alt: own.id }, "small", "Change this cut's version of the shot: its action, prompts, lines, takes") : ""}
        ${btn("cutMove", "↑", { ...d, shot: x.id, dir: -1 }, "small icon", "Earlier")}${btn("cutMove", "↓", { ...d, shot: x.id, dir: 1 }, "small icon", "Later")}${btn("cutDrop", ico("x"), { ...d, shot: x.id }, "small icon", "Take it out of this cut (it stays in the film)")}
      </div>${S.trimOpen.has(`${id}:${x.id}`) ? renderTrimEditor(cut, x, shown, tr, full) : ""}${own && S.altOpen.has(own.id) ? renderVersionCard(own, cut) : ""}`;
  }).join("");
  return `
  <div class="card cut-card" data-cut="${id}">
    <div class="card-head">
      <input type="text" class="grow title" data-bind="${b}.name" value="${attr(cut.name)}" placeholder="Name of this cut"/>
      ${btn("dupCut", "Duplicate", d, "small", "A copy of this cut (its arrangement and its score) to make another version")}
      ${btn("delCut", ico("x"), d, "icon danger", "Delete this cut (the shots stay in the film)")}
    </div>
    <input type="text" class="grow" data-bind="${b}.note" value="${attr(cut.note || "")}" placeholder="A note on this cut (optional)"/>
    <h3>Arrangement<span class="count">${mine.length}</span></h3>
    <div class="small muted">${n1(mine.length, "shot")} · ${fmtTime(len)}. The shots are the film's: a new take of a shot is in every cut that has it.</div>
    <label class="field wide"><span>Shots by their numbers in the film, in this cut's order</span><input type="text" data-bind="${b}.shots" value="${attr(Cuts.shotsText(S.project, cut))}" placeholder="e.g. 12, 3-5, 1, 20"/></label>
    <div class="cutrows">${rows || `<div class="small muted">No shots in this cut yet.</div>`}</div>
    <div class="row">
      ${left.length ? `<select data-bind="${b}.add" title="Add a shot of the film at the end of this cut"><option value="">Add a shot…</option>${left.map((x) => `<option value="${attr(x.id)}">${S.project.shots.indexOf(x) + 1}. ${esc(String(x.title || "Shot").slice(0, 30))}</option>`).join("")}</select>${btn("cutAddRest", `Add the other ${n1(left.length, "shot")}`, d, "small", "Put every shot of the film this cut does not have at its end")}` : ""}
      ${mine.length ? btn("cutClear", "Clear", d, "small", "Take every shot out of this cut") : ""}
      <label class="check" title="Shots added to the film later join this cut, after their neighbour in the film"><input type="checkbox" data-bind="${b}.newShots" ${cut.newShots !== false ? "checked" : ""}/> <span>New shots of the film join it</span></label>
    </div>
    <h3>Score of this cut</h3>
    <div class="small muted">Scored for this arrangement: spot it with AI, start from the film's score fitted to its shots, or add your own music. Generate and mix it here; the film's score is not changed.</div>
    ${Score.cuesOf(S.project).length ? `<div class="media">${btn("cutScoreFromFilm", lab("music", "Start from the film's score"), d, "small", "The film's cues over the shots this cut keeps, with their takes, as this cut's own score")}</div>` : ""}
    ${renderScore(id)}
    <h3>Sequence</h3>
    <div class="facts small muted"><div>${cut.sequence ? `Last built: “${esc(cut.sequence)}”` : "Not built yet"}</div></div>
    <div class="media">
      ${jobBtn(key, "buildCut", lab("film", cut.sequence ? "Make again" : "Make sequence"), d, cut.sequence ? "" : "primary", "Build this cut as a sequence of its own in Premiere: its shots in its order, with its own score")}
      ${S.jobs.has(key) ? jobPill(key, "building…") : btn("buildCut", lab("down", "Make and render"), { ...d, render: 1 }, "", "Build the sequence, then render it with Premiere")}
      ${renders.map((t) => `<span class="chip"><span>render v${t.version}</span>${btn("preview", ico("play"), { file: t.file }, "small icon", "Play")}</span>`).join("")}
    </div>
    ${failure(key)}
  </div>`;
}

function renderCue(cue, view = S.project) {
  const c = S.config, key = `cue:${cue.id}`, b = `cue.${cue.id}`, d = { cue: cue.id };
  const shots = view.shots;
  const st = Score.cueStatus(view, c, cue);
  const takes = P.takesOf(cue, "audio");
  const need = Score.neededSeconds(view, c, cue);
  const beat = cue.kind === "music" ? Score.beatOf(cue.audio, c.score) : null;
  const status = S.jobs.has(key) ? jobPill(key, "generating…")
    : S.errors.has(key) ? pill("err", "failed", S.errors.get(key))
    : st.status === "orphan" ? pill("err", "its shot is gone", "Choose the shot this cue belongs to, or delete it")
    : cue.cutMuted ? pill("stale", "removed in the cut", "Its clip was deleted from the locked sequence, so it is not placed again. Unlock the cut or read it again to change that.")
    : st.status === "ok" ? pill("ok", `${cue.audio.duration ? `${cue.audio.duration.toFixed(1)}s` : "ok"}${cue.audio.user ? " · yours" : ""}${beat ? ` · ${beat.bpm.toFixed(beat.bpm % 1 < 0.05 || beat.bpm % 1 > 0.95 ? 0 : 1)} bpm` : ""} · v${cue.audio.version}`, `${cue.audio.file}${cue.kind !== "music" ? "" : beat ? `\nBeat found: ${beat.bpm.toFixed(1)} bpm, first downbeat ${beat.down.toFixed(2)}s in. Changes and hits are placed on it.` : cue.audio.beat === undefined ? "" : "\nNo steady beat was found in this take: it is joined to its neighbours with plain crossfades."}`)
    : st.status === "stale" ? pill("stale", st.reason, "Generate again to update")
    : st.status === "empty" ? pill("", "no description yet")
    : pill("", `${need.toFixed(need < 10 ? 1 : 0)}s to fill`);
  const takeChips = takes.length > 1 ? takes.map((t) => {
    const on = cue.audio && t.file === cue.audio.file;
    const by = t.model && MUSIC_MODELS[t.model] ? MUSIC_MODELS[t.model] : null;
    return `<span class="chip ${on ? "on" : ""}"${t.user ? ` title="Yours: ${attr(t.name || t.file)}"` : by ? ` title="Made with ${attr(by.label)}"` : ""}><span>v${t.version}${t.user ? " · yours" : by ? ` · ${esc(by.short)}` : ""}</span>${on ? ico("check") : ""}${btn("preview", ico("play"), { file: t.file }, "small icon", "Play")}${on ? "" : btn("useTake", "Use", { ...d, kind: "audio", file: t.file }, "small")}</span>`;
  }).join("") : "";
  const options = (sel, blank = "") => `${blank ? `<option value="">${blank}</option>` : ""}${shots.map((s, i) => `<option value="${attr(s.id)}" ${s.id === sel ? "selected" : ""}>${i + 1}. ${esc(String(s.title || "Shot").slice(0, 24))}</option>`).join("")}`;
  const num = (f, value, title, step = "0.1") => `<input type="number" class="num" step="${step}" data-bind="${b}.${f}" value="${attr(value)}" title="${attr(title)}"/>`;
  const where = cue.kind === "sfx"
    ? `<span class="small muted">in</span><select data-bind="${b}.shot">${options(cue.shot)}</select><span class="small muted">at</span>${num("at", cue.at || 0, "Seconds from the start of the shot to where the sound begins")}<span class="small muted">s, for</span>${num("seconds", cue.seconds || 2, "How long the sound lasts, in seconds")}<span class="small muted">s</span>`
    : `<span class="small muted">from</span><select data-bind="${b}.shot">${options(cue.shot)}</select>${cue.kind === "music" ? `<span class="small muted">at</span>${num("at", cue.at || 0, "Seconds into that shot where the music begins or changes: 0 is on the cut")}<span class="small muted">s</span>` : ""}<span class="small muted">to</span><select data-bind="${b}.toShot">${options(cue.toShot || cue.shot)}</select>`;
  const hits = cue.kind !== "music" ? "" : `
      <div class="row cue-why"><input type="text" class="grow" data-bind="${b}.why" value="${attr(cue.why || "")}" placeholder="The story beat this music starts on (a note for you; optional)"/></div>
      ${(cue.hits || []).map((h, i) => `<div class="row cue-where cue-hit"><span class="small muted">hit in</span><select data-bind="${b}.hit.${i}.shot">${options(h.shot)}</select><span class="small muted">at</span><input type="number" class="num" step="0.1" data-bind="${b}.hit.${i}.at" value="${attr(h.at || 0)}" title="Seconds into that shot"/><span class="small muted">s</span><input type="text" class="grow hit-note" data-bind="${b}.hit.${i}.note" value="${attr(h.note || "")}" placeholder="what happens"/>${btn("delHit", ico("x"), { ...d, idx: i }, "icon small", "Remove this hit")}</div>`).join("")}`;
  const own = !!(cue.audio && cue.audio.user);
  const song = cue.kind === "music" && own ? `
      <div class="row cue-where"><span class="small muted">start the song</span>${num("from", cue.from || 0, "Seconds into your song where it begins playing (0 = its start). With a beat found, it starts on the nearest bar after.")}<span class="small muted">s in</span>
        <label class="check" title="A song with words is turned right down while somebody speaks, so its words are never under a line"><input type="checkbox" data-bind="${b}.sung" ${cue.audio.sung ? "checked" : ""}/> <span>Sung</span></label></div>` : "";
  const rides = cue.kind === "sfx" ? "" : (cue.rides || []).map((r, i) => `<div class="row cue-where cue-ride"><span class="small muted">volume in</span><select data-bind="${b}.ride.${i}.shot">${options(r.shot)}</select><span class="small muted">at</span><input type="number" class="num" step="0.1" data-bind="${b}.ride.${i}.at" value="${attr(r.at || 0)}" title="Seconds into that shot"/><span class="small muted">s to</span><input type="number" class="num" step="1" data-bind="${b}.ride.${i}.db" value="${attr(r.db || 0)}" title="dB from the cue's own level (0 = back to it)"/><span class="small muted">dB over</span><input type="number" class="num" step="0.1" data-bind="${b}.ride.${i}.over" value="${attr(r.over || 1)}" title="Seconds the move takes"/><span class="small muted">s</span><input type="text" class="grow hit-note" data-bind="${b}.ride.${i}.note" value="${attr(r.note || "")}" placeholder="why"/>${btn("delRide", ico("x"), { ...d, idx: i }, "icon small", "Remove this volume move")}</div>`).join("");
  const st2 = cue.kind === "music" && cue.audio ? cue.audio.stems : null;
  const stemKey = `stems:${cue.id}`;
  const stems = cue.kind !== "music" || !cue.audio ? "" : st2 ? `
      <div class="row cue-where stems"><span class="small muted">vocals</span><select data-bind="${b}.vocals" title="The take is split into its vocals and the instrumental">
        ${[["", "As they are (the whole song)"], ["gaps", "Between the lines only: the instrumental under the words"], ["off", "Out: the instrumental alone"]].map(([v, l]) => `<option value="${v}" ${(cue.vocals || "") === v ? "selected" : ""}>${l}</option>`).join("")}
      </select>${btn("preview", lab("play", "Vocals"), { file: st2.vocals }, "small", "Play the vocals alone")}${btn("preview", lab("play", "Instrumental"), { file: st2.instrumental }, "small", "Play the instrumental alone")}</div>`
    : `<div class="row cue-where stems">${jobBtn(stemKey, "separateStems", lab("voice", "Separate vocals"), d, "small", "Split this take into its vocals and the instrumental with UVR's BS-Roformer model, on this PC's graphics card. Then keep the vocals out, or only between the lines with the instrumental under the words. (The first time sets the separator up: a few GB.)")}${S.jobs.has(stemKey) ? jobPill(stemKey, "separating…") : S.errors.has(stemKey) ? pill("err", "failed", S.errors.get(stemKey)) : ""}</div>${failure(stemKey)}`;
  const musical = cue.kind === "music" && !own
    ? `${num("bpm", cue.bpm || "", "Tempo in beats per minute (blank = 100)", "1")}<span class="small muted">bpm</span><input type="text" class="key" data-bind="${b}.key" value="${attr(cue.key || "")}" placeholder="key" title="Key, e.g. D minor (blank = C major)"/>` : "";
  return `
    <div class="line cue${cue.muted ? " off" : ""}">
      <div class="row">
        <input type="text" class="grow cue-title" data-bind="${b}.title" value="${attr(cue.title || "")}" placeholder="Name of the cue"/>
        ${btn("delCue", ico("x"), d, "icon danger", "Delete cue")}
      </div>
      <div class="row cue-where">${where}${musical}<span class="grow"></span>${num("gain", cue.gain || 0, "dB louder (+) or quieter (−) than the level set for this kind of cue under Settings → Score", "1")}<span class="small muted">dB</span>
        <label class="check" title="Leave this cue off the timeline"><input type="checkbox" data-bind="${b}.muted" ${cue.muted ? "checked" : ""}/> <span>Mute</span></label>
      </div>
      ${song}
      ${stems}
      ${hits}
      ${rides}
      ${own && !String(cue.prompt || "").trim() ? "" : `<div class="row linetext"><textarea class="grow" rows="2" data-bind="${b}.prompt" placeholder="${cue.kind === "music" ? "The music: style, instruments, mood, energy. Instrumental." : cue.kind === "ambience" ? "The sound of the place: sources, space, distance. No music, no speech." : "One sound: its source, what it is made of, the space and the distance."}">${esc(cue.prompt)}</textarea></div>`}
      ${cue.kind !== "music" || own ? "" : (String(cue.lyrics || "").trim() || S.lyricsOpen.has(cue.id)) ? `
      <div class="row linetext lyrics"><textarea class="grow" rows="4" data-bind="${b}.lyrics" placeholder="Words to sing, one line of the song per line; [Verse] and [Chorus] on lines of their own. Empty = instrumental.">${esc(cue.lyrics || "")}</textarea></div>
      <div class="row"><input type="text" class="grow" data-bind="${b}.voice" value="${attr(cue.voice || "")}" placeholder="Who sings: e.g. warm female alto, close and breathy"/>${jobBtn(`lyr:${cue.id}`, "writeLyrics", lab("spark", String(cue.lyrics || "").trim() ? "Other words" : "Write the words"), d, "small", "The text model writes words for this stretch of the film, to the length of the cue")}</div>
      <div class="small muted note">A cue with words is a song: the next take is sung. While somebody speaks it is turned right down (${Number(c.score.duckSong == null ? 24 : c.score.duckSong)} dB), so its words are never under a line; it is heard in the gaps.${(() => { const share = Score.spokenShare(view, c, cue); return share > 0.5 ? ` <span class="acterr">People speak through ${Math.round(share * 100)}% of this cue: put the song over shots without dialogue, or separate its vocals so the instrumental plays under the words.</span>` : ""; })()}</div>` : ""}
      <div class="media">
        ${own && !String(cue.prompt || "").trim() ? "" : jobBtn(key, "genCue", cue.audio ? lab("plus", "Take") : lab("music", "Generate"), d)}
        ${btn("ownCueAudio", lab("up", "Yours…"), { ...d, own: "audio" }, "", "Use a file of your own for this cue")}
        ${cue.kind === "music" && !own && !String(cue.lyrics || "").trim() && !S.lyricsOpen.has(cue.id) ? btn("openLyrics", lab("voice", "Sing it…"), d, "", "Give this music words: it becomes a song that sets the tone of its stretch of the film") : ""}
        ${cue.audio && takes.length < 2 ? btn("preview", lab("play", "Play"), { file: cue.audio.file }, "", "Play this take") : ""}
        ${cue.kind !== "sfx" && (cue.rides || []).length < 8 ? btn("addRide", lab("plus", "Volume"), d, "", "A moment inside this cue where its volume moves: a swell into a reveal, a drop for a quiet look, a build. It goes to the dB you give, over the seconds you give, and stays there until the next move (0 dB = back to the cue's level).") : ""}
        ${cue.kind === "music" && (cue.hits || []).length < 4 ? btn("addHit", lab("plus", "Hit"), d, "", "Mark a moment inside this cue that the music should land on (a cut, a look, an impact). The tempo of the next take is fitted so that a beat falls on it, and the take is placed to match.") : ""}
        ${status}${takeChips}
      </div>
      ${failure(key)}
    </div>`;
}

/** A location's other sides (from the far end, facing each side wall): what shots facing that way are drawn against. */
function angles(e, d, lookNow) {
  const front = D.entityRef(e, lookNow);
  const here = S.project.shots.filter((s) => String(s.location || "").trim().toLowerCase() === String(e.name).trim().toLowerCase());
  const views = D.locationViews(S.config).slice(1);
  const missing = views.filter((v) => !D.hasSheet(e, lookNow, v));
  const block = (v) => {
    const key = `sheet:${e.id}:${v}`;
    const mine = D.sheetsIn(e, lookNow, v);
    const inUse = D.entityRef(e, lookNow, v);
    const n = here.filter((s) => s.view === v).length;
    const chips = mine.map((s) => {
      const on = s.file === inUse;
      return `<span class="chip ${on ? "on" : ""}"><span>v${s.version}</span>${on ? ico("check") : btn("approveSheet", "Use", { ...d, file: s.file }, "small")}${btn("delSheet", ico("x"), { ...d, file: s.file }, "small icon", "Remove this version")}</span>`;
    }).join("");
    return `
      <div class="angle">
        <div class="small"><b>${esc(D.VIEW_LABEL[v])}</b>${n ? ` <span class="muted">· ${n1(n, "shot")}</span>` : ""}</div>
        ${inUse ? thumb(inUse, "mini") : ""}
        <div class="media">
          ${chips || pill("", "not drawn yet")}
          ${front ? jobBtn(key, "genView", mine.length ? lab("plus", "New") : lab("image", "Draw"), { ...d, view: v }, !mine.length && n ? "primary" : "small", `Draw ${e.name} where ${D.VIEW_TEXT[v]}, from the pictures of it already made, so it is the same place`) : ""}
          ${S.errors.has(key) ? pill("err", "failed", S.errors.get(key)) : ""}
        </div>
      </div>`;
  };
  return `
      <h3>Angles</h3>
      <div class="angles">${views.map(block).join("")}</div>
      <div class="media">
        ${!front ? `<span class="small muted">The other angles are drawn from the reference view: make it first.</span>` : missing.length ? jobBtn(`sheet:${e.id}:${missing[0]}`, "genAngles", lab("image", `Draw all angles (${missing.length})`), d, "", "Draw every side of the place that has no picture yet, one after the other") : ""}
        <span class="small muted grow">Each shot is drawn against the side of the place its camera faces. Make film draws the ones the shots to come need before their pictures.</span>
      </div>`;
}

function renderEntities(list) {
  const kind = KINDS[list];
  const isCast = list === "cast";
  const traits = isCast ? D.CHARACTER_TRAITS : D.LOCATION_TRAITS;
  const prov = S.config.tts.provider;
  const def = S.config.tts.providers[prov]?.defaultVoice || "";
  const usage = (e) => S.project.shots.filter((s) => isCast
    ? (s.characters?.length ? s.characters : s.lines.map((l) => l.speaker)).some((n) => n.toLowerCase() === e.name.toLowerCase())
    : (s.location || "").toLowerCase() === e.name.toLowerCase()).length;
  const lookNow = D.currentLook(S.project, S.config).tag;
  const missing = S.project[list].filter((e) => !D.hasSheet(e, lookNow) && !e.noSheet && e.name !== P.NARRATOR).length;
  const open = Details.incomplete(S.project);
  const toFill = open.cast.length + open.locations.length;

  // Characters who would be given the same voice (they would sound alike).
  const voiceOf = (e) => String((e.voices || {})[prov] || (P.VOICE_DESIGN.has(prov) && e.voiceDesc) || def || "").trim();
  const sameVoice = new Map();
  if (isCast) {
    const people = S.project.cast.filter((e) => e.name !== P.NARRATOR && voiceOf(e));
    for (const e of people) { const others = people.filter((o) => o !== e && voiceOf(o).toLowerCase() === voiceOf(e).toLowerCase()).map((o) => o.name); if (others.length) sameVoice.set(e, others); }
  }
  const rows = S.project[list].map((e, i) => {
    const d = { list, idx: i };
    const isNarr = isCast && e.name === P.NARRATOR;
    const sheetKey = `sheet:${e.id}`;
    const inUse = D.entityRef(e, lookNow);
    const sheets = e.sheets.filter((s) => D.viewOf(s) === "front").map((s) => {
      const on = s.file === inUse;
      const other = s.look !== undefined && s.look !== lookNow;
      return `
      <span class="chip ${on ? "on" : ""}${other ? " otherlook" : ""}"${other ? ` title="Made for another look of the film${S.project.looks && S.project.looks[s.look] ? `: ${attr(D.lookName(S.project.looks[s.look]))}` : ""}. It is used when that version is shown."` : ""}>
        <span>v${s.version}</span>${on ? ico("check") : ""}
        ${on ? "" : btn("approveSheet", "Use", { ...d, file: s.file }, "small")}
        ${btn("delSheet", ico("x"), { ...d, file: s.file }, "small icon", "Remove this version")}
      </span>`;
    }).join("");
    const shown = (e.sheets.some((s) => s.file === inUse) ? inUse : "") || e.approvedSheet || e.sheets.filter((s) => D.viewOf(s) === "front").pop()?.file;
    const n = usage(e);
    return `
    <div class="card">
      <div class="card-head">
        <input type="text" class="grow title" data-bind="ent.${list}.${i}.name" value="${attr(e.name)}"/>
        ${e.noSheet ? `<span class="pill" title="Marked as nothing to draw (nobody, a voice, a title card), so no design sheet is expected. Generating a sheet anyway is fine.">no sheet needed</span>` : ""}
        <span class="pill" title="Shots this ${isCast ? "character" : "location"} appears in">in ${n} shot${n === 1 ? "" : "s"}</span>
        ${isCast && !isNarr && sameVoice.get(e) ? `<span class="pill stale" title="${attr(`${e.name} and ${sameVoice.get(e).join(", ")} are given the same voice (${voiceOf(e)}), so they sound alike. Give each their own voice${P.VOICE_DESIGN.has(prov) ? ", or a description of how they sound" : ""}.`)}">same voice as ${esc(sameVoice.get(e).join(", "))}</span>` : ""}
        ${btn("delEntity", ico("x"), d, "icon danger", "Delete")}
      </div>
      ${isCast ? field(`Voice for ${TTS_INFO[prov]?.label || prov}${P.VOICE_DESIGN.has(prov) && e.voiceDesc ? " (blank = designed from the description below)" : def ? ` (blank = ${def})` : ""}`, `ent.${list}.${i}.voice`, e.voices?.[prov] || "", "text", 'list="voice-options"') : ""}
      ${isCast ? field("How they sound (used by voice models that design a voice, such as Qwen3-TTS)", `ent.${list}.${i}.voiceDesc`, e.voiceDesc || "", "text", 'placeholder="e.g. a ten-year-old American boy, light and high, soft-spoken"') : ""}
      ${isNarr ? `<div class="small muted">The narrator is voice-only and never appears in images.</div>` : `
      ${field(isCast ? "Look summary (added to every shot prompt)" : "Description (added to every shot prompt)", `ent.${list}.${i}.description`, e.description, "textarea")}
      <div class="grid">${traits.map(([k, label]) => field(label, `ent.${list}.${i}.trait.${k}`, e.traits[k] || "")).join("")}</div>
      <h3>Your own pictures (input for the ${isCast ? "portrait" : "reference"})</h3>
      ${e.refs.map((r, k) => `
      <div class="refrow">
        ${thumb(r, "mini")}
        <input type="text" class="grow" data-bind="ent.${list}.${i}.refnote.${k}" value="${attr(e.refNotes?.[r] || "")}" placeholder="What should be taken from this image? (blank = match this design)"/>
        ${btn("delRef", ico("x"), { ...d, file: r }, "icon danger", "Remove")}
      </div>`).join("")}
      <div class="media">${btn("addRef", lab("plus", "Add image…"), d)}</div>
      <h3>${isCast ? "Reference portrait" : "Reference view"}</h3>
      ${shown ? `<div class="preview">${thumb(shown, "sheet")}</div>` : ""}
      <div class="media">
        ${sheets || pill("", isCast ? "no portrait yet" : "no reference yet")}
        ${jobBtn(sheetKey, "genSheet", e.sheets.length ? lab("plus", "New version") : lab("image", isCast ? "Generate portrait" : "Generate reference"), d, e.sheets.length ? "" : "primary")}
        ${S.errors.has(sheetKey) ? pill("err", "failed", S.errors.get(sheetKey)) : ""}
      </div>
      <div class="small muted prompt">${esc(D.sheetPrompt(e, kind, S.config, S.project))}</div>
      ${!isCast && D.locationViews(S.config).length > 1 ? angles(e, d, lookNow) : ""}`}
    </div>`;
  }).join("");

  return `
    <div class="toolbar">
      ${btn("syncEntities", "Add from shots")}
      ${btn("addEntity", lab("plus", isCast ? "Character" : "Location"), { list })}
      ${jobBtn("details", "fillDetails", lab("spark", `Fill in details with AI${toFill ? ` (${toFill})` : ""}`), {}, toFill && !missing ? "primary" : "", `Let the text model (${S.config.llm.provider}) read the script and write the look of every character and location into the empty fields`)}
      ${missing ? btn("genMissingSheets", lab("image", `Generate missing ${isCast ? "portraits" : "references"} (${missing})`), { list }, "primary") : ""}
      ${unusedEntities(list).length && S.project.shots.length ? btn("removeUnused", `Remove unused (${unusedEntities(list).length})`, { list }, "ghost", `Remove the ${isCast ? "characters" : "locations"} that no shot uses, for example ones left over from another story`) : ""}
    </div>
    ${D.panelSheets(S.project, list).length ? `<div class="issue warn">${ico("warn")}<span>${D.panelSheets(S.project, list).length} ${isCast ? "character" : "location"} reference(s) are sheets of several views from an earlier version. The image model copies that layout into shots (panels, the same ${isCast ? "person" : "furniture"} twice)${isCast ? ", and a single portrait keeps the face more consistent" : ""}.</span>${btn("remakeLocationRefs", isCast ? "Remake as single portraits" : "Remake as single views", { list }, "small")}</div>` : ""}
    <div class="small muted intro">${isCast
      ? "Design each character once: one portrait of them. The approved portrait is sent with every shot they appear in, so faces, outfits and proportions stay consistent. Voices are stored per TTS provider."
      : "Design each place once: one wide view of it from the entrance, then its other angles (from the far end, facing each side wall), drawn from it. The picture of the side a shot faces is sent with it, so architecture, props and lighting stay consistent from every angle."}</div>
    ${rows || `<div class="empty"><span class="empty-ico">${ico("image")}</span><b>Nothing yet</b><div>Break down a script, or use “Add from shots”.</div></div>`}`;
}

function scalarFields(obj, path, skip = []) {
  const fields = Object.entries(obj || {})
    .filter(([k, v]) => !skip.includes(k) && (v === null || ["string", "number", "boolean"].includes(typeof v)) && !/workflow$/i.test(k))
    .map(([k, v]) => {
      const bind = `cfg.${path}.${k}`;
      if (typeof v === "boolean") return `<label class="check"><input type="checkbox" data-bind="${bind}" ${v ? "checked" : ""}/> <span>${esc(k)}</span></label>`;
      if (typeof v === "string" && v.length > 70) return field(k, bind, v, "textarea", 'rows="4"');
      return field(k, bind, v, typeof v === "number" ? "number" : "text");
    }).join("");
  return fields ? `<div class="fields">${fields}</div>` : "";
}

/**
 * The built-in model of a ComfyUI provider as a list to choose from, right under the provider: the image
 * model (also on the Shots tab) and the music model (also on the Score tab).
 */
function modelChoice(kind, name) {
  if (name !== "comfyui" || (kind !== "image" && kind !== "score")) return "";
  const cfg = S.config[kind].providers.comfyui;
  const image = kind === "image";
  const models = image ? IMAGE_MODELS : MUSIC_MODELS;
  const w = image ? W.imageWorkflows(cfg) : W.scoreWorkflows(cfg);
  const current = image ? w.refsModel || w.textModel : w.musicModel;
  const key = image ? "imageModel" : "musicModel";
  // With a workflow of the user's own in that place the built-in models are not what runs.
  if (!current) return `<div class="small muted note">${image ? "Image" : "Music"} model: your own workflow (below). Remove it to choose a built-in model here.</div>`;
  return `<label class="field"><span>${image ? "Image model" : "Music model"}</span><select data-bind="cfg.${kind}.providers.comfyui.${key}">
        ${Object.entries(models).map(([id, m]) => `<option value="${id}" ${id === current ? "selected" : ""}>${esc(m.label)} (${esc(m.about)})</option>`).join("")}
      </select></label>
      <div class="small muted note">Changing it leaves what you have alone: a new take is made with the model chosen now, and a model whose files ComfyUI does not have yet is downloaded the first time it is used.</div>`;
}

function renderSettings() {
  const c = S.config;
  const sec = (title, inner) => `<div class="card group"><h3>${title}</h3>${inner}</div>`;
  const note = (html) => `<div class="small muted note">${html}</div>`;
  // `standIn`: what is used while no custom workflow is loaded in this slot (a built-in one, or another slot's).
  const workflowRow = (kind, slot, label, standIn = "") => {
    const wf = c[kind].providers.comfyui[slot];
    const ph = wf ? [...findPlaceholders(wf)] : [];
    const miss = W.missingPlaceholders(wf, kind, slot);
    return `<div class="row wfrow${miss.length ? " warn" : ""}">
      <span class="small grow ${wf || standIn ? "" : "muted"}"><b>${esc(label)}:</b> ${wf ? `custom, loaded (${Object.keys(wf).length} nodes; placeholders: ${esc(ph.filter((n) => !/^ref_image_/.test(n)).join(", ") || "none")}${kind === "image" ? `; ${W.refSlots(wf).length || "no"} reference image slot${W.refSlots(wf).length === 1 ? "" : "s"}` : ""})` : standIn ? esc(standIn) : "not loaded"}${miss.length ? `<br/><span class="warntext">${ico("warn")} No ${esc(miss.map((n) => `{{${n}}}`).join(" / "))}: this workflow ignores what the plugin sends.</span>` : ""}</span>
      ${miss.length ? btn("autoWorkflow", "Place placeholders", { kind, slot }, "primary", "Find the prompt, seed, size and file-name inputs in this workflow and connect them") : ""}
      ${wf ? jobBtn(`wire:${kind}:${slot}`, "aiWorkflow", lab("spark", "Check with AI"), { kind, slot }, "", `Let the text model (${S.config.llm.provider}) read this workflow and connect the prompt, seed, size and files where they belong`) : ""}
      ${btn("loadWorkflow", "Load API JSON…", { kind, slot })}${wf ? btn("clearWorkflow", ico("x"), { kind, slot }, "icon", kind === "image" ? "Remove this custom workflow (back to the built-in one)" : "Remove this workflow") : ""}
    </div>`;
  };
  const providerBlock = (kind, title, withKindFields, after = "") => {
    const name = c[kind].provider;
    return sec(title, `
      <label class="field"><span>Provider</span><select data-bind="cfg.${kind}.provider">
        ${providerNames(kind).map((p) => `<option value="${p}" ${p === name ? "selected" : ""}>${esc(kind === "tts" && TTS_INFO[p] ? TTS_INFO[p].label : p)}</option>`).join("")}
      </select></label>
      ${modelChoice(kind, name)}
      ${withKindFields ? scalarFields(c[kind], kind, ["provider"]) : ""}
      ${scalarFields(c[kind].providers[name], `${kind}.providers.${name}`, ["imageModel", "musicModel"])}
      ${name === "comfyui" && kind === "image" ? (() => {
        const w = W.imageWorkflows(c.image.providers.comfyui);
        const custom = c.image.providers.comfyui;
        return `
      ${workflowRow("image", "workflow", "Text-to-image workflow", w.textBuiltin ? `built-in: ${BUILTIN_IMAGE.of(w.textModel, "text", custom.promptUpsampler !== false)}` : "")}
      ${workflowRow("image", "refWorkflow", "Reference-image workflow", w.refsBuiltin ? `built-in: ${BUILTIN_IMAGE.of(w.refsModel, "refs", custom.promptUpsampler !== false)}` : !custom.refWorkflow && w.refs ? "the text-to-image workflow above (it has reference slots)" : "")}
      ${note(`The plugin picks one per image: the reference-image workflow when a shot sends reference images (character portraits, location views, or pictures added to the shot), the text-to-image workflow otherwise. A workflow you load replaces the built-in one for that job.${w.textBuiltin || w.refsBuiltin ? ` The built-in workflows need ${esc(BUILTIN_IMAGE.needsOf(w.refsModel || w.textModel))}.` : ""}`)}`;
      })() : ""}
      ${name === "comfyui" && kind === "tts" ? workflowRow(kind, "workflow", "Workflow") : ""}
      ${name === "comfyui" && kind === "video" ? (() => {
        const w = W.videoWorkflows(c.video.providers.comfyui);
        return `
      ${workflowRow("video", "lipsyncWorkflow", "Audio-driven workflow (image + audio → video)", w.audioBuiltin ? `built-in: ${BUILTIN_VIDEO.audio}` : "")}
      ${workflowRow("video", "workflow", "Motion-only workflow (optional)", !w.motion && w.audio ? "none: shots where nobody speaks on screen use the audio-driven workflow with a silent track" : "")}
      ${note(`A shot where a visible character speaks is rendered to its voice track, so the mouth and performance follow the audio; generate the voices first. Other shots are rendered from the motion prompt alone. A workflow you load replaces the built-in one.${w.audioBuiltin ? ` The built-in workflow renders at half the size set above and upscales x2, and needs ${esc(BUILTIN_VIDEO.needs)}.` : ""}`)}`;
      })() : ""}
      ${name === "comfyui" && kind === "score" ? (() => {
        const w = W.scoreWorkflows(c.score.providers.comfyui);
        return `
      ${workflowRow("score", "musicWorkflow", "Music workflow", w.musicBuiltin ? `built-in: ${BUILTIN_SCORE.musicOf(w.musicModel)}` : "")}
      ${workflowRow("score", "soundWorkflow", "Sound workflow (ambience and effects)", w.soundBuiltin ? `built-in: ${BUILTIN_SCORE.sound}` : "")}
      ${note(`The plugin picks one per cue. A workflow you load replaces the built-in one for that job; end it in ComfyUI's “Save Audio” node (FLAC) so its output can be levelled and mixed.${w.musicBuiltin ? ` The built-in music workflow needs ${esc(BUILTIN_SCORE.needs.music)}.` : ""}${w.soundBuiltin ? ` The built-in sound workflow needs ${esc(BUILTIN_SCORE.needs.sound)}.` : ""}`)}`;
      })() : ""}
      ${kind === "tts" && TTS_INFO[name] ? note(esc(TTS_INFO[name].note)) : ""}
      ${kind === "llm" && name === "ollama" ? `<div class="toolbar">
        ${jobBtn("ollama", "checkOllama", "Start / check Ollama", {}, "", "Start Ollama if it is not running, and list the models it has")}
        ${btn("pullOllama", "Download this model…", {}, "", `Downloads ${c.llm.providers.ollama.model} through Ollama, in its own window`)}
      </div>` : ""}
      ${kind === "tts" && name === "qwen" ? `<div class="toolbar">
        ${jobBtn("qwen", "checkQwen", "Start / check server", {}, host.localServerInstalled && host.localServerInstalled("qwen") ? "primary" : "")}
        ${btn("installQwen", host.localServerInstalled && host.localServerInstalled("qwen") ? "Update or reinstall…" : "Install Qwen3-TTS…", {}, host.localServerInstalled && !host.localServerInstalled("qwen") ? "primary" : "", "Opens the installer in its own window: Python, PyTorch for your graphics card, and the voice models (about 20 GB)")}
      </div>` : ""}
      ${kind === "tts" && name !== "comfyui" && name !== "http" ? (() => {
        const v = S.voices && S.voices.provider === name ? S.voices : null;
        return `
      <div class="row voicebar">
        <input type="text" id="voice-search" class="grow" placeholder="Search voices (name, accent…) or leave empty" value="${attr(v ? v.search : "")}"/>
        ${jobBtn("voices", "listVoices", "List voices", {}, "", "Show the voices this provider offers; click one to make it the default voice")}
      </div>
      ${v ? `<div class="voices">${v.list.slice(0, 60).map((x) => btn("useVoice", `<b>${esc(x.name || x.id)}</b>${x.note ? `<span class="muted">${esc(x.note)}</span>` : ""}`, { voice: x.name || x.id }, `voicechip${(c.tts.providers[name].defaultVoice || "") === (x.name || x.id) ? " on" : ""}`, "Use as the default voice")).join("") || `<span class="small muted">No voices found.</span>`}${v.list.length > 60 ? `<span class="small muted">…and ${v.list.length - 60} more: narrow it with a search.</span>` : ""}</div>
      ${note("Click a voice to make it the default. To give a character their own voice, type the same name into the Voice field on the Cast tab.")}` : ""}`;
      })() : ""}
      ${after}`);
  };
  const keyNames = [...new Set([...activeSecretNames(c), ...secretNames(c).filter((n) => S.secretSet[n])])].sort();
  const secrets = keyNames.map((n) => `
    <div class="row secret">
      <span class="small secret-name">${esc(n)}</span>${S.secretSet[n] ? pill("ok", "set") : pill("", "not set")}
      <input type="password" id="secret-${attr(n)}" class="grow" placeholder="${S.secretSet[n] ? "•••••• (enter to replace)" : "paste key"}"/>
      ${btn("saveSecret", "Save", { name: n })}${S.secretSet[n] ? btn("clearSecret", ico("x"), { name: n }, "icon", "Forget this key") : ""}
    </div>`).join("");
  const json = S.jsonDraft ?? JSON.stringify(c, null, 2);
  const h = host.info();
  return `
    ${P.configIssues(c).map((m) => `<div class="issue warn">${ico("warn")}<span>${esc(m)}</span></div>`).join("")}
    ${sec("Premiere", `
      ${note(`AI Storyboard ${VERSION} in ${esc(h.name)} ${esc(h.version)} · ${esc(h.runtime)}. The self-test builds a scratch sequence and checks every Premiere call the plugin uses (import, sequence size, placing clips, markers, read-back, selection, Source Monitor). Results go to the Log and to <code>diagnostics.json</code>.`)}
      <div class="toolbar">${jobBtn("selftest", "selfTest", "Run Premiere self-test", {}, "primary")}</div>`)}
    ${sec("API keys", `
      ${note(`${esc(io.secretNote || "Stored in the plugin's secure storage, never in storyboard.json or the config.")} Shown here: the keys the providers selected below need, and any you have saved.`)}
      ${secrets || note("The selected providers need no key.")}`)}
    ${providerBlock("tts", "Text to speech")}
    ${providerBlock("image", "Image generation & design sheets", true)}
    ${providerBlock("video", "Video (image to video)", true, note("For your own video workflows: <code>{{image}}</code> <code>{{prompt}}</code> <code>{{negative_prompt}}</code> <code>{{seed}}</code> <code>{{frames}}</code> <code>{{duration}}</code> <code>{{fps}}</code> <code>{{width}}</code> <code>{{height}}</code> <code>{{half_width}}</code> <code>{{half_height}}</code> <code>{{filename_prefix}}</code>; an audio-driven workflow also needs <code>{{audio}}</code> in its LoadAudio node. Loading a workflow places them for you where it can."))}
    ${providerBlock("score", "Score (music, ambience, sound effects)", true, note("Levels are in dB below full scale: where the loudest peak of each kind of cue ends up on the timeline. Every cue is brought to full scale first, so a level means the same for every cue. <code>fitTempo</code> moves the tempo asked for (by a tenth at most) so that a cue's hits and the change to the next cue fall on beats; <code>beatSync</code> measures each take's beat and places the take on it; <code>maxStretch</code> is the percent a take may be played faster or slower to get there. For your own workflows: <code>{{prompt}}</code> <code>{{duration}}</code> <code>{{seed}}</code> <code>{{filename_prefix}}</code>, and for music models that take them <code>{{lyrics}}</code> <code>{{bpm}}</code> <code>{{keyscale}}</code> <code>{{timesignature}}</code>."))}
    ${providerBlock("llm", "Script breakdown & assistant LLM", false, note("Limits (maxChars, maxRefImages, maxRefMB, min/maxSeconds, sizeMultiple) belong to each provider and drive the warnings and “Fit to limits”."))}
    ${sec("ComfyUI", `
      ${scalarFields(c.comfyui, "comfyui")}
      <div class="toolbar">${jobBtn("comfytest", "testComfy", "Test connection")}</div>`)}
    ${sec("Graphics cards", renderGpuSettings())}
    ${sec("Concurrency & retries", `
      ${scalarFields(c.concurrency, "concurrency")}
      ${scalarFields(c.retry, "retry")}`)}
    ${sec("Premiere timeline", scalarFields(c.premiere, "premiere"))}
    ${sec("Phone remote", renderRemoteSettings())}
    ${sec("Updates", renderUpdateSettings())}
    ${sec("Ideas", `
      ${note("Ideas for the next film (Script tab). <code>region</code> is the country whose most popular videos are read, as a two-letter code; <code>seconds</code> the length a proposed film has.")}
      ${scalarFields(c.ideas, "ideas")}`)}
    ${sec("Upscale", `
      ${note("A finished clip rebuilt at a larger size in ComfyUI (switch and upscaler: Publish tab, Video). <code>scale</code> is the factor; <code>rtxQuality</code> the mode of NVIDIA's upscaler (<code>ULTRA</code>, or <code>HIGHBITRATE_ULTRA</code> for very clean clips); <code>timeoutSec</code> how long one clip may take.")}
      ${scalarFields(c.video.upscale, "video.upscale")}`)}
    ${sec("Publish", `
      ${note("The rendered film and the upload to YouTube (Publish tab). <code>preset</code> is the path of an export preset file (.epr) of your own; left empty, Premiere's own preset for the size is used.")}
      ${scalarFields(c.publish.render, "publish.render")}
      ${scalarFields(c.publish.youtube, "publish.youtube", ["clientSecretName", "tokenName", "channel"])}`)}
    ${sec("Full config (JSON)", `
      <textarea class="json" data-bind="ui.jsonDraft">${esc(json)}</textarea>
      <div class="toolbar jsonbar">${btn("applyJson", "Apply JSON", {}, "primary")}${btn("resetConfig", "Reset to defaults", {}, "danger")}</div>`)}`;
}

const SUGGESTIONS = [
  "Break down the script with AI and fit everything to the clip limits",
  "Give every shot in the tower moody candlelit framing",
  "Make the narrator's voice Charon and regenerate the narration",
  "Generate design sheets for all characters and locations",
  "Make three image takes for the shot I have selected in the timeline",
  "Read my cut from Premiere, animate what's missing, then fill the cut",
];

function toolSummary(t) {
  const r = t.result;
  if (r && r.error) return `<span class="err">✖ ${esc(r.error)}</span>`;
  const s = typeof r === "string" ? r : JSON.stringify(r);
  return esc(s.length > 180 ? s.slice(0, 180) + "…" : s);
}

function renderAssistant() {
  const A = S.assistant;
  const llm = S.config.llm;
  const items = A.transcript.map((m) => {
    if (m.kind === "user") return `<div class="msg user">${(m.pictures || []).length ? `<div class="chatpics">${m.pictures.map((f) => thumb(f, "chatpic")).join("")}</div>` : ""}${esc(m.text)}</div>`;
    if (m.kind === "assistant") return `<div class="msg bot md">${mdLite(m.text)}</div>`;
    if (m.kind === "tool") return `<div class="msg tool">${ico("tool")}<span><b>${esc(m.name)}</b> ${toolSummary(m)}${(m.pictures || []).length ? `<span class="chatpics">${m.pictures.map((f) => thumb(f, "chatpic")).join("")}</span>` : ""}</span></div>`;
    if (m.kind === "error") return `<div class="msg tool"><span class="err">✖ ${esc(m.text)}</span></div>`;
    return `<div class="msg tool muted"><span>${esc(m.text)}</span></div>`;
  }).join("");
  const pending = A.pending ? `
    <div class="confirm">
      <div class="confirm-q">${ico("warn")}<span>${esc(A.pending.message)}</span></div>
      <div class="row">${btn("approve", lab("check", "Approve"), { ok: 1 }, "primary")}${btn("approve", "Decline", { ok: 0 })}</div>
    </div>` : "";
  const tools = `${A.undo.length ? btn("undoAssistant", lab("undo", `Undo “${esc(A.undo[A.undo.length - 1].label.slice(0, 28))}”`)) : ""}${A.transcript.length ? btn("newConversation", "New conversation", {}, "ghost") : ""}`;
  const intro = `
    <div class="empty assistant-intro">
      <span class="empty-ico">${ico("spark")}</span>
      <b>Say what you want done</b>
      <div>Type it in the box below (or the bar at the top): edits, generation and Premiere changes, in plain words.</div>
    </div>
    <h3>Try</h3>
    <div class="chips">${SUGGESTIONS.map((t) => btn("suggest", `${ico("spark")}<span>${esc(t)}</span>`, { text: t }, "chipbtn")).join("")}</div>`;
  return `
    ${tools ? `<div class="toolbar">${tools}</div>` : ""}
    ${items || intro}
    ${pending}
    ${A.running && !A.pending ? `<div class="msg tool muted working"><i class="dot"></i><span>Working…</span></div>` : ""}
    ${S.chatAttach.length ? `<div class="chatpics pending">${S.chatAttach.map((f) => `<span class="chatpic-wrap">${thumb(f, "chatpic")}${btn("dropAttach", ico("x"), { file: f }, "icon small", "Take this picture off")}</span>`).join("")}<span class="small muted">goes with your next message</span></div>` : ""}
    <div class="chatbox askbox${A.running ? " busy" : ""}">
      ${A.running ? "" : btn("attachPicture", ico("image"), {}, "icon", "Add a picture for the assistant to see (or paste one, or drop it on this tab)")}
      <textarea id="assistant-chat" class="grow" rows="2" data-bind="ui.assistantDraft" placeholder="${A.transcript.length ? "Reply, or ask for something else…" : "Tell the assistant what to do…"} (Enter sends, Shift+Enter: new line)" ${A.running ? "disabled" : ""}>${esc(S.assistantDraft)}</textarea>
      ${A.running ? btn("stopAssistant", lab("stop", "Stop"), {}, "danger") : btn("ask", "Send", {}, "primary")}
    </div>
    <div class="assistant-foot">
      <label class="check"><input type="checkbox" data-bind="cfg.assistant.autoApprove" ${S.config.assistant.autoApprove ? "checked" : ""}/> <span>Auto-approve generation and Premiere changes</span></label>
      <div class="small muted">Uses ${esc(llm.provider)} / ${esc(llm.providers[llm.provider]?.model || "")} (Settings). Edits can be undone; generation and Premiere changes ask first.</div>
    </div>`;
}

/* ---------------- boot ---------------- */

(async function boot() {
  S.panel = host.panelNumber ? host.panelNumber() : 1;
  reportLastCrash();
  // An error nobody caught is written to the log (and the record): it says what went wrong if the panel goes down.
  if (typeof window !== "undefined") {
    window.addEventListener("error", (ev) => { if (ev && ev.message) log(`Panel error: ${ev.message}${ev.filename ? ` (${String(ev.filename).split(/[\\/]/).pop()}:${ev.lineno})` : ""}`, true); });
    window.addEventListener("unhandledrejection", (ev) => {
      const r = ev && ev.reason, msg = `Panel error: ${(r && r.message) || String(r)}`;
      const lastLog = S.logs[S.logs.length - 1];
      if (!(lastLog && lastLog.msg === msg)) log(msg, true); // once, not over and over
    });
  }
  render();
  try {
    const saved = await io.loadConfigJson();
    S.config = mergeConfig(saved);
    // Described voices used to be designed afresh for every line with a delivery note, so a character could
    // sound like someone else: every line is in the character's saved voice now (once; "expressive" brings it back).
    const qw = saved && saved.tts && saved.tts.providers && saved.tts.providers.qwen;
    // 0.33.3: delivery notes are acted out again, now matched to the character's saved voice (once, for "auto" and the "consistent" 0.33.2 set).
    if (qw && (qw.designedVoices === "auto" || qw.designedVoices === "consistent") && !(saved.ui && saved.ui.actedVoices)) {
      S.config.tts.providers.qwen.designedVoices = "expressive";
      S.config.ui.actedVoices = true;
      log("Voices: delivery notes are acted out, and every acted line is compared with the character's saved voice: of up to three tries, the one most like them is kept, or their saved voice when none is close enough (Qwen3-TTS “expressive”). Lines with a delivery note are voiced again by the next Voices or Make film. The Activity page shows how alike each line came out.");
      scheduleConfigSave();
    }
    S.activityView = S.config.ui.activityView === "log" ? "log" : "activity";
    // The text model an earlier version set has moved on: say so, and keep the move.
    const was = saved && saved.llm && saved.llm.providers && saved.llm.providers.ollama && saved.llm.providers.ollama.model;
    const now = S.config.llm.providers.ollama;
    if (was && was !== now.model) {
      log(`The Ollama text model is now “${now.model}” (it was “${was}”).${S.config.llm.provider === "ollama" ? ` ${host.pullOllamaModel ? "The first request downloads it" : `Get it with:  ollama pull ${now.model}`}; until it is there, “${was}” answers.` : ""} To go back, type the old name under Settings → Script breakdown & assistant LLM.`);
      scheduleConfigSave();
    }
    // A stock FLUX 3 Klein workflow loaded by hand in an earlier version is the built-in default now: use that.
    if (W.adoptBuiltinWorkflows(S.config.image.providers.comfyui).length) {
      log("Your loaded FLUX 3 Klein image workflow is the stock template, which is now built in: using the built-in workflows.");
      scheduleConfigSave();
    }
    if (W.adoptBuiltinWorkflows(S.config.video.providers.comfyui).length) {
      log("Your loaded LTX 2.5 video workflow is the stock audio-to-video template, which is now built in: using the built-in workflow.");
      scheduleConfigSave();
    }
  } catch (e) {
    log(`Config load failed, using defaults: ${e.message}`, true);
  }
  await refreshSecrets();
  try { setupGpus(); } catch (e) { log(`The graphics cards were not read: ${e.message}`); }
  if (S.config.remote && S.config.remote.enabled) applyRemote();
  if (io.configStamp) cfgStamp = io.configStamp();
  // A story this panel was opened for (from the phone, or another panel); else the story of the Premiere
  // project that is open; without one to go by, the folder used last.
  const asked = io.takeRequest ? io.takeRequest() : "";
  if (asked && (await openFolder(io.folderIO(asked))) !== false) { /* opened */ }
  else if (!(await followProject())) {
    const folder = await io.restoreProjectFolder();
    if (folder) await openFolder(folder);
    else render();
  }
  watchProject();
  watchSelection();
  watchActivity();
  storyPanelTick();
  const panelTimer = setInterval(storyPanelTick, 10000);
  if (panelTimer && typeof panelTimer.unref === "function") panelTimer.unref(); // never keeps a Node process alive (tests)
  if (typeof window !== "undefined") for (const ev of ["unload", "pagehide"]) window.addEventListener(ev, () => { panelClosed = true; clearInterval(panelTimer); });
  if (typeof window !== "undefined" && io.closing) window.addEventListener("beforeunload", () => { io.closing(); recordPanel(true); panelClosed = true; });
  early.booted = true;
  // A quiet look for a newer version, at most every six hours, once the panel is up.
  if (S.config.update.autoCheck !== false && S.update.token && Date.now() - (Number(S.config.update.lastCheck) || 0) > 6 * 3600 * 1000) setTimeout(() => runUpdateCheck(true), 4000);
  if (host.onRemoteAction) host.onRemoteAction((action, data) => dispatch(action, { dataset: data || {} }));
  renderStrip();
  log(`AI Storyboard ${VERSION} ready${entrypointsOk ? "" : " (menu commands unavailable in this host)"}`);
})();

globalThis.aiStoryboard = { S, DEFAULT_CONFIG, actions, runCommand, uid, followProject, assistantApp, openFolder };
