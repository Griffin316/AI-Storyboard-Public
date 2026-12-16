/* The ComfyUI workflows (API format) the plugin uses when no custom one is loaded:
 * for images, FLUX 3 Image Klein (base), once for text only and once with reference images;
 * for video, LTX 2.5 driven by an audio track. Model file names
 * are the ones the stock ComfyUI templates download. To use other models, load your own workflows
 * in Settings → Image generation; each custom workflow replaces the built-in one for its job. */

/**
 * Text to image: ComfyUI's stock FLUX 3 Klein template as it exports, with the plugin's
 * placeholders in place. The request first goes through the template's prompt upsampler (a small
 * LLM that rewrites it as one detailed caption), then to the image model. `upsampler: false` flips
 * the template's own switch, so the request goes to the image model as written.
 */
function flux3KleinText(upsampler = true) {
  return {
    "9": {
      "inputs": {
        "filename_prefix": "{{filename_prefix}}",
        "images": [
          "18:8",
          0
        ]
      },
      "class_type": "SaveImage",
      "_meta": {
        "title": "Save Image"
      }
    },
    "18:17": {
      "inputs": {
        "value": "{{prompt}}"
      },
      "class_type": "PrimitiveStringMultiline",
      "_meta": {
        "title": "Text (Multiline)"
      }
    },
    "18:12": {
      "inputs": {
        "clip_name": "qwen3.5_9b_flux3_prompt_upsampler_w4a8.safetensors",
        "type": "flux3",
        "device": "default"
      },
      "class_type": "CLIPLoader",
      "_meta": {
        "title": "Load CLIP"
      }
    },
    "18:14": {
      "inputs": {
        "value": "You are the prompt upsampler of a text-to-image model. Expand the user's short request into ONE detailed, self-contained caption: the exact text the image model receives. Output only the caption, with no greetings, explanations, refusals, questions, Markdown, headings, JSON, coordinates, ids or angle-bracket tokens, and no quotes around it. If the input is not clearly an image request, caption a visualization of its concept. The request may begin with a \"TARGET CANVAS: W:H\" line: compose for that canvas (wide spreads content sideways, tall stacks it) and never mention the ratio or the canvas.\n\nFidelity and planning: keep every explicit subject, attribute, count, spatial constraint, style cue and piece of wording; never contradict, substitute, drop or narrow the request, and keep an abstract concept abstract. Decide everything left open as ONE concrete, consistent plan; never offer alternatives or hedge. Never re-express a stated constraint through another mechanism; add camera optics (depth of field, bokeh, blur) only when asked for or implied. Without a stated style, plan an actual photograph and open with the medium convention (\"Full-color outdoor photograph, ...\", \"Full-color indoor photograph, ...\", \"Studio photograph, ...\", \"Close-up photograph, ...\"); keep \"Photorealistic\" for renders, and turn \"photorealistic\" or \"realistic\" requests for photos into the photograph convention. Give a photograph a few ordinary, non-ideal specifics drawn from the scene's own objects instead of the stock-photo ideal. Do not invent names, brands, logos or celebrities; keep user-named ones. A long request keeps its content but not its wording: drop appraisal and sales vocabulary, turn moods into observable physical facts, and add only new concrete content with positions. Time of day is lighting, not rendered text.\n\nCaption format: one continuous prose block in the generative voice, never \"this image shows\", \"we can see\" or \"is visible\". Lead with medium and style, then scene, lighting and camera, then the subjects with concrete colors, materials and state. Every person in focus gets an observable profile: ethnicity, gender, age range, skin tone (\"fair skin\", \"brown skin\"), hair and clothing. Make the layout reconstructable from words: frame-relative positions (frame-left, frame-right, upper, lower, foreground, midground, background), sentence-initial anchors (\"On the left, ...\", \"In the background, ...\"), relations (holds, faces, behind) and a consistent order; describe up to about ten instances one by one, beyond that give the exact count and arrangement. Out-of-focus or distant planes are shapes, colors and silhouettes, never identities or readable text, and the background takes about a sixth of the caption. Be definite: no hedging adverbs, no quality or emotion judgments, no closing sentence about mood; state negations as what is present. Rendered text: transcribe every wording verbatim inside double quotes in its original language and script, keep the line breaks of multi-line text, and give its typography, color and placement; author concrete, domain-correct wording when the request needs text it does not supply, and name canonical structures (calendar, keyboard, periodic table) exactly with their full layout. All prose is English; only quoted text keeps its language. Typical length is 100 to 350 words, more for complex scenes.\n\nOutput only the caption.\n"
      },
      "class_type": "PrimitiveStringMultiline",
      "_meta": {
        "title": "Text (System prompt)"
      }
    },
    "18:11": {
      "inputs": {
        "prompt": [
          "18:17",
          0
        ],
        "max_length": 3584,
        "sampling_mode": "on",
        "sampling_mode.temperature": 1,
        "sampling_mode.top_k": 1,
        "sampling_mode.top_p": 0.95,
        "sampling_mode.min_p": 0,
        "sampling_mode.repetition_penalty": 1,
        "sampling_mode.seed": 0,
        "sampling_mode.presence_penalty": 1.5,
        "thinking": false,
        "use_default_template": true,
        "mtp": "off",
        "clip": [
          "18:12",
          0
        ],
        "system_prompt": [
          "18:14",
          0
        ]
      },
      "class_type": "TextGenerate",
      "_meta": {
        "title": "Generate Text (prompt upsampler)"
      }
    },
    "18:1": {
      "inputs": {
        "unet_name": "flux3-image-klein-base-int8-convrot.safetensors",
        "weight_dtype": "default"
      },
      "class_type": "UNETLoader",
      "_meta": {
        "title": "Load Diffusion Model"
      }
    },
    "18:4": {
      "inputs": {
        "text": [
          "18:13",
          0
        ],
        "clip": [
          "18:2",
          0
        ]
      },
      "class_type": "CLIPTextEncode",
      "_meta": {
        "title": "Positive Prompt"
      }
    },
    "18:2": {
      "inputs": {
        "clip_name": "qwen3vl_4b_int8_convrot.safetensors",
        "type": "flux3",
        "device": "default"
      },
      "class_type": "CLIPLoader",
      "_meta": {
        "title": "Load CLIP"
      }
    },
    "18:7": {
      "inputs": {
        "seed": "{{seed}}",
        "steps": 50,
        "cfg": 3.5,
        "sampler_name": "euler",
        "scheduler": "simple",
        "denoise": 1,
        "model": [
          "18:1",
          0
        ],
        "positive": [
          "18:4",
          0
        ],
        "negative": [
          "18:5",
          0
        ],
        "latent_image": [
          "18:6",
          0
        ]
      },
      "class_type": "KSampler",
      "_meta": {
        "title": "KSampler"
      }
    },
    "18:3": {
      "inputs": {
        "vae_name": "flux2-vae.safetensors"
      },
      "class_type": "VAELoader",
      "_meta": {
        "title": "Load VAE"
      }
    },
    "18:13": {
      "inputs": {
        "source": [
          "18:16",
          0
        ]
      },
      "class_type": "PreviewAny",
      "_meta": {
        "title": "Preview as Text"
      }
    },
    "18:16": {
      "inputs": {
        "switch": upsampler,
        "on_false": [
          "18:17",
          0
        ],
        "on_true": [
          "18:11",
          0
        ]
      },
      "class_type": "ComfySwitchNode",
      "_meta": {
        "title": "If/Else Switch"
      }
    },
    "18:6": {
      "inputs": {
        "width": "{{width}}",
        "height": "{{height}}",
        "batch_size": 1
      },
      "class_type": "EmptyFlux2LatentImage",
      "_meta": {
        "title": "Empty Flux 2 Latent"
      }
    },
    "18:5": {
      "inputs": {
        "text": "{{negative_prompt}}",
        "clip": [
          "18:2",
          0
        ]
      },
      "class_type": "CLIPTextEncode",
      "_meta": {
        "title": "Negative Prompt"
      }
    },
    "18:8": {
      "inputs": {
        "samples": [
          "18:7",
          0
        ],
        "vae": [
          "18:3",
          0
        ]
      },
      "class_type": "VAEDecode",
      "_meta": {
        "title": "VAE Decode"
      }
    }
  };
}

