const test = require("node:test");
const assert = require("node:assert/strict");
const { mergeConfig, activeSecretNames, secretNames } = require("../lib/config.js");
const { getProvider, providerNames, listVoices, TTS_INFO } = require("../lib/providers.js");
const U = require("../lib/util.js");

const WAV = U.pcmToWav(new Uint8Array(480), 24000);
const reply = (body, { ok = true, status = 200 } = {}) => ({
  ok, status, headers: { get: () => null },
  arrayBuffer: async () => (body instanceof Uint8Array ? body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) : new ArrayBuffer(0)),
  json: async () => body, text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
});
/** A context whose fetch records every request and answers from `routes` (first matching URL fragment). */
function mk(routes, secrets = {}) {
  const calls = [];
  const ctx = {
    calls, cancel: { aborted: false },
    secret: async (n) => secrets[n] || "",
    fetch: async (url, init = {}) => {
      calls.push({ url, method: init.method, headers: init.headers || {}, body: init.body, json: (() => { try { return JSON.parse(init.body); } catch { return null; } })() });
      for (const [frag, res] of Object.entries(routes)) if (url.includes(frag)) { if (res instanceof Error) throw res; return typeof res === "function" ? res(url, init) : res; }
      throw new Error(`unexpected request to ${url}`);
    },
  };
  return ctx;
}
const run = (provider, over, req, ctx) => getProvider(mergeConfig({ tts: { provider, providers: { [provider]: over || {} } } }), "tts").run({ text: "Put it back.", direction: "", voice: "", ...req }, ctx);

test("every text-to-speech provider is described, and only the keys in use are asked for", () => {
  assert.deepEqual(providerNames("tts"), ["gemini", "openai", "elevenlabs", "cartesia", "deepgram", "azure", "kokoro", "chatterbox", "qwen", "orpheus", "comfyui", "http"]);
  for (const name of providerNames("tts")) assert.ok(TTS_INFO[name] && TTS_INFO[name].label && TTS_INFO[name].note, name);
  const c = mergeConfig(null);
  assert.deepEqual(activeSecretNames(c), ["GEMINI_API_KEY"], "the defaults are all Google");
  assert.ok(secretNames(c).includes("CARTESIA_API_KEY") && secretNames(c).includes("AZURE_SPEECH_KEY"), "the full list still knows every key");
  assert.deepEqual(activeSecretNames(mergeConfig({ tts: { provider: "kokoro" }, llm: { provider: "ollama" }, image: { provider: "comfyui" } })), [], "an all-local setup needs none");
  assert.deepEqual(activeSecretNames(mergeConfig({ tts: { provider: "http" } })), ["GEMINI_API_KEY", "MY_TTS_KEY"]);
});

test("ElevenLabs: voice by name is looked up once, delivery becomes an audio tag on v3/v4", async () => {
  const voices = { voices: [{ voice_id: "AbCdEfGhIjKlMnOpQrSt", name: "Rachel", category: "premade", labels: { gender: "female", accent: "american" } }, { voice_id: "ZZZZZZZZZZZZZZZZZZZZ", name: "Rachelle" }] };
  const ctx = mk({ "/v2/voices": reply(voices), "/text-to-speech/": reply(new Uint8Array(480)) }, { ELEVENLABS_API_KEY: "k" });
  const out = await run("elevenlabs", {}, { voice: "rachel", direction: "whispers" }, ctx);
  assert.equal(out.ext, "wav");
  assert.ok(U.isWav(out.bytes), "raw PCM is wrapped as WAV");
  const [look, speak] = ctx.calls;
  assert.equal(look.url, "https://api.elevenlabs.io/v2/voices?page_size=100&search=rachel");
  assert.equal(look.headers["xi-api-key"], "k");
  assert.equal(speak.url, "https://api.elevenlabs.io/v1/text-to-speech/AbCdEfGhIjKlMnOpQrSt?output_format=pcm_24000");
  assert.deepEqual(speak.json, { text: "[whispers] Put it back.", model_id: "eleven_v4" });
  await run("elevenlabs", {}, { voice: "Rachel" }, ctx);
  assert.equal(ctx.calls.length, 3, "the name is not looked up again");
  assert.equal(ctx.calls[2].json.text, "Put it back.", "no note, no tag");

  // An ID is used as it is; older models get the plain line; a wrong name says what to do.
  const direct = mk({ "/text-to-speech/": reply(new Uint8Array(480)) }, { ELEVENLABS_API_KEY: "k" });
  await run("elevenlabs", { model: "eleven_multilingual_v2" }, { voice: "21m00Tcm4TlvDq8ikWAM", direction: "whispers" }, direct);
  assert.equal(direct.calls.length, 1);
  assert.deepEqual(direct.calls[0].json, { text: "Put it back.", model_id: "eleven_multilingual_v2" });
  await assert.rejects(run("elevenlabs", {}, { voice: "Nobody" }, mk({ "/v2/voices": reply({ voices: [] }) }, { ELEVENLABS_API_KEY: "k" })), /No ElevenLabs voice called “Nobody”.*List voices/);
  await assert.rejects(run("elevenlabs", {}, { voice: "" }, direct), /needs a voice/);
  await assert.rejects(run("elevenlabs", {}, { voice: "Rachel" }, mk({})), /Missing API key "ELEVENLABS_API_KEY"/);
});

