/* The built-in image model is a choice: FLUX 3 Klein or MiniMax-H3-Image. What each is sent, how the
 * references are named and ordered, and that trying another model leaves the film's pictures alone. */
const test = require("node:test");
const assert = require("node:assert/strict");
const B = require("../lib/breakdown.js");
const D = require("../lib/design.js");
const P = require("../lib/pipeline.js");
const W = require("../lib/workflow.js");
const M = require("../lib/models.js");
const { IMAGE_MODELS, BUILTIN_IMAGE } = require("../lib/preset-workflows.js");
const { mergeConfig } = require("../lib/config.js");
const { ComfyClient } = require("../lib/comfy.js");
const { mockFetch, response, memoryIO } = require("./helpers.js");

const cfgOf = (imageModel, extra = {}) => mergeConfig({ image: { provider: "comfyui", staging: false, providers: { comfyui: { ...(imageModel ? { imageModel } : {}), ...extra } } }, video: { provider: "comfyui" } });

/** A wide two-person shot in a place, with a reference picture of each of the three. */
function story(io) {
  const project = P.newProject();
  const result = B.parseJsonScript(JSON.stringify({
    characters: [{ name: "Doug", description: "A nervous man in a navy polo." }, { name: "Benny", description: "His bearded friend." }],
    locations: [{ name: "Garage", description: "A converted garage." }],
    shots: [{ title: "Plan", who: ["Doug", "Benny"], where: "Garage", framing: "wide", image: "Benny points at a whiteboard while Doug slumps on the futon." },
      { title: "Close", who: ["Doug"], where: "Garage", framing: "close-up", image: "Doug stares at his lap." }],
  }), { defaultDuration: 4 });
  project.shots = result.shots;
  D.syncEntities(project, result, { overwrite: true });
  for (const e of [...project.cast.filter((c) => c.name !== P.NARRATOR), ...project.locations]) {
    const file = `sheets/${e.name.toLowerCase()}.png`;
    e.sheets.push({ file, version: 1, single: true });
    io.files.set(file, Uint8Array.from([1, 2, 3]));
  }
  return project;
}

