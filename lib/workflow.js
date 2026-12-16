/* ComfyUI workflows (API format) get their inputs from {{placeholders}} typed into node fields.
 * A workflow exported straight from ComfyUI has none, so nothing the plugin sends would reach it.
 * autoPlaceholders() finds the obvious spots (the text that feeds the positive prompt, the seed,
 * the latent size, the save prefix, the loaded image/audio) and writes the placeholders there. */

const { findPlaceholders } = require("./util.js");
const { builtinImageWorkflows, builtinVideoWorkflows, builtinScoreWorkflows, MUSIC_MODELS } = require("./preset-workflows.js");

/** What a workflow must contain to be usable, by kind and slot. */
const REQUIRED = {
  "tts.workflow": ["text"],
  "image.workflow": ["prompt"],
  "image.refWorkflow": ["prompt", "ref_image_1"],
  "video.workflow": ["image"],
  "video.lipsyncWorkflow": ["image", "audio"],
  "score.musicWorkflow": ["prompt"],
  "score.soundWorkflow": ["prompt"],
};

function missingPlaceholders(workflow, kind, slot = "workflow") {
  if (!workflow) return [];
  const have = findPlaceholders(workflow);
  return (REQUIRED[`${kind}.${slot}`] || []).filter((n) => !have.has(n));
}

/** The numbers of the {{ref_image_N}} slots a workflow has, ascending. */
function refSlots(workflow) {
  if (!workflow) return [];
  return [...findPlaceholders(workflow)].map((n) => /^ref_image_(\d+)$/.exec(n)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => a - b);
}

const isLink = (wf, v) => Array.isArray(v) && v.length === 2 && typeof v[1] === "number" && Object.prototype.hasOwnProperty.call(wf, String(v[0]));
const titleOf = (node) => (node._meta && node._meta.title) || node.class_type || "";

// Input names a prompt string plausibly travels through, and ones it never does.
const TEXT_NAMES = /^(text|prompt|string|value|caption|positive|tags|t5xxl|clip_l|text_[a-z0-9]+|prompt_[a-z0-9]+)$/i;
const NEVER = /system|clip$|^clip_name|model|vae|seed|latent|mask|lora|control|sampler|scheduler|device|type$/i;

/**
 * Walk upstream from `nodeId.inputName` to the literal string that ends up as the prompt.
 * Breadth-first, so the nearest literal wins; `avoid` skips the opposite conditioning branch.
 */
function traceText(wf, nodeId, inputName, avoid) {
  const queue = [[String(nodeId), inputName]];
  const seen = new Set();
  while (queue.length) {
    const [id, name] = queue.shift();
    const key = `${id}\u0000${name}`;
    if (seen.has(key) || seen.size > 400) continue;
    seen.add(key);
    const node = wf[id];
    const v = node && node.inputs ? node.inputs[name] : undefined;
    if (typeof v === "string") {
      if (TEXT_NAMES.test(name)) return { id, input: name };
      continue;
    }
    if (!isLink(wf, v)) continue;
    const src = String(v[0]);
    const inputs = (wf[src] && wf[src].inputs) || {};
    // Literal text on the source node first, then its own links.
    const names = Object.keys(inputs).filter((n) => !NEVER.test(n) && !(avoid && avoid.test(n)));
    for (const n of names) if (typeof inputs[n] === "string" && TEXT_NAMES.test(n)) queue.push([src, n]);
    for (const n of names) if (isLink(wf, inputs[n])) queue.push([src, n]);
  }
  return null;
}

/**
 * Put placeholders into a workflow that has none of its own.
 * Returns { workflow (a copy), placed: [{ name, id, input, title }], missing: [names still required] }.
 * Inputs that already hold a placeholder are left alone.
 */
