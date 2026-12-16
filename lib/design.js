/* Characters and locations ("entities"): design fields, generated design sheets,
 * and choosing which reference images go with each shot (within model limits). */

const { getProvider, extToMime, releaseLocalLlm, releaseLocalTts } = require("./providers.js");
const { fillTemplate, slug, extOf, uid, tag, safeWrite, hash } = require("./util.js");
const { NARRATOR, extractTags, titleCase, isNobody, splitDelivery, normView } = require("./breakdown.js");
const { imageWorkflows } = require("./workflow.js");
const { IMAGE_MODELS } = require("./preset-workflows.js");

const CHARACTER_TRAITS = [
  ["age", "Age"], ["height", "Height"], ["build", "Build / body"], ["face", "Face"], ["hair", "Hair"],
  ["outfit", "Outfit"], ["palette", "Colours"], ["details", "Distinctive details"],
];
const LOCATION_TRAITS = [
  ["setting", "Setting / era"], ["layout", "Layout & architecture"], ["props", "Key props"],
  ["lighting", "Lighting"], ["palette", "Colours"], ["details", "Distinctive details"],
];

function newEntity(name, kind) {
  const e = { id: uid(kind === "location" ? "loc" : "chr"), name, description: "", traits: {}, refs: [], sheets: [], approvedSheet: "" };
  if (kind !== "location") e.voices = {};
  return e;
}

/** Bring older project files up to date (v1 cast had a single `ref`). */
function migrateProject(project) {
  project.cast = project.cast || [];
  project.locations = project.locations || [];
  for (const list of [project.cast, project.locations]) {
    for (const e of list) {
      e.id = e.id || uid("ent");
      e.traits = e.traits || {};
      e.refs = e.refs || (e.ref ? [e.ref] : []);
      delete e.ref;
      e.sheets = e.sheets || [];
      e.approvedSheet = e.approvedSheet || "";
      e.description = e.description || "";
      e.refNotes = e.refNotes || {};
    }
  }
  for (const c of project.cast) c.voices = c.voices || {};
  const takes = (owner, kind) => {
    if (owner[kind] === undefined) owner[kind] = null;
    if (!Array.isArray(owner[`${kind}Takes`])) owner[`${kind}Takes`] = owner[kind] ? [owner[kind]] : [];
  };
  for (const s of project.shots || []) {
    s.characters = s.characters || [];
    s.location = s.location || "";
    s.time = s.time || "";
    s.framing = s.framing || "";
    s.refs = Array.isArray(s.refs) ? s.refs : []; // extra reference images for this shot: [{ file, note }]
    if (s.card === undefined) s.card = null;
    takes(s, "image");
    takes(s, "video");
    for (const l of s.lines || []) takes(l, "audio");
  }
  project.pendingJobs = project.pendingJobs || [];
  if (project.cut === undefined) project.cut = null;
  project.version = 3;
  return project;
}

/**
 * Repair projects broken down before labels could share a line: "[who: A, B] [where: X] [when: Y]"
 * used to be read as one long character list. Recovers who/where/when/framing on each shot and
 * removes the cast entries that were made from the leftovers. Returns how many shots were fixed.
 */
function repairLabels(project) {
  const broken = (n) => /[\[\]]/.test(String(n));
  let fixed = 0;
  for (const s of project.shots || []) {
    if (!(s.characters || []).some(broken)) continue;
    const { tags } = extractTags(`[who: ${s.characters.join(", ")}]`);
    if (!tags.length) { s.characters = s.characters.filter((n) => !broken(n)); fixed++; continue; }
    for (const [key, v] of tags) {
      if (key === "who" || key === "characters") s.characters = v.split(/\s*,\s*/).map((x) => x.trim()).filter(Boolean);
      else if (key === "where" || key === "location") s.location = titleCase(v);
      else if (key === "when" || key === "time") s.time = titleCase(v);
      else if (key === "framing" || key === "shot") s.framing = s.framing || v;
      else if (key === "image" || key === "img") s.imagePrompt = v;
      else if (key === "motion" || key === "camera") s.motionPrompt = v;
    }
    fixed++;
  }
  // "[who: none]" used to become a character called None, and "NAME: (warm) Hello." kept "(warm)" in the spoken text.
  for (const s of project.shots || []) {
    let touched = false;
    if ((s.characters || []).some(isNobody)) { s.characters = s.characters.filter((n) => !isNobody(n)); touched = true; }
    for (const l of s.lines || []) {
      if (l.audio || (l.audioTakes || []).length) continue; // already voiced: leave as recorded
      const d = splitDelivery(l.text, l.direction || "");
      if (d.text !== l.text) { l.text = d.text; l.direction = d.direction; touched = true; }
    }
    if (touched) fixed++;
  }
  const before = (project.cast || []).length;
  // Entries made from the leftovers: names with brackets, and (when shots were fixed) untouched entries nobody uses.
  const used = new Set();
  for (const s of project.shots || []) for (const n of [...(s.characters || []), ...(s.lines || []).map((l) => l.speaker)]) used.add(String(n).trim().toLowerCase());
  const untouched = (e) => !(e.sheets || []).length && !(e.refs || []).length && !e.description && !Object.keys(e.voices || {}).length && !Object.values(e.traits || {}).some(Boolean);
  project.cast = (project.cast || []).filter((e) => !broken(e.name) && !(isNobody(e.name) && untouched(e)) && !(fixed && untouched(e) && !used.has(String(e.name).trim().toLowerCase())));
  if (fixed || project.cast.length !== before) syncEntities(project);
  return fixed;
}

