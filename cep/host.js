/* CEP host integration: the panel menu, the toolbar panel link, file URLs, Node networking and
 * feature detection. Same interface as lib/host.js (the UXP version), plus:
 *   fetch(url, init)            network through Node
 *   publishStrip(html)          send the toolbar's HTML to the separate toolbar panel
 *   onRemoteAction(handler)     clicks coming back from the toolbar panel
 *   playAudio(path)             play a voice clip inside the panel
 */

const cep = require("./cep.js");
const { nodeFetch, downloadFile } = require("./net-node.js");

function info() {
  const env = cep.hostEnvironment();
  return { name: "Premiere Pro", version: env.appVersion || "?", runtime: "CEP extension" };
}

function features() {
  return {
    entrypoints: cep.available(),
    secureStorage: false,
    abortController: typeof AbortController !== "undefined",
    nativeMenu: false,
    video: false,
    audio: typeof Audio !== "undefined",
  };
}

let lastStrip = null;
let remoteHandler = null;

/** Register the panel menu and the link to the toolbar panel. commands: [{ id, label } | "-"] */
function setup({ commands, onCommand }) {
  if (!cep.available()) return false;
  try {
    cep.setFlyoutMenu(commands, onCommand);
    // The toolbar strip belongs to the first story panel: AI Storyboard 2 to 4 neither follow nor feed it.
    if (panelNumber() === 1) {
      cep.addEventListener(cep.EVENTS.toolbarAction, (d) => { if (remoteHandler && d && d.action) remoteHandler(d.action, d.data || {}); });
      cep.addEventListener(cep.EVENTS.toolbarHello, () => { if (lastStrip != null) cep.dispatchEvent(cep.EVENTS.toolbarState, { html: lastStrip }); });
    } else {
      // An update installed by the first panel: the others load themselves again too.
      cep.addEventListener(cep.EVENTS.panelsReload, () => { if (typeof window !== "undefined" && window.location) setTimeout(() => window.location.reload(), 600); });
    }
    // The panel draws its own right-click menus; keep Chromium's default one away.
    if (typeof document !== "undefined") document.addEventListener("contextmenu", (ev) => ev.preventDefault());
    return true;
  } catch {
    return false;
  }
}

/** Which story panel this is (1, or 2 to 4). */
function panelNumber() {
  return Number(process.env.AISB_PANEL) || cep.panelNumber();
}

/** Open story panel n (2 to 4). */
function openPanel(n) {
  const id = cep.PANELS[n - 1];
  if (!id || n < 2) return false;
  cep.openExtension(id);
  return true;
}

/** Open the next story panel that is not open yet (AI Storyboard 2 to 4). Returns its number, or 0 when all are. */
function openStoryPanel(openNow) {
  const busy = new Set((openNow || []).map((p) => p.panel));
  busy.add(panelNumber());
  for (let n = 2; n <= cep.PANELS.length; n++) {
    if (busy.has(n)) continue;
    cep.openExtension(cep.PANELS[n - 1]);
    return n;
  }
  return 0;
}

function publishStrip(html) {
  if (panelNumber() !== 1) return; // the strip mirrors the first panel only
  if (html === lastStrip) return;
  lastStrip = html;
  cep.dispatchEvent(cep.EVENTS.toolbarState, { html });
}

function onRemoteAction(handler) {
  remoteHandler = handler;
}

/** The panel is a real browser page, so it draws its own menus (HTML can overlay anything here). */
function popupMenu() {
  return false;
}

/** file: URL for an OS path, percent-encoded for Chromium. */
function fileUrl(nativePath) {
  const parts = String(nativePath || "").replace(/\\/g, "/").split("/");
  const encoded = parts.map((seg, i) => (i === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg))).join("/");
  return "file://" + (encoded.startsWith("/") ? "" : "/") + encoded;
}

