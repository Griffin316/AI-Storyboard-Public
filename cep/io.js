/* Storage for the CEP panel, on Node's fs: the story folder, the plugin config, API keys and file
 * pickers. Same interface as lib/io-uxp.js. */

const fs = require("fs");
const os = require("os");
const path = require("path");
const cep = require("./cep.js");

function configDir() {
  const base = process.env.AISB_CONFIG_DIR
    || (process.platform === "win32" && process.env.APPDATA ? path.join(process.env.APPDATA, "AI Storyboard")
      : process.platform === "darwin" ? path.join(os.homedir(), "Library", "Application Support", "AI Storyboard")
        : path.join(os.homedir(), ".config", "ai-storyboard"));
  fs.mkdirSync(base, { recursive: true });
  return base;
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}
/** Write through a temp file so a crash can't leave half a file behind. */
function writeFileAtomic(file, data, options) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, data, options);
  fs.renameSync(tmp, file);
}

function folderIO(rootPath) {
  const root = path.resolve(rootPath);
  const abs = (rel) => path.join(root, ...String(rel).split("/").filter(Boolean));
  const ensureDir = (file) => fs.mkdirSync(path.dirname(file), { recursive: true });
  return {
    root: { name: path.basename(root) },
    rootPath: root,
    abs,
    async writeBytes(rel, data) {
      const file = abs(rel);
      ensureDir(file);
      const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
      await fs.promises.writeFile(file, Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength));
    },
    async readBytes(rel) {
      const buf = await fs.promises.readFile(abs(rel));
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    },
    async writeText(rel, text) {
      const file = abs(rel);
      ensureDir(file);
      writeFileAtomic(file, text, "utf8");
    },
    async readText(rel) {
      return fs.promises.readFile(abs(rel), "utf8");
    },
    async exists(rel) {
      return fs.existsSync(abs(rel));
    },
  };
}

const stateFile = () => path.join(configDir(), "state.json");

/** Which story panel this is (1, or 2 to 4 for AI Storyboard 2 to 4). AISB_PANEL stands in for it in tests. */
const panelNo = () => Number(process.env.AISB_PANEL) || cep.panelNumber();

/** Remember the story a panel had last: the first panel's is "folder"; the others' are kept apart. */
function rememberFolder(folder) {
  const state = readJson(stateFile(), {});
  const n = panelNo();
  const next = n > 1 ? { ...state, panels: { ...(state.panels || {}), [n]: folder } } : { ...state, folder };
  writeFileAtomic(stateFile(), JSON.stringify(next, null, 2), "utf8");
}

async function pickProjectFolder() {
  const [chosen] = cep.showOpenDialog({ folder: true, title: "Choose the story folder" });
  if (!chosen) return null;
  const folder = path.resolve(chosen);
  rememberFolder(folder);
  return folderIO(folder);
}

/* Story panels: each open panel says every few seconds which story it has (open/<n>.json), so no two
 * panels open the same story and "New story panel" finds one that is free. */
const openDir = () => { const d = path.join(configDir(), "open"); fs.mkdirSync(d, { recursive: true }); return d; };
const ALIVE_MS = 30000;

/** This panel is open, with this story (folder "" = none yet). */
function heartbeat(folder, title = "", port = 0) {
  try { writeFileAtomic(path.join(openDir(), `${panelNo()}.json`), JSON.stringify({ panel: panelNo(), folder: folder || "", title, port: Number(port) || 0, at: Date.now() }), "utf8"); } catch { /* only a hint */ }
}
/** This panel is closing. */
function closing() {
  try { fs.unlinkSync(path.join(openDir(), `${panelNo()}.json`)); } catch { /* gone already */ }
}
/** The panels that are open now: [{ panel, folder, title }]. */
function openPanels() {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(openDir()); } catch { names = []; }
  for (const f of names) {
    const r = readJson(path.join(openDir(), f), null);
    if (r && Date.now() - (Number(r.at) || 0) < ALIVE_MS) out.push({ panel: Number(r.panel), folder: String(r.folder || ""), title: String(r.title || ""), port: Number(r.port) || 0 });
  }
  return out.sort((a, b) => a.panel - b.panel);
}
/** The number of another open panel that has this story, or 0. */
function openElsewhere(folder) {
  const key = projectKey(path.resolve(String(folder || "")));
  const hit = openPanels().find((p) => p.panel !== panelNo() && p.folder && projectKey(path.resolve(p.folder)) === key);
  return hit ? hit.panel : 0;
}
/** A story opened in any panel: kept at the front of the recent ones (for opening it again from the phone). */
function noteRecent(folder) {
  if (!folder) return;
  knownCache.at = 0;
  const state = readJson(stateFile(), {});
  const key = projectKey(path.resolve(folder));
  const recent = [path.resolve(folder), ...(state.recent || []).filter((f) => projectKey(path.resolve(f)) !== key)].slice(0, 12);
  try { writeFileAtomic(stateFile(), JSON.stringify({ ...state, recent }, null, 2), "utf8"); } catch { /* only a convenience */ }
}

