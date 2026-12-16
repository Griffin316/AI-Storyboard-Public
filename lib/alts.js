/* A cut's own version of a shot. A shot is shared by the film and every cut that plays it: change it and
 * every cut changes. A cut can give a shot a version of its own instead (a copy, edited and made apart):
 * the film and the other cuts keep the shared shot.
 *
 * A version is a shot like any other, kept in project.alts with { altOf: the film shot's id, altCut: the cut's
 * id }. Everything that works on shots works on it through homeOf(): the film as that cut sees it, with the
 * version in its shot's place (so it has the same number, the same neighbours and the same scene). */

const uid = (p) => `${p}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

const altsOf = (project) => (project && Array.isArray(project.alts) ? project.alts : []);

/** The film with this version in its shot's place; the film itself for a shot of the film. */
function homeOf(project, shot) {
  if (!project || !shot || !shot.altOf || !Array.isArray(project.shots) || project.shots.includes(shot)) return project;
  const i = project.shots.findIndex((s) => s.id === shot.altOf);
  if (i < 0) return project;
  const shots = project.shots.slice();
  shots[i] = shot;
  return { ...project, shots };
}

/** The same for several shots at once (versions of one cut). */
function homeOfAll(project, shots) {
  let p = project;
  for (const s of shots || []) p = homeOf(p, s);
  return p;
}

/** A version of `shot` for a cut: a copy with ids of its own, the same takes to start with. */
function forkShot(project, shot, cutId) {
  const copy = JSON.parse(JSON.stringify(shot));
  copy.id = uid("shot");
  copy.altOf = shot.id;
  copy.altCut = cutId;
  copy.cut = null; // the locked film cut's timing is the film's
  copy.cutMissing = false;
  for (const line of copy.lines || []) { line.id = uid("line"); line.cut = null; line.cutOffset = null; line.cutMuted = false; }
  delete copy.qaIssues;
  if (!Array.isArray(project.alts)) project.alts = [];
  project.alts.push(copy);
  return copy;
}

/** Drop versions whose film shot is gone, or that no cut keeps. Returns how many went. */
function pruneAlts(project) {
  const film = new Set((project.shots || []).map((s) => s.id));
  const kept = new Set();
  for (const cut of Array.isArray(project.cuts) ? project.cuts : []) {
    for (const map of [cut.versions, cut.parked]) for (const id of Object.values(map || {})) kept.add(id);
  }
  const before = altsOf(project).length;
  project.alts = altsOf(project).filter((a) => film.has(a.altOf) && kept.has(a.id));
  return before - project.alts.length;
}

module.exports = { altsOf, homeOf, homeOfAll, forkShot, pruneAlts };
