/* Provider registry. Each kind (tts, image, video, llm) maps provider names to an
 * implementation; the active one is picked by config.<kind>.provider. To add a provider,
 * add a function here and a matching block under config.<kind>.providers.
 *
 * ctx = { fetch, secret(name) -> Promise<string>, comfy: ComfyClient, log(msg), cancel (net.makeCancel), onProgress(text) }
 *
 * tts   (req: {text, voice, direction, seed})                         -> {bytes, ext}
 * image (req: {prompt, negative, refs:[{bytes,mime,label}], aspectRatio, seed}) -> {bytes, ext}
 * video (req: {mode, imageBytes, imageExt, audioBytes, prompt, negative, duration, fps, frames, width, height, seed,
 *              onQueued, resumePromptId}) -> {bytes, ext}
 * llm   (req: {system, prompt, json})                                   -> string
 */

const {
  b64decode, b64encode, isWav, pcmToWav, rateFromMime, fillTemplate, getPath,
  mimeToExt, extToMime, toBytes, findPlaceholders,
} = require("./util.js");
const { refSlots, pruneUnfilled, pickImageWorkflow, pickVideoWorkflow, videoWorkflows, pickScoreWorkflow } = require("./workflow.js");
const { BUILTIN_SCORE, IMAGE_MODELS } = require("./preset-workflows.js");
const { runWithModels } = require("./models.js");

async function requireSecret(ctx, name) {
  const v = name ? await ctx.secret(name) : "";
  if (!v) throw new Error(`Missing API key "${name}". Add it in Settings → API keys.`);
  return v;
}

async function errorText(res) {
  const t = await res.text().catch(() => "");
  try {
    const j = JSON.parse(t);
    return (typeof j.error === "string" ? j.error : j.error?.message) || j.detail?.message || j.detail || j.message || t;
  } catch {
    return t;
  }
}

async function postJson(ctx, url, headers, body) {
  const res = await ctx.fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url.split("?")[0]}: ${String(await errorText(res)).slice(0, 600)}`);
  return res;
}

/* ---------------- Gemini (shared) ---------------- */

async function geminiGenerate(ctx, cfg, body) {
  const key = await requireSecret(ctx, cfg.apiKeySecret);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`;
  const res = await postJson(ctx, url, { "x-goog-api-key": key }, body);
  const json = await res.json();
  const cand = json.candidates?.[0];
  if (!cand) {
    const reason = json.promptFeedback?.blockReason;
    throw new Error("Gemini returned no candidates" + (reason ? ` (blocked: ${reason})` : ""));
  }
  return cand;
}

function geminiInline(cand, prefix) {
  const parts = cand.content?.parts || [];
  const p = parts.find((x) => (x.inlineData || x.inline_data) && String((x.inlineData || x.inline_data).mimeType || (x.inlineData || x.inline_data).mime_type || "").startsWith(prefix));
  if (!p) {
    const text = parts.map((x) => x.text).filter(Boolean).join(" ");
    throw new Error(`Gemini returned no ${prefix.replace("/", "")} (finish: ${cand.finishReason || "?"})${text ? `: ${text.slice(0, 300)}` : ""}`);
  }
  const d = p.inlineData || p.inline_data;
  return { bytes: b64decode(d.data), mime: d.mimeType || d.mime_type };
}

/* ---------------- Anthropic (shared) ---------------- */

const ANTHROPIC_VERSION = "2026-10-21";
// Models whose safety classifiers can decline a request and that support a server-side retry on another model.
const ANTHROPIC_FALLBACK_MODELS = /^claude-(fable-5-[12]|mythos-5-[12]|opus-5(-5)?|sonnet-5-5)$/;

/**
 * POST /v1/messages (raw HTTP: the plugin runs inside Premiere with no package manager, so the
 * official SDK can't be loaded). `body` carries system / messages / tools; model, max_tokens,
 * effort and the refusal fallback come from the provider config. Returns the response message.
 */