function findEntity(list, name) {
  const n = String(name || "").trim().toLowerCase();
  return n ? (list || []).find((e) => String(e.name).trim().toLowerCase() === n) || null : null;
}

/**
 * Add every speaker / shot character to the cast and every shot location to locations.
 * `designs` (from the AI breakdown) fill in descriptions of entities that don't have one.
 */
function syncEntities(project, designs = {}, { overwrite = false, ttsProvider = "" } = {}) {
  const added = { cast: [], locations: [] };
  const ensure = (listName, kind, name) => {
    if (!name) return null;
    let e = findEntity(project[listName], name);
    if (!e) {
      e = newEntity(name, kind);
      project[listName].push(e);
      added[listName].push(name);
    }
    return e;
  };
  for (const shot of project.shots) {
    for (const l of shot.lines) ensure("cast", "character", l.speaker);
    for (const n of shot.characters || []) ensure("cast", "character", n);
    if (shot.location) ensure("locations", "location", shot.location);
  }
  // `overwrite`: the designs were written by the author (a JSON script), so what they say replaces
  // what is there; otherwise (an AI draft) only empty fields are filled.
  const apply = (e, d) => {
    if (!e) return;
    const set = (get, put, value) => { if (value && (overwrite || !String(get() || "").trim())) put(value); };
    set(() => e.description, (v) => { e.description = v; }, d.description);
    e.traits = e.traits || {};
    for (const [k, v] of Object.entries(d.traits || {})) set(() => e.traits[k], (x) => { e.traits[k] = x; }, v);
    set(() => e.voiceDesc, (v) => { e.voiceDesc = v; }, d.voiceDesc);
    if (d.voiceName && ttsProvider) { e.voices = e.voices || {}; set(() => e.voices[ttsProvider], (v) => { e.voices[ttsProvider] = v; }, d.voiceName); }
    if (d.noSheet && !(e.sheets || []).length) e.noSheet = true;
  };
  for (const d of designs.characters || []) apply(ensure("cast", "character", d.name), d);
  for (const d of designs.locations || []) apply(ensure("locations", "location", d.name), d);
  return added;
}

/** One-paragraph design text from the description + filled trait fields. */
function entityDetails(e, kind) {
  const traits = (kind === "location" ? LOCATION_TRAITS : CHARACTER_TRAITS)
    .filter(([k]) => e.traits?.[k])
    .map(([k, label]) => `${label}: ${e.traits[k]}`);
  return [e.description, ...traits].filter(Boolean).join(". ");
}

/** The look every picture of this story shares: the story's own, else the plugin-wide setting. */
function lookOf(project, config) {
  return String((project && project.look) || "").trim() || String(config.image.stylePrompt || "").trim();
}

/* ---------------- looks: every picture knows which look it was made in ---------------- */

