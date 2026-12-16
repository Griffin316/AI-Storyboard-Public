/* Ideas: what to make next, before there is a script.
 *
 * Two things are looked up, both from YouTube itself and both optional:
 *   - what is most popular there right now in the channel's category and country (YouTube Data API,
 *     through the channel connection of the Publish tab);
 *   - what people type into YouTube's search box about the user's topic (its search suggestions).
 * The text model reads them with the user's brief and proposes five premises that this plugin can
 * actually make (few characters, few places, a length in seconds), each with its hook, the title and
 * thumbnail it would have, and the 30 seconds of it that would work as a Short. The one the user picks
 * is written out as a script in the plugin's own format.
 *
 * What is popular shows which formats and themes people are watching; it is never copied. The
 * instructions say so, and ideas that lean on a real person, a brand or somebody else's video are
 * not asked for.
 *
 * Kept with the story: project.ideas = { brief, at, popular: [...], searches: [...], list: [idea] },
 * and project.idea = the idea the script was written from (the Publish tab and the Short use it). */

const { getProvider } = require("./providers.js");
const { extractJson } = require("./breakdown.js");

const clean = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim();

/** The most popular videos on YouTube now, for a country and category: [{ title, channel, views, tags }]. */
async function fetchPopular({ fetch, token, region = "US", categoryId = "", max = 25 }) {
  const q = `part=snippet,statistics&chart=mostPopular&maxResults=${Math.max(1, Math.min(50, max))}&regionCode=${encodeURIComponent(String(region || "US").toUpperCase())}${categoryId ? `&videoCategoryId=${encodeURIComponent(categoryId)}` : ""}`;
  const res = await fetch(`https://www.googleapis.com/youtube/v3/videos?${q}`, { headers: { Authorization: `Bearer ${await token()}` } });
  if (!res.ok) {
    // A category without a chart of its own is answered with an error: the caller then reads the chart of everything.
    if (categoryId && (res.status === 400 || res.status === 404)) return [];
    throw new Error(`YouTube did not give its chart (HTTP ${res.status})`);
  }
  const j = await res.json();
  return (j.items || []).map((v) => ({
    id: String(v.id || ""), title: clean(v.snippet && v.snippet.title), channel: clean(v.snippet && v.snippet.channelTitle),
    views: Number(v.statistics && v.statistics.viewCount) || 0, likes: Number(v.statistics && v.statistics.likeCount) || 0,
    comments: Number(v.statistics && v.statistics.commentCount) || 0, published: String((v.snippet && v.snippet.publishedAt) || ""),
    tags: ((v.snippet && v.snippet.tags) || []).map(clean).filter((t, i, all) => t && all.findIndex((x) => x.toLowerCase() === t.toLowerCase()) === i).slice(0, 40),
  })).filter((v) => v.title);
}

/**
 * More of what people type: the suggestions for the topic itself, and for the topic followed by each
 * letter ("wizard comedy a", "… b"), which is how the search box shows its longer phrases. Each phrase
 * once, in the order YouTube gave them. `deep`: false asks for the topic alone.
 */
async function expandSuggestions({ fetch, query, deep = true, cancel, parallel = 4 }) {
  const q = clean(query);
  if (!q) return [];
  const asks = [q, ...(deep ? "abcdefghijklmnopqrstuvwxyz".split("").map((c) => `${q} ${c}`) : [])];
  const got = new Array(asks.length);
  let next = 0;
  const worker = async () => {
    while (next < asks.length) {
      const i = next++;
      if (cancel) cancel.check();
      got[i] = await fetchSuggestions({ fetch, query: asks[i] });
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, asks.length) }, worker));
  const seen = new Set([q.toLowerCase()]);
  const out = [];
  for (const list of got) for (const s of list || []) { const k = s.toLowerCase(); if (!seen.has(k)) { seen.add(k); out.push(s); } }
  return out;
}

/** The tags of the popular videos, most used first: [{ tag, videos (how many use it), views (theirs together) }]. */
function rankTags(popular, max = 40) {
  const m = new Map();
  for (const v of popular || []) {
    for (const t of new Set((v.tags || []).map((x) => clean(x).toLowerCase()).filter(Boolean))) {
      const e = m.get(t) || { tag: t, videos: 0, views: 0 };
      e.videos++; e.views += v.views || 0;
      m.set(t, e);
    }
  }
  return [...m.values()].sort((a, b) => b.videos - a.videos || b.views - a.views).slice(0, max);
}

const STOP = new Set("the a an and or of to in on at for with from by is are was be it this that my your our his her their its you i we they me us them new vs how what why who when where all not no just one two can will do does get got out up off over into than then so if as about more most very official video full episode part trailer".split(" "));

