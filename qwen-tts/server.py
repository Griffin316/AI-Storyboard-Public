#!/usr/bin/env python3
"""Qwen3-TTS voice server for the AI Storyboard Premiere plugin.

A small local HTTP server around the official `qwen-tts` package. It speaks the same
`/v1/audio/speech` route as OpenAI-style speech servers, plus two things the plugin relies on:

  * a voice can be a preset speaker ("Ryan") or a written description of a voice
    ("a ten-year-old American boy, soft and a little shy");
  * a described voice is designed once, saved, and then cloned for every later line, so a
    character sounds the same throughout and after a restart.

Nothing leaves this computer. The server listens on 127.0.0.1 only unless --host says otherwise.

    python server.py                 start serving on http://127.0.0.1:8017
    python server.py --download      fetch the models now (about 13 GB) and exit

Routes
    GET  /health                     {"ok": true, "device": "cuda:0", "loaded": [...]}
    GET  /v1/audio/voices            preset speakers and the voices designed so far
    POST /v1/audio/speech            JSON in, WAV out (see `Engine.speak`)
    POST /v1/unload                  free the GPU memory (models load again on the next line)
    POST /v1/exit                    stop the server (the plugin starts it again, e.g. on another graphics card)
"""

import argparse
import hashlib
import io
import json
import os
import sys
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

VERSION = "1.0"

MODELS = {
    "custom": "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice",  # preset speakers, follows delivery instructions
    "design": "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign",  # makes a voice from a description, follows instructions
    "base": "Qwen/Qwen3-TTS-12Hz-1.7B-Base",  # clones a voice from a reference clip (no instructions)
}

# The speakers of the CustomVoice model, as its documentation describes them.
PRESETS = {
    "Ryan": "English · dynamic male voice with strong rhythmic drive",
    "Aiden": "English · sunny American male voice with a clear midrange",
    "Vivian": "Chinese · bright, slightly edgy young female voice",
    "Serena": "Chinese · warm, gentle young female voice",
    "Uncle_Fu": "Chinese · seasoned male voice with a low, mellow timbre",
    "Dylan": "Chinese (Beijing) · youthful male voice with a clear, natural timbre",
    "Eric": "Chinese (Sichuan) · lively male voice with a slightly husky brightness",
    "Ono_Anna": "Japanese · playful female voice with a light, nimble timbre",
    "Sohee": "Korean · warm female voice with rich emotion",
}

# What a designed voice says in its reference clip. Plain and neutral, long enough to clone from.
REFERENCE_TEXT = (
    "Hello there. I wanted to tell you something before we go any further. "
    "It has been a long day, and there is still so much left to do, but I think we will be fine."
)


def log(message):
    print(f"[{time.strftime('%H:%M:%S')}] {message}", flush=True)


class UserError(Exception):
    """Something wrong with the request; reported to the caller as HTTP 400."""


