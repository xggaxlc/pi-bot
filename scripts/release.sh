#!/usr/bin/env bash
#
# release.sh — publish the current branch to the live instance and restart it via launchd.
#
# Order: preflight -> typecheck -> build:web -> fast-forward the live worktree -> copy frontend ->
#        health gate -> launchctl kickstart -> poll health for 30s.
#
# Nothing here stops a process: the restart goes through launchd's kickstart, and if the agent is
# not loaded the script stops and prints the exact command for you to run. A failed step exits
# immediately and nothing is restarted.
#
# Usage:
#   bash scripts/release.sh              # full release
#   bash scripts/release.sh --detach     # full release, in a new session (REQUIRED when a bot runs
#                                        # this from inside the live instance: the last step restarts the
#                                        # launchd job, which kills everything in that process tree —
#                                        # including this script and its caller)
#   bash scripts/release.sh --dry-run    # print every step, change nothing, exit 0
#   bash scripts/release.sh --help       # this text
#
# Live directory: `PI_BOT_LIVE_DIR` overrides it; the default is `<parent of this repo>/pi-bot-master-run`
# (the stable worktree created by scripts/setup-live-worktree.sh). The launchd agent writes its
# ProgramArguments from the same variable, so both scripts must agree on it.
#
set -euo pipefail

DRY_RUN=0
DETACH=0
usage() {
  cat <<'USAGE'
release.sh — publish the current branch to the live instance and restart it via launchd.

Usage:
  bash scripts/release.sh              full release (typecheck -> build -> ff -> copy -> kickstart)
  bash scripts/release.sh --detach     same, but in a new session; use this whenever the caller lives
                                       in the live process tree (a bot inside the live instance), because
                                       `launchctl kickstart -k` kills that whole tree mid-release
  bash scripts/release.sh --dry-run    print every step, change nothing, exit 0
  bash scripts/release.sh --help       this text

Env:
  PI_BOT_LIVE_DIR   live worktree (default: <parent of this repo>/pi-bot-master-run)
  PI_BOT_BRANCH     branch to release (default: the current branch)
  SKIP_PREFLIGHT_HEALTH=1   continue even if :3210 is not answering before the restart

This script never stops a process: the restart is `launchctl kickstart`, and if the agent is not
loaded it stops and prints the command for you to run yourself.
USAGE
}

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --detach) DETACH=1 ;;
    # Internal: set by --detach on the re-exec. Never pass it by hand — it would skip the session split
    # and put the release back in the caller's process group.
    --foreground) ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'unknown argument: %s\n\n' "$arg" >&2; usage >&2; exit 2 ;;
  esac
done

if [ "$DRY_RUN" = 1 ] && [ "$DETACH" = 1 ]; then
  printf 'FAILED: --detach and --dry-run are mutually exclusive (a dry run changes nothing, so it never\n' >&2
  printf 'needs to leave the process group of its caller).\n' >&2
  exit 2
fi

# `pwd -P` (physical path): git resolves symlinks in `worktree list` output, so a logical path
# (e.g. /tmp vs /private/tmp) would never compare equal below.
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"

# ---------------------------------------------------------------- detach (before any work)
# When a bot calls this from inside the live instance, the release runs inside the launchd job's process
# tree: `launchctl kickstart -k` at the end kills that tree, which takes the script and its caller with it.
# Re-exec in a **new session** (setsid) so the child has its own process group and survives the restart,
# and return immediately with the log path. macOS ships no setsid(1), hence python3.
if [ "$DETACH" = 1 ]; then
  mkdir -p "$REPO_ROOT/scratch"
  DETACH_LOG="$REPO_ROOT/scratch/release-$(date +%Y%m%d-%H%M%S).log"
  printf 'release.sh: detached release of %s\nstarted: %s\n' \
    "$REPO_ROOT" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$DETACH_LOG"
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import os,sys; os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])' \
      bash "${BASH_SOURCE[0]}" --foreground >>"$DETACH_LOG" 2>&1 &
  else
    # No python3: `nohup` still survives the SIGHUP of a dying session, but it stays in the same process
    # group, so a `kickstart -k` may still take it down. Better than nothing; say so out loud.
    printf 'WARN: python3 not found; falling back to nohup (same process group — a kickstart may still take it down)\n' >&2
    nohup bash "${BASH_SOURCE[0]}" --foreground >>"$DETACH_LOG" 2>&1 &
  fi
  printf 'detached (pid %s). Follow the log; the release keeps running after this shell dies:\n  tail -f %s\n' \
    "$!" "$DETACH_LOG"
  exit 0
fi

