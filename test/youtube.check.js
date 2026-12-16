/* YouTube: the sign-in with a code, the upload in pieces that survives interruptions, the thumbnail,
 * and the export preset that renders the film. Google is played by a small fake that keeps to the
 * documented protocol (device flow, resumable upload). */
const test = require("node:test");
const assert = require("node:assert/strict");
const YT = require("../lib/youtube.js");
const Render = require("../lib/render.js");
const { makeCancel, isCancel } = require("../lib/net.js");
const { mergeConfig } = require("../lib/config.js");
const P = require("../lib/pipeline.js");

const { fakeGoogle } = require("./fake-google.js");

const source = (size) => {
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) data[i] = (i * 7 + (i >> 8)) & 255;
  const reads = [];
  return { size, type: "video/mp4", data, reads, read: async (start, length) => { reads.push([start, length]); return data.subarray(start, start + length); } };
};
const keys = { clientId: "client-1.apps.googleusercontent.com", clientSecret: "secret-1" };
const noWait = async () => {};

test("signing in: a code to type at google.com/device, then a lasting token and the channel's name", async () => {
  const g = fakeGoogle({ slowDown: true });
  const device = await YT.deviceStart({ fetch: g.fetch, clientId: ` ${keys.clientId} ` });
  assert.deepEqual({ code: device.userCode, url: device.url, interval: device.interval }, { code: "ABCD-EFGH", url: "https://www.google.com/device", interval: 5 });

  const waits = [];
  const got = await YT.deviceWait({ fetch: g.fetch, ...keys, device, wait: async (ms) => waits.push(ms) });
  assert.equal(got.refreshToken, "1//refresh-abc");
  // Google asked to slow down once: every wait after that is five seconds longer.
  assert.deepEqual(waits, [5000, 10000, 10000, 10000]);

  // The token from the sign-in is used first; a later one comes from the lasting token.
  let now = 1000;
  const token = YT.tokenSource({ fetch: g.fetch, ...keys, refreshToken: got.refreshToken, first: { accessToken: "at-1", expires: now + 3600000 }, now: () => now });
  assert.equal(await token(), "at-1");
  const channel = await YT.myChannel({ fetch: g.fetch, token });
  assert.deepEqual(channel, { id: "UC123", title: "Example Films", url: "https://www.youtube.com/channel/UC123" });
  now += 55 * 60000; // 55 minutes on, the hour-long token is replaced before it runs out
  assert.equal(await token(), "at-2");
  assert.equal(await token(), "at-2", "and kept while it is good");
});

test("signing in: what goes wrong is said in words that tell what to do", async () => {
  const g = fakeGoogle();
  await assert.rejects(() => YT.deviceStart({ fetch: g.fetch, clientId: "" }), /Enter the client ID/);
  await assert.rejects(() => YT.deviceStart({ fetch: g.fetch, clientId: "someone-else" }), /does not accept the client ID and secret[^]*TVs and Limited Input devices/);

  const device = await YT.deviceStart({ fetch: g.fetch, ...keys });
  await assert.rejects(() => YT.deviceWait({ fetch: g.fetch, ...keys, clientSecret: "wrong", device, wait: noWait }), /does not accept the client ID and secret/);

  // The user says no at Google (or is not a test user of an app still in Testing).
  g.approved = false; g.pendingPolls = 0;
  await assert.rejects(() => YT.deviceWait({ fetch: g.fetch, ...keys, device, wait: noWait }), /refused the sign-in[^]*Test users/);

  // The code is never typed.
  let now = 0;
  const g2 = fakeGoogle({ pendingPolls: 1e9 });
  await assert.rejects(() => YT.deviceWait({ fetch: g2.fetch, ...keys, device: { ...device, expires: 60 }, wait: async (ms) => { now += ms; }, now: () => now }), /not used in time/);

  // Stop ends the waiting at once.
  const cancel = makeCancel();
  const g3 = fakeGoogle({ pendingPolls: 1e9 });
  await assert.rejects(() => YT.deviceWait({ fetch: g3.fetch, ...keys, device, cancel, wait: async () => cancel.cancel() }), (e) => isCancel(e));

  // A sign-in that Google has ended (7 days in Testing, or withdrawn) says to connect again.
  const stale = YT.tokenSource({ fetch: g.fetch, ...keys, refreshToken: "old" });
  await assert.rejects(() => stale(), /Connect to YouTube again[^]*Publish app/);
  // An account without a channel.
  const g4 = fakeGoogle({ channel: null });
  await assert.rejects(() => YT.myChannel({ fetch: g4.fetch, token: async () => "at-1" }), /no YouTube channel yet/);
});

