const test = require("node:test");
const assert = require("node:assert/strict");
const B = require("../lib/breakdown.js");

test("screenplay: sluglines set where/when, cues, parentheticals, extensions, CAPS names in action", () => {
  const shots = B.parseScript(`INT. WIZARD TOWER - NIGHT

Candles flicker. MERLIN hunches over a spellbook.
[motion: slow push-in on Merlin]
[framing: medium shot]

MERLIN (V.O.)
(tired)
Another night,
another spell.

OWL: Hoo.

SHOT: Close on the owl
The owl blinks.

EXT. FOREST - DAWN
[duration: 7]
> The forest woke slowly.`);
  assert.equal(shots.length, 3);
  const [a, b, c] = shots;
  assert.equal(a.title, "Candles flicker.");
  assert.deepEqual([a.location, a.time, a.framing], ["Wizard Tower", "Night", "medium shot"]);
  assert.equal(a.motionPrompt, "slow push-in on Merlin");
  assert.deepEqual(a.characters, ["Merlin", "Owl"]);
  assert.deepEqual(a.lines.map((l) => [l.speaker, l.text, l.direction]), [
    ["Merlin", "Another night, another spell.", "tired"],
    ["Owl", "Hoo.", ""],
  ]);
  assert.deepEqual([b.title, b.location, b.time], ["Close on the owl", "Wizard Tower", "Night"], "shot inherits the scene's location");
  assert.deepEqual(b.characters, ["Owl"], "owl detected in action text");
  assert.deepEqual([c.location, c.time, c.duration], ["Forest", "Dawn", 7]);
  assert.deepEqual(c.characters, [], "narrator is never a visible character");
});

test("explicit labels override inference", () => {
  const [s] = B.parseScript(`SHOT: Feast
[who: Merlin & Owl, Cat]
[where: great hall]
[when: evening]
Everyone eats. MERLIN: Delicious.`);
  assert.deepEqual(s.characters, ["Merlin", "Owl", "Cat"]);
  assert.deepEqual([s.location, s.time], ["Great Hall", "Evening"]);
});

test("SHOT markers and inline dialogue for known mixed-case cast", () => {
  const shots = B.parseScript(`## Shot 1: Opening
A castle on a hill.
Merlin: Welcome.
Note: this should stay action because Note is not cast.
SHOT 2 - The Hall
---
Third shot action.`, { cast: [{ name: "Merlin" }] });
  assert.equal(shots.length, 3);
  assert.equal(shots[0].title, "Opening");
  assert.deepEqual(shots[0].lines.map((l) => l.speaker), ["Merlin"]);
  assert.match(shots[0].description, /Note: this should stay/);
  assert.equal(shots[1].title, "The Hall");
  assert.equal(shots[2].description, "Third shot action.");
});

test("paragraph mode: dialogue-only paragraphs attach to the previous shot", () => {
  const shots = B.parseScript(`A tower at dusk.

> Long ago...

WIZARD
Where is my wand?

A cat on a table.
CAT: Under you.`);
  assert.equal(shots.length, 2);
  assert.equal(shots[0].lines.length, 2);
  assert.equal(shots[1].lines[0].speaker, "Cat");
});

test("parseSlug", () => {
  assert.deepEqual(B.parseSlug("INT. WIZARD TOWER - NIGHT"), { location: "Wizard Tower", time: "Night" });
  assert.deepEqual(B.parseSlug("EXT. FOREST"), { location: "Forest", time: "" });
  assert.deepEqual(B.parseSlug("INT./EXT. CAR – MOVING – DAY"), { location: "Car", time: "Day" });
});

test("AI breakdown: labels, designs and limits in the system prompt", () => {
  const sys = B.breakdownSystem({ maxSeconds: 8, minSeconds: 2 });
  assert.match(sys, /2-8 seconds/);
  const json = B.extractJson('```json\n{"characters":[{"name":"MERLIN","description":"old wizard"}],"locations":[{"name":"Tower","description":"stone"}],"shots":[{"title":"A","characters":["Merlin","Narrator"],"location":"tower","time":"night","framing":"wide","action":"Merlin reads","image_prompt":"img","lines":[{"speaker":"NARRATOR","text":"Hi"},{"speaker":"x","text":"  "}]}]}\n```');
  const r = B.normalizeBreakdown(json, { defaultDuration: 4 });
  const s = r.shots[0];
  assert.deepEqual([s.imagePrompt, s.description, s.location, s.time, s.framing, s.duration], ["img", "Merlin reads", "Tower", "Night", "wide", 4]);
  assert.deepEqual(s.characters, ["Merlin"]);
  assert.equal(s.lines.length, 1);
  assert.deepEqual(r.characters, [{ name: "Merlin", description: "old wizard", traits: {} }]);
  assert.equal(r.locations[0].name, "Tower");
  assert.throws(() => B.normalizeBreakdown({ nope: 1 }));
});