const cleanLook = (text) => String(text || "").trim().replace(/\s+/g, " ");
/** A short tag for a look. Pictures, and the reference pictures of characters and places, carry it. */
function lookTag(text) {
  const t = cleanLook(text).toLowerCase();
  return t ? hash(t) : "";
}
/** The look in force: { tag, text }. */
function currentLook(project, config) {
  const text = lookOf(project, config);
  return { tag: lookTag(text), text };
}
/** A few words to call a look by: its opening, up to the first full stop or about thirty characters. */
function lookName(text) {
  const first = cleanLook(text).split(/[.:;]/)[0].trim();
  if (first.length <= 34) return first;
  const cut = first.slice(0, 34);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), 16)).replace(/[,\s]+$/, "")}…`;
}
/** Keep the text of the look in force with the story, under its tag, so that a version of the film can put it back. Returns the tag. */
function noteLook(project, config) {
  const { tag, text } = currentLook(project, config);
  if (tag) {
    if (!project.looks || typeof project.looks !== "object") project.looks = {};
    project.looks[tag] = text;
  }
  return tag;
}
/**
 * Once per story: pictures and reference pictures made before looks were recorded get the tag of the
 * look in force now (they were made in it). Returns how many were tagged.
 */
function tagLooks(project, config) {
  if (project.looksTagged) return 0;
  const tag = noteLook(project, config);
  let n = 0;
  for (const s of project.shots || []) {
    for (const t of [...(s.imageTakes || []), ...(s.image ? [s.image] : [])]) if (t.look === undefined) { t.look = tag; n++; }
  }
  for (const list of ["cast", "locations"]) {
    for (const e of project[list] || []) for (const sh of e.sheets || []) if (sh.look === undefined) { sh.look = tag; n++; }
  }
  project.looksTagged = true;
  return n;
}
/** An entity's reference pictures in a look. (One with no tag was made before looks were recorded and counts for any.) */
/* A location's pictures are of a side of it: "front" (the first, from the entrance) or "reverse" (from the far end). */
/* The sides of a place a camera can face. Each is named by the wall it looks at: "front" faces the far wall
 * (the camera at the entrance), "reverse" the entrance wall (from the far end), "left" and "right" the
 * left-hand and right-hand walls as seen from the entrance (the camera against the opposite wall). */
const VIEWS = ["front", "reverse", "left", "right"];
const VIEW_TEXT = {
  front: "the camera faces the far wall, from the entrance",
  reverse: "the camera faces the entrance, from the far end of the place",
  left: "the camera faces the left-hand wall (left as seen from the entrance), from the right-hand side",
  right: "the camera faces the right-hand wall (right as seen from the entrance), from the left-hand side",
};
const VIEW_LABEL = { front: "From the entrance", reverse: "From the far end", left: "Facing the left wall", right: "Facing the right wall" };
/** The views of each place that are drawn (image.locationViews), the first view always among them. */
function locationViews(config) {
  const ic = (config && config.image) || {};
  if (ic.locationAngles === false) return ["front"];
  const list = Array.isArray(ic.locationViews) ? ic.locationViews.map(normView).filter(Boolean) : VIEWS;
  return ["front", ...VIEWS.filter((v) => v !== "front" && list.includes(v))];
}
const viewOf = (s) => (s && VIEWS.includes(s.view) ? s.view : "front");
const sheetsIn = (e, tag, view = "front") => (e.sheets || []).filter((s) => (s.look === undefined || s.look === tag) && viewOf(s) === view);
const hasSheet = (e, tag, view = "front") => sheetsIn(e, tag, view).length > 0;
/** Choose the reference picture to use: for the look it was made in, and as the entity's pick. */
function approveSheet(e, file) {
  const sheet = (e.sheets || []).find((s) => s.file === file);
  // A picture of another side of a place is picked for that side only.
  const view = viewOf(sheet);
  if (view !== "front") {
    if (!e.approvedViews || typeof e.approvedViews !== "object") e.approvedViews = {};
    if (!e.approvedViews[view] || typeof e.approvedViews[view] !== "object") e.approvedViews[view] = {};
    e.approvedViews[view][sheet.look === undefined ? "" : sheet.look] = file;
    return;
  }
  e.approvedSheet = file;
  if (sheet && sheet.look !== undefined) {
    if (!e.approvedIn || typeof e.approvedIn !== "object") e.approvedIn = {};
    e.approvedIn[sheet.look] = file;
  }
}

/** How each other view of a place is taken, for the request that draws it. */
const SHEET_VIEW_TEXT = {
  reverse: "a single wide view taken from the far end of the place, looking back toward the entrance, the side the first picture was taken from",
  left: "a single wide view looking at the left-hand wall of the place (left as seen from the entrance), taken from against the right-hand wall",
  right: "a single wide view looking at the right-hand wall of the place (right as seen from the entrance), taken from against the left-hand wall",
};

function sheetPrompt(e, kind, config, project = null, view = "front") {
  const other = kind === "location" && VIEWS.includes(view) && view !== "front";
  const tpl = kind === "location" ? (other ? config.image.locationViewSheetPrompt || config.image.locationSheetPrompt : config.image.locationSheetPrompt) : config.image.characterSheetPrompt;
  const text = fillTemplate(tpl, { name: e.name, details: entityDetails(e, kind), style: lookOf(project, config), view: other ? SHEET_VIEW_TEXT[view] : "" });
  // Tidy what empty or already-punctuated fields leave behind: ". ." and doubled periods.
  return text.replace(/\.\s*\./g, ".").replace(/\s{2,}/g, " ").trim();
}

/**
 * The image used as this entity's reference: approved sheet, else newest sheet, else first upload.
 * With a look's `tag`, only reference pictures made in that look count: a live-action portrait is
 * no reference for a cartoon. Without one in that look, a photo the user added stands in.
 */
function entityRef(e, tag, view = "front") {
  if (!e) return "";
  if (VIEWS.includes(view) && view !== "front") {
    // Another side of a place: only a picture made of that side counts.
    const mine = sheetsIn(e, tag, view);
    const chosen = (e.approvedViews && e.approvedViews[view]) || (view === "reverse" && e.approvedReverse) || {};
    const picked = chosen[tag] || chosen[""];
    return (mine.find((s) => s.file === picked) || mine[mine.length - 1] || {}).file || "";
  }
  if (tag === undefined) { const front = (e.sheets || []).filter((s) => viewOf(s) === "front"); return e.approvedSheet || front[front.length - 1]?.file || e.refs?.[0] || ""; }
  const mine = sheetsIn(e, tag);
  if (!mine.length) {
    // A picture set as the reference without being one of the listed sheets belongs to no look: it stays the reference.
    const listed = (e.sheets || []).some((s) => s.file === e.approvedSheet);
    return (!listed && e.approvedSheet) || e.refs?.[0] || "";
  }
  // The entity's pick when it is of this look; else what was picked for this look; else the newest of it.
  const pick = mine.find((s) => s.file === e.approvedSheet) || mine.find((s) => e.approvedIn && s.file === e.approvedIn[tag]) || mine[mine.length - 1];
  return pick.file;
}

/** How many reference images the image model takes: a ComfyUI workflow's {{ref_image_N}} slots, else the provider's limit. */
function maxRefs(config) {
  const p = getProvider(config, "image");
  return p.name === "comfyui" ? imageWorkflows(p.cfg).slots : Number(p.cfg.maxRefImages) || 0;
}

/** What the prompt calls reference number `i` (0-based) for this image model, e.g. "<ref_image_0>" or "reference image 1". */
/** The built-in image model that draws pictures with references (see IMAGE_MODELS), or null with another provider or a workflow of the user's own. */
function refModel(config) {
  const p = getProvider(config, "image");
  if (p.name !== "comfyui") return null;
  return IMAGE_MODELS[imageWorkflows(p.cfg).refsModel] || null;
}

/**
 * How a request names reference picture i. `key`: the name used to tell whether a picture is out of
 * date, which is the configured one whichever model draws, so that trying another model does not
 * mark every picture of the film as outdated.
 */
function refName(config, i, key = false) {
  const model = key ? null : refModel(config);
  const tpl = (model && model.refToken) || getProvider(config, "image").cfg.refToken || "reference image {i}";
  return String(tpl).replace(/\{i0\}/g, String(i)).replace(/\{i\}/g, String(i + 1));
}

/**
 * The order the references are sent in. A model whose first reference sets the scene gets the picture
 * of the place first; otherwise the order they were planned in.
 */
function orderRefs(config, refs) {
  const model = refModel(config);
  if (!model || !model.sceneFirst) return refs;
  return [...refs.filter((r) => r.kind === "location"), ...refs.filter((r) => r.kind !== "location")];
}

/** Text as a sentence: trimmed, and closed with a period when it has no ending of its own. */
function sentence(text) {
  const t = String(text || "").trim();
  return !t ? "" : /[.!?…]["”’)\]]?$/.test(t) ? t : `${t}.`;
}

/** Text to put inside a sentence: trimmed, without its closing period. */
const inline = (text) => String(text || "").trim().replace(/[.\s]+$/, "");

async function generateSheet({ project, entity, kind, config, io, ctx, approve = false, view = "front" }) {
  const p = getProvider(config, "image");
  const refs = [];
  const other = kind === "location" && VIEWS.includes(view) && view !== "front";
  const reverse = other; // (the name the code below has used since the reverse view was the only other one)
  const lookNow = project ? lookTag(lookOf(project, config)) : lookTag(lookOf(null, config));
  const seenAs = []; // what each view picture sent shows
  if (other) {
    // Another side is drawn from the first picture of the place, and from the other sides made already, so that it is the same place.
    const front = entityRef(entity, lookNow);
    if (!front) throw new Error(`${entity.name} has no picture yet: its first view is made before its other sides`);
    const known = [["front", front], ...VIEWS.filter((v) => v !== "front" && v !== view).map((v) => [v, entityRef(entity, lookNow, v)]).filter(([, f]) => f)];
    for (const [v, f] of known.slice(0, Math.max(1, maxRefs(config) - 1))) {
      refs.push({ file: f, bytes: await io.readBytes(f), mime: extToMime(extOf(f)), label: `${entity.name}: ${VIEW_TEXT[v]}. Match this place.` });
      seenAs.push(v);
    }
  }
  for (const rel of (entity.refs || []).slice(0, Math.max(0, maxRefs(config) - refs.length))) {
    refs.push({ file: rel, bytes: await io.readBytes(rel), mime: extToMime(extOf(rel)), label: (entity.refNotes?.[rel] || "").trim() || `Reference photo or art for ${entity.name}. Match this design.` });
  }
  const version = (entity.sheets?.length ? Math.max(...entity.sheets.map((s) => s.version)) : 0) + 1;
  const prefix = `${kind === "location" ? "loc" : "char"}_${slug(entity.name, 20)}_${tag(entity.id)}${other ? `_${view}` : ""}_v${version}`;
  // What each uploaded picture is for, in the words of the request: "<ref_image_0> shows Claire: match this design."
  const notes = refs.map((r, i) => {
    if (seenAs[i]) return sentence(`${refName(config, i)} shows ${entity.name} where ${VIEW_TEXT[seenAs[i]]}: this picture is the same place, its architecture, furniture, props, colours and light, seen from another side`);
    const note = (entity.refNotes?.[r.file] || "").trim();
    return sentence(note ? `${refName(config, i)} is a reference for ${entity.name}: ${note}` : `${refName(config, i)} shows ${entity.name}: match this design`);
  });
  const prompt = [sheetPrompt(entity, kind, config, project, other ? view : "front"), ...notes].filter(Boolean).join(" ");
  const location = kind === "location";
  // One GPU often serves both: a local text model (it has just written the looks) goes before ComfyUI needs the memory.
  if (config.image.provider === "comfyui" && ctx.fetch) { await releaseLocalLlm(config, ctx); if (config.gpus && config.gpus.main) await releaseLocalTts(config, ctx); }
  const out = await p.run({
    prompt, negative: String(config.image.negativePrompt || ""), refs, seed: Math.floor(Math.random() * 2147483647), filenamePrefix: `aistoryboard/${prefix}`,
    // A character is an upright portrait, a location a wide view.
    aspectRatio: (location ? config.image.sheetAspectRatio : config.image.characterSheetAspectRatio) || (location ? "16:9" : "3:4"), fitAspect: true,
  }, ctx);
  const file = await safeWrite(io, `sheets/${prefix}.${out.ext}`, out.bytes);
  // A reference made with a prompt that asks for one view is recorded as such; ones from before are sheets of several views.
  const single = !asksForPanels(location ? config.image.locationSheetPrompt : config.image.characterSheetPrompt);
  // The first reference picture in a look is the one used for it; later ones are choices until one is picked.
  const lookId = project ? noteLook(project, config) : lookTag(lookOf(null, config));
  if (reverse) {
    entity.sheets.push({ file, version, at: Date.now(), single: true, look: lookId, view });
    if (approve) approveSheet(entity, file);
    return file;
  }
  const first = !hasSheet(entity, lookId);
  entity.sheets.push({ file, version, at: Date.now(), single, look: lookId });
  if (first || !entity.approvedSheet || approve) approveSheet(entity, file);
  return file;
}

/* ---------------- per-shot references ---------------- */

/** Cast entities in a shot (shot.characters, falling back to speakers). */
function shotCast(project, shot) {
  // Who is in the picture: the characters the shot names; when it names none, whoever speaks in it.
  // A shot marked as showing nobody (a title card with a voice over it) shows nobody.
  const names = shot.characters?.length ? shot.characters : shot.nobody ? [] : shot.lines.map((l) => l.speaker);
  const out = [];
  for (const n of names) {
    const e = findEntity(project.cast, n);
    if (e && e.name !== NARRATOR && !out.includes(e)) out.push(e);
  }
  return out;
}

/**
 * Reference images for a shot, in priority order, capped at the model's limits.
 * Returns { refs:[{file, label, kind, name}], dropped:[{name, reason}], missing:[names without any ref],
 * unsent:[{name, reason}] (references left out on purpose) }.
 */
function planRefs(project, shot, config, sizes = {}) {
  const p = getProvider(config, "image");
  const max = maxRefs(config);
  const maxBytes = (Number(p.cfg.maxRefMB) || 0) * 1024 * 1024;
  const wanted = [];
  const missing = [];
  const unsent = [];
  const look = lookTag(lookOf(project, config)); // references are the ones made in the look in force
  // References added to this shot by hand come first: they were chosen for it.
  (shot.refs || []).forEach((r, i) => {
    const note = String(r.note || "").trim();
    if (r.file) wanted.push({ file: r.file, kind: "extra", name: note ? (note.length > 28 ? `${note.slice(0, 27)}…` : note) : `reference ${i + 1}`, note, label: note || "Extra reference for this shot." });
  });
  if (p.cfg.useCharacterRefs !== false) {
    for (const e of shotCast(project, shot)) {
      const file = entityRef(e, look);
      if (e.noSheet && !file) continue; // nothing to draw (marked by "Fill in details")
      const sheet = !!file && isPanelSheet(e, file);
      if (file) wanted.push({ file, kind: "character", name: e.name, sheet, label: sheet
        ? `a reference sheet that shows ${e.name} several times. Take only what ${e.name} looks like from it: face, hair, build, outfit and colours. ${e.name} appears once in the picture.`
        : `${e.name}. Keep the same face, hair, build and outfit.` });
      else missing.push(e.name);
    }
    const loc = findEntity(project.locations, shot.location);
    if (loc) {
      // The picture of the side the camera faces (a reverse shot looks back at the entrance).
      const facing = shot.view && shot.view !== "front" && locationViews(config).includes(shot.view) ? shot.view : "front";
      const reverse = facing !== "front";
      const file = reverse ? entityRef(loc, look, facing) : entityRef(loc, look);
      const sheet = !!file && isPanelSheet(loc, file);
      // A location's picture is a wide view from one spot. Sent with a close shot it pulls the
      // frame back to that view and the people into it at the wrong size, so by default it goes with
      // shots that show the place, and with medium shots as what is behind the characters; close
      // shots get the place in words.
      const mode = config.image.locationRefs || "auto";
      // Only for shots that say which side they look at (written with coverage): older stories keep their pictures.
      const medium = mode === "auto" && !!shot.view && !showsThePlace(shot) && isMediumShot(shot);
      if (file && (mode === "never" || (mode === "auto" && !showsThePlace(shot) && !medium))) {
        unsent.push({ name: loc.name, reason: mode === "never" ? "location pictures are turned off (locationRefs)" : "a close shot: the place is described in words, so its wide view does not set the framing" });
      } else if (!file && reverse && entityRef(loc, look)) {
        unsent.push({ name: loc.name, reason: `this shot looks at another side of the place (${VIEW_LABEL[facing].toLowerCase()}), which has no picture yet (Locations tab: Angles)` });
      } else if (file && medium) wanted.push({ file, kind: "location", name: loc.name, sheet, background: true, label: `${loc.name} from this side: what is behind the characters. The camera is much closer than in that picture.` });
      else if (file) wanted.push({ file, kind: "location", name: loc.name, sheet, label: sheet
        ? `a reference sheet with several views of ${loc.name}. Take only what the place looks like from it: architecture, furniture, props, colours and light. Show the place once, as one continuous setting.`
        : `${loc.name}, the place the scene happens in. The picture is taken inside this same place: it is the set, and its furniture exists once.` });
      else if (!loc.noSheet) missing.push(loc.name);
    }
  }
  if (p.cfg.usePreviousShot) {
    const prev = project.shots[project.shots.indexOf(shot) - 1];
    if (prev?.image) wanted.push({ file: prev.image.file, kind: "previous", name: "previous shot", label: "The previous shot, for continuity of lighting and staging." });
  }
  const refs = [];
  const dropped = [];
  for (const r of wanted) {
    if (maxBytes && sizes[r.file] > maxBytes) dropped.push({ name: r.name, reason: `over ${p.cfg.maxRefMB} MB` });
    else if (refs.length >= max) dropped.push({ name: r.name, reason: max ? `the image ${p.name === "comfyui" ? "workflow" : "model"} takes ${max} reference image${max === 1 ? "" : "s"}` : p.name === "comfyui" ? "no ComfyUI image workflow with reference slots is loaded" : `${p.name} takes no reference images` });
    else refs.push(r);
  }
  return { refs, dropped, missing, unsent };
}

/** Is the shot's framing a medium one (people from about the waist, a two-shot, over the shoulder), which shows part of the place behind them? */
function isMediumShot(shot) {
  const f = String(shot.framing || "").trim();
  return /\b(medium|mid[- ]?shot|two[- ]shot|over[- ]the[- ]shoulder|ots|cowboy|waist)\b/i.test(f) && !/\b(close|insert|detail|extreme)\b/i.test(f);
}

/** Does the shot's framing show the place as a whole (a wide or establishing shot)? No framing given counts as yes. */
function showsThePlace(shot) {
  const f = String(shot.framing || "").trim();
  if (!f) return !shotCastNames(shot).length;
  return /\b(wide|establishing|long shot|full shot|master|aerial|drone|bird'?s[- ]eye|panoram\w*|landscape|exterior view)\b/i.test(f) && !/\b(medium|close)/i.test(f);
}
const shotCastNames = (shot) => (shot.characters?.length ? shot.characters : shot.nobody ? [] : (shot.lines || []).map((l) => l.speaker)).filter((n) => n && n !== NARRATOR);

/**
 * A title card: lettering on a plain screen, with nobody in it and no place to show. Its "location" is
 * one that is nothing to draw (the script's "Black"); without a location, its own words say so.
 */
function isTitleCard(project, shot) {
  if (shotCast(project, shot).length) return false;
  const loc = findEntity(project.locations, shot.location);
  if (loc) return !!loc.noSheet;
  if (String(shot.location || "").trim()) return false;
  return /\b(title card|text on (a )?(black|white|plain)|(black|white|blank|plain) screen)\b/i.test(`${shot.title} ${shot.description} ${shot.imagePrompt}`);
}

const CARD_COLOURS = {
  white: [255, 255, 255], gold: [233, 190, 84], golden: [233, 190, 84], yellow: [250, 214, 70], red: [226, 52, 52], orange: [245, 150, 50],
  blue: [90, 155, 255], green: [90, 200, 120], pink: [255, 115, 175], purple: [170, 120, 240], grey: [185, 185, 185], gray: [185, 185, 185], silver: [200, 200, 205], black: [0, 0, 0],
};

/**
 * What a title card says, read from the shot as the script words it: every quoted piece of text is a
 * line of the card, in order. The words after a quote describe it ("in large bold gold capitals",
 * "in small white capitals beneath"): its colour, and whether it is a small line. Without quotes the
 * shot's title is the card.
 * Returns { background: [r, g, b], lines: [{ text, size: "large" | "small", color: [r, g, b] }] }.
 */
function titleCardSpec(project, shot) {
  const src = String(shot.imagePrompt || shot.description || "");
  const light = /\b(white|light|bright)\s+(screen|background|card|frame)\b/i.test(src);
  const background = light ? [255, 255, 255] : [0, 0, 0];
  const plain = light ? [0, 0, 0] : [255, 255, 255];
  const found = [];
  const re = /["“]([^"“”]{1,240})["”]/g;
  for (let m = re.exec(src); m; m = re.exec(src)) found.push({ text: m[1].replace(/\s+/g, " ").trim(), at: m.index, end: re.lastIndex });
  const lines = found.filter((f) => f.text).map((f, i, all) => {
    const said = src.slice(f.end, all[i + 1] ? all[i + 1].at : src.length); // the words that describe this piece of lettering
    const colour = Object.keys(CARD_COLOURS).find((c) => new RegExp(`\\b${c}\\b`, "i").test(said) && !(light ? c === "white" : c === "black"));
    const small = /\b(small|smaller|tiny|fine print|beneath|below|underneath)\b/i.test(said) || (i > 0 && !/\b(large|big|huge)\b/i.test(said));
    return { text: f.text, size: i > 0 && small ? "small" : small && all.length === 1 ? "large" : small ? "small" : "large", color: colour ? CARD_COLOURS[colour] : plain };
  });
  if (!lines.length) {
    const own = String(shot.title || "").trim();
    const text = own && !/^title( card)?$/i.test(own) ? own : String(project.title || own || "").trim();
    if (text) lines.push({ text, size: "large", color: plain });
  }
  return { background, lines };
}

/** What the image model is asked for on a title card: the card as the script words it, and nothing around it. */
// Worded as what is there, not as a list of what is not: naming a thing to leave out tends to put it in.
const TITLE_CARD = "A title card: a flat graphic design that is nothing but the solid background colour and the lettering, spelled exactly as quoted. The whole rest of the frame is the plain, empty background.";

/** What a shot's staging was written from. When this changes, the staging is out of date. */
function stagingSource(shot) {
  // The side the camera faces and where everyone is (the scene's blocking) count only once a shot has them, so that older stagings stay current.
  const more = [shot.view ? `view:${shot.view}` : "", String(shot.blocking || "").trim() ? `blocking:${String(shot.blocking).trim()}` : "", String(shot.stagingNote || "").trim() ? `note:${String(shot.stagingNote).trim()}` : ""].filter(Boolean);
  return hash([shot.title, shot.description, shot.imagePrompt, shot.framing, (shot.characters || []).join(","), shot.location, shot.time, ...more].map((v) => String(v || "").trim()).join("|"));
}

/** The shot's staging when it still fits what the shot says (or the user wrote it); otherwise "". */
function currentStaging(shot) {
  const text = String(shot.staging || "").trim();
  return text && (shot.stagingBy === "user" || shot.stagingFor === stagingSource(shot)) ? text : "";
}

/** Does a reference prompt ask for a sheet of several views (rather than one picture)? "Not split into panels" does not count. */
function asksForPanels(template) {
  return /\b(panels?|sheet|turnaround|several views|multiple views|alternate angles)\b/i.test(String(template || "").replace(/not (a collage and not )?split into panels/gi, ""));
}

/** Was this reference made as a sheet of several views (the layout older versions asked for)? An uploaded picture is not. */
function isPanelSheet(entity, file) {
  const sheet = (entity.sheets || []).find((s) => s.file === file);
  return !!sheet && sheet.single !== true;
}

/** Characters ("cast") or locations whose approved reference is still a sheet of several views, which the image model tends to copy into shots. */
function panelSheets(project, list = "locations") {
  return (project[list] || []).filter((e) => e.approvedSheet && isPanelSheet(e, e.approvedSheet));
}
const panelSheetLocations = (project) => panelSheets(project, "locations");

/** The negative prompt for one picture: the user's own, plus the terms set for pictures with references (none by default). */
function imageNegative(config, refCount) {
  return [config.image.negativePrompt, refCount ? config.image.refNegativePrompt : ""].map((t) => String(t || "").trim()).filter(Boolean).join(", ");
}

/** A character's look in a few words: the summary, or the design fields when there is no summary. */
function lookText(e) {
  const d = inline(e.description);
  if (d) return d;
  const t = e.traits || {};
  return [t.age && (/\d$/.test(String(t.age).trim()) ? `age ${t.age}` : t.age), t.build, t.face, t.hair && (/hair|bald/i.test(t.hair) ? t.hair : `${t.hair} hair`),
    t.outfit && (/^(wear|dress|in )/i.test(t.outfit) ? t.outfit : `wearing ${t.outfit}`), t.details].map(inline).filter(Boolean).join(", ");
}

/** A place in words, for shots that do not send its picture: the summary plus what is in it and how it is lit. */
function placeText(e) {
  const t = e?.traits || {};
  return [inline(e?.description), t.props && `with ${inline(t.props)}`, t.lighting && inline(t.lighting)].filter(Boolean).join(", ");
}

/**
 * The request for one shot, written the way the image model's own templates ask for it: a flowing
 * caption of the finished picture with the references folded in ("Claire looks exactly as in
 * <ref_image_0>"), not a list of rules. `refs`: what is sent with it, in order (from planRefs).
 * The frame itself (camera, where everyone is, poses, relative sizes) is the shot's staging when it
 * has one, else its framing and action as the script gives them.
 */
function buildShotPrompt(project, shot, config, refs = [], { key = false } = {}) {
  const cast = shotCast(project, shot);
  const loc = findEntity(project.locations, shot.location);
  const tokenOf = (kind, name) => {
    const i = refs.findIndex((r) => r.kind === kind && String(r.name).toLowerCase() === String(name).toLowerCase());
    return i < 0 ? null : { token: refName(config, i, key), sheet: !!refs[i].sheet };
  };
  // A title card is lettering, not a scene: the film's look, a camera framing or "the scene takes place in…"
  // would each be drawn (or written out) on it.
  if (isTitleCard(project, shot)) return [sentence(shot.imagePrompt || shot.description || shot.title), TITLE_CARD].filter(Boolean).join(" ");
  const staging = currentStaging(shot);
  const out = [lookOf(project, config), ...(staging ? [staging] : [shot.framing, shot.imagePrompt || shot.description || shot.title])].map(sentence);

  let portraits = 0;
  for (const c of cast) {
    const ref = tokenOf("character", c.name);
    const look = lookText(c);
    if (ref) portraits++;
    if (!ref) out.push(look ? `${c.name}: ${look}.` : "");
    else if (ref.sheet) out.push(`${c.name} is the character shown in ${ref.token}, a sheet with several views of the same character: the same face, hair, build and outfit${look ? ` (${look})` : ""}. ${c.name} appears once in the picture.`);
    else out.push(`${c.name} is the character shown in ${ref.token}: the same face, hair, build and outfit${look ? ` (${look})` : ""}.`);
  }
  // A portrait shows someone standing straight and facing the camera, at whatever size it was made:
  // say that only the look is taken from it, and how big people really are.
  if (portraits) out.push(`Only ${portraits === 1 ? "that character's look comes from the reference picture" : "the characters' looks come from their reference pictures"}: pose, expression, position and size in the frame are as described here.`);
  const heights = cast.map((c) => [c.name, inline(c.traits?.height)]).filter(([, h]) => h);
  if (cast.length > 1 || heights.length) out.push(`${heights.length ? `${heights.map(([n, h]) => `${n} is ${h}`).join("; ")}. ` : ""}Everyone is at true-to-life size next to ${cast.length > 1 ? "each other and " : ""}the furniture and the room.`);

  if (shot.location) {
    const ref = loc ? tokenOf("location", loc.name) : null;
    const where = `${shot.location}${shot.time ? `, ${shot.time}` : ""}`;
    const desc = inline(loc?.description);
    const set = cast.length ? "the characters use its furniture, and each piece of furniture exists once" : "each piece of furniture exists once";
    const behind = !!ref && refs.some((r) => r.kind === "location" && r.background);
    const side = shot.view && shot.view !== "front" && VIEW_TEXT[shot.view] ? ` In this shot ${VIEW_TEXT[shot.view]}.` : "";
    if (!ref) { const words = placeText(loc); out.push(`The scene takes place in ${where}${words ? `: ${words}` : ""}.${side}`); }
    else if (behind) out.push(`The scene takes place in ${where}. Behind the characters is the place shown in ${ref.token}${desc ? ` (${desc})` : ""}, seen from this same side: the camera is much closer than in that picture, so only the part of it behind them shows, at the scale of this shot, a little out of focus. It is the set of the scene: ${set}.`);
    else if (ref.sheet) out.push(`The scene takes place in ${where}, the place shown in several views in ${ref.token}${desc ? ` (${desc})` : ""}. The picture shows that place once, as one continuous setting: ${set}.`);
    else out.push(`The scene takes place in ${where}, the place shown in ${ref.token}${desc ? ` (${desc})` : ""}: the same setting with its architecture, furniture, props and light, seen from this shot's camera position. It is the set of the scene: ${set}.`);
  }

  refs.forEach((r, i) => {
    if (r.kind === "extra") out.push(sentence(`${refName(config, i, key)} is an extra reference for this picture${r.note ? `: ${r.note}` : ""}`));
    else if (r.kind === "previous") out.push(`${refName(config, i, key)} is the previous shot of the film: keep the lighting and staging continuous with it.`);
  });
  if (refs.length) out.push("The picture is one single continuous frame.");
  return out.filter(Boolean).join(" ");
}

const Alts = require("./alts.js");
const atHome = (fn) => (project, shot, ...rest) => fn(Alts.homeOf(project, shot), shot, ...rest);

module.exports = {
  CHARACTER_TRAITS, LOCATION_TRAITS, newEntity, migrateProject, repairLabels, findEntity, syncEntities,
  titleCardSpec, isMediumShot, viewOf, sheetsIn, VIEWS, VIEW_TEXT, VIEW_LABEL, normView, locationViews,
  entityDetails, sheetPrompt, entityRef, generateSheet, shotCast: atHome(shotCast), planRefs: atHome(planRefs), buildShotPrompt: atHome(buildShotPrompt), lookOf, lookTag, lookName, currentLook, noteLook, tagLooks, hasSheet, approveSheet, maxRefs, refName, orderRefs, refModel, panelSheets, panelSheetLocations, imageNegative, stagingSource, currentStaging, showsThePlace, isTitleCard,
};