test("what YouTube is told about the video: the Publish tab's text, private, within YouTube's limits", () => {
  const config = mergeConfig(null);
  const project = P.newProject("Rise to the Occasion");
  project.publish = {
    title: "Rise to the <Occasion> | Official Trailer", description: "A baker and his sourdough starter.\n\nSecond <b>paragraph</b>.", hashtags: "#comedy #trailer #shortfilm",
    tags: "rise to the occasion, comedy trailer, baking, " + Array.from({ length: 60 }, (_, i) => `a rather long tag number ${i}`).join(", "),
  };
  const r = YT.videoResource(project, config);
  assert.equal(r.snippet.title, "Rise to the Occasion | Official Trailer", "angle brackets are not allowed in a title");
  assert.equal(r.snippet.description, "A baker and his sourdough starter.\n\nSecond bparagraph/b.\n\n#comedy #trailer #shortfilm");
  assert.deepEqual(r.snippet.tags.slice(0, 3), ["rise to the occasion", "comedy trailer", "baking"]);
  const counted = r.snippet.tags.reduce((n, t, i) => n + t.length + (/\s/.test(t) ? 2 : 0) + (i ? 1 : 0), 0);
  assert.ok(counted <= 500 && counted > 440, `tags stop at YouTube's 500 characters (${counted})`);
  assert.equal(r.snippet.categoryId, "1");
  assert.deepEqual(r.status, { privacyStatus: "private", selfDeclaredMadeForKids: false, containsSyntheticMedia: true, embeddable: true });

  // Settings of the user's own; nonsense falls back to private and Film & Animation.
  Object.assign(config.publish.youtube, { privacy: "unlisted", categoryId: "23", synthetic: false, madeForKids: true });
  assert.deepEqual(YT.videoResource(project, config).status, { privacyStatus: "unlisted", selfDeclaredMadeForKids: true, containsSyntheticMedia: false, embeddable: true });
  assert.equal(YT.videoResource(project, config).snippet.categoryId, "23");
  Object.assign(config.publish.youtube, { privacy: "everyone", categoryId: "999" });
  assert.equal(YT.videoResource(project, config).status.privacyStatus, "private");
  assert.equal(YT.videoResource(project, config).snippet.categoryId, "1");
  // Nothing written yet: the story's title.
  assert.equal(YT.videoResource(P.newProject("Wand"), config).snippet.title, "Wand");
});

test("the upload: in pieces read from the file, with progress, and the same bytes arrive", async () => {
  const g = fakeGoogle();
  const src = source(3 * 262144 + 1000);
  const seen = [];
  const video = await YT.uploadVideo({
    fetch: g.fetch, token: async () => "at-1", source: src, chunkBytes: 262144, wait: noWait,
    resource: { snippet: { title: "Wand" }, status: { privacyStatus: "private" } }, onProgress: (done, total) => seen.push(Math.round(done / total * 100)),
  });
  assert.equal(video.id, "vid-1");
  assert.deepEqual(src.reads, [[0, 262144], [262144, 262144], [524288, 262144], [786432, 1000]], "never more than one piece in memory");
  assert.deepEqual([...g.videos[0].bytes], [...src.data]);
  assert.equal(g.videos[0].type, "video/mp4");
  assert.equal(g.videos[0].notify, false, "subscribers are not notified unless asked");
  assert.deepEqual(seen, [0, 33, 67, 100, 100]);
  // The pieces themselves are sent once each: a piece is never repeated blindly.
  assert.equal(g.calls.filter((c) => c.method === "PUT").every((c) => /^bytes \d+-\d+\/\d+$/.test(c.headers["content-range"])), true);
  assert.equal(YT.watchUrl(video.id), "https://youtu.be/vid-1");
  assert.equal(YT.studioUrl(video.id), "https://studio.youtube.com/video/vid-1/edit");
});