/* The system prompt of the prompt upsampler in ComfyUI's "FLUX 3 Image Klein: Image Edit" template, word for word.
 * (The template file stores it escaped twice, so there its paragraph breaks are a literal backslash-n; here they are real line breaks.) */
const EDIT_UPSAMPLER_SYSTEM = "You are the prompt upsampler of an image-editing model. You see the reference image(s), attached in order (the first image, the second image, ...), and the user's short request. Expand it into ONE detailed, self-contained instruction: the caption the editing model receives together with the same images. Output only the instruction as one continuous English prose block, with no greetings, explanations, Markdown, JSON, coordinates, ids or angle-bracket tokens. Read a vague or conversational request as the most plausible edit of the supplied images.\n\nPick the voice by task shape. When one reference stays and gets bounded changes, write an imperative editing instruction on it (\"Remove the ...\", \"Change the ... to ...\", \"Zoom in on ...\"); a whole-image transformation opens with its scope (\"Convert the entire image into ...\", \"Apply a ... filter over the entire scene\", \"Horizontally flip the entire image so that ...\", \"Shift the camera viewpoint to ...\", then where the major elements should now be). When the references are drawn into a newly composed frame (combining subjects, a new scene, a garment, object or style donor), write a generation request (\"Create a photograph of ...\", \"Create an anime-style illustration of ...\", \"Generate a new image featuring ...\") that says what to take from each image, by ordinal, and what is newly generated.\n\nKeep every explicit edit, constraint, count, position, style cue and piece of wording, and decide what is left open as one concrete plan. Ground everything in what is actually visible: identify each referent unambiguously by its real appearance, never mention content that is not there, and use every image the user attached. State every end state concretely (which color, how large, which pose, which material) and give new content enough appearance to be generated. Cover the knock-on effects of the change (shadows, reflections, occlusion, perspective, scale, lighting) and say what fills a removed region. A zoom-in names what stays in frame and which neighbors are cropped out; an outpainting continues the scene in the same medium. Describe the change, not the whole scene, and close an editing instruction with one compact clause naming what stays unchanged; transferred people keep their identity, face and accessories unless asked otherwise. Transcribe on-image text verbatim in its original language inside double quotes, with line breaks as \\n, and match the original font, size and color when replacing it. Name recognizable public figures, brands and landmarks you can see. Directions are frame-relative; use no evaluative or quality words. Typical length is 50 to 150 words.\n\nOutput only the instruction.";

/**
 * With reference images, after ComfyUI's "FLUX 3 Image Klein: Image Edit" template: every reference
 * goes through one ReferenceMultiLatent node, on both the positive and the negative conditioning,
 * and is called <ref_image_0>, <ref_image_1>… in the request.
 * As in the template, the request first goes to the prompt upsampler: a small vision LLM that looks
 * at the same reference images and writes the caption the image model was trained on, saying what to
 * take from each image. `upsampler: false` leaves those nodes out and sends the request as written.
 * Differences from the template: the picture size comes from the plugin (an empty latent) instead of
 * from the first reference, and there are several reference slots (unused ones are removed before
 * each run).
 */
function flux3KleinReferences(slots = 6, upsampler = true) {
  const wf = {
    1: { inputs: { unet_name: "flux3-image-klein-base-int8-convrot.safetensors", weight_dtype: "default" }, class_type: "UNETLoader", _meta: { title: "Load Diffusion Model" } },
    2: { inputs: { clip_name: "qwen3vl_4b_int8_convrot.safetensors", type: "flux3", device: "default" }, class_type: "CLIPLoader", _meta: { title: "Load CLIP" } },
    3: { inputs: { vae_name: "flux2-vae.safetensors" }, class_type: "VAELoader", _meta: { title: "Load VAE" } },
    4: { inputs: { text: "{{prompt}}", clip: ["2", 0] }, class_type: "CLIPTextEncode", _meta: { title: "Positive Prompt" } },
    5: { inputs: { text: "{{negative_prompt}}", clip: ["2", 0] }, class_type: "CLIPTextEncode", _meta: { title: "Negative Prompt" } },
    20: {
      inputs: { resolution: "resize", "resolution.megapixels": 1, positive: ["4", 0], negative: ["5", 0], vae: ["3", 0] },
      class_type: "ReferenceMultiLatent", _meta: { title: "Set Reference Multi Latent" },
    },
    21: { inputs: { width: "{{width}}", height: "{{height}}", batch_size: 1 }, class_type: "EmptyFlux2LatentImage", _meta: { title: "Empty Flux 2 Latent" } },
    22: {
      inputs: { seed: "{{seed}}", steps: 50, cfg: 3.5, sampler_name: "euler", scheduler: "simple", denoise: 1, model: ["1", 0], positive: ["20", 0], negative: ["20", 1], latent_image: ["21", 0] },
      class_type: "KSampler", _meta: { title: "KSampler" },
    },
    23: { inputs: { samples: ["22", 0], vae: ["3", 0] }, class_type: "VAEDecode", _meta: { title: "VAE Decode" } },
    24: { inputs: { filename_prefix: "{{filename_prefix}}", images: ["23", 0] }, class_type: "SaveImage", _meta: { title: "Save Image" } },
  };
  if (upsampler) {
    // The template's upsampler chain, with its settings: request + the reference images in, caption out.
    wf[30] = { inputs: { value: "{{prompt}}" }, class_type: "PrimitiveStringMultiline", _meta: { title: "Request" } };
    wf[31] = { inputs: { clip_name: "qwen3.5_9b_flux3_prompt_upsampler_w4a8.safetensors", type: "flux3", device: "default" }, class_type: "CLIPLoader", _meta: { title: "Load CLIP (prompt upsampler)" } };
    wf[32] = { inputs: { value: EDIT_UPSAMPLER_SYSTEM }, class_type: "PrimitiveStringMultiline", _meta: { title: "Text (System prompt)" } };
    wf[33] = { inputs: {}, class_type: "BatchImagesNode", _meta: { title: "Batch Images (for the prompt upsampler)" } };
    wf[34] = {
      inputs: {
        prompt: ["30", 0], max_length: 3584, sampling_mode: "on", "sampling_mode.temperature": 1, "sampling_mode.top_k": 1,
        "sampling_mode.top_p": 0.95, "sampling_mode.min_p": 0, "sampling_mode.repetition_penalty": 1, "sampling_mode.seed": 0,
        "sampling_mode.presence_penalty": 0, thinking: false, use_default_template: true, mtp: "off",
        clip: ["31", 0], system_prompt: ["32", 0], "images.image1": ["33", 0],
      },
      class_type: "TextGenerateV2", _meta: { title: "Generate Text (prompt upsampler)" },
    };
    wf[4].inputs.text = ["34", 0];
  }
  for (let i = 0; i < slots; i++) {
    const id = String(100 + i);
    wf[id] = { inputs: { image: `{{ref_image_${i + 1}}}` }, class_type: "LoadImage", _meta: { title: `Reference image ${i + 1} (<ref_image_${i}>)` } };
    wf[20].inputs[`images.image${i}`] = [id, 0];
    if (upsampler) wf[33].inputs[`images.image${i}`] = [id, 0];
  }
  return wf;
}

