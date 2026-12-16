/* "Fill in details": the text model reads the script and writes the look of every character and
 * location (the description and the trait fields on the Cast and Locations tabs), so the image
 * model has something concrete to draw and draws it the same way in every shot.
 * Only empty fields are filled; nothing the user wrote is replaced. */

const { CHARACTER_TRAITS, LOCATION_TRAITS, findEntity, lookOf } = require("./design.js");
const { NARRATOR, extractJson } = require("./breakdown.js");

const keys = (traits) => traits.map(([k]) => k);
const shape = (traits, extra = "") => `{"name":"","description":"",${keys(traits).map((k) => `"${k}":""`).join(",")}${extra}}`;

const DETAILS_SYSTEM = `You are the casting director and production designer of a film that will be made with AI image generation. From the script, write the visual design of every listed character and location, so that an image model draws each one the same way in every shot.

Rules:
- Work from the script. Use every visual fact it gives (ages, clothes, props, era, season, relationships, the look of the film) and decide everything it leaves open, concretely and plausibly for this story. Never leave a choice open: no "or", "perhaps", "such as".
- Describe only what a camera sees. No personality, backstory or plot.
- People who are related should look related. Different characters must be easy to tell apart.
- Characters. "description": one sentence that identifies them at a glance (apparent age, gender, build, hair, signature outfit). Then: "age" (apparent age), "height" (in centimetres, plus how that compares to an average adult: "about 130 cm tall, chest-high to an adult"), "build", "face" (face shape, skin tone, eyes, notable features), "hair" (colour, length, style), "outfit" (the one outfit they wear through the film unless the script changes it, with colours), "palette" (their two to four key colours), "details" (distinctive marks, accessories, things always with them).
- "voice": one sentence on how the character SOUNDS, for a voice model: gender, apparent age, pitch, pace, accent, texture ("a ten-year-old American boy, light and high, soft-spoken, a little hesitant"). Nothing visual. Leave it out for characters who never speak.
- A name that stands for a group ("Choir", "Shoppers") is described as a group: who they are, roughly how many are seen, what they have in common.
- Locations. "description": one sentence that identifies the place. Then: "setting" (kind of place, era, region, season), "layout" (architecture and how the space is arranged), "props" (key furniture and objects, including every one the script mentions there), "lighting" (default light sources and quality), "palette", "details".
- A name that is not something to draw (nobody, a voice only, a blank screen or title card) gets "skip": true and no other fields.
- A field that already has a value is given to you: build on it, stay consistent with it, and leave it out of your answer.
- Keep every value short: a phrase or one sentence, under 30 words, plain text.
- Return every name exactly as it was given.

Answer with JSON only:
{"characters":[${shape(CHARACTER_TRAITS, ',"voice":""')}],"locations":[${shape(LOCATION_TRAITS)}]}`;

/** Has the user (or an earlier fill) written anything about how this looks? */
function hasDetails(e) {
  return !!(String(e.description || "").trim() || Object.values(e.traits || {}).some((v) => String(v || "").trim()));
}

/**
 * Entities the fill would work on: everything visible that has no description yet, or none of the
 * detail fields. (A design with a few fields left blank counts as finished: not everyone has
 * "distinctive details".) Once an entity is picked, every empty field of it is filled.
 */
function incomplete(project) {
  const speakers = new Set();
  for (const s of project.shots || []) for (const l of s.lines || []) speakers.add(String(l.speaker).toLowerCase());
  // A character who speaks also needs a voice description.
  const voiceless = (e) => speakers.has(String(e.name).toLowerCase()) && !String(e.voiceDesc || "").trim();
  // A character with no height cannot be drawn at the right size next to the others. Asked for once:
  // a model that leaves it out is not asked again on every run.
  const sizeless = (e) => !String(e.traits?.height || "").trim() && !e.heightAsked;
  const open = (list, traits, also = () => false) => (project[list] || []).filter((e) => e.name !== NARRATOR && !e.noSheet && (!String(e.description || "").trim() || !keys(traits).some((k) => String(e.traits?.[k] || "").trim()) || also(e)));
  return { cast: open("cast", CHARACTER_TRAITS, (e) => voiceless(e) || sizeless(e)), locations: open("locations", LOCATION_TRAITS) };
}

/** The script as written, or (when the story was built shot by shot) the shots written out. */
function storyText(project, max = 30000) {
  const script = String(project.script || "").trim();
  const text = script || (project.shots || []).map((s, i) => [
    `SHOT ${i + 1}: ${s.title}`, [s.characters?.length ? `who: ${s.characters.join(", ")}` : "", s.location ? `where: ${s.location}` : "", s.time ? `when: ${s.time}` : ""].filter(Boolean).join(" | "),
    s.description, s.imagePrompt && s.imagePrompt !== s.description ? `image: ${s.imagePrompt}` : "", ...(s.lines || []).map((l) => `${l.speaker}: ${l.text}`),
  ].filter(Boolean).join("\n")).join("\n\n");
  return text.length > max ? `${text.slice(0, max)}\n[script cut here]` : text;
}

