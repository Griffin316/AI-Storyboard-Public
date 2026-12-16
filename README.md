# AI Storyboard for Adobe Premiere Pro

A Premiere Pro plugin that takes a script to an edited video. It breaks the script into shots, generates the voices,
pictures, video and music, and builds the sequence on your timeline, where you can keep cutting by hand.

The goal is to take a traditional editing workflow and use current technology to raise throughput while keeping quality.

![The shot list and the assistant, with sample data](docs/img/panel.png)

*The panel with sample data, rendered by `npm run ui-preview`.*

## What's interesting about it

- **Local first, cloud by choice.** The language model (Ollama), images and video (ComfyUI), voices (Qwen3-TTS) and
  music can all run on your own PC. Gemini, Claude and OpenAI-compatible services are options in Settings.
- **Two graphics cards at once.** While one card renders a scene's video, the other makes the next scene's pictures and
  voices. Each job knows its card, so memory is only freed where it is needed.
- **Editing by chat.** An assistant uses the same actions as the buttons through tool calling. Costly steps wait for
  your approval.
- **Vision in the loop.** Log a problem once ("the owl has two heads") and later pictures are checked for it and corrected.
- **Runs from your phone.** The panel serves a phone page, so the PC does the heavy work while you steer from anywhere.
- **Your edit comes first.** Lock a cut and new takes are filled into your sequence in place. Clips the plugin didn't
  make are never touched.

## Phone access and safety

- Nothing is served until a phone is paired with a 6-digit code. The code lasts ten minutes and is withdrawn after five
  wrong tries.
- Each phone gets its own random key. The PC keeps only a hash of it.
- Only the story's pictures, audio and video, and films you've rendered, are served. API keys are never sent to the phone.
- It is plain HTTP, meant for a home network or a private one such as Tailscale. Don't open the port on a router.

## Where to look in the code

| File | What it does |
|---|---|
| `lib/pipeline.js` | Generation, takes and the timeline plan |
| `lib/agent.js`, `lib/assistant.js` | The assistant's loop and its tools |
| `lib/providers.js` | One interface over local and cloud models |
| `lib/qa.js` | Checking pictures with a model that can see |
| `cep/host.js` | Local services and graphics cards, through Node |
| `cep/remote.js` | The phone server: pairing, keys, file access |
| `cep/host.jsx`, `lib/premiere.js` | The two Premiere bridges (25.5 and older, 25.6 and newer) |
| `main.js` | The panel itself |

## Testing without Premiere

An AI coding agent can't open Premiere, so the tests run the whole panel against a simulated one.
`test/fake-extendscript.js` models projects, sequences, tracks and clips, and runs the bridge script as the old
JavaScript Premiere uses. Releases are then tried in the real program.

```
npm install
npm test             # 292 tests
npm run typecheck    # both bridges, against published Premiere API types
npm run package      # builds the installers into release/
npm run ui-preview   # screenshots every view (needs Playwright and Chromium)
```

## Install and use

Run `npm run package`, then follow the [user guide](docs/GUIDE.md#install). The guide covers every feature.

Generating locally needs an NVIDIA graphics card and several large model downloads, each under its own licence.

## Roadmap

**Podcast edition (in development).** A multicam version built on the same foundation. It syncs cameras and microphones
by sound, cuts to the active speaker, and produces vertical shorts from the finished episode.

## About the author

**Griffin Chesnik** is an AI engineer with a professional background in video production. He was a video editor at WHDH-TV
in Boston and a freelance producer of commercials, live events and motion graphics, then spent seven years in enterprise
IT consulting before moving into AI engineering.

Most recently, at PTC Therapeutics, he worked on a generative AI platform used by more than 1,000 people across 15
departments. His work there included model evaluation, usage analytics and AI image generation. He now runs WeGenIt LLC,
an applied AI practice.

AI Storyboard brings both careers together: an editor's judgment about what belongs in a cut, and an engineer's ability to
build the system that makes it. Griffin designed and directed the project, using Claude Code as his AI coding agent.

[Interactive resume](https://www.wegenit.com/hire-griffin) · [GitHub](https://github.com/Griffin316)

## Notes

This repository is a snapshot of an actively developed private codebase. Placeholder cards use glyphs rasterized from
[DejaVu Sans](https://dejavu-fonts.github.io/License.html).
