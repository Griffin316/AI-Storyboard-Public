#!/usr/bin/env node
/* Build the installer: a .ccx (the UXP plugin package, a plain ZIP with manifest.json at its root)
 * containing only the runtime files, and a release ZIP with that .ccx, fallback install scripts
 * and instructions.
 *
 *   node tools/package.js [outDir]        (default: release/)
 *
 * No dependencies. Output is byte-for-byte reproducible for the same sources. */

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { crc32 } = require("../lib/png.js");

const ROOT = path.join(__dirname, "..");
const HOST_SUFFIX = { premierepro: "premierepro" };

/* ---------- minimal ZIP writer ---------- */

/** entries: [{ name, data: Buffer, mode?: number, store?: boolean }] → Buffer */
function zip(entries) {
  const DOS_TIME = 0, DOS_DATE = (2026 - 1980) << 9 | 1 << 5 | 1; // fixed timestamp: reproducible builds
  const locals = [], centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const deflated = e.store ? e.data : zlib.deflateRawSync(e.data, { level: 9 });
    const method = e.store || deflated.length >= e.data.length ? 0 : 8;
    const body = method === 8 ? deflated : e.data;
    const crc = crc32(e.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by: Unix, so permissions survive
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(e.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((((e.mode || 0o644) | 0o100000) << 16) >>> 0, 38); // regular file + mode
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

/* ---------- what goes in the plugin ---------- */

function runtimeFiles() {
  const lib = fs.readdirSync(path.join(ROOT, "lib")).filter((f) => f.endsWith(".js")).sort().map((f) => `lib/${f}`);
  const files = ["manifest.json", "index.html", "styles.css", "main.js", ...lib];
  // Every relative require() must resolve to a packaged file, and nothing may need node_modules.
  const allowed = new Set(["uxp", "premierepro"]);
  for (const f of files.filter((x) => x.endsWith(".js"))) {
    const src = fs.readFileSync(path.join(ROOT, f), "utf8");
    for (const m of src.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)) {
      const id = m[1];
      if (id.startsWith(".")) {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(f), id));
        // lib/platform.js names the CEP modules too, but only loads them inside a CEP panel.
        if (f === "lib/platform.js" && target.startsWith("cep/")) continue;
        if (!files.includes(target)) throw new Error(`${f} requires ${id}, which is not packaged (${target})`);
      } else if (!allowed.has(id)) {
        throw new Error(`${f} requires "${id}", which is not available inside Premiere`);
      }
    }
  }
  for (const ref of fs.readFileSync(path.join(ROOT, "index.html"), "utf8").matchAll(/(?:src|href)="([^"]+)"/g)) {
    if (!files.includes(ref[1])) throw new Error(`index.html references ${ref[1]}, which is not packaged`);
  }
  return files;
}

function checkManifest(manifest) {
  const problems = [];
  if (manifest.manifestVersion !== 5) problems.push("manifestVersion must be 5");
  if (!manifest.id || !/^[\w.-]+$/.test(manifest.id)) problems.push("id is missing or has unusual characters");
  if (!/^\d+\.\d+\.\d+$/.test(manifest.version || "")) problems.push("version must be x.y.z");
  if (!manifest.host || Array.isArray(manifest.host)) problems.push("host must be a single object (arrays are for development only)");
  else if (!HOST_SUFFIX[manifest.host.app]) problems.push(`unexpected host app ${manifest.host.app}`);
  if (!fs.existsSync(path.join(ROOT, manifest.main || ""))) problems.push(`main (${manifest.main}) not found`);
  if (problems.length) throw new Error("manifest.json: " + problems.join("; "));
}

/* ---------- install helpers shipped beside the .ccx ---------- */

