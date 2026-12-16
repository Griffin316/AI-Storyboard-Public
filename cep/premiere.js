/* Premiere bridge for the CEP panel. Same interface as lib/premiere.js (the UXP bridge), but every
 * Premiere operation runs in ExtendScript (cep/host.jsx) through evalScript. Works on Premiere
 * versions that predate UXP plugin support (before 25.6), and later ones too. */

const { planTimeline, sequenceSize } = require("../lib/pipeline.js");
const { sleep } = require("../lib/util.js");
const { presetRoots, findPresets } = require("../lib/render.js");
const cep = require("./cep.js");

const noop = () => {};
const BIN_NAMES = { audio: "Audio", images: "Images", video: "Video", cards: "Placeholders", score: "Score", publish: "Publish", selftest: "Self-test" };
const norm = (p) => String(p || "").replace(/\\/g, "/").toLowerCase();

/** JSON that is also a safe ExtendScript (ES3) literal: ASCII only, no raw line separators. */
function literal(value) {
  return JSON.stringify(value === undefined ? null : value).replace(/[\u007f-￿]/g, (c) => "\\u" + ("0000" + c.charCodeAt(0).toString(16)).slice(-4));
}

/** Call a function in cep/host.jsx. Rejects with Premiere's error message. */
async function call(name, args) {
  const raw = await cep.evalScript(`$._aisb.call(${literal(name)}, ${literal(args || {})})`);
  if (raw === "EvalScript error." || raw == null || raw === "undefined") {
    throw new Error(`Premiere's scripting host did not answer “${name}” (is the plugin's host script loaded? Restart Premiere).`);
  }
  let res;
  try { res = JSON.parse(raw); } catch { throw new Error(`Unreadable reply from Premiere for “${name}”: ${String(raw).slice(0, 200)}`); }
  if (!res.ok) throw new Error(res.error || `“${name}” failed`);
  return res.value;
}

const rootBins = (config, title) => [config.premiere.binName, title || "Story"];

async function activeProject() {
  return call("info");
}

/** { name, path } of the project file that is open ("" when none is). */
async function projectInfo() {
  return call("projectInfo");
}

/**
 * Import files (paths relative to the story folder) into bins under
 * <binName>/<story title>/<Audio|Images|Video|Placeholders>. Already-imported files are reused.
 * Returns Map(relPath → absolute path) of the files now in the project.
 */
async function importMedia({ io, config, title, files, log = noop }) {
  const rels = [...new Set(files)];
  const byFolder = {};
  for (const rel of rels) (byFolder[rel.split("/")[0]] = byFolder[rel.split("/")[0]] || []).push(rel);
  const groups = Object.entries(byFolder).map(([top, list]) => ({ bin: BIN_NAMES[top] || top, audio: top === "audio" || top === "score", files: list.map((r) => io.abs(r)) }));
  const args = { root: rootBins(config, title), groups, scale: !!config.premiere.scaleToFrame };

  let res = await call("importMedia", args);
  if (res.imported) log(`Imported ${res.imported} file(s) into Premiere`);
  for (const w of res.warnings || []) log(`⚠ ${w}`);
  // Imports can land a moment after the call returns: look again without importing twice.
  for (let i = 0; i < 20 && res.missing.length; i++) {
    await sleep(400);
    res = await call("importMedia", { ...args, importMissing: false });
  }
  const missing = new Set(res.missing.map(norm));
  const result = new Map();
  for (const rel of rels) {
    if (missing.has(norm(io.abs(rel)))) log(`⚠ Premiere did not import ${rel}`);
    else result.set(rel, io.abs(rel));
  }
  return result;
}

const toHostClip = (io) => (c) => ({ file: io.abs(c.file), kind: c.kind === "audio" ? "audio" : "picture", start: c.start, duration: c.duration, track: c.track, audioTrack: c.audioTrack, ...(c.skip ? { skip: c.skip } : {}) });

async function muteVideoAudio(sequenceId, config, log) {
  const pc = config.premiere;
  if (!pc.muteVideoAudio || pc.videoAudioTrack === pc.dialogueTrack) return;
  try {
    await call("muteAudioTrack", { sequenceId, track: pc.videoAudioTrack });
  } catch (e) {
    log(`⚠ Could not mute A${pc.videoAudioTrack + 1}: ${e.message}`);
  }
}

