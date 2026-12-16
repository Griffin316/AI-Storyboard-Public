/* Updates: finding the newest release in the GitHub repository, reading its zip, writing it over the
 * extension with a backup to go back to, and the panel's Update / Go back / Restart Premiere. */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const zlib = require("node:zlib");
const Update = require("../lib/update.js");
const { zip } = require("../tools/package.js");
const { VERSION } = require("../lib/version.js");
const { response } = require("./helpers.js");
const { boot, JSDOM, sleep } = require("./panel-boot.js");

const SRC = { repo: "Griffin316/AI-Storyboard-Public", branch: "main", folder: "release" };
const inflateRaw = (b) => zlib.inflateRawSync(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
const manifest = (v, extra = "") => `<?xml version="1.0"?>\n<ExtensionManifest Version="7.0" ExtensionBundleId="com.wegenit.aistoryboard" ExtensionBundleVersion="${v}" ExtensionBundleName="AI Storyboard">\n  <ExtensionList>\n    <Extension Id="com.wegenit.aistoryboard.panel" Version="${v}" />\n  </ExtensionList>${extra}\n</ExtensionManifest>\n`;

/** A release zip as tools/package.js makes it: the extension under extension/, the installers beside it. */
function release(v, { files = {}, extra = "", id } = {}) {
  const all = { "CSXS/manifest.xml": manifest(v, extra).replace(id ? "com.wegenit.aistoryboard\"" : "\u0000", id ? `${id}"` : ""), "main.js": `// main ${v}\n`, "cep/index.html": "<html></html>", "cep/host.jsx": `// host ${v}`, "lib/new.js": "module.exports = 1;", ...files };
  return zip([
    ...Object.entries(all).filter(([, d]) => d != null).map(([name, data]) => ({ name: `extension/${name}`, data: Buffer.from(data) })),
    { name: "Install (Windows).bat", data: Buffer.from("@echo off") }, { name: "READ ME.txt", data: Buffer.from("read me ".repeat(200)) },
  ]);
}

/** GitHub's contents API for one folder, as far as the updater uses it. */
function fakeGitHub(files, { token = "github_pat_ok" } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, headers: init.headers || {} });
    if ((init.headers || {}).Authorization !== `Bearer ${token}`) return response({ message: "Bad credentials" }, { status: 401 });
    const u = new URL(url);
    const p = decodeURIComponent(u.pathname.replace("/repos/Griffin316/AI-Storyboard-Public/contents/", ""));
    if (u.searchParams.get("ref") !== SRC.branch || !u.pathname.startsWith("/repos/Griffin316/AI-Storyboard-Public/")) return response({ message: "Not Found" }, { status: 404 });
    if (p === SRC.folder) return response(Object.keys(files).map((name) => ({ type: "file", name, path: `${SRC.folder}/${name}`, size: files[name].length })));
    const name = p.slice(SRC.folder.length + 1);
    if (files[name] && init.headers.Accept === "application/vnd.github.raw") return response(new Uint8Array(files[name]));
    return response({ message: "Not Found" }, { status: 404 });
  };
  return { fetch, calls };
}

test("versions compare part by part", () => {
  assert.deepEqual([Update.compareVersions("0.27.0", "0.26.0"), Update.compareVersions("0.26.0", "0.26.0"), Update.compareVersions("0.9.0", "0.10.0"), Update.compareVersions("1.0", "0.99.9")], [1, 0, -1, 1]);
});