const macScript = (ccx, name) => `#!/bin/bash
# Installs ${name} into Premiere Pro using Creative Cloud's plugin installer.
# Use this if double-clicking the .ccx file does nothing.
DIR="$(cd "$(dirname "$0")" && pwd)"
CCX="$DIR/${ccx}"
UPIA="/Library/Application Support/Adobe/Adobe Desktop Common/RemoteComponents/UPI/UnifiedPluginInstallerAgent/UnifiedPluginInstallerAgent.app/Contents/MacOS/UnifiedPluginInstallerAgent"

if [ ! -f "$CCX" ]; then
  echo "Could not find ${ccx} next to this script."
  exit 1
fi
if [ ! -x "$UPIA" ]; then
  echo "NOT INSTALLED: Creative Cloud's plugin installer is not on this Mac."
  echo
  echo "It comes with the Adobe Creative Cloud desktop app."
  if [ -d "/Applications/Utilities/Adobe Creative Cloud" ]; then
    echo "The Creative Cloud app is installed, so open it, sign in, let it update"
    echo "(Help > Check for Updates), then run this script again."
  else
    echo "Install it from https://creativecloud.adobe.com/apps/download/creative-cloud"
    echo "sign in, then double-click the .ccx file (or run this script again)."
  fi
  exit 1
fi
echo "Installing ${name}..."
"$UPIA" --install "$CCX"
STATUS=$?
echo
if [ $STATUS -eq 0 ]; then
  echo "Finished. If the line above reports success, restart Premiere Pro,"
  echo "then open Window > UXP Plugins > ${name}."
else
  echo "NOT INSTALLED: the installer reported a problem (code $STATUS)."
  echo "Open Premiere Pro and the Creative Cloud app once, then try again."
fi
`;

// goto-style (no parenthesised blocks): folder names like "AI-Storyboard (1)" would break those.
const winScript = (ccx, name) => [
  "@echo off",
  `rem Installs ${name} into Premiere Pro using Creative Cloud's plugin installer.`,
  "rem Use this if double-clicking the .ccx file does nothing.",
  "setlocal",
  `set "CCX=%~dp0${ccx}"`,
  'set "REL=Adobe\\Adobe Desktop Common\\RemoteComponents\\UPI\\UnifiedPluginInstallerAgent\\UnifiedPluginInstallerAgent.exe"',
  'set "UPIA="',
  'if exist "%CommonProgramFiles%\\%REL%" set "UPIA=%CommonProgramFiles%\\%REL%"',
  'if not defined UPIA if exist "%CommonProgramW6432%\\%REL%" set "UPIA=%CommonProgramW6432%\\%REL%"',
  'if not defined UPIA if exist "%CommonProgramFiles(x86)%\\%REL%" set "UPIA=%CommonProgramFiles(x86)%\\%REL%"',
  'if not exist "%CCX%" goto nofile',
  "if not defined UPIA goto missing",
  "",
  `echo Installing ${name}...`,
  '"%UPIA%" /install "%CCX%"',
  "if errorlevel 1 goto failed",
  "echo.",
  "echo Finished. If the line above reports success, restart Premiere Pro,",
  `echo then open Window ^> UXP Plugins ^> ${name}.`,
  "goto end",
  "",
  ":nofile",
  `echo NOT INSTALLED: could not find ${ccx} next to this script.`,
  "echo Extract the whole zip first, then run this script from the extracted folder.",
  "goto end",
  "",
  ":missing",
  "echo NOT INSTALLED: Creative Cloud's plugin installer is not on this PC.",
  "echo.",
  "echo It comes with the Adobe Creative Cloud desktop app.",
  'if exist "%ProgramFiles%\\Adobe\\Adobe Creative Cloud\\ACC\\Creative Cloud.exe" goto hasapp',
  'if exist "%ProgramFiles(x86)%\\Adobe\\Adobe Creative Cloud\\ACC\\Creative Cloud.exe" goto hasapp',
  "echo The Creative Cloud app does not seem to be installed. Install it from",
  "echo   https://creativecloud.adobe.com/apps/download/creative-cloud",
  "echo sign in, then double-click the .ccx file or run this script again.",
  "goto end",
  "",
  ":hasapp",
  "echo The Creative Cloud app is installed, but its plugin installer is missing.",
  "echo Open Creative Cloud, sign in, choose Help ^> Check for updates, wait for it",
  "echo to finish, then run this script again.",
  "goto end",
  "",
  ":failed",
  "echo.",
  "echo NOT INSTALLED: the installer reported a problem.",
  "echo Open Premiere Pro and the Creative Cloud app once, then try again.",
  "echo Run this script normally, not as administrator.",
  "",
  ":end",
  "echo.",
  "pause",
  "",
].join("\r\n");

