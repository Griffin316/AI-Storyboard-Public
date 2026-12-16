/* The Short: a vertical cut of the film's strongest half minute, for YouTube Shorts.
 *
 * The film's pictures are wide, and a Short is tall. Cropping a wide picture to a tall one throws
 * two thirds of it away, usually with a face in it, so the Short keeps the whole picture: it lies
 * across the middle of a 1080x1920 frame, with a caption in large letters above it and one line
 * under it that says where the whole film is. That is the form film clips usually take in Shorts.
 *
 * The Short is a sequence of its own in Premiere, built with the same means as the film's: the
 * shots chosen (their pictures, their voices, one piece of the film's music under them) are laid
 * out as a small story, on the second video track, over a background card on the first. It can be
 * changed there like any sequence before it is rendered.
 *
 * A film can have several Shorts (different moments of it). Kept with the story:
 *   project.publish.shorts = [{ id, n, shots: [shot ids], caption, title, notes, sequence, version,
 *                               render, renderTakes, previewed }]
 *   project.publish.shortSel = the index of the Short that is shown and worked on.
 * `notes` are the user's notes on the cut, which the text model works from when it revises it;
 * `previewed` is the file of the render the user has played (the upload asks when it is not the latest). */

const { getProvider } = require("./providers.js");
const { extractJson } = require("./breakdown.js");
const { renderShortBackground } = require("./card.js");
const { safeWrite } = require("./util.js");
const P = require("./pipeline.js");
const Score = require("./score.js");
const { ensurePublish, LIMITS } = require("./publish.js");

const SIZE = { width: 1080, height: 1920 };
const BEST = { min: 15, max: 45, most: 180 }; // seconds: what is asked for, and what YouTube still takes as a Short

const clean = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim();

let seq = 0;
const newId = () => `short_${Date.now().toString(36)}${(seq++).toString(36)}`;

function tidy(project, s) {
  if (!Array.isArray(s.shots)) s.shots = [];
  for (const k of ["caption", "title", "notes"]) if (typeof s[k] !== "string") s[k] = "";
  if (!s.id) s.id = newId();
  // Shots that were deleted since drop out of the choice.
  const ids = new Set((project.shots || []).map((x) => x.id));
  s.shots = s.shots.filter((id) => ids.has(id));
  return s;
}

/** Every Short of the film (there is always at least one), each in order. A story from before there could be several is moved over. */
function shortsOf(project) {
  const pub = ensurePublish(project);
  if (!Array.isArray(pub.shorts)) {
    const old = pub.short && typeof pub.short === "object" ? pub.short : {};
    const first = { ...old, n: 1 };
    // The render of the one Short there was belongs to it now, and so do its uploads.
    if (pub.shortRender) { first.render = pub.shortRender; first.renderTakes = pub.shortRenderTakes || [pub.shortRender]; }
    pub.shorts = [tidy(project, first)];
    for (const u of pub.uploads || []) if (u.kind === "short" && !u.shortId) u.shortId = first.id;
    delete pub.short; delete pub.shortRender; delete pub.shortRenderTakes;
  }
  if (!pub.shorts.length) pub.shorts.push(tidy(project, { n: 1 }));
  pub.shorts.forEach((s, i) => { tidy(project, s); if (!s.n) s.n = i + 1; });
  const i = Number(pub.shortSel);
  pub.shortSel = Number.isInteger(i) && i >= 0 && i < pub.shorts.length ? i : 0;
  return pub.shorts;
}

/** The Short that is shown and worked on. */
function ensureShort(project) {
  return shortsOf(project)[ensurePublish(project).shortSel];
}

/** A new, empty Short, which becomes the one shown. */
function addShort(project) {
  const list = shortsOf(project);
  const s = tidy(project, { n: Math.max(0, ...list.map((x) => Number(x.n) || 0)) + 1 });
  list.push(s);
  ensurePublish(project).shortSel = list.length - 1;
  return s;
}

/** Take a Short off the list (its files stay in the story folder). The film keeps at least one. */
function removeShort(project, index) {
  const list = shortsOf(project);
  if (index < 0 || index >= list.length) return null;
  const [gone] = list.splice(index, 1);
  const pub = ensurePublish(project);
  if (pub.shortSel >= list.length) pub.shortSel = Math.max(0, list.length - 1);
  shortsOf(project);
  return gone;
}

/** How a Short is named in files and sequences: "Short" for the first, "Short 2" for the next. */
const shortName = (s) => (Number(s && s.n) > 1 ? `Short ${s.n}` : "Short");

/** The shots of a Short (the one shown, when none is given), in the order chosen. */
const shotsOf = (project, s = ensureShort(project)) => s.shots.map((id) => project.shots.find((x) => x.id === id)).filter(Boolean);

/** How long the chosen shots run, in seconds. */
const lengthOf = (project, config, shots = shotsOf(project)) => shots.reduce((t, s) => t + P.timelineLength(s, config), 0);

