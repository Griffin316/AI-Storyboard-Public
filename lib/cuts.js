/* Cuts: versions of the film you arrange yourself from the same shots, each with a name, its own
 * arrangement and its own score. A cut is a list of the film's shots in the order it plays them; the
 * shots are shared, so a new take of a shot is in every cut that has it. A shot added to the film later
 * joins the cuts that take new shots, next to its neighbours (or nowhere, when you untick that).
 *
 * Each cut is scored for itself: its score is spotted, made and mixed on its own arrangement (cut.score,
 * the same shape as the film's), or started from the film's score fitted to its shots. It is built as a
 * sequence of its own with that score.
 *
 * A shot is shared: change it and every cut that plays it changes. Ticking "own version" on a shot of a cut
 * gives the cut a copy of it (lib/alts.js) to change and make apart; unticked, the cut plays the shared
 * shot again and the copy is kept (parked) in case it is ticked again.
 *
 * cut = { id, name, shots: [film shot id, …], known: [every film shot id it has seen], newShots, note,
 *         versions: { film shot id: its version's id }, parked: { film shot id: version id },
 *         score: { cues, spotted }, version, sequence, renderTakes, at } */

const P = require("./pipeline.js");
const Score = require("./score.js");
const { uid } = require("./util.js");
const Alts = require("./alts.js");

const cutsOf = (project) => (Array.isArray(project.cuts) ? project.cuts : []);
const clean = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();

function ensureCuts(project) {
  if (!Array.isArray(project.cuts)) project.cuts = [];
  return project.cuts;
}

/** A new cut of the film: every shot (the default), or the ones given (ids, in their order). */
function newCut(project, { name = "", shots = null, newShots = true, note = "" } = {}) {
  const film = (project.shots || []).map((s) => s.id);
  const pick = Array.isArray(shots) ? shots.filter((id, i) => film.includes(id) && shots.indexOf(id) === i) : film.slice();
  return {
    id: uid("cut"), name: clean(name) || `Cut ${cutsOf(project).length + 1}`, shots: pick, known: film, newShots: newShots !== false, note: clean(note),
    versions: {}, parked: {}, score: { cues: [] }, version: 0, sequence: "", at: Date.now(),
  };
}

/** A copy of a cut (its arrangement, its own versions of shots and its score), to change into another version. */
function copyCut(project, cut, name = "") {
  const copy = JSON.parse(JSON.stringify(cut));
  for (const cue of Score.cuesOf(copy)) cue.id = uid("cue");
  const out = { ...copy, id: uid("cut"), name: clean(name) || `${cut.name} (copy)`, version: 0, sequence: "", renderTakes: [], render: null, at: Date.now() };
  // Its own versions are copied too: changing one in the copy leaves the first cut alone.
  for (const key of ["versions", "parked"]) {
    const map = {};
    for (const [shotId, altId] of Object.entries(cut[key] || {})) {
      const alt = Alts.altsOf(project).find((a) => a.id === altId);
      if (alt) { const again = Alts.forkShot(project, alt, out.id); again.altOf = shotId; map[shotId] = again.id; }
    }
    out[key] = map;
  }
  return out;
}

/** The cut's own version of a film shot, or null when it plays the shared shot. */
function versionOf(project, cut, shotId) {
  const id = cut.versions && cut.versions[shotId];
  return id ? Alts.altsOf(project).find((a) => a.id === id) || null : null;
}

/**
 * Give a shot of the cut a version of its own (`own` true): the one kept from before, or a new copy of the
 * shared shot. `own` false: the cut plays the shared shot again; its version is kept for later.
 * Returns the version (or null).
 */
function setOwnVersion(project, cut, shotId, own) {
  cut.versions = cut.versions || {};
  cut.parked = cut.parked || {};
  if (!own) {
    if (cut.versions[shotId]) { cut.parked[shotId] = cut.versions[shotId]; delete cut.versions[shotId]; }
    return null;
  }
  if (cut.versions[shotId]) return versionOf(project, cut, shotId);
  const parked = cut.parked[shotId] && Alts.altsOf(project).find((a) => a.id === cut.parked[shotId]);
  delete cut.parked[shotId];
  const shot = (project.shots || []).find((s) => s.id === shotId);
  if (!shot && !parked) return null;
  const alt = parked || Alts.forkShot(project, shot, cut.id);
  cut.versions[shotId] = alt.id;
  return alt;
}

