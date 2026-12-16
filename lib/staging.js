/* "Staging": the text model directs each shot as ONE still frame. A script says what happens
 * ("Claire sets a plate in front of Owen"); an image model also needs to be told where the camera
 * is, where everyone is in the frame, what each body is doing and how big people are next to each
 * other and to the furniture. Without that it falls back on what its reference pictures show: a
 * person standing straight, facing the camera, at whatever size the portrait had.
 * The staging is kept on the shot (shot.staging), shown on the shot card and can be edited there. */

const { findEntity, shotCast, lookOf, stagingSource, VIEW_TEXT, normView } = require("./design.js");
const QA = require("./qa.js");
const { extractJson } = require("./breakdown.js");

const STAGING_SYSTEM = `You are the director and storyboard artist of a film whose frames are made by an AI image model. For every shot you are given, write its staging: a description of ONE still photograph, taken at the single most telling moment of the shot, precise enough that two artists would draw the same frame.

Write each staging as one paragraph of plain prose in the present tense, 60 to 110 words, in this order:
1. Camera: shot size, camera height and angle, and where the camera stands ("Medium two-shot at eye level, from across the table"). Use the framing the shot gives; choose one when it gives none.
2. Each character in the frame, by name: where in the frame (frame-left, frame-right, centre; foreground, midground, background), body position (standing, sitting on what, kneeling, leaning), which way the body and the face are turned, what each hand is doing, where the eyes look, and the expression of this moment. People act and look at each other or at what they are doing; nobody poses for the camera unless the shot says so.
3. Scale: how big the characters are next to each other and next to the furniture, from their ages and heights ("Owen, a small nine-year-old, comes up to Claire's chest; the table top is level with his ribs"). Say how much of each body the frame shows ("cut off at the waist", "head and shoulders", "full figure, small in the frame").
4. The set: which pieces of the location's furniture and props are in view and where, and how the characters touch or use them. Use what the location lists; every piece exists once.
5. Light, in a few words, when the shot or the time of day gives it.

Rules:
- Keep everything the shot says: every action, object and constraint. Add only what is needed to fix the frame. Decide what is open; never offer alternatives ("or", "perhaps").
- A still frame: one moment. No movement over time, no camera moves, no sound, no dialogue, no thoughts or feelings that cannot be seen.
- Only the characters listed for the shot are in the frame. A shot with nobody listed has no people in it.
- A character who is seen on a screen (a TV, a monitor, a phone, a video call, a recording) or in a picture on the wall is inside that screen or picture and nowhere else: say so in so many words ("Cornelius is seen only on the wall TV; nobody sits in the chair facing Doug"), give that character no seat and no place in the room, and say where the screen is in the frame and how much of it the character fills.
- Do not describe faces, hair or clothes: reference pictures supply those. Call characters by their names.
- Keep continuity inside a scene: characters stay on the same side of the frame from shot to shot unless the action moves them, and furniture stays where it was.
- "view": the wall of the place the camera faces: "front" (the far wall, from the entrance), "reverse" (the entrance, from the far end), "left" or "right" (the left-hand or right-hand wall as seen from the entrance). Keep the view a shot gives.
- A shot's "director" note is the director's own word on this frame: follow it exactly, before everything else, the blocking and the shot's other words included.
- "avoid": problems the director has seen in this film's pictures: write the staging so that they cannot happen (say where each body is next to the thing it must not pass through).
- The shot's own words come first. Where the shot puts someone (in a seat, in a car, at a window, in bed, on the ground), they are there, even when the scene's blocking puts them elsewhere: the blocking says where people are when the shot does not. Never move a character out of the place the shot gives them.
- Bodies and solid things: nobody passes through a wall, a door, a table or a vehicle. A person inside a vehicle sits in it and is seen through its window or windscreen, cut off by the window frame. A person at a vehicle's window from outside stands on the ground beside the door, bent at the waist, head and shoulders at the open window and below the roof line, the head outside the car. Say which side of the vehicle faces the camera and where the roof line is next to the heads.
- Where the scene's blocking is given, everyone is where it puts them, unless the shot says otherwise. Work out from the view who is frame-left and who is frame-right: facing the far wall, the left-hand side of the room is frame-left; facing the entrance, it is frame-right; facing the left wall, the entrance side is frame-right; facing the right wall, the entrance side is frame-left. In a conversation each person stays on their own side of the frame.
- A shot that is text on a plain screen (a title card) or has nothing to stage gets "skip": true and no staging.
- Plain text only: no line breaks, lists, quotes around the paragraph or Markdown.

- "frame": for each character in the frame, the side of the frame they are on: "left", "centre" or "right" (the video model is told from it whose mouth moves when someone speaks). Two people side by side are never on the same side.

Answer with JSON only, one entry per shot you were asked for, with its number:
{"shots":[{"shot":1,"staging":"","view":"front","frame":{"Name":"left"}}]}`;

