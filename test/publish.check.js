/* Publishing: the YouTube title, description, tags and hashtags written from the story, and a
 * thumbnail drawn with the film's characters. */
const test = require("node:test");
const assert = require("node:assert/strict");
const B = require("../lib/breakdown.js");
const D = require("../lib/design.js");
const P = require("../lib/pipeline.js");
const Pub = require("../lib/publish.js");
const { REGISTRY } = require("../lib/providers.js");
const { mergeConfig } = require("../lib/config.js");
const { memoryIO } = require("./helpers.js");

function story(io) {
  const project = P.newProject("Rise to the Occasion");
  const result = B.parseJsonScript(JSON.stringify({
    title: "Rise to the Occasion", look: "Photorealistic live-action studio comedy.",
    characters: [{ name: "Doug", description: "A nervous 37-year-old man in a navy store polo." }, { name: "Benny", description: "His loud best friend in an orange Hawaiian shirt." }],
    locations: [{ name: "Garage", description: "A converted garage." }],
    shots: [
      { title: "Fifty billion", who: ["Doug"], where: "Garage", duration: 4, action: "Doug learns he inherits fifty billion dollars if he conceives a child within a year.", lines: [{ speaker: "Doug", text: "Billion? With a B?" }] },
      { title: "Operation Baby", who: ["Benny", "Doug"], where: "Garage", duration: 4, action: "Benny presents his plan on a whiteboard.", lines: [{ speaker: "Benny", text: "I'm head of security and romance logistics." }] },
    ],
  }), { defaultDuration: 4 });
  project.shots = result.shots;
  D.syncEntities(project, result, { overwrite: true });
  project.look = result.look;
  for (const e of project.cast.filter((c) => c.name !== P.NARRATOR)) {
    const file = `sheets/${e.name.toLowerCase()}.png`;
    e.sheets.push({ file, version: 1, single: true });
    io.files.set(file, Uint8Array.from([1, 2, 3]));
  }
  return project;
}

const ANSWER = {
  titles: ["He Inherits $50 Billion. There's One Catch. | Comedy Trailer", "Rise to the Occasion | Official Trailer", "Rise to the Occasion | Official Trailer", "x".repeat(140)],
  description: "Doug Pemberton inherits fifty billion dollars, on one condition.\r\n\r\n\r\n\r\nA comedy trailer.   \nMade with AI tools.",
  tags: ["rise to the occasion", "#comedy trailer", "Comedy Trailer", "inheritance comedy", ...Array.from({ length: 40 }, (_, i) => `a rather long filler tag number ${i}`)],
  hashtags: ["#Comedy", "trailer", "#short film", "#comedy", "#AIfilm", "#funny", "#inheritance"],
  thumbnail: { text: "fifty billion. one catch. really big", concept: "Doug stares in panic at a giant cheque held by Benny, who grins. Empty space on the right for the words.", who: ["doug", "Benny", "Nobody", "Narrator"] },
};