/** The words in the popular videos' titles, most used first: [{ word, videos, views }]. Small words are left out. */
function rankWords(popular, max = 40) {
  const m = new Map();
  for (const v of popular || []) {
    const words = new Set(String(v.title || "").toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, " ").split(/\s+/).map((w) => w.replace(/^'+|'+$/g, "")).filter((w) => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w)));
    for (const w of words) {
      const e = m.get(w) || { word: w, videos: 0, views: 0 };
      e.videos++; e.views += v.views || 0;
      m.set(w, e);
    }
  }
  return [...m.values()].filter((e) => e.videos > 1).sort((a, b) => b.videos - a.videos || b.views - a.views).slice(0, max);
}

/**
 * What is trending, for the Ideas card and for the ideas themselves: the chart (with a connected
 * channel; `token` null without one), what people search for about `query`, and the tags and title
 * words of the chart ranked. Returns { at, region, categoryId, query, popular, searches, tags, words, notes }.
 */
async function gatherTrends({ fetch, token, region = "US", categoryId = "", query = "", deep = true, cancel, log = () => {} }) {
  const out = { at: Date.now(), region: String(region || "US").toUpperCase(), categoryId: String(categoryId || ""), query: clean(query), popular: [], searches: [], tags: [], words: [], notes: [] };
  if (token) {
    try {
      out.popular = await fetchPopular({ fetch, token, region: out.region, categoryId: out.categoryId, max: 50 });
      // Not every category has a chart of its own: then the chart of everything is read.
      if (!out.popular.length && out.categoryId) { out.popular = await fetchPopular({ fetch, token, region: out.region, max: 50 }); out.notes.push("this category has no chart of its own in this country, so the chart of all categories is shown"); }
    } catch (e) {
      if (e && (e.cancelled || e.name === "AbortError")) throw e;
      out.notes.push(`what is popular on YouTube could not be read (${e.message})`);
      log(`What is popular on YouTube could not be read (${e.message}).`);
    }
  } else out.notes.push("connect a YouTube channel on the Publish tab to see what is popular there");
  if (out.query) out.searches = await expandSuggestions({ fetch, query: out.query, deep, cancel });
  out.tags = rankTags(out.popular);
  out.words = rankWords(out.popular);
  return out;
}

/** Everything gathered, as plain text (to copy). */
function trendsText(t) {
  if (!t) return "";
  const n = (x) => (x >= 1e6 ? `${(x / 1e6).toFixed(1)}M` : x >= 1e3 ? `${Math.round(x / 1e3)}K` : String(x));
  return [
    `YouTube trends, ${new Date(t.at).toISOString().slice(0, 16).replace("T", " ")}, ${t.region}`,
    t.searches.length ? `\nSEARCHED FOR “${t.query}” (${t.searches.length})\n${t.searches.join("\n")}` : "",
    t.tags.length ? `\nTAGS ON THE POPULAR VIDEOS\n${t.tags.map((x) => `${x.tag}\t${x.videos} videos\t${n(x.views)} views`).join("\n")}` : "",
    t.words.length ? `\nWORDS IN THEIR TITLES\n${t.words.map((x) => `${x.word}\t${x.videos} videos`).join("\n")}` : "",
    t.popular.length ? `\nMOST POPULAR NOW\n${t.popular.map((v, i) => `${i + 1}. ${v.title} | ${v.channel} | ${n(v.views)} views${v.tags.length ? ` | tags: ${v.tags.join(", ")}` : ""}`).join("\n")}` : "",
  ].filter(Boolean).join("\n");
}

/** What YouTube's search box suggests for a topic: the phrases people type. [] when it cannot be asked. */
async function fetchSuggestions({ fetch, query }) {
  const q = clean(query);
  if (!q) return [];
  try {
    const res = await fetch(`https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&q=${encodeURIComponent(q)}`, { retry: false });
    if (!res.ok) return [];
    const j = JSON.parse(await res.text());
    return (Array.isArray(j) && Array.isArray(j[1]) ? j[1] : []).map(clean).filter((s) => s && s.toLowerCase() !== q.toLowerCase()).slice(0, 10);
  } catch (e) {
    if (e && (e.cancelled || e.name === "AbortError")) throw e;
    return [];
  }
}

const views = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n));

