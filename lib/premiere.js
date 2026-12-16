// @ts-check
/* Premiere Pro bridge (UXP "premierepro" module, Premiere 25.6+).
 * Written against Adobe's published type definitions (@adobe/premierepro) and type-checked with
 * `npm run typecheck`. All edits go through lockedAccess + executeTransaction, so each step is one undo. */

const { planTimeline, sequenceSize } = require("./pipeline.js");
const { presetRoots, findPresets } = require("./render.js");

/** @typedef {import("@adobe/premierepro").premierepro} PPro */
/** @typedef {import("@adobe/premierepro").Project} Project */
/** @typedef {import("@adobe/premierepro").Sequence} Sequence */
/** @typedef {import("@adobe/premierepro").FolderItem} FolderItem */
/** @typedef {import("@adobe/premierepro").ProjectItem} ProjectItem */
/** @typedef {import("@adobe/premierepro").ClipProjectItem} ClipProjectItem */
/** @typedef {import("@adobe/premierepro").Action} Action */
/** @typedef {import("@adobe/premierepro").VideoClipTrackItem | import("@adobe/premierepro").AudioClipTrackItem} TrackItem */
/** @typedef {{ kind: string, file: string, start: number, duration: number, track: number, audioTrack?: number, replace?: boolean, skip?: number }} Clip */
/** @typedef {{ abs(rel: string): string }} IO */

/** @type {PPro | null} */
let ppro = null;
/** @returns {PPro} */
function api() {
  if (!ppro) ppro = require("premierepro");
  return ppro;
}

const noop = (/** @type {string} */ _msg) => {};

async function activeProject() {
  const project = await api().Project.getActiveProject();
  if (!project) throw new Error("Open a Premiere project first");
  return project;
}

/** { name, path } of the project file that is open ("" when none is). */
async function projectInfo() {
  const project = await api().Project.getActiveProject();
  return { name: project ? String(project.name || "") : "", path: project ? String(project.path || "") : "" };
}

/**
 * Run actions as one undoable transaction. Actions must be created inside the lock, so callers
 * pass a factory. Returns how many actions were added.
 * @param {Project} project @param {string} label @param {() => Array<Action | null | undefined>} makeActions
 */
function transact(project, label, makeActions) {
  const state = { ok: /** @type {boolean} */ (true), count: 0, failure: /** @type {unknown} */ (null) };
  project.lockedAccess(() => {
    try {
      state.ok = project.executeTransaction((compound) => {
        for (const a of makeActions()) {
          if (a) { compound.addAction(a); state.count++; }
        }
      }, label);
    } catch (e) {
      state.failure = e;
    }
  });
  const { failure } = state;
  if (failure) throw new Error(`${label}: ${failure instanceof Error ? failure.message : String(failure)}`);
  if (state.count && state.ok === false) throw new Error(`Premiere refused “${label}”`);
  return state.count;
}

/** @param {number} s */
const T = (s) => api().TickTime.createWithSeconds(Math.max(0, s));
const norm = (/** @type {string} */ p) => String(p || "").replace(/\\/g, "/").toLowerCase();

/* ---------------- bins & import ---------------- */

/** @param {ProjectItem} item @returns {Promise<FolderItem | null>} */
async function asBin(item) {
  const P = api();
  const type = /** @type {any} */ (item).type;
  if (type !== undefined && type !== null) {
    // `type` exists since 25.6; the TYPE_* statics since 25.6, the Constants enum since 27.0.
    const S = /** @type {any} */ (P.ProjectItem);
    const E = P.Constants && P.Constants.ProjectItemType;
    const bins = [S && S.TYPE_BIN, S && S.TYPE_ROOT, E && E.BIN, E && E.ROOT].filter((v) => v !== undefined);
    if (bins.length) return bins.includes(type) ? P.FolderItem.cast(item) || null : null;
  }
  // Fallback: only real bins can list children.
  try {
    const f = P.FolderItem.cast(item);
    if (!f || typeof f.getItems !== "function") return null;
    await f.getItems();
    return f;
  } catch {
    return null;
  }
}

/** @param {FolderItem} parent @param {string} name */
async function childBin(parent, name) {
  for (const item of await parent.getItems()) {
    if (item.name !== name) continue;
    const bin = await asBin(item);
    if (bin) return bin;
  }
  return null;
}