function buildDetailsPrompt(project, config, only) {
  const all = incomplete(project);
  const todo = only ? { cast: all.cast.filter((e) => only.includes(e)), locations: all.locations.filter((e) => only.includes(e)) } : all;
  const shotsOf = (isCast, e) => (project.shots || []).map((s, i) => ({ s, i })).filter(({ s }) => isCast
    ? [...(s.characters || []), ...(s.lines || []).map((l) => l.speaker)].some((n) => String(n).toLowerCase() === e.name.toLowerCase())
    : String(s.location || "").toLowerCase() === e.name.toLowerCase()).map(({ i }) => i + 1);
  const entry = (isCast, traits) => (e) => {
    const nums = shotsOf(isCast, e);
    const known = [e.description ? `description: ${e.description}` : "", ...keys(traits).filter((k) => e.traits?.[k]).map((k) => `${k}: ${e.traits[k]}`), isCast && e.voiceDesc ? `voice: ${e.voiceDesc}` : ""].filter(Boolean);
    return `- ${e.name}${nums.length ? ` (shot${nums.length === 1 ? "" : "s"} ${nums.slice(0, 12).join(", ")}${nums.length > 12 ? "…" : ""})` : ""}${known.length ? `\n    already set: ${known.join("; ")}` : ""}`;
  };
  // Finished entities are context: the new designs must fit with them.
  const done = (list, all) => all.filter((e) => !list.includes(e) && e.name !== NARRATOR && hasDetails(e)).map((e) => `- ${e.name}: ${e.description || Object.values(e.traits).filter(Boolean).join("; ")}`);
  const context = [...done(todo.cast, project.cast || []), ...done(todo.locations, project.locations || [])];
  return [
    lookOf(project, config) ? `Look of the film: ${lookOf(project, config)}` : "",
    `Characters to design:\n${todo.cast.map(entry(true, CHARACTER_TRAITS)).join("\n") || "(none)"}`,
    `Locations to design:\n${todo.locations.map(entry(false, LOCATION_TRAITS)).join("\n") || "(none)"}`,
    context.length ? `Already designed (for consistency, do not return these):\n${context.join("\n")}` : "",
    `Script:\n${storyText(project)}`,
  ].filter(Boolean).join("\n\n");
}

/**
 * Write the model's answer into the project. Empty fields only, known fields only.
 * Returns { names: [entities that gained something], fields: count, skipped: [names marked not drawable] }.
 */
function applyDetails(project, json) {
  const out = { names: [], fields: 0, skipped: [] };
  const clean = (v) => (typeof v === "string" || typeof v === "number" ? String(v).replace(/\s+/g, " ").trim().slice(0, 400) : "");
  const run = (listName, traits, items) => {
    for (const item of Array.isArray(items) ? items : []) {
      const e = item && findEntity(project[listName], item.name);
      if (!e || e.name === NARRATOR) continue;
      if (item.skip === true) {
        // Nothing to draw (nobody, a title card): no design sheet is wanted for it.
        if (!hasDetails(e) && !(e.sheets || []).length) { e.noSheet = true; out.skipped.push(e.name); }
        continue;
      }
      let gained = 0;
      if (listName === "cast") e.heightAsked = true;
      if (!String(e.description || "").trim() && clean(item.description)) { e.description = clean(item.description); gained++; }
      e.traits = e.traits || {};
      for (const k of keys(traits)) {
        if (!String(e.traits[k] || "").trim() && clean(item[k])) { e.traits[k] = clean(item[k]); gained++; }
      }
      if (listName === "cast" && !String(e.voiceDesc || "").trim() && clean(item.voice)) { e.voiceDesc = clean(item.voice); gained++; }
      if (gained) { out.names.push(e.name); out.fields += gained; }
    }
  };
  const data = json && typeof json === "object" ? json : {};
  run("cast", CHARACTER_TRAITS, data.characters);
  run("locations", LOCATION_TRAITS, data.locations);
  return out;
}

/**
 * Ask the text model and apply its answers. `ask({ system, prompt, json })` returns the reply text.
 * Works through the list a few entries at a time, so a long cast never outgrows one reply; each
 * round sees what the earlier rounds designed and stays consistent with it.
 */
async function fillDetails(project, config, ask, { batch = 8, onProgress } = {}) {
  const todo = incomplete(project);
  const list = [...todo.cast, ...todo.locations];
  const out = { names: [], fields: 0, skipped: [] };
  if (!list.length) return { ...out, nothingToDo: true };
  for (let i = 0; i < list.length; i += batch) {
    const only = list.slice(i, i + batch);
    if (onProgress) onProgress(Math.min(i + batch, list.length), list.length);
    const text = await ask({ system: DETAILS_SYSTEM, prompt: buildDetailsPrompt(project, config, only), json: true });
    const r = applyDetails(project, extractJson(text));
    out.names.push(...r.names); out.skipped.push(...r.skipped); out.fields += r.fields;
  }
  return out;
}

module.exports = { DETAILS_SYSTEM, buildDetailsPrompt, applyDetails, fillDetails, incomplete, hasDetails, storyText };