const IDEAS_SYSTEM = `You develop ideas for a YouTube channel that makes short films entirely with AI: the pictures, the voices and the music are generated. You propose what to make next, so that people find it, click it and watch it to the end.

You may be given what is most popular on YouTube right now and what people type into its search box. Read them for what people want at the moment: the formats, the themes, the feelings, the words they use. Then propose films of the channel's own. Never copy a video, never use a real person, a real brand, a named franchise or somebody else's character, and never promise in a title what the film does not deliver.

What this channel can make well: a story told in a handful of shots of 4 to 10 seconds each, with at most four characters and at most three places, carried by spoken lines and one clear visual idea. What it cannot make well: crowds, fast action, long takes, text that has to be read in the picture, anything that depends on a known face.

Answer with JSON only:
{"ideas":[{"title":"","logline":"","hook":"","why":"","keywords":[""],"thumbnail":"","short":""}]}

Exactly five ideas, each a different kind of film (do not give five versions of one premise).
- "title": the title the video would have on YouTube, at most 60 characters, the hook or the main search phrase first.
- "logline": the film in two sentences: who wants what, what stands in the way, and how it turns. The ending is part of it.
- "hook": what the viewer sees and hears in the first eight seconds, so that they stay. A question, a wrong thing, a promise; never an introduction.
- "why": one sentence on what it answers to in what you were given (a format that is being watched, a phrase people search for), or, when you were given nothing, why people would click it.
- "keywords": five to eight phrases people would type to find it, lower case, most specific first.
- "thumbnail": one still picture that makes someone curious, in one sentence: a face with a strong expression and one odd thing.
- "short": the 20 to 40 seconds of the film that work on their own as a vertical Short: which moment, and why someone would watch it twice.`;

