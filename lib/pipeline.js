/* Generation pipeline, takes, model-limit checks and timeline planning. No UXP/Premiere imports.
 *
 * io  = { writeBytes(rel, u8), readBytes(rel), exists?(rel) }   (paths relative to the project folder)
 * ctx = provider context (see providers.js) plus persist?() to save the project right away
 *
 * Takes: every generation adds a take and selects it. `shot.image` / `shot.video` / `line.audio`
 * is the selected take; `imageTakes` / `videoTakes` / `audioTakes` hold all of them.
 *
 * Timing: a shot lasts max(its duration, its dialogue), or exactly its length in the locked cut
 * (see cut.js). Video renders that length, clamped to the video model's clip limits.
 */

const { getProvider, extToMime, supportsLipsync, releaseLocalLlm, releaseLocalTts } = require("./providers.js");
const { missingPlaceholders } = require("./workflow.js");
const { providerCfg } = require("./config.js");
const { hash, pad, slug, uid, wavDuration, isWav, frameCount, extOf, mixWavs, tag, safeWrite } = require("./util.js");
const { isCancel } = require("./net.js");
const { NARRATOR, newShot, newLine } = require("./breakdown.js");
const D = require("./design.js");
const Speakers = require("./speakers.js");
const { renderCard, renderTitleCard } = require("./card.js");

function newProject(title = "Untitled story") {
  return { version: 3, title, script: "", cast: [], locations: [], shots: [], animaticVersion: 0, pendingJobs: [], cut: null };
}

function randomSeed() {
  return Math.floor(Math.random() * 2147483647);
}

const findCast = (project, name) => D.findEntity(project.cast, name);

/* ---------------- files ---------------- */

const shotNo = (project, shot) => `S${pad(project.shots.indexOf(shot) + 1, 3)}_${tag(shot.id)}`;

/* ---------------- takes ---------------- */

function takesOf(owner, kind) {
  const list = owner[`${kind}Takes`];
  if (list && list.length) return list;
  return owner[kind] ? [owner[kind]] : [];
}
function nextVersion(owner, kind) {
  return takesOf(owner, kind).reduce((m, t) => Math.max(m, t.version || 0), 0) + 1;
}
function addTake(owner, kind, take) {
  owner[`${kind}Takes`] = [...takesOf(owner, kind), take];
  owner[kind] = take;
  return take;
}
function selectTake(owner, kind, file) {
  const take = takesOf(owner, kind).find((t) => t.file === file);
  if (!take) throw new Error("No such take");
  owner[`${kind}Takes`] = takesOf(owner, kind);
  owner[kind] = take;
  return take;
}
/* ---------------- versions of the film: the takes of one image model ---------------- */

/** Which model drew a picture take. Takes made before models were recorded came from the default one. */
function takeModel(take) {
  return take.model || (take.provider === "comfyui" || !take.provider ? "flux3-klein" : String(take.provider));
}

/**
 * The versions of the film there are takes for: one per image model and look (live action, cartoon...).
 * [{ model, look (the look's tag), shots (how many shots have a picture of it), selected (how many show it now), videos (how many of those have a video made from it) }]
 */
function versionsOf(project) {
  const out = new Map();
  const of = (t) => `${takeModel(t)}|${t.look || ""}`;
  for (const shot of project.shots || []) {
    const seen = new Set();
    for (const t of takesOf(shot, "image")) {
      if (t.titleCard) continue; // drawn by the plugin: the same in every version of the film
      const k = of(t);
      if (!out.has(k)) out.set(k, { model: takeModel(t), look: t.look || "", shots: 0, selected: 0, videos: 0 });
      if (seen.has(k)) continue;
      seen.add(k);
      const v = out.get(k);
      v.shots++;
      if (shot.image && of(shot.image) === k) v.selected++;
      const pics = new Set(takesOf(shot, "image").filter((x) => of(x) === k).map((x) => x.file));
      if (takesOf(shot, "video").some((x) => pics.has(x.fromImage))) v.videos++;
    }
  }
  return [...out.values()];
}

/**
 * Show one version of the film: in every shot that has a picture by this model, its newest one becomes
 * the shot's picture, and the newest video made from it becomes the shot's video. A shot with no
 * picture by the model keeps what it shows. Returns { shots, videos, without }.
 */
function useVersion(project, model, look) {
  let shots = 0, videos = 0, without = 0;
  // A version in another look brings its look back: the story is in that look again, with its reference pictures.
  if (look && project.looks && project.looks[look]) project.look = project.looks[look];
  for (const shot of project.shots || []) {
    const pics = takesOf(shot, "image").filter((t) => takeModel(t) === model && (look === undefined || (t.look || "") === look));
    if (!pics.length) { without++; continue; }
    // The take already shown stays when it is one of this model's; otherwise the newest.
    const pic = (shot.image && pics.find((t) => t.file === shot.image.file)) || pics[pics.length - 1];
    selectTake(shot, "image", pic.file);
    shots++;
    const vids = takesOf(shot, "video").filter((t) => t.fromImage === pic.file);
    if (vids.length) { selectTake(shot, "video", vids[vids.length - 1].file); videos++; }
  }
  return { shots, videos, without };
}

/** Remove a take from the list (the file stays on disk). Selects the newest remaining take if needed. */
function removeTake(owner, kind, file) {
  const list = takesOf(owner, kind).filter((t) => t.file !== file);
  owner[`${kind}Takes`] = list;
  if (owner[kind] && owner[kind].file === file) owner[kind] = list[list.length - 1] || null;
}

/* ---------------- limits & timing ---------------- */

function videoLimits(config) {
  const c = providerCfg(config, "video");
  return { min: Number(c.minSeconds) || 0, max: Number(c.maxSeconds) || Infinity, multiple: Number(c.sizeMultiple) || 1 };
}

function estimateSpeech(text) {
  const words = String(text || "").split(/\s+/).filter(Boolean).length;
  return Math.max(0.8, words / 2.6);
}

function lineDuration(line) {
  return line.audio?.duration || estimateSpeech(line.text);
}

/** Lines that play in the shot (have text and weren't removed from the locked cut). */
function activeLines(shot) {
  return shot.lines.filter((l) => String(l.text || "").trim() && !l.cutMuted);
}

/** Where each line sits inside its shot: [{ line, offset, duration }] (seconds from the shot start). */
function lineLayout(shot, config) {
  // A shot a cut trims: its lines where they fall in what is kept (one cut short at an edge says so: skip).
  if (shot.trim) {
    const tr = trimOf(shot, config);
    const whole = lineLayout({ ...shot, trim: null }, config);
    if (!tr) return whole;
    const out = [];
    for (const x of whole) {
      const a = x.offset - tr.in, b = a + x.duration;
      if (b <= 0.05 || a >= tr.len - 0.05) continue;
      const from = Math.max(0, a), to = Math.min(tr.len, b);
      out.push({ line: x.line, offset: from, duration: to - from, ...(from > a ? { skip: from - a } : {}) });
    }
    return out;
  }
  const pc = config.premiere;
  const out = [];
  let cursor = pc.leadIn;
  for (const line of activeLines(shot)) {
    const duration = lineDuration(line);
    const offset = shot.cut && line.cutOffset != null ? line.cutOffset : cursor;
    out.push({ line, offset, duration });
    cursor = offset + duration + pc.lineGap;
  }
  return out;
}

/** Seconds of dialogue in a shot including lead-in, gaps and tail. 0 if no lines. */
function audioSpan(shot, config) {
  const layout = lineLayout(shot, config);
  if (!layout.length) return 0;
  return Math.max(...layout.map((x) => x.offset + x.duration)) + config.premiere.tail;
}

