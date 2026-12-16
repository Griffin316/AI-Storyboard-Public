#!/bin/sh
# Qwen3-TTS voice server for AI Storyboard: installer for Linux and macOS.
# Same four steps as install.bat. Safe to run again; finished steps are skipped.
set -e
SRC="$(cd "$(dirname "$0")" && pwd)"
DEST="${QWEN_TTS_DIR:-$HOME/.local/share/AI Storyboard/qwen-tts}"
echo "Qwen3-TTS voice server for AI Storyboard"
echo "Installs to: $DEST   (about 20 GB to download)"
mkdir -p "$DEST"
cp "$SRC/server.py" "$DEST/server.py"

if ! command -v uv >/dev/null 2>&1; then
  if [ -x "$HOME/.local/bin/uv" ]; then
    PATH="$HOME/.local/bin:$PATH"
  else
    echo "[1/4] Installing uv, a small tool that sets up Python (from astral.sh) ..."
    curl -LsSf https://astral.sh/uv/install.sh | sh
    PATH="$HOME/.local/bin:$PATH"
  fi
fi
cd "$DEST"
if [ ! -x .venv/bin/python ]; then
  echo "[2/4] Creating a private Python 3.12 ..."
  uv venv --python 3.12 .venv
fi
echo "[3/4] Installing Qwen3-TTS and PyTorch ..."
uv pip install --python .venv/bin/python --torch-backend="${QWEN_TORCH_BACKEND:-auto}" qwen-tts
.venv/bin/python -c "import torch; print('      PyTorch', torch.__version__, '- GPU:', torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'not found (voices will be slow)')"
echo "[4/4] Downloading the three voice models (about 14 GB) ..."
.venv/bin/python server.py --download
echo
echo "INSTALLED. Start it with:  \"$DEST/.venv/bin/python\" \"$DEST/server.py\""
echo "In Premiere: AI Storyboard, Settings, Text to speech, choose \"Qwen3-TTS (local)\"."