/* What each story panel was doing, written every few seconds: when a panel stops without closing (a crash),
 * its next start finds the last record and says what it was doing then; a copy is kept in crashes/. */
const recordFile = () => { const d = path.join(configDir(), "panels"); fs.mkdirSync(d, { recursive: true }); return path.join(d, `${panelNo()}.json`); };
function panelRecord(data) {
  try { writeFileAtomic(recordFile(), JSON.stringify({ ...data, panel: panelNo(), at: Date.now() }), "utf8"); } catch { /* only a hint */ }
}
/** The last record of this panel (from before this start), or null. */
function lastRecord() {
  return readJson(recordFile(), null);
}
/** Keep a record of a panel that stopped without closing (the last five). Returns its file. */
function keepCrash(rec) {
  const d = path.join(configDir(), "crashes");
  fs.mkdirSync(d, { recursive: true });
  const file = path.join(d, `panel-${panelNo()}-${new Date(Number(rec.at) || Date.now()).toISOString().replace(/[:.]/g, "-")}.json`);
  try { writeFileAtomic(file, JSON.stringify(rec, null, 2), "utf8"); } catch { return ""; }
  try { const all = fs.readdirSync(d).filter((f) => f.startsWith(`panel-${panelNo()}-`)).sort(); for (const f of all.slice(0, Math.max(0, all.length - 5))) fs.unlinkSync(path.join(d, f)); } catch { /* old ones stay */ }
  return file;
}

/** The stories this computer has had (recent ones, the ones paired with Premiere projects, the panels' own) that are still there: [{ folder, title }]. */
let knownCache = { at: 0, list: [] };
function knownStories() {
  // Asked by the phone every two seconds: each story's file is read again at most every half minute.
  if (Date.now() - knownCache.at < 30000) return knownCache.list;
  const state = readJson(stateFile(), {});
  const all = [...(state.recent || []), state.folder, ...Object.values(state.panels || {}), ...Object.values(state.projects || {})].filter(Boolean);
  const seen = new Set(), out = [];
  for (const f of all) {
    const abs = path.resolve(String(f)), key = projectKey(abs);
    if (seen.has(key)) continue;
    seen.add(key);
    const story = readJson(path.join(abs, "storyboard.json"), null);
    if (!story) continue; // a folder that never had a story (or is gone)
    out.push({ folder: abs, title: String(story.title || path.basename(abs)) });
  }
  knownCache = { at: Date.now(), list: out };
  return out;
}

/**
 * A new story's folder, beside the folder `near` (or in Documents/AI Storyboard): storyboard.json written,
 * `copy` ({ from: absolute file, rel }) put in. rename: another folder ("Name 2") when one of that name has a
 * story already; else that is an error. Returns { folder } or { error }.
 */
function makeStory({ near = "", name, story, copy = null, rename = false }) {
  const parent = near ? path.dirname(path.resolve(near)) : path.join(os.homedir(), "Documents", "AI Storyboard");
  let folder = path.join(parent, name);
  if (fs.existsSync(path.join(folder, "storyboard.json"))) {
    if (!rename) return { error: `There is a story called “${name}” there already: open it from the list instead` };
    let k = 2;
    while (fs.existsSync(path.join(`${path.join(parent, name)} ${k}`, "storyboard.json"))) k++;
    folder = `${path.join(parent, name)} ${k}`;
  }
  if (copy && !fs.existsSync(copy.from)) return { error: "The song is not there any more: send it again" };
  fs.mkdirSync(folder, { recursive: true });
  if (copy) {
    const to = path.join(folder, ...String(copy.rel).split("/"));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(copy.from, to);
  }
  writeFileAtomic(path.join(folder, "storyboard.json"), JSON.stringify(story, null, 2), "utf8");
  return { folder };
}

/** Tell story panel n which story to open when it starts (from the phone, or another panel). */
function requestStory(n, folder) {
  writeFileAtomic(path.join(openDir(), `request-${n}.json`), JSON.stringify({ folder: path.resolve(folder), at: Date.now() }), "utf8");
}
/** The story this panel was asked to open as it starts (asked in the last two minutes), taken once; else "". */
function takeRequest() {
  const f = path.join(openDir(), `request-${panelNo()}.json`);
  const r = readJson(f, null);
  try { fs.unlinkSync(f); } catch { /* none */ }
  return r && r.folder && Date.now() - (Number(r.at) || 0) < 120000 ? String(r.folder) : "";
}

/** When the config was last written (by any panel), in ms. */
function configStamp() {
  try { return fs.statSync(path.join(configDir(), "config.json")).mtimeMs; } catch { return 0; }
}

/* A story folder for each Premiere project file. state.json keeps the pairs under "projects"
 * (project file → story folder); the panel opens the story of the project that is open. */