test("the upload: a dropped connection or a stumble at YouTube continues from what arrived", async () => {
  // The line drops in the middle of the second piece, and YouTube answers 503 to the last one although it kept the bytes.
  const g = fakeGoogle({ dropAfter: [524288], serverErrorAt: [1572864] });
  const src = source(4 * 524288 + 77);
  const logs = [], waits = [];
  const video = await YT.uploadVideo({
    fetch: g.fetch, token: async () => "at-1", source: src, chunkBytes: 524288, log: (m) => logs.push(m), wait: async (ms) => waits.push(ms),
    resource: { snippet: { title: "Wand" }, status: { privacyStatus: "private" } },
  });
  assert.equal(video.id, "vid-1");
  assert.deepEqual([...g.videos[0].bytes], [...src.data], "nothing is lost and nothing arrives twice");
  // After the drop YouTube had half of the piece: the upload went on from there, not from the piece's start.
  assert.deepEqual(src.reads.slice(0, 3), [[0, 524288], [524288, 524288], [786432, 524288]]);
  assert.equal(logs.length, 2);
  assert.match(logs[0], /Upload interrupted at 25% \(socket hang up\); continuing in 2s/);
  assert.match(logs[1], /HTTP 503/);
  assert.deepEqual(waits, [2000, 2000], "the wait starts short again once a piece has gone through");

  // A connection that stays away gives up with what to do, after waiting longer each time.
  const dead = fakeGoogle();
  const real = dead.fetch;
  let down = false;
  dead.fetch = async (url, init) => { if (down && /upload_id=/.test(url)) throw new Error("getaddrinfo ENOTFOUND"); const r = await real(url, init); if (/upload_id=/.test(url)) down = true; return r; };
  const waits2 = [];
  await assert.rejects(() => YT.uploadVideo({ fetch: dead.fetch, token: async () => "at-1", source: source(3 * 262144), chunkBytes: 262144, resource: {}, wait: async (ms) => waits2.push(ms), maxFailures: 5 }),
    /stopped at 33% and could not be continued \(getaddrinfo ENOTFOUND\)[^]*upload again/);
  assert.deepEqual(waits2, [2000, 4000, 8000, 16000, 32000]);

  // Stop during the upload ends it.
  const cancel = makeCancel();
  const g2 = fakeGoogle();
  await assert.rejects(() => YT.uploadVideo({ fetch: g2.fetch, token: async () => "at-1", source: source(4 * 262144), chunkBytes: 262144, resource: {}, cancel, onProgress: (done) => { if (done) cancel.cancel(); } }), (e) => isCancel(e));
  assert.equal(g2.videos.length, 0);
});

test("the upload: refusals say what to do; the thumbnail is set, or the reason is given", async () => {
  // The API is not switched on in the Google Cloud project.
  const off = fakeGoogle({ apiOff: true });
  await assert.rejects(() => YT.uploadVideo({ fetch: off.fetch, token: async () => "at-1", source: source(10), resource: {} }), /YouTube Data API v3 is not switched on[^]*Enable it/);
  // A sign-in that no longer counts.
  const g = fakeGoogle();
  await assert.rejects(() => YT.uploadVideo({ fetch: g.fetch, token: async () => "nope", source: source(10), resource: {} }), /Connect to YouTube again/);
  await assert.rejects(() => YT.uploadVideo({ fetch: g.fetch, token: async () => "at-1", source: source(0), resource: {} }), /video file is empty/);
  // A file that is shorter than it said (still being written).
  const short = source(1000);
  short.read = async () => new Uint8Array(10);
  await assert.rejects(() => YT.uploadVideo({ fetch: g.fetch, token: async () => "at-1", source: short, resource: {} }), /could not be read[^]*still being written/);

  const jpg = Uint8Array.from([255, 216, 255, 1, 2, 3]);
  assert.equal(await YT.setThumbnail({ fetch: g.fetch, token: async () => "at-1", videoId: "vid 1", bytes: jpg, mime: "image/jpeg" }), true);
  assert.deepEqual(g.thumbs, [{ videoId: "vid%201", type: "image/jpeg", bytes: jpg }]);
  const noThumbs = fakeGoogle({ thumbStatus: 403 });
  await assert.rejects(() => YT.setThumbnail({ fetch: noThumbs.fetch, token: async () => "at-1", videoId: "v", bytes: jpg }), /may not set its own thumbnails yet[^]*youtube\.com\/verify/);
});