let playing = null;
/** Play (or, if it is already playing, stop) an audio file inside the panel. */
function playAudio(nativePath) {
  const url = fileUrl(nativePath);
  if (playing) {
    const same = playing.src === url || playing.dataset.path === nativePath;
    try { playing.pause(); } catch { /* ignore */ }
    playing = null;
    if (same) return Promise.resolve(false);
  }
  const audio = new Audio(url);
  audio.dataset.path = nativePath;
  playing = audio;
  audio.addEventListener("ended", () => { if (playing === audio) playing = null; });
  return Promise.resolve(audio.play()).then(() => true);
}

/* ---------------- the local voice server (Qwen3-TTS) ---------------- */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

/* ---------------- graphics cards ---------------- */

/** The NVIDIA graphics cards of this PC: [{ index, uuid, name, mb }] (nvidia-smi), [] where it cannot tell. */
function listGpus() {
  try {
    const r = spawnSync("nvidia-smi", ["--query-gpu=index,uuid,name,memory.total", "--format=csv,noheader,nounits"], { encoding: "utf8", windowsHide: true, timeout: 8000 });
    if (r.status !== 0 || !r.stdout) return [];
    return parseGpus(r.stdout);
  } catch {
    return [];
  }
}
function parseGpus(text) {
  return String(text || "").split(/\r?\n/).map((l) => l.split(",").map((x) => x.trim())).filter((f) => f.length >= 4 && /^GPU-/.test(f[1]))
    .map(([index, uuid, name, mb]) => ({ index: Number(index), uuid, name, mb: Number(mb) || 0 }));
}
/** A program's environment on one graphics card (by its UUID, so the order of the cards never matters). */
function onCard(gpu, env = process.env) {
  return gpu ? { ...env, CUDA_DEVICE_ORDER: "PCI_BUS_ID", CUDA_VISIBLE_DEVICES: String(gpu) } : { ...env };
}

/**
 * How to start a second ComfyUI like the first one (as its /system_stats says it was started), on another port
 * and graphics card, with folders of its own for what it writes (two ComfyUIs saving into one folder could
 * pick the same file names). root: the first one's ComfyUI folder when its main.py was given relative.
 * Returns { program, args, cwd, env } or { error }.
 */
function comfyCommand({ argv = [], embedded = false, root = "", port = 8189, gpu = "", dir, python = "" }) {
  const list = (Array.isArray(argv) ? argv : []).map(String);
  let main = list[0] || "";
  if (!/main\.py$/i.test(main)) return { error: "the first ComfyUI does not say how it was started" };
  if (!path.isAbsolute(main)) main = root ? path.join(root, path.basename(main)) : "";
  if (!main || !fs.existsSync(main)) return { error: "ComfyUI's folder is not known: set it under Settings, Graphics cards" };
  const comfyDir = path.dirname(main);
  const drop = new Set(["--port", "--listen", "--cuda-device", "--output-directory", "--temp-directory", "--input-directory", "--user-directory", "--auto-launch", "--disable-auto-launch"]);
  const takesValue = new Set(["--port", "--cuda-device", "--output-directory", "--temp-directory", "--input-directory", "--user-directory"]);
  const rest = [];
  let base = "";
  for (let i = 1; i < list.length; i++) {
    const a = list[i];
    if (a === "--base-directory") base = list[i + 1] || "";
    if (drop.has(a)) { if (takesValue.has(a) || (a === "--listen" && list[i + 1] && !list[i + 1].startsWith("--"))) i++; continue; }
    rest.push(a);
  }
  // Its Python: the one given, the portable build's, the desktop app's (in its base folder), a venv beside it, or python.
  const win = process.platform === "win32";
  const exe = (d) => path.join(d, win ? "Scripts" : "bin", win ? "python.exe" : "python");
  const candidates = [python, embedded ? path.join(path.dirname(comfyDir), "python_embeded", win ? "python.exe" : "python") : "",
    base ? exe(path.join(base, ".venv")) : "", exe(path.join(comfyDir, ".venv")), exe(path.join(comfyDir, "venv")), exe(path.join(path.dirname(comfyDir), ".venv"))].filter(Boolean);
  const program = candidates.find((c) => fs.existsSync(c)) || (win ? "python.exe" : "python3");
  const own = (n) => path.join(dir, n);
  for (const d of ["output", "temp", "input", "user"]) fs.mkdirSync(own(d), { recursive: true });
  const args = [main, ...rest, "--port", String(port), "--listen", "127.0.0.1", "--disable-auto-launch",
    "--output-directory", own("output"), "--temp-directory", own("temp"), "--input-directory", own("input"), "--user-directory", own("user")];
  return { program, args, cwd: comfyDir, env: onCard(gpu) };
}