class Engine:
    """Loads the models when they are first needed and turns one line of text into audio."""

    def __init__(self, data_dir, max_loaded=3, device=None):
        self.data_dir = data_dir
        self.voice_dir = os.path.join(data_dir, "voices")
        os.makedirs(self.voice_dir, exist_ok=True)
        self.max_loaded = max(1, int(max_loaded))
        self.device = device
        self.models = {}  # kind -> model, in the order they were last used
        self.prompts = {}  # voice key -> clone prompt built from its reference clip
        self.lock = threading.Lock()  # one generation at a time
        self.last_used = time.time()
        self._torch = None

    # ---- models -------------------------------------------------------------------------------

    def torch(self):
        if self._torch is None:
            import torch

            self._torch = torch
            if self.device is None:
                self.device = "cuda:0" if torch.cuda.is_available() else "cpu"
            log(f"torch {torch.__version__} on {self.device}")
        return self._torch

    def model(self, kind):
        torch = self.torch()
        if kind in self.models:
            self.models[kind] = self.models.pop(kind)  # move to the end: most recently used
            return self.models[kind]
        while len(self.models) >= self.max_loaded:
            oldest = next(iter(self.models))
            log(f"unloading {oldest} to make room")
            del self.models[oldest]
            self._free()
        from qwen_tts import Qwen3TTSModel

        started = time.time()
        log(f"loading {MODELS[kind]} …")
        options = {"device_map": self.device, "dtype": torch.bfloat16 if self.device.startswith("cuda") else torch.float32}
        try:
            import flash_attn  # noqa: F401  (optional, faster on GPUs that support it)

            if self.device.startswith("cuda"):
                options["attn_implementation"] = "flash_attention_2"
        except Exception:
            pass
        self.models[kind] = Qwen3TTSModel.from_pretrained(local_copy(MODELS[kind]), **options)
        log(f"loaded {kind} in {time.time() - started:.0f}s")
        return self.models[kind]

    def _free(self):
        import gc

        gc.collect()
        torch = self._torch
        if torch is not None and torch.cuda.is_available():
            torch.cuda.empty_cache()

    def unload(self):
        with self.lock:
            names = list(self.models)
            self.models.clear()
            self.prompts.clear()
            self._free()
        if names:
            log(f"unloaded {', '.join(names)}")
        return names

    # ---- voices -------------------------------------------------------------------------------

    @staticmethod
    def preset(voice):
        wanted = voice.strip().lower().replace(" ", "_")
        for name in PRESETS:
            if name.lower() == wanted:
                return name
        return None

    @staticmethod
    def voice_key(description):
        return hashlib.sha1(" ".join(description.lower().split()).encode("utf-8")).hexdigest()[:16]

    def designed_voices(self):
        out = []
        for name in sorted(os.listdir(self.voice_dir)):
            if name.endswith(".json"):
                try:
                    with open(os.path.join(self.voice_dir, name), encoding="utf-8") as f:
                        out.append(json.load(f))
                except Exception:
                    pass
        return out

    def _seed(self, seed):
        torch = self.torch()
        torch.manual_seed(int(seed) % (2**31))
        if torch.cuda.is_available():
            torch.cuda.manual_seed_all(int(seed) % (2**31))

    def reference(self, description, language):
        """The clip a described voice is cloned from. Made once per description, then kept on disk."""
        key = self.voice_key(description)
        wav_path = os.path.join(self.voice_dir, key + ".wav")
        if not os.path.exists(wav_path):
            log(f"designing a new voice: {description[:80]}")
            self._seed(int(key[:8], 16))  # the same description gives the same voice again
            wavs, rate = self.model("design").generate_voice_design(text=REFERENCE_TEXT, language=language, instruct=description)
            write_wav(wav_path, wavs[0], rate)
            with open(os.path.join(self.voice_dir, key + ".json"), "w", encoding="utf-8") as f:
                json.dump({"key": key, "description": description, "language": language, "created": time.strftime("%Y-%m-%d %H:%M:%S")}, f, ensure_ascii=False, indent=2)
        return key, wav_path

    def clone_prompt(self, description, language):
        key, wav_path = self.reference(description, language)
        if key not in self.prompts:
            self.prompts[key] = self.model("base").create_voice_clone_prompt(ref_audio=wav_path, ref_text=REFERENCE_TEXT, x_vector_only_mode=False)
        return self.prompts[key]

    def fingerprint(self, samples, rate):
        """The speaker embedding of a clip (who it sounds like), from the clone model's speaker encoder."""
        items = self.model("base").create_voice_clone_prompt(ref_audio=(samples, rate), x_vector_only_mode=True)
        return items[0].ref_spk_embedding

    def likeness(self, a, b):
        """How alike two voices are: the cosine of their speaker embeddings (1 = the same voice)."""
        torch = self.torch()
        a = a.float().flatten().to("cpu")
        b = b.float().flatten().to("cpu")
        return float(torch.nn.functional.cosine_similarity(a, b, dim=0))

    def acted(self, text, voice, instructions, language, seed, tries, enough):
        """A line acted out from description + delivery note, as like the character's saved voice as it can be.

        Up to `tries` takes are designed (each from its own seed); each is compared with the saved voice, and
        the closest is kept. When none comes up to `enough`, the line is said in the saved voice instead: the
        character sounding like themself comes before the acting. Returns (samples, rate, how).
        """
        prompt = self.clone_prompt(voice, language)
        target = prompt[0].ref_spk_embedding
        direction = voice.rstrip(". ") + ". " + instructions
        base = int(self.voice_key(voice)[:8], 16) if seed is None else int(seed)
        best = None
        scores = []
        for i in range(max(1, tries)):
            self._seed(base + i * 7919)
            wavs, rate = self.model("design").generate_voice_design(text=text, language=language, instruct=direction)
            try:
                score = self.likeness(self.fingerprint(wavs[0], rate), target)
            except Exception as e:  # no speaker encoder: keep the take as it is
                log(f"likeness not measured ({type(e).__name__}: {e})")
                return wavs[0], rate, "acted (likeness not measured)"
            scores.append(score)
            if best is None or score > best[0]:
                best = (score, wavs[0], rate)
            if score >= enough + 0.08:
                break  # clearly them: no need for another try
        listed = ", ".join(f"{x:.2f}" for x in scores)
        if best[0] >= enough:
            return best[1], best[2], f"acted, likeness {best[0]:.2f} (tries {listed})"
        wavs, rate = self.model("base").generate_voice_clone(text=text, language=language, voice_clone_prompt=prompt)
        return wavs[0], rate, f"saved voice: the acted takes were not like them (likeness {listed}, needs {enough:.2f})"

    # ---- speech -------------------------------------------------------------------------------

    def speak(self, text, voice="", instructions="", language="English", mode="auto", seed=None, tries=3, likeness=0.7):
        """One line of speech. Returns (samples, sample_rate, how).

        voice         a preset speaker name, or a description of the voice wanted
        instructions  how to say the line ("whispering, frightened"); optional
        mode          for described voices only:
                        consistent  always the saved voice; instructions are not used
                        expressive  a line with instructions is acted out (designed from description +
                                    instructions, up to `tries` takes) and the take most like the saved voice is
                                    kept, or the saved voice when none reaches `likeness`; a line without
                                    instructions is in the saved voice
                        auto        the same as expressive (the name earlier versions used)
        """
        text = (text or "").strip()
        if not text:
            raise UserError("input is empty")
        voice = (voice or "").strip() or "Ryan"
        instructions = (instructions or "").strip()
        language = (language or "English").strip() or "English"
        if mode not in ("auto", "consistent", "expressive"):
            raise UserError('mode must be "auto", "consistent" or "expressive"')
        with self.lock:
            self.last_used = time.time()
            started = time.time()
            speaker = self.preset(voice)
            if speaker:
                if seed is not None:
                    self._seed(seed)
                wavs, rate = self.model("custom").generate_custom_voice(text=text, speaker=speaker, language=language, instruct=instructions or None)
                how = f"preset {speaker}" + (" with instructions" if instructions else "")
            elif mode in ("expressive", "auto") and instructions:
                samples, rate, how = self.acted(text, voice, instructions, language, seed, int(tries or 3), float(likeness or 0.7))
                wavs = [samples]
            else:
                prompt = self.clone_prompt(voice, language)
                if seed is not None:
                    self._seed(seed)
                wavs, rate = self.model("base").generate_voice_clone(text=text, language=language, voice_clone_prompt=prompt)
                how = "saved voice"
            self.last_used = time.time()
            samples = wavs[0]
            log(f"{how}: {len(samples) / rate:.1f}s of audio in {time.time() - started:.1f}s · {text[:60]}")
            return samples, rate, how