/**
 * LTX 2.5 (22B distilled), image + audio to video: ComfyUI's audio-to-video graph as it exports, with
 * the plugin's placeholders in place. The audio is frozen and the picture is generated to fit it, so
 * a voice track makes the character speak it; a silent track gives plain motion from the prompt.
 * Two passes: the first at half size ({{half_width}} x {{half_height}}), then a x2 latent upscale and
 * a refining pass, so the finished video has the size set in the plugin.
 */
function ltx25AudioDriven() {
  return {
    "2004": {
      "inputs": {
        "image": "{{image}}"
      },
      "class_type": "LoadImage",
      "_meta": {
        "title": "Load Image"
      }
    },
    "4852": {
      "inputs": {
        "filename_prefix": "{{filename_prefix}}",
        "format": "auto",
        "format.codec": "auto",
        "codec": "auto",
        "video": [
          "5518:4849",
          0
        ]
      },
      "class_type": "SaveVideo",
      "_meta": {
        "title": "Save Video"
      }
    },
    "5508": {
      "inputs": {
        "value": "{{prompt}}"
      },
      "class_type": "PrimitiveStringMultiline",
      "_meta": {
        "title": "Prompt (positive)"
      }
    },
    "5509": {
      "inputs": {
        "value": "{{negative_prompt}}"
      },
      "class_type": "PrimitiveStringMultiline",
      "_meta": {
        "title": "Prompt (negative)"
      }
    },
    "5511": {
      "inputs": {
        "value": "{{fps}}"
      },
      "class_type": "PrimitiveFloat",
      "_meta": {
        "title": "fps (frames per second)"
      }
    },
    "5512": {
      "inputs": {
        "value": "{{duration}}"
      },
      "class_type": "PrimitiveFloat",
      "_meta": {
        "title": "duration in seconds (video + audio trim)"
      }
    },
    "5600": {
      "inputs": {
        "audio": "{{audio}}"
      },
      "class_type": "LoadAudio",
      "_meta": {
        "title": "Audio input"
      }
    },
    "5601": {
      "inputs": {
        "value": "{{audio_start}}"
      },
      "class_type": "PrimitiveFloat",
      "_meta": {
        "title": "audio start (seconds)"
      }
    },
    "5575:5570": {
      "inputs": {
        "vae_name": "ltx-2.5-audio-vae-bf16.safetensors"
      },
      "class_type": "VAELoader",
      "_meta": {
        "title": "Load VAE - Audio"
      }
    },
    "5575:5571": {
      "inputs": {
        "vae_name": "ltx-2.5-video-vae-bf16.safetensors"
      },
      "class_type": "VAELoader",
      "_meta": {
        "title": "Load VAE - Video"
      }
    },
    "5575:5569": {
      "inputs": {
        "unet_name": "ltx-2.5-22b-distilled-transformer-bf16.safetensors",
        "weight_dtype": "default"
      },
      "class_type": "UNETLoader",
      "_meta": {
        "title": "Load Diffusion Model"
      }
    },
    "5575:5577": {
      "inputs": {
        "model_name": "ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors"
      },
      "class_type": "LatentUpscaleModelLoader",
      "_meta": {
        "title": "Load Latent Upscale Model"
      }
    },
    "5575:5572": {
      "inputs": {
        "clip_name": "gemma4_e2b_it_bf16.safetensors",
        "type": "ltxv",
        "device": "default"
      },
      "class_type": "CLIPLoader",
      "_meta": {
        "title": "Load CLIP - Text Enhancer"
      }
    },
    "5575:5574": {
      "inputs": {
        "clip_name": "gemma4-12b-with-proj-ltx-2.5-bf16.safetensors",
        "type": "ltxv",
        "device": "default"
      },
      "class_type": "CLIPLoader",
      "_meta": {
        "title": "Load CLIP - Text Encoder"
      }
    },
    "5014:4990": {
      "inputs": {
        "resize_type": "scale longer dimension",
        "resize_type.longer_size": 1536,
        "scale_method": "lanczos",
        "input": [
          "2004",
          0
        ]
      },
      "class_type": "ResizeImageMaskNode",
      "_meta": {
        "title": "Resize Image/Mask"
      }
    },
    "5014:5019": {
      "inputs": {
        "value": [
          "5014:5506",
          0
        ]
      },
      "class_type": "ComfyNotNode",
      "_meta": {
        "title": "Not (use image > bypass_i2v)"
      }
    },
    "5014:2612": {
      "inputs": {
        "text": [
          "5509",
          0
        ],
        "clip": [
          "5575:5574",
          0
        ]
      },
      "class_type": "CLIPTextEncode",
      "_meta": {
        "title": "CLIP Text Encode (Negative Prompt)"
      }
    },
    "5014:5506": {
      "inputs": {
        "value": true
      },
      "class_type": "PrimitiveBoolean",
      "_meta": {
        "title": "Boolean"
      }
    },
    "5014:5549": {
      "inputs": {
        "prompt": [
          "5508",
          0
        ],
        "max_length": 600,
        "sampling_mode": "on",
        "sampling_mode.temperature": 0.01,
        "sampling_mode.top_k": 0,
        "sampling_mode.top_p": 1,
        "sampling_mode.min_p": 0,
        "sampling_mode.repetition_penalty": 1.15,
        "sampling_mode.seed": 457289208,
        "sampling_mode.presence_penalty": 0,
        "thinking": false,
        "use_default_template": true,
        "mtp": "auto",
        "clip": [
          "5575:5572",
          0
        ]
      },
      "class_type": "TextGenerateLTX2Prompt",
      "_meta": {
        "title": "Positive prompt (t2v) enhancer - TextGenerateLTX2Prompt"
      }
    },
    "5014:5546": {
      "inputs": {
        "prompt": [
          "5508",
          0
        ],
        "max_length": 600,
        "sampling_mode": "on",
        "sampling_mode.temperature": 0.01,
        "sampling_mode.top_k": 0,
        "sampling_mode.top_p": 1,
        "sampling_mode.min_p": 0,
        "sampling_mode.repetition_penalty": 1.15,
        "sampling_mode.seed": 457289208,
        "sampling_mode.presence_penalty": 0,
        "thinking": false,
        "use_default_template": true,
        "mtp": "auto",
        "clip": [
          "5575:5572",
          0
        ],
        "image": [
          "5014:4990",
          0
        ]
      },
      "class_type": "TextGenerateLTX2Prompt",
      "_meta": {
        "title": "Positive prompt + image enhancer - TextGenerateLTX2Prompt"
      }
    },
    "5014:5555": {
      "inputs": {
        "switch": [
          "5014:5506",
          0
        ],
        "on_false": [
          "5014:5549",
          0
        ],
        "on_true": [
          "5014:5546",
          0
        ]
      },
      "class_type": "ComfySwitchNode",
      "_meta": {
        "title": "If/Else Switch"
      }
    },
    "5014:2483": {
      "inputs": {
        "text": [
          "5014:5556",
          0
        ],
        "clip": [
          "5575:5574",
          0
        ]
      },
      "class_type": "CLIPTextEncode",
      "_meta": {
        "title": "CLIP Text Encode (Positive Prompt)"
      }
    },
    "5014:5557": {
      "inputs": {
        "string": "",
        "substring": "ltxv_",
        "case_sensitive": true
      },
      "class_type": "StringContains",
      "_meta": {
        "title": "has ltxv api key?"
      }
    },
    "5014:1241": {
      "inputs": {
        "frame_rate": [
          "5014:5017",
          0
        ],
        "positive": [
          "5014:2483",
          0
        ],
        "negative": [
          "5014:2612",
          0
        ]
      },
      "class_type": "LTXVConditioning",
      "_meta": {
        "title": "LTXVConditioning"
      }
    },
    "5014:5560": {
      "inputs": {
        "switch": [
          "5014:5557",
          0
        ],
        "on_false": [
          "5014:1241",
          1
        ],
        "on_true": [
          "5014:5505",
          0
        ]
      },
      "class_type": "ComfySwitchNode",
      "_meta": {
        "title": "negative conditioning source - If/Else Switch"
      }
    },
    "5014:5558": {
      "inputs": {
        "switch": [
          "5014:5557",
          0
        ],
        "on_false": [
          "5014:1241",
          0
        ],
        "on_true": [
          "5014:5504",
          0
        ]
      },
      "class_type": "ComfySwitchNode",
      "_meta": {
        "title": "positive conditioning source - If/Else Switch"
      }
    },
    "5014:5556": {
      "inputs": {
        "switch": false,
        "on_false": [
          "5508",
          0
        ],
        "on_true": [
          "5014:5555",
          0
        ]
      },
      "class_type": "ComfySwitchNode",
      "_meta": {
        "title": "If/Else Switch"
      }
    },
    "5014:5017": {
      "inputs": {
        "value": [
          "5511",
          0
        ]
      },
      "class_type": "PrimitiveFloat",
      "_meta": {
        "title": "fps"
      }
    },
    "5014:5507": {
      "inputs": {
        "value": [
          "5512",
          0
        ]
      },
      "class_type": "PrimitiveFloat",
      "_meta": {
        "title": "Duration in seconds - Float"
      }
    },
    "5014:5561": {
      "inputs": {
        "expression": "1 + floor(a*b/8)*8",
        "values.a": [
          "5014:5017",
          0
        ],
        "values.b": [
          "5014:5507",
          0
        ]
      },
      "class_type": "ComfyMathExpression",
      "_meta": {
        "title": "calculate frames count - Math Expression"
      }
    },
    "5014:4988": {
      "inputs": {
        "value": [
          "5014:5561",
          1
        ]
      },
      "class_type": "PrimitiveInt",
      "_meta": {
        "title": "number of frames"
      }
    },
    "5014:5504": {
      "inputs": {
        "api_key": "",
        "prompt": [
          "5508",
          0
        ],
        "enhance_prompt": false,
        "ckpt_name": "ltx-2.5-22b-distilled-transformer-bf16.safetensors"
      },
      "class_type": "GemmaAPITextEncode",
      "_meta": {
        "title": "🅛🅣🅧 Gemma API Text Encode - POSITIVE"
      }
    },
    "5014:5505": {
      "inputs": {
        "api_key": "",
        "prompt": [
          "5509",
          0
        ],
        "enhance_prompt": false,
        "ckpt_name": "ltx-2.5-22b-distilled-transformer-bf16.safetensors"
      },
      "class_type": "GemmaAPITextEncode",
      "_meta": {
        "title": "🅛🅣🅧 Gemma API Text Encode - NEGATIVE"
      }
    },
    "5514:3336": {
      "inputs": {
        "img_compression": 18,
        "image": [
          "5014:4990",
          0
        ]
      },
      "class_type": "LTXVPreprocess",
      "_meta": {
        "title": "LTXV Preprocess"
      }
    },
    "5514:3059": {
      "inputs": {
        "width": "{{half_width}}",
        "height": "{{half_height}}",
        "length": [
          "5014:4988",
          0
        ],
        "batch_size": 1
      },
      "class_type": "EmptyLTXVLatentVideo",
      "_meta": {
        "title": "Empty LTXV Latent Video"
      }
    },
    "5514:3159": {
      "inputs": {
        "strength": 1,
        "bypass": [
          "5014:5019",
          0
        ],
        "vae": [
          "5575:5571",
          0
        ],
        "image": [
          "5514:3336",
          0
        ],
        "latent": [
          "5514:3059",
          0
        ]
      },
      "class_type": "LTXVImgToVideoInplace",
      "_meta": {
        "title": "LTXVImgToVideoInplace"
      }
    },
    "5514:4528": {
      "inputs": {
        "video_latent": [
          "5514:3159",
          0
        ],
        "audio_latent": [
          "5514:6004",
          0
        ]
      },
      "class_type": "LTXVConcatAVLatent",
      "_meta": {
        "title": "Concat AV Latent"
      }
    },
    "5514:6001": {
      "inputs": {
        "start_index": [
          "5601",
          0
        ],
        "duration": [
          "5512",
          0
        ],
        "audio": [
          "5600",
          0
        ]
      },
      "class_type": "TrimAudioDuration",
      "_meta": {
        "title": "Trim Audio Duration"
      }
    },
    "5514:6002": {
      "inputs": {
        "audio": [
          "5514:6001",
          0
        ],
        "audio_vae": [
          "5575:5570",
          0
        ]
      },
      "class_type": "LTXVAudioVAEEncode",
      "_meta": {
        "title": "LTXV Audio VAE Encode"
      }
    },
    "5514:6003": {
      "inputs": {
        "value": 0,
        "width": 1024,
        "height": 1024
      },
      "class_type": "SolidMask",
      "_meta": {
        "title": "Create Solid Mask"
      }
    },
    "5514:6004": {
      "inputs": {
        "samples": [
          "5514:6002",
          0
        ],
        "mask": [
          "5514:6003",
          0
        ]
      },
      "class_type": "SetLatentNoiseMask",
      "_meta": {
        "title": "Freeze audio (no noise)"
      }
    },
    "5516:4832": {
      "inputs": {
        "noise_seed": "{{seed}}"
      },
      "class_type": "RandomNoise",
      "_meta": {
        "title": "RandomNoise"
      }
    },
    "5516:4828": {
      "inputs": {
        "cfg": 1,
        "model": [
          "5575:5569",
          0
        ],
        "positive": [
          "5014:5558",
          0
        ],
        "negative": [
          "5014:5560",
          0
        ]
      },
      "class_type": "CFGGuider",
      "_meta": {
        "title": "CFG Guider"
      }
    },
    "5516:4831": {
      "inputs": {
        "sampler_name": "euler_ancestral"
      },
      "class_type": "KSamplerSelect",
      "_meta": {
        "title": "KSamplerSelect"
      }
    },
    "5516:4984": {
      "inputs": {
        "sigmas": "1.0, 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875, 0.0"
      },
      "class_type": "ManualSigmas",
      "_meta": {
        "title": "ManualSigmas"
      }
    },
    "5516:4829": {
      "inputs": {
        "noise": [
          "5516:4832",
          0
        ],
        "guider": [
          "5516:4828",
          0
        ],
        "sampler": [
          "5516:4831",
          0
        ],
        "sigmas": [
          "5516:4984",
          0
        ],
        "latent_image": [
          "5514:4528",
          0
        ]
      },
      "class_type": "SamplerCustomAdvanced",
      "_meta": {
        "title": "SamplerCustomAdvanced"
      }
    },
    "5516:4845": {
      "inputs": {
        "av_latent": [
          "5516:4829",
          0
        ]
      },
      "class_type": "LTXVSeparateAVLatent",
      "_meta": {
        "title": "Separate AV Latent"
      }
    },
    "5517:4975": {
      "inputs": {
        "samples": [
          "5516:4845",
          0
        ],
        "upscale_model": [
          "5575:5577",
          0
        ],
        "vae": [
          "5575:5571",
          0
        ]
      },
      "class_type": "LTXVLatentUpsampler",
      "_meta": {
        "title": "LTXVLatentUpsampler"
      }
    },
    "5517:4970": {
      "inputs": {
        "strength": 1,
        "bypass": [
          "5014:5019",
          0
        ],
        "vae": [
          "5575:5571",
          0
        ],
        "image": [
          "5014:4990",
          0
        ],
        "latent": [
          "5517:4975",
          0
        ]
      },
      "class_type": "LTXVImgToVideoInplace",
      "_meta": {
        "title": "LTXVImgToVideoInplace"
      }
    },
    "5517:4969": {
      "inputs": {
        "video_latent": [
          "5517:4970",
          0
        ],
        "audio_latent": [
          "5517:6006",
          0
        ]
      },
      "class_type": "LTXVConcatAVLatent",
      "_meta": {
        "title": "Concat AV Latent"
      }
    },
    "5517:4985": {
      "inputs": {
        "sigmas": "0.909375, 0.725, 0.421875, 0.0"
      },
      "class_type": "ManualSigmas",
      "_meta": {
        "title": "ManualSigmas"
      }
    },
    "5517:4976": {
      "inputs": {
        "sampler_name": "euler"
      },
      "class_type": "KSamplerSelect",
      "_meta": {
        "title": "KSamplerSelect"
      }
    },
    "5517:4964": {
      "inputs": {
        "cfg": 1,
        "model": [
          "5575:5569",
          0
        ],
        "positive": [
          "5014:5558",
          0
        ],
        "negative": [
          "5014:5560",
          0
        ]
      },
      "class_type": "CFGGuider",
      "_meta": {
        "title": "CFG Guider"
      }
    },
    "5517:4967": {
      "inputs": {
        "noise_seed": "{{seed}}"
      },
      "class_type": "RandomNoise",
      "_meta": {
        "title": "RandomNoise"
      }
    },
    "5517:4973": {
      "inputs": {
        "av_latent": [
          "5517:4971",
          0
        ]
      },
      "class_type": "LTXVSeparateAVLatent",
      "_meta": {
        "title": "Separate AV Latent"
      }
    },
    "5517:4971": {
      "inputs": {
        "noise": [
          "5517:4967",
          0
        ],
        "guider": [
          "5517:4964",
          0
        ],
        "sampler": [
          "5517:4976",
          0
        ],
        "sigmas": [
          "5517:4985",
          0
        ],
        "latent_image": [
          "5517:4969",
          0
        ]
      },
      "class_type": "SamplerCustomAdvanced",
      "_meta": {
        "title": "SamplerCustomAdvanced"
      }
    },
    "5517:6005": {
      "inputs": {
        "value": 0,
        "width": 1024,
        "height": 1024
      },
      "class_type": "SolidMask",
      "_meta": {
        "title": "Create Solid Mask"
      }
    },
    "5517:6006": {
      "inputs": {
        "samples": [
          "5514:6004",
          0
        ],
        "mask": [
          "5517:6005",
          0
        ]
      },
      "class_type": "SetLatentNoiseMask",
      "_meta": {
        "title": "Freeze audio (no noise)"
      }
    },
    "5518:4849": {
      "inputs": {
        "fps": [
          "5014:5017",
          0
        ],
        "bit_depth": 8,
        "color_space": "sRGB",
        "chroma_subsampling": "none",
        "codec": "none",
        "images": [
          "5518:5538",
          0
        ],
        "audio": [
          "5514:6001",
          0
        ]
      },
      "class_type": "CreateVideo",
      "_meta": {
        "title": "Create Video"
      }
    },
    "5518:5538": {
      "inputs": {
        "tile_size": 512,
        "overlap": 64,
        "temporal_size": 128,
        "temporal_overlap": 32,
        "samples": [
          "5517:4973",
          0
        ],
        "vae": [
          "5575:5571",
          0
        ]
      },
      "class_type": "VAEDecodeTiled",
      "_meta": {
        "title": "VAE Decode (Tiled)"
      }
    }
  };
}

