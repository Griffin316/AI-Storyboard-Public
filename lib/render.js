/* Rendering the film for YouTube: which of Premiere's export presets to use, and where they are.
 *
 * Premiere exports with a preset file (.epr). It ships its own ("YouTube 2160p 4K Ultra HD",
 * "Match Source - Adaptive High Bitrate"...) in a folder of the application, and that is what is
 * used: nothing has to be set up. The plugin only finds the right one.
 *
 * Why 4K by default, for a film that was made smaller: YouTube gives a video its better compression
 * (VP9/AV1, at a higher bitrate) from 1440p upwards, and the plain one below. The same film looks
 * clearly better on YouTube when it was uploaded at 2160p, even though no detail was added. */

const SIZES = {
  2160: { label: "4K (2160p)", about: "YouTube's best quality: recommended", height: 2160 },
  1080: { label: "Full HD (1080p)", about: "smaller file, plainer compression on YouTube", height: 1080 },
  source: { label: "Same size as the sequence", about: "no scaling", height: 0 },
};

/* The H.264 presets live in a folder named after the exporter ("NICK" + "H264" in hex). */
const H264 = /4e49434b_48323634/i;

/* What to look for, best first, by the preset file's name. */
const WANTED = {
  2160: [/youtube.*(2160|4k)/i, /high quality.*(2160|4k)/i, /(^|[^0-9])(2160p?|4k)([^0-9]|$)/i],
  1080: [/youtube.*1080/i, /high quality.*1080/i, /(^|[^0-9])1080p?([^0-9]|$)/i],
  source: [/match source.*adaptive high/i, /match source.*high bitrate/i, /match source.*high/i, /match source/i],
};
// Presets for other sites, other codecs or special cases are not what a YouTube upload wants.
const NOT = /hevc|h\.?265|prores|dnx|vr\b|360|stereoscopic|monoscopic|hdr|hlg|pq\b|facebook|twitter|vimeo|tiktok|instagram|mobile|interlaced|\d+i\b|proxy|audio only/i;

/**
 * The folders that can hold preset files, likeliest first.
 * `appPaths` are the folders Premiere itself may be in (as far as the host tells); `adobeFolders` the names of
 * the folders where Adobe applications are installed.
 * @param {{ platform?: string, appPaths?: string[], programFiles?: string, documents?: string, adobeFolders?: string[] }} [where]
 */
function presetRoots({ platform, appPaths = [], programFiles = "", documents = "", adobeFolders = [] } = {}) {
  const win = platform === "win32";
  const sep = win ? "\\" : "/";
  const join = (...parts) => parts.filter(Boolean).map((p, i) => (i ? String(p).replace(/^[\\/]+/, "") : String(p)).replace(/[\\/]+$/, "")).join(sep);
  const out = [];
  for (const app of appPaths.map((p) => String(p || "").replace(/[\\/]+$/, "")).filter(Boolean)) {
    out.push(join(app, "MediaIO", "systempresets"));
    out.push(join(app, "Contents", "MediaIO", "systempresets")); // macOS: inside the .app
  }
  // Media Encoder and other Premiere versions installed beside it carry the same presets.
  const base = win ? join(programFiles || "C:\\Program Files", "Adobe") : "/Applications";
  for (const name of adobeFolders.filter((n) => /Adobe (Premiere Pro|Media Encoder)/i.test(n)).sort().reverse()) {
    if (win) out.push(join(base, name, "MediaIO", "systempresets"));
    else out.push(join(base, name, `${name}.app`, "Contents", "MediaIO", "systempresets"));
  }
  // Presets the user saved themselves.
  if (documents) out.push(join(documents, "Adobe", "Adobe Media Encoder"));
  return [...new Set(out)];
}

/**
 * Every .epr under the given folders: [{ name, path, h264 }]. `fs` = { list(dir) → [{ name, dir }] } (a
 * folder that is not there gives an empty list).
 */
async function findPresets(fs, roots, { depth = 4, limit = 4000 } = {}) {
  const out = [];
  const seen = new Set();
  const walk = async (dir, left) => {
    if (out.length >= limit) return;
    let entries = [];
    try { entries = (await fs.list(dir)) || []; } catch { entries = []; }
    for (const e of entries) {
      const full = dir + (dir.includes("\\") && !dir.includes("/") ? "\\" : "/") + e.name;
      if (e.dir) { if (left > 0) await walk(full, left - 1); } else if (/\.epr$/i.test(e.name) && !seen.has(full.toLowerCase())) {
        seen.add(full.toLowerCase());
        out.push({ name: e.name.replace(/\.epr$/i, ""), path: full, h264: H264.test(full) });
      }
    }
  };
  for (const root of roots) await walk(root, depth);
  return out;
}

/** The preset to use for a size ("2160" | "1080" | "source"): the best match by name, H.264 first. Null when none fits. */
function pickPreset(presets, size) {
  const want = WANTED[size] || WANTED[2160];
  const usable = presets.filter((p) => !NOT.test(p.name));
  for (const pool of [usable.filter((p) => p.h264), usable]) {
    for (const re of want) {
      const hit = pool.filter((p) => re.test(p.name)).sort((a, b) => a.name.length - b.name.length)[0];
      if (hit) return hit;
    }
  }
  return null;
}

/** The file a render goes to: publish/<title> vN.mp4 in the story folder. */
function renderFile(project, version, what = "") {
  const name = String(project.title || "Film").replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "Film";
  return `publish/${name}${what ? ` ${what}` : ""} v${version}.mp4`;
}

const megabytes = (bytes) => (bytes >= 1073741824 ? `${(bytes / 1073741824).toFixed(2)} GB` : `${Math.max(1, Math.round(bytes / 1048576))} MB`);

module.exports = { SIZES, presetRoots, findPresets, pickPreset, renderFile, megabytes };