/** How long the shot is on the timeline. A locked cut wins over everything else. */
function shotLength(shot, config) {
  if (shot.trim) { const tr = trimOf(shot, config); if (tr) return tr.len; shot = { ...shot, trim: null }; }
  if (shot.cut && shot.cut.duration > 0) return shot.cut.duration;
  if (shot.mv && shot.mv.end > shot.mv.start) return shot.mv.end - shot.mv.start; // a music video's shot: its stretch of the song
  return Math.max(Number(shot.duration) || config.video.defaultDuration, audioSpan(shot, config));
}

/**
 * How long a shot is on a newly built timeline. Outside a locked cut a video may run longer than
 * the planned shot; inside one the cut wins.
 */
function timelineLength(shot, config) {
  if (shot.trim) { const tr = trimOf(shot, config); if (tr) return tr.len; shot = { ...shot, trim: null }; }
  const base = shotLength(shot, config);
  if (shot.cut) return base; // the editor's cut, frame-exact as Premiere read it
  if (shot.mv && shot.mv.end > shot.mv.start) return onFrames(base, config); // in step with the song, whatever the clip's length
  if (!showsVideo(shot)) return onFrames(base, config);
  const v = videoSeconds(shot.video, config);
  // A clip that stops a few frames short of its shot (its last frames are left off) ends the shot:
  // nothing has to stand in for two frames, and the end of a shot is the pause after its last line.
  return onFrames(v >= base - SHORT_END ? v : base, config);
}

/**
 * How a cut trims a shot, without making anything again: shot.trim = { in, out } in seconds of the shot as
 * the film plays it (out 0 = to its end). Returns { in, len, full } on whole frames, or null when nothing is cut.
 */
function trimOf(shot, config) {
  const t = shot && shot.trim;
  if (!t) return null;
  const full = timelineLength({ ...shot, trim: null }, config);
  const frame = 1 / fpsOf(config);
  const a = Math.min(Math.max(0, Number(t.in) || 0), Math.max(0, full - frame));
  let b = Number(t.out) > 0 ? Math.min(Number(t.out), full) : full;
  if (b < a + frame) b = a + frame;
  if (a < frame / 2 && b > full - frame / 2) return null;
  const inF = onFrames(a, config);
  return { in: inF, len: Math.max(frame, onFrames(b - inF, config)), full };
}

/** Clips cut to the stretch [from, to] of the timeline: what lies outside goes, what crosses an edge is shortened (skip: seconds cut from its start). */
function windowClips(clips, from, to) {
  const out = [];
  for (const c of clips) {
    const s = c.start, e = c.start + c.duration;
    const ns = Math.max(s, from), ne = Math.min(e, to);
    if (ne - ns < 0.01) continue;
    const cut = ns - s;
    out.push({ ...c, start: ns, duration: ne - ns, ...(cut > 1e-6 && c.kind !== "still" && c.kind !== "card" ? { skip: (Number(c.skip) || 0) + cut } : {}) });
  }
  return out;
}

/* Shots are laid end to end in whole frames of the sequence. Lengths in seconds (a line of 4.37 s) would
 * each be rounded to a frame by Premiere on their own, and two clips could end up a frame apart: a black
 * frame between them. In whole frames every shot starts on the frame the last one ended on, and the score,
 * timed from the same lengths, stays on the pictures. */
const fpsOf = (config) => Number(config.video && config.video.fps) || 24;
const framesOf = (sec, config) => Math.max(1, Math.round((Number(sec) || 0) * fpsOf(config)));
const onFrames = (sec, config) => framesOf(sec, config) / fpsOf(config);

const SHORT_END = 0.25; // seconds a clip may end before its shot without a still being held for the rest

/** Is the shot's picture on the timeline its video? (A title card is shown as it is, never animated.) */
function showsVideo(shot) {
  return !!shot.video && !(shot.image && shot.image.titleCard);
}

/**
 * How much of a video take is shown: all of it but its last frames (config.video.trimEndFrames),
 * which video models tend to get wrong (a flash at the end of the clip).
 */
function videoSeconds(take, config) {
  if (!take) return 0;
  const d = Number(take.duration) || 0;
  const frames = Math.max(0, Math.round(Number(config.video.trimEndFrames) || 0));
  if (!frames || !d) return d;
  const fps = Number(take.fps) || Number(config.video.fps) || 24;
  return Math.max(Math.min(d, 0.5), Math.round((d - frames / fps) * 1000) / 1000);
}

/** Video length to request: the shot length clamped to the model's clip limits. */
function targetDuration(shot, config) {
  const { min, max } = videoLimits(config);
  return Math.min(max, Math.max(min, shotLength(shot, config)));
}

/* ---------------- audio ---------------- */

/** Text-to-speech providers that can make a voice from a written description. */
const VOICE_DESIGN = new Set(["qwen"]);

function resolveVoice(project, line, config) {
  if (line.voice) return line.voice;
  const provider = config.tts.provider;
  const c = findCast(project, line.speaker);
  // Providers that build a voice from a description fall back to the character's voice description.
  const described = VOICE_DESIGN.has(provider) && c && c.voiceDesc ? String(c.voiceDesc).trim() : "";
  return (c && c.voices && c.voices[provider]) || described || config.tts.providers[provider]?.defaultVoice || "";
}

function audioKey(project, line, config) {
  const p = config.tts.provider;
  const cfg = config.tts.providers[p] || {};
  const voice = resolveVoice(project, line, config);
  // A line with a delivery note in a described voice: said in the saved voice ("consistent"), or acted out and
  // matched to the saved voice ("expressive"). Lines made before either (designed afresh, unchecked) are made again.
  const described = VOICE_DESIGN.has(p) && /\s/.test(voice.trim()) && !!line.direction;
  const how = !described ? [] : (cfg.designedVoices || "expressive") === "consistent" ? ["saved voice"] : ["acted, like the saved voice"];
  return hash([p, cfg.model || "", voice, line.direction || "", cfg.stylePrefix || "", line.text, ...how].join("|"));
}

/** "missing" | "stale" | "ok" */
function lineStatus(project, line, config) {
  if (!line.audio) return "missing";
  if (line.audio.user) return "ok"; // a recording of the user's own: kept whatever changes
  return line.audio.key === audioKey(project, line, config) ? "ok" : "stale";
}

async function generateLineAudio({ project, shot, line, config, io, ctx }) {
  if (!String(line.text || "").trim()) throw new Error("Line has no text");
  const p = getProvider(config, "tts");
  const maxChars = Number(p.cfg.maxChars) || 0;
  if (maxChars && line.text.length > maxChars) {
    throw new Error(`Line is ${line.text.length} characters; ${p.name} accepts ${maxChars}. Use “Fit to limits” on the shot to split it.`);
  }
  const voice = resolveVoice(project, line, config);
  const version = nextVersion(line, "audio");
  const prefix = `${shotNo(project, shot)}_L${pad(shot.lines.indexOf(line) + 1)}_${slug(line.speaker, 12)}_${tag(line.id)}_v${version}`;
  const out = await p.run({ text: line.text, voice, direction: line.direction || "", seed: randomSeed(), filenamePrefix: `aistoryboard/${prefix}` }, ctx);
  const file = await safeWrite(io, `audio/${prefix}.${out.ext}`, out.bytes);
  return addTake(line, "audio", {
    file, duration: out.ext === "wav" ? wavDuration(out.bytes) : null,
    key: audioKey(project, line, config), version, provider: p.name, voice, ...(out.how ? { how: out.how } : {}), at: Date.now(),
  });
}