test("Cartesia, Deepgram and Azure requests", async () => {
  // Cartesia: bearer key + version header, voice id object, WAV output, one emotion word from the note.
  const id = "db6b0ed5-d5d3-463d-ae85-518a07d3c2b4";
  let ctx = mk({ "/voices": reply({ data: [{ id, name: "Skylar", gender: "feminine" }], has_more: false }), "/tts/bytes": reply(WAV) }, { CARTESIA_API_KEY: "sk_car_x" });
  let out = await run("cartesia", { speed: 1.2 }, { voice: "Skylar", direction: "terrified, almost SCARED to speak" }, ctx);
  assert.equal(out.ext, "wav");
  assert.match(ctx.calls[0].url, /^https:\/\/api\.cartesia\.ai\/voices\?limit=100&q=Skylar$/);
  const c = ctx.calls[1];
  assert.equal(c.url, "https://api.cartesia.ai/tts/bytes");
  assert.deepEqual([c.headers.Authorization, c.headers["Cartesia-Version"]], ["Bearer sk_car_x", "2026-08-14"]);
  assert.deepEqual(c.json, { model_id: "sonic-3.6", transcript: "Put it back.", voice: { id }, output_format: { container: "wav", encoding: "pcm_s16le", sample_rate: 44100 }, language: "en", generation_config: { emotion: "scared", speed: 1.2 } });
  ctx = mk({ "/tts/bytes": reply(WAV) }, { CARTESIA_API_KEY: "k" });
  await run("cartesia", {}, { voice: id, direction: "flat" }, ctx);
  assert.ok(!("generation_config" in ctx.calls[0].json), "a note without a known emotion adds nothing");

  // Deepgram: the voice is the model, in the query; the body is just the text.
  ctx = mk({ "/speak": reply(WAV) }, { DEEPGRAM_API_KEY: "dg" });
  await run("deepgram", {}, { voice: "" }, ctx);
  assert.equal(ctx.calls[0].url, "https://api.deepgram.com/v1/speak?model=aura-2-thalia-en&encoding=linear16&container=wav&sample_rate=24000");
  assert.deepEqual([ctx.calls[0].headers.Authorization, ctx.calls[0].json], ["Token dg", { text: "Put it back." }]);

  // Azure: SSML with the text escaped, the style only when asked for.
  ctx = mk({ "tts.speech.microsoft.com": reply(WAV) }, { AZURE_SPEECH_KEY: "az" });
  await run("azure", { region: "westeurope" }, { text: "Tom & \"Jerry\" <3", voice: "en-GB-SoniaNeural" }, ctx);
  const a = ctx.calls[0];
  assert.equal(a.url, "https://westeurope.tts.speech.microsoft.com/cognitiveservices/v1");
  assert.deepEqual([a.headers["Ocp-Apim-Subscription-Key"], a.headers["Content-Type"], a.headers["X-Microsoft-OutputFormat"]], ["az", "application/ssml+xml", "riff-24khz-16bit-mono-pcm"]);
  assert.equal(a.body, "<speak version='1.0' xml:lang='en-GB' xmlns:mstts='https://www.w3.org/2001/mstts'><voice name='en-GB-SoniaNeural'>Tom &amp; &quot;Jerry&quot; &lt;3</voice></speak>");
  await run("azure", { style: "whispering" }, {}, ctx);
  assert.match(ctx.calls[1].body, /<voice name='en-US-AvaMultilingualNeural'><mstts:express-as style='whispering'>Put it back\.<\/mstts:express-as><\/voice>/);
  await assert.rejects(run("azure", {}, {}, mk({ "tts.speech": reply("", { ok: false, status: 401 }) }, { AZURE_SPEECH_KEY: "bad" })), /HTTP 401 from Azure Speech \(eastus\): check the key, region and voice name/);
});