// One-click launchers for tools/manual-install.ps1 (installs without the Creative Cloud app).
const manualBat = (name, uninstall) => [
  "@echo off",
  `rem ${uninstall ? "Removes" : "Installs"} ${name} ${uninstall ? "(installed without Creative Cloud)" : "without the Creative Cloud app"}.`,
  "rem Extract the whole zip first, and close Premiere Pro.",
  `powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0manual-install.ps1"${uninstall ? " -Uninstall" : ""}`,
  "echo.",
  "pause",
  "",
].join("\r\n");

const instructions = (m, ccx) => `${m.name} ${m.version} for Adobe Premiere Pro
${"=".repeat(`${m.name} ${m.version} for Adobe Premiere Pro`.length)}

Requirements
  - Premiere Pro ${m.host.minVersion} or newer (26.3+ recommended)
  - The Creative Cloud desktop app, signed in
  - Open Premiere Pro at least once before installing

Install
  1. Double-click  ${ccx}
  2. Creative Cloud opens and warns that the plugin is not from its marketplace
     (it is installed from this file). Click Install, and OK on the permissions.
     The plugin asks for network access (AI services and ComfyUI) and file access
     (your story folder).
  3. Restart Premiere Pro.
  4. Window > UXP Plugins > ${m.name}. Open "${m.name} Toolbar" from the same menu
     and dock it by the timeline.

If double-clicking does nothing, or Windows asks which app to use
  - macOS:   right-click "Install (macOS).command" > Open
  - Windows: double-click "Install (Windows).bat"  (extract the zip first)
  The script tells you whether the plugin was installed. If it says Creative
  Cloud's plugin installer is missing, install or update the Creative Cloud
  desktop app, sign in, and try again:
  https://creativecloud.adobe.com/apps/download/creative-cloud

No Creative Cloud app (Premiere installed by itself, Windows)
  1. Extract the whole zip and close Premiere Pro.
  2. Double-click "Install without Creative Cloud (Windows).bat".
     It prints INSTALLED or NOT INSTALLED with the reason.
  3. Start Premiere Pro > Window > UXP Plugins > ${m.name}.
  This copies the plugin into your user profile and adds it to Premiere's
  plugin list, as Creative Cloud's installer would. Adobe does not document
  this route, so it is an unsupported fallback. It needs no administrator
  rights and the plugin will not be listed in the Creative Cloud app.
  To remove it: "Uninstall (Windows).bat".

Update
  Install the newer .ccx the same way. Your settings and stories are kept
  (stories live in the folders you chose; API keys in Premiere's secure storage).

Uninstall
  Creative Cloud app > Plugins > Manage plugins > ... > Uninstall.

Using a development copy?
  If you loaded the plugin from the UXP Developer Tool, remove it there first,
  so Premiere doesn't see two copies with the same ID.

First run
  Settings > Run Premiere self-test checks every Premiere feature the plugin uses
  and saves diagnostics.json in your story folder.
`;

/* ---------- the CEP extension (Premiere before 25.6) ---------- */

const NODE_BUILTINS = new Set(["fs", "os", "path", "http", "https", "url", "child_process", "zlib", "crypto"]);

