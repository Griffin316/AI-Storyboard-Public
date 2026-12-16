/* Updates: the plugin replaces itself with a newer release, without an installer.
 *
 * Where releases come from: the release folder of the plugin's GitHub repository (settings
 * update.repo / branch / folder), read through GitHub's API with a read-only key of the user's own,
 * so a private repository works too. The newest "AI-Storyboard-<version>-Premiere-25.5-and-older.zip"
 * there is the release.
 *
 * Installing (the CEP extension, Premiere 25.5 and older): the zip's "extension/" folder is checked
 * (it must be this extension, and the version it says), the extension folder as it is now is copied
 * to a backup outside Adobe's extensions folder (where a second copy would load as a second
 * extension), and the new files are written over the old ones. A failure on the way puts the
 * backup back. The panel then reloads itself; only a change to the extension's manifest needs
 * Premiere to start again.
 *
 * The UXP plugin (Premiere 25.6 and newer) is installed by Creative Cloud from a .ccx file and
 * cannot replace itself: there the check only says that there is a newer version. */

const BUNDLE_ID = "com.wegenit.aistoryboard";
const RELEASE = /^AI-Storyboard-(\d+)\.(\d+)\.(\d+)-Premiere-25\.5-and-older\.zip$/;

/** -1, 0 or 1, comparing "0.26.0" and "0.27.1" part by part. */
function compareVersions(a, b) {
  const pa = String(a || "0").split(".").map((x) => Number(x) || 0), pb = String(b || "0").split(".").map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

const enc = (p) => String(p).split("/").map(encodeURIComponent).join("/");
const api = (repo, path, branch) => `https://api.github.com/repos/${enc(repo)}/contents/${enc(path)}?ref=${encodeURIComponent(branch)}`;

function headers(token, accept) {
  return { Authorization: `Bearer ${token}`, Accept: accept, "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "AI-Storyboard-plugin" };
}

/** An error from GitHub, in words that say what to do. */
async function githubError(res, s) {
  let text = "";
  try { text = (JSON.parse(await res.text()) || {}).message || ""; } catch { /* no body */ }
  if (res.status === 401) return new Error("GitHub does not accept the update key (it may have expired). Make a new one and save it under Settings, Updates.");
  if (res.status === 403 && /rate limit/i.test(text)) return new Error("GitHub asks to wait a while before the next check (its hourly limit). Try again later.");
  if (res.status === 403 || res.status === 404) return new Error(`GitHub shows nothing at ${s.repo} (branch “${s.branch}”, folder “${s.folder}”). Check those under Settings, Updates, and that the key may read that repository's contents.`);
  return new Error(`GitHub answered HTTP ${res.status}${text ? `: ${text}` : ""}.`);
}

/**
 * The newest release in the release folder: { version, name, path, size }, or null when there is none.
 * s = { repo, branch, folder }.
 */
async function latestRelease({ fetch, token, ...s }) {
  if (!token) throw new Error("No update key yet: make one on GitHub and save it under Settings, Updates.");
  const res = await fetch(api(s.repo, s.folder, s.branch), { headers: headers(token, "application/vnd.github+json") });
  if (!res.ok) throw await githubError(res, s);
  const list = await res.json();
  if (!Array.isArray(list)) throw new Error(`“${s.folder}” in ${s.repo} is not a folder.`);
  let best = null;
  for (const f of list) {
    const m = f && f.type !== "dir" && RELEASE.exec(f.name || "");
    if (!m) continue;
    const version = `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}`;
    if (!best || compareVersions(version, best.version) > 0) best = { version, name: f.name, path: f.path, size: f.size || 0 };
  }
  return best;
}

/** The release zip's bytes. */
async function downloadRelease({ fetch, token, release, ...s }) {
  const res = await fetch(api(s.repo, release.path, s.branch), { headers: headers(token, "application/vnd.github.raw") });
  if (!res.ok) throw await githubError(res, s);
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * The files of a zip: [{ name, data: Uint8Array }]. Stored and deflated entries (all a release
 * holds); `inflateRaw(bytes) → bytes` is Node's zlib.inflateRawSync.
 */
function readZip(bytes, inflateRaw) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let end = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65535); i--) if (dv.getUint32(i, true) === 0x06054b50) { end = i; break; }
  if (end < 0) throw new Error("The download is not a zip file");
  const count = dv.getUint16(end + 10, true);
  let p = dv.getUint32(end + 16, true);
  const out = [];
  const utf8 = new TextDecoder();
  for (let k = 0; k < count; k++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error("The zip file is damaged");
    const method = dv.getUint16(p + 10, true), size = dv.getUint32(p + 20, true), full = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true), extraLen = dv.getUint16(p + 30, true), commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = utf8.decode(b.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue;
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const raw = b.subarray(start, start + size);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) data = new Uint8Array(inflateRaw(raw));
    else throw new Error(`The zip file uses a packing method this plugin cannot read (${method})`);
    if (data.length !== full) throw new Error(`The zip file is damaged (${name})`);
    out.push({ name, data });
  }
  return out;
}

const text = (data) => new TextDecoder().decode(data);
const bundleVersion = (manifest) => (/ExtensionBundleVersion="([^"]+)"/.exec(manifest) || [])[1] || "";

