/* Publishing: what a video needs on YouTube besides the video. The text model writes the title, the
 * description, the tags and the hashtags from the story; the image model draws the thumbnail with the
 * film's own characters (their reference pictures) in the film's look. Everything is kept with the
 * story under project.publish, can be edited by hand, and is written out as publish/youtube.txt. */

const { getProvider, extToMime, releaseLocalLlm, releaseLocalTts } = require("./providers.js");
const { extOf, safeWrite } = require("./util.js");
const { extractJson } = require("./breakdown.js");
const D = require("./design.js");
const P = require("./pipeline.js");

/* YouTube's own limits. */
const LIMITS = { title: 100, description: 5000, tags: 500, hashtags: 5, thumbWidth: 1280, thumbHeight: 720, thumbBytes: 2 * 1024 * 1024 };

const clean = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim();

function ensurePublish(project) {
  if (!project.publish || typeof project.publish !== "object") project.publish = {};
  const p = project.publish;
  for (const k of ["title", "description", "tags", "hashtags", "thumbText", "thumbConcept"]) if (typeof p[k] !== "string") p[k] = "";
  if (!Array.isArray(p.titles)) p.titles = [];
  if (!Array.isArray(p.thumbWho)) p.thumbWho = [];
  return p;
}

const PUBLISH_SYSTEM = `You prepare a short film or trailer for YouTube. From the story you are given, write what the upload page needs, so that the right viewers find the video and click it. Write for people first: plain, specific, honest about what the video is.

Answer with JSON only:
{"titles":["","","","",""],"description":"","tags":[""],"hashtags":[""],"thumbnail":{"text":"","concept":"","who":[""]}}

- titles: five different titles, best first. At most 70 characters each, so nothing is cut off in search. Put the hook or the main keyword first. Say what the video is (trailer, short film, comedy sketch...). No clickbait that the video does not pay off, no ALL CAPS titles, at most one emoji and usually none.
- description: 600 to 1500 characters. The first two sentences are what shows under the video and in search: they carry the premise and the main keywords and must make sense alone. Then a short paragraph on the story without spoiling the ending, then one line saying how it was made if the story material says so. Plain text with line breaks; no hashtags inside it, no links, no invented credits, names or dates.
- tags: 12 to 20 tags, most specific first: the title, the genre and format, the premise in the words people would type, the main themes. Lower case, no "#", each a word or a short phrase, no repeats, no names of real people or brands that are not in the story. Together at most 450 characters.
- hashtags: three to five, each one word starting with "#", no spaces. The first three show above the title, so put the most telling ones first.
- thumbnail.text: two to four words in capitals that make someone curious. Not the full title. Readable at the size of a postage stamp.
- thumbnail.concept: one still picture, described in two or three sentences as a caption of the finished image: who is in it (by the names you were given) with which expression and gesture, close enough that a face fills a third of the frame, what is behind them, and where the empty space for the words is. One clear idea, strong contrast, nothing small.
- thumbnail.who: the one or two characters in it, by the exact names you were given.`;

/** What the text model is given: the story, its people, its shots. */
function buildPublishPrompt(project, config) {
  const shots = project.shots || [];
  const total = shots.reduce((t, s) => t + P.shotLength(s, config), 0);
  const cast = (project.cast || []).filter((e) => e.name !== P.NARRATOR).map((e) => `- ${e.name}${clean(e.description) ? `: ${clean(e.description)}` : ""}`);
  const lines = shots.slice(0, 80).map((s, i) => {
    const said = (s.lines || []).filter((l) => clean(l.text)).map((l) => `${l.speaker}: "${clean(l.text)}"`).join(" ");
    return `${i + 1}. ${clean(s.title)}${clean(s.description) ? `: ${clean(s.description)}` : ""}${said ? ` ${said}` : ""}`;
  });
  return [
    `TITLE OF THE FILM: ${clean(project.title) || "(none yet)"}`,
    `LENGTH: ${Math.round(total)} seconds, ${shots.length} shots`,
    `LOOK: ${D.lookOf(project, config) || "(not given)"}`,
    cast.length ? `CHARACTERS:\n${cast.join("\n")}` : "",
    // A film that began as an idea (Script tab) was chosen for what people search for: the text is written towards it.
    project.idea && (project.idea.keywords || []).length ? `PHRASES PEOPLE SEARCH FOR THAT THIS FILM ANSWERS (work the fitting ones into the title, the first two sentences and the tags):\n${project.idea.keywords.map((k) => `- ${clean(k)}`).join("\n")}` : "",
    lines.length ? `THE FILM, SHOT BY SHOT:\n${lines.join("\n")}` : `SCRIPT:\n${String(project.script || "").slice(0, 8000)}`,
  ].filter(Boolean).join("\n\n");
}