/** Start a second ComfyUI (see comfyCommand), in the background, its output in comfyui.log. Returns { ok, log } or { ok: false, reason }. */
function startComfy(opts) {
  const dir = path.join(require("./io.js").configDir(), `comfyui-${opts.port || 8189}`);
  fs.mkdirSync(dir, { recursive: true });
  const cmd = comfyCommand({ ...opts, dir });
  if (cmd.error) return { ok: false, reason: cmd.error };
  const log = path.join(dir, "comfyui.log");
  try {
    const out = fs.openSync(log, "a");
    const child = spawn(cmd.program, cmd.args, { cwd: cmd.cwd, env: cmd.env, detached: true, stdio: ["ignore", out, out], windowsHide: true });
    child.on("error", () => {});
    child.unref();
    return { ok: true, log, command: [cmd.program, ...cmd.args].join(" ") };
  } catch (e) {
    return { ok: false, reason: e.message || String(e), log };
  }
}

/** Where the installer puts the voice server, and where its files ship inside the extension. */
function localServerPaths(name) {
  if (name !== "qwen") return null;
  const win = process.platform === "win32";
  const base = win ? process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local") : path.join(os.homedir(), ".local", "share");
  const dir = path.join(base, "AI Storyboard", "qwen-tts");
  const shipped = path.join(__dirname, "..", "qwen-tts");
  return {
    dir, shipped, win,
    python: path.join(dir, ".venv", win ? "Scripts" : "bin", win ? "python.exe" : "python"),
    script: path.join(dir, "server.py"),
    log: path.join(dir, "server.log"),
    installer: path.join(shipped, win ? "install.bat" : "install.sh"),
  };
}