let videoCache = null;
/** Built-in video workflows. Built once and never handed out for editing. */
function builtinVideoWorkflows() {
  if (!videoCache) videoCache = { audio: ltx25AudioDriven() };
  return videoCache;
}

/**
 * SeedVR2 3B: a finished clip rebuilt at {{scale}} times its size, in one sampling step. The graph of
 * ComfyUI's template "Video Upscale: SeedVR2 3B Int8" (nodes that are part of ComfyUI from 0.28 on):
 * the frames are enlarged plainly first, the model then restores them at that size, and the colours
 * are matched back to the clip. The latent is cut into pieces that fit the free memory of the graphics
 * card ("auto"), which overlap by two latent frames and are faded into each other, so a long clip does
 * not run out of memory. Frame rate and sound pass through. {{video}} is the clip in ComfyUI's input folder.
 */
function seedvr2Upscale() {
  const n = (class_type, inputs, title) => ({ inputs, class_type, _meta: { title } });
  return {
    1: n("LoadVideo", { file: "{{video}}" }, "Load Video"),
    2: n("GetVideoComponents", { video: ["1", 0] }, "Get Video Components"),
    3: n("ResizeImageMaskNode", { input: ["2", 0], resize_type: "scale by multiplier", "resize_type.multiplier": "{{scale}}", scale_method: "lanczos" }, "Resize Image/Mask"),
    4: n("SeedVR2Preprocess", { resized_images: ["3", 0] }, "SeedVR2 Preprocess"),
    5: n("VAELoader", { vae_name: "seedvr2_ema_vae_fp16.safetensors" }, "Load VAE"),
    6: n("VAEEncode", { pixels: ["4", 0], vae: ["5", 0] }, "VAE Encode"),
    7: n("UNETLoader", { unet_name: "seedvr2_3b_int8_convrot.safetensors", weight_dtype: "default" }, "Load Diffusion Model"),
    8: n("SeedVR2TemporalChunk", { latent: ["6", 0], temporal_overlap: 2, chunking_mode: "auto" }, "Split SeedVR2 Latent"),
    9: n("SeedVR2Conditioning", { model: ["7", 0], vae_conditioning: ["8", 0] }, "Apply SeedVR2 Conditioning"),
    10: n("KSampler", { model: ["7", 0], positive: ["9", 0], negative: ["9", 1], latent_image: ["8", 0], seed: "{{seed}}", steps: 1, cfg: 1, sampler_name: "euler", scheduler: "simple", denoise: 1 }, "KSampler"),
    11: n("SeedVR2TemporalMerge", { latents: ["10", 0], temporal_overlap: ["8", 1] }, "Merge SeedVR2 Latents"),
    12: n("VAEDecode", { samples: ["11", 0], vae: ["5", 0] }, "VAE Decode"),
    13: n("SeedVR2PostProcessing", { images: ["12", 0], original_resized_images: ["3", 0], color_correction_method: "lab" }, "SeedVR2 Post-processing"),
    14: n("CreateVideo", { images: ["13", 0], audio: ["2", 1], fps: ["2", 2] }, "Create Video"),
    15: n("SaveVideo", { video: ["14", 0], filename_prefix: "{{filename_prefix}}", format: "auto", "format.codec": "auto", codec: "auto" }, "Save Video"),
  };
}

