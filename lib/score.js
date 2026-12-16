/* The score: music, ambience and sound effects.
 *
 * "Spotting": the text model reads the shots and decides where music plays, what each place sounds
 * like and which effects the shots need. Each of those is a cue: a description an audio model can
 * work from, tied to the shots it belongs to. Cues are generated like every other medium (takes,
 * the newest one selected) and kept as WAV.
 *
 * On the timeline a cue is not placed as it came out of the model. It is mixed first: brought to its
 * level, faded in and out, trimmed to its shots (ambience is looped to fill them), and music is
 * turned down while somebody speaks. Cues that overlap on one track are mixed into one clip. Those
 * mixes are plain files under score/mix/, named after what went into them, so nothing is mixed twice.
 *
 * Music follows the story's beats. A music cue may begin anywhere in a shot, at the moment the story
 * turns, and takes over from the cue playing before it; it can name "hits", moments the music should
 * land on. And it follows its own beat: the tempo asked for is fitted to those moments, every take's
 * beat is measured, and the mix places the take so that a change comes on a downbeat and hits on a beat.
 *
 * project.score = { cues: [cue], spotted, placed, inCut }
 * cue = { id, kind: "music" | "ambience" | "sfx", title, prompt, shot, toShot, at, seconds, gain,
 *         bpm, key, why, hits, by, muted, audio, audioTakes }
 *   shot    id of the shot the cue starts in        at       seconds into that shot
 *   toShot  last shot it covers (music, ambience)   seconds  length of an effect (0 = to the end of toShot)
 *   gain    dB louder or quieter than the level set for its kind
 *   why     the story beat a music cue starts on    hits     [{ shot, at, note }] moments it should land on
 * A music take carries { bpm (asked for), beat: { bpm, first, down, confidence } | null (measured) }.
 */

const { hash, slug, uid, tag, extOf, safeWrite } = require("./util.js");
const P = require("./pipeline.js");
const { getProvider, releaseLocalLlm, releaseLocalTts } = require("./providers.js");
const { MUSIC_MODELS } = require("./preset-workflows.js");
const { extractJson } = require("./breakdown.js");
const { findEntity, lookOf } = require("./design.js");
const A = require("./audio.js");

const RATE = 48000; // sample rate of every mix
const MIX_VERSION = 1; // raise to have every mix made again after a change to how mixes are made
const JOIN_GAP = 0.75; // a music cue that begins within this many seconds of the end of another takes over from it
const MUSIC_SLACK = 5; // seconds a music take is made longer than its shots: room to start on a later bar and to ring out
const BEAT_CONFIDENCE = 2.2; // how clear a take's beat must be before the mix relies on it (see audio.js findBeats)
const MAX_HITS = 4;

const KINDS = {
  music: { label: "Music", one: "music cue", file: "music" },
  ambience: { label: "Ambience", one: "ambience", file: "amb" },
  sfx: { label: "Effects", one: "effect", file: "sfx" },
};
const KEYS = ["major", "minor"].flatMap((q) => ["C", "C#", "Db", "D", "D#", "Eb", "E", "F", "F#", "Gb", "G", "G#", "Ab", "A", "A#", "Bb", "B"].map((r) => `${r} ${q}`));

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round3 = (v) => Math.round(v * 1000) / 1000;
const norm = (p) => String(p || "").replace(/\\/g, "/").toLowerCase();
const clean = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim();

const cuesOf = (project) => (project.score && project.score.cues) || [];
function ensureScore(project) {
  if (!project.score) project.score = { cues: [] };
  if (!Array.isArray(project.score.cues)) project.score.cues = [];
  return project.score;
}

function newCue(kind, fields = {}) {
  return { id: uid("cue"), kind, title: "", prompt: "", shot: "", toShot: "", at: 0, seconds: kind === "sfx" ? 2 : 0, gain: 0, bpm: 0, key: "", audio: null, audioTakes: [], ...fields };
}

/**
 * The words a music cue is sung with, as the music model takes them: one line of the song per line,
 * section tags ("[Verse]", "[Chorus]") on lines of their own. "" = the cue is instrumental.
 */
