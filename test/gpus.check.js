/* Two graphics cards working at once: the cards are read, the work is shared out, a second ComfyUI is started
 * like the first on the other card for the pictures, memory is given back only on the card a job runs on,
 * and Make film draws the next scene while this one's videos render. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { boot, JSDOM, sleep } = require("./panel-boot.js");
const { REGISTRY, sharesCard, releaseLocalLlm, releaseLocalTts } = require("../lib/providers.js");
const { DEFAULT_CONFIG, mergeConfig } = require("../lib/config.js");
const U = require("../lib/util.js");
const host = require("../cep/host.js");

const A = "GPU-aaaaaaaa-0000-0000-0000-000000000000"; // the RTX A6000
const B = "GPU-bbbbbbbb-1111-1111-1111-111111111111"; // the RTX 3060

test("nvidia-smi's list is read; a program is put on one card by its ID", () => {
  const out = `0, ${A}, NVIDIA RTX A6000, 49140\r\n1, ${B}, NVIDIA GeForce RTX 3060, 12288\r\n\r\nNVIDIA-SMI has failed\n`;
  assert.deepEqual(host.parseGpus(out), [
    { index: 0, uuid: A, name: "NVIDIA RTX A6000", mb: 49140 },
    { index: 1, uuid: B, name: "NVIDIA GeForce RTX 3060", mb: 12288 },
  ]);
  assert.deepEqual(host.parseGpus(""), []);
  const env = host.onCard(B, { PATH: "x" });
  assert.deepEqual(env, { PATH: "x", CUDA_DEVICE_ORDER: "PCI_BUS_ID", CUDA_VISIBLE_DEVICES: B });
  assert.deepEqual(host.onCard("", { PATH: "x" }), { PATH: "x" }, "no card given: as it was");
  assert.ok(Array.isArray(host.listGpus()), "a list, even where there is no nvidia-smi");
});

test("a second ComfyUI is started like the first: its main.py and Python, another port, its own folders", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-comfy2-"));
  const win = process.platform === "win32";
  const exe = (d) => path.join(d, win ? "Scripts" : "bin", win ? "python.exe" : "python");
  const touch = (f) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, ""); };

  // The portable build: started as "ComfyUI/main.py" from its folder, with the Python that ships beside it.
  const portable = path.join(tmp, "ComfyUI_windows_portable");
  touch(path.join(portable, "ComfyUI", "main.py"));
  const embedded = path.join(portable, "python_embeded", win ? "python.exe" : "python");
  touch(embedded);
  const own = path.join(tmp, "own");
  const p = host.comfyCommand({ argv: ["ComfyUI/main.py", "--windows-standalone-build", "--port", "8188", "--listen", "--cuda-device", "0", "--auto-launch"], embedded: true, root: path.join(portable, "ComfyUI"), port: 8189, gpu: B, dir: own });
  assert.equal(p.program, embedded);
  assert.equal(p.cwd, path.join(portable, "ComfyUI"));
  assert.equal(p.args[0], path.join(portable, "ComfyUI", "main.py"));
  assert.deepEqual(p.args.slice(1, 2), ["--windows-standalone-build"], "its own options stay");
  for (const gone of ["8188", "--cuda-device", "--auto-launch"]) assert.ok(!p.args.includes(gone), `${gone} is not passed on`);
  const at = (flag) => p.args[p.args.indexOf(flag) + 1];
  assert.equal(at("--port"), "8189");
  assert.equal(at("--listen"), "127.0.0.1");
  assert.ok(p.args.includes("--disable-auto-launch"), "no browser window");
  for (const [flag, d] of [["--output-directory", "output"], ["--temp-directory", "temp"], ["--input-directory", "input"], ["--user-directory", "user"]]) {
    assert.equal(at(flag), path.join(own, d), `${flag}: a folder of its own`);
    assert.ok(fs.existsSync(path.join(own, d)));
  }
  assert.equal(p.env.CUDA_VISIBLE_DEVICES, B, "on the other card");

  // The desktop app: main.py given in full, its Python in the base folder's .venv, which it keeps using.
  const app = path.join(tmp, "app", "ComfyUI");
  touch(path.join(app, "main.py"));
  const base = path.join(tmp, "Documents", "ComfyUI");
  touch(exe(path.join(base, ".venv")));
  const d = host.comfyCommand({ argv: [path.join(app, "main.py"), "--base-directory", base, "--extra-model-paths-config", "x.yaml", "--port", "8000"], dir: own });
  assert.equal(d.program, exe(path.join(base, ".venv")));
  assert.deepEqual(d.args.slice(1, 5), ["--base-directory", base, "--extra-model-paths-config", "x.yaml"], "the same models and nodes");
  assert.ok(!d.args.includes("8000"));
  // The Python given in Settings goes first.
  const mine = path.join(tmp, "py", "python");
  touch(mine);
  assert.equal(host.comfyCommand({ argv: [path.join(app, "main.py")], dir: own, python: mine }).program, mine);

  // Not enough to go on.
  assert.match(host.comfyCommand({ argv: [], dir: own }).error, /does not say how it was started/);
  assert.match(host.comfyCommand({ argv: ["ComfyUI/main.py"], dir: own }).error, /folder is not known/);
});

test("memory is given back only by what shares the job's card", async () => {
  const hits = [];
  const ctx = (card) => ({ card, fetch: async (url) => { hits.push(url); return { ok: true }; } });
  const config = mergeConfig({ llm: { provider: "ollama" }, tts: { provider: "qwen" } });
  // One card: everything shares it.
  assert.equal(sharesCard(config, "llm", ctx("")), true);
  assert.equal(await releaseLocalLlm(config, ctx("")), true);
  assert.equal(await releaseLocalTts(config, ctx("")), true);
  assert.equal(hits.length, 2);

  // Two cards: the text model on the A6000, voices on the 3060.
  config.gpus = { ...DEFAULT_CONFIG.gpus, main: A, second: B, llm: A, voices: B, images: B, separator: B };
  hits.length = 0;
  // A video on the A6000: the text model goes, the voices stay.
  assert.equal(await releaseLocalLlm(config, ctx(A)), true);
  assert.equal(await releaseLocalTts(config, ctx(A)), false);
  assert.deepEqual(hits.map((u) => new URL(u).pathname), ["/api/generate"]);
  // A picture on the 3060: the voice server gives its memory back, the text model stays.
  hits.length = 0;
  assert.equal(await releaseLocalLlm(config, ctx(B)), false);
  assert.equal(await releaseLocalTts(config, ctx(B)), true);
  assert.deepEqual(hits.map((u) => new URL(u).pathname), ["/v1/unload"]);
  // A job with no card of its own runs on the main card.
  assert.equal(sharesCard(config, "llm", {}), true);
  assert.equal(sharesCard(config, "voices", {}), false);
  // A service left unset runs on the main card.
  assert.equal(sharesCard({ gpus: { main: A } }, "separator", { card: A }), true);
});

/** A ComfyUI that answers what the panel asks it before a job: how it was started, its queue, its folders. */
function fakeComfy(argv) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/system_stats") return res.end(JSON.stringify({ system: { argv, embedded_python: false, comfyui_version: "0.4" }, devices: [] }));
    if (req.url === "/queue") return res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
    return res.end("{}");
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, hits, url: `http://127.0.0.1:${server.address().port}` })));
}
const freePort = () => new Promise((res) => { const s = http.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });

