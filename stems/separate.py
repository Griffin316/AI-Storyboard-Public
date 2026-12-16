#!/usr/bin/env python3
"""Vocal separation for the AI Storyboard Premiere plugin.

A song is split into its vocals and the instrumental with the models of Ultimate Vocal Remover
(UVR), through the `audio-separator` package, on this computer's graphics card. The plugin runs
it in its own Python (installed beside the voice server, never mixed with it):

    python separate.py --input song.wav --out FOLDER [--model NAME] [--models FOLDER]

It writes FOLDER/vocals.wav and FOLDER/instrumental.wav (16-bit) and prints one JSON line:
    {"vocals": "...", "instrumental": "...", "peak": 0.93, "model": "..."}
or, when it fails, {"error": "..."} (and exits with 1). Nothing leaves this computer, except
that the model file is downloaded the first time it is used.
"""

import argparse
import json
import os
import shutil
import sys
import tempfile
import wave

DEFAULT_MODEL = "model_bs_roformer_ep_317_sdr_12.9755.ckpt"  # BS-Roformer (viperx 1297): UVR's best for vocals


def pick(files, folder):
    """The vocals and the instrumental among the files the separator wrote (named "<song>_(Vocals)_<model>.wav")."""
    found = {}
    for f in files or []:
        full = f if os.path.isabs(f) else os.path.join(folder, f)
        if not os.path.exists(full) and os.path.exists(os.path.join(folder, os.path.basename(f))):
            full = os.path.join(folder, os.path.basename(f))
        name = os.path.basename(full).lower()
        if "(vocals)" in name:
            found["vocals"] = full
        elif "(instrumental)" in name or "(no vocals)" in name or "(no_vocals)" in name:
            found["instrumental"] = full
        elif "(other)" in name:
            found.setdefault("instrumental", full)
    missing = [k for k in ("vocals", "instrumental") if k not in found]
    if missing:
        raise RuntimeError(f"the model gave no {' or '.join(missing)} (it wrote: {', '.join(os.path.basename(str(f)) for f in files or []) or 'nothing'}); choose a model that separates vocals and instrumental")
    return found


def write_pcm16(src, dst, sf, np):
    """Any sound file as a 16-bit WAV of at most two channels."""
    data, rate = sf.read(src, dtype="float32", always_2d=True)
    data = data[:, :2]
    pcm = (np.clip(data, -1.0, 1.0) * 32767.0).astype("<i2")
    with wave.open(dst, "wb") as w:
        w.setnchannels(int(pcm.shape[1]))
        w.setsampwidth(2)
        w.setframerate(int(rate))
        w.writeframes(pcm.tobytes())


def peak_of(path, sf, np):
    try:
        data, _ = sf.read(path, dtype="float32", always_2d=True)
        return round(float(np.max(np.abs(data))), 5) if data.size else 0.0
    except Exception:
        return 0.0  # the plugin measures it itself


def separate(input_path, out_dir, model, models_dir, Separator, sf, np):
    if not os.path.isfile(input_path):
        raise RuntimeError(f"no such file: {input_path}")
    os.makedirs(out_dir, exist_ok=True)
    work = tempfile.mkdtemp(prefix="work_", dir=out_dir)
    try:
        sep = Separator(output_dir=work, model_file_dir=models_dir, output_format="WAV")
        sep.load_model(model_filename=model)
        got = pick(sep.separate(input_path), work)
        out = {}
        for kind in ("vocals", "instrumental"):
            target = os.path.join(out_dir, kind + ".wav")
            write_pcm16(got[kind], target, sf, np)
            out[kind] = target
        out["peak"] = peak_of(input_path, sf, np)
        out["model"] = model
        return out
    finally:
        shutil.rmtree(work, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser(description="Split a song into vocals and instrumental (UVR models)")
    ap.add_argument("--input", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--models", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "models"))
    args = ap.parse_args()
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    try:
        try:  # the separator reads sound through ffmpeg: a copy of its own, fetched once
            import static_ffmpeg
            static_ffmpeg.add_paths()
        except Exception as e:
            print(f"ffmpeg: {e}", file=sys.stderr)
        import numpy as np
        import soundfile as sf
        from audio_separator.separator import Separator

        result = separate(args.input, args.out, args.model or DEFAULT_MODEL, args.models, Separator, sf, np)
    except Exception as e:
        print(json.dumps({"error": f"{type(e).__name__}: {e}"}))
        sys.stdout.flush()
        sys.exit(1)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
