/* Songs split into vocals and instrumental (UVR's models through audio-separator, run by the CEP host in
 * a Python of its own): how a split song is mixed, the host's runner (with a stand-in Python), the
 * separation script (with a stand-in separator), the Score tab's button and the assistant's tool. */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const A = require("../lib/audio.js");
const P = require("../lib/pipeline.js");
const B = require("../lib/breakdown.js");
const D = require("../lib/design.js");
const Score = require("../lib/score.js");
const { mergeConfig } = require("../lib/config.js");
const { REGISTRY } = require("../lib/providers.js");
const { createTools } = require("../lib/assistant.js");
const { memoryIO } = require("./helpers.js");
const { boot, JSDOM } = require("./panel-boot.js");

const tone = (seconds, amp, rate = 16000) => { const ch = new Float32Array(Math.round(seconds * rate)); for (let i = 0; i < ch.length; i++) ch[i] = amp * Math.sin((2 * Math.PI * 330 * i) / rate); return A.encodeWav([ch, ch.slice()], rate, 16); };

function story() {
  const project = P.newProject("Alley");
  project.shots = B.parseScript("EXT. BOARDWALK - NIGHT\nMILO leans on the Buick.\nMILO: Legal?\n\nEXT. BEACH - NIGHT\nThe pier lights go out.");
  D.syncEntities(project);
  const line = project.shots[0].lines[0];
  line.audio = { file: "audio/l1.wav", duration: 2, key: "k", version: 1 };
  const cue = Score.newCue("music", { title: "Song", shot: project.shots[0].id, toShot: project.shots[1].id, prompt: "a song", by: "user" });
  cue.audio = { file: "score/song.wav", duration: 30, key: "x", version: 1, sung: true, stems: { vocals: "score/stems/s/vocals.wav", instrumental: "score/stems/s/instrumental.wav", peak: 0.8, model: "m" } };
  cue.audioTakes = [cue.audio];
  Score.ensureScore(project).cues.push(cue);
  return { project, cue };
}
const musicMembers = (plan) => plan.clips.filter((c) => c.members).flatMap((c) => c.members);

test("a split song: the instrumental throughout and the vocals between the lines, or the instrumental alone; both at the song's own level", async () => {
  const { project, cue } = story();
  const config = mergeConfig({ score: { duckMusic: 9 } });
  // Not set: the take as it is, sung, ducked as a song.
  let ms = musicMembers(Score.planScore(project, config, { audioTracks: 4 }));
  assert.deepEqual(ms.map((m) => m.file), ["score/song.wav"]);
  assert.equal(ms[0].duck.depth, 24);
  // Between the lines.
  cue.vocals = "gaps";
  ms = musicMembers(Score.planScore(project, config, { audioTracks: 4 }));
  assert.deepEqual(ms.map((m) => m.file), ["score/stems/s/instrumental.wav", "score/stems/s/vocals.wav"]);
  const [inst, voc] = ms;
  assert.deepEqual([inst.peak, voc.peak], [0.8, 0.8], "brought to level by the whole song's peak");
  assert.equal(inst.duck.depth, 9, "the instrumental drops as instrumental music does");
  assert.equal(voc.duck.depth, 60, "the vocals are gone while somebody speaks");
  assert.ok(voc.duck.windows[0][0] < inst.duck.windows[0][0] && voc.duck.windows[0][1] > inst.duck.windows[0][1], "a little earlier and later");
  assert.deepEqual([voc.offset, voc.duration, voc.fadeIn, voc.fadeOut], [inst.offset, inst.duration, inst.fadeIn, inst.fadeOut], "in step");
  // Out.
  cue.vocals = "off";
  assert.deepEqual(musicMembers(Score.planScore(project, config, { audioTracks: 4 })).map((m) => m.file), ["score/stems/s/instrumental.wav"]);
  // Not split yet (a new take): whole.
  cue.audio = { file: "score/song2.wav", duration: 30, key: "x", version: 2 };
  assert.equal(Score.stemMode(cue), "");
  assert.deepEqual(musicMembers(Score.planScore(project, config, { audioTracks: 4 })).map((m) => m.file), ["score/song2.wav"]);
  // A split take of a file that is not a WAV is mixed: its stems are.
  cue.audio = { file: "uploads/song.mp3", duration: 30, key: "", version: 3, user: true, stems: { vocals: "v.wav", instrumental: "i.wav", peak: 0.5 } };
  cue.vocals = "gaps";
  const plan = Score.planScore(project, config, { audioTracks: 4 });
  assert.ok(!plan.clips.some((c) => c.raw), "not placed as it is");

  // The mix: a part of a piece is levelled by the piece's peak.
  const half = A.decodeAudio(tone(1, 0.4));
  const mix = (peak) => A.peakOf({ sampleRate: 16000, channels: A.renderMix({ seconds: 1, sampleRate: 16000, members: [{ audio: half, offset: 0, duration: 1, level: 0, ...(peak ? { peak } : {}) }] }).slice(0, 2) });
  assert.ok(Math.abs(mix(0) - 1) < 0.02, "alone: to full level");
  assert.ok(Math.abs(mix(0.8) - 0.5) < 0.02, "a part at 0.4 of a song peaking at 0.8: half");
});