/** @param {Project} project @param {FolderItem} parent @param {string} name */
async function ensureBin(project, parent, name) {
  let bin = await childBin(parent, name);
  if (bin) return bin;
  transact(project, `Create bin ${name}`, () => [parent.createBinAction(name, false)]);
  bin = await childBin(parent, name);
  if (!bin) throw new Error(`Could not create bin “${name}”`);
  return bin;
}

/** @param {Project} project @param {string[]} names */
async function ensureBinPath(project, names) {
  let bin = await project.getRootItem();
  for (const n of names) bin = await ensureBin(project, bin, n);
  return bin;
}

/** Media path of a project item, or "" for bins, sequences and offline items. @param {ProjectItem} item */
async function mediaPath(item) {
  try {
    const clip = api().ClipProjectItem.cast(item);
    return clip ? (await clip.getMediaFilePath()) || "" : "";
  } catch {
    return "";
  }
}

/** Map of normalized media path → ClipProjectItem for everything directly inside `bin`. @param {FolderItem} bin */
async function clipsByPath(bin) {
  /** @type {Map<string, ClipProjectItem>} */
  const map = new Map();
  for (const item of await bin.getItems()) {
    if (await asBin(item)) continue;
    const path = await mediaPath(item);
    if (path) map.set(norm(path), api().ClipProjectItem.cast(item));
  }
  return map;
}

const BIN_NAMES = /** @type {Record<string, string>} */ ({ audio: "Audio", images: "Images", video: "Video", cards: "Placeholders", score: "Score", publish: "Publish" });

/**
 * Import files (paths relative to the project folder) into bins under
 * <binName>/<story title>/<Audio|Images|Video|Placeholders>. Already-imported files are reused.
 * @param {{ io: IO, config: any, title: string, files: string[], log?: (msg: string) => void }} args
 * @returns {Promise<Map<string, ClipProjectItem>>} relPath → ClipProjectItem
 */
async function importMedia({ io, config, title, files, log = noop }) {
  const project = await activeProject();
  /** @type {Map<string, ClipProjectItem>} */
  const result = new Map();
  /** @type {Record<string, string[]>} */
  const byFolder = {};
  for (const rel of new Set(files)) {
    const top = rel.split("/")[0];
    (byFolder[top] = byFolder[top] || []).push(rel);
  }
  for (const [top, rels] of Object.entries(byFolder)) {
    const bin = await ensureBinPath(project, [config.premiere.binName, title || "Story", BIN_NAMES[top] || top]);
    let existing = await clipsByPath(bin);
    const missing = rels.filter((r) => !existing.has(norm(io.abs(r))));
    if (missing.length) {
      log(`Importing ${missing.length} file(s) into ${BIN_NAMES[top] || top}…`);
      const ok = await project.importFiles(missing.map((r) => io.abs(r)), true, api().ProjectItem.cast(bin), false);
      if (ok === false) log(`⚠ Premiere reported a problem importing into ${BIN_NAMES[top] || top}`);
      existing = await clipsByPath(bin);
      // importFiles resolves when the import is handed off, not when it finishes: wait for the items.
      for (let i = 0; i < 30 && missing.some((r) => !existing.has(norm(io.abs(r)))); i++) {
        await new Promise((r) => setTimeout(r, 400));
        existing = await clipsByPath(bin);
      }
      if (config.premiere.scaleToFrame && top !== "audio" && top !== "score") {
        const fresh = missing.map((r) => existing.get(norm(io.abs(r)))).filter(Boolean);
        try {
          transact(project, "Scale to frame size", () => fresh.map((c) => /** @type {ClipProjectItem} */ (c).createSetScaleToFrameSizeAction()));
        } catch (e) {
          log(`⚠ Scale to frame size skipped: ${/** @type {Error} */ (e).message}`);
        }
      }
    }
    for (const r of rels) {
      const clip = existing.get(norm(io.abs(r)));
      if (clip) result.set(r, clip);
      else log(`⚠ Premiere did not import ${r}`);
    }
  }
  return result;
}

/* ---------------- sequences ---------------- */