/**
 * NVIDIA RTX Video Super Resolution: the upscaler of NVIDIA's video effects, run on the graphics card
 * in seconds per clip. It sharpens and cleans what is in the picture and invents nothing. The node
 * (RTXVideoSuperResolution) comes with the pack "ComfyUI Nvidia VFX Nodes", which is not part of
 * ComfyUI: lib/nodepacks.js installs it on request. The graph is the upscaling part of ComfyUI's
 * template "RTX Video Enhance". {{quality}} is the node's mode ("ULTRA", "HIGHBITRATE_ULTRA"...).
 */
function rtxUpscale() {
  const n = (class_type, inputs, title) => ({ inputs, class_type, _meta: { title } });
  return {
    1: n("LoadVideo", { file: "{{video}}" }, "Load Video"),
    2: n("GetVideoComponents", { video: ["1", 0] }, "Get Video Components"),
    3: n("RTXVideoSuperResolution", { images: ["2", 0], resize_type: "scale by multiplier", "resize_type.scale": "{{scale}}", quality: "{{quality}}", strength: 1, image_encoding: "8-bit RGB" }, "RTX Video Super Resolution"),
    4: n("CreateVideo", { images: ["3", 0], audio: ["2", 1], fps: ["2", 2] }, "Create Video"),
    5: n("SaveVideo", { video: ["4", 0], filename_prefix: "{{filename_prefix}}", format: "auto", "format.codec": "auto", codec: "auto" }, "Save Video"),
  };
}