test("the host sets the separator up in a Python of its own and runs it; a failure says why", { skip: process.platform === "win32" && "a stand-in Python is a shell script" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-stems-"));
  process.env.AISB_STEMS_DIR = dir;
  const host = require("../cep/host.js");
  try {
    const bin = path.join(dir, ".venv", "bin");
    fs.mkdirSync(bin, { recursive: true });
    // A stand-in Python: writes the two files where asked and says so, as separate.py does.
    fs.writeFileSync(path.join(bin, "python"), `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const a = process.argv.slice(2), arg = (k) => a[a.indexOf(k) + 1];
fs.appendFileSync(${JSON.stringify(path.join(dir, "calls.txt"))}, JSON.stringify(a) + "\\n");
if (arg("--input").includes("broken")) { console.log(JSON.stringify({ error: "RuntimeError: out of memory" })); process.exit(1); }
if (arg("--input").includes("needs-audioread") && !fs.existsSync(${JSON.stringify(path.join(dir, "fixed"))})) { console.log(JSON.stringify({ error: "ModuleNotFoundError: No module named 'audioread'" })); process.exit(1); }
fs.mkdirSync(arg("--out"), { recursive: true });
console.error(" 50%|#####     | 5/10");
for (const k of ["vocals", "instrumental"]) fs.writeFileSync(path.join(arg("--out"), k + ".wav"), "RIFF");
console.log("loading model");
console.log(JSON.stringify({ vocals: path.join(arg("--out"), "vocals.wav"), instrumental: path.join(arg("--out"), "instrumental.wav"), peak: 0.91, model: arg("--model") }));
`, { mode: 0o755 });
    assert.equal(host.stemsInstalled(), false, "not set up until it says so");
    fs.writeFileSync(path.join(dir, ".ready"), "2026-12-01\npackages: audio-separator[gpu] static-ffmpeg\n");
    assert.equal(host.stemsInstalled(), false, "set up by an earlier version without all its packages: topped up first");
    const pkgs = process.platform === "darwin" ? "audio-separator[cpu]" : "audio-separator[gpu]";
    fs.writeFileSync(path.join(dir, ".ready"), `2026-12-15\npackages: ${pkgs} static-ffmpeg audioread soundfile\n`);
    assert.equal(host.stemsInstalled(), true);
    const lines = [];
    const out = path.join(dir, "out");
    const r = await host.separateStems({ input: "/story/score/song.wav", outDir: out, model: "model_bs_roformer_ep_317_sdr_12.9755.ckpt", onLine: (l) => lines.push(l) });
    assert.deepEqual(r, { ok: true, vocals: path.join(out, "vocals.wav"), instrumental: path.join(out, "instrumental.wav"), peak: 0.91, model: "model_bs_roformer_ep_317_sdr_12.9755.ckpt" });
    assert.ok(lines.some((l) => /50%\|/.test(l)), "its progress reaches the panel");
    assert.equal(fs.readFileSync(path.join(dir, "separate.py"), "utf8"), fs.readFileSync(path.join(__dirname, "..", "stems", "separate.py"), "utf8"), "the shipped script is put beside it");
    const call = JSON.parse(fs.readFileSync(path.join(dir, "calls.txt"), "utf8").trim());
    assert.deepEqual(call.slice(1), ["--input", "/story/score/song.wav", "--out", out, "--models", path.join(dir, "models"), "--model", "model_bs_roformer_ep_317_sdr_12.9755.ckpt"]);
    // A Python module the separator misses: its package is installed (with uv) and the song separated again.
    const bin2 = path.join(dir, "uvbin");
    fs.mkdirSync(bin2, { recursive: true });
    fs.writeFileSync(path.join(bin2, "uv"), `#!/usr/bin/env node
require("fs").appendFileSync(${JSON.stringify(path.join(dir, "uv.txt"))}, JSON.stringify(process.argv.slice(2)) + "\\n");
require("fs").writeFileSync(${JSON.stringify(path.join(dir, "fixed"))}, "1");
`, { mode: 0o755 });
    process.env.AISB_UV = path.join(bin2, "uv"); // this one, not a uv the computer may have
    try {
      const again = await host.separateStems({ input: "/story/needs-audioread.wav", outDir: out });
      assert.equal(again.ok, true, JSON.stringify(again));
      const uvCalls = fs.readFileSync(path.join(dir, "uv.txt"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.deepEqual(uvCalls.map((c) => [c[0], c[1], c.at(-1)]), [["pip", "install", "audioread"]]);
    } finally { delete process.env.AISB_UV; }
    const bad = await host.separateStems({ input: "/story/broken.wav", outDir: out });
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, "RuntimeError: out of memory");
    assert.match(fs.readFileSync(path.join(dir, "stems.log"), "utf8"), /out of memory/, "the log keeps what it said");
  } finally {
    delete process.env.AISB_STEMS_DIR;
  }
});

const havePython = (() => { try { return spawnSync("python3", ["-I", "-c", "import numpy"], { encoding: "utf8" }).status === 0; } catch { return false; } })();

test("separate.py: the separator's two files are found, written as 16-bit WAVs, and the song's peak reported", { skip: !havePython && "Python 3 with numpy is not installed" }, () => {
  const script = String.raw`
import importlib.util, json, os, sys, tempfile, wave
import numpy as np
spec = importlib.util.spec_from_file_location("separate", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
class SF:
    @staticmethod
    def read(path, dtype="float32", always_2d=True):
        if path.endswith("song.wav"): return np.array([[0.5, -0.9], [0.1, 0.2]], dtype=np.float32), 44100
        return np.array([[2.0, -0.5, 0.1], [0.25, 0.0, 0.0]], dtype=np.float32), 44100
seen = {}
class Sep:
    def __init__(self, output_dir, model_file_dir, output_format): seen["init"] = [os.path.basename(os.path.dirname(output_dir)), model_file_dir, output_format]; self.out = output_dir
    def load_model(self, model_filename): seen["model"] = model_filename
    def separate(self, path):
        names = ["song_(Instrumental)_m.wav", "song_(Vocals)_m.wav"]
        for n in names: open(os.path.join(self.out, n), "w").close()
        return names
d = tempfile.mkdtemp()
song = os.path.join(d, "song.wav"); open(song, "w").close()
out = os.path.join(d, "stems")
res = m.separate(song, out, "model_bs_roformer_ep_317_sdr_12.9755.ckpt", "/models", Sep, SF, np)
with wave.open(res["vocals"]) as w: info = [w.getnchannels(), w.getsampwidth(), w.getframerate(), list(np.frombuffer(w.readframes(2), dtype="<i2"))]
left = sorted(os.listdir(out))
try:
    m.pick(["song_(Vocals)_m.wav"], d); bad = ""
except RuntimeError as e: bad = str(e)
print(json.dumps({"res": {k: (os.path.basename(v) if isinstance(v, str) and os.sep in v else v) for k, v in res.items()}, "seen": seen, "info": [int(x) if not isinstance(x, list) else [int(y) for y in x] for x in info], "left": left, "bad": bad}))
`;
  const r = spawnSync("python3", ["-I", "-c", script, path.join(__dirname, "..", "stems", "separate.py")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.deepEqual(got.res, { vocals: "vocals.wav", instrumental: "instrumental.wav", peak: 0.9, model: "model_bs_roformer_ep_317_sdr_12.9755.ckpt" });
  assert.deepEqual(got.seen, { init: ["stems", "/models", "WAV"], model: "model_bs_roformer_ep_317_sdr_12.9755.ckpt" });
  assert.deepEqual(got.info, [2, 2, 44100, [32767, -16383, 8191, 0]], "two channels of three, 16-bit, clipped");
  assert.deepEqual(got.left, ["instrumental.wav", "vocals.wav"], "its working files are cleared away");
  assert.match(got.bad, /the model gave no instrumental/);
});

test("the assistant splits a song and takes its vocals out", async () => {
  const { project, cue } = story();
  delete cue.audio.stems;
  const asked = [];
  const tools = createTools({ project: () => project, config: () => mergeConfig({}), save() {}, confirm: async () => true, separateStems: async (c) => { asked.push(c.vocals); c.audio.stems = { vocals: "v.wav", instrumental: "i.wav" }; return { ok: true }; } });
  const run = (n, a) => tools.find((t) => t.name === n).run(a);
  assert.deepEqual(await run("separate_vocals", { cues: [1], vocals: "off" }), { split: 1, failed: [], next: "the next Sync (or Fill cut) places the instrumental and the vocals" });
  assert.deepEqual(asked, ["off"]);
  assert.deepEqual([(await run("list_cues", {})).cues[0].split, (await run("list_cues", {})).cues[0].vocals], [true, "off"]);
  await run("update_cue", { cue: 1, vocals: "whole" });
  assert.equal(cue.vocals, undefined);
  cue.audio = null;
  await assert.rejects(run("separate_vocals", { cues: [1] }), /not made yet: generate it first/);
});

test("panel: Separate vocals on a music cue splits its take; then its vocals go between the lines; a new take is split too", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-stems-panel-"));
  const story0 = path.join(tmp, "Alley");
  fs.mkdirSync(story0);
  const b = await boot(tmp, story0);
  const { S } = b;
  REGISTRY.tts.fake = async () => ({ bytes: tone(1, 0.3), ext: "wav" });
  REGISTRY.score.fake = async () => ({ bytes: tone(12, 0.5), ext: "wav" });
  const calls = [];
  b.host.separateStems = async ({ input, outDir, model, onLine }) => {
    calls.push({ input, outDir, model });
    onLine(" 40%|####      | 4/10");
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "vocals.wav"), Buffer.from(tone(12, 0.2)));
    fs.writeFileSync(path.join(outDir, "instrumental.wav"), Buffer.from(tone(12, 0.3)));
    return { ok: true, vocals: path.join(outDir, "vocals.wav"), instrumental: path.join(outDir, "instrumental.wav"), peak: 0.5, model };
  };
  b.host.stemsInstalled = () => true;
  try {
    await b.click('[data-action="chooseFolder"]');
    S.project.shots = B.parseScript("EXT. BOARDWALK - NIGHT\nMILO leans on the Buick.\nMILO: Legal?");
    D.syncEntities(S.project);
    const cue = Score.newCue("music", { title: "Theme", shot: S.project.shots[0].id, toShot: S.project.shots[0].id, prompt: "a song", lyrics: "la la", by: "user" });
    Score.ensureScore(S.project).cues.push(cue);
    await b.click('[data-tab="score"]');
    await b.click(`[data-action="genCue"][data-cue="${cue.id}"]`);
    await b.until(() => cue.audio && !S.jobs.size, "the take");
    assert.ok(!calls.length, "not split until asked");
    await b.click(`[data-action="separateStems"][data-cue="${cue.id}"]`);
    await b.until(() => cue.audio.stems && !S.jobs.size, "split");
    assert.equal(calls[0].input, path.join(story0, cue.audio.file));
    assert.equal(calls[0].model, "model_bs_roformer_ep_317_sdr_12.9755.ckpt");
    assert.match(cue.audio.stems.vocals, /^score\/stems\/theme_v1_[\w-]+\/vocals\.wav$/);
    assert.deepEqual([cue.audio.stems.peak, cue.vocals], [0.5, "gaps"], "between the lines, once split");
    const sel = b.doc.querySelector(`select[data-bind="cue.${cue.id}.vocals"]`);
    assert.ok(sel && sel.value === "gaps");
    assert.ok(b.doc.querySelector(`[data-action="preview"][data-file="${cue.audio.stems.instrumental}"]`), "each part can be played");
    // A new take of a cue set so: split as well.
    await b.click(`[data-action="genCue"][data-cue="${cue.id}"]`);
    await b.until(() => cue.audio.version === 2 && cue.audio.stems && !S.jobs.size, "the new take, split");
    assert.equal(calls.length, 2);
  } finally {
    b.close();
  }
});
