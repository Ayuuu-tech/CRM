#!/usr/bin/env bash
# One-time setup for the offline voice stack (speech-to-text + text-to-speech).
set -euo pipefail
cd "$(dirname "$0")"
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
mkdir -p models
BASE=https://huggingface.co/rhasspy/piper-voices/resolve/main
for v in en/en_US/lessac/medium/en_US-lessac-medium hi/hi_IN/pratham/medium/hi_IN-pratham-medium; do
  n=$(basename "$v")
  [ -f "models/$n.onnx" ] || curl -fL "$BASE/$v.onnx" -o "models/$n.onnx"
  [ -f "models/$n.onnx.json" ] || curl -fL "$BASE/$v.onnx.json" -o "models/$n.onnx.json"
done
echo "Voice ready. Whisper models download automatically on first use."
