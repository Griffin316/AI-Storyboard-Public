/* The Node-side pieces of the CEP panel: fetch over http(s), file storage, CEP event plumbing. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { nodeFetch } = require("../cep/net-node.js");
const { retryingFetch, makeCancel, isCancel } = require("../lib/net.js");
const { ComfyClient } = require("../lib/comfy.js");

function server(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${s.address().port}`, close: () => new Promise((r) => s.close(r)) }));
  });
}
const readBody = (req) => new Promise((r) => { const c = []; req.on("data", (d) => c.push(d)); req.on("end", () => r(Buffer.concat(c))); });

test("nodeFetch: JSON, binary bodies both ways, headers, status, redirects", async () => {
  const seen = [];
  const s = await server(async (req, res) => {
    const body = await readBody(req);
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (req.url === "/json") { res.writeHead(200, { "Content-Type": "application/json", "Retry-After": "3" }); return res.end(JSON.stringify({ got: JSON.parse(body.toString()) })); }
    if (req.url === "/bytes") { res.writeHead(200); return res.end(Buffer.from([0, 255, 128, 7])); }
    if (req.url === "/moved") { res.writeHead(302, { Location: "/bytes" }); return res.end(); }
    if (req.url === "/echo") { res.writeHead(200); return res.end(body); }
    res.writeHead(404); res.end("nope");
  });
  try {
    const r = await nodeFetch(`${s.url}/json`, { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": "k" }, body: JSON.stringify({ a: "é" }) });
    assert.deepEqual([r.ok, r.status, r.headers.get("retry-after"), r.headers.get("Content-Type")], [true, 200, "3", "application/json"]);
    assert.deepEqual(await r.json(), { got: { a: "é" } });
    assert.equal(seen[0].headers["x-goog-api-key"], "k");
    assert.equal(seen[0].headers["content-length"], String(Buffer.byteLength(JSON.stringify({ a: "é" }))));

    assert.deepEqual([...new Uint8Array(await (await nodeFetch(`${s.url}/bytes`)).arrayBuffer())], [0, 255, 128, 7]);
    assert.deepEqual([...new Uint8Array(await (await nodeFetch(`${s.url}/moved`)).arrayBuffer())], [0, 255, 128, 7], "redirect followed");
    const big = Uint8Array.from({ length: 70000 }, (_, i) => i % 251);
    const echoed = new Uint8Array(await (await nodeFetch(`${s.url}/echo`, { method: "POST", body: big.subarray(10, 60010) })).arrayBuffer());
    assert.deepEqual([echoed.length, echoed[0], echoed[59999]], [60000, 10, (60009 % 251)], "typed-array views are sent exactly");

    const missing = await nodeFetch(`${s.url}/nothing`);
    assert.deepEqual([missing.ok, missing.status, await missing.text()], [false, 404, "nope"]);
    await assert.rejects(nodeFetch("ftp://example.com/x"), /Unsupported protocol/);
    await assert.rejects(nodeFetch("not a url"), /Invalid URL/);
  } finally { await s.close(); }
});

test("nodeFetch: connection errors reject; cancel aborts a request in flight; works under the retry wrapper", async () => {
  await assert.rejects(nodeFetch("http://127.0.0.1:1/"), (e) => /ECONNREFUSED|connect/i.test(e.message));

  let hits = 0;
  const s = await server((req, res) => {
    hits++;
    if (req.url === "/slow") return; // never answers
    if (hits < 3) { res.writeHead(503); return res.end("busy"); }
    res.writeHead(200); res.end("ok");
  });
  try {
    const cancel = makeCancel();
    const pending = retryingFetch(nodeFetch, { cancel })(`${s.url}/slow`);
    setTimeout(() => cancel.cancel(), 50);
    await assert.rejects(pending, (e) => isCancel(e));

    hits = 0;
    const res = await retryingFetch(nodeFetch, { baseMs: 1, wait: async () => {} })(`${s.url}/flaky`);
    assert.deepEqual([res.status, hits], [200, 3], "503s retried through nodeFetch");
  } finally { await s.close(); }
});

test("ComfyUI client works over nodeFetch against a real local server (upload → queue → history → download)", async () => {
  let uploaded = null;
  const s = await server(async (req, res) => {
    const body = await readBody(req);
    const json = (o) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.url === "/upload/image") { uploaded = { type: req.headers["content-type"], size: body.length, hasFile: body.includes("filename=\"shot.png\"") }; return json({ name: "shot.png", subfolder: "aistoryboard" }); }
    if (req.url === "/prompt") return json({ prompt_id: "p1" });
    if (req.url === "/history/p1") return json({ p1: { status: { completed: true }, outputs: { 9: { images: [{ filename: "out file.mp4", subfolder: "a b", type: "output" }] } } } });
    if (req.url.startsWith("/view?")) { assert.equal(req.url, "/view?filename=out%20file.mp4&subfolder=a%20b&type=output"); res.writeHead(200); return res.end(Buffer.from([1, 2, 3])); }
    res.writeHead(404); res.end();
  });
  try {
    const comfy = new ComfyClient({ baseUrl: s.url, fetch: nodeFetch, pollMs: 1 });
    assert.equal(await comfy.upload(Uint8Array.from([9, 9, 9]), "shot.png"), "aistoryboard/shot.png");
    assert.ok(uploaded.hasFile && /^multipart\/form-data; boundary=/.test(uploaded.type));
    const out = await comfy.run({ 1: {} }, "video");
    assert.deepEqual([[...out.bytes], out.ext], [[1, 2, 3], "mp4"]);
  } finally { await s.close(); }
});

test("CEP storage: story folder, config, picked folder is remembered, API keys kept apart", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-"));
  process.env.AISB_CONFIG_DIR = path.join(tmp, "config");
  const story = path.join(tmp, "My Story (1)");
  fs.mkdirSync(story);
  global.window = { cep: { fs: { showOpenDialogEx: (multi, folder, title, initial, types) => ({ err: 0, data: folder ? [story.replace(/ /g, "%20")] : [path.join(story, "ref.png")] }) } } };
  try {
    for (const f of ["../cep/io.js", "../cep/cep.js"]) delete require.cache[path.join(__dirname, f)];
    const io = require("../cep/io.js");
    assert.equal(await io.restoreProjectFolder(), null);
    const folder = await io.pickProjectFolder();
    assert.deepEqual([folder.rootPath, folder.root.name], [story, "My Story (1)"]);
    assert.equal(folder.abs("audio/a b.wav"), path.join(story, "audio", "a b.wav"));

    await folder.writeBytes("images/x/one.png", Uint8Array.from([1, 2, 3]).subarray(1));
    assert.deepEqual([...(await folder.readBytes("images/x/one.png"))], [2, 3]);
    await folder.writeText("storyboard.json", "{\"a\":1}");
    assert.equal(await folder.readText("storyboard.json"), "{\"a\":1}");
    assert.deepEqual([await folder.exists("storyboard.json"), await folder.exists("nope.json")], [true, false]);
    assert.ok(!fs.existsSync(path.join(story, "storyboard.json.tmp")), "atomic write leaves no temp file");

    assert.equal((await io.restoreProjectFolder()).rootPath, story, "the folder is remembered across restarts");
    fs.writeFileSync(path.join(story, "ref.png"), Buffer.from([7]));
    assert.deepEqual(await io.pickFileBytes(["png"]), { name: "ref.png", bytes: Uint8Array.from([7]) });

    assert.equal(await io.loadConfigJson(), null);
    await io.saveConfigJson({ tts: { provider: "gemini" } });
    assert.deepEqual(await io.loadConfigJson(), { tts: { provider: "gemini" } });

    assert.equal(await io.getSecret("GEMINI_API_KEY"), "");
    await io.setSecret("GEMINI_API_KEY", "sk-secret");
    await io.setSecret("OTHER", "x");
    assert.equal(await io.getSecret("GEMINI_API_KEY"), "sk-secret");
    await io.setSecret("OTHER", "");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmp, "config", "secrets.json"), "utf8")), { GEMINI_API_KEY: "sk-secret" });
    if (process.platform !== "win32") assert.equal(fs.statSync(path.join(tmp, "config", "secrets.json")).mode & 0o777, 0o600, "only the user can read the key file");
    assert.ok(!fs.readFileSync(path.join(tmp, "config", "config.json"), "utf8").includes("sk-secret"));
    assert.match(io.secretNote, /only your account can read/);

    global.window.cep.fs.showOpenDialogEx = () => ({ err: 0, data: [] });
    assert.equal(await io.pickProjectFolder(), null, "cancelled dialog");
  } finally {
    delete global.window;
    delete process.env.AISB_CONFIG_DIR;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CEP host glue: flyout menu XML, file URLs, toolbar mirroring", () => {
  const sent = [], listeners = {}, calls = [];
  global.window = { __adobe_cep__: {
    getHostEnvironment: () => JSON.stringify({ appVersion: "25.2.3", appId: "PPRO" }),
    getExtensionId: () => "com.wegenit.aistoryboard.panel",
    invokeSync: (name, arg) => calls.push([name, arg]),
    addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
    dispatchEvent: (ev) => sent.push(ev),
  } };
  try {
    for (const f of ["../cep/host.js", "../cep/cep.js"]) delete require.cache[path.join(__dirname, f)];
    const host = require("../cep/host.js");
    const cep = require("../cep/cep.js");
    assert.deepEqual(host.info(), { name: "Premiere Pro", version: "25.2.3", runtime: "CEP extension" });
    assert.equal(host.fileUrl("C:\\Users\\me\\My Story #1\\images\\S001 a%b.png"), "file:///C:/Users/me/My%20Story%20%231/images/S001%20a%25b.png");
    assert.equal(host.fileUrl("/Users/me/story/a.png"), "file:///Users/me/story/a.png");
    assert.equal(host.popupMenu(), false);
    assert.equal(typeof host.fetch, "function");

    const picked = [];
    assert.equal(host.setup({ commands: [{ id: "syncAnimatic", label: "Sync <Animatic> & \"go\"" }, "-", { id: "stopAll", label: "Stop All" }], onCommand: (id) => picked.push(id) }), true);
    assert.deepEqual(calls[0], ["setPanelFlyoutMenu", '<Menu><MenuItem Id="syncAnimatic" Label="Sync &lt;Animatic&gt; &amp; &quot;go&quot;" Enabled="true" Checked="false" /><MenuItem Label="---" /><MenuItem Id="stopAll" Label="Stop All" Enabled="true" Checked="false" /></Menu>']);
    listeners[cep.EVENTS.flyoutClicked][0]({ data: JSON.stringify({ menuId: "stopAll", menuName: "Stop All" }) });
    listeners[cep.EVENTS.flyoutClicked][0]({ data: { menuId: "syncAnimatic" } }); // some CEP versions deliver parsed data
    assert.deepEqual(picked, ["stopAll", "syncAnimatic"]);

    const actions = [];
    host.onRemoteAction((action, data) => actions.push([action, data]));
    host.publishStrip("<b>one</b>");
    host.publishStrip("<b>one</b>");
    assert.equal(sent.length, 1, "unchanged toolbar HTML is not re-sent");
    assert.deepEqual([sent[0].type, sent[0].scope, sent[0].appId, JSON.parse(sent[0].data)], [cep.EVENTS.toolbarState, "APPLICATION", "PPRO", { html: "<b>one</b>" }]);
    listeners[cep.EVENTS.toolbarHello][0]({ data: "{}" });
    assert.equal(sent.length, 2, "a toolbar that just opened gets the current state");
    listeners[cep.EVENTS.toolbarAction][0]({ data: JSON.stringify({ action: "genImage", data: { shot: "s1", takes: "3" } }) });
    assert.deepEqual(actions, [["genImage", { shot: "s1", takes: "3" }]]);
  } finally { delete global.window; }
});
