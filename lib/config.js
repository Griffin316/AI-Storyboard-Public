/* Default configuration. Everything here can be changed from the Settings tab
 * (form fields or the raw JSON editor). API keys are NOT stored here: each provider
 * names a secret (e.g. "GEMINI_API_KEY") that is kept in UXP secure storage. */

const { deepMerge, findPlaceholders } = require("./util.js");

const DEFAULT_CONFIG = {
  version: 1,

  tts: {
    provider: "gemini",
    providers: {
      gemini: {
        model: "gemini-3.8-flash-tts",
        defaultVoice: "Kore",
        // Optional text put before every line, e.g. "Read in a warm storybook tone:".
        stylePrefix: "",
        apiKeySecret: "GEMINI_API_KEY",
        sampleRate: 24000,
        // Model limits (8,192 input tokens). Lines longer than this are flagged for splitting.
        maxChars: 4000,
      },
      openai: {
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4o-mini-tts",
        defaultVoice: "marin",
        apiKeySecret: "OPENAI_API_KEY",
        maxChars: 4096,
      },
      elevenlabs: {
        baseUrl: "https://api.elevenlabs.io/v1",
        model: "eleven_v4", // most expressive. Others: eleven_multilingual_v2, eleven_flash_v2_5 (fast), eleven_v3
        defaultVoice: "", // a voice name from your library, or a voice ID
        apiKeySecret: "ELEVENLABS_API_KEY",
        sampleRate: 24000,
        audioTags: true, // v3/v4: send a line's delivery note as an audio tag, e.g. [whispers]
        maxChars: 5000,
      },
      cartesia: {
        baseUrl: "https://api.cartesia.ai",
        model: "sonic-3.6",
        defaultVoice: "", // a voice name from the library, or a voice ID
        language: "en",
        speed: 1, // 0.6 to 1.5
        sampleRate: 44100,
        apiKeySecret: "CARTESIA_API_KEY",
        version: "2026-08-14", // the API version header Cartesia asks for
        maxChars: 3000,
      },
      deepgram: {
        baseUrl: "https://api.deepgram.com/v1",
        defaultVoice: "aura-2-thalia-en", // the voice is the model name
        sampleRate: 24000,
        apiKeySecret: "DEEPGRAM_API_KEY",
        maxChars: 2000,
      },
      azure: {
        region: "eastus", // the region of your Speech resource
        defaultVoice: "en-US-AvaMultilingualNeural",
        style: "", // optional speaking style for every line, e.g. "cheerful" (styles differ per voice)
        apiKeySecret: "AZURE_SPEECH_KEY",
        maxChars: 3000,
      },
      // Qwen3-TTS on this computer, through the voice server that comes with the plugin (the plugin starts it).
      qwen: {
        baseUrl: "http://127.0.0.1:8017/v1",
        defaultVoice: "Ryan", // a preset speaker, or a description of the voice
        language: "English",
        // For voices given as a description (designed once from it, saved, then cloned for every line):
        // "expressive" = a line with a delivery note is acted out from description + note; up to `actedTries`
        // takes are made and the one most like the saved voice is kept, or the saved voice is used when none
        // reaches `likeness` (0-1: how alike the two voices must be). A line without a note is in the saved voice.
        // "consistent" = every line in the saved voice; delivery notes are not used.
        designedVoices: "expressive",
        actedTries: 3,
        likeness: 0.7,
        maxChars: 1500,
      },
      // Local servers on this computer (OpenAI-style /v1/audio/speech). No key.
      kokoro: { baseUrl: "http://localhost:8880/v1", model: "kokoro", defaultVoice: "af_heart", speed: 1, maxChars: 4000 },
      chatterbox: { baseUrl: "http://localhost:4123/v1", model: "", defaultVoice: "", exaggeration: 0.5, cfgWeight: 0.5, temperature: 0.8, maxChars: 3000 },
      orpheus: { baseUrl: "http://localhost:5005/v1", model: "orpheus", defaultVoice: "tara", speed: 1, maxChars: 2000 },
      comfyui: {
        // Paste/load an API-format workflow. Placeholders: {{text}} {{voice}} {{direction}} {{seed}} {{filename_prefix}}
        workflow: null,
        defaultVoice: "",
        maxChars: 2000,
      },
      http: {
        // Generic escape hatch for any TTS with an HTTP API.
        url: "https://example.com/tts",
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer {{secret:MY_TTS_KEY}}" },
        body: { text: "{{text}}", voice: "{{voice}}" },
        response: "binary", // "binary" | "json-base64"
        base64Path: "audio", // where the base64 audio sits in a JSON response
        format: "wav", // "wav" | "mp3" | "pcm16"
        sampleRate: 24000, // only used for pcm16
        defaultVoice: "",
        maxChars: 2000,
      },
    },
  },

  image: {
    provider: "gemini",
    aspectRatio: "16:9",
    // The look of every image: put first in each shot and sheet prompt. Change it for another look,
    // e.g. "Cinematic storybook illustration, painterly, soft light." or "Stylised 3D animation film still."
    stylePrompt: "Photorealistic live-action film photography: natural skin texture, real hair, fabric and materials, real-world cinematic lighting.",
    // What images should not look like. Empty = the model's own default (FLUX 3 Klein expects that).
    negativePrompt: "",
    // Before a shot's picture is made, the text model stages it: one paragraph saying where the camera
    // is, where everyone is in the frame, their poses and how big they are next to each other. It is
    // kept on the shot and can be edited there. false = send the script's own description.
    staging: true,
    // When a location's picture goes with a shot. "auto": only with shots that show the place (wide,
    // establishing); closer shots get the place in words, because its wide view otherwise decides the
    // framing and the size of the people. "always" | "never".
    locationRefs: "auto",
    // After the staging is written, the text model reads it again against each shot and rewrites the ones that
    // go against their shot (someone in the wrong place, a director's note not followed). false = no second look.
    stagingReview: true,
    // The model that writes the staging (and blocks the scenes): blank = the text model. A stronger model here
    // (e.g. a Gemini or Claude model) can be used for staging only, with a local text model for the rest.
    stagingProvider: "",
    stagingModel: "",
    // Every location is also drawn from its other sides, each made from its first picture so it is the same place:
    // "reverse" from the far end looking back at the entrance, "left" / "right" facing the side walls. A shot is
    // drawn against the side its camera faces (shot.view). false = one view of each place.
    locationAngles: true,
    locationViews: ["reverse", "left", "right"],
    // Before a scene is staged, the text model decides its blocking: where everyone is in the place, which way they
    // face and where they move. Each shot's staging (and the side its camera faces) follows it. false = no blocking.
    blocking: true,
    // Added to the negative prompt of pictures made with reference images. Empty on purpose: the
    // model's own templates send none, and extra terms here change what every picture is steered away from.
    refNegativePrompt: "",
    // Character and location references. Placeholders: {{name}} {{details}} {{style}}
    // Each is ONE view on purpose: a sheet of several views gets copied into shots as panels and
    // repeated figures. A character is a portrait (upright), a location one wide view.
    sheetAspectRatio: "16:9",
    characterSheetAspectRatio: "3:4",
    characterSheetPrompt:
      "{{style}} Portrait of {{name}} alone, standing and facing the camera, framed from head to knees. {{details}}. Relaxed neutral pose with the arms at the sides and a calm, neutral expression; the whole face and the outfit are clearly visible. Plain light-grey seamless backdrop, soft even studio lighting. One figure in one continuous frame, no text.",
    locationSheetPrompt:
      "{{style}} A single wide establishing view of {{name}}. {{details}}. One photograph taken from a corner or doorway, showing the whole place with its furniture and props in one continuous frame. No people, no text, not a collage and not split into panels.",
    // Another side of the place ({{view}}: from the far end, or facing a side wall): made with its first picture as a reference.
    locationViewSheetPrompt:
      "{{style}} {{name}} seen from another side: {{view}}. {{details}}. The same place with the same architecture, furniture, props, colours and light; what was out of view in the first picture is now in view. One photograph in one continuous frame. No people, no text, not a collage and not split into panels.",
    providers: {
      gemini: {
        model: "gemini-3.1-flash-image", // Nano Banana 2. Use "gemini-3-pro-image" for Nano Banana Pro.
        apiKeySecret: "GEMINI_API_KEY",
        useCharacterRefs: true, // send character/location sheets for what's in the shot
        usePreviousShot: false, // also send the previous shot's image for continuity
        sendAspectRatio: true,
        // Model limits: Nano Banana 2 takes up to 14 images per prompt, 7 MB each inline.
        maxRefImages: 14,
        maxRefMB: 7,
      },
      openai: {
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-image-1",
        size: "1536x1024",
        apiKeySecret: "OPENAI_API_KEY",
        maxRefImages: 0,
        maxRefMB: 0,
      },
      comfyui: {
        // Two workflows, chosen per image: `workflow` when nothing but text is sent, `refWorkflow` when
        // the shot sends reference images (design sheets, or pictures added to the shot).
        // null = the built-in FLUX 3 Klein workflow for that job (builtinWorkflows: false turns those off).
        // Placeholders: {{prompt}} {{negative_prompt}} {{seed}} {{width}} {{height}} {{filename_prefix}}
        // Reference images: {{ref_image_1}}, {{ref_image_2}}… in LoadImage nodes. The reference workflow's
        // slots set how many a shot can send; slots a shot doesn't use are removed before the run.
        workflow: null,
        refWorkflow: null,
        builtinWorkflows: true,
        // The built-in image model: "flux3-klein" (quick) or "minimax-h3-image" (a much bigger model: slower,
        // pictures of about 4 MP, about 49 GB of files). Changing it leaves the pictures you have alone:
        // a new take of a shot is made with the model chosen now.
        imageModel: "flux3-klein",
        // The built-in workflows first hand each request to FLUX 3 Klein's prompt upsampler: a small
        // model that rewrites it as the kind of caption the image model was trained on (for pictures
        // with references it looks at the references too). false = send requests as written.
        promptUpsampler: true,
        width: 1280,
        height: 704,
        useCharacterRefs: true,
        usePreviousShot: false,
        // How the prompt names reference N. {i} counts from 1, {i0} from 0. FLUX 3 Klein: <ref_image_{i0}>
        refToken: "<ref_image_{i0}>",
        maxRefMB: 0,
      },
    },
  },

  video: {
    provider: "comfyui",
    fps: 24,
    width: 1280,
    height: 704,
    frameRule: "8n+1", // LTX needs 8n+1 frames; use "" for no rounding
    // Video models often end a clip on a bad frame (a flash). This many frames are left off the end of every
    // clip on the timeline, and new clips are made that much longer, so no shot loses length. 0 = use every frame.
    trimEndFrames: 2,
    defaultDuration: 5,
    negativePrompt: "blurry, low quality, distorted, watermark, text",
    // "auto": voice-driven when a visible character speaks (the voice track drives the video), else from
    // the motion prompt only. "lipsync" = always voice-driven, "motion" = always prompt only.
    defaultMode: "auto",
    // A finished clip rebuilt at twice its size by a video restoration model in ComfyUI (SeedVR2), for a
    // sharper film on YouTube and large screens. Off by default: it takes time for every clip. With it on,
    // Make film upscales after the video step and new sequences are built at the larger size.
    // model: "seedvr2-3b" (part of ComfyUI; slow, adds detail) or "rtx-vsr" (NVIDIA RTX Video; seconds per clip,
    // needs the node pack "ComfyUI Nvidia VFX Nodes"). rtxQuality is that node's mode: "ULTRA", or
    // "HIGHBITRATE_ULTRA" for very clean sources.
    upscale: { enabled: false, scale: 2, model: "seedvr2-3b", rtxQuality: "ULTRA", timeoutSec: 3600 },
    providers: {
      comfyui: {
        // Two workflows, chosen per shot. `lipsyncWorkflow` is audio-driven (image + audio in): a shot
        // where a visible character speaks is rendered to its voice track. null = the built-in LTX 2.5
        // audio-to-video workflow (builtinWorkflows: false turns that off).
        // `workflow` is motion only (image in) and optional: without one, shots with nobody speaking
        // on screen go through the audio-driven workflow with a silent track.
        // Placeholders: {{image}} {{audio}} {{prompt}} {{negative_prompt}} {{seed}} {{width}} {{height}}
        //               {{half_width}} {{half_height}} {{frames}} {{fps}} {{duration}} {{filename_prefix}}
        workflow: null,
        lipsyncWorkflow: null,
        builtinWorkflows: true,
        timeoutSec: 1800,
        // Model limits. LTX-2.5 Pro tops out around 10 s per clip (Fast ~20 s); locally it depends
        // on VRAM. Shots needing more are flagged and can be split into extra shots.
        minSeconds: 2,
        maxSeconds: 10,
        sizeMultiple: 32, // width/height must be multiples of this
      },
    },
  },

  // The score: music, ambience and sound effects. The text model "spots" the film (decides where
  // music plays and which sounds each shot needs); each cue is then generated and mixed under the dialogue.
  score: {
    provider: "comfyui",
    // Levels, in dB below full scale: where the loudest peak of each kind of cue ends up on the timeline.
    musicLevel: -12,
    ambienceLevel: -24,
    effectsLevel: -8,
    duckMusic: 9, // dB the music drops by while somebody speaks (0 = no ducking)
    duckSong: 24, // dB a song (music with words) drops by while somebody speaks: far enough that its words are never heard under a line
    autoMix: true, // after spotting (and when you add your own music) the text model sets levels, volume moves and how songs' vocals play
    duckVocals: 60, // dB a split song's vocals drop by while somebody speaks ("vocals between the lines"): gone, the instrumental goes on
    musicFadeIn: 0.5, // seconds
    musicFadeOut: 2.5,
    // Music follows its own beat. fitTempo: the tempo asked for is moved (by a tenth at most) so that
    // a cue's hits and the change to the next cue fall on beats. beatSync: every take's beat is
    // measured, and the take is placed so that a change comes on a downbeat and hits on a beat.
    // maxStretch: percent a take may be played faster or slower to get there (1% moves the pitch
    // by a sixth of a semitone; 0 = never).
    fitTempo: true,
    beatSync: true,
    maxStretch: 1.5,
    providers: {
      comfyui: {
        // Two workflows, chosen per cue: `musicWorkflow` for music, `soundWorkflow` for ambience and
        // effects. null = the built-in one (ACE-Step 1.5 XL Turbo / Stable Audio 3 Medium;
        // builtinWorkflows: false turns those off).
        // Placeholders: {{prompt}} {{duration}} {{seed}} {{filename_prefix}}, and for music models that
        // take them {{lyrics}} {{bpm}} {{keyscale}} {{timesignature}}
        musicWorkflow: null,
        soundWorkflow: null,
        builtinWorkflows: true,
        // The built-in music model: "ace-step-turbo" (quick), "ace-step-sft" (the same family at its best
        // quality, several times slower) or "minimax-music-3" (newer; decides itself how long a piece is).
        // Changing it leaves the music you have alone: + Take on a cue makes a take with the new model.
        musicModel: "ace-step-turbo",
        timeoutSec: 1200,
        // How long one generated piece can be. Music longer than its shots is faded out; ambience
        // shorter than its shots is looped.
        minMusicSeconds: 10,
        maxMusicSeconds: 240,
        maxAmbienceSeconds: 40,
        maxEffectSeconds: 12,
        lengthInPrompt: true, // end sound descriptions with "Length: N seconds", as Stable Audio expects
      },
    },
  },

  llm: {
    provider: "gemini",
    providers: {
      gemini: { model: "gemini-flash-latest", apiKeySecret: "GEMINI_API_KEY" },
      // Claude, through Anthropic's API. Other models: claude-sonnet-5-5 (faster, cheaper), claude-haiku-5-5, claude-fable-5-2.
      anthropic: {
        model: "claude-opus-5-5",
        apiKeySecret: "ANTHROPIC_API_KEY",
        effort: "medium", // low | medium | high | xhigh | max: how hard the model works on each request
        maxTokens: 16000, // longest reply; raise it if a long script's breakdown gets cut off
        fallbacks: true, // if a safety check declines a request, let the API retry it on the model Anthropic recommends
        baseUrl: "https://api.anthropic.com",
      },
      // A model running on this computer through Ollama (no API key). Use one with the "tools" badge on ollama.com.
      ollama: {
        model: "qwen4:35b-a3b", // Qwen 4 (37 GB): with ComfyUI on the same card, the two take turns in its memory
        fallbackModel: "", // answers while "model" is not on this computer yet (it is being downloaded)
        autoDownload: true, // download "model" by itself when Ollama does not have it
        baseUrl: "http://localhost:11434",
        contextLength: 16384, // tokens: the smallest context; Ollama's own default (4096) is too small for the assistant
        // The context grows by itself with what is asked (a long conversation, pictures), up to this, and stays
        // grown (each change makes Ollama load the model again). A size the graphics card cannot hold is not used again.
        maxContextLength: 131072,
        keepAlive: "5m", // how long the model stays in GPU memory after a request
        think: "default", // default | off | on | low | medium | high | xhigh (levels depend on the model; Qwen 4: off, low, high, xhigh)
        unloadBeforeRender: true, // free the GPU memory before a ComfyUI render (image, video, score)
        freeComfyBeforeLoad: true, // have an idle ComfyUI unload its models before this one is loaded, so it fits on the card
      },
      // Any OpenAI-compatible endpoint (OpenAI, LM Studio, OpenRouter...).
      openai: { baseUrl: "https://api.openai.com/v1", model: "gpt-4.1-mini", apiKeySecret: "OPENAI_API_KEY" },
    },
  },

  // The "Tell the assistant…" command bar. Uses the llm provider above (anthropic, gemini, ollama or openai-compatible).
  assistant: {
    autoApprove: false, // true = generation and Premiere syncs run without asking
    maxSteps: 15, // tool calls per command
  },

  comfyui: {
    baseUrl: "http://127.0.0.1:8188",
    autoDownloadModels: true, // a model file a built-in workflow needs and ComfyUI does not have is downloaded into ComfyUI's models folder
    modelsDir: "", // ComfyUI's "models" folder; empty = ask ComfyUI (works when it runs on this computer)
    pollMs: 1500,
    // A second ComfyUI on the second graphics card (Settings, Graphics cards): it draws the pictures while the first renders video.
    second: {
      baseUrl: "http://127.0.0.1:8189",
      autoStart: true, // started like the first one (its own folders for what it writes), on the card for pictures
      folder: "", // ComfyUI's folder (the one with main.py), when the first one does not say where it is
      python: "", // the Python to start it with; empty = the one the first ComfyUI uses
    },
  },

  // The graphics cards of this PC (by their ID) and which one does which work. Empty with one card: everything shares it.
  // Set up by itself the first time two NVIDIA cards are found: the larger one renders video, the other draws pictures and voices.
  gpus: { setup: "", main: "", second: "", images: "", voices: "", separator: "", llm: "", cards: [] },

  ui: {
    thumbnails: "file", // "file" (file: URLs, light on memory) | "data" (embedded, if file URLs don't show) | "off"
    nativeMenus: true, // right-click menus use the host's native popup when available
    inlinePlayer: false, // experimental: play the selected video take inside the panel
    shotList: "shot", // the Shots tab lists "shot" by shot, or grouped by "scene"
    activityView: "activity", // the Activity tab opens on the "activity" page, or on the plain "log"
  },

  // Make film works through "steps" (the whole film, one step at a time: fewest model loads), or finishes
  // one "scene" or one "shot" (voices, reference pictures, images, video) before it starts the next.
  film: { order: "steps" },

  // Updates (Settings → Updates): the plugin's releases are read from this folder of this GitHub repository,
  // with a read-only GitHub key of your own (kept with the API keys under `tokenName`). autoCheck looks
  // once when Premiere starts (at most every few hours) and says when there is a newer version.
  // Issues and the check after generation: the issues logged on shots are looked for in every new picture they
  // concern, by a model that can see (`provider` / `model`: blank = the text model). A picture that shows one is
  // corrected, up to `maxFixes` times: "edit" sends the picture with an edit description of the change, "redraw"
  // draws the shot anew; "auto" edits when the image model takes reference pictures. `always`: the issues logged
  // for every film.
  qa: { enabled: true, maxFixes: 2, fixMode: "auto", provider: "", model: "", always: [] },

  // Phone remote (CEP extension only): a page for a phone on the same network, or on Tailscale, to talk to the
  // assistant, follow the jobs, press Make film and watch the videos. A phone pairs once with a 6-digit code;
  // the paired phones are kept with the API keys under `phonesName`. `port`: where the page is served.
  remote: { enabled: false, port: 8765, phonesName: "REMOTE_PHONES" },
  // Splitting songs into vocals and instrumental (UVR's models through audio-separator, on this PC; the extension for Premiere 25.5 and older).
  // model: the separator's model file; auto: a new take of a cue whose vocals are set to "off" or "between the lines" is split as well.
  stems: { model: "model_bs_roformer_ep_317_sdr_12.9755.ckpt", auto: true },

  update: { repo: "Griffin316/AI-Storyboard-Public", branch: "main", folder: "release", tokenName: "GITHUB_UPDATE_TOKEN", autoCheck: true, lastCheck: 0 },

  // Ideas (Script tab): the length a proposed film has, and what YouTube is asked about first. `region` is
  // the country whose most popular videos are read (through the channel connected on the Publish tab);
  // `useSearches` also asks YouTube's search box what people type about your topic.
  // `category`: the YouTube category whose chart is read ("" = the category uploads go in, "0" = all).
  ideas: { seconds: 60, region: "US", category: "", usePopular: true, useSearches: true },

  concurrency: { tts: 3, image: 2, video: 1, score: 1 },

  // Network: retries for rate limits / overloads / dropped connections (exponential backoff).
  retry: { retries: 4, baseMs: 1500 },

  premiere: {
    followProject: true, // show the story that belongs to the Premiere project that is open, and start a new one for a new project
    binName: "AI Storyboard",
    sequenceName: "AI Storyboard",
    videoTrack: 0, // 0-based: V1
    videoAudioTrack: 0, // where generated video's own audio lands (A1)
    dialogueTrack: 1, // TTS lines go to A2
    musicTrack: 2, // the score's music goes to A3
    soundTrack: 3, // ambience and sound effects go to A4 (they share the music's track when the sequence has no A4)
    leadIn: 0.25, // seconds before the first line in a shot
    lineGap: 0.2, // seconds between lines
    tail: 0.4, // seconds after the last line
    addMarkers: true,
    holdStill: true, // if a video is shorter than its shot, hold the still for the rest
    muteVideoAudio: true, // mute the track that carries the generated videos' own audio (dialogue stays on its track)
    sequenceWidth: 0, // 0 = same as video width/height
    sequenceHeight: 0,
    scaleToFrame: true, // scale stills/video to the sequence frame
  },
  publish: {
    render: {
      size: "2160", // which of Premiere's export presets renders the film: "2160" (4K), "1080" or "source" (the sequence's own size)
      preset: "", // the path of an export preset file (.epr) of your own; empty = Premiere's own preset for the size above
      intro: [], // video files that are put before the film when it is rendered (a stinger, a channel intro), in this order
    },
    youtube: {
      clientId: "", // the OAuth client of your own Google Cloud project, of type "TVs and Limited Input devices"
      clientSecretName: "YOUTUBE_CLIENT_SECRET", // the names under which the client secret and the sign-in are kept with the API keys
      tokenName: "YOUTUBE_REFRESH_TOKEN",
      channel: null, // { id, title } of the channel that is connected
      privacy: "private", // "private" | "unlisted" | "public"
      categoryId: "1", // YouTube's category: 1 Film & Animation, 23 Comedy, 24 Entertainment...
      synthetic: true, // tell YouTube the video holds realistic content made with AI
      madeForKids: false,
      notifySubscribers: false,
    },
  },
};

