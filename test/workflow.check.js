const test = require("node:test");
const assert = require("node:assert/strict");
const W = require("../lib/workflow.js");
const D = require("../lib/design.js");
const P = require("../lib/pipeline.js");
const { parseScript } = require("../lib/breakdown.js");
const { fillTemplate } = require("../lib/util.js");
const { mergeConfig } = require("../lib/config.js");
const { getProvider } = require("../lib/providers.js");

// Same shape as a stock ComfyUI text-to-image export: the prompt is an empty text node that goes
// through a prompt-rewriting LLM and a switch before it reaches the encoder; size comes from a selector node.
const stock = () => ({
  9: { inputs: { filename_prefix: "image_t2i", images: ["18:8", 0] }, class_type: "SaveImage", _meta: { title: "Save Image" } },
  19: { inputs: { aspect_ratio: "1:1 (Square)", megapixels: 1 }, class_type: "ResolutionSelector" },
  27: { inputs: { prompt: "an unrelated prompt in a node that feeds nothing" }, class_type: "LayoutPrompt" },
  "18:17": { inputs: { value: "" }, class_type: "PrimitiveStringMultiline", _meta: { title: "Text (Multiline)" } },
  "18:14": { inputs: { value: "You are the prompt upsampler." }, class_type: "PrimitiveStringMultiline", _meta: { title: "Text (System prompt)" } },
  "18:12": { inputs: { clip_name: "llm.safetensors", type: "flux" }, class_type: "CLIPLoader" },
  "18:11": { inputs: { prompt: ["18:17", 0], "sampling_mode.seed": 0, sampling_mode: "on", clip: ["18:12", 0], system_prompt: ["18:14", 0] }, class_type: "TextGenerate" },
  "18:16": { inputs: { switch: true, on_false: ["18:17", 0], on_true: ["18:11", 0] }, class_type: "ComfySwitchNode" },
  "18:13": { inputs: { source: ["18:16", 0] }, class_type: "PreviewAny" },
  "18:2": { inputs: { clip_name: "enc.safetensors", type: "flux" }, class_type: "CLIPLoader" },
  "18:4": { inputs: { text: ["18:13", 0], clip: ["18:2", 0] }, class_type: "CLIPTextEncode", _meta: { title: "Positive Prompt" } },
  "18:5": { inputs: { text: "", clip: ["18:2", 0] }, class_type: "CLIPTextEncode", _meta: { title: "Negative Prompt" } },
  "18:6": { inputs: { width: ["19", 0], height: ["19", 1], batch_size: 1 }, class_type: "EmptyFlux2LatentImage" },
  "18:7": { inputs: { seed: 589230860055557, steps: 50, sampler_name: "euler", scheduler: "simple", model: ["18:1", 0], positive: ["18:4", 0], negative: ["18:5", 0], latent_image: ["18:6", 0] }, class_type: "KSampler" },
  "18:1": { inputs: { unet_name: "model.safetensors" }, class_type: "UNETLoader" },
  "18:8": { inputs: { samples: ["18:7", 0], vae: ["18:3", 0] }, class_type: "VAEDecode" },
  "18:3": { inputs: { vae_name: "vae.safetensors" }, class_type: "VAELoader" },
});

test("a workflow straight from ComfyUI gets its placeholders placed automatically", () => {
  const wf = stock();
  assert.deepEqual(W.missingPlaceholders(wf, "image"), ["prompt"]);
  const r = W.autoPlaceholders(wf, "image");
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.placed.map((p) => `${p.name}@${p.id}.${p.input}`), [
    "prompt@18:17.value", "negative_prompt@18:5.text", "seed@18:7.seed", "width@18:6.width", "height@18:6.height", "filename_prefix@9.filename_prefix",
  ]);
  // The system prompt of the rewriting LLM, its own seed and unrelated nodes are left alone; the original is not modified.
  assert.equal(r.workflow["18:14"].inputs.value, "You are the prompt upsampler.");
  assert.equal(r.workflow["18:11"].inputs["sampling_mode.seed"], 0);
  assert.equal(r.workflow["27"].inputs.prompt, "an unrelated prompt in a node that feeds nothing");
  assert.equal(wf["18:17"].inputs.value, "");

  const run = fillTemplate(r.workflow, { prompt: "A wizard", negative_prompt: "", seed: 42, width: 1280, height: 704, filename_prefix: "aistoryboard/x" });
  assert.equal(run["18:17"].inputs.value, "A wizard");
  assert.deepEqual([run["18:7"].inputs.seed, run["18:6"].inputs.width, run["18:6"].inputs.height], [42, 1280, 704], "numbers stay numbers");
  assert.match(W.describePlaced(r.placed), /\{\{prompt\}\} → Text \(Multiline\) \(18:17, value\)/);

  // Running it again changes nothing.
  assert.deepEqual(W.autoPlaceholders(r.workflow, "image").placed, []);
});

test("video workflows: image, audio, prompts through a conditioning node, frames", () => {
  const wf = {
    1: { inputs: { image: "example.png" }, class_type: "LoadImage" },
    2: { inputs: { audio: "voice.wav" }, class_type: "LoadAudio" },
    3: { inputs: { text: "a cat", clip: ["9", 0] }, class_type: "CLIPTextEncode" },
    4: { inputs: { text: "blurry", clip: ["9", 0] }, class_type: "CLIPTextEncode" },
    5: { inputs: { positive: ["3", 0], negative: ["4", 0], frame_rate: 24 }, class_type: "LTXVConditioning" },
    6: { inputs: { width: 768, height: 512, length: 97, batch_size: 1 }, class_type: "EmptyLTXVLatentVideo" },
    7: { inputs: { noise_seed: 5 }, class_type: "RandomNoise" },
    8: { inputs: { positive: ["5", 0], negative: ["5", 1], cfg: 3 }, class_type: "CFGGuider" },
    9: { inputs: { clip_name: "t5.safetensors" }, class_type: "CLIPLoader" },
    10: { inputs: { filename_prefix: "video/out", fps: 24 }, class_type: "SaveVideo" },
  };
  const motion = W.autoPlaceholders(wf, "video", "workflow");
  assert.deepEqual(motion.placed.map((p) => `${p.name}@${p.id}`).sort(), ["filename_prefix@10", "frames@6", "height@6", "image@1", "negative_prompt@4", "prompt@3", "seed@7", "width@6"]);
  assert.equal(motion.workflow["2"].inputs.audio, "voice.wav", "audio only for the lip-sync slot");
  const lip = W.autoPlaceholders(wf, "video", "lipsyncWorkflow");
  assert.equal(lip.workflow["2"].inputs.audio, "{{audio}}");
  assert.deepEqual(lip.missing, []);
  // Nothing recognisable: says what is still missing instead of guessing.
  assert.deepEqual(W.autoPlaceholders({ 1: { inputs: { foo: 1 }, class_type: "Mystery" } }, "video").missing, ["image"]);
});

test("a ComfyUI workflow that cannot receive the prompt is refused and flagged", async () => {
  const config = mergeConfig({ image: { provider: "comfyui", providers: { comfyui: { workflow: stock() } } } });
  assert.match(P.configIssues(config).join("\n"), /image workflow has no \{\{prompt\}\} placeholder/);
  await assert.rejects(getProvider(config, "image").run({ prompt: "x" }, {}), /no \{\{prompt\}\} placeholder/);
  config.image.providers.comfyui.workflow = W.autoPlaceholders(stock(), "image").workflow;
  assert.deepEqual(P.configIssues(config), []);
});

