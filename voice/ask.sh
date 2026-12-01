#!/usr/bin/env bash
# Ask Aegis one question and speak the answer through the default speaker.
# Meant to be triggered by Alexa (via Jarvis) — returns immediately, answers later.
#
#   voice/ask.sh                         → quick business briefing
#   voice/ask.sh "which products are low on stock"
cd "$(dirname "$0")"
Q="${*:-give me a quick briefing on the business}"
LOG=/tmp/aegis-ask.log
(
  .venv/bin/python aegis_voice.py --say "On it. Give me a minute." >>"$LOG" 2>&1
  .venv/bin/python aegis_voice.py --text "$Q" >>"$LOG" 2>&1
) </dev/null >/dev/null 2>&1 &
disown
