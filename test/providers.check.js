const test = require("node:test");
const assert = require("node:assert/strict");
const { mergeConfig, secretNames } = require("../lib/config.js");
const { getProvider } = require("../lib/providers.js");
const { ComfyClient } = require("../lib/comfy.js");
const U = require("../lib/util.js");
const { response, mockFetch } = require("./helpers.js");

const secrets = { GEMINI_API_KEY: "g-key", MY_TTS_KEY: "h-key", OPENAI_API_KEY: "o-key" };
const mkCtx = (fetch, extra = {}) => ({ fetch, secret: async (n) => secrets[n] || "", log() {}, ...extra });

test("Gemini TTS: request shape, WAV passthrough (3.8) and PCM wrapping (older models)", async () => {
  const config = mergeConfig(null);
  const wav = U.pcmToWav(new Uint8Array(4800), 24000);
  const pcm = new Uint8Array(9600);
  let reply = { mimeType: "audio/wav", data: U.b64encode(wav) };
  const fetch = mockFetch([[":generateContent", () => response({ candidates: [{ content: { parts: [{ inlineData: reply }] } }] })]]);
  const p = getProvider(config, "tts");

  const out = await p.run({ text: "Hello", voice: "Puck", direction: "cheerfully" }, mkCtx(fetch));
  assert.equal(out.ext, "wav");
  assert.deepEqual(out.bytes, wav);
  const call = fetch.calls[0];
  assert.match(call.url, /models\/gemini-3\.8-flash-tts:generateContent$/);
  assert.equal(call.init.headers["x-goog-api-key"], "g-key");
  const body = JSON.parse(call.init.body);
  assert.equal(body.contents[0].parts[0].text, "cheerfully: Hello");
  assert.deepEqual(body.generationConfig.responseModalities, ["AUDIO"]);
  assert.equal(body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, "Puck");

  reply = { mimeType: "audio/L16;codec=pcm;rate=24000", data: U.b64encode(pcm) };
  const out2 = await p.run({ text: "Hi", voice: "Kore" }, mkCtx(fetch));
  assert.ok(U.isWav(out2.bytes));
  assert.equal(U.wavDuration(out2.bytes), 0.2);
});

test("missing API key gives a clear error", async () => {
  const p = getProvider(mergeConfig(null), "tts");
  await assert.rejects(p.run({ text: "x", voice: "Kore" }, { fetch: async () => {}, secret: async () => "" }), /Missing API key "GEMINI_API_KEY"/);
});

test("Gemini API errors surface the message", async () => {
  const fetch = mockFetch([[":generateContent", () => response({ error: { message: "model not found" } }, { status: 404 })]]);
  await assert.rejects(getProvider(mergeConfig(null), "tts").run({ text: "x", voice: "Kore" }, mkCtx(fetch)), /404.*model not found/);
});

test("generic HTTP TTS: secrets, templating and json-base64 + pcm16", async () => {
  const config = mergeConfig({ tts: { provider: "http", providers: { http: {
    url: "https://tts.example/{{voice}}", response: "json-base64", base64Path: "result.audio", format: "pcm16", sampleRate: 16000,
  } } } });
  assert.ok(secretNames(config).includes("MY_TTS_KEY"));
  const fetch = mockFetch([["tts.example", () => response({ result: { audio: U.b64encode(new Uint8Array(32000)) } })]]);
  const out = await getProvider(config, "tts").run({ text: "Hey", voice: "bob" }, mkCtx(fetch));
  const call = fetch.calls[0];
  assert.equal(call.url, "https://tts.example/bob");
  assert.equal(call.init.headers.Authorization, "Bearer h-key");
  assert.deepEqual(JSON.parse(call.init.body), { text: "Hey", voice: "bob" });
  assert.equal(U.wavDuration(out.bytes), 1);
});

