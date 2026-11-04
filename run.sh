#!/usr/bin/env bash
#
# Launch the box dashboard (server.js) with its console stream saved to
# logs/server.logs (gitignored) *and* echoed to the terminal. Without this the
# box's output only lives in the terminal scrollback and is lost on restart.
#
# Usage:
#   ./run.sh                 # start on the default :3011 (loopback)
#   ./run.sh --port=3012     # any server.js flag passes through
#   tail -f logs/server.logs # follow the saved log from another shell
#
# Note: per-job logs (the dashboard "View log" panel) are a separate in-memory
# structure and still reset on restart — this only persists the console stream.

set -euo pipefail
cd "$(dirname "$0")"
mkdir -p logs
LOG="logs/server.logs"

printf '\n===== %s  starting: node server.js %s =====\n' \
    "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$LOG"

# pipefail (set above) makes a non-zero exit from node propagate past tee.
# node keeps the terminal as its controlling tty, so Ctrl-C still triggers the
# graceful-shutdown handler in server.js.
node server.js "$@" 2>&1 | tee -a "$LOG"