/** Tags as YouTube counts them: joined by commas, and a tag of several words gets quotation marks. */
const tagsLength = (tags) => tags.reduce((n, t, i) => n + t.length + (/\s/.test(t) ? 2 : 0) + (i ? 1 : 0), 0);
const splitTags = (text) => String(text || "").split(/[,\n]/).map((t) => clean(t).replace(/^#+/, "")).filter(Boolean);

/**
 * Put the model's answer into the story, within YouTube's limits. Returns what was dropped or cut,
 * for the Log. The thumbnail's picture takes are left alone.
 */
function applyPublish(project, json) {
  const p = ensurePublish(project);
  const notes = [];
  const seen = new Set();
  p.titles = (Array.isArray(json.titles) ? json.titles : [json.title]).map(clean).filter((t) => t && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase())).map((t) => (t.length > LIMITS.title ? `${t.slice(0, LIMITS.title - 1).trim()}…` : t)).slice(0, 5);
  p.title = p.titles[0] || "";
  p.description = String(json.description || "").replace(/\r/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, LIMITS.description);

  const tags = [];
  const had = new Set();
  for (const t of (Array.isArray(json.tags) ? json.tags : splitTags(json.tags)).map((x) => clean(x).replace(/^#+/, "").replace(/[<>"]/g, ""))) {
    if (!t || had.has(t.toLowerCase())) continue;
    if (tagsLength([...tags, t]) > LIMITS.tags) { notes.push(`tags after “${tags[tags.length - 1] || ""}” were left out: YouTube takes ${LIMITS.tags} characters of tags`); break; }
    had.add(t.toLowerCase());
    tags.push(t);
  }
  p.tags = tags.join(", ");

  const hashes = [];
  for (const h of (Array.isArray(json.hashtags) ? json.hashtags : String(json.hashtags || "").split(/[\s,]+/))) {
    const word = clean(h).replace(/^#+/, "").replace(/[^\p{L}\p{N}_]/gu, "");
    if (word && !hashes.some((x) => x.toLowerCase() === `#${word}`.toLowerCase())) hashes.push(`#${word}`);
  }
  if (hashes.length > LIMITS.hashtags) notes.push(`${hashes.length - LIMITS.hashtags} hashtag(s) were left out: only the first three show above the title`);
  p.hashtags = hashes.slice(0, LIMITS.hashtags).join(" ");

  const th = json.thumbnail && typeof json.thumbnail === "object" ? json.thumbnail : {};
  p.thumbText = clean(th.text).toUpperCase().split(" ").slice(0, 5).join(" ");
  p.thumbConcept = clean(th.concept);
  const names = (Array.isArray(th.who) ? th.who : String(th.who || "").split(",")).map(clean).filter(Boolean);
  p.thumbWho = names.map((n) => D.findEntity(project.cast || [], n)).filter((e) => e && e.name !== P.NARRATOR).map((e) => e.name).filter((n, i, all) => all.indexOf(n) === i).slice(0, 3);
  p.at = Date.now();
  return notes;
}

/** Have the text model write the title, description, tags, hashtags and the idea for the thumbnail. */
async function writePublish({ project, config, ctx }) {
  if (!(project.shots || []).length && !clean(project.script)) throw new Error("There is no story yet to write about");
  const llm = getProvider(config, "llm");
  const text = await llm.run({ system: PUBLISH_SYSTEM, prompt: buildPublishPrompt(project, config), json: true }, ctx);
  const json = extractJson(text);
  if (!json || typeof json !== "object") throw new Error("The text model's answer could not be read");
  return applyPublish(project, json);
}

/** The thumbnail as the image pipeline sees it: a picture with these characters, described by the concept and its words. */
function thumbnailShot(project) {
  const p = ensurePublish(project);
  const words = clean(p.thumbText);
  const concept = clean(p.thumbConcept) || `A striking moment from “${clean(project.title) || "the film"}”.`;
  const lettering = words
    ? ` Large lettering reads "${words}" in very thick bold capitals with a dark outline, in a bright colour that stands out from the background, spelled exactly as quoted, set in the empty part of the frame beside the faces.`
    : "";
  return {
    id: "thumbnail", title: "YouTube thumbnail", characters: p.thumbWho.slice(), location: "", time: "", framing: "", description: "",
    imagePrompt: `A YouTube thumbnail in 16:9. ${concept}${lettering} Strong contrast, saturated colours, one clear focal point, readable when shown very small.`,
    lines: [], refs: [],
  };
}

/**
 * Draw a thumbnail take: 1280x720, the characters from their reference pictures, in the film's look.
 * The take is added to project.publish.thumbnailTakes and becomes the thumbnail.
 */
async function generateThumbnail({ project, config, io, ctx }) {
  const p = ensurePublish(project);
  if (!clean(p.thumbConcept) && !clean(p.thumbText)) throw new Error("Say what the thumbnail shows first (or press “Write with AI”, which suggests it)");
  const image = getProvider(config, "image");
  const shot = thumbnailShot(project);
  const refs = [];
  for (const r of D.planRefs(project, shot, config).refs) {
    try { refs.push({ ...r, bytes: await io.readBytes(r.file), mime: extToMime(extOf(r.file)) }); } catch { ctx.log?.(`⚠ The reference picture of ${r.name} is not in the story folder (${r.file}); the thumbnail is drawn without it.`); }
  }
  const sent = D.orderRefs(config, refs);
  const version = P.nextVersion(p, "thumbnail");
  const seed = P.randomSeed();
  if (config.image.provider === "comfyui" && ctx.fetch) { await releaseLocalLlm(config, ctx); if (config.gpus && config.gpus.main) await releaseLocalTts(config, ctx); }
  const out = await image.run({
    prompt: D.buildShotPrompt(project, shot, config, sent), negative: D.imageNegative(config, refs.length),
    refs: sent, aspectRatio: "16:9", width: LIMITS.thumbWidth, height: LIMITS.thumbHeight, seed,
    filenamePrefix: `aistoryboard/thumbnail_v${version}`,
  }, ctx);
  const file = await safeWrite(io, `publish/thumbnail_v${version}.${out.ext}`, out.bytes);
  return P.addTake(p, "thumbnail", { file, version, seed, provider: image.name, ...(out.model ? { model: out.model } : {}), text: clean(p.thumbText), bytes: out.bytes.length, at: Date.now() });
}

/** Everything for the upload page as one text, in the order the page asks for it. */
function youtubeText(project) {
  const p = ensurePublish(project);
  const thumb = p.thumbnail ? p.thumbnail.jpg || p.thumbnail.file : "";
  return [
    "TITLE", p.title, "",
    ...(p.titles.length > 1 ? ["OTHER TITLES", ...p.titles.filter((t) => t !== p.title), ""] : []),
    "DESCRIPTION", [p.description, p.hashtags].filter(Boolean).join("\n\n"), "",
    "TAGS (paste into the Tags field)", p.tags, "",
    ...(thumb ? ["THUMBNAIL", thumb, ""] : []),
  ].join("\n");
}

/** What still stands between the story and the upload page: [{ level: "warn" | "info", msg }]. */
function publishIssues(project) {
  const p = ensurePublish(project);
  const out = [];
  if (p.title.length > LIMITS.title) out.push({ level: "warn", msg: `The title is ${p.title.length} characters; YouTube takes ${LIMITS.title}.` });
  else if (p.title.length > 70) out.push({ level: "info", msg: `The title is ${p.title.length} characters: past about 70 its end is cut off in search results.` });
  if (p.description.length > LIMITS.description) out.push({ level: "warn", msg: `The description is ${p.description.length} characters; YouTube takes ${LIMITS.description}.` });
  const tags = splitTags(p.tags);
  if (tagsLength(tags) > LIMITS.tags) out.push({ level: "warn", msg: `The tags come to ${tagsLength(tags)} characters; YouTube takes ${LIMITS.tags}.` });
  const hashes = p.hashtags.split(/\s+/).filter(Boolean);
  if (hashes.length > 60) out.push({ level: "warn", msg: "With more than 60 hashtags YouTube ignores all of them." });
  const t = p.thumbnail;
  if (t && !t.jpg && t.bytes > LIMITS.thumbBytes) out.push({ level: "warn", msg: `The thumbnail file is ${(t.bytes / 1048576).toFixed(1)} MB; YouTube takes 2 MB. Save it as JPG before uploading.` });
  return out;
}

module.exports = {
  LIMITS, PUBLISH_SYSTEM, ensurePublish, buildPublishPrompt, applyPublish, writePublish, thumbnailShot, generateThumbnail,
  youtubeText, publishIssues, tagsLength, splitTags,
};