/** Files of the CEP extension folder, with every require() and page reference checked. */
/** Windows line endings, whatever the file was saved with. */
const crlf = (text) => text.replace(/\r?\n/g, "\r\n");

/** The JSON script format (schema, template, example), shipped beside the installer for people to fill in. */
function scriptFormatFiles() {
  const dir = path.join(ROOT, "script-format");
  return fs.readdirSync(dir).sort().map((f) => ({ name: `Script format/${f}`, data: fs.readFileSync(path.join(dir, f)) }));
}

function cepFiles() {
  const dir = (d, test) => fs.readdirSync(path.join(ROOT, d)).filter(test).sort().map((f) => `${d}/${f}`);
  const files = ["CSXS/manifest.xml", "main.js", "styles.css", ...dir("lib", (f) => f.endsWith(".js")), ...dir("cep", (f) => /\.(js|jsx|html|css)$/.test(f)),
    // The local voice server and its installer travel inside the extension, so the panel can run them.
    ...dir("qwen-tts", (f) => /\.(py|bat|sh|txt)$/.test(f)),
    // The vocal separator (UVR's models), set up in a Python of its own the first time it is used.
    ...dir("stems", (f) => f.endsWith(".py"))];
  for (const f of files.filter((x) => x.endsWith(".js"))) {
    const src = fs.readFileSync(path.join(ROOT, f), "utf8");
    for (const m of src.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)) {
      const id = m[1];
      if (id.startsWith(".")) {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(f), id));
        if (!files.includes(target)) throw new Error(`${f} requires ${id}, which is not in the extension (${target})`);
      } else if (!(NODE_BUILTINS.has(id) && f.startsWith("cep/")) && !["uxp", "premierepro"].includes(id)) {
        throw new Error(`${f} requires "${id}", which is not available in the extension`);
      }
    }
  }
  for (const page of files.filter((x) => x.endsWith(".html"))) {
    for (const ref of fs.readFileSync(path.join(ROOT, page), "utf8").matchAll(/(?:src|href)="([^"]+)"/g)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(page), ref[1]));
      if (!files.includes(target)) throw new Error(`${page} references ${ref[1]}, which is not in the extension`);
    }
  }
  return files;
}

/** Bundle id, version and the files the CEP manifest points at. */
function checkCepManifest(xml, version) {
  const problems = [];
  const id = (/ExtensionBundleId="([^"]+)"/.exec(xml) || [])[1];
  const versions = [...xml.matchAll(/\bVersion="(\d+\.\d+\.\d+)"/g)].map((m) => m[1]);
  if (!id) problems.push("no ExtensionBundleId");
  if (!versions.length || versions.some((v) => v !== version)) problems.push(`versions ${[...new Set(versions)].join(", ") || "(none)"} must all be ${version}, the version in manifest.json`);
  for (const m of xml.matchAll(/<(MainPath|ScriptPath)>\.\/([^<]+)<\/\1>/g)) {
    if (!fs.existsSync(path.join(ROOT, m[2]))) problems.push(`${m[1]} ${m[2]} not found`);
  }
  // Every story panel (the first, and AI Storyboard 2 to 4) runs the panel's page with Node.
  const panels = Math.max(1, (xml.match(/<MainPath>\.\/cep\/index\.html<\/MainPath>/g) || []).length);
  const count = (re) => (xml.match(re) || []).length;
  if (count(/<Parameter>--enable-nodejs<\/Parameter>/g) < panels || count(/<Parameter>--mixed-context<\/Parameter>/g) < panels) problems.push("the main panel needs --enable-nodejs and --mixed-context (every story panel)");
  if (!/<Host Name="PPRO"/.test(xml)) problems.push("no Premiere Pro host entry");
  if (problems.length) throw new Error("CSXS/manifest.xml: " + problems.join("; "));
  return id;
}

