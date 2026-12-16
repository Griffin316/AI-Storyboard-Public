/* UXP storage: project folder I/O, plugin config, API-key secrets, file pickers. */

const { storage } = require("uxp");
const { localFileSystem: lfs, formats } = storage;
const { toBytes } = require("./util.js");

const FOLDER_TOKEN_KEY = "aistoryboard.projectFolderToken";

function sepOf(nativePath) {
  return nativePath.includes("\\") && !nativePath.includes("/") ? "\\" : "/";
}

function folderIO(root) {
  const sep = sepOf(root.nativePath);

  async function dirFor(rel, create) {
    const parts = rel.split("/").filter(Boolean);
    const name = parts.pop();
    let dir = root;
    for (const p of parts) {
      let next = null;
      try { next = await dir.getEntry(p); } catch { next = null; }
      if (!next) {
        if (!create) throw new Error(`Missing folder ${p} in ${rel}`);
        next = await dir.createFolder(p);
      }
      dir = next;
    }
    return { dir, name };
  }

  return {
    root,
    rootPath: root.nativePath,
    abs(rel) {
      return root.nativePath.replace(/[\\/]+$/, "") + sep + rel.split("/").join(sep);
    },
    async writeBytes(rel, data) {
      const { dir, name } = await dirFor(rel, true);
      const file = await dir.createFile(name, { overwrite: true });
      const u8 = toBytes(data);
      await file.write(u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength), { format: formats.binary });
    },
    async readBytes(rel) {
      const { dir, name } = await dirFor(rel, false);
      const file = await dir.getEntry(name);
      return new Uint8Array(await file.read({ format: formats.binary }));
    },
    async writeText(rel, text) {
      const { dir, name } = await dirFor(rel, true);
      const file = await dir.createFile(name, { overwrite: true });
      await file.write(text, { format: formats.utf8 });
    },
    async readText(rel) {
      const { dir, name } = await dirFor(rel, false);
      const file = await dir.getEntry(name);
      return file.read({ format: formats.utf8 });
    },
    async exists(rel) {
      try {
        const { dir, name } = await dirFor(rel, false);
        await dir.getEntry(name);
        return true;
      } catch {
        return false;
      }
    },
  };
}

async function pickProjectFolder() {
  const folder = await lfs.getFolder();
  if (!folder) return null;
  try {
    localStorage.setItem(FOLDER_TOKEN_KEY, await lfs.createPersistentToken(folder));
  } catch { /* token persistence is best-effort */ }
  return folderIO(folder);
}

async function restoreProjectFolder() {
  try {
    const token = localStorage.getItem(FOLDER_TOKEN_KEY);
    if (!token) return null;
    const folder = await lfs.getEntryForPersistentToken(token);
    return folder ? folderIO(folder) : null;
  } catch {
    return null;
  }
}

/* A story folder for each Premiere project file. A UXP plugin can only open folders the user has
 * chosen, so the pair is a saved permission (a token) per project file; a project without one asks
 * for its folder once. */
const PROJECT_TOKENS_KEY = "aistoryboard.projectFolderTokens";
const projectKey = (projectPath) => String(projectPath || "").replace(/\\/g, "/").toLowerCase();
const projectTokens = () => { try { return JSON.parse(localStorage.getItem(PROJECT_TOKENS_KEY) || "null"); } catch { return null; } };

function knowsProjects() {
  return !!projectTokens();
}

async function folderForProject(projectPath) {
  try {
    const token = (projectTokens() || {})[projectKey(projectPath)];
    const folder = token ? await lfs.getEntryForPersistentToken(token) : null;
    return folder ? folderIO(folder) : null;
  } catch {
    return null;
  }
}

async function linkProject(projectPath, folder) {
  try {
    const token = await lfs.createPersistentToken(folder.root);
    const all = { ...(projectTokens() || {}) };
    if (projectPath) all[projectKey(projectPath)] = token;
    localStorage.setItem(PROJECT_TOKENS_KEY, JSON.stringify(all));
    localStorage.setItem(FOLDER_TOKEN_KEY, token);
  } catch { /* token persistence is best-effort */ }
}