test("local servers: no key, their own settings, and a clear message when the server is not running", async () => {
  let ctx = mk({ "/audio/speech": reply(WAV) });
  await run("kokoro", {}, {}, ctx);
  assert.equal(ctx.calls[0].url, "http://localhost:8880/v1/audio/speech");
  assert.deepEqual(ctx.calls[0].json, { input: "Put it back.", response_format: "wav", model: "kokoro" }, "the provider is handed the resolved voice by the pipeline; none here");
  assert.ok(!("Authorization" in ctx.calls[0].headers));
  await run("kokoro", { speed: 1.25 }, { voice: "am_michael" }, ctx);
  assert.deepEqual(ctx.calls[1].json, { input: "Put it back.", response_format: "wav", speed: 1.25, model: "kokoro", voice: "am_michael" });

  await run("chatterbox", { exaggeration: 1.2 }, { voice: "claire" }, ctx);
  assert.equal(ctx.calls[2].url, "http://localhost:4123/v1/audio/speech");
  assert.deepEqual(ctx.calls[2].json, { input: "Put it back.", response_format: "wav", exaggeration: 1.2, cfg_weight: 0.5, temperature: 0.8, voice: "claire" });

  await run("orpheus", {}, { voice: "leo", text: "Well <laugh> no." }, ctx);
  assert.deepEqual([ctx.calls[3].url, ctx.calls[3].json], ["http://localhost:5005/v1/audio/speech", { input: "Well <laugh> no.", response_format: "wav", model: "orpheus", voice: "leo" }]);

  await assert.rejects(run("kokoro", {}, {}, mk({ "/audio/speech": new Error("connect ECONNREFUSED 127.0.0.1:8880") })), /Could not reach Kokoro at http:\/\/localhost:8880\/v1\. Start the server.*ECONNREFUSED/);
  await assert.rejects(run("orpheus", {}, {}, mk({ "/audio/speech": reply({ detail: "voice not found" }, { ok: false, status: 400 }) })), /^Error: HTTP 400 .*voice not found/, "an answer from the server is passed on as it is");
});

