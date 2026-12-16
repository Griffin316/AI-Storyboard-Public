/* But / therefore: the story as a chain of beats, each linked to the one before.
 *
 * A story holds together when every beat happens BECAUSE of the one before it (therefore) or goes
 * AGAINST it (but / however: a reversal, an obstacle, a complication). Beats that only follow one
 * another ("and then… and then…") make a list of events, not a story. This is the rule Trey Parker and
 * Matt Stone describe for writing their scripts.
 *
 * The text model reads the script and lists its beats with the honest link between each pair. It can then
 * rewrite the script so that every "and" becomes a "but", a "however" or a "therefore", changing only what
 * that needs and keeping the script's own format, people, places and length. */

const { extractJson } = require("./breakdown.js");
const { getProvider } = require("./providers.js");
const { hash } = require("./util.js");

const clean = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim();

const BEATS_SYSTEM = `You are a story editor who checks a script with the "but / therefore" rule. A story is a chain of beats. Each beat is linked to the one before it by:
- "therefore": it happens because of the beat before (a consequence, a decision forced by it);
- "but" or "however": it goes against the beat before (a reversal, an obstacle, a complication, a surprise);
- "and": it only comes next. Nothing makes it happen and nothing pushes against it. This is the link to find.

Read the script and list its story beats in order: what happens, one short sentence each, in the present tense (not the dialogue itself). A beat is a turn in the story, usually one to three shots; a whole short film has about 5 to 15. For every beat after the first, give the honest link from the beat before and a few words saying why. Do not flatter the script: when a beat merely follows, the link is "and".

Answer with JSON only:
{"beats":[{"beat":"","link":""},{"beat":"","link":"therefore","why":""}]}`;

const REWRITE_SYSTEM = `You are a script doctor who applies the "but / therefore" rule. You are given a script and its chain of beats, with the links that are only "and" (one beat merely follows another). Rewrite the script so that every beat is linked to the one before by "but", "however" (it goes against it) or "therefore" (it happens because of it), never by "and then".

How:
- For each "and" link: give the beat a cause in the beat before (therefore), or make something go wrong, push back or surprise (but / however). Plant what is needed earlier. Cut a beat that leads nowhere; move one that belongs elsewhere.
- Change only what the links need. Keep the characters, their names, the places, the tone, the ending's idea and the length (within about 15 percent). Keep the lines that already work word for word.
- Keep the script's format exactly as it is written: the same scene headings, SHOT: lines, NAME: dialogue lines, narration lines, [labels]; or the same JSON fields, if it is JSON.

Answer with the whole rewritten script only: no title, no notes, no explanation, no Markdown fence.`;

/** "But", "so", "and then"… → "but" | "however" | "therefore" | "and" ("" for the first beat). */
function normLink(v) {
  const s = clean(v).toLowerCase();
  if (!s) return "";
  if (/^(however|nevertheless|yet)/.test(s)) return "however";
  if (/^(but|except|until|only)/.test(s)) return "but";
  if (/^(therefore|so|because|which means|as a result|thus|hence)/.test(s)) return "therefore";
  return "and";
}

const scriptKey = (script) => hash(String(script || "").trim());

/** The beats from the model's answer: [{ text, link, why }], the first with no link. */
function normalizeBeats(json) {
  const list = json && Array.isArray(json.beats) ? json.beats : Array.isArray(json) ? json : [];
  const out = [];
  for (const b of list) {
    const text = clean(typeof b === "string" ? b : b && (b.beat || b.text));
    if (!text) continue;
    out.push({ text, link: out.length ? normLink(b.link) || "and" : "", why: clean(b && b.why) });
  }
  return out;
}

/** How many links are only "and". */
const andCount = (beats) => (beats || []).filter((b) => b.link === "and").length;

/** Read the script's beats. Returns { for, at, beats }: `for` says which script they are of. */
async function checkBeats({ script, config, ctx }) {
  if (!clean(script)) throw new Error("There is no script to check");
  const llm = getProvider(config, "llm");
  const beats = normalizeBeats(extractJson(await llm.run({ system: BEATS_SYSTEM, prompt: `SCRIPT:\n${String(script).trim()}`, json: true }, ctx)));
  if (beats.length < 2) throw new Error("The text model did not list the story's beats. Try again.");
  return { for: scriptKey(script), at: Date.now(), beats };
}

/** The chain as text: "1. … 2. BUT … 3. AND THEN …", for the rewrite and for copying. */
function beatsText(beats) {
  return beats.map((b, i) => `${i + 1}. ${b.link ? `${b.link === "and" ? "AND THEN" : b.link.toUpperCase()} ` : ""}${b.text}${b.why ? ` (${b.why})` : ""}`).join("\n");
}

/** Rewrite the script so that every "and" link is a "but", a "however" or a "therefore". Returns the new script text. */
async function rewriteAnds({ script, beats, config, ctx }) {
  if (!clean(script)) throw new Error("There is no script to rewrite");
  const llm = getProvider(config, "llm");
  const ands = (beats || []).map((b, i) => (b.link === "and" ? `- beat ${i} → beat ${i + 1}: "${beats[i - 1].text}" AND THEN "${b.text}"` : "")).filter(Boolean);
  const prompt = [
    beats && beats.length ? `THE BEATS NOW:\n${beatsText(beats)}` : "",
    ands.length ? `THE LINKS TO FIX (only "and"):\n${ands.join("\n")}` : "Find the links that are only \"and\" and fix them.",
    `THE SCRIPT:\n${String(script).trim()}`,
  ].filter(Boolean).join("\n\n");
  const text = String(await llm.run({ system: REWRITE_SYSTEM, prompt }, ctx) || "");
  const out = text.replace(/<think>[^]*?<\/think>/gi, "").replace(/^\s*```[a-z]*\s*\n/i, "").replace(/\n```\s*$/i, "").trim();
  const words = (s) => clean(s).split(" ").length;
  if (!out || words(out) < words(script) * 0.4) throw new Error("The text model did not give back the whole script. Nothing was changed; try again.");
  return out;
}

module.exports = { BEATS_SYSTEM, REWRITE_SYSTEM, normLink, normalizeBeats, andCount, scriptKey, checkBeats, beatsText, rewriteAnds };
