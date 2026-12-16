/* Issues and the check after generation.
 *
 * The director logs what is wrong with a shot's picture ("Merlin's beard is brown", "the owl has two
 * heads", "there is text on the wall"), for that shot, for the whole film, or for every film. After a
 * picture is made, a model that can see is shown the picture and the issues that concern it, and says for
 * each one whether it is there. One that is gets corrected: the picture is drawn again with an edit
 * description of what to change (the picture itself goes with the request, to be kept except for that),
 * and checked again, up to `qa.maxFixes` times.
 *
 * Issues of the film are kept with the story (project.issues); issues for every film in the settings
 * (config.qa.always). An issue is closed when it no longer needs checking. */

const { extractJson } = require("./breakdown.js");
const { getProvider, extToMime } = require("./providers.js");
const D = require("./design.js");
const { uid, hash, extOf } = require("./util.js");

const clean = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim();
const SCOPES = { shot: "this shot", film: "the whole film", always: "every film" };

const QA_SYSTEM = `You check the pictures of a film made by AI, one picture at a time. You see the picture, what the shot should show, and a numbered list of problems the director has pointed out (in this shot or in other shots of the film). For each problem, look at the picture and say whether it is in it.

- "present": true only when you can see the problem in this picture; false when it is not there, or when the problem does not concern anything in this picture (another character, another place).
- "where": when present, where in the picture, in a few words.
- "fix": when present, an edit instruction for an image model, in one or two sentences: what to change and exactly how it should look instead, naming the character or object ("Make Merlin's beard long and pure white, reaching his chest"; "Remove the second head: the owl has one head, facing left"). Say only the change; everything else stays as it is.

Answer with JSON only, one entry for every problem, by its number:
{"checks":[{"n":1,"present":false,"where":"","fix":""}]}`;

function newIssue(text, scope = "shot", shot = "") {
  const s = SCOPES[scope] ? scope : "shot";
  return { id: uid(), text: clean(text).slice(0, 400), scope: s, ...(s === "shot" ? { shot: String(shot || "") } : {}), at: Date.now() };
}

/** Every issue of the story and of every film, open or closed. */
function allIssues(project, config) {
  const film = Array.isArray(project.issues) ? project.issues : [];
  const always = config && config.qa && Array.isArray(config.qa.always) ? config.qa.always.map((x) => ({ ...x, scope: "always" })) : [];
  return [...film, ...always];
}

/**
 * The open issues to check in a shot's picture: its own, and those of the film (and of every film) that
 * concern it. One that names a character or a place of the story concerns only the shots where it is.
 */
function issuesFor(project, config, shot) {
  const names = [...(project.cast || []), ...(project.locations || [])].map((e) => e.name).filter((n) => n && n.length > 1);
  const inShot = new Set([...D.shotCast(project, shot).map((c) => c.name.toLowerCase()), clean(shot.location).toLowerCase()]);
  return allIssues(project, config).filter((i) => {
    if (i.closed || !clean(i.text)) return false;
    if (i.scope === "shot") return i.shot === shot.id;
    const named = names.filter((n) => new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(i.text));
    return !named.length || named.some((n) => inShot.has(n.toLowerCase()));
  });
}

const issuesKey = (list) => hash(list.map((i) => `${i.id}:${i.text}`).join("|"));

/** Does the shot's picture need a check: it has one, there are issues for it, and it was not checked against those? */
function needsCheck(project, config, shot) {
  if (!shot.image || D.isTitleCard(project, shot)) return false;
  const list = issuesFor(project, config, shot);
  return list.length > 0 && !(shot.image.qa && shot.image.qa.for === issuesKey(list));
}

/** The model that checks: the qa settings' provider (blank = the text model's), with qa.model in place of its model. */
function checker(config) {
  const q = config.qa || {};
  const name = q.provider || config.llm.provider;
  const base = (config.llm.providers || {})[name] || {};
  const c = { ...config, llm: { ...config.llm, provider: name, providers: { ...config.llm.providers, [name]: q.model ? { ...base, model: q.model } : base } } };
  return getProvider(c, "llm");
}

function buildCheckPrompt(project, config, shot, issues) {
  const cast = D.shotCast(project, shot).map((c) => `- ${c.name}: ${clean(c.description) || "(no description)"}`);
  return [
    `THE SHOT: ${clean(shot.title)}`,
    `It should show: ${clean(D.currentStaging(shot) || shot.imagePrompt || shot.description || shot.title)}`,
    cast.length ? `People in it:\n${cast.join("\n")}` : "Nobody is in it.",
    shot.location ? `Place: ${clean(shot.location)}${shot.time ? `, ${clean(shot.time)}` : ""}` : "",
    `PROBLEMS TO LOOK FOR:\n${issues.map((i, n) => `${n + 1}. ${clean(i.text)}`).join("\n")}`,
  ].filter(Boolean).join("\n\n");
}

/**
 * Look at the shot's current picture for its issues. Returns { found: [{ issue, where, fix }], clear: [issue] }
 * and keeps the answer on the picture's take (take.qa), so it is not asked again until the issues change.
 */
async function inspect({ project, config, shot, io, ctx, issues = null }) {
  const take = shot.image;
  if (!take) throw new Error("The shot has no picture to check");
  const list = issues || issuesFor(project, config, shot);
  if (!list.length) return { found: [], clear: [] };
  const bytes = await io.readBytes(take.file);
  const reply = await checker(config).run({ system: QA_SYSTEM, prompt: buildCheckPrompt(project, config, shot, list), json: true, images: [{ bytes, mime: extToMime(extOf(take.file)) }] }, ctx);
  let json = null;
  try { json = extractJson(reply); } catch { json = null; }
  const checks = json && Array.isArray(json.checks) ? json.checks : [];
  if (!checks.length) throw new Error("The checking model gave no answer for the issues (it may not see pictures)");
  const found = [], clear = [];
  list.forEach((issue, n) => {
    const c = checks.find((x) => Number(x && x.n) === n + 1) || checks[n];
    const present = c && (c.present === true || /^(true|yes)$/i.test(String(c.present)));
    if (present) found.push({ issue, where: clean(c.where), fix: clean(c.fix) || `Correct this: ${clean(issue.text)}` });
    else clear.push(issue);
  });
  take.qa = { for: issuesKey(list), at: Date.now(), found: found.map((f) => ({ id: f.issue.id, where: f.where, fix: f.fix })), clear: clear.map((i) => i.id) };
  return { found, clear };
}

/** The edit description for a correction: every fix, one after the other. */
const fixText = (found) => found.map((f) => f.fix.replace(/\s*$/, "")).map((t) => (/[.!?]$/.test(t) ? t : `${t}.`)).join(" ");

/** "edit" (the picture goes with the request) when the image model takes reference pictures, else "redraw". */
function fixMode(config) {
  const m = (config.qa && config.qa.fixMode) || "auto";
  if (m === "edit" || m === "redraw") return m;
  return D.maxRefs(config) >= 2 ? "edit" : "redraw";
}

/** What an issue's last check of the shot's current picture says: "seen" | "clear" | "unchecked". */
function issueState(shot, issue) {
  const q = shot && shot.image && shot.image.qa;
  if (!q) return "unchecked";
  if ((q.found || []).some((f) => f.id === issue.id)) return "seen";
  if ((q.clear || []).includes(issue.id)) return "clear";
  return "unchecked";
}

module.exports = { QA_SYSTEM, SCOPES, newIssue, allIssues, issuesFor, issuesKey, needsCheck, checker, buildCheckPrompt, inspect, fixText, fixMode, issueState };
