/* Script → shots.
 *
 * Rule-based parser (no AI). Shot boundaries:
 *   - "SHOT 3: title", "## Shot", "Scene 2 - title"
 *   - screenplay sluglines "INT. WIZARD TOWER - NIGHT" (also set location + time for following shots)
 *   - separator lines "---"
 *   - if none of the above appear, each blank-line paragraph is a shot
 *     (dialogue-only paragraphs attach to the shot before them).
 * Inside a shot:
 *   - "WIZARD: Hello there."           inline dialogue (speaker in CAPS or a known cast name)
 *   - "WIZARD" on its own line, then dialogue lines (screenplay style); "(whispering)" = delivery
 *   - "> Once upon a time..."           narration (speaker = Narrator)
 *   - [who: Merlin, Owl] [where: Tower] [when: Night] [framing: close-up] [view: reverse]
 *     [image: ...] [motion: ...] [duration: 6]        explicit labels / overrides
 *   - anything else is the shot's action.
 * Characters in a shot = [who:] if given, else its speakers plus any known character named in the action.
 */

const { uid } = require("./util.js");

/** "reverse", "back", "Left wall"… → front | reverse | left | right (the wall the camera faces); "" when it is none of them. */
function normView(v) {
  const s = String(v || "").trim().toLowerCase();
  if (!s) return "";
  if (/^(rev|back|other|entrance|toward the entrance)/.test(s)) return "reverse";
  if (/^left/.test(s)) return "left";
  if (/^right/.test(s)) return "right";
  if (/^(front|far|forward|main)/.test(s)) return "front";
  return "";
}