test("voice lists: fixed for some providers, fetched for others", async () => {
  const cfg = (provider, over) => mergeConfig({ tts: { provider, providers: { [provider]: over || {} } } });
  assert.equal((await listVoices(cfg("gemini"), mk({}))).length, 30);
  assert.deepEqual((await listVoices(cfg("openai"), mk({}))).filter((v) => v.note).map((v) => v.id), ["marin", "cedar"]);
  assert.ok((await listVoices(cfg("orpheus"), mk({}))).some((v) => v.id === "tara"));

  let ctx = mk({ "/v2/voices": reply({ voices: [{ voice_id: "AbCdEfGhIjKlMnOpQrSt", name: "Rachel", category: "premade", labels: { gender: "female" } }] }) }, { ELEVENLABS_API_KEY: "k" });
  assert.deepEqual(await listVoices(cfg("elevenlabs"), ctx, "warm narrator"), [{ id: "AbCdEfGhIjKlMnOpQrSt", name: "Rachel", note: "premade, female" }]);
  assert.match(ctx.calls[0].url, /search=warm%20narrator$/);

  ctx = mk({ "/audio/voices": reply({ voices: ["af_heart", { id: "am_michael", name: "am_michael" }] }) });
  assert.deepEqual((await listVoices(cfg("kokoro"), ctx)).map((v) => v.id), ["af_heart", "am_michael"]);
  assert.equal(ctx.calls[0].url, "http://localhost:8880/v1/audio/voices");

  // Chatterbox: the library route is tried beside /v1 first, then under it.
  ctx = mk({ "4123/voices": reply("", { ok: false, status: 404 }), "/v1/voices": reply({ voices: [{ name: "claire", language: "en" }] }) });
  assert.deepEqual(await listVoices(cfg("chatterbox"), ctx), [{ id: "claire", name: "claire", note: "en" }]);

  ctx = mk({ "/voices/list": reply([{ ShortName: "en-US-AvaMultilingualNeural", Gender: "Female", LocaleName: "English (United States)", StyleList: ["cheerful", "sad"] }, { ShortName: "de-DE-KatjaNeural", Gender: "Female", LocaleName: "German (Germany)" }]) }, { AZURE_SPEECH_KEY: "az" });
  assert.deepEqual(await listVoices(cfg("azure"), ctx), [{ id: "en-US-AvaMultilingualNeural", name: "en-US-AvaMultilingualNeural", note: "Female, styles: cheerful, sad" }]);
  assert.equal(ctx.calls[0].url, "https://eastus.tts.speech.microsoft.com/cognitiveservices/voices/list");
  assert.deepEqual((await listVoices(cfg("azure"), ctx, "german")).map((v) => v.id), ["de-DE-KatjaNeural"]);

  await assert.rejects(listVoices(cfg("comfyui"), mk({})), /has no voice list/);
});

/* ---------------- Qwen3-TTS: the local voice server that ships with the plugin ---------------- */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const P = require("../lib/pipeline.js");
const Details = require("../lib/details.js");
const { releaseLocalTts } = require("../lib/providers.js");

test("Qwen3-TTS: delivery note, description and mode go to the server; the server is started when it is down", async () => {
  // Already running: one health check, then the line.
  let ctx = mk({ "/health": reply({ ok: true, device: "cuda:0", loaded: [] }), "/audio/speech": reply(WAV) });
  let out = await run("qwen", {}, { voice: "a ten-year-old American boy, light and high", direction: "whispering" }, ctx);
  assert.equal(out.ext, "wav");
  assert.deepEqual(ctx.calls.map((c) => c.url), ["http://127.0.0.1:8017/health", "http://127.0.0.1:8017/v1/audio/speech"]);
  assert.deepEqual(ctx.calls[1].json, { input: "Put it back.", response_format: "wav", language: "English", mode: "auto", tries: 3, likeness: 0.7, instructions: "whispering", voice: "a ten-year-old American boy, light and high" });
  await run("qwen", { designedVoices: "consistent", language: "German" }, { voice: "Ryan" }, ctx);
  assert.deepEqual(ctx.calls[3].json, { input: "Put it back.", response_format: "wav", language: "German", mode: "consistent", tries: 3, likeness: 0.7, voice: "Ryan" });

  // Down, and the host can start programs: it is started, then the line goes through.
  let up = false;
  const started = [];
  ctx = mk({ "/health": () => { if (!up) throw new Error("ECONNREFUSED"); return reply({ ok: true }); }, "/audio/speech": reply(WAV) });
  ctx.startLocalServer = async (name, cfg) => { started.push([name, cfg.baseUrl]); up = true; return { ok: true }; };
  const seen = [];
  ctx.onProgress = (t) => seen.push(t);
  await run("qwen", {}, { voice: "Aiden" }, ctx);
  assert.deepEqual(started, [["qwen", "http://127.0.0.1:8017/v1"]]);
  assert.deepEqual(seen, ["starting the voice server…", "speaking…"]);

  // Down and not installed, down and failing to start, down where nothing can be started: each says what to do.
  const down = () => mk({ "/health": new Error("ECONNREFUSED") });
  ctx = down(); ctx.startLocalServer = async () => ({ ok: false, reason: "not-installed" });
  await assert.rejects(run("qwen", {}, {}, ctx), /not installed on this computer yet.*Install Qwen3-TTS/);
  ctx = down(); ctx.startLocalServer = async () => ({ ok: false, reason: "it stopped right away (exit code 1)", log: "C:/x/server.log" });
  await assert.rejects(run("qwen", {}, {}, ctx), /did not start: it stopped right away \(exit code 1\)\. Its log is in C:\/x\/server\.log/);
  await assert.rejects(run("qwen", {}, {}, down()), /Could not reach Qwen3-TTS at http:\/\/127\.0\.0\.1:8017\. Start it with start\.bat/);

  // The voice list comes from the server (presets, then the voices designed so far).
  ctx = mk({ "/health": reply({ ok: true }), "/audio/voices": reply({ voices: [{ id: "Ryan", name: "Ryan", note: "English" }, { id: "a boy", name: "a boy", note: "designed voice, saved" }] }) });
  assert.deepEqual((await listVoices(mergeConfig({ tts: { provider: "qwen" } }), ctx)).map((v) => v.id), ["Ryan", "a boy"]);

  // Before a ComfyUI render the server is asked to free its memory; other providers are left alone.
  ctx = mk({ "/unload": reply({ ok: true }) });
  assert.equal(await releaseLocalTts(mergeConfig({ tts: { provider: "qwen" } }), ctx), true);
  assert.deepEqual([ctx.calls[0].url, ctx.calls[0].method], ["http://127.0.0.1:8017/v1/unload", "POST"]);
  assert.equal(await releaseLocalTts(mergeConfig(null), ctx), false);
  assert.equal(await releaseLocalTts(mergeConfig({ tts: { provider: "qwen" } }), mk({ "/unload": new Error("down") })), false, "never throws");
});

