/* Assistant tools: what the "Tell the assistant…" command bar can do.
 *
 * createTools(app) where app = {
 *   project(), config(), save(), log(msg),
 *   confirm(message) -> Promise<boolean>        // costly actions ask first unless auto-approved
 *   generate(kind, items) -> Promise<{done, failed, errors}>   kind: tts | image | video
 *   generateSheets(list, entities) -> Promise<{done, failed, errors}>
 *   syncAnimatic() -> Promise<string>
 *   breakdown(method, mode) -> Promise<string>
 * }
 * Shots are referred to by their 1-based number in the current order. */

const P = require("./pipeline.js");
const D = require("./design.js");
const { newShot, newLine, NARRATOR } = require("./breakdown.js");
const { DEFAULT_CONFIG } = require("./config.js");
const { getProvider } = require("./providers.js");
const Publish = require("./publish.js");
const Score = require("./score.js");
const Cuts = require("./cuts.js");

const LISTS = { character: "cast", location: "locations" };
const SHOT_FIELDS = ["title", "characters", "location", "time", "framing", "action", "imagePrompt", "motionPrompt", "duration", "seed", "videoMode"];
const TRAIT_KEYS = [...new Set([...D.CHARACTER_TRAITS, ...D.LOCATION_TRAITS].map(([k]) => k))];

/* ---------- JSON-schema helpers (kept to the subset Gemini accepts) ---------- */
const str = (description) => ({ type: "string", description });
const num = (description) => ({ type: "number", description });
const int = (description) => ({ type: "integer", description });
const bool = (description) => ({ type: "boolean", description });
const arr = (items, description) => ({ type: "array", items, description });
const obj = (properties, required = [], description) => ({ type: "object", properties, ...(required.length ? { required } : {}), ...(description ? { description } : {}) });
const shotsArg = arr(int("shot number"), "Shot numbers (1-based). Omit for all shots.");
const lineSchema = obj({ speaker: str("Speaker name (Narrator for narration)"), text: str("Exact words"), direction: str("Delivery note, e.g. whispering"), voice: str("Voice override (usually omit)") }, ["speaker", "text"]);
const shotProps = {
  title: str("Short title"),
  characters: arr(str("name"), "Characters visible in frame (not the narrator)"),
  location: str("Location name (reuse existing names exactly)"),
  time: str("Time of day, e.g. Night"),
  framing: str("Shot size and camera, e.g. close-up, slow push-in"),
  action: str("What happens in the shot"),
  imagePrompt: str("Prompt for the still image"),
  motionPrompt: str("Prompt for the image-to-video motion"),
  duration: num("Minimum seconds on screen"),
  seed: int("Generation seed"),
  videoMode: { type: "string", enum: ["auto", "lipsync", "motion"], description: "How the shot is animated: lipsync = voice-driven (its voice track drives the performance), motion = from the motion prompt only, auto = voice-driven when a visible character speaks" },
};

/* ---------- views ---------- */

function shotSummary(project, shot, config, full = false) {
  const i = project.shots.indexOf(shot) + 1;
  const issues = P.shotIssues(project, shot, config).filter((x) => x.level === "warn").map((x) => x.msg);
  const out = {
    shot: i, title: shot.title,
    who: shot.characters, where: shot.location, when: shot.time, framing: shot.framing,
    action: full ? shot.description : String(shot.description || "").slice(0, 160),
    seconds: Math.round(P.shotLength(shot, config) * 10) / 10,
    lines: shot.lines.map((l) => ({ speaker: l.speaker, text: full ? l.text : l.text.slice(0, 120), ...(full && l.direction ? { direction: l.direction } : {}), voice: l.audio ? P.lineStatus(project, l, config) : "none" })),
    image: shot.image ? `v${shot.image.version}${P.imageStatus(project, shot, config) === "stale" ? " (outdated)" : ""} of ${P.takesOf(shot, "image").length} take(s)` : "none",
    video: shot.video ? `v${shot.video.version}${(() => { const v = P.videoStatus(project, shot, config); return v.status === "stale" ? ` (outdated: ${v.reason})` : ""; })()} of ${P.takesOf(shot, "video").length} take(s)` : "none",
    videoMode: P.videoMode(project, shot, config),
  };
  if (shot.cut) out.lockedCut = { start: Math.round(shot.cut.start * 100) / 100, seconds: Math.round(shot.cut.duration * 100) / 100 };
  if (shot.cutMissing) out.notInLockedCut = true;
  if (full) Object.assign(out, { imagePrompt: shot.imagePrompt, motionPrompt: shot.motionPrompt, duration: shot.duration, seed: shot.seed });
  if (issues.length) out.warnings = issues;
  return out;
}

function overview(project, config) {
  const total = project.shots.reduce((t, s) => t + Math.max(P.shotLength(s, config), s.video?.duration || 0), 0);
  const lines = project.shots.flatMap((s) => s.lines.filter((l) => l.text.trim()));
  const lim = P.videoLimits(config);
  return {
    title: project.title,
    shots: project.shots.length,
    runtimeSeconds: Math.round(total),
    voiced: `${lines.filter((l) => l.audio).length}/${lines.length} lines`,
    stills: project.shots.filter((s) => s.image).length,
    videos: project.shots.filter((s) => s.video).length,
    look: D.lookOf(project, config),
    // "(sheet)": it has a reference picture in the look above.
    characters: project.cast.map((c) => `${c.name}${D.hasSheet(c, D.lookTag(D.lookOf(project, config))) ? " (sheet)" : ""}`),
    locations: project.locations.map((c) => `${c.name}${D.hasSheet(c, D.lookTag(D.lookOf(project, config))) ? " (sheet)" : ""}`),
    providers: { tts: config.tts.provider, image: config.image.provider, video: config.video.provider, llm: config.llm.provider },
    limits: { clipSeconds: `${lim.min}-${lim.max}`, maxRefImages: D.maxRefs(config), ttsMaxChars: getProvider(config, "tts").cfg.maxChars },
    hasScript: !!String(project.script || "").trim(),
    lockedCut: project.cut ? project.cut.name : null,
    rendersInProgress: (project.pendingJobs || []).length,
    shotsWithWarnings: project.shots.map((s, i) => (P.shotIssues(project, s, config).some((x) => x.level === "warn") ? i + 1 : 0)).filter(Boolean),
  };
}

