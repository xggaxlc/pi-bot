#!/usr/bin/env bash
#
# setup-live-worktree.sh — create the stable "live" checkout and its launchd agent (one-time).
#
# Problem this solves: the live instance the user chats with ran `tsx watch src/server.ts` from the
# main checkout, so every src/ edit by any bot restarted that process and cut the conversation off.
# The live instance now lives in its own worktree and runs WITHOUT watch, supervised by launchd.
#
#   live: <parent of this repo>/pi-bot-master-run   `tsx src/server.ts` (no watch)   port 3210   data ~/.pi-bot
#   (override the directory with PI_BOT_LIVE_DIR — scripts/release.sh reads the same variable, so both
#    scripts must agree on it or a release would publish into a worktree nobody runs)
#
# This script does NOT run launchctl, does NOT stop any process and does NOT start the server.
# The commands that do are printed at the end for you to run yourself.
#
# Usage:
#   bash scripts/setup-live-worktree.sh                 # create worktree + write plist
#   bash scripts/setup-live-worktree.sh --print-plist    # dry run: print the plist to stdout only
#   bash scripts/setup-live-worktree.sh --help           # this text
#
# Env:
#   PI_BOT_LIVE_DIR   live worktree (default: <parent of this repo>/pi-bot-master-run)
#
set -euo pipefail

# `pwd -P` (physical path): git resolves symlinks in `worktree list` output, so a logical path
# (e.g. /tmp vs /private/tmp) would never compare equal below.
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
# Same default as scripts/release.sh: the two must point at one directory, or the release happens in a
# worktree the launchd agent never runs.
LIVE_DIR="${PI_BOT_LIVE_DIR:-$(cd "$REPO_ROOT/.." && pwd -P)/pi-bot-master-run}"

LABEL="com.pibot.live"
PLIST_PATH="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG_PATH="$HOME/Library/Logs/pibot-live.log"
LIVE_PORT=3210
# launchd gives agents a minimal PATH. node_modules/.bin/tsx is a `#!/usr/bin/env node` shebang
# script, so node must be resolvable — keep the asdf shim dir (asdf-managed node) first.
LAUNCHD_PATH="/Users/duwei/.asdf/shims:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

info() { printf '    %s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

render_plist() {
  cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${LIVE_DIR}/node_modules/.bin/tsx</string>
    <string>src/server.ts</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${LIVE_DIR}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PI_BOT_PORT</key>
    <string>${LIVE_PORT}</string>
    <key>PI_BOT_DATA</key>
    <string>${HOME}/.pi-bot</string>
    <key>PATH</key>
    <string>${LAUNCHD_PATH}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${LOG_PATH}</string>
  <key>StandardErrorPath</key>
  <string>${LOG_PATH}</string>
</dict>
</plist>
PLIST
}

case "${LIVE_DIR}${HOME}" in
  *['&<>']*) die "paths contain XML metacharacters, the plist would be invalid: $LIVE_DIR" ;;
esac

case "${1:-}" in
  --print-plist)
    render_plist
    exit 0
    ;;
  -h|--help)
    cat <<USAGE
setup-live-worktree.sh — create the stable "live" checkout and its launchd agent (one-time).

  live dir: \${PI_BOT_LIVE_DIR:-<parent of this repo>/pi-bot-master-run}
  port 3210   data ~/.pi-bot   agent com.pibot.live

Usage:
  bash scripts/setup-live-worktree.sh                 create worktree + write plist (idempotent)
  bash scripts/setup-live-worktree.sh --print-plist    print the plist to stdout only
  bash scripts/setup-live-worktree.sh --help           this text

Env:
  PI_BOT_LIVE_DIR   live worktree; scripts/release.sh reads the same variable and must agree.

It never runs launchctl, never stops a process and never starts the server: the commands that do are
printed at the end for you to run yourself.
USAGE
    exit 0
    ;;
esac