// goto-style batch (no parenthesised blocks): folder names like "AI-Storyboard (1)" would break those.
const cepWinInstall = (id, name) => [
  "@echo off",
  `rem Installs ${name} as a Premiere Pro extension (works without the Creative Cloud app).`,
  "rem Extract the whole zip first, and close Premiere Pro.",
  "setlocal",
  'set "SRC=%~dp0extension"',
  `set "DEST=%APPDATA%\\Adobe\\CEP\\extensions\\${id}"`,
  'if not exist "%SRC%\\CSXS\\manifest.xml" goto nosrc',
  'tasklist /FI "IMAGENAME eq Adobe Premiere Pro.exe" 2>nul | find /I "Adobe Premiere Pro.exe" >nul',
  "if not errorlevel 1 goto running",
  'if exist "%DEST%" rmdir /s /q "%DEST%"',
  'if exist "%DEST%" goto locked',
  'robocopy "%SRC%" "%DEST%" /E /NFL /NDL /NJH /NJS /NP >nul',
  "if errorlevel 8 goto failed",
  'if not exist "%DEST%\\CSXS\\manifest.xml" goto failed',
  "rem Let Premiere load extensions that are not signed through Adobe (this one is not).",
  'for %%V in (9 10 11 12 13) do reg add "HKCU\\Software\\Adobe\\CSXS.%%V" /v PlayerDebugMode /t REG_SZ /d 1 /f >nul 2>&1',
  'reg query "HKCU\\Software\\Adobe\\CSXS.12" /v PlayerDebugMode >nul 2>&1',
  "if errorlevel 1 goto regfailed",
  "echo.",
  `echo INSTALLED: ${name}`,
  "echo.",
  `echo Start Premiere Pro, then open  Window ^> Extensions ^> ${name}`,
  `echo The toolbar strip is  Window ^> Extensions ^> ${name} Toolbar`,
  "goto end",
  "",
  ":nosrc",
  'echo NOT INSTALLED: the "extension" folder is not next to this script.',
  "echo Extract the whole zip first, then run this script from the extracted folder.",
  "goto end",
  "",
  ":running",
  "echo NOT INSTALLED: Premiere Pro is running. Close it, then run this again.",
  "goto end",
  "",
  ":locked",
  "echo NOT INSTALLED: could not replace the previous copy. Close Premiere Pro and try again.",
  "goto end",
  "",
  ":failed",
  "echo NOT INSTALLED: copying the extension failed. Folder:",
  'echo   "%DEST%"',
  "goto end",
  "",
  ":regfailed",
  "echo The files were copied, but Windows refused the registry setting that lets",
  "echo Premiere load unsigned extensions, so the extension will not appear.",
  "",
  ":end",
  "echo.",
  "pause",
  "",
].join("\r\n");

const cepWinUninstall = (id, name) => [
  "@echo off",
  `rem Removes the ${name} Premiere Pro extension. Stories and settings are not touched.`,
  "setlocal",
  `set "DEST=%APPDATA%\\Adobe\\CEP\\extensions\\${id}"`,
  'if not exist "%DEST%" goto none',
  'rmdir /s /q "%DEST%"',
  'if exist "%DEST%" goto locked',
  `echo REMOVED: ${name}`,
  "goto end",
  ":none",
  `echo ${name} is not installed for this Windows user.`,
  "goto end",
  ":locked",
  "echo NOT REMOVED: close Premiere Pro and try again.",
  ":end",
  "echo.",
  "pause",
  "",
].join("\r\n");