function autoPlaceholders(workflow, kind, slot = "workflow") {
  const wf = JSON.parse(JSON.stringify(workflow));
  const have = findPlaceholders(wf);
  const placed = [];
  const put = (name, id, input) => {
    if (have.has(name)) return false;
    wf[id].inputs[input] = `{{${name}}}`;
    have.add(name);
    placed.push({ name, id, input, title: titleOf(wf[id]) });
    return true;
  };
  const nodes = Object.entries(wf).filter(([, n]) => n && typeof n === "object" && n.inputs && typeof n.inputs === "object");
  const cls = (n) => String(n.class_type || "");

  if (kind === "image" || kind === "video" || kind === "score") {
    // Prompts: from every node that takes both a positive and a negative conditioning.
    for (const [id, n] of nodes) {
      if (!isLink(wf, n.inputs.positive) || !isLink(wf, n.inputs.negative)) continue;
      const pos = traceText(wf, id, "positive", /negative/i);
      const neg = traceText(wf, id, "negative", /positive/i);
      if (pos) put("prompt", pos.id, pos.input);
      if (neg && !(pos && neg.id === pos.id && neg.input === pos.input)) put("negative_prompt", neg.id, neg.input);
    }
    // No such node (unusual graph): a lone text encoder still gets the prompt.
    if (!have.has("prompt")) {
      const enc = nodes.filter(([, n]) => /TextEncode/i.test(cls(n)) && n.inputs.text !== undefined);
      if (enc.length === 1) {
        const t = traceText(wf, enc[0][0], "text");
        if (t) put("prompt", t.id, t.input);
      }
    }
    // Seed: on the sampler / noise node.
    for (const [id, n] of nodes) {
      if (!/sampler|noise/i.test(cls(n))) continue;
      for (const key of ["seed", "noise_seed"]) if (typeof n.inputs[key] === "number") put("seed", id, key);
    }
    // Size (and clip length): on the node that creates the empty latent.
    for (const [id, n] of nodes) {
      if (!/Empty.*Latent/i.test(cls(n)) || n.inputs.width === undefined || n.inputs.height === undefined) continue;
      put("width", id, "width");
      put("height", id, "height");
      if (kind === "video" && typeof n.inputs.length === "number") put("frames", id, "length");
    }
  }
  if (kind === "score" && !have.has("duration")) {
    // Length: on the node that creates the empty audio latent, and on a text encoder that is told it too.
    for (const [id, n] of nodes) {
      const input = /Empty.*Latent.*Audio/i.test(cls(n)) && typeof n.inputs.seconds === "number" ? "seconds"
        : /TextEncodeAceStep/i.test(cls(n)) && typeof n.inputs.duration === "number" ? "duration" : "";
      if (!input) continue;
      wf[id].inputs[input] = "{{duration}}";
      placed.push({ name: "duration", id, input, title: titleOf(wf[id]) });
    }
  }
  if (kind === "image") {
    // Reference images: every LoadImage is a slot, numbered in the order the nodes appear.
    let slot = refSlots(wf).length;
    for (const [id, n] of nodes) {
      if (/^LoadImage$/i.test(cls(n)) && typeof n.inputs.image === "string" && !/\{\{/.test(n.inputs.image)) put(`ref_image_${++slot}`, id, "image");
    }
  }
  if (kind === "video") {
    const only = (re, key) => {
      const hit = nodes.filter(([, n]) => re.test(cls(n)) && typeof n.inputs[key] === "string");
      return hit.length === 1 ? hit[0][0] : null;
    };
    const img = only(/^LoadImage$/i, "image");
    if (img) put("image", img, "image");
    const aud = only(/^LoadAudio$/i, "audio");
    if (aud && slot === "lipsyncWorkflow") put("audio", aud, "audio");
  }
  for (const [id, n] of nodes) {
    if (typeof n.inputs.filename_prefix === "string") put("filename_prefix", id, "filename_prefix");
  }
  return { workflow: wf, placed, missing: missingPlaceholders(wf, kind, slot) };
}

/** One line for the log: where each placeholder went. */
function describePlaced(placed) {
  return placed.map((p) => `{{${p.name}}} → ${p.title || "node"} (${p.id}, ${p.input})`).join(" · ");
}

/* ---------------- reference image slots ---------------- */

// One of a numbered list of optional inputs: "images.image0", "image2", "latent_1".
const SLOT_INPUT = /(^|\.)(image|img|latent)_?\d+$/i;

/**
 * A workflow has a fixed number of {{ref_image_N}} slots, but a shot may send fewer images.
 * Remove the LoadImage nodes whose slot was not filled and repair the graph around them:
 *  - a node that only passes the image on (resize, VAE encode, batch) goes too;
 *  - a reference node (ReferenceLatent / ReferenceMultiLatent…) keeps its other images, and with
 *    none left is bypassed, so its conditioning inputs flow straight through;
 *  - any other node just loses that optional numbered input.
 * Throws when the workflow's output itself depended on the missing image.
 */
function pruneUnfilled(workflow, unfilled = /\{\{\s*ref_image_\d+\s*\}\}/) {
  const wf = JSON.parse(JSON.stringify(workflow));
  const gone = new Set();
  for (const [id, n] of Object.entries(wf)) {
    if (n && n.inputs && Object.values(n.inputs).some((v) => typeof v === "string" && unfilled.test(v))) gone.add(id);
  }
  if (!gone.size) return wf;
  const hadSave = Object.values(wf).some((n) => /^Save/i.test(String(n.class_type || "")));
  const bypass = new Map(); // node id → { output index: the link that replaces it }
  const resolve = (v) => {
    for (let hops = 0; hops < 50 && isLink(wf, v); hops++) {
      const id = String(v[0]);
      if (gone.has(id)) return null;
      if (!bypass.has(id)) return v;
      v = bypass.get(id)[v[1]];
    }
    return isLink(wf, v) ? v : null;
  };
  for (let changed = true; changed;) {
    changed = false;
    for (const [id, node] of Object.entries(wf)) {
      if (gone.has(id) || bypass.has(id) || !node || !node.inputs) continue;
      let lost = false, lostNeeded = false;
      for (const [name, v] of Object.entries(node.inputs)) {
        if (!isLink(wf, v)) continue;
        const r = resolve(v);
        if (r === v) continue;
        if (r) { node.inputs[name] = r; continue; }
        delete node.inputs[name];
        lost = true;
        if (!SLOT_INPUT.test(name)) lostNeeded = true;
      }
      if (!lost) continue;
      changed = true;
      const cls = String(node.class_type || "");
      const links = Object.entries(node.inputs).filter(([, v]) => isLink(wf, v)).map(([n]) => n);
      if (/Reference.*Latent/i.test(cls)) {
        if (links.some((n) => SLOT_INPUT.test(n) || /^(latent|image|pixels)$/i.test(n))) continue; // still has references
        const out = {};
        if (node.inputs.conditioning) out[0] = node.inputs.conditioning;
        if (node.inputs.positive) out[0] = node.inputs.positive;
        if (node.inputs.negative) out[1] = node.inputs.negative;
        bypass.set(id, out);
      } else if (lostNeeded || (/Batch|Stitch|Concat|List/i.test(cls) && !links.some((n) => SLOT_INPUT.test(n)))) {
        gone.add(id);
      }
    }
  }
  for (const id of [...gone, ...bypass.keys()]) delete wf[id];
  if (hadSave && !Object.values(wf).some((n) => /^Save/i.test(String(n.class_type || "")))) {
    throw new Error("This workflow cannot run with fewer reference images than it has slots: its output depends on every one of them.");
  }
  return wf;
}

/* ---------------- which image workflow runs ---------------- */

/**
 * The ComfyUI image provider keeps two workflows: one for text only (cfg.workflow) and one that
 * takes reference images (cfg.refWorkflow). A built-in FLUX 3 Klein workflow stands in for each one
 * that has no custom workflow loaded (unless cfg.builtinWorkflows is off).
 * The built-in ones run the request through the model's prompt upsampler unless cfg.promptUpsampler is off.
 * Returns { text, refs, slots, textBuiltin, refsBuiltin, refsPlain }: `refs` is the workflow used when
 * images are sent (null when nothing loaded can take any), `slots` how many it takes, and `refsPlain`
 * the same built-in reference workflow without the upsampler (null when `refs` is custom or already plain).
 */
function imageWorkflows(cfg = {}) {
  const builtin = cfg.builtinWorkflows !== false ? builtinImageWorkflows(cfg.promptUpsampler !== false, cfg.imageModel) : { text: null, refs: null, plain: null };
  const text = cfg.workflow || builtin.text || null;
  // A custom reference workflow wins; a custom text workflow that has slots of its own serves both jobs.
  const refs = cfg.refWorkflow || (cfg.workflow && refSlots(cfg.workflow).length ? cfg.workflow : builtin.refs) || null;
  const usable = refs && refSlots(refs).length ? refs : null;
  return {
    text: text || usable, refs: usable, slots: usable ? refSlots(usable).length : 0,
    textBuiltin: !!text && text === builtin.text, refsBuiltin: !!usable && usable === builtin.refs,
    refsPlain: usable && usable === builtin.refs && builtin.plain !== builtin.refs ? builtin.plain : null,
    // The built-in text workflow without its prompt upsampler, for requests that must be drawn as worded.
    textPlain: !!text && text === builtin.text && builtinImageWorkflows(false, cfg.imageModel).text !== text ? builtinImageWorkflows(false, cfg.imageModel).text : null,
    // Which built-in model draws: with references, and from text alone ("" with a workflow of the user's own).
    refsModel: usable && usable === builtin.refs ? builtin.model : "",
    textModel: !!text && text === builtin.text ? builtin.model : "",
  };
}

/**
 * The ComfyUI video provider keeps two workflows: an audio-driven one (cfg.lipsyncWorkflow: image +
 * audio in, the audio decides the performance) and an optional motion-only one (cfg.workflow).
 * The built-in LTX 2.5 audio-driven workflow stands in when no custom audio-driven one is loaded.
 * Returns { audio, motion, audioBuiltin }.
 */
function videoWorkflows(cfg = {}) {
  const builtin = cfg.builtinWorkflows !== false ? builtinVideoWorkflows() : { audio: null };
  const audio = cfg.lipsyncWorkflow || builtin.audio || null;
  return { audio, motion: cfg.workflow || null, audioBuiltin: !!audio && audio === builtin.audio };
}

/**
 * The workflow for one video. A shot that is lip-synced uses the audio-driven workflow with its
 * voice track. A motion-only shot uses the motion workflow when one is loaded; otherwise the
 * audio-driven workflow with a silent track, which gives plain motion from the prompt.
 * Returns { workflow, needsAudio, silent, builtin }.
 */
function pickVideoWorkflow(cfg, mode) {
  const w = videoWorkflows(cfg);
  const workflow = mode === "lipsync" ? w.audio : w.motion || w.audio;
  const needsAudio = !!workflow && findPlaceholders(workflow).has("audio");
  return { workflow, needsAudio, silent: needsAudio && mode !== "lipsync", builtin: !!workflow && workflow === w.audio && w.audioBuiltin };
}

/** The score's workflows: { music, sound, musicBuiltin, soundBuiltin }. A loaded workflow replaces the built-in one for that job. */
function scoreWorkflows(cfg = {}) {
  const builtin = cfg.builtinWorkflows !== false ? builtinScoreWorkflows(cfg.musicModel) : { music: null, sound: null };
  const music = cfg.musicWorkflow || builtin.music || null, sound = cfg.soundWorkflow || builtin.sound || null;
  const musicBuiltin = !!music && music === builtin.music;
  // musicModel: which built-in music model is in use ("" with a workflow of the user's own).
  return { music, sound, musicBuiltin, soundBuiltin: !!sound && sound === builtin.sound, musicModel: musicBuiltin ? builtin.musicModel : "" };
}

/** The workflow for one cue: music for music, the sound workflow for ambience and effects. Returns { workflow, builtin, job }. */
function pickScoreWorkflow(cfg, kind) {
  const w = scoreWorkflows(cfg);
  return kind === "music" ? { workflow: w.music, builtin: w.musicBuiltin, job: "music", model: w.musicModel } : { workflow: w.sound, builtin: w.soundBuiltin, job: "sound", model: "" };
}

/**
 * Is a loaded workflow just one of the built-in ones (an unchanged stock template), rather than
 * something the user customised? True when every node of the built-in graph is there with the same
 * class and the same settings; inputs the plugin fills in (placeholders on either side, or the link
 * a placeholder replaced) are not compared, and extra nodes that the built-in graph leaves out are ignored.
 * Returns "text", "refs", "audio", "music", "sound" or null.
 */
function matchesBuiltin(workflow) {
  if (!workflow || typeof workflow !== "object") return null;
  const on = builtinImageWorkflows(true), off = builtinImageWorkflows(false);
  const audio = builtinVideoWorkflows().audio;
  const filled = (v) => typeof v === "string" && /\{\{/.test(v);
  const same = (ref) => Object.entries(ref).every(([id, node]) => {
    const mine = workflow[id];
    if (!mine || mine.class_type !== node.class_type || !mine.inputs) return false;
    return Object.entries(node.inputs).every(([name, v]) => filled(v) || filled(mine.inputs[name]) || JSON.stringify(mine.inputs[name]) === JSON.stringify(v));
  });
  // The reference workflow counts with or without the prompt upsampler (earlier versions had none).
  // A stock text workflow whose upsampler switch was turned off is the user's own choice, and stays custom.
  const score = builtinScoreWorkflows();
  const music = Object.keys(MUSIC_MODELS).some((id) => same(builtinScoreWorkflows(id).music));
  return same(on.text) ? "text" : same(on.refs) || same(off.refs) ? "refs" : same(audio) ? "audio" : music ? "music" : same(score.sound) ? "sound" : null;
}

/**
 * Drop loaded image workflows that are only copies of the built-in ones, so the defaults apply
 * without the user having to remove anything. Returns the slots that were cleared.
 */
function adoptBuiltinWorkflows(cfg) {
  const cleared = [];
  if (!cfg || cfg.builtinWorkflows === false) return cleared;
  for (const slot of ["workflow", "refWorkflow", "lipsyncWorkflow", "musicWorkflow", "soundWorkflow"]) {
    if (cfg[slot] && matchesBuiltin(cfg[slot])) { cfg[slot] = null; cleared.push(slot); }
  }
  return cleared;
}

/**
 * The workflow for one image: the reference workflow when there are references to send, else the text one.
 * `fallback` is the same built-in reference workflow without the prompt upsampler, for a ComfyUI that cannot run that part.
 */
function pickImageWorkflow(cfg, refCount, { exact = false } = {}) {
  const w = imageWorkflows(cfg);
  const useRefs = refCount > 0 && !!w.refs;
  // `exact`: the request is to be drawn as worded (a title card), so the built-in upsampler, which
  // rewrites a request into a fuller scene, is left out.
  if (exact && !useRefs && w.textPlain) return { workflow: w.textPlain, withRefs: false, builtin: true, fallback: null, model: w.textModel };
  return { workflow: useRefs ? w.refs : w.text, withRefs: useRefs, builtin: useRefs ? w.refsBuiltin : w.textBuiltin, fallback: useRefs ? w.refsPlain : null, model: useRefs ? w.refsModel : w.textModel };
}

/* ---------------- wiring by the text model ---------------- */

/** Placeholders each kind of workflow can use: what the plugin sends, and whether it is text or a number. */
const PLACEHOLDERS = {
  image: {
    prompt: ["string", "the description of the picture to generate (the positive prompt)"],
    negative_prompt: ["string", "what to avoid (the negative prompt); often empty"],
    seed: ["number", "the random seed of the sampler / noise"],
    width: ["number", "output width in pixels"],
    height: ["number", "output height in pixels"],
    filename_prefix: ["string", "the prefix of the saved file"],
    ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`ref_image_${i + 1}`, ["string", `file name of reference image ${i + 1} (a LoadImage input); number the slots in the order the workflow feeds them to the model`]])),
  },
  video: {
    image: ["string", "file name of the still image to animate (the LoadImage input)"],
    audio: ["string", "file name of the voice track that drives lip sync (the LoadAudio input)"],
    prompt: ["string", "the description of the motion to generate (the positive prompt)"],
    negative_prompt: ["string", "what to avoid (the negative prompt)"],
    seed: ["number", "the random seed of the sampler / noise"],
    width: ["number", "output width in pixels"],
    height: ["number", "output height in pixels"],
    half_width: ["number", "half the output width, for workflows that render small first and then upscale x2"],
    half_height: ["number", "half the output height, for workflows that render small first and then upscale x2"],
    audio_start: ["number", "where in the audio file to start, in seconds (the plugin sends 0)"],
    frames: ["number", "clip length in frames"],
    fps: ["number", "frames per second"],
    duration: ["number", "clip length in seconds"],
    filename_prefix: ["string", "the prefix of the saved file"],
  },
  score: {
    prompt: ["string", "the description of the music or sound to generate (the positive prompt, or the tags / caption of a music model)"],
    negative_prompt: ["string", "what to avoid (the negative prompt); the plugin sends it empty"],
    lyrics: ["string", "the lyrics input of a music model: the cue's words when it is a song, else [Instrumental]"],
    score_kind: ["string", "“Instrumental film score” or “Song for a film”, for a model led by a caption in parts"],
    vocal_details: ["string", "who sings, or that nobody does, for such a caption"],
    arrangement: ["string", "one sentence on the piece as a whole, for such a caption"],
    duration: ["number", "length of the audio in seconds (the empty audio latent, and a text encoder that is told the length)"],
    bpm: ["number", "tempo in beats per minute (music models that take it)"],
    keyscale: ["string", "musical key, e.g. “D minor” (music models that take it)"],
    timesignature: ["string", "beats per bar as text, e.g. “4” (music models that take it)"],
    seed: ["number", "the random seed of the sampler / noise"],
    filename_prefix: ["string", "the prefix of the saved file"],
  },
  tts: {
    text: ["string", "the words to speak"],
    voice: ["string", "the voice name or id"],
    direction: ["string", "delivery instructions such as “whispering”"],
    seed: ["number", "the random seed"],
    filename_prefix: ["string", "the prefix of the saved file"],
  },
};

function allowedPlaceholders(kind, slot = "workflow") {
  const all = { ...(PLACEHOLDERS[kind] || {}) };
  if (kind === "video" && slot !== "lipsyncWorkflow") delete all.audio;
  return all;
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}… (${s.length} characters)` : s);

/** The workflow as a compact, readable listing: one block per node, links written as arrows. */
function digestWorkflow(wf) {
  const out = [];
  for (const [id, node] of Object.entries(wf)) {
    if (!node || typeof node !== "object" || !node.inputs) continue;
    const title = node._meta && node._meta.title && node._meta.title !== node.class_type ? ` "${node._meta.title}"` : "";
    out.push(`[${id}] ${node.class_type || "?"}${title}`);
    for (const [name, v] of Object.entries(node.inputs)) {
      if (isLink(wf, v)) out.push(`    ${name} <- output ${v[1]} of [${v[0]}]`);
      else if (typeof v === "string") out.push(`    ${name} = ${JSON.stringify(clip(v, 160))}`);
      else out.push(`    ${name} = ${clip(JSON.stringify(v) ?? "null", 120)}`);
    }
  }
  return out.join("\n");
}

const WIRING_SYSTEM = `You connect a ComfyUI workflow (API format) to a program that fills in values at run time.
The program replaces {{placeholders}} written into node inputs. You decide which input each placeholder belongs in.

How to decide:
- Follow the links. The positive prompt is the text that ends up as the positive conditioning of the sampler or guider. When it passes through helper nodes on the way (prompt enhancers or rewriting LLMs, switches, previews, concatenation), choose the text input a person would type the request into at the start of that chain. Never choose an LLM node's system prompt or instructions, and never choose text in a node whose output feeds nothing.
- The negative prompt is the text that ends up as the negative conditioning.
- Prefer an input that currently holds a plain value. Replace a link only when the value comes from a node that cannot take it directly (for example width and height coming from an aspect-ratio selector): then place the placeholder on the input that consumes the link.
- A placeholder may be placed more than once when the same value is needed in several inputs (two samplers sharing a seed, width in both a latent and a resize node).
- Leave out any placeholder that has no fitting input. Do not place placeholders on model or file names of checkpoints, on sampler names, steps, cfg or other settings.
- Inputs that already contain {{...}} are done: do not list them.
- Use node ids and input names exactly as written. Never invent one.

Answer with JSON only:
{"placements":[{"placeholder":"prompt","node":"6","input":"text","reason":"short reason"}],"notes":["up to three short plain sentences about anything the user should know, e.g. a node the placeholders bypass or a prompt rewriter in the path"]}`;

function wiringPrompt(workflow, kind, slot = "workflow") {
  const allowed = allowedPlaceholders(kind, slot);
  const have = findPlaceholders(workflow);
  const need = REQUIRED[`${kind}.${slot}`] || [];
  const list = Object.entries(allowed).map(([name, [type, what]]) =>
    `- {{${name}}} (${type === "number" ? "a number" : "text"}): ${what}${need.includes(name) ? " — required" : ""}${have.has(name) ? " — already placed" : ""}`).join("\n");
  const purpose = kind === "image" ? (slot === "refWorkflow" ? "image generation guided by reference images" : "text to image") : kind === "tts" ? "text to speech" : slot === "lipsyncWorkflow" ? "image + audio to lip-synced video" : "image to video";
  return `This workflow is used for: ${purpose}.

Placeholders the program can fill:
${list}

Workflow (each node: [id] class "title", then its inputs; "<-" is a link from another node's output):
${digestWorkflow(workflow)}`;
}

/** Every node upstream of `nodeId.inputName`, not walking through inputs that match `avoid`. */
function ancestors(wf, nodeId, inputName, avoid) {
  const seen = new Set();
  const first = wf[nodeId] && wf[nodeId].inputs ? wf[nodeId].inputs[inputName] : undefined;
  const queue = isLink(wf, first) ? [String(first[0])] : [];
  while (queue.length) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const [n, v] of Object.entries((wf[id] && wf[id].inputs) || {})) {
      if (isLink(wf, v) && !(avoid && avoid.test(n))) queue.push(String(v[0]));
    }
  }
  return seen;
}

/**
 * Apply placements proposed by the model, keeping only the ones that hold up against the graph.
 * Returns { workflow (a copy), placed: [...], rejected: [{ name, id, input, why }] }.
 */
function applyWiring(workflow, placements, kind, slot = "workflow") {
  const wf = JSON.parse(JSON.stringify(workflow));
  const allowed = allowedPlaceholders(kind, slot);
  const placed = [], rejected = [];
  // Which nodes can reach the positive / negative conditioning at all.
  const feeds = { prompt: null, negative_prompt: null };
  for (const [id, n] of Object.entries(wf)) {
    if (!n || !n.inputs || !isLink(wf, n.inputs.positive) || !isLink(wf, n.inputs.negative)) continue;
    feeds.prompt = feeds.prompt || new Set();
    feeds.negative_prompt = feeds.negative_prompt || new Set();
    // Not through the other branch, and not through the instructions of a prompt-rewriting LLM.
    for (const a of ancestors(wf, id, "positive", /negative|system|instruction/i)) feeds.prompt.add(a);
    for (const a of ancestors(wf, id, "negative", /positive|system|instruction/i)) feeds.negative_prompt.add(a);
  }
  const taken = new Map(); // "id input" → placeholder
  for (const raw of Array.isArray(placements) ? placements.slice(0, 60) : []) {
    const name = String((raw && raw.placeholder) || "").replace(/[{}\s]/g, "");
    const id = String((raw && raw.node) ?? "").replace(/^\[|\]$/g, "");
    const input = String((raw && raw.input) || "");
    const no = (why) => rejected.push({ name, id, input, why });
    if (!allowed[name]) { no("not a placeholder this workflow can use"); continue; }
    const node = Object.prototype.hasOwnProperty.call(wf, id) ? wf[id] : null;
    if (!node || !node.inputs || !Object.prototype.hasOwnProperty.call(node.inputs, input)) { no("no such node input"); continue; }
    const cur = node.inputs[input];
    if (typeof cur === "string" && /\{\{/.test(cur)) continue; // already a placeholder
    const link = isLink(wf, cur);
    const type = allowed[name][0];
    if (!link && typeof cur !== type) { no(`the input holds ${cur === null ? "nothing" : `a ${typeof cur}`}, not ${type === "number" ? "a number" : "text"}`); continue; }
    if (name === "seed" && !/seed|noise/i.test(input)) { no("not a seed input"); continue; }
    if (NEVER.test(input) && name !== "seed") { no("that input is a model or sampler setting"); continue; }
    if (feeds[name] && !feeds[name].has(id)) { no(`nothing from this node reaches the ${name === "prompt" ? "positive" : "negative"} conditioning`); continue; }
    const key = `${id}\u0000${input}`;
    if (taken.has(key)) { no(`already used for {{${taken.get(key)}}}`); continue; }
    taken.set(key, name);
    node.inputs[input] = `{{${name}}}`;
    placed.push({ name, id, input, title: titleOf(node), by: "ai" });
  }
  return { workflow: wf, placed, rejected };
}

/** Read the model's reply: { placements, notes }. Tolerates code fences and text around the JSON. */
function parseWiring(text) {
  let t = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  let json;
  try { json = JSON.parse(t); } catch {
    const a = t.indexOf("{"), b = t.lastIndexOf("}");
    if (a < 0 || b <= a) throw new Error("The model did not return JSON");
    json = JSON.parse(t.slice(a, b + 1));
  }
  const placements = Array.isArray(json) ? json : Array.isArray(json.placements) ? json.placements : [];
  const notes = (Array.isArray(json.notes) ? json.notes : []).filter((n) => typeof n === "string" && n.trim()).slice(0, 3).map((n) => clip(n.trim(), 240));
  return { placements, notes };
}

/**
 * Let the text model decide where the placeholders go, check its answer against the graph, and
 * fill anything it left out with the built-in rules. `ask({ system, prompt, json })` returns the reply text.
 * Returns { workflow, placed (each marked by: "ai" | "rules"), rejected, notes, missing }.
 */
async function wireWithModel(workflow, kind, slot, ask) {
  const reply = parseWiring(await ask({ system: WIRING_SYSTEM, prompt: wiringPrompt(workflow, kind, slot), json: true }));
  const ai = applyWiring(workflow, reply.placements, kind, slot);
  const rest = autoPlaceholders(ai.workflow, kind, slot);
  return {
    workflow: rest.workflow,
    placed: [...ai.placed, ...rest.placed.map((p) => ({ ...p, by: "rules" }))],
    rejected: ai.rejected, notes: reply.notes, missing: rest.missing,
  };
}

module.exports = {
  autoPlaceholders, missingPlaceholders, describePlaced, REQUIRED, refSlots, pruneUnfilled, imageWorkflows, pickImageWorkflow, videoWorkflows, pickVideoWorkflow, scoreWorkflows, pickScoreWorkflow, matchesBuiltin, adoptBuiltinWorkflows,
  PLACEHOLDERS, allowedPlaceholders, digestWorkflow, wiringPrompt, WIRING_SYSTEM, applyWiring, parseWiring, wireWithModel,
};