async function anthropicMessages(ctx, cfg, body) {
  const key = await requireSecret(ctx, cfg.apiKeySecret);
  const headers = { "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION };
  const request = { model: cfg.model, max_tokens: Number(cfg.maxTokens) || 16000, ...body };
  if (cfg.effort) request.output_config = { ...(request.output_config || {}), effort: cfg.effort };
  if (cfg.fallbacks !== false && ANTHROPIC_FALLBACK_MODELS.test(String(cfg.model))) {
    request.fallbacks = "default";
    headers["anthropic-beta"] = "server-side-fallback-2026-07-01";
  }
  const url = `${String(cfg.baseUrl || "https://api.anthropic.com").replace(/\/+$/, "")}/v1/messages`;
  let res;
  try {
    res = await postJson(ctx, url, headers, request);
  } catch (e) {
    // Hosts whose network layer adds an Origin header are treated as browsers by the API and must opt in.
    if (!/anthropic-dangerous-direct-browser-access/.test(e.message || "")) throw e;
    res = await postJson(ctx, url, { ...headers, "anthropic-dangerous-direct-browser-access": "true" }, request);
  }
  const message = await res.json();
  if (message.stop_reason === "refusal") {
    const why = message.stop_details && message.stop_details.category ? ` (${message.stop_details.category})` : "";
    throw new Error(`Claude declined this request${why}. Rephrase it, or choose another text model in Settings.`);
  }
  if (message.stop_reason === "max_tokens") {
    throw new Error(`Claude's reply was cut off at ${request.max_tokens} tokens. Raise llm.providers.anthropic.maxTokens in Settings, or work on a shorter piece of the script.`);
  }
  return message;
}

const anthropicText = (message) => (message.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");

/* ---------------- Ollama (shared) ---------------- */

const ollamaBase = (cfg) => String(cfg.baseUrl || "http://localhost:11434").replace(/\/+$/, "");

/** What a running Ollama reports: { version, models: [names] }, or null when it does not answer. */
async function ollamaStatus(cfg, ctx) {
  try {
    const res = await ctx.fetch(`${ollamaBase(cfg)}/api/version`, { method: "GET", retry: false });
    if (!res || !res.ok) return null;
    const version = (await res.json()).version || "";
    let models = [];
    try {
      const tags = await ctx.fetch(`${ollamaBase(cfg)}/api/tags`, { method: "GET", retry: false });
      if (tags.ok) models = ((await tags.json()).models || []).map((m) => m.name || m.model).filter(Boolean);
    } catch { /* the version answered; the list is a bonus */ }
    return { version, models };
  } catch (e) {
    if (ctx.cancel && ctx.cancel.aborted) throw e;
    return null;
  }
}

/** Make sure Ollama answers: where the host can start programs (the CEP panel), start it. */
async function ensureOllama(cfg, ctx, why = "") {
  const probe = async () => {
    try { const r = await ctx.fetch(`${ollamaBase(cfg)}/api/version`, { method: "GET", retry: false }); return !!(r && r.ok); } catch (e) { if (ctx.cancel && ctx.cancel.aborted) throw e; return false; }
  };
  if (await probe()) return;
  const where = ollamaBase(cfg);
  if (!ctx.startLocalServer) throw new Error(`Could not reach Ollama at ${where}${why ? ` (${why})` : ""}. Start Ollama (it sits in the system tray when it runs), or fix the address under Settings.`);
  if (ctx.onProgress) ctx.onProgress("starting Ollama…");
  const started = await ctx.startLocalServer("ollama", cfg);
  if (started && started.ok) return;
  if (started && started.reason === "not-installed") throw new Error("Ollama is not installed on this computer. Install it from ollama.com/download (the plugin starts it by itself after that), or pick another text model under Settings → Script breakdown & assistant LLM.");
  throw new Error(`Could not reach Ollama at ${where}, and starting it failed: ${(started && started.reason) || "unknown reason"}.`);
}

/** Ollama lists "qwen4" as "qwen4:latest": the same model under both names. */
const ollamaName = (m) => { const s = String(m || "").trim().toLowerCase(); return s && !s.includes(":") ? `${s}:latest` : s; };

/** What Ollama holds in memory right now: [{ name, size, vram }], or null when it does not say. */
async function ollamaLoaded(cfg, ctx) {
  try {
    const res = await ctx.fetch(`${ollamaBase(cfg)}/api/ps`, { method: "GET", retry: false });
    if (!res || !res.ok) return null;
    return ((await res.json()).models || []).map((m) => ({ name: ollamaName(m.name || m.model), size: Number(m.size) || 0, vram: Number(m.size_vram) || 0 }));
  } catch (e) {
    if (ctx.cancel && ctx.cancel.aborted) throw e;
    return null;
  }
}

/**
 * Before the text model is loaded. One graphics card often serves Ollama and ComfyUI both, and a model
 * that does not fit beside ComfyUI's is put partly on the CPU by Ollama, where it is many times slower.
 * So when the model is not in memory yet and ComfyUI is idle, ComfyUI is asked to let go of its models.
 * Returns whether the model was still to be loaded. Never throws (except when the job is cancelled).
 */
async function makeRoomForLlm(cfg, ctx, model) {
  if (cfg.freeComfyBeforeLoad === false || !ctx.comfy || !ctx.comfyInUse || typeof ctx.comfy.free !== "function") return false;
  const loaded = await ollamaLoaded(cfg, ctx);
  if (!loaded || loaded.some((m) => m.name === ollamaName(model))) return false;
  try { await (ctx.llmComfy || ctx.comfy).free(); } catch (e) { if (ctx.cancel && ctx.cancel.aborted) throw e; }
  return true;
}

/**
 * Two graphics cards, with the voice server on the one that draws the pictures: before its models load, that
 * ComfyUI (ctx.voicesComfy) lets go of its own, when it is idle. Never throws (except when the job is cancelled).
 */
async function makeRoomForVoices(health, ctx) {
  if (!ctx.voicesComfy || typeof ctx.voicesComfy.free !== "function") return;
  if (health && Array.isArray(health.loaded) && health.loaded.length) return;
  try { await ctx.voicesComfy.free(); } catch (e) { if (ctx.cancel && ctx.cancel.aborted) throw e; }
}

const saidOnce = new Set(); // notes that are worth one line per session, not one per request
const once = (ctx, key, text) => { if (saidOnce.has(key)) return; saidOnce.add(key); ctx.log?.(text); };

/**
 * POST /api/chat on a local Ollama server (its native API, so the context window can be set per
 * request: Ollama's default of 4096 tokens is too small for the assistant's tool list, and a prompt
 * that doesn't fit is cut without an error). `body` carries messages / tools / format.
 *
 * A model that is not on this computer yet is downloaded (where the host can start programs), and
 * until it is there cfg.fallbackModel answers, if Ollama has that one.
 */
/* The context each Ollama model is given grows with what it is asked: a request is measured before it is
 * sent and gets a context that holds it and the reply, from contextLength (the floor) up to
 * maxContextLength. A model keeps the largest context it was given (each change makes Ollama load it
 * again), and one that no longer fits on the graphics card at a size is not given that size again. */
const ollamaRoom = new Map(); // model → { size: the context in use, cap: the largest that fits on the card }
const pow2 = (n) => Math.pow(2, Math.ceil(Math.log2(Math.max(1, n))));

/** About how many tokens a chat request takes, with room for the reply (and the thinking of a model that thinks). */
function estimateTokens(body, cfg) {
  let chars = 0, pictures = 0;
  for (const m of body.messages || []) {
    chars += String(m.content || "").length + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0);
    pictures += Array.isArray(m.images) ? m.images.length : 0;
  }
  if (body.tools) chars += JSON.stringify(body.tools).length;
  const think = String(cfg.think == null ? "default" : cfg.think).toLowerCase();
  const reply = think === "off" || think === "false" ? 4096 : 8192;
  return Math.ceil(chars / 3.2) + pictures * 2600 + reply;
}

async function ollamaChat(ctx, cfg, body) {
  const numCtx = Number(cfg.contextLength) || 16384;
  const url = `${ollamaBase(cfg)}/api/chat`;
  const roomOf = (model) => { const k = ollamaName(model); if (!ollamaRoom.has(k)) ollamaRoom.set(k, { size: 0, cap: 0 }); return ollamaRoom.get(k); };
  const capOf = (model) => {
    const r = roomOf(model);
    const set = Math.max(numCtx, Number(cfg.maxContextLength) || 131072);
    return r.cap ? Math.max(numCtx, Math.min(set, r.cap)) : set;
  };
  // As much as this request needs, never less than the floor or than what the model already has.
  const need = estimateTokens(body, cfg);
  let ctxSize = numCtx;
  const sizeFor = (model) => Math.min(capOf(model), Math.max(numCtx, roomOf(model).size, pow2(need)));
  const send = async (model) => {
    // A model just loaded, or given a larger context than before: is all of it on the graphics card?
    const fresh = await makeRoomForLlm(cfg, ctx, model) || (ctxSize > numCtx && ctxSize !== roomOf(model).size);
    const request = { model, stream: false, keep_alive: cfg.keepAlive || "5m", options: { num_ctx: ctxSize }, ...body };
    const think = String(cfg.think == null ? "default" : cfg.think).toLowerCase();
    if (think === "off" || think === "false") request.think = false;
    else if (think === "on" || think === "true") request.think = true;
    else if (think !== "default" && think !== "") request.think = think; // e.g. "low" | "medium" | "high" | "xhigh" on models that take levels
    const init = { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request) };
    let res;
    try {
      // One quick attempt first: if Ollama is simply not running there is no point waiting through retries.
      res = await ctx.fetch(url, { ...init, retry: false });
    } catch (e) {
      if (e && (e.cancelled || e.name === "AbortError")) throw e;
      await ensureOllama(cfg, ctx, e.message || String(e)); // starts it where it can; otherwise says what to do
      res = await ctx.fetch(url, init);
    }
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} from ${url}: ${String(await errorText(res)).slice(0, 600)}`);
      err.missing = /not found/i.test(err.message);
      // A request larger than the context (newer Ollama refuses it instead of cutting it): how many tokens it needs.
      const over = /request \((\d+) tokens\) exceeds the available context size|exceeds the available context size/i.exec(err.message);
      if (over) { err.tooLong = true; err.needs = Number(over[1]) || 0; }
      throw err;
    }
    const json = await res.json();
    // A model that has just been loaded: did all of it fit on the graphics card?
    if (fresh) {
      const now = (await ollamaLoaded(cfg, ctx) || []).find((m) => m.name === ollamaName(model));
      if (now && now.size && now.vram < now.size * 0.97) {
        if (ctxSize > numCtx) {
          // Too large a context for the card: this size is not used again; the next request gets half.
          roomOf(model).cap = Math.max(numCtx, ctxSize / 2);
          roomOf(model).size = Math.min(roomOf(model).size, roomOf(model).cap);
          once(ctx, `cpucap:${model}:${ctxSize}`, `“${model}” with a context of ${ctxSize} tokens does not fit on the graphics card (${Math.round((100 * now.vram) / now.size)}% of it there, the rest on the CPU, which is slow): it is given at most ${roomOf(model).cap} from now on.`);
        } else {
          once(ctx, `cpu:${model}`, `⚠ Ollama could keep only ${Math.round((100 * now.vram) / now.size)}% of “${model}” on the graphics card (the rest runs on the CPU), so it answers slowly. Something else holds the memory: close other programs that use the card, lower contextLength under Settings → Script breakdown & assistant LLM, or pick a smaller model.`);
        }
      }
    }
    return json;
  };

  let json;
  const ask = async (model) => {
    ctxSize = sizeFor(model);
    if (ctxSize > Math.max(numCtx, roomOf(model).size)) ctx.log?.(`The request to “${model}” needs about ${need} tokens: it is given a context of ${ctxSize}.`);
    let out;
    try {
      out = await send(model);
    } catch (e) {
      if (!e.tooLong) throw e;
      // The estimate was short: room for what Ollama says the request takes and for the reply, up to the most allowed.
      const want = Math.max(ctxSize * 2, Math.pow(2, Math.ceil(Math.log2((e.needs || ctxSize) + 4096))));
      if (ctxSize >= capOf(model) || (e.needs && e.needs + 1024 > capOf(model))) {
        const err = new Error(`The request is larger than the most context the local model is given (${e.needs || "?"} tokens, at most ${capOf(model)}). Start a new conversation, or raise llm.providers.ollama.maxContextLength in Settings.`);
        err.cutOff = true;
        throw err;
      }
      const before = ctxSize;
      ctxSize = Math.min(capOf(model), want);
      once(ctx, `ctx:${model}:${before}`, `The request to “${model}” did not fit its context of ${before} tokens${e.needs ? ` (it needs ${e.needs})` : ""}, so it was sent again with ${ctxSize} (and keeps it).`);
      try {
        out = await send(model);
      } catch (e2) {
        if (!e2.tooLong) throw e2;
        const err = new Error(`The request is larger than the most context the local model is given (${e2.needs || "?"} tokens, at most ${capOf(model)}). Start a new conversation, or raise llm.providers.ollama.maxContextLength in Settings.`);
        err.cutOff = true;
        throw err;
      }
    }
    // Cut off: the request and the reply (with a thinking model, its thinking too) did not fit the context.
    // Ask once more with twice the room instead of failing; a model that thinks needs it more often.
    // The model keeps the context it answered with (unless it was found too large for the card).
    const keep = () => { const r = roomOf(model); if (!r.cap || ctxSize <= r.cap) r.size = Math.max(r.size, ctxSize); };
    keep();
    while (out && out.done_reason === "length" && ctxSize < capOf(model)) {
      const before = ctxSize;
      ctxSize = Math.min(capOf(model), ctxSize * 2);
      once(ctx, `ctx:${model}:${before}`, `The reply of “${model}” was cut off at a context of ${before} tokens, so it was asked again with ${ctxSize} (and keeps it).`);
      out = await send(model);
      keep();
    }
    return out;
  };
  try {
    try {
      json = await ask(cfg.model);
    } catch (e) {
      if (!e.missing) throw e;
      // Not on this computer yet: fetch it, and let the model that was used before answer meanwhile.
      const pull = cfg.autoDownload !== false && ctx.pullModel ? ctx.pullModel(cfg.model) : null;
      const getting = pull && pull.ok ? " Its download is running in its own window; when that says “success”, the next request uses it." : "";
      const fb = String(cfg.fallbackModel || "").trim();
      if (fb && ollamaName(fb) !== ollamaName(cfg.model)) {
        try {
          json = await ask(fb);
          once(ctx, `fallback:${cfg.model}:${fb}`, `Ollama does not have “${cfg.model}” yet, so “${fb}” answers for now.${getting}`);
        } catch (e2) {
          if (!e2.missing) throw e2;
        }
      }
      if (!json) throw new Error(`Ollama is running but doesn't have the model “${cfg.model}” yet.${getting || ` Settings → Script breakdown & assistant LLM → “Download this model” gets it. Or run:  ollama pull ${cfg.model}`}`);
    }
  } catch (e) {
    const msg = e.message || String(e);
    if (/does not support tools/i.test(msg)) throw new Error(`The Ollama model “${cfg.model}” can't call tools, which the assistant needs. Pick a model with the “tools” badge on ollama.com.`);
    const withPictures = Array.isArray(body.messages) && body.messages.some((m) => Array.isArray(m.images) && m.images.length);
    if (withPictures && /image|vision|multimodal|projector/i.test(msg)) throw new Error(`The Ollama model “${cfg.model}” can't see pictures. Pick one with the “vision” badge on ollama.com (it needs “tools” too for the assistant), or use Gemini or Claude for the assistant.`);
    if (/newer version of ollama|requires a newer version/i.test(msg)) throw new Error(`“${cfg.model}” needs a newer Ollama than the one on this computer. Update Ollama (ollama.com/download, or its tray icon → Update) and try again.`);
    throw e;
  }
  if (json.error) throw new Error(`Ollama: ${typeof json.error === "string" ? json.error : JSON.stringify(json.error)}`);
  if (json.done_reason === "length") {
    const err = new Error("The local model's reply was cut off. Raise llm.providers.ollama.contextLength in Settings, or work on a shorter piece of the script.");
    err.cutOff = true;
    throw err;
  }
  if (Number(json.prompt_eval_count) >= ctxSize - 8) {
    ctx.log?.(`⚠ The request filled Ollama's ${ctxSize}-token context, so part of it was dropped. Raise llm.providers.ollama.contextLength in Settings.`);
  }
  return json;
}