/** The shots the cut plays, in its order: its own versions where it has them, under the film shot's id. */
function playedShots(project, cut) {
  return shotsOfCut(project, cut).map((s) => {
    const v = versionOf(project, cut, s.id);
    const shown = v ? { ...v, id: s.id, altOf: undefined, ownVersion: v.id } : s;
    const tr = trimOfCut(cut, s.id);
    return tr ? { ...shown, trim: tr } : shown;
  });
}

/** The in and out a cut plays a shot with ({ in, out }, seconds of the shot; out 0 = its end), or null. */
function trimOfCut(cut, shotId) {
  const t = cut.trims && cut.trims[shotId];
  return t && (Number(t.in) > 0 || Number(t.out) > 0) ? { in: Math.max(0, Number(t.in) || 0), out: Math.max(0, Number(t.out) || 0) } : null;
}

/** Set (or clear, with in 0 and out 0) the in and out of a shot in a cut. */
function setTrim(cut, shotId, { in: a = null, out: b = null } = {}) {
  cut.trims = cut.trims || {};
  const t = { ...(cut.trims[shotId] || { in: 0, out: 0 }) };
  if (a != null) t.in = Math.max(0, Math.round(Number(a) * 1000) / 1000 || 0);
  if (b != null) t.out = Math.max(0, Math.round(Number(b) * 1000) / 1000 || 0);
  if (t.in > 0 || t.out > 0) cut.trims[shotId] = t; else delete cut.trims[shotId];
  return cut.trims[shotId] || null;
}

/** The shots of a cut, in its order (shots deleted from the film are gone from it). */
function shotsOfCut(project, cut) {
  const byId = new Map((project.shots || []).map((s) => [s.id, s]));
  return (cut.shots || []).map((id) => byId.get(id)).filter(Boolean);
}

/** Move one shot of a cut to `to` (0-based place in the cut). */
function moveShot(cut, shotId, to) {
  const from = cut.shots.indexOf(shotId);
  if (from < 0) return false;
  const at = Math.max(0, Math.min(cut.shots.length - 1, Math.round(Number(to) || 0)));
  cut.shots.splice(from, 1);
  cut.shots.splice(at, 0, shotId);
  return from !== at;
}

/**
 * Keep every cut in step with the film: shots deleted from the film leave it, and a shot the cut has
 * not seen joins it (when it takes new shots) right after the shot before it in the film that the cut
 * plays, or before the next one, or at the end. Returns how many shots joined cuts.
 */
function updateCuts(project) {
  const film = (project.shots || []).map((s) => s.id);
  const inFilm = new Set(film);
  let joined = 0;
  for (const cut of cutsOf(project)) {
    cut.shots = (cut.shots || []).filter((id) => inFilm.has(id));
    for (const key of ["versions", "parked", "trims"]) for (const id of Object.keys(cut[key] || {})) if (!inFilm.has(id)) delete cut[key][id];
    const known = new Set((cut.known || []).filter((id) => inFilm.has(id)));
    film.forEach((id, i) => {
      if (known.has(id)) return;
      known.add(id);
      if (cut.newShots === false || cut.shots.includes(id)) return;
      let at = -1;
      for (let k = i - 1; k >= 0 && at < 0; k--) { const p = cut.shots.indexOf(film[k]); if (p >= 0) at = p + 1; }
      for (let k = i + 1; k < film.length && at < 0; k++) { const p = cut.shots.indexOf(film[k]); if (p >= 0) at = p; }
      cut.shots.splice(at < 0 ? cut.shots.length : at, 0, id);
      joined++;
    });
    cut.known = film.filter((id) => known.has(id));
  }
  return joined;
}

/** "1-5, 9, 12-14": the cut's shots by their numbers in the film, in the cut's order. */
function shotsText(project, cut) {
  const nums = shotsOfCut(project, cut).map((s) => project.shots.indexOf(s) + 1);
  const out = [];
  for (let i = 0; i < nums.length; i++) {
    let j = i;
    while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++;
    out.push(j > i ? `${nums[i]}-${nums[j]}` : String(nums[i]));
    i = j;
  }
  return out.join(", ");
}