const cepMacInstall = (id, name) => `#!/bin/bash
# Installs ${name} as a Premiere Pro extension (works without the Creative Cloud app).
DIR="$(cd "$(dirname "$0")" && pwd)"
SRC="$DIR/extension"
DEST="$HOME/Library/Application Support/Adobe/CEP/extensions/${id}"

if [ ! -f "$SRC/CSXS/manifest.xml" ]; then
  echo "NOT INSTALLED: the extension folder is not next to this script. Unzip everything first."
  exit 1
fi
if pgrep -x "Adobe Premiere Pro 2025" >/dev/null 2>&1 || pgrep -f "Adobe Premiere Pro.*/Contents/MacOS/Adobe Premiere Pro" >/dev/null 2>&1; then
  echo "NOT INSTALLED: Premiere Pro is running. Quit it, then run this again."
  exit 1
fi
rm -rf "$DEST"
mkdir -p "$(dirname "$DEST")" && cp -R "$SRC" "$DEST"
if [ ! -f "$DEST/CSXS/manifest.xml" ]; then
  echo "NOT INSTALLED: copying the extension failed."
  exit 1
fi
# Let Premiere load extensions that are not signed through Adobe (this one is not).
for v in 9 10 11 12 13; do defaults write "com.adobe.CSXS.$v" PlayerDebugMode 1; done
echo
echo "INSTALLED: ${name}"
echo
echo "Start Premiere Pro, then open  Window > Extensions > ${name}"
echo "The toolbar strip is  Window > Extensions > ${name} Toolbar"
`;

const cepInstructions = (m, id) => `${m.name} ${m.version} for Adobe Premiere Pro (extension)
${"=".repeat(`${m.name} ${m.version} for Adobe Premiere Pro (extension)`.length)}

This is the version for Premiere Pro 25.5 and older (tested target: 25.2), which
cannot load the newer kind of plugin. It also runs on newer Premiere versions.
It does not need the Creative Cloud app.

Install (Windows)
  1. Extract the whole zip and close Premiere Pro.
  2. Double-click "Install (Windows).bat". It prints INSTALLED or NOT INSTALLED
     with the reason.
  3. Start Premiere Pro > Window > Extensions > ${m.name}.
     The toolbar strip is Window > Extensions > ${m.name} Toolbar; dock it by
     the timeline.

Install (macOS)
  Right-click "Install (macOS).command" > Open, then start Premiere Pro.

What the installer does
  - Copies the "extension" folder to your user profile:
      Windows  %APPDATA%\\Adobe\\CEP\\extensions\\${id}
      macOS    ~/Library/Application Support/Adobe/CEP/extensions/${id}
  - Turns on Adobe's "PlayerDebugMode" setting for your user account. Premiere
    only loads extensions signed through Adobe unless this is on, and this
    extension is not signed. The setting applies to every unsigned extension.
  It needs no administrator rights.

Good to know
  - API keys are kept in a file in your user profile that only your account
    can read. Older Premiere versions have no encrypted storage for plugins.
  - Open the main panel before using the toolbar strip: the strip mirrors it.
  - First run: Settings > Run Premiere self-test checks every Premiere feature
    the plugin uses and saves diagnostics.json in your story folder.

Update
  Run the installer from the newer zip. Stories and settings are kept.

Uninstall
  "Uninstall (Windows).bat", or delete the folder above.
`;

/* ---------- build ---------- */

