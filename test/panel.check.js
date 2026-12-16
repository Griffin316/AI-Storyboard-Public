/* Boots the real panel (index.html + main.js) in jsdom against the behavioural fakes of UXP and
 * Premiere, then works through the whole production flow by clicking the UI.
 * Needs jsdom (npm install, or JSDOM_PATH pointing at a folder whose node_modules has it). */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { REGISTRY } = require("../lib/providers.js");
const U = require("../lib/util.js");
const { fakeUxp, fakePremiere, installHosts } = require("./fake-hosts.js");

let JSDOM = null;
try {
  ({ JSDOM } = require(require.resolve("jsdom", { paths: [process.env.JSDOM_PATH, path.join(__dirname, ".."), path.join(__dirname, "../..")].filter(Boolean) })));
} catch { /* skipped below */ }

test("panel: plan → voice → design → takes → edit in Premiere → read cut → fill, with menus, toolbar panel, stop and resume", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const uxp = fakeUxp();
  const { files, secrets } = uxp;
  const durations = (p) => {
    const d = files.get(p);
    if (/\.wav$/.test(p)) return U.wavDuration(d);
    return (d && d[0]) / 24 || 5; // fake videos store their frame count in byte 0
  };
  const premiere = fakePremiere({ mediaDuration: durations });

  const imageReqs = [];
  let imgN = 0;
  REGISTRY.tts.fake = async (req) => ({ bytes: U.pcmToWav(new Uint8Array(Math.round(req.text.length / 10 * 24000) * 2), 24000), ext: "wav" });
  REGISTRY.image.fake = async (req) => { imageReqs.push(req); return { bytes: Uint8Array.from([++imgN]), ext: "png" }; };
  REGISTRY.video.fake = async (req) => ({ bytes: Uint8Array.from([req.frames]), ext: "mp4" });
  REGISTRY.video.slow = async (req, cfg, ctx) => { for (;;) { ctx.cancel.check(); ctx.onProgress("rendering… 1s"); await U.sleep(5); } };
  files.set("/data/config.json", JSON.stringify({
    tts: { provider: "fake" },
    image: { provider: "fake", locationRefs: "always", staging: false, providers: { fake: { maxRefImages: 14, useCharacterRefs: true } } },
    video: { provider: "fake", providers: { fake: { minSeconds: 2, maxSeconds: 10 }, slow: { minSeconds: 2, maxSeconds: 10 } } },
  }));

  const restore = installHosts(uxp, premiere);
  const html = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8").replace(/<script[^>]*><\/script>/, "");
  const { window } = new JSDOM(html, { url: "http://localhost/" });
  for (const k of ["document", "localStorage", "window"]) global[k] = window[k] || window;
  global.fetch = async () => { throw new Error("no network in tests"); };
  try {
    for (const f of ["../main.js", "../lib/premiere.js"]) delete require.cache[path.join(__dirname, f)];
    require(path.join(__dirname, "../main.js"));
    const doc = window.document;
    const app = globalThis.aiStoryboard;
    const S = app.S;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const idle = async () => { for (let i = 0; i < 400; i++) { await sleep(10); if (!S.jobs.size && i > 3) return; } throw new Error("jobs never finished"); };
    const q = (sel, root = doc) => root.querySelector(sel);
    const click = async (sel, root = doc) => {
      const el = q(sel, root);
      assert.ok(el, `element ${sel} exists`);
      el.click();
      await idle();
    };
    const text = (root = doc.getElementById("app")) => root.textContent;
    const logText = () => S.logs.map((l) => l.msg).join("\n");
    const noErrors = () => assert.doesNotMatch(logText(), /✖/, logText());
    const type = (el, value) => { el.value = value; el.dispatchEvent(new window.Event("input", { bubbles: true })); };
    const shot = (i) => S.project.shots[i];
    await idle();

    /* --- host integration: entry points registered once, synchronously --- */
    assert.equal(uxp.registered.calls, 1);
    assert.deepEqual(Object.keys(uxp.registered.panels), ["aiStoryboard", "aiStoryboardToolbar"]);
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../manifest.json"), "utf8"));
    const declared = manifest.entrypoints.filter((e) => e.type === "command").map((e) => e.id);
    assert.deepEqual(Object.keys(uxp.registered.commands), declared, "every manifest command has a handler, and vice versa");
    assert.deepEqual(manifest.entrypoints.filter((e) => e.type === "panel").map((e) => e.id), Object.keys(uxp.registered.panels));
    assert.deepEqual(uxp.registered.panels.aiStoryboard.menuItems.filter((m) => m !== "-").map((m) => m.id), declared, "panel menu mirrors the commands");
    const strip = doc.createElement("div");
    doc.body.appendChild(strip);
    uxp.registered.panels.aiStoryboardToolbar.show(strip);
    assert.match(text(strip), /Voices.*Images.*Video.*Sync.*Read cut/s, "toolbar panel renders the pipeline buttons");

    /* --- 1. PLAN --- */
    await click('[data-action="chooseFolder"]');
    type(q('[data-bind="project.script"]'), "INT. TOWER - NIGHT\nMERLIN reads.\nMERLIN: Hello there.\n> And so it began.\nSHOT: Forest\n[where: Forest]\nTrees sway.\nSHOT: River\n[where: Forest]\nWater flows.");
    await click('[data-action="breakdown"][data-method="rules"]');
    assert.equal(doc.querySelector('[data-tab="shots"]').textContent, "Shots3", "tab shows the shot count");
    assert.equal(q('[data-bind$=".characters"]').value, "Merlin");
    assert.equal(q('[data-bind$=".location"]').value, "Tower");
    assert.match(text(), /No reference picture yet for Merlin, Tower/);
    assert.equal(doc.querySelectorAll(".row-card").length, 2, "other shots are collapsed rows");

    uxp.registered.commands.syncAnimatic(); // Window > UXP Plugins > AI Storyboard > Sync Animatic
    await idle();
    noErrors();
    assert.deepEqual(premiere.track("V1").map((c) => [c.start, c.end]), [[0, 5], [5, 10], [10, 15]]);
    assert.equal(premiere.state.active.name, "proj – Animatic v1");
    assert.deepEqual(premiere.state.active.settings, { w: 1280, h: 704, fps: 24 });

    /* --- 2. VOICE (from the toolbar panel) --- */
    await click('[data-action="batchTts"]', strip);
    assert.equal(shot(0).lines.filter((l) => l.audio).length, 2);
    await click('[data-action="syncAnimatic"]', strip);
    assert.equal(premiere.state.active.name, "proj – Animatic v2");
    assert.deepEqual(premiere.track("A2").map((c) => [c.start, c.end]), [[0.25, 1.45], [1.65, 3.25]]);
    await click('[data-action="preview"]');
    assert.deepEqual(premiere.state.monitor, [`/proj/${shot(0).lines[0].audio.file}`], "▶ plays the voice in the Source Monitor");

    /* --- 3. DESIGN --- */
    await click('[data-tab="cast"]');
    await click('[data-action="genMissingSheets"][data-list="cast"]');
    const sheet = S.project.cast[0].approvedSheet;
    assert.match(sheet, /^sheets\/char_merlin_\w{4}_v1\.png$/);
    assert.equal(q(`img[data-thumb="${sheet}"]`).src, `file:///proj/${sheet}`, "previews load straight from disk");
    await click('[data-tab="locations"]');
    await click('[data-action="genMissingSheets"][data-list="locations"]');

    /* --- 4. TAKES --- */
    await click('[data-tab="shots"]');
    assert.doesNotMatch(text(), /No reference picture yet/);
    await click(`[data-action="genImage"][data-shot="${shot(0).id}"][data-takes="3"]`);
    assert.deepEqual(shot(0).imageTakes.map((t) => t.version), [1, 2, 3]);
    assert.deepEqual(imageReqs.at(-1).refs.map((r) => r.name), ["Merlin", "Tower"]);
    assert.equal(doc.querySelectorAll(".take").length, 3, "take strip shown");
    await click(`[data-action="useTake"][data-file="${shot(0).imageTakes[0].file}"]`);
    assert.equal(shot(0).image.version, 1, "picked take 1");
    await click(`[data-action="animate"][data-shot="${shot(0).id}"]`);
    assert.equal(shot(0).video.fromImage, shot(0).imageTakes[0].file, "video made from the chosen take");
    await click(`[data-action="useTake"][data-file="${shot(0).imageTakes[2].file}"]`);
    assert.match(text(), /Video v1 \(image changed\)/, "video flagged when the image take changes");
    await click(`[data-action="useTake"][data-file="${shot(0).imageTakes[0].file}"]`);
    noErrors();

    /* --- 5. Timeline selection drives the panel; right-click menu --- */
    premiere.select((name) => name === path.basename(shot(1).card.file));
    await sleep(250);
    assert.deepEqual(S.selection, [shot(1).id]);
    assert.match(text(q(".selbar")), /Timeline: #2 Forest/);
    assert.match(text(strip), /#2 Forest/);
    assert.match(text(q(".toolbar-main")), /Images1/, "toolbar counts only the selected shot");
    await click('[data-action="batchImage"]');
    assert.ok(shot(1).image && !shot(2).image, "toolbar acted on the selection only");
    premiere.select(() => false);
    await sleep(250);
    assert.equal(q(".selbar"), null);

    q(`[data-card="${shot(2).id}"]`).dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, clientX: 50, clientY: 60 }));
    await sleep(30);
    const items = [...doc.querySelectorAll(".ctxitem")].map((e) => e.textContent);
    assert.deepEqual(items.slice(0, 5), ["Make this shot (voices, image, video)", "Make scene 2 (2 shots)", "Generate image", "3 image takes", "Go to shot in timeline"]);
    await click('.ctxitem[data-action="duplicateShot"]');
    assert.equal(q(".ctxmenu"), null, "menu closes");
    assert.deepEqual(S.project.shots.map((s) => s.title), ["MERLIN reads.", "Forest", "River", "River (copy)"]);
    await click(`[data-action="menu"][data-menu="shot:${shot(3).id}"]`); // the ⋯ button opens the same menu
    await click('.ctxitem[data-action="delShot"]');
    assert.equal(S.project.shots.length, 3);

    /* --- 6. EDIT in Premiere, READ the cut, FILL in place --- */
    await click('[data-action="syncAnimatic"]');
    const seq = premiere.state.active;
    assert.equal(seq.name, "proj – Animatic v3");
    const v1 = premiere.entries("V1");
    assert.deepEqual(v1.map((e) => e.clip.name.replace(/S\d+_\w{4}_/, "")), ["vid_v1.mp4", "img_v1.png", "card_v1.png"]);
    Object.assign(v1[0], { start: 0, end: 4 }); // trim Tower to 4 s
    Object.assign(v1[1], { start: 4, end: 10 }); // extend Forest to 6 s
    v1.length = 2; // delete River
    const a2 = premiere.entries("A2");
    Object.assign(a2[0], { start: 0.5, end: 1.7 });
    a2.length = 1; // delete the narration
    seq.audio[2].push({ clip: { name: "music.wav", __path: "/m/music.wav", getMediaFilePath: async () => "/m/music.wav" }, start: 0, end: 10 });

    await click('[data-action="readCut"]', strip);
    noErrors();
    assert.match(logText(), /Locked to “proj – Animatic v3”: 2 shot\(s\), 1 voice clip\(s\); not in the cut: River; 1 line\(s\) removed in the cut/);
    assert.match(text(), /Locked to “proj – Animatic v3”/);
    assert.deepEqual([shot(0).cut.duration, shot(1).cut.duration, shot(2).cutMissing], [4, 6, true]);
    assert.match(text(), /removed in the cut/);
    assert.match(text(), /Video v1 \(too short for the shot\)|Video v1/, "status reflects the cut");

    if (!q(`[data-action="animate"][data-shot="${shot(1).id}"]`)) await click(`[data-action="toggleShot"][data-shot="${shot(1).id}"]`);
    await click(`[data-action="animate"][data-shot="${shot(1).id}"]`);
    assert.equal(shot(1).video.frames, 153, "Forest rendered to the 6 s cut, and two frames more for the ones left off its end (on the model's 8n+1 grid)");
    assert.match(text(q(".toolbar-main")), /Fill cut1/);
    await click('[data-action="fillCut"]');
    noErrors();
    assert.equal(premiere.state.sequences.length, 3, "filled in place, no new sequence");
    assert.deepEqual(premiere.track("V1").map((c) => [c.name.replace(/S\d+_\w{4}_/, ""), c.start, c.end]), [["vid_v1.mp4", 0, 4], ["vid_v1.mp4", 4, 10]]);
    assert.deepEqual(premiere.track("A3"), [{ name: "music.wav", start: 0, end: 10 }]);
    assert.deepEqual(premiere.track("A2").map((c) => [c.start, c.end]), [[0.5, 1.7]]);
    assert.match(text(), /up to date/);

    /* --- 7. STOP and RESUME --- */
    S.config.video.provider = "slow";
    q(`[data-action="animate"][data-shot="${shot(1).id}"]`).click();
    await sleep(60);
    assert.match(text(), /rendering… 1s/, "live progress");
    assert.ok(q(`[data-action="stopJob"][data-key="vid:${shot(1).id}"]`), "the button became Stop");
    await click('[data-action="abort"]');
    assert.match(logText(), /■ Stopped: Video: Forest/);
    assert.equal(P_takes(shot(1), "video"), 1, "no take from the cancelled render");
    S.config.video.provider = "fake";

    S.project.pendingJobs = [{ id: "job_x", kind: "video", shotId: shot(1).id, promptId: "p9", at: 1, meta: { version: 2, mode: "motion", seed: 5, frames: 145, fps: 24, duration: 145 / 24, width: 1280, height: 704, fromImage: shot(1).image.file, speechKey: "", prefix: "S002_resumed_vid_v2", prompt: "x" } }];
    await sleep(800); // let the autosave land
    files.set("/proj/storyboard.json", JSON.stringify(S.project));
    await click('[data-action="chooseFolder"]'); // reopen the project, as after a restart
    assert.match(logText(), /Resuming 1 unfinished render/);
    assert.deepEqual(S.project.shots[1].videoTakes.map((t) => t.version), [1, 2]);
    assert.deepEqual(S.project.pendingJobs, []);

    /* --- 8. Breakdown never silently replaces shots that have media --- */
    await click('[data-tab="script"]');
    const bd = q('[data-action="breakdown"][data-method="rules"]');
    bd.click();
    await sleep(30);
    assert.match(bd.textContent, /Replace 3 shots and detach their media\?/);
    assert.equal(S.project.shots.length, 3);
    assert.ok(S.project.shots[0].video, "nothing was replaced");

    /* --- 9. ASSISTANT: command → tools → approval → undo --- */
    secrets.set("aistoryboard.GEMINI_API_KEY", "test-key");
    let turn = 0;
    const llm = [];
    global.fetch = async (url, init) => {
      llm.push(JSON.parse(init.body));
      const parts = ++turn === 1
        ? [{ functionCall: { name: "update_entity", args: { kind: "character", name: "Merlin", description: "wizard with a long silver beard" } } },
           { functionCall: { name: "generate_images", args: { shots: [1], takes: 2 } } }]
        : [{ text: "Updated Merlin and made two new takes of shot 1." }];
      const body = JSON.stringify({ candidates: [{ content: { role: "model", parts } }] });
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => JSON.parse(body), text: async () => body };
    };
    const cmd = doc.getElementById("assistant-input");
    type(cmd, "Give Merlin a silver beard and make two more takes of shot 1");
    cmd.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await sleep(150);
    assert.match(text(), /Generate 2 image\(s\) with fake\?/, "approval card shown");
    const before = S.project.shots[0].imageTakes.length;
    await click('[data-action="approve"][data-ok="1"]');
    for (let i = 0; i < 100 && S.assistant.running; i++) await sleep(20);
    assert.match(text(), /Updated Merlin and made two new takes of shot 1\./);
    assert.equal(S.project.shots[0].imageTakes.length, before + 2);
    assert.match(llm[0].systemInstruction.parts[0].text, /none are selected right now/);
    await click('[data-action="undoAssistant"]');
    assert.equal(S.project.cast[0].description, "", "undo restores the project");

    /* --- 10. Self-test writes diagnostics.json --- */
    await click('[data-tab="settings"]');
    assert.match(text(), /premierepro 27\.0\.0 · UXP uxp-9\.4\.0/);
    q('[data-action="selfTest"]').click();
    for (let i = 0; i < 500 && !files.has("/proj/diagnostics.json"); i++) await sleep(10);
    await idle();
    const report = JSON.parse(files.get("/proj/diagnostics.json"));
    assert.deepEqual(report.steps.filter((s) => !s.ok), []);
    assert.ok(report.steps.length >= 14);
    assert.equal(report.host.version, "27.0.0");
    assert.match(logText(), /Self-test: all \d+ steps passed/);

    await click('[data-tab="settings"]');
    type(doc.getElementById("secret-GEMINI_API_KEY"), "abc");
    await click('[data-action="saveSecret"][data-name="GEMINI_API_KEY"]');
    assert.equal(secrets.get("aistoryboard.GEMINI_API_KEY"), "abc");
    assert.ok(![...files.values()].some((v) => typeof v === "string" && v.includes("abc")), "key never written to disk");
  } finally {
    restore();
    window.close();
  }
});

function P_takes(shot, kind) {
  return (shot[`${kind}Takes`] || []).length;
}