function lyricsOf(cue) {
  if (!cue || cue.kind !== "music") return "";
  return String(cue.lyrics || "").replace(/\r/g, "").split("\n").map((l) => l.replace(/[ \t]+/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** "d minor" → "D minor"; anything that is not a key → "". */
function normalKey(v) {
  const m = /^\s*([a-g])\s*(#|b|♯|♭|sharp|flat)?\s*(major|minor|maj|min|m)?\s*$/i.exec(String(v || ""));
  if (!m) return "";
  const acc = /^(#|♯|sharp)$/i.test(m[2] || "") ? "#" : m[2] ? "b" : "";
  const key = `${m[1].toUpperCase()}${acc} ${/^(minor|min|m)$/i.test(m[3] || "") && m[3] !== "M" ? "minor" : "major"}`;
  return KEYS.includes(key) ? key : "";
}

/* ---------------- spotting ---------------- */

const SCORE_SYSTEM = `You are the composer, sound designer and supervising sound editor of a short film. The picture and the dialogue exist. You "spot" the film: decide where music plays, what each place sounds like, and which sound effects the shots need. Every cue you write is made by an AI audio model from your description alone and then mixed under the dialogue.

There are three kinds of cue.

MUSIC: the underscore. It follows the beats of the story.
- First find the story's beats: the moments where something changes for the characters or for the audience (an arrival, a discovery, a decision, a threat, a joke landing, relief). A new music cue begins on each beat where the mood, the energy or the point of view changes, and its style is written for the stretch that follows. One mood, one cue: a scene, or a turn inside a scene.
- A cue starts in shot "from", "at" seconds after that shot begins, and plays through the end of shot "to", or until the next music cue begins if that comes first. "at": 0 puts the change on the cut. A change that belongs to a moment inside a shot goes on that moment: the time a line starts or ends, or the time of an action (the lengths of the shots and the times of their lines are given).
- "why": the story beat the cue starts on, in a few words ("He sees the empty chair").
- When one cue takes over from another they are joined on the beat, so write them as parts of one score: the same key or a closely related one, a related tempo (the same, half or double) and at least one instrument carried across. Only a real break in the story breaks all three.
- "hits": the moments inside the cue that the music should land on (a cut, a look, an impact), up to three, each {"shot", "at", "what"}. The tempo is fitted so that beats fall on them. Only moments that matter: most cues have none or one.
- Leave shots without music where silence or the room alone tells it better: a film of a few minutes rarely needs more than two to five cues.
- "prompt": the music the way a music model wants it described, as comma-separated phrases: the genre or style first, then the lead instruments, the supporting layers, the rhythm or the lack of one, the mood and the energy ("intimate cinematic underscore, solo felt piano, warm sustained strings, no drums, slow and sparse, tender, hopeful"). Instrumental only: no vocals, no choir, no lyrics. Music that plays under dialogue stays sparse and leaves room for the voices.
- "bpm": the tempo, 50 to 160. "key": the key, written like "D minor" or "F major".

AMBIENCE: the continuous sound of a place. Room tone, weather, traffic, a crowd, machines, nature.
- One cue for each run of consecutive shots in the same place at the same time, from "from" through "to". A place that seems silent still has a tone (a quiet house at night: a faint refrigerator hum, a clock, distant traffic).
- "prompt": one or two dense sentences naming the sources, the space (indoors or outdoors, small or large, dry or reverberant) and the distance ("Quiet suburban kitchen at night, soft refrigerator hum, a wall clock ticking, faint distant traffic through a closed window, close and dry."). A steady bed: no single event that stands out, no music, no speech.

EFFECTS: single sounds that the picture shows or implies. A door, footsteps, a plate set down, a switch, a car pulling away.
- "shot": the shot it belongs to. "at": seconds from the start of that shot to where the sound begins. The length of every shot and the times of its lines are given: put an effect on its action, and in a gap between lines where there is one. "seconds": how long the sound lasts: 1 to 3 for impacts and clicks, 3 to 6 for movements, up to 10 for longer actions.
- "prompt": one sound event in one sentence: the source, what it is made of, how it moves, the space and the distance ("A ceramic plate set down on a wooden table, a soft clink and a short scrape, close-up, dry kitchen acoustics.").
- "loudness": "soft", "normal" or "loud".
- Only the sounds that matter: at most two in a shot, and none in a shot that needs none.

Rules for every cue:
- Never ask for speech, words, singing, laughter, breathing or any other human voice: the voices are recorded separately. (The wordless murmur of a crowd is ambience.)
- Describe sound only, in English, complete in itself: no character names, no shot numbers, no "as before".
- "title": two to five words that name the cue ("Owen's theme", "Kitchen at night", "Plate on the table").
- Use the shot numbers exactly as they are given.

Answer with JSON only:
{"music":[{"from":1,"at":0,"to":4,"why":"","title":"","prompt":"","bpm":80,"key":"D minor","hits":[{"shot":3,"at":2.0,"what":""}]}],"ambience":[{"from":1,"to":4,"title":"","prompt":""}],"effects":[{"shot":2,"at":1.5,"seconds":2,"title":"","prompt":"","loudness":"normal"}]}`;

function buildSpotPrompt(project, config) {
  const shots = project.shots || [];
  const total = shots.reduce((t, s) => t + P.timelineLength(s, config), 0);
  const places = new Set(shots.map((s) => findEntity(project.locations, s.location)).filter(Boolean));
  const placeLines = [...places].map((l) => `- ${l.name}: ${[clean(l.description), ...["setting", "props"].filter((k) => clean(l.traits && l.traits[k])).map((k) => clean(l.traits[k]))].filter(Boolean).join("; ") || "(no details given)"}`);
  const entry = (s, i) => {
    const who = s.characters && s.characters.length ? s.characters : [...new Set((s.lines || []).map((l) => l.speaker))];
    return [
      `SHOT ${i + 1} (${P.timelineLength(s, config).toFixed(1)}s): ${clean(s.title)}`,
      `  where: ${clean(s.location) || "not given"}${s.time ? ` | when: ${clean(s.time)}` : ""} | who: ${who.join(", ") || "nobody"}`,
      s.description || s.imagePrompt ? `  action: ${clean(s.description || s.imagePrompt)}` : "",
      s.motionPrompt && clean(s.motionPrompt) !== clean(s.description) ? `  movement: ${clean(s.motionPrompt)}` : "",
      ...P.lineLayout(s, config).map((x) => `  ${x.offset.toFixed(1)}s to ${(x.offset + x.duration).toFixed(1)}s ${x.line.speaker}${x.line.direction ? ` (${clean(x.line.direction)})` : ""}: ${clean(x.line.text).slice(0, 140)}`),
    ].filter(Boolean).join("\n");
  };
  const kept = cuesOf(project).filter((c) => c.by === "user" && clean(c.prompt));
  const num = (id) => shots.findIndex((s) => s.id === id) + 1;
  return [
    `Film: ${clean(project.title) || "Untitled"}. ${shots.length} shots, ${Math.floor(total / 60)}:${String(Math.round(total % 60)).padStart(2, "0")} long.`,
    lookOf(project, config) ? `Look of the film: ${lookOf(project, config)}` : "",
    placeLines.length ? `Locations:\n${placeLines.join("\n")}` : "",
    kept.length ? `Already in the score, written by the director (work around these and do not return them):\n${kept.map((c) => `- ${KINDS[c.kind].one}, shot ${num(c.shot)}${Number(c.at) > 0 ? ` at ${Number(c.at).toFixed(1)}s` : ""}${c.toShot && c.toShot !== c.shot ? ` to ${num(c.toShot)}` : ""}: ${clean(c.prompt).slice(0, 160)}`).join("\n")}` : "",
    `Shots (the lines are given with their times inside the shot; they are not sound for you to make):\n\n${shots.map(entry).join("\n\n")}`,
  ].filter(Boolean).join("\n\n");
}

/**
 * Write the model's answer into the project. `replace`: cues written by the model earlier are
 * dropped first (one that comes back word for word keeps its takes); cues the user wrote or
 * changed always stay. Returns { music, ambience, effects }: how many of each are new.
 */
function applySpotting(project, config, json, { replace = false } = {}) {
  const score = ensureScore(project);
  const shots = project.shots || [];
  const data = json && typeof json === "object" ? json : {};
  const shotAt = (n) => shots[Math.round(Number(n)) - 1];
  const old = new Map();
  const sig = (c) => `${c.kind}|${c.shot}|${clean(c.prompt).toLowerCase()}`;
  if (replace) {
    for (const c of score.cues) if (c.by !== "user") old.set(sig(c), c);
    score.cues = score.cues.filter((c) => c.by === "user");
  }
  const out = { music: 0, ambience: 0, effects: 0 };
  const add = (count, fields) => {
    const fresh = newCue(fields.kind, fields);
    const before = old.get(sig(fresh));
    score.cues.push(before ? { ...before, ...fields, id: before.id } : fresh);
    out[count]++;
  };
  const text = (item, max = 600) => clean(typeof item.prompt === "string" ? item.prompt : "").slice(0, max);
  const title = (item) => clean(typeof item.title === "string" ? item.title : "").slice(0, 60);

  // Music: in story order. A cue may begin inside a shot, on the beat of the story it answers; a cue
  // that begins while another plays takes over from it, so two cues need a few seconds between their starts.
  const spans = shotSpans(project, config, "new");
  const inShot = (shot, at) => round3(clamp(Number(at) || 0, 0, Math.max(0, P.timelineLength(shot, config) - 1)));
  const music = (Array.isArray(data.music) ? data.music : []).filter((m) => m && shotAt(m.from) && text(m))
    .map((m) => {
      const first = shotAt(m.from), from = shots.indexOf(first), at = inShot(first, m.at);
      return { m, from, at, to: Math.max(from, shots.indexOf(shotAt(m.to) || first)), start: spans.get(first.id).start + at };
    }).sort((a, b) => a.start - b.start);
  let last = -Infinity;
  for (const { m, from, at, to, start } of music) {
    if (start < last + 3) continue;
    last = start;
    const bpm = Math.round(Number(m.bpm)) || 0;
    const hits = [];
    for (const h of Array.isArray(m.hits) ? m.hits : []) {
      const shot = h && shotAt(h.shot), n = shots.indexOf(shot);
      if (!shot || n < from || n > to || hits.length >= MAX_HITS) continue;
      const hit = { shot: shot.id, at: inShot(shot, h.at), note: clean(typeof h.what === "string" ? h.what : h.note).slice(0, 80) };
      if (spans.get(shot.id).start + hit.at > start + 1) hits.push(hit);
    }
    add("music", {
      kind: "music", title: title(m), prompt: text(m), shot: shots[from].id, at, toShot: shots[to].id,
      bpm: bpm >= 40 && bpm <= 200 ? bpm : 0, key: normalKey(m.key), why: clean(typeof m.why === "string" ? m.why : "").slice(0, 120), hits,
    });
  }
  for (const a of Array.isArray(data.ambience) ? data.ambience : []) {
    if (!a || !shotAt(a.from) || !text(a)) continue;
    const from = shots.indexOf(shotAt(a.from)), to = Math.max(from, shots.indexOf(shotAt(a.to) || shotAt(a.from)));
    add("ambience", { kind: "ambience", title: title(a), prompt: text(a), shot: shots[from].id, toShot: shots[to].id });
  }
  const perShot = new Map();
  const maxEffect = Number(config.score && config.score.providers && config.score.providers.comfyui && config.score.providers.comfyui.maxEffectSeconds) || 12;
  for (const e of Array.isArray(data.effects) ? data.effects : Array.isArray(data.sfx) ? data.sfx : []) {
    const shot = e && shotAt(e.shot);
    if (!shot || !text(e)) continue;
    if ((perShot.get(shot) || 0) >= 3) continue;
    perShot.set(shot, (perShot.get(shot) || 0) + 1);
    const len = P.timelineLength(shot, config);
    const loud = String(e.loudness || "").toLowerCase();
    add("effects", {
      kind: "sfx", title: title(e), prompt: text(e, 400), shot: shot.id,
      at: round3(clamp(Number(e.at) || 0, 0, Math.max(0, len - 0.3))), seconds: round3(clamp(Number(e.seconds) || 2, 0.5, maxEffect)),
      gain: loud === "soft" ? -8 : loud === "loud" ? 4 : 0,
    });
  }
  score.spotted = true;
  return out;
}

/** Ask the text model to spot the film. `ask({ system, prompt, json })` returns the reply text. */
async function spotScore(project, config, ask, { replace = false } = {}) {
  if (!(project.shots || []).length) throw new Error("There are no shots to score yet");
  const reply = await ask({ system: SCORE_SYSTEM, prompt: buildSpotPrompt(project, config), json: true });
  return applySpotting(project, config, extractJson(reply), { replace });
}

/* ---------------- the mix: how loud each cue plays, and how that moves with the story ---------------- */

const MIX_SYSTEM = `You are the re-recording mixer of a short film. The score is spotted: each cue (music, the sound of a place, a sound effect) has its shots. You decide how loud each cue plays and how its loudness moves with the story.

The dialogue always comes first, and that is taken care of: under every spoken line the music is turned down by itself, and a song's singing is taken out. You do not make room for the lines. You shape the score around the story.

For every cue:
- "gain": dB louder (+) or quieter (-) than the usual level of its kind, from -12 to +6. Music that only colours a quiet, talky scene: -3 to -6. Music that carries the film where nobody speaks (an opening, a montage, a chase, the ending): +2 to +6. A place whose sound matters to the story (a storm, a crowd, a machine about to fail): +2 to +4; a room that should go unnoticed: -3 to -6. An effect that must land (a shot, a slam, a crash): +2 to +4; a small one in the background: -4.
- "rides": moments inside a music or ambience cue where its loudness moves, each {"shot", "at", "db", "over", "why"}: at "at" seconds into shot "shot" the cue moves to "db" dB from its own level (0 is back to its level), taking "over" seconds. A swell into a reveal or the peak of a scene: +3 to +6 over 1 to 4 seconds. A drop for an intimate moment, or to leave a line or a look in near silence: -8 to -18 over 0.5 to 2 seconds, and back up (0) after it. A build through a chase: two or three steps up. Most cues need none, one or two; never more than five. Only moments inside the cue's own shots. Effects have no rides.
- "vocals", only for a cue marked "song": "whole" when the song carries its stretch and little is said over it; "gaps" when people talk over parts of it (the instrumental goes on under the words and the singing is heard only between the lines); "off" when people talk through most of it, or its words would fight the scene.

Answer with JSON only, every cue you are given, in order:
{"cues":[{"cue":1,"gain":0,"vocals":"gaps","rides":[{"shot":3,"at":1.5,"db":4,"over":2,"why":"the door opens"}]}]}`;

/** What the mixer is given: the shots (lengths, what happens, when people speak) and the cues, by number. */
function buildMixPrompt(project, config, only = null) {
  const shots = project.shots || [];
  const num = (id) => shots.findIndex((s) => s.id === id) + 1;
  const list = cuesOf(project).map((cue, i) => ({ cue, n: i + 1 })).filter(({ cue }) => !cue.muted && (!only || only.includes(cue.id)));
  const shot = (s, i) => {
    const lines = P.lineLayout(s, config);
    return `SHOT ${i + 1} (${P.timelineLength(s, config).toFixed(1)}s): ${clean(s.title)}${s.description ? ` | ${clean(s.description).slice(0, 160)}` : ""}${lines.length ? `\n  ${lines.map((x) => `${x.offset.toFixed(1)}-${(x.offset + x.duration).toFixed(1)}s ${x.line.speaker}: ${clean(x.line.text).slice(0, 80)}`).join("\n  ")}` : "\n  (nobody speaks)"}`;
  };
  const cueLine = ({ cue, n }) => {
    const song = cue.kind === "music" && cue.audio && (cue.audio.sung || lyricsOf(cue));
    const where = cue.kind === "sfx" ? `shot ${num(cue.shot)} at ${(Number(cue.at) || 0).toFixed(1)}s` : `shots ${num(cue.shot)}${Number(cue.at) > 0 ? ` (from ${Number(cue.at).toFixed(1)}s)` : ""} to ${num(cue.toShot || cue.shot)}`;
    const share = cue.kind === "music" ? Math.round(spokenShare(project, config, cue) * 100) : null;
    return `CUE ${n}: ${KINDS[cue.kind].one}${song ? ", song" : ""}${cue.audio && cue.audio.user ? ", the director's own" : ""} | ${where}${share != null ? ` | people speak through ${share}% of it` : ""} | ${clean(cue.title) || "untitled"}: ${clean(cue.prompt).slice(0, 160) || (cue.audio && cue.audio.name) || "(no description)"}${(cue.hits || []).length ? ` | hits: ${cue.hits.map((h) => `shot ${num(h.shot)} at ${Number(h.at).toFixed(1)}s${h.note ? ` (${clean(h.note)})` : ""}`).join("; ")}` : ""}`;
  };
  return [
    `Film: ${clean(project.title) || "Untitled"}. ${shots.length} shots.`,
    `Shots:\n${shots.map(shot).join("\n")}`,
    `Cues:\n${list.map(cueLine).join("\n")}`,
  ].join("\n\n");
}

/**
 * Write the mixer's answer into the cues: gain, volume moves (rides) and, for songs, how the vocals play.
 * A field the user set by hand (cue.mixBy === "user") stays. `only`: cue ids to touch.
 * Returns { cues: how many were mixed, rides, split: [cues whose vocals now need their take split] }.
 */
function applyMix(project, config, json, { only = null } = {}) {
  const shots = project.shots || [];
  const all = cuesOf(project);
  const out = { cues: 0, rides: 0, split: [] };
  const items = json && Array.isArray(json.cues) ? json.cues : [];
  for (const item of items) {
    const cue = item && all[Math.round(Number(item.cue)) - 1];
    if (!cue || cue.muted || (only && !only.includes(cue.id)) || cue.mixBy === "user") continue;
    if (Number.isFinite(Number(item.gain))) cue.gain = clamp(Math.round(Number(item.gain)), -12, 6);
    if (cue.kind !== "sfx") {
      const a = shots.findIndex((s) => s.id === cue.shot), b = Math.max(a, shots.findIndex((s) => s.id === (cue.toShot || cue.shot)));
      const rides = [];
      for (const r of Array.isArray(item.rides) ? item.rides : []) {
        const shot = r && shots[Math.round(Number(r.shot)) - 1], i = shots.indexOf(shot);
        if (!shot || i < a || i > b || !Number.isFinite(Number(r.db)) || rides.length >= 5) continue;
        rides.push({ shot: shot.id, at: round3(clamp(Number(r.at) || 0, 0, Math.max(0, P.timelineLength(shot, config) - 0.1))), db: clamp(Math.round(Number(r.db)), -24, 6), over: round3(clamp(Number(r.over) || 1, 0.2, 8)), note: clean(typeof r.why === "string" ? r.why : "").slice(0, 60) });
      }
      const pos = (r) => shots.findIndex((s) => s.id === r.shot) * 1000 + r.at;
      cue.rides = rides.sort((x, y) => pos(x) - pos(y));
      out.rides += rides.length;
    }
    const song = cue.kind === "music" && cue.audio && (cue.audio.sung || lyricsOf(cue));
    const v = String(item.vocals || "").toLowerCase();
    if (song && ["whole", "gaps", "off"].includes(v)) {
      if (v === "whole") delete cue.vocals; else cue.vocals = v;
      if (v !== "whole" && !cue.audio.stems) out.split.push(cue);
    }
    cue.mixed = true;
    out.cues++;
  }
  return out;
}

/** Have the text model mix the score. `ask({ system, prompt, json })` returns the reply text. */
async function mixScore(project, config, ask, { only = null } = {}) {
  const list = cuesOf(project).filter((c) => !c.muted && (!only || only.includes(c.id)));
  if (!list.length) throw new Error("There is no score to mix yet");
  const reply = await ask({ system: MIX_SYSTEM, prompt: buildMixPrompt(project, config, only), json: true });
  return applyMix(project, config, extractJson(reply), { only });
}

/* ---------------- songs: a music cue with words ---------------- */

const LYRICS_SYSTEM = `You write the words of a song for the soundtrack of a short film. The song is sung by an AI music model over one stretch of the film and sets its tone: it says what the pictures do not, the way a song under a montage or over the last shot does.

Answer with JSON only:
{"lyrics":"","voice":""}

- "lyrics": the words as they are sung, one line of the song per line. Section tags stand on lines of their own, in square brackets: [Verse], [Chorus], [Bridge], [Outro]. Nothing else goes in brackets.
- Length: you are told how many seconds the song has. A sung line of five to eight words takes about four seconds; leave a few seconds at the start for the music to come in. Write no more lines than fit. A song of under 25 seconds is one verse, or a chorus alone.
- Write about the feeling and the image of this stretch of the story, not its plot. No character names, no retelling of what happens, no words like "film" or "scene". Plain words that can be sung; a rhyme only where it comes easily.
- The song is only heard where nobody speaks: while a line is spoken it is turned right down. You are told when people speak and where the gaps are. Write the sung lines for the gaps, about one line for every four seconds of gap, and put the tag [Instrumental] on a line of its own between sections where people speak. With hardly a gap, write two short lines at most.
- Your own words only: nothing from an existing song, no names of real singers or bands.
- "voice": who sings, in a few words a music model understands: the kind of voice, its register and how it is delivered ("warm female alto, close and breathy", "rough male baritone, half spoken").`;

/** What the text model is given to write the words of one music cue. */
function buildLyricsPrompt(project, config, cue) {
  const shots = project.shots || [];
  const spans = shotSpans(project, config, "new");
  const span = cueSpan(cue, spans);
  const seconds = Math.max(5, Math.round(neededSeconds(project, config, cue)));
  const covered = span ? shots.filter((s) => { const p = spans.get(s.id); return p && p.start < span.end - 0.1 && p.start + p.len > span.start + 0.1; }) : [];
  const spoken = covered.reduce((n, s) => n + (s.lines || []).filter((l) => clean(l.text)).length, 0);
  const free = span ? songGaps(project, config, cue) : [];
  const at = (t) => `${Math.round(t)}s`;
  return [
    `Film: ${clean(project.title) || "Untitled"}.${lookOf(project, config) ? ` Look: ${lookOf(project, config)}` : ""}`,
    `The music of this cue: ${clean(cue.prompt) || "(not described yet)"}${cue.why ? `\nThe story beat it starts on: ${clean(cue.why)}` : ""}`,
    `Length of the song: ${seconds} seconds.`,
    covered.length ? `What the film shows while it plays:\n${covered.map((s) => `- ${clean(s.description || s.title)}`).join("\n")}` : "",
    spoken
      ? `People speak ${spoken} line(s) during this stretch. Nobody speaks, and the song is heard, ${free.length ? `from ${free.map(([a, b]) => `${at(a)} to ${at(b)}`).join(", from ")} (${Math.round(free.reduce((n, [a, b]) => n + b - a, 0))} seconds in all)` : "almost nowhere: there is hardly a gap"}.`
      : "Nobody speaks during this stretch.",
    lyricsOf(cue) ? `The words it has now (write new ones):\n${lyricsOf(cue)}` : "",
  ].filter(Boolean).join("\n\n");
}

/**
 * Where nobody speaks while a music cue plays: [[from, to]] in seconds from the start of the cue, gaps
 * of three seconds or more. A song is only heard there: under a spoken line it is turned right down.
 */
function songGaps(project, config, cue) {
  const spans = shotSpans(project, config, "new");
  const span = cueSpan(cue, spans);
  if (!span) return [];
  const out = [];
  let t = span.start;
  for (const [a, b] of dialogueWindows(project, config, spans)) {
    if (b <= span.start || a >= span.end) continue;
    if (a - t >= 3) out.push([t - span.start, a - span.start]);
    t = Math.max(t, b);
  }
  if (span.end - t >= 3) out.push([t - span.start, span.end - span.start]);
  return out.map(([a, b]) => [Math.round(a * 10) / 10, Math.round(b * 10) / 10]);
}

/** How much of a music cue has somebody speaking over it, 0 to 1. */
function spokenShare(project, config, cue) {
  const spans = shotSpans(project, config, "new");
  const span = cueSpan(cue, spans);
  if (!span || span.end <= span.start) return 0;
  let said = 0;
  for (const [a, b] of dialogueWindows(project, config, spans)) said += Math.max(0, Math.min(b, span.end) - Math.max(a, span.start));
  return Math.min(1, said / (span.end - span.start));
}

/** Have the text model write the words of a music cue. The cue becomes a song; its voice is kept when it has one. */
async function writeLyrics({ project, cue, config, ctx }) {
  if (!cue || cue.kind !== "music") throw new Error("Only music can be sung");
  const llm = getProvider(config, "llm");
  const json = extractJson(await llm.run({ system: LYRICS_SYSTEM, prompt: buildLyricsPrompt(project, config, cue), json: true }, ctx));
  const words = lyricsOf({ kind: "music", lyrics: json && json.lyrics });
  if (!words) throw new Error("The text model wrote no words. Try again, or type them in.");
  cue.lyrics = words;
  if (!clean(cue.voice) && json && clean(json.voice)) cue.voice = clean(json.voice).slice(0, 120);
  cue.by = "user"; // a song is the director's choice: spotting again leaves it alone
  return cue;
}

/* ---------------- where cues sit ---------------- */

/**
 * Where every shot is on the timeline: Map(shot id → { start, len }) in seconds.
 * "new": shots end to end, as a newly built sequence has them. "cut": where the locked cut has them
 * (shots that are not in the cut are left out).
 */
function shotSpans(project, config, mode = "new") {
  const map = new Map();
  const fps = P.fpsOf(config);
  let at = 0; // whole frames, as the timeline lays the shots
  for (const shot of project.shots || []) {
    if (mode === "cut") {
      if (shot.cut) map.set(shot.id, { start: shot.cut.start, len: shot.cut.duration });
      continue;
    }
    const len = P.timelineLength(shot, config);
    map.set(shot.id, { start: at / fps, len });
    at += Math.round(len * fps);
  }
  return map;
}

/** { start, end } of a cue on the timeline, or null when its shot is not there. */
function cueSpan(cue, spans) {
  const a = spans.get(cue.shot);
  if (!a) return null;
  const start = a.start + Math.max(0, Number(cue.at) || 0);
  const fixed = Number(cue.seconds) > 0 ? Number(cue.seconds) : 0;
  if (cue.kind === "sfx") return { start, end: start + clamp(fixed || 2, 0.3, 60) };
  const b = spans.get(cue.toShot) || a;
  let end = fixed ? start + fixed : b.start + b.len;
  if (end < start + 0.2) end = a.start + a.len; // "to" lies before "from": the starting shot alone
  // A song of the user's own ends where it ends: no silence is placed after it.
  const own = cue.audio && cue.audio.user && Number(cue.audio.duration);
  if (own) end = Math.min(end, start + Math.max(1, own - Math.max(0, Number(cue.from) || 0)));
  return end > start + 0.2 ? { start, end } : null;
}

/**
 * The music in story order, with where each cue really ends: a cue that begins while another plays,
 * or right as it ends, takes over from it. `only(cue)` leaves cues out (those without a take, when
 * the timeline is planned). Returns [{ cue, start, end, joinPrev, joinNext, hits: [seconds] }].
 */
function musicLayout(project, spans, only = () => true) {
  const list = [];
  for (const cue of cuesOf(project)) {
    if (cue.kind !== "music" || cue.muted || cue.cutMuted || !only(cue)) continue;
    const span = cueSpan(cue, spans);
    if (span) list.push({ cue, start: span.start, end: span.end, joinPrev: false, joinNext: false, hits: [] });
  }
  list.sort((a, b) => a.start - b.start);
  for (let i = 0; i + 1 < list.length; i++) {
    const a = list[i], b = list[i + 1];
    if (b.start < a.start + 0.5 || b.start > a.end + JOIN_GAP) continue; // the same moment (both play), or silence between them
    a.end = b.start;
    a.joinNext = b.joinPrev = true;
  }
  for (const it of list) {
    for (const h of Array.isArray(it.cue.hits) ? it.cue.hits : []) {
      const s = h && spans.get(h.shot);
      const t = s ? s.start + Math.max(0, Number(h.at) || 0) : -1;
      if (t > it.start + 0.5 && t < it.end - 0.25) it.hits.push(t);
    }
    it.hits.sort((x, y) => x - y);
  }
  return list;
}

/** Seconds a cue covers on a newly built timeline (what its take has to be long enough for). */
function neededSeconds(project, config, cue) {
  const spans = shotSpans(project, config, "new");
  if (cue.kind === "music") {
    const it = musicLayout(project, spans, (c) => c === cue || !!clean(c.prompt)).find((x) => x.cue === cue);
    if (it) return it.end - it.start;
  }
  const span = cueSpan(cue, spans);
  return span ? span.end - span.start : Number(cue.seconds) || (cue.kind === "sfx" ? 2 : 10);
}

const offBeat = (x, period) => { const m = x - Math.floor(x / period) * period; return Math.min(m, period - m); };

/**
 * The tempo to ask for: the nearest one to `bpm` (within a tenth) at which the moments that matter
 * fall on beats, counted from a downbeat at the start of the cue.
 * targets: [{ t (seconds after the cue starts), bar (wants a bar line, not just a beat), w (weight) }]
 */
function fitTempo(bpm, targets) {
  const base = Number(bpm) > 0 ? Number(bpm) : 100;
  if (!targets.length) return base;
  let best = base, top = Infinity;
  for (let b = Math.ceil(base * 0.9); b <= Math.floor(base * 1.1); b++) {
    const beat = 60 / b;
    let cost = 0.00002 * (b - base) * (b - base);
    for (const g of targets) { const d = offBeat(g.t, g.bar ? 4 * beat : beat); cost += g.w * d * d; }
    if (cost < top - 1e-9) { top = cost; best = b; }
  }
  return best;
}

/** The moments a music cue's tempo is fitted to, on a newly built timeline. */
function tempoTargets(project, config, cue) {
  const it = musicLayout(project, shotSpans(project, config, "new"), (c) => c === cue || !!clean(c.prompt)).find((x) => x.cue === cue);
  if (!it) return [];
  const targets = it.hits.map((t) => ({ t: t - it.start, bar: false, w: 1 }));
  if (it.joinNext) targets.push({ t: it.end - it.start, bar: true, w: 2 });
  return targets;
}

/** A take's measured beat, when it is clear enough to place the music by. */
function beatOf(take, sc) {
  const b = take && take.beat;
  return sc.beatSync !== false && b && b.confidence >= BEAT_CONFIDENCE && b.bpm > 30 && b.bpm < 300 ? b : null;
}

/**
 * Where to start in a take, and how much faster or slower to play it, so that its beats fall on the
 * moments that matter. targets: [{ t (seconds after the take starts playing), bar, w }].
 * Returns { skip (seconds into the take), speed, off: [seconds each target misses its beat by] }.
 */
function alignBeats(beat, targets, maxStretch = 0.015) {
  const period = 60 / beat.bpm, bar = 4 * period;
  const speeds = [1];
  for (let s = 0.0025; s <= maxStretch + 1e-9; s += 0.0025) speeds.push(1 + s, 1 - s);
  let best = { cost: Infinity, skip: 0, speed: 1, off: [] };
  for (const speed of speeds) {
    for (const anchor of targets) {
      // Every start that puts this target exactly on its beat; the others are measured against each.
      const per = anchor.bar ? bar : period;
      let skip = (anchor.bar ? beat.down : beat.first) - anchor.t * speed;
      skip -= Math.floor(skip / per) * per;
      for (; skip < bar + 1e-6; skip += per) {
        const off = targets.map((g) => offBeat(skip + g.t * speed - (g.bar ? beat.down : beat.first), g.bar ? bar : period) / speed);
        const cost = 16 * (speed - 1) * (speed - 1) + 1e-5 * skip + targets.reduce((sum, g, i) => sum + g.w * off[i] * off[i], 0);
        if (cost < best.cost - 1e-12) best = { cost, skip, speed, off };
      }
    }
  }
  return best;
}

/** Seconds to ask the model for: what the cue covers, within what one generation can be. */
function renderSeconds(config, cue, needed) {
  const c = (config.score && config.score.providers && config.score.providers[config.score.provider]) || {};
  if (cue.kind === "music") return clamp(Math.ceil(needed), Number(c.minMusicSeconds) || 10, Number(c.maxMusicSeconds) || 240);
  if (cue.kind === "ambience") return clamp(Math.ceil(needed), 6, Number(c.maxAmbienceSeconds) || 40);
  return clamp(Math.ceil(needed), 1, Number(c.maxEffectSeconds) || 12);
}

function cueKey(cue, config) {
  // The words and the voice count only for a cue that has words, so that instrumental cues made before keep their takes.
  const sung = lyricsOf(cue);
  return hash([config.score.provider, cue.kind, clean(cue.prompt), cue.kind === "music" ? `${Number(cue.bpm) || 0}|${normalKey(cue.key)}${sung ? `|${sung}|${clean(cue.voice)}` : ""}` : ""].join("|"));
}

/** { status: "empty" | "orphan" | "missing" | "stale" | "ok", reason } */
function cueStatus(project, config, cue) {
  const own = !!(cue.audio && cue.audio.user);
  if (!clean(cue.prompt) && !own) return { status: "empty", reason: "no description yet" };
  if (!(project.shots || []).some((s) => s.id === cue.shot)) return { status: "orphan", reason: "its shot is gone" };
  if (!cue.audio) return { status: "missing" };
  if (own) return { status: "ok" }; // music or a sound of the user's own: kept as it is
  if (cue.audio.key !== cueKey(cue, config)) return { status: "stale", reason: "description changed" };
  if (cue.kind === "music" && cue.audio.duration) {
    const want = renderSeconds(config, cue, neededSeconds(project, config, cue));
    // A model that decides itself how long a piece is may end early however much is asked for: for its takes,
    // what was asked counts, or the cue would be made again at every run. (The Log says so when a take is short.)
    const own = !!(MUSIC_MODELS[cue.audio.model] && MUSIC_MODELS[cue.audio.model].ownLength);
    const have = own ? Math.max(cue.audio.duration, (Number(cue.audio.rendered) || 0) - MUSIC_SLACK) : cue.audio.duration;
    if (have + 1.5 < want) return { status: "stale", reason: "too short for its shots now" };
  }
  return { status: "ok" };
}

/** Cues whose audio is missing or out of date. */
function pendingCues(project, config, { includeStale = true } = {}) {
  return cuesOf(project).filter((cue) => {
    const st = cueStatus(project, config, cue).status;
    return st === "missing" || (includeStale && st === "stale");
  });
}

/* ---------------- generation ---------------- */

async function generateCue({ project, cue, config, io, ctx }) {
  if (!clean(cue.prompt)) throw new Error("This cue has no description yet");
  const p = getProvider(config, "score");
  const music = cue.kind === "music";
  const duration = renderSeconds(config, cue, neededSeconds(project, config, cue) + (music ? MUSIC_SLACK : 0));
  // The tempo that puts the cue's hits and the change to the next cue on its beats.
  const asked = music ? (config.score.fitTempo === false ? Number(cue.bpm) || 0 : fitTempo(cue.bpm, tempoTargets(project, config, cue))) : 0;
  if (music && Number(cue.bpm) > 0 && asked !== Number(cue.bpm)) ctx.log && ctx.log(`${cue.title || "Music"}: ${asked} bpm instead of ${Number(cue.bpm)}, so that its beats fall on the moments it should land on.`);
  const version = P.nextVersion(cue, "audio");
  if (cue.seed == null) cue.seed = P.randomSeed();
  const seed = Number(cue.seed) + version - 1; // each take gets its own seed
  const prefix = `${KINDS[cue.kind].file}_${slug(cue.title || cue.prompt, 24) || "cue"}_${tag(cue.id)}_v${version}`;
  // One GPU often serves everything: let a local text or voice model go before the audio model loads.
  if (config.score.provider === "comfyui" && ctx.fetch) { await releaseLocalLlm(config, ctx); await releaseLocalTts(config, ctx); }
  const sung = lyricsOf(cue);
  const out = await p.run({ kind: cue.kind, prompt: clean(cue.prompt), duration, seed, bpm: asked, key: normalKey(cue.key), filenamePrefix: `aistoryboard/${prefix}`, ...(sung ? { lyrics: sung, voice: clean(cue.voice) } : {}) }, ctx);
  // Kept as WAV: Premiere does not import FLAC, and the mix for the timeline is made from this file.
  let bytes = out.bytes, ext = out.ext, seconds = null;
  let audio = null;
  try { audio = A.decodeAudio(bytes); } catch (e) { ctx.log && ctx.log(`⚠ ${cue.title || "Cue"}: the ${ext} file could not be decoded (${e.message}); it is kept as it is.`); }
  if (audio && audio.channels[0].length) {
    seconds = A.seconds(audio);
    if (ext !== "wav") { bytes = A.encodeWav(audio.channels, audio.sampleRate, 16); ext = "wav"; }
  } else if (!audio) {
    ctx.log && ctx.log(`⚠ ${cue.title || "Cue"}: ComfyUI returned ${ext}, which cannot be mixed here. It goes on the timeline as it is, at full level and without fades. A workflow that ends in “Save Audio” (FLAC) can be mixed.`);
  }
  const file = await safeWrite(io, `score/${prefix}.${ext}`, bytes);
  const take = { file, duration: seconds, rendered: duration, key: cueKey(cue, config), version, seed, provider: p.name, at: Date.now() };
  if (out.model) take.model = out.model;
  if (sung) take.sung = true;
  // Some music models end a piece when they think it is over. The cue then stops early on the timeline.
  if (music && seconds && seconds + 2 < duration - MUSIC_SLACK) {
    ctx.log && ctx.log(`⚠ ${cue.title || "Music"}: the model ended this take after ${seconds.toFixed(1)}s of the ${(duration - MUSIC_SLACK).toFixed(1)}s its shots need, so the music stops early there. + Take makes another one (a different seed often runs longer).`);
  }
  if (music) {
    take.bpm = asked || 100;
    take.beat = audio ? measureBeat(audio, take.bpm) : null;
    if (audio && ctx.log) ctx.log(beatOf(take, config.score) ? `${cue.title || "Music"}: its beat is ${take.beat.bpm.toFixed(1)} bpm; changes and hits are placed on it.` : `${cue.title || "Music"}: no steady beat was found in this take, so it is joined to its neighbours with plain crossfades.`);
  }
  return P.addTake(cue, "audio", take);
}

/**
 * How a music cue's vocals are played, once its take is split into vocals and instrumental (take.stems):
 * "off" (the instrumental alone), "gaps" (the instrumental throughout, the vocals only between the lines),
 * or "" (the take as it is: not split, or the user wants it whole).
 */
function stemMode(cue) {
  const st = cue && cue.kind === "music" && cue.audio && cue.audio.stems;
  return st && st.vocals && st.instrumental && (cue.vocals === "off" || cue.vocals === "gaps") ? cue.vocals : "";
}

/** A take placed as its file is (not a WAV, not split): it cannot be trimmed, faded or mixed. */
const rawOf = (cue) => !stemMode(cue) && extOf(cue.audio.file) !== "wav";

/**
 * Music or a sound of the user's own as a take of a cue: a WAV (or FLAC) in the story folder is mixed like the
 * generated ones and its beat measured; another kind of file is placed as it is.
 */
function addOwnCueAudio(cue, file, { bytes = null, duration = null, name = "", sung = false } = {}) {
  let secs = Number(duration) || null, audio = null;
  if (bytes) { try { audio = A.decodeAudio(bytes); } catch { audio = null; } }
  if (audio) secs = audio.channels[0].length / audio.sampleRate;
  const take = {
    file, duration: secs ? round3(secs) : null, key: "", version: P.nextVersion(cue, "audio"), provider: "yours", user: true,
    ...(name ? { name: String(name).slice(0, 80) } : {}), at: Date.now(),
  };
  if (cue.kind === "music") {
    if (sung) take.sung = true;
    // Its tempo is not known: looked for between 60 and 180 bpm, unless the cue says.
    take.beat = audio ? measureBeat(audio, Number(cue.bpm) || 0) : extOf(file) === "wav" ? undefined : null;
    if (take.beat === undefined) delete take.beat;
    take.bpm = take.beat ? take.beat.bpm : Number(cue.bpm) || 100;
  }
  return P.addTake(cue, "audio", take);
}

/** The beat of decoded music as it is kept on a take, or null. */
function measureBeat(audio, bpm) {
  let b = null;
  try { b = A.findBeats(audio, { bpm }); } catch { /* a take that cannot be analysed has no beat */ }
  return b ? { bpm: Math.round(b.bpm * 1000) / 1000, first: round3(b.first), down: round3(b.down), confidence: Math.round(b.confidence * 100) / 100 } : null;
}

/** Measure the beat of every selected music take that has not been measured yet (takes made by earlier versions). */
async function ensureBeats(project, io) {
  for (const cue of cuesOf(project)) {
    const take = cue.kind === "music" ? cue.audio : null;
    if (!take || take.beat !== undefined || extOf(take.file) !== "wav") continue;
    take.beat = null;
    try { take.beat = measureBeat(A.decodeAudio(await io.readBytes(take.file)), Number(take.bpm) || Number(cue.bpm) || 100); } catch { /* stays unmeasured: plain crossfades */ }
  }
}

/* ---------------- the timeline ---------------- */

/** When somebody speaks, on the timeline: [[from, to], …] in seconds, merged where lines follow closely. */
function dialogueWindows(project, config, spans) {
  const raw = [];
  for (const shot of project.shots || []) {
    const span = spans.get(shot.id);
    if (!span) continue;
    for (const x of P.lineLayout(shot, config)) raw.push([span.start + x.offset - 0.1, span.start + x.offset + x.duration + 0.1]);
  }
  raw.sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const w of raw) {
    const last = out[out.length - 1];
    if (last && w[0] - last[1] < 0.9) last[1] = Math.max(last[1], w[1]);
    else out.push([w[0], w[1]]);
  }
  return out;
}

const record = (clip) => ({ file: clip.file, start: clip.start, duration: clip.duration, track: clip.track, cues: clip.cues });

/**
 * What the score puts on the timeline. No files are read or written here: every mix has a file
 * name that follows from what goes into it, so the plan can be compared with what is already placed.
 * `audioTracks`: how many audio tracks the sequence has. Music wants its own track and so do
 * ambience and effects; with a track too few they share one, and their clips are mixed together.
 * `busy`: where the editor's own audio lies in the sequence, [{ track, start, end }]. The score is
 * never laid over it: a kind of cue whose track is in use where it would go moves to a free track,
 * and where there is none, the cues that would cover the editor's clips are left out.
 * Returns { clips: [{ kind: "audio", score: true, file, start, duration, track, cues, members | raw }], warnings, notes }.
 * `notes` say how the music was placed on its beats.
 */
function planScore(project, config, { audioTracks = 99, mode = "new", busy = [] } = {}) {
  const pc = config.premiere, sc = config.score || {};
  const out = { clips: [], warnings: [], notes: [] };
  if (!cuesOf(project).some((c) => c.audio)) return out;
  const spans = shotSpans(project, config, mode);
  const taken = new Set([Number(pc.dialogueTrack), Number(pc.videoAudioTrack)]);
  const resolve = (want, fallback) => {
    const wanted = want === null || want === "" || !Number.isFinite(Number(want)) ? fallback : Number(want);
    const t = Math.min(Math.max(0, wanted), Math.max(0, audioTracks - 1));
    return taken.has(t) ? null : t;
  };
  const tracks = { music: resolve(pc.musicTrack, 2), sound: resolve(pc.soundTrack, 3) };
  // Where somebody speaks: music drops there, and a song drops so far that its words are gone.
  const songDepth = sc.duckSong == null ? 24 : Math.max(0, Number(sc.duckSong) || 0);
  const anySong = songDepth > 0 && cuesOf(project).some((c) => c.kind === "music" && c.audio && c.audio.sung && !c.muted);
  const anyGaps = cuesOf(project).some((c) => stemMode(c) === "gaps" && !c.muted);
  const windows = sc.duckMusic > 0 || anySong || anyGaps ? dialogueWindows(project, config, spans) : [];
  const level = (cue) => Math.min(0, (Number(cue.kind === "music" ? sc.musicLevel : cue.kind === "ambience" ? sc.ambienceLevel : sc.effectsLevel) || 0) + (Number(cue.gain) || 0));

  const groups = { music: [], sound: [] };
  for (const cue of cuesOf(project)) {
    if (cue.kind === "music" || !cue.audio || cue.muted || cue.cutMuted) continue;
    const span = cueSpan(cue, spans);
    if (!span) continue;
    groups.sound.push({ cue, start: round3(span.start), end: round3(span.end), raw: extOf(cue.audio.file) !== "wav" });
  }
  // Music. A cue that takes over from another comes in on its downbeat where its beat is known (the
  // outgoing cue is faded over its last beat), and in a crossfade where it is not. Inside a cue, the
  // take is started at the point, and played at the speed, that puts its beats on the hits.
  const clock = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, "0")}`;
  const name = (cue) => `“${cue.title || "Music"}”`;
  const layout = musicLayout(project, spans, (c) => !!c.audio);
  for (const [i, it] of layout.entries()) {
    const cue = it.cue, raw = rawOf(cue);
    const beat = raw ? null : beatOf(cue.audio, sc);
    const next = it.joinNext ? layout[i + 1] : null;
    const nextBeat = next && !rawOf(next.cue) ? beatOf(next.cue.audio, sc) : null;
    const lead = it.joinPrev ? Math.min(it.start, beat ? 0.04 : 0.75) : 0;
    const tail = next ? (nextBeat ? 0.2 : 0.75) : 0;
    const item = { cue, raw, start: round3(it.start - lead), end: round3(it.end + tail) };
    if (it.joinPrev) item.fadeIn = beat ? 0.04 : 1.5;
    if (next) item.fadeOut = nextBeat ? Math.min(0.7, 0.2 + (beat ? 60 / beat.bpm : 0.4)) : 1.5;
    // Where in the take the cue starts: a song of the user's own may be begun part way in.
    const from = Math.max(0, Number(cue.from) || 0);
    if (from && raw) out.warnings.push(`${name(cue)} starts at the beginning of its file, not ${from.toFixed(1)}s in: only WAV and FLAC files can be started part way. Add it again as a WAV.`);
    else if (from && !beat) item.skip = round3(from);
    if (beat && !raw) {
      const targets = [];
      if (it.joinPrev) targets.push({ t: lead, bar: true, w: 4, what: "start" });
      for (const h of it.hits) targets.push({ t: lead + h - it.start, bar: false, w: 1, what: "hit", at: h });
      if (next) targets.push({ t: lead + it.end - it.start, bar: false, w: 2, what: "end", at: it.end });
      if (targets.length) {
        // From a point part way in: the beats are counted from there, and the take starts at most a bar later.
        const fit = alignBeats(from ? { ...beat, first: beat.first - from, down: beat.down - from } : beat, targets, clamp(Number(sc.maxStretch) || 0, 0, 3) / 100);
        if (from + fit.skip > 0.0005) item.skip = round3(from + fit.skip);
        if (fit.speed !== 1) item.speed = fit.speed;
        const said = [];
        if (it.joinPrev) said.push(`comes in on its downbeat at ${clock(it.start)}`);
        targets.forEach((g, k) => { if (g.what !== "start") said.push(`${g.what === "hit" ? "a beat falls" : "its last beat falls"} ${Math.round(fit.off[k] * 1000)} ms from ${g.what === "hit" ? "the hit" : "the change"} at ${clock(g.at)}`); });
        if (fit.speed !== 1) said.push(`played ${Math.abs((fit.speed - 1) * 100).toFixed(2).replace(/0$/, "")}% ${fit.speed > 1 ? "faster" : "slower"} to fit`);
        out.notes.push(`${name(cue)} (${beat.bpm.toFixed(1)} bpm) ${said.join("; ")}.`);
      } else if (from) item.skip = round3(from);
    } else if (it.joinPrev) {
      out.notes.push(`${name(cue)} takes over at ${clock(it.start)} in a crossfade: ${raw ? "its take is not a WAV file" : "no steady beat was found in its take"}.`);
    }
    groups.music.push(item);
  }
  // The editor's own clips stay: a group goes to its track unless something of theirs lies where it would go.
  const covers = (t, it) => busy.some((b) => b.track === t && it.start < b.end - 0.01 && it.end > b.start + 0.01);
  const clear = (t, list) => !list.some((it) => covers(t, it));
  const choose = (wanted, list, avoid) => {
    if (wanted == null || !busy.length || clear(wanted, list)) return wanted;
    const free = [];
    for (let t = 0; t < (audioTracks < 99 ? audioTracks : 0); t++) if (t !== wanted && !taken.has(t) && clear(t, list)) free.push(t);
    const rank = (t) => (t === avoid ? 4 : 0) + (busy.some((b) => b.track === t) ? 2 : 0) + (t < wanted ? 1 : 0);
    free.sort((a, b) => rank(a) - rank(b) || a - b);
    return free.length ? free[0] : wanted;
  };
  tracks.music = choose(tracks.music, groups.music, null);
  tracks.sound = choose(tracks.sound, groups.sound, tracks.music);
  const items = [];
  let noTrack = 0, covered = 0;
  for (const g of ["music", "sound"]) {
    for (const it of groups[g]) {
      if (tracks[g] == null) noTrack++;
      else if (covers(tracks[g], it)) covered++;
      else items.push({ ...it, track: tracks[g] });
    }
  }
  if (covered) out.warnings.push(`${covered} score clip(s) were not placed: your own clips lie where they would go, and no other audio track is free there. Add an audio track to the sequence (right-click a track header → Add Track), read the cut and fill again.`);
  if (noTrack) out.warnings.push(`${noTrack} score clip(s) were not placed: the sequence has no audio track free for them above the dialogue on A${Number(pc.dialogueTrack) + 1}. Add an audio track to the sequence (right-click a track header → Add Track) and sync again.`);

  // A split song: its instrumental plays as instrumental music does, and its vocals (in "gaps") are gone
  // while somebody speaks. Both are brought to the level the whole song would have (its peak), so the
  // balance between them stays as it was made.
  const vocalDepth = Math.max(songDepth, sc.duckVocals == null ? 60 : Number(sc.duckVocals) || 0);
  const parts = (it, origin) => {
    const mode = stemMode(it.cue);
    if (!mode) return [member(it, origin)];
    const st = it.cue.audio.stems;
    const inst = { ...member(it, origin, false), file: st.instrumental, ...(Number(st.peak) > 0 ? { peak: st.peak } : {}) };
    if (mode === "off") return [inst];
    const voc = { ...inst, file: st.vocals };
    delete voc.duck;
    const near = windows.filter((w) => w[1] > it.start - 1 && w[0] < it.end + 1).map(([a, b]) => [Math.round((a - origin - 0.3) * 100) / 100, Math.round((b - origin + 0.3) * 100) / 100]);
    if (near.length) voc.duck = { windows: near, depth: vocalDepth, attack: 0.35, release: 0.8 };
    return [inst, voc];
  };
  const member = (it, origin, asIs = true) => {
    const cue = it.cue, len = round3(it.end - it.start);
    const m = { file: cue.audio.file, offset: round3(it.start - origin), duration: len, level: level(cue), loop: cue.kind === "ambience" };
    // The cue's volume moves, at their moments in this mix.
    const rides = (cue.kind === "sfx" ? [] : cue.rides || []).map((r) => { const sp = spans.get(r.shot); return sp ? [round3(sp.start + (Number(r.at) || 0) - origin), clamp(Number(r.db) || 0, -40, 12), clamp(Number(r.over) || 1, 0.05, 20)] : null; })
      .filter((r) => r && r[0] > m.offset - 30 && r[0] < m.offset + len).sort((a, b) => a[0] - b[0]);
    if (rides.length) m.rides = rides;
    if (cue.kind === "music") {
      m.fadeIn = it.fadeIn != null ? it.fadeIn : it.start < 0.05 ? 0.05 : Number(sc.musicFadeIn) || 0;
      m.fadeOut = it.fadeOut != null ? it.fadeOut : Number(sc.musicFadeOut) || 0;
      if (it.skip) m.skip = it.skip;
      if (it.speed) m.speed = it.speed;
      const near = windows.filter((w) => w[1] > it.start - 1 && w[0] < it.end + 1).map((w) => [Math.round((w[0] - origin) * 100) / 100, Math.round((w[1] - origin) * 100) / 100]);
      // A song gives way a little earlier and comes back a little later than an instrumental piece: no word is left under a line.
      const sung = asIs && !!(cue.audio && cue.audio.sung);
      const depth = sung ? Math.max(songDepth, Number(sc.duckMusic) || 0) : Number(sc.duckMusic) || 0;
      if (near.length && depth > 0) m.duck = sung ? { windows: near.map(([a, b]) => [Math.round((a - 0.25) * 100) / 100, Math.round((b + 0.25) * 100) / 100]), depth, attack: 0.45, release: 0.9 } : { windows: near, depth, attack: 0.3, release: 0.6 };
    } else if (cue.kind === "ambience") { m.fadeIn = 0.6; m.fadeOut = 1; }
    else { m.fadeIn = 0.01; m.fadeOut = Math.min(0.3, len / 4); }
    return m;
  };
  const mixed = (cluster) => {
    const members = cluster.items.flatMap((it) => parts(it, cluster.start));
    const key = hash(JSON.stringify([MIX_VERSION, RATE, members]));
    const first = cluster.items[0].cue;
    return {
      kind: "audio", score: true, file: `score/mix/${slug(first.title || KINDS[first.kind].file, 20) || "mix"}_${key}.wav`,
      start: cluster.start, duration: round3(cluster.end - cluster.start), track: cluster.track, cues: cluster.items.map((it) => it.cue.id), members,
    };
  };
  for (const track of [...new Set(items.map((i) => i.track))].sort((a, b) => a - b)) {
    let cluster = null;
    for (const it of items.filter((i) => i.track === track).sort((a, b) => a.start - b.start)) {
      if (it.raw) { // not a WAV (a custom workflow saved MP3 or Opus): placed as it is
        out.clips.push({ kind: "audio", score: true, raw: true, file: it.cue.audio.file, start: it.start, duration: round3(it.end - it.start), track, cues: [it.cue.id] });
        continue;
      }
      if (cluster && it.start < cluster.end - 0.01) {
        cluster.items.push(it);
        cluster.end = Math.max(cluster.end, it.end);
      } else {
        if (cluster) out.clips.push(mixed(cluster));
        cluster = { track, start: it.start, end: it.end, items: [it] };
      }
    }
    if (cluster) out.clips.push(mixed(cluster));
  }
  out.clips.sort((a, b) => a.track - b.track || a.start - b.start);
  return out;
}

/** Make the mixes of a plan that are not on disk yet. Returns the clips that are ready to place. */
async function bakeScore(clips, io, log = () => {}) {
  const decoded = new Map();
  const ready = [];
  for (const clip of clips) {
    if (clip.raw) { ready.push(clip); continue; }
    try {
      if (!(io.exists && (await io.exists(clip.file)))) {
        const members = [];
        for (const m of clip.members) {
          if (!decoded.has(m.file)) decoded.set(m.file, A.decodeAudio(await io.readBytes(m.file)));
          const audio = decoded.get(m.file);
          if (!audio) throw new Error(`${m.file} is not a WAV or FLAC file`);
          members.push({ ...m, audio });
        }
        const mix = A.renderMix({ seconds: clip.duration, sampleRate: RATE, members });
        await io.writeBytes(clip.file, A.encodeWav(mix, RATE, 24));
      }
      ready.push(clip);
    } catch (e) {
      log(`⚠ A score clip at ${clip.start.toFixed(1)}s was not prepared: ${e.message}`);
    }
  }
  return ready;
}

/** The score's clips for a newly built sequence, mixed and ready to import. */
async function prepareScore({ project, config, io, audioTracks, log = () => {} }) {
  if (!cuesOf(project).length) return [];
  await ensureBeats(project, io);
  const plan = planScore(project, config, { audioTracks, mode: "new" });
  for (const w of plan.warnings) log(`⚠ ${w}`);
  for (const n of plan.notes) log(`Music: ${n}`);
  const clips = await bakeScore(plan.clips, io, log);
  ensureScore(project).placed = clips.map(record);
  return clips;
}

const sameClip = (a, b) => a.track === b.track && Math.abs(a.start - b.start) < 0.05 && norm(a.file) === norm(b.file);

/**
 * How the score in the locked sequence differs from what it should be now.
 * Returns { ops: [clips to place], removals: [{ track, start }], warnings, done(failed) }.
 */
function planScoreFill(project, config, { audioTracks, busy } = {}) {
  const score = project.score;
  const none = { ops: [], removals: [], warnings: [], done() {} };
  if (!project.cut || !score) return none;
  const had = score.inCut || [];
  if (!cuesOf(project).length && !had.length) return none;
  const plan = planScore(project, config, { audioTracks: audioTracks || score.cutTracks || 99, mode: "cut", busy: busy || score.cutBusy || [] });
  return {
    ops: plan.clips.filter((c) => !had.some((h) => sameClip(h, c))),
    removals: had.filter((h) => !plan.clips.some((c) => sameClip(h, c))).map((h) => ({ track: h.track, start: h.start })),
    warnings: plan.warnings,
    notes: plan.notes,
    done(failed = []) { score.inCut = plan.clips.filter((c) => !failed.includes(c)).map(record); },
  };
}

/** planScoreFill with its mixes made. The ops are plain audio clips for the Premiere bridge. */
async function prepareScoreFill({ project, config, io, audioTracks, items, log = () => {} }) {
  await ensureBeats(project, io);
  const fill = planScoreFill(project, config, { audioTracks, busy: items ? foreignAudio(io, items) : undefined });
  for (const w of fill.warnings) log(`⚠ ${w}`);
  if (fill.ops.length) for (const n of fill.notes || []) log(`Music: ${n}`);
  const ready = await bakeScore(fill.ops, io, log);
  const failed = fill.ops.filter((c) => !ready.includes(c));
  return { ops: ready, removals: fill.removals, done: () => fill.done(failed) };
}

/** Audio in a sequence that is not the score's: [{ track, start, end }]. `items` as a sequence is read. */
function foreignAudio(io, items) {
  const root = `${norm(io.abs("score"))}/`;
  return (items || []).filter((i) => i.kind === "audio" && !norm(i.path).startsWith(root)).map((i) => ({ track: i.track, start: round3(i.start), end: round3(i.end) }));
}

/**
 * Reading a cut: note which score clips the sequence holds, follow clips the editor moved (a cue
 * that has a clip of its own starts where its clip was put), and stop placing cues whose clip the
 * editor took out of the sequence the score was last built into.
 * `read` = { name, guid, audioTracks, items: [{ kind, track, path, start, end }] }
 */
function adoptCut(project, io, read) {
  const score = project.score;
  const report = { clips: 0, moved: 0, removed: 0 };
  if (!score) return report;
  const root = `${norm(io.abs("score"))}/`;
  const known = [...(score.placed || []), ...(score.inCut || [])];
  const found = [];
  for (const item of read.items || []) {
    if (item.kind !== "audio") continue;
    const path = String(item.path || "").replace(/\\/g, "/");
    if (!path.toLowerCase().startsWith(root)) continue;
    const rel = `score/${path.slice(root.length)}`;
    const k = known.find((x) => norm(x.file) === norm(rel));
    found.push({ file: k ? k.file : rel, start: round3(item.start), duration: round3(item.end - item.start), track: item.track, cues: k ? k.cues : [] });
  }
  for (const cue of cuesOf(project)) cue.cutMuted = false;
  const cueById = (id) => cuesOf(project).find((c) => c.id === id);
  const shots = project.shots || [];
  for (const f of found) {
    if (f.cues.length !== 1) continue;
    const cue = cueById(f.cues[0]);
    let anchor = cue && shots.find((s) => s.id === cue.shot);
    if (!cue || !anchor || !anchor.cut) continue;
    if (Math.abs(f.start - (anchor.cut.start + (Number(cue.at) || 0))) < 0.04) continue;
    if (f.start < anchor.cut.start - 0.001) anchor = shots.find((s) => s.cut && f.start >= s.cut.start - 0.001 && f.start < s.cut.start + s.cut.duration);
    if (!anchor) continue;
    cue.shot = anchor.id;
    cue.at = round3(Math.max(0, f.start - anchor.cut.start));
    report.moved++;
  }
  // Only for the sequence the score was last built into: in any other one, a clip that is not there was never there.
  const sameSequence = score.placedIn && (score.placedIn === read.guid || score.placedIn === read.name);
  if (sameSequence && found.length) {
    for (const k of score.placed || []) {
      if (k.cues.length !== 1 || found.some((f) => norm(f.file) === norm(k.file))) continue;
      const cue = cueById(k.cues[0]);
      if (cue && !cue.cutMuted) { cue.cutMuted = true; report.removed++; }
    }
  }
  score.inCut = found;
  score.cutBusy = foreignAudio(io, read.items);
  if (read.audioTracks) score.cutTracks = read.audioTracks;
  report.clips = found.length;
  return report;
}

/** Forget what the locked cut held. */
function clearCut(project) {
  if (!project.score) return;
  delete project.score.inCut;
  delete project.score.cutTracks;
  delete project.score.cutBusy;
  for (const cue of cuesOf(project)) cue.cutMuted = false;
}

module.exports = {
  KINDS, KEYS, RATE, SCORE_SYSTEM, LYRICS_SYSTEM, cuesOf, ensureScore, newCue, normalKey, lyricsOf, buildLyricsPrompt, writeLyrics, songGaps, spokenShare,
  buildSpotPrompt, applySpotting, spotScore,
  shotSpans, cueSpan, musicLayout, neededSeconds, renderSeconds, fitTempo, alignBeats, beatOf, ensureBeats, cueKey, cueStatus, pendingCues, generateCue, addOwnCueAudio,
  stemMode, measureBeat, MIX_SYSTEM, buildMixPrompt, applyMix, mixScore,
  BEAT_CONFIDENCE,
  dialogueWindows, planScore, bakeScore, prepareScore, planScoreFill, prepareScoreFill, foreignAudio, adoptCut, clearCut,
};
