/* Locked cut: read an edited Premiere sequence back, so shot lengths, order and line timing follow
 * the editor's cut, and fill pictures/voices into that sequence in place.
 *
 * `read` comes from premiere.readSequence(): { name, guid, items: [{ kind: "video"|"audio", track, path, start, end }] }
 * (seconds; `path` is the clip's media file path). Matching is by file path against everything the
 * plugin generated for each shot/line, so trimmed, moved and reordered clips are all recognised. */

const P = require("./pipeline.js");
const Score = require("./score.js");

const norm = (p) => String(p || "").replace(/\\/g, "/").toLowerCase();

function fileIndex(project, io) {
  const map = new Map();
  const add = (rel, entry) => { if (rel) map.set(norm(io.abs(rel)), { ...entry, rel }); };
  for (const shot of project.shots) {
    if (shot.card) add(shot.card.file, { shot });
    for (const t of P.takesOf(shot, "image")) add(t.file, { shot });
    for (const t of P.takesOf(shot, "video")) {
      add(t.file, { shot });
      for (const up of [t.up, ...Object.values(t.ups || {})]) if (up && up.file) add(up.file, { shot });
    }
    for (const line of shot.lines) for (const t of P.takesOf(line, "audio")) add(t.file, { shot, line });
  }
  return map;
}

function clearCut(project) {
  project.cut = null;
  for (const shot of project.shots) {
    shot.cut = null;
    shot.cutMissing = false;
    for (const line of shot.lines) { line.cut = null; line.cutOffset = null; line.cutMuted = false; }
  }
  Score.clearCut(project);
}

/**
 * Adopt the cut in `read`. Sets shot.cut = { start, duration, file }, line.cut / cutOffset / cutMuted,
 * reorders shots to the cut order, and returns a report.
 */
function applyCut(project, config, io, read) {
  const pc = config.premiere;
  const index = fileIndex(project, io);
  const scoreBefore = project.score && project.score.inCut;
  clearCut(project);

  const report = { sequence: read.name, shots: 0, missing: [], otherClips: 0, repeats: 0, lines: 0, mutedLines: 0 };
  const video = read.items.filter((i) => i.kind === "video" && i.track === pc.videoTrack).sort((a, b) => a.start - b.start);
  let run = null;
  const closed = new Set();
  for (const item of video) {
    const hit = index.get(norm(item.path));
    if (!hit || hit.line) { report.otherClips++; run = null; continue; }
    if (run && run.shot === hit.shot && item.start <= run.end + 0.05) { // video + its still hold
      run.end = Math.max(run.end, item.end);
      run.shot.cut.duration = run.end - run.shot.cut.start;
      continue;
    }
    if (closed.has(hit.shot)) { report.repeats++; run = null; continue; } // the same shot used again later
    hit.shot.cut = { start: item.start, duration: item.end - item.start, file: hit.rel };
    closed.add(hit.shot);
    run = { shot: hit.shot, end: item.end };
  }

  const found = new Set();
  for (const item of read.items.filter((i) => i.kind === "audio" && i.track === pc.dialogueTrack)) {
    const hit = index.get(norm(item.path));
    if (!hit || !hit.line || found.has(hit.line)) continue;
    found.add(hit.line);
    hit.line.cut = { start: item.start, file: hit.rel };
    hit.line.cutOffset = hit.shot.cut ? item.start - hit.shot.cut.start : null;
    report.lines++;
  }

  for (const shot of project.shots) {
    if (shot.cut) report.shots++;
    else { shot.cutMissing = true; report.missing.push(shot.title); }
    if (!shot.cut) continue;
    for (const line of shot.lines) {
      // A line that had audio but is no longer on the dialogue track was removed by the editor.
      if (line.audio && !found.has(line)) { line.cutMuted = true; report.mutedLines++; }
    }
  }
  if (!report.shots) {
    clearCut(project);
    throw new Error(`None of this story's clips are on V${pc.videoTrack + 1} of “${read.name}”. Open an animatic sequence made by this panel.`);
  }

  const inCut = project.shots.filter((s) => s.cut).sort((a, b) => a.cut.start - b.cut.start);
  project.shots = [...inCut, ...project.shots.filter((s) => !s.cut)];
  project.cut = { name: read.name, guid: read.guid || "", at: Date.now(), shots: report.shots };
  // The score follows the shots: note what the sequence holds of it, and where the editor moved it.
  if (scoreBefore) project.score.inCut = scoreBefore;
  if (project.score) report.score = Score.adoptCut(project, io, read);
  return report;
}

/**
 * What to place into the locked sequence so it shows the currently selected takes.
 * Returns { ops: [{ kind, file, start, duration, track, audioTrack?, replace?, shotId?, lineId? }], done() }.
 * Call done() after the ops were applied, to record what the sequence now holds.
 */
function planFill(project, config) {
  const pc = config.premiere;
  const ops = [];
  const commits = [];
  for (const shot of project.shots) {
    if (!shot.cut) continue;
    const want = shot.video ? P.videoFile(shot, config) : shot.image ? shot.image.file : null;
    if (want && want !== shot.cut.file) {
      const clips = P.pictureClips(shot, shot.cut.start, shot.cut.duration, config);
      ops.push(...clips);
      commits.push(() => { shot.cut.file = want; });
    }
    for (const line of shot.lines) {
      if (!line.cut || !line.audio || line.audio.file === line.cut.file) continue;
      const file = line.audio.file;
      // A new take can be shorter than the clip it replaces, so the old clip is removed first.
      ops.push({ kind: "audio", file, start: line.cut.start, duration: P.lineDuration(line), track: pc.dialogueTrack, lineId: line.id, replace: true });
      commits.push(() => { line.cut.file = file; });
    }
  }
  return { ops, done: () => commits.forEach((fn) => fn()) };
}

/** Human summary of how the locked cut differs from what's selected now. */
function cutStatus(project, config) {
  if (!project.cut) return null;
  const { ops } = planFill(project, config);
  const score = Score.planScoreFill(project, config);
  return {
    name: project.cut.name,
    shots: project.shots.filter((s) => s.cut).length,
    missing: project.shots.filter((s) => s.cutMissing).length,
    pictureUpdates: new Set(ops.filter((o) => o.kind !== "audio").map((o) => o.shotId)).size,
    voiceUpdates: ops.filter((o) => o.kind === "audio").length,
    scoreUpdates: score.ops.length + score.removals.length,
  };
}

module.exports = { applyCut, clearCut, planFill, cutStatus, fileIndex };