/** Is there anything to draw in this shot? A title card on "Black" with nobody in it has nothing to stage. */
function drawable(project, shot) {
  if (shotCast(project, shot).length) return true;
  const loc = findEntity(project.locations, shot.location);
  if (loc) return !loc.noSheet;
  return !!String(shot.description || shot.imagePrompt || "").trim() && !/\b(title card|text on (a )?(black|white|plain)|black screen)\b/i.test(`${shot.title} ${shot.description} ${shot.imagePrompt}`);
}

/**
 * "ok" (has a staging written from what the shot says now), "edited" (the user wrote or changed it:
 * never replaced automatically), "stale" (the shot changed since), "missing", or "none" (nothing to stage).
 */
function stagingStatus(project, shot) {
  if (shot.stagingSkip === stagingSource(shot) || !drawable(project, shot)) return String(shot.staging || "").trim() ? "edited" : "none";
  if (!String(shot.staging || "").trim()) return "missing";
  if (shot.stagingBy === "user") return "edited";
  return shot.stagingFor === stagingSource(shot) ? "ok" : "stale";
}

/** Shots the staging pass would write: missing or out of date. `only` narrows it to some shots. */
function needsStaging(project, only = null) {
  return (only || project.shots || []).filter((s) => ["missing", "stale"].includes(stagingStatus(project, s)));
}

const clean = (v) => String(v || "").replace(/\s+/g, " ").trim();

function buildStagingPrompt(project, config, shots) {
  const all = project.shots || [];
  const cast = new Set(), places = new Set();
  for (const s of shots) {
    for (const c of shotCast(project, s)) cast.add(c);
    const loc = findEntity(project.locations, s.location);
    if (loc) places.add(loc);
  }
  const t = (e, keys) => keys.filter((k) => clean(e.traits?.[k])).map((k) => `${k}: ${clean(e.traits[k])}`);
  const castLines = [...cast].map((c) => `- ${c.name}: ${[clean(c.description), ...t(c, ["age", "height", "build"])].filter(Boolean).join("; ") || "(no details given: judge from the script)"}`);
  const placeLines = [...places].map((l) => `- ${l.name}: ${[clean(l.description), ...t(l, ["setting", "layout", "props", "lighting"])].filter(Boolean).join("; ") || "(no details given: judge from the script)"}`);
  // The open issues logged for the film's pictures that concern a shot: the staging keeps clear of them.
  const avoid = (s) => {
    let list = [];
    try { list = QA.issuesFor(project, config, s); } catch { list = []; }
    return list.length ? [`  avoid: ${list.map((i) => clean(i.text)).join("; ")}`] : [];
  };
  const entry = (s) => {
    const n = all.indexOf(s) + 1;
    const who = shotCast(project, s).map((c) => c.name);
    return [
      `SHOT ${n}: ${clean(s.title)}`,
      `  who: ${who.join(", ") || "nobody"} | where: ${clean(s.location) || "not given"}${s.time ? ` | when: ${clean(s.time)}` : ""}${s.framing ? ` | framing: ${clean(s.framing)}` : ""}${s.view && VIEW_TEXT[s.view] ? ` | view: ${s.view} (${VIEW_TEXT[s.view]})` : ""}`,
      s.description ? `  action: ${clean(s.description)}` : "",
      s.imagePrompt && clean(s.imagePrompt) !== clean(s.description) ? `  picture: ${clean(s.imagePrompt)}` : "",
      clean(s.stagingNote) ? `  director: ${clean(s.stagingNote)}` : "",
      ...avoid(s),
      ...(s.lines || []).slice(0, 6).map((l) => `  ${l.speaker}${l.direction ? ` (${clean(l.direction)})` : ""}: ${clean(l.text).slice(0, 160)}`),
    ].filter(Boolean).join("\n");
  };
  // The staging of the shot before the first one asked for: the frame to stay continuous with.
  const first = all.indexOf(shots[0]);
  const prev = first > 0 ? all[first - 1] : null;
  const before = prev && clean(prev.staging) && clean(prev.location).toLowerCase() === clean(shots[0].location).toLowerCase()
    ? `The shot before these (shot ${first}, same place) was staged as follows. It is for the continuity of the place and of the sides of the frame only: where it disagrees with a shot's own words or its director's note, those win. ${clean(prev.staging)}` : "";
  // Where everyone is in each scene (its blocking), once per scene.
  const blocked = [];
  for (const s of shots) {
    const b = clean(s.blocking);
    if (b && !blocked.some((x) => x.b === b)) blocked.push({ b, where: clean(s.location) || "the scene" });
  }
  return [
    lookOf(project, config) ? `Look of the film: ${lookOf(project, config)}` : "",
    castLines.length ? `Characters:\n${castLines.join("\n")}` : "",
    placeLines.length ? `Locations:\n${placeLines.join("\n")}` : "",
    blocked.length ? `Blocking (where everyone is):\n${blocked.map((x) => `- ${x.where}: ${x.b}`).join("\n")}` : "",
    before,
    `Shots to stage (dialogue is given only so you know the moment; it is not part of the picture):\n\n${shots.map(entry).join("\n\n")}`,
  ].filter(Boolean).join("\n\n");
}