/** Shot numbers as the user types them ("3, 4, 7-9") → shot ids, in that order, each once. */
function parseShots(project, text) {
  const out = [];
  for (const part of String(text || "").split(/[,;\s]+/).filter(Boolean)) {
    const m = /^(\d+)(?:\s*[-–]\s*(\d+))?$/.exec(part);
    if (!m) continue;
    const a = Number(m[1]), b = m[2] ? Number(m[2]) : a;
    for (let n = Math.min(a, b); n <= Math.max(a, b); n++) {
      const shot = project.shots[n - 1];
      if (shot && !out.includes(shot.id)) out.push(shot.id);
    }
  }
  return out;
}

/** The chosen shots as numbers, runs written as ranges: "3-5, 9". */
function shotsText(project, short) {
  const nums = shotsOf(project, short || ensureShort(project)).map((s) => project.shots.indexOf(s) + 1);
  const out = [];
  for (let i = 0; i < nums.length; i++) {
    let j = i;
    while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++;
    out.push(j > i ? `${nums[i]}-${nums[j]}` : String(nums[i]));
    i = j;
  }
  return out.join(", ");
}

/** Without a text model: the film's opening, up to the length a Short should have. */
function defaultPick(project, config) {
  const ids = [];
  let t = 0;
  for (const shot of project.shots || []) {
    const len = P.timelineLength(shot, config);
    if (ids.length && t + len > BEST.max) break;
    ids.push(shot.id);
    t += len;
  }
  return ids;
}

const SHORT_SYSTEM = `You cut a vertical YouTube Short out of a short film. A Short is watched by people who did not choose it: it has to hold them in its first two seconds, make sense without the rest of the film, and end on something that makes them want the whole film (or watch the Short again).

You are given the film shot by shot, with the length of each shot. Choose the shots of the Short.

Answer with JSON only:
{"shots":[3,4,5],"caption":"","title":""}

- "shots": the numbers of the shots, in the order they play. Together ${BEST.min} to ${BEST.max} seconds. Usually one run of consecutive shots (a scene plays best whole); leave shots out of the run only when it still makes sense without them. Start on the shot with the strongest first second: a line, a face, something wrong. Never start on a title card or an establishing view. End on a turn, a punchline or a question, not on the film's last explanation.
- "caption": the words that stand above the picture for the whole Short, at most eight words. They say what is at stake or ask the question the Short answers, and make sense to someone who has seen nothing else. Not the film's title.
- "title": the Short's title on YouTube, at most 60 characters, without hashtags.

When you are given the director's notes on the cut as it is now, change what they ask for and keep the rest. When you are told about other Shorts cut from this film, choose a different moment.`;

function buildShortPrompt(project, config, short) {
  const shots = project.shots || [];
  const s = short || ensureShort(project);
  const num = (id) => shots.findIndex((x) => x.id === id) + 1;
  const others = shortsOf(project).filter((o) => o !== s && o.shots.length);
  const notes = clean(s.notes);
  const rows = shots.map((s, i) => {
    const said = (s.lines || []).filter((l) => clean(l.text)).map((l) => `${l.speaker}: "${clean(l.text)}"`).join(" ");
    const what = s.video ? "" : s.image ? " (a still picture)" : " (no picture yet)";
    const head = clean(s.title), desc = clean(s.description);
    return `${i + 1}. [${P.timelineLength(s, config).toFixed(1)}s]${what} ${head}${desc && desc !== head ? `: ${desc}` : ""}${said ? ` ${said}` : ""}`;
  });
  return [
    `FILM: ${clean(project.title) || "Untitled"}, ${Math.round(lengthOf(project, config, shots))} seconds, ${shots.length} shots`,
    project.idea && clean(project.idea.short) ? `THE MOMENT THE FILM WAS WRITTEN AROUND FOR ITS SHORT: ${clean(project.idea.short)}` : "",
    `SHOTS:\n${rows.join("\n")}`,
    others.length ? `OTHER SHORTS ALREADY CUT FROM THIS FILM (choose a different moment):\n${others.map((o) => `- shots ${o.shots.map(num).join(", ")}${clean(o.caption) ? `: "${clean(o.caption)}"` : ""}`).join("\n")}` : "",
    notes && s.shots.length ? `THE CUT AS IT IS NOW: shots ${s.shots.map(num).join(", ")} (${Math.round(lengthOf(project, config, shotsOf(project, s)))} seconds); caption "${clean(s.caption)}"; title "${clean(s.title)}"` : "",
    notes ? `THE DIRECTOR'S NOTES${s.shots.length ? " ON IT" : ""}: ${notes}` : "",
  ].filter(Boolean).join("\n\n");
}

/** Write the model's choice into the story. Returns notes for the Log (what was left out or set right). */
function applyShortPick(project, config, json, short) {
  const s = short || ensureShort(project);
  const notes = [];
  const nums = Array.isArray(json && json.shots) ? json.shots.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= project.shots.length) : [];
  let ids = [...new Set(nums)].map((n) => project.shots[n - 1].id);
  if (!ids.length) { ids = defaultPick(project, config); notes.push("the text model named no shots, so the Short is the film's opening"); }
  // Longer than a Short may be: shots are taken off the end.
  let shots = ids.map((id) => project.shots.find((x) => x.id === id));
  while (shots.length > 1 && lengthOf(project, config, shots) > BEST.most) shots.pop();
  if (shots.length < ids.length) notes.push(`shots were taken off the end to stay under ${BEST.most} seconds`);
  s.shots = shots.map((x) => x.id);
  if (clean(json && json.caption)) s.caption = clean(json.caption).slice(0, 80);
  if (clean(json && json.title)) s.title = clean(json.title).replace(/#\w+/g, "").trim().slice(0, 90);
  return notes;
}