function localServerInstalled(name) {
  const p = localServerPaths(name);
  return !!p && fs.existsSync(p.python) && fs.existsSync(p.script);
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Start the voice server in the background and wait until it answers.
 * Returns { ok: true } or { ok: false, reason, log }. reason "not-installed" = run the installer first.
 */
/** Find a program by name: the given folders first, then the PATH. Returns its full path or "". */
function findProgram(name, folders = []) {
  const win = process.platform === "win32";
  const file = win ? `${name}.exe` : name;
  const dirs = [...folders, ...String(process.env.PATH || "").split(path.delimiter)].filter(Boolean);
  for (const dir of dirs) {
    const full = path.join(dir, file);
    try { if (fs.statSync(full).isFile()) return full; } catch { /* not here */ }
  }
  return "";
}

function ollamaProgram() {
  const win = process.platform === "win32";
  return findProgram("ollama", win
    ? [path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Programs", "Ollama"), path.join(process.env.ProgramFiles || "C:\\Program Files", "Ollama")]
    : ["/usr/local/bin", "/opt/homebrew/bin", "/usr/bin"]);
}

/** Start Ollama's server in the background and wait until it answers. */
async function startOllama(cfg = {}) {
  let url;
  try { url = new URL(cfg.baseUrl || "http://localhost:11434"); } catch { url = new URL("http://localhost:11434"); }
  const port = url.port || "11434";
  const up = async () => { try { const r = await nodeFetch(`http://127.0.0.1:${port}/api/version`, { method: "GET" }); return r.ok; } catch { return false; } };
  if (await up()) return { ok: true, already: true };
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return { ok: false, reason: `it is set to another computer (${url.hostname}); start it there` };
  const program = ollamaProgram();
  if (!program) return { ok: false, reason: "not-installed" };
  let exited = null;
  try {
    const env = onCard(cfg.gpu); // the graphics card it was given (Settings, Graphics cards)
    if (port !== "11434") env.OLLAMA_HOST = `127.0.0.1:${port}`;
    const child = spawn(program, ["serve"], { detached: true, stdio: "ignore", windowsHide: true, env });
    child.on("error", (e) => { exited = e.message; });
    child.on("exit", (code) => { exited = `exit code ${code}`; });
    child.unref();
  } catch (e) {
    return { ok: false, reason: e.message || String(e) };
  }
  for (let i = 0; i < 60; i++) {
    if (await up()) return { ok: true };
    if (exited !== null) return { ok: false, reason: `it stopped right away (${exited})` };
    await sleepMs(500);
  }
  return { ok: false, reason: "it did not answer within half a minute" };
}

/** Run a command in its own console window that stays open, so its progress can be read (Windows). */
function runInConsole(title, program, args = []) {
  if (process.platform !== "win32") return { ok: false, reason: `run this in a terminal:  ${[program, ...args].join(" ")}` };
  try {
    const child = spawn("cmd.exe", ["/c", "start", title, "cmd.exe", "/k", program, ...args], { detached: true, stdio: "ignore", windowsHide: false });
    child.on("error", () => {});
    child.unref();
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e.message || String(e) };
  }
}

/** Download an Ollama model in a console window, where the progress bar shows. */
function pullOllamaModel(model) {
  const program = ollamaProgram();
  if (!program) return { ok: false, reason: "not-installed" };
  if (!/^[\w.:\/-]+$/.test(String(model || ""))) return { ok: false, reason: `“${model}” is not a model name` };
  return runInConsole("Download Ollama model", program, ["pull", model]);
}

async function startLocalServer(name, cfg = {}) {
  if (name === "ollama") return startOllama(cfg);
  const p = localServerPaths(name);
  if (!p) return { ok: false, reason: `unknown server "${name}"` };
  if (!localServerInstalled(name)) return { ok: false, reason: "not-installed" };
  const url = (() => { try { return new URL(cfg.baseUrl || "http://127.0.0.1:8017/v1"); } catch { return new URL("http://127.0.0.1:8017/v1"); } })();
  const port = url.port || "8017";
  const health = `http://127.0.0.1:${port}/health`;
  const up = async () => { try { const r = await nodeFetch(health, { method: "GET" }); return r.ok; } catch { return false; } };
  if (await up()) {
    // Running on another graphics card than Settings now give it: stop it, and start it again below.
    let card = null;
    try { card = (await (await nodeFetch(health, { method: "GET" })).json()).card; } catch { card = null; }
    if (card == null || String(card) === String(cfg.gpu || "")) return { ok: true, already: true };
    try { await nodeFetch(`http://127.0.0.1:${port}/v1/exit`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }); } catch { /* it went */ }
    for (let i = 0; i < 20 && (await up()); i++) await new Promise((r) => setTimeout(r, 500));
  }
  let child;
  try {
    // A newer server.py shipped with this version of the plugin replaces the installed copy.
    const mine = path.join(p.shipped, "server.py");
    if (fs.existsSync(mine) && fs.readFileSync(mine, "utf8") !== fs.readFileSync(p.script, "utf8")) fs.copyFileSync(mine, p.script);
    const out = fs.openSync(p.log, "a");
    // It stops by itself after half an hour without work; the next line starts it again.
    child = spawn(p.python, [p.script, "--port", port, "--exit-after-idle", "30"], { cwd: p.dir, detached: true, stdio: ["ignore", out, out], windowsHide: true, env: onCard(cfg.gpu) });
    child.on("error", () => {});
    child.unref();
  } catch (e) {
    return { ok: false, reason: e.message || String(e), log: p.log };
  }
  let exited = null;
  child.on("exit", (code) => { exited = code; });
  for (let i = 0; i < 120; i++) { // up to a minute: Python and PyTorch take a while to import
    if (await up()) return { ok: true };
    if (exited !== null) return { ok: false, reason: `it stopped right away (exit code ${exited})`, log: p.log };
    await sleepMs(500);
  }
  return { ok: false, reason: "it did not answer within a minute", log: p.log };
}

