/* The score: decoding and mixing audio, spotting by the text model, generating cues through
 * ComfyUI, and where the mixed clips go on a new timeline and in a locked cut. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const A = require("../lib/audio.js");
const Score = require("../lib/score.js");
const C = require("../lib/cut.js");
const P = require("../lib/pipeline.js");
const W = require("../lib/workflow.js");
const { ComfyClient } = require("../lib/comfy.js");
const { mergeConfig } = require("../lib/config.js");
const { builtinScoreWorkflows } = require("../lib/preset-workflows.js");
const { response, mockFetch, memoryIO } = require("./helpers.js");

const fixture = (name) => new Uint8Array(fs.readFileSync(path.join(__dirname, "fixtures", name)));
const db = (x) => 20 * Math.log10(x);

/** A sine as decoded audio: `seconds` long, peaking at `amp`. */
function tone(seconds, amp = 0.5, rate = 48000, hz = 440) {
  const n = Math.round(seconds * rate), ch = new Float32Array(n);
  for (let i = 0; i < n; i++) ch[i] = amp * Math.sin((2 * Math.PI * hz * i) / rate);
  return { sampleRate: rate, channels: [ch, ch.slice()] };
}
const peakIn = (ch, from, to, rate = 48000) => { let p = 0; for (let i = Math.round(from * rate); i < Math.round(to * rate); i++) p = Math.max(p, Math.abs(ch[i])); return p; };

function story() {
  const line = (id, speaker, text, duration) => ({ id, speaker, text, direction: "", voice: "", audio: { file: `audio/${id}.wav`, duration, key: "k", version: 1 } });
  const shot = (id, title, location, duration, lines = []) => ({ id, title, characters: [], location, time: "Night", framing: "", description: `${title} happens.`, imagePrompt: "", motionPrompt: "", duration, lines, refs: [] });
  return {
    version: 3, title: "Checked Twice", script: "", look: "", cast: [], pendingJobs: [], cut: null,
    locations: [{ name: "Kitchen", description: "Warm 1990s family kitchen.", traits: { props: "a round oak table" }, refs: [], sheets: [] }],
    shots: [
      shot("s1", "The house", "Street", 4),
      shot("s2", "Dinner", "Kitchen", 6, [line("l1", "Claire", "Eat up, it is getting cold.", 2)]),
      shot("s3", "His face", "Kitchen", 5),
      shot("s4", "Lights out", "Kitchen", 5),
    ],
  };
}

test("FLAC is decoded bit for bit, and WAV is written back as it was read", () => {
  const flac = A.decodeFlac(fixture("tone.flac"));
  const wav = A.decodeWav(fixture("tone.wav"));
  assert.equal(flac.sampleRate, 16000);
  assert.equal(flac.channels.length, 2);
  assert.equal(flac.channels[0].length, wav.channels[0].length);
  for (let c = 0; c < 2; c++) assert.deepEqual(flac.channels[c], wav.channels[c], `channel ${c} matches ffmpeg's decoding`);
  assert.ok(A.peakOf(flac) > 0.2, "there is sound in it");

  const again = A.decodeAudio(A.encodeWav(flac.channels, flac.sampleRate, 16));
  assert.deepEqual(again.channels[1], flac.channels[1], "16-bit samples survive a round trip");
  const deep = A.decodeWav(A.encodeWav(flac.channels, flac.sampleRate, 24));
  assert.ok(deep.channels[0].every((v, i) => Math.abs(v - flac.channels[0][i]) < 1e-6), "24-bit too");
  assert.equal(A.decodeAudio(Uint8Array.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 0xff, 0xfb])), null, "an MP3 is not something this can decode");
});

test("a mix brings each clip to its level, fades it, loops ambience and ducks music under speech", () => {
  // Level: whatever the source peaks at, the clip peaks at its level.
  const [l] = A.renderMix({ seconds: 2, members: [{ audio: tone(2, 0.2), offset: 0, duration: 2, level: -6 }] });
  assert.ok(Math.abs(db(peakIn(l, 0.5, 1.5)) + 6) < 0.1, "a quiet take is brought up to -6 dB");

  // Fades and position.
  const [f] = A.renderMix({ seconds: 4, members: [{ audio: tone(2), offset: 1, duration: 2, level: 0, fadeIn: 0.5, fadeOut: 0.5 }] });
  assert.equal(peakIn(f, 0, 0.99), 0, "nothing before the clip starts");
  assert.ok(peakIn(f, 1, 1.05) < 0.1 && peakIn(f, 2.95, 3) < 0.1, "faded at both ends");
  assert.ok(peakIn(f, 1.8, 2.2) > 0.99, "full level in the middle");
  assert.equal(peakIn(f, 3.01, 4), 0, "and nothing after it ends");

  // A clip shorter than its slot: ambience loops (with a crossfade, so there is no hole), an effect just ends.
  const [amb] = A.renderMix({ seconds: 10, members: [{ audio: tone(3), offset: 0, duration: 10, level: 0, loop: true }] });
  for (let t = 0.5; t < 9.5; t += 0.5) assert.ok(peakIn(amb, t, t + 0.4) > 0.6, `ambience still sounds at ${t}s`);
  const [fx] = A.renderMix({ seconds: 10, members: [{ audio: tone(3), offset: 0, duration: 10, level: 0 }] });
  assert.equal(peakIn(fx, 3.1, 10), 0, "an effect is not repeated");

  // Ducking: 9 dB down while a line plays, back up after it.
  const [m] = A.renderMix({ seconds: 10, members: [{ audio: tone(10), offset: 0, duration: 10, level: -12, duck: { windows: [[4, 6]], depth: 9, attack: 0.3, release: 0.6 } }] });
  assert.ok(Math.abs(db(peakIn(m, 1, 3)) + 12) < 0.1, "music at its level");
  assert.ok(Math.abs(db(peakIn(m, 4.2, 5.8)) + 21) < 0.2, "9 dB lower under the line");
  assert.ok(Math.abs(db(peakIn(m, 7, 9)) + 12) < 0.1, "and back afterwards");

  // Sources at another sample rate are resampled: two seconds stay two seconds.
  const [r] = A.renderMix({ seconds: 3, members: [{ audio: tone(2, 0.5, 44100), offset: 0, duration: 3, level: 0 }] });
  assert.ok(peakIn(r, 1.8, 1.95) > 0.9 && peakIn(r, 2.05, 3) === 0);
});