test("the YouTube text: written from the story, and kept within YouTube's limits", async () => {
  const io = memoryIO();
  const project = story(io);
  const config = mergeConfig({ llm: { provider: "fake" } });
  const asked = [];
  REGISTRY.llm.fake = async (req) => { asked.push(req); return "```json\n" + JSON.stringify(ANSWER) + "\n```"; };
  const notes = await Pub.writePublish({ project, config, ctx: { log() {} } });

  // What the model is given: the film, its people, every shot with what is said in it.
  assert.equal(asked[0].json, true);
  assert.match(asked[0].system, /prepare a short film or trailer for YouTube[^]*titles: five different titles[^]*thumbnail\.concept/);
  assert.match(asked[0].prompt, /TITLE OF THE FILM: Rise to the Occasion\n\nLENGTH: 8 seconds, 2 shots\n\nLOOK: Photorealistic live-action studio comedy\./);
  assert.match(asked[0].prompt, /- Doug: A nervous 37-year-old man in a navy store polo\./);
  assert.match(asked[0].prompt, /1\. Fifty billion: Doug learns he inherits fifty billion dollars[^\n]* Doug: "Billion\? With a B\?"\n2\. Operation Baby/);

  const p = project.publish;
  assert.equal(p.title, ANSWER.titles[0]);
  assert.equal(p.titles.length, 3, "the repeated title is dropped");
  assert.ok(p.titles[2].length === 100 && p.titles[2].endsWith("…"), "a title over 100 characters is cut to what YouTube takes");
  assert.equal(p.description, "Doug Pemberton inherits fifty billion dollars, on one condition.\n\nA comedy trailer.\nMade with AI tools.");
  // Tags: no "#", no repeats in another case, and no more than YouTube's 500 characters.
  const tags = Pub.splitTags(p.tags);
  assert.deepEqual(tags.slice(0, 3), ["rise to the occasion", "comedy trailer", "inheritance comedy"]);
  assert.ok(Pub.tagsLength(tags) <= 500 && Pub.tagsLength([...tags, "a rather long filler tag number 99"]) > 500);
  assert.match(notes.join("\n"), /tags after “[^”]+” were left out: YouTube takes 500 characters of tags/);
  // Hashtags: one word each, with "#", no repeats, the first few.
  assert.equal(p.hashtags, "#Comedy #trailer #shortfilm #AIfilm #funny");
  assert.match(notes.join("\n"), /1 hashtag\(s\) were left out/);
  // The thumbnail idea: a few words in capitals, and only people who are in the film.
  assert.deepEqual([p.thumbText, p.thumbWho], ["FIFTY BILLION. ONE CATCH. REALLY", ["Doug", "Benny"]]);
  assert.match(p.thumbConcept, /^Doug stares in panic/);
  assert.deepEqual(Pub.publishIssues(project), []);

  // As one text for the upload page.
  const text = Pub.youtubeText(project);
  assert.match(text, /^TITLE\nHe Inherits \$50 Billion\. There's One Catch\. \| Comedy Trailer\n\nOTHER TITLES\nRise to the Occasion \| Official Trailer\n/);
  assert.match(text, /DESCRIPTION\nDoug Pemberton inherits[^]*Made with AI tools\.\n\n#Comedy #trailer #shortfilm #AIfilm #funny\n\nTAGS \(paste into the Tags field\)\nrise to the occasion, comedy trailer, inheritance comedy/);

  // Edited by hand past the limits: said, not silently cut.
  p.title = "x".repeat(101); p.tags = Array.from({ length: 60 }, (_, i) => `some tag ${i}`).join(", ");
  assert.deepEqual(Pub.publishIssues(project).map((i) => i.level), ["warn", "warn"]);
  await assert.rejects(Pub.writePublish({ project: P.newProject(), config, ctx: {} }), /no story yet/);
});

test("the thumbnail: 1280x720, the film's characters from their reference pictures, the words spelled out", async () => {
  const io = memoryIO();
  const project = story(io);
  const config = mergeConfig({ image: { provider: "fake", providers: { fake: { maxRefImages: 14 } } } });
  Pub.applyPublish(project, ANSWER);
  project.publish.thumbText = "ONE CATCH";
  const asked = [];
  REGISTRY.image.fake = async (req) => { asked.push(req); return { bytes: new Uint8Array(900000), ext: "png" }; };
  const take = await Pub.generateThumbnail({ project, config, io, ctx: { log() {} } });

  const req = asked[0];
  assert.deepEqual([req.width, req.height, req.aspectRatio], [1280, 720, "16:9"]);
  assert.deepEqual(req.refs.map((r) => [r.kind, r.name, r.file]), [["character", "Doug", "sheets/doug.png"], ["character", "Benny", "sheets/benny.png"]]);
  assert.match(req.prompt, /^Photorealistic live-action studio comedy\. A YouTube thumbnail in 16:9\. Doug stares in panic at a giant cheque held by Benny/);
  assert.match(req.prompt, /Large lettering reads "ONE CATCH" in very thick bold capitals with a dark outline[^]*spelled exactly as quoted/);
  assert.match(req.prompt, /Doug is the character shown in reference image 1[^]*Benny is the character shown in reference image 2/);
  assert.doesNotMatch(req.prompt, /The scene takes place/);
  assert.deepEqual([take.file, take.version, take.text, take.bytes], ["publish/thumbnail_v1.png", 1, "ONE CATCH", 900000]);
  assert.ok(io.files.has("publish/thumbnail_v1.png"));
  assert.equal(project.publish.thumbnail, take);

  // Another take goes beside it; without words there is no lettering in the request.
  project.publish.thumbText = "";
  const second = await Pub.generateThumbnail({ project, config, io, ctx: { log() {} } });
  assert.deepEqual([second.version, P.takesOf(project.publish, "thumbnail").length], [2, 2]);
  assert.doesNotMatch(asked[1].prompt, /lettering/);
  P.selectTake(project.publish, "thumbnail", take.file);
  assert.match(Pub.youtubeText(project), /THUMBNAIL\npublish\/thumbnail_v1\.png/);
  // A file over YouTube's 2 MB is said so (the panel makes a JPG copy where it can).
  project.publish.thumbnail.bytes = 3 * 1024 * 1024;
  assert.match(Pub.publishIssues(project).map((i) => i.msg).join(" "), /The thumbnail file is 3\.0 MB; YouTube takes 2 MB/);
  project.publish.thumbnail.jpg = "publish/thumbnail_v1.jpg";
  assert.deepEqual(Pub.publishIssues(project), []);
  // Nothing to draw from.
  const empty = P.newProject();
  await assert.rejects(Pub.generateThumbnail({ project: empty, config, io, ctx: {} }), /Say what the thumbnail shows first/);
});