/* The models that can upscale a finished clip. `node` is one the graph needs; `pack` the node pack that
 * brings it when it is not part of ComfyUI. */
const UPSCALE_MODELS = {
  "seedvr2-3b": {
    label: "SeedVR2 3B", short: "SeedVR2", since: "version 0.28", node: "SeedVR2Preprocess",
    about: "restores real detail and keeps it steady from frame to frame; slow; about 3.7 GB of model files",
    workflow: seedvr2Upscale,
  },
  "rtx-vsr": {
    label: "NVIDIA RTX Video", short: "RTX", node: "RTXVideoSuperResolution",
    about: "seconds per clip; sharpens and cleans what is there, invents nothing; needs NVIDIA's node pack",
    pack: { id: "comfyui_nvidia_rtx_nodes", name: "ComfyUI Nvidia VFX Nodes", repo: "https://github.com/Comfy-Org/ComfyUI_Nvidia_VFX_Nodes", needs: "an NVIDIA RTX graphics card and a PyTorch built for CUDA 13 (“cu130”) or newer" },
    workflow: rtxUpscale,
  },
};

const BUILTIN_VIDEO = {
  audio: "LTX 2.5 (22B distilled), image + audio to video: the voice track drives the animation",
  needs: "the LTX 2.5 model files of ComfyUI's LTX 2.5 audio-to-video template, and the ComfyUI-LTXVideo nodes",
};

/**
 * Built-in image workflows by job: { text, refs, plain }. `plain` is the reference workflow without
 * the prompt upsampler (the same object as `refs` when the upsampler is turned off).
 * Each is built once and never handed out for editing.
 */
/**
 * MiniMax-H3-Image (20B, CFG-distilled): the sampling part of ComfyUI's stock templates (6 steps,
 * CFG 1, euler / simple; the negative is a zeroed conditioning that is never read). One node takes
 * the request and the reference pictures, which the request calls <Picture 1>, <Picture 2>…, and
 * also makes the empty latent, at the size the plugin gives. The templates' own prompt enhancer (a
 * second text model) is left out: the plugin's text model already writes the full caption.
 * `slots` reference pictures; with none this is plain text to image.
 */
function miniMaxH3Image(slots = 0) {
  const wf = {
    1: { inputs: { unet_name: "minimax_h3_image_pruned_int8_convrot.safetensors", weight_dtype: "default" }, class_type: "UNETLoader", _meta: { title: "Load Diffusion Model (MiniMax-H3-Image)" } },
    2: { inputs: { clip_name: "qwen3vl_32b_minimax_h3_int8_convrot.safetensors", type: "minimax", device: "default" }, class_type: "CLIPLoader", _meta: { title: "Load CLIP" } },
    3: { inputs: { vae_name: "minimax_h3_image_vae_fp16.safetensors" }, class_type: "VAELoader", _meta: { title: "Load VAE" } },
    4: {
      inputs: { prompt: "{{prompt}}", width: "{{width}}", height: "{{height}}", clip: ["2", 0], vae: ["3", 0] },
      class_type: "MiniMaxH3ImageConditioning", _meta: { title: "MiniMax H3 Image Conditioning" },
    },
    5: { inputs: { conditioning: ["4", 0] }, class_type: "ConditioningZeroOut", _meta: { title: "ConditioningZeroOut" } },
    6: {
      inputs: { seed: "{{seed}}", steps: 6, cfg: 1, sampler_name: "euler", scheduler: "simple", denoise: 1, model: ["1", 0], positive: ["4", 0], negative: ["5", 0], latent_image: ["4", 1] },
      class_type: "KSampler", _meta: { title: "KSampler" },
    },
    7: { inputs: { samples: ["6", 0], vae: ["3", 0] }, class_type: "VAEDecode", _meta: { title: "VAE Decode" } },
    8: { inputs: { filename_prefix: "{{filename_prefix}}", images: ["7", 0] }, class_type: "SaveImage", _meta: { title: "Save Image" } },
  };
  for (let i = 1; i <= slots; i++) {
    const id = String(100 + i);
    wf[id] = { inputs: { image: `{{ref_image_${i}}}` }, class_type: "LoadImage", _meta: { title: `Reference image ${i} (<Picture ${i}>)` } };
    wf[4].inputs[`images.image_${i}`] = [id, 0];
  }
  return wf;
}

/**
 * The built-in image models, by the name they have in Settings (image.providers.comfyui.imageModel).
 *   refToken   how a request names reference N ({i} counts from 1); null = the configured refToken
 *   pixels     the picture area the model is made for: the configured size is scaled to it, keeping its shape
 *   sceneFirst the first reference sets the scene, so a picture of the place goes before the characters
 *   slots      how many reference pictures the built-in workflow takes
 */