/* ---------------- vocal separation: UVR's models through audio-separator, in a Python of its own ---------------- */

// audioread: librosa reads sound files through it, and newer librosa no longer installs it by itself.
const STEMS_PACKAGES = () => [process.platform === "darwin" ? "audio-separator[cpu]" : "audio-separator[gpu]", "static-ffmpeg", "audioread", "soundfile"];
/** What a set-up separator was installed with: a set-up made with fewer packages is topped up. */
const STEMS_RECIPE = () => `packages: ${STEMS_PACKAGES().join(" ")}`;
/** The package that brings a Python module the separator missed ("No module named 'x'"). */
const MODULE_PACKAGES = { sklearn: "scikit-learn", yaml: "pyyaml", cv2: "opencv-python-headless", PIL: "pillow", onnxruntime: process.platform === "darwin" ? "onnxruntime" : "onnxruntime-gpu" };

/** Where the separator lives: its own Python (never the voice server's, so neither can break the other). AISB_STEMS_DIR stands in for it in tests. */
function stemsPaths() {
  const win = process.platform === "win32";
  const base = win ? process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local") : path.join(os.homedir(), ".local", "share");
  const dir = process.env.AISB_STEMS_DIR || path.join(base, "AI Storyboard", "stems");
  return {
    dir, win,
    python: path.join(dir, ".venv", win ? "Scripts" : "bin", win ? "python.exe" : "python"),
    script: path.join(dir, "separate.py"),
    shipped: path.join(__dirname, "..", "stems", "separate.py"),
    models: path.join(dir, "models"),
    log: path.join(dir, "stems.log"),
    ready: path.join(dir, ".ready"),
  };
}

function stemsInstalled() {
  const p = stemsPaths();
  if (!fs.existsSync(p.python) || !fs.existsSync(p.ready)) return false;
  try { return fs.readFileSync(p.ready, "utf8").includes(STEMS_RECIPE()); } catch { return false; }
}

/** Run a program, its output appended to `log`; `onLine` gets each line it prints. Resolves to { code, out } (out: what it printed on stdout). */
function runLogged(program, args, { cwd, log, onLine = () => {}, cancel = null, env = null } = {}) {
  return new Promise((resolve) => {
    let out = "", child;
    const logFd = log ? (() => { try { return fs.openSync(log, "a"); } catch { return null; } })() : null;
    const write = (t) => { if (logFd != null) { try { fs.writeSync(logFd, t); } catch { /* the log is only for reading */ } } };
    const lines = (t) => { for (const l of String(t).split(/[\r\n]+/)) if (l.trim()) onLine(l.trim()); };
    const done = (code) => { if (logFd != null) { try { fs.closeSync(logFd); } catch { /* closed */ } } resolve({ code, out }); };
    write(`\n$ ${[program, ...args].join(" ")}\n`);
    try {
      child = spawn(program, args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], ...(env ? { env } : {}) });
    } catch (e) { write(`${e.message}\n`); return done(-1); }
    child.stdout.on("data", (d) => { const t = d.toString("utf8"); out += t; write(t); lines(t); });
    child.stderr.on("data", (d) => { const t = d.toString("utf8"); write(t); lines(t); });
    child.on("error", (e) => { write(`${e.message}\n`); done(-1); });
    child.on("close", (code) => done(code == null ? -1 : code));
    if (cancel && cancel.onCancel) cancel.onCancel(() => { try { child.kill(); } catch { /* gone */ } });
  });
}

