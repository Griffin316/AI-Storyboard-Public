/* Music video mode: a song of the user's own becomes the film. Its vocals are isolated (lib/score.js stems,
 * UVR's models), the song is cut into shots (on its bars, at the gaps in the singing, no longer than a
 * video clip can be), and each shot where the singer sings is animated voice-driven from that stretch of the
 * vocals, so the mouth follows the singing. The whole song plays under the film as its soundtrack.
 *
 * project.musicVideo = { on, cue (the soundtrack cue's id), singer, from, to (0 = the song's end), target
 *   (seconds a shot aims at), drive ("vocals" | "song": what drives the mouths), lyrics, look }
 * shot.mv = { start, end (seconds of the song), sings (the singer sings in it), words (optional) } */

const { getProvider } = require("./providers.js");
const { extractJson } = require("./breakdown.js");
const { newShot } = require("./breakdown.js");
const { pcmToWav } = require("./util.js");

const clean = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();
const round3 = (v) => Math.round(v * 1000) / 1000;
const clock = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

function ensureMusicVideo(project) {
  if (!project.musicVideo || typeof project.musicVideo !== "object") project.musicVideo = {};
  const mv = project.musicVideo;
  if (mv.target == null) mv.target = 4;
  if (!mv.drive) mv.drive = "vocals";
  return mv;
}

/** The soundtrack cue of the music video, or null. */
function songCue(project) {
  const mv = project.musicVideo;
  if (!mv || !mv.cue) return null;
  const cues = (project.score && project.score.cues) || [];
  return cues.find((c) => c.id === mv.cue) || null;
}

/** The file the singing mouths follow: the isolated vocals (when there are), else the whole song. */
function driveFile(project) {
  const cue = songCue(project);
  const take = cue && cue.audio;
  if (!take) return "";
  const mv = project.musicVideo || {};
  return mv.drive !== "song" && take.stems && take.stems.vocals ? take.stems.vocals : take.file;
}

/**
 * How loud the singing is through the song: { rate (frames a second), rms: Float32Array, loud } from decoded
 * audio ({ sampleRate, channels }). `loud` is the level above which the singer counts as singing.
 */
function vocalEnvelope(audio, rate = 20) {
  const ch = audio.channels, n = ch[0].length, sr = audio.sampleRate;
  const hop = Math.max(1, Math.round(sr / rate)), frames = Math.ceil(n / hop);
  const rms = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0, cnt = 0;
    for (let i = f * hop, end = Math.min(n, i + hop); i < end; i += 2) {
      let x = 0;
      for (let c = 0; c < ch.length; c++) x += ch[c][i];
      x /= ch.length;
      sum += x * x; cnt++;
    }
    rms[f] = cnt ? Math.sqrt(sum / cnt) : 0;
  }
  const sorted = Array.from(rms).sort((a, b) => a - b);
  const p95 = sorted[Math.floor(sorted.length * 0.95)] || 0;
  return { rate, rms, loud: Math.max(0.01, p95 * 0.18) };
}

/** How much of [a, b] the singer sings in (0..1). */
function sungShare(env, a, b) {
  if (!env) return 1;
  const i0 = Math.max(0, Math.floor(a * env.rate)), i1 = Math.min(env.rms.length, Math.ceil(b * env.rate));
  if (i1 <= i0) return 0;
  let on = 0;
  for (let i = i0; i < i1; i++) if (env.rms[i] > env.loud) on++;
  return on / (i1 - i0);
}

/**
 * Cut [from, to] of a song into shots: each about `target` seconds and never over `max`, cut on the song's bars
 * (half bars) when its beat is known, and where the singer is not singing when it can. Starts and ends lie on
 * whole frames, so the pictures stay in step with the song. Returns [{ start, end, sings }].
 */
function splitSong({ from = 0, to, beat = null, env = null, target = 4, max = 10, fps = 24 }) {
  const snap = (t) => Math.round(t * fps) / fps;
  const want = Math.max(1, Math.min(Number(target) || 4, max));
  const step = beat && beat.bpm > 0 ? 120 / beat.bpm : 0.5; // half a bar (two beats), or half a second
  const base = beat && beat.bpm > 0 ? (Number(beat.down) || 0) : 0;
  const voiced = (t) => (env ? sungShare(env, t - 0.12, t + 0.12) > 0.5 : false);
  const out = [];
  let cur = snap(from);
  const end = snap(to);
  for (let guard = 0; end - cur > 1 / fps && guard < 2000; guard++) {
    const left = end - cur;
    if (left <= Math.min(max, want * 1.5)) { out.push([cur, end]); break; }
    const lo = cur + Math.max(1, want * 0.6), hi = Math.min(cur + max, cur + want * 1.6, end - 1);
    let best = null, cost = Infinity;
    if (hi >= lo) {
      for (let t = base + Math.ceil((lo - base) / step) * step; t <= hi + 1e-9; t += step) {
        const c = Math.abs(t - (cur + want)) / want + (voiced(t) ? 0.6 : 0);
        if (c < cost) { cost = c; best = t; }
      }
    }
    let next = snap(best != null ? best : Math.min(cur + want, end));
    if (next <= cur) next = snap(Math.min(cur + want, end));
    out.push([cur, next]);
    cur = next;
  }
  return out.map(([a, b]) => ({ start: round3(a), end: round3(b), sings: sungShare(env, a, b) > 0.2 }));
}