/** A recording of the user's own as a take of a line (a WAV in the story folder; `duration` when it is not a WAV). */
function addOwnLineAudio(project, line, config, file, { bytes = null, duration = null, name = "" } = {}) {
  const secs = bytes && isWav(bytes) ? wavDuration(bytes) : Number(duration) || null;
  return addTake(line, "audio", {
    file, duration: secs, key: audioKey(project, line, config), version: nextVersion(line, "audio"),
    provider: "yours", user: true, ...(name ? { name: String(name).slice(0, 80) } : {}), at: Date.now(),
  });
}

/** A picture of the user's own as a take of a shot: used as it is, and animated like any other. */
function addOwnImage(project, shot, config, file, { name = "" } = {}) {
  return addTake(shot, "image", {
    file, key: imageKey(project, shot, config), version: nextVersion(shot, "image"),
    provider: "yours", user: true, ...(name ? { name: String(name).slice(0, 80) } : {}), at: Date.now(),
  });
}

/* ---------------- images ---------------- */

function imageKey(project, shot, config) {
  if (D.isTitleCard(project, shot)) return titleCardKey(project, shot, config);
  const p = config.image.provider;
  const { refs } = D.planRefs(project, shot, config);
  return hash([p, config.image.providers[p]?.model || "", config.image.aspectRatio,
    D.buildShotPrompt(project, shot, config, refs, { key: true }), refs.map((r) => r.file).join(","), D.imageNegative(config, refs.length)].join("|"));
}

/** "missing" | "stale" | "ok" */
function imageStatus(project, shot, config) {
  if (!shot.image) return "missing";
  if (shot.image.user) return "ok"; // a picture of the user's own: kept whatever changes
  return shot.image.key === imageKey(project, shot, config) ? "ok" : "stale";
}

/**
 * Forget every reference to a file that is not in the story folder: takes, placeholder cards,
 * design sheets, reference pictures. This happens when a story is carried to another folder
 * without its media. Only the project's records change; no file is touched.
 * Returns the paths that were dropped.
 */
async function pruneMissingMedia(project, io) {
  const known = new Map();
  const gone = [];
  const there = async (file) => {
    if (!file) return false;
    if (!known.has(file)) {
      let ok = true; // when in doubt (the folder cannot be read just now), keep the record
      try { ok = await io.exists(file); } catch { ok = true; }
      known.set(file, ok);
      if (!ok) gone.push(file);
    }
    return known.get(file);
  };
  const keepTakes = async (owner, kind) => {
    const kept = [];
    for (const t of takesOf(owner, kind)) if (await there(t.file)) kept.push(t);
    owner[`${kind}Takes`] = kept;
    if (owner[kind] && !kept.some((t) => t.file === owner[kind].file)) owner[kind] = kept.length ? kept[kept.length - 1] : null;
  };
  for (const shot of project.shots || []) {
    await keepTakes(shot, "image");
    await keepTakes(shot, "video");
    if (shot.card && !(await there(shot.card.file))) shot.card = null;
    for (const line of shot.lines || []) await keepTakes(line, "audio");
    if (Array.isArray(shot.refs)) {
      const refs = [];
      for (const r of shot.refs) if (await there(r.file)) refs.push(r);
      shot.refs = refs;
    }
  }
  for (const cue of (project.score && project.score.cues) || []) await keepTakes(cue, "audio");
  for (const list of [project.cast || [], project.locations || []]) {
    for (const e of list) {
      const sheets = [];
      for (const s of e.sheets || []) if (await there(s.file)) sheets.push(s);
      e.sheets = sheets;
      if (e.approvedSheet && !sheets.some((s) => s.file === e.approvedSheet)) e.approvedSheet = sheets.length ? sheets[sheets.length - 1].file : "";
      const refs = [];
      for (const r of e.refs || []) { if (await there(r)) refs.push(r); else if (e.refNotes) delete e.refNotes[r]; }
      e.refs = refs;
    }
  }
  return gone;
}

/** The key of a title card: what it says and how large it is drawn. (Cards drawn by an image model before are out of date.) */
function titleCardKey(project, shot, config) {
  return hash(["titlecard", 1, JSON.stringify(D.titleCardSpec(project, shot)), JSON.stringify(sequenceSize(config))].join("|"));
}

/** A title card is lettering on a plain background: the plugin draws it, so every letter is right. */
async function drawTitleCard({ project, shot, config, io }) {
  const spec = D.titleCardSpec(project, shot);
  if (!spec.lines.length) throw new Error("This title card has no words: put them in quotation marks in the shot's image description");
  const version = nextVersion(shot, "image");
  const file = await safeWrite(io, `images/${shotNo(project, shot)}_title_v${version}.png`, renderTitleCard(spec, sequenceSize(config)));
  return addTake(shot, "image", { file, key: titleCardKey(project, shot, config), version, provider: "title card", titleCard: true, at: Date.now() });
}

/**
 * A new picture take of a shot. `fix` ({ file, text, mode }): the take is a correction of the picture in
 * `file`, for the problems `text` describes. mode "edit": that picture goes with the request first, to be
 * drawn again the same except for the change; "redraw": the shot is drawn anew, told what to make sure of.
 * A fixed take counts as current like any other (its key is the shot's, not the correction's).
 */
/** The image model a picture would be made with: the built-in workflow's model, or the provider's. */
function imageModelOf(config) {
  const p = getProvider(config, "image");
  return p.cfg.imageModel || p.cfg.model || "";
}

/** A number, or null when there is none. */
const numOr = (v, d = null) => (v === "" || v == null || !Number.isFinite(Number(v)) ? d : Number(v));

/**
 * What would be sent to make this shot's next picture, as JSON the user can read, copy, change and send
 * back (customImage). Nothing is read or written.
 */
function imageRequest(project, shot, config) {
  const planned = D.planRefs(project, shot, config);
  const sent = D.orderRefs(config, planned.refs);
  const version = nextVersion(shot, "image");
  return {
    kind: "picture", shot: project.shots.indexOf(shot) + 1, title: shot.title || "",
    provider: config.image.provider, model: imageModelOf(config), aspectRatio: config.image.aspectRatio,
    seed: shot.seed == null ? null : Number(shot.seed) + version - 1,
    prompt: D.buildShotPrompt(project, shot, config, sent),
    negative: D.imageNegative(config, sent.length),
    references: sent.map((r, i) => ({ name: D.refName(config, i), file: r.file, what: r.label || r.name || "" })),
  };
}