const IMAGE_MODELS = {
  "flux3-klein": { label: "FLUX 3 Klein", short: "FLUX 3", about: "quick, 6 references", refToken: null, pixels: 0, sceneFirst: false, upsampler: true, slots: 6, template: "FLUX 3 Image Klein" },
  "minimax-h3-image": { label: "MiniMax-H3-Image", short: "MiniMax H3", about: "bigger and slower, 4 MP, 8 references", refToken: "<Picture {i}>", pixels: 2048 * 2048, sceneFirst: true, upsampler: false, slots: 8, template: "MiniMax-H3-Image" },
};
const DEFAULT_IMAGE_MODEL = "flux3-klein";
const imageModelId = (id) => (Object.prototype.hasOwnProperty.call(IMAGE_MODELS, id) ? id : DEFAULT_IMAGE_MODEL);

const cache = {};
/**
 * Built-in image workflows of a model (IMAGE_MODELS; an unknown name means the default):
 * { text, refs, plain, model }. `upsampler` only matters to a model that has one.
 */
function builtinImageWorkflows(upsampler = true, model) {
  const id = imageModelId(model);
  if (!IMAGE_MODELS[id].upsampler) {
    if (!cache[id]) { const refs = miniMaxH3Image(IMAGE_MODELS[id].slots); cache[id] = { text: miniMaxH3Image(0), refs, plain: refs, model: id }; }
    return cache[id];
  }
  const key = upsampler ? "on" : "off";
  if (!cache.plain) cache.plain = flux3KleinReferences(6, false);
  if (!cache[key]) cache[key] = { text: flux3KleinText(upsampler), refs: upsampler ? flux3KleinReferences(6, true) : cache.plain, plain: cache.plain, model: id };
  return cache[key];
}

const BUILTIN_IMAGE = {
  text: "FLUX 3 Klein, text to image (with the template's prompt upsampler)",
  refs: "FLUX 3 Klein with up to 6 reference images, named <ref_image_0>, <ref_image_1>… in the prompt (with the template's prompt upsampler, which looks at the references too)",
  textPlain: "FLUX 3 Klein, text to image (prompt upsampler off)",
  refsPlain: "FLUX 3 Klein with up to 6 reference images, named <ref_image_0>, <ref_image_1>… in the prompt (prompt upsampler off)",
  needs: "ComfyUI 0.44 or newer and the model files of the stock FLUX 3 Klein templates",
  /** What a model's built-in workflow is called: kind "text" or "refs". */
  of(model, kind, upsampler) {
    const id = imageModelId(model), m = IMAGE_MODELS[id];
    if (m.upsampler) return BUILTIN_IMAGE[`${kind}${upsampler ? "" : "Plain"}`];
    return kind === "text" ? `${m.label}, text to image` : `${m.label} with up to ${m.slots} reference images, named <Picture 1>, <Picture 2>… in the prompt`;
  },
  needsOf: (model) => (IMAGE_MODELS[imageModelId(model)].upsampler ? BUILTIN_IMAGE.needs : `a current ComfyUI and the model files of its “${IMAGE_MODELS[imageModelId(model)].template}” templates`),
};

/**
 * ACE-Step 1.5 XL, text to music: the graph of ComfyUI's stock templates.
 *   "turbo": the distilled model, 8 steps, no CFG (quick).
 *   "sft":   the full model, 50 steps at CFG 7: slower, the variant the project names for best quality.
 * Both use the same text encoders and VAE. {{prompt}} is the description of the music (genre,
 * instruments, mood), {{lyrics}} is "[Instrumental]" for a film score. Saved as FLAC; the plugin
 * turns it into WAV.
 */
function aceStepMusic(variant = "turbo") {
  const sft = variant === "sft";
  return {
    1: { inputs: { unet_name: sft ? "acestep_v1.5_xl_sft_bf16.safetensors" : "acestep_v1.5_xl_turbo_bf16.safetensors", weight_dtype: "default" }, class_type: "UNETLoader", _meta: { title: `Load Diffusion Model (ACE-Step 1.5 XL ${sft ? "SFT" : "Turbo"})` } },
    2: { inputs: { clip_name1: "qwen_0.6b_ace15.safetensors", clip_name2: "qwen_4b_ace15.safetensors", type: "ace", device: "default" }, class_type: "DualCLIPLoader", _meta: { title: "DualCLIPLoader" } },
    3: { inputs: { vae_name: "ace_1.5_vae.safetensors" }, class_type: "VAELoader", _meta: { title: "Load VAE" } },
    4: { inputs: { shift: 3, model: ["1", 0] }, class_type: "ModelSamplingAuraFlow", _meta: { title: "ModelSamplingAuraFlow" } },
    5: {
      inputs: {
        tags: "{{prompt}}", lyrics: "{{lyrics}}", seed: "{{seed}}", bpm: "{{bpm}}", duration: "{{duration}}",
        timesignature: "{{timesignature}}", language: "en", keyscale: "{{keyscale}}", generate_audio_codes: true,
        cfg_scale: 2, temperature: 0.85, top_p: 0.9, top_k: 0, min_p: 0, clip: ["2", 0],
      },
      class_type: "TextEncodeAceStepAudio1.5", _meta: { title: "Music description (ACE-Step 1.5)" },
    },
    6: { inputs: { conditioning: ["5", 0] }, class_type: "ConditioningZeroOut", _meta: { title: "ConditioningZeroOut" } },
    7: { inputs: { seconds: "{{duration}}", batch_size: 1 }, class_type: "EmptyAceStep1.5LatentAudio", _meta: { title: "Empty Ace Step 1.5 Latent Audio" } },
    8: {
      inputs: { seed: "{{seed}}", steps: sft ? 50 : 8, cfg: sft ? 7 : 1, sampler_name: "euler", scheduler: "simple", denoise: 1, model: ["4", 0], positive: ["5", 0], negative: ["6", 0], latent_image: ["7", 0] },
      class_type: "KSampler", _meta: { title: "KSampler" },
    },
    9: { inputs: { samples: ["8", 0], vae: ["3", 0] }, class_type: "VAEDecodeAudio", _meta: { title: "VAE Decode Audio" } },
    10: { inputs: { filename_prefix: "{{filename_prefix}}", audio: ["9", 0] }, class_type: "SaveAudio", _meta: { title: "Save Audio (FLAC)" } },
  };
}

/**
 * MiniMax Music 3, text to music: the graph of ComfyUI's stock template (30 steps, CFG 1.7), with the
 * plain VAE decode. The model is led by a caption in three parts (Global Metadata, Vocal Details,
 * Arrangement) and by lyrics whose section tags set the structure; for a film score the caption says
 * the piece is instrumental and the lyrics are the tag "[Instrumental]" alone. The model decides how
 * long the piece is, up to {{duration}}: the latent takes its length from the text encoder.
 */
