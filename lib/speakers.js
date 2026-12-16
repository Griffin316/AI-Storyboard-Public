/* Who speaks in a voice-driven shot, said so that the video model moves the right mouth.
 *
 * An audio-driven video model (LTX 2.5 audio-to-video) hears the voices of the shot and has to decide
 * whose lips move. With two people in the frame it often picks the wrong one. The prompt therefore
 * names each speaker by where they are in the frame and what they look like, gives the words they say in
 * the order they are heard, and says that everyone else keeps their mouth closed and listens.
 *
 * Where people are in the frame comes from the shot's staging: the positions the staging model gave
 * (shot.framePos), or, for a staging written before it gave them, the words of the staging itself
 * ("Doug stands frame-left…"). */

const D = require("./design.js");
const { NARRATOR } = require("./breakdown.js");

const clean = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim();
const SIDES = { left: "frame-left", centre: "in the centre of the frame", right: "frame-right" };

/** "frame-left", "Left", "on the right of the frame", "middle" → "left" | "centre" | "right" | "". */
function normSide(v) {
  const s = clean(v).toLowerCase();
  if (!s) return "";
  if (/\b(left)\b/.test(s)) return "left";
  if (/\b(right)\b/.test(s)) return "right";
  if (/\b(centre|center|middle|central)\b/.test(s)) return "centre";
  return "";
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Where each person of the shot is in the frame: { name: "left" | "centre" | "right" } for those it is
 * known for. From the staging's own answer when it still fits the shot, else read from its words.
 */
function framePositions(project, shot) {
  const cast = D.shotCast(project, shot).map((c) => c.name);
  const out = {};
  const staging = D.currentStaging(shot);
  if (shot.framePos && staging && shot.framePosFor === shot.stagingFor) {
    for (const n of cast) {
      const k = Object.keys(shot.framePos).find((x) => x.toLowerCase() === n.toLowerCase());
      const side = k && normSide(shot.framePos[k]);
      if (side) out[n] = side;
    }
    if (Object.keys(out).length) return out;
  }
  if (!staging) return out;
  // Read from the words: what follows each name, up to the next name, says where that person is.
  const hits = [];
  for (const n of cast) for (const m of staging.matchAll(new RegExp(`\\b${escape(n)}\\b`, "gi"))) hits.push({ n, at: m.index, end: m.index + m[0].length });
  hits.sort((a, b) => a.at - b.at);
  hits.forEach((h, i) => {
    if (out[h.n]) return;
    const next = hits.slice(i + 1).find((x) => x.n !== h.n);
    const stop = Math.min(next ? next.at : staging.length, h.end + 140);
    const bit = staging.slice(h.end, stop).split(/(?<=[.;])\s/)[0];
    const m = /\b(frame[- ]left|left of (the )?frame|on the left|left side|left third|frame[- ]right|right of (the )?frame|on the right|right side|right third|(in the )?(centre|center|middle) of (the )?frame|frame[- ]centre|frame[- ]center|centre frame|center frame)\b/i.exec(bit);
    const side = m && normSide(m[0]);
    if (side) out[h.n] = side;
  });
  return out;
}

/** A few words to tell someone apart in the picture: "a tall man in a brown leather jacket". */
function lookOf(c) {
  const t = c.traits || {};
  const words = clean(c.description) || [t.age, t.build, t.hair, t.outfit].map(clean).filter(Boolean).join(", ");
  const first = words.split(/(?<=[.;])\s/)[0].replace(/[.;]$/, "");
  return first.split(" ").slice(0, 14).join(" ");
}

/**
 * What a voice-driven shot's prompt says about speech: who speaks, where they are, what they say, in
 * order, and who keeps quiet. "" when no one in the picture speaks.
 */
function speechPrompt(project, shot, lines) {
  const cast = D.shotCast(project, shot);
  if (!cast.length || !lines.length) return "";
  const pos = framePositions(project, shot);
  const who = (name) => {
    const c = cast.find((x) => x.name.toLowerCase() === String(name).toLowerCase());
    if (!c) return name;
    const where = pos[c.name] ? `, ${SIDES[pos[c.name]]}` : "";
    const look = lookOf(c);
    return `${c.name}${where}${look ? ` (${look})` : ""}`;
  };
  const speakers = [...new Set(lines.map((l) => String(l.speaker).toLowerCase()))];
  const same = (a, b) => String(a.speaker).toLowerCase() === String(b.speaker).toLowerCase();
  const said = lines.map((l, i) => `${i ? "Then " : ""}${who(l.speaker)} ${i === 0 ? "says" : same(l, lines[i - 1]) ? "goes on" : "answers"}: "${clean(l.text)}"`);
  const quiet = cast.filter((c) => !speakers.includes(c.name.toLowerCase()) && c.name !== NARRATOR).map((c) => who(c.name));
  const one = speakers.length === 1;
  return [
    one ? `Only ${who(lines[0].speaker)} speaks in this shot; the voice heard is theirs and only their lips move.` : "The voices heard belong to these people, one after the other; only the one speaking moves their lips.",
    ...said.map((s) => (/["”]$/.test(s) ? s : `${s.replace(/\.$/, "")}.`)),
    quiet.length ? `${quiet.join(" and ")} ${quiet.length === 1 ? "does" : "do"} not speak: mouth closed, listening.` : "",
  ].filter(Boolean).join(" ");
}

module.exports = { SIDES, normSide, framePositions, lookOf, speechPrompt };