/** Set the separator up once: uv (if missing), a Python 3.12 of its own, audio-separator with the PyTorch build for this graphics card. */
async function installStems({ onLine = () => {}, cancel = null } = {}) {
  const p = stemsPaths();
  fs.mkdirSync(p.dir, { recursive: true });
  const home = os.homedir();
  const uvDirs = [path.join(home, ".local", "bin"), path.join(home, ".cargo", "bin")];
  let uv = findProgram("uv", uvDirs);
  if (!uv) {
    onLine("installing uv, which sets up Python…");
    const r = p.win
      ? await runLogged("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://astral.sh/uv/install.ps1 | iex"], { cwd: p.dir, log: p.log, onLine, cancel })
      : await runLogged("/bin/sh", ["-c", "curl -LsSf https://astral.sh/uv/install.sh | sh"], { cwd: p.dir, log: p.log, onLine, cancel });
    uv = findProgram("uv", uvDirs);
    if (!uv) return { ok: false, reason: `uv could not be installed (exit code ${r.code})`, log: p.log };
  }
  if (!fs.existsSync(p.python)) {
    onLine("making a Python of its own…");
    const r = await runLogged(uv, ["venv", "--python", "3.12", ".venv"], { cwd: p.dir, log: p.log, onLine, cancel });
    if (r.code !== 0) return { ok: false, reason: `its Python could not be made (exit code ${r.code})`, log: p.log };
  }
  onLine("installing the vocal separator and PyTorch (once; a few GB)…");
  const r = await runLogged(uv, ["pip", "install", "--python", p.python, "--torch-backend=auto", ...STEMS_PACKAGES()], { cwd: p.dir, log: p.log, onLine, cancel });
  if (r.code !== 0) return { ok: false, reason: `the separator could not be installed (exit code ${r.code})`, log: p.log };
  fs.writeFileSync(p.ready, `${new Date().toISOString()}\n${STEMS_RECIPE()}\n`);
  return { ok: true };
}

/** Put one more package into the separator's Python (one it turned out to need). */
async function addStemsPackage(pkg, { onLine = () => {}, cancel = null } = {}) {
  const p = stemsPaths();
  const uv = process.env.AISB_UV || findProgram("uv", [path.join(os.homedir(), ".local", "bin"), path.join(os.homedir(), ".cargo", "bin")]);
  if (!uv) return false;
  onLine(`installing ${pkg}, which the separator needs…`);
  const r = await runLogged(uv, ["pip", "install", "--python", p.python, pkg], { cwd: p.dir, log: p.log, onLine, cancel });
  return r.code === 0;
}

/**
 * Split a song into vocals and instrumental: { input (a sound file), outDir, model }.
 * Sets the separator up first when it is not there. Resolves to { ok: true, vocals, instrumental, peak, model } or { ok: false, reason, log }.
 */
