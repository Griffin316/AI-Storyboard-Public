/* Pictures in the assistant's chat: sent with a message (from the panel or the phone), looked at by the
 * assistant through a tool, and put to use as references. Every provider gets them in its own form. */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { mergeConfig } = require("../lib/config.js");
const { toGemini, toOpenAI, toAnthropic, toOllama, compactHistory } = require("../lib/agent.js");
const { createTools } = require("../lib/assistant.js");
const B = require("../lib/breakdown.js");
const P = require("../lib/pipeline.js");
const D = require("../lib/design.js");
const { response } = require("./helpers.js");
const { REGISTRY } = require("../lib/providers.js");
const U = require("../lib/util.js");
REGISTRY.tts.fake = async () => ({ bytes: U.pcmToWav(new Uint8Array(4800), 24000), ext: "wav" });
const { boot, JSDOM } = require("./panel-boot.js");

const PIC = { file: "chat/a.jpg", mime: "image/jpeg", data: "AAAA" };
const SHOT = { file: "images/s1.png", mime: "image/png", data: "BBBB" };
const history = () => [
  { role: "user", text: "Is his head through the roof?", images: [PIC] },
  { role: "assistant", text: "", calls: [{ id: "c1", name: "look_at", args: { shots: [1] } }] },
  { role: "tool", results: [{ id: "c1", name: "look_at", result: { looking_at: ["shot 1"], _images: [SHOT] } }] },
];

test("every provider gets the pictures: with the user's message, and with a tool's answer", () => {
  const g = toGemini(history());
  assert.deepEqual(g[0].parts, [{ inline_data: { mime_type: "image/jpeg", data: "AAAA" } }, { text: "Is his head through the roof?" }]);
  assert.deepEqual(g[2].parts[1], { inline_data: { mime_type: "image/png", data: "BBBB" } });
  assert.doesNotMatch(JSON.stringify(g[2].parts[0]), /BBBB/, "the picture is not in the answer's text");
  assert.match(g[2].parts[0].functionResponse.response.result, /"pictures":\["images\/s1\.png"\]/);

  const o = toOpenAI(history(), "sys");
  assert.deepEqual(o[1].content[0], { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } });
  assert.equal(o[3].role, "tool");
  assert.deepEqual(o[4].content[1], { type: "image_url", image_url: { url: "data:image/png;base64,BBBB" } }, "a tool message holds text: its pictures follow as the user's");

  const a = toAnthropic(history());
  assert.deepEqual(a[0].content[0], { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } });
  assert.deepEqual(a[2].content[0].content[1], { type: "image", source: { type: "base64", media_type: "image/png", data: "BBBB" } }, "in the tool result itself");

  const l = toOllama(history(), "sys");
  assert.deepEqual(l[1].images, ["AAAA"]);
  assert.deepEqual(l.at(-1), { role: "user", content: "The pictures the tools returned:", images: ["BBBB"] });

  // The next request does not send them again: their files are named instead.
  const h = history();
  h.push({ role: "assistant", text: "Yes." });
  compactHistory(h);
  assert.match(h[0].text, /\[pictures sent with this earlier message: chat\/a\.jpg\]$/);
  assert.ok(!h[0].images[0].data);
  assert.ok(!h[2].results[0].result._images);
  assert.ok(!JSON.stringify(toGemini(h)).includes("AAAA") && !JSON.stringify(toGemini(h)).includes("BBBB"));
});

test("look_at shows the assistant shots, portraits, location views and the pictures sent; use_picture makes one a reference", async () => {
  const project = P.newProject("Alley");
  project.shots = B.parseScript("EXT. BOARDWALK - NIGHT\nMILO leans on the Buick.\nMILO: Legal?");
  D.syncEntities(project);
  const config = mergeConfig(null);
  const milo = project.cast.find((c) => c.name === "Milo");
  const look = D.lookTag(D.lookOf(project, config));
  milo.sheets = [{ file: "sheets/milo.png", version: 1, look }]; milo.approvedSheet = "sheets/milo.png";
  project.shots[0].image = { file: "images/s1.png", version: 1 }; project.shots[0].imageTakes = [project.shots[0].image];
  const read = [];
  const app = { project: () => project, config: () => config, save() {}, confirm: async () => true, chatPictures: () => ["chat/a.jpg", "chat/b.jpg"], picture: async (f) => { read.push(f); return { file: f, mime: "image/png", data: "X" }; } };
  const tools = createTools(app);
  const run = async (n, a) => tools.find((t) => t.name === n).run(a);
  const r = await run("look_at", { shots: [1], characters: ["Milo"], pictures: [2] });
  assert.deepEqual(r.looking_at, ["shot 1: MILO leans on the Buick.", "Milo's reference portrait", "picture 2 from the chat"]);
  assert.deepEqual(read, ["images/s1.png", "sheets/milo.png", "chat/b.jpg"]);
  assert.equal(r._images.length, 3);
  await assert.rejects(run("look_at", { pictures: [3] }), /There is no picture 3 in the chat \(2 sent\)/);
  await assert.rejects(run("look_at", {}), /Say what to look at/);

  assert.match((await run("use_picture", { picture: 1, as: "character", name: "milo", note: "his face and the gold chain" })).added, /picture 1 as a reference photo of Milo/);
  assert.deepEqual([milo.refs, milo.refNotes], [["chat/a.jpg"], { "chat/a.jpg": "his face and the gold chain" }]);
  await run("use_picture", { picture: 2, as: "shot", shot: 1, note: "the angle" });
  assert.deepEqual(project.shots[0].refs, [{ file: "chat/b.jpg", note: "the angle" }]);
});