/** Shot ids from "1-5, 9, 14, 12": in the order written (a range backwards plays backwards), each once. */
function parseShotsText(project, text) {
  const out = [];
  for (const part of String(text || "").split(/[,;\s]+/).filter(Boolean)) {
    const m = /^(\d+)(?:[-–](\d+))?$/.exec(part);
    if (!m) continue;
    const a = Number(m[1]), b = m[2] ? Number(m[2]) : a;
    const step = b >= a ? 1 : -1;
    for (let n = a; step > 0 ? n <= b : n >= b; n += step) {
      const shot = project.shots[n - 1];
      if (shot && !out.includes(shot.id)) out.push(shot.id);
    }
  }
  return out;
}

/** How long a cut runs, in seconds. */
function cutLength(project, config, cut) {
  return playedShots(project, cut).reduce((t, s) => t + P.timelineLength(s, config), 0);
}

/** The cut's own score (made when it has none). */
function ensureCutScore(cut) {
  if (!cut.score || typeof cut.score !== "object") cut.score = { cues: [] };
  if (!Array.isArray(cut.score.cues)) cut.score.cues = [];
  return cut.score;
}

/**
 * The cut seen as a film of its own: its shots in its order and its own score. Everything the score does
 * (spotting, generating, mixing, placing) works on it as on the film; what it writes lands in cut.score.
 */
function cutView(project, cut) {
  return { ...project, shots: playedShots(project, cut), cut: null, score: ensureCutScore(cut) };
}

/**
 * The film's score fitted to a cut: each cue over the shots of its stretch that the cut keeps (from the
 * first of them to the last, in the cut's order), its hits and volume moves on those shots; an effect with
 * its shot. A cue none of whose shots is in the cut is left out. New cues (their own ids); the takes are
 * the film's files.
 */
function cutCues(project, cut) {
  const film = project.shots || [];
  const at = (id) => film.findIndex((s) => s.id === id);
  const kept = shotsOfCut(project, cut);
  const has = new Set(kept.map((s) => s.id));
  const out = [];
  for (const cue of Score.cuesOf(project)) {
    const base = { ...JSON.parse(JSON.stringify(cue)), id: uid("cue"), cutMuted: false };
    if (cue.kind === "sfx") { if (has.has(cue.shot)) out.push(base); continue; }
    const a = at(cue.shot), b = Math.max(a, at(cue.toShot || cue.shot));
    if (a < 0) continue;
    const mine = kept.filter((s) => { const i = film.indexOf(s); return i >= a && i <= b; });
    if (!mine.length) continue;
    const first = mine[0], last = mine[mine.length - 1];
    out.push({
      ...base, shot: first.id, toShot: last.id, at: first.id === cue.shot ? cue.at : 0,
      hits: (base.hits || []).filter((h) => has.has(h.shot)),
      rides: (base.rides || []).filter((r) => has.has(r.shot)),
      // A fixed length belongs to the film's stretch; in a cut the cue covers what it keeps.
      seconds: cue.kind === "music" && first.id !== cue.shot ? 0 : cue.seconds,
    });
  }
  return out;
}

/** A cut as a story of its own, for the sequence builder: its shots in its order, and its own score. */
function cutStory(project, config, cut) {
  const story = cutView(project, cut);
  if (!story.shots.length) throw new Error(`“${cut.name}” has no shots: add them first`);
  return { story, total: story.shots.reduce((t, s) => t + P.timelineLength(s, config), 0) };
}

/** Which cut a cue belongs to: { cut, cue } (null when it is the film's or nobody's). */
function cueOwner(project, id) {
  for (const cut of cutsOf(project)) {
    const cue = Score.cuesOf(cut).find((c) => c.id === id);
    if (cue) return { cut, cue };
  }
  return null;
}

/** What the assistant is told about the cuts. */
function describeCuts(project, config) {
  return cutsOf(project).map((c, i) => ({
    cut: i + 1, name: c.name, shots: shotsText(project, c), seconds: Math.round(cutLength(project, config, c)), newShots: c.newShots !== false,
    scoreCues: Score.cuesOf(c).length, ...(Object.keys(c.versions || {}).length ? { ownVersions: Object.keys(c.versions).map((id) => (project.shots || []).findIndex((s) => s.id === id) + 1) } : {}), ...(c.note ? { note: c.note } : {}), ...(c.sequence ? { sequence: c.sequence } : {}),
  }));
}

module.exports = {
  cutsOf, ensureCuts, newCut, copyCut, versionOf, setOwnVersion, playedShots, trimOfCut, setTrim, shotsOfCut, moveShot, updateCuts, shotsText, parseShotsText, cutLength,
  ensureCutScore, cutView, cutCues, cutStory, cueOwner, describeCuts,
};