# The live instance is its own worktree, checked out detached and parked on a released commit.
LIVE_DIR="${PI_BOT_LIVE_DIR:-$(cd "$REPO_ROOT/.." && pwd -P)/pi-bot-master-run}"
LABEL="com.pibot.live"
PORT=3210
LOG_PATH="$HOME/Library/Logs/pibot-live.log"
HEALTH_TIMEOUT=30

step() { printf '\n==> %s\n' "$*"; }
info() { printf '    %s\n' "$*"; }
die() { printf '\nFAILED: %s\n' "$*" >&2; exit 1; }
plan() { printf '    [dry-run] %s\n' "$*"; }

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
# Everything below is read-only, so it runs for --dry-run too.
BRANCH="${PI_BOT_BRANCH:-$(git -C "$REPO_ROOT" symbolic-ref --short -q HEAD || true)}"
[ -n "$BRANCH" ] || die "detached HEAD in $REPO_ROOT; check out the branch to release"
git -C "$REPO_ROOT" rev-parse --verify --quiet "refs/heads/$BRANCH" >/dev/null \
  || die "local branch not found: $BRANCH"

WORKTREES="$(git -C "$REPO_ROOT" worktree list --porcelain)"
grep -qxF "worktree $LIVE_DIR" <<<"$WORKTREES" \
  || die "live worktree missing: $LIVE_DIR
  - create it once with:  bash scripts/setup-live-worktree.sh
  - live elsewhere? point both scripts at it:  PI_BOT_LIVE_DIR=/path/to/live bash scripts/release.sh"

[ -d "$REPO_ROOT/web/node_modules" ] \
  || die "web dependencies missing: (cd $REPO_ROOT/web && npm install)"

# The live worktree may carry `public` as a symlink to this repo's build output (a manual shortcut used
# before release.sh copied the build). The ignore rules name `public/assets/` and `public/index.html`,
# not the directory itself, so git reports the symlink as untracked. Recognise that exact line instead
# of failing the release on it — and never delete anything through the link (see the copy step).
PUBLIC_LINK=0
PUBLIC_TARGET=""
if [ -L "$LIVE_DIR/public" ]; then
  PUBLIC_LINK=1
  PUBLIC_TARGET="$(cd "$LIVE_DIR/public" 2>/dev/null && pwd -P || printf 'broken symlink')"
fi

dirty="$(git -C "$LIVE_DIR" status --porcelain | { if [ "$PUBLIC_LINK" = 1 ]; then grep -vxF '?? public' || true; else cat; fi; })"
if [ -n "$dirty" ]; then
  printf '%s\n' "$dirty" >&2
  die "live worktree has local changes; commit or move them before releasing"
fi