async function separateStems({ input, outDir, model = "", onLine = () => {}, cancel = null, gpu = "" } = {}) {
  const p = stemsPaths();
  if (!stemsInstalled()) {
    const r = await installStems({ onLine, cancel });
    if (!r.ok) return r;
  }
  try {
    // The script shipped with this version of the plugin replaces the copy beside the separator.
    if (!fs.existsSync(p.script) || fs.readFileSync(p.shipped, "utf8") !== fs.readFileSync(p.script, "utf8")) fs.copyFileSync(p.shipped, p.script);
  } catch (e) { return { ok: false, reason: `the separation script could not be copied: ${e.message}`, log: p.log }; }
  fs.mkdirSync(p.models, { recursive: true });
  const args = [p.script, "--input", input, "--out", outDir, "--models", p.models, ...(model ? ["--model", model] : [])];
  const tried = new Set();
  for (;;) {
    const r = await runLogged(p.python, args, { cwd: p.dir, log: p.log, onLine, cancel, env: onCard(gpu) });
    const last = r.out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith("{")).pop();
    let res = null;
    try { res = last ? JSON.parse(last) : null; } catch { res = null; }
    if (res && res.vocals && res.instrumental && r.code === 0) return { ok: true, vocals: res.vocals, instrumental: res.instrumental, peak: Number(res.peak) || 0, model: res.model || model };
    const reason = (res && res.error) || `the separator stopped (exit code ${r.code})`;
    // A Python package the separator needs and does not have: installed, and the song separated again (once for each).
    const missing = /No module named '([\w.]+)'/.exec(reason);
    const pkg = missing ? MODULE_PACKAGES[missing[1].split(".")[0]] || missing[1].split(".")[0] : "";
    if (pkg && !tried.has(pkg) && tried.size < 4 && !(cancel && cancel.aborted)) {
      tried.add(pkg);
      if (await addStemsPackage(pkg, { onLine, cancel })) continue;
    }
    return { ok: false, reason, log: p.log };
  }
}

/** Open the installer in its own console window, where its progress can be read. */
function openLocalServerInstaller(name) {
  const p = localServerPaths(name);
  if (!p) return { ok: false, reason: `unknown server "${name}"` };
  if (!p.win) return { ok: false, reason: `on this system, run the commands in ${path.join(p.shipped, "READ ME.txt")} in a terminal` };
  if (!fs.existsSync(p.installer)) return { ok: false, reason: `the installer is missing from the plugin (${p.installer})` };
  try {
    const child = spawn("cmd.exe", ["/c", "start", "Install Qwen3-TTS", p.installer], { detached: true, stdio: "ignore", windowsHide: false });
    child.on("error", () => {});
    child.unref();
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e.message || String(e) };
  }
}

/* ---------------- updates: the extension replaces its own files, then loads itself again ---------------- */

/** What lib/update.js needs to write a release over this extension. AISB_EXTENSION_ROOT stands in for the folder in tests. */
function updater() {
  const root = process.env.AISB_EXTENSION_ROOT || path.join(__dirname, "..");
  // The copy of the version that was there lives with the plugin's settings, not among Adobe's extensions (it would load as a second one).
  const backup = path.join(require("./io.js").configDir(), "previous-version");
  return { fs, path, root, backup, inflateRaw: (b) => require("zlib").inflateRawSync(Buffer.from(b.buffer, b.byteOffset, b.byteLength)) };
}

/**
 * Load the plugin again after its files changed: the ExtendScript side from its new file, the toolbar
 * panel, and this panel (with Node's memory of the old modules cleared first).
 */
async function reloadPanels(root) {
  const jsx = path.join(root, "cep", "host.jsx").replace(/\\/g, "/");
  try { await cep.evalScript(`$.evalFile(new File(${JSON.stringify(jsx)}))`); } catch { /* the panel's own reload still happens */ }
  try { cep.dispatchEvent(cep.EVENTS.toolbarReload, {}); } catch { /* no toolbar open */ }
  try { cep.dispatchEvent(cep.EVENTS.panelsReload, {}); } catch { /* no other story panel open */ }
  const req = (typeof window !== "undefined" && window.cep_node && window.cep_node.require) || require;
  const here = path.resolve(root).toLowerCase();
  for (const k of Object.keys(req.cache || {})) if (path.resolve(k).toLowerCase().startsWith(here)) delete req.cache[k];
  if (typeof window !== "undefined" && window.location && typeof window.location.reload === "function") setTimeout(() => window.location.reload(), 300);
  return true;
}