test("a character's voice description is written from the script and used when no voice is set", async () => {
  const ent = (name, extra = {}) => ({ name, description: "", traits: {}, refs: [], sheets: [], approvedSheet: "", voices: {}, ...extra });
  const project = {
    script: "x", locations: [],
    shots: [{ title: "A", characters: ["Owen", "Dan"], location: "", lines: [{ speaker: "Owen", text: "Night, Jingles." }] }],
    cast: [ent("Owen", { description: "Boy, 9", traits: { age: "9" } }), ent("Dan", { description: "Father, 40", traits: { age: "40", height: "about 180 cm" } })],
  };
  // Owen has his look but speaks without a voice description: he is still on the list. Dan never speaks: he is not.
  assert.deepEqual(Details.incomplete(project).cast.map((e) => e.name), ["Owen"]);
  let asked;
  const r = await Details.fillDetails(project, mergeConfig(null), async (req) => { asked = req; return JSON.stringify({ characters: [{ name: "Owen", description: "ignored, already set", voice: "A ten-year-old American boy, light and high, soft-spoken" }] }); });
  assert.match(asked.system, /"voice":""/);
  assert.match(asked.prompt, /- Owen \(shot 1\)\n {4}already set: description: Boy, 9; age: 9/);
  assert.deepEqual([r.names, project.cast[0].voiceDesc, project.cast[0].description], [["Owen"], "A ten-year-old American boy, light and high, soft-spoken", "Boy, 9"]);
  assert.deepEqual(Details.incomplete(project).cast, []);

  const line = project.shots[0].lines[0];
  const qwen = mergeConfig({ tts: { provider: "qwen" } });
  assert.equal(P.resolveVoice(project, line, qwen), "A ten-year-old American boy, light and high, soft-spoken", "described voice for a voice-design provider");
  project.cast[0].voices.qwen = "Aiden";
  assert.equal(P.resolveVoice(project, line, qwen), "Aiden", "a voice set by hand wins");
  assert.equal(P.resolveVoice(project, { ...line, voice: "Ryan" }, qwen), "Ryan", "and a line's own override wins over both");
  assert.equal(P.resolveVoice(project, { speaker: "Dan" }, qwen), "Ryan", "no description: the default speaker");
  assert.equal(P.resolveVoice(project, line, mergeConfig(null)), "Kore", "other providers never get a description as a voice");
});