# ---------------------------------------------------------------- dry run (prints, changes nothing)
if [ "$DRY_RUN" = 1 ]; then
  step "dry run: $BRANCH -> $LIVE_DIR"
  info "repo:        $REPO_ROOT"
  info "branch:      $BRANCH @ $(git -C "$REPO_ROOT" rev-parse --short "$BRANCH")"
  info "live HEAD:   $(git -C "$LIVE_DIR" rev-parse --short HEAD) (detached)"

  if git -C "$LIVE_DIR" merge-base --is-ancestor HEAD "$BRANCH" 2>/dev/null; then
    AHEAD="$(git -C "$LIVE_DIR" rev-list --count "HEAD..$BRANCH")"
    plan "fast-forward $LIVE_DIR to $(git -C "$REPO_ROOT" rev-parse --short "$BRANCH") ($AHEAD commit(s) ahead, no divergence)"
  else
    plan "fast-forward would be REFUSED: live HEAD is not an ancestor of $BRANCH (diverged — resolve by hand)"
  fi

  step "dry run: steps that would run"
  plan "1. (cd $REPO_ROOT && npm run typecheck)"
  plan "2. (cd $REPO_ROOT && npm run build:web)  -> writes $REPO_ROOT/public/"
  plan "3. git -C $LIVE_DIR merge --ff-only $BRANCH"
  if [ "$PUBLIC_LINK" = 1 ]; then
    plan "4. live public is a symlink -> $PUBLIC_TARGET; nothing to copy (step 2 builds into it directly)"
  elif [ -f "$REPO_ROOT/public/index.html" ] && [ -d "$REPO_ROOT/public/assets" ]; then
    plan "4. rm -rf $LIVE_DIR/public/assets && cp -R $REPO_ROOT/public/{index.html,assets} -> $LIVE_DIR/public/ ($(find "$REPO_ROOT/public/assets" -type f | wc -l | tr -d ' ') asset file(s) present now)"
  else
    plan "4. rm -rf $LIVE_DIR/public/assets && copy $REPO_ROOT/public/{index.html,assets} -> $LIVE_DIR/public/ (source not built yet; step 2 creates it)"
  fi

  step "dry run: current state"
  if probe_health; then
    info ":$PORT healthy via $HEALTH_PATH"
  else
    info ":$PORT not answering on /api/health, /health or /healthz"
  fi
  UID_NUM="$(id -u)"
  if launchctl print "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1; then
    plan "5. launchctl kickstart -k gui/${UID_NUM}/${LABEL} (agent is loaded)"
  else
    plan "5. WOULD WARN: launchd agent $LABEL is not loaded — nothing would be restarted"
    plan "   load it yourself: launchctl bootstrap gui/${UID_NUM} ~/Library/LaunchAgents/${LABEL}.plist"
  fi

  printf '\nDry run finished: nothing was built, merged, copied or restarted.\n'
  exit 0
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
# frontend into the live worktree — copy the build we just produced. The main checkout builds with
# `emptyOutDir: true` (web/vite.config.ts), so `public/assets` is a complete set every time: clear
# the live copy first, otherwise assets from older builds pile up there with stale hashes.
[ -f "$REPO_ROOT/public/index.html" ] || die "missing $REPO_ROOT/public/index.html after build:web"
[ -d "$REPO_ROOT/public/assets" ] || die "missing $REPO_ROOT/public/assets after build:web"
if [ "$PUBLIC_LINK" = 1 ]; then
  # Copying would be pointless and destructive: `public` points at the directory we just built into, and
  # `rm -rf $LIVE_DIR/public/assets` would walk the symlink and delete the build itself. The live server
  # resolves `./public` relative to the live worktree, so it serves the fresh build through the link.
  info "live public is a symlink -> $PUBLIC_TARGET; serving the fresh build directly (nothing copied)"
  [ "$PUBLIC_TARGET" = "$REPO_ROOT/public" ] \
    || info "NOTE: that link is not $REPO_ROOT/public — live may not serve what this release just built"
else
  # The main checkout builds with `emptyOutDir: true` (web/vite.config.ts), so `public/assets` is a
  # complete set every time: clear the live copy first, otherwise assets from older builds pile up there
  # with stale hashes and `index.html` can reference a mix.
  rm -rf "$LIVE_DIR/public/assets"
  mkdir -p "$LIVE_DIR/public/assets"
  cp -f "$REPO_ROOT/public/index.html" "$LIVE_DIR/public/index.html"
  cp -R "$REPO_ROOT/public/assets/." "$LIVE_DIR/public/assets/"
  info "frontend copied into $LIVE_DIR/public (assets replaced, $(find "$LIVE_DIR/public/assets" -type f | wc -l | tr -d ' ') file(s))"
fi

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

# Remember the listeners before the restart. `kickstart -k` sends SIGTERM first, and the old process
# keeps committing until it is gone: if the new process reads `durable_metadata.next_id` in that
# window, it starts with an id the old process is about to consume. Nothing re-reads the row later,
# so every following write dies with `ID <n> already belongs to <type>` and the whole session turns
# unusable (`/api/threads` 500, every bot looks empty). Wait the old listeners out before probing.
OLD_PIDS="$(lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null || true)"
wait_for_old_listeners() {
  local waited=0 pid alive
  while [ "$waited" -lt 30 ]; do
    alive=""
    for pid in $OLD_PIDS; do
      kill -0 "$pid" 2>/dev/null && alive=1
    done
    [ -z "$alive" ] && return 0
    sleep 1
    waited=$((waited + 1))
  done
  printf 'WARN: old listener pid(s) %s still alive after 30s; the restart may overlap it\n' \
    "$(echo $OLD_PIDS | tr ' ' ',')" >&2
  return 0
}

if launchctl print "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1; then
  launchctl kickstart -k "gui/${UID_NUM}/${LABEL}" || die "launchctl kickstart failed"
  info "kickstarted gui/${UID_NUM}/${LABEL}"
  if [ -n "$OLD_PIDS" ]; then
    wait_for_old_listeners
    info "old listener exited; the new process owns :$PORT alone"
  fi
else
  printf '\nWARN: launchd agent %s is not loaded — nothing was restarted.\n' "$LABEL" >&2
  printf 'The worktree is at %s but the running process is still the OLD code.\n' \
    "$(git -C "$LIVE_DIR" rev-parse --short HEAD)" >&2
  printf 'Run one of these yourself (this script never stops a process):\n' >&2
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
