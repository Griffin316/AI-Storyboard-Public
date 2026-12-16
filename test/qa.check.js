/* Issues and the check after generation: what is logged, which pictures each concerns, the model that
 * sees, the correction drawn from the faulty picture, and the panel around it. */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { mergeConfig } = require("../lib/config.js");
const { REGISTRY, getProvider } = require("../lib/providers.js");
const B = require("../lib/breakdown.js");
const P = require("../lib/pipeline.js");
const D = require("../lib/design.js");
const U = require("../lib/util.js");
const QA = require("../lib/qa.js");
const { response, mockFetch, memoryIO } = require("./helpers.js");
const { boot, JSDOM } = require("./panel-boot.js");

const SCRIPT = `INT. TOWER - NIGHT
MERLIN reads a spellbook.
MERLIN: Ten letters long!

SHOT: The owl
[who: Owl]
OWL: Hoo.

EXT. FOREST - NIGHT
LINDA walks between the trees.
LINDA: Who's there?`;

const drawn = [];
REGISTRY.image.qafake = async (req) => { drawn.push(req); return { bytes: Uint8Array.from([drawn.length, 7]), ext: "png" }; };

test("issues: which pictures each concerns, the check by a model that sees, and its answer kept on the take", async () => {
  const config = mergeConfig({ llm: { provider: "eyes", providers: { eyes: { model: "text-1" } } }, qa: { always: [{ id: "a1", text: "Hands with six fingers" }] }, image: { provider: "qafake", providers: { qafake: { maxRefImages: 14, usePreviousShot: false } } } });
  const project = P.newProject("Tower");
  project.shots = B.parseScript(SCRIPT);
  D.syncEntities(project);
  const [merlin, owl, linda] = project.shots;
  const own = QA.newIssue("The spellbook is upside down", "shot", merlin.id);
  const beard = QA.newIssue("Merlin's beard is brown: it should be white", "film");
  const glow = QA.newIssue("Everything glows purple", "film");
  const old = { ...QA.newIssue("The owl is grey", "film"), closed: true };
  project.issues = [own, beard, glow, old];
  assert.deepEqual(QA.issuesFor(project, config, merlin).map((i) => i.text), ["The spellbook is upside down", "Merlin's beard is brown: it should be white", "Everything glows purple", "Hands with six fingers"]);
  assert.deepEqual(QA.issuesFor(project, config, owl).map((i) => i.text), ["Everything glows purple", "Hands with six fingers"], "an issue that names Merlin is not looked for where he is not; a closed one is not looked for");
  const x = QA.newIssue("  x  ", "nonsense", "s1");
  assert.deepEqual([x.text, x.scope, x.shot], ["x", "shot", "s1"], "an unknown scope is the shot's");

  // Nothing to check without a picture.
  assert.equal(QA.needsCheck(project, config, merlin), false);
  const io = memoryIO();
  await P.generateShotImage({ project, shot: merlin, config, io, ctx: { log() {} } });
  assert.equal(QA.needsCheck(project, config, merlin), true);

  const asked = [];
  REGISTRY.llm.eyes = async (req, cfg) => { asked.push({ req, cfg }); return JSON.stringify({ checks: [{ n: 2, present: true, where: "his chin", fix: "Make Merlin's beard long and pure white" }, { n: 1, present: false }, { n: 3, present: "no" }, { n: 4, present: false }] }); };
  const r = await QA.inspect({ project, config, shot: merlin, io, ctx: {} });
  assert.deepEqual(r.found.map((f) => [f.issue.text, f.where, f.fix]), [["Merlin's beard is brown: it should be white", "his chin", "Make Merlin's beard long and pure white"]]);
  assert.equal(r.clear.length, 3);
  assert.equal(asked[0].req.system, QA.QA_SYSTEM);
  assert.equal(asked[0].req.json, true);
  assert.deepEqual([...asked[0].req.images[0].bytes], [1, 7], "the picture goes to the model that sees");
  assert.equal(asked[0].req.images[0].mime, "image/png");
  assert.match(asked[0].req.prompt, /THE SHOT: [^]*People in it:\n- Merlin[^]*PROBLEMS TO LOOK FOR:\n1\. The spellbook is upside down\n2\. Merlin's beard is brown/);
  assert.equal(merlin.image.qa.found[0].id, beard.id);
  assert.equal(QA.issueState(merlin, beard), "seen");
  assert.equal(QA.issueState(merlin, own), "clear");
  assert.equal(QA.needsCheck(project, config, merlin), false, "checked against these issues");
  project.issues.push(QA.newIssue("Merlin has no hat", "film"));
  assert.equal(QA.needsCheck(project, config, merlin), true, "a new issue: checked again");

  // Another model for the checks (qa.provider / qa.model).
  const seeing = mergeConfig({ ...config, qa: { ...config.qa, model: "vision-2" } });
  await QA.inspect({ project, config: seeing, shot: merlin, io, ctx: {} });
  assert.equal(asked.at(-1).cfg.model, "vision-2");

  REGISTRY.llm.eyes = async () => "I cannot see images.";
  await assert.rejects(QA.inspect({ project, config, shot: merlin, io, ctx: {} }), /no answer/);
  assert.equal(QA.fixText([{ fix: "Make the beard white" }, { fix: "Remove the second head." }]), "Make the beard white. Remove the second head.");
  assert.equal(QA.fixMode(config), "edit");
  assert.equal(QA.fixMode(mergeConfig({ ...config, image: { ...config.image, providers: { qafake: { maxRefImages: 0 } } } })), "redraw");
});

test("a correction is drawn from the faulty picture with the edit description, and counts as the shot's current picture", async () => {
  const config = mergeConfig({ image: { provider: "qafake", providers: { qafake: { maxRefImages: 14, usePreviousShot: false } } } });
  const project = P.newProject("Tower");
  project.shots = B.parseScript(SCRIPT);
  D.syncEntities(project);
  const shot = project.shots[0];
  const io = memoryIO(), ctx = { log() {} };
  const first = await P.generateShotImage({ project, shot, config, io, ctx });
  const fixed = await P.generateShotImage({ project, shot, config, io, ctx, fix: { file: first.file, text: "Make Merlin's beard long and pure white.", mode: "edit" } });
  const req = drawn.at(-1);
  assert.equal(req.refs[0].file, first.file, "the faulty picture goes first");
  assert.match(req.prompt, /reference image 1 is this very shot as it was drawn: draw it again the same \(the same framing, people, poses, place, colours and light\), changing only this: Make Merlin's beard long and pure white\.$/);
  assert.deepEqual([fixed.fixOf, fixed.fixMode, fixed.version], [first.file, "edit", 2]);
  assert.equal(shot.image, fixed, "the correction is the shot's picture");
  assert.equal(P.imageStatus(project, shot, config), "ok", "and it is current");
  await P.generateShotImage({ project, shot, config, io, ctx, fix: { file: fixed.file, text: "No text on the wall.", mode: "redraw" } });
  assert.ok(!drawn.at(-1).refs.some((r) => r.file === fixed.file));
  assert.match(drawn.at(-1).prompt, / Make sure of this: No text on the wall\.$/);
});

test("text models that see: the picture goes in each API's own form", async () => {
  const pic = [{ bytes: Uint8Array.from([1, 2, 3]), mime: "image/png" }];
  const fetch = mockFetch([
    [":generateContent", () => response({ candidates: [{ content: { parts: [{ text: "g" }] } }] })],
    ["/chat/completions", () => response({ choices: [{ message: { content: "o" } }] })],
    ["/v1/messages", () => response({ content: [{ type: "text", text: "a" }], stop_reason: "end_turn" })],
    ["/api/chat", () => response({ message: { content: "l" }, done: true })],
  ]);
  const ctx = { fetch, secret: async () => "k", log() {} };
  for (const provider of ["gemini", "openai", "anthropic", "ollama"]) await getProvider(mergeConfig({ llm: { provider } }), "llm").run({ prompt: "look", images: pic }, ctx);
  const body = (i) => JSON.parse(fetch.calls.filter((c) => c.init && c.init.body)[i].init.body);
  assert.deepEqual(body(0).contents[0].parts, [{ inline_data: { mime_type: "image/png", data: "AQID" } }, { text: "look" }]);
  assert.deepEqual(body(1).messages.at(-1).content, [{ type: "image_url", image_url: { url: "data:image/png;base64,AQID" } }, { type: "text", text: "look" }]);
  assert.deepEqual(body(2).messages[0].content, [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AQID" } }, { type: "text", text: "look" }]);
  const ol = fetch.calls.filter((c) => /\/api\/chat/.test(c.url)).map((c) => JSON.parse(c.init.body)).at(-1);
  assert.deepEqual([ol.messages.at(-1).content, ol.messages.at(-1).images], ["look", ["AQID"]]);
});

test("panel: Log and fix now corrects the picture and checks it again; an issue for the film is looked for in the shots it concerns; Make film checks before it animates", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-qa-"));
  const story = path.join(tmp, "Tower");
  fs.mkdirSync(story);
  REGISTRY.tts.fake = async () => ({ bytes: U.pcmToWav(new Uint8Array(4800), 24000), ext: "wav" });
  REGISTRY.video.fake = async () => ({ bytes: Uint8Array.from([2]), ext: "mp4" });
  REGISTRY.score.fake = async () => { throw new Error("no score in this test"); };
  const seen = []; // what the model that sees was asked about, and in which picture
  let fixedFiles = new Set();
  REGISTRY.llm.fake = async (req) => {
    if (req.system !== QA.QA_SYSTEM) return "{}";
    const problems = (req.prompt.split("PROBLEMS TO LOOK FOR:\n")[1] || "").split("\n").filter(Boolean);
    const picture = [...req.images[0].bytes].join(",");
    seen.push({ picture, problems });
    // A corrected picture is clear; the first pictures show every problem.
    const corrected = fixedFiles.has(picture);
    return JSON.stringify({ checks: problems.map((p, i) => ({ n: i + 1, present: !corrected, where: "in the middle", fix: `Fix: ${p.replace(/^\d+\. /, "")}` })) });
  };
  REGISTRY.image.qafake = async (req) => {
    drawn.push(req);
    const bytes = Uint8Array.from([drawn.length % 250, 9]);
    if (/changing only this/.test(req.prompt)) fixedFiles.add([...bytes].join(","));
    return { bytes, ext: "png" };
  };
  const b = await boot(tmp, story, { config: {
    llm: { provider: "fake" }, tts: { provider: "fake" }, image: { provider: "qafake", staging: false, providers: { qafake: { maxRefImages: 14 } } },
    video: { provider: "fake", defaultMode: "motion", providers: { fake: { minSeconds: 2, maxSeconds: 10 } } }, score: { provider: "fake" }, premiere: { followProject: false }, film: { order: "steps" },
  } });
  const { S, doc, click } = b;
  const logs = () => S.logs.map((l) => l.msg).join("\n");
  try {
    await click('[data-action="chooseFolder"]');
    await click('[data-tab="script"]');
    b.type('[data-bind="project.script"]', SCRIPT);
    await click('[data-action="breakdown"][data-method="rules"]');
    const [merlin, owl, linda] = S.project.shots;
    await click('[data-tab="shots"]');
    await click(`[data-action="genImage"][data-shot="${merlin.id}"]`);
    const firstTake = merlin.image.file;

    // The Issues box of the shot (the first shot is open).
    const box = doc.querySelector(`[data-bind="issue.${merlin.id}.text"]`);
    assert.ok(box, "an Issues box on the shot");
    b.type(`[data-bind="issue.${merlin.id}.text"]`, "Merlin's beard is brown");
    await click(`[data-action="logFixIssue"][data-shot="${merlin.id}"]`);
    assert.equal(S.errors.get("check"), undefined, logs());
    assert.deepEqual(S.project.issues.map((i) => [i.text, i.scope, i.shot]), [["Merlin's beard is brown", "shot", merlin.id]]);
    assert.notEqual(merlin.image.file, firstTake, "a correction was drawn");
    assert.equal(merlin.image.fixOf, firstTake);
    assert.equal(merlin.image.fix, "Fix: Merlin's beard is brown.");
    assert.equal(drawn.at(-1).refs[0].file, firstTake, "edited from the faulty picture");
    assert.equal(seen.length, 2, "looked at, corrected, looked at again");
    assert.equal(QA.issueState(merlin, S.project.issues[0]), "clear");
    assert.match(logs(), /Shot 1 shows “Merlin's beard is brown” \(in the middle\)\. Editing the picture: Fix: Merlin's beard is brown\.[^]*Shot 1: the correction is clear of the logged issues/);
    assert.match(doc.querySelector(`[data-card="${merlin.id}"]`).textContent, /Merlin's beard is brown\s*· this shot\s*not in this picture/);

    // An issue for the whole film that names Linda: only Linda's shot is checked for it.
    b.type(`[data-bind="issue.${merlin.id}.text"]`, "Linda's coat is the wrong colour");
    const scope = doc.querySelector(`[data-bind="issue.${merlin.id}.scope"]`);
    scope.value = "film"; scope.dispatchEvent(new b.win.Event("change", { bubbles: true }));
    await click(`[data-action="logIssue"][data-shot="${merlin.id}"]`);
    assert.equal(S.project.issues[1].scope, "film");
    assert.deepEqual(QA.issuesFor(S.project, S.config, linda).map((i) => i.text), ["Linda's coat is the wrong colour"]);
    assert.deepEqual(QA.issuesFor(S.project, S.config, owl), []);

    // Make film: the pictures are checked (and corrected) before they are animated.
    seen.length = 0;
    await click('[data-action="makeFilm"]');
    assert.equal(S.errors.get("film"), undefined, logs());
    const lindaLooks = seen.filter((x) => x.problems.some((p) => /Linda/.test(p)));
    assert.equal(lindaLooks.length, 2, "Linda's picture: looked at, corrected, looked at again");
    assert.ok(linda.image.fixOf, "Linda's picture was corrected");
    assert.equal(linda.video.fromImage, linda.image.file, "the video is made from the corrected picture");
    assert.ok(!seen.some((x) => x.problems.length === 0));
    assert.ok(S.film === null || !S.jobs.has("film"));
    assert.match(logs(), /Checked 1 picture for logged issues: 1 correction drawn/);

    // Closing an issue: no longer looked for.
    await click('[data-tab="shots"]');
    if (!doc.querySelector(`[data-bind="issue.${linda.id}.text"]`)) await click(`[data-action="toggleShot"][data-shot="${linda.id}"]`);
    assert.match(doc.querySelector(`[data-card="${linda.id}"]`).textContent, /Linda's coat is the wrong colour\s*· the whole film\s*not in this picture/);
    await click(`[data-action="closeIssue"][data-issue="${S.project.issues[1].id}"]`);
    assert.equal(S.project.issues[1].closed, true);
    assert.deepEqual(QA.issuesFor(S.project, S.config, linda), []);
  } finally { b.close(); }
});