/** One mono 24 kHz WAV of `seconds` of the song from `start` (the stretch a shot's mouths follow). */
function songStretch(audio, start, seconds, rate = 24000) {
  const ch = audio.channels, sr = audio.sampleRate, n = Math.max(1, Math.round(seconds * rate));
  const pcm = new Uint8Array(n * 2), v = new DataView(pcm.buffer);
  for (let i = 0; i < n; i++) {
    const pos = (start + i / rate) * sr, i0 = Math.floor(pos), f = pos - i0;
    let x = 0;
    if (i0 >= 0 && i0 < ch[0].length) {
      for (let c = 0; c < ch.length; c++) { const a = ch[c][i0], b = i0 + 1 < ch[c].length ? ch[c][i0 + 1] : a; x += a + (b - a) * f; }
      x /= ch.length;
    }
    v.setInt16(i * 2, Math.round(Math.max(-1, Math.min(1, x)) * 32767), true);
  }
  return pcmToWav(pcm, rate);
}

/**
 * The shots of the music video, cut from the song: new shots (the film's shots are replaced) with their
 * stretch of the song, the singer in the ones they sing in. Returns the shots.
 */
function songShots(project, config, { duration, beat = null, env = null, max = 10, fps = 24 }) {
  const mv = ensureMusicVideo(project);
  const from = Math.max(0, Number(mv.from) || 0), to = Number(mv.to) > from ? Math.min(Number(mv.to), duration) : duration;
  const parts = splitSong({ from, to, beat, env, target: mv.target, max, fps });
  const singer = clean(mv.singer) || "Singer";
  return parts.map((p, i) => {
    const s = newShot(`${i + 1}. ${clock(p.start)}–${clock(p.end)}`);
    s.duration = round3(p.end - p.start);
    s.mv = { start: p.start, end: p.end, sings: p.sings };
    s.characters = p.sings ? [singer] : [];
    s.description = p.sings ? `${singer} sings.` : "";
    s.imagePrompt = s.description;
    if (!p.sings) s.nobody = false;
    return s;
  });
}

const MV_SYSTEM = `You direct a music video. The song is the director's own; its shots are already cut to the music, each with its time in the song and whether the singer sings in it. You write what each shot shows.

- Shots where the singer sings are performance: the singer singing, the camera close enough to see the mouth (a close-up or a medium shot), facing the camera or three-quarters, in one of a few recurring places. Vary the framing from shot to shot.
- Shots without singing carry the story and the mood of the song: the world of the song, other people, details, wide shots, the singer not singing. Follow what the lyrics say, when they are given, and the order of the song: verses tell, choruses lift, the end resolves.
- Use three to six places for the whole video, and come back to them: a music video holds together through its places and its light.
- For each shot: "title" (a few words), "location" (a place name, the same name each time it comes back), "time" (Day, Night, Dusk…), "characters" (who is seen; the singer, by the name given, in every shot they sing in), "description" (one or two sentences: what is seen, composition and light), "motion" (how the people and the camera move, in one sentence; slow, smooth moves).
- "look": one sentence on the style of the whole video (the medium, colours, light).

Answer with JSON only: {"look":"","shots":[{"shot":1,"title":"","location":"","time":"","characters":[],"description":"","motion":""}]}`;

function buildMvPrompt(project, config) {
  const mv = ensureMusicVideo(project);
  const cue = songCue(project);
  const singer = clean(mv.singer) || "Singer";
  return [
    `Song: ${clean((cue && (cue.title || (cue.audio && cue.audio.name))) || project.title) || "Untitled"}. The singer: ${singer}.`,
    mv.look ? `The look the director wants: ${clean(mv.look)}` : "",
    clean(mv.lyrics) ? `Lyrics:\n${String(mv.lyrics).trim().slice(0, 4000)}` : "No lyrics are given: write from the singer and the shape of the song.",
    `Shots:\n${(project.shots || []).filter((s) => s.mv).map((s, i) => `${i + 1}. ${clock(s.mv.start)}–${clock(s.mv.end)} (${(s.mv.end - s.mv.start).toFixed(1)}s) ${s.mv.sings ? "the singer sings" : "no singing"}${s.mv.words ? ` | words: ${clean(s.mv.words)}` : ""}`).join("\n")}`,
  ].filter(Boolean).join("\n\n");
}

/** Have the text model write what each shot shows. Returns how many shots it wrote. */
async function writeVisuals({ project, config, ctx }) {
  const shots = (project.shots || []).filter((s) => s.mv);
  if (!shots.length) throw new Error("Cut the song into shots first");
  const mv = ensureMusicVideo(project);
  const singer = clean(mv.singer) || "Singer";
  const json = extractJson(await getProvider(config, "llm").run({ system: MV_SYSTEM, prompt: buildMvPrompt(project, config), json: true }, ctx));
  let n = 0;
  for (const it of json && Array.isArray(json.shots) ? json.shots : []) {
    const shot = shots[Math.round(Number(it && it.shot)) - 1];
    if (!shot) continue;
    if (clean(it.title)) shot.title = clean(it.title).slice(0, 60);
    if (clean(it.location)) shot.location = clean(it.location).slice(0, 60);
    if (clean(it.time)) shot.time = clean(it.time).slice(0, 30);
    let who = Array.isArray(it.characters) ? it.characters.map(clean).filter(Boolean).slice(0, 4) : [];
    if (shot.mv.sings && !who.some((w) => w.toLowerCase() === singer.toLowerCase())) who = [singer, ...who];
    shot.characters = who;
    if (clean(it.description)) { shot.description = clean(it.description).slice(0, 600); shot.imagePrompt = shot.description; }
    if (clean(it.motion)) shot.motionPrompt = clean(it.motion).slice(0, 400);
    n++;
  }
  if (clean(json && json.look) && !clean(project.look)) project.look = clean(json.look).slice(0, 300);
  return n;
}

module.exports = { ensureMusicVideo, songCue, driveFile, vocalEnvelope, sungShare, splitSong, songStretch, songShots, MV_SYSTEM, buildMvPrompt, writeVisuals };