test("Nano Banana image: refs and aspect ratio are sent; image is decoded", async () => {
  const png = Uint8Array.from([137, 80, 78, 71, 1, 2, 3]);
  const fetch = mockFetch([[":generateContent", () => response({ candidates: [{ content: { parts: [{ text: "here" }, { inlineData: { mimeType: "image/png", data: U.b64encode(png) } }] } }] })]]);
  const out = await getProvider(mergeConfig(null), "image").run({ prompt: "a wizard", refs: [{ bytes: Uint8Array.from([1]), mime: "image/png", label: "Character design sheet for Merlin." }], aspectRatio: "16:9" }, mkCtx(fetch));
  assert.equal(out.ext, "png");
  assert.deepEqual(out.bytes, png);
  const body = JSON.parse(fetch.calls[0].init.body);
  assert.match(fetch.calls[0].url, /gemini-3\.1-flash-image/);
  assert.deepEqual(body.contents[0].parts.map((p) => p.text || p.inlineData.mimeType), ["a wizard", "Reference image 1: Character design sheet for Merlin.", "image/png"]);
  assert.equal(body.generationConfig.imageConfig.aspectRatio, "16:9");
});

test("ComfyUI video: upload → templated prompt → poll history → download", async () => {
  const workflow = {
    "10": { class_type: "LoadImage", inputs: { image: "{{image}}" } },
    "20": { class_type: "CLIPTextEncode", inputs: { text: "{{prompt}}" } },
    "30": { class_type: "Sampler", inputs: { seed: "{{seed}}", length: "{{frames}}", fps: "{{fps}}" } },
  };
  const config = mergeConfig({ video: { providers: { comfyui: { workflow } } } });
  let polls = 0;
  const mp4 = Uint8Array.from([0, 0, 0, 24, 102, 116, 121, 112]);
  const fetch = mockFetch([
    ["/upload/image", () => response({ name: "S001.png", subfolder: "aistoryboard", type: "input" })],
    ["/prompt", () => response({ prompt_id: "p1", number: 1, node_errors: {} })],
    ["/history/p1", () => (++polls < 2 ? response({}) : response({ p1: {
      status: { status_str: "success", completed: true },
      outputs: { "40": { images: [{ filename: "prev.png", subfolder: "", type: "temp" }] }, "41": { gifs: [{ filename: "S001_vid_00001.mp4", subfolder: "aistoryboard", type: "output" }] } },
    } }))],
    ["/view?", () => response(mp4)],
  ]);
  const comfy = new ComfyClient({ baseUrl: "http://127.0.0.1:8188/", fetch, pollMs: 1 });
  const out = await getProvider(config, "video").run({
    imageBytes: Uint8Array.from([1, 2]), imageExt: "png", prompt: "camera pushes in", seed: 7,
    frames: 121, fps: 24, width: 1280, height: 704, duration: 5, filenamePrefix: "aistoryboard/S001_vid_v1",
  }, mkCtx(fetch, { comfy }));
  assert.equal(out.ext, "mp4");
  assert.deepEqual(out.bytes, mp4);

  const upload = fetch.calls.find((c) => c.url.endsWith("/upload/image"));
  assert.match(upload.init.headers["Content-Type"], /^multipart\/form-data; boundary=/);
  assert.match(new TextDecoder().decode(upload.init.body), /name="image"; filename="aistoryboard_S001_vid_v1\.png"/);

  const sent = JSON.parse(fetch.calls.find((c) => c.url.endsWith("/prompt")).init.body).prompt;
  assert.equal(sent["10"].inputs.image, "aistoryboard/S001.png");
  assert.equal(sent["20"].inputs.text, "camera pushes in");
  assert.deepEqual(sent["30"].inputs, { seed: 7, length: 121, fps: 24 });
  assert.match(fetch.calls.at(-1).url, /filename=S001_vid_00001\.mp4&subfolder=aistoryboard&type=output/);
});