const projectKey = (projectPath) => String(projectPath || "").replace(/\\/g, "/").toLowerCase();

/** Has a story ever been paired with a project file here? (False right after an update from a version without pairs.) */
function knowsProjects() {
  return !!readJson(stateFile(), {}).projects;
}

/** The story folder paired with this project file, if it is still there. */
async function folderForProject(projectPath) {
  const dir = (readJson(stateFile(), {}).projects || {})[projectKey(projectPath)];
  try {
    return dir && fs.statSync(dir).isDirectory() ? folderIO(dir) : null;
  } catch {
    return null;
  }
}

/** Pair a story folder with a project file (and remember it as the last one used). */
function linkProject(projectPath, folder) {
  const state = readJson(stateFile(), {});
  const projects = { ...(state.projects || {}) };
  if (projectPath) projects[projectKey(projectPath)] = folder.rootPath;
  writeFileAtomic(stateFile(), JSON.stringify({ ...state, ...(panelNo() > 1 ? { panels: { ...(state.panels || {}), [panelNo()]: folder.rootPath } } : { folder: folder.rootPath }), projects }, null, 2), "utf8");
}

/**
 * Where the story of a project file goes when none was chosen: a folder beside the project file,
 * named after it ("Film.prproj" → "Film Storyboard"). The folder is only made when something is saved.
 */
async function defaultFolderFor(projectPath) {
  const file = String(projectPath || "");
  if (!file || !path.isAbsolute(file)) return null;
  const name = path.basename(file).replace(/\.prproj$/i, "") || "Story";
  return folderIO(path.join(path.dirname(file), `${name} Storyboard`));
}

async function restoreProjectFolder() {
  const state = readJson(stateFile(), {});
  const folder = panelNo() > 1 ? (state.panels || {})[panelNo()] : state.folder;
  try {
    return folder && fs.statSync(folder).isDirectory() ? folderIO(folder) : null;
  } catch {
    return null;
  }
}

async function pickFileBytes(types) {
  const [file] = cep.showOpenDialog({ title: "Choose a file", types });
  if (!file) return null;
  const buf = await fs.promises.readFile(file);
  return { name: path.basename(file), bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
}

/** Choose a file and get its path (for files too large to read whole, like a video). */
async function pickFilePath(types, title) {
  const [file] = cep.showOpenDialog({ title: title || "Choose a file", types });
  return file ? path.resolve(file) : null;
}

/** The size of a file in bytes; 0 when it is not there. */
async function fileSize(absPath) {
  try { const s = await fs.promises.stat(absPath); return s.isFile() ? s.size : 0; } catch { return 0; }
}

/** A file as a source of bytes read piece by piece (an upload never holds the whole film): { name, path, size, read(start, length), close() }. */
async function fileSource(absPath) {
  const stat = await fs.promises.stat(absPath);
  if (!stat.isFile()) throw new Error(`${absPath} is not a file`);
  const handle = await fs.promises.open(absPath, "r");
  return {
    name: path.basename(absPath), path: absPath, size: stat.size,
    async read(start, length) {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, start);
      return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
    },
    async close() { try { await handle.close(); } catch { /* already closed */ } },
  };
}

async function pickFileText(types) {
  const [file] = cep.showOpenDialog({ title: "Choose a file", types });
  if (!file) return null;
  return { name: path.basename(file), text: await fs.promises.readFile(file, "utf8") };
}

async function loadConfigJson() {
  return readJson(path.join(configDir(), "config.json"), null);
}
async function saveConfigJson(config) {
  writeFileAtomic(path.join(configDir(), "config.json"), JSON.stringify(config, null, 2), "utf8");
}

/* API keys. CEP has no secure storage, so they live in a file only this user account can read,
 * separate from the config and from story folders. */
const secretsFile = () => path.join(configDir(), "secrets.json");

async function getSecret(name) {
  return name ? String(readJson(secretsFile(), {})[name] || "") : "";
}
async function setSecret(name, value) {
  const all = readJson(secretsFile(), {});
  if (value) all[name] = value; else delete all[name];
  writeFileAtomic(secretsFile(), JSON.stringify(all, null, 2), { encoding: "utf8", mode: 0o600 });
}

module.exports = {
  folderIO, configDir, pickProjectFolder, restoreProjectFolder, pickFileBytes, pickFileText, pickFilePath, fileSize, fileSource,
  knowsProjects, folderForProject, linkProject, defaultFolderFor, rememberFolder,
  panelNo, heartbeat, closing, openPanels, openElsewhere, configStamp, noteRecent, knownStories, requestStory, takeRequest, makeStory, panelRecord, lastRecord, keepCrash,
  loadConfigJson, saveConfigJson, getSecret, setSecret,
  secretNote: "Stored in a file in your user profile that only your account can read (this Premiere version has no encrypted storage for plugins). Never written to storyboard.json or the config.",
};