# ---------------------------------------------------------------- preflight
[ "$(uname -s)" = "Darwin" ] || die "launchd is macOS only (uname -s = $(uname -s))"
[ -d "$HOME/Library/LaunchAgents" ] || die "missing directory: $HOME/Library/LaunchAgents"
git -C "$REPO_ROOT" rev-parse --git-dir >/dev/null 2>&1 || die "not a git repository: $REPO_ROOT"

BRANCH="$(git -C "$REPO_ROOT" symbolic-ref --short -q HEAD || true)"
[ -n "$BRANCH" ] || die "repo is in detached HEAD state; check out the branch live should track first"

# ---------------------------------------------------------------- worktree
WORKTREES="$(git -C "$REPO_ROOT" worktree list --porcelain)"
if grep -qxF "worktree $LIVE_DIR" <<<"$WORKTREES"; then
  info "worktree already registered, skipping: $LIVE_DIR"
elif [ -e "$LIVE_DIR" ]; then
  die "$LIVE_DIR exists but is not a git worktree of this repo; move it away and re-run"
else
  # --detach instead of `worktree add <path> <branch>`: git refuses a branch the main checkout
  # already has on (fatal: '<branch>' is already checked out), and sharing one branch between two
  # worktrees would make the main checkout's commits look like staged reverts inside live.
  # A detached HEAD parked on the branch tip is what we want — scripts/release.sh fast-forwards it.
  info "creating worktree: $LIVE_DIR (detached at $BRANCH)"
  git -C "$REPO_ROOT" worktree add --detach "$LIVE_DIR" "$BRANCH"
fi

# ---------------------------------------------------------------- dependencies
if [ ! -d "$LIVE_DIR/node_modules" ]; then
  info "installing dependencies in $LIVE_DIR (npm ci)..."
  if ! ( cd "$LIVE_DIR" && npm ci ); then
    die "npm ci failed in $LIVE_DIR; install by hand (cd $LIVE_DIR && npm ci) and re-run"
  fi
else
  info "node_modules present, skipping npm ci"
fi
# Fail loudly rather than write a plist whose ProgramArguments cannot start.
[ -x "$LIVE_DIR/node_modules/.bin/tsx" ] \
  || die "$LIVE_DIR/node_modules/.bin/tsx is missing; run (cd $LIVE_DIR && npm ci) and re-run"

# ---------------------------------------------------------------- launchd plist
mkdir -p "$HOME/Library/Logs"
TMP_PLIST="$(mktemp -t pibot-live-plist)"
trap 'rm -f "$TMP_PLIST"' EXIT
render_plist > "$TMP_PLIST"
plutil -lint "$TMP_PLIST" >/dev/null || die "generated plist does not lint"

if [ -f "$PLIST_PATH" ]; then
  if cmp -s "$TMP_PLIST" "$PLIST_PATH"; then
    info "plist already up to date: $PLIST_PATH"
  else
    info "existing plist differs from the generated one: $PLIST_PATH"
    diff -u "$PLIST_PATH" "$TMP_PLIST" || true
    die "refusing to overwrite a different plist; merge the diff above by hand, then re-run"
  fi
else
  install -m 0644 "$TMP_PLIST" "$PLIST_PATH"
  info "wrote $PLIST_PATH"
fi
info "logs will go to $LOG_PATH"

# ---------------------------------------------------------------- next steps (not executed)
cat <<NEXT

Setup is done. Nothing was started, stopped or loaded. Run these yourself:

  1) Stop whatever currently owns port ${LIVE_PORT} — this script never stops a process, so the
     last step is yours (SIGTERM the PID you just looked up):
       lsof -nP -iTCP:${LIVE_PORT} -sTCP:LISTEN
     Re-check that the port is free before continuing.

  2) Load the launchd agent (first time only):
       launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/${LABEL}.plist
     Already loaded? Restart it instead:
       launchctl kickstart -k gui/$(id -u)/${LABEL}

  3) Verify:
       curl -fsS http://localhost:${LIVE_PORT}/health
       tail -f ${LOG_PATH}

Releasing later: bash scripts/release.sh
NEXT