/* Defaults of earlier versions that were replaced. A saved config still holding one of these, word
 * for word, was never edited by the user, so it moves on to the current default. */
const SUPERSEDED = {
  "image.stylePrompt": ["Cinematic storybook illustration, consistent character design."],
  "image.characterSheetPrompt": ["{{style}} Reference sheet of {{name}}, one image in two rows. {{details}}. Top row: four full-body views of {{name}} standing in a relaxed neutral pose, seen from the front, three-quarter, side and back. Bottom row: four head-and-shoulders close-ups of {{name}} with different expressions: neutral, smiling, angry, surprised. The same individual in every view: identical face, hair, build, outfit and colours. Plain light-grey seamless backdrop, soft even studio lighting, no text or labels.", "Character design reference sheet for {{name}}. {{details}}. Full-body turnaround on one sheet: front, three-quarter, side and back views, plus a row of four head close-ups with expressions (neutral, happy, angry, surprised). Same character, identical proportions, outfit and colours in every view. Plain light-grey background, even studio lighting, no text or labels. Style: {{style}}"],
  "image.refNegativePrompt": ["collage, split screen, multiple panels, comic strip, storyboard, grid of pictures, picture in picture, reference sheet, character turnaround, borders, the same person twice, duplicated furniture, the same object twice", "collage, split screen, multiple panels, comic strip, storyboard, grid of pictures, picture in picture, reference sheet, character turnaround, borders, the same person twice"],
  "image.locationSheetPrompt": ["{{style}} Reference sheet of the location {{name}}, one image in several panels. {{details}}. One wide establishing view on top; below it, two alternate angles and one detail close-up of the same place. The same architecture, props, colours and lighting in every panel. No people, no text or labels.", "Location design reference sheet for {{name}}. {{details}}. One wide establishing view on top, with two alternate angles and a detail close-up below. Same place, consistent architecture, props, palette and lighting in every panel. No people, no text or labels. Style: {{style}}"],
};