test("the CEP panel starts the installed voice server, updates its script, and reports failures", { skip: process.platform === "win32" }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-qwen-"));
  const saved = { HOME: process.env.HOME };
  process.env.HOME = home;
  global.window = { __adobe_cep__: { getHostEnvironment: () => "{}", addEventListener() {}, dispatchEvent() {}, getExtensionId: () => "x" } };
  try {
    const host = require("../cep/host.js");
    const p = host.localServerPaths("qwen");
    assert.equal(p.dir, path.join(home, ".local", "share", "AI Storyboard", "qwen-tts"));
    assert.equal(host.localServerInstalled("qwen"), false);
    assert.deepEqual(await host.startLocalServer("qwen", {}), { ok: false, reason: "not-installed" });
    assert.equal((await host.startLocalServer("other", {})).ok, false);

    // A stand-in for the installed Python: it ignores the script it is given and runs a tiny server instead.
    fs.mkdirSync(path.dirname(p.python), { recursive: true });
    const fake = path.join(home, "fake-server.js");
    fs.writeFileSync(fake, `const http = require("http"); const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
      require("fs").writeFileSync(${JSON.stringify(path.join(home, "args.json"))}, JSON.stringify(process.argv.slice(2)));
      const card = process.env.CUDA_VISIBLE_DEVICES || "";
      require("fs").appendFileSync(${JSON.stringify(path.join(home, "cards.txt"))}, card + "\\n");
      http.createServer((q, s) => { if (q.url === "/quit" || q.url === "/v1/exit") { s.end('{"ok":true}'); process.exit(0); } s.setHeader("Content-Type", "application/json"); s.end(JSON.stringify({ ok: true, card })); }).listen(port, "127.0.0.1");
      setTimeout(() => process.exit(0), 20000);`);
    fs.writeFileSync(p.python, `#!/bin/sh\nshift\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fake)} "$@"\n`, { mode: 0o755 });
    fs.writeFileSync(p.script, "# an older server.py\n");
    assert.equal(host.localServerInstalled("qwen"), true);

    const port = 18000 + Math.floor(Math.random() * 1000);
    const cfg = { baseUrl: `http://127.0.0.1:${port}/v1` };
    assert.deepEqual(await host.startLocalServer("qwen", cfg), { ok: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, "args.json"), "utf8")), ["--port", String(port), "--exit-after-idle", "30"]);
    assert.equal(fs.readFileSync(p.script, "utf8"), fs.readFileSync(path.join(__dirname, "..", "qwen-tts", "server.py"), "utf8"), "the installed script is brought up to date");
    assert.deepEqual(await host.startLocalServer("qwen", cfg), { ok: true, already: true });
    // Another graphics card in Settings: the server is stopped and started again there.
    const card = "GPU-bbbbbbbb-1111-1111-1111-111111111111";
    assert.deepEqual(await host.startLocalServer("qwen", { ...cfg, gpu: card }), { ok: true });
    assert.deepEqual(fs.readFileSync(path.join(home, "cards.txt"), "utf8").split("\n").filter((l, i, a) => i < a.length - 1), ["", card]);
    assert.deepEqual(await host.startLocalServer("qwen", { ...cfg, gpu: card }), { ok: true, already: true }, "on that card already");
    await host.fetch(`http://127.0.0.1:${port}/quit`, { method: "GET" }).catch(() => {});

    // A server that dies at once is reported with where to look.
    fs.writeFileSync(p.python, "#!/bin/sh\nexit 7\n", { mode: 0o755 });
    const dead = await host.startLocalServer("qwen", { baseUrl: `http://127.0.0.1:${port + 1}/v1` });
    assert.deepEqual([dead.ok, dead.reason, dead.log], [false, "it stopped right away (exit code 7)", p.log]);

    // The installer is only opened on Windows; elsewhere the answer says what to do instead.
    assert.match(host.openLocalServerInstaller("qwen").reason, /READ ME\.txt/);
  } finally {
    process.env.HOME = saved.HOME;
    delete global.window;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the voice server and its installer ship inside the extension", () => {
  const { cepFiles } = require("../tools/package.js");
  const files = cepFiles();
  for (const f of ["qwen-tts/server.py", "qwen-tts/install.bat", "qwen-tts/start.bat", "qwen-tts/install.sh", "qwen-tts/READ ME.txt"]) assert.ok(files.includes(f), f);
  const bat = fs.readFileSync(path.join(__dirname, "..", "qwen-tts", "install.bat"), "utf8");
  assert.ok(bat.split("\r\n").length > 50 && !/[^\r]\n/.test(bat), "Windows line endings throughout");
  assert.match(bat, /set "DEST=%LOCALAPPDATA%\\AI Storyboard\\qwen-tts"/);
  assert.match(bat, /uv pip install --python "\.venv\\Scripts\\python\.exe" --torch-backend=auto qwen-tts/);
  assert.match(bat, /"\.venv\\Scripts\\python\.exe" server\.py --download/);
  for (const label of bat.match(/goto :(\w+)/g).map((g) => g.slice(6))) assert.ok(new RegExp(`^:${label}\\r$`, "m").test(bat), `label :${label} exists`);
  assert.ok(!/^\s*(if|for)\b[^\r]*\(\s*\r$/m.test(bat), "no multi-line blocks: variables set inside them would not be seen");
});