test("the newest release is found in the repository's release folder and downloaded with the key", async () => {
  const z = release("0.31.0");
  const g = fakeGitHub({
    "AI-Storyboard-0.30.2-Premiere-25.5-and-older.zip": release("0.30.2"), "AI-Storyboard-0.31.0-Premiere-25.5-and-older.zip": z,
    "AI-Storyboard-0.31.0-Premiere-25.6-and-newer.zip": Buffer.from("ccx"), "AI-Storyboard-0.9.0-Premiere-25.5-and-older.zip": Buffer.from("x"), "notes.txt": Buffer.from("x"),
  });
  const latest = await Update.latestRelease({ fetch: g.fetch, token: "github_pat_ok", ...SRC });
  assert.deepEqual(latest, { version: "0.31.0", name: "AI-Storyboard-0.31.0-Premiere-25.5-and-older.zip", path: "release/AI-Storyboard-0.31.0-Premiere-25.5-and-older.zip", size: z.length });
  assert.equal(g.calls[0].url, "https://api.github.com/repos/Griffin316/AI-Storyboard-Public/contents/release?ref=main");
  assert.deepEqual([g.calls[0].headers.Accept, g.calls[0].headers["User-Agent"]], ["application/vnd.github+json", "AI-Storyboard-plugin"]);
  const bytes = await Update.downloadRelease({ fetch: g.fetch, token: "github_pat_ok", release: latest, ...SRC });
  assert.deepEqual(Buffer.from(bytes), z);
  assert.equal(g.calls[1].url, "https://api.github.com/repos/Griffin316/AI-Storyboard-Public/contents/release/AI-Storyboard-0.31.0-Premiere-25.5-and-older.zip?ref=main");

  // Nothing there, no key, a key GitHub refuses, a repository it cannot see.
  assert.equal(await Update.latestRelease({ fetch: fakeGitHub({ "x.txt": Buffer.from("") }).fetch, token: "github_pat_ok", ...SRC }), null);
  await assert.rejects(() => Update.latestRelease({ fetch: g.fetch, token: "", ...SRC }), /No update key yet[^]*Settings, Updates/);
  await assert.rejects(() => Update.latestRelease({ fetch: g.fetch, token: "old", ...SRC }), /does not accept the update key/);
  await assert.rejects(() => Update.latestRelease({ fetch: g.fetch, token: "github_pat_ok", ...SRC, branch: "nope" }), /shows nothing at Griffin316\/AI-Storyboard-Public \(branch “nope”[^]*may read that repository's contents/);
});

test("a release zip: its extension is read and checked before anything is written", () => {
  const ext = Update.extensionFromZip(Update.readZip(release("0.31.0"), inflateRaw), { version: "0.31.0" });
  assert.equal(ext.version, "0.31.0");
  assert.deepEqual(ext.files.map((f) => f.path).sort(), ["CSXS/manifest.xml", "cep/host.jsx", "cep/index.html", "lib/new.js", "main.js"], "the installers beside it are not part of it");
  assert.equal(Buffer.from(ext.files.find((f) => f.path === "main.js").data).toString(), "// main 0.31.0\n", "deflated files are unpacked");
  // The real release of this version reads the same way.
  const real = path.join(__dirname, "..", "release", `AI-Storyboard-${VERSION}-Premiere-25.5-and-older.zip`);
  if (fs.existsSync(real)) assert.equal(Update.extensionFromZip(Update.readZip(fs.readFileSync(real), inflateRaw), { version: VERSION }).version, VERSION);

  assert.throws(() => Update.extensionFromZip(Update.readZip(release("0.31.0"), inflateRaw), { version: "0.32.0" }), /named 0\.32\.0 but holds 0\.31\.0/);
  assert.throws(() => Update.extensionFromZip(Update.readZip(release("0.31.0", { id: "com.someone.else" }), inflateRaw)), /not this plugin/);
  assert.throws(() => Update.extensionFromZip(Update.readZip(release("0.31.0", { files: { "main.js": null } }), inflateRaw)), /incomplete \(no main\.js\)/);
  assert.throws(() => Update.extensionFromZip(Update.readZip(zip([{ name: "x.txt", data: Buffer.from("x") }]), inflateRaw)), /holds no extension/);
  assert.throws(() => Update.readZip(Buffer.from("not a zip at all"), inflateRaw), /not a zip file/);
  const evil = Update.extensionFromZip(Update.readZip(release("0.31.0", { files: { "../../outside.js": "x" } }), inflateRaw));
  assert.ok(!evil.files.some((f) => f.path.includes("..")), "nothing is written outside the extension folder");

  // Only a change to how Premiere loads the extension needs Premiere to start again.
  assert.equal(Update.needsRestart(manifest("0.26.0"), manifest("0.31.0")), false);
  assert.equal(Update.needsRestart(manifest("0.26.0"), manifest("0.31.0", "\n  <DispatchInfoList/>")), true);
});

test("installing: written over the extension, the old version kept outside Adobe's folder; a failure puts it back; going back restores it", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-upd-"));
  const root = path.join(tmp, "extensions", "com.wegenit.aistoryboard"), backup = path.join(tmp, "config", "previous-version");
  const put = (rel, data) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };
  const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
  try {
    put("CSXS/manifest.xml", manifest("0.26.0")); put("main.js", "// main 0.26.0\n"); put("cep/index.html", "old"); put("cep/host.jsx", "// host 0.26.0");
    put("lib/gone.js", "old module"); put(".debug", "the user's own"); put("qwen-tts/server.py", "old server");
    const u = { fs, path, root, backup };
    const ext = Update.extensionFromZip(Update.readZip(release("0.31.0", { files: { "qwen-tts/server.py": "new server" } }), inflateRaw));
    const done = Update.installFiles({ ...u, files: ext.files });
    assert.deepEqual(done, { written: 6, removed: 1, from: "0.26.0" });
    assert.equal(read("main.js"), "// main 0.31.0\n");
    assert.equal(read("qwen-tts/server.py"), "new server");
    assert.equal(read("lib/new.js"), "module.exports = 1;");
    assert.ok(!fs.existsSync(path.join(root, "lib", "gone.js")), "a module the new version no longer has is removed");
    assert.equal(read(".debug"), "the user's own", "files that are not the plugin's are left alone");
    assert.ok(!fs.readdirSync(path.join(root, "lib")).some((n) => n.endsWith(".new")));
    assert.equal(Update.backupVersion(u), "0.26.0");
    assert.equal(fs.readFileSync(path.join(backup, "main.js"), "utf8"), "// main 0.26.0\n");

    // Going back.
    assert.equal(Update.restoreFiles(u), "0.26.0");
    assert.equal(read("main.js"), "// main 0.26.0\n");
    assert.ok(fs.existsSync(path.join(root, "lib", "gone.js")) && !fs.existsSync(path.join(root, "lib", "new.js")));
    assert.ok(!fs.existsSync(path.join(root, ".version")));

    // A write that fails half way: the version that was there is put back.
    fs.mkdirSync(path.join(root, "main.js.new"));
    assert.throws(() => Update.installFiles({ ...u, files: ext.files }), /could not be written[^]*version that was there is back in place/);
    assert.equal(read("main.js"), "// main 0.26.0\n");
    assert.equal(read("CSXS/manifest.xml"), manifest("0.26.0"));
    // An extension folder that is not there.
    assert.throws(() => Update.installFiles({ fs, path, root: path.join(tmp, "nowhere"), backup, files: ext.files }), /not where it should be/);
    assert.throws(() => Update.restoreFiles({ fs, path, root, backup: path.join(tmp, "none") }), /no earlier version/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test("in the panel: a newer version is announced, installed over the extension and loaded; going back; Premiere restarted with the project saved", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-updp-"));
  const story = path.join(tmp, "Wand");
  fs.mkdirSync(story);
  // The extension as installed, in a folder of its own.
  const ext = path.join(tmp, "extensions", "com.wegenit.aistoryboard");
  const put = (rel, data) => { const f = path.join(ext, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };
  put("CSXS/manifest.xml", manifest(VERSION)); put("main.js", `// main ${VERSION}`); put("cep/index.html", "old"); put("cep/host.jsx", "// old host");
  process.env.AISB_EXTENSION_ROOT = ext;
  fs.mkdirSync(path.join(tmp, "config"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "config", "secrets.json"), JSON.stringify({ GITHUB_UPDATE_TOKEN: "github_pat_ok" }));
  const [maj, min] = VERSION.split(".").map(Number);
  const next = `${maj}.${min + 1}.0`;
  const g = fakeGitHub({ [`AI-Storyboard-${VERSION}-Premiere-25.5-and-older.zip`]: release(VERSION), [`AI-Storyboard-${next}-Premiere-25.5-and-older.zip`]: release(next) });
  const b = await boot(tmp, story, { premiere: { projectPath: "C:\\Films\\Wand.prproj" } });
  const { S, doc, click, card } = b;
  b.host.fetch = g.fetch;
  const reloaded = [], relaunched = [];
  const realReload = b.host.reloadPanels;
  b.host.reloadPanels = async (root) => { reloaded.push(root); };
  b.host.relaunchPremiere = (file) => { relaunched.push(file); return true; };
  const logs = () => S.logs.map((l) => l.msg).join("\n");
  try {
    await click('[data-action="chooseFolder"]');
    await click('[data-tab="settings"]');
    let sec = card("Updates");
    assert.match(sec.textContent, new RegExp(`This is AI Storyboard ${VERSION.replace(/\./g, "\\.")}[^]*Griffin316/AI-Storyboard-Public[^]*GitHub key \\(saved\\)`));
    assert.equal(sec.querySelector(".steps"), null, "with a key saved the steps are not shown");
    assert.equal(doc.querySelector(".updatebar"), null);

    await click('[data-action="checkUpdate"]');
    await b.idle();
    assert.ok(/is available \(this is /.test(logs()), logs());
    const bar = doc.querySelector(".updatebar");
    assert.ok(bar, "the bar at the top says so");
    assert.match(bar.textContent, new RegExp(`AI Storyboard ${next.replace(/\./g, "\\.")} is available\\.`));
    assert.ok(S.config.update.lastCheck > 0);

    await click('.updatebar [data-action="installUpdate"]');
    assert.equal(S.errors.get("update"), undefined, logs());
    assert.equal(fs.readFileSync(path.join(ext, "main.js"), "utf8"), `// main ${next}\n`);
    assert.equal(fs.readFileSync(path.join(ext, "CSXS", "manifest.xml"), "utf8"), manifest(next));
    assert.deepEqual(reloaded, [ext], "the panel loads the new version");
    assert.ok(new RegExp(`AI Storyboard ${next.replace(/\./g, "\\.")} is installed \\(5 files\\)\\. The panel loads it now\\. ${VERSION.replace(/\./g, "\\.")} is kept`).test(logs()), logs());
    assert.equal(doc.querySelector(".updatebar"), null);
    const backup = path.join(tmp, "config", "previous-version");
    assert.equal(fs.readFileSync(path.join(backup, "main.js"), "utf8"), `// main ${VERSION}`);

    // Going back to the version that was there.
    await click('[data-tab="settings"]');
    const undo = card("Updates").querySelector('[data-action="undoUpdate"]');
    undo.click();
    await b.idle();
    assert.match(undo.textContent, /Go back to [\d.]+\? Click again/);
    await click('[data-action="undoUpdate"]');
    assert.equal(fs.readFileSync(path.join(ext, "main.js"), "utf8"), `// main ${VERSION}`);
    assert.equal(reloaded.length, 2);

    // Restart Premiere: the story and the project are saved, Premiere is told to quit, and to start again with the project.
    const restart = card("Updates").querySelector('[data-action="restartPremiere"]');
    restart.click();
    await b.idle();
    assert.match(restart.textContent, /Save the project and restart Premiere\? Click again/);
    assert.equal(b.premiere.state.quit, undefined);
    await click('[data-action="restartPremiere"]');
    assert.deepEqual(relaunched, ["C:\\Films\\Wand.prproj"]);
    assert.deepEqual(b.premiere.ops.filter((o) => o[0] === "saveProject" || o[0] === "quit"), [["saveProject", "C:\\Films\\Wand.prproj"], ["quit"]]);

    // The real reload: the ExtendScript side from its new file, and the toolbar told to load itself again.
    const evals = [];
    const real = b.win.__adobe_cep__.evalScript;
    b.win.__adobe_cep__.evalScript = (script, cb) => { evals.push(script); real(script, cb); };
    const heard = [];
    b.win.__adobe_cep__.dispatchEvent = (ev) => heard.push(ev.type);
    b.win.location.reload = () => {};
    await realReload(ext);
    assert.ok(evals.some((s) => s === `$.evalFile(new File(${JSON.stringify(path.join(ext, "cep", "host.jsx").replace(/\\/g, "/"))}))`), evals.join("\n"));
    assert.deepEqual(heard, ["com.wegenit.aistoryboard.toolbar.reload", "com.wegenit.aistoryboard.panels.reload"], "the toolbar and the other story panels load the new version too");
  } finally {
    b.close();
    delete process.env.AISB_EXTENSION_ROOT;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a project that was never saved is not closed; without a key the steps to make one are shown", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-updn-"));
  const story = path.join(tmp, "Wand");
  fs.mkdirSync(story);
  const b = await boot(tmp, story);
  const { S, click, card } = b;
  b.host.relaunchPremiere = () => { throw new Error("must not be called"); };
  try {
    await click('[data-action="chooseFolder"]');
    await click('[data-tab="settings"]');
    const sec = card("Updates");
    assert.match(sec.querySelector(".steps").textContent, /fine-grained key[^]*Only select repositories[^]*AI-Storyboard-Public[^]*Contents[^]*Read-only/);
    assert.equal(sec.querySelector('.steps [data-action="openLink"]').dataset.url, "https://github.com/settings/personal-access-tokens/new");
    await click('[data-action="checkUpdate"]');
    await sleep(50);
    assert.ok(S.logs.some((l) => /No update key yet/.test(l.msg)));
    await click('[data-action="restartPremiere"]');
    await click('[data-action="restartPremiere"]');
    assert.ok(S.logs.some((l) => /has never been saved/.test(l.msg)));
    assert.equal(b.premiere.state.quit, undefined);
  } finally {
    b.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("from the phone: check for an update, install it on the PC, restart Premiere", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-updr-"));
  const story = path.join(tmp, "Wand");
  fs.mkdirSync(story);
  const ext = path.join(tmp, "extensions", "com.wegenit.aistoryboard");
  const put = (rel, data) => { const f = path.join(ext, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };
  put("CSXS/manifest.xml", manifest(VERSION)); put("main.js", `// main ${VERSION}`); put("cep/index.html", "old"); put("cep/host.jsx", "// old host");
  process.env.AISB_EXTENSION_ROOT = ext;
  fs.mkdirSync(path.join(tmp, "config"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "config", "secrets.json"), JSON.stringify({ GITHUB_UPDATE_TOKEN: "github_pat_ok" }));
  const [maj, min] = VERSION.split(".").map(Number);
  const next = `${maj}.${min + 1}.0`;
  const g = fakeGitHub({ [`AI-Storyboard-${next}-Premiere-25.5-and-older.zip`]: release(next) });
  const b = await boot(tmp, story, { premiere: { projectPath: "C:\\Films\\Wand.prproj" }, config: {
    llm: { provider: "none" }, tts: { provider: "fake" }, image: { provider: "fake", staging: false }, video: { provider: "fake" }, score: { provider: "fake" }, premiere: { followProject: false },
    update: { autoCheck: false }, remote: { enabled: true, port: 0 },
  } });
  const { S } = b;
  b.host.fetch = g.fetch;
  const reloaded = [], relaunched = [];
  b.host.reloadPanels = async (root) => { reloaded.push(root); };
  b.host.relaunchPremiere = (file) => { relaunched.push(file); return true; };
  const call = async (p, { method = "GET", token = "", body } = {}) => {
    const r = await fetch(`http://127.0.0.1:${S.remote.port}${p}`, { method, headers: { "Content-Type": "application/json", ...(token ? { "X-Remote-Token": token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return r.json();
  };
  try {
    await b.click('[data-action="chooseFolder"]');
    await b.until(() => S.remote.server, "the remote starts");
    const token = (await call("/api/pair", { method: "POST", body: { code: S.remote.server.code().value } })).token;
    const act = (name) => call("/api/action", { method: "POST", token, body: { name } });
    let st = await call("/api/state", { token });
    assert.deepEqual([st.update.version, st.update.newer, st.update.canInstall, st.update.canRestart], [VERSION, false, true, true]);
    assert.match((await act("installUpdate")).message, /There is no newer version: check for updates first/);

    await act("checkUpdate");
    await b.until(() => !S.update.checking && S.update.latest, "the check is done");
    st = await call("/api/state", { token });
    assert.deepEqual([st.update.latest, st.update.newer], [next, true]);
    assert.match(st.update.status, /is available/);

    assert.match((await act("installUpdate")).message, new RegExp(`Installing ${next.replace(/\./g, "\\.")}\\. The panel on the PC reloads`));
    await b.until(() => !S.jobs.has("update"), "the install is done");
    assert.equal(S.errors.get("update"), undefined);
    assert.equal(fs.readFileSync(path.join(ext, "main.js"), "utf8"), `// main ${next}\n`);
    assert.deepEqual(reloaded, [ext], "the panel loads the new version");
    assert.equal(S.remote.server, null, "its phone server was closed before the reload");
    // The reloaded panel starts it again (here: as Settings does), and the phone is still paired.
    await b.click('[data-tab="settings"]');
    const portBox = b.doc.querySelector('[data-bind="cfg.remote.port"]');
    portBox.value = "0"; portBox.dispatchEvent(new b.win.Event("change", { bubbles: true }));
    await b.until(() => S.remote.server, "the remote is back");
    st = await call("/api/state", { token });
    assert.deepEqual([st.update.installed, st.update.newer], [next, false]);

    assert.match((await act("restartPremiere")).message, /Premiere saves the project and starts again/);
    await b.until(() => relaunched.length, "Premiere is restarted");
    assert.deepEqual(relaunched, ["C:\\Films\\Wand.prproj"]);
    // A second press (the phone and the panel, or twice): one Premiere.
    assert.match((await act("restartPremiere")).message, /Premiere is already restarting/);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(relaunched.length, 1);
  } finally {
    if (S.remote.server) await S.remote.server.stop();
    b.close();
    delete process.env.AISB_EXTENSION_ROOT;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("restarting Premiere: the new one starts only once the old one has closed, and not at all if it stays open", () => {
  const { relaunchCommand } = require("../cep/host.js");
  const exe = "C:\\Program Files\\Adobe\\Adobe Premiere Pro 2025\\Adobe Premiere Pro.exe";
  const [cmd, args, opts] = relaunchCommand("win32", exe, "C:\\Films\\Milo's Alley.prproj");
  assert.equal(cmd, "powershell.exe");
  assert.deepEqual(args.slice(0, 7), ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-EncodedCommand"]);
  assert.equal(opts.detached, true);
  const script = Buffer.from(args[7], "base64").toString("utf16le");
  assert.match(script, /\$exe = 'C:\\Program Files\\Adobe\\Adobe Premiere Pro 2025\\Adobe Premiere Pro\.exe'; \$proj = 'C:\\Films\\Milo''s Alley\.prproj'/, "quotes in a path are doubled");
  assert.match(script, /while \(\(& \$running\) -and \$t -lt 300\) \{ Start-Sleep -Seconds 1; \$t\+\+ \}\nif \(& \$running\) \{ exit 1 \}\nStart-Sleep -Seconds 2\nif \(\$proj\) \{ Start-Process -FilePath \$exe -ArgumentList/);
  assert.ok(script.indexOf("Start-Process") > script.indexOf("exit 1"), "started only after it has closed");
  const [sh, shArgs] = relaunchCommand("darwin", "/Applications/Adobe Premiere Pro 2025/Adobe Premiere Pro 2025.app/Contents/MacOS/Adobe Premiere Pro 2025", "/Users/g/Alley.prproj");
  assert.equal(sh, "/bin/sh");
  assert.match(shArgs[1], /^t=0; while pgrep -f '[^']+' >\/dev\/null && \[ \$t -lt 300 \]; do sleep 1; t=\$\(\(t\+1\)\); done; pgrep -f '[^']+' >\/dev\/null && exit 1; sleep 2; open -a '\/Applications\/Adobe Premiere Pro 2025\/Adobe Premiere Pro 2025\.app' '\/Users\/g\/Alley\.prproj'$/);
});