/**
 * Does a local service ("llm", "voices", "separator", "images") run on the graphics card of this job (ctx.card)?
 * With one card (config.gpus not set up) everything shares it.
 */
function sharesCard(config, service, ctx) {
  const g = (config && config.gpus) || {};
  if (!g.main) return true;
  const job = (ctx && ctx.card) || g.main;
  return (g[service] || g.main) === job;
}

/**
 * Before a local render: ask Ollama to unload its model so the GPU memory is free for ComfyUI.
 * Does nothing unless the text model is Ollama with unloadBeforeRender on, on the card of this job. Never throws.
 */
async function releaseLocalLlm(config, ctx) {
  const cfg = config.llm && config.llm.provider === "ollama" ? config.llm.providers.ollama : null;
  if (!cfg || cfg.unloadBeforeRender === false || !cfg.model) return false;
  if (!sharesCard(config, "llm", ctx)) return false; // on the other graphics card: it stays loaded
  // The stand-in model may be the one in memory.
  const models = [cfg.model, String(cfg.fallbackModel || "").trim()].filter((m, i, all) => m && all.findIndex((x) => ollamaName(x) === ollamaName(m)) === i);
  let ok = false;
  for (const model of models) {
    try {
      const res = await ctx.fetch(`${ollamaBase(cfg)}/api/generate`, { method: "POST", retry: false, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model, keep_alive: 0 }) });
      ok = ok || !!(res && res.ok);
    } catch {
      return ok; // Ollama not running: nothing to unload
    }
  }
  return ok;
}

/* ---------------- TTS: voices ---------------- */

const GEMINI_VOICES = ["Zephyr", "Puck", "Charon", "Kore", "Fenrir", "Leda", "Orus", "Aoede", "Callirrhoe", "Autonoe", "Enceladus", "Iapetus", "Umbriel", "Algieba", "Despina", "Erinome", "Algenib", "Rasalgethi", "Laomedeia", "Achernar", "Alnilam", "Schedar", "Gacrux", "Pulcherrima", "Achird", "Zubenelgenubi", "Vindemiatrix", "Sadachbia", "Sadaltager", "Sulafat"];
const OPENAI_VOICES = ["alloy", "ash", "ballad", "coral", "echo", "fable", "onyx", "nova", "sage", "shimmer", "verse", "marin", "cedar"];
const DEEPGRAM_VOICES = [["aura-2-thalia-en", "feminine"], ["aura-2-andromeda-en", "feminine"], ["aura-2-helena-en", "feminine"], ["aura-2-apollo-en", "masculine"], ["aura-2-arcas-en", "masculine"], ["aura-2-aries-en", "masculine"]];
const ORPHEUS_VOICES = ["tara", "leah", "jess", "leo", "dan", "mia", "zac", "zoe"];
const CARTESIA_EMOTIONS = ["neutral", "happy", "excited", "calm", "angry", "sad", "scared"];

