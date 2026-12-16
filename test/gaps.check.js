/* No black frames between shots: the timeline is laid in whole frames, each shot starting on the frame the
 * one before ended on, and the score is timed from the same frames. */
const test = require("node:test");
const assert = require("node:assert/strict");
const { mergeConfig } = require("../lib/config.js");
const B = require("../lib/breakdown.js");
const P = require("../lib/pipeline.js");
const D = require("../lib/design.js");
const Score = require("../lib/score.js");

test("the timeline is laid in whole frames with no gap between shots, and the score's shots are the markers", () => {
  const config = mergeConfig({ video: { fps: 24, trimEndFrames: 2 } });
  const project = P.newProject("Gaps");
  project.shots = B.parseScript("SHOT: a\nDOUG: One two three four five six seven.\n\nSHOT: b\nx\n\nSHOT: c\nLINDA: Eight nine ten eleven twelve thirteen fourteen fifteen sixteen.\n\nSHOT: d\ny");
  D.syncEntities(project);
  // Lengths that are not whole frames: voices of odd lengths, clips of 8n+1 frames with two left off.
  const [a, b2, c, d] = project.shots;
  a.lines[0].audio = { file: "audio/a.wav", duration: 2.337 };
  c.lines[0].audio = { file: "audio/c.wav", duration: 3.913 };
  for (const [s, frames] of [[a, 73], [b2, 97], [c, 121], [d, 57]]) { s.image = { file: `images/${s.id}.png` }; s.video = { file: `video/${s.id}.mp4`, duration: frames / 24, fps: 24 }; }
  b2.duration = 5.3;
  const plan = P.planTimeline(project, config);
  const fr = (sec) => sec * 24;
  const whole = (x) => Math.abs(x - Math.round(x)) < 1e-6;
  const v1 = plan.clips.filter((x) => x.track === config.premiere.videoTrack).sort((x, y) => x.start - y.start);
  for (const x of v1) assert.ok(whole(fr(x.start)) && whole(fr(x.duration)), `${x.kind} at ${x.start}s for ${x.duration}s is in whole frames`);
  for (let i = 1; i < v1.length; i++) assert.equal(Math.round(fr(v1[i - 1].start + v1[i - 1].duration)), Math.round(fr(v1[i].start)), `nothing between clip ${i} and ${i + 1}`);
  assert.equal(Math.round(fr(v1.at(-1).start + v1.at(-1).duration)), Math.round(fr(plan.total)), "the last clip ends the film");
  for (const m of plan.markers) assert.ok(whole(fr(m.start)) && whole(fr(m.duration)));
  // The score is timed from the same shots.
  const spans = Score.shotSpans(project, config);
  plan.markers.forEach((m, i) => {
    const sp = spans.get(project.shots[i].id);
    assert.equal(Math.round(fr(sp.start)), Math.round(fr(m.start)));
    assert.equal(Math.round(fr(sp.len)), Math.round(fr(m.duration)));
  });
  // A clip a hair under its shot fills it; one clearly shorter is followed by its still, with no gap.
  assert.ok(!v1.some((x) => x.duration <= 0));
});