/** A picture request the user sent back (JSON text or an object), checked: { prompt, negative, seed, references }. */
function readCustom(input) {
  let o = input;
  if (typeof o === "string") {
    try { o = JSON.parse(o); } catch (e) { throw new Error(`That is not JSON: ${e.message}`); }
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) throw new Error("The JSON must be one object, like the one shown");
  const out = {};
  if (o.prompt != null) { out.prompt = String(o.prompt).trim(); if (!out.prompt) throw new Error("The prompt is empty"); }
  if (o.negative != null) out.negative = String(o.negative);
  if (numOr(o.seed) != null) out.seed = Math.round(Math.abs(numOr(o.seed))) % 4294967296;
  if (Array.isArray(o.references)) {
    out.references = o.references.map((r) => (typeof r === "string" ? { file: r } : r && typeof r === "object" ? { file: String(r.file || ""), what: r.what == null ? undefined : String(r.what) } : { file: "" }))
      .filter((r) => r.file);
    for (const r of out.references) if (/^([a-z]:)?[\\/]|\.\.|^[a-z]+:\/\//i.test(r.file)) throw new Error(`A reference must be a file in the story folder (like images/… or refs/…): ${r.file}`);
  }
  if (o.mode != null) { const m = String(o.mode); if (m !== "lipsync" && m !== "motion") throw new Error('"mode" is "lipsync" or "motion"'); out.mode = m; }
  if (numOr(o.frames) != null) out.frames = Math.max(9, Math.round(numOr(o.frames)));
  return out;
}

async function generateShotImage({ project, shot, config, io, ctx, fix = null, custom = null, dryRun = false }) {
  if (D.isTitleCard(project, shot)) return drawTitleCard({ project, shot, config, io });
  const p = getProvider(config, "image");
  if (dryRun && p.name !== "comfyui") throw new Error("Only ComfyUI makes pictures from a workflow; the request JSON is all that is sent to " + p.name);
  const planned = D.planRefs(project, shot, config);
  if (custom) custom = readCustom(custom);
  if (custom && custom.references) {
    // The references the user listed, in their order: the shot's own (with what they are), or any picture of the story folder.
    const known = new Map(planned.refs.map((r) => [r.file, r]));
    planned.refs = custom.references.map((r) => {
      const k = known.get(r.file);
      return k ? { ...k, ...(r.what != null ? { label: r.what } : {}) } : { file: r.file, kind: "extra", name: r.file.split("/").pop(), label: r.what || "Extra reference for this shot." };
    });
  }
  const maxBytes = (Number(p.cfg.maxRefMB) || 0) * 1024 * 1024;
  const refs = [];
  for (const r of planned.refs) {
    let bytes;
    try {
      bytes = await io.readBytes(r.file);
    } catch (e) {
      const what = r.kind === "character" ? `The reference portrait of ${r.name}` : r.kind === "location" ? `The reference picture of ${r.name}` : r.kind === "previous" ? "The previous shot's image" : "A reference picture added to this shot";
      throw new Error(`${what} is missing from the story folder (${r.file}). Make it again${r.kind === "character" ? " on the Cast tab" : r.kind === "location" ? " on the Locations tab" : ""}, or remove it.`);
    }
    if (maxBytes && bytes.length > maxBytes) {
      ctx.log?.(`⚠ Skipped ${r.name} reference: ${(bytes.length / 1048576).toFixed(1)} MB is over the ${p.cfg.maxRefMB} MB limit`);
      continue;
    }
    refs.push({ ...r, bytes, mime: extToMime(extOf(r.file)) });
  }
  for (const d of planned.dropped) ctx.log?.(`⚠ ${d.name} reference not sent: ${d.reason}`);
  // The order this image model wants its references in (the request names them by their place in it).
  let sent = custom && custom.references ? refs : D.orderRefs(config, refs);
  const fixText = fix && String(fix.text || "").trim();
  let editRef = null;
  if (fixText && fix.mode === "edit" && fix.file) {
    // The picture to correct goes first; the last other reference makes room when the model takes no more.
    editRef = { file: fix.file, kind: "edit", name: "this shot", bytes: await io.readBytes(fix.file), mime: extToMime(extOf(fix.file)), label: "This shot as it was drawn: keep it, except for the change asked for." };
    sent = [editRef, ...sent].slice(0, Math.max(1, D.maxRefs(config)));
  }
  if (shot.seed == null) shot.seed = randomSeed();
  const version = nextVersion(shot, "image");
  const seed = custom && custom.seed != null ? custom.seed : Number(shot.seed) + version - 1; // each take gets its own seed
  const prefix = `${shotNo(project, shot)}_img_v${version}`;
  // One GPU often serves both: a local text model (it has just staged the shots) goes before ComfyUI needs the memory.
  if (config.image.provider === "comfyui" && ctx.fetch && !dryRun) { await releaseLocalLlm(config, ctx); if (config.gpus && config.gpus.main) await releaseLocalTts(config, ctx); }
  const base = D.buildShotPrompt(project, shot, config, sent.filter((r) => r !== editRef));
  const prompt = custom && custom.prompt ? custom.prompt : !fixText ? base
    : editRef ? `${base} ${D.refName(config, sent.indexOf(editRef))} is this very shot as it was drawn: draw it again the same (the same framing, people, poses, place, colours and light), changing only this: ${fixText.replace(/\s*$/, "")}`
      : `${base} Make sure of this: ${fixText.replace(/\s*$/, "")}`;
  const out = await p.run({
    prompt,
    negative: custom && custom.negative != null ? custom.negative : D.imageNegative(config, refs.length),
    refs: sent, aspectRatio: config.image.aspectRatio, seed,
    filenamePrefix: `aistoryboard/${prefix}`,
    // A title card is drawn as worded: no prompt rewriting on the way.
    ...(D.isTitleCard(project, shot) ? { exact: true } : {}),
    ...(dryRun ? { dryRun: true } : {}),
  }, ctx);
  if (dryRun) return out; // { workflow }: what ComfyUI would be given, its pictures uploaded
  const file = await safeWrite(io, `images/${prefix}.${out.ext}`, out.bytes);
  return addTake(shot, "image", { file, key: imageKey(project, shot, config), version, seed, provider: p.name, ...(out.model ? { model: out.model } : {}), look: D.noteLook(project, config), refs: refs.map((r) => r.file), ...(fixText ? { fixOf: fix.file || "", fix: fixText, fixMode: editRef ? "edit" : "redraw" } : {}), ...(custom ? { custom: true, prompt } : {}), at: Date.now() });
}

/* ---------------- video ---------------- */

/** Lines spoken by a character who is visible in the shot (candidates for lip sync). */
function onScreenLines(project, shot) {
  const names = shot.characters?.length ? shot.characters : shot.nobody ? [] : shot.lines.map((l) => l.speaker);
  const visible = new Set(names.map((n) => String(n).toLowerCase()));
  visible.delete(NARRATOR.toLowerCase());
  return activeLines(shot).filter((l) => visible.has(String(l.speaker).toLowerCase()));
}

/** "lipsync" | "motion": the shot's own choice, else the default; auto picks lip sync when it can. */
function videoMode(project, shot, config) {
  // A music video's shot: voice-driven from the song's vocals where the singer sings.
  if (shot.mv) {
    if (shot.videoMode === "lipsync" || shot.videoMode === "motion") return shot.videoMode;
    return shot.mv.sings && (shot.characters || []).length && supportsLipsync(config) ? "lipsync" : "motion";
  }
  const want = shot.videoMode && shot.videoMode !== "auto" ? shot.videoMode : config.video.defaultMode || "auto";
  if (want === "lipsync" || want === "motion") return want;
  return onScreenLines(project, shot).length && supportsLipsync(config) ? "lipsync" : "motion";
}

/** Identity of the voice track a lip-synced video was made from. */
function speechKey(project, shot, config) {
  if (shot.mv) return hash(`mv|${require("./musicvideo.js").driveFile(project)}|${shot.mv.start}|${shot.mv.end}`);
  const on = new Set(onScreenLines(project, shot));
  return hash(lineLayout(shot, config).filter((x) => on.has(x.line)).map((x) => `${x.line.audio?.file || "-"}@${x.offset.toFixed(2)}`).join("|"));
}

/** One mono WAV with the on-screen characters' lines at their timeline positions, `duration` long. */
/** The decoded song the mouths of a music video follow (one kept: every shot reads the same file). */
let songAudio = { file: "", audio: null };

async function buildSpeechMix({ project, shot, config, io, duration }) {
  if (shot.mv) { // a music video: this shot's stretch of the song's vocals
    const MV = require("./musicvideo.js");
    const file = MV.driveFile(project);
    if (!file) throw new Error("This music video has no song yet: add it under Script, Music video");
    if (songAudio.file !== file) {
      const A = require("./audio.js");
      const audio = A.decodeAudio(await io.readBytes(file));
      if (!audio) throw new Error("The song's vocals are not a WAV or FLAC file: add the song again as a WAV, or separate its vocals");
      songAudio = { file, audio };
    }
    return MV.songStretch(songAudio.audio, shot.mv.start, duration);
  }
  const on = new Set(onScreenLines(project, shot));
  const clips = [];
  for (const { line, offset } of lineLayout(shot, config)) {
    if (!on.has(line)) continue;
    if (!line.audio) throw new Error(`This shot is voice-driven, so it needs the voice first: generate “${line.text.slice(0, 30)}”`);
    if (extOf(line.audio.file) !== "wav") throw new Error("Voice-driven video needs WAV voice clips (this TTS returned another format)");
    clips.push({ bytes: await io.readBytes(line.audio.file), offset });
  }
  if (!clips.length) throw new Error("Voice-driven is selected, but no visible character has a line in this shot. Choose Prompt only, or add the speaker to “Who”.");
  return mixWavs(clips, duration, 24000);
}

/** "missing" | "stale" | "ok", with the reason when stale. */
function videoStatus(project, shot, config) {
  // A title card stays the still picture it is: animating lettering only bends it.
  if (D.isTitleCard(project, shot)) return { status: "ok", titleCard: true, reason: "a title card is shown as it is" };
  const v = shot.video;
  if (!v) return { status: "missing" };
  if (!shot.image || v.fromImage !== shot.image.file) return { status: "stale", reason: "image changed" };
  const mode = videoMode(project, shot, config);
  if (!v.custom && (v.mode || "motion") !== mode) return { status: "stale", reason: mode === "lipsync" ? "not voice-driven" : "mode changed" };
  if (mode === "lipsync" && v.speechKey !== speechKey(project, shot, config)) return { status: "stale", reason: "voice changed" };
  if (v.duration + 0.3 < targetDuration(shot, config)) return { status: "stale", reason: "too short for the shot" };
  return { status: "ok" };
}

function dropPending(project, job) {
  project.pendingJobs = (project.pendingJobs || []).filter((j) => j !== job && j.id !== job?.id);
}

/**
 * Render a video take. With `resume` (a record from project.pendingJobs) it collects a job that was
 * queued earlier instead of starting a new one.
 */
/**
 * How the next video of a shot is made: mode, prompt, frames, size, seed (null = not chosen yet). The user's
 * own request (`custom`: prompt, negative, seed, mode, frames) is used where it says something.
 */
function planVideo(project, shot, config, custom = null) {
  const v = config.video;
  const mode = custom && custom.mode ? custom.mode : videoMode(project, shot, config);
  const { max } = videoLimits(config);
  // Renders still in flight (several takes at once) reserve their version numbers too.
  const inFlight = (project.pendingJobs || []).filter((j) => j.kind === "video" && j.shotId === shot.id).map((j) => j.meta?.version || 0);
  const version = Math.max(nextVersion(shot, "video"), ...inFlight.map((n) => n + 1));
  const duration = targetDuration(shot, config);
  // The frames that are left off the end of every clip (the model's bad last frames) are made on top.
  // The model takes only certain frame counts (8n+1): the next one that holds the shot and the spare frames, within the model's limit.
  const spare = Math.max(0, Math.round(Number(v.trimEndFrames) || 0));
  const need = Math.round(duration * v.fps) + spare;
  let frames = frameCount(duration, v.fps, v.frameRule);
  for (let more = 1; spare && frames < need && more <= 16; more++) {
    const next = frameCount((need + more - 1) / v.fps, v.fps, v.frameRule);
    if (next / v.fps > max + 0.5) break;
    frames = next;
  }
  if (custom && custom.frames) frames = frameCount(Math.min(custom.frames, Math.round((max + 0.5) * v.fps)) / v.fps, v.fps, v.frameRule);
  let prompt = [shot.motionPrompt || shot.description || shot.imagePrompt, shot.framing].filter(Boolean).join(". ");
  // A voice-driven shot says who speaks, where they are and what they say, so the right mouth moves.
  if (mode === "lipsync" && shot.mv) {
    const singer = (shot.characters || [])[0] || "The singer";
    prompt = `${prompt.replace(/[.\s]*$/, ".")} ${singer} sings, the mouth moving in time with the song's vocals${shot.mv.words ? `: “${String(shot.mv.words).trim()}”` : ""}.`;
  } else if (mode === "lipsync") {
    const speech = Speakers.speechPrompt(project, shot, onScreenLines(project, shot));
    if (speech) prompt = `${prompt.replace(/[.\s]*$/, ".")} ${speech}`;
  }
  if (custom && custom.prompt) prompt = custom.prompt;
  return {
    version, mode, frames, fps: v.fps, duration: frames / v.fps, width: v.width, height: v.height, prompt,
    negative: custom && custom.negative != null ? custom.negative : v.negativePrompt || "",
    seed: custom && custom.seed != null ? custom.seed : shot.seed == null ? null : Number(shot.seed) + version - 1,
  };
}

/** What would be sent to make this shot's next video, as JSON the user can read, copy, change and send back. Nothing is read or written. */
function videoRequest(project, shot, config) {
  const m = planVideo(project, shot, config);
  const on = new Set(onScreenLines(project, shot));
  return {
    kind: "video", shot: project.shots.indexOf(shot) + 1, title: shot.title || "",
    provider: config.video.provider, mode: m.mode, prompt: m.prompt, negative: m.negative, seed: m.seed,
    frames: m.frames, fps: m.fps, seconds: Math.round(m.duration * 1000) / 1000, width: m.width, height: m.height,
    image: shot.image ? shot.image.file : null,
    ...(m.mode === "lipsync" ? { voice: lineLayout(shot, config).filter((x) => on.has(x.line)).map((x) => ({ speaker: x.line.speaker, text: x.line.text, at: Math.round(x.offset * 100) / 100, file: x.line.audio ? x.line.audio.file : null })) } : {}),
  };
}

async function animateShot({ project, shot, config, io, ctx, resume, custom = null, dryRun = false }) {
  const p = getProvider(config, "video");
  let meta = resume?.meta;
  const req = {};
  let pending = resume || null;
  if (resume) {
    req.resumePromptId = resume.promptId;
  } else {
    if (!shot.image) throw new Error("Generate an image for this shot first");
    if (dryRun && p.name !== "comfyui") throw new Error("Only ComfyUI makes videos from a workflow; the request JSON is all that is sent to " + p.name);
    if (custom) custom = readCustom(custom);
    const { max } = videoLimits(config);
    if (shot.seed == null) shot.seed = randomSeed();
    const plan = planVideo(project, shot, config, custom);
    const needed = shotLength(shot, config);
    if (needed > max + 0.01 && !dryRun) ctx.log?.(`⚠ “${shot.title}” needs ${needed.toFixed(1)}s but clips max out at ${max}s; rendering ${max}s (the still holds for the rest). Split the shot for full coverage.`);
    const mode = plan.mode;
    meta = {
      version: plan.version, mode, seed: plan.seed, frames: plan.frames, fps: plan.fps, duration: plan.duration,
      width: plan.width, height: plan.height, fromImage: shot.image.file,
      speechKey: mode === "lipsync" ? speechKey(project, shot, config) : "",
      prefix: `${shotNo(project, shot)}_vid_v${plan.version}`,
      prompt: plan.prompt, negative: plan.negative,
      ...(custom ? { custom: true } : {}),
    };
    req.imageBytes = await io.readBytes(shot.image.file);
    req.imageExt = extOf(shot.image.file);
    if (mode === "lipsync") {
      req.audioBytes = await buildSpeechMix({ project, shot, config, io, duration: meta.duration });
      if (!dryRun) meta.mixFile = await safeWrite(io, `audio/mix/${meta.prefix}.wav`, req.audioBytes);
    }
    if (dryRun) req.dryRun = true;
    // One GPU often serves both: let a local text model go before the render needs the memory.
    else if (config.video.provider === "comfyui" && ctx.fetch) { await releaseLocalLlm(config, ctx); await releaseLocalTts(config, ctx); }
    if (!dryRun) req.onQueued = async (promptId) => {
      pending = { id: uid("job"), kind: "video", shotId: shot.id, promptId, meta, at: Date.now() };
      if (!project.pendingJobs) project.pendingJobs = [];
      project.pendingJobs.push(pending);
      await ctx.persist?.();
    };
  }
  Object.assign(req, {
    mode: meta.mode, prompt: meta.prompt, negative: meta.negative != null ? meta.negative : config.video.negativePrompt, duration: meta.duration, fps: meta.fps,
    frames: meta.frames, width: meta.width, height: meta.height, seed: meta.seed, filenamePrefix: `aistoryboard/${meta.prefix}`,
  });
  let out;
  try {
    out = await p.run(req, ctx);
  } catch (e) {
    // Keep the record when the failure might be on our side (network, panel reload): the render may
    // still finish and can be collected later. Drop it when it was cancelled or ComfyUI gave up.
    if (pending && (isCancel(e) || e.final)) { dropPending(project, pending); await ctx.persist?.(); }
    throw e;
  }
  if (dryRun) return out; // { workflow }: what ComfyUI would be given, its files uploaded
  const file = await safeWrite(io, `video/${meta.prefix}.${out.ext}`, out.bytes);
  if (pending) dropPending(project, pending);
  return addTake(shot, "video", {
    file, version: meta.version, mode: meta.mode, frames: meta.frames, fps: meta.fps, duration: meta.duration,
    fromImage: meta.fromImage, speechKey: meta.speechKey, mixFile: meta.mixFile, seed: meta.seed, provider: p.name, ...(meta.custom ? { custom: true, prompt: meta.prompt } : {}), at: Date.now(),
  });
}

/* ---------------- placeholder cards ---------------- */

function cardSpec(project, shot, config) {
  const i = project.shots.indexOf(shot);
  const { max } = videoLimits(config);
  const len = shotLength(shot, config);
  const clips = Math.ceil(len / max - 0.001);
  return {
    index: i + 1, total: project.shots.length, title: shot.title, duration: Math.round(len * 10) / 10,
    characters: shot.characters?.length ? shot.characters : D.shotCast(project, shot).map((c) => c.name),
    location: shot.location, time: shot.time, action: shot.description || shot.imagePrompt, framing: shot.framing,
    lines: shot.lines.map((l) => ({ speaker: l.speaker, text: l.text })),
    story: project.title, note: clips > 1 ? `needs ${clips} clips (max ${max}s)` : "",
  };
}

function cardKey(project, shot, config) {
  return hash(JSON.stringify([cardSpec(project, shot, config), config.video.width, config.video.height]));
}

/** Render (or re-render) placeholder cards whose content changed. Returns how many were written. */
async function ensureCards({ project, config, io }) {
  let n = 0;
  for (const shot of project.shots) {
    const key = cardKey(project, shot, config);
    if (shot.card && shot.card.key === key) continue;
    const version = (shot.card?.version || 0) + 1;
    const png = renderCard(cardSpec(project, shot, config), { width: config.video.width, height: config.video.height });
    const file = await safeWrite(io, `cards/${shotNo(project, shot)}_card_v${version}.png`, png);
    shot.card = { file, key, version };
    n++;
  }
  return n;
}

/* ---------------- checks & splitting ---------------- */

/** Problems with a shot against the active models' limits. [{level, msg, fix?}] */
function shotIssues(project, shot, config) {
  const out = [];
  const { min, max } = videoLimits(config);
  const vName = config.video.provider;
  const len = shotLength(shot, config);
  if (len > max + 0.01) {
    out.push({ level: "warn", fix: "split", msg: `Needs ${len.toFixed(1)}s, but ${vName} renders at most ${max}s per clip. Split into ${Math.ceil(len / max - 0.001)} shots.` });
  }
  if (!shot.cut && (Number(shot.duration) || 0) && Number(shot.duration) < min) out.push({ level: "info", msg: `Duration below the ${min}s minimum clip; video renders ${min}s.` });
  const tts = getProvider(config, "tts");
  const maxChars = Number(tts.cfg.maxChars) || 0;
  const longLines = shot.lines.filter((l) => maxChars && l.text.length > maxChars);
  if (longLines.length) out.push({ level: "warn", fix: "split", msg: `${longLines.length} line(s) longer than ${maxChars} characters (${tts.name} limit).` });
  if (!shot.location) out.push({ level: "info", msg: "No location set." });
  if (!shot.characters?.length && !shot.lines.some((l) => l.speaker !== NARRATOR)) out.push({ level: "info", msg: "No characters labelled (fine for scenery)." });
  const refs = D.planRefs(project, shot, config);
  if (refs.missing.length) out.push({ level: "warn", msg: `No reference picture yet for ${refs.missing.join(", ")}; looks may drift between shots.` });
  for (const d of refs.dropped) out.push({ level: "warn", msg: `${d.name} reference won't be sent: ${d.reason}.` });
  const talking = onScreenLines(project, shot);
  const mode = videoMode(project, shot, config);
  const voices = new Set(talking.map((l) => String(l.speaker).toLowerCase()));
  if (mode === "lipsync" && voices.size > 1) out.push({ level: "info", msg: `${voices.size} people speak on screen in this shot. The video prompt says who speaks when and where they are, but the video model can still move the wrong mouth: one speaker per shot (Cover the scene, shot and reverse shot) is the sure way.` });
  if (mode === "lipsync" && talking.length && Object.keys(Speakers.framePositions(project, shot)).length < D.shotCast(project, shot).length && D.shotCast(project, shot).length > 1) out.push({ level: "info", msg: "Who is where in the frame is not known for everyone in this shot: stage it (Stage with AI) so the video prompt can say which person speaks." });
  if (mode === "lipsync" && talking.some((l) => !l.audio)) out.push({ level: "info", msg: "Voice-driven: generate this shot's voices before animating, because the voice track drives the video." });
  if (mode === "lipsync" && !supportsLipsync(config)) out.push({ level: "warn", msg: "Voice-driven is selected, but no audio-driven video workflow is available (Settings → Video)." });
  if (mode === "motion" && talking.length && (shot.videoMode || "auto") === "auto" && (config.video.defaultMode || "auto") === "auto") {
    out.push({ level: "info", msg: "A visible character speaks, but no audio-driven video workflow is available: mouths won't match the voice." });
  }
  if (shot.cutMissing) out.push({ level: "info", msg: "Not in the locked cut (removed in Premiere?)." });
  return out;
}

function configIssues(config) {
  const out = [];
  const { multiple } = videoLimits(config);
  const { width, height } = config.video;
  if (multiple > 1 && (width % multiple || height % multiple)) out.push(`Video size ${width}×${height} must be a multiple of ${multiple} (try ${Math.round(width / multiple) * multiple}×${Math.round(height / multiple) * multiple}).`);
  // A ComfyUI workflow without its placeholders runs, but ignores everything the plugin sends it.
  for (const [kind, label] of [["tts", "voice"], ["image", "image"], ["video", "video"], ["score", "score"]]) {
    if (config[kind]?.provider !== "comfyui") continue;
    const cfg = config[kind].providers.comfyui || {};
    for (const slot of kind === "video" ? ["workflow", "lipsyncWorkflow"] : kind === "image" ? ["workflow", "refWorkflow"] : kind === "score" ? ["musicWorkflow", "soundWorkflow"] : ["workflow"]) {
      const miss = missingPlaceholders(cfg[slot], kind, slot);
      if (miss.length) out.push(`The ComfyUI ${slot === "lipsyncWorkflow" ? "lip-sync" : slot === "refWorkflow" ? "reference-image" : slot === "musicWorkflow" ? "music" : slot === "soundWorkflow" ? "sound" : label} workflow has no ${miss.map((n) => `{{${n}}}`).join(" / ")} placeholder, so it ignores what the plugin sends. Settings → “Place placeholders”.`);
    }
  }
  return out;
}

/** Split text into chunks whose spoken length fits `seconds`, preferring sentence, then clause, then word breaks. */
function splitText(text, seconds, maxChars = Infinity) {
  const fits = (t) => estimateSpeech(t) <= seconds && t.length <= maxChars;
  if (fits(text)) return [text];
  const pieces = text.match(/[^.!?…]+[.!?…]+["'”’)]*\s*|[^.!?…]+$/g) || [text];
  const units = [];
  for (const p of pieces.map((x) => x.trim()).filter(Boolean)) {
    if (fits(p)) { units.push(p); continue; }
    for (const c of p.split(/(?<=[,;:—–])\s+/)) {
      if (fits(c)) { units.push(c); continue; }
      let cur = "";
      for (const w of c.split(/\s+/)) {
        const next = cur ? `${cur} ${w}` : w;
        if (cur && !fits(next)) { units.push(cur); cur = w; } else cur = next;
      }
      if (cur) units.push(cur);
    }
  }
  const out = [];
  let cur = "";
  for (const u of units) {
    const next = cur ? `${cur} ${u}` : u;
    if (cur && !fits(next)) { out.push(cur); cur = u; } else cur = next;
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * Split a shot that's longer than the video model's max clip into consecutive shots that fit.
 * Lines move whole when possible (keeping their audio); over-long lines are split at sentence
 * breaks. The first part keeps the shot's image. Returns the new shots (length 1 = nothing to do).
 */
function splitShot(project, shot, config) {
  const { min, max } = videoLimits(config);
  const pc = config.premiere;
  const budget = Math.max(1, max - pc.leadIn - pc.tail);
  const maxChars = Number(getProvider(config, "tts").cfg.maxChars) || Infinity;

  const lines = [];
  for (const l of shot.lines) {
    if (!String(l.text || "").trim()) continue;
    if (lineDuration(l) <= budget && l.text.length <= maxChars) { lines.push(l); continue; }
    for (const part of splitText(l.text, budget, maxChars)) {
      const nl = newLine(l.speaker, part, l.direction);
      nl.voice = l.voice;
      lines.push(nl);
    }
  }

  const groups = [];
  let cur = [], span = 0;
  for (const l of lines) {
    const add = (cur.length ? pc.lineGap : pc.leadIn + pc.tail) + lineDuration(l);
    if (cur.length && span + add > max) { groups.push(cur); cur = []; span = 0; }
    span += cur.length ? pc.lineGap + lineDuration(l) : pc.leadIn + pc.tail + lineDuration(l);
    cur.push(l);
  }
  if (cur.length) groups.push(cur);

  // Dialogue groups, then silent coverage shots for any remaining screen time the shot asked for.
  const len = shotLength(shot, config);
  const groupLen = (g) => Math.min(max, Math.max(min, pc.leadIn + pc.tail + g.reduce((t, l) => t + lineDuration(l), 0) + pc.lineGap * (g.length - 1)));
  const covered = groups.reduce((t, g) => t + groupLen(g), 0);
  const remainder = len - covered;
  const silentCount = remainder > 0.5 ? Math.ceil(remainder / max - 0.001) : 0;
  const silentEach = silentCount ? Math.max(min, remainder / silentCount) : 0;
  for (let i = 0; i < silentCount; i++) groups.push(null);

  const linesChanged = lines.length !== shot.lines.filter((l) => String(l.text || "").trim()).length;
  if (groups.length <= 1 && !linesChanged) {
    if (!shot.cut && (Number(shot.duration) || 0) > max) shot.duration = max;
    return [shot];
  }

  const parts = groups.map((g, i) => {
    const s = i === 0 ? shot : newShot("");
    if (i > 0) {
      for (const k of ["characters", "nobody", "location", "time", "framing", "description", "imagePrompt", "motionPrompt", "videoMode"]) {
        s[k] = Array.isArray(shot[k]) ? shot[k].slice() : shot[k];
      }
      s.framing = shot.framing ? `${shot.framing} (coverage ${i + 1})` : `Coverage ${i + 1}: alternate angle or reaction`;
    }
    s.lines = g || [];
    for (const l of s.lines) { l.cutOffset = null; l.cutMuted = false; l.cut = null; }
    s.duration = Math.round((g ? groupLen(g) : silentEach) * 10) / 10;
    s.title = `${shot.title.replace(/\s\(\d+\/\d+\)$/, "")} (${i + 1}/${groups.length})`;
    s.video = null; // the old clip no longer matches; its takes stay in the list
    s.cut = null; // split shots leave the locked cut until it is read again
    s.cutMissing = false;
    s.card = i === 0 ? s.card : null;
    return s;
  });
  project.shots.splice(project.shots.indexOf(shot), 1, ...parts);
  return parts;
}

/* ---------------- scenes ---------------- */

/**
 * The film's scenes: runs of consecutive shots in one place at one time, as the script's sluglines set
 * them. A shot that names no place stays in the scene before it. Shots carry no scene number of their
 * own, so the scenes always follow the shot list as it is now.
 * Returns [{ n, id, location, time, title, first, shots }]; `id` is the id of the scene's first shot.
 */
function scenesOf(project) {
  const norm = (v) => String(v || "").trim().toLowerCase().replace(/\s+/g, " ");
  const scenes = [];
  let cur = null, loc = "", time = "";
  (project.shots || []).forEach((shot, i) => {
    const l = norm(shot.location), t = norm(shot.time);
    const moved = !cur || (l && l !== loc) || (t && time && t !== time);
    if (moved) {
      cur = { n: scenes.length + 1, id: shot.id, location: String(shot.location || "").trim(), time: String(shot.time || "").trim(), title: "", first: i, shots: [] };
      scenes.push(cur);
      loc = l; time = t;
    } else if (t && !time) { time = t; cur.time = String(shot.time).trim(); }
    cur.shots.push(shot);
  });
  for (const sc of scenes) sc.title = [sc.location, sc.time].filter(Boolean).join(" · ");
  return scenes;
}

/* ---------------- batch selection ---------------- */

function pendingWork(project, config, kind, { includeStale = true } = {}) {
  const items = [];
  for (const shot of project.shots) {
    if (kind === "tts") {
      for (const line of shot.lines) {
        if (!String(line.text || "").trim()) continue;
        const st = lineStatus(project, line, config);
        if (st === "missing" || (includeStale && st === "stale")) items.push({ shot, line });
      }
    } else if (kind === "image") {
      const st = imageStatus(project, shot, config);
      if (st === "missing" || (includeStale && st === "stale")) items.push({ shot });
    } else if (kind === "video") {
      if (!shot.image || D.isTitleCard(project, shot)) continue;
      if ((project.pendingJobs || []).some((j) => j.kind === "video" && j.shotId === shot.id)) continue; // already rendering
      const st = videoStatus(project, shot, config).status;
      if (st === "missing" || (includeStale && st === "stale")) items.push({ shot });
    } else if (kind === "upscale") {
      // Only while upscaling is on, and only a clip that is there and not being made anew.
      if (!upscaleCfg(config).on || !showsVideo(shot) || isUpscaled(shot.video, config)) continue;
      if ((project.pendingJobs || []).some((j) => j.kind === "video" && j.shotId === shot.id)) continue;
      items.push({ shot });
    }
  }
  return items;
}

/* ---------------- timeline ---------------- */

/* ---------------- upscaled clips ---------------- */

/** The upscale settings as the rest of the code reads them: { on, scale, model, timeoutSec }. */
function upscaleCfg(config) {
  const u = (config.video && config.video.upscale) || {};
  const scale = Number(u.scale) > 1 ? Math.min(4, Number(u.scale)) : 2;
  return { on: !!u.enabled, scale, model: u.model || "seedvr2-3b", timeoutSec: Number(u.timeoutSec) || 3600 };
}

/**
 * The upscaled copy of a video take that the settings ask for (this model, this factor), or null.
 * A take keeps one copy per model (take.ups), so changing the model back loses nothing; take.up is the
 * one made last.
 */
function upOf(take, config) {
  const u = upscaleCfg(config);
  if (!take) return null;
  const fits = (x) => !!(x && x.file && Number(x.scale) === u.scale && (x.model || "seedvr2-3b") === u.model);
  const kept = take.ups && take.ups[`${u.model}@${u.scale}`];
  return fits(kept) ? kept : fits(take.up) ? take.up : null;
}

/** Does this video take have its upscaled copy, as the settings ask for it? */
function isUpscaled(take, config) {
  return !!upOf(take, config);
}

/** The file that stands for a shot's video on the timeline: the upscaled copy while upscaling is on and it exists. */
function videoFile(shot, config) {
  if (!shot.video) return "";
  const up = upscaleCfg(config).on ? upOf(shot.video, config) : null;
  return up ? up.file : shot.video.file;
}

/** The size a new sequence is built at: the video's own, larger by the upscale factor while upscaling is on. */
function sequenceSize(config) {
  const pc = config.premiere;
  const u = upscaleCfg(config);
  const k = u.on ? u.scale : 1;
  return { width: Number(pc.sequenceWidth) || Math.round(config.video.width * k), height: Number(pc.sequenceHeight) || Math.round(config.video.height * k) };
}

/** The picture clips for one shot starting at `t`: video (+ still hold for any remainder) → still → card. */
function pictureClips(shot, t, len, config) {
  const pc = config.premiere;
  const base = { track: pc.videoTrack, audioTrack: pc.videoAudioTrack, shotId: shot.id };
  const clips = [];
  if (showsVideo(shot)) {
    const shown = videoSeconds(shot.video, config);
    // In a locked cut the lengths are the editor's: a clip that was cut to its full length keeps it there
    // (a still for its last two frames would be the worse flash). A new sequence is built to the shortened clips.
    let vd = shot.cut && len - shown <= SHORT_END ? Math.min(shot.video.duration, len) : Math.min(shown, len);
    // In whole frames: the frames the clip has (a hair under a frame counts as the frame), never past its shot.
    const fps = fpsOf(config);
    if (!shot.cut) vd = Math.min(Math.round(len * fps), Math.floor(vd * fps + 0.05)) / fps;
    clips.push({ kind: "video", file: videoFile(shot, config), start: t, duration: vd, ...base });
    const hold = shot.image ? shot.image.file : shot.card?.file;
    if (pc.holdStill && len - vd > (shot.cut ? 0.05 : 0.5 / fps) && hold) clips.push({ kind: "still", file: hold, start: t + vd, duration: len - vd, ...base, hold: true });
  } else if (shot.image) {
    clips.push({ kind: "still", file: shot.image.file, start: t, duration: len, ...base });
  } else if (shot.card) {
    clips.push({ kind: "card", file: shot.card.file, start: t, duration: len, ...base });
  }
  return clips;
}

/**
 * Lay shots end to end for a new animatic sequence.
 * Returns { clips, markers, total } in seconds.
 */
function planTimeline(project, config) {
  const pc = config.premiere;
  const clips = [];
  const markers = [];
  const fps = fpsOf(config);
  let t = 0, at = 0; // seconds, and whole frames, from the start
  project.shots.forEach((shot, i) => {
    t = at / fps;
    // A shot a cut trims is laid out whole, from before its start, and then cut to what is kept.
    const trim = trimOf(shot, config);
    const whole = trim ? { ...shot, trim: null } : shot;
    const len = trim ? trim.len : timelineLength(shot, config);
    const t0 = trim ? t - trim.in : t;
    const own = [];
    for (const { line, offset, duration } of lineLayout(whole, config)) {
      if (line.audio) own.push({ kind: "audio", file: line.audio.file, start: trim ? t0 + offset : Math.max(0, t + offset), duration, track: pc.dialogueTrack, lineId: line.id });
    }
    own.push(...pictureClips(whole, t0, trim ? trim.full : len, config));
    clips.push(...(trim ? windowClips(own, t, t + len) : own));
    const who = shot.characters?.length ? shot.characters.join(", ") : "";
    markers.push({
      name: `${i + 1}. ${shot.title || "Shot"}`, start: t, duration: len,
      comment: [who && `WHO: ${who}`, shot.location && `WHERE: ${[shot.location, shot.time].filter(Boolean).join(" — ")}`, shot.description && `ACTION: ${shot.description}`].filter(Boolean).join("\n"),
    });
    at += Math.round(len * fps);
  });
  return { clips, markers, total: at / fps };
}

// A cut's own version of a shot is worked on in the film as that cut sees it (lib/alts.js).
const Alts = require("./alts.js");
const atHome = (fn) => (project, shot, ...rest) => fn(Alts.homeOf(project, shot), shot, ...rest);
const atHomeArgs = (fn) => (o, ...rest) => fn(o && o.shot ? { ...o, project: Alts.homeOf(o.project, o.shot) } : o, ...rest);

module.exports = {
  VOICE_DESIGN,
  NARRATOR, newProject, findCast, randomSeed, tag, shotNo, safeWrite,
  takesOf, nextVersion, addTake, selectTake, removeTake, takeModel, versionsOf, useVersion,
  videoLimits, estimateSpeech, lineDuration, activeLines, lineLayout, audioSpan, shotLength, timelineLength, targetDuration,
  resolveVoice, audioKey, lineStatus, generateLineAudio: atHomeArgs(generateLineAudio), addOwnLineAudio,
  imageKey: atHome(imageKey), imageStatus: atHome(imageStatus), generateShotImage: atHomeArgs(generateShotImage), pruneMissingMedia, addOwnImage: atHome(addOwnImage), imageRequest: atHome(imageRequest), readCustom,
  onScreenLines: atHome(onScreenLines), videoMode: atHome(videoMode), speechKey: atHome(speechKey), buildSpeechMix: atHomeArgs(buildSpeechMix), videoStatus: atHome(videoStatus), animateShot: atHomeArgs(animateShot), dropPending, planVideo: atHome(planVideo), videoRequest: atHome(videoRequest),
  cardSpec: atHome(cardSpec), cardKey: atHome(cardKey), ensureCards,
  shotIssues: atHome(shotIssues), configIssues, splitText, splitShot,
  scenesOf, pendingWork, pictureClips, planTimeline, trimOf, windowClips, fpsOf, onFrames, upscaleCfg, upOf, isUpscaled, videoFile, sequenceSize, videoSeconds, showsVideo, titleCardKey: atHome(titleCardKey),
};