test("several labels on one line, alone or after other text", () => {
  const shots = parseScript([
    "SHOT: Baking cookies",
    "[who: Claire, Owen] [where: Hollis Kitchen] [when: Evening] [framing: medium shot, warm light]",
    "Claire slides a tray into the oven. [duration: 7]",
    "CLAIRE: Almost done.",
    "",
    "SHOT: Snowy street [who: Owen] [when: dusk]",
    "Owen walks home.",
  ].join("\n"));
  assert.deepEqual(shots.map((s) => [s.title, s.characters, s.location, s.time, s.framing, s.duration, s.description]), [
    ["Baking cookies", ["Claire", "Owen"], "Hollis Kitchen", "Evening", "medium shot, warm light", 7, "Claire slides a tray into the oven."],
    ["Snowy street", ["Owen"], "Hollis Kitchen", "Dusk", "", 5, "Owen walks home."],
  ]);
  assert.equal(shots[0].lines.length, 1);
});

test("projects broken down by the old parser are repaired on open", () => {
  const junk = "Owen] [where: Hollis Kitchen] [when: Evening] [framing: medium shot";
  const project = {
    shots: [
      { characters: ["Claire", junk, "Warm Light"], location: "", time: "", framing: "", lines: [{ speaker: "Claire" }] },
      { characters: ["Claire"], location: "Street", time: "", framing: "", lines: [] },
    ],
    cast: [
      { name: "Claire", sheets: [], description: "Baker" },
      { name: junk, sheets: [{ file: "sheets/x.png", version: 1 }], approvedSheet: "sheets/x.png" },
      { name: "Warm Light", sheets: [] },
    ],
    locations: [],
  };
  assert.equal(D.repairLabels(project), 1);
  assert.deepEqual([project.shots[0].characters, project.shots[0].location, project.shots[0].time, project.shots[0].framing], [["Claire", "Owen"], "Hollis Kitchen", "Evening", "medium shot, Warm Light"]);
  assert.deepEqual(project.cast.map((c) => c.name), ["Claire", "Owen"]);
  assert.deepEqual(project.locations.map((l) => l.name).sort(), ["Hollis Kitchen", "Street"]);
  assert.equal(D.repairLabels(project), 0, "nothing left to repair");
});

test("the text model wires the workflow; its answer is checked against the graph", async () => {
  const wf = stock();
  const prompt = W.wiringPrompt(wf, "image");
  assert.match(prompt, /\{\{prompt\}\} \(text\).*required/);
  assert.doesNotMatch(prompt, /\{\{audio\}\}|\{\{frames\}\}/, "only what an image workflow can use");
  assert.match(prompt, /\[18:11\] TextGenerate\n {4}prompt <- output 0 of \[18:17\]/, "links are readable");
  assert.match(W.wiringPrompt({ 1: { inputs: { text: "x".repeat(900) }, class_type: "T" } }, "image"), /… \(900 characters\)/, "long text is shortened");

  let asked;
  const reply = {
    placements: [
      { placeholder: "{{prompt}}", node: "27", input: "prompt", reason: "biggest prompt" }, // feeds nothing
      { placeholder: "prompt", node: "18:14", input: "value" }, // the rewriting LLM's system prompt, not the request
      { placeholder: "prompt", node: "18:17", input: "value" },
      { placeholder: "negative_prompt", node: "18:5", input: "text" },
      { placeholder: "seed", node: "18:7", input: "steps" }, // not a seed
      { placeholder: "seed", node: "18:7", input: "seed" },
      { placeholder: "width", node: "18:6", input: "width" },
      { placeholder: "height", node: "18:7", input: "sampler_name" }, // text, and a sampler setting
      { placeholder: "frames", node: "18:6", input: "batch_size" }, // not for image workflows
      { placeholder: "filename_prefix", node: "99", input: "filename_prefix" }, // no such node
    ],
    notes: ["The prompt passes through a rewriting LLM before it is encoded.", 7, ""],
  };
  const r = await W.wireWithModel(wf, "image", "workflow", async (req) => { asked = req; return "```json\n" + JSON.stringify(reply) + "\n```"; });
  assert.equal(asked.json, true);
  assert.equal(asked.system, W.WIRING_SYSTEM);
  const by = (who) => r.placed.filter((p) => p.by === who).map((p) => `${p.name}@${p.id}.${p.input}`);
  assert.deepEqual(by("ai"), ["prompt@18:17.value", "negative_prompt@18:5.text", "seed@18:7.seed", "width@18:6.width"]);
  assert.deepEqual(by("rules"), ["height@18:6.height", "filename_prefix@9.filename_prefix"], "rules fill what the model left out or got wrong");
  assert.deepEqual(r.rejected.map((x) => `${x.name}@${x.id}.${x.input}`), ["prompt@27.prompt", "prompt@18:14.value", "seed@18:7.steps", "height@18:7.sampler_name", "frames@18:6.batch_size", "filename_prefix@99.filename_prefix"]);
  assert.match(r.rejected[0].why, /reaches the positive conditioning/);
  assert.deepEqual(r.notes, ["The prompt passes through a rewriting LLM before it is encoded."]);
  assert.deepEqual(r.missing, []);
  assert.equal(wf["18:17"].inputs.value, "", "the loaded workflow is not modified");

  // A reply that is not JSON, or a failing model, surfaces as an error (the panel then keeps the rules' result).
  await assert.rejects(W.wireWithModel(wf, "image", "workflow", async () => "I cannot help with that"), /did not return JSON/);
  await assert.rejects(W.wireWithModel(wf, "image", "workflow", async () => { throw new Error("Missing API key"); }), /Missing API key/);
  // Nothing useful in the reply: the rules still wire it.
  const empty = await W.wireWithModel(wf, "image", "workflow", async () => '{"placements":[]}');
  assert.deepEqual(empty.missing, []);
  assert.ok(empty.placed.every((p) => p.by === "rules"));
});

/* ---------------- reference images ---------------- */

const { flux3KleinReferences, flux3KleinText, builtinImageWorkflows } = require("../lib/preset-workflows.js");