/** Set the sequence frame size and rate to the story's. @param {Project} project @param {Sequence} sequence @param {any} config @param {(msg: string) => void} log */
async function configureSequence(project, sequence, config, log) {
  const P = api();
  const { width, height } = sequenceSize(config); // the video's size, or larger while clips are upscaled
  try {
    const settings = await sequence.getSettings();
    const rect = await settings.getVideoFrameRect();
    rect.width = width;
    rect.height = height;
    await settings.setVideoFrameRect(rect);
    let rateNote = "";
    try {
      settings.setVideoFrameRate(P.FrameRate.createWithValue(config.video.fps)); // Premiere 26.2+
    } catch {
      rateNote = ` (frame rate needs Premiere 26.2+: set ${config.video.fps} fps under Sequence → Sequence Settings)`;
    }
    transact(project, "Set sequence size", () => [sequence.createSetSettingsAction(settings)]);
    if (rateNote) log(`⚠ Sequence size set${rateNote}`);
  } catch (e) {
    log(`⚠ Could not set the sequence to ${width}×${height} @ ${config.video.fps} fps: ${/** @type {Error} */ (e).message}. Set it under Sequence → Sequence Settings.`);
  }
}

/**
 * Overwrite clips onto a sequence. Picture clips get their source in/out set to (0, duration) first,
 * so stills, cards and trimmed videos land at exactly the planned length.
 * @param {Project} project @param {Sequence} sequence @param {Map<string, ClipProjectItem>} items
 * @param {Clip[]} clips @param {any} config @param {string} label @param {(msg: string) => void} log
 */
function placeClips(project, sequence, items, clips, config, label, log) {
  const P = api();
  const pictures = clips.filter((c) => c.kind !== "audio" && items.has(c.file));
  // One in/out per project item per pass: place clips of the same file with different lengths separately.
  /** @type {Clip[][]} */
  const passes = [];
  for (const c of [...clips.filter((x) => x.kind === "audio"), ...pictures]) {
    // (A clip of a trimmed shot has an in-point of its own: skip. An audio clip with one is set like a picture.)
    const inOut = (x) => x.kind !== "audio" || !!x.skip;
    let pass = passes.find((p) => !p.some((x) => inOut(x) && inOut(c) && x.file === c.file && (Math.abs(x.duration - c.duration) > 1e-3 || Math.abs((x.skip || 0) - (c.skip || 0)) > 1e-3)));
    if (!pass) passes.push((pass = []));
    pass.push(c);
  }
  let placed = 0;
  const editor = P.SequenceEditor.getEditor(sequence);
  for (const pass of passes) {
    try {
      transact(project, "Set clip lengths", () => pass.filter((c) => (c.kind !== "audio" || c.skip) && items.has(c.file)).map((c) =>
        /** @type {ClipProjectItem} */ (items.get(c.file)).createSetInOutPointsAction(T(c.skip || 0), T((c.skip || 0) + c.duration))));
    } catch (e) {
      log(`⚠ Could not set clip lengths: ${/** @type {Error} */ (e).message}`);
    }
    placed += transact(project, label, () => pass.map((c) => {
      const item = items.get(c.file);
      if (!item) return null;
      const vTrack = c.kind === "audio" ? config.premiere.videoTrack : c.track;
      const aTrack = c.kind === "audio" ? c.track : c.audioTrack ?? config.premiere.videoAudioTrack;
      return editor.createOverwriteItemAction(P.ProjectItem.cast(item), T(c.start), vTrack, aTrack);
    }));
  }
  return placed;
}

/** Mute the track that carries the generated videos' own audio. @param {Sequence} sequence @param {any} config @param {(msg: string) => void} log */
async function muteVideoAudio(sequence, config, log) {
  const pc = config.premiere;
  if (!pc.muteVideoAudio || pc.videoAudioTrack === pc.dialogueTrack) return;
  try {
    if ((await sequence.getAudioTrackCount()) <= pc.videoAudioTrack) return;
    const track = await sequence.getAudioTrack(pc.videoAudioTrack);
    if (!(await track.isMuted())) await track.setMute(true);
  } catch (e) {
    log(`⚠ Could not mute A${pc.videoAudioTrack + 1}: ${/** @type {Error} */ (e).message}`);
  }
}

/**
 * Import everything and lay it out on a NEW sequence: per shot the best picture available
 * (video → still → placeholder card) on V1, dialogue on A2, and a marker carrying who / where / action.
 * Earlier sequences are left intact.
 * `score(audioTracks)` returns the score's clips for a sequence with that many audio tracks.
 * @param {{ project: any, io: IO, config: any, name?: string, score?: (audioTracks: number) => Promise<Clip[]>, log?: (msg: string) => void }} args
 */