test("panel and phone: a picture uploaded from the phone goes with the message, the model sees it, and the chat shows it", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-pics-"));
  const story = path.join(tmp, "Alley");
  fs.mkdirSync(story);
  const b = await boot(tmp, story, { config: {
    llm: { provider: "ollama" }, tts: { provider: "fake" }, image: { provider: "comfyui", staging: false }, video: { provider: "comfyui" }, score: { provider: "comfyui" }, premiere: { followProject: false },
    remote: { enabled: true, port: 0 },
  } });
  const { S } = b;
  const sent = [];
  b.host.fetch = async (url, init = {}) => {
    if (/\/api\/chat/.test(url)) { sent.push(JSON.parse(init.body)); return response({ message: { role: "assistant", content: "His head is below the roof: it looks right." }, done_reason: "stop", done: true }); }
    return response({ models: [] });
  };
  const call = async (p, { method = "GET", token = "", body } = {}) => (await fetch(`http://127.0.0.1:${S.remote.port}${p}`, { method, headers: { "Content-Type": "application/json", ...(token ? { "X-Remote-Token": token } : {}) }, body: body ? JSON.stringify(body) : undefined })).json();
  try {
    await b.click('[data-action="chooseFolder"]');
    await b.until(() => S.remote.server, "the remote starts");
    const token = (await call("/api/pair", { method: "POST", body: { code: S.remote.server.code().value } })).token;
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]).toString("base64");
    const up = await call("/api/upload", { method: "POST", token, body: { mime: "image/jpeg", data: `data:image/jpeg;base64,${jpg}` } });
    assert.match(up.file, /^chat\/\d{4}-\d{2}-\d{2}_[\w-]+\.jpg$/);
    assert.deepEqual([...fs.readFileSync(path.join(story, up.file))], [0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4], "kept in the story folder");
    assert.deepEqual(await call("/api/ask", { method: "POST", token, body: { text: "Is his head through the roof?", pictures: [up.file, "../secrets.json"] } }), { ok: true });
    await b.until(() => !S.assistant.running && S.assistant.transcript.some((m) => m.kind === "assistant" || m.kind === "error"), "the answer");
    assert.ok(!S.assistant.transcript.some((m) => m.kind === "error"), JSON.stringify(S.assistant.transcript));
    const user = sent[0].messages.find((m) => m.role === "user");
    assert.deepEqual(user.images, [jpg], "the model gets the picture");
    assert.match(user.content, /Is his head through the roof\?\n\n\[picture 1: chat\/[^\]]+\.jpg\]$/);
    const st = await call("/api/state", { token });
    assert.deepEqual(st.assistant.transcript[0].pictures, [up.file], "a file outside chat/ is not taken");
    assert.match(st.assistant.transcript.at(-1).text, /below the roof/);
    // In the panel: the picture with the message.
    await b.click('[data-tab="assistant"]');
    assert.ok(b.doc.querySelector(`.msg.user img.chatpic[data-thumb="${up.file}"]`));
    assert.ok(b.doc.querySelector('[data-action="attachPicture"]'), "a button to add a picture in the panel");
    // A picture alone is a message too.
    sent.length = 0;
    S.chatAttach = [up.file];
    await b.click('[data-action="ask"]');
    await b.until(() => !S.assistant.running && sent.length, "the second answer");
    assert.match(sent[0].messages.filter((m) => m.role === "user").at(-1).content, /^Look at this picture\./);
    assert.deepEqual(S.chatAttach, [], "sent: no longer waiting");
  } finally {
    if (S.remote.server) await S.remote.server.stop();
    b.close();
  }
});

test("the assistant's Markdown is drawn, safely, in the panel and on the phone; it checks its own fixes", () => {
  const { mdLite } = require("../lib/markdown.js");
  assert.equal(mdLite("Sits **on the sidewalk** with the shelves *through* the glass.\n\n1. New still\n2. Video\n- a <b>tag</b> stays text, snake_case too"),
    "<p>Sits <b>on the sidewalk</b> with the shelves <i>through</i> the glass.</p><ol><li>New still</li><li>Video</li></ol><ul><li>a &lt;b&gt;tag&lt;/b&gt; stays text, snake_case too</li></ul>");
  assert.equal(mdLite("one\ntwo"), "<p>one<br/>two</p>");
  const { PAGE } = require("../cep/remote-page.js");
  assert.match(PAGE, /function mdLite\(text\)/);
  assert.doesNotMatch(PAGE, /\/\*MDLITE\*\//);
  const { systemPrompt } = require("../lib/assistant.js");
  assert.match(systemPrompt(P.newProject("x"), mergeConfig(null)), /After you redraw a picture to fix something the user pointed out, look_at the new picture before you answer[^]*Never ask the user to check a picture you can look at yourself/);
});
