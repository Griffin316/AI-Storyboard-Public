/* Coverage: a scene told in camera setups, the way it is shot and cut, instead of one picture per beat.
 *
 * A director covers a scene from several setups: a wide master that shows where everyone is, two-shots
 * and over-the-shoulders, singles and close-ups for the lines, reactions of whoever listens, and
 * inserts of what matters. The editor then cuts between them. Here the text model does that for one
 * scene at a time: it gets the scene's beats with every spoken line numbered, and answers with the
 * shots of the scene, each with its framing, the side of the room the camera looks at (front: from the
 * entrance toward the far side; reverse: from the far side back toward the entrance) and the numbers
 * of the lines heard in it.
 *
 * The lines are moved, not retyped: every line keeps its text, its voice and its recorded takes. They
 * must all be there, once each and in their order, or the answer is refused. A line can be heard over
 * a shot that does not show its speaker (a reaction): that speaker is then off screen, and the shot is
 * animated from its motion alone. */

const { newShot } = require("./breakdown.js");
const { extractJson } = require("./breakdown.js");
const { getProvider } = require("./providers.js");
const { findEntity, lookOf, VIEW_TEXT } = require("./design.js");
const { normView } = require("./breakdown.js");
const { formatBlocking } = require("./blocking.js");
const P = require("./pipeline.js");

const VIEWS = VIEW_TEXT;

const clean = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim();

function coverageSystem({ min = 2, max = 10 } = {}) {
  return `You are the director and the editor of a film whose shots are made by AI: each shot is one picture animated for ${min} to ${max} seconds, and the voices are recorded separately. You are given one scene as it is written, beat by beat, with every spoken line numbered. Cover it the way a scene is shot and cut, so that it plays as one continuous scene and not as a row of slides.

First decide the blocking ("blocking"): where everyone is in the place, so that every shot agrees with every other. The place has four walls, named as seen from its entrance: the entrance wall, the far wall, the left wall and the right wall. Say what stands where, where each character is (against which wall, at which piece of furniture, next to or across from whom), which way each faces, and who moves where during the scene.

How to cover it:
- Open on a wide master or establishing shot that shows where everyone is, unless the scene opens on a deliberate close detail. Come back to a wide shot when people move or the geography changes.
- Dialogue: shot and reverse shot. Each line plays over the shot that shows who says it (a single, a close-up, or an over-the-shoulder from behind the listener), or over a reaction of the listener when the reaction matters more than the speaker's face. Two people talking face each other: the two sides of the conversation are filmed from opposite views (front and reverse, or left and right), as the blocking puts them. Keep the camera on one side of the line between them, so each person stays on their own side of the frame.
- Go closer as the scene gets more intense; go wider for comedy that plays on the body, and for big entrances.
- Reactions: a shot of someone listening, with no line or with the other person's line heard over it.
- Inserts: a close shot of a hand, an object or a detail the story turns on.
- Vary the framing: never two shots in a row of the same people at the same size from the same side.
- Do not overcut: a beat with no dialogue and one action is often one shot. A line of two seconds is one shot, not three.

Rules:
- Use every line number exactly once, in their order. Lines heard in one shot are consecutive. Lines are never split or retyped.
- A shot's lines take about 2.6 words a second; keep each shot's lines under ${Math.max(1, max - 1)} seconds.
- "seconds": how long the shot is on screen, ${min} to ${max}: long enough for its lines, about 2 to 3 for a silent reaction or insert.
- "who": the characters visible in the frame, by the names you were given. An insert of an object has nobody ([]).
- "framing": the shot size and the camera ("Wide master from the doorway", "Over-the-shoulder on Linda, from behind Doug", "Close-up on Doug, slightly low angle", "Insert: the envelope in Linda's hand").
- "view": the wall the camera faces: "front" (the far wall, the camera at the entrance), "reverse" (the entrance, from the far end), "left" or "right" (the left or right wall as seen from the entrance). Pick the view that shows the shot's people, as the blocking places them, with their faces to the camera.
- "action": what is seen in this shot, one sentence, present tense. "motion": what moves in the clip and how the camera moves, short.
- "title": two to five words.

Answer with JSON only:
{"blocking":{"layout":"","positions":[{"name":"","where":"","faces":""}],"moves":""},"shots":[{"title":"","framing":"","view":"front","who":[""],"action":"","motion":"","lines":[1,2],"seconds":4}]}`;
}

/** The scene's spoken lines, numbered from 1 in their order: [{ n, line, shot }]. */
function sceneLines(scene) {
  const out = [];
  for (const shot of scene.shots) for (const line of shot.lines || []) out.push({ n: out.length + 1, line, shot });
  return out;
}

