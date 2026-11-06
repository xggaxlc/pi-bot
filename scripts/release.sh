#!/usr/bin/env bash
#
# release.sh — publish the current branch to the live instance and restart it via launchd.
#
# Order: preflight -> typecheck -> build:web -> fast-forward ../pi-bot-live -> copy frontend ->
#        health gate -> launchctl kickstart -> poll health for 30s.
#
# Nothing here kills a process: the restart goes through launchd's kickstart, and if the agent is
# not loaded the script stops and prints the exact command for you to run. A failed step exits
# immediately and nothing is restarted.
#
# Usage: bash scripts/release.sh
#
set -euo pipefail

# `pwd -P` (physical path): git resolves symlinks in `worktree list` output, so a logical path
# (e.g. /tmp vs /private/tmp) would never compare equal below.
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
LIVE_DIR="$(cd "$REPO_ROOT/.." && pwd -P)/pi-bot-live"
LABEL="com.pibot.live"
PORT=3210
LOG_PATH="$HOME/Library/Logs/pibot-live.log"
HEALTH_TIMEOUT=30

step() { printf '\n==> %s\n' "$*"; }
info() { printf '    %s\n' "$*"; }
die() { printf '\nFAILED: %s\n' "$*" >&2; exit 1; }

HEALTH_PATH=""

# The brief names /api/health, but server.ts mounts the health router at the root
# (`app.route('/', createHealthRouter())`), which serves /health and /healthz. Probe the documented
# path first, then the ones this server actually exposes; first 2xx wins.
probe_health() {
  local path
  for path in /api/health /health /healthz; do
    if curl -fsS --max-time 2 "http://localhost:${PORT}${path}" >/dev/null 2>&1; then
      HEALTH_PATH="$path"
      return 0
    fi
  done
  return 1
}

# ---------------------------------------------------------------- preflight (before any build)
BRANCH="${PI_BOT_BRANCH:-$(git -C "$REPO_ROOT" symbolic-ref --short -q HEAD || true)}"
[ -n "$BRANCH" ] || die "detached HEAD in $REPO_ROOT; check out the branch to release"
git -C "$REPO_ROOT" rev-parse --verify --quiet "refs/heads/$BRANCH" >/dev/null \
  || die "local branch not found: $BRANCH"

WORKTREES="$(git -C "$REPO_ROOT" worktree list --porcelain)"
grep -qxF "worktree $LIVE_DIR" <<<"$WORKTREES" \
  || die "live worktree missing: $LIVE_DIR — run scripts/setup-live-worktree.sh first"

[ -d "$REPO_ROOT/web/node_modules" ] \
  || die "web dependencies missing: (cd $REPO_ROOT/web && npm install)"

dirty="$(git -C "$LIVE_DIR" status --porcelain)"
if [ -n "$dirty" ]; then
  printf '%s\n' "$dirty" >&2
  die "live worktree has local changes; commit or move them before releasing"
fi

# ---------------------------------------------------------------- 1. typecheck
step "1/5 typecheck"
( cd "$REPO_ROOT" && npm run typecheck ) || die "typecheck failed — nothing was merged or restarted"

# ---------------------------------------------------------------- 2. web build
step "2/5 build web"
( cd "$REPO_ROOT" && npm run build:web ) || die "web build failed — nothing was merged or restarted"

# ---------------------------------------------------------------- 3. fast-forward live
step "3/5 fast-forward $LIVE_DIR to $BRANCH"
git -C "$LIVE_DIR" merge --ff-only "$BRANCH" \
  || die "ff-only merge refused (live diverged?) — resolve by hand; nothing was restarted"
info "live HEAD: $(git -C "$LIVE_DIR" rev-parse --short HEAD)"

# web/ is a separate npm package and public/ is gitignored, so a fast-forward never carries the
# frontend into the live worktree — copy the build we just produced. vite runs with
# emptyOutDir:false, so add the new hashed assets rather than wiping the directory.
[ -f "$REPO_ROOT/public/index.html" ] || die "missing $REPO_ROOT/public/index.html after build:web"
mkdir -p "$LIVE_DIR/public/assets"
cp -f "$REPO_ROOT/public/index.html" "$LIVE_DIR/public/index.html"
cp -R "$REPO_ROOT/public/assets/." "$LIVE_DIR/public/assets/"
info "frontend copied into $LIVE_DIR/public"

# ---------------------------------------------------------------- 4. health gate
step "4/5 pre-restart health check on :$PORT"
if probe_health; then
  info "healthy via $HEALTH_PATH"
elif [ "${SKIP_PREFLIGHT_HEALTH:-0}" = "1" ]; then
  info "unhealthy, continuing because SKIP_PREFLIGHT_HEALTH=1"
else
  die "no health response on :$PORT — live is not serving, so a restart would be guesswork. The worktree is already at $(git -C "$LIVE_DIR" rev-parse --short HEAD) and the OLD process is still running. Fix the instance (logs: $LOG_PATH) or re-run with SKIP_PREFLIGHT_HEALTH=1"
fi

# ---------------------------------------------------------------- 5. restart + verify
step "5/5 restart via launchd"
UID_NUM="$(id -u)"
if launchctl print "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1; then
  launchctl kickstart -k "gui/${UID_NUM}/${LABEL}" || die "launchctl kickstart failed"
  info "kickstarted gui/${UID_NUM}/${LABEL}"
else
  printf '\nWARN: launchd agent %s is not loaded — nothing was restarted.\n' "$LABEL" >&2
  printf 'The worktree is at %s but the running process is still the OLD code.\n' \
    "$(git -C "$LIVE_DIR" rev-parse --short HEAD)" >&2
  printf 'Run one of these yourself (this script never pkills):\n' >&2
  printf '  launchctl bootstrap gui/%s ~/Library/LaunchAgents/%s.plist\n' "$UID_NUM" "$LABEL" >&2
  printf '  launchctl kickstart -k gui/%s/%s    # if it is already bootstrapped\n' "$UID_NUM" "$LABEL" >&2
  exit 0
fi

step "waiting up to ${HEALTH_TIMEOUT}s for :$PORT to become healthy"
deadline=$((SECONDS + HEALTH_TIMEOUT))
while ! probe_health; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    printf '\nFAILED: :%s did not answer within %ss after restart\n' "$PORT" "$HEALTH_TIMEOUT" >&2
    printf 'Check the log: tail -n 50 %s\n' "$LOG_PATH" >&2
    exit 1
  fi
  sleep 1
done
info "healthy via $HEALTH_PATH after $((SECONDS - deadline + HEALTH_TIMEOUT))s"

printf '\nReleased %s @ %s\n' "$BRANCH" "$(git -C "$LIVE_DIR" rev-parse --short HEAD)"
printf 'Reload the browser — assets are content-hashed, so a hard reload avoids a stale index.html.\n'