test("ComfyUI execution errors and missing workflows are reported", async () => {
  const fetch = mockFetch([
    ["/prompt", () => response({ prompt_id: "p2" })],
    ["/history/p2", () => response({ p2: { status: { status_str: "error", completed: false, messages: [["execution_error", { node_type: "LTXVSampler", exception_message: "CUDA out of memory" }]] }, outputs: {} } })],
  ]);
  const comfy = new ComfyClient({ fetch, pollMs: 1 });
  await assert.rejects(comfy.run({}, "video"), /LTXVSampler: CUDA out of memory/);
  await assert.rejects(getProvider(mergeConfig({ video: { providers: { comfyui: { builtinWorkflows: false } } } }), "video").run({ filenamePrefix: "x" }, mkCtx(fetch, { comfy })), /No ComfyUI video workflow/);
});

test("LLM providers return text", async () => {
  const fetch = mockFetch([
    [":generateContent", () => response({ candidates: [{ content: { parts: [{ text: '{"shots":[]}' }] } }] })],
    ["/chat/completions", () => response({ choices: [{ message: { content: "ok" } }] })],
  ]);
  assert.equal(await getProvider(mergeConfig(null), "llm").run({ prompt: "x", json: true }, mkCtx(fetch)), '{"shots":[]}');
  assert.equal(JSON.parse(fetch.calls[0].init.body).generationConfig.responseMimeType, "application/json");
  assert.equal(await getProvider(mergeConfig({ llm: { provider: "openai" } }), "llm").run({ prompt: "x" }, mkCtx(fetch)), "ok");
});

