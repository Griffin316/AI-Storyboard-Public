/* A story's records of media must match what is in its folder. */
const test = require("node:test");
const assert = require("node:assert/strict");
const P = require("../lib/pipeline.js");
const { mergeConfig } = require("../lib/config.js");
const { REGISTRY } = require("../lib/providers.js");

const take = (file, version) => ({ file, version });

/** A story as it looks after being carried to a folder that holds only some of its files. */
function carried() {
  return {
    shots: [
      {
        title: "A", characters: ["Owen"], location: "Kitchen", lines: [{ speaker: "Owen", text: "Hi.", audio: take("audio/a1.wav", 1), audioTakes: [take("audio/a1.wav", 1)] }],
        image: take("images/a_v2.png", 2), imageTakes: [take("images/a_v1.png", 1), take("images/a_v2.png", 2)],
        video: take("video/a_v1.mp4", 1), videoTakes: [take("video/a_v1.mp4", 1)],
        card: { file: "cards/a.png" }, refs: [{ file: "refs/pose.png", note: "pose" }, { file: "refs/here.png", note: "kept" }],
      },
      { title: "B", characters: [], location: "", lines: [], image: take("images/b_v1.png", 1), imageTakes: [take("images/b_v1.png", 1)], video: null, videoTakes: [], card: null, refs: [] },
    ],
    cast: [{ name: "Owen", description: "", traits: {}, sheets: [{ file: "sheets/owen_v1.png", version: 1 }, { file: "sheets/owen_v2.png", version: 2 }], approvedSheet: "sheets/owen_v1.png", refs: ["refs/owen-photo.png"], refNotes: { "refs/owen-photo.png": "his face" } }],
    locations: [{ name: "Kitchen", description: "", traits: {}, sheets: [{ file: "sheets/kitchen_v1.png", version: 1 }], approvedSheet: "sheets/kitchen_v1.png", refs: [] }],
  };
}

test("records of files that are not in the folder are dropped; the rest, and the picks, are kept", async () => {
  const present = new Set(["images/a_v1.png", "images/b_v1.png", "cards/a.png", "refs/here.png", "sheets/owen_v2.png"]);
  const project = carried();
  const gone = await P.pruneMissingMedia(project, { exists: async (f) => present.has(f) });
  assert.deepEqual(gone.sort(), ["audio/a1.wav", "images/a_v2.png", "refs/owen-photo.png", "refs/pose.png", "sheets/kitchen_v1.png", "sheets/owen_v1.png", "video/a_v1.mp4"]);
  const [a, b] = project.shots;
  assert.deepEqual([a.imageTakes.map((t) => t.file), a.image.file], [["images/a_v1.png"], "images/a_v1.png"], "the pick moves to a take that exists");
  assert.deepEqual([a.videoTakes, a.video], [[], null]);
  assert.deepEqual([a.lines[0].audioTakes, a.lines[0].audio], [[], null]);
  assert.deepEqual([a.card.file, a.refs], ["cards/a.png", [{ file: "refs/here.png", note: "kept" }]]);
  assert.equal(b.image.file, "images/b_v1.png", "a shot whose files are all there is untouched");
  const owen = project.cast[0], kitchen = project.locations[0];
  assert.deepEqual([owen.sheets.map((s) => s.file), owen.approvedSheet, owen.refs, owen.refNotes], [["sheets/owen_v2.png"], "sheets/owen_v2.png", [], {}], "the approved sheet moves to one that exists");
  assert.deepEqual([kitchen.sheets, kitchen.approvedSheet], [[], ""]);

  // Everything present: nothing changes. A folder that cannot be read just now: nothing is dropped.
  const whole = carried();
  assert.deepEqual(await P.pruneMissingMedia(whole, { exists: async () => true }), []);
  assert.deepEqual(whole, carried());
  const unsure = carried();
  assert.deepEqual(await P.pruneMissingMedia(unsure, { exists: async () => { throw new Error("drive not ready"); } }), []);
  assert.deepEqual(unsure, carried());
});

test("a reference file that has gone missing is named in the error, with where to make it again", async () => {
  REGISTRY.image.fakeimg = async () => ({ bytes: Uint8Array.from([1]), ext: "png" });
  try {
    const config = mergeConfig({ image: { provider: "fakeimg", locationRefs: "always" } });
    config.image.providers.fakeimg = { maxRefImages: 4 };
    const project = carried();
    const io = { readBytes: async (f) => { if (f.startsWith("sheets/")) throw new Error(`ENOENT: no such file or directory, open 'C:\\\\story\\\\${f}'`); return new Uint8Array(2); }, exists: async () => false, writeBytes: async () => {} };
    project.shots[0].refs = [];
    await assert.rejects(P.generateShotImage({ project, shot: project.shots[0], config, io, ctx: {} }), /^Error: The reference portrait of Owen is missing from the story folder \(sheets\/owen_v1\.png\)\. Make it again on the Cast tab, or remove it\.$/);
    project.cast[0].sheets = []; project.cast[0].approvedSheet = "";
    await assert.rejects(P.generateShotImage({ project, shot: project.shots[0], config, io, ctx: {} }), /The reference picture of Kitchen is missing from the story folder \(sheets\/kitchen_v1\.png\)\. Make it again on the Locations tab/);
    // After the missing records are dropped, the shot generates (without those references).
    await P.pruneMissingMedia(project, { exists: async (f) => !f.startsWith("sheets/") });
    const done = await P.generateShotImage({ project, shot: project.shots[0], config, io, ctx: {} });
    assert.match(done.file, /^images\//);
  } finally { delete REGISTRY.image.fakeimg; }
});