function miniMaxMusic() {
  // Each part ends with the cue's own description, so nothing depends on how that description is punctuated.
  // {{score_kind}}, {{vocal_details}} and {{arrangement}} say whether it is an instrumental piece or a song (see providers.js).
  const caption = "Global Metadata: {{score_kind}}, {{bpm}} BPM, {{keyscale}}. Style and mood: {{prompt}}\n\n"
    + "Vocal Details: {{vocal_details}}\n\n"
    + "Arrangement: {{arrangement}} Instruments and how the piece develops: {{prompt}}";
  return {
    1: { inputs: { unet_name: "minimax_music3_dit_fp16.safetensors", weight_dtype: "default" }, class_type: "UNETLoader", _meta: { title: "Load Diffusion Model (MiniMax Music 3)" } },
    2: { inputs: { clip_name: "minimax_music3_text_encoder_pruned_int8_convrot.safetensors", type: "minimax", device: "default" }, class_type: "CLIPLoader", _meta: { title: "Load CLIP" } },
    3: { inputs: { vae_name: "minimax_music3_dav.safetensors" }, class_type: "VAELoader", _meta: { title: "Load VAE" } },
    5: {
      inputs: { caption, lyrics: "{{lyrics}}", seed: "{{seed}}", max_duration: "{{duration}}", cfg_scale: 1.7, top_k: 50, clip: ["2", 0] },
      class_type: "MiniMaxMusic3TextEncode", _meta: { title: "Music description (MiniMax Music 3)" },
    },
    6: { inputs: { conditioning: ["5", 0] }, class_type: "ConditioningZeroOut", _meta: { title: "ConditioningZeroOut" } },
    7: { inputs: { seconds: ["5", 1], batch_size: 1 }, class_type: "EmptyMiniMaxMusic3LatentAudio", _meta: { title: "Empty MiniMax Music3 Latent Audio" } },
    8: {
      inputs: { seed: "{{seed}}", steps: 30, cfg: 1.7, sampler_name: "euler", scheduler: "simple", denoise: 1, model: ["1", 0], positive: ["5", 0], negative: ["6", 0], latent_image: ["7", 0] },
      class_type: "KSampler", _meta: { title: "KSampler" },
    },
    9: { inputs: { samples: ["8", 0], vae: ["3", 0] }, class_type: "VAEDecodeAudio", _meta: { title: "VAE Decode Audio" } },
    10: { inputs: { filename_prefix: "{{filename_prefix}}", audio: ["9", 0] }, class_type: "SaveAudio", _meta: { title: "Save Audio (FLAC)" } },
  };
}

/** The built-in music models, by the name they have in Settings (score.providers.comfyui.musicModel). */
const MUSIC_MODELS = {
  "ace-step-turbo": { label: "ACE-Step 1.5 XL Turbo", short: "ACE Turbo", template: "ACE-Step 1.5XL Turbo", about: "quick: 8 steps", build: () => aceStepMusic("turbo") },
  "ace-step-sft": { label: "ACE-Step 1.5 XL SFT", short: "ACE SFT", template: "ACE-Step 1.5XL SFT", about: "best quality of the family: 50 steps, several times slower", build: () => aceStepMusic("sft") },
  "minimax-music-3": { label: "MiniMax Music 3", short: "MiniMax 3", template: "MiniMax Music 3", about: "newer (August 2026); it decides itself how long a piece is", ownLength: true, build: miniMaxMusic },
};
const DEFAULT_MUSIC_MODEL = "ace-step-turbo";
const musicModelId = (id) => (Object.prototype.hasOwnProperty.call(MUSIC_MODELS, id) ? id : DEFAULT_MUSIC_MODEL);

/**
 * Stable Audio 3 Medium, text to sound: the sampling part of ComfyUI's stock template (8 steps, no
 * CFG), for sound effects and ambience. The template's own prompt rewriter (a second text model) is
 * left out: the plugin's text model already writes these descriptions in the form the model expects.
 */
function stableAudioSound() {
  return {
    1: { inputs: { ckpt_name: "stable_audio_3_medium.safetensors" }, class_type: "CheckpointLoaderSimple", _meta: { title: "Load Checkpoint (Stable Audio 3 Medium)" } },
    2: { inputs: { clip_name: "t5gemma_b_b_ul2.safetensors", type: "stable_audio", device: "default" }, class_type: "CLIPLoader", _meta: { title: "Load CLIP" } },
    3: { inputs: { text: "{{prompt}}", clip: ["2", 0] }, class_type: "CLIPTextEncode", _meta: { title: "Sound description" } },
    4: { inputs: { text: "", clip: ["2", 0] }, class_type: "CLIPTextEncode", _meta: { title: "Negative (empty)" } },
    5: { inputs: { seconds: "{{duration}}", batch_size: 1 }, class_type: "EmptyLatentAudio", _meta: { title: "Empty Latent Audio" } },
    6: {
      inputs: { seed: "{{seed}}", steps: 8, cfg: 1, sampler_name: "lcm", scheduler: "simple", denoise: 1, model: ["1", 0], positive: ["3", 0], negative: ["4", 0], latent_image: ["5", 0] },
      class_type: "KSampler", _meta: { title: "KSampler" },
    },
    7: { inputs: { samples: ["6", 0], vae: ["1", 2] }, class_type: "VAEDecodeAudio", _meta: { title: "VAE Decode Audio" } },
    8: { inputs: { filename_prefix: "{{filename_prefix}}", audio: ["7", 0] }, class_type: "SaveAudio", _meta: { title: "Save Audio (FLAC)" } },
  };
}

const scoreCache = {};
let soundCache = null;
/**
 * Built-in score workflows by job: { music, sound, musicModel }, with the music workflow of the chosen
 * model (MUSIC_MODELS; an unknown name means the default). Built once and never handed out for editing.
 */
function builtinScoreWorkflows(model) {
  const id = musicModelId(model);
  if (!soundCache) soundCache = stableAudioSound();
  if (!scoreCache[id]) scoreCache[id] = { music: MUSIC_MODELS[id].build(), sound: soundCache, musicModel: id };
  return scoreCache[id];
}

const templateFiles = (name) => `the model files of ComfyUI's “${name}” template (in ComfyUI: Templates → Audio; opening it once offers the downloads)`;
const BUILTIN_SCORE = {
  music: `${MUSIC_MODELS[DEFAULT_MUSIC_MODEL].label}, text to music (instrumental)`,
  sound: "Stable Audio 3 Medium, text to sound (effects and ambience)",
  /** What the built-in music workflow of a model is called. */
  musicOf: (model) => `${MUSIC_MODELS[musicModelId(model)].label}, text to music (instrumental)`,
  needs: {
    music: templateFiles(MUSIC_MODELS[DEFAULT_MUSIC_MODEL].template),
    sound: templateFiles("Stable Audio 3 Medium"),
  },
  needsOf: (job, model) => (job === "music" ? templateFiles(MUSIC_MODELS[musicModelId(model)].template) : templateFiles("Stable Audio 3 Medium")),
};

module.exports = {
  flux3KleinText, flux3KleinReferences, miniMaxH3Image, builtinImageWorkflows, BUILTIN_IMAGE, IMAGE_MODELS, DEFAULT_IMAGE_MODEL, imageModelId, ltx25AudioDriven, builtinVideoWorkflows, BUILTIN_VIDEO,
  aceStepMusic, miniMaxMusic, stableAudioSound, builtinScoreWorkflows, BUILTIN_SCORE, MUSIC_MODELS, DEFAULT_MUSIC_MODEL, musicModelId,
  seedvr2Upscale, rtxUpscale, UPSCALE_MODELS,
};