const SCRIPT = "INT. TOWER - NIGHT\nMERLIN reads by candlelight.\nSHOT: The shelf\nBooks fall from the shelf.\n\nEXT. FOREST - DAY\nTrees sway in the mist.\nSHOT: The river\nWater runs over the stones.";

test("two cards: the cards are shared out, the pictures go to a second ComfyUI on the 3060, and Make film draws the next scene while this one renders", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-gpus-"));
  const story = path.join(tmp, "Wand");
  fs.mkdirSync(story);
  const comfyDir = path.join(tmp, "ComfyUI");
  fs.mkdirSync(path.join(comfyDir, "models"), { recursive: true });
  const first = await fakeComfy(["main.py", "--listen"]);
  const port2 = await freePort();
  let second = null;
  const events = []; // what was asked for, in order
  const drawn = []; // { url, card } of every picture
  const rendered = []; // the card of every video
  let wait = null; // the first video waits for a picture of the next scene (or gives up)
  REGISTRY.tts.fake = async () => ({ bytes: U.pcmToWav(new Uint8Array(4800), 24000), ext: "wav" });
  REGISTRY.score.fake = async () => ({ bytes: U.pcmToWav(new Uint8Array(4800), 24000), ext: "wav" });
  const comfyImage = REGISTRY.image.comfyui;
  REGISTRY.image.comfyui = async (req, cfg, ctx) => {
    drawn.push({ url: ctx.comfy.baseUrl, card: ctx.card });
    events.push("picture");
    if (wait) wait.release();
    return { bytes: Uint8Array.from([1]), ext: "png" };
  };
  REGISTRY.video.fake = async (req, cfg, ctx) => {
    rendered.push(ctx.card);
    if (!wait) {
      events.push("video waits");
      let release;
      const p = new Promise((r) => { release = r; });
      wait = { release: () => release("drawn") };
      const how = await Promise.race([p, sleep(4000).then(() => "gave up")]);
      events.push(`video ${how}`);
    } else events.push("video");
    return { bytes: Uint8Array.from([2]), ext: "mp4" };
  };
  const t = await boot(tmp, story, {
    config: {
      llm: { provider: "none" }, tts: { provider: "fake" }, score: { provider: "fake" },
      image: { provider: "comfyui", staging: false, providers: { comfyui: { maxRefImages: 14 } } },
      video: { provider: "fake", defaultMode: "motion", providers: { fake: { minSeconds: 2, maxSeconds: 10 } } },
      comfyui: { baseUrl: first.url, modelsDir: path.join(comfyDir, "models"), second: { baseUrl: `http://127.0.0.1:${port2}` } },
      premiere: { followProject: false }, qa: { enabled: false },
    },
  });
  const started = [];
  const { listGpus, startComfy } = t.host;
  try {
    const { S, doc } = t;
    const { actions } = globalThis.aiStoryboard;
    assert.equal(S.config.gpus.main, "", "no cards here: nothing is shared out");

    /* The cards are read: the larger one renders video and runs the text model, the 3060 does the rest. */
    t.host.listGpus = () => [{ index: 0, uuid: B, name: "NVIDIA GeForce RTX 3060", mb: 12288 }, { index: 1, uuid: A, name: "NVIDIA RTX A6000", mb: 49140 }];
    actions.gpusAuto();
    const g = S.config.gpus;
    assert.deepEqual([g.setup, g.main, g.second, g.llm, g.images, g.voices, g.separator], ["auto", A, B, A, B, B, B]);
    assert.ok(S.logs.some((l) => /Two graphics cards: the NVIDIA RTX A6000 \(48 GB\) renders the videos.*NVIDIA GeForce RTX 3060 \(12 GB\) draws the pictures/.test(l.msg)));
    assert.equal(g.cards.length, 2);

    /* Settings: who does what, and the second ComfyUI. */
    S.tab = "settings";
    actions.gpusAuto(); // setup again: what was chosen stays
    const card = t.card("Graphics cards");
    assert.ok(card, "a section of its own");
    const picks = [...card.querySelectorAll("select")].map((s) => [s.dataset.bind, s.value]);
    assert.deepEqual(picks, [["cfg.gpus.main", A], ["cfg.gpus.images", B], ["cfg.gpus.voices", B], ["cfg.gpus.separator", B], ["cfg.gpus.llm", A]]);
    assert.match(card.textContent, /Second ComfyUI \(pictures\): not running: it starts when the first picture is drawn/);
    assert.ok(card.querySelector('[data-action="startComfy2"]') && card.querySelector('[data-action="gpusOff"]'));

    /* A picture: the second ComfyUI is started like the first (as it said it was started), on the 3060. */
    t.host.startComfy = (opts) => {
      started.push(opts);
      second = http.createServer((req, res) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ system: {}, devices: [] })); });
      setTimeout(() => second.listen(port2, "127.0.0.1"), 300);
      return { ok: true, log: path.join(tmp, "comfyui.log") };
    };
    await t.click('[data-action="chooseFolder"]');
    S.tab = "script"; actions.gpusAuto(); // (renders the page)
    t.type('[data-bind="project.script"]', SCRIPT);
    await t.click('[data-action="breakdown"][data-method="rules"]');
    assert.equal(S.project.shots.length, 4);
    await actions.genImage({ dataset: { shot: S.project.shots[0].id } }); await t.idle();
    assert.equal(started.length, 1);
    assert.deepEqual({ ...started[0], argv: started[0].argv }, { argv: ["main.py", "--listen"], embedded: false, root: comfyDir, port: port2, gpu: B, python: "" });
    assert.ok(S.logs.some((l) => /Starting a second ComfyUI on the NVIDIA GeForce RTX 3060 for the pictures/.test(l.msg)));
    assert.ok(S.logs.some((l) => /The second ComfyUI is up/.test(l.msg)));
    assert.deepEqual(drawn, [{ url: `http://127.0.0.1:${port2}`, card: B }], "drawn by the second ComfyUI, on the 3060");
    assert.ok(S.project.shots[0].image, "the picture is there");

    /* Make film: the scenes overlap. The first scene's video waits until a picture of the next scene is drawn. */
    drawn.length = 0; events.length = 0;
    await t.click('[data-action="makeFilm"]');
    await t.idle();
    assert.ok(S.logs.some((l) => /uses both graphics cards: while the NVIDIA RTX A6000 renders a scene's videos, the NVIDIA GeForce RTX 3060 makes the next one's/.test(l.msg)), "it says so");
    assert.ok(events.includes("video drawn"), `a picture of scene 2 was drawn while scene 1's video rendered: ${events.join(", ")}`);
    assert.ok(!events.includes("video gave up"));
    assert.ok(drawn.length >= 3 && drawn.every((d) => d.url === `http://127.0.0.1:${port2}` && d.card === B), "every picture on the 3060");
    assert.ok(rendered.length >= 4 && rendered.every((c) => c === A), "every video on the A6000");
    assert.ok(S.project.shots.every((s) => s.image && s.video), "and the film is made");
    assert.equal(started.length, 1, "started once");

    /* One card again: the pictures go to the first ComfyUI. */
    actions.gpusOff();
    assert.equal(S.config.gpus.main, "");
    assert.equal(S.config.gpus.setup, "off");
    drawn.length = 0;
    await actions.genImage({ dataset: { shot: S.project.shots[1].id } }); await t.idle();
    assert.deepEqual(drawn, [{ url: first.url, card: "" }]);
  } finally {
    REGISTRY.image.comfyui = comfyImage;
    t.host.listGpus = listGpus; t.host.startComfy = startComfy;
    t.close();
    first.server.close();
    if (second) second.close();
  }
});

