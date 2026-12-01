#!/usr/bin/env bash
# AegisAI voice console — offline speech in, offline speech out, no API key.
# Start AegisAI first, then run this in its own terminal.
set -euo pipefail
cd "$(dirname "$0")"
exec .venv/bin/python aegis_voice.py "$@"