/**
 * The command that starts Premiere again once it has closed: [program, args, options]. It waits until no
 * Premiere is running any more (up to five minutes) and then starts it with the project. A Premiere that
 * does not close (the quit was cancelled) is not started a second time.
 */
function relaunchCommand(platform, exe, projectFile) {
  if (platform === "win32") {
    const q = (v) => `'${String(v).replace(/'/g, "''")}'`;
    const script = [
      `$exe = ${q(exe)}; $proj = ${q(projectFile || "")}`,
      "$running = { @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }).Count -gt 0 }",
      "$t = 0; while ((& $running) -and $t -lt 300) { Start-Sleep -Seconds 1; $t++ }",
      "if (& $running) { exit 1 }",
      "Start-Sleep -Seconds 2",
      "if ($proj) { Start-Process -FilePath $exe -ArgumentList ('\"' + $proj + '\"') } else { Start-Process -FilePath $exe }",
    ].join("\n");
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    return ["powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], { detached: true, stdio: "ignore", windowsHide: true }];
  }
  const app = exe.replace(/\/Contents\/MacOS\/.*$/, "");
  const sq = (v) => `'${String(v).replace(/'/g, "'\\''")}'`;
  const sh = `t=0; while pgrep -f ${sq(exe)} >/dev/null && [ $t -lt 300 ]; do sleep 1; t=$((t+1)); done; pgrep -f ${sq(exe)} >/dev/null && exit 1; sleep 2; open -a ${sq(app)}${projectFile ? ` ${sq(projectFile)}` : ""}`;
  return ["/bin/sh", ["-c", sh], { detached: true, stdio: "ignore" }];
}

/**
 * Start Premiere again once it has closed, opening `projectFile` (it must be saved first). Premiere's
 * program is the one this panel runs in. Returns false where that cannot be found. Asked twice (two
 * presses, the panel and the phone), it starts Premiere once.
 */
function relaunchPremiere(projectFile) {
  if (process.__aisbRelaunching) return true;
  const exe = cep.systemPath("hostApplication");
  if (!exe) return false;
  try {
    const [cmd, args, opts] = relaunchCommand(process.platform, exe, projectFile);
    const child = spawn(cmd, args, opts);
    child.on("error", () => {});
    child.unref();
    process.__aisbRelaunching = true;
    // A Premiere that did not close: the waiting gives up after five minutes, and a restart can be asked again.
    const t = setTimeout(() => { delete process.__aisbRelaunching; }, 330000);
    if (t && t.unref) t.unref();
    return true;
  } catch {
    return false;
  }
}

/** The phone remote (cep/remote.js): a web server in the panel that a phone pairs with. */
function createPhoneRemote(opts) {
  const { createRemote } = require("./remote.js");
  const { PAGE } = require("./remote-page.js");
  const { PANEL } = require("./remote-panel.js");
  // One for each story panel: each has its own server, on its own port.
  const n = panelNumber();
  const controlFile = path.join(require("./io.js").configDir(), n > 1 ? `remote-control-${n}.json` : "remote-control.json");
  return createRemote({ page: () => PAGE, panelPage: () => PANEL, controlFile, ...opts });
}

module.exports = {
  listGpus, parseGpus, onCard, comfyCommand, startComfy,
  panelNumber, openStoryPanel, openPanel,
  updater, reloadPanels, relaunchPremiere, relaunchCommand, createPhoneRemote,
  info, features, setup, popupMenu, fileUrl, fetch: nodeFetch, publishStrip, onRemoteAction, playAudio,
  openUrl: (url) => cep.openUrl(url),
  startLocalServer, openLocalServerInstaller, localServerInstalled, localServerPaths, pullOllamaModel, findProgram,
  separateStems, installStems, stemsInstalled, stemsPaths,
  // Model files for ComfyUI are saved straight into its folder (lib/models.js).
  downloadFile, fileExists: (file) => { try { return require("fs").statSync(file).isFile(); } catch { return false; } },
};
