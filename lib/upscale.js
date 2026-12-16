/* Upscaling: a finished clip rebuilt at twice its size.
 *
 * The video model draws at its own size (1280x704 by default); YouTube and a large screen want more.
 * Stretching the picture adds nothing. A video restoration model adds the detail that belongs there
 * and keeps it steady from frame to frame, which upscaling single pictures does not.
 *
 * The model is SeedVR2 (ByteDance; one sampling step per clip), whose nodes are part of ComfyUI itself
 * since version 0.28, so there is nothing to install: its two model files are fetched like the others
 * (lib/models.js) the first time it runs. The graph is the one of ComfyUI's own template "Video
 * Upscale: SeedVR2 3B Int8", with the clip cut into pieces that fit the graphics card's free memory.
 *
 * The upscaled file lies beside the clip ("shot_003_v2_x2.mp4") and belongs to that take
 * (take.up = { file, scale, model }): a new take of the video has to be upscaled again. The timeline
 * uses it while upscaling is switched on (pipeline.videoFile). */

const { runWithModels } = require("./models.js");
const { releaseLocalLlm } = require("./providers.js");
const { UPSCALE_MODELS } = require("./preset-workflows.js");
const { fillTemplate, extOf, safeWrite } = require("./util.js");
const { hasNode } = require("./nodepacks.js");
const P = require("./pipeline.js");

/** What to do when ComfyUI does not have a model's nodes. */
function nodesMissing(model) {
  return new Error(model.pack
    ? `This ComfyUI does not have ${model.label}'s nodes yet. They come with the node pack “${model.pack.name}”: press “Install” on the Publish tab (Video), or choose another upscaler there.`
    : `This ComfyUI does not have the ${model.label} nodes yet: they are part of ComfyUI from ${model.since} on. Update ComfyUI, then upscale again.`);
}

/** A ComfyUI that does not know the model's nodes says so in its own words: say what to do instead. */
function explain(e, model) {
  const text = String((e && e.message) || e);
  if (/Cannot execute because node|does not exist|missing_node_type/i.test(text)) return nodesMissing(model);
  if (/requires? a CUDA device|nvvfx|NVIDIA RTX Video Effects/i.test(text) && model.pack) return new Error(`${model.label} could not run on this graphics card (${text.slice(0, 200)}). It needs ${model.pack.needs}. SeedVR2 works without it.`);
  return e;
}

/**
 * Upscale the shot's selected video take. Returns take.up = { file, scale, model, bytes, at }.
 * ctx: { comfy, cancel, onProgress, log, fetch, models } as for every ComfyUI job.
 */
async function upscaleShot({ shot, config, io, ctx }) {
  const take = shot.video;
  if (!take) throw new Error("This shot has no video to upscale yet");
  const u = P.upscaleCfg(config);
  const model = UPSCALE_MODELS[u.model];
  if (!model) throw new Error(`Unknown upscale model “${u.model}”`);
  // A node pack that is not installed is noticed before the clip is sent, with what to do about it.
  if (model.pack) {
    let there = true;
    try { there = await hasNode(ctx.comfy, model.node); } catch { there = true; /* ComfyUI itself will say what is wrong */ }
    if (!there) throw nodesMissing(model);
  }
  const bytes = await io.readBytes(take.file);
  const base = take.file.split("/").pop().replace(/\.[^.]+$/, "");
  // A local text model and ComfyUI share the graphics card: it steps aside first, as before a picture.
  if (ctx.fetch) await releaseLocalLlm(config, ctx);
  ctx.onProgress?.("uploading…");
  const video = await ctx.comfy.upload(bytes, `${base}.${extOf(take.file) || "mp4"}`);
  const workflow = model.workflow();
  const tag = u.model === "seedvr2-3b" ? `x${u.scale}` : `x${u.scale}_${model.short.toLowerCase()}`; // "…_x2.mp4", "…_x2_rtx.mp4"
  const quality = String((config.video.upscale && config.video.upscale.rtxQuality) || "ULTRA").toUpperCase();
  const vars = { video, scale: u.scale, quality, seed: P.randomSeed(), filename_prefix: `aistoryboard/${base}_${tag}` };
  let out;
  try {
    out = await runWithModels(ctx, workflow, () => ctx.comfy.run(fillTemplate(workflow, vars), "video", { timeoutMs: (Number(u.timeoutSec) || 3600) * 1000, cancel: ctx.cancel, onProgress: ctx.onProgress }));
  } catch (e) {
    throw explain(e, model);
  }
  // The shot's take may have changed while this ran (a new take, another one picked): the result belongs to the take it was made from.
  const file = await safeWrite(io, `${take.file.replace(/\.[^.]+$/, "")}_${tag}.${out.ext}`, out.bytes);
  take.up = { file, scale: u.scale, model: u.model, bytes: out.bytes.length, at: Date.now() };
  // One copy per model is kept, so going back to the other upscaler costs nothing.
  take.ups = { ...(take.ups || {}), [`${u.model}@${u.scale}`]: take.up };
  return take.up;
}

module.exports = { upscaleShot, UPSCALE_MODELS };
