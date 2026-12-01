#!/usr/bin/env bash
#
# Start AegisAI.
#
#   ./start.sh             run it, log to aegis.log, return the terminal
#   ./start.sh --restart   stop a running copy first, then start
#   ./start.sh --fg        run it in the foreground, logs on screen
#   ./start.sh --build     rebuild first, then run
#   ./start.sh --stop      just stop it
#   ./start.sh --gpu       use full GPU compositing (see below)
#
# The `env -u` list is not decoration. Each one is a variable that some other
# tool leaves in the environment and that breaks Electron here:
#
#   ELECTRON_RUN_AS_NODE      VS Code's terminal sets it; Electron then starts
#                             as a bare Node process and no window ever appears.
#   ELECTRON_NO_ATTACH_CONSOLE  swallows the app's own output.
#   ELECTRON_OZONE_PLATFORM_HINT  forces a display backend that crashes the GPU
#                             process on this Wayland session.
#   ELECTRON_RENDERER_URL     left behind by `electron-vite dev`; the packaged
#                             app then loads a dev server that is not running.
set -euo pipefail
cd "$(dirname "$0")"

FOREGROUND=0
RESTART=0
STOP_ONLY=0
BUILD=0
FULL_GPU=0
for arg in "$@"; do
  case "$arg" in
    --fg)      FOREGROUND=1 ;;
    --build)   BUILD=1 ;;
    --restart) RESTART=1 ;;
    --stop)    STOP_ONLY=1 ;;
    --gpu)     FULL_GPU=1 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

# Stop the app AND the microphone daemon it owns. The daemon is a child, so a
# killed app leaves it behind holding the microphone and ~650 MB; several of
# them accumulated that way and the machine crawled.
stop_aegis() {
  local pattern_app="aegis-ai/node_modules/electron/dist/electron"
  local pattern_voice="aegis-ai/voice/aegis_voice.py"

  # Ask first. Electron runs before-quit handlers on SIGTERM, which is how the
  # hive gets its final commit and the microphone daemon is told to stop.
  pkill -f "$pattern_app"   2>/dev/null || true
  pkill -f "$pattern_voice" 2>/dev/null || true

  # Then insist. Electron does not always act on SIGTERM — a run of this script
  # reported "stopped" while the app was still there seventy seconds later, and
  # the next launch refused because of the copy that was never killed. Waiting
  # politely forever is how two instances end up fighting over the microphone.
  local waited=0
  while pgrep -f "$pattern_app" >/dev/null 2>&1; do
    sleep 0.5
    waited=$((waited + 1))
    if [ "$waited" -ge 10 ]; then            # five seconds of asking is enough
      pkill -9 -f "$pattern_app"   2>/dev/null || true
      pkill -9 -f "$pattern_voice" 2>/dev/null || true
      sleep 1
      break
    fi
  done

  if pgrep -f "$pattern_app" >/dev/null 2>&1; then
    echo "Could not stop AegisAI — something is holding it open." >&2
    return 1
  fi
  return 0
}

if [ "$STOP_ONLY" = "1" ]; then
  stop_aegis
  echo "AegisAI stopped."
  exit 0
fi
if [ "$RESTART" = "1" ]; then
  stop_aegis
fi
if [ "$BUILD" = "1" ]; then
  npm run build
fi

if [ ! -d out/main ]; then
  echo "No build found — building first."
  npm run build
fi

# One instance at a time: a second copy fights the first for the microphone,
# the hive git lock and the bot's Telegram poll.
if pgrep -f "aegis-ai/node_modules/electron/dist/electron" >/dev/null 2>&1; then
  echo "AegisAI is already running."
  echo "Restart it with:  ./start.sh --restart"
  exit 1
fi

# Graphics.
#
# On this Hyprland/Wayland session the GPU presentation path fails: the log
# fills with `GetVSyncParametersIfAvailable() failed` and the window stops
# accepting input while the app itself is fine — both watchdogs reported almost
# no stalls, the main process sat at 29% CPU, and the renderer never missed a
# frame it was asked to draw. Nothing in JavaScript was blocking; the frames
# simply never reached the screen.
#
# So compositing is done on the CPU by default. It costs a little smoothness and
# removes the failure entirely. `--gpu` restores the old behaviour for anyone
# whose session handles it.
GRAPHICS=()
if [ "$FULL_GPU" = "0" ]; then
  GRAPHICS=(--disable-gpu-compositing --disable-gpu-rasterization)
fi

LAUNCH=(env -u ELECTRON_RUN_AS_NODE -u ELECTRON_NO_ATTACH_CONSOLE \
            -u ELECTRON_OZONE_PLATFORM_HINT -u ELECTRON_RENDERER_URL \
        node_modules/electron/dist/electron . "${GRAPHICS[@]}")

if [ "$FOREGROUND" = "1" ]; then
  exec "${LAUNCH[@]}"
fi

LOG="$PWD/aegis.log"
setsid "${LAUNCH[@]}" > "$LOG" 2>&1 < /dev/null &
echo "AegisAI starting — log: $LOG"
echo "Watch it with:  tail -f \"$LOG\""
