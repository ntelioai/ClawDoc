#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# Start/stop/restart/status helper for the ClawDoc server (serve.js), the
# headless Node process you point a browser at.
#
# Usage:
#   ./clawdoc.sh start|stop|restart|status|logs [options] [-- serve.js args]
# Options:
#   -p, --port PORT    port to run/inspect (default $CLAWDOC_PORT or 7878)
#   -f, --follow       logs: follow the log instead of printing the tail
#   -n, --lines N      logs: how many lines to print (default 50)
# Files (per port, kept in the repo root or $CLAWDOC_RUN_DIR):
#   clawdoc-<port>.pid, clawdoc-<port>.log
# Exit codes: 0 ok / running, 3 not running (status), 1 error.

set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN_DIR="${CLAWDOC_RUN_DIR:-$ROOT}"
PORT="${CLAWDOC_PORT:-7878}"
FOLLOW=0
LINES=50
EXTRA_ARGS=()

CMD="${1:-}"
[ $# -gt 0 ] && shift

while [ $# -gt 0 ]; do
  case "$1" in
    -p|--port) PORT="${2:-}"; shift ;;
    --port=*) PORT="${1#--port=}" ;;
    -f|--follow) FOLLOW=1 ;;
    -n|--lines) LINES="${2:-}"; shift ;;
    --lines=*) LINES="${1#--lines=}" ;;
    -h|--help) CMD=help ;;
    --) shift; EXTRA_ARGS=("$@"); break ;;
    *) echo "clawdoc: unknown option '$1'" >&2; exit 1 ;;
  esac
  shift
done

# Port-scoped so two instances on different ports are tracked independently and
# `status --port N` never reports on the instance running elsewhere.
PID_FILE="$RUN_DIR/clawdoc-$PORT.pid"
LOG_FILE="$RUN_DIR/clawdoc-$PORT.log"
LABEL="ClawDoc (port $PORT)"

# Print the header comment block (minus the SPDX line) as the help text.
usage() {
  awk 'NR>2 { if (!/^#/) exit; sub(/^# ?/, ""); print }' "${BASH_SOURCE[0]}"
}

alive() { [ -n "${1:-}" ] && kill -0 "$1" 2>/dev/null; }

# Guards against a recycled pid, and against claiming an unrelated node process
# (e.g. another project's server) as ours.
is_ours() {
  local cmd
  cmd="$(ps -o command= -p "$1" 2>/dev/null)" || return 1
  [[ "$cmd" == *serve.js* ]]
}

# pid listening on $PORT, whoever it belongs to.
port_pid() { lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | head -1; }

# Echo the running pid, or nothing. Recovers from a deleted or stale pid file by
# falling back to whoever holds the port.
running_pid() {
  local pid=""
  if [ -f "$PID_FILE" ]; then
    pid="$(cat "$PID_FILE" 2>/dev/null)"
    if alive "$pid" && is_ours "$pid"; then echo "$pid"; return 0; fi
    rm -f "$PID_FILE"
  fi
  pid="$(port_pid)"
  if alive "${pid:-}" && is_ours "$pid"; then echo "$pid"; return 0; fi
  return 1
}

# True when 127.0.0.1:$PORT accepts a connection — the readiness probe. Never
# `exec` a redirection in this shell: a failed one would kill the script.
port_open() {
  if command -v nc >/dev/null 2>&1; then
    nc -z 127.0.0.1 "$PORT" >/dev/null 2>&1
  else
    ( : <"/dev/tcp/127.0.0.1/$PORT" ) >/dev/null 2>&1
  fi
}

# TERM (or KILL) every descendant of $1, deepest first, then $1 itself — the
# server spawns terminal/agent children that would otherwise be orphaned.
kill_tree() {
  local pid="$1" sig="${2:-TERM}" child
  for child in $(pgrep -P "$pid" 2>/dev/null); do kill_tree "$child" "$sig"; done
  kill -"$sig" "$pid" 2>/dev/null
}