async function assembleSequence({ project: story, io, config, name, score, log = noop }) {
  const P = api();
  const project = await activeProject();
  const plan = planTimeline(story, config);
  if (!plan.clips.length) throw new Error("Nothing to place yet");

  const items = await importMedia({ io, config, title: story.title, files: plan.clips.map((/** @type {Clip} */ c) => c.file), log });

  const seqName = name || `${story.title || config.premiere.sequenceName} – Animatic`;
  log(`Creating sequence “${seqName}”…`);
  const sequence = await project.createSequence(seqName);
  if (!sequence) throw new Error("Premiere could not create a sequence");
  await configureSequence(project, sequence, config, log);

  // The score is mixed for the tracks the sequence really has (music and sound share one when a track is missing).
  const scoreClips = score ? await score(await sequence.getAudioTrackCount()) : [];
  if (scoreClips.length) {
    const more = await importMedia({ io, config, title: story.title, files: scoreClips.map((c) => c.file), log });
    for (const [rel, item] of more) items.set(rel, item);
    // Placed first: where a sequence lacks a track and clips share one, the picture ends up on top.
    plan.clips.unshift(...scoreClips);
  }

  const placed = placeClips(project, sequence, items, plan.clips, config, `Assemble ${story.title || "storyboard"}`, log);

  if (config.premiere.addMarkers) {
    try {
      const markers = await P.Markers.getMarkers(sequence);
      const type = (P.Marker && P.Marker.MARKER_TYPE_COMMENT) || "Comment";
      transact(project, "Add shot markers", () => plan.markers.map((/** @type {any} */ m) =>
        markers.createAddMarkerAction(m.name, type, T(m.start), T(m.duration), m.comment)));
    } catch (e) {
      log(`⚠ Markers skipped: ${/** @type {Error} */ (e).message}`);
    }
  }
  await muteVideoAudio(sequence, config, log);
  const count = (/** @type {string} */ k) => plan.clips.filter((/** @type {Clip} */ c) => c.kind === k).length;
  log(`“${seqName}”: ${plan.total.toFixed(1)}s, ${count("audio") - scoreClips.filter((c) => c.kind === "audio").length} voice clip(s), ${count("video")} video, ${count("still")} still, ${count("card")} placeholder(s)${scoreClips.some((c) => c.kind === "audio") ? `, ${scoreClips.filter((c) => c.kind === "audio").length} score clip(s)` : ""}.`);
  if (placed < plan.clips.length) log(`⚠ ${plan.clips.length - placed} clip(s) could not be placed`);
  return { plan, name: seqName, guid: guidOf(sequence) };
}

/** @param {Sequence} sequence */
function guidOf(sequence) {
  try { return sequence.guid ? sequence.guid.toString() : ""; } catch { return ""; }
}

/* ---------------- read back, fill, selection ---------------- */

/** @param {TrackItem} item @param {"video" | "audio"} kind @param {number} track */
async function describeItem(item, kind, track) {
  const [start, end, projectItem] = [await item.getStartTime(), await item.getEndTime(), await item.getProjectItem()];
  return { kind, track, start: start.seconds, end: end.seconds, path: projectItem ? await mediaPath(projectItem) : "", item };
}

/**
 * Every clip on the active sequence: { name, guid, audioTracks, sequence, items: [{ kind, track, path, start, end, item }] }
 * (`item` is the live track item; times are in seconds).
 */
async function readSequence() {
  const P = api();
  const project = await activeProject();
  const sequence = await project.getActiveSequence();
  if (!sequence) throw new Error("Open the sequence you edited in the Timeline first");
  const CLIP = P.Constants.TrackItemType.CLIP;
  const items = [];
  for (let i = 0, n = await sequence.getVideoTrackCount(); i < n; i++) {
    const track = await sequence.getVideoTrack(i);
    for (const it of track.getTrackItems(CLIP, false)) items.push(await describeItem(it, "video", i));
  }
  const audioTracks = await sequence.getAudioTrackCount();
  for (let i = 0; i < audioTracks; i++) {
    const track = await sequence.getAudioTrack(i);
    for (const it of track.getTrackItems(CLIP, false)) items.push(await describeItem(it, "audio", i));
  }
  return { name: sequence.name, guid: guidOf(sequence), audioTracks, sequence, items };
}