/* ---------------- Ollama: reachable under any loopback name, started on demand ---------------- */

const http = require("node:http");
const { ollamaStatus, ensureOllama } = require("../lib/providers.js");

const listen = (host) => new Promise((resolve, reject) => {
  const hits = [];
  const srv = http.createServer((q, s) => { hits.push(q.headers.host); s.setHeader("Content-Type", "application/json"); s.end('{"version":"0.9.9"}'); });
  srv.once("error", reject);
  srv.listen(0, host, () => resolve({ srv, hits, port: srv.address().port }));
});

test("the panel reaches a local server whichever loopback name it listens on", async (t) => {
  const { nodeFetch } = require("../cep/net-node.js");
  // IPv4 only, like Ollama and ComfyUI: asking for [::1] is refused, and the other names are tried.
  const v4 = await listen("127.0.0.1");
  try {
    for (const name of ["127.0.0.1", "localhost", "[::1]"]) {
      const res = await nodeFetch(`http://${name}:${v4.port}/api/version`);
      assert.deepEqual([res.ok, (await res.json()).version], [true, "0.9.9"], name);
    }
  } finally { v4.srv.close(); }
  // IPv6 only: asking for 127.0.0.1 still gets there.
  let v6;
  try { v6 = await listen("::1"); } catch { t.diagnostic("no IPv6 loopback here: that half is skipped"); }
  if (v6) {
    try { assert.equal((await nodeFetch(`http://127.0.0.1:${v6.port}/x`)).ok, true); } finally { v6.srv.close(); }
  }
  // Nothing listening anywhere: the error is the refusal from the address that was asked for.
  const free = await listen("127.0.0.1");
  const port = free.port;
  await new Promise((r) => free.srv.close(r));
  await assert.rejects(nodeFetch(`http://127.0.0.1:${port}/`), (e) => e.code === "ECONNREFUSED");
  // Other hosts are not touched by any of this.
  await assert.rejects(nodeFetch("http://name.invalid:9/"), (e) => e.code === "ENOTFOUND" || e.code === "EAI_AGAIN");
});

