/* The Qwen3-TTS voice server's acted lines (qwen-tts/server.py), run in Python with stand-in models: a line
 * with a delivery note is acted out, the try most like the saved voice is kept, and the saved voice is
 * used when none is close enough. Skipped where Python 3 with numpy is not installed. */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { spawnSync } = require("node:child_process");

const SERVER = path.join(__dirname, "..", "qwen-tts", "server.py");
const havePython = (() => { try { return spawnSync("python3", ["-I", "-c", "import numpy"], { encoding: "utf8" }).status === 0; } catch { return false; } })();

const SCRIPT = String.raw`
import importlib.util, json, sys, tempfile
import numpy as np
spec = importlib.util.spec_from_file_location("server", sys.argv[1])
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)

class Item:
    def __init__(self, emb): self.ref_spk_embedding = emb

calls = []
class Design:
    def __init__(self): self.n = 0
    def generate_voice_design(self, text, language, instruct):
        calls.append(("design", text, instruct))
        if text == server.REFERENCE_TEXT: return [np.array([0.0], dtype=np.float32)], 24000  # the saved voice's clip
        self.n += 1
        return [np.array([float(self.n)], dtype=np.float32)], 24000   # try n sounds like "n"
class Base:
    def create_voice_clone_prompt(self, ref_audio, ref_text=None, x_vector_only_mode=False):
        if isinstance(ref_audio, tuple): return [Item(float(ref_audio[0][0]))]
        return [Item("saved")]
    def generate_voice_clone(self, text, language, voice_clone_prompt):
        calls.append(("clone", text))
        return [np.array([99.0], dtype=np.float32)], 24000

def run(scores, mode="expressive", instructions="angry", tries=3, likeness=0.7):
    calls.clear()
    e = server.Engine(tempfile.mkdtemp())
    fakes = {"design": Design(), "base": Base()}
    e.model = lambda kind: fakes[kind]
    e._seed = lambda s: None
    e.preset = lambda v: None
    e.likeness = lambda a, b: scores.get(a, 0.0)
    samples, rate, how = e.speak("Get out.", voice="a tired man in his fifties, low and rough", instructions=instructions, mode=mode, tries=tries, likeness=likeness)
    return {"take": float(samples[0]), "how": how, "calls": [c[0] for c in calls if c[1] == "Get out."]}

print(json.dumps({
    "best": run({1.0: 0.62, 2.0: 0.76, 3.0: 0.71}),
    "early": run({1.0: 0.95}),
    "none": run({1.0: 0.3, 2.0: 0.4, 3.0: 0.5}),
    "plain": run({}, instructions=""),
    "consistent": run({}, mode="consistent"),
    "old_auto": run({1.0: 0.9}, mode="auto"),
}))
`;

test("acted lines: up to three tries, the one most like the saved voice is kept, the saved voice when none is close", { skip: !havePython && "python3 with numpy is not installed" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-qwen-"));
  const script = path.join(dir, "check.py");
  fs.writeFileSync(script, SCRIPT);
  const r = spawnSync("python3", ["-I", script, SERVER], { encoding: "utf8", cwd: dir });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split("\n").pop());
  // Three tries; the second (0.76) is the most like them.
  assert.deepEqual([out.best.take, out.best.calls], [2, ["design", "design", "design"]]);
  assert.match(out.best.how, /^acted, likeness 0\.76 \(tries 0\.62, 0\.76, 0\.71\)$/);
  // Clearly them at once: no more tries.
  assert.deepEqual([out.early.take, out.early.calls.length], [1, 1]);
  // None close enough: the saved voice says it.
  assert.equal(out.none.take, 99);
  assert.deepEqual(out.none.calls, ["design", "design", "design", "clone"]);
  assert.match(out.none.how, /^saved voice: the acted takes were not like them \(likeness 0\.30, 0\.40, 0\.50, needs 0\.70\)$/);
  // No delivery note, or "consistent": the saved voice, nothing designed for the line.
  assert.deepEqual([out.plain.take, out.plain.calls, out.plain.how], [99, ["clone"], "saved voice"]);
  assert.deepEqual([out.consistent.take, out.consistent.calls], [99, ["clone"]]);
  // The old "auto" is the same as expressive now.
  assert.match(out.old_auto.how, /^acted, likeness 0\.90/);
});