/**
 * Apply planFill() ops to the locked sequence (which must be the active one), touching only the
 * regions those ops cover.
 * `score(read)` is given the sequence as read (its tracks and clips) and returns { ops, removals }:
 * the score clips to place and the ones to take out.
 * @param {{ story: any, io: IO, config: any, ops: Clip[], score?: (read: { audioTracks: number, items: any[] }) => Promise<{ ops: Clip[], removals: Array<{ track: number, start: number }> }>, log?: (msg: string) => void }} args
 */
async function fillSequence({ story, io, config, ops: shotOps, score, log = noop }) {
  const P = api();
  if (!shotOps.length && !score) return 0;
  const project = await activeProject();
  const read = await readSequence();
  const cut = story.cut;
  if (cut && ((cut.guid && read.guid && cut.guid !== read.guid) || (!cut.guid && cut.name !== read.name))) {
    throw new Error(`The locked cut is “${cut.name}”, but “${read.name}” is open. Open the locked sequence, or read the cut again.`);
  }
  const sc = score ? await score(read) : { ops: [], removals: [] };
  const ops = [...shotOps, ...sc.ops];
  if (!ops.length && !sc.removals.length) return 0;
  const items = await importMedia({ io, config, title: story.title, files: ops.map((o) => o.file), log });

  // Remove the voice clips being replaced (a new take may be shorter than the old one), and the
  // score clips that moved or are no longer wanted.
  const doomed = [];
  for (const op of [...ops.filter((o) => o.replace), ...sc.removals]) {
    const old = read.items.find((i) => i.kind === "audio" && i.track === op.track && Math.abs(i.start - op.start) < 0.05);
    if (old) doomed.push(old.item);
  }
  if (doomed.length) {
    try {
      const editor = P.SequenceEditor.getEditor(read.sequence);
      const state = { failure: /** @type {unknown} */ (null) };
      // The selection object only lives inside its callback, so the whole edit happens there.
      project.lockedAccess(() => {
        P.TrackItemSelection.createEmptySelection((selection) => {
          try {
            for (const it of doomed) selection.addItem(it, true);
            project.executeTransaction((compound) => {
              compound.addAction(editor.createRemoveItemsAction(selection, false, P.Constants.MediaType.AUDIO, false));
            }, "Remove replaced audio clips");
          } catch (e) {
            state.failure = e;
          }
        });
      });
      if (state.failure) throw state.failure;
    } catch (e) {
      log(`⚠ Could not remove the old audio clips first: ${/** @type {Error} */ (e).message}`);
    }
  }
  const placed = placeClips(project, read.sequence, items, ops, config, "Fill locked cut", log);
  await muteVideoAudio(read.sequence, config, log);
  return placed;
}

/** Media paths of the clips selected in the active sequence: [{ path, start }]. Empty if nothing is selected. */
async function selectedClips() {
  const project = await api().Project.getActiveProject();
  const sequence = project && (await project.getActiveSequence());
  if (!sequence) return [];
  const selection = await sequence.getSelection();
  const out = [];
  for (const item of selection ? await selection.getTrackItems() : []) {
    try {
      const projectItem = await item.getProjectItem();
      const path = projectItem ? await mediaPath(projectItem) : "";
      if (path) out.push({ path, start: (await item.getStartTime()).seconds });
    } catch { /* gaps, titles and other items without media */ }
  }
  return out;
}

/**
 * Call `handler` whenever the timeline selection or the active sequence changes.
 * Returns an unsubscribe function, or null when this Premiere build has no such events (poll instead).
 * @param {() => void} handler
 */
function onSelectionChanged(handler) {
  try {
    const P = api();
    const E = P.Constants.SequenceEvent;
    if (!P.EventManager || !E) return null;
    const events = [E.SELECTION_CHANGED, E.ACTIVATED].filter((e) => e !== undefined);
    for (const e of events) P.EventManager.addGlobalEventListener(e, handler, false);
    return () => { for (const e of events) { try { P.EventManager.removeGlobalEventListener(e, handler, false); } catch { /* ignore */ } } };
  } catch {
    return null;
  }
}

