/* Model files of the built-in ComfyUI workflows, and fetching the ones ComfyUI does not have.
 *
 * ComfyUI turns a workflow down when it names a model file that is not in its models folder. The
 * links below are the ones ComfyUI's own templates carry for these files (Templates → the template
 * of that name offers the same downloads). Where the panel can write files (the CEP extension, with
 * ComfyUI on this computer) a missing file is downloaded into ComfyUI's folder and the workflow is
 * run again. Nothing is downloaded that the workflow at hand does not name. */

const HF = "https://huggingface.co";
const ACE = `${HF}/Comfy-Org/ace_step_1.5_ComfyUI_files/resolve/main/split_files`;
const SA3 = `${HF}/Comfy-Org/stable-audio-3/resolve/main`;
const MM3 = `${HF}/Comfy-Org/MiniMax-Music-3/resolve/main`;
const FLUX3 = `${HF}/black-forest-labs/flux-3-image-klein-comfy/resolve/main`;
const LTX25 = `${HF}/Lightricks/LTX-2.5/resolve/main`;

/** file name → { dir: ComfyUI's models subfolder, url } */
const MODEL_FILES = {
  // SeedVR2, the video upscaler (lib/upscale.js)
  "seedvr2_3b_int8_convrot.safetensors": { dir: "diffusion_models", url: `${HF}/Comfy-Org/SeedVR2/resolve/main/diffusion_models/seedvr2_3b_int8_convrot.safetensors` },
  "seedvr2_ema_vae_fp16.safetensors": { dir: "vae", url: `${HF}/Comfy-Org/SeedVR2/resolve/main/vae/seedvr2_ema_vae_fp16.safetensors` },
  // ACE-Step 1.5 XL Turbo (music)
  "acestep_v1.5_xl_turbo_bf16.safetensors": { dir: "diffusion_models", url: `${ACE}/diffusion_models/acestep_v1.5_xl_turbo_bf16.safetensors` },
  "qwen_0.6b_ace15.safetensors": { dir: "text_encoders", url: `${ACE}/text_encoders/qwen_0.6b_ace15.safetensors` },
  "qwen_4b_ace15.safetensors": { dir: "text_encoders", url: `${ACE}/text_encoders/qwen_4b_ace15.safetensors` },
  "ace_1.5_vae.safetensors": { dir: "vae", url: `${ACE}/vae/ace_1.5_vae.safetensors` },
  "acestep_v1.5_xl_sft_bf16.safetensors": { dir: "diffusion_models", url: `${ACE}/diffusion_models/acestep_v1.5_xl_sft_bf16.safetensors` },
  // MiniMax Music 3 (music)
  "minimax_music3_dit_fp16.safetensors": { dir: "diffusion_models", url: `${MM3}/diffusion_models/minimax_music3_dit_fp16.safetensors` },
  "minimax_music3_text_encoder_pruned_int8_convrot.safetensors": { dir: "text_encoders", url: `${MM3}/text_encoders/minimax_music3_text_encoder_pruned_int8_convrot.safetensors` },
  "minimax_music3_dav.safetensors": { dir: "vae", url: `${MM3}/vae/minimax_music3_dav.safetensors` },
  // Stable Audio 3 Medium (ambience and effects)
  "stable_audio_3_medium.safetensors": { dir: "checkpoints", url: `${SA3}/checkpoints/stable_audio_3_medium.safetensors` },
  "t5gemma_b_b_ul2.safetensors": { dir: "text_encoders", url: `${SA3}/text_encoders/t5gemma_b_b_ul2.safetensors` },
  // FLUX 3 Image Klein (pictures) and its prompt upsampler
  "flux3-image-klein-base-int8-convrot.safetensors": { dir: "diffusion_models", url: `${FLUX3}/diffusion_models/flux3-image-klein-base-int8-convrot.safetensors` },
  "qwen3vl_4b_int8_convrot.safetensors": { dir: "text_encoders", url: `${FLUX3}/text_encoders/qwen3vl_4b_int8_convrot.safetensors` },
  "qwen3.5_9b_flux3_prompt_upsampler_w4a8.safetensors": { dir: "text_encoders", url: `${FLUX3}/text_encoders/qwen3.5_9b_flux3_prompt_upsampler_w4a8.safetensors` },
  "flux2-vae.safetensors": { dir: "vae", url: `${FLUX3}/vae/flux2-vae.safetensors` },
  // MiniMax-H3-Image (pictures)
  "minimax_h3_image_pruned_int8_convrot.safetensors": { dir: "diffusion_models", url: `${HF}/Comfy-Org/MiniMax-H3-Image/resolve/main/diffusion_models/minimax_h3_image_pruned_int8_convrot.safetensors` },
  "qwen3vl_32b_minimax_h3_int8_convrot.safetensors": { dir: "text_encoders", url: `${HF}/Comfy-Org/MiniMax-H3/resolve/main/text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors` },
  "minimax_h3_image_vae_fp16.safetensors": { dir: "vae", url: `${HF}/Comfy-Org/MiniMax-H3-Image/resolve/main/vae/minimax_h3_image_vae_fp16.safetensors` },
  // LTX 2.5 (video). The bf16 transformer has no link in ComfyUI's templates and is not fetched.
  "ltx-2.5-video-vae-bf16.safetensors": { dir: "vae", url: `${LTX25}/vae/ltx-2.5-video-vae-bf16.safetensors` },
  "ltx-2.5-audio-vae-bf16.safetensors": { dir: "vae", url: `${LTX25}/vae/ltx-2.5-audio-vae-bf16.safetensors` },
  "ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors": { dir: "latent_upscale_models", url: `${LTX25}/latent_upscale_models/ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors` },
  "gemma4-12b-with-proj-ltx-2.5-bf16.safetensors": { dir: "text_encoders", url: `${LTX25}/text_encoders/gemma4-12b-with-proj-ltx-2.5-bf16.safetensors` },
  "gemma4_e2b_it_bf16.safetensors": { dir: "text_encoders", url: `${HF}/Comfy-Org/gemma-4/resolve/main/text_encoders/gemma4_e2b_it_bf16.safetensors` },
};

