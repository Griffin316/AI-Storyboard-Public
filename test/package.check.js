/* The installer build: a valid, minimal, reproducible .ccx plus the release bundle. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { build, zip, checkManifest, checkCepManifest } = require("../tools/package.js");
const { crc32 } = require("../lib/png.js");

/** Independent ZIP reader: end record → central directory → local headers → inflate + CRC check. */
function unzip(buf) {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, "end-of-central-directory record present");
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const out = new Map();
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50);
    const method = buf.readUInt16LE(p + 10), crc = buf.readUInt32LE(p + 16), csize = buf.readUInt32LE(p + 20), size = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), mode = buf.readUInt32LE(p + 38) >>> 16, local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nlen);
    assert.equal(buf.readUInt32LE(local), 0x04034b50);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + csize);
    const data = method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw);
    assert.equal(data.length, size, name);
    assert.equal(crc32(data), crc, `${name} CRC`);
    out.set(name, { data, mode: mode & 0o777 });
    p += 46 + nlen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return out;
}

test("installer: valid minimal .ccx, release bundle with install scripts, reproducible", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccx-"));
  try {
    const root = path.join(__dirname, "..");
    const r = build(dir);
    assert.equal(r.ccxName, "com.wegenit.aistoryboard_premierepro.ccx", "named <id>_<host>.ccx like Adobe's packager");
    const ccx = fs.readFileSync(path.join(dir, r.ccxName));
    const files = unzip(ccx);

    // Exactly the runtime files, byte-identical to the sources, manifest at the root.
    const expected = ["manifest.json", "index.html", "styles.css", "main.js", ...fs.readdirSync(path.join(root, "lib")).filter((f) => f.endsWith(".js")).sort().map((f) => `lib/${f}`)];
    assert.deepEqual([...files.keys()], expected);
    for (const [name, f] of files) assert.ok(f.data.equals(fs.readFileSync(path.join(root, name))), `${name} matches source`);
    assert.ok(![...files.keys()].some((n) => /node_modules|^test\/|^tools\/|^types\/|package(-lock)?\.json|tsconfig/.test(n)), "no development files");
    const manifest = JSON.parse(files.get("manifest.json").data);
    assert.equal(manifest.host.app, "premierepro");
    assert.ok(ccx.length < 480 * 1024, `compact (${ccx.length} bytes)`);

    // The release bundle.
    const bundle = unzip(fs.readFileSync(path.join(dir, r.bundleName)));
    assert.deepEqual([...bundle.keys()], [r.ccxName, "Install (macOS).command", "Install (Windows).bat", "Install without Creative Cloud (Windows).bat", "Uninstall (Windows).bat", "manual-install.ps1", "READ ME.txt"]);

    // The Creative-Cloud-free installer (PowerShell can't run in CI here, so its text is checked).
    const ps = bundle.get("manual-install.ps1").data.toString("latin1");
    assert.ok(!/[^\x00-\x7f]/.test(ps), "plain ASCII: Windows PowerShell 5.1 misreads anything else in a BOM-less script");
    assert.ok(!/[^\r]\n/.test(ps), "CRLF line endings");
    assert.match(ps, /^(?:#.*\r\n)+param\(\[switch\]\$Uninstall\)/, "param() is the first statement");
    for (const [open, close] of ["{}", "()", "[]"]) assert.equal(ps.split(open).length, ps.split(close).length, `balanced ${open}${close}`);
    assert.ok(ps.includes(String.raw`Join-Path (Join-Path $uxpRoot "Plugins") "External"`), "plugins folder");
    assert.ok(ps.includes(String.raw`Join-Path $infoDir "premierepro.json"`), "Premiere's plugin list");
    assert.ok(ps.includes(String.raw`path           = '$localPlugins\External\' + $folder`), "single-quoted $localPlugins token with backslashes");
    assert.ok(ps.includes(String.raw`$folder   = $id + "_" + $version`), "folder is <id>_<version>");
    for (const field of ["hostMinVersion", "name", "path", "pluginId", "status", "type", "versionString"]) assert.match(ps, new RegExp(`\\n\\s+${field}\\s+= `), `registry field ${field}`);
    assert.match(ps, /status\s+= "enabled"[\s\S]*type\s+= "uxp"/);
    assert.ok(ps.includes("New-Object System.Text.UTF8Encoding($false)"), "registry written without a BOM");
    assert.ok(ps.includes(`$p.pluginId -ne $id`), "other plugins' entries are kept");
    assert.ok(ps.includes(`Copy-Item -LiteralPath $info -Destination ($info + ".bak")`), "existing list is backed up");
    assert.ok(ps.includes("cannot be read, so it was left alone"), "a broken list is never overwritten");
    assert.ok(ps.includes(`$rel.Contains("..")`), "refuses paths that escape the plugin folder");
    const manual = bundle.get("Install without Creative Cloud (Windows).bat").data.toString();
    assert.ok(manual.includes(String.raw`powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0manual-install.ps1"` + "\r\n"));
    assert.ok(bundle.get("Uninstall (Windows).bat").data.toString().includes(`manual-install.ps1" -Uninstall\r\n`));
    assert.ok(!/[^\r]\n/.test(manual), "CRLF");
    assert.ok(bundle.get(r.ccxName).data.equals(ccx), "the bundled .ccx is the same file");
    assert.equal(bundle.get("Install (macOS).command").mode, 0o755, "macOS script is executable");
    const mac = bundle.get("Install (macOS).command").data.toString();
    assert.match(mac, /^#!\/bin\/bash\n/);
    assert.match(mac, /UnifiedPluginInstallerAgent" --install "\$CCX"|"\$UPIA" --install "\$CCX"/);
    assert.ok(mac.includes(r.ccxName));
    const win = bundle.get("Install (Windows).bat").data.toString();
    assert.match(win, /"%UPIA%" \/install "%CCX%"/);
    assert.ok(!/^\s*\)|\($/m.test(win), "no parenthesised blocks (they break on folders like “AI-Storyboard (1)”)");
    assert.match(win, /if not defined UPIA goto missing/);
    assert.ok(win.includes(String.raw`set "REL=Adobe\Adobe Desktop Common\RemoteComponents\UPI\UnifiedPluginInstallerAgent\UnifiedPluginInstallerAgent.exe"`), "Adobe's documented installer path, with backslashes");
    assert.ok(win.includes(String.raw`if exist "%CommonProgramFiles%\%REL%" set "UPIA=%CommonProgramFiles%\%REL%"`));
    assert.ok(win.includes(String.raw`"%ProgramFiles%\Adobe\Adobe Creative Cloud\ACC\Creative Cloud.exe"`));
    assert.ok(!/[\x00-\x09\x0b\x0c\x0e-\x1f]/.test(win), "no stray control characters from bad escapes");
    for (const label of ["nofile", "missing", "hasapp", "failed", "end"]) assert.ok(win.includes(`\r\n:${label}\r\n`) && new RegExp(`goto ${label}\\b`).test(win), `label ${label} defined and used`);
    assert.ok(win.indexOf("goto end") < win.indexOf(":nofile"), "the success path never falls through to an error message");
    assert.match(mac, /NOT INSTALLED: Creative Cloud's plugin installer is not on this Mac/);
    assert.ok(!/[^\r]\n/.test(win), "Windows script uses CRLF line endings");
    assert.match(bundle.get("READ ME.txt").data.toString(), new RegExp(`Double-click\\s+${r.ccxName.replace(/\./g, "\\.")}`));

    // Same sources → same bytes.
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "ccx-"));
    build(dir2);
    assert.ok(fs.readFileSync(path.join(dir2, r.ccxName)).equals(ccx), "reproducible build");
    fs.rmSync(dir2, { recursive: true });
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test("extension bundle for Premiere 25.5 and older: complete folder, installers, manifest in step", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cep-"));
  try {
    const root = path.join(__dirname, "..");
    const r = build(dir);
    assert.match(r.cepBundleName, /^AI-Storyboard-\d+\.\d+\.\d+-Premiere-25\.5-and-older\.zip$/);
    assert.match(r.bundleName, /^AI-Storyboard-\d+\.\d+\.\d+-Premiere-25\.6-and-newer\.zip$/);
    const bundle = unzip(fs.readFileSync(path.join(dir, r.cepBundleName)));
    const names = [...bundle.keys()];
    const ext = names.filter((n) => n.startsWith("extension/")).map((n) => n.slice(10));

    // Everything the panel loads is there, identical to the sources, and nothing else.
    for (const need of ["CSXS/manifest.xml", "main.js", "styles.css", "lib/platform.js", "lib/pipeline.js", "cep/index.html", "cep/boot.js", "cep/host.jsx", "cep/host.js", "cep/io.js", "cep/premiere.js", "cep/net-node.js", "cep/cep.js", "cep/toolbar.html", "cep/toolbar.js", "cep/theme.css"]) {
      assert.ok(ext.includes(need), `extension has ${need}`);
    }
    for (const n of ext) assert.ok(bundle.get(`extension/${n}`).data.equals(fs.readFileSync(path.join(root, n))), `${n} matches source`);
    assert.ok(!ext.some((n) => /node_modules|^test\/|^tools\/|^types\/|package(-lock)?\.json|tsconfig|manifest\.json$|release\//.test(n)), "no development files");
    assert.deepEqual(names.filter((n) => !n.startsWith("extension/")), ["Install (Windows).bat", "Uninstall (Windows).bat", "Install (macOS).command", "READ ME.txt",
      "Script format/READ ME.txt", "Script format/llm-instructions.md", "Script format/script.example.json", "Script format/script.schema.json", "Script format/script.template.json",
      "Diagnose (Windows).bat", "diagnose.ps1"]);

    // The manifest points at files that exist, enables Node for the panel, and carries the plugin version.
    const xml = bundle.get("extension/CSXS/manifest.xml").data.toString();
    const version = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8")).version;
    assert.equal(checkCepManifest(xml, version), "com.wegenit.aistoryboard");
    assert.throws(() => checkCepManifest(xml, "9.9.9"), /must all be 9\.9\.9/);
    assert.throws(() => checkCepManifest(xml.replace("--mixed-context", "--x"), version), /--enable-nodejs and --mixed-context/);
    assert.throws(() => checkCepManifest(xml.replace("./cep/host.jsx", "./cep/missing.jsx"), version), /ScriptPath cep\/missing\.jsx not found/);
    assert.match(xml, /<Host Name="PPRO" Version="\[15\.0,99\.9\]" \/>/, "loads in Premiere 25.2");

    // Windows installer: copy + registry setting, clear outcome, safe batch syntax.
    const win = bundle.get("Install (Windows).bat").data.toString();
    assert.ok(!/[^\r]\n/.test(win), "CRLF");
    assert.ok(!/[^\x00-\x7f]/.test(win), "ASCII");
    assert.ok(win.includes(String.raw`set "DEST=%APPDATA%\Adobe\CEP\extensions\com.wegenit.aistoryboard"`));
    assert.ok(win.includes(String.raw`robocopy "%SRC%" "%DEST%" /E`));
    assert.ok(win.includes(String.raw`for %%V in (9 10 11 12 13) do reg add "HKCU\Software\Adobe\CSXS.%%V" /v PlayerDebugMode /t REG_SZ /d 1 /f`), "enables unsigned extensions for CEP 9-13 (Premiere 25 is CEP 12)");
    assert.ok(win.split("\r\n").filter((l) => !/^for %%V in \(9 10 11 12 13\) do /.test(l)).every((l) => !/^\s*\)|\($/.test(l)), "no parenthesised blocks (they break on folders like “AI-Storyboard (1)”)");
    for (const label of ["nosrc", "running", "locked", "failed", "regfailed", "end"]) assert.ok(win.includes(`\r\n:${label}\r\n`) && new RegExp(`goto ${label}\\b`).test(win), `label ${label} defined and used`);
    assert.ok(win.indexOf("echo INSTALLED:") < win.indexOf(":nosrc") && win.indexOf("goto end") < win.indexOf(":nosrc"), "success never falls through to an error message");
    assert.match(win, /NOT INSTALLED: Premiere Pro is running/);
    const un = bundle.get("Uninstall (Windows).bat").data.toString();
    assert.ok(un.includes(String.raw`rmdir /s /q "%DEST%"`) && un.includes(String.raw`\Adobe\CEP\extensions\com.wegenit.aistoryboard"`));
    assert.ok(!un.includes("reg delete"), "uninstall leaves the shared PlayerDebugMode setting alone (other extensions may need it)");

    const mac = bundle.get("Install (macOS).command");
    assert.equal(mac.mode, 0o755);
    assert.match(mac.data.toString(), /Library\/Application Support\/Adobe\/CEP\/extensions\/com\.wegenit\.aistoryboard/);
    assert.match(mac.data.toString(), /defaults write "com\.adobe\.CSXS\.\$v" PlayerDebugMode 1/);
    const readme = bundle.get("READ ME.txt").data.toString();
    assert.match(readme, /Window > Extensions > AI Storyboard/);
    assert.match(readme, /PlayerDebugMode/);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test("packager refuses manifests that Creative Cloud would reject", () => {
  const ok = { manifestVersion: 5, id: "com.example.x", version: "1.0.0", main: "index.html", host: { app: "premierepro", minVersion: "25.6.0" } };
  checkManifest(ok);
  assert.throws(() => checkManifest({ ...ok, host: [ok.host] }), /host must be a single object/);
  assert.throws(() => checkManifest({ ...ok, version: "1.0" }), /version must be x\.y\.z/);
  assert.throws(() => checkManifest({ ...ok, main: "missing.html" }), /main \(missing\.html\) not found/);
});

test("zip writer round-trips stored and deflated entries", () => {
  const big = Buffer.alloc(5000, "abc");
  const files = unzip(zip([{ name: "a.txt", data: big }, { name: "dir/b.bin", data: Buffer.from([1, 2, 3]), store: true, mode: 0o755 }, { name: "ünï.txt", data: Buffer.alloc(0) }]));
  assert.ok(files.get("a.txt").data.equals(big));
  assert.deepEqual([...files.get("dir/b.bin").data], [1, 2, 3]);
  assert.equal(files.get("dir/b.bin").mode, 0o755);
  assert.equal(files.get("ünï.txt").data.length, 0);
});
