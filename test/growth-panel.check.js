/* From an idea to a Short, in the panel as the CEP extension runs it: ideas on the Script tab, the
 * script of the one picked, a clip before the film at render time, the vertical Short built, rendered
 * and uploaded, and words for a music cue. Premiere is the ExtendScript fake, Google the fake server. */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { REGISTRY } = require("../lib/providers.js");
const U = require("../lib/util.js");
const Ideas = require("../lib/ideas.js");
const Shorts = require("../lib/shorts.js");
const Score = require("../lib/score.js");
const { response } = require("./helpers.js");
const { fakeGoogle } = require("./fake-google.js");
const { boot, JSDOM } = require("./panel-boot.js");

const SCRIPT = "INT. TOWER - NIGHT\nMERLIN, an old wizard with a long white beard, stares at an empty wand stand.\nMERLIN: Where is it?\n\nSHOT: The search\nHe throws books about.\n\nSHOT: The beard\nThe wand pokes out of his beard.\nMERLIN: Oh.";
const IDEAS = { ideas: [
  { title: "The Wizard Who Lost His Wand", logline: "An old wizard tears his tower apart for his wand. It was in his beard all along.", hook: "A wizard screams at an empty wand stand.", why: "Short fantasy comedies are being watched.", keywords: ["funny wizard", "lost wand"], thumbnail: "A wizard's shocked face beside an empty stand.", short: "The beard reveal." },
  { title: "Owl Court", logline: "An owl judges a mouse. The mouse wins on a technicality.", hook: "A gavel the size of an acorn.", why: "", keywords: ["owl comedy"], thumbnail: "", short: "" },
] };