/** What each text-to-speech provider is, for the Settings screen. */
const TTS_INFO = {
  gemini: { label: "Google Gemini", note: "Delivery notes are spoken as directed. Voices are names such as Kore or Charon." },
  openai: { label: "OpenAI", note: "gpt-4o-mini-tts follows delivery notes. OpenAI has announced that its speech models shut down on 6 January 2027." },
  elevenlabs: { label: "ElevenLabs", note: "Voices can be given by name or by ID. With Eleven v3/v4, delivery notes are sent as audio tags, e.g. [whispers]." },
  cartesia: { label: "Cartesia Sonic", note: "Voices can be given by name or by ID. Of a delivery note, one emotion word is used (happy, calm, angry, sad, scared, excited)." },
  deepgram: { label: "Deepgram Aura", note: "The voice is the model name, e.g. aura-2-thalia-en. Delivery notes are not used." },
  azure: { label: "Azure AI Speech", note: "Set the region of your Speech resource. Voices are names such as en-US-AvaMultilingualNeural. Delivery notes are not used; `style` applies one speaking style to every line." },
  kokoro: { label: "Kokoro (local)", note: "Runs on this computer through Kokoro-FastAPI (default port 8880). No key. Delivery notes are not used." },
  chatterbox: { label: "Chatterbox (local)", note: "Runs on this computer through Chatterbox TTS API (default port 4123). Voices are the names in its voice library; `exaggeration` sets how emotional it sounds. No key." },
  qwen: { label: "Qwen3-TTS (local)", note: "Runs on this computer; the plugin starts it when needed. Follows delivery notes. A voice is a preset speaker (Ryan, Aiden…) or a description of the voice, which is designed once and then kept for that character. No key." },
  orpheus: { label: "Orpheus (local)", note: "Runs on this computer through Orpheus-FastAPI (default port 5005). Tags such as <laugh> or <sigh> can be typed into the line. No key." },
  comfyui: { label: "ComfyUI workflow", note: "Any TTS model you have a ComfyUI workflow for." },
  http: { label: "Other (HTTP)", note: "Any service with an HTTP API: set url, headers and body in the JSON below." },
};

const cartesiaHeaders = (cfg, key) => ({ Authorization: `Bearer ${key}`, "Cartesia-Version": cfg.version || "2026-08-14" });

async function getJson(ctx, url, headers = {}) {
  const res = await ctx.fetch(url, { method: "GET", headers });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url.split("?")[0]}: ${String(await errorText(res)).slice(0, 300)}`);
  return res.json();
}

const asList = (json, ...keys) => (Array.isArray(json) ? json : keys.map((k) => json && json[k]).find(Array.isArray) || []);

/**
 * The voices a text-to-speech provider offers: [{ id, name, note }]. `search` narrows the list
 * where the service can search; local servers and fixed lists ignore it.
 */
const VOICE_LISTS = {
  gemini: async () => GEMINI_VOICES.map((id) => ({ id, name: id })),
  openai: async () => OPENAI_VOICES.map((id) => ({ id, name: id, note: id === "marin" || id === "cedar" ? "recommended" : "" })),
  deepgram: async () => DEEPGRAM_VOICES.map(([id, note]) => ({ id, name: id, note })),
  orpheus: async () => ORPHEUS_VOICES.map((id) => ({ id, name: id })),
  async elevenlabs(cfg, ctx, search = "") {
    const key = await requireSecret(ctx, cfg.apiKeySecret);
    const root = cfg.baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
    const json = await getJson(ctx, `${root}/v2/voices?page_size=100${search ? `&search=${encodeURIComponent(search)}` : ""}`, { "xi-api-key": key });
    return asList(json, "voices").map((v) => ({ id: v.voice_id, name: v.name, note: [v.category, v.labels?.gender, v.labels?.accent, v.labels?.description].filter(Boolean).join(", ") }));
  },
  async cartesia(cfg, ctx, search = "") {
    const key = await requireSecret(ctx, cfg.apiKeySecret);
    const lang = cfg.language ? `&language=${encodeURIComponent(cfg.language)}` : "";
    const json = await getJson(ctx, `${cfg.baseUrl.replace(/\/+$/, "")}/voices?limit=100${search ? `&q=${encodeURIComponent(search)}` : lang}`, cartesiaHeaders(cfg, key));
    return asList(json, "data").map((v) => ({ id: v.id, name: v.name, note: [v.gender, v.tagline || v.description].filter(Boolean).join(", ").slice(0, 80) }));
  },
  async azure(cfg, ctx, search = "") {
    const key = await requireSecret(ctx, cfg.apiKeySecret);
    const json = await getJson(ctx, `https://${cfg.region}.tts.speech.microsoft.com/cognitiveservices/voices/list`, { "Ocp-Apim-Subscription-Key": key });
    const want = String(search || (cfg.defaultVoice || "en-US").slice(0, 5)).toLowerCase();
    return asList(json).filter((v) => `${v.ShortName} ${v.LocaleName}`.toLowerCase().includes(want))
      .map((v) => ({ id: v.ShortName, name: v.ShortName, note: [v.Gender, (v.StyleList || []).length ? `styles: ${v.StyleList.slice(0, 6).join(", ")}` : ""].filter(Boolean).join(", ") }));
  },
  async qwen(cfg, ctx) {
    await ensureQwen(cfg, ctx);
    const json = await getJson(ctx, `${cfg.baseUrl.replace(/\/+$/, "")}/audio/voices`);
    return asList(json, "voices").map((v) => ({ id: v.id, name: v.name || v.id, note: v.note || "" }));
  },
  async kokoro(cfg, ctx) {
    const json = await getJson(ctx, `${cfg.baseUrl.replace(/\/+$/, "")}/audio/voices`);
    return asList(json, "voices").map((v) => (typeof v === "string" ? { id: v, name: v } : { id: v.id || v.name, name: v.name || v.id }));
  },
  async chatterbox(cfg, ctx) {
    const base = cfg.baseUrl.replace(/\/+$/, "");
    // The voice library sits beside the OpenAI-style routes; where exactly depends on the server version.
    let json;
    try { json = await getJson(ctx, `${base.replace(/\/v1$/, "")}/voices`); } catch { json = await getJson(ctx, `${base}/voices`); }
    return asList(json, "voices", "data").map((v) => (typeof v === "string" ? { id: v, name: v } : { id: v.name || v.voice_name || v.id, name: v.name || v.voice_name || v.id, note: v.language || "" }));
  },
};

async function listVoices(config, ctx, search = "") {
  const p = getProvider(config, "tts");
  const fn = VOICE_LISTS[p.name];
  if (!fn) throw new Error(`${p.name} has no voice list: type the voice it expects.`);
  return (await fn(p.cfg, ctx, search)).filter((v) => v && v.id);
}

// Services that want an ID: a voice given by name is looked up once and remembered.
const ID_SHAPE = { elevenlabs: /^[A-Za-z0-9]{20}$/, cartesia: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i };
const voiceIds = new Map();

async function voiceId(provider, voice, cfg, ctx) {
  const name = String(voice).trim();
  if (ID_SHAPE[provider].test(name)) return name;
  const key = `${provider}|${cfg.baseUrl}|${name.toLowerCase()}`;
  if (!voiceIds.has(key)) {
    const found = await VOICE_LISTS[provider](cfg, ctx, name);
    const hit = found.find((v) => String(v.name).toLowerCase() === name.toLowerCase()) || found.find((v) => String(v.name).toLowerCase().startsWith(name.toLowerCase()));
    if (!hit) throw new Error(`No ${TTS_INFO[provider].label} voice called “${name}”. Settings → Text to speech → “List voices” shows the ones you can use.`);
    voiceIds.set(key, hit.id);
  }
  return voiceIds.get(key);
}

