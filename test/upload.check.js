/* The Publish tab from end to end, in the panel as the CEP extension runs it: connect a YouTube
 * channel, have Premiere render the film, upload it as private with its text. Premiere is the
 * ExtendScript fake, Google the fake of test/fake-google.js. */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { REGISTRY } = require("../lib/providers.js");
const U = require("../lib/util.js");
const { fakeGoogle } = require("./fake-google.js");

const { boot, JSDOM, sleep } = require("./panel-boot.js");
const SCRIPT = "INT. TOWER - NIGHT\nMERLIN reads by candlelight.\nMERLIN: Where did I leave that wand?\nSHOT: Forest\n[where: Forest]\nTrees sway in the mist.";

test("Publish: connect a channel with a code, render in Premiere, upload as private with the text", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-up-"));
  const story = path.join(tmp, "Wand");
  fs.mkdirSync(story);
  // Premiere as installed: its own export presets in its folder.
  const app = path.join(tmp, "Adobe Premiere Pro 2025");
  const presets = path.join(app, "MediaIO", "systempresets", "4E49434B_48323634");
  fs.mkdirSync(presets, { recursive: true });
  fs.writeFileSync(path.join(presets, "YouTube 2160p 4K Ultra HD.epr"), "<PremiereData/>");
  fs.writeFileSync(path.join(presets, "HD 1080i 25.epr"), "<PremiereData/>");
  const film = new Uint8Array(600000).map((_, i) => (i * 13) & 255); // what Premiere "renders"
  const exported = [];
  REGISTRY.tts.fake = async () => ({ bytes: U.pcmToWav(new Uint8Array(4800), 24000), ext: "wav" });
  REGISTRY.image.fake = async () => ({ bytes: Uint8Array.from([1, 2, 3]), ext: "png" });
  REGISTRY.video.fake = async () => ({ bytes: Uint8Array.from([2]), ext: "mp4" });

  const b = await boot(tmp, story, { premiere: { appPath: app, onExport: (out, preset, seq) => { exported.push([out, preset, seq.name]); fs.writeFileSync(out, film); } } });
  const { S, doc, click, press, type, card, until } = b;
  const google = fakeGoogle({ interval: 1, pendingPolls: 1 });
  b.host.fetch = google.fetch; // everything the panel sends goes to the fake
  const logged = (re) => S.logs.some((l) => re.test(l.msg));
  try {
    await click('[data-action="chooseFolder"]');
    type('[data-bind="project.title"]', "The Wizard's Wand");
    type('[data-bind="project.script"]', SCRIPT);
    await click('[data-action="breakdown"][data-method="rules"]');
    assert.equal(S.project.shots.length, 2);
    S.project.publish = { title: "The Wizard Who Lost His Wand", description: "An old wizard looks for his wand.", tags: "wizard, lost wand, short film", hashtags: "#shortfilm #fantasy" };
    await click('[data-tab="publish"]');

    /* ---- YouTube, first time: the steps, and the two values of the user's own Google Cloud project ---- */
    let yt = card("YouTube");
    assert.match(yt.textContent, /Google Cloud project of your own[^]*YouTube Data API v3[^]*Publish app[^]*TVs and Limited Input devices/);
    assert.deepEqual([...yt.querySelectorAll('.steps [data-action="openLink"]')].map((x) => x.dataset.url), [
      "https://console.cloud.google.com/projectcreate", "https://console.cloud.google.com/apis/library/youtube.googleapis.com",
      "https://console.cloud.google.com/auth/overview", "https://console.cloud.google.com/auth/clients",
    ]);
    assert.equal(yt.querySelector('[data-action="ytConnect"]'), null, "nothing to connect with yet");
    press('.steps [data-action="openLink"]');
    await until(() => b.opened.length === 1, "the link opens in the system browser");
    assert.equal(b.opened[0], "https://console.cloud.google.com/projectcreate");

    type('[data-bind="cfg.publish.youtube.clientId"]', "client-1.apps.googleusercontent.com", "change");
    type("#secret-YOUTUBE_CLIENT_SECRET", "secret-1");
    await click('[data-action="saveSecret"][data-name="YOUTUBE_CLIENT_SECRET"]');
    yt = card("YouTube");
    assert.ok(yt.querySelector('[data-action="ytConnect"]'), "with both saved, the channel can be connected");
    assert.equal(yt.querySelector(".steps"), null);

    /* ---- Connect: a code to type at Google; the panel waits, then knows the channel ---- */
    press('[data-action="ytConnect"]');
    const code = await until(() => doc.querySelector(".device .code"), "the code is shown");
    assert.equal(code.textContent, "ABCD-EFGH");
    assert.match(card("YouTube").textContent, /google\.com\/device[^]*sign in with the Google account of the channel/);
    assert.ok(b.opened.includes("https://www.google.com/device"), "Google's page was opened for the user");
    await b.idle();
    yt = card("YouTube");
    assert.match(yt.textContent, /Connected to Example Films/);
    assert.equal(doc.querySelector(".device"), null);
    assert.ok(logged(/Connected to the YouTube channel “Example Films”/));
    assert.deepEqual(S.config.publish.youtube.channel, { id: "UC123", title: "Example Films" });
    // The sign-in is kept with the API keys, and nowhere else.
    const secrets = JSON.parse(fs.readFileSync(path.join(tmp, "config", "secrets.json"), "utf8"));
    assert.deepEqual(secrets, { YOUTUBE_CLIENT_SECRET: "secret-1", YOUTUBE_REFRESH_TOKEN: "1//refresh-abc" });

    /* ---- Without a film there is nothing to upload ---- */
    assert.match(yt.textContent, /Render the film first, or choose a video file/);
    await click('[data-action="ytUpload"]');
    assert.match(S.errors.get("ytupload"), /Render the film first/);
    assert.equal(google.videos.length, 0);

    /* ---- Render: the sequence that is open, with Premiere's own preset for the size ---- */
    let video = card("Video");
    assert.equal(video.querySelector('[data-bind="cfg.publish.render.size"]').value, "2160", "4K by default: YouTube's better compression");
    await click('[data-action="renderFilm"]');
    assert.match(S.errors.get("render"), /Open the sequence in the Timeline first/);
    await click('[data-action="syncAnimatic"]');
    await click('[data-tab="publish"]');
    // A size none of the installed presets fits says so.
    type('[data-bind="cfg.publish.render.size"]', "1080", "change");
    await click('[data-action="renderFilm"]');
    assert.match(S.errors.get("render"), /None of Premiere's 2 export presets fits “Full HD \(1080p\)”/);
    type('[data-bind="cfg.publish.render.size"]', "2160", "change");
    await click('[data-action="renderFilm"]');
    assert.equal(S.errors.get("render"), undefined, S.logs.map((l) => l.msg).join("\n"));
    const out = path.join(story, "publish", "The Wizard's Wand v1.mp4");
    assert.deepEqual(exported, [[out, path.join(presets, "YouTube 2160p 4K Ultra HD.epr"), "The Wizard's Wand – Animatic v1"]]);
    const take = S.project.publish.render;
    assert.deepEqual({ file: take.file, version: take.version, preset: take.preset, bytes: take.bytes, width: take.width }, { file: "publish/The Wizard's Wand v1.mp4", version: 1, preset: "YouTube 2160p 4K Ultra HD", bytes: 600000, width: 1280 });
    video = card("Video");
    assert.match(video.textContent, /To upload: .*The Wizard's Wand v1\.mp4\s*v1 · 1 MB/);
    assert.match(fs.readFileSync(path.join(story, "publish", "youtube.txt"), "utf8"), /The Wizard Who Lost His Wand/, "the text for the upload page lies beside the film");
    assert.ok(S.project.activity.some((a) => a.outputs.some((o) => o.file === take.file)), "the render is on the Activity page");

    /* ---- Upload: private, with the text of the tab ---- */
    yt = card("YouTube");
    assert.equal(yt.querySelector('[data-action="ytUpload"]').textContent.trim(), "Upload as private");
    await click('[data-action="ytUpload"]');
    assert.equal(S.errors.get("ytupload"), undefined, S.logs.map((l) => l.msg).join("\n"));
    assert.equal(google.videos.length, 1);
    const v = google.videos[0];
    assert.equal(Buffer.compare(Buffer.from(v.bytes), Buffer.from(film)), 0, "the file as Premiere wrote it");
    assert.deepEqual(v.snippet, { title: "The Wizard Who Lost His Wand", description: "An old wizard looks for his wand.\n\n#shortfilm #fantasy", tags: ["wizard", "lost wand", "short film"], categoryId: "1" });
    assert.deepEqual(v.status, { privacyStatus: "private", selfDeclaredMadeForKids: false, containsSyntheticMedia: true, embeddable: true });
    assert.equal(v.notify, false);
    const up = S.project.publish.uploads[0];
    assert.deepEqual({ id: up.id, url: up.url, studio: up.studio, privacy: up.privacy, channel: up.channel }, { id: "vid-1", url: "https://youtu.be/vid-1", studio: "https://studio.youtube.com/video/vid-1/edit", privacy: "private", channel: "Example Films" });
    yt = card("YouTube");
    assert.match(yt.querySelector(".uploads").textContent, /The Wizard Who Lost His Wand · private · Example Films/);
    assert.deepEqual([...yt.querySelectorAll('.uploads [data-action="openLink"]')].map((x) => x.dataset.url), ["https://youtu.be/vid-1", "https://studio.youtube.com/video/vid-1/edit"]);
    assert.ok(logged(/Uploaded as private: https:\/\/youtu\.be\/vid-1/));
    assert.equal(google.thumbs.length, 0, "no thumbnail was drawn, so none is sent");

    /* ---- With a thumbnail, it goes up with the next upload; a channel that may not set one is told why ---- */
    S.project.publish.thumbConcept = "Merlin stares at the empty wand stand.";
    await click('[data-action="genThumb"][data-takes="1"]');
    google.thumbStatus = 403;
    await click('[data-action="ytUpload"]');
    assert.equal(google.videos.length, 2);
    assert.match(S.project.publish.uploads[1].thumbnailNote, /may not set its own thumbnails yet/);
    assert.equal(S.errors.get("ytupload"), undefined, "the video is up all the same");
    assert.match(card("YouTube").querySelector(".uploads").textContent, /thumbnail not set/);
    google.thumbStatus = 200;
    await click('[data-action="ytUpload"]');
    assert.deepEqual(google.thumbs.map((t) => [t.videoId, t.type, [...t.bytes]]), [["vid-3", "image/png", [1, 2, 3]]]);
    assert.equal(S.project.publish.uploads[2].thumbnail, "publish/thumbnail_v1.png");

    /* ---- Public asks first ---- */
    type('[data-bind="cfg.publish.youtube.privacy"]', "public", "change");
    const pubBtn = card("YouTube").querySelector('[data-action="ytUpload"]');
    assert.equal(pubBtn.textContent.trim(), "Upload as public");
    pubBtn.click();
    await sleep(60);
    assert.match(pubBtn.textContent, /everyone can see it at once\. Click again/);
    assert.equal(google.videos.length, 3, "nothing went up on the first click");
    type('[data-bind="cfg.publish.youtube.privacy"]', "private", "change");

    /* ---- Nothing secret is written to the story or the config ---- */
    await sleep(700);
    for (const f of [path.join(story, "storyboard.json"), path.join(tmp, "config", "config.json"), path.join(story, "publish", "youtube.txt")]) {
      const text = fs.readFileSync(f, "utf8");
      assert.ok(!/secret-1|refresh-abc|at-\d/.test(text), `${path.basename(f)} holds no key`);
    }

    /* ---- Disconnect: the sign-in is deleted here and withdrawn at Google ---- */
    const real = google.fetch;
    const revoked = [];
    b.host.fetch = async (url, init) => { if (/oauth2\.googleapis\.com\/revoke/.test(url)) { revoked.push(init.body); return { ok: true, status: 200, headers: { get: () => null }, text: async () => "{}", json: async () => ({}) }; } return real(url, init); };
    await click('[data-action="ytDisconnect"]');
    await until(() => revoked.length === 1, "the token is withdrawn at Google");
    assert.equal(revoked[0], "token=1%2F%2Frefresh-abc");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmp, "config", "secrets.json"), "utf8")), { YOUTUBE_CLIENT_SECRET: "secret-1" });
    assert.ok(card("YouTube").querySelector('[data-action="ytConnect"]'), "ready to connect again");
    assert.equal(S.config.publish.youtube.channel, null);
  } finally {
    b.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