test("Anthropic text model: request shape, refusal fallback opt-in, clear errors", async () => {
  const config = mergeConfig({ llm: { provider: "anthropic" } });
  const keys = { secret: async (n) => ({ ANTHROPIC_API_KEY: "sk-ant-test" }[n] || ""), log() {} };
  let reply = { content: [{ type: "thinking", thinking: "", signature: "sig" }, { type: "text", text: '{"shots":' }, { type: "text", text: "[]}" }], stop_reason: "end_turn" };
  const fetch = mockFetch([["/v1/messages", () => response(reply)]]);
  const p = getProvider(config, "llm");
  assert.equal(await p.run({ system: "Be a storyboard artist.", prompt: "SCRIPT: ...", json: true }, { ...keys, fetch }), '{"shots":[]}', "text blocks joined, thinking skipped");

  const call = fetch.calls[0];
  assert.equal(call.url, "https://api.anthropic.com/v1/messages");
  assert.deepEqual(
    [call.init.headers["x-api-key"], call.init.headers["anthropic-version"], call.init.headers["anthropic-beta"], call.init.headers["Content-Type"]],
    ["sk-ant-test", "2026-10-21", "server-side-fallback-2026-07-01", "application/json"],
  );
  assert.deepEqual(JSON.parse(call.init.body), {
    model: "claude-opus-5-5", max_tokens: 16000,
    messages: [{ role: "user", content: "SCRIPT: ..." }],
    system: "Be a storyboard artist.",
    output_config: { effort: "medium" },
    fallbacks: "default",
  });
  const sent = JSON.parse(call.init.body);
  for (const removed of ["temperature", "top_p", "top_k", "thinking"]) assert.ok(!(removed in sent), `${removed} is not sent`);

  // Models without a server-side fallback don't get the parameter; settings are honoured.
  const haiku = mergeConfig({ llm: { provider: "anthropic", providers: { anthropic: { model: "claude-haiku-5-5", effort: "low", maxTokens: 4000, baseUrl: "https://proxy.example/" } } } });
  await getProvider(haiku, "llm").run({ prompt: "x" }, { ...keys, fetch });
  const second = fetch.calls[1];
  assert.equal(second.url, "https://proxy.example/v1/messages");
  assert.equal(second.init.headers["anthropic-beta"], undefined);
  assert.deepEqual(JSON.parse(second.init.body), { model: "claude-haiku-5-5", max_tokens: 4000, messages: [{ role: "user", content: "x" }], output_config: { effort: "low" } });

  reply = { content: [], stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber" } };
  await assert.rejects(p.run({ prompt: "x" }, { ...keys, fetch }), /Claude declined this request \(cyber\)/);
  reply = { content: [{ type: "text", text: "{\"shots\":[{" }], stop_reason: "max_tokens" };
  await assert.rejects(p.run({ prompt: "x" }, { ...keys, fetch }), /cut off at 16000 tokens\. Raise llm\.providers\.anthropic\.maxTokens/);

  await assert.rejects(p.run({ prompt: "x" }, { fetch, secret: async () => "" }), /Missing API key "ANTHROPIC_API_KEY"/);
  const bad = mockFetch([["/v1/messages", () => response({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, { status: 401 })]]);
  await assert.rejects(p.run({ prompt: "x" }, { ...keys, fetch: bad }), /HTTP 401.*invalid x-api-key/);
});

test("Anthropic: a host that looks like a browser to the API gets the opt-in header on retry", async () => {
  const config = mergeConfig({ llm: { provider: "anthropic" } });
  const fetch = mockFetch([["/v1/messages", (url, init) => (init.headers["anthropic-dangerous-direct-browser-access"] === "true"
    ? response({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" })
    : response({ type: "error", error: { type: "authentication_error", message: "CORS requests must set 'anthropic-dangerous-direct-browser-access' header" } }, { status: 401 }))]]);
  assert.equal(await getProvider(config, "llm").run({ prompt: "x" }, { fetch, secret: async () => "k", log() {} }), "ok");
  assert.equal(fetch.calls.length, 2);
});

test("Ollama text model: native chat call with its own context size, JSON mode, clear errors", async () => {
  require("../lib/providers.js").resetOllamaRoom(); // each test starts with the contexts unknown
  const { releaseLocalLlm } = require("../lib/providers.js");
  const config = mergeConfig({ llm: { provider: "ollama" } });
  const logs = [];
  const ctx = (fetch) => ({ fetch, secret: async () => "", log: (m) => logs.push(m) });
  let reply = { model: "qwen4:35b-a3b", message: { role: "assistant", content: '{"shots":[]}', thinking: "hm" }, done: true, done_reason: "stop", prompt_eval_count: 900, eval_count: 12 };
  const fetch = mockFetch([["/api/chat", () => response(reply)], ["/api/generate", () => response({ done: true })]]);
  const p = getProvider(config, "llm");
  assert.equal(await p.run({ system: "Be a storyboard artist.", prompt: "SCRIPT: ...", json: true }, ctx(fetch)), '{"shots":[]}');
  const call = fetch.calls[0];
  assert.equal(call.url, "http://localhost:11434/api/chat");
  assert.deepEqual(Object.keys(call.init.headers), ["Content-Type"], "no API key is sent");
  assert.deepEqual(JSON.parse(call.init.body), {
    model: "qwen4:35b-a3b", stream: false, keep_alive: "5m", options: { num_ctx: 16384 },
    messages: [{ role: "system", content: "Be a storyboard artist." }, { role: "user", content: "SCRIPT: ..." }],
    format: "json",
  });
  assert.deepEqual(logs, []);

  // Settings: context size, thinking, address.
  const tuned = mergeConfig({ llm: { provider: "ollama", providers: { ollama: { model: "gpt-oss:20b", contextLength: 32768, think: "low", keepAlive: "30s", baseUrl: "http://192.168.1.5:11434/" } } } });
  await getProvider(tuned, "llm").run({ prompt: "x" }, ctx(fetch));
  const b = JSON.parse(fetch.calls[1].init.body);
  assert.equal(fetch.calls[1].url, "http://192.168.1.5:11434/api/chat");
  assert.deepEqual([b.model, b.options.num_ctx, b.think, b.keep_alive, "format" in b], ["gpt-oss:20b", 32768, "low", "30s", false]);
  const off = mergeConfig({ llm: { provider: "ollama", providers: { ollama: { think: "off" } } } });
  await getProvider(off, "llm").run({ prompt: "x" }, ctx(fetch));
  assert.equal(JSON.parse(fetch.calls[2].init.body).think, false);

  // A prompt that filled the context was cut by Ollama without an error: say so.
  reply = { ...reply, prompt_eval_count: 16384 };
  await p.run({ prompt: "x" }, ctx(fetch));
  assert.match(logs.join("\n"), /filled Ollama's 16384-token context.*Raise llm\.providers\.ollama\.contextLength/);
  reply = { ...reply, prompt_eval_count: 10, done_reason: "length" };
  await assert.rejects(p.run({ prompt: "x" }, ctx(fetch)), /reply was cut off/);

  const down = async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:11434"); };
  await assert.rejects(p.run({ prompt: "x" }, ctx(down)), /Could not reach Ollama at http:\/\/localhost:11434 \(connect ECONNREFUSED.*Start Ollama/);
  const missing = mockFetch([["/api/chat", () => response({ error: "model 'qwen4:35b-a3b' not found" }, { status: 404 })]]);
  await assert.rejects(p.run({ prompt: "x" }, ctx(missing)), /doesn't have the model “qwen4:35b-a3b” yet.*Download this model.*ollama pull qwen4:35b-a3b/);
  const noTools = mockFetch([["/api/chat", () => response({ error: "registry.ollama.ai/library/gemma3:27b does not support tools" }, { status: 400 })]]);
  await assert.rejects(p.run({ prompt: "x" }, ctx(noTools)), /can't call tools.*“tools” badge/);

  // Freeing the GPU before a render: only for Ollama, one attempt, never fatal.
  assert.equal(await releaseLocalLlm(config, ctx(fetch)), true);
  const unload = fetch.calls.at(-1);
  assert.equal(unload.url, "http://localhost:11434/api/generate");
  assert.deepEqual([JSON.parse(unload.init.body), unload.init.retry], [{ model: "qwen4:35b-a3b", keep_alive: 0 }, false]);
  assert.equal(await releaseLocalLlm(config, ctx(down)), false, "Ollama not running is not an error");
  const before = fetch.calls.length;
  assert.equal(await releaseLocalLlm(mergeConfig(null), ctx(fetch)), false, "other text models are left alone");
  assert.equal(await releaseLocalLlm(mergeConfig({ llm: { provider: "ollama", providers: { ollama: { unloadBeforeRender: false } } } }), ctx(fetch)), false);
  assert.equal(fetch.calls.length, before);
});

test("Ollama: a model that is not there yet is downloaded, and the one used before answers meanwhile", async () => {
  // A config saved by the version before moves to Qwen 4 once, and keeps the old model as the stand-in.
  const config = mergeConfig({ llm: { provider: "ollama", providers: { ollama: { model: "qwen3.8:27b" } } } });
  assert.deepEqual([config.llm.providers.ollama.model, config.llm.providers.ollama.fallbackModel, config.moved], ["qwen4:35b-a3b", "qwen3.8:27b", ["ollama-qwen4"]]);
  const back = mergeConfig({ ...JSON.parse(JSON.stringify(config)), llm: { provider: "ollama", providers: { ollama: { model: "qwen3.8:27b", fallbackModel: "" } } } });
  assert.equal(back.llm.providers.ollama.model, "qwen3.8:27b", "set back by hand, it stays");
  assert.equal(mergeConfig({ llm: { providers: { ollama: { model: "gemma4:31b" } } } }).llm.providers.ollama.model, "gemma4:31b", "a model the user chose is left alone");
  assert.deepEqual([mergeConfig(null).llm.providers.ollama.model, mergeConfig(null).llm.providers.ollama.fallbackModel], ["qwen4:35b-a3b", ""]);

  const logs = [], pulls = [];
  const have = new Set(["qwen3.8:27b"]);
  const fetch = mockFetch([["/api/chat", (u, init) => {
    const model = JSON.parse(init.body).model;
    return have.has(model) ? response({ model, message: { role: "assistant", content: `from ${model}` }, done: true, done_reason: "stop" }) : response({ error: `model '${model}' not found` }, { status: 404 });
  }], ["/api/generate", () => response({ done: true })]]);
  const ctx = { fetch, secret: async () => "", log: (m) => logs.push(m), pullModel: (m) => { pulls.push(m); return { ok: true }; } };
  const p = getProvider(config, "llm");
  assert.equal(await p.run({ prompt: "x" }, ctx), "from qwen3.8:27b");
  assert.equal(await p.run({ prompt: "y" }, ctx), "from qwen3.8:27b");
  assert.deepEqual(pulls, ["qwen4:35b-a3b", "qwen4:35b-a3b"], "the host is asked each time (it starts one download per session)");
  assert.equal(logs.length, 1, "said once");
  assert.match(logs[0], /^Ollama does not have “qwen4:35b-a3b” yet, so “qwen3\.8:27b” answers for now\. Its download is running in its own window/);
  // Once the download is done the new model answers, with nothing to set.
  have.add("qwen4:35b-a3b");
  assert.equal(await p.run({ prompt: "z" }, ctx), "from qwen4:35b-a3b");
  // Neither is there: the error says what is happening.
  have.clear();
  await assert.rejects(p.run({ prompt: "x" }, ctx), /doesn't have the model “qwen4:35b-a3b” yet\. Its download is running in its own window/);
  await assert.rejects(p.run({ prompt: "x" }, { ...ctx, pullModel: null }), /doesn't have the model “qwen4:35b-a3b” yet\..*ollama pull qwen4:35b-a3b/);
  config.llm.providers.ollama.autoDownload = false;
  const n = pulls.length;
  await assert.rejects(p.run({ prompt: "x" }, ctx), /Download this model/);
  assert.equal(pulls.length, n, "autoDownload off: nothing is fetched by itself");
  const old = mockFetch([["/api/chat", () => response({ error: "pull model manifest: 412: The model you are attempting to pull requires a newer version of Ollama." }, { status: 500 })]]);
  await assert.rejects(p.run({ prompt: "x" }, { ...ctx, fetch: old }), /needs a newer Ollama than the one on this computer\. Update Ollama/);

  // Before a render both names are unloaded: the stand-in may be the one in memory.
  const { releaseLocalLlm } = require("../lib/providers.js");
  const from = fetch.calls.length;
  await releaseLocalLlm(config, ctx);
  assert.deepEqual(fetch.calls.slice(from).map((c) => JSON.parse(c.init.body)), [{ model: "qwen4:35b-a3b", keep_alive: 0 }, { model: "qwen3.8:27b", keep_alive: 0 }]);
});

test("Ollama and ComfyUI on one graphics card take turns: ComfyUI lets go before the text model loads", async () => {
  require("../lib/providers.js").resetOllamaRoom(); // each test starts with the contexts unknown
  const { ComfyClient } = require("../lib/comfy.js");
  const config = mergeConfig({ llm: { provider: "ollama" } });
  const order = [], logs = [];
  let loaded = [], queue = { queue_running: [], queue_pending: [] }, vram = 1;
  const fetch = mockFetch([
    ["/api/ps", () => { order.push("ps"); return response({ models: loaded.map((name) => ({ name, model: name, size: 37e9, size_vram: 37e9 * vram })) }); }],
    ["/api/chat", (u, init) => { order.push("chat"); loaded = [JSON.parse(init.body).model]; return response({ message: { role: "assistant", content: "ok" }, done: true, done_reason: "stop" }); }],
    ["/queue", () => { order.push("queue"); return response(queue); }],
    ["/free", (u, init) => { order.push(`free ${init.body}`); return response({}); }],
  ]);
  const ctx = (extra = {}) => ({ fetch, secret: async () => "", log: (m) => logs.push(m), comfy: new ComfyClient({ fetch, pollMs: 1 }), comfyInUse: true, ...extra });
  const p = getProvider(config, "llm");

  // Not in memory yet: an idle ComfyUI unloads its models first, then the model is loaded.
  assert.equal(await p.run({ prompt: "x" }, ctx()), "ok");
  assert.deepEqual(order, ["ps", "queue", 'free {"unload_models":true,"free_memory":true}', "chat", "ps"]);
  assert.deepEqual(logs, [], "it fits: nothing to say");
  // In memory: ComfyUI keeps what it has.
  order.length = 0;
  await p.run({ prompt: "x" }, ctx());
  assert.deepEqual(order, ["ps", "chat"]);
  // A render that runs or waits keeps its models.
  loaded = []; order.length = 0; queue = { queue_running: [[1, "r1"]], queue_pending: [] };
  await p.run({ prompt: "x" }, ctx());
  assert.deepEqual(order, ["ps", "queue", "chat", "ps"]);
  // The model did not fit on the card: said once.
  loaded = []; queue = { queue_running: [], queue_pending: [] }; vram = 0.6;
  await p.run({ prompt: "x" }, ctx());
  loaded = [];
  await p.run({ prompt: "x" }, ctx());
  assert.equal(logs.length, 1, JSON.stringify(logs));
  assert.match(logs[0], /^⚠ Ollama could keep only 60% of “qwen4:35b-a3b” on the graphics card \(the rest runs on the CPU\), so it answers slowly\./);
  // Nothing of this without ComfyUI in the pipeline, or when it is switched off.
  loaded = []; order.length = 0;
  await p.run({ prompt: "x" }, ctx({ comfyInUse: false }));
  config.llm.providers.ollama.freeComfyBeforeLoad = false;
  loaded = [];
  await p.run({ prompt: "x" }, ctx());
  assert.deepEqual(order, ["chat", "chat"]);
  // ComfyUI not running is no obstacle.
  config.llm.providers.ollama.freeComfyBeforeLoad = true;
  loaded = [];
  const half = mockFetch([["/api/ps", () => response({ models: [] })], ["/api/chat", () => response({ message: { role: "assistant", content: "ok" }, done: true, done_reason: "stop" })]]);
  const dead = async (url, init) => { if (/8188/.test(url)) throw new Error("connect ECONNREFUSED 127.0.0.1:8188"); return half(url, init); };
  assert.equal(await p.run({ prompt: "x" }, { fetch: dead, log() {}, secret: async () => "", comfy: new ComfyClient({ fetch: dead, pollMs: 1, log() {} }), comfyInUse: true }), "ok");
});

test("Ollama: a reply that was cut off is asked for again with twice the context", async () => {
  require("../lib/providers.js").resetOllamaRoom(); // each test starts with the contexts unknown
  const config = mergeConfig({ llm: { provider: "ollama", providers: { ollama: { model: "cutoff-test:1b" } } } });
  const logs = [], asked = [];
  let room = 32768; // the reply fits from this context on
  const fetch = mockFetch([["/api/chat", (u, init) => {
    const n = JSON.parse(init.body).options.num_ctx;
    asked.push(n);
    return response({ message: { role: "assistant", content: n >= room ? "whole" : "cut" }, done: true, done_reason: n >= room ? "stop" : "length" });
  }]]);
  const ctx = { fetch, secret: async () => "", log: (m) => logs.push(m) };
  const p = getProvider(config, "llm");
  assert.equal(await p.run({ prompt: "x" }, ctx), "whole");
  assert.deepEqual(asked, [16384, 32768]);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^The reply of “cutoff-test:1b” was cut off at a context of 16384 tokens, so it was asked again with 32768 \(and keeps it\)\.$/);
  await p.run({ prompt: "y" }, ctx);
  assert.equal(logs.length, 1, "said once");
  // The next request starts with the context the model kept; still cut off, it doubles up to maxContextLength, then stops.
  room = 1e9; asked.length = 0;
  await assert.rejects(p.run({ prompt: "z" }, ctx), /reply was cut off/);
  assert.deepEqual(asked, [32768, 65536, 131072]);
});

test("retry wrapper: a request can opt out of retries", async () => {
  const { retryingFetch } = require("../lib/net.js");
  let n = 0, seen = null;
  const f = retryingFetch(async (url, init) => { n++; seen = init; throw new Error("down"); }, { wait: async () => {} });
  await assert.rejects(f("http://x/", { method: "POST", retry: false, body: "b" }), /down/);
  assert.equal(n, 1);
  assert.ok(!("retry" in seen) && seen.body === "b", "the flag is not passed to the real fetch");
});