/** How many audio tracks a sequence needs for the picture's own audio, the dialogue and the score. */
function audioTracksWanted(config) {
  const pc = config.premiere;
  return Math.max(Number(pc.videoAudioTrack) || 0, Number(pc.dialogueTrack) || 0, Number(pc.musicTrack) || 0, Number(pc.soundTrack) || 0) + 1;
}

/**
 * Import everything and lay it out on a NEW sequence: per shot the best picture available
 * (video → still → placeholder card) on V1, dialogue on A2, and a marker carrying who / where / action.
 * `score(audioTracks)` returns the score's clips for a sequence with that many audio tracks.
 */
async function assembleSequence({ project: story, io, config, name, score, log = noop }) {
  const plan = planTimeline(story, config);
  if (!plan.clips.length) throw new Error("Nothing to place yet");
  const root = rootBins(config, story.title);
  await importMedia({ io, config, title: story.title, files: plan.clips.map((c) => c.file), log });

  const seqName = name || `${story.title || config.premiere.sequenceName} – Animatic`;
  log(`Creating sequence “${seqName}”…`);
  // The sequence takes its format from one clip: prefer a video (right size and frame rate), else a picture.
  const first = plan.clips.find((c) => c.kind === "video") || plan.clips.find((c) => c.kind !== "audio");
  if (!first) throw new Error("There is no picture to build the sequence from yet (sync once before generating voices only)");
  const seq = await call("createSequence", {
    name: seqName, root, firstFile: io.abs(first.file),
    ...sequenceSize(config), // the video's size, or larger while clips are upscaled
    fps: config.video.fps,
    // Extra tracks are only asked for when there is a score to put on them.
    audioTracks: score && ((story.score && story.score.cues) || []).some((c) => c.audio && !c.muted) ? audioTracksWanted(config) : 0,
  });
  for (const w of seq.warnings) log(`⚠ ${w}. Set it under Sequence → Sequence Settings.`);

  // The score is mixed for the tracks the sequence really has (music and sound share one when a track is missing).
  const scoreClips = score ? await score(seq.audioTracks) : [];
  if (scoreClips.length) {
    await importMedia({ io, config, title: story.title, files: scoreClips.map((c) => c.file), log });
    // Placed first: where a sequence lacks a track and clips share one, the picture ends up on top.
    plan.clips.unshift(...scoreClips);
  }

  const placed = await call("placeClips", { sequenceId: seq.id, root, clips: plan.clips.map(toHostClip(io)) });
  for (const w of placed.warnings) log(`⚠ ${w}`);
  if (config.premiere.addMarkers) {
    try {
      const m = await call("addMarkers", { sequenceId: seq.id, markers: plan.markers });
      for (const w of m.warnings) log(`⚠ ${w}`);
    } catch (e) {
      log(`⚠ Markers skipped: ${e.message}`);
    }
  }
  await muteVideoAudio(seq.id, config, log);

  const count = (k) => plan.clips.filter((c) => c.kind === k).length;
  log(`“${seq.name}”: ${plan.total.toFixed(1)}s, ${count("audio") - scoreClips.filter((c) => c.kind === "audio").length} voice clip(s), ${count("video")} video, ${count("still")} still, ${count("card")} placeholder(s)${scoreClips.some((c) => c.kind === "audio") ? `, ${scoreClips.filter((c) => c.kind === "audio").length} score clip(s)` : ""}.`);
  if (placed.placed < plan.clips.length) log(`⚠ ${plan.clips.length - placed.placed} clip(s) could not be placed`);
  return { plan, name: seq.name, guid: seq.id };
}

/** Every clip on the active sequence: { name, guid, audioTracks, items: [{ kind, track, path, start, end }] }. */
async function readSequence() {
  const r = await call("readSequence");
  return { name: r.name, guid: r.id, audioTracks: r.audioTracks || 0, items: r.items };
}

/**
 * Apply cut.planFill() ops to the locked sequence (which must be the active one), in place.
 * `score(read)` is given the sequence as read (its tracks and clips) and returns { ops, removals }:
 * the score clips to place and the ones to take out.
 */
