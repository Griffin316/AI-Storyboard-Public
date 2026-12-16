/* Blocking: where everyone is in a scene, decided once for the whole scene before its shots are staged.
 *
 * A shot staged on its own knows who is in it but not where they are in the room, so the next shot can
 * put the same two people the other way round, or across a table that was not there. The text model is
 * given one scene (its place, its people, its beats and lines) and answers with the layout of the place,
 * where each character is (against which wall, at which piece of furniture, next to or across from whom),
 * which way they face, and who moves where during the scene. It also says which wall each shot's camera
 * faces (front: the far wall, from the entrance; reverse: the entrance, from the far end; left / right:
 * the side walls as seen from the entrance), so that every shot sees the room from a side that is drawn.
 *
 * The blocking is kept as text on every shot of the scene (shot.blocking), shown and edited on the scene,
 * and given to the staging, which turns it into frame-left and frame-right for each shot. */

const { extractJson, normView } = require("./breakdown.js");
const { findEntity, shotCast, lookOf, VIEW_TEXT, isTitleCard } = require("./design.js");
const { getProvider } = require("./providers.js");

const clean = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim();

const BLOCKING_SYSTEM = `You are the director of a film whose shots are made by AI, one picture per shot. Before the scene is shot, decide its blocking: where everyone is in the place, so that every shot of the scene agrees with every other.

The place has four walls, named as seen from its entrance: the entrance wall, the far wall, the left wall and the right wall.

Decide:
- "layout": the place in one or two sentences: where the entrance is, what stands against each wall and in the middle (furniture, windows, doors), using what the location lists.
- "positions": for each character in the scene: "where" they are (against which wall, at or on which piece of furniture, next to or across from whom, how far apart) and "faces" (which wall or which person they face). Positions are where they are for most of the scene; people across a table face each other.
- "moves": who moves where during the scene and at which beat, or "" when nobody moves.
- "shots": for each beat, the wall the camera faces ("view"): "front" (the far wall, the camera at the entrance), "reverse" (the entrance, from the far end), "left" or "right" (the left or right wall). Choose the view that shows the beat's people with their faces toward the camera and the right part of the room behind them. In a conversation the two people are seen from opposite views (shot and reverse shot), and the camera stays on one side of the line between them.

Keep what the script says: someone the script puts in a vehicle, a seat or a bed is there (say so: "in the driver's seat of the Buick"), and someone who talks to them through a window stands outside it. Decide what is open; never offer alternatives. Answer with JSON only:
{"layout":"","positions":[{"name":"","where":"","faces":""}],"moves":"","shots":[{"beat":1,"view":"front"}]}`;

/** The blocking as one paragraph of text, from the model's answer (an object or text already). */
function formatBlocking(b) {
  if (!b) return "";
  if (typeof b === "string") return clean(b);
  if (typeof b !== "object") return "";
  const pos = (Array.isArray(b.positions) ? b.positions : []).filter((p) => p && clean(p.name)).map((p) => `${clean(p.name)}: ${[clean(p.where), clean(p.faces) ? `facing ${clean(p.faces).replace(/^facing\s+/i, "")}` : ""].filter(Boolean).join(", ")}.`);
  const layout = clean(b.layout), moves = clean(b.moves);
  return [layout ? `${layout.replace(/\.$/, "")}.` : "", ...pos, moves && !/^(none|nobody|no one|-)\.?$/i.test(moves) ? `Moves: ${moves.replace(/\.$/, "")}.` : ""].filter(Boolean).join(" ").replace(/\.\./g, ".");
}

/** The scene's blocking: the text kept on its shots ("" when it has none yet). */
const sceneBlocking = (scene) => clean((scene.shots.find((s) => clean(s.blocking)) || {}).blocking);