function buildCoveragePrompt(project, config, scene) {
  const loc = findEntity(project.locations || [], scene.location);
  const lines = sceneLines(scene);
  const who = new Set();
  for (const s of scene.shots) for (const n of [...(s.characters || []), ...(s.lines || []).map((l) => l.speaker)]) if (n && n !== P.NARRATOR) who.add(n);
  const cast = [...who].map((n) => { const e = findEntity(project.cast || [], n); return `- ${n}${e && clean(e.description) ? `: ${clean(e.description)}` : ""}`; });
  let k = 0;
  const beats = scene.shots.map((s, i) => [
    `BEAT ${i + 1}: ${clean(s.title)}${s.framing ? ` (written as: ${clean(s.framing)})` : ""}`,
    `  seen: ${(s.characters || []).join(", ") || "nobody"}`,
    clean(s.description) ? `  action: ${clean(s.description)}` : "",
    ...(s.lines || []).map((l) => { k++; return `  [${k}] ${l.speaker}${l.direction ? ` (${clean(l.direction)})` : ""}: ${clean(l.text)}  (~${P.lineDuration(l).toFixed(1)}s)`; }),
  ].filter(Boolean).join("\n"));
  return [
    `Film: ${clean(project.title) || "Untitled"}.${lookOf(project, config) ? ` Look: ${lookOf(project, config)}` : ""}`,
    `Scene: ${clean(scene.location) || "somewhere"}${scene.time ? `, ${clean(scene.time)}` : ""}.${loc && clean(loc.description) ? ` ${clean(loc.description)}` : ""}${loc && loc.traits && clean(loc.traits.layout) ? ` Layout: ${clean(loc.traits.layout)}` : ""}`,
    `The views of the place: ${Object.entries(VIEWS).map(([k, v]) => `${k} = ${v}`).join("; ")}.`,
    cast.length ? `Characters in the scene:\n${cast.join("\n")}` : "",
    `${lines.length} spoken line(s), numbered 1 to ${lines.length}.`,
    `THE SCENE AS WRITTEN:\n\n${beats.join("\n\n")}`,
  ].filter(Boolean).join("\n\n");
}

/**
 * Check the answer and turn it into shots. Every line number must be used once, in order. Returns the
 * new shots (not yet in the story). Throws with the reason when the answer does not hold.
 */
function coverageShots(project, config, scene, json) {
  const lines = sceneLines(scene);
  const items = json && Array.isArray(json.shots) ? json.shots.filter((x) => x && typeof x === "object") : [];
  if (!items.length) throw new Error("The text model gave no shots");
  const { min, max } = P.videoLimits(config);
  const used = [];
  const castNames = (project.cast || []).map((c) => c.name);
  const known = (n) => castNames.find((c) => c.toLowerCase() === clean(n).toLowerCase()) || "";
  const shots = items.map((it, i) => {
    const nums = (Array.isArray(it.lines) ? it.lines : []).map(Number);
    used.push(...nums);
    const shot = newShot(clean(it.title).slice(0, 80) || `Shot ${i + 1}`);
    shot.location = scene.location;
    shot.time = scene.time;
    shot.framing = clean(it.framing);
    shot.view = normView(it.view) || "front";
    shot.description = clean(it.action);
    shot.imagePrompt = shot.description;
    shot.motionPrompt = clean(it.motion) || shot.description;
    const who = (Array.isArray(it.who) ? it.who : []).map(known).filter(Boolean);
    shot.characters = [...new Set(who)];
    if (!shot.characters.length) shot.nobody = true;
    shot.lines = nums.map((n) => lines[n - 1] && lines[n - 1].line).filter(Boolean);
    const secs = Number(it.seconds);
    shot.duration = Number.isFinite(secs) && secs > 0 ? Math.max(min || 2, Math.min(max || 10, Math.round(secs * 10) / 10)) : null;
    shot.coverOf = lines.length && nums.length ? lines[nums[0] - 1]?.shot.id : undefined;
    return shot;
  });
  // Where everyone is: the same on every shot of the scene.
  const blocking = formatBlocking(json.blocking);
  if (blocking) for (const s of shots) s.blocking = blocking;
  // Every line once, in its order.
  const want = lines.map((x) => x.n);
  if (used.length !== want.length || used.some((n, i) => n !== want[i])) {
    const missing = want.filter((n) => !used.includes(n));
    const twice = used.filter((n, i) => used.indexOf(n) !== i);
    throw new Error(`The text model's coverage does not keep the dialogue as written (${[missing.length ? `line ${missing.join(", ")} left out` : "", twice.length ? `line ${[...new Set(twice)].join(", ")} used twice` : "", !missing.length && !twice.length ? "lines out of order" : ""].filter(Boolean).join("; ")}). Nothing was changed; try again.`);
  }
  return shots;
}

/** Put a scene's new shots in the place of its old ones. Returns { removed, added }. */
function replaceScene(project, scene, shots) {
  const i = project.shots.indexOf(scene.shots[0]);
  if (i < 0) throw new Error("The scene is no longer in the story");
  const n = scene.shots.filter((s) => project.shots.includes(s)).length;
  project.shots.splice(i, n, ...shots);
  return { removed: n, added: shots.length };
}

/** How much a scene has made already (pictures and videos are made again for the new shots; recorded voices are kept). */
function sceneMedia(scene) {
  return { images: scene.shots.filter((s) => s.image).length, videos: scene.shots.filter((s) => s.video).length, voices: scene.shots.reduce((n, s) => n + (s.lines || []).filter((l) => l.audio).length, 0) };
}

/** Has this scene been covered already (its shots came from a coverage pass)? */
const isCovered = (scene) => scene.shots.length > 1 && scene.shots.every((s) => s.view && s.framing);

/** Ask the text model to cover one scene and put the result in the story. Returns { removed, added }. */
async function coverScene({ project, config, scene, ctx }) {
  if (project.cut) throw new Error("The story is locked to a cut in Premiere: unlock it first (coverage changes the shots)");
  if (!scene || !scene.shots.length) throw new Error("There is no scene to cover");
  const llm = getProvider(config, "llm");
  const lim = P.videoLimits(config);
  const reply = await llm.run({ system: coverageSystem({ min: lim.min || 2, max: Number.isFinite(lim.max) ? lim.max : 10 }), prompt: buildCoveragePrompt(project, config, scene), json: true }, ctx);
  const shots = coverageShots(project, config, scene, extractJson(reply));
  return replaceScene(project, scene, shots);
}

module.exports = { VIEWS, coverageSystem, sceneLines, buildCoveragePrompt, coverageShots, replaceScene, sceneMedia, isCovered, coverScene };