function systemPrompt(project, config, selection = []) {
  return `You are the assistant inside "AI Storyboard", a Premiere Pro panel that turns a story script into an AI-generated film.
Workflow: PLAN (script → labelled shots → placeholder animatic in Premiere) → VOICE (TTS per dialogue line; the animatic re-times to it) → DESIGN (character & location sheets used as image references) → EDIT (the user cuts the animatic in Premiere; read_cut locks shot lengths, order and line timing to that edit) → FILL (image takes, then video takes; the user or you pick the best with select_take; fill_cut drops the selected takes into the locked sequence in place).
Every generation adds a take and selects it; older takes stay available. Shots where a visible character speaks are voice-driven (videoMode auto): the video is generated to fit their voice track, so voices come before video. Other shots are animated from the motion prompt alone.

You act by calling tools. Guidelines:
- Look before changing: use list_shots / get_shot / list_entities when you need details. Shots are numbered 1..N in the current order; numbers change after add/delete/move/fit, so list again after structural edits.
- Do exactly what was asked, with minimal edits. Never rewrite dialogue unless asked. Keep location names consistent with existing ones.
- "The selected shot", "this shot", "these" mean the shots selected in Premiere's timeline: ${selection.length ? `currently shot(s) ${selection.join(", ")}` : "none are selected right now, so ask which shot"}.
- generate_*, animate_shots, sync_animatic and fill_cut cost money or time and touch Premiere. Call them only when the user asks to generate/render/redo/sync/fill something. The app asks the user to approve; if a tool reports it was declined, stop and say so.
- The look of the film (live action, cartoon, claymation, a painter's style...) is one sentence set with set_look. Never try to restyle a film by rewriting character or shot descriptions, and "image.stylePrompt" is only the default for stories without a look of their own. A new look is a new version of the film: everything made so far is kept and can be shown again. After set_look nothing is redrawn yet; when the user asked for the film in that look, call make_film, which makes the reference pictures of the new look, the pictures, the video and a new sequence.
- What is trending (the popular videos, their tags, what people search for) is shown on the Script tab (Ideas, Trends) and read by find_ideas.
- Before there is a story: find_ideas proposes five films (it reads what is popular and searched for on YouTube now), use_idea writes the script of the one the user picks. After the film: make_short cuts its vertical Short.
- After you redraw a picture to fix something the user pointed out, look_at the new picture before you answer, and say plainly whether it is fixed. If it is not, change what the shot says (the staging, the director's note) and draw it once more, or log_issue with fixNow so the picture check corrects it. Never ask the user to check a picture you can look at yourself.
- When the user talks about one shot (or a few), pass those shot numbers to every tool that takes shots. A generate_/animate_ call without shots works on the whole film: only for "make everything that is missing", and it asks the user first.
- Make only what the user asked for. Adding a character: generate_sheets with that character's name (it makes only what is missing). Redo (newVersion, regenerate) only what the user named, never the whole cast or film; asking to redo several things that exist asks the user even with auto-approve on.
- Pictures: you can see them. Pictures the user sends come with their message, numbered ("[picture 1: chat/…]"). look_at shows you shots' pictures, takes, reference portraits and location views; look before you say what is in a picture or fix it. use_picture makes a sent picture a reference of a character, a location or a shot. A problem the user shows you in a picture can be logged with log_issue (and fixed with fixNow).
- The score (Score tab) is a list of cues: music, ambience and sound effects, each over a run of shots. list_cues shows them by number; add_cue, update_cue (the shots it covers, what it sounds like, tempo, key, volume, words) and delete_cues change them; spot_score has the text model write the whole score from the shots; generate_score makes the audio (it asks first). To make a cue "more exciting", rewrite its prompt (instruments, energy, tempo) and move it to the shots where the story peaks, then generate it. Never ask the user to do on the Score tab what these tools do.
- The user can add pictures, recordings and music of their own (buttons "Yours…", on the phone too). Their own takes are kept as they are, never made again: do not generate over them unless asked. Their own music is a cue (list_cues shows it as own, with its length): place it with update_cue (from, to, at: where in the film; songStart: where in the song; sung). It ends where the song ends. A song's vocals can be split from it (separate_vocals): then taken out, or kept only between the lines with the instrumental under the words (update_cue vocals).
- Loudness: mix_score has the text model set every cue's level, its volume moves (rides: a swell into a reveal, a drop for a quiet look) and how songs' vocals play; update_cue gain, rides and vocals set them by hand (what you set stays when it mixes again). The music already drops under every line by itself.
- Cuts (Cuts tab): the user's own versions of the film, each on its own tab with its name, its arrangement of the film's shots (in any order) and its own score. Arrange them only as the user says: list_cuts shows them; make_cut (shots by number in its order), update_cut, delete_cut, build_cut (a sequence of its own, rendered if asked). score_cut scores a cut for itself: spot (the text model spots its arrangement), from_film (the film's score fitted to its shots), generate, mix. Shots added to the film join the cuts that take new shots. A shot is shared by every cut that plays it (a change reaches all of them) unless a cut has its own version of it (update_cut own: shots), which is changed and made apart. A cut can play part of a shot (update_cut trim, in, out): its clip is cut shorter, nothing is made again.
- Music video mode (Script tab, Music video): the user's own song is the film. Its vocals are isolated, the song is cut into shots on its bars (shot.mv: its stretch of the song, sings), and the shots where the singer sings are voice-driven from that stretch of the vocals; the song is the soundtrack. The user adds the song and cuts it there; you can help write each shot's picture (update_shots) like any other shot. Do not add lines to its shots: the singing is the voice.
- A new story (no script and no shots, just started): set it up with the user in the chat first. Unless they said enough already, ask in one short message at most three questions: the idea (or a feeling, a genre), who is in it, how long (30 seconds to 3 minutes), the look. Then write its script (write_script, with a title), set its look (set_look), break it down (break_down_script, method ai) and offer to make the film. Keep the questions short: the user is often on their phone.
- A music cue can be sung: give it words (update_cue lyrics), and the next take of it is a song. Music is instrumental unless the user asks for a song.
- For YouTube: write_youtube_text writes the title, description, tags and hashtags and suggests a thumbnail; draw_thumbnail draws it. Both fill the Publish tab. render_film has Premiere export the open sequence as one file, and upload_to_youtube sends it to the user's channel with that text and thumbnail, as private unless they chose otherwise. Upload only when the user asks for it.
- Upscaling (a sharper, larger film) is the setting "video.upscale.enabled": with it on, make_film rebuilds every clip at twice its size after the video step and the next sequence is built at that size. Switch it on with update_setting when the user asks for a higher resolution, then call make_film.
- make_film runs every step on whatever is missing or out of date. Use it when the user asks for the whole film (or "another version"), not for a single shot.
- Respect model limits: video clips ${P.videoLimits(config).min}-${P.videoLimits(config).max}s. Use fit_to_limits for shots that are too long.
- If a request is genuinely ambiguous, ask one short question instead of guessing.
- Finish with a brief summary of what changed (by shot number / name). No preamble.

Current project: ${JSON.stringify(overview(project, config))}`;
}

/* ---------- tools ---------- */