test("the image models: FLUX 3 Klein by default, MiniMax-H3-Image as a choice, each with the graph of its ComfyUI template", () => {
  assert.deepEqual(Object.keys(IMAGE_MODELS), ["flux3-klein", "minimax-h3-image"]);
  assert.equal(mergeConfig({}).image.providers.comfyui.imageModel, "flux3-klein");
  const flux = W.imageWorkflows(cfgOf().image.providers.comfyui), h3 = W.imageWorkflows(cfgOf("minimax-h3-image").image.providers.comfyui);
  assert.deepEqual([flux.refsModel, flux.textModel, flux.slots], ["flux3-klein", "flux3-klein", 6]);
  assert.deepEqual([h3.refsModel, h3.textModel, h3.slots, h3.textBuiltin, h3.refsBuiltin], ["minimax-h3-image", "minimax-h3-image", 8, true, true]);
  assert.equal(W.imageWorkflows(cfgOf("something else").image.providers.comfyui).refs, flux.refs, "an unknown name means the default");
  assert.deepEqual([h3.textPlain, h3.refsPlain], [null, null], "it has no prompt upsampler to leave out");

  // Text to image: loaders, one conditioning node that also makes the latent, six CFG-distilled steps.
  assert.deepEqual(Object.values(h3.text).map((n) => n.class_type), ["UNETLoader", "CLIPLoader", "VAELoader", "MiniMaxH3ImageConditioning", "ConditioningZeroOut", "KSampler", "VAEDecode", "SaveImage"]);
  assert.deepEqual(h3.text[2].inputs, { clip_name: "qwen3vl_32b_minimax_h3_int8_convrot.safetensors", type: "minimax", device: "default" });
  assert.deepEqual(h3.text[4].inputs, { prompt: "{{prompt}}", width: "{{width}}", height: "{{height}}", clip: ["2", 0], vae: ["3", 0] });
  const k = h3.text[6].inputs;
  assert.deepEqual([k.steps, k.cfg, k.sampler_name, k.scheduler, k.positive, k.negative, k.latent_image], [6, 1, "euler", "simple", ["4", 0], ["5", 0], ["4", 1]]);
  // With references: the same graph, with eight pictures on the conditioning node.
  const slots = Object.keys(h3.refs[4].inputs).filter((n) => n.startsWith("images."));
  assert.deepEqual(slots, [1, 2, 3, 4, 5, 6, 7, 8].map((i) => `images.image_${i}`));
  assert.deepEqual(W.refSlots(h3.refs), [1, 2, 3, 4, 5, 6, 7, 8]);
  for (const wf of [h3.text, h3.refs]) {
    assert.deepEqual(W.missingPlaceholders(wf, "image", "workflow"), []);
    for (const node of Object.values(wf)) for (const v of Object.values(node.inputs)) if (Array.isArray(v)) assert.ok(wf[v[0]], `link to node ${v[0]}`);
  }
  assert.deepEqual(M.modelFilesIn(h3.refs), ["minimax_h3_image_pruned_int8_convrot.safetensors", "qwen3vl_32b_minimax_h3_int8_convrot.safetensors", "minimax_h3_image_vae_fp16.safetensors"]);
  for (const name of M.modelFilesIn(h3.refs)) assert.match(M.MODEL_FILES[name].url, /^https:\/\/huggingface\.co\/Comfy-Org\/MiniMax-H3(-Image)?\/resolve\/main\//);
  assert.match(BUILTIN_IMAGE.of("minimax-h3-image", "refs", true), /^MiniMax-H3-Image with up to 8 reference images, named <Picture 1>, <Picture 2>… in the prompt$/);
  assert.equal(BUILTIN_IMAGE.of("flux3-klein", "text", false), BUILTIN_IMAGE.textPlain);
});

test("a shot drawn by MiniMax-H3-Image: about 4 MP in the frame's shape, the place first, references named <Picture n>, the take labelled", async () => {
  const io = memoryIO();
  const project = story(io);
  const [wide, close] = project.shots;
  const queued = [], uploads = [];
  const fetch = mockFetch([
    ["/api/generate", () => response({ done: true })],
    ["/upload/image", (url, init) => { uploads.push(/filename="([^"]+)"/.exec(Buffer.from(init.body).toString("latin1"))[1]); return response({ name: `up${uploads.length}.png`, subfolder: "" }); }],
    ["/prompt", (url, init) => { queued.push(JSON.parse(init.body).prompt); return response({ prompt_id: "p1" }); }],
    ["/history/p1", () => response({ p1: { status: { completed: true }, outputs: { 8: { images: [{ filename: "x.png", subfolder: "", type: "output" }] }, 24: { images: [{ filename: "x.png", subfolder: "", type: "output" }] }, 9: { images: [{ filename: "x.png", subfolder: "", type: "output" }] } } } })],
    ["/view?", () => response(Uint8Array.from([7]))],
  ]);
  const ctx = { log() {}, fetch, comfy: new ComfyClient({ fetch, pollMs: 1 }) };

  const h3 = cfgOf("minimax-h3-image"), flux = cfgOf("flux3-klein", { promptUpsampler: false });
  // References in the order they are sent: the model's first picture sets the scene, so the place leads.
  const planned = D.planRefs(project, wide, h3).refs;
  assert.deepEqual(planned.map((r) => r.name), ["Doug", "Benny", "Garage"]);
  assert.deepEqual(D.orderRefs(h3, planned).map((r) => r.name), ["Garage", "Doug", "Benny"]);
  assert.deepEqual(D.orderRefs(flux, planned).map((r) => r.name), ["Doug", "Benny", "Garage"], "FLUX keeps the planned order");
  assert.deepEqual([D.refName(h3, 0), D.refName(h3, 2), D.refName(flux, 0)], ["<Picture 1>", "<Picture 3>", "<ref_image_0>"]);

  const take = await P.generateShotImage({ project, shot: wide, config: h3, io, ctx });
  assert.equal(take.model, "minimax-h3-image");
  const wf = queued[0];
  assert.equal(wf[1].inputs.unet_name, "minimax_h3_image_pruned_int8_convrot.safetensors");
  const cond = wf[4].inputs;
  assert.deepEqual([cond.width, cond.height], [2752, 1504], "1280x704 at the model's own size: the same shape, about 4 MP, on its grid of 32");
  assert.ok(Math.abs(cond.width / cond.height - 1280 / 704) < 0.02 && Math.abs(cond.width * cond.height - 2048 * 2048) / (2048 * 2048) < 0.03);
  assert.deepEqual(Object.keys(cond).filter((n) => n.startsWith("images.")), ["images.image_1", "images.image_2", "images.image_3"], "the five slots this shot does not use are gone");
  assert.deepEqual([1, 2, 3].map((i) => wf[cond[`images.image_${i}`][0]].inputs.image), ["up1.png", "up2.png", "up3.png"]);
  assert.match(cond.prompt, /Doug is the character shown in <Picture 2>[^]*Benny is the character shown in <Picture 3>[^]*takes place in Garage, the place shown in <Picture 1>/);
  assert.doesNotMatch(cond.prompt, /ref_image/);
  assert.equal(Object.keys(wf).filter((id) => wf[id].class_type === "LoadImage").length, 3);

  // A closer shot sends no picture of the place (as with FLUX): the character is then the first picture.
  await P.generateShotImage({ project, shot: close, config: h3, io, ctx });
  assert.match(queued[1][4].inputs.prompt, /Doug is the character shown in <Picture 1>/);
  assert.deepEqual(Object.keys(queued[1][4].inputs).filter((n) => n.startsWith("images.")), ["images.image_1"]);

  // Trying the other model leaves the film's pictures alone: the picture just made is up to date for both.
  assert.equal(P.imageStatus(project, wide, h3), "ok");
  assert.equal(P.imageStatus(project, wide, flux), "ok");
  assert.equal(P.imageKey(project, wide, h3), P.imageKey(project, wide, flux));
  assert.deepEqual(P.pendingWork(project, flux, "image"), []);
  // A new take with FLUX goes beside it: its own size, its own names for the references.
  const second = await P.generateShotImage({ project, shot: wide, config: flux, io, ctx });
  assert.deepEqual([second.version, second.model], [2, "flux3-klein"]);
  const fw = queued[2];
  assert.equal(fw[1].inputs.unet_name, "flux3-image-klein-base-int8-convrot.safetensors");
  assert.deepEqual([fw[21].inputs.width, fw[21].inputs.height], [1280, 704]);
  assert.match(fw[4].inputs.text, /Doug is the character shown in <ref_image_0>[^]*the place shown in <ref_image_2>/);
  assert.deepEqual(P.takesOf(wide, "image").map((t) => t.model), ["minimax-h3-image", "flux3-klein"]);
  /* Versions of the film: the takes of each model, shown in every shot at one go. */
  P.addTake(wide, "video", { file: "video/wide_v1.mp4", version: 1, fromImage: wide.image.file, mode: "motion", duration: 10 }); // a video of the FLUX picture
  const look = D.currentLook(project, h3).tag;
  assert.deepEqual(P.versionsOf(project), [
    { model: "minimax-h3-image", look, shots: 2, selected: 1, videos: 0 },
    { model: "flux3-klein", look, shots: 1, selected: 1, videos: 1 },
  ]);
  const fluxPic = wide.image.file, fluxVideo = wide.video.file;
  assert.deepEqual(P.useVersion(project, "minimax-h3-image"), { shots: 2, videos: 0, without: 0 });
  assert.deepEqual([wide.image.model, close.image.model], ["minimax-h3-image", "minimax-h3-image"]);
  assert.equal(P.videoStatus(project, wide, h3).status, "stale", "its video was made from the other picture: Make film animates this one");
  // Back again: the picture and the video that was made from it.
  assert.deepEqual(P.useVersion(project, "flux3-klein"), { shots: 1, videos: 1, without: 1 });
  assert.deepEqual([wide.image.file, wide.video.file, P.videoStatus(project, wide, flux).status], [fluxPic, fluxVideo, "ok"]);
  assert.equal(close.image.model, "minimax-h3-image", "a shot with no picture by that model keeps what it shows");
  // It works on a story as it comes back from disk, and takes made before models were recorded count as FLUX 3 Klein.
  const loaded = JSON.parse(JSON.stringify(project));
  for (const t of loaded.shots[0].imageTakes) if (t.model === "flux3-klein") delete t.model;
  delete loaded.shots[0].image.model;
  assert.deepEqual(P.versionsOf(loaded).map((v) => [v.model, v.shots]), [["minimax-h3-image", 2], ["flux3-klein", 1]]);
  assert.deepEqual(P.useVersion(loaded, "minimax-h3-image"), { shots: 2, videos: 0, without: 0 });
  assert.equal(loaded.shots[0].image.model, "minimax-h3-image");

  // A workflow of the user's own names no model and keeps the configured names.
  const mine = cfgOf("minimax-h3-image", { refWorkflow: { 1: { class_type: "LoadImage", inputs: { image: "{{ref_image_1}}" } }, 2: { class_type: "SaveImage", inputs: { text: "{{prompt}}", images: ["1", 0], filename_prefix: "{{filename_prefix}}" } } } });
  assert.equal(D.refName(mine, 0), "<ref_image_0>");
  assert.equal(D.refModel(mine), null);
});

test("a new look is a new version of the film: its own reference pictures and pictures, and the earlier one can be shown again", async () => {
  const io = memoryIO();
  const project = story(io);
  project.look = "Photorealistic live-action studio comedy, handheld documentary-style coverage.";
  const config = cfgOf("flux3-klein", { promptUpsampler: false });
  const [wide] = project.shots;
  const { REGISTRY } = require("../lib/providers.js");
  const real = REGISTRY.image.comfyui;
  const asked = [];
  REGISTRY.image.comfyui = async (req) => { asked.push(req); return { bytes: Uint8Array.from([asked.length]), ext: "png", model: "flux3-klein" }; };
  try {
    const ctx = { log() {} };
    /* A story from before looks were recorded: what it has was made in the look it has now. */
    assert.equal(D.tagLooks(project, config), 3, "the three reference pictures");
    assert.equal(D.tagLooks(project, config), 0, "once");
    const live = D.currentLook(project, config).tag;
    assert.ok(live && project.cast.concat(project.locations).filter((e) => e.sheets.length).every((e) => e.sheets.every((s) => s.look === live)));
    assert.equal(project.looks[live], project.look);
    assert.equal(D.lookName(project.look), "Photorealistic live-action studio…");
    assert.equal(D.lookName("Raunchy adult 2D cartoon: bold outlines, flat colours."), "Raunchy adult 2D cartoon");
    const doug = project.cast.find((e) => e.name === "Doug"), garage = project.locations[0];
    const liveDoug = doug.sheets[0].file;
    D.approveSheet(doug, liveDoug);
    await P.generateShotImage({ project, shot: wide, config, io, ctx });
    assert.equal(wide.image.look, live);
    assert.deepEqual(asked[0].refs.map((r) => r.file), ["sheets/doug.png", "sheets/benny.png", "sheets/garage.png"]);
    const livePicture = wide.image.file;
    P.addTake(wide, "video", { file: "video/wide_live.mp4", version: 1, fromImage: livePicture, mode: "motion", duration: 10 });

    /* The film becomes a cartoon. The live-action portraits are no reference for it: every reference is missing again. */
    project.look = "Raunchy adult 2D cartoon in the style of a late-night animated sitcom: bold black outlines, flat saturated colours.";
    const toon = D.currentLook(project, config).tag;
    assert.notEqual(toon, live);
    assert.deepEqual([D.hasSheet(doug, toon), D.hasSheet(doug, live), D.entityRef(doug, toon), D.entityRef(doug, live)], [false, true, "", liveDoug]);
    const plan = D.planRefs(project, wide, config);
    assert.deepEqual([plan.refs.length, plan.missing], [0, ["Doug", "Benny", "Garage"]]);
    assert.equal(P.imageStatus(project, wide, config), "stale", "and every picture is out of date");
    // New reference pictures are asked for in the new look, and are the ones used for it at once.
    for (const [e, kind] of [[doug, "character"], [project.cast.find((x) => x.name === "Benny"), "character"], [garage, "location"]]) await D.generateSheet({ project, entity: e, kind, config, io, ctx });
    assert.match(asked[1].prompt, /Raunchy adult 2D cartoon/);
    assert.doesNotMatch(asked[1].prompt, /Photorealistic/);
    assert.deepEqual(doug.sheets.map((s) => s.look), [live, toon]);
    const toonDoug = doug.sheets[1].file;
    assert.deepEqual([D.entityRef(doug, toon), D.entityRef(doug, live), doug.approvedIn[live], doug.approvedIn[toon]], [toonDoug, liveDoug, liveDoug, toonDoug], "each look keeps its own choice");
    await P.generateShotImage({ project, shot: wide, config, io, ctx });
    const drawn = asked[asked.length - 1];
    assert.match(drawn.prompt, /^Raunchy adult 2D cartoon/);
    assert.deepEqual(drawn.refs.map((r) => r.file), [toonDoug, project.cast.find((x) => x.name === "Benny").sheets[1].file, garage.sheets[1].file], "drawn from the cartoon references");
    assert.equal(wide.image.look, toon);

    /* Two versions of the film now, told apart by their look. */
    const versions = P.versionsOf(project);
    assert.deepEqual(versions.map((v) => [v.model, v.look, v.shots, v.selected, v.videos]), [["flux3-klein", live, 1, 0, 1], ["flux3-klein", toon, 1, 1, 0]]);
    // Showing the live-action one again brings its look, its references, its picture and its video back; nothing is out of date.
    assert.deepEqual(P.useVersion(project, "flux3-klein", live), { shots: 1, videos: 1, without: 1 });
    assert.match(project.look, /^Photorealistic live-action/);
    assert.deepEqual([wide.image.file, wide.video.file, P.imageStatus(project, wide, config), P.videoStatus(project, wide, config).status], [livePicture, "video/wide_live.mp4", "ok", "ok"]);
    assert.deepEqual(D.planRefs(project, wide, config).refs.map((r) => r.file), ["sheets/doug.png", "sheets/benny.png", "sheets/garage.png"]);
    // ...and the cartoon again.
    P.useVersion(project, "flux3-klein", toon);
    assert.match(project.look, /^Raunchy adult 2D cartoon/);
    assert.deepEqual([wide.image.look, P.imageStatus(project, wide, config)], [toon, "ok"]);
  } finally {
    REGISTRY.image.comfyui = real;
  }
});