/* The Ollama models earlier versions set, newest last. A saved config still on one of them moves to the
 * current model, once: the id is noted in config.moved, so a model the user sets back by hand stays.
 * The old model stays as fallbackModel: it answers until the new one has been downloaded. */
const MODEL_MOVES = [{ id: "ollama-qwen4", from: ["qwen3.8:27b"] }];

function mergeConfig(saved) {
  // Deep-copy the defaults so edits to a live config never leak back into DEFAULT_CONFIG.
  const config = deepMerge(JSON.parse(JSON.stringify(DEFAULT_CONFIG)), saved || {});
  const moved = new Set(Array.isArray(saved && saved.moved) ? saved.moved : []);
  const ollama = config.llm.providers.ollama;
  for (const move of MODEL_MOVES) {
    if (saved && !moved.has(move.id) && move.from.includes(ollama.model)) {
      if (!String(ollama.fallbackModel || "").trim()) ollama.fallbackModel = ollama.model;
      ollama.model = DEFAULT_CONFIG.llm.providers.ollama.model;
    }
    moved.add(move.id);
  }
  config.moved = [...moved];
  for (const [path, old] of Object.entries(SUPERSEDED)) {
    const [a, b] = path.split(".");
    if (old.includes(config[a][b])) config[a][b] = DEFAULT_CONFIG[a][b];
  }
  return config;
}