/** Open a media file in Premiere's Source Monitor and play it. @param {string} absPath */
async function previewFile(absPath) {
  const P = api();
  if (!(await P.SourceMonitor.openFilePath(absPath))) throw new Error("Premiere could not open the file in the Source Monitor");
  try { await P.SourceMonitor.play(1.0); } catch { /* opening is enough */ }
}

/** Move the playhead of the active sequence. @param {number} seconds */
async function goTo(seconds) {
  const project = await activeProject();
  const sequence = await project.getActiveSequence();
  if (!sequence) throw new Error("No active sequence");
  await sequence.setPlayerPosition(T(seconds));
}

/* ---------------- self-test ---------------- */

/**
 * Exercise every Premiere call the plugin relies on, on a scratch sequence, and report each step.
 * `media` = { still, audio } are project-relative files that already exist on disk.
 * @param {{ io: IO, config: any, media: { still: string, audio: string }, log?: (msg: string) => void }} args
 * @returns {Promise<Array<{ step: string, ok: boolean, detail: string }>>}
 */
async function selfTest({ io, config, media, log = noop }) {
  const P = api();
  /** @type {Array<{ step: string, ok: boolean, detail: string }>} */
  const results = [];
  /** @param {string} step @param {() => Promise<any> | any} fn */
  const run = async (step, fn) => {
    try {
      const detail = await fn();
      results.push({ step, ok: true, detail: detail === undefined ? "" : String(detail) });
      log(`✓ ${step}${detail === undefined ? "" : `: ${detail}`}`);
      return true;
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      results.push({ step, ok: false, detail });
      log(`✖ ${step}: ${detail}`);
      return false;
    }
  };
  /** @type {Project | null} */
  let project = null;
  /** @type {Map<string, ClipProjectItem>} */
  let items = new Map();
  /** @type {Sequence | null} */
  let sequence = null;
  const need = (/** @type {any} */ v, /** @type {string} */ what) => { if (!v) throw new Error(`skipped: ${what} unavailable`); return v; };

  await run("API module", () => `Constants ${P.Constants ? "yes" : "no"}, EventManager ${P.EventManager ? "yes" : "no"}, SourceMonitor ${P.SourceMonitor ? "yes" : "no"}`);
  await run("Active project", async () => { project = await activeProject(); return project.name; });
  await run("Create bins + import", async () => {
    items = await importMedia({ io, config, title: "Self-test", files: [media.still, media.audio], log });
    if (items.size !== 2) throw new Error(`imported ${items.size} of 2 files`);
    return "2 files";
  });
  await run("Create sequence", async () => {
    sequence = await need(project, "project").createSequence(`AI Storyboard self-test ${new Date().toTimeString().slice(0, 8)}`);
    if (!sequence) throw new Error("createSequence returned nothing");
    return sequence.name;
  });
  await run("Sequence size + frame rate", async () => {
    /** @type {string[]} */
    const warnings = [];
    await configureSequence(need(project, "project"), need(sequence, "sequence"), config, (m) => warnings.push(m));
    if (warnings.length) throw new Error(warnings.join("; "));
    const rect = await need(sequence, "sequence").getFrameSize();
    return `${rect.width}×${rect.height}`;
  });
  await run("Place still + audio", () => {
    const clips = [
      { kind: "card", file: media.still, start: 0, duration: 2, track: config.premiere.videoTrack, audioTrack: config.premiere.videoAudioTrack },
      { kind: "audio", file: media.audio, start: 0.25, duration: 1, track: config.premiere.dialogueTrack },
    ];
    const placed = placeClips(need(project, "project"), need(sequence, "sequence"), items, clips, config, "Self-test place", (m) => { throw new Error(m); });
    if (placed !== 2) throw new Error(`placed ${placed} of 2 clips`);
    return "2 clips";
  });
  await run("Add marker", async () => {
    const markers = await P.Markers.getMarkers(need(sequence, "sequence"));
    transact(need(project, "project"), "Self-test marker", () => [markers.createAddMarkerAction("Self-test", P.Marker.MARKER_TYPE_COMMENT, T(0), T(2), "WHO / WHERE / ACTION")]);
    try { return `${markers.getMarkers().length} marker(s)`; } catch { return "added (reading markers back needs Premiere 26.5+)"; }
  });
  await run("Read sequence back", async () => {
    const read = await readSequence();
    const still = read.items.find((i) => i.kind === "video" && norm(i.path) === norm(io.abs(media.still)));
    const audio = read.items.find((i) => i.kind === "audio" && norm(i.path) === norm(io.abs(media.audio)));
    if (!still || !audio) throw new Error(`found ${read.items.length} clip(s) but not the test clips (paths: ${read.items.map((i) => i.path).join(", ")})`);
    return `still ${still.start.toFixed(2)}–${still.end.toFixed(2)}s on V${still.track + 1}, audio at ${audio.start.toFixed(2)}s on A${audio.track + 1}`;
  });
  await run("Timeline selection", async () => `${(await selectedClips()).length} selected`);
  await run("Selection events", () => {
    const off = onSelectionChanged(() => {});
    if (!off) throw new Error("not available in this Premiere version (the panel polls instead)");
    off();
    return "subscribed";
  });
  await run("Mute video-audio track", async () => {
    /** @type {string[]} */
    const warnings = [];
    await muteVideoAudio(need(sequence, "sequence"), config, (m) => warnings.push(m));
    if (warnings.length) throw new Error(warnings.join("; "));
  });
  await run("Source Monitor preview", () => previewFile(io.abs(media.audio)));
  return results;
}

