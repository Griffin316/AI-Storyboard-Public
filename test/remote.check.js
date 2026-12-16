/* The phone remote: pairing, what a phone may ask for, videos served in pieces, and the panel behind it. */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { createRemote, addresses } = require("../cep/remote.js");
const { PAGE } = require("../cep/remote-page.js");
const { REGISTRY } = require("../lib/providers.js");
const U = require("../lib/util.js");
const { boot, JSDOM } = require("./panel-boot.js");

const call = async (port, p, { method = "GET", token = "", body, headers = {} } = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { ...(token ? { "X-Remote-Token": token } : {}), ...(body ? { "Content-Type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const type = r.headers.get("content-type") || "";
  return { status: r.status, headers: r.headers, body: /json/.test(type) ? await r.json() : Buffer.from(await r.arrayBuffer()) };
};

test("remote: pairing with the code, a token for every request, files of the story folder only, videos in pieces", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-remote-"));
  fs.mkdirSync(path.join(root, "video"));
  const clip = Buffer.from(Array.from({ length: 1000 }, (_, i) => i & 255));
  fs.writeFileSync(path.join(root, "video", "S001_v1.mp4"), clip);
  fs.writeFileSync(path.join(root, "storyboard.json"), "{}");
  const outside = path.join(os.tmpdir(), `aisb-outside-${Date.now()}.mp4`);
  fs.writeFileSync(outside, "film");
  const kept = [], asked = [], acted = [], logs = [];
  const remote = createRemote({
    page: () => PAGE, getState: () => ({ title: "Wand", jobs: [] }), root: () => root, extraFiles: () => [outside],
    onPhones: (list) => kept.push(list), onAsk: (text) => { asked.push(text); }, onApprove: (ok) => ({ ok, seen: true }),
    onAction: (name) => { acted.push(name); return { ok: true, message: name === "renderFilm" ? "rendering" : "" }; }, log: (m) => logs.push(m),
  });
  const port = await remote.start(0, "127.0.0.1");
  try {
    // The page itself holds nothing.
    const page = await call(port, "/");
    assert.equal(page.status, 200);
    assert.match(page.body.toString(), /Pair this phone[^]*\/api\/state/);
    assert.equal((await call(port, "/manifest.webmanifest")).status, 200);

    // Nothing without a token.
    assert.deepEqual((await call(port, "/api/state")).body, { error: "pair" });
    assert.equal((await call(port, "/api/state", { token: "x".repeat(64) })).status, 401);
    assert.equal((await call(port, "/media?f=video/S001_v1.mp4")).status, 401);

    // No code yet; a wrong code; then the right one, once.
    assert.match((await call(port, "/api/pair", { method: "POST", body: { code: "123456" } })).body.error, /no pairing code/);
    const code = remote.newCode();
    assert.match(code, /^\d{6}$/);
    const wrong = code === "000000" ? "000001" : "000000";
    assert.match((await call(port, "/api/pair", { method: "POST", body: { code: wrong } })).body.error, /not the code/);
    const ok = await call(port, "/api/pair", { method: "POST", body: { code: `${code.slice(0, 3)} ${code.slice(3)}`, name: "Pixel <script>" } });
    assert.equal(ok.status, 200);
    const token = ok.body.token;
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.deepEqual(remote.phones().map((p) => p.name), ["Pixel script"]);
    assert.equal(kept.at(-1)[0].hash.length, 64);
    assert.ok(!JSON.stringify(kept).includes(token), "only a hash of the token is kept");
    assert.equal(remote.code(), null, "one code, one phone");
    assert.match((await call(port, "/api/pair", { method: "POST", body: { code } })).body.error, /no pairing code/);

    // Five wrong codes and the code is gone.
    const c2 = remote.newCode();
    const bad = c2 === "999999" ? "999998" : "999999";
    for (let i = 0; i < 4; i++) assert.match((await call(port, "/api/pair", { method: "POST", body: { code: bad } })).body.error, /not the code/);
    assert.match((await call(port, "/api/pair", { method: "POST", body: { code: bad } })).body.error, /Too many wrong codes/);
    assert.match((await call(port, "/api/pair", { method: "POST", body: { code: c2 } })).body.error, /no pairing code/);

    // With the token.
    assert.deepEqual((await call(port, "/api/state", { token })).body, { title: "Wand", jobs: [] });
    assert.deepEqual((await call(port, "/api/ask", { method: "POST", token, body: { text: " make it snow " } })).body, { ok: true });
    assert.deepEqual(asked, ["make it snow"]);
    assert.equal((await call(port, "/api/ask", { method: "POST", token, body: { text: "  " } })).status, 400);
    assert.deepEqual((await call(port, "/api/approve", { method: "POST", token, body: { ok: true } })).body, { ok: true, seen: true });
    assert.deepEqual((await call(port, "/api/action", { method: "POST", token, body: { name: "renderFilm" } })).body, { ok: true, message: "rendering" });
    assert.equal((await call(port, "/api/action", { method: "POST", token, body: "x".repeat(70000) })).status, 400, "a body that is too large");

    // Videos: whole, or a piece of them (phones ask for ranges to seek).
    const all = await call(port, `/media?f=video/S001_v1.mp4&t=${token}`);
    assert.equal(all.status, 200);
    assert.equal(all.headers.get("content-type"), "video/mp4");
    assert.equal(all.headers.get("accept-ranges"), "bytes");
    assert.deepEqual(all.body, clip);
    const part = await call(port, `/media?f=video/S001_v1.mp4&t=${token}`, { headers: { Range: "bytes=100-199" } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-range"), "bytes 100-199/1000");
    assert.deepEqual(part.body, clip.subarray(100, 200));
    const tail = await call(port, `/media?f=video/S001_v1.mp4&t=${token}`, { headers: { Range: "bytes=-10" } });
    assert.deepEqual(tail.body, clip.subarray(990));
    assert.equal((await call(port, `/media?f=video/S001_v1.mp4&t=${token}`, { headers: { Range: "bytes=5000-" } })).status, 416);
    // Nothing else: not the story's data, not outside the folder, not a file the panel did not name.
    for (const f of ["storyboard.json", "../" + path.basename(outside), "video/../../x.mp4", path.join(os.tmpdir(), "other.mp4"), "video/missing.mp4"]) {
      const r = await call(port, `/media?f=${encodeURIComponent(f)}&t=${token}`);
      assert.ok(r.status === 403 || r.status === 404, `${f}: ${r.status}`);
    }
    assert.equal((await call(port, `/media?f=${encodeURIComponent(outside)}&t=${token}`)).body.toString(), "film", "a rendered film chosen from elsewhere, named by the panel");

    // Forgotten: the phone has to pair again.
    remote.forget(remote.phones()[0].hash);
    assert.equal((await call(port, "/api/state", { token })).status, 401);
  } finally { await remote.stop(); }
  assert.equal(remote.running(), false);

  // Addresses a phone can reach: the home network first, Tailscale after; nothing internal or link-local.
  assert.deepEqual(addresses({
    lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    Tailscale: [{ address: "100.101.5.9", family: "IPv4", internal: false }],
    "Wi-Fi": [{ address: "192.168.1.20", family: "IPv4", internal: false }, { address: "fe80::1", family: "IPv6", internal: false }],
    Ethernet: [{ address: "169.254.3.3", family: "IPv4", internal: false }],
  }).map((a) => [a.address, a.kind]), [["192.168.1.20", "network"], ["100.101.5.9", "Tailscale"]]);
});

test("panel: Settings turns the phone remote on, shows the address and the code; a paired phone sees the chat and the clips, asks the assistant and plays a clip", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-rpanel-"));
  const story = path.join(tmp, "Wand");
  fs.mkdirSync(story);
  REGISTRY.tts.fake = async () => ({ bytes: U.pcmToWav(new Uint8Array(4800), 24000), ext: "wav" });
  REGISTRY.llm.fake = async () => "Hello from the PC.";
  const b = await boot(tmp, story, { config: {
    llm: { provider: "fake" }, tts: { provider: "fake" }, image: { provider: "fake", staging: false }, video: { provider: "fake" }, score: { provider: "fake" }, premiere: { followProject: false },
    remote: { enabled: false, port: 0 },
  } });
  const { S, doc, click } = b;
  try {
    await click('[data-action="chooseFolder"]');
    await click('[data-tab="settings"]');
    const box = doc.querySelector('[data-bind="cfg.remote.enabled"]');
    assert.ok(box, "a Phone remote section in Settings");
    box.checked = true; box.dispatchEvent(new b.win.Event("change", { bubbles: true }));
    await b.until(() => S.remote.server, "the remote starts");
    const port = S.remote.port;
    assert.ok(port > 0);
    await b.idle();
    const card = [...doc.querySelectorAll(".card.group")].find((c) => /^Phone remote/.test(c.querySelector("h3").textContent));
    const code = S.remote.server.code().value;
    assert.match(card.querySelector(".remote-code .code").textContent, new RegExp(`${code.slice(0, 3)} ${code.slice(3)}`));
    assert.match(card.textContent, /Do not open the port on your router/);

    // A shot with a clip, and a rendered film.
    fs.mkdirSync(path.join(story, "video"), { recursive: true });
    fs.writeFileSync(path.join(story, "video", "clip.mp4"), "clip");
    S.project.title = "Wand";
    S.project.shots.push({ id: "s1", title: "The beard", characters: [], lines: [], location: "Tower", video: { file: "video/clip.mp4", duration: 4 }, videoUps: { file: "video/clip_up.mp4" } });
    S.project.publish = { render: { file: "publish/Wand v1.mp4", version: 1, seconds: 30 }, renderTakes: [{ file: "publish/Wand v1.mp4", version: 1, seconds: 30, preset: "YouTube 1080p" }] };

    const token = (await call(port, "/api/pair", { method: "POST", body: { code, name: "Pixel" } })).body.token;
    assert.ok(token);
    await b.idle();
    assert.match([...doc.querySelectorAll(".card.group")].find((c) => /^Phone remote/.test(c.querySelector("h3").textContent)).textContent, /Paired phones\s*Pixel/);
    const kept = JSON.parse(fs.readFileSync(path.join(tmp, "config", "secrets.json"), "utf8")).REMOTE_PHONES;
    assert.ok(kept && !kept.includes(token), "the phone is kept with the API keys, as a hash");

    let st = (await call(port, "/api/state", { token })).body;
    assert.equal(st.title, "Wand");
    assert.deepEqual(st.videos.clips, [{ file: "video/clip.mp4", title: "1. The beard", seconds: 4, note: "Tower" }], "the clip as made, not an upscaled copy");
    assert.deepEqual(st.videos.films.map((f) => [f.file, f.title, f.note]), [["publish/Wand v1.mp4", "Wand v1", "YouTube 1080p"]]);
    assert.equal((await call(port, `/media?f=video/clip.mp4&t=${token}`)).body.toString(), "clip");

    // A message from the phone goes to the assistant; the answer shows in the next state.
    assert.deepEqual((await call(port, "/api/ask", { method: "POST", token, body: { text: "hello" } })).body, { ok: true });
    await b.until(() => !S.assistant.running, "the assistant answers");
    st = (await call(port, "/api/state", { token })).body;
    assert.equal(st.assistant.transcript[0].text, "hello");
    assert.equal(st.assistant.running, false);
    // Only the buttons the remote may press.
    assert.deepEqual((await call(port, "/api/action", { method: "POST", token, body: { name: "deleteEverything" } })).body, { ok: false, message: "The remote cannot do that" });

    // Off: the port closes.
    await click('[data-tab="settings"]');
    const on = doc.querySelector('[data-bind="cfg.remote.enabled"]');
    on.checked = false; on.dispatchEvent(new b.win.Event("change", { bubbles: true }));
    await b.until(() => !S.remote.server, "the remote stops");
    await assert.rejects(fetch(`http://127.0.0.1:${port}/`));
  } finally {
    if (S.remote.server) await S.remote.server.stop();
    b.close();
  }
});

test("panel tabs on the phone: each tab drawn as on the PC, buttons and fields act on the PC, media plays on the phone, PC-only things refused", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-rtabs-"));
  const story = path.join(tmp, "Alley");
  fs.mkdirSync(story);
  REGISTRY.tts.fake = async () => ({ bytes: U.pcmToWav(new Uint8Array(4800), 24000), ext: "wav" });
  REGISTRY.llm.fake = async () => "{}";
  REGISTRY.image.fake = async () => ({ bytes: Uint8Array.from([1]), ext: "png" });
  REGISTRY.video.fake = async () => ({ bytes: Uint8Array.from([2]), ext: "mp4" });
  const b = await boot(tmp, story, { config: {
    llm: { provider: "fake" }, tts: { provider: "fake" }, image: { provider: "fake", staging: false }, video: { provider: "fake" }, score: { provider: "fake" }, premiere: { followProject: false },
    remote: { enabled: true, port: 0 },
  } });
  const { S, click } = b;
  try {
    await b.until(() => S.remote.server, "the remote starts");
    const port = S.remote.port;
    const token = (await call(port, "/api/pair", { method: "POST", body: { code: S.remote.server.code().value } })).body.token;
    // Before a story is open.
    assert.match((await call(port, "/api/view?tab=shots", { token })).body.html, /Choose the story folder in the panel on the PC/);
    await click('[data-action="chooseFolder"]');
    await click('[data-tab="script"]');
    b.type('[data-bind="project.script"]', "EXT. BOARDWALK - DAY\nDOUG sells sunglasses.\nDOUG: Two for ten.\n\nSHOT: Linda\n[who: Linda]\nLINDA: One.");
    await click('[data-action="breakdown"][data-method="rules"]');
    const [one, two] = S.project.shots;
    one.video = { file: "video/one.mp4", version: 1, duration: 4, fromImage: "", mode: "motion" }; one.videoTakes = [one.video];

    // The page and its stylesheet.
    assert.match((await call(port, "/panel")).body.toString(), /data-subtab[^]*\/api\/view\?tab=/);
    assert.match((await call(port, "/panel.css")).body.toString(), /--accent[^]*\.card[^]*scrollbar/, "styles.css and the CEP polish");

    // Each tab, as the panel draws it.
    const view = async (tab) => { const r = (await call(port, `/api/view?tab=${tab}`, { token })).body; if (r.html == null) throw new Error(`${tab}: ${JSON.stringify(r)}`); return r.html; };
    assert.match(await view("shots"), /data-action="makeFilm"[^]*data-action="addShot"[^]*Two for ten/);
    assert.match(await view("script"), /Break down \(rules\)[^]*But \/ therefore/);
    assert.match(await view("cast"), /Doug[^]*Linda/);
    assert.match(await view("locations"), /Boardwalk/);
    assert.match(await view("publish"), /YouTube/);
    assert.match(await view("nonsense"), /data-action="addShot"/, "an unknown tab is the Shots tab");

    const act = async (action, data = {}) => (await call(port, "/api/do", { method: "POST", token, body: { action, data } })).body;
    // A field: the shot's title.
    assert.deepEqual((await call(port, "/api/bind", { method: "POST", token, body: { bind: `shot.${one.id}.title`, value: "Two for ten, sir" } })).body, { ok: true });
    assert.equal(one.title, "Two for ten, sir");
    assert.equal((await call(port, "/api/bind", { method: "POST", token, body: { bind: "cfg.remote.enabled", value: "", checked: false, type: "checkbox" } })).body.ok, false);
    assert.equal(S.config.remote.enabled, true, "the remote cannot turn itself off");
    assert.equal((await call(port, "/api/bind", { method: "POST", token, body: { bind: "cfg.llm.providers.gemini.apiKeySecret", value: "x" } })).body.ok, false);

    // A button that asks once more: the phone gets the question, the second press goes ahead.
    const first = await act("delShot", { shot: two.id });
    assert.deepEqual([first.dataset.confirm, first.text], ["1", "Delete?"]);
    assert.equal(S.project.shots.length, 2);
    assert.deepEqual(await act("delShot", first.dataset), { ok: true });
    assert.equal(S.project.shots.length, 1);

    // Media plays on the phone; menus come back as a list.
    assert.deepEqual(await act("preview", { file: "video/one.mp4" }), { play: "video/one.mp4" });
    assert.deepEqual(await act("previewFilm"), { message: "Not rendered yet" });
    const menu = await act("menu", { menu: `shot:${one.id}` });
    assert.ok(Array.isArray(menu.menu) && menu.menu.some((it) => it.action && it.label), "the shot's menu");
    assert.ok(!menu.menu.some((it) => it.action === "addShotRef"), "no file dialogs on the PC from the phone");

    // What the phone may not do.
    for (const a of ["chooseFolder", "addRef", "saveSecret", "forgetPhone", "ytConnect", "doesNotExist"]) assert.deepEqual(await act(a), { ok: false, message: "Do that in the panel on the PC" }, a);
  } finally {
    if (S.remote.server) await S.remote.server.stop();
    b.close();
  }
});

test("a server left running by an old panel lets go of the port when the new panel asks with its key", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-hand-"));
  const controlFile = path.join(dir, "remote-control.json");
  const mk = (title) => createRemote({ page: () => PAGE, getState: () => ({ title }), root: () => dir, controlFile, onAsk() {}, onApprove() {}, onAction() {} });
  const old = mk("old");
  const port = await old.start(0, "127.0.0.1");
  const saved = JSON.parse(fs.readFileSync(controlFile, "utf8"));
  assert.equal(saved.port, port);
  assert.match(saved.key, /^[0-9a-f]{48}$/);
  // Nobody else gets it to let go.
  const r = await fetch(`http://127.0.0.1:${port}/api/handover`, { method: "POST", headers: { "X-Handover-Key": "f".repeat(48) } });
  assert.equal(r.status, 403);
  assert.equal(old.running(), true);
  // The new panel's own context cannot see the old server: it asks it to go, then takes the port.
  process.__aisbRemotes = {};
  const fresh = mk("new");
  assert.equal(await fresh.start(port, "127.0.0.1"), port);
  assert.equal(old.running(), false, "the old one has gone");
  assert.notEqual(JSON.parse(fs.readFileSync(controlFile, "utf8")).key, saved.key, "a new key for the next time");
  assert.match((await (await fetch(`http://127.0.0.1:${port}/`)).text()), /Pair this phone/);
  await fresh.stop();
});

test("story panels that share one Node each keep their own server: starting one on another port leaves the first running", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-two-"));
  const mk = (title, n) => createRemote({ page: () => PAGE, getState: () => ({ title }), root: () => dir, controlFile: path.join(dir, `c${n}.json`), onAsk() {}, onApprove() {}, onAction() {} });
  const a = mk("Alley", 1), b = mk("Pier", 2);
  const pa = await a.start(0, "127.0.0.1");
  const free = await new Promise((res) => { const s = require("node:http").createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
  const pb = await b.start(free, "127.0.0.1");
  assert.notEqual(pa, pb);
  assert.equal(a.running(), true, "the first panel's server is still there");
  assert.equal(b.running(), true);
  // The same panel started again (reloaded) on its port: its old server goes, the other stays.
  const b2 = mk("Pier again", 2);
  assert.equal(await b2.start(free, "127.0.0.1"), free, "its port, given up by the old one");
  assert.equal(a.running(), true, "the other panel's server is untouched");
  assert.equal((await fetch(`http://127.0.0.1:${pa}/`)).status, 200);
  await a.stop(); await b2.stop();
});

test("the Story page's own styles do not touch the panel's pictures (its menu is not called .sheet)", () => {
  const { PANEL } = require("../cep/remote-panel.js");
  const css = PANEL.slice(PANEL.indexOf("<style>"), PANEL.indexOf("</style>"));
  assert.doesNotMatch(css, /(^|\n)\s*\.sheet\b/, "img.sheet is a portrait or a view of a place in the panel");
  assert.match(css, /\.actsheet \{ position: fixed/);
  assert.match(css, /img\.sheet \{ width: auto; max-width: 100%; max-height: 45vh/);
  assert.match(PANEL, /<div id="sheet" class="actsheet hidden"><\/div>/);
});