/** What the text model is given: the brief, the length, and what YouTube shows. */
function buildIdeasPrompt({ brief = "", seconds = 60, look = "", popular = [], searches = [], channel = "", earlier = [] } = {}) {
  return [
    `WHAT THE CHANNEL OWNER ASKS FOR: ${clean(brief) || "(nothing in particular: propose what suits the channel)"}`,
    `LENGTH OF THE FILM: about ${Math.round(seconds)} seconds`,
    clean(look) ? `LOOK OF THE CHANNEL'S FILMS: ${clean(look)}` : "",
    clean(channel) ? `CHANNEL: ${clean(channel)}` : "",
    earlier.length ? `FILMS THE CHANNEL HAS MADE OR CONSIDERED (propose something else):\n${earlier.map((t) => `- ${t}`).join("\n")}` : "",
    popular.length ? `MOST POPULAR ON YOUTUBE RIGHT NOW (title, channel, views):\n${popular.slice(0, 25).map((v) => `- ${v.title} | ${v.channel} | ${views(v.views)}`).join("\n")}` : "",
    searches.length ? `WHAT PEOPLE TYPE INTO YOUTUBE'S SEARCH ABOUT THE TOPIC:\n${searches.map((s) => `- ${s}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}

/** The model's answer as a list of ideas, each complete enough to show and to write from. */
function normalizeIdeas(json) {
  const list = json && Array.isArray(json.ideas) ? json.ideas : Array.isArray(json) ? json : [];
  const seen = new Set();
  const out = [];
  for (const it of list) {
    if (!it || typeof it !== "object") continue;
    const title = clean(it.title).slice(0, 100);
    const logline = clean(it.logline);
    if (!title || !logline || seen.has(title.toLowerCase())) continue;
    seen.add(title.toLowerCase());
    const keywords = (Array.isArray(it.keywords) ? it.keywords : String(it.keywords || "").split(",")).map((k) => clean(k).replace(/^#+/, "").toLowerCase()).filter(Boolean);
    out.push({ title, logline, hook: clean(it.hook), why: clean(it.why), keywords: [...new Set(keywords)].slice(0, 8), thumbnail: clean(it.thumbnail), short: clean(it.short) });
    if (out.length >= 5) break;
  }
  return out;
}

/**
 * Propose ideas. `sources` = { popular, searches } as looked up by the caller (either may be empty).
 * Stores them in project.ideas and returns the list.
 */
async function findIdeas({ project, config, ctx, brief = "", seconds = 60, look = "", channel = "", sources = {} }) {
  const llm = getProvider(config, "llm");
  const earlier = [clean(project.title), ...((project.ideas && project.ideas.list) || []).map((i) => i.title)].filter(Boolean).slice(0, 12);
  const prompt = buildIdeasPrompt({ brief, seconds, look, channel, popular: sources.popular || [], searches: sources.searches || [], earlier });
  const json = extractJson(await llm.run({ system: IDEAS_SYSTEM, prompt, json: true }, ctx));
  const list = normalizeIdeas(json);
  if (!list.length) throw new Error("The text model's answer held no usable idea. Try again, or say more about what you want.");
  project.ideas = {
    brief: clean(brief), seconds: Math.round(seconds), at: Date.now(), list,
    popular: (sources.popular || []).slice(0, 10).map((v) => v.title), searches: (sources.searches || []).slice(0, 10),
  };
  return list;
}

const SCRIPT_SYSTEM = `You write the shooting script of a short film that is made entirely with AI: every shot becomes one generated picture that is then animated for 4 to 10 seconds, and every spoken line is read by a generated voice. Write the script in exactly this format, and nothing else (no title line, no notes, no markdown):

INT. PLACE - TIME            (a scene heading starts a new shot and says where and when; EXT. for outdoors)
One or two sentences of what the picture shows. Names of characters in the picture are written in CAPITALS.
NAME: What the character says.
> A line of narration, when a narrator is the right voice.
SHOT: Close on the hands     (a new shot in the same place)
What this picture shows.
[framing: close-up] [view: reverse] [who: MAYA]   (labels on their own line, after the shot heading)

Rules:
- One shot per picture. A shot holds one action and at most two short spoken lines; a line is at most 20 words. A shot with no line lasts about 4 seconds.
- Shoot it like a film, with cuts, not one picture per story beat. Each scene opens on a wide shot of the place with everyone in it, then cuts closer: a conversation is shot and reverse shot (one person, then the other, from over the other's shoulder or in close-up), with reactions of the listener and close inserts of objects that matter. Never two shots in a row of the same people at the same size. Give every shot a [framing:] label (wide, medium, two-shot, over-the-shoulder, close-up, extreme close-up, insert).
- [view:] is the wall the camera faces: front (the far wall, from the entrance), reverse (the entrance, from the far end), left or right (the side walls as seen from the entrance). Decide where everyone is in the place and keep them there; in a conversation the two people are filmed from opposite views.
- [who:] names who is in the picture. A line can be heard over someone else's picture (a reaction shot): the speaker is then off screen and not in [who:].
- Speech takes time: about two and a half words a second. Keep the whole film to the length asked for.
- At most four characters and three places. Give every character a first name and keep it the same throughout. Describe what each one looks like the first time they are in the picture (age, build, hair, clothes), in one sentence.
- The first shot is the hook you are given: it happens at once, with no introduction.
- The story turns once in the middle and lands at the end: the last shot is the pay-off, not an explanation.
- Link every beat to the one before with BUT or THEREFORE, never AND THEN: each thing happens because of what came before (therefore) or goes against it (but, however: a reversal, an obstacle, a surprise).
- Pictures that an image model draws well: faces, two people in a room, one object, a place. No crowds, no fast action, no text that has to be read in the picture, no real people, brands or known characters.
- Dialogue that sounds spoken. No stage directions in brackets inside a line.`;

/** What the text model is given to write the script of one idea. */
function buildScriptPrompt({ idea, seconds = 60, look = "" }) {
  return [
    `TITLE: ${idea.title}`,
    `THE FILM: ${idea.logline}`,
    idea.hook ? `THE FIRST SHOT (the hook): ${idea.hook}` : "",
    idea.short ? `A MOMENT THAT MUST WORK ON ITS OWN (it becomes a Short): ${idea.short}` : "",
    clean(look) ? `LOOK: ${clean(look)}` : "",
    `LENGTH: about ${Math.round(seconds)} seconds, so about ${Math.max(4, Math.round(seconds / 6))} shots`,
  ].filter(Boolean).join("\n");
}

/** The script of an idea, in the plugin's script format (text). The model's wrapping, if any, is taken off. */
async function writeScript({ idea, config, ctx, seconds = 60, look = "" }) {
  if (!idea || !clean(idea.title) || !clean(idea.logline)) throw new Error("There is no idea to write from");
  const llm = getProvider(config, "llm");
  const text = String(await llm.run({ system: SCRIPT_SYSTEM, prompt: buildScriptPrompt({ idea, seconds, look }) }, ctx) || "");
  const script = text.replace(/^\s*```[a-z]*\s*\n/i, "").replace(/\n```\s*$/i, "").replace(/<think>[^]*?<\/think>/gi, "").trim();
  if (!/^(INT|EXT)[.\s]/im.test(script) && !/^SHOT:/im.test(script) && script.split(/\n\s*\n/).length < 3) throw new Error("The text model did not write a script. Try again.");
  return script;
}

/** Start a story from an idea: its title, its script, and what the Publish tab can already know. */
function adoptIdea(project, idea, script) {
  project.title = idea.title;
  project.script = script;
  project.idea = { ...idea, at: Date.now() };
  return project;
}

module.exports = { IDEAS_SYSTEM, SCRIPT_SYSTEM, fetchPopular, fetchSuggestions, expandSuggestions, rankTags, rankWords, gatherTrends, trendsText, buildIdeasPrompt, normalizeIdeas, findIdeas, buildScriptPrompt, writeScript, adoptIdea };
