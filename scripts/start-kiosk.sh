#!/bin/bash
# Start the StudioRelay kiosk on an event day, and keep it running.
#
#   ~/dev/cam/scripts/start-kiosk.sh          start it (or report that it is already running)
#   ~/dev/cam/scripts/start-kiosk.sh stop     stop it
#   ~/dev/cam/scripts/start-kiosk.sh status   is it running, and on which folder and event
#
# Runs under Node 20 (the database module is built for it) with the WATCH_FOLDER from .env.
# Creates the Capture One session folders (Capture, Selects, Output, Trash) if they are not
# there yet. Log: /tmp/cam-kiosk.log
#
# "start" leaves a small keeper running in the background. The kiosk process dies the moment
# the drive it watches is unplugged (Node aborts inside its file watcher), so the keeper:
#   - waits for the capture drive when it is not plugged in, and starts the kiosk when it is;
#   - starts the kiosk again whenever it stops for any reason;
#   - restarts it when the drive comes back, so the folder is being watched again.
# The keeper lasts until "stop" or until the Mac restarts (then run this script again).
#
# No lsof anywhere: it can hang for minutes while an external drive is mounting.

cd "$(dirname "$0")/.." || exit 1

SELF="$(pwd)/scripts/start-kiosk.sh"
NODE="$HOME/.nvm/versions/node/v20.17.0/bin/node"
ENTRY="dist/server/server/index.js"
LOG=/tmp/cam-kiosk.log

env_value() { grep -E "^$1=" .env | head -1 | cut -d= -f2- | sed -E 's/^"(.*)"$/\1/'; }
PORT="${PORT:-$(env_value PORT)}"
PORT="${PORT:-3000}"
WATCH="${WATCH_FOLDER:-$(env_value WATCH_FOLDER)}"

# Matched on the whole command line, so an editor, a grep or a shell command that merely
# mentions these paths is never mistaken for the kiosk or its keeper.
KIOSK_CMD="^${NODE} ${ENTRY}\$"
KEEPER_CMD="^/bin/bash ${SELF} keep-running\$"
kiosk_pid() { pgrep -f "$KIOSK_CMD" | head -1; }
keeper_pid() { pgrep -f "$KEEPER_CMD" | head -1; }
answers() { curl -s --max-time 2 -o /dev/null "http://localhost:$PORT/api/config"; }
summary() {
  curl -s --max-time 3 "http://localhost:$PORT/api/config" | /usr/bin/python3 -c '
import sys, json
d = json.load(sys.stdin)
print("  Event:      " + str(d.get("eventName")))
print("  AI cards:   " + ("ON" if d.get("aiCardsEnabled") else "off"))
print("  Texting:    " + ("on" if d.get("smsEnabled") else "OFF (email only)"))' 2>/dev/null
  grep -E "Network:|Watch:" "$LOG" | tail -2
  if [ -n "$(keeper_pid)" ]; then echo "  Restarts by itself: yes"; else echo "  Restarts by itself: NO (run this script again to turn that on)"; fi
}