/* ---------------- export ---------------- */

/**
 * Premiere's export presets installed on this computer: [{ name, path, h264 }]. A plugin is not told
 * where Premiere is installed, so the usual places are looked through; where that finds nothing the
 * preset file is named in the settings.
 */
async function exportPresets() {
  /** @type {any} */ let fs = null;
  /** @type {any} */ let os = null;
  const load = /** @type {(name: string) => any} */ (/** @type {unknown} */ (require)); // UXP's own fs and os modules
  try { fs = load("fs"); os = load("os"); } catch { return []; }
  const platform = os && typeof os.platform === "function" ? os.platform() : "win32";
  const win = platform === "win32";
  const sep = win ? "\\" : "/";
  const base = win ? "C:\\Program Files\\Adobe" : "/Applications";
  /** @type {string[]} */ let adobeFolders = [];
  try { adobeFolders = fs.readdirSync(base); } catch { adobeFolders = []; }
  let home = "";
  try { home = os.homedir(); } catch { home = ""; }
  const list = (/** @type {string} */ dir) => fs.readdirSync(dir).map((/** @type {string} */ name) => {
    let isDir = false;
    if (!/\.[a-z0-9]{2,5}$/i.test(name)) { try { isDir = fs.lstatSync(dir + sep + name).isDirectory(); } catch { isDir = false; } }
    return { name, dir: isDir };
  });
  return findPresets({ list }, presetRoots({ platform, programFiles: "C:\\Program Files", documents: home ? home + sep + "Documents" : "", adobeFolders }));
}

/**
 * Export the sequence that is open in the Timeline to `output` (an absolute path) with a preset file,
 * in Premiere itself. `waitForFile` resolves when the file is on disk and no longer growing: the
 * export counts as done then, or when Premiere says so, whichever comes first.
 * `intro`: clips (absolute paths) that go before the film: they are put at the start of a copy of the
 * sequence, the copy is exported and removed again.
 * @param {{ output: string, preset: string, waitForFile?: () => Promise<any>, intro?: string[], config?: any, title?: string, log?: (msg: string) => void }} args
 */