/** Active provider's settings for a kind, e.g. limits.maxRefImages. */
function providerCfg(config, kind) {
  return config[kind]?.providers?.[config[kind]?.provider] || {};
}

/** Every secret name the current config refers to (apiKeySecret fields and {{secret:NAME}}). */
function secretNames(config) {
  const names = new Set();
  const walk = (v) => {
    if (!v || typeof v !== "object") return;
    for (const [k, val] of Object.entries(v)) {
      if (k === "apiKeySecret" && typeof val === "string" && val) names.add(val);
      else if (!/workflow$/i.test(k)) walk(val);
    }
  };
  walk(config);
  for (const p of findPlaceholders(config.tts?.providers?.http || {})) {
    if (p.startsWith("secret:")) names.add(p.slice(7));
  }
  return [...names].sort();
}

/** The secret names the providers that are selected right now need. */
function activeSecretNames(config) {
  const names = new Set();
  for (const kind of ["tts", "image", "video", "llm"]) {
    const cfg = providerCfg(config, kind);
    if (cfg.apiKeySecret) names.add(cfg.apiKeySecret);
  }
  if (config.tts?.provider === "http") for (const p of findPlaceholders(config.tts.providers.http || {})) if (p.startsWith("secret:")) names.add(p.slice(7));
  return [...names].sort();
}

module.exports = { DEFAULT_CONFIG, mergeConfig, secretNames, activeSecretNames, providerCfg };