/** Open-file dialog; returns { name, bytes } or null. */
async function pickFileBytes(types) {
  const file = await lfs.getFileForOpening({ types });
  if (!file) return null;
  return { name: file.name, bytes: new Uint8Array(await file.read({ format: formats.binary })) };
}

async function pickFileText(types) {
  const file = await lfs.getFileForOpening({ types });
  if (!file) return null;
  return { name: file.name, text: await file.read({ format: formats.utf8 }) };
}

/* ---- plugin config (lives in the plugin's data folder, shared by all projects) ---- */

async function loadConfigJson() {
  try {
    const data = await lfs.getDataFolder();
    const file = await data.getEntry("config.json");
    return JSON.parse(await file.read({ format: formats.utf8 }));
  } catch {
    return null;
  }
}

async function saveConfigJson(config) {
  const data = await lfs.getDataFolder();
  const file = await data.createFile("config.json", { overwrite: true });
  await file.write(JSON.stringify(config, null, 2), { format: formats.utf8 });
}

/* ---- secrets: UXP secure storage, falling back to localStorage if unavailable ---- */

const secure = storage.secureStorage;
let warnedFallback = false;

async function getSecret(name) {
  if (!name) return "";
  try {
    if (secure) {
      const v = await secure.getItem(`aistoryboard.${name}`);
      if (v == null) return "";
      return typeof v === "string" ? v : String.fromCharCode.apply(null, Array.from(v));
    }
  } catch { /* fall through */ }
  return localStorage.getItem(`aistoryboard.secret.${name}`) || "";
}

async function setSecret(name, value, log = () => {}) {
  try {
    if (secure) {
      if (value) await secure.setItem(`aistoryboard.${name}`, value);
      else await secure.removeItem(`aistoryboard.${name}`);
      return;
    }
  } catch { /* fall through */ }
  if (!warnedFallback) {
    log("⚠ Secure storage unavailable; API keys are kept in plugin localStorage instead.");
    warnedFallback = true;
  }
  if (value) localStorage.setItem(`aistoryboard.secret.${name}`, value);
  else localStorage.removeItem(`aistoryboard.secret.${name}`);
}

/** Choose a file and get its path (for files too large to read whole, like a video). */
async function pickFilePath(types) {
  const file = await lfs.getFileForOpening({ types });
  return file && file.nativePath ? file.nativePath : null;
}

// UXP has an fs module of its own (a part of Node's). It is loaded by name at run time, and only here.
const load = require;
const nodeFs = () => { try { return load("fs"); } catch { return null; } };

/** The size of a file in bytes; 0 when it is not there. */
async function fileSize(absPath) {
  const fs = nodeFs();
  try { const s = await fs.lstat(absPath); return s && s.isFile() ? s.size : 0; } catch { return 0; }
}

/**
 * A file as a source of bytes read piece by piece: { name, path, size, read(start, length), close() }.
 * Where this host cannot read by position, the file is read once and handed out in slices.
 */
async function fileSource(absPath) {
  const fs = nodeFs();
  if (!fs) throw new Error("This host cannot read files by path");
  const stat = await fs.lstat(absPath);
  let fd = null, whole = null;
  try { fd = await fs.open(absPath, "r"); } catch { fd = null; }
  return {
    name: String(absPath).split(/[\\/]/).pop(), path: absPath, size: stat.size,
    async read(start, length) {
      if (fd != null) {
        try {
          const r = await fs.read(fd, new ArrayBuffer(length), 0, length, start);
          return new Uint8Array(r.buffer, 0, r.bytesRead);
        } catch { fd = null; }
      }
      if (!whole) whole = toBytes(await fs.readFile(absPath));
      return whole.subarray(start, start + length);
    },
    async close() { whole = null; if (fd != null) { try { await fs.close(fd); } catch { /* already closed */ } } },
  };
}

module.exports = {
  pickProjectFolder, restoreProjectFolder, pickFileBytes, pickFileText, pickFilePath, fileSize, fileSource,
  knowsProjects, folderForProject, linkProject,
  loadConfigJson, saveConfigJson, getSecret, setSecret,
};