test("the second ComfyUI cannot be started: the pictures go to the first, said once", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-gpus-"));
  const story = path.join(tmp, "Wand");
  fs.mkdirSync(story);
  const first = await fakeComfy(["main.py"]);
  const port2 = await freePort();
  const drawn = [];
  const comfyImage = REGISTRY.image.comfyui;
  REGISTRY.image.comfyui = async (req, cfg, ctx) => { drawn.push({ url: ctx.comfy.baseUrl, card: ctx.card }); return { bytes: Uint8Array.from([1]), ext: "png" }; };
  const t = await boot(tmp, story, {
    config: {
      llm: { provider: "none" }, tts: { provider: "fake" }, image: { provider: "comfyui", staging: false },
      comfyui: { baseUrl: first.url, second: { baseUrl: `http://127.0.0.1:${port2}` } },
      gpus: { setup: "auto", main: A, second: B, images: B, voices: B, separator: B, llm: A, cards: [] },
      premiere: { followProject: false },
    },
  });
  try {
    const { S } = t;
    const { actions } = globalThis.aiStoryboard;
    await t.click('[data-action="chooseFolder"]');
    t.type('[data-bind="project.script"]', SCRIPT);
    await t.click('[data-action="breakdown"][data-method="rules"]');
    for (const shot of S.project.shots.slice(0, 2)) await actions.genImage({ dataset: { shot: shot.id } }); await t.idle();
    // main.py is relative and nothing says where ComfyUI is.
    assert.deepEqual(drawn, [{ url: first.url, card: A }, { url: first.url, card: A }], "drawn by the first ComfyUI, on its card");
    assert.equal(S.logs.filter((l) => /The second ComfyUI .* could not be started: ComfyUI's folder is not known/.test(l.msg)).length, 1, "said once");
  } finally {
    REGISTRY.image.comfyui = comfyImage;
    t.close();
    first.server.close();
  }
});