test("from an idea to the Short: ideas, the script, a clip before the film, the vertical cut and its upload, and a song", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-grow-"));
  const story = path.join(tmp, "New Film");
  fs.mkdirSync(story);
  const app = path.join(tmp, "Adobe Premiere Pro 2025");
  const presets = path.join(app, "MediaIO", "systempresets", "4E49434B_48323634");
  fs.mkdirSync(presets, { recursive: true });
  for (const n of ["YouTube 2160p 4K Ultra HD", "Match Source - Adaptive High Bitrate"]) fs.writeFileSync(path.join(presets, `${n}.epr`), "<PremiereData/>");
  const stinger = path.join(tmp, "stinger.mp4");
  fs.writeFileSync(stinger, "stinger");
  // A channel is connected already (the sign-in is kept with the API keys).
  fs.mkdirSync(path.join(tmp, "config"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "config", "secrets.json"), JSON.stringify({ YOUTUBE_CLIENT_SECRET: "secret-1", YOUTUBE_REFRESH_TOKEN: "1//refresh-abc" }));

  const asked = [];
  REGISTRY.llm.fake = async (req) => {
    asked.push(req);
    if (req.system === Ideas.IDEAS_SYSTEM) return JSON.stringify(IDEAS);
    if (req.system === Ideas.SCRIPT_SYSTEM) return SCRIPT;
    if (req.system === Shorts.SHORT_SYSTEM) {
      // A second Short is a different moment; notes revise the cut.
      if (/OTHER SHORTS ALREADY CUT/.test(req.prompt)) return JSON.stringify({ shots: [1], caption: "A wizard without his wand", title: "No wand, no magic" });
      if (/THE DIRECTOR'S NOTES ON IT: start on the beard/.test(req.prompt)) return JSON.stringify({ shots: [3], caption: "Oh.", title: "Where was it all along?" });
      return JSON.stringify({ shots: [2, 3], caption: "It was there all along", title: "Where is the wand?" });
    }
    if (req.system === Score.LYRICS_SYSTEM) return JSON.stringify({ lyrics: "[Verse]\nEverything I look for\nIs closer than I know", voice: "dry male tenor, half spoken" });
    return "{}";
  };
  REGISTRY.tts.fake = async () => ({ bytes: U.pcmToWav(new Uint8Array(4800), 24000), ext: "wav" });
  REGISTRY.image.fake = async () => ({ bytes: Uint8Array.from([1, 2, 3]), ext: "png" });
  REGISTRY.video.fake = async () => ({ bytes: Uint8Array.from([2]), ext: "mp4" });
  REGISTRY.score.fake = async () => { throw new Error("no score in this test"); };

  const exported = [];
  const mediaInfo = (p) => (/stinger/.test(p) ? { duration: 3, width: 1920, height: 1080, fps: 24 } : /\.wav$/.test(p) ? { duration: 1 } : /\.mp4$/.test(p) ? { duration: 5, width: 1280, height: 704, fps: 24 } : { width: 1280, height: 704 });
  const b = await boot(tmp, story, {
    premiere: { appPath: app, mediaInfo, onExport: (out, preset, seq) => { exported.push({ out, preset: path.basename(preset, ".epr"), seq: seq.name, size: [seq.settings.w, seq.settings.h], v1: seq.videoTracks[0].clips.map((c) => c.name), v2: seq.videoTracks[1].clips.map((c) => c.name) }); fs.writeFileSync(out, Buffer.alloc(300000, exported.length)); } },
    config: {
      llm: { provider: "fake" }, tts: { provider: "fake" }, score: { provider: "fake" }, image: { provider: "fake", staging: false, providers: { fake: { maxRefImages: 14 } } },
      video: { provider: "fake", defaultMode: "motion", providers: { fake: { minSeconds: 2, maxSeconds: 10 } } }, premiere: { followProject: false },
      publish: { youtube: { clientId: "client-1.apps.googleusercontent.com", channel: { id: "UC123", title: "Example Films" } } },
    },
  });
  const { S, doc, click, type, card, until } = b;
  const google = fakeGoogle();
  const other = [];
  b.host.fetch = async (url, init) => {
    if (/googleapis\.com\/youtube\/v3\/videos\?/.test(url)) { other.push(url); return response({ items: [{ snippet: { title: "Short Film: The Last Train", channelTitle: "Tiny Films" }, statistics: { viewCount: "88000" } }] }); }
    if (/suggestqueries/.test(url)) { other.push(url); return response(JSON.stringify(["wizard comedy", ["wizard comedy", "wizard comedy short film"]])); }
    return google.fetch(url, init);
  };
  const logs = () => S.logs.map((l) => l.msg).join("\n");
  const change = (sel, value) => { const el = doc.querySelector(sel); assert.ok(el, `element ${sel} exists`); if (el.type === "checkbox") el.checked = value; else el.value = value; el.dispatchEvent(new b.win.Event("change", { bubbles: true })); };
  try {
    await click('[data-action="chooseFolder"]');
    assert.equal(S.yt.token, true);

    /* ---- Ideas: before there is a script ---- */
    await click('[data-tab="script"]');
    let ideas = card("Ideas");
    assert.match(ideas.textContent, /Looks first at what is popular on YouTube now \(US, Film & Animation\) and at what people search for about your topic\./);
    assert.ok(ideas.querySelector('[data-action="findIdeas"]').classList.contains("primary"), "with no script yet, this is where to start");
    type('[data-bind="ui.ideaBrief"]', "wizard comedy");
    change('[data-bind="cfg.ideas.seconds"]', "45");
    await click('[data-action="findIdeas"]');
    assert.equal(S.errors.get("ideas"), undefined, logs());
    assert.equal(other.length, 28, "YouTube's chart, and its search box for the topic and the topic with each letter");
    assert.match(other[0], /chart=mostPopular&maxResults=50&regionCode=US&videoCategoryId=1/);
    assert.ok(other.slice(1).every((u) => /suggestqueries\.google\.com[^]*ds=yt&q=wizard%20comedy(%20[a-z])?$/.test(u)));
    const ideaAsk = asked.find((r) => r.system === Ideas.IDEAS_SYSTEM);
    assert.match(ideaAsk.prompt, /ASKS FOR: wizard comedy\n\nLENGTH OF THE FILM: about 45 seconds[^]*CHANNEL: Example Films[^]*- Short Film: The Last Train \| Tiny Films \| 88K[^]*- wizard comedy short film/);
    ideas = card("Ideas");
    assert.deepEqual([...ideas.querySelectorAll(".idea b.grow")].map((x) => x.textContent), ["The Wizard Who Lost His Wand", "Owl Court"]);
    assert.match(ideas.textContent, /Five ideas for “wizard comedy”, drawn from what is popular on YouTube now and what people search for/);
    assert.match(ideas.querySelector(".idea").textContent, /First seconds: A wizard screams[^]*Why now: Short fantasy comedies[^]*Its Short: The beard reveal\.[^]*Searches: funny wizard · lost wand/);
    assert.ok(/2 ideas, from 1 videos that are popular on YouTube now and 1 things people search for/.test(logs()));

    /* ---- The one picked: its script, its title, and what the Publish tab can already know ---- */
    await click('.idea [data-action="useIdea"][data-i="0"]');
    assert.equal(S.errors.get("ideascript"), undefined, logs());
    assert.equal(S.project.title, "The Wizard Who Lost His Wand");
    assert.equal(doc.querySelector('[data-bind="project.script"]').value, SCRIPT);
    assert.equal(S.project.publish.thumbConcept, "A wizard's shocked face beside an empty stand.");
    assert.match(asked.find((r) => r.system === Ideas.SCRIPT_SYSTEM).prompt, /LENGTH: about 45 seconds/);
    assert.ok(card("Ideas").querySelector(".idea.on"), "the idea in use is marked");
    // Another idea would write over the script: it asks first.
    const second = card("Ideas").querySelector('[data-action="useIdea"][data-i="1"]');
    second.click();
    await b.idle();
    assert.match(second.textContent, /Replace the script\? Click again/);
    assert.equal(S.project.title, "The Wizard Who Lost His Wand");

    await click('[data-action="breakdown"][data-method="rules"]');
    assert.equal(S.project.shots.length, 3);
    await click('[data-action="batchTts"]');
    await click('[data-action="syncAnimatic"]');
    const film = b.premiere.project.activeSequence;
    assert.equal(film.name, "The Wizard Who Lost His Wand – Animatic v1");

    /* ---- A clip before the film, at render time ---- */
    await click('[data-tab="publish"]');
    assert.match(card("Video").querySelector(".intro").textContent, /Before the film\s*nothing/);
    b.win.cep.fs.showOpenDialogEx = () => ({ err: 0, data: [stinger] });
    await click('[data-action="addIntro"]');
    assert.deepEqual(S.config.publish.render.intro, [stinger]);
    assert.equal(card("Video").querySelector(".intro .chip").textContent.trim(), "stinger.mp4");
    await click('[data-action="renderFilm"]');
    assert.equal(S.errors.get("render"), undefined, logs());
    assert.deepEqual({ seq: exported[0].seq, preset: exported[0].preset, first: exported[0].v1[0], clips: exported[0].v1.length }, { seq: "The Wizard Who Lost His Wand – Animatic v1 + intro", preset: "YouTube 2160p 4K Ultra HD", first: "stinger.mp4", clips: 4 });
    assert.deepEqual(b.premiere.track("V1", film).length, 3, "the film's own sequence has no stinger in it");
    assert.equal(b.premiere.project.activeSequence, film);
    assert.equal(S.project.publish.render.intro, 1);
    assert.match(card("Video").textContent, /v1 · 1 MB[^]*with intro/);
    assert.ok(/with the clip before it/.test(logs()));
    // Taken off again: the next render is the film alone.
    await click('[data-action="delIntro"][data-i="0"]');
    assert.deepEqual(S.config.publish.render.intro, []);

    /* ---- The Short ---- */
    let short = card("Short");
    assert.match(short.textContent, /No shots chosen yet/);
    assert.equal(short.querySelector('[data-action="uploadShort"]'), null, "nothing to upload before it is made");
    await click('[data-action="pickShort"]');
    assert.equal(S.errors.get("shortpick"), undefined, logs());
    short = card("Short");
    assert.equal(short.querySelector('[data-bind="short.shots"]').value, "2-3");
    assert.equal(short.querySelector('[data-bind="short.caption"]').value, "It was there all along");
    assert.match(short.textContent, /2 shot\(s\), \d+ seconds\./);
    // The numbers are the user's to change.
    change('[data-bind="short.shots"]', "1-3");
    assert.equal(Shorts.shotsOf(S.project).length, 3);
    change('[data-bind="short.shots"]', "2, 3");

    await click('[data-action="makeShort"]');
    assert.equal(S.errors.get("short"), undefined, logs());
    const seq = b.premiere.project.activeSequence;
    assert.equal(seq.name, "The Wizard Who Lost His Wand – Short v1");
    assert.deepEqual([seq.settings.w, seq.settings.h], [1080, 1920]);
    const v1 = b.premiere.track("V1", seq), v2 = b.premiere.track("V2", seq);
    const total = Shorts.lengthOf(S.project, S.config);
    assert.deepEqual(v1.map((c) => [c.name, c.start, c.end]), [["short_background_v1.png", 0, +total.toFixed(2)]], "the background lies under the whole Short");
    assert.equal(v2.length, 2, "the two shots, on the track above it");
    assert.deepEqual([v2[0].start, v2[1].end], [0, +total.toFixed(2)]);
    assert.ok(b.premiere.track("A2", seq).length >= 1, "with their voices");
    assert.deepEqual(seq.markerList, [], "no shot markers in a Short");
    assert.deepEqual({ seq: exported[1].seq, preset: exported[1].preset, size: exported[1].size }, { seq: seq.name, preset: "Match Source - Adaptive High Bitrate", size: [1080, 1920] });
    assert.equal(Shorts.ensureShort(S.project).render.file, "publish/The Wizard Who Lost His Wand Short v1.mp4");
    assert.ok(fs.existsSync(path.join(story, "publish", "short_background_v1.png")));
    assert.equal(S.project.publish.render.file, "publish/The Wizard Who Lost His Wand v1.mp4", "the film's own render is still the film's");
    assert.equal(b.premiere.track("V1", film).length, 3, "and its sequence was not touched");

    // The Short's sequence is the one that is open now: rendering the film says so instead of rendering the wrong thing.
    await click('[data-action="renderFilm"]');
    assert.match(S.errors.get("render"), /The vertical sequence “The Wizard Who Lost His Wand – Short v1” is open\. Open the film's sequence/);
    assert.equal(exported.length, 2);
    // And the other way round.
    b.premiere.project.activeSequence = film;
    await click('[data-action="renderShort"]');
    assert.match(S.errors.get("short"), /is open, and it is not the Short/);
    b.premiere.project.activeSequence = seq;

    /* ---- Uploaded as a Short: its own title, the caption, the way to the film ---- */
    short = card("Short");
    assert.match(short.textContent, /Upload the film first: the Short's description then links to it\./);
    S.project.publish.title = "The Wizard Who Lost His Wand | Fantasy Comedy";
    S.project.publish.hashtags = "#shortfilm #fantasy";
    b.premiere.project.activeSequence = film;
    await click('[data-action="ytUpload"]');
    assert.equal(S.errors.get("ytupload"), undefined, logs());
    // Not watched yet: the upload asks first. Preview plays it in the Source Monitor.
    const up = card("Short").querySelector('[data-action="uploadShort"]');
    up.click();
    await b.idle();
    assert.match(up.textContent, /Not previewed yet\. Click again to upload anyway/);
    assert.equal(google.videos.length, 1);
    await click('[data-action="previewShort"]');
    assert.equal(b.premiere.state.monitor.at(-1), path.join(story, "publish", "The Wizard Who Lost His Wand Short v1.mp4"));
    assert.match(card("Short").textContent, /v1 · 1 MB · [\d:]+ · previewed/);
    await click('[data-action="uploadShort"]');
    assert.equal(S.errors.get("ytshort"), undefined, logs());
    assert.equal(google.videos.length, 2);
    assert.equal(google.videos[1].snippet.title, "Where is the wand? #Shorts");
    assert.equal(google.videos[1].snippet.description, "It was there all along\n\nThe whole film: https://youtu.be/vid-1\n\n#Shorts #shortfilm #fantasy");
    assert.equal(google.videos[1].status.privacyStatus, "private");
    assert.equal(google.videos[1].bytes.length, 300000);
    assert.equal(google.videos[1].bytes[0], 2, "the Short's file, not the film's");
    assert.deepEqual(S.project.publish.uploads.map((u) => u.kind || "film"), ["film", "short"]);
    assert.match(card("YouTube").querySelector(".uploads").textContent, /Where is the wand\? #Shorts · Short · private/);
    assert.match(card("Short").textContent, /Its description links to the film \(https:\/\/youtu\.be\/vid-1\)/);
    const first = Shorts.ensureShort(S.project);
    assert.equal(S.project.publish.uploads[1].shortId, first.id);
    assert.ok(card("Short").querySelector('.shorttabs [data-action="selShort"][data-i="0"] svg'), "its tab shows it is uploaded");

    /* ---- Notes: the AI revises the cut to them ---- */
    assert.match(card("Short").querySelector('[data-action="pickShort"]').textContent, /Pick with AI/);
    type('[data-bind="short.notes"]', "start on the beard, it is funnier");
    b.premiere.project.activeSequence = seq;
    await click('[data-tab="score"]');
    await click('[data-tab="publish"]');
    const revise = card("Short").querySelector('[data-action="pickShort"]');
    assert.match(revise.textContent, /Revise with AI/);
    await click('[data-action="pickShort"]');
    assert.equal(S.errors.get("shortpick"), undefined, logs());
    const ask = asked.filter((r) => r.system === Shorts.SHORT_SYSTEM).at(-1).prompt;
    assert.match(ask, /THE CUT AS IT IS NOW: shots 2, 3 \(\d+ seconds\); caption "It was there all along"; title "Where is the wand\?"\n\nTHE DIRECTOR'S NOTES ON IT: start on the beard, it is funnier$/);
    assert.equal(Shorts.shotsText(S.project), "3");
    assert.equal(first.caption, "Oh.");
    assert.ok(/Short, revised to the notes: shots 3/.test(logs()));

    /* ---- Another Short: a different moment, its own sequence, render and upload ---- */
    await click('[data-action="newShort"]');
    assert.equal(S.errors.get("shortpick"), undefined, logs());
    assert.deepEqual([...card("Short").querySelectorAll(".shorttabs [data-action=selShort]")].map((x) => x.textContent.trim()), ["Short 1", "Short 2"]);
    assert.match(asked.filter((r) => r.system === Shorts.SHORT_SYSTEM).at(-1).prompt, /OTHER SHORTS ALREADY CUT FROM THIS FILM \(choose a different moment\):\n- shots 3: "Oh\."/);
    const short2 = Shorts.ensureShort(S.project);
    assert.notEqual(short2, first);
    assert.deepEqual([Shorts.shotsText(S.project), short2.caption, short2.n], ["1", "A wizard without his wand", 2]);
    assert.equal(card("Short").querySelector('[data-action="uploadShort"]'), null, "the new Short has no render yet");
    // Rendering it while the first Short's sequence is open would render the wrong one.
    short2.sequence = "The Wizard Who Lost His Wand – Short 2 v0";
    globalThis.aiStoryboard.actions.renderShort();
    await b.idle();
    assert.match(S.errors.get("short"), /“The Wizard Who Lost His Wand – Short v1” is open, but this is Short 2, whose sequence is “The Wizard Who Lost His Wand – Short 2 v0”/);
    delete short2.sequence;
    await click('[data-action="makeShort"]');
    assert.equal(S.errors.get("short"), undefined, logs());
    assert.equal(b.premiere.project.activeSequence.name, "The Wizard Who Lost His Wand – Short 2 v1");
    assert.equal(short2.render.file, "publish/The Wizard Who Lost His Wand Short 2 v1.mp4");
    assert.ok(fs.existsSync(path.join(story, "publish", "short2_background_v1.png")));
    assert.equal(first.render.file, "publish/The Wizard Who Lost His Wand Short v1.mp4", "the first Short keeps its own render");
    await click('[data-action="previewShort"]');
    await click('[data-action="uploadShort"]');
    assert.equal(google.videos.length, 3);
    assert.equal(google.videos[2].snippet.title, "No wand, no magic #Shorts");
    assert.equal(S.project.publish.uploads[2].shortId, short2.id);
    // Back to the first: its fields, its render.
    await click('.shorttabs [data-action="selShort"][data-i="0"]');
    assert.equal(card("Short").querySelector('[data-bind="short.caption"]').value, "Oh.");
    // One can go; the other stays.
    const rm = card("Short").querySelector('[data-action="delShort"]');
    rm.click();
    await b.idle();
    assert.match(rm.textContent, /Remove it\? Click again/);
    await click('[data-action="delShort"]');
    assert.equal(Shorts.shortsOf(S.project).length, 1);
    assert.equal(Shorts.ensureShort(S.project), short2);
    assert.equal(card("Short").querySelector('[data-action="delShort"]'), null, "the last one is not removed");

    /* ---- A song: words for a music cue ---- */
    await click('[data-tab="score"]');
    await click('[data-action="addCue"][data-kind="music"]');
    const cue = Score.cuesOf(S.project)[0];
    assert.equal(doc.querySelector(`[data-bind="cue.${cue.id}.lyrics"]`), null, "music is instrumental until it is given words");
    await click(`[data-action="openLyrics"][data-cue="${cue.id}"]`);
    assert.ok(doc.querySelector(`[data-bind="cue.${cue.id}.lyrics"]`));
    await click(`[data-action="writeLyrics"][data-cue="${cue.id}"]`);
    assert.equal(S.errors.get(`lyr:${cue.id}`), undefined, logs());
    assert.equal(doc.querySelector(`[data-bind="cue.${cue.id}.lyrics"]`).value, "[Verse]\nEverything I look for\nIs closer than I know");
    assert.equal(doc.querySelector(`[data-bind="cue.${cue.id}.voice"]`).value, "dry male tenor, half spoken");
    assert.match(asked.find((r) => r.system === Score.LYRICS_SYSTEM).prompt, /Length of the song: \d+ seconds\./);
    // Typed words count the same way.
    type(`[data-bind="cue.${cue.id}.lyrics"]`, "[Chorus]\nOh");
    assert.equal(Score.lyricsOf(cue), "[Chorus]\nOh");
  } finally {
    b.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