def local_copy(repo):
    """The folder a model was downloaded to, so loading it needs no internet. Falls back to the
    repository name, which makes the library download it."""
    try:
        from huggingface_hub import snapshot_download

        return snapshot_download(repo, local_files_only=True)
    except Exception:
        log(f"{repo} is not on this computer yet: downloading (about 4.5 GB) …")
        return repo


def write_wav(target, samples, rate):
    """16-bit mono WAV from float samples in [-1, 1]. `target` is a path or a file object."""
    import numpy as np

    data = np.asarray(samples, dtype=np.float32).reshape(-1)
    pcm = (np.clip(data, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
    with wave.open(target, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(int(rate))
        w.writeframes(pcm)


def make_handler(engine):
    class Handler(BaseHTTPRequestHandler):
        server_version = "QwenTTS/" + VERSION

        def log_message(self, *args):  # the engine logs what matters
            pass

        def reply(self, status, body, content_type="application/json"):
            if not isinstance(body, (bytes, bytearray)):
                body = json.dumps(body, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def fail(self, status, message):
            self.reply(status, {"error": {"message": message}})

        def do_GET(self):
            path = self.path.split("?")[0].rstrip("/")
            if path in ("/health", "/v1/health", ""):
                self.reply(200, {"ok": True, "server": "qwen-tts", "version": VERSION, "device": engine.device or "not loaded yet", "loaded": list(engine.models), "models": MODELS, "card": os.environ.get("CUDA_VISIBLE_DEVICES", "")})
            elif path in ("/v1/audio/voices", "/v1/voices"):
                voices = [{"id": name, "name": name, "note": note} for name, note in PRESETS.items()]
                voices += [{"id": v["description"], "name": v["description"], "note": "designed voice, saved"} for v in engine.designed_voices()]
                self.reply(200, {"voices": voices})
            else:
                self.fail(404, f"no such route: {path}")

        def do_POST(self):
            path = self.path.split("?")[0].rstrip("/")
            try:
                length = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(length) or b"{}") if length else {}
                if not isinstance(body, dict):
                    raise ValueError("the body must be a JSON object")
            except Exception as e:
                return self.fail(400, f"bad JSON body: {e}")
            if path == "/v1/unload":
                return self.reply(200, {"ok": True, "unloaded": engine.unload()})
            if path == "/v1/exit":
                self.reply(200, {"ok": True})
                threading.Timer(0.3, lambda: os._exit(0)).start()
                return
            if path != "/v1/audio/speech":
                return self.fail(404, f"no such route: {path}")
            if str(body.get("response_format") or "wav").lower() != "wav":
                return self.fail(400, 'only "wav" is supported as response_format')
            try:
                samples, rate, how = engine.speak(
                    text=body.get("input") or body.get("text"),
                    voice=body.get("voice"),
                    instructions=body.get("instructions") or body.get("instruct"),
                    language=body.get("language"),
                    mode=body.get("mode") or "auto",
                    seed=body.get("seed"),
                    tries=body.get("tries") or 3,
                    likeness=body.get("likeness") or 0.7,
                )
            except UserError as e:
                return self.fail(400, str(e))
            except Exception as e:  # out of memory, a missing model file…
                log(f"error: {type(e).__name__}: {e}")
                return self.fail(500, f"{type(e).__name__}: {e}")
            out = io.BytesIO()
            write_wav(out, samples, rate)
            audio = out.getvalue()
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(len(audio)))
            self.send_header("X-Voice-Mode", how)
            self.end_headers()
            self.wfile.write(audio)

    return Handler


def idle_watch(engine, unload_minutes, exit_minutes):
    """Give the GPU memory back when nothing has been asked for a while; optionally stop altogether."""
    while True:
        time.sleep(30)
        idle = (time.time() - engine.last_used) / 60
        if engine.lock.locked():
            continue
        if exit_minutes and idle > exit_minutes:
            log(f"idle for {exit_minutes:g} minutes: stopping (the plugin starts the server again when it needs it)")
            os._exit(0)
        if unload_minutes and engine.models and idle > unload_minutes:
            log(f"idle for {unload_minutes:g} minutes")
            engine.unload()


def download():
    from huggingface_hub import snapshot_download

    for kind, repo in MODELS.items():
        log(f"downloading {repo} ({kind}) …")
        snapshot_download(repo)
    log("all models are on this computer")


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser(description="Qwen3-TTS voice server for AI Storyboard")
    ap.add_argument("--host", default="127.0.0.1", help="address to listen on (default: this computer only)")
    ap.add_argument("--port", type=int, default=8017)
    ap.add_argument("--data-dir", default=os.path.join(here, "data"), help="where designed voices are kept")
    ap.add_argument("--max-loaded", type=int, default=3, help="how many of the three models may be in memory at once (1 for small GPUs)")
    ap.add_argument("--idle-minutes", type=float, default=10, help="unload the models after this long without a request (0 = never)")
    ap.add_argument("--exit-after-idle", type=float, default=0, help="stop the server after this many idle minutes (0 = keep running)")
    ap.add_argument("--device", default=None, help='e.g. "cuda:0" or "cpu" (default: the GPU if there is one)')
    ap.add_argument("--download", action="store_true", help="fetch the models and exit")
    args = ap.parse_args()

    # A console on an old code page, or a log file, must never make a log line fail.
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

    if args.download:
        return download()

    engine = Engine(args.data_dir, max_loaded=args.max_loaded, device=args.device)
    if args.idle_minutes > 0 or args.exit_after_idle > 0:
        threading.Thread(target=idle_watch, args=(engine, args.idle_minutes, args.exit_after_idle), daemon=True).start()
    try:
        server = ThreadingHTTPServer((args.host, args.port), make_handler(engine))
    except OSError as e:
        sys.exit(f"Could not listen on {args.host}:{args.port} ({e}). Is the server already running?")
    log(f"Qwen3-TTS voice server {VERSION} on http://{args.host}:{args.port}  (voices kept in {engine.voice_dir})")
    log("Models load on the first line that needs them. Leave this window open; Ctrl+C stops the server.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        log("stopped")


if __name__ == "__main__":
    main()