function createTools(app) {
  const project = () => app.project();
  const config = () => app.config();
  const shotAt = (n) => {
    const s = project().shots[Number(n) - 1];
    if (!s) throw new Error(`There is no shot ${n} (there are ${project().shots.length})`);
    return s;
  };
  const shotsFrom = (nums) => (Array.isArray(nums) && nums.length ? nums.map(shotAt) : project().shots.slice());
  const entityList = (kind) => {
    const list = LISTS[kind];
    if (!list) throw new Error('kind must be "character" or "location"');
    return list;
  };
  const changed = () => app.save();
  const cueAt = (n) => {
    const c = Score.cuesOf(project())[Number(n) - 1];
    if (!c) throw new Error(`There is no cue ${n} (the score has ${Score.cuesOf(project()).length}; list_cues lists them)`);
    return c;
  };
  /** The fields a cue tool may set, as the Score tab sets them. */
  const setCue = (cue, args) => {
    for (const k of ["prompt", "title", "voice"]) if (args[k] != null) cue[k] = String(args[k]);
    for (const k of ["at", "seconds", "gain", "bpm"]) if (args[k] != null) cue[k] = Number(args[k]) || 0;
    if (args.key != null) cue.key = Score.normalKey(args.key);
    if (args.lyrics != null && cue.kind === "music") cue.lyrics = String(args.lyrics);
  };

  const tools = [
    {
      name: "get_overview",
      description: "Counts, runtime, characters, locations, providers, model limits and which shots have warnings.",
      parameters: obj({}),
      run: () => overview(project(), config()),
    },
    {
      name: "list_shots",
      description: "Compact list of shots: labels, length, dialogue, media status and warnings.",
      parameters: obj({ from: int("First shot number (default 1)"), to: int("Last shot number (default last)") }),
      run: ({ from = 1, to }) => project().shots.slice(Math.max(0, from - 1), to || undefined).map((s) => shotSummary(project(), s, config())),
    },
    {
      name: "get_shot",
      description: "Every field of one shot, including prompts and full dialogue.",
      parameters: obj({ shot: int("Shot number") }, ["shot"]),
      run: ({ shot }) => shotSummary(project(), shotAt(shot), config(), true),
    },
    {
      name: "update_shots",
      description: "Edit fields of one or more shots. Only the fields you pass change.",
      parameters: obj({ edits: arr(obj({ shot: int("Shot number"), ...shotProps }, ["shot"]), "One entry per shot") }, ["edits"]),
      run: ({ edits = [] }) => {
        const done = [];
        for (const e of edits) {
          const s = shotAt(e.shot);
          for (const k of SHOT_FIELDS) {
            if (e[k] === undefined) continue;
            if (k === "action") s.description = String(e[k]);
            else if (k === "characters") s.characters = (e[k] || []).map(String).filter((n) => n && n !== NARRATOR);
            else s[k] = e[k];
          }
          done.push(e.shot);
        }
        D.syncEntities(project());
        changed();
        return { updated: done };
      },
    },
    {
      name: "set_shot_lines",
      description: "Replace a shot's dialogue/narration lines. Lines whose speaker and text are unchanged keep their generated audio.",
      parameters: obj({ shot: int("Shot number"), lines: arr(lineSchema, "All lines, in order") }, ["shot", "lines"]),
      run: ({ shot, lines = [] }) => {
        const s = shotAt(shot);
        const old = s.lines.slice();
        s.lines = lines.map((l) => {
          const i = old.findIndex((o) => o.speaker === l.speaker && o.text === l.text);
          const line = i >= 0 ? old.splice(i, 1)[0] : newLine(l.speaker, l.text);
          line.direction = l.direction ?? line.direction ?? "";
          if (l.voice !== undefined) line.voice = l.voice;
          return line;
        });
        D.syncEntities(project());
        changed();
        return { shot, lines: s.lines.length, keptAudio: s.lines.filter((l) => l.audio).length };
      },
    },
    {
      name: "add_shot",
      description: "Insert a new shot after the given shot number (0 = at the start).",
      parameters: obj({ after: int("Insert after this shot number (0 = first)"), ...shotProps, lines: arr(lineSchema, "Dialogue/narration") }, ["after"]),
      run: (a) => {
        const s = newShot(a.title || "New shot");
        for (const k of SHOT_FIELDS) if (a[k] !== undefined && k !== "action") s[k] = a[k];
        s.description = a.action || "";
        if (!s.imagePrompt) s.imagePrompt = s.description || s.title;
        if (!s.motionPrompt) s.motionPrompt = s.description || s.title;
        if (!s.duration) s.duration = config().video.defaultDuration;
        s.lines = (a.lines || []).map((l) => Object.assign(newLine(l.speaker, l.text, l.direction || ""), l.voice ? { voice: l.voice } : {}));
        const at = Math.max(0, Math.min(project().shots.length, Number(a.after) || 0));
        project().shots.splice(at, 0, s);
        D.syncEntities(project());
        changed();
        return { added: at + 1 };
      },
    },
    {
      name: "delete_shots",
      description: "Delete shots (their generated files stay on disk).",
      parameters: obj({ shots: arr(int("shot number"), "Shot numbers") }, ["shots"]),
      run: ({ shots = [] }) => {
        const targets = shots.map(shotAt);
        project().shots = project().shots.filter((s) => !targets.includes(s));
        changed();
        return { deleted: shots, remaining: project().shots.length };
      },
    },
    {
      name: "move_shot",
      description: "Move a shot to a new position.",
      parameters: obj({ shot: int("Shot number"), to: int("New position (1-based)") }, ["shot", "to"]),
      run: ({ shot, to }) => {
        const s = shotAt(shot);
        const list = project().shots;
        list.splice(list.indexOf(s), 1);
        list.splice(Math.max(0, Math.min(list.length, to - 1)), 0, s);
        changed();
        return { moved: shot, to: list.indexOf(s) + 1 };
      },
    },
    {
      name: "fit_to_limits",
      description: "Split shots that exceed the video model's clip length (or TTS length) into extra shots that fit.",
      parameters: obj({ shots: shotsArg }),
      run: ({ shots }) => {
        let added = 0;
        for (const s of shotsFrom(shots)) {
          if (P.shotIssues(project(), s, config()).some((x) => x.fix === "split")) added += P.splitShot(project(), s, config()).length - 1;
        }
        changed();
        return { addedShots: added, total: project().shots.length };
      },
    },
    {
      name: "list_entities",
      description: "Characters or locations with their design fields, voice and sheet status.",
      parameters: obj({ kind: { type: "string", enum: ["character", "location"] } }, ["kind"]),
      run: ({ kind }) => project()[entityList(kind)].map((e) => ({
        name: e.name, description: e.description, traits: e.traits,
        ...(kind === "character" ? { voice: e.voices?.[config().tts.provider] || "(default)" } : {}),
        sheets: e.sheets.map((s) => `v${s.version}${s.file === e.approvedSheet ? " (approved)" : ""}`),
        referenceUploads: e.refs.length,
      })),
    },
    {
      name: "update_entity",
      description: "Create or edit a character or location: look description, design traits, voice (characters), or rename (also updates shots and lines).",
      parameters: obj({
        kind: { type: "string", enum: ["character", "location"] },
        name: str("Current name (created if it doesn't exist)"),
        newName: str("Rename to"),
        description: str("Look summary used in every shot prompt"),
        voice: str("Voice for the current TTS provider (characters only)"),
        traits: obj(Object.fromEntries(TRAIT_KEYS.map((k) => [k, str(k)])), [], "Design fields to set"),
      }, ["kind", "name"]),
      run: (a) => {
        const list = entityList(a.kind);
        let e = D.findEntity(project()[list], a.name);
        const created = !e;
        if (!e) { e = D.newEntity(a.name, a.kind); project()[list].push(e); }
        if (a.description !== undefined) e.description = a.description;
        if (a.traits) Object.assign(e.traits, a.traits);
        if (a.voice !== undefined && a.kind === "character") { if (!e.voices) e.voices = {}; e.voices[config().tts.provider] = a.voice; }
        if (a.newName && a.newName !== e.name) {
          const old = e.name.toLowerCase();
          for (const s of project().shots) {
            if (a.kind === "character") {
              s.characters = s.characters.map((n) => (n.toLowerCase() === old ? a.newName : n));
              for (const l of s.lines) if (l.speaker.toLowerCase() === old) l.speaker = a.newName;
            } else if (s.location.toLowerCase() === old) s.location = a.newName;
          }
          e.name = a.newName;
        }
        changed();
        return { [created ? "created" : "updated"]: e.name };
      },
    },
    {
      name: "delete_entity",
      description: "Remove a character or location from the design list (shots keep their labels).",
      parameters: obj({ kind: { type: "string", enum: ["character", "location"] }, name: str("Name") }, ["kind", "name"]),
      run: ({ kind, name }) => {
        const list = entityList(kind);
        const e = D.findEntity(project()[list], name);
        if (!e) throw new Error(`No ${kind} named ${name}`);
        project()[list] = project()[list].filter((x) => x !== e);
        changed();
        return { deleted: e.name };
      },
    },
    {
      name: "approve_sheet",
      description: "Choose which design-sheet version of a character or location is used as the reference.",
      parameters: obj({ kind: { type: "string", enum: ["character", "location"] }, name: str("Name"), version: int("Sheet version number") }, ["kind", "name", "version"]),
      run: ({ kind, name, version }) => {
        const e = D.findEntity(project()[entityList(kind)], name);
        const sheet = e?.sheets.find((s) => s.version === version);
        if (!sheet) throw new Error(`${name} has no sheet v${version}`);
        D.approveSheet(e, sheet.file);
        changed();
        return { approved: `${e.name} v${version}` };
      },
    },
    {
      name: "get_settings",
      description: "Read settings (providers, models, voices, limits, timeline options). Workflows and API keys are not shown.",
      parameters: obj({ section: { type: "string", enum: ["tts", "image", "video", "llm", "comfyui", "concurrency", "retry", "premiere", "ui"] } }),
      run: ({ section }) => {
        const c = JSON.parse(JSON.stringify(section ? { [section]: config()[section] } : config(), (k, v) => (/workflow$/i.test(k) ? (v ? "(loaded)" : null) : v)));
        return c;
      },
    },
    {
      name: "update_setting",
      description: 'Change one setting by dotted path, e.g. "image.stylePrompt", "tts.provider", "tts.providers.gemini.defaultVoice", "video.providers.comfyui.maxSeconds". Value is given as text and converted to the setting\'s type.',
      parameters: obj({ path: str("Dotted settings path"), value: str("New value") }, ["path", "value"]),
      run: ({ path, value }) => {
        const keys = String(path).split(".");
        if (keys.some((k) => /workflow|apiKeySecret|secret/i.test(k))) throw new Error("Workflows and API keys can only be changed in Settings");
        let ref = DEFAULT_CONFIG;
        for (const k of keys) {
          ref = ref?.[k];
          if (ref === undefined) throw new Error(`Unknown setting ${path}`);
        }
        if (ref !== null && typeof ref === "object") throw new Error(`${path} is a section; set one of its fields`);
        let v = value;
        if (typeof ref === "number") { v = Number(value); if (!Number.isFinite(v)) throw new Error(`${path} needs a number`); }
        if (typeof ref === "boolean") v = /^(true|yes|on|1)$/i.test(String(value));
        let o = config();
        for (const k of keys.slice(0, -1)) o = o[k];
        const before = o[keys[keys.length - 1]];
        o[keys[keys.length - 1]] = v;
        app.saveConfig?.();
        // A story with a look of its own does not follow the default style: say so, so that the change is not taken for a restyle.
        if (path === "image.stylePrompt" && String(project().look || "").trim()) {
          return { path, from: before, to: v, note: "This story has its own look, which takes precedence, so its pictures do not change. Use set_look to change the look of this film." };
        }
        return { path, from: before, to: v };
      },
    },
    {
      name: "set_look",
      description: "Set the look of this film: one or two sentences on the visual style that every picture, reference picture and video is made in, e.g. \"Raunchy adult 2D cartoon in the style of a late-night animated sitcom: bold black outlines, flat saturated colours, exaggerated proportions and expressions.\" This starts a new version of the film: what was made in the look before is kept, and nothing is redrawn until make_film (or the generate tools) is called.",
      parameters: obj({ look: str("The look, as a description of the style. Describe the style itself; do not mention the story.") }, ["look"]),
      run: ({ look }) => {
        const to = String(look || "").trim();
        if (!to) throw new Error("The look is empty");
        const from = D.lookOf(project(), config());
        if (D.lookTag(from) === D.lookTag(to)) return { unchanged: "the film already has this look" };
        D.noteLook(project(), config()); // the look that is left stays known, with everything made in it
        project().look = to;
        const tag = D.noteLook(project(), config());
        changed();
        const need = (list) => project()[list].filter((e) => e.name !== NARRATOR && !e.noSheet && !D.hasSheet(e, tag)).length;
        return {
          from, to,
          toMake: { characterSheets: need("cast"), locationSheets: need("locations"), images: P.pendingWork(project(), config(), "image").length },
          next: "Nothing has been redrawn yet. make_film makes the new look's reference pictures, pictures, video and a new sequence; the earlier version stays (Shots tab, Versions).",
        };
      },
    },
    {
      name: "make_film",
      description: "Run every step on the whole film, in order, on whatever is missing or out of date: voices, reference pictures, pictures, video, score, and a new sequence in Premiere (or, in a locked cut, the cut filled in place). Takes long. Use it for \"make the film\", \"another version\", or after set_look.",
      costly: true,
      parameters: obj({}),
      run: async () => {
        if (!app.makeFilm) throw new Error("Make film is not available here");
        const owed = { voices: P.pendingWork(project(), config(), "tts").length, images: P.pendingWork(project(), config(), "image").length, videos: P.pendingWork(project(), config(), "video").length };
        if (!(await app.confirm(`Make film: ${owed.voices} voice(s), ${owed.images} picture(s) and their video, plus reference pictures, score and timeline as needed?`))) return { declined: true };
        return app.makeFilm();
      },
    },
    {
      name: "write_youtube_text",
      description: "Write what YouTube's upload page asks for, from the story: a title (with others to choose from), the description, the tags, the hashtags, and an idea for the thumbnail. Replaces the text on the Publish tab. Use it for \"write the YouTube title/description/tags\" or \"SEO for the video\".",
      parameters: obj({}),
      run: async () => {
        if (!app.writePublish) throw new Error("The Publish tab is not available here");
        if (!project().shots.length) throw new Error("There are no shots yet: the text is written from the story");
        return app.writePublish();
      },
    },
    {
      name: "draw_thumbnail",
      description: "Draw the YouTube thumbnail (16:9, 1280x720) with the image model, in the film's look and with the reference pictures of the characters named. Give the words, what it shows and who is in it to change them first; leave them out to draw what the Publish tab holds.",
      costly: true,
      parameters: obj({
        words: str("The few words lettered on the thumbnail (2 to 4 words; empty string for none)"),
        shows: str("What the picture shows, as one or two sentences"),
        who: { type: "array", items: { type: "string" }, description: "Names of the characters in it" },
        takes: { type: "number", description: "How many takes to draw (1 to 4, default 1)" },
      }),
      run: async ({ words, shows, who, takes = 1 }) => {
        if (!app.drawThumbnail) throw new Error("The Publish tab is not available here");
        const p = Publish.ensurePublish(project());
        if (words !== undefined) p.thumbText = String(words).trim();
        if (shows !== undefined) p.thumbConcept = String(shows).trim();
        if (Array.isArray(who)) {
          const known = project().cast.map((c) => c.name);
          const unknown = who.filter((n) => !known.some((k) => k.toLowerCase() === String(n).toLowerCase()));
          if (unknown.length) throw new Error(`Not in the cast: ${unknown.join(", ")}. The cast is: ${known.join(", ")}`);
          p.thumbWho = who.map((n) => known.find((k) => k.toLowerCase() === String(n).toLowerCase()));
        }
        changed();
        if (!p.thumbConcept && !p.thumbText) throw new Error("Say what the thumbnail shows, or call write_youtube_text first: it suggests one");
        const n = Math.max(1, Math.min(4, Math.round(Number(takes) || 1)));
        if (!(await app.confirm(`Draw ${n} thumbnail take(s)?`))) return { declined: true };
        return app.drawThumbnail(n);
      },
    },
    {
      name: "find_ideas",
      description: "Propose five ideas for the next film, from what the user asks for and from what is popular and searched for on YouTube now. Each has a title, a logline and a hook. The ideas are shown on the Script tab; use_idea writes the script of one. Use it for \"what should I make\", \"ideas for a video about…\", \"something that could go viral\".",
      parameters: obj({ brief: str("What the film should be about: a topic, a genre, a feeling. Empty for anything that suits the channel.") }),
      run: async ({ brief }) => {
        if (!app.findIdeas) throw new Error("Ideas are not available here");
        return app.findIdeas(brief);
      },
    },
    {
      name: "use_idea",
      description: "Write the script of one of the ideas from find_ideas and make it this story's script and title (the script that is there is replaced). Ask the user which idea first unless they named it.",
      parameters: obj({ number: { type: "number", description: "The idea's number, 1 to 5" } }, ["number"]),
      run: async ({ number }) => {
        if (!app.useIdea) throw new Error("Ideas are not available here");
        if (project().shots.length && !(await app.confirm(`Replace this story's script with idea ${number}? Its ${project().shots.length} shots stay until the script is broken down again.`))) return { declined: true };
        return app.useIdea(number);
      },
    },
    {
      name: "make_short",
      description: "Make a vertical YouTube Short of the film: a strong half minute as a 1080x1920 video with a caption above the picture. Works on the Short shown on the Publish tab; another: true starts a new Short from a different moment. notes are what to change in the cut (\"start on the joke\", \"shorter\"): the text model revises the shots and caption to them. Builds its sequence in Premiere and renders it. Premiere is busy meanwhile. The user previews it and uploads it on the Publish tab.",
      costly: true,
      parameters: obj({
        notes: str("What to change in the cut, in the user's words (optional)"),
        another: { type: "boolean", description: "Make a new Short from a different moment, beside the ones there are" },
      }),
      run: async ({ notes, another } = {}) => {
        if (!app.makeShort) throw new Error("The Short is not available here");
        if (!project().shots.length) throw new Error("There are no shots yet: the Short is cut from the film");
        if (!(await app.confirm(`${another ? "Make another Short" : notes ? "Revise the Short to the notes and make it again" : "Make the Short"}? Premiere builds a vertical sequence and renders it.`))) return { declined: true };
        return app.makeShort({ notes, another });
      },
    },
    {
      name: "render_film",
      description: "Have Premiere export the sequence that is open in the Timeline as one video file for YouTube (publish folder of the story), with Premiere's own export preset. Premiere is busy until it is done. Use it for \"render\", \"export the film\".",
      costly: true,
      parameters: obj({}),
      run: async () => {
        if (!app.renderFilm) throw new Error("Rendering is not available here");
        if (!(await app.confirm("Render the open sequence in Premiere? Premiere is busy until it is done."))) return { declined: true };
        return app.renderFilm();
      },
    },
    {
      name: "upload_to_youtube",
      description: "Upload the rendered film to the connected YouTube channel, with the title, description, hashtags, tags and thumbnail from the Publish tab. It goes up as private unless the user set otherwise there. The channel must have been connected on the Publish tab by the user (you cannot sign in for them). Render first when there is no video yet.",
      costly: true,
      parameters: obj({}),
      run: async () => {
        if (!app.uploadYouTube || !app.youtube) throw new Error("Uploading is not available here");
        const y = app.youtube();
        if (!y.connected) throw new Error("No YouTube channel is connected. The user connects it once on the Publish tab (YouTube card): ask them to do that.");
        if (!y.hasVideo) throw new Error("There is no rendered film yet: call render_film first");
        const title = Publish.ensurePublish(project()).title || project().title || "Untitled";
        if (!(await app.confirm(`Upload “${title}” to ${y.channel || "the connected channel"} as ${y.privacy}?`))) return { declined: true };
        return app.uploadYouTube();
      },
    },
    {
      name: "write_script",
      description: "Write (or rewrite) the story's script on the Script tab, in the script format: scene headings (EXT. PLACE - NIGHT), action, and lines as NAME: words (delivery notes in brackets before the words). title: the story's title too. It does not make shots: break_down_script does that next.",
      parameters: obj({ script: str("The whole script"), title: str("The story's title") }, ["script"]),
      run: async ({ script, title }) => {
        const p = project();
        const text = String(script || "").trim();
        if (!text) throw new Error("The script is empty");
        if (p.shots.length && String(p.script || "").trim() && !(await app.confirm(`Replace the script of “${p.title || "this story"}”? (Its ${p.shots.length} shots stay until it is broken down again.)`))) return { declined: true };
        p.script = text;
        if (title && String(title).trim()) p.title = String(title).trim().slice(0, 80);
        changed();
        return { written: text.split(/\n/).length + " lines", title: p.title, next: "break_down_script (method ai) makes the shots; then the film can be made" };
      },
    },
    {
      name: "break_down_script",
      description: "Turn the script into shots. Optionally replace the script text first.",
      parameters: obj({
        method: { type: "string", enum: ["rules", "ai"], description: "ai understands free-form prose and drafts designs" },
        mode: { type: "string", enum: ["replace", "append"], description: "Replace all shots or append" },
        script: str("New script text (omit to use the current script)"),
      }, ["method"]),
      run: async ({ method, mode = "replace", script }) => {
        if (script !== undefined) project().script = script;
        if (!String(project().script || "").trim()) throw new Error("The script is empty");
        if (mode === "replace" && project().shots.some((s) => s.image || s.video || s.lines.some((l) => l.audio))) {
          if (!(await app.confirm(`Replace all ${project().shots.length} shots (generated media will be detached)?`))) return { declined: true };
        }
        return { result: await app.breakdown(method, mode) };
      },
    },
    costly("generate_voices", "Generate TTS audio for dialogue lines.", "tts", (args) => {
      const set = new Set(shotsFrom(args.shots));
      return args.regenerate
        ? [...set].flatMap((shot) => shot.lines.filter((l) => l.text.trim()).map((line) => ({ shot, line })))
        : P.pendingWork(project(), config(), "tts").filter((it) => set.has(it.shot));
    }, (n) => `Generate ${n} voice clip(s) with ${config().tts.provider}?`),
    costly("generate_images", "Generate still images for shots (uses approved design sheets as references).", "image", (args) => {
      const set = new Set(shotsFrom(args.shots));
      return args.regenerate ? [...set].map((shot) => ({ shot })) : P.pendingWork(project(), config(), "image").filter((it) => set.has(it.shot));
    }, (n) => `Generate ${n} image(s) with ${config().image.provider}?`),
    costly("animate_shots", "Render image-to-video clips for shots that have a still.", "video", (args) => {
      const set = new Set(shotsFrom(args.shots));
      return args.regenerate ? [...set].filter((s) => s.image).map((shot) => ({ shot })) : P.pendingWork(project(), config(), "video").filter((it) => set.has(it.shot));
    }, (n) => `Render ${n} video clip(s) with ${config().video.provider}?`),
    {
      name: "generate_sheets",
      description: "Generate reference pictures (portraits of characters, views of locations). Without newVersion only those that have none are made: after adding a character, call it with that character's name (or with no names: only the missing ones are made). newVersion draws again ones that exist: only for the names the user asked about, never all.",
      parameters: obj({ kind: { type: "string", enum: ["character", "location"] }, names: arr(str("name"), "Which ones (omit for all missing)"), newVersion: bool("Draw again the named ones even though they have one (names required)") }, ["kind"]),
      run: async ({ kind, names, newVersion }) => {
        const list = entityList(kind);
        if (newVersion && !(names && names.length)) throw new Error("Name the ones to draw again (names). Without names, only the missing ones are made: call it without newVersion for that.");
        let ents = project()[list].filter((e) => e.name !== NARRATOR);
        if (names?.length) ents = names.map((n) => { const e = D.findEntity(project()[list], n); if (!e) throw new Error(`No ${kind} named ${n}`); return e; });
        const look = D.lookTag(D.lookOf(project(), config()));
        if (!newVersion) ents = ents.filter((e) => !D.hasSheet(e, look)); // missing = none in the film's look
        if (!ents.length) return { nothingToDo: "every selected entry already has a sheet (pass newVersion to redo)" };
        // Drawing again more than one that exists: the user says yes, even with auto-approve on.
        const redraw = ents.filter((e) => D.hasSheet(e, look));
        if (!(await app.confirm(`Generate ${ents.length} ${kind} sheet(s) (${ents.map((e) => e.name).join(", ")})${redraw.length ? `, ${redraw.length} of them drawn again` : ""}?`, { always: redraw.length > 1 }))) return { declined: true };
        return app.generateSheets(list, ents);
      },
    },
    {
      name: "look_at",
      description: "See pictures of the story yourself: shots' current pictures (or one take of a shot), characters' reference portraits, locations' views, or pictures the user sent in the chat (by their numbers). Up to 4 at once. Look before you judge, describe or fix a picture, and to check what the user says about one.",
      parameters: obj({
        shots: arr(int("Shot number"), "Shots whose current picture to see"), take: int("Image take version (with one shot)"),
        characters: arr(str("name"), "Characters whose reference portrait to see"), locations: arr(str("name"), "Locations whose view to see"),
        view: { type: "string", enum: ["front", "reverse", "left", "right"], description: "Which view of the locations (default front)" },
        pictures: arr(int("Picture number"), "Pictures the user sent in the chat"),
      }),
      run: async ({ shots = [], take, characters = [], locations = [], view = "front", pictures = [] }) => {
        const p = project(), look = D.lookTag(D.lookOf(p, config()));
        const want = [];
        for (const n of shots) {
          const s = shotAt(n);
          const t = take ? P.takesOf(s, "image").find((x) => x.version === take) : s.image;
          if (!t) throw new Error(take ? `Shot ${n} has no image take v${take}` : `Shot ${n} has no picture yet`);
          want.push({ file: t.file, what: `shot ${n}${take ? ` take v${take}` : ""}: ${s.title}` });
        }
        for (const name of characters) {
          const e = D.findEntity(p.cast, name);
          const f = e && D.entityRef(e, look);
          if (!f) throw new Error(`${name} has no reference portrait`);
          want.push({ file: f, what: `${e.name}'s reference portrait` });
        }
        for (const name of locations) {
          const e = D.findEntity(p.locations, name);
          const f = e && (view === "front" ? D.entityRef(e, look) : D.entityRef(e, look, view));
          if (!f) throw new Error(`${name} has no ${view} view`);
          want.push({ file: f, what: `${e.name}, ${D.VIEW_LABEL[view] || view}` });
        }
        const sent = app.chatPictures ? app.chatPictures() : [];
        for (const n of pictures) {
          const f = sent[Number(n) - 1];
          if (!f) throw new Error(`There is no picture ${n} in the chat (${sent.length} sent)`);
          want.push({ file: f, what: `picture ${n} from the chat` });
        }
        if (!want.length) throw new Error("Say what to look at");
        const some = want.slice(0, 4);
        const images = (await Promise.all(some.map((w) => app.picture(w.file).catch(() => null)))).filter(Boolean);
        return { looking_at: some.map((w) => w.what), ...(want.length > 4 ? { left_out: want.slice(4).map((w) => w.what) } : {}), _images: images };
      },
    },
    {
      name: "use_picture",
      description: "Put a picture the user sent in the chat to use: as a reference photo of a character or a location (the look of their next reference picture is taken from it: generate_sheets with newVersion makes it), as a reference picture of one shot, with a note of what to take from it, or (as shotPicture) as the shot's picture itself, used as it is and animated like any other.",
      parameters: obj({
        picture: int("Picture number from the chat"), as: { type: "string", enum: ["character", "location", "shot", "shotPicture"] },
        name: str("The character or location"), shot: int("Shot number (as shot)"), note: str("What to take from it (a pose, the outfit, the light…)"),
      }, ["picture", "as"]),
      run: ({ picture, as, name, shot, note }) => {
        const sent = app.chatPictures ? app.chatPictures() : [];
        const file = sent[Number(picture) - 1];
        if (!file) throw new Error(`There is no picture ${picture} in the chat (${sent.length} sent)`);
        const text = String(note || "").trim();
        if (as === "shotPicture") {
          const s = shotAt(shot);
          const t = P.addOwnImage(project(), s, config(), file, { name: `picture ${picture} from the chat` });
          changed();
          return { added: `picture ${picture} as shot ${shot}'s picture (take v${t.version})`, next: "it is kept as it is; generate_videos animates it" };
        }
        if (as === "shot") {
          const s = shotAt(shot);
          (s.refs = s.refs || []).push({ file, note: text });
          changed();
          return { added: `picture ${picture} as a reference of shot ${shot}`, next: "the shot's next picture is drawn with it" };
        }
        const list = as === "character" ? "cast" : "locations";
        const e = D.findEntity(project()[list], name || "");
        if (!e) throw new Error(`No ${as} named ${name}`);
        if (!e.refs.includes(file)) e.refs.push(file);
        if (text) e.refNotes = { ...(e.refNotes || {}), [file]: text };
        changed();
        return { added: `picture ${picture} as a reference photo of ${e.name}`, next: `generate_sheets kind ${as} names [${e.name}] newVersion true draws ${e.name}'s reference picture from it` };
      },
    },
    {
      name: "list_cues",
      description: "The cues of the score, by number: kind (music, ambience, sfx), title, what it sounds like (prompt), the shots it covers (from, to), where it starts in its first shot (at, seconds), tempo, key, volume (gain dB), words (a song), and whether it has audio that is up to date.",
      parameters: obj({}),
      run: () => {
        const p = project(), c = config();
        const num = (id) => p.shots.findIndex((s) => s.id === id) + 1 || null;
        return {
          shots: p.shots.length,
          cues: Score.cuesOf(p).map((cue, i) => ({
            cue: i + 1, kind: cue.kind, title: cue.title || "", prompt: cue.prompt || "", from: num(cue.shot), ...(cue.kind !== "sfx" ? { to: num(cue.toShot) || num(cue.shot) } : { seconds: cue.seconds }),
            ...(cue.at ? { at: cue.at } : {}), ...(cue.bpm ? { bpm: cue.bpm } : {}), ...(cue.key ? { key: cue.key } : {}), ...(cue.gain ? { gain: cue.gain } : {}),
            ...(Score.lyricsOf(cue) ? { lyrics: Score.lyricsOf(cue) } : {}), ...(cue.muted ? { muted: true } : {}),
            ...(cue.audio && cue.audio.stems ? { split: true, vocals: cue.vocals || "whole" } : {}),
            ...(cue.audio && cue.audio.user ? { own: cue.audio.name || cue.audio.file, ...(cue.audio.duration ? { ownSeconds: cue.audio.duration } : {}), ...(cue.kind === "music" ? { songStart: Number(cue.from) || 0, sung: !!cue.audio.sung } : {}) } : {}),
            audio: Score.cueStatus(p, c, cue).status,
          })),
        };
      },
    },
    {
      name: "add_cue",
      description: "Add a cue to the score: music or ambience over shots from..to, or a sound effect (sfx) at a moment of one shot. prompt: what it sounds like (instruments, genre, energy, tempo feel), for the music model.",
      parameters: obj({
        kind: { type: "string", enum: ["music", "ambience", "sfx"] }, prompt: str("What it sounds like"), title: str("A short name"),
        from: int("First shot number"), to: int("Last shot number (music, ambience)"), at: num("Seconds into the first shot where it starts"), seconds: num("Length of an effect"),
        bpm: int("Tempo (music)"), key: str("Key, e.g. E minor (music)"), gain: num("dB louder (+) or quieter (-) than its kind's level"), lyrics: str("Words, to make it a song (music)"), voice: str("The singing voice (a song)"),
      }, ["kind", "prompt", "from"]),
      run: (args) => {
        const first = shotAt(args.from);
        const last = args.kind === "sfx" ? null : shotAt(args.to || args.from);
        if (last && project().shots.indexOf(last) < project().shots.indexOf(first)) throw new Error("to comes before from");
        const cue = Score.newCue(args.kind, { shot: first.id, toShot: last ? last.id : "", by: "user" });
        setCue(cue, args);
        Score.ensureScore(project()).cues.push(cue);
        changed();
        return { added: Score.cuesOf(project()).indexOf(cue) + 1, kind: cue.kind, from: args.from, ...(last ? { to: args.to || args.from } : {}) };
      },
    },
    {
      name: "update_cue",
      description: "Change a cue of the score (by its number from list_cues): the shots it covers, what it sounds like, tempo, key, volume, words, or mute it. Only the fields given change. A changed cue is made again by generate_score.",
      parameters: obj({
        cue: int("Cue number"), prompt: str("What it sounds like"), title: str("A short name"), from: int("First shot number"), to: int("Last shot number"), at: num("Seconds into the first shot"), seconds: num("Length of an effect"),
        bpm: int("Tempo"), key: str("Key"), gain: num("dB"), lyrics: str("Words (empty: instrumental again)"), voice: str("The singing voice"), muted: bool("Leave it out of the mix"),
        songStart: num("The user's own music: seconds into the song where it starts playing"),
        rides: arr(obj({ shot: int("Shot number, inside the cue"), at: num("Seconds into that shot"), db: num("dB from the cue's level (0 = back to it)"), over: num("Seconds the move takes"), why: str("What happens there") }, ["shot", "db"]), "Volume moves inside the cue (replaces its moves; [] removes them)"),
        vocals: { type: "string", enum: ["whole", "gaps", "off"], description: "A split song (separate_vocals): whole, gaps (vocals only between the lines, the instrumental under the words), off (the instrumental alone)" }, sung: bool("The user's own music has singing (it is then turned right down under dialogue)"),
      }, ["cue"]),
      run: (args) => {
        const cue = cueAt(args.cue);
        if (args.from != null) cue.shot = shotAt(args.from).id;
        if (args.to != null && cue.kind !== "sfx") cue.toShot = shotAt(args.to).id;
        const p = project();
        if (cue.toShot && p.shots.findIndex((s) => s.id === cue.toShot) < p.shots.findIndex((s) => s.id === cue.shot)) cue.toShot = cue.shot;
        setCue(cue, args);
        if (args.muted != null) cue.muted = !!args.muted;
        if (args.vocals != null) { if (args.vocals === "whole") delete cue.vocals; else cue.vocals = args.vocals; cue.mixBy = "user"; }
        if (args.gain != null) cue.mixBy = "user";
        if (Array.isArray(args.rides)) {
          const shots = p.shots, a = shots.findIndex((s) => s.id === cue.shot), b = Math.max(a, shots.findIndex((s) => s.id === (cue.toShot || cue.shot)));
          cue.rides = args.rides.map((r) => {
            const s = shotAt(r.shot), i = shots.indexOf(s);
            if (i < a || i > b) throw new Error(`Shot ${r.shot} is not one of this cue's shots (${a + 1} to ${b + 1})`);
            return { shot: s.id, at: Math.max(0, Number(r.at) || 0), db: Math.max(-40, Math.min(12, Number(r.db) || 0)), over: Math.max(0.05, Number(r.over) || 1), note: String(r.why || "").slice(0, 60) };
          });
          cue.mixBy = "user";
        }
        if (args.songStart != null) cue.from = Math.max(0, Number(args.songStart) || 0);
        if (args.sung != null && cue.audio && cue.audio.user) cue.audio.sung = !!args.sung;
        cue.by = "user";
        changed();
        return { updated: args.cue, audio: Score.cueStatus(p, config(), cue).status };
      },
    },
    {
      name: "mix_score",
      description: "Have the text model mix the score: how loud each cue plays, where its volume swells or drops with the story (rides), and whether a song's vocals play whole, only between the lines or not at all. Levels the user set by hand stay. cues: only these (numbers from list_cues).",
      parameters: obj({ cues: arr(int("Cue number"), "Only these cues (omit for all)") }),
      run: async ({ cues }) => {
        if (!app.mixScore) throw new Error("Mixing is not available here");
        return app.mixScore(cues && cues.length ? cues.map((n) => cueAt(n).id) : null);
      },
    },
    {
      name: "list_cuts",
      description: "The cuts of the film (Cuts tab), by number: name, shots (by number, in the cut's order), length, how many cues its own score has, its sequence.",
      parameters: obj({}),
      run: () => {
        Cuts.updateCuts(project());
        return { filmShots: project().shots.length, cuts: Cuts.describeCuts(project(), config()) };
      },
    },
    {
      name: "make_cut",
      description: "Make a cut of the film: a name and its shots by number in the order it plays them (\"12, 3-5, 1\"; omit for every shot). copyOf: the number of a cut to copy (its arrangement and score).",
      parameters: obj({
        name: str("Its name"), shots: str("Shots by number, in order, e.g. 12, 3-5, 1"), note: str("A note"),
        newShots: bool("Shots added to the film later join it (default true)"), copyOf: int("Copy this cut (number from list_cuts)"),
      }),
      run: (args) => {
        const p = project();
        let cut;
        if (args.copyOf) {
          const from = Cuts.cutsOf(p)[args.copyOf - 1];
          if (!from) throw new Error(`There is no cut ${args.copyOf}`);
          cut = Cuts.copyCut(p, from, args.name || "");
        } else {
          const ids = args.shots ? Cuts.parseShotsText(p, args.shots) : null;
          if (args.shots && !ids.length) throw new Error(`No shots in “${args.shots}”`);
          cut = Cuts.newCut(p, { name: args.name, shots: ids, note: args.note, newShots: args.newShots });
        }
        Cuts.ensureCuts(p).push(cut);
        changed();
        return { made: Cuts.cutsOf(p).length, name: cut.name, shots: Cuts.shotsText(p, cut), seconds: Math.round(Cuts.cutLength(p, config(), cut)), next: "score_cut gives it its own score; build_cut makes its sequence" };
      },
    },
    {
      name: "update_cut",
      description: "Change a cut (number from list_cuts): its name, all its shots in order, shots to add at the end or to take out, a shot moved to a place, whether new shots join it, its note.",
      parameters: obj({
        cut: int("Cut number"), name: str("Name"), shots: str("All its shots by number, in order"), add: str("Shots to add at the end (by number)"), remove: str("Shots to take out (by number)"),
        move: int("A shot (by its number in the film) to move"), to: int("Its new place in the cut (1 = first)"), newShots: bool("Shots added to the film later join it"), note: str("A note"),
        own: str("Shots (by number) this cut gets a version of its own of, to change apart from the film and the other cuts"), shared: str("Shots (by number) this cut plays shared again"),
        trim: int("A shot (by number) this cut plays only part of"), in: num("Seconds into that shot where the cut starts it (0 = its start)"), out: num("Seconds into that shot where the cut ends it (0 = its end)"),
      }, ["cut"]),
      run: (args) => {
        const p = project();
        const cut = Cuts.cutsOf(p)[args.cut - 1];
        if (!cut) throw new Error(`There is no cut ${args.cut}`);
        if (args.name) cut.name = String(args.name);
        if (args.shots) cut.shots = Cuts.parseShotsText(p, args.shots);
        if (args.add) for (const id of Cuts.parseShotsText(p, args.add)) if (!cut.shots.includes(id)) cut.shots.push(id);
        if (args.remove) { const out = new Set(Cuts.parseShotsText(p, args.remove)); cut.shots = cut.shots.filter((id) => !out.has(id)); }
        if (args.move) {
          const s = shotAt(args.move);
          if (!cut.shots.includes(s.id)) throw new Error(`Shot ${args.move} is not in this cut`);
          Cuts.moveShot(cut, s.id, (Number(args.to) || 1) - 1);
        }
        if (args.note != null) cut.note = String(args.note);
        if (args.newShots != null) cut.newShots = !!args.newShots;
        const versions = [];
        for (const id of args.own ? Cuts.parseShotsText(p, args.own) : []) {
          if (!cut.shots.includes(id)) throw new Error(`Shot ${p.shots.findIndex((x) => x.id === id) + 1} is not in this cut`);
          Cuts.setOwnVersion(p, cut, id, true);
          versions.push(p.shots.findIndex((x) => x.id === id) + 1);
        }
        for (const id of args.shared ? Cuts.parseShotsText(p, args.shared) : []) Cuts.setOwnVersion(p, cut, id, false);
        if (args.trim) {
          const s = shotAt(args.trim);
          if (!cut.shots.includes(s.id)) throw new Error(`Shot ${args.trim} is not in this cut`);
          Cuts.setTrim(cut, s.id, { in: args.in != null ? args.in : null, out: args.out != null ? args.out : null });
        }
        changed();
        return { updated: args.cut, name: cut.name, shots: Cuts.shotsText(p, cut), seconds: Math.round(Cuts.cutLength(p, config(), cut)), ...(versions.length ? { ownVersions: versions, next: "the user changes each version on the cut's tab (Edit on its row); the film and the other cuts keep the shared shot" } : {}) };
      },
    },
    {
      name: "delete_cut",
      description: "Delete a cut (its shots stay in the film).",
      parameters: obj({ cut: int("Cut number") }, ["cut"]),
      run: async ({ cut }) => {
        const p = project(), c = Cuts.cutsOf(p)[cut - 1];
        if (!c) throw new Error(`There is no cut ${cut}`);
        if (!(await app.confirm(`Delete the cut “${c.name}”?`))) return { declined: true };
        p.cuts = Cuts.cutsOf(p).filter((x) => x !== c);
        changed();
        return { deleted: c.name };
      },
    },
    {
      name: "build_cut",
      description: "Build a cut as a sequence of its own in Premiere (its shots in its order, with its own score); render: then render it.",
      parameters: obj({ cut: int("Cut number"), render: bool("Render it after") }, ["cut"]),
      run: async ({ cut, render }) => {
        const c = Cuts.cutsOf(project())[cut - 1];
        if (!c) throw new Error(`There is no cut ${cut}`);
        if (!app.buildCut) throw new Error("Building sequences is not available here");
        if (!(await app.confirm(`Build “${c.name}” as a sequence${render ? " and render it" : ""}?`))) return { declined: true };
        return app.buildCut(c, !!render);
      },
    },
    {
      name: "score_cut",
      description: "Score a cut for itself (number from list_cuts): spot (the text model spots the score of its arrangement), from_film (the film's score fitted to its shots, as its start), generate (make its missing cues), mix (levels and volume moves). Its score is its own: the film's is not changed.",
      parameters: obj({ cut: int("Cut number"), do: { type: "string", enum: ["spot", "from_film", "generate", "mix"] } }, ["cut", "do"]),
      run: async (args) => {
        const c = Cuts.cutsOf(project())[args.cut - 1];
        if (!c) throw new Error(`There is no cut ${args.cut}`);
        if (!app.scoreCut) throw new Error("Not available here");
        if (args.do === "generate" && !(await app.confirm(`Generate the score of “${c.name}”?`))) return { declined: true };
        return app.scoreCut(c, args.do);
      },
    },
    {
      name: "separate_vocals",
      description: "Split music cues' takes into their vocals and the instrumental (UVR's models, on this PC), so the vocals can be taken out (vocals off) or kept only between the lines with the instrumental under the words (vocals gaps, the default once split). Use it when the user wants a song's vocals out, or the music under dialogue without its words.",
      parameters: obj({ cues: arr(int("Cue number"), "Which music cues"), vocals: { type: "string", enum: ["gaps", "off"], description: "How to play them once split (default gaps)" } }, ["cues"]),
      run: async ({ cues, vocals }) => {
        const list = cues.map(cueAt);
        const bad = list.find((c) => c.kind !== "music" || !c.audio);
        if (bad) throw new Error(`Cue ${Score.cuesOf(project()).indexOf(bad) + 1} is ${bad.kind !== "music" ? "not music" : "not made yet: generate it first"}`);
        if (!app.separateStems) throw new Error("Splitting vocals is not available here");
        for (const c of list) if (vocals) c.vocals = vocals;
        const done = [];
        for (const c of list) done.push(await app.separateStems(c));
        changed();
        return { split: done.filter((d) => d.ok).length, failed: done.filter((d) => !d.ok).map((d) => d.error), next: "the next Sync (or Fill cut) places the instrumental and the vocals" };
      },
    },
    {
      name: "delete_cues",
      description: "Remove cues from the score, by their numbers from list_cues.",
      parameters: obj({ cues: arr(int("Cue number"), "Cue numbers") }, ["cues"]),
      run: ({ cues }) => {
        const gone = new Set(cues.map(cueAt));
        const sc = Score.ensureScore(project());
        sc.cues = sc.cues.filter((c) => !gone.has(c));
        changed();
        return { deleted: gone.size, left: sc.cues.length };
      },
    },
    {
      name: "spot_score",
      description: "Have the text model write the whole score from the shots: where music plays and what it is, what each place sounds like, which effects the shots need. replace: write its earlier cues again (cues the user or you changed stay).",
      parameters: obj({ replace: bool("Write the cues it wrote earlier again") }),
      run: async ({ replace }) => {
        if (replace && !(await app.confirm("Write the score's cues again (the ones changed by hand stay)?"))) return { declined: true };
        return app.spotScore(!!replace);
      },
    },
    {
      name: "generate_score",
      description: "Make the audio of cues: the given ones (numbers from list_cues), or every cue that is missing or out of date. A new take is added to each; takes: how many.",
      parameters: obj({ cues: arr(int("Cue number"), "Which cues (omit for every one that is due)"), takes: int("Takes of each (default 1)") }),
      run: async ({ cues, takes }) => {
        const p = project();
        const list = cues && cues.length ? cues.map(cueAt) : Score.pendingCues(p, config());
        if (!list.length) return { nothingToDo: "every cue is up to date (name cues to make new takes of them)" };
        const many = list.length > 3 && !(cues && cues.length);
        if (!(await app.confirm(`Generate ${list.length} cue${list.length === 1 ? "" : "s"} of the score (${list.map((c) => c.title || c.kind).join(", ")})${takes > 1 ? `, ${takes} takes each` : ""}?`, { always: many }))) return { declined: true };
        return app.generateCues(list, Math.max(1, Number(takes) || 1));
      },
    },
    {
      name: "log_issue",
      description: "Log something wrong in the pictures, when the user points it out (\"the owl has two heads in shot 4\", \"Merlin's beard should be white\"). It is kept, and every new picture it concerns is checked for it by a model that can see, and corrected when it is there. scope: shot (this shot only), film (every shot of this film it concerns), always (every film). fixNow: correct the shot's current picture at once.",
      parameters: obj({ text: str("What is wrong, in the user's words, as a clear sentence"), shot: int("Shot number (for scope shot, and for fixNow)"), scope: { type: "string", enum: ["shot", "film", "always"] }, fixNow: bool("Correct the shot's current picture now") }, ["text"]),
      run: async ({ text, shot, scope, fixNow }) => {
        const s = shot ? shotAt(shot) : null;
        const sc = scope || (s ? "shot" : "film");
        if (sc === "shot" && !s) throw new Error("Say which shot (or use scope film)");
        if (fixNow && !(await app.confirm(`Log the issue and correct shot ${shot}'s picture now?`))) return { declined: true };
        return app.logIssue({ text, scope: sc, shot: s, fixNow: !!fixNow && !!s });
      },
    },
    {
      name: "list_issues",
      description: "The issues logged for the pictures (this film's and every film's), and what the last check of each shot's picture saw.",
      parameters: obj({}),
      run: () => app.issues(),
    },
    {
      name: "select_take",
      description: "Choose which take of a shot's image or video (or of a line's voice) is used. Versions are listed by get_shot.",
      parameters: obj({ shot: int("Shot number"), kind: { type: "string", enum: ["image", "video", "voice"] }, version: int("Take version to use"), line: int("Line number within the shot (voice only)") }, ["shot", "kind", "version"]),
      run: ({ shot, kind, version, line }) => {
        const s = shotAt(shot);
        const owner = kind === "voice" ? s.lines[Number(line || 1) - 1] : s;
        if (!owner) throw new Error(`Shot ${shot} has no line ${line}`);
        const k = kind === "voice" ? "audio" : kind;
        const take = P.takesOf(owner, k).find((t) => t.version === version);
        if (!take) throw new Error(`No ${kind} take v${version} (available: ${P.takesOf(owner, k).map((t) => `v${t.version}`).join(", ") || "none"})`);
        P.selectTake(owner, k, take.file);
        changed();
        return { selected: `${kind} v${version}`, shot };
      },
    },
    {
      name: "list_takes",
      description: "All takes of a shot: image and video versions (which is selected, seed, duration, mode) and voice takes per line.",
      parameters: obj({ shot: int("Shot number") }, ["shot"]),
      run: ({ shot }) => {
        const s = shotAt(shot);
        const list = (owner, k) => P.takesOf(owner, k).map((t) => ({ version: t.version, selected: !!owner[k] && owner[k].file === t.file, ...(t.seed != null ? { seed: t.seed } : {}), ...(t.duration ? { seconds: Math.round(t.duration * 10) / 10 } : {}), ...(t.mode ? { mode: t.mode } : {}) }));
        return { image: list(s, "image"), video: list(s, "video"), voice: s.lines.map((l, i) => ({ line: i + 1, speaker: l.speaker, takes: list(l, "audio") })) };
      },
    },
    {
      name: "read_cut",
      description: "Lock the project to the sequence that is active in Premiere: adopt the user's trims, shot order, deleted shots and line timing. Run after the user edited an animatic.",
      parameters: obj({}),
      run: async () => ({ result: await app.readCut() }),
    },
    {
      name: "fill_cut",
      description: "Put the currently selected takes into the locked Premiere sequence in place (pictures and re-voiced lines), without touching the rest of the edit.",
      parameters: obj({}),
      run: async () => {
        if (!project().cut) throw new Error("No locked cut: read_cut first");
        if (!(await app.confirm(`Update “${project().cut.name}” in Premiere with the selected takes?`))) return { declined: true };
        return { result: await app.fillCut() };
      },
    },
    {
      name: "unlock_cut",
      description: "Stop following the locked Premiere cut; shot lengths follow the dialogue again.",
      parameters: obj({}),
      run: () => { app.unlockCut(); return { unlocked: true }; },
    },
    {
      name: "sync_animatic",
      description: "Build a new animatic sequence in Premiere with the best media per shot (video → still → placeholder card) and the voice track.",
      parameters: obj({}),
      run: async () => {
        if (!(await app.confirm("Create a new animatic sequence in Premiere?"))) return { declined: true };
        return { result: await app.syncAnimatic() };
      },
    },
  ];
  return tools;

  function costly(name, description, kind, select, question) {
    return {
      name, description, costly: true,
      parameters: obj({
        shots: shotsArg,
        regenerate: bool("Add a new take even if up to date (default: only missing/outdated). Only with the shots named"),
        ...(kind === "tts" ? {} : { takes: int("How many takes to make per shot (default 1)") }),
      }),
      run: async (args) => {
        const takes = kind === "tts" ? 1 : Math.max(1, Math.min(5, Number(args.takes) || 1));
        const redo = args.regenerate || takes > 1;
        // Redoing what is there is only for the shots the user named: never the whole film by default.
        if (redo && !(Array.isArray(args.shots) && args.shots.length)) throw new Error("Name the shots to make again (shots). Without shots, only what is missing or out of date is made: call it without regenerate for that.");
        const items = select({ ...args, regenerate: redo });
        if (!items.length) return { nothingToDo: "everything selected is already up to date (pass regenerate to add a take)" };
        // More than a few: new takes of what exists, or everything due in the film (no shots named): the user says yes, even with auto-approve on.
        const named = Array.isArray(args.shots) && args.shots.length > 0;
        const many = items.length > 3 && (redo || !named);
        if (!(await app.confirm(question(items.length * takes), { always: many }))) return { declined: true };
        return app.generate(kind, items, takes);
      },
    };
  }
}

module.exports = { createTools, systemPrompt, overview, shotSummary };