/** Does this scene need blocking: people in it to place, and none placed yet? Title cards and empty places do not. */
function needsBlocking(project, scene) {
  if (sceneBlocking(scene)) return false;
  const people = new Set();
  for (const s of scene.shots) if (!isTitleCard(project, s)) for (const c of shotCast(project, s)) people.add(c);
  return people.size > 0;
}

/** Shots of a blocked scene that were added later get its blocking too. Returns how many were filled. */
function spreadBlocking(scene) {
  const b = sceneBlocking(scene);
  let n = 0;
  if (b) for (const s of scene.shots) if (!clean(s.blocking)) { s.blocking = b; n++; }
  return n;
}

function buildBlockingPrompt(project, config, scene) {
  const loc = findEntity(project.locations || [], scene.location);
  const people = [];
  for (const s of scene.shots) for (const c of shotCast(project, s)) if (!people.includes(c)) people.push(c);
  const t = (e, keys) => keys.filter((k) => clean(e.traits?.[k])).map((k) => `${k}: ${clean(e.traits[k])}`);
  const beats = scene.shots.map((s, i) => [
    `BEAT ${i + 1}: ${clean(s.title)}${s.framing ? ` (${clean(s.framing)})` : ""}${s.view ? ` [view given: ${s.view}]` : ""}`,
    `  seen: ${shotCast(project, s).map((c) => c.name).join(", ") || "nobody"}`,
    clean(s.description) ? `  action: ${clean(s.description)}` : "",
    ...(s.lines || []).slice(0, 6).map((l) => `  ${l.speaker}: ${clean(l.text).slice(0, 160)}`),
  ].filter(Boolean).join("\n"));
  return [
    lookOf(project, config) ? `Look of the film: ${lookOf(project, config)}` : "",
    `The place: ${clean(scene.location) || "not named"}${scene.time ? `, ${clean(scene.time)}` : ""}.${loc ? ` ${[clean(loc.description), ...t(loc, ["setting", "layout", "props"])].filter(Boolean).join("; ")}` : ""}`,
    people.length ? `People in the scene:\n${people.map((c) => `- ${c.name}: ${[clean(c.description), ...t(c, ["age", "height"])].filter(Boolean).join("; ") || "(judge from the script)"}`).join("\n")}` : "",
    `The scene, beat by beat (a view given is kept):\n\n${beats.join("\n\n")}`,
  ].filter(Boolean).join("\n\n");
}

/** Put the model's blocking on the scene's shots, and the view on each shot that has none. Returns the text. */
function applyBlocking(scene, json) {
  const text = formatBlocking(json && (json.layout || json.positions) ? json : json && json.blocking);
  if (!text) throw new Error("The text model gave no blocking");
  for (const s of scene.shots) s.blocking = text;
  const items = json && Array.isArray(json.shots) ? json.shots : [];
  for (const it of items) {
    const s = it && scene.shots[Number(it.beat ?? it.shot) - 1];
    const v = s && normView(it.view);
    if (s && v && !s.view) s.view = v;
  }
  return text;
}

/** Ask the text model for a scene's blocking and keep it on its shots. Returns the text. */
async function blockScene({ project, config, scene, ctx }) {
  // The staging's own model, when one is set (image.stagingProvider / stagingModel).
  const ic = config.image || {};
  const name = ic.stagingProvider || config.llm.provider;
  const base = (config.llm.providers || {})[name] || {};
  const llm = getProvider({ ...config, llm: { ...config.llm, provider: name, providers: { ...config.llm.providers, [name]: ic.stagingModel ? { ...base, model: ic.stagingModel } : base } } }, "llm");
  const reply = await llm.run({ system: BLOCKING_SYSTEM, prompt: buildBlockingPrompt(project, config, scene), json: true }, ctx);
  return applyBlocking(scene, extractJson(reply));
}

module.exports = { BLOCKING_SYSTEM, VIEW_TEXT, formatBlocking, sceneBlocking, needsBlocking, spreadBlocking, buildBlockingPrompt, applyBlocking, blockScene };