test("the export preset: Premiere's own for YouTube is found among what is installed", async () => {
  const H = "C:\\Program Files\\Adobe\\Adobe Premiere Pro 2025\\MediaIO\\systempresets\\4E49434B_48323634";
  const tree = {
    "C:\\Program Files\\Adobe\\Adobe Premiere Pro 2025\\MediaIO\\systempresets": [["4E49434B_48323634", 1], ["4E49434B_48455643", 1], ["3F3F3F3F_4D6F6F56", 1]],
    [H]: [["Match Source - Adaptive High Bitrate.epr"], ["Match Source - Adaptive Medium Bitrate.epr"], ["High Quality 1080p HD.epr"], ["High Quality 2160p 4K.epr"], ["YouTube 1080p Full HD.epr"], ["YouTube 2160p 4K Ultra HD.epr"], ["YouTube 720p HD.epr"], ["Vimeo 2160p 4K Ultra HD.epr"], ["HD 1080i 25.epr"], ["VR Monoscopic Match Source Ambisonics.epr"], ["readme.txt"]],
    "C:\\Program Files\\Adobe\\Adobe Premiere Pro 2025\\MediaIO\\systempresets\\4E49434B_48455643": [["HEVC YouTube 2160p 4K Ultra HD.epr"], ["Match Source - Adaptive High Bitrate.epr"]],
    "C:\\Program Files\\Adobe\\Adobe Premiere Pro 2025\\MediaIO\\systempresets\\3F3F3F3F_4D6F6F56": [["Apple ProRes 422 HQ.epr"]],
    "C:\\Users\\me\\Documents\\Adobe\\Adobe Media Encoder": [["25.0", 1]],
    "C:\\Users\\me\\Documents\\Adobe\\Adobe Media Encoder\\25.0": [["Presets", 1]],
    "C:\\Users\\me\\Documents\\Adobe\\Adobe Media Encoder\\25.0\\Presets": [["My 1440p.epr"]],
  };
  const fs = { list: (dir) => { if (!tree[dir]) throw new Error("ENOENT"); return tree[dir].map(([name, dir2]) => ({ name, dir: !!dir2 })); } };
  const roots = Render.presetRoots({ platform: "win32", appPaths: ["C:\\Program Files\\Adobe\\Adobe Premiere Pro 2025\\", ""], programFiles: "C:\\Program Files", documents: "C:\\Users\\me\\Documents", adobeFolders: ["Adobe Premiere Pro 2025", "Adobe Media Encoder 2025", "Adobe Photoshop 2025"] });
  assert.equal(roots[0], "C:\\Program Files\\Adobe\\Adobe Premiere Pro 2025\\MediaIO\\systempresets");
  assert.ok(roots.includes("C:\\Program Files\\Adobe\\Adobe Media Encoder 2025\\MediaIO\\systempresets"), "Media Encoder carries the same presets");
  assert.ok(!roots.some((r) => /Photoshop/.test(r)));
  assert.ok(roots.includes("C:\\Users\\me\\Documents\\Adobe\\Adobe Media Encoder"));

  const all = await Render.findPresets(fs, roots);
  assert.equal(all.length, 14, "every preset file, each once, and folders that are not there are passed over");
  assert.equal(Render.pickPreset(all, "2160").path, `${H}\\YouTube 2160p 4K Ultra HD.epr`);
  assert.equal(Render.pickPreset(all, "1080").name, "YouTube 1080p Full HD");
  assert.equal(Render.pickPreset(all, "source").path, `${H}\\Match Source - Adaptive High Bitrate.epr`, "the H.264 one, not HEVC's of the same name");
  // A Premiere without the YouTube presets: the next best by name; nothing that fits gives nothing.
  const fewer = all.filter((p) => !/YouTube/.test(p.name));
  assert.equal(Render.pickPreset(fewer, "2160").name, "High Quality 2160p 4K");
  assert.equal(Render.pickPreset(fewer, "1080").name, "High Quality 1080p HD");
  assert.equal(Render.pickPreset(all.filter((p) => /ProRes|1080i|VR/.test(p.name)), "2160"), null);
  assert.equal(Render.pickPreset([], "2160"), null);

  // macOS: the presets are inside the application.
  const mac = Render.presetRoots({ platform: "darwin", appPaths: ["/Applications/Adobe Premiere Pro 2025/Adobe Premiere Pro 2025.app"], adobeFolders: ["Adobe Media Encoder 2025"] });
  assert.ok(mac.includes("/Applications/Adobe Premiere Pro 2025/Adobe Premiere Pro 2025.app/Contents/MediaIO/systempresets"));
  assert.ok(mac.includes("/Applications/Adobe Media Encoder 2025/Adobe Media Encoder 2025.app/Contents/MediaIO/systempresets"));

  assert.equal(Render.renderFile({ title: 'Rise: to the "Occasion"?' }, 3), "publish/Rise to the Occasion v3.mp4");
  assert.equal(Render.megabytes(312 * 1048576), "312 MB");
  assert.equal(Render.megabytes(1.5 * 1073741824), "1.50 GB");
});