const qwenRoot = (cfg) => String(cfg.baseUrl || "").replace(/\/+$/, "").replace(/\/v1$/, "");

/** Is the Qwen3-TTS server answering? */
async function qwenHealth(cfg, ctx) {
  try {
    const res = await ctx.fetch(`${qwenRoot(cfg)}/health`, { method: "GET", retry: false });
    return res && res.ok ? await res.json() : null;
  } catch (e) {
    if (ctx.cancel && ctx.cancel.aborted) throw e;
    return null;
  }
}

/** Make sure the Qwen3-TTS server is up: where the host can start programs (the CEP panel), start it. */
async function ensureQwen(cfg, ctx) {
  const health = await qwenHealth(cfg, ctx);
  if (health) return makeRoomForVoices(health, ctx);
  if (!ctx.startLocalServer) throw new Error(`Could not reach Qwen3-TTS at ${qwenRoot(cfg)}. Start it with start.bat in the qwen-tts folder (or python server.py), or install it from Settings → Text to speech.`);
  if (ctx.onProgress) ctx.onProgress("starting the voice server…");
  const started = await ctx.startLocalServer("qwen", cfg);
  if (started && started.ok) return makeRoomForVoices(null, ctx);
  if (started && started.reason === "not-installed") throw new Error("Qwen3-TTS is not installed on this computer yet. Settings → Text to speech → “Install Qwen3-TTS…” sets it up (about 20 GB to download).");
  throw new Error(`The Qwen3-TTS server did not start: ${(started && started.reason) || "unknown reason"}. Its log is in ${(started && started.log) || "the qwen-tts folder"}.`);
}

/**
 * Before a local render: ask the Qwen3-TTS server to give its GPU memory back.
 * Does nothing unless Qwen3-TTS is the selected voice provider. Never throws.
 */
async function releaseLocalTts(config, ctx) {
  if (!config.tts || config.tts.provider !== "qwen") return false;
  if (!sharesCard(config, "voices", ctx)) return false; // on the other graphics card: it stays loaded
  try {
    const res = await ctx.fetch(`${String(config.tts.providers.qwen.baseUrl || "").replace(/\/+$/, "")}/unload`, { method: "POST", retry: false, headers: { "Content-Type": "application/json" }, body: "{}" });
    return !!(res && res.ok);
  } catch {
    return false; // not running: nothing to unload
  }
}