async function fillSequence({ story, io, config, ops, score, log = noop }) {
  if (!ops.length && !score) return 0;
  const read = await readSequence();
  const cut = story.cut;
  if (cut && ((cut.guid && read.guid && cut.guid !== read.guid) || (!cut.guid && cut.name !== read.name))) {
    throw new Error(`The locked cut is “${cut.name}”, but “${read.name}” is open. Open the locked sequence, or read the cut again.`);
  }
  const sc = score ? await score(read) : { ops: [], removals: [] };
  const all = [...ops, ...sc.ops];
  if (!all.length && !sc.removals.length) return 0;
  await importMedia({ io, config, title: story.title, files: all.map((o) => o.file), log });
  const res = await call("placeClips", {
    sequenceId: read.guid, root: rootBins(config, story.title),
    clips: all.map(toHostClip(io)),
    remove: [...ops.filter((o) => o.replace).map((o) => ({ track: o.track, start: o.start })), ...sc.removals],
  });
  for (const w of res.warnings) log(`⚠ ${w}`);
  await muteVideoAudio(read.guid, config, log);
  return res.placed;
}

/** Premiere's export presets installed on this computer: [{ name, path, h264 }]. */
async function exportPresets() {
  const fs = require("fs");
  const path = require("path");
  let places = { app: "", documents: "" };
  try { places = await call("places"); } catch { /* the other clues below still apply */ }
  const win = process.platform === "win32";
  let adobeFolders = [];
  try { adobeFolders = fs.readdirSync(win ? path.join(process.env.ProgramFiles || "C:\\Program Files", "Adobe") : "/Applications"); } catch { adobeFolders = []; }
  // Where Premiere is: CEP names its program file, ExtendScript its folder, and the panel's own engine runs from inside it.
  const up = (p, n) => { let out = p; for (let i = 0; i < n && out; i++) out = path.dirname(out); return out; };
  const exe = cep.systemPath("hostApplication");
  const appPaths = [places.app, exe && up(exe, 1), exe && up(exe, 3), process.execPath && up(process.execPath, 2)].filter(Boolean);
  const roots = presetRoots({ platform: process.platform, appPaths, programFiles: process.env.ProgramFiles, documents: places.documents || cep.systemPath("myDocuments"), adobeFolders });
  return findPresets({ list: (dir) => fs.readdirSync(dir, { withFileTypes: true }).map((d) => ({ name: d.name, dir: d.isDirectory() })) }, roots);
}

/**
 * Export the sequence that is open in the Timeline to `output` (an absolute path) with a preset file.
 * Premiere is busy until it is done. Returns { name, id, width, height, seconds } of the sequence.
 */
async function exportSequence({ output, preset, intro = [], config, title, log = noop }) {
  if (!intro.length) return call("exportSequence", { sequenceId: "", output, preset });
  // Clips that go before the film are imported first; the host puts them at the start of a copy of the sequence.
  const root = rootBins(config, title);
  const args = { root, groups: [{ bin: "Intro", files: intro }], scale: !!config.premiere.scaleToFrame };
  let res = await call("importMedia", args);
  for (let i = 0; i < 20 && res.missing.length; i++) {
    await sleep(400);
    res = await call("importMedia", { ...args, importMissing: false });
  }
  if (res.missing.length) throw new Error(`Premiere did not import ${res.missing.join(", ")}. Is the file still there, and is it a video Premiere can read?`);
  const out = await call("exportSequence", { sequenceId: "", output, preset, intro, root });
  if (out.left) log(`⚠ The copy of the sequence that was made for the export (“${out.left}”) could not be removed: delete it in the Project panel.`);
  return out;
}

/** The sequence that is open in the Timeline: { name, id, width, height }, or null. */
async function activeSequence() {
  return call("activeSequence");
}

/** Save the open project; its file, or "" for a project that has never been saved. */
async function saveProject() {
  return call("saveProject");
}

/** Close Premiere. */
async function quitApp() {
  return call("quit");
}

/** Media paths of the clips selected in the active sequence: [{ path, start }]. */
async function selectedClips() {
  return call("selectedClips");
}

/** ExtendScript has no cheap selection event for panels: the caller polls instead. */
function onSelectionChanged() {
  return null;
}

async function previewFile(absPath) {
  await call("preview", { path: absPath });
}

/** Open a clip in the Source Monitor with an in and out marked (to change them there). */
async function markInOut({ path: absPath, in: inS = 0, out: outS = 0, config, title }) {
  await call("markInOut", { path: absPath, in: Number(inS) || 0, out: Number(outS) || 0, root: rootBins(config, title) });
}

/** The in and out marked on a clip in Premiere: { in, out } in seconds. */
async function readInOut({ path: absPath, config, title }) {
  return call("readInOut", { path: absPath, root: rootBins(config, title) });
}

async function goTo(seconds) {
  await call("goTo", { seconds });
}

/**
 * Exercise every Premiere call the plugin relies on, on a scratch sequence, and report each step.
 * media = { still, audio }: story-folder-relative files that already exist on disk.
 */