function build(outDir = path.join(ROOT, "release")) {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  checkManifest(manifest);
  const slug = manifest.name.replace(/\s+/g, "-");

  // UXP plugin: Premiere 25.6 and newer.
  const files = runtimeFiles();
  const ccxName = `${manifest.id}_${HOST_SUFFIX[manifest.host.app]}.ccx`;
  const ccx = zip(files.map((name) => ({ name, data: fs.readFileSync(path.join(ROOT, name)) })));
  const bundleName = `${slug}-${manifest.version}-Premiere-25.6-and-newer.zip`;
  const bundle = zip([
    { name: ccxName, data: ccx, store: true },
    { name: "Install (macOS).command", data: Buffer.from(macScript(ccxName, manifest.name)), mode: 0o755 },
    { name: "Install (Windows).bat", data: Buffer.from(winScript(ccxName, manifest.name)) },
    { name: "Install without Creative Cloud (Windows).bat", data: Buffer.from(manualBat(manifest.name, false)) },
    { name: "Uninstall (Windows).bat", data: Buffer.from(manualBat(manifest.name, true)) },
    { name: "manual-install.ps1", data: Buffer.from(fs.readFileSync(path.join(__dirname, "manual-install.ps1"), "utf8").replace(/\r?\n/g, "\r\n")) },
    { name: "READ ME.txt", data: Buffer.from(instructions(manifest, ccxName).replace(/\n/g, "\r\n")) },
  ]);

  // CEP extension: Premiere 25.5 and older.
  const cepXml = fs.readFileSync(path.join(ROOT, "CSXS", "manifest.xml"), "utf8");
  const cepId = checkCepManifest(cepXml, manifest.version);
  const shown = require(path.join(ROOT, "lib", "version.js")).VERSION;
  if (shown !== manifest.version) throw new Error(`lib/version.js says ${shown} but manifest.json says ${manifest.version}`);
  const cep = cepFiles();
  const cepBundleName = `${slug}-${manifest.version}-Premiere-25.5-and-older.zip`;
  const cepBundle = zip([
    ...cep.map((name) => ({ name: `extension/${name}`, data: fs.readFileSync(path.join(ROOT, name)) })),
    { name: "Install (Windows).bat", data: Buffer.from(cepWinInstall(cepId, manifest.name)) },
    { name: "Uninstall (Windows).bat", data: Buffer.from(cepWinUninstall(cepId, manifest.name)) },
    { name: "Install (macOS).command", data: Buffer.from(cepMacInstall(cepId, manifest.name)), mode: 0o755 },
    { name: "READ ME.txt", data: Buffer.from(cepInstructions(manifest, cepId).replace(/\n/g, "\r\n")) },
    ...scriptFormatFiles(),
    // A read-only check of the PC: network, firewall, Premiere's NDI output, the plugin's local services.
    { name: "Diagnose (Windows).bat", data: Buffer.from(crlf(fs.readFileSync(path.join(ROOT, "tools", "diagnose.bat"), "utf8"))) },
    { name: "diagnose.ps1", data: Buffer.from(crlf(fs.readFileSync(path.join(ROOT, "tools", "diagnose.ps1"), "utf8"))) },
  ]);

  fs.mkdirSync(outDir, { recursive: true });
  for (const old of fs.readdirSync(outDir)) if (/\.(ccx|zip)$/.test(old)) fs.unlinkSync(path.join(outDir, old));
  fs.writeFileSync(path.join(outDir, ccxName), ccx);
  fs.writeFileSync(path.join(outDir, bundleName), bundle);
  fs.writeFileSync(path.join(outDir, cepBundleName), cepBundle);
  return {
    outDir, ccxName, bundleName, files, ccxBytes: ccx.length, bundleBytes: bundle.length, manifest,
    cepBundleName, cepFiles: cep, cepBytes: cepBundle.length, cepId,
  };
}

if (require.main === module) {
  try {
    const r = build(process.argv[2] ? path.resolve(process.argv[2]) : undefined);
    console.log(`${r.manifest.name} ${r.manifest.version}`);
    console.log(`  ${path.join(r.outDir, r.ccxName)}  (${(r.ccxBytes / 1024).toFixed(0)} KB, ${r.files.length} files)`);
    console.log(`  ${path.join(r.outDir, r.bundleName)}  (${(r.bundleBytes / 1024).toFixed(0)} KB: .ccx + install scripts + READ ME)`);
    console.log(`  ${path.join(r.outDir, r.cepBundleName)}  (${(r.cepBytes / 1024).toFixed(0)} KB: extension folder, ${r.cepFiles.length} files, + install scripts + READ ME)`);
  } catch (e) {
    console.error(`Packaging failed: ${e.message}`);
    process.exit(1);
  }
}

module.exports = { build, zip, runtimeFiles, checkManifest, cepFiles, checkCepManifest, scriptFormatFiles };