/** One line through a local OpenAI-style speech server. */
async function localSpeech(label, req, cfg, ctx, extra = {}) {
  const base = String(cfg.baseUrl || "").replace(/\/+$/, "");
  const body = { input: req.text, response_format: "wav", ...extra };
  if (cfg.model) body.model = cfg.model;
  if (req.voice) body.voice = req.voice;
  const headers = {};
  const key = cfg.apiKeySecret ? await ctx.secret(cfg.apiKeySecret) : "";
  if (key) headers.Authorization = `Bearer ${key}`;
  let res;
  try {
    res = await postJson(ctx, `${base}/audio/speech`, headers, body);
  } catch (e) {
    if (/^HTTP \d/.test(e.message || "") || (ctx.cancel && ctx.cancel.aborted)) throw e;
    throw new Error(`Could not reach ${label} at ${base}. Start the server on this computer, or correct baseUrl in Settings → Text to speech. (${e.message || e})`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  // How the server made it, when it says ("acted, likeness 0.82"; "saved voice").
  const how = res.headers && res.headers.get ? String(res.headers.get("x-voice-mode") || "") : "";
  return { bytes, ext: isWav(bytes) ? "wav" : "mp3", ...(how ? { how } : {}) };
}

/* ---------------- TTS ---------------- */

const tts = {
  async gemini(req, cfg, ctx) {
    const prefix = [cfg.stylePrefix, req.direction].filter(Boolean).join(" ").trim();
    const text = prefix ? `${prefix.replace(/[:.]?$/, ":")} ${req.text}` : req.text;
    const cand = await geminiGenerate(ctx, cfg, {
      contents: [{ parts: [{ text }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: req.voice } } },
      },
    });
    const { bytes, mime } = geminiInline(cand, "audio/");
    // Gemini 3.8 TTS returns WAV; older TTS models return raw 16-bit PCM.
    if (isWav(bytes)) return { bytes, ext: "wav" };
    if (/mpeg|mp3/i.test(mime)) return { bytes, ext: "mp3" };
    return { bytes: pcmToWav(bytes, rateFromMime(mime, cfg.sampleRate || 24000)), ext: "wav" };
  },

  async openai(req, cfg, ctx) {
    const key = await requireSecret(ctx, cfg.apiKeySecret);
    const body = { model: cfg.model, voice: req.voice, input: req.text, response_format: "wav" };
    if (req.direction) body.instructions = req.direction;
    const res = await postJson(ctx, `${cfg.baseUrl.replace(/\/+$/, "")}/audio/speech`, { Authorization: `Bearer ${key}` }, body);
    return { bytes: new Uint8Array(await res.arrayBuffer()), ext: "wav" };
  },

  async elevenlabs(req, cfg, ctx) {
    const key = await requireSecret(ctx, cfg.apiKeySecret);
    if (!req.voice) throw new Error("ElevenLabs needs a voice: a name from your voice library or a voice ID. Set it in Cast or as defaultVoice (Settings → “List voices” shows them).");
    const voice = await voiceId("elevenlabs", req.voice, cfg, ctx);
    const rate = cfg.sampleRate || 24000;
    const url = `${cfg.baseUrl.replace(/\/+$/, "")}/text-to-speech/${encodeURIComponent(voice)}?output_format=pcm_${rate}`;
    // Eleven v3 and v4 take delivery as an audio tag in front of the line: "[whispers] Put it back."
    const tagged = cfg.audioTags !== false && req.direction && /v[34]/.test(cfg.model || "") ? `[${req.direction.replace(/[[\]]/g, "")}] ${req.text}` : req.text;
    const res = await postJson(ctx, url, { "xi-api-key": key }, { text: tagged, model_id: cfg.model });
    return { bytes: pcmToWav(new Uint8Array(await res.arrayBuffer()), rate), ext: "wav" };
  },

  async cartesia(req, cfg, ctx) {
    const key = await requireSecret(ctx, cfg.apiKeySecret);
    if (!req.voice) throw new Error("Cartesia needs a voice: a name from its voice library or a voice ID. Set it in Cast or as defaultVoice (Settings → “List voices” shows them).");
    const body = {
      model_id: cfg.model, transcript: req.text, voice: { id: await voiceId("cartesia", req.voice, cfg, ctx) },
      output_format: { container: "wav", encoding: "pcm_s16le", sample_rate: cfg.sampleRate || 44100 },
    };
    if (cfg.language) body.language = cfg.language;
    // Delivery: Cartesia takes one emotion word; anything else in the note is left out.
    const emotion = CARTESIA_EMOTIONS.find((e) => new RegExp(`\\b${e}\\b`, "i").test(req.direction || ""));
    const gen = {};
    if (emotion) gen.emotion = emotion;
    if (Number(cfg.speed) && Number(cfg.speed) !== 1) gen.speed = Number(cfg.speed);
    if (Object.keys(gen).length) body.generation_config = gen;
    const res = await postJson(ctx, `${cfg.baseUrl.replace(/\/+$/, "")}/tts/bytes`, cartesiaHeaders(cfg, key), body);
    return { bytes: new Uint8Array(await res.arrayBuffer()), ext: "wav" };
  },

  async deepgram(req, cfg, ctx) {
    const key = await requireSecret(ctx, cfg.apiKeySecret);
    // With Deepgram the voice is the model: aura-2-thalia-en.
    const model = req.voice || cfg.defaultVoice;
    if (!model) throw new Error("Deepgram needs a voice such as aura-2-thalia-en (Cast, or defaultVoice in Settings).");
    const url = `${cfg.baseUrl.replace(/\/+$/, "")}/speak?model=${encodeURIComponent(model)}&encoding=linear16&container=wav&sample_rate=${cfg.sampleRate || 24000}`;
    const res = await postJson(ctx, url, { Authorization: `Token ${key}` }, { text: req.text });
    return { bytes: new Uint8Array(await res.arrayBuffer()), ext: "wav" };
  },

  async azure(req, cfg, ctx) {
    const key = await requireSecret(ctx, cfg.apiKeySecret);
    const voice = req.voice || cfg.defaultVoice;
    if (!voice) throw new Error("Azure needs a voice such as en-US-AvaMultilingualNeural (Cast, or defaultVoice in Settings).");
    if (!cfg.region) throw new Error("Azure needs the region of your Speech resource, e.g. eastus (Settings → Text to speech).");
    const xml = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/'/g, "&apos;").replace(/"/g, "&quot;");
    const lang = (/^[a-z]{2,3}-[A-Za-z]{2,4}/.exec(voice) || ["en-US"])[0];
    // A speaking style only when it is set on purpose: styles differ per voice.
    const inner = cfg.style ? `<mstts:express-as style='${xml(cfg.style)}'>${xml(req.text)}</mstts:express-as>` : xml(req.text);
    const ssml = `<speak version='1.0' xml:lang='${lang}' xmlns:mstts='https://www.w3.org/2001/mstts'><voice name='${xml(voice)}'>${inner}</voice></speak>`;
    const url = `https://${cfg.region}.tts.speech.microsoft.com/cognitiveservices/v1`;
    const res = await ctx.fetch(url, {
      method: "POST", body: ssml,
      headers: { "Ocp-Apim-Subscription-Key": key, "Content-Type": "application/ssml+xml", "X-Microsoft-OutputFormat": "riff-24khz-16bit-mono-pcm", "User-Agent": "ai-storyboard" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from Azure Speech (${cfg.region}): ${String(await errorText(res)).slice(0, 400) || "check the key, region and voice name"}`);
    return { bytes: new Uint8Array(await res.arrayBuffer()), ext: "wav" };
  },

  /* Local servers that speak OpenAI's /v1/audio/speech. No key, nothing leaves the computer. */
  kokoro: (req, cfg, ctx) => localSpeech("Kokoro", req, cfg, ctx, Number(cfg.speed) && Number(cfg.speed) !== 1 ? { speed: Number(cfg.speed) } : {}),
  chatterbox: (req, cfg, ctx) => localSpeech("Chatterbox", req, cfg, ctx, Object.fromEntries(
    [["exaggeration", cfg.exaggeration], ["cfg_weight", cfg.cfgWeight], ["temperature", cfg.temperature]].filter(([, v]) => typeof v === "number"))),
  /**
   * Qwen3-TTS through the voice server that ships with the plugin (qwen-tts/server.py).
   * The voice is a preset speaker or a description; the delivery note goes along as instructions.
   */
  async qwen(req, cfg, ctx) {
    await ensureQwen(cfg, ctx);
    if (ctx.onProgress) ctx.onProgress("speaking…");
    // "expressive" goes as "auto": the same to this version of the server (acted, matched to the saved voice), and
    // to an older server still running until it restarts, the mode that keeps the saved voice for lines without a note.
    const mode = cfg.designedVoices === "consistent" ? "consistent" : "auto";
    const extra = { language: cfg.language || "English", mode, tries: Number(cfg.actedTries) || 3, likeness: Number(cfg.likeness) || 0.7 };
    if (req.direction) extra.instructions = req.direction;
    return localSpeech("Qwen3-TTS", req, cfg, ctx, extra);
  },
  orpheus: (req, cfg, ctx) => localSpeech("Orpheus", req, cfg, ctx, Number(cfg.speed) && Number(cfg.speed) !== 1 ? { speed: Number(cfg.speed) } : {}),

  async comfyui(req, cfg, ctx) {
    if (!cfg.workflow) throw new Error("No ComfyUI TTS workflow loaded (Settings → Workflows).");
    const wf = fillTemplate(cfg.workflow, {
      text: req.text, voice: req.voice || "", direction: req.direction || "",
      seed: req.seed, filename_prefix: req.filenamePrefix || "aistoryboard/tts",
    });
    const out = await ctx.comfy.run(wf, "audio", { cancel: ctx.cancel, onProgress: ctx.onProgress });
    return { bytes: out.bytes, ext: out.ext };
  },

  async http(req, cfg, ctx) {
    const vars = { text: req.text, voice: req.voice || "", direction: req.direction || "", seed: req.seed };
    // Resolve {{secret:NAME}} placeholders in headers/url/body.
    const names = JSON.stringify([cfg.url, cfg.headers, cfg.body]).match(/\{\{\s*secret:[\w.-]+\s*\}\}/g) || [];
    for (const n of names) {
      const name = n.replace(/[{}\s]/g, "").slice(7);
      vars[`secret:${name}`] = await requireSecret(ctx, name);
    }
    const headers = fillTemplate(cfg.headers || {}, vars);
    const url = fillTemplate(cfg.url, vars);
    const isJson = /json/i.test(headers["Content-Type"] || headers["content-type"] || "");
    const body = cfg.body == null ? undefined : isJson ? JSON.stringify(fillTemplate(cfg.body, vars)) : String(fillTemplate(cfg.body, vars));
    const res = await ctx.fetch(url, { method: cfg.method || "POST", headers, body });
    if (!res.ok) throw new Error(`HTTP ${res.status} from TTS endpoint: ${String(await errorText(res)).slice(0, 600)}`);
    let bytes;
    if (cfg.response === "json-base64") {
      const b64 = getPath(await res.json(), cfg.base64Path);
      if (typeof b64 !== "string") throw new Error(`No base64 audio at "${cfg.base64Path}" in the TTS response`);
      bytes = b64decode(b64.replace(/^data:[^,]+,/, ""));
    } else {
      bytes = new Uint8Array(await res.arrayBuffer());
    }
    if (cfg.format === "pcm16") return { bytes: pcmToWav(bytes, cfg.sampleRate || 24000), ext: "wav" };
    return { bytes, ext: isWav(bytes) ? "wav" : cfg.format || "mp3" };
  },
};

/* ---------------- Image ---------------- */

const image = {
  async gemini(req, cfg, ctx) {
    const parts = [{ text: req.prompt }];
    (req.refs || []).forEach((r, i) => {
      if (r.label) parts.push({ text: `Reference image ${i + 1}: ${r.label}` });
      parts.push({ inlineData: { mimeType: r.mime, data: b64encode(toBytes(r.bytes)) } });
    });
    const generationConfig = { responseModalities: ["TEXT", "IMAGE"] };
    if (cfg.sendAspectRatio !== false && req.aspectRatio) generationConfig.imageConfig = { aspectRatio: req.aspectRatio };
    const cand = await geminiGenerate(ctx, cfg, { contents: [{ parts }], generationConfig });
    const { bytes, mime } = geminiInline(cand, "image/");
    return { bytes, ext: mimeToExt(mime, "png") };
  },

  async openai(req, cfg, ctx) {
    const key = await requireSecret(ctx, cfg.apiKeySecret);
    const res = await postJson(ctx, `${cfg.baseUrl.replace(/\/+$/, "")}/images/generations`, { Authorization: `Bearer ${key}` }, {
      model: cfg.model, prompt: req.prompt, size: cfg.size, n: 1,
    });
    const json = await res.json();
    const b64 = json.data?.[0]?.b64_json;
    if (!b64) throw new Error("Image API returned no b64_json");
    return { bytes: b64decode(b64), ext: "png" };
  },

  async comfyui(req, cfg, ctx) {
    // Text only → the text-to-image workflow; references to send → the reference workflow.
    const pick = pickImageWorkflow(cfg, (req.refs || []).length, { exact: !!req.exact });
    const workflow = pick.workflow;
    if (!workflow) throw new Error("No ComfyUI image workflow: load one in Settings → Image generation, or turn builtinWorkflows back on.");
    if (!findPlaceholders(workflow).has("prompt")) throw new Error("The ComfyUI image workflow has no {{prompt}} placeholder, so the prompt would never reach it. In Settings → Image generation press “Place placeholders”.");
    // A picture that asks for its own shape (a portrait of a character) keeps the configured pixel count.
    // A request may ask for an exact size (a thumbnail); a picture that asks for its own shape keeps the configured pixel count.
    let [width, height] = req.width > 0 && req.height > 0 ? [req.width, req.height]
      : req.fitAspect ? sizeForAspect(cfg.width, cfg.height, req.aspectRatio) : [cfg.width, cfg.height];
    // A built-in model made for a larger picture gets the same shape at its own size (MiniMax-H3-Image: about 4 MP).
    const model = pick.model ? IMAGE_MODELS[pick.model] : null;
    if (model && model.pixels && width > 0 && height > 0) {
      const scale = Math.sqrt(model.pixels / (width * height));
      [width, height] = [width, height].map((v) => Math.max(32, Math.round((v * scale) / 32) * 32));
    }
    const vars = {
      prompt: req.prompt, negative_prompt: req.negative || "", seed: req.seed,
      width, height, filename_prefix: req.filenamePrefix || "aistoryboard/img",
    };
    // Reference images go into the workflow's {{ref_image_N}} slots, in order; unused slots are removed.
    const slots = refSlots(workflow);
    const base = String(req.filenamePrefix || "img").replace(/[^\w-]+/g, "_");
    const refs = (req.refs || []).slice(0, slots.length);
    for (let i = 0; i < refs.length; i++) {
      if (ctx.onProgress) ctx.onProgress(`uploading reference ${i + 1}/${refs.length}`);
      vars[`ref_image_${slots[i]}`] = await ctx.comfy.upload(refs[i].bytes, `${base}_ref${i + 1}.${mimeToExt(refs[i].mime, "png")}`);
    }
    // Only what would be run (the user copies it): the pictures are on the ComfyUI server, the workflow is not queued.
    if (req.dryRun) return { workflow: pruneUnfilled(fillTemplate(workflow, vars)), ...(pick.model ? { model: pick.model } : {}) };
    // A model file ComfyUI does not have yet is downloaded, and the workflow run again.
    const run = (w) => runWithModels(ctx, w, () => ctx.comfy.run(pruneUnfilled(fillTemplate(w, vars)), "image", { cancel: ctx.cancel, onProgress: ctx.onProgress }));
    let out;
    try {
      out = await run(workflow);
    } catch (e) {
      // The built-in reference workflow's prompt upsampler needs nodes of a recent ComfyUI. When
      // ComfyUI turns that part down, the picture is made without it instead of failing.
      if (!pick.fallback || !upsamplerRefused(e)) throw e;
      ctx.log?.(`⚠ ComfyUI did not run the reference workflow with its prompt upsampler (${String(e.message).slice(0, 200)}). Trying this picture without the upsampler. If that works, update ComfyUI, or turn off “promptUpsampler” in Settings → Image generation to skip this step.`);
      out = await run(pick.fallback);
    }
    return { bytes: out.bytes, ext: out.ext, ...(pick.model ? { model: pick.model } : {}) };
  },
};

/** Did ComfyUI turn the workflow down before sampling, or fail in one of the upsampler's own nodes? */
function upsamplerRefused(e) {
  if (!e || e.cancelled || e.name === "AbortError") return false;
  return /rejected the workflow|\/prompt → HTTP 400|TextGenerateV2|BatchImagesNode|PrimitiveStringMultiline/.test(String(e.message || ""));
}

/** A width and height of the wanted shape ("3:4") with about the same pixel count as w x h, in multiples of 16. */
function sizeForAspect(w, h, aspect) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)\s*$/.exec(String(aspect || ""));
  const ratio = m && Number(m[2]) > 0 ? Number(m[1]) / Number(m[2]) : 0;
  if (!ratio || !(w > 0) || !(h > 0) || Math.abs(ratio - w / h) / ratio < 0.05) return [w, h];
  const round = (v) => Math.max(16, Math.round(v / 16) * 16);
  return [round(Math.sqrt(w * h * ratio)), round(Math.sqrt((w * h) / ratio))];
}

/* ---------------- Video ---------------- */

const video = {
  /**
   * ComfyUI image-to-video. Two workflows:
   *   cfg.workflow         motion only            ({{image}} + prompt)
   *   cfg.lipsyncWorkflow  audio-driven lip sync  ({{image}} + {{audio}} + prompt)
   * Resumable: req.onQueued(promptId) fires once the job is queued; pass req.resumePromptId
   * later to collect a job that was queued before the panel closed.
   */
  async comfyui(req, cfg, ctx) {
    const opts = { timeoutMs: (cfg.timeoutSec || 1800) * 1000, cancel: ctx.cancel, onProgress: ctx.onProgress };
    let promptId = req.resumePromptId;
    if (!promptId) {
      const lipsync = req.mode === "lipsync";
      // Lip sync → the audio-driven workflow with the voice track. Motion only → the motion workflow,
      // or, without one, the audio-driven workflow with a silent track.
      const pick = pickVideoWorkflow(cfg, req.mode);
      const template = pick.workflow;
      if (!template) {
        throw new Error(lipsync
          ? "No audio-driven video workflow: load one in Settings → Video, or turn builtinWorkflows back on."
          : "No ComfyUI video workflow: load one in Settings → Video, or turn builtinWorkflows back on.");
      }
      const base = req.filenamePrefix.replace(/\W+/g, "_");
      ctx.onProgress?.("uploading…");
      const vars = {
        image: await ctx.comfy.upload(req.imageBytes, `${base}.${req.imageExt || "png"}`),
        prompt: req.prompt, negative_prompt: req.negative || "", seed: req.seed,
        width: req.width, height: req.height, frames: req.frames, fps: req.fps, duration: req.duration,
        filename_prefix: req.filenamePrefix || "aistoryboard/vid",
        // For two-pass workflows that render at half size and upscale x2 (the built-in LTX 2.5 one).
        half_width: halfSize(req.width, cfg.sizeMultiple), half_height: halfSize(req.height, cfg.sizeMultiple),
        audio_start: 0,
      };
      if (pick.needsAudio) {
        if (lipsync && !req.audioBytes) throw new Error("Voice-driven video needs the shot's voice track");
        // No voice to follow: a silent track of the clip's length, so nothing drives the mouths.
        const audio = lipsync ? req.audioBytes : silentWav(req.duration);
        vars.audio = await ctx.comfy.upload(audio, `${base}.wav`);
      }
      if (req.dryRun) return { workflow: fillTemplate(template, vars) };
      promptId = await runWithModels(ctx, template, () => ctx.comfy.queue(fillTemplate(template, vars)));
      ctx.log?.(`ComfyUI queued ${promptId}`);
      if (req.onQueued) await req.onQueued(promptId);
    }
    const out = await ctx.comfy.collect(promptId, "video", opts);
    return { bytes: out.bytes, ext: out.ext };
  },
};

/** Half of an output dimension, on the model's size grid. */
function halfSize(size, multiple = 32) {
  const m = Number(multiple) || 32;
  return Math.max(m, Math.round(Number(size) / 2 / m) * m);
}

/** `seconds` of silence as a 16-bit mono WAV. */
function silentWav(seconds, sampleRate = 24000) {
  return pcmToWav(new Uint8Array(Math.max(1, Math.round((Number(seconds) || 1) * sampleRate)) * 2), sampleRate);
}

/** Whether the active video provider can do audio-driven lip sync right now. */
function supportsLipsync(config) {
  return config.video.provider === "comfyui" && !!videoWorkflows(config.video.providers.comfyui).audio;
}

/* ---------------- Score (music, ambience, sound effects) ---------------- */

const score = {
  /**
   * ComfyUI text-to-audio. Two workflows, chosen per cue: cfg.musicWorkflow for music,
   * cfg.soundWorkflow for ambience and effects (null = the built-in one for that job).
   * req: { kind: "music" | "ambience" | "sfx", prompt, duration, seed, bpm, key, filenamePrefix }
   */
  async comfyui(req, cfg, ctx) {
    const pick = pickScoreWorkflow(cfg, req.kind);
    if (!pick.workflow) throw new Error(`No ComfyUI ${pick.job} workflow: load one in Settings → Score, or turn builtinWorkflows back on.`);
    const seconds = Math.max(1, Math.round(Number(req.duration) * 10) / 10);
    // Stable Audio's captions end with the length; a description that already carries one is left alone.
    const withLength = pick.job === "sound" && cfg.lengthInPrompt !== false && !/\blength:\s*\d/i.test(req.prompt);
    // A music cue with words is a song: the words go to the model, the description names the voice, and
    // whatever in the description told the model to leave a voice out is taken away.
    const sung = pick.job !== "sound" && !!String(req.lyrics || "").trim();
    const voice = String(req.voice || "").replace(/\s+/g, " ").trim() || "clear, expressive lead singer";
    const style = sung ? req.prompt.replace(/\b(purely |fully )?instrumental( only)?\b[,.;]?\s*|\bno (lead )?(vocals?|singing|singers?|choir|lyrics|voices?|words)\b[,.;]?\s*/gi, "").replace(/\s+([,.;])/g, "$1").replace(/[\s,.;]+$/, "").trim() : "";
    const vars = {
      prompt: sung ? `${style}${style ? ", " : ""}${voice}` : withLength ? `${req.prompt.replace(/[\s.]+$/, "")}. Length: ${Math.max(1, Math.round(seconds))} seconds` : req.prompt,
      negative_prompt: "", lyrics: sung ? String(req.lyrics).trim() : "[Instrumental]", duration: seconds, seed: req.seed,
      // For models that are led by a caption in parts (MiniMax Music 3).
      score_kind: sung ? "Song for a film" : "Instrumental film score",
      vocal_details: sung ? `${voice[0].toUpperCase()}${voice.slice(1)}. The words are sung clearly and carry the melody.` : "Instrumental: no vocals of any kind, no singing, humming or spoken words. The lead instrument carries the melody.",
      arrangement: sung ? "One continuous song that keeps its tempo from the first bar to the last; the voice leads and the instruments leave it room." : "One continuous instrumental piece that keeps its tempo from the first bar to the last.",
      bpm: Math.round(Number(req.bpm)) || 100, keyscale: req.key || "C major", timesignature: "4",
      filename_prefix: req.filenamePrefix || "aistoryboard/score",
    };
    try {
      const out = await runWithModels(ctx, pick.workflow, () => ctx.comfy.run(fillTemplate(pick.workflow, vars), "audio", { timeoutMs: (cfg.timeoutSec || 1200) * 1000, cancel: ctx.cancel, onProgress: ctx.onProgress }));
      return { bytes: out.bytes, ext: out.ext, ...(pick.model ? { model: pick.model } : {}) };
    } catch (e) {
      // A model file that is not installed is the usual reason the built-in workflow is turned down.
      if (pick.builtin && !e.cancelled && /rejected the workflow|not in list|HTTP 400/i.test(String(e.message || ""))) {
        const err = new Error(`${e.message} The built-in ${pick.job} workflow needs ${BUILTIN_SCORE.needsOf(pick.job, pick.model)}.`);
        err.final = e.final;
        throw err;
      }
      throw e;
    }
  },
};

/* ---------------- LLM (script breakdown) ---------------- */

/* Pictures for a text model that can see (req.images: [{ bytes, mime }]), in each API's own form. */
const imgs = (req) => (Array.isArray(req.images) ? req.images.filter((x) => x && x.bytes && x.bytes.length) : []);
const b64 = (bytes) => b64encode(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));

const llm = {
  async anthropic(req, cfg, ctx) {
    const pics = imgs(req);
    const content = pics.length ? [...pics.map((x) => ({ type: "image", source: { type: "base64", media_type: x.mime || "image/png", data: b64(x.bytes) } })), { type: "text", text: req.prompt }] : req.prompt;
    const body = { messages: [{ role: "user", content }] };
    if (req.system) body.system = req.system;
    return anthropicText(await anthropicMessages(ctx, cfg, body));
  },

  async gemini(req, cfg, ctx) {
    const body = {
      contents: [{ role: "user", parts: [...imgs(req).map((x) => ({ inline_data: { mime_type: x.mime || "image/png", data: b64(x.bytes) } })), { text: req.prompt }] }],
      generationConfig: req.json ? { responseMimeType: "application/json" } : {},
    };
    if (req.system) body.systemInstruction = { parts: [{ text: req.system }] };
    const cand = await geminiGenerate(ctx, cfg, body);
    return (cand.content?.parts || []).map((p) => p.text || "").join("");
  },

  async ollama(req, cfg, ctx) {
    const pics = imgs(req);
    const body = { messages: [...(req.system ? [{ role: "system", content: req.system }] : []), { role: "user", content: req.prompt, ...(pics.length ? { images: pics.map((x) => b64(x.bytes)) } : {}) }] };
    if (req.json) body.format = "json";
    const json = await ollamaChat(ctx, cfg, body);
    return (json.message && json.message.content) || "";
  },

  async openai(req, cfg, ctx) {
    const key = await ctx.secret(cfg.apiKeySecret); // optional for local servers
    const body = {
      model: cfg.model,
      messages: [...(req.system ? [{ role: "system", content: req.system }] : []), {
        role: "user",
        content: imgs(req).length ? [...imgs(req).map((x) => ({ type: "image_url", image_url: { url: `data:${x.mime || "image/png"};base64,${b64(x.bytes)}` } })), { type: "text", text: req.prompt }] : req.prompt,
      }],
    };
    if (req.json) body.response_format = { type: "json_object" };
    const res = await postJson(ctx, `${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`, key ? { Authorization: `Bearer ${key}` } : {}, body);
    const json = await res.json();
    return json.choices?.[0]?.message?.content || "";
  },
};

const REGISTRY = { tts, image, video, score, llm };

function getProvider(config, kind) {
  const name = config[kind]?.provider;
  const impl = REGISTRY[kind]?.[name];
  if (!impl) throw new Error(`Unknown ${kind} provider "${name}". Available: ${Object.keys(REGISTRY[kind] || {}).join(", ")}`);
  const cfg = config[kind].providers?.[name] || {};
  return { name, cfg, run: (req, ctx) => impl(req, cfg, ctx) };
}

function providerNames(kind) {
  return Object.keys(REGISTRY[kind] || {});
}

/** Forget the contexts given to the Ollama models (a new session; tests). */
const resetOllamaRoom = () => ollamaRoom.clear();

module.exports = { resetOllamaRoom, estimateTokens, REGISTRY, getProvider, providerNames, listVoices, TTS_INFO, releaseLocalTts, qwenHealth, ollamaStatus, ensureOllama, extToMime, geminiGenerate, anthropicMessages, ollamaChat, ollamaLoaded, releaseLocalLlm, sharesCard, postJson, requireSecret, supportsLipsync };