# A capture folder on an external drive: the drive has to be mounted first. Creating the
# path without it would fail, or worse leave a stray folder where the drive should mount.
drive_name() {
  case "$WATCH" in
    /Volumes/*) echo "$WATCH" | cut -d/ -f3 ;;
  esac
}
drive_ready() {
  local d
  d=$(drive_name)
  [ -z "$d" ] || mount | grep -q " on /Volumes/$d "
}
prepare_folders() {
  mkdir -p "$WATCH" || return 1
  if [ "$(basename "$WATCH")" = "Capture" ]; then
    local session
    session=$(dirname "$WATCH")
    mkdir -p "$session/Selects" "$session/Output" "$session/Trash"
  fi
}

keep_running() {
  local child="" waiting=0 quick=0 lost began ran code
  trap 'if [ -n "$child" ]; then kill "$child" 2>/dev/null; fi; exit 0' TERM INT
  note() { echo "[keeper] $(date '+%H:%M:%S') $*" >> "$LOG"; }
  nap() { sleep "$1" & wait $!; } # a sleep the stop signal can interrupt

  while true; do
    # A kiosk someone started without the keeper: leave it alone until it ends
    if [ -n "$(kiosk_pid)" ]; then nap 2; continue; fi

    if ! drive_ready; then
      if [ "$waiting" = 0 ]; then
        note "The \"$(drive_name)\" drive is not plugged in. Waiting for it."
        waiting=1
      fi
      nap 2
      continue
    fi
    if [ "$waiting" = 1 ]; then
      note "The drive is back."
      waiting=0
      nap 3 # let the volume settle
      drive_ready || continue
    fi
    if ! prepare_folders; then note "Could not create $WATCH"; nap 5; continue; fi

    { echo; echo "===== kiosk start $(date '+%Y-%m-%d %H:%M:%S') ====="; } >> "$LOG"
    began=$(date +%s)
    PATH="$(dirname "$NODE"):/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
      WATCH_FOLDER="$WATCH" "$NODE" "$ENTRY" >> "$LOG" 2>&1 &
    child=$!

    lost=0
    while kill -0 "$child" 2>/dev/null; do
      if drive_ready; then
        if [ "$lost" = 1 ]; then
          note "The drive is back. Restarting the kiosk so it watches the folder again."
          kill "$child" 2>/dev/null
          break
        fi
      elif [ "$lost" = 0 ]; then
        lost=1
        note "The drive went away while the kiosk was running. New shots resume when it is back."
      fi
      nap 2
    done
    wait "$child" 2>/dev/null
    code=$?
    child=""
    ran=$(( $(date +%s) - began ))
    note "The kiosk stopped (exit $code) after ${ran}s."

    if [ "$ran" -lt 10 ]; then quick=$((quick + 1)); else quick=0; fi
    if [ "$quick" -ge 5 ]; then
      note "It keeps stopping straight away. Trying again in 20 s."
      nap 20
    else
      nap 1
    fi
  done
}

case "${1:-start}" in
  stop)
    keeper=$(keeper_pid)
    pid=$(kiosk_pid)
    if [ -z "$pid" ] && [ -z "$keeper" ]; then echo "Kiosk was not running."; exit 0; fi
    [ -n "$keeper" ] && pkill -f "$KEEPER_CMD" 2>/dev/null # the keeper stops the kiosk on its way out
    for _ in 1 2 3 4; do [ -z "$(keeper_pid)" ] && break; sleep 0.5; done
    pid=$(kiosk_pid)
    [ -n "$pid" ] && kill "$pid" 2>/dev/null
    for _ in 1 2 3 4 5 6 7 8 9 10; do [ -z "$(kiosk_pid)" ] && break; sleep 0.5; done
    if [ -n "$(kiosk_pid)" ]; then echo "Kiosk did not stop (pid $(kiosk_pid))."; exit 1; fi
    if [ -n "$(keeper_pid)" ]; then echo "The keeper did not stop (pid $(keeper_pid))."; exit 1; fi
    echo "Kiosk stopped."
    exit 0
    ;;
  status)
    if [ -n "$(kiosk_pid)" ] && answers; then echo "Kiosk is running (pid $(kiosk_pid))."; summary; exit 0; fi
    if [ -n "$(keeper_pid)" ] && ! drive_ready; then
      echo "Kiosk is waiting for the \"$(drive_name)\" drive. It starts by itself when the drive is plugged in."
      exit 1
    fi
    echo "Kiosk is not running."
    exit 1
    ;;
  keep-running)
    keep_running
    exit 0
    ;;
  start) ;;
  *) echo "Usage: $0 [start|stop|status]"; exit 2 ;;
esac

if [ ! -x "$NODE" ]; then echo "Node 20 not found at $NODE"; exit 1; fi
if [ ! -d node_modules ]; then
  echo "The kiosk's packages are missing (no node_modules). Reinstall with:"
  echo "  cd $(pwd) && PATH=\"$(dirname "$NODE"):\$PATH\" npm ci"
  exit 1
fi
if [ ! -f "$ENTRY" ]; then echo "No build at $ENTRY — run: npm run build"; exit 1; fi
if [ -z "$WATCH" ]; then echo "WATCH_FOLDER is not set in .env"; exit 1; fi

if [ -z "$(keeper_pid)" ]; then
  PORT="$PORT" WATCH_FOLDER="$WATCH" nohup "$SELF" keep-running >> "$LOG" 2>&1 &
  disown 2>/dev/null
fi

if [ -z "$(kiosk_pid)" ] && ! drive_ready; then
  echo "The \"$(drive_name)\" drive is not plugged in, so the kiosk is not running yet."
  echo "Plug it in: the kiosk starts by itself a few seconds after the drive appears in Finder."
  echo "  (capture folder: $WATCH)"
  exit 1
fi

for _ in $(seq 1 40); do
  if answers; then
    echo "Kiosk is running (pid $(kiosk_pid))."
    summary
    echo "  Log:        $LOG"
    exit 0
  fi
  sleep 0.5
done

echo "The kiosk did not come up. Last lines of $LOG:"
tail -15 "$LOG"
exit 1