/** Write the model's answer onto the shots it was asked about. Returns { staged: [shots], skipped: [shots] }. */
function applyStaging(project, json, shots) {
  const out = { staged: [], skipped: [] };
  const all = project.shots || [];
  const items = json && Array.isArray(json.shots) ? json.shots : Array.isArray(json) ? json : [];
  for (const item of items) {
    const shot = item && all[Number(item.shot) - 1];
    if (!shot || !shots.includes(shot) || out.staged.includes(shot) || out.skipped.includes(shot)) continue;
    const text = clean(typeof item.staging === "string" ? item.staging : "").replace(/^["“]|["”]$/g, "").slice(0, 1200);
    if (item.skip === true || !text) {
      // Nothing to stage: remembered, so the shot is not asked about again until it changes.
      if (item.skip === true) { shot.stagingSkip = stagingSource(shot); out.skipped.push(shot); }
      continue;
    }
    shot.staging = text;
    // The side the camera faces, when the shot did not say: the staging has just decided it.
    if (!shot.view && normView(item.view)) shot.view = normView(item.view);
    shot.stagingFor = stagingSource(shot);
    // Where each person is in the frame, kept with the staging it belongs to.
    const frame = item.frame && typeof item.frame === "object" && !Array.isArray(item.frame) ? Object.fromEntries(Object.entries(item.frame).map(([k, v]) => [clean(k), String(v || "").toLowerCase().replace(/^frame[- ]/, "")]).filter(([k, v]) => k && /^(left|right|centre|center|middle)$/.test(v)).map(([k, v]) => [k, v === "center" || v === "middle" ? "centre" : v])) : null;
    if (frame && Object.keys(frame).length) { shot.framePos = frame; shot.framePosFor = shot.stagingFor; } else { delete shot.framePos; delete shot.framePosFor; }
    delete shot.stagingBy;
    delete shot.stagingSkip;
    out.staged.push(shot);
  }
  return out;
}

/**
 * Ask the text model to stage the shots that need it (or `only` those among some shots; `force`
 * restages the given shots whatever their state). `ask({ system, prompt, json })` returns the reply
 * text. A few shots per request, in story order, so each round can stay continuous with the last.
 */