test("Ollama is started when it is down, and each failure says what to do", async () => {
  const cfg = mergeConfig({ llm: { provider: "ollama" } });
  const say = (ctx) => getProvider(cfg, "llm").run({ prompt: "x" }, ctx);
  const chat = reply({ message: { role: "assistant", content: "hello" }, done: true, done_reason: "stop" });

  // Down at first; the host starts it; the request is sent again and answered.
  let up = false;
  const started = [];
  let ctx = mk({ "/api/version": () => { if (!up) throw new Error("ECONNREFUSED"); return reply({ version: "0.9.9" }); }, "/api/chat": () => { if (!up) throw new Error("connect ECONNREFUSED ::1:11434"); return chat; } });
  ctx.startLocalServer = async (name) => { started.push(name); up = true; return { ok: true }; };
  const seen = [];
  ctx.onProgress = (m) => seen.push(m);
  assert.equal(await say(ctx), "hello");
  assert.deepEqual([started, seen], [["ollama"], ["starting Ollama…"]]);
  assert.deepEqual(ctx.calls.map((c) => c.url.replace("http://localhost:11434", "")), ["/api/chat", "/api/version", "/api/chat"]);

  // Running: one request, no probing.
  ctx = mk({ "/api/chat": chat });
  await say(ctx);
  assert.equal(ctx.calls.length, 1);

  const down = () => mk({ "/api/": new Error("connect ECONNREFUSED ::1:11434") });
  ctx = down(); ctx.startLocalServer = async () => ({ ok: false, reason: "not-installed" });
  await assert.rejects(say(ctx), /Ollama is not installed on this computer\. Install it from ollama\.com\/download.*pick another text model/);
  ctx = down(); ctx.startLocalServer = async () => ({ ok: false, reason: "it did not answer within half a minute" });
  await assert.rejects(say(ctx), /starting it failed: it did not answer within half a minute/);
  await assert.rejects(say(down()), /Could not reach Ollama at http:\/\/localhost:11434 \(connect ECONNREFUSED ::1:11434\)\. Start Ollama/);

  // What a running Ollama has.
  ctx = mk({ "/api/version": reply({ version: "0.9.9" }), "/api/tags": reply({ models: [{ name: "qwen3.8:27b" }, { name: "gemma4:31b" }] }) });
  assert.deepEqual(await ollamaStatus(cfg.llm.providers.ollama, ctx), { version: "0.9.9", models: ["qwen3.8:27b", "gemma4:31b"] });
  assert.equal(await ollamaStatus(cfg.llm.providers.ollama, down()), null);
  await ensureOllama(cfg.llm.providers.ollama, ctx);
});

test("the CEP panel finds and starts an installed Ollama", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-ollama-"));
  const saved = process.env.PATH;
  global.window = { __adobe_cep__: { getHostEnvironment: () => "{}", addEventListener() {}, dispatchEvent() {}, getExtensionId: () => "x" } };
  try {
    const host = require("../cep/host.js");
    const port = 19000 + Math.floor(Math.random() * 900);
    const cfg = { baseUrl: `http://localhost:${port}` };
    process.env.PATH = dir; // nothing called ollama anywhere the panel looks
    if (!["/usr/local/bin/ollama", "/opt/homebrew/bin/ollama", "/usr/bin/ollama"].some((f) => fs.existsSync(f))) {
      assert.deepEqual(await host.startLocalServer("ollama", cfg), { ok: false, reason: "not-installed" });
      assert.deepEqual(host.pullOllamaModel("qwen3.8:27b"), { ok: false, reason: "not-installed" });
    }
    assert.equal((await host.startLocalServer("ollama", { baseUrl: "http://192.168.1.5:11434" })).reason, "it is set to another computer (192.168.1.5); start it there");

    // A stand-in "ollama" on the PATH: `serve` listens on the port from OLLAMA_HOST.
    const fake = path.join(dir, "fake.js");
    fs.writeFileSync(fake, `const http = require("http"); require("fs").writeFileSync(${JSON.stringify(path.join(dir, "ran.json"))}, JSON.stringify([process.argv.slice(2), process.env.OLLAMA_HOST]));
      const port = Number(String(process.env.OLLAMA_HOST).split(":")[1]);
      http.createServer((q, s) => { if (q.url === "/quit") { s.end(); process.exit(0); } s.end('{"version":"0.9.9"}'); }).listen(port, "127.0.0.1"); setTimeout(() => process.exit(0), 20000);`);
    fs.writeFileSync(path.join(dir, "ollama"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fake)} "$@"\n`, { mode: 0o755 });
    assert.equal(host.findProgram("ollama"), path.join(dir, "ollama"));
    assert.deepEqual(await host.startLocalServer("ollama", cfg), { ok: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "ran.json"), "utf8")), [["serve"], `127.0.0.1:${port}`]);
    assert.deepEqual(await host.startLocalServer("ollama", cfg), { ok: true, already: true });
    await host.fetch(`http://127.0.0.1:${port}/quit`).catch(() => {});

    // Downloading a model opens a console on Windows; elsewhere it gives the command. Odd names are refused.
    assert.match(host.pullOllamaModel("qwen3.8:27b").reason, /run this in a terminal: {2}.*ollama pull qwen3\.8:27b/);
    assert.match(host.pullOllamaModel("x & del *").reason, /is not a model name/);
  } finally {
    process.env.PATH = saved;
    delete global.window;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