/** The known model files a workflow (API format) names, in the order they appear. */
function modelFilesIn(workflow) {
  const out = [];
  for (const node of Object.values(workflow || {})) {
    for (const v of Object.values((node && node.inputs) || {})) {
      if (typeof v === "string" && MODEL_FILES[v] && !out.includes(v)) out.push(v);
    }
  }
  return out;
}

const join = (dir, name) => `${String(dir).replace(/[\\/]+$/, "")}${String(dir).includes("\\") ? "\\" : "/"}${name}`;
const lastPart = (dir) => String(dir).replace(/[\\/]+$/, "").split(/[\\/]/).pop();
const gb = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`);

/** Is this what ComfyUI says when a workflow names a file (or other choice) it does not have? */
function missingValue(e) {
  return /value_not_in_list|not in list|not in \[|prompt_outputs_failed_validation|rejected the workflow/i.test(String((e && e.message) || ""));
}

const inFlight = new Map(); // destination → the download that is running, so that two jobs share it

/**
 * Download the model files `workflow` names that ComfyUI's models folder does not hold.
 * ctx.models: { download(url, dest, { signal, onProgress }), exists(path), dir, auto, local }.
 * Returns { got: [names], why } — `why` says what stood in the way when nothing could be fetched.
 * Throws when a download fails or the job is cancelled.
 */
async function fetchMissingModels(workflow, ctx) {
  const m = ctx.models;
  const names = modelFilesIn(workflow);
  if (!names.length) return { got: [], why: "" };
  if (!m || !m.download || !m.exists) return { got: [], why: "this version of the plugin cannot save files into ComfyUI's folder" };
  if (m.auto === false) return { got: [], why: "autoDownloadModels is off (Settings → ComfyUI)" };

  // Where ComfyUI keeps its models: the folder set in Settings, else what a ComfyUI on this computer reports.
  let folders = null;
  if (!String(m.dir || "").trim()) {
    if (!m.local) return { got: [], why: "ComfyUI runs on another computer; set its models folder (modelsDir) under Settings → ComfyUI if this computer can reach it" };
    try {
      folders = await ctx.comfy._json("/internal/folder_paths", { method: "GET", retry: false });
    } catch (e) {
      if (ctx.cancel && ctx.cancel.aborted) throw e;
      return { got: [], why: "ComfyUI did not say where its models folder is; set it (modelsDir) under Settings → ComfyUI" };
    }
  }
  const todo = [];
  for (const name of names) {
    const f = MODEL_FILES[name];
    const dirs = folders ? (Array.isArray(folders[f.dir]) ? folders[f.dir] : []) : [join(String(m.dir).trim(), f.dir)];
    if (!dirs.length) return { got: [], why: `ComfyUI has no “${f.dir}” models folder` };
    if (dirs.some((d) => m.exists(join(d, name)))) continue;
    todo.push({ name, url: f.url, dest: join(dirs.find((d) => lastPart(d) === f.dir) || dirs[0], name) });
  }
  const got = [];
  for (const [i, it] of todo.entries()) {
    const count = todo.length > 1 ? ` (${i + 1} of ${todo.length})` : "";
    ctx.log?.(`ComfyUI does not have ${it.name} yet: downloading it to ${it.dest}${count}. Abort stops it; what is there is kept and continued next time.`);
    let said = 0;
    const onProgress = (done, total) => {
      const now = Date.now();
      if (now - said < 500) return;
      said = now;
      ctx.onProgress?.(`downloading ${it.name}${count}: ${gb(done)}${total ? ` of ${gb(total)} (${Math.floor((100 * done) / total)}%)` : ""}`);
    };
    let run = inFlight.get(it.dest);
    if (!run) {
      // A connection that drops is picked up where it stopped, a few times over.
      run = (async () => {
        for (let attempt = 1; ; attempt++) {
          try {
            return await m.download(it.url, it.dest, { signal: ctx.cancel && ctx.cancel.signal, onProgress });
          } catch (e) {
            const gone = (ctx.cancel && ctx.cancel.aborted) || (e && (e.cancelled || e.name === "AbortError"));
            if (gone || attempt >= 4 || (e && e.status >= 400 && e.status < 500)) throw e;
            ctx.log?.(`The download of ${it.name} was interrupted (${e.message}); continuing it.`);
          }
        }
      })();
      inFlight.set(it.dest, run);
      run.then(() => inFlight.delete(it.dest), () => inFlight.delete(it.dest));
    }
    try {
      await run;
    } catch (e) {
      if ((ctx.cancel && ctx.cancel.aborted) || (e && (e.cancelled || e.name === "AbortError"))) throw e;
      const locked = e && (e.status === 401 || e.status === 403);
      throw new Error(`Downloading ${it.name} failed: ${e.message}.${locked ? " This file needs a Hugging Face login: get it from the template in ComfyUI (Templates), which offers the download." : ""}`);
    }
    got.push(it.name);
    ctx.log?.(`✓ ${it.name} is in ComfyUI's ${MODEL_FILES[it.name].dir} folder.`);
  }
  return { got, why: "" };
}

/**
 * Run a workflow; when ComfyUI turns it down for a model file it does not have, fetch the file and
 * run once more. `run` is called again as it is, so it must queue the workflow afresh.
 */
async function runWithModels(ctx, workflow, run) {
  try {
    return await run();
  } catch (e) {
    if (!missingValue(e) || (e && e.cancelled) || (ctx.cancel && ctx.cancel.aborted)) throw e;
    let r;
    try {
      r = await fetchMissingModels(workflow, ctx);
    } catch (err) {
      if ((ctx.cancel && ctx.cancel.aborted) || (err && (err.cancelled || err.name === "AbortError"))) throw err;
      ctx.log?.(`⚠ ${err.message}`);
      throw e;
    }
    if (!r.got.length) {
      if (r.why && modelFilesIn(workflow).length) ctx.log?.(`The missing model file was not downloaded: ${r.why}.`);
      throw e;
    }
    return run();
  }
}

module.exports = { MODEL_FILES, modelFilesIn, missingValue, fetchMissingModels, runWithModels };