test("built-in FLUX 3 Klein reference workflow: slots are filled in order and unused ones removed", async () => {
  const workflow = flux3KleinReferences(6);
  assert.deepEqual(W.refSlots(workflow), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(W.missingPlaceholders(workflow, "image"), []);

  const config = mergeConfig({ image: { provider: "comfyui", providers: { comfyui: { workflow } } } });
  assert.equal(D.maxRefs(config), 6);
  assert.equal(D.refName(config, 0), "<ref_image_0>");
  const uploads = [];
  let sent;
  const ctx = {
    comfy: {
      upload: async (bytes, name) => { uploads.push([name, bytes.length]); return `aistoryboard/${name}`; },
      run: async (wf) => { sent = wf; return { bytes: Uint8Array.from([1]), ext: "png" }; },
    },
  };
  const run = (refs) => getProvider(config, "image").run({ prompt: "A wizard", negative: "", seed: 7, filenamePrefix: "aistoryboard/S001_ab12_img_v1", refs }, ctx);

  // Two references: two LoadImage nodes survive, wired as image0 and image1 of the one reference node.
  await run([{ bytes: new Uint8Array(3), mime: "image/png" }, { bytes: new Uint8Array(5), mime: "image/jpeg" }]);
  assert.deepEqual(uploads, [["aistoryboard_S001_ab12_img_v1_ref1.png", 3], ["aistoryboard_S001_ab12_img_v1_ref2.jpg", 5]]);
  assert.deepEqual(Object.values(sent).filter((n) => n.class_type === "LoadImage").map((n) => n.inputs.image), ["aistoryboard/aistoryboard_S001_ab12_img_v1_ref1.png", "aistoryboard/aistoryboard_S001_ab12_img_v1_ref2.jpg"]);
  const ref = Object.values(sent).find((n) => n.class_type === "ReferenceMultiLatent");
  assert.deepEqual(Object.keys(ref.inputs).filter((k) => k.startsWith("images.")), ["images.image0", "images.image1"]);
  assert.deepEqual([ref.inputs.resolution, ref.inputs["resolution.megapixels"]], ["resize", 1]);
  const ks = () => Object.values(sent).find((n) => n.class_type === "KSampler").inputs;
  assert.deepEqual([ks().positive, ks().negative, ks().seed], [["20", 0], ["20", 1], 7]);
  assert.doesNotMatch(JSON.stringify(sent), /\{\{/, "nothing left unfilled");

  // No references: the reference node is bypassed, so this is plain text-to-image at the plugin's size.
  await run([]);
  assert.ok(!Object.values(sent).some((n) => /LoadImage|ReferenceMultiLatent/.test(n.class_type)));
  assert.deepEqual([ks().positive, ks().negative, ks().latent_image], [["4", 0], ["5", 0], ["21", 0]]);
  const latent = Object.values(sent).find((n) => n.class_type === "EmptyFlux2LatentImage").inputs;
  assert.deepEqual([latent.width, latent.height], [1280, 704]);

  // More references than slots: only as many as fit are uploaded.
  uploads.length = 0;
  await run(Array.from({ length: 9 }, () => ({ bytes: new Uint8Array(1), mime: "image/png" })));
  assert.equal(uploads.length, 6);
});

test("pruning other reference layouts: a FLUX.2-style chain, and an output that needs the image", () => {
  const chain = {
    1: { inputs: { image: "{{ref_image_1}}" }, class_type: "LoadImage" },
    2: { inputs: { image: ["1", 0], megapixels: 1 }, class_type: "ImageScaleToTotalPixels" },
    3: { inputs: { pixels: ["2", 0], vae: ["9", 0] }, class_type: "VAEEncode" },
    4: { inputs: { text: "{{prompt}}", clip: ["8", 0] }, class_type: "CLIPTextEncode" },
    5: { inputs: { conditioning: ["4", 0], latent: ["3", 0] }, class_type: "ReferenceLatent" },
    6: { inputs: { positive: ["5", 0], cfg: 1 }, class_type: "CFGGuider" },
    7: { inputs: { filename_prefix: "x", images: ["6", 0] }, class_type: "SaveImage" },
    8: { inputs: {}, class_type: "CLIPLoader" }, 9: { inputs: {}, class_type: "VAELoader" },
    10: { inputs: { "images.image1": ["1", 0], prompt: "p" }, class_type: "TextGenerateV2" },
  };
  const out = W.pruneUnfilled(chain);
  assert.deepEqual(Object.keys(out), ["4", "6", "7", "8", "9", "10"], "the image, its resize and encode, and the reference node are gone");
  assert.deepEqual(out[6].inputs.positive, ["4", 0], "conditioning flows straight through");
  assert.deepEqual(out[10].inputs, { prompt: "p" }, "an optional numbered image input is simply dropped");
  assert.deepEqual(W.pruneUnfilled({ ...chain, 1: { inputs: { image: "a.png" }, class_type: "LoadImage" } }), { ...chain, 1: { inputs: { image: "a.png" }, class_type: "LoadImage" } }, "filled slots are untouched");
  // The picture itself is made from the image (image-to-image): refusing beats a broken graph.
  const i2i = { 1: { inputs: { image: "{{ref_image_1}}" }, class_type: "LoadImage" }, 2: { inputs: { pixels: ["1", 0] }, class_type: "VAEEncode" }, 3: { inputs: { latent_image: ["2", 0] }, class_type: "KSampler" }, 4: { inputs: { images: ["3", 0], filename_prefix: "x" }, class_type: "SaveImage" } };
  assert.throws(() => W.pruneUnfilled(i2i), /cannot run with fewer reference images/);
  // Loading a stock export numbers its LoadImage nodes as reference slots.
  const auto = W.autoPlaceholders({ 1: { inputs: { image: "a.png" }, class_type: "LoadImage" }, 2: { inputs: { image: "b.png" }, class_type: "LoadImage" } }, "image");
  assert.deepEqual(auto.placed.map((p) => `${p.name}@${p.id}`), ["ref_image_1@1", "ref_image_2@2"]);
});

test("a shot's own references come first, and every note reaches the prompt", () => {
  const project = {
    cast: [{ name: "Merlin", description: "old wizard", sheets: [], approvedSheet: "sheets/merlin.png", refs: [], traits: {} }],
    locations: [{ name: "Tower", description: "", sheets: [], approvedSheet: "sheets/tower.png", refs: [], traits: {} }],
    shots: [],
  };
  const shot = { title: "Wand", characters: ["Merlin"], location: "Tower", time: "Night", framing: "", imagePrompt: "Merlin raises the wand", lines: [], refs: [{ file: "refs/pose.png", note: "Pose only: arm raised, weight on the back foot" }, { file: "refs/wand.png", note: "" }] };
  project.shots.push(shot);
  const flux = mergeConfig({ image: { provider: "comfyui", locationRefs: "always", providers: { comfyui: { workflow: flux3KleinReferences(3) } } } });
  const plan = D.planRefs(project, shot, flux);
  assert.deepEqual(plan.refs.map((r) => [r.kind, r.file]), [["extra", "refs/pose.png"], ["extra", "refs/wand.png"], ["character", "sheets/merlin.png"]]);
  assert.deepEqual(plan.dropped, [{ name: "Tower", reason: "the image workflow takes 3 reference images" }]);
  const prompt = D.buildShotPrompt(project, shot, flux, plan.refs);
  assert.equal(prompt, "Photorealistic live-action film photography: natural skin texture, real hair, fabric and materials, real-world cinematic lighting. Merlin raises the wand. "
    + "Merlin is the character shown in <ref_image_2>: the same face, hair, build and outfit (old wizard). Only that character's look comes from the reference picture: pose, expression, position and size in the frame are as described here. The scene takes place in Tower, Night. "
    + "<ref_image_0> is an extra reference for this picture: Pose only: arm raised, weight on the back foot. <ref_image_1> is an extra reference for this picture. The picture is one single continuous frame.");

  // Other models name them by number; a workflow without slots sends nothing and says why.
  const gemini = mergeConfig(null);
  assert.match(D.buildShotPrompt(project, shot, gemini, D.planRefs(project, shot, gemini).refs), /reference image 1 is an extra reference for this picture: Pose only/);
  const noSlots = mergeConfig({ image: { provider: "comfyui", providers: { comfyui: { workflow: stock(), builtinWorkflows: false } } } });
  assert.equal(D.maxRefs(noSlots), 0);
  assert.equal(D.planRefs(project, shot, noSlots).dropped[0].reason, "no ComfyUI image workflow with reference slots is loaded");
  assert.doesNotMatch(D.buildShotPrompt(project, shot, noSlots, []), /ref_image|reference|single continuous frame/i);
  // A changed note changes the prompt, so the image is flagged as outdated.
  const before = P.imageKey(project, shot, flux);
  shot.refs[1].note = "The wand: twisted ash with a blue crystal";
  assert.notEqual(P.imageKey(project, shot, flux), before);
});

test("two image workflows: built-in by default, chosen per image, replaced one by one by custom ones", async () => {
  const builtin = builtinImageWorkflows();
  assert.deepEqual(W.missingPlaceholders(builtin.text, "image", "workflow"), []);
  assert.deepEqual(W.missingPlaceholders(builtin.refs, "image", "refWorkflow"), []);
  assert.deepEqual(W.refSlots(builtin.text), [], "the text workflow takes no images");
  assert.ok(!Object.values(flux3KleinText()).some((n) => /Layout|BoundingBoxes|ResolutionSelector/.test(n.class_type)), "nothing unconnected is carried along");
  for (const wf of [builtin.text, builtin.refs]) {
    for (const [id, n] of Object.entries(wf)) for (const v of Object.values(n.inputs)) if (Array.isArray(v) && v.length === 2 && typeof v[1] === "number") assert.ok(wf[v[0]], `node ${id} links to ${v[0]}`);
  }

  let sent;
  const ctx = { comfy: { upload: async (b, name) => name, run: async (wf) => { sent = wf; return { bytes: Uint8Array.from([1]), ext: "png" }; } } };
  const classes = () => Object.values(sent).map((n) => n.class_type);
  const run = (config, refs) => getProvider(config, "image").run({ prompt: "A wizard", seed: 1, refs, filenamePrefix: "x" }, ctx);
  const ref = { bytes: new Uint8Array(2), mime: "image/png" };

  // Nothing loaded: the built-in pair. Text only → the stock graph with its prompt upsampler; references → the reference graph.
  const plain = mergeConfig({ image: { provider: "comfyui" } });
  assert.deepEqual(P.configIssues(plain), []);
  assert.equal(D.maxRefs(plain), 6);
  await run(plain, []);
  assert.ok(classes().includes("TextGenerate") && !classes().includes("ReferenceMultiLatent"));
  assert.equal(sent["18:17"].inputs.value, "A wizard");
  assert.deepEqual([sent["18:6"].inputs.width, sent["18:6"].inputs.height], [1280, 704]);
  await run(plain, [ref]);
  assert.ok(classes().includes("ReferenceMultiLatent") && !classes().includes("TextGenerate"));
  assert.equal(classes().filter((c) => c === "LoadImage").length, 1);
  assert.equal(builtin.text["18:17"].inputs.value, "{{prompt}}", "the built-in workflows themselves are never written to");

  // With references, the request goes through the edit template's prompt upsampler, which is shown the same pictures.
  assert.deepEqual(classes().filter((c) => /TextGenerate|Batch/.test(c)), ["BatchImagesNode", "TextGenerateV2"]);
  assert.equal(sent["30"].inputs.value, "A wizard");
  assert.deepEqual([sent["34"].inputs.prompt, sent["34"].inputs["images.image1"], sent["34"].inputs.system_prompt, sent["4"].inputs.text], [["30", 0], ["33", 0], ["32", 0], ["34", 0]]);
  assert.deepEqual([sent["33"].inputs, sent["20"].inputs["images.image0"], sent["20"].inputs["images.image1"]], [{ "images.image0": ["100", 0] }, ["100", 0], undefined], "both see the one picture that was sent, and no empty slots");
  assert.match(sent["32"].inputs.value, /^You are the prompt upsampler of an image-editing model\. You see the reference image\(s\)[^]*\n\nPick the voice by task shape[^]*"Create a photograph of \.\.\."[^]*\n\nOutput only the instruction\.$/);
  assert.doesNotMatch(sent["32"].inputs.value, /\\"|\\n\\n/, "real quotes and line breaks, not the template file's doubled escapes");
  await run(plain, [ref, ref, ref]);
  assert.deepEqual(Object.keys(sent["33"].inputs), ["images.image0", "images.image1", "images.image2"]);

  // promptUpsampler off: both built-in workflows send the request as written.
  const asWritten = mergeConfig({ image: { provider: "comfyui", providers: { comfyui: { promptUpsampler: false } } } });
  await run(asWritten, [ref]);
  assert.ok(classes().includes("ReferenceMultiLatent") && !classes().some((c) => /TextGenerate|Batch/.test(c)));
  assert.equal(sent["4"].inputs.text, "A wizard");
  await run(asWritten, []);
  assert.equal(sent["18:16"].inputs.switch, false, "the stock template's own switch");
  assert.deepEqual([W.imageWorkflows(asWritten.image.providers.comfyui).refsBuiltin, W.pickImageWorkflow(asWritten.image.providers.comfyui, 1).fallback], [true, null]);

  // A ComfyUI that turns the upsampler part down: the picture is made without it, and the log says so.
  const logs = [];
  const runs = [];
  const old = { log: (m) => logs.push(m), comfy: { upload: async (b, name) => name, run: async (wf) => { runs.push(wf); if (wf["34"]) throw new Error('ComfyUI /prompt → HTTP 400: {"error":{"type":"invalid_prompt","message":"Cannot execute because node TextGenerateV2 does not exist."}}'); return { bytes: Uint8Array.from([1]), ext: "png" }; } } };
  const made = await getProvider(plain, "image").run({ prompt: "A wizard", seed: 1, refs: [ref], filenamePrefix: "x" }, old);
  assert.equal(made.ext, "png");
  assert.deepEqual(runs.map((wf) => [!!wf["34"], wf["4"].inputs.text, !!wf["100"]]), [[true, ["34", 0], true], [false, "A wizard", true]]);
  assert.match(logs.join("\n"), /did not run the reference workflow with its prompt upsampler \(ComfyUI \/prompt → HTTP 400.*Trying this picture without the upsampler/);
  // Any other failure is reported as it is, and so is a custom workflow's.
  const broken = { comfy: { upload: async (b, name) => name, run: async () => { throw new Error("ComfyUI execution failed: KSampler: out of memory"); } } };
  await assert.rejects(getProvider(plain, "image").run({ prompt: "A wizard", seed: 1, refs: [ref], filenamePrefix: "x" }, broken), /KSampler: out of memory/);
  const customFails = mergeConfig({ image: { provider: "comfyui", providers: { comfyui: { refWorkflow: flux3KleinReferences(2) } } } });
  let tries = 0;
  await assert.rejects(getProvider(customFails, "image").run({ prompt: "A wizard", seed: 1, refs: [ref], filenamePrefix: "x" }, { comfy: { upload: async (b, name) => name, run: async () => { tries++; throw new Error("ComfyUI rejected the workflow: {}"); } } }), /rejected the workflow/);
  assert.equal(tries, 1);

  // A picture that asks for its own shape keeps the pixel count: an upright 3:4 portrait instead of 1280 x 704.
  await getProvider(plain, "image").run({ prompt: "Portrait", seed: 1, refs: [], filenamePrefix: "x", aspectRatio: "3:4", fitAspect: true }, ctx);
  assert.deepEqual([sent["18:6"].inputs.width, sent["18:6"].inputs.height], [816, 1104]);
  await getProvider(plain, "image").run({ prompt: "View", seed: 1, refs: [], filenamePrefix: "x", aspectRatio: "16:9", fitAspect: true }, ctx);
  assert.deepEqual([sent["18:6"].inputs.width, sent["18:6"].inputs.height], [1280, 704], "close enough to the configured shape: the configured size");
  await getProvider(plain, "image").run({ prompt: "Shot", seed: 1, refs: [], filenamePrefix: "x", aspectRatio: "3:4" }, ctx);
  assert.deepEqual([sent["18:6"].inputs.width, sent["18:6"].inputs.height], [1280, 704], "shots always use the configured size");

  // A custom text-to-image workflow replaces only that job; references still use the built-in reference workflow.
  const customText = mergeConfig({ image: { provider: "comfyui", providers: { comfyui: { workflow: W.autoPlaceholders(stock(), "image").workflow } } } });
  let w = W.imageWorkflows(customText.image.providers.comfyui);
  assert.deepEqual([w.textBuiltin, w.refsBuiltin, w.slots], [false, true, 6]);
  await run(customText, []);
  assert.ok(sent["19"] && sent["18:17"].inputs.value === "A wizard", "the custom graph ran");
  await run(customText, [ref]);
  assert.ok(classes().includes("ReferenceMultiLatent"));

  // A custom reference workflow replaces the other job.
  const customRefs = mergeConfig({ image: { provider: "comfyui", providers: { comfyui: { refWorkflow: flux3KleinReferences(2) } } } });
  w = W.imageWorkflows(customRefs.image.providers.comfyui);
  assert.deepEqual([w.textBuiltin, w.refsBuiltin, w.slots], [true, false, 2]);
  assert.equal(D.maxRefs(customRefs), 2);

  // One custom workflow that has slots of its own does both jobs.
  const both = mergeConfig({ image: { provider: "comfyui", providers: { comfyui: { workflow: flux3KleinReferences(3) } } } });
  w = W.imageWorkflows(both.image.providers.comfyui);
  assert.deepEqual([w.text === w.refs, w.textBuiltin, w.refsBuiltin, w.slots], [true, false, false, 3]);

  // Built-ins switched off and nothing loaded: a clear error; a reference workflow without slots is flagged.
  const off = mergeConfig({ image: { provider: "comfyui", providers: { comfyui: { builtinWorkflows: false } } } });
  await assert.rejects(run(off, []), /No ComfyUI image workflow/);
  assert.equal(D.maxRefs(off), 0);
  const bad = mergeConfig({ image: { provider: "comfyui", providers: { comfyui: { refWorkflow: W.autoPlaceholders(stock(), "image").workflow } } } });
  assert.match(P.configIssues(bad).join("\n"), /reference-image workflow has no \{\{ref_image_1\}\}/);
  assert.equal(W.imageWorkflows(bad.image.providers.comfyui).refs, null, "…and is not used for references");
});

test("a stock workflow loaded by hand is recognised as the built-in one; a changed one stays custom", () => {
  const builtin = builtinImageWorkflows();
  // As ComfyUI exports the stock template: no placeholders, size from the selector node, extra unconnected nodes.
  const raw = flux3KleinText();
  raw["18:17"].inputs.value = ""; raw["18:5"].inputs.text = ""; raw["18:7"].inputs.seed = 589230860055557;
  raw["18:6"].inputs.width = ["19", 0]; raw["18:6"].inputs.height = ["19", 1]; raw["9"].inputs.filename_prefix = "image_flux3_klein_base_t2i";
  raw["19"] = { inputs: { aspect_ratio: "1:1 (Square)", megapixels: 1, multiple: 16 }, class_type: "ResolutionSelector" };
  raw["27"] = { inputs: { prompt: "something else entirely" }, class_type: "Flux3LayoutPrompt" };
  assert.equal(W.matchesBuiltin(raw), "text");
  assert.equal(W.matchesBuiltin(W.autoPlaceholders(raw, "image").workflow), "text", "also after the placeholders were placed");
  assert.equal(W.matchesBuiltin(JSON.parse(JSON.stringify(builtin.refs))), "refs");
  assert.equal(W.matchesBuiltin(flux3KleinReferences(6, false)), "refs", "the reference workflow of earlier versions (no upsampler) is the built-in one too");

  // Anything the user changed makes it theirs.
  const steps = flux3KleinText(); steps["18:7"].inputs.steps = 28;
  const model = flux3KleinText(); model["18:1"].inputs.unet_name = "my-finetune.safetensors";
  const noUpsampler = flux3KleinText(); noUpsampler["18:16"].inputs.switch = false;
  for (const wf of [steps, model, noUpsampler, stock(), null, {}]) assert.equal(W.matchesBuiltin(wf), null);

  const cfg = { workflow: raw, refWorkflow: steps };
  assert.deepEqual(W.adoptBuiltinWorkflows(cfg), ["workflow"]);
  assert.deepEqual([cfg.workflow, cfg.refWorkflow === steps], [null, true]);
  const off = { workflow: raw, builtinWorkflows: false };
  assert.deepEqual(W.adoptBuiltinWorkflows(off), [], "left alone when the built-ins are switched off");
  assert.equal(off.workflow, raw);
});

test("default prompts ask for a photorealistic look; untouched old defaults move on, edited ones stay", () => {
  const { DEFAULT_CONFIG } = require("../lib/config.js");
  const fresh = mergeConfig(null);
  assert.match(fresh.image.stylePrompt, /^Photorealistic live-action film photography/);
  const sheet = D.sheetPrompt({ name: "Claire", traits: {}, description: "" }, "character", fresh);
  assert.match(sheet, /^Photorealistic live-action film photography: [^.]*\. Portrait of Claire alone, standing and facing the camera, framed from head to knees\. Relaxed neutral pose/, "the look leads the prompt, and an empty description leaves no gap");
  assert.doesNotMatch(sheet, /illustration|sheet|turnaround|several views|rows|No further details|\.\s*\./, "one view of one figure");
  assert.match(D.sheetPrompt({ name: "Hollis Kitchen", traits: {}, description: "Warm 1990s kitchen." }, "location", fresh), /A single wide establishing view of Hollis Kitchen\. Warm 1990s kitchen\. One photograph/);
  assert.equal(fresh.image.negativePrompt, "", "images no longer borrow the video's negative prompt");

  // A config saved by an earlier version holds the old defaults word for word.
  const saved = mergeConfig({ image: {
    stylePrompt: "Cinematic storybook illustration, consistent character design.",
    characterSheetPrompt: "Character design reference sheet for {{name}}. {{details}}. Full-body turnaround on one sheet: front, three-quarter, side and back views, plus a row of four head close-ups with expressions (neutral, happy, angry, surprised). Same character, identical proportions, outfit and colours in every view. Plain light-grey background, even studio lighting, no text or labels. Style: {{style}}",
  } });
  assert.equal(saved.image.stylePrompt, DEFAULT_CONFIG.image.stylePrompt);
  assert.equal(saved.image.characterSheetPrompt, DEFAULT_CONFIG.image.characterSheetPrompt);
  // Anything the user wrote themselves is kept.
  const mine = mergeConfig({ image: { stylePrompt: "Watercolour storybook", locationSheetPrompt: "My own {{name}} sheet" } });
  assert.deepEqual([mine.image.stylePrompt, mine.image.locationSheetPrompt], ["Watercolour storybook", "My own {{name}} sheet"]);
});

/* ---------------- details from the script ---------------- */

const Details = require("../lib/details.js");

test("[who: none] means nobody: no character is made up, and old projects lose their None", () => {
  const shots = parseScript([
    "SHOT: Santa noticed", "[who: none] [where: Hollis Kitchen]", "[image: Phone lighting up reading Santa noticed. Claire. Dan.]", "",
    "SHOT: Baking", "[who: Claire, Owen]", "CLAIRE: Hi.", "",
    "SHOT: No label", "Claire waves.",
  ].join("\n"), { cast: [{ name: "Claire" }, { name: "Dan" }] });
  assert.deepEqual(shots.map((s) => s.characters), [[], ["Claire", "Owen"], ["Claire"]], "an explicit label is not second-guessed; a missing one still is");
  assert.ok(shots.every((s) => !("whoGiven" in s)));

  const project = { shots: [{ characters: ["None"], lines: [] }, { characters: ["Claire"], lines: [] }], cast: [{ name: "None", sheets: [] }, { name: "Claire", sheets: [], description: "x" }], locations: [] };
  assert.equal(D.repairLabels(project), 1);
  assert.deepEqual([project.shots[0].characters, project.cast.map((c) => c.name)], [[], ["Claire"]]);
});

test("the text model fills in looks from the script: empty fields only, known fields only", async () => {
  const ent = (name, extra = {}) => ({ name, description: "", traits: {}, refs: [], sheets: [], approvedSheet: "", ...extra });
  const project = {
    script: "SHOT: Baking cookies\n[who: Claire, Owen] [where: Hollis Kitchen]\n[image: mother and son pressing cookie cutters into dough, 1990s family Christmas film look]\n\nSHOT: Title card\n[who: none] [where: Black]",
    shots: [
      { title: "Baking cookies", characters: ["Claire", "Owen"], location: "Hollis Kitchen", lines: [] },
      { title: "Title card", characters: [], location: "Black", lines: [{ speaker: "Narrator", text: "x" }] },
    ],
    cast: [ent("Claire", { traits: { hair: "auburn bob" } }), ent("Owen"), ent("Narrator"), ent("Dan", { description: "Father, 40, flannel shirt", traits: { age: "40", height: "about 185 cm", build: "tall", face: "square", hair: "brown", outfit: "flannel", palette: "green", details: "watch" } })],
    locations: [ent("Hollis Kitchen"), ent("Black")],
  };
  const config = mergeConfig(null);
  const todo = Details.incomplete(project);
  assert.deepEqual([todo.cast.map((e) => e.name), todo.locations.map((e) => e.name)], [["Claire", "Owen"], ["Hollis Kitchen", "Black"]], "the narrator and finished entries are left out");

  let asked;
  const reply = {
    characters: [
      { name: "claire", description: "Mother in her late 30s with an auburn bob and a red cardigan.", age: "38", hair: "long blonde curls", outfit: "red cardigan, cream blouse, jeans", face: "oval, fair, hazel eyes", personality: "anxious" },
      { name: "Owen", description: "Nine-year-old boy with messy brown hair and a red reindeer sweater.", age: 9, hair: "messy brown\nhair", details: ["a", "b"] },
      { name: "Dan", description: "Somebody else entirely", age: "70" },
      { name: "Ghost", description: "not in the cast" },
    ],
    locations: [{ name: "Hollis Kitchen", description: "Warm 1990s suburban kitchen.", setting: "American suburb, 1990s, December", props: "cookie cutters, flour, string lights" }, { name: "Black", skip: true }],
  };
  const r = await Details.fillDetails(project, config, async (req) => { asked = req; return JSON.stringify(reply); });
  assert.equal(asked.json, true);
  assert.equal(asked.system, Details.DETAILS_SYSTEM);
  assert.match(asked.prompt, /Look of the film: Photorealistic/);
  assert.match(asked.prompt, /- Claire \(shot 1\)\n {4}already set: hair: auburn bob/);
  assert.match(asked.prompt, /Already designed \(for consistency, do not return these\):\n- Dan: Father, 40, flannel shirt/);
  assert.match(asked.prompt, /Script:\nSHOT: Baking cookies/);
  assert.doesNotMatch(asked.prompt, /- Narrator/);

  const [claire, owen, , dan] = project.cast;
  assert.equal(claire.traits.hair, "auburn bob", "what was already written stays");
  assert.deepEqual([claire.description, claire.traits.age, claire.traits.outfit, "personality" in claire.traits], ["Mother in her late 30s with an auburn bob and a red cardigan.", "38", "red cardigan, cream blouse, jeans", false]);
  assert.deepEqual([owen.traits.age, owen.traits.hair, owen.traits.details], ["9", "messy brown hair", undefined], "numbers become text, line breaks go, non-text is ignored");
  assert.equal(dan.description, "Father, 40, flannel shirt");
  assert.equal(project.locations[0].traits.props, "cookie cutters, flour, string lights");
  assert.deepEqual([r.names, r.skipped, project.locations[1].noSheet], [["Claire", "Owen", "Hollis Kitchen"], ["Black"], true]);
  assert.equal(r.fields, 4 + 3 + 3);

  // A title card needs no sheet: it is not reported as missing, and is not offered for filling again.
  assert.deepEqual(D.planRefs(project, project.shots[1], mergeConfig({ image: { provider: "comfyui" } })).missing, []);
  assert.deepEqual([Details.incomplete(project).cast, Details.incomplete(project).locations], [[], []], "a design with some fields left blank counts as done");
  // The look now reaches the sheet prompt.
  assert.match(D.sheetPrompt(owen, "character", config), /Portrait of Owen alone, standing and facing the camera, framed from head to knees\. Nine-year-old boy with messy brown hair and a red reindeer sweater\. Age: 9\. Hair: messy brown hair\. Relaxed neutral pose/);

  // With no script, the shots stand in for it; with nothing left to fill, the model is not called.
  assert.match(Details.storyText({ shots: [{ title: "A", characters: ["X"], location: "Y", description: "X runs.", lines: [{ speaker: "X", text: "Go!" }] }] }), /SHOT 1: A\nwho: X \| where: Y\nX runs\.\nX: Go!/);
  const full = { shots: [], cast: [project.cast[3]], locations: [] };
  assert.equal((await Details.fillDetails(full, config, async () => { throw new Error("should not be called"); })).nothingToDo, true);
  await assert.rejects(Details.fillDetails({ shots: [], cast: [ent("New")], locations: [] }, config, async () => "sorry"), /valid JSON/);
});

test("a delivery note after the name is how to say the line, not part of it", () => {
  const shots = parseScript("SHOT: Star\nDAN: (warm) There you go, buddy.\nCLAIRE (laughing): (softly) Your father.\nOWEN: Night, Jingles.\nMARGE: (v.o.) Find everything okay?\nOWEN: (Thank you.)");
  assert.deepEqual(shots[0].lines.map((l) => [l.speaker, l.direction, l.text]), [
    ["Dan", "warm", "There you go, buddy."], ["Claire", "laughing, softly", "Your father."], ["Owen", "", "Night, Jingles."],
    ["Marge", "", "Find everything okay?"], ["Owen", "", "(Thank you.)"],
  ]);
  // Lines of a project broken down earlier are fixed on open, unless they were already voiced.
  const project = { cast: [], locations: [], shots: [{ characters: ["Dan"], location: "", lines: [
    { speaker: "Dan", direction: "", text: "(flat, emotionless singing) You better watch out..." },
    { speaker: "Dan", direction: "", text: "(recorded) Keep me.", audio: { file: "a.wav" } },
  ] }] };
  assert.equal(D.repairLabels(project), 1);
  assert.deepEqual(project.shots[0].lines.map((l) => [l.direction, l.text]), [["flat, emotionless singing", "You better watch out..."], ["", "(recorded) Keep me."]]);
});

test("details are requested a few entries at a time, later rounds seeing earlier ones", async () => {
  const ent = (name) => ({ name, description: "", traits: {}, refs: [], sheets: [], approvedSheet: "" });
  const project = { script: "x", shots: [], cast: ["A", "B", "C"].map(ent), locations: ["P", "Q"].map(ent) };
  const prompts = [], progress = [];
  const r = await Details.fillDetails(project, mergeConfig(null), async (req) => {
    prompts.push(req.prompt);
    const names = [...req.prompt.split("Already designed")[0].matchAll(/^- (\w)$/gm)].map((m) => m[1]);
    return JSON.stringify({ characters: names.map((name) => ({ name, description: `look of ${name}` })), locations: names.map((name) => ({ name, description: `place ${name}` })) });
  }, { batch: 2, onProgress: (n, total) => progress.push(`${n}/${total}`) });
  assert.deepEqual(progress, ["2/5", "4/5", "5/5"]);
  assert.equal(prompts.length, 3);
  assert.match(prompts[0], /Characters to design:\n- A\n- B\n\nLocations to design:\n\(none\)/);
  assert.match(prompts[1], /Characters to design:\n- C\n\nLocations to design:\n- P\n\nAlready designed[^]*- A: look of A\n- B: look of B/);
  assert.deepEqual(r.names, ["A", "B", "C", "P", "Q"]);
  assert.deepEqual(project.locations.map((l) => l.description), ["place P", "place Q"]);
});

/* ---------------- video: the built-in LTX 2.5 audio-driven workflow ---------------- */

const { ltx25AudioDriven, builtinVideoWorkflows } = require("../lib/preset-workflows.js");
const { supportsLipsync } = require("../lib/providers.js");
const Util = require("../lib/util.js");

test("built-in LTX 2.5 video: the voice track drives speaking shots, a silent track the rest", async () => {
  const wf = builtinVideoWorkflows().audio;
  assert.deepEqual(W.missingPlaceholders(wf, "video", "lipsyncWorkflow"), []);
  for (const [id, n] of Object.entries(wf)) for (const v of Object.values(n.inputs)) if (Array.isArray(v) && v.length === 2 && typeof v[1] === "number") assert.ok(wf[v[0]], `node ${id} links to ${v[0]}`);

  const config = mergeConfig({ video: { provider: "comfyui" } });
  assert.equal(supportsLipsync(config), true, "audio-driven video is available with nothing loaded");
  assert.deepEqual(P.configIssues(config), []);
  let w = W.videoWorkflows(config.video.providers.comfyui);
  assert.deepEqual([w.audioBuiltin, w.motion], [true, null]);

  const uploads = [];
  let sent;
  const ctx = { comfy: { upload: async (bytes, name) => { uploads.push([name, bytes]); return `in/${name}`; }, queue: async (g) => { sent = g; return "p1"; }, collect: async () => ({ bytes: Uint8Array.from([1]), ext: "mp4" }) } };
  const base = { imageBytes: new Uint8Array(4), imageExt: "png", prompt: "He beckons.", negative: "blurry", seed: 77, width: 1280, height: 704, frames: 121, fps: 24, duration: 121 / 24, filenamePrefix: "aistoryboard/S001_ab_vid_v1" };
  const run = (cfg, over) => getProvider(cfg, "video").run({ ...base, ...over }, ctx);

  // A speaking shot: its mixed voice track is the audio.
  const voice = Util.pcmToWav(new Uint8Array(24000 * 2 * 5), 24000);
  await run(config, { mode: "lipsync", audioBytes: voice });
  assert.deepEqual(uploads.map((u) => u[0]), ["aistoryboard_S001_ab_vid_v1.png", "aistoryboard_S001_ab_vid_v1.wav"]);
  assert.equal(uploads[1][1], voice);
  assert.deepEqual([sent["2004"].inputs.image, sent["5600"].inputs.audio], ["in/aistoryboard_S001_ab_vid_v1.png", "in/aistoryboard_S001_ab_vid_v1.wav"]);
  assert.deepEqual([sent["5508"].inputs.value, sent["5509"].inputs.value], ["He beckons.", "blurry"]);
  assert.deepEqual([sent["5511"].inputs.value, sent["5512"].inputs.value, sent["5601"].inputs.value], [24, 121 / 24, 0], "numbers stay numbers; the audio is read from its start");
  assert.deepEqual([sent["5516:4832"].inputs.noise_seed, sent["5517:4967"].inputs.noise_seed], [77, 77], "both passes get the seed");
  assert.deepEqual([sent["5514:3059"].inputs.width, sent["5514:3059"].inputs.height], [640, 352], "first pass at half size: x2 upscale gives 1280x704");
  assert.equal(sent["4852"].inputs.filename_prefix, "aistoryboard/S001_ab_vid_v1");
  assert.doesNotMatch(JSON.stringify(sent), /\{\{/);
  assert.equal(1 + Math.floor((sent["5511"].inputs.value * sent["5512"].inputs.value) / 8) * 8, 121, "the workflow's own frame formula lands on the plugin's frame count");
  await assert.rejects(run(config, { mode: "lipsync" }), /needs the shot's voice track/);

  // Nobody speaks on screen: the same workflow with silence as long as the clip.
  uploads.length = 0;
  await run(config, { mode: "motion" });
  const silent = uploads[1][1];
  assert.ok(Util.isWav(silent));
  assert.ok(Math.abs(Util.wavDuration(silent) - 121 / 24) < 0.01);
  assert.ok(silent.slice(44).every((b) => b === 0), "pure silence");
  assert.equal(sent["5600"].inputs.audio, "in/aistoryboard_S001_ab_vid_v1.wav");

  // 1080p: the first pass is the template's own 960x544.
  await run(mergeConfig({ video: { provider: "comfyui", width: 1920, height: 1088 } }), { mode: "motion", width: 1920, height: 1088 });
  assert.deepEqual([sent["5514:3059"].inputs.width, sent["5514:3059"].inputs.height], [960, 544]);

  // A custom motion workflow takes over the silent shots; a custom audio-driven one replaces the built-in.
  const motion = { 1: { inputs: { image: "{{image}}", text: "{{prompt}}" }, class_type: "X" } };
  const mixed = mergeConfig({ video: { provider: "comfyui", providers: { comfyui: { workflow: motion } } } });
  uploads.length = 0;
  await run(mixed, { mode: "motion" });
  assert.deepEqual([Object.keys(sent), uploads.length], [["1"], 1], "no audio is uploaded for a workflow that takes none");
  await run(mixed, { mode: "lipsync", audioBytes: voice });
  assert.ok(sent["5600"], "speaking shots still use the audio-driven workflow");
  const custom = { 9: { inputs: { image: "{{image}}", audio: "{{audio}}" }, class_type: "Y" } };
  w = W.videoWorkflows(mergeConfig({ video: { providers: { comfyui: { lipsyncWorkflow: custom } } } }).video.providers.comfyui);
  assert.deepEqual([w.audio["9"].class_type, w.audioBuiltin], ["Y", false]);

  // Built-ins off and nothing loaded: no lip sync, and a clear error.
  const off = mergeConfig({ video: { provider: "comfyui", providers: { comfyui: { builtinWorkflows: false } } } });
  assert.equal(supportsLipsync(off), false);
  await assert.rejects(run(off, { mode: "motion" }), /No ComfyUI video workflow/);
});

test("the stock LTX 2.5 audio-to-video export is recognised as the built-in workflow", () => {
  // As ComfyUI exports it: a sample image, clip and prompt, fixed seeds, a start offset, its own size.
  const raw = ltx25AudioDriven();
  raw["2004"].inputs.image = "45 to right.png"; raw["5600"].inputs.audio = "clip.wav"; raw["5508"].inputs.value = "Santa talks."; raw["5509"].inputs.value = "";
  raw["5511"].inputs.value = 24; raw["5512"].inputs.value = 8; raw["5601"].inputs.value = 1;
  raw["5516:4832"].inputs.noise_seed = 42; raw["5517:4967"].inputs.noise_seed = 42;
  raw["5514:3059"].inputs.width = 960; raw["5514:3059"].inputs.height = 544; raw["4852"].inputs.filename_prefix = "video/LTX_2.5_a2v";
  raw["5544"] = { inputs: { source: ["5014:5556", 0] }, class_type: "PreviewAny" };
  assert.equal(W.matchesBuiltin(raw), "audio");
  const cfg = { lipsyncWorkflow: raw, workflow: null };
  assert.deepEqual(W.adoptBuiltinWorkflows(cfg), ["lipsyncWorkflow"]);
  assert.equal(cfg.lipsyncWorkflow, null);
  // Changed on purpose (the prompt enhancer switched on, other sigmas): it stays the user's own.
  const enhanced = ltx25AudioDriven(); enhanced["5014:5556"].inputs.switch = true;
  const sigmas = ltx25AudioDriven(); sigmas["5516:4984"].inputs.sigmas = "1.0, 0.5, 0.0";
  for (const wf of [enhanced, sigmas]) assert.equal(W.matchesBuiltin(wf), null);
});

/* ---------------- shots must be one frame, not a copy of a reference sheet's layout ---------------- */

test("shot prompts are captions with the references folded in; references are single views, and old sheets are found and remade", async () => {
  const { DEFAULT_CONFIG } = require("../lib/config.js");
  const ent = (name, sheets = [], extra = {}) => ({ name, description: "", traits: {}, refs: [], sheets, approvedSheet: sheets.length ? sheets[sheets.length - 1].file : "", ...extra });
  const project = {
    cast: [ent("Owen", [{ file: "sheets/owen.png", version: 1 }])],
    locations: [ent("Bedroom", [{ file: "sheets/room_v1.png", version: 1 }]), ent("Kitchen", [{ file: "sheets/kitchen_v1.png", version: 1, single: true }]), ent("Attic")],
    shots: [],
  };
  const shot = { title: "Goodnight", characters: ["Owen"], location: "Bedroom", time: "Night", framing: "medium", imagePrompt: "The boy waves goodnight to an elf doll on the shelf", lines: [], refs: [] };
  project.shots.push(shot);
  const config = mergeConfig({ image: { provider: "comfyui", locationRefs: "always" } });

  // Sheets of several views made by earlier versions: the caption says so, and that the subject appears once.
  const plan = D.planRefs(project, shot, config);
  assert.deepEqual(plan.refs.map((r) => [r.name, r.sheet]), [["Owen", true], ["Bedroom", true]]);
  const prompt = D.buildShotPrompt(project, shot, config, plan.refs);
  assert.equal(prompt, "Photorealistic live-action film photography: natural skin texture, real hair, fabric and materials, real-world cinematic lighting. medium. The boy waves goodnight to an elf doll on the shelf. "
    + "Owen is the character shown in <ref_image_0>, a sheet with several views of the same character: the same face, hair, build and outfit. Owen appears once in the picture. "
    + "Only that character's look comes from the reference picture: pose, expression, position and size in the frame are as described here. "
    + "The scene takes place in Bedroom, Night, the place shown in several views in <ref_image_1>. The picture shows that place once, as one continuous setting: the characters use its furniture, and each piece of furniture exists once. "
    + "The picture is one single continuous frame.");
  // References that are one view each (the default now): a portrait is simply the character, a view simply the place.
  const single = JSON.parse(JSON.stringify(project));
  single.cast[0].sheets[0].single = true;
  single.cast[0].traits = { age: "9", hair: "messy brown", outfit: "a red reindeer sweater" };
  const inKitchen = { ...shot, location: "Kitchen" };
  assert.equal(D.buildShotPrompt(single, inKitchen, config, D.planRefs(single, inKitchen, config).refs).split(" The boy waves goodnight to an elf doll on the shelf. ")[1],
    "Owen is the character shown in <ref_image_0>: the same face, hair, build and outfit (age 9, messy brown hair, wearing a red reindeer sweater). "
    + "Only that character's look comes from the reference picture: pose, expression, position and size in the frame are as described here. "
    + "The scene takes place in Kitchen, Night, the place shown in <ref_image_1>: the same setting with its architecture, furniture, props and light, seen from this shot's camera position. It is the set of the scene: the characters use its furniture, and each piece of furniture exists once. "
    + "The picture is one single continuous frame.");
  // It reads as a caption: one block of sentences, no headings, no list, no rules about what must never happen.
  assert.doesNotMatch(prompt, /\n|^- |Characters in frame|Location:|Reference images\.|Never|Not a collage|Use each one only/m);
  // Without references nothing about references or frames is said.
  const alone = { ...shot, characters: [], location: "Attic" };
  assert.equal(D.buildShotPrompt(project, alone, config, D.planRefs(project, alone, config).refs).split("on the shelf. ")[1], "The scene takes place in Attic, Night.");

  // Nothing is added to the negative prompt any more: the model's own templates send none. Old defaults move on; a setting someone wrote is used.
  assert.equal(DEFAULT_CONFIG.image.refNegativePrompt, "");
  assert.deepEqual([D.imageNegative(config, 2), D.imageNegative(config, 0)], ["", ""]);
  for (const old of ["collage, split screen, multiple panels, comic strip, storyboard, grid of pictures, picture in picture, reference sheet, character turnaround, borders, the same person twice",
    "collage, split screen, multiple panels, comic strip, storyboard, grid of pictures, picture in picture, reference sheet, character turnaround, borders, the same person twice, duplicated furniture, the same object twice"]) {
    assert.equal(mergeConfig({ image: { refNegativePrompt: old } }).image.refNegativePrompt, "", "an earlier default moves on");
  }
  assert.equal(D.imageNegative(mergeConfig({ image: { negativePrompt: "cartoon" } }), 1), "cartoon");
  assert.deepEqual([D.imageNegative(mergeConfig({ image: { negativePrompt: "cartoon", refNegativePrompt: "collage" } }), 1), D.imageNegative(mergeConfig({ image: { refNegativePrompt: "collage" } }), 0)], ["cartoon, collage", ""]);
  let sent;
  const io = { readBytes: async () => new Uint8Array(3), exists: async () => false, writeBytes: async () => {} };
  const fake = mergeConfig({ image: { provider: "fakeimg", locationRefs: "always" } });
  const { REGISTRY } = require("../lib/providers.js");
  REGISTRY.image.fakeimg = async (req) => { sent = req; return { bytes: Uint8Array.from([1]), ext: "png" }; };
  fake.image.providers.fakeimg = { maxRefImages: 4 };
  try {
    await P.generateShotImage({ project, shot, config: fake, io, ctx: {} });
    assert.equal(sent.negative, "");
    assert.equal(sent.refs.length, 2);
    const before = P.imageKey(project, shot, fake);
    fake.image.refNegativePrompt = "collage";
    assert.notEqual(P.imageKey(project, shot, fake), before, "changing it marks the image outdated");

    // Old multi-panel references are found, remade as single views and approved: locations and characters alike.
    assert.match(DEFAULT_CONFIG.image.locationSheetPrompt, /^\{\{style\}\} A single wide establishing view of \{\{name\}\}/);
    assert.deepEqual(D.panelSheetLocations(project).map((e) => e.name), ["Bedroom"], "the single-view one and the one without a picture are left out");
    const room = project.locations[0];
    await D.generateSheet({ project, entity: room, kind: "location", config: fake, io, ctx: {}, approve: true });
    assert.doesNotMatch(sent.prompt, /panels\b(?!\.)|alternate angles/);
    assert.equal(sent.negative, "", "sheets themselves keep the plain negative prompt");
    assert.deepEqual([room.sheets.length, room.sheets[1].single, room.approvedSheet === room.sheets[1].file], [2, true, true]);
    assert.deepEqual(D.panelSheetLocations(project), []);
    // Someone who wrote their own multi-panel prompt keeps getting sheets, recorded as such.
    fake.image.locationSheetPrompt = "{{name}}: one wide view on top, two alternate angles below.";
    await D.generateSheet({ project, entity: project.locations[2], kind: "location", config: fake, io, ctx: {} });
    assert.equal(project.locations[2].sheets[0].single, false);
    assert.deepEqual([D.panelSheets(project, "cast").map((e) => e.name), D.panelSheets(project, "locations").map((e) => e.name)], [["Owen"], ["Attic"]]);
    const owen = project.cast[0];
    await D.generateSheet({ project, entity: owen, kind: "character", config: fake, io, ctx: {}, approve: true });
    assert.match(sent.prompt, /Portrait of Owen alone/);
    assert.deepEqual([sent.aspectRatio, sent.fitAspect, sent.negative], ["3:4", true, ""]);
    assert.deepEqual([owen.sheets[1].single, owen.approvedSheet === owen.sheets[1].file, D.panelSheets(project, "cast")], [true, true, []]);
    assert.equal(D.planRefs(project, shot, fake).refs[0].sheet, false, "the shot now names it as a plain portrait");
    // A picture someone uploaded themselves is not a sheet either.
    assert.equal(D.planRefs({ ...project, cast: [ent("Owen", [], { refs: ["refs/owen-photo.png"] })] }, shot, fake).refs[0].sheet, false);
  } finally { delete REGISTRY.image.fakeimg; }

  // A config still holding the multi-panel location prompt of 0.3.9, word for word, moves to the single view.
  const saved = mergeConfig({ image: { locationSheetPrompt: "{{style}} Reference sheet of the location {{name}}, one image in several panels. {{details}}. One wide establishing view on top; below it, two alternate angles and one detail close-up of the same place. The same architecture, props, colours and lighting in every panel. No people, no text or labels." } });
  assert.equal(saved.image.locationSheetPrompt, DEFAULT_CONFIG.image.locationSheetPrompt);
});