test("spotting: the text model writes the cues; what it gets wrong is put right, and the user's cues stay", async () => {
  const project = story();
  const config = mergeConfig({});
  let asked = null;
  const reply = {
    music: [
      {
        from: 2, at: 2.3, to: 4, why: "The talk dies and he is alone with it", title: "Owen's theme", prompt: "intimate cinematic underscore, solo felt piano, no drums", bpm: 72, key: "d minor",
        hits: [{ shot: 4, at: 1, what: "The lights go out" }, { shot: 1, at: 1, what: "before the cue begins" }, { shot: 2, at: 2.5, what: "right where it starts" }, { shot: 4, at: 99, what: "past the end of the shot" }],
      },
      { from: 1, to: 2, title: "Opening", prompt: "soft strings, slow", bpm: 900, key: "H dur" },
      { from: 2, at: 4, to: 3, title: "Too soon", prompt: "harp" },
      { from: 9, to: 12, title: "Nowhere", prompt: "drums" },
    ],
    ambience: [{ from: 2, to: 4, title: "Kitchen at night", prompt: "Quiet kitchen at night, refrigerator hum, a clock ticking." }, { from: 1, to: 1, title: "", prompt: "" }],
    effects: [
      { shot: 2, at: 99, seconds: 60, title: "Plate", prompt: "A ceramic plate set down on a wooden table.", loudness: "soft" },
      { shot: 4, at: 1, seconds: 1, title: "Switch", prompt: "A light switch clicks off.", loudness: "loud" },
      { shot: 7, at: 0, seconds: 1, prompt: "A door." },
    ],
  };
  const r = await Score.spotScore(project, config, async (req) => { asked = req; return JSON.stringify(reply); });
  assert.deepEqual(r, { music: 2, ambience: 1, effects: 2 });
  assert.match(asked.system, /Never ask for speech/);
  assert.match(asked.system, /First find the story's beats/);
  assert.match(asked.prompt, /SHOT 2 \(6\.0s\): Dinner/);
  assert.match(asked.prompt, /0\.3s to 2\.3s Claire: Eat up/, "lines are given with their times, so effects can go between them");
  assert.match(asked.prompt, /Kitchen: Warm 1990s family kitchen/);
  assert.equal(asked.json, true);

  const cues = Score.cuesOf(project);
  const [opening, theme] = cues.filter((c) => c.kind === "music");
  assert.deepEqual([opening.title, opening.shot, opening.toShot, opening.bpm, opening.key], ["Opening", "s1", "s2", 0, ""], "story order; a tempo and key that make no sense are dropped");
  assert.deepEqual([theme.shot, theme.at, theme.toShot, theme.bpm, theme.key], ["s2", 2.3, "s4", 72, "D minor"], "a cue may begin inside a shot, on the beat of the story it answers");
  assert.equal(theme.why, "The talk dies and he is alone with it");
  assert.deepEqual(theme.hits, [{ shot: "s4", at: 1, note: "The lights go out" }, { shot: "s4", at: 4, note: "past the end of the shot" }], "hits lie inside the cue and inside their shot");
  assert.ok(!cues.some((c) => c.title === "Too soon"), "a change needs a few seconds after the one before it");
  // The cue that begins while another plays takes over from it.
  const layout = Score.musicLayout(project, Score.shotSpans(project, config));
  assert.deepEqual(layout.map((x) => [x.cue.title, x.start, x.end, x.joinPrev, x.joinNext, x.hits]), [["Opening", 0, 6.3, false, true, []], ["Owen's theme", 6.3, 20, true, false, [16, 19]]]);
  assert.ok(Math.abs(Score.neededSeconds(project, config, opening) - 6.3) < 1e-9, "and the first only has to last until then");
  const [plate, sw] = cues.filter((c) => c.kind === "sfx");
  assert.deepEqual([plate.shot, plate.at, plate.seconds, plate.gain], ["s2", 5.7, 12, -8], "an effect stays inside its shot and within what one generation can be");
  assert.equal(sw.gain, 4);
  assert.equal(project.score.spotted, true);

  // Spotting again: the model's cues are rewritten, the user's stay, and an unchanged cue keeps its takes.
  theme.audio = { file: "score/music_theme_v1.wav", version: 1 };
  theme.audioTakes = [theme.audio];
  plate.prompt = "A heavy stoneware plate set down hard."; plate.by = "user";
  const second = { ...reply, effects: [] };
  const r2 = await Score.spotScore(project, config, async (req) => { asked = req; return JSON.stringify(second); }, { replace: true });
  assert.deepEqual(r2, { music: 2, ambience: 1, effects: 0 });
  assert.match(asked.prompt, /Already in the score[^]*effect, shot 2 at 5\.7s: A heavy stoneware plate/);
  const after = Score.cuesOf(project);
  assert.deepEqual(after.filter((c) => c.kind === "sfx").map((c) => c.prompt), ["A heavy stoneware plate set down hard."]);
  assert.equal(after.find((c) => c.title === "Owen's theme").audio.file, "score/music_theme_v1.wav");
});

test("built-in score workflows: ACE-Step for music, Stable Audio for sound; a loaded workflow replaces one", () => {
  const cfg = mergeConfig({}).score.providers.comfyui;
  const w = W.scoreWorkflows(cfg);
  assert.ok(w.musicBuiltin && w.soundBuiltin);
  assert.equal(W.pickScoreWorkflow(cfg, "music").workflow[5].class_type, "TextEncodeAceStepAudio1.5");
  assert.equal(W.pickScoreWorkflow(cfg, "sfx").workflow[1].inputs.ckpt_name, "stable_audio_3_medium.safetensors");
  assert.equal(W.pickScoreWorkflow(cfg, "ambience").job, "sound");
  const { MUSIC_MODELS } = require("../lib/preset-workflows.js");
  for (const wf of [builtinScoreWorkflows().sound, ...Object.keys(MUSIC_MODELS).map((id) => builtinScoreWorkflows(id).music)]) {
    assert.deepEqual(W.missingPlaceholders(wf, "score", "musicWorkflow"), []);
    // Every link points at a node that exists, and every placeholder is one the plugin fills.
    for (const node of Object.values(wf)) for (const v of Object.values(node.inputs)) if (Array.isArray(v)) assert.ok(wf[v[0]], `link to node ${v[0]}`);
    for (const name of require("../lib/util.js").findPlaceholders(wf)) assert.ok(W.PLACEHOLDERS.score[name], `{{${name}}} is filled`);
  }
  assert.equal(W.matchesBuiltin(JSON.parse(JSON.stringify(builtinScoreWorkflows().music))), "music");

  // A stock export without placeholders gets them where they belong.
  const raw = JSON.parse(JSON.stringify(builtinScoreWorkflows().sound).replace(/"\{\{prompt\}\}"/, '"rain"').replace(/"\{\{duration\}\}"/, "30").replace(/"\{\{seed\}\}"/, "5").replace(/"\{\{filename_prefix\}\}"/, '"audio/x"'));
  const auto = W.autoPlaceholders(raw, "score", "soundWorkflow");
  assert.equal(auto.workflow[3].inputs.text, "{{prompt}}");
  assert.equal(auto.workflow[5].inputs.seconds, "{{duration}}");
  assert.equal(auto.workflow[6].inputs.seed, "{{seed}}");
  assert.deepEqual(auto.missing, []);

  const mine = { 1: { class_type: "X", inputs: { text: "{{prompt}}" } } };
  assert.equal(W.pickScoreWorkflow({ ...cfg, musicWorkflow: mine }, "music").workflow, mine);
  assert.equal(W.pickScoreWorkflow({ ...cfg, builtinWorkflows: false }, "sfx").workflow, null);
  assert.match(P.configIssues(mergeConfig({ score: { providers: { comfyui: { soundWorkflow: { 1: { class_type: "X", inputs: {} } } } } } })).join(" "), /ComfyUI sound workflow has no \{\{prompt\}\}/);
});

test("the music model is a choice: ACE-Step Turbo, ACE-Step SFT or MiniMax Music 3, and a take remembers which made it", async () => {
  const { MUSIC_MODELS, builtinScoreWorkflows: builtin } = require("../lib/preset-workflows.js");
  const M = require("../lib/models.js");
  assert.deepEqual(Object.keys(MUSIC_MODELS), ["ace-step-turbo", "ace-step-sft", "minimax-music-3"]);
  assert.equal(mergeConfig({}).score.providers.comfyui.musicModel, "ace-step-turbo");
  const cfgOf = (musicModel) => mergeConfig({ score: { providers: { comfyui: { musicModel } } } });
  const pick = (model) => W.pickScoreWorkflow(cfgOf(model).score.providers.comfyui, "music");

  // The quality variant of the same family: the full model, 50 steps with CFG, the same encoders and VAE.
  const turbo = pick("ace-step-turbo").workflow, sft = pick("ace-step-sft").workflow;
  assert.deepEqual([turbo[1].inputs.unet_name, turbo[8].inputs.steps, turbo[8].inputs.cfg], ["acestep_v1.5_xl_turbo_bf16.safetensors", 8, 1]);
  assert.deepEqual([sft[1].inputs.unet_name, sft[8].inputs.steps, sft[8].inputs.cfg], ["acestep_v1.5_xl_sft_bf16.safetensors", 50, 7]);
  assert.deepEqual([sft[2].inputs, sft[3].inputs], [turbo[2].inputs, turbo[3].inputs]);
  assert.deepEqual(M.modelFilesIn(sft)[0], "acestep_v1.5_xl_sft_bf16.safetensors");
  assert.deepEqual([pick("ace-step-sft").model, pick("something else").model, pick("something else").workflow === turbo], ["ace-step-sft", "ace-step-turbo", true], "an unknown name means the default");
  assert.equal(W.pickScoreWorkflow(cfgOf("minimax-music-3").score.providers.comfyui, "sfx").workflow, builtin().sound, "the sound model is the same whichever makes the music");

  // MiniMax Music 3: the graph of ComfyUI's template.
  const mm = pick("minimax-music-3").workflow;
  assert.deepEqual(Object.values(mm).map((n) => n.class_type), ["UNETLoader", "CLIPLoader", "VAELoader", "MiniMaxMusic3TextEncode", "ConditioningZeroOut", "EmptyMiniMaxMusic3LatentAudio", "KSampler", "VAEDecodeAudio", "SaveAudio"]);
  assert.deepEqual(mm[2].inputs, { clip_name: "minimax_music3_text_encoder_pruned_int8_convrot.safetensors", type: "minimax", device: "default" });
  assert.deepEqual([mm[8].inputs.steps, mm[8].inputs.cfg, mm[8].inputs.sampler_name, mm[8].inputs.scheduler], [30, 1.7, "euler", "simple"]);
  assert.deepEqual(mm[7].inputs.seconds, ["5", 1], "the latent is as long as the text encoder says the piece is");
  assert.deepEqual(M.modelFilesIn(mm), ["minimax_music3_dit_fp16.safetensors", "minimax_music3_text_encoder_pruned_int8_convrot.safetensors", "minimax_music3_dav.safetensors"]);
  for (const name of M.modelFilesIn(mm)) assert.match(M.MODEL_FILES[name].url, /^https:\/\/huggingface\.co\/Comfy-Org\/MiniMax-Music-3\/resolve\/main\//);
  assert.equal(W.matchesBuiltin(JSON.parse(JSON.stringify(mm))), "music");
  assert.equal(W.matchesBuiltin(JSON.parse(JSON.stringify(sft))), "music");

  // A cue made with it: a caption in the model's three parts, instrumental, with the tempo and key; the take says who made it.
  const project = story();
  const config = cfgOf("minimax-music-3");
  const io = memoryIO();
  Score.applySpotting(project, config, { music: [{ from: 1, to: 4, title: "Theme", prompt: "solo piano, slow", bpm: 70, key: "A minor" }] });
  const [music] = Score.cuesOf(project);
  const queued = [], logs = [];
  const fetch = mockFetch([
    ["/prompt", (url, init) => { queued.push(JSON.parse(init.body).prompt); return response({ prompt_id: "p1" }); }],
    ["/history/p1", () => response({ p1: { status: { completed: true }, outputs: { 10: { audio: [{ filename: "cue_00001_.flac", subfolder: "aistoryboard", type: "output" }] } } } })],
    ["/view?", () => response(fixture("tone.flac"))],
  ]);
  const ctx = { log: (m) => logs.push(m), comfy: new ComfyClient({ fetch, pollMs: 1 }) };
  const take = await Score.generateCue({ project, cue: music, config, io, ctx });
  const enc = queued[0][5].inputs;
  assert.equal(enc.caption, "Global Metadata: Instrumental film score, 70 BPM, A minor. Style and mood: solo piano, slow\n\n"
    + "Vocal Details: Instrumental: no vocals of any kind, no singing, humming or spoken words. The lead instrument carries the melody.\n\n"
    + "Arrangement: One continuous instrumental piece that keeps its tempo from the first bar to the last. Instruments and how the piece develops: solo piano, slow");
  assert.deepEqual([enc.lyrics, enc.max_duration, enc.seed, enc.cfg_scale, enc.top_k], ["[Instrumental]", 25, music.seed, 1.7, 50]);
  assert.equal(queued[0][8].inputs.seed, music.seed);
  assert.equal(take.model, "minimax-music-3");
  // This model ends a piece when it thinks it is over. The Log says so, and the cue is not made again at every run.
  assert.match(logs.join("\n"), /⚠ Theme: the model ended this take after 0\.3s of the 20\.0s its shots need, so the music stops early there\. \+ Take makes another one/);
  assert.equal(Score.cueStatus(project, config, music).status, "ok");
  assert.deepEqual(Score.pendingCues(project, config), []);
  project.shots[3].duration = 30; // the film grew: now more is needed than was asked for
  assert.deepEqual(Score.cueStatus(project, config, music), { status: "stale", reason: "too short for its shots now" });
  project.shots[3].duration = 5;

  // Changing the model leaves the music alone; + Take makes one with the model chosen now, beside the first.
  config.score.providers.comfyui.musicModel = "ace-step-sft";
  assert.equal(Score.cueStatus(project, config, music).status, "ok", "the take of the other model is still the cue's music");
  const second = await Score.generateCue({ project, cue: music, config, io, ctx });
  assert.deepEqual([second.version, second.model, queued[1][1].inputs.unet_name, queued[1][5].class_type], [2, "ace-step-sft", "acestep_v1.5_xl_sft_bf16.safetensors", "TextEncodeAceStepAudio1.5"]);
  assert.deepEqual(P.takesOf(music, "audio").map((t) => t.model), ["minimax-music-3", "ace-step-sft"]);
  // A workflow of the user's own names no model.
  config.score.providers.comfyui.musicWorkflow = { 1: { class_type: "SaveAudio", inputs: { text: "{{prompt}}", filename_prefix: "{{filename_prefix}}" } } };
  const third = await Score.generateCue({ project, cue: music, config, io, ctx });
  assert.equal(third.model, undefined);
});

test("a cue is generated through ComfyUI, kept as WAV, and knows when it is out of date", async () => {
  const project = story();
  const config = mergeConfig({});
  const io = memoryIO();
  Score.applySpotting(project, config, {
    music: [{ from: 1, to: 4, title: "Theme", prompt: "solo piano, slow", bpm: 70, key: "A minor" }],
    effects: [{ shot: 2, at: 3, seconds: 2.2, title: "Plate", prompt: "A plate set down on a table." }],
  });
  const [music, plate] = Score.cuesOf(project);
  assert.deepEqual(Score.pendingCues(project, config), [music, plate]);
  assert.equal(Score.neededSeconds(project, config, music), 20, "the four shots are 4 + 6 + 5 + 5 seconds");

  const queued = [];
  const fetch = mockFetch([
    ["/prompt", (url, init) => { queued.push(JSON.parse(init.body).prompt); return response({ prompt_id: "p1" }); }],
    ["/history/p1", () => response({ p1: { status: { completed: true }, outputs: { 10: { audio: [{ filename: "cue_00001_.flac", subfolder: "aistoryboard", type: "output" }] } } } })],
    ["/view?", () => response(fixture("tone.flac"))],
  ]);
  const ctx = { log() {}, comfy: new ComfyClient({ fetch, pollMs: 1 }) };

  const take = await Score.generateCue({ project, cue: music, config, io, ctx });
  assert.match(take.file, /^score\/music_theme_.{4}_v1\.wav$/);
  assert.ok(Math.abs(take.duration - 0.25) < 0.01, "the length is read from the audio itself");
  assert.deepEqual(A.decodeWav(io.files.get(take.file)).channels[0], A.decodeFlac(fixture("tone.flac")).channels[0], "ComfyUI's FLAC became a WAV with the same samples");
  const enc = queued[0][5].inputs;
  assert.deepEqual([enc.tags, enc.lyrics, enc.bpm, enc.keyscale, enc.duration, enc.timesignature], ["solo piano, slow", "[Instrumental]", 70, "A minor", 25, "4"], "music is made a little longer than its shots: room to start on a later bar");
  assert.equal(queued[0][7].inputs.seconds, 25);
  assert.deepEqual([take.bpm, take.beat], [70, null], "a quarter of a second has no beat to find");
  assert.equal(queued[0][8].inputs.seed, music.seed);
  assert.match(queued[0][10].inputs.filename_prefix, /^aistoryboard\/music_theme_/);

  await Score.generateCue({ project, cue: plate, config, io, ctx });
  assert.equal(queued[1][3].inputs.text, "A plate set down on a table. Length: 3 seconds", "Stable Audio's captions end with the length");
  assert.equal(queued[1][5].inputs.seconds, 3);

  assert.equal(Score.cueStatus(project, config, plate).status, "ok");
  assert.deepEqual(Score.cueStatus(project, config, music), { status: "stale", reason: "too short for its shots now" }, "a quarter second of music does not cover twenty");
  plate.prompt = "A glass set down.";
  assert.equal(Score.cueStatus(project, config, plate).reason, "description changed");
  plate.shot = "gone";
  assert.equal(Score.cueStatus(project, config, plate).status, "orphan");

  // A second take is added beside the first and gets its own seed.
  const two = await Score.generateCue({ project, cue: music, config, io, ctx });
  assert.equal(two.version, 2);
  assert.equal(queued[2][8].inputs.seed, music.seed + 1);
  assert.equal(P.takesOf(music, "audio").length, 2);

  // A model file that is not installed: the error says what the built-in workflow needs.
  const refuse = mockFetch([["/prompt", () => response({ error: { type: "prompt_outputs_failed_validation" }, node_errors: { 1: { errors: [{ type: "value_not_in_list" }] } } }, { status: 400 })]]);
  await assert.rejects(Score.generateCue({ project, cue: music, config, io, ctx: { log() {}, comfy: new ComfyClient({ fetch: refuse, pollMs: 1 }) } }), /ACE-Step 1\.5XL Turbo” template/);
});

/** A story whose cues all have a decodable take on disk. */
async function scored() {
  const project = story();
  const config = mergeConfig({});
  const io = memoryIO();
  Score.applySpotting(project, config, {
    music: [{ from: 1, to: 2, title: "Opening", prompt: "strings" }, { from: 4, to: 4, title: "Close", prompt: "piano" }],
    ambience: [{ from: 2, to: 4, title: "Kitchen", prompt: "Kitchen hum." }],
    effects: [{ shot: 2, at: 4, seconds: 1, title: "Plate", prompt: "A plate." }, { shot: 4, at: 1, seconds: 1, title: "Switch", prompt: "A switch." }],
  });
  for (const [i, cue] of Score.cuesOf(project).entries()) {
    const file = `score/take${i}.wav`;
    io.files.set(file, A.encodeWav(tone(3, 0.4, 16000).channels, 16000, 16));
    cue.audio = { file, duration: 3, key: Score.cueKey(cue, config), version: 1 };
    cue.audioTakes = [cue.audio];
  }
  return { project, config, io };
}
const brief = (clips) => clips.map((c) => `A${c.track + 1} ${c.start}+${c.duration} [${c.cues.length}]`);

test("on the timeline: music and sound on their own tracks, overlapping cues mixed into one clip, music ducked under the lines", async () => {
  const { project, config, io } = await scored();
  // Shots: s1 0-4, s2 4-10 (Claire speaks 4.25-6.25), s3 10-15, s4 15-20.
  const plan = Score.planScore(project, config, { audioTracks: 4 });
  assert.deepEqual(brief(plan.clips), ["A3 0+10 [1]", "A3 15+5 [1]", "A4 4+16 [3]"], "the two effects fall inside the ambience and are mixed into its clip");
  const opening = plan.clips[0].members[0];
  assert.deepEqual(opening.duck, { windows: [[4.15, 6.35]], depth: 9, attack: 0.3, release: 0.6 }, "the line, with a little air around it");
  assert.equal(opening.level, -12);
  assert.equal(plan.clips[1].members[0].duck, undefined, "nobody speaks in the last shot");
  const bed = plan.clips[2].members;
  assert.deepEqual(bed.map((m) => [m.offset, m.duration, m.level, m.loop]), [[0, 16, -24, true], [4, 1, -8, false], [12, 1, -8, false]]);
  assert.match(plan.clips[0].file, /^score\/mix\/opening_[0-9a-f]+\.wav$/);
  assert.deepEqual(Score.planScore(project, config, { audioTracks: 4 }).clips.map((c) => c.file), plan.clips.map((c) => c.file), "the same plan names the same files");

  // One track short: sound shares the music's track, and everything that overlaps there is one clip.
  assert.deepEqual(brief(Score.planScore(project, config, { audioTracks: 3 }).clips), ["A3 0+20 [5]"]);
  // No track above the dialogue: nothing is placed over the voices, and the log says why.
  const none = Score.planScore(project, config, { audioTracks: 2 });
  assert.deepEqual(none.clips, []);
  assert.match(none.warnings[0], /5 score clip\(s\) were not placed.*Add an audio track/);

  // A muted cue stays off; a louder one changes its clip's file.
  Score.cuesOf(project)[1].muted = true;
  Score.cuesOf(project)[0].gain = 3;
  const changed = Score.planScore(project, config, { audioTracks: 4 });
  assert.deepEqual(brief(changed.clips), ["A3 0+10 [1]", "A4 4+16 [3]"]);
  assert.notEqual(changed.clips[0].file, plan.clips[0].file);
  assert.equal(changed.clips[0].members[0].level, -9);
  Score.cuesOf(project)[1].muted = false;
  Score.cuesOf(project)[0].gain = 0;

  // Making the mixes: each file once, as 48 kHz stereo of exactly the clip's length.
  const logs = [];
  const clips = await Score.prepareScore({ project, config, io, audioTracks: 4, log: (m) => logs.push(m) });
  assert.deepEqual(logs, []);
  assert.equal(clips.length, 3);
  const mix = A.decodeWav(io.files.get(clips[2].file));
  assert.deepEqual([mix.sampleRate, mix.channels.length, mix.channels[0].length], [48000, 2, 16 * 48000]);
  assert.ok(peakIn(mix.channels[0], 14, 15.9) > 0.01, "three seconds of ambience were looped to fill sixteen");
  assert.ok(peakIn(mix.channels[0], 4, 5) > 0.3, "the plate is in there at its own level");
  assert.deepEqual(project.score.placed.map((c) => c.file), clips.map((c) => c.file));
  await Score.prepareScore({ project, config, io, audioTracks: 4 }); // memoryIO refuses to write a file twice
});

test("a new sequence gets the score: the bridge asks for it once it knows the tracks", async () => {
  const { project, config, io } = await scored();
  const plan = P.planTimeline(project, config);
  assert.ok(plan.clips.every((c) => !c.score), "the shot plan itself stays pictures and voices");
  const clips = await Score.prepareScore({ project, config, io, audioTracks: 4 });
  assert.ok(clips.every((c) => c.kind === "audio" && typeof c.track === "number" && io.files.has(c.file)));
});

test("locked cut: the score follows the shots, clips the editor moved are followed, clips taken out stay out", async () => {
  const { project, config, io } = await scored();
  const built = await Score.prepareScore({ project, config, io, audioTracks: 4 });
  project.score.placedIn = "seq-1";
  // The editor's sequence: shots as built, but the closing music slid half a second later.
  const items = [
    ...project.shots.map((s, i) => ({ kind: "video", track: 0, path: `/tmp/story/cards/${s.id}.png`, start: [0, 4, 10, 15][i], end: [4, 10, 15, 20][i] })),
    { kind: "audio", track: 1, path: "/tmp/story/audio/l1.wav", start: 4.25, end: 6.25 },
    ...built.map((c) => ({ kind: "audio", track: c.track, path: `/tmp/story/${c.file}`.replace("/score/", "\\SCORE\\"), start: c.cues.length === 1 && c.start === 15 ? 15.5 : c.start, end: c.start + c.duration })),
  ];
  for (const s of project.shots) s.card = { file: `cards/${s.id}.png` };
  const report = C.applyCut(project, config, io, { name: "Edit", guid: "seq-1", audioTracks: 4, items });
  assert.deepEqual(report.score, { clips: 3, moved: 1, removed: 0 });
  const close = Score.cuesOf(project).find((c) => c.title === "Close");
  assert.deepEqual([close.shot, close.at], ["s4", 0.5], "the cue now starts where its clip was put");
  assert.equal(C.cutStatus(project, config).scoreUpdates, 2, "its mix is made again from the new position: one clip out, one in");
  const fill = await Score.prepareScoreFill({ project, config, io, audioTracks: 4 });
  assert.deepEqual(brief(fill.ops), ["A3 15.5+4.5 [1]"]);
  assert.deepEqual(fill.removals, [{ track: 2, start: 15.5 }]);
  fill.done();
  assert.equal(C.cutStatus(project, config).scoreUpdates, 0);

  // A new take of the plate: only the clip it is mixed into is replaced.
  const plate = Score.cuesOf(project).find((c) => c.title === "Plate");
  io.files.set("score/plate2.wav", A.encodeWav(tone(1, 0.3, 16000).channels, 16000, 16));
  P.addTake(plate, "audio", { file: "score/plate2.wav", duration: 1, key: Score.cueKey(plate, config), version: 2 });
  const second = Score.planScoreFill(project, config);
  assert.deepEqual([brief(second.ops), second.removals], [["A4 4+16 [3]"], [{ track: 3, start: 4 }]]);

  // The editor deletes the opening music from that sequence: reading the cut again takes the cue off.
  const without = items.filter((it) => !(it.kind === "audio" && it.track === 2 && it.start === 0));
  const again = C.applyCut(project, config, io, { name: "Edit", guid: "seq-1", audioTracks: 4, items: without });
  assert.equal(again.score.removed, 1);
  assert.equal(Score.cuesOf(project).find((c) => c.title === "Opening").cutMuted, true);
  assert.ok(!Score.planScoreFill(project, config).ops.some((c) => c.start === 0 && c.track === 2), "it is not put back");
  // Another sequence that never had the score: nothing counts as removed there.
  C.applyCut(project, config, io, { name: "Other", guid: "seq-2", audioTracks: 4, items: without.filter((it) => it.kind === "video") });
  assert.ok(Score.cuesOf(project).every((c) => !c.cutMuted));
  assert.equal(Score.planScoreFill(project, config).ops.length, 3, "and Fill cut puts the whole score into it");

  C.clearCut(project);
  assert.equal(project.score.inCut, undefined);
  assert.deepEqual(Score.planScoreFill(project, config).ops, [], "no locked cut, nothing to fill");
});

/* ---------------- beats ---------------- */

/** Music with a pulse: a drum on every beat (the first of four lower and louder), a bass note per bar, a held chord. */
function song({ bpm, offset = 0, seconds = 20, rate = 16000 }) {
  const n = Math.round(seconds * rate), ch = new Float32Array(n), beat = 60 / bpm;
  const add = (t, len, fn) => { const s = Math.round(t * rate); for (let i = 0; i < len * rate && s + i < n; i++) ch[s + i] += fn(i / rate); };
  for (let b = 0; offset + b * beat < seconds; b++) {
    const t = offset + b * beat, one = b % 4 === 0;
    add(t, 0.2, (x) => (one ? 0.8 : 0.45) * Math.exp(-x * 22) * Math.sin(2 * Math.PI * (one ? 60 : 180) * x + 6 * Math.exp(-x * 40)));
    if (one) add(t, beat * 4, (x) => 0.25 * Math.min(1, x / 0.01) * Math.exp(-x) * Math.sin(2 * Math.PI * 55 * x));
  }
  for (let i = 0; i < n; i++) { const x = i / rate; ch[i] += 0.08 * (Math.sin(2 * Math.PI * 220 * x) + Math.sin(2 * Math.PI * 277.2 * x)) * (0.6 + 0.4 * Math.sin(x * 0.9)); }
  return { sampleRate: rate, channels: [ch, ch.slice()] };
}
/** Music without one: slow swells. */
function drone(seconds = 20, rate = 16000) {
  const ch = new Float32Array(Math.round(seconds * rate));
  for (let i = 0; i < ch.length; i++) { const x = i / rate; ch[i] = 0.3 * Math.sin(2 * Math.PI * 110 * x + 2 * Math.sin(x * 0.3)) * (0.5 + 0.5 * Math.sin(x * 0.5)) + 0.2 * Math.sin(2 * Math.PI * 164.8 * x) * (0.5 + 0.5 * Math.sin(x * 0.31 + 1)); }
  return { sampleRate: rate, channels: [ch] };
}
const near = (a, b, tol) => Math.abs(a - b) <= tol;

test("the beat of a piece of music is found: tempo, first beat, downbeat, and how sure that is", () => {
  for (const [bpm, asked, offset, seconds] of [[96, 96, 0.37, 20], [70.6, 71, 0.52, 90], [131.3, 128, 0.25, 12]]) {
    const b = A.findBeats(song({ bpm, offset, seconds }), { bpm: asked });
    assert.ok(near(b.bpm / bpm, 1, 0.001), `${bpm} bpm found as ${b.bpm.toFixed(2)}`);
    assert.ok(near(b.first, offset % (60 / bpm), 0.015), `first beat of ${bpm} bpm at ${b.first.toFixed(3)}s`);
    assert.ok(near(b.down, offset, 0.015), "the beat the bass leans on is the downbeat");
    assert.ok(b.confidence > Score.BEAT_CONFIDENCE * 2);
  }
  assert.ok(A.findBeats(drone(), { bpm: 90 }).confidence < Score.BEAT_CONFIDENCE, "music without a pulse is told apart");
  assert.equal(A.findBeats(song({ bpm: 100, seconds: 2 }), { bpm: 100 }), null, "too short to say");
  assert.equal(A.findBeats({ sampleRate: 16000, channels: [new Float32Array(160000)] }, { bpm: 100 }), null, "silence");
});

test("tempo is fitted to the moments that matter, and a take is started where its beats fall on them", () => {
  assert.equal(Score.fitTempo(72, []), 72, "nothing to land on: the tempo as written");
  assert.equal(Score.fitTempo(0, []), 100);
  assert.equal(Score.fitTempo(72, [{ t: 17, bar: true, w: 2 }]), 71, "five bars of 71 bpm are 16.9 seconds; of 72, 16.7");
  assert.equal(Score.fitTempo(120, [{ t: 10.25, bar: false, w: 1 }]), 123, "a hit at 10.25s: 21 beats of 123 bpm");
  assert.ok(Score.fitTempo(100, [{ t: 4.31, bar: false, w: 1 }, { t: 9.9, bar: false, w: 1 }]) >= 90, "never more than a tenth away");

  const beat = { bpm: 120, first: 0.1, down: 0.6, confidence: 5 };
  // Coming in after another cue: the downbeat goes on the change, whatever comes before it in the take is skipped.
  const a = Score.alignBeats(beat, [{ t: 0.04, bar: true, w: 4 }], 0.015);
  assert.deepEqual([Math.round(a.skip * 1000), a.speed, Math.round(a.off[0] * 1000)], [560, 1, 0]);
  // A hit: the take starts a little into itself so that a beat falls on it.
  const h = Score.alignBeats(beat, [{ t: 7.3, bar: false, w: 1 }], 0);
  assert.deepEqual([Math.round(h.skip * 1000), h.speed, Math.round(h.off[0] * 1000)], [300, 1, 0]);
  // Two moments that no single start satisfies: the more important one is exact, and a slight change of speed brings the other closer.
  const two = [{ t: 0.04, bar: true, w: 4 }, { t: 3.24, bar: false, w: 1 }];
  const rigid = Score.alignBeats(beat, two, 0), bent = Score.alignBeats(beat, two, 0.015);
  assert.deepEqual([rigid.speed, Math.round(rigid.off[0] * 1000), Math.round(rigid.off[1] * 1000)], [1, 0, 200]);
  assert.ok(bent.speed !== 1 && Math.abs(bent.speed - 1) <= 0.0151 && bent.off[0] < 0.001 && bent.off[1] < rigid.off[1] - 0.03);
});

/** Two music cues: one from the start, one that takes over two seconds into shot 3 (at 12.0s). Takes are synthetic songs. */
function twoCues({ secondBeat = true } = {}) {
  const project = story();
  const config = mergeConfig({});
  const io = memoryIO();
  Score.applySpotting(project, config, {
    music: [
      { from: 1, to: 4, title: "Calm", prompt: "soft strings", bpm: 120 },
      { from: 3, at: 2, to: 4, why: "He understands", title: "Turn", prompt: "low piano, darker", bpm: 90, hits: [{ shot: 4, at: 1, what: "Lights out" }] },
    ],
  });
  const [calm, turn] = Score.cuesOf(project);
  const give = (cue, file, audio, beat) => {
    io.files.set(file, A.encodeWav(audio.channels, audio.sampleRate, 16));
    cue.audio = { file, duration: A.seconds(audio), key: Score.cueKey(cue, config), version: 1, ...(beat === undefined ? {} : { beat }) };
    cue.audioTakes = [cue.audio];
  };
  give(calm, "score/calm.wav", song({ bpm: 120, offset: 0, seconds: 18 }), { bpm: 120, first: 0, down: 0, confidence: 6 });
  give(turn, "score/turn.wav", secondBeat ? song({ bpm: 90, offset: 0.2, seconds: 14 }) : drone(14), secondBeat ? undefined : null);
  return { project, config, io, calm, turn };
}

test("a change of music comes on the beat: the new cue enters on its downbeat, the old one leaves on its own beat", async () => {
  const { project, config, io, turn } = twoCues();
  const logs = [];
  const clips = await Score.prepareScore({ project, config, io, audioTracks: 4, log: (m) => logs.push(m) });
  assert.ok(near(turn.audio.beat.bpm, 90, 0.1) && near(turn.audio.beat.down, 0.2, 0.015), "a take that was never measured is measured when the score is placed");
  assert.equal(clips.length, 1, "the two cues overlap for a moment and become one clip");
  const [a, b] = clips[0].members;
  // Calm: 24 beats of 120 bpm are exactly the 12 seconds to the change, so it plays from its start and is faded over its last beat.
  assert.deepEqual([a.offset, a.duration, a.skip, a.speed, a.fadeOut], [0, 12.2, undefined, undefined, 0.7]);
  // Turn: starts a hair before the change, far enough into its take that its downbeat is on the change.
  assert.deepEqual([b.offset, b.duration, b.fadeIn], [11.96, 8.04, 0.04]);
  const period = 60 / turn.audio.beat.bpm, speed = b.speed || 1;
  const beatAt = (t) => { const x = (b.skip || 0) + (t - b.offset) * speed - turn.audio.beat.down, m = x - Math.floor(x / period) * period; return Math.min(m, period - m) / speed; };
  assert.ok(beatAt(12) < 0.002, "its downbeat is on the change");
  assert.ok(beatAt(16) < 0.06, "and a beat is near the hit at 16.0s");
  assert.ok(logs.some((l) => /^Music: “Turn” \(90\.\d bpm\) comes in on its downbeat at 0:12\.0; a beat falls \d+ ms from the hit at 0:16\.0/.test(l)), logs.join("\n"));
  assert.ok(logs.some((l) => /^Music: “Calm” \(120\.0 bpm\) its last beat falls 0 ms from the change at 0:12\.0/.test(l)), logs.join("\n"));

  // In the mix itself: the drum of Turn's downbeat starts at 12.0 seconds.
  const mix = A.decodeWav(io.files.get(clips[0].file)).channels[0];
  const o = A.onsetEnvelope({ sampleRate: 48000, channels: [mix.subarray(Math.round(11.9 * 48000), Math.round(13 * 48000))] });
  let top = 0;
  for (let f = 0; f < 25; f++) if (o.env[f] > o.env[top]) top = f;
  assert.ok(near(11.9 + o.t0 + top / o.rate, 12, 0.02), `an onset at ${(11.9 + o.t0 + top / o.rate).toFixed(3)}s`);

  // With beat matching off, or no beat to go by, the change is a crossfade around the same moment.
  for (const plain of [twoCues({ secondBeat: false }), (() => { const w = twoCues(); w.config.score.beatSync = false; return w; })()]) {
    const notes = [];
    const [clip] = await Score.prepareScore({ project: plain.project, config: plain.config, io: plain.io, audioTracks: 4, log: (m) => notes.push(m) });
    const [x, y] = clip.members;
    assert.deepEqual([x.duration, x.fadeOut, y.offset, y.fadeIn, y.skip], [12.75, 1.5, 11.25, 1.5, undefined]);
    assert.ok(notes.some((l) => /“Turn” takes over at 0:12\.0 in a crossfade/.test(l)) || plain.config.score.beatSync === false, notes.join("\n"));
  }
});

test("generating music: the tempo asked for is the fitted one, and the take's own beat is measured", async () => {
  const { project, config, io, calm } = twoCues();
  const { REGISTRY } = require("../lib/providers.js");
  const asked = [];
  REGISTRY.score.synth = async (req) => { asked.push(req); return { bytes: A.encodeWav(song({ bpm: req.bpm * 1.004, offset: 0.31, seconds: req.duration }).channels, 16000, 16), ext: "wav" }; };
  config.score.provider = "synth";
  calm.bpm = 113; // 12 seconds to the change: 5.65 bars of 113 bpm, six bars exactly of 120
  const logs = [];
  const take = await Score.generateCue({ project, cue: calm, config, io, ctx: { log: (m) => logs.push(m) } });
  assert.deepEqual([asked[0].bpm, asked[0].duration], [120, 17], "six bars of 120 bpm end on the change; five seconds are added to the twelve");
  assert.match(logs.join("\n"), /Calm: 120 bpm instead of 113, so that its beats fall on the moments it should land on/);
  assert.ok(near(take.beat.bpm, 120 * 1.004, 0.1) && near(take.beat.down, 0.31, 0.015), "what the model really played is what counts");
  assert.match(logs.join("\n"), /Calm: its beat is 120\.5 bpm; changes and hits are placed on it/);
  config.score.fitTempo = false;
  await Score.generateCue({ project, cue: calm, config, io, ctx: { log() {} } });
  assert.equal(asked[1].bpm, 113);
});