async function exportSequence({ output, preset, waitForFile, intro = [], config, title, log = noop }) {
  /** @type {any} */ const P = api();
  if (!P.EncoderManager || !P.Constants.ExportType) throw new Error("This Premiere version cannot export from a plugin (it needs 25.6 or newer)");
  const project = await activeProject();
  const source = await project.getActiveSequence();
  if (!source) throw new Error("Open the sequence in the Timeline first");
  /** @type {any} */ let sequence = source;
  /** @type {any} */ let copy = null;
  if (intro.length) {
    try {
      const bin = await ensureBinPath(project, [config.premiere.binName, title || "Story", "Intro"]);
      let have = await clipsByPath(bin);
      const missing = intro.filter((f) => !have.has(norm(f)));
      if (missing.length) {
        await project.importFiles(missing, true, P.ProjectItem.cast(bin), false);
        for (let i = 0; i < 30 && missing.some((f) => !have.has(norm(f))); i++) { await new Promise((r) => setTimeout(r, 400)); have = await clipsByPath(bin); }
      }
      const gone = intro.filter((f) => !have.has(norm(f)));
      if (gone.length) throw new Error(`Premiere did not import ${gone.join(", ")}`);
      const before = new Set((await project.getSequences()).map(guidOf));
      transact(project, "Copy the sequence for the export", () => [/** @type {any} */ (source).createCloneAction()]);
      copy = (await project.getSequences()).find((/** @type {Sequence} */ s) => !before.has(guidOf(s))) || null;
      if (!copy) throw new Error("Premiere did not copy the sequence");
      const editor = P.SequenceEditor.getEditor(copy);
      // Each clip goes in at the start, the last one first, so that they end up in the order given.
      for (const f of intro.slice().reverse()) {
        transact(project, "Put the intro before the film", () => [editor.createInsertProjectItemAction(P.ProjectItem.cast(have.get(norm(f))), P.TickTime.TIME_ZERO, 0, 0, false)]);
      }
      sequence = copy;
    } catch (e) {
      if (copy) { try { await project.deleteSequence(copy); } catch { /* it stays in the project */ } }
      throw new Error(`The clip could not be put before the film: ${/** @type {Error} */ (e).message}. Put it on the timeline yourself, or take it off the list under Publish.`);
    }
  }
  try {
    return await exportOne(P, project, sequence, source, { output, preset, waitForFile, intro: intro.length });
  } finally {
    if (copy) {
      try { await project.deleteSequence(copy); } catch { log(`⚠ The copy of the sequence that was made for the export could not be removed: delete it in the Project panel.`); }
      try { await project.setActiveSequence(source); } catch { /* the user opens it again */ }
    }
  }
}

/** The sequence that is open in the Timeline: { name, id, width, height }, or null. */
async function activeSequence() {
  const project = await activeProject();
  const sequence = await project.getActiveSequence();
  if (!sequence) return null;
  let width = 0, height = 0;
  try { const rect = await sequence.getFrameSize(); width = rect.width; height = rect.height; } catch { /* older versions */ }
  return { name: sequence.name, id: guidOf(sequence), width, height };
}

/**
 * @param {any} P @param {Project} project @param {any} sequence the sequence that is exported @param {Sequence} source the one it stands for
 * @param {{ output: string, preset: string, waitForFile?: () => Promise<any>, intro: number }} how
 */
async function exportOne(P, project, sequence, source, { output, preset, waitForFile, intro }) {
  const manager = P.EncoderManager.getManager();
  /** @type {Array<[string, () => void]>} */ const heard = [];
  const finished = new Promise((resolve, reject) => {
    heard.push([P.EncoderManager.EVENT_RENDER_COMPLETE, () => resolve(true)]);
    heard.push([P.EncoderManager.EVENT_RENDER_ERROR, () => reject(new Error("Premiere reported an error while exporting the sequence"))]);
    heard.push([P.EncoderManager.EVENT_RENDER_CANCEL, () => reject(new Error("The export was cancelled in Premiere"))]);
  });
  finished.catch(() => {}); // a failure is reported through the race below, never as an unhandled rejection
  let listening = false;
  try {
    for (const [name, fn] of heard) if (name) P.EventManager.addEventListener(manager, name, fn);
    listening = true;
  } catch { listening = false; }
  try {
    const ok = await manager.exportSequence(sequence, P.Constants.ExportType.IMMEDIATELY, output, preset, true);
    if (ok === false) throw new Error("Premiere did not start the export. Check the preset file and that the sequence has something in it.");
    if (waitForFile) await Promise.race(listening ? [finished, waitForFile()] : [waitForFile()]);
  } finally {
    if (listening) for (const [name, fn] of heard) { try { if (name) P.EventManager.removeEventListener(manager, name, fn); } catch { /* ignore */ } }
  }
  let width = 0, height = 0, seconds = 0;
  try { const rect = await sequence.getFrameSize(); width = rect.width; height = rect.height; } catch { /* older versions */ }
  try { seconds = (await sequence.getEndTime()).seconds; } catch { /* older versions */ }
  return { name: source.name, id: guidOf(source), width, height, seconds, intro };
}

module.exports = {
  importMedia, assembleSequence, activeProject, projectInfo, readSequence, fillSequence,
  selectedClips, onSelectionChanged, previewFile, goTo, selfTest, exportPresets, exportSequence, activeSequence,
};