/**
 * The extension in a release zip: { files: [{ path (relative, with "/"), data }], version, manifest }.
 * It must be this extension, and the version the release is named for.
 */
function extensionFromZip(entries, { version } = {}) {
  const files = entries.filter((e) => e.name.startsWith("extension/")).map((e) => ({ path: e.name.slice("extension/".length), data: e.data }))
    .filter((f) => f.path && !f.path.split("/").some((part) => part === ".." || part === "") && !/^[\\/]|^[A-Za-z]:/.test(f.path));
  const m = files.find((f) => f.path === "CSXS/manifest.xml");
  if (!m) throw new Error("The release holds no extension");
  const manifest = text(m.data);
  if (!new RegExp(`ExtensionBundleId="${BUNDLE_ID.replace(/\./g, "\\.")}"`).test(manifest)) throw new Error("The release is not this plugin");
  const v = bundleVersion(manifest);
  if (version && v !== version) throw new Error(`The release is named ${version} but holds ${v || "no version"}`);
  for (const need of ["main.js", "cep/index.html", "cep/host.jsx"]) if (!files.some((f) => f.path === need)) throw new Error(`The release is incomplete (no ${need})`);
  return { files, version: v, manifest };
}

/** Does going from one manifest to the other need Premiere to start again? (Not when only the version numbers differ.) */
function needsRestart(oldManifest, newManifest) {
  const plain = (s) => String(s || "").replace(/(ExtensionBundleVersion|Version)="[^"]*"/g, "").replace(/\s+/g, " ").trim();
  return plain(oldManifest) !== plain(newManifest);
}

/* ---------------- on disk ---------------- */

function copyTree(fs, path, from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const d of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, d.name), b = path.join(to, d.name);
    if (d.isDirectory()) copyTree(fs, path, a, b);
    else if (d.isFile()) fs.writeFileSync(b, fs.readFileSync(a));
  }
}

function listTree(fs, path, dir, base = "") {
  const out = [];
  let items = [];
  try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const d of items) {
    const rel = base ? `${base}/${d.name}` : d.name;
    if (d.isDirectory()) out.push(...listTree(fs, path, path.join(dir, d.name), rel));
    else if (d.isFile()) out.push(rel);
  }
  return out;
}

// Files a release ships. Others in the extension folder (a .debug file of the user's, say) are left alone.
const SHIPPED = /^(main\.js|styles\.css|CSXS\/[^/]+|lib\/[^/]+\.js|cep\/[^/]+\.(js|jsx|html|css)|qwen-tts\/[^/]+\.(py|bat|sh|txt))$/;

/**
 * Write a release over the extension folder `root`. The folder as it was is copied to `backup` first
 * (which is emptied), and put back when writing fails. Files of the old version that the new one no
 * longer has are removed. Returns { written, removed, from (the version that was there) }.
 */
function installFiles({ fs, path, root, backup, files }) {
  if (!fs.existsSync(path.join(root, "CSXS", "manifest.xml"))) throw new Error(`The plugin is not where it should be (${root}). Install it with the installer once more.`);
  const from = bundleVersion(fs.readFileSync(path.join(root, "CSXS", "manifest.xml"), "utf8"));
  fs.rmSync(backup, { recursive: true, force: true });
  copyTree(fs, path, root, backup);
  fs.writeFileSync(path.join(backup, ".version"), from);
  const keep = new Set(files.map((f) => f.path));
  let written = 0, removed = 0;
  try {
    for (const f of files) {
      const dest = path.join(root, ...f.path.split("/"));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest + ".new", f.data);
      fs.renameSync(dest + ".new", dest);
      written++;
    }
    for (const rel of listTree(fs, path, root)) {
      if (SHIPPED.test(rel) && !keep.has(rel)) { fs.rmSync(path.join(root, ...rel.split("/")), { force: true }); removed++; }
    }
  } catch (e) {
    restoreFiles({ fs, path, root, backup });
    throw new Error(`The update could not be written (${e.message}); the version that was there is back in place.`);
  }
  return { written, removed, from };
}

/** Put the backup back over the extension folder. Returns the version that is back. */
function restoreFiles({ fs, path, root, backup }) {
  if (!fs.existsSync(path.join(backup, "CSXS", "manifest.xml"))) throw new Error("There is no earlier version to go back to");
  for (const rel of listTree(fs, path, root)) if (SHIPPED.test(rel)) fs.rmSync(path.join(root, ...rel.split("/")), { force: true });
  copyTree(fs, path, backup, root);
  fs.rmSync(path.join(root, ".version"), { force: true });
  return bundleVersion(fs.readFileSync(path.join(root, "CSXS", "manifest.xml"), "utf8"));
}

/** The version kept in the backup, or "" when there is none. */
function backupVersion({ fs, path, backup }) {
  try { return fs.readFileSync(path.join(backup, ".version"), "utf8").trim(); } catch { return ""; }
}

module.exports = {
  BUNDLE_ID, RELEASE, compareVersions, latestRelease, downloadRelease, readZip, extensionFromZip, needsRestart,
  installFiles, restoreFiles, backupVersion, bundleVersion,
};