do_start() {
  local pid holder
  if pid="$(running_pid)"; then
    echo "clawdoc: $LABEL already running (pid $pid)"
    echo "         http://127.0.0.1:$PORT/"
    return 0
  fi
  holder="$(port_pid)"
  if [ -n "$holder" ]; then
    echo "clawdoc: port $PORT is in use by pid $holder ($(ps -o comm= -p "$holder" 2>/dev/null)) — not ClawDoc" >&2
    echo "         pick another port: ./clawdoc.sh start --port 7879" >&2
    return 1
  fi

  # `exec` inside the backgrounded subshell so $! is the node process itself and
  # not a short-lived shell wrapper; `trap '' HUP` keeps it alive after we exit.
  ( trap '' HUP; cd "$ROOT" || exit 1
    exec env CLAWDOC_PORT="$PORT" node serve.js ${EXTRA_ARGS+"${EXTRA_ARGS[@]}"} >"$LOG_FILE" 2>&1 ) &
  pid=$!
  echo "$pid" >"$PID_FILE"

  # Wait for the port to accept before declaring success, so a crash on startup
  # is reported instead of hidden.
  local timeout="${CLAWDOC_START_TIMEOUT:-30}"
  local i=0 max=$((timeout * 5))
  while [ "$i" -lt "$max" ]; do
    if ! alive "$pid"; then
      echo "clawdoc: $LABEL exited during startup — last log lines:" >&2
      tail -n 15 "$LOG_FILE" >&2
      rm -f "$PID_FILE"
      return 1
    fi
    if port_open; then
      echo "clawdoc: $LABEL started (pid $pid)"
      echo "         http://127.0.0.1:$PORT/"
      echo "         log: $LOG_FILE"
      return 0
    fi
    sleep 0.2
    i=$((i + 1))
  done
  # Alive but not serving yet: keep the pid file so status/stop still work.
  echo "clawdoc: $LABEL is up (pid $pid) but not serving after ${timeout}s" >&2
  echo "         log: $LOG_FILE" >&2
  return 1
}

do_stop() {
  local pid
  if ! pid="$(running_pid)"; then
    echo "clawdoc: $LABEL not running"
    rm -f "$PID_FILE"
    return 0
  fi
  kill_tree "$pid" TERM
  local i=0
  while [ "$i" -lt 50 ] && alive "$pid"; do sleep 0.2; i=$((i + 1)); done
  if alive "$pid"; then
    echo "clawdoc: $LABEL ignored SIGTERM, sending SIGKILL"
    kill_tree "$pid" KILL
    i=0
    while [ "$i" -lt 25 ] && alive "$pid"; do sleep 0.2; i=$((i + 1)); done
  fi
  rm -f "$PID_FILE"
  if alive "$pid"; then
    echo "clawdoc: failed to stop $LABEL (pid $pid)" >&2
    return 1
  fi
  echo "clawdoc: $LABEL stopped (pid $pid)"
}

do_status() {
  local pid holder
  if ! pid="$(running_pid)"; then
    echo "clawdoc: $LABEL not running"
    holder="$(port_pid)"
    [ -n "$holder" ] && echo "         note: port $PORT is held by pid $holder ($(ps -o comm= -p "$holder" 2>/dev/null)) — something else"
    return 3
  fi
  local started elapsed
  started="$(ps -o lstart= -p "$pid" 2>/dev/null | sed 's/  */ /g; s/^ //; s/ $//')"
  elapsed="$(ps -o etime= -p "$pid" 2>/dev/null | tr -d ' ')"
  echo "clawdoc: $LABEL running"
  echo "         pid:     $pid"
  echo "         uptime:  ${elapsed:-?} (since ${started:-?})"
  echo "         url:     http://127.0.0.1:$PORT/"
  port_open || echo "         warning: process is up but port $PORT is not accepting connections"
  [ -f "$LOG_FILE" ] && echo "         log:     $LOG_FILE"
  return 0
}

do_logs() {
  [ -f "$LOG_FILE" ] || { echo "clawdoc: no log at $LOG_FILE" >&2; return 1; }
  if [ "$FOLLOW" = 1 ]; then tail -n "$LINES" -f "$LOG_FILE"; else tail -n "$LINES" "$LOG_FILE"; fi
}

case "$CMD" in
  start)   do_start ;;
  stop)    do_stop ;;
  restart) do_stop && do_start ;;
  status)  do_status ;;
  logs)    do_logs ;;
  help|"") usage ;;
  *) echo "clawdoc: unknown command '$CMD'" >&2; usage >&2; exit 1 ;;
esac