async function stageShots(project, config, ask, { only = null, force = false, batch = 6, onProgress } = {}) {
  const todo = force ? (only || project.shots || []).filter((s) => drawable(project, s)) : needsStaging(project, only);
  const out = { staged: [], skipped: [], asked: todo.length, revised: [] };
  for (let i = 0; i < todo.length; i += batch) {
    const part = todo.slice(i, i + batch);
    if (onProgress) onProgress(Math.min(i + batch, todo.length), todo.length);
    const text = await ask({ system: STAGING_SYSTEM, prompt: buildStagingPrompt(project, config, part), json: true });
    const r = applyStaging(project, extractJson(text), part);
    out.staged.push(...r.staged); out.skipped.push(...r.skipped);
    // A second look: a staging that goes against its own shot (who is where, in or out of what, what they hold) is written again.
    if (config.image.stagingReview !== false && r.staged.length) {
      try {
        const fixed = await reviewStaging(project, config, ask, r.staged);
        out.revised.push(...fixed);
      } catch { /* the first answer stands */ }
    }
  }
  return out;
}

const REVIEW_SYSTEM = `You check the staging of shots of a film made by AI before their pictures are drawn. For each shot you are given what the shot says (its action, picture, director's note, the problems to avoid) and the staging that was written for it. A staging is wrong when it goes against the shot: a character somewhere else than the shot puts them (in a car or out of it, seated or standing, at a window), a character missing or added, an object in the wrong hands, a director's note not followed, a problem to avoid made possible (a head through a roof, a body through a wall or a door), or people of impossible sizes.

For each shot whose staging is wrong, write the corrected staging: the same paragraph form and length (60 to 110 words: camera, each character's place in the frame, pose and gaze, sizes, the set, light), changed only where it was wrong. Leave out the shots that are right.

Answer with JSON only: {"fixes":[{"shot":1,"wrong":"what was wrong, in a few words","staging":"the corrected staging"}]}`;

/** Look again at stagings just written, against their shots; rewrite the ones that go against them. Returns [{ shot, wrong }]. */
async function reviewStaging(project, config, ask, shots) {
  const all = project.shots || [];
  const lines = shots.map((s) => {
    const n = all.indexOf(s) + 1;
    const who = shotCast(project, s).map((c) => c.name);
    let avoid = [];
    try { avoid = QA.issuesFor(project, config, s).map((i) => clean(i.text)); } catch { avoid = []; }
    return [
      `SHOT ${n}: ${clean(s.title)}`,
      `  who: ${who.join(", ") || "nobody"}${s.framing ? ` | framing: ${clean(s.framing)}` : ""}`,
      s.description ? `  action: ${clean(s.description)}` : "",
      s.imagePrompt && clean(s.imagePrompt) !== clean(s.description) ? `  picture: ${clean(s.imagePrompt)}` : "",
      clean(s.stagingNote) ? `  director: ${clean(s.stagingNote)}` : "",
      avoid.length ? `  avoid: ${avoid.join("; ")}` : "",
      `  STAGING: ${clean(s.staging)}`,
    ].filter(Boolean).join("\n");
  });
  const json = extractJson(await ask({ system: REVIEW_SYSTEM, prompt: lines.join("\n\n"), json: true }));
  const out = [];
  for (const f of json && Array.isArray(json.fixes) ? json.fixes : []) {
    const shot = all[Number(f && f.shot) - 1];
    const text = clean(f && f.staging).replace(/^["“]|["”]$/g, "").slice(0, 1200);
    if (!shot || !shots.includes(shot) || text.length < 40) continue;
    shot.staging = text;
    shot.stagingFor = stagingSource(shot);
    delete shot.framePos; delete shot.framePosFor; // the sides of the frame are read from the new words
    out.push({ shot, wrong: clean(f.wrong) });
  }
  return out;
}

// A cut's own version of a shot is staged in the film as that cut sees it (lib/alts.js).
const Alts = require("./alts.js");
module.exports = {
  STAGING_SYSTEM, REVIEW_SYSTEM, stagingSource,
  stagingStatus: (project, shot) => stagingStatus(Alts.homeOf(project, shot), shot),
  needsStaging: (project, only = null) => needsStaging(Alts.homeOfAll(project, only), only),
  buildStagingPrompt: (project, config, shots) => buildStagingPrompt(Alts.homeOfAll(project, shots), config, shots),
  applyStaging: (project, json, shots) => applyStaging(Alts.homeOfAll(project, shots), json, shots),
  stageShots: (project, config, ask, opts = {}) => stageShots(Alts.homeOfAll(project, opts.only), config, ask, opts),
  reviewStaging: (project, config, ask, shots) => reviewStaging(Alts.homeOfAll(project, shots), config, ask, shots),
};