/** Have the text model choose the shots and write the caption. */
async function pickShort({ project, config, ctx, short }) {
  if (!(project.shots || []).length) throw new Error("There are no shots to choose from yet");
  const s = short || ensureShort(project);
  const llm = getProvider(config, "llm");
  const json = extractJson(await llm.run({ system: SHORT_SYSTEM, prompt: buildShortPrompt(project, config, s), json: true }, ctx));
  return applyShortPick(project, config, json && typeof json === "object" ? json : {}, s);
}

/**
 * The film's score for the Short: the one piece of music that plays under most of the chosen shots
 * in the film, laid under the whole Short from its beginning, and the effects of the chosen shots.
 * (The film's music follows the film's beats; cut up to follow a different order it would only stumble.)
 */
function shortCues(project, config, shots) {
  const all = Score.cuesOf(project);
  const ids = new Set(shots.map((s) => s.id));
  const out = all.filter((c) => c.kind === "sfx" && ids.has(c.shot) && c.audio && !c.muted && !c.cutMuted);
  const spans = Score.shotSpans(project, config, "new");
  let best = null, bestTime = 0;
  for (const it of Score.musicLayout(project, spans, (c) => !!c.audio)) {
    let t = 0;
    for (const s of shots) {
      const p = spans.get(s.id);
      if (p) t += Math.max(0, Math.min(it.end, p.start + p.len) - Math.max(it.start, p.start));
    }
    if (t > bestTime) { best = it.cue; bestTime = t; }
  }
  if (best && shots.length) out.push({ ...best, id: `${best.id}_short`, shot: shots[0].id, toShot: shots[shots.length - 1].id, at: 0, seconds: 0, hits: [], muted: false, cutMuted: false });
  return out;
}

/**
 * The Short as a story of its own, for the sequence builder: the chosen shots, the score that goes
 * with them, and settings that make the sequence tall and put the pictures on the second video track.
 */
function shortStory(project, config, short) {
  const shots = shotsOf(project, short || ensureShort(project));
  if (!shots.length) throw new Error("Choose the shots of the Short first");
  const story = { ...project, shots, cut: null, score: { cues: shortCues(project, config, shots) } };
  const cfg = {
    ...config,
    premiere: { ...config.premiere, videoTrack: 1, sequenceWidth: SIZE.width, sequenceHeight: SIZE.height, addMarkers: false },
  };
  return { story, config: cfg, total: lengthOf(project, config, shots) };
}

/** How high the film's picture is when it lies across the Short's frame. */
const pictureHeight = (config) => Math.round(SIZE.width * (Number(config.video.height) || 704) / (Number(config.video.width) || 1280));

/** Draw the background card of this version of the Short and return its clip for the first video track. */
async function writeBackground({ project, config, io, version, total, short }) {
  const s = short || ensureShort(project);
  const bytes = renderShortBackground({ caption: s.caption || project.title || "", footer: "Full film on the channel" }, { ...SIZE, pictureHeight: pictureHeight(config) });
  const file = await safeWrite(io, `publish/short${Number(s.n) > 1 ? s.n : ""}_background_v${version}.png`, bytes);
  return { kind: "still", file, start: 0, duration: total, track: 0 };
}

/** What YouTube is told about the Short: its own title, the caption and the way to the whole film. */
function shortResource(project, config, base, filmUrl = "", short) {
  const s = short || ensureShort(project);
  const pub = ensurePublish(project);
  const plain = (x) => String(x || "").replace(/[<>]/g, "");
  const name = plain(s.title || s.caption || pub.title || project.title || "Short").replace(/\s+/g, " ").trim();
  const title = /#shorts\b/i.test(name) ? name.slice(0, LIMITS.title) : `${name.slice(0, LIMITS.title - 8)} #Shorts`;
  const tags = [...new Set(["#Shorts", ...String(pub.hashtags || "").split(/\s+/).filter(Boolean)])].slice(0, 4).join(" ");
  const description = plain([s.caption, filmUrl ? `The whole film: ${filmUrl}` : (clean(pub.title) ? `From “${clean(pub.title)}”, on this channel.` : ""), tags].filter(Boolean).join("\n\n")).slice(0, LIMITS.description);
  return { snippet: { ...base.snippet, title, description }, status: { ...base.status } };
}

module.exports = {
  SIZE, BEST, SHORT_SYSTEM, ensureShort, shortsOf, addShort, removeShort, shortName, shotsOf, lengthOf, parseShots, shotsText, defaultPick, buildShortPrompt, applyShortPick, pickShort,
  shortCues, shortStory, pictureHeight, writeBackground, shortResource,
};