const NARRATOR = "Narrator";
const SHOT_RE = /^\s*(?:#{1,6}\s*)?(?:shot|scene)\b\s*([\w.-]*)\s*[:.\-–—]?\s*(.*)$/i;
const SLUG_RE = /^\s*(?:#{1,6}\s*)?((?:INT|EXT|INT\.?\/EXT|I\/E|EST)\.?\s+.*)$/;
const SEP_RE = /^\s*(?:-{3,}|\*{3,}|={3,})\s*$/;
// Labels: [who: Merlin, Owl] [where: Tower]. Several can share a line, alone or after other text.
const TAG_KEYS = "image|img|motion|camera|duration|dur|who|characters|where|location|when|time|framing|shot|view|side";
const TAG_G = new RegExp(`\\[\\s*(${TAG_KEYS})\\s*:\\s*([^\\[\\]]*?)\\s*\\]`, "gi");

/** Pull every label out of a line: { tags: [[key, value]…], rest: the line without them }. */
function extractTags(line) {
  const tags = [...String(line).matchAll(TAG_G)].map((m) => [m[1].toLowerCase(), m[2]]);
  return { tags, rest: tags.length ? String(line).replace(TAG_G, " ").replace(/\s+/g, " ").trim() : String(line).trim() };
}
const NARR_RE = /^\s*>\s?(.*)$/;
const INLINE_RE = /^\s*([A-Za-z][A-Za-z0-9 .'_-]{0,30}?)\s*(?:\(([^)]*)\))?\s*:\s*(.+)$/;
const CUE_RE = /^\s*([A-Z][A-Z0-9 .'_-]{0,30}?)\s*(?:\(([^)]*)\))?\s*$/;
const PAREN_RE = /^\s*\(([^)]*)\)\s*$/;
const EXTENSIONS = /^(v\.?o\.?|o\.?s\.?|o\.?c\.?|cont'?d|continued|off|voice ?over)$/i;

function titleCase(name) {
  const n = String(name || "").trim().replace(/\s+/g, " ");
  if (n !== n.toUpperCase() && n !== n.toLowerCase()) return n; // already mixed case: keep as written
  return n.toLowerCase().replace(/(^|[\s'-])([a-z])/g, (m, a, b) => a + b.toUpperCase());
}

function isUpper(s) {
  return /[A-Z]/.test(s) && s === s.toUpperCase();
}

function directionFrom(paren) {
  if (!paren) return "";
  const p = paren.trim();
  return EXTENSIONS.test(p) ? "" : p;
}

function splitList(s) {
  return String(s || "").split(/\s*[,;&]\s*|\s+and\s+/i).map((x) => titleCase(x)).filter(Boolean);
}

/** "INT. WIZARD TOWER - NIGHT" → { location: "Wizard Tower", time: "Night" } */
function parseSlug(slug) {
  const body = slug.replace(/^\s*(INT\.?\/EXT|INT|EXT|I\/E|EST)\.?\s*/i, "");
  const parts = body.split(/\s+[-–—]+\s+/).map((p) => p.trim()).filter(Boolean);
  return { location: titleCase(parts[0] || ""), time: parts.length > 1 ? titleCase(parts[parts.length - 1]) : "" };
}

function newShot(title = "") {
  return {
    id: uid("shot"), title, characters: [], location: "", time: "", framing: "",
    description: "", imagePrompt: "", motionPrompt: "", duration: null, lines: [],
    image: null, video: null, card: null,
  };
}

function newLine(speaker, text, direction = "") {
  return { id: uid("line"), speaker, text, direction, voice: "", audio: null };
}

function mentions(text, name) {
  if (!name) return false;
  return new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text);
}

/** Fill shot.characters from speakers + names mentioned in the action (unless set explicitly). */
/** "(whispering) Put it back." → the note in brackets is how to say it, not something to say. */
function splitDelivery(text, direction = "") {
  const m = /^\(([^)]{1,120})\)\s*(\S[\s\S]*)$/.exec(String(text || "").trim());
  if (!m) return { text, direction };
  const note = directionFrom(m[1]);
  return { text: m[2], direction: [direction, note].filter(Boolean).join(", ") };
}

/** "none", "nobody", "-"… in a who label: the shot has no characters. */
function isNobody(name) {
  return /^(none|nobody|no one|no-one|n\/a|na|empty|-|–|—)$/i.test(String(name || "").trim());
}

function inferCharacters(shot, knownNames) {
  // A who label, even "[who: none]", is the author's word: nothing is guessed on top of it.
  const given = shot.whoGiven;
  delete shot.whoGiven;
  if (given || shot.characters.length) return shot;
  const out = [];
  const add = (n) => { if (n && n !== NARRATOR && !out.some((x) => x.toLowerCase() === n.toLowerCase())) out.push(n); };
  for (const n of knownNames) if (mentions(`${shot.description} ${shot.imagePrompt}`, n)) add(n);
  for (const l of shot.lines) add(l.speaker);
  shot.characters = out;
  return shot;
}

function parseScript(script, { cast = [], narrator = NARRATOR, defaultDuration = 5 } = {}) {
  const known = new Set(cast.map((c) => String(c.name || "").toLowerCase()).filter(Boolean));
  known.add(narrator.toLowerCase());
  const lines = String(script || "").replace(/\r\n?/g, "\n").split("\n");
  const explicit = lines.some((l) => SHOT_RE.test(l) || SLUG_RE.test(l) || SEP_RE.test(l));

  const shots = [];
  let shot = null;
  let cue = null;
  let paraFresh = true;
  let scene = { location: "", time: "" }; // carried from the last slugline
  const action = [];

  const flushAction = () => {
    if (shot && action.length) shot.description = [shot.description, action.join(" ")].filter(Boolean).join(" ");
    action.length = 0;
  };
  const startShot = (title) => {
    flushAction();
    shot = newShot(title);
    shot.location = scene.location;
    shot.time = scene.time;
    shots.push(shot);
    cue = null;
  };
  const ensureShot = () => { if (!shot) startShot(""); };
  const addLine = (speaker, text, direction) => {
    ensureShot();
    ({ text, direction } = splitDelivery(text, direction));
    const last = shot.lines[shot.lines.length - 1];
    if (cue && cue.merge && last && last.speaker === speaker && last.direction === direction) last.text += " " + text;
    else shot.lines.push(newLine(speaker, text, direction));
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) {
      cue = null;
      if (!explicit) { flushAction(); paraFresh = true; }
      continue;
    }
    // Labels written after other text are handled as a line of their own, right after that text.
    const tagged = extractTags(line);
    if (tagged.tags.length && tagged.rest) {
      lines.splice(i, 1, tagged.rest, tagged.tags.map(([k, v]) => `[${k}: ${v}]`).join(" "));
      i--;
      continue;
    }
    const fresh = paraFresh;
    paraFresh = false;
    let m;
    if (tagged.tags.length) {
      ensureShot();
      for (const [key, v] of tagged.tags) {
        if (key === "image" || key === "img") shot.imagePrompt = v;
        else if (key === "motion" || key === "camera") shot.motionPrompt = v;
        else if (key === "who" || key === "characters") { shot.characters = splitList(v).filter((n) => !isNobody(n)); shot.whoGiven = true; if (!shot.characters.length) shot.nobody = true; }
        else if (key === "where" || key === "location") { shot.location = titleCase(v); scene = { ...scene, location: shot.location }; }
        else if (key === "when" || key === "time") { shot.time = titleCase(v); scene = { ...scene, time: shot.time }; }
        else if (key === "framing" || key === "shot") shot.framing = v;
        else if (key === "view" || key === "side") { const nv = normView(v); if (nv) shot.view = nv; }
        else shot.duration = Number(v) || null;
      }
      continue;
    }
    if (SEP_RE.test(line)) { startShot(""); continue; }
    if ((m = SHOT_RE.exec(line))) { startShot((m[2] || (m[1] ? `Shot ${m[1]}` : "")).trim()); continue; }
    if ((m = SLUG_RE.exec(line)) && isUpper(m[1].replace(/[^A-Za-z]/g, "") || "a")) {
      scene = parseSlug(m[1]);
      startShot(m[1].trim());
      continue;
    }
    if ((m = NARR_RE.exec(line))) { addLine(narrator, m[1].trim(), ""); continue; }

    if (cue) {
      if ((m = PAREN_RE.exec(line))) { cue.direction = directionFrom(m[1]); cue.merge = false; continue; }
      addLine(cue.speaker, line, cue.direction);
      cue.merge = true;
      continue;
    }

    if ((m = INLINE_RE.exec(line)) && (isUpper(m[1]) || known.has(m[1].trim().toLowerCase()))) {
      addLine(titleCase(m[1]), m[3].trim(), directionFrom(m[2]));
      continue;
    }

    const nextLine = (lines[i + 1] || "").trim();
    if ((m = CUE_RE.exec(line)) && isUpper(m[1]) && m[1].trim().split(/\s+/).length <= 4 && nextLine && !SLUG_RE.test(nextLine)) {
      ensureShot();
      cue = { speaker: titleCase(m[1]), direction: directionFrom(m[2]), merge: false };
      continue;
    }

    if (!explicit && shot && fresh && (shot.description || action.length)) startShot("");
    ensureShot();
    action.push(line);
  }
  flushAction();

  // Everyone who speaks anywhere, plus the known cast, can be detected in action text.
  const names = new Set(cast.map((c) => c.name).filter(Boolean));
  for (const s of shots) for (const l of s.lines) names.add(l.speaker);
  names.delete(narrator);

  return shots
    .filter((s) => s.description || s.lines.length || s.imagePrompt || s.title)
    .map((s, i) => finalizeShot(inferCharacters(s, [...names]), i, defaultDuration));
}

function finalizeShot(s, i, defaultDuration) {
  if (!s.title || SLUG_RE.test(s.title)) {
    const fromAction = s.description ? s.description.split(/(?<=[.!?])\s/)[0].slice(0, 60) : "";
    s.title = s.title && !fromAction ? s.title : fromAction || s.title || `Shot ${i + 1}`;
  }
  if (!s.imagePrompt) s.imagePrompt = s.description || s.title;
  if (!s.motionPrompt) s.motionPrompt = s.description || s.imagePrompt || s.title;
  if (!s.duration) s.duration = defaultDuration;
  return s;
}

/* ---------------- AI breakdown ---------------- */

function breakdownSystem({ maxSeconds = 10, minSeconds = 2 } = {}) {
  return `You are a storyboard artist and first assistant director for AI-generated short films.
Break the story script into an ordered list of shots. Each shot becomes ONE still image, then ONE image-to-video clip of ${minSeconds}-${maxSeconds} seconds (a hard limit of the video model), plus zero or more voice clips laid over it.
Rules:
- Keep every word of spoken dialogue and narration from the script, in order, assigned to the right speaker. Do not invent dialogue. Use "Narrator" for narration.
- Speech runs at about 2.6 words per second. If a shot's lines would take longer than about ${Math.max(1, maxSeconds - 1)} seconds, split it into several shots. A single long speech may be split between shots at sentence boundaries.
- Cover each scene the way it is shot and cut, not one picture per story beat: open on a wide master that shows where everyone is; play dialogue in shot and reverse shot (singles, close-ups, over-the-shoulders), each line over the shot that shows who says it or over a reaction of the listener; add reactions and inserts of objects the story turns on; go closer as the scene gets more intense. Never two shots in a row of the same people at the same size from the same side. A beat with no dialogue and one action can stay one shot.
- view: the wall of the place the camera faces: "front" (the far wall, the camera at the entrance), "reverse" (the entrance, from the far end), "left" or "right" (the left-hand or right-hand wall as seen from the entrance). Decide where everyone is in the place and keep them there; then pick each shot's view so it shows who it should with the right part of the room behind them. In a conversation the two sides are filmed from opposite views, and the camera stays on one side of the line between them.
- characters in a shot are the people visible in it: a line can be heard over a shot of someone else (the speaker is then off screen).
- Label every shot: characters (names visible in frame, not the narrator), location (a short reusable name, identical spelling every time the same place appears), time (e.g. Night), framing (shot size + camera angle/movement), action (what happens, one or two sentences).
- imagePrompt: a self-contained description of the single frame for an image model: subject, pose, setting, composition, lighting. Refer to characters and locations by name; their designs are supplied separately as reference sheets.
- motionPrompt: what moves and how the camera moves during the clip, for an image-to-video model.
- duration: seconds of video for the shot (${minSeconds}-${maxSeconds}), long enough for its lines.
- direction: optional short delivery note for the voice actor (e.g. "whispering, afraid").
- characters[] / locations[] at the top level: every character and location used, each with a visual design description (age, build, face, hair, outfit, colours / architecture, props, palette, lighting) consistent with the script.
Return ONLY JSON:
{"characters":[{"name":"","description":""}],"locations":[{"name":"","description":""}],
 "shots":[{"title":"","characters":[""],"location":"","time":"","framing":"","action":"","imagePrompt":"","motionPrompt":"","duration":5,
           "view":"front","lines":[{"speaker":"","text":"","direction":""}]}]}`;
}

function buildBreakdownPrompt(script, cast = [], locations = []) {
  const known = [
    cast.length ? "Known characters:\n" + cast.map((c) => `- ${c.name}${c.description ? `: ${c.description}` : ""}`).join("\n") : "",
    locations.length ? "Known locations:\n" + locations.map((c) => `- ${c.name}${c.description ? `: ${c.description}` : ""}`).join("\n") : "",
  ].filter(Boolean).join("\n\n");
  return `${known ? known + "\n\n" : ""}SCRIPT:\n${script}`;
}

function extractJson(text) {
  const t = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  try {
    return JSON.parse(t);
  } catch {
    const start = t.indexOf("{");
    const end = t.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(t.slice(start, end + 1));
    throw new Error("The model did not return valid JSON");
  }
}

const CHARACTER_KEYS = ["age", "height", "build", "face", "hair", "outfit", "palette", "details"];
const LOCATION_KEYS = ["setting", "layout", "props", "lighting", "palette", "details"];
const VIDEO_MODES = { auto: "auto", voice: "lipsync", "voice-driven": "lipsync", lipsync: "lipsync", prompt: "motion", "prompt only": "motion", motion: "motion" };

const text = (v) => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "");
const pick = (obj, ...names) => { for (const n of names) if (obj[n] !== undefined && obj[n] !== null) return obj[n]; return undefined; };

/**
 * Breakdown JSON → { title, shots, characters, locations }. This is both what the AI breakdown
 * returns and the JSON script format people fill in (script-format/script.schema.json), so the
 * friendly names of that format and the older internal ones are both accepted:
 *   shot       who | characters · where | location · when | time · action | description ·
 *              image | imagePrompt · motion | motionPrompt · video | videoMode · lines[]
 *   line       speaker · text · delivery | direction · voice
 *   character  name · description · age build face hair outfit colours details · voice (how they
 *              sound) · voiceName (a voice of the TTS provider in use)
 *   location   name · description · setting layout props lighting colours details · noSheet
 */
function normalizeBreakdown(json, { defaultDuration = 5 } = {}) {
  const list = Array.isArray(json) ? json : json?.shots;
  if (!Array.isArray(list)) throw new Error('Expected {"shots": [...]}');
  const ents = (arr, keys, isCast) => (Array.isArray(arr) ? arr : [])
    .filter((e) => e && typeof e === "object" && text(e.name))
    .map((e) => {
      const traits = {};
      const given = e.traits && typeof e.traits === "object" ? { ...e.traits, ...e } : e;
      for (const k of keys) {
        const v = text(k === "palette" ? pick(given, "palette", "colours", "colors") : given[k]);
        if (v) traits[k] = v;
      }
      const out = { name: titleCase(text(e.name)), description: text(e.description), traits };
      if (isCast) {
        if (text(pick(e, "voice", "voiceDesc", "sounds"))) out.voiceDesc = text(pick(e, "voice", "voiceDesc", "sounds"));
        if (text(e.voiceName)) out.voiceName = text(e.voiceName);
      }
      if (e.noSheet === true) out.noSheet = true;
      return out;
    });
  const shots = list.filter((s) => s && typeof s === "object").map((s, i) => {
    const shot = newShot(text(s.title));
    shot.description = text(pick(s, "action", "description"));
    shot.imagePrompt = text(pick(s, "image", "imagePrompt", "image_prompt"));
    shot.motionPrompt = text(pick(s, "motion", "motionPrompt", "motion_prompt"));
    const who = pick(s, "who", "characters");
    shot.characters = (Array.isArray(who) ? who : splitList(who)).map((n) => titleCase(text(n))).filter((n) => n && n !== NARRATOR && !isNobody(n));
    // "who" given at all, even as nobody, is the author's word: nothing is guessed on top of it.
    if (who !== undefined) shot.whoGiven = true;
    // An empty "who" says nobody is in the picture: whoever speaks in the shot is heard, not seen.
    if (who !== undefined && !shot.characters.length) shot.nobody = true;
    shot.location = titleCase(text(pick(s, "where", "location")));
    shot.time = titleCase(text(pick(s, "when", "time")));
    shot.framing = text(s.framing);
    const view = normView(text(pick(s, "view", "side")));
    if (view) shot.view = view;
    shot.duration = Number(s.duration) || null;
    const mode = VIDEO_MODES[text(pick(s, "video", "videoMode")).toLowerCase()];
    if (mode && mode !== "auto") shot.videoMode = mode;
    if (Number.isFinite(Number(s.seed)) && text(s.seed) !== "") shot.seed = Number(s.seed);
    shot.lines = (Array.isArray(s.lines) ? s.lines : [])
      .filter((l) => l && text(l.text))
      .map((l) => {
        const d = splitDelivery(text(l.text), text(pick(l, "delivery", "direction")));
        const line = newLine(titleCase(text(l.speaker) || NARRATOR), d.text, d.direction);
        if (text(l.voice)) line.voice = text(l.voice);
        return line;
      });
    return finalizeShot(inferCharacters(shot, []), i, defaultDuration);
  });
  return { title: Array.isArray(json) ? "" : text(json.title), look: Array.isArray(json) ? "" : text(json.look), shots, characters: ents(json.characters, CHARACTER_KEYS, true), locations: ents(json.locations, LOCATION_KEYS, false) };
}

/**
 * The project written out in the JSON script format: what parseJsonScript reads back.
 * Empty fields are left out, so the result is short enough to read and edit.
 */
function toJsonScript(project, { ttsProvider = "" } = {}) {
  const lean = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => !(v === "" || v === null || v === undefined || (Array.isArray(v) && !v.length && v !== obj.who))));
  const modes = { lipsync: "voice", motion: "prompt" };
  const ent = (e, keys, isCast) => lean({
    name: e.name, description: e.description || "",
    ...Object.fromEntries(keys.map((k) => [k === "palette" ? "colours" : k, (e.traits || {})[k] || ""])),
    ...(isCast ? { voice: e.voiceDesc || "", voiceName: (e.voices || {})[ttsProvider] || "" } : {}),
    ...(e.noSheet ? { noSheet: true } : {}),
  });
  return {
    title: project.title || "",
    ...(String(project.look || "").trim() ? { look: String(project.look).trim() } : {}),
    characters: (project.cast || []).filter((e) => e.name !== NARRATOR).map((e) => ent(e, CHARACTER_KEYS, true)),
    locations: (project.locations || []).map((e) => ent(e, LOCATION_KEYS, false)),
    shots: (project.shots || []).map((s) => lean({
      // "who": [] means nobody is seen, so it is written only for a shot that says so; a shot that names no one leaves it out.
      title: s.title, who: (s.characters || []).length || s.nobody ? s.characters || [] : undefined, where: s.location, when: s.time, framing: s.framing, view: s.view,
      duration: Number(s.duration) || "", action: s.description, image: s.imagePrompt === s.description ? "" : s.imagePrompt,
      motion: s.motionPrompt === s.description ? "" : s.motionPrompt, video: modes[s.videoMode] || "",
      lines: (s.lines || []).map((l) => lean({ speaker: l.speaker, delivery: l.direction, text: l.text, voice: l.voice })),
    })),
  };
}

/**
 * A script written as JSON (the fill-in format) rather than as text. Returns null when the text is
 * not JSON at all; throws, saying where, when it is meant as JSON but does not parse.
 */
function parseJsonScript(script, opts) {
  const src = jsonPart(script);
  if (src === null) return null;
  let json, firstError;
  // As written first; then with the damage chat apps and phone keyboards do (curly quotes, a comma
  // before a closing bracket, invisible characters) repaired.
  for (const candidate of [src, repairJson(src, false), repairJson(src, true)]) {
    try { json = JSON.parse(candidate); break; } catch (e) { firstError = firstError || e; }
  }
  if (json === undefined) {
    const at = /position (\d+)/.exec(firstError.message);
    const where = at ? ` near line ${src.slice(0, Number(at[1])).split("\n").length}` : "";
    throw new Error(`The script looks like JSON but has a mistake${where}: ${firstError.message}`);
  }
  return normalizeBreakdown(json, opts);
}

/**
 * The JSON inside a pasted script, or null when it is a text script. Recognised: text that starts
 * with { or [, a ```json block anywhere (an assistant's "Here is your script:" around it is ignored),
 * or text that contains a "shots": [ … ] object.
 */
function jsonPart(script) {
  const all = String(script || "").replace(/^\uFEFF/, "").trim();
  const fenced = /```(?:json)?\s*\n?([\s\S]*?)```/i.exec(all);
  if (fenced && /^[{[]/.test(fenced[1].trim())) return fenced[1].trim();
  if (/^[{[]/.test(all)) return all.replace(/```\s*$/, "").trim();
  if (/["\u201C\u201D]shots["\u201C\u201D]\s*:\s*\[/.test(all)) {
    const from = all.indexOf("{"), to = all.lastIndexOf("}");
    if (from >= 0 && to > from) return all.slice(from, to + 1);
  }
  return null;
}

/** Is this script written in the JSON format (rather than as text)? */
function looksLikeJsonScript(script) {
  return jsonPart(script) !== null;
}

/**
 * Undo what chat apps and phone keyboards do to JSON. Only used when the text does not parse as it
 * is, and in two steps: first what can never be content (invisible characters, a comma before a
 * closing bracket), and only if that is not enough, curly quotes, which may be real quotation marks
 * inside a line of dialogue.
 */
function repairJson(src, quotes) {
  const light = src
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, "") // zero-width characters
    .replace(/\u00A0/g, " ") // non-breaking spaces
    .replace(/,(\s*[}\]])/g, "$1"); // a comma before a closing bracket
  return quotes ? light.replace(/[\u201C\u201D\u201E\u201F]/g, '"') : light;
}

/** Backwards-compatible: shots only. */
function normalizeShots(json, opts) {
  return normalizeBreakdown(json, opts).shots;
}

const BREAKDOWN_SYSTEM = breakdownSystem();

module.exports = {
  normView,
  NARRATOR, parseScript, parseSlug, buildBreakdownPrompt, breakdownSystem, BREAKDOWN_SYSTEM,
  normalizeBreakdown, normalizeShots, extractJson, newShot, newLine, titleCase, inferCharacters, mentions, extractTags, isNobody, splitDelivery, parseJsonScript, looksLikeJsonScript, toJsonScript,
};