async function selfTest({ io, config, media, log = noop }) {
  const results = [];
  const run = async (step, fn) => {
    try {
      const detail = await fn();
      results.push({ step, ok: true, detail: detail === undefined ? "" : String(detail) });
      log(`✓ ${step}${detail === undefined ? "" : `: ${detail}`}`);
    } catch (e) {
      results.push({ step, ok: false, detail: e.message || String(e) });
      log(`✖ ${step}: ${e.message || e}`);
    }
  };
  const root = rootBins(config, "Self-test");
  const need = (v, what) => { if (!v) throw new Error(`skipped: ${what} unavailable`); return v; };
  let seq = null;
  const { width, height } = sequenceSize(config);

  await run("Scripting host", async () => {
    const i = await call("info");
    return `Premiere ${i.version}, project ${i.project}, create-from-clips ${i.canCreateFromClips ? "yes" : "no"}`;
  });
  await run("Create bins + import", async () => {
    const items = await importMedia({ io, config, title: "Self-test", files: [media.still, media.audio], log });
    if (items.size !== 2) throw new Error(`imported ${items.size} of 2 files`);
    return "2 files";
  });
  await run("Create sequence", async () => {
    seq = await call("createSequence", { name: `AI Storyboard self-test ${new Date().toTimeString().slice(0, 8)}`, root, firstFile: io.abs(media.still), width, height, fps: config.video.fps });
    return `${seq.name} (${seq.videoTracks} video / ${seq.audioTracks} audio tracks)`;
  });
  await run("Sequence size + frame rate", async () => {
    need(seq, "sequence");
    if (seq.warnings.length) throw new Error(seq.warnings.join("; "));
    if (seq.width !== width || seq.height !== height) throw new Error(`sequence is ${seq.width}×${seq.height}, expected ${width}×${height}`);
    return `${seq.width}×${seq.height}`;
  });
  await run("Place still + audio", async () => {
    const res = await call("placeClips", { sequenceId: need(seq, "sequence").id, root, clips: [
      { file: io.abs(media.still), kind: "picture", start: 0, duration: 2, track: config.premiere.videoTrack, audioTrack: config.premiere.videoAudioTrack },
      { file: io.abs(media.audio), kind: "audio", start: 0.25, duration: 1, track: config.premiere.dialogueTrack },
    ] });
    if (res.warnings.length) throw new Error(res.warnings.join("; "));
    if (res.placed !== 2) throw new Error(`placed ${res.placed} of 2 clips`);
    return "2 clips";
  });
  await run("Add marker", async () => {
    const m = await call("addMarkers", { sequenceId: need(seq, "sequence").id, markers: [{ name: "Self-test", start: 0, duration: 2, comment: "WHO / WHERE / ACTION" }] });
    if (m.warnings.length) throw new Error(m.warnings.join("; "));
    return `${m.added} marker`;
  });
  await run("Read sequence back", async () => {
    const read = await readSequence();
    const still = read.items.find((i) => i.kind === "video" && norm(i.path) === norm(io.abs(media.still)));
    const audio = read.items.find((i) => i.kind === "audio" && norm(i.path) === norm(io.abs(media.audio)));
    if (!still || !audio) throw new Error(`found ${read.items.length} clip(s) but not the test clips (paths: ${read.items.map((i) => i.path).join(", ")})`);
    if (Math.abs(still.end - still.start - 2) > 0.1) throw new Error(`the still is ${(still.end - still.start).toFixed(2)}s long, expected 2s (clip in/out points were not honoured)`);
    return `still ${still.start.toFixed(2)}–${still.end.toFixed(2)}s on V${still.track + 1}, audio at ${audio.start.toFixed(2)}s on A${audio.track + 1}`;
  });
  await run("Timeline selection", async () => `${(await selectedClips()).length} selected`);
  await run("Mute video-audio track", async () => {
    const warnings = [];
    await muteVideoAudio(need(seq, "sequence").id, config, (m) => warnings.push(m));
    if (warnings.length) throw new Error(warnings.join("; "));
  });
  await run("Source Monitor preview", () => previewFile(io.abs(media.audio)));
  return results;
}

module.exports = {
  call, literal, importMedia, assembleSequence, activeProject, projectInfo, readSequence, fillSequence,
  selectedClips, onSelectionChanged, previewFile, markInOut, readInOut, goTo, selfTest, exportPresets, exportSequence, activeSequence, saveProject, quitApp,
};
