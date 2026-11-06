#!/usr/bin/env bash
#
# dev-env.sh — run the watch-mode dev server on an isolated port and data directory.
#
#   dev: port 3211, data ~/.pi-bot-dev
#
# Why: `npm run dev` runs `tsx watch src/server.ts`, which restarts on every src/ edit. Running it
# on the live port with the live data dir means dev work restarts (and corrupts) the instance the
# user is chatting with. Here dev gets its own port and its own data directory.
#
# 数据目录与真实数据完全隔离：在 dev 里创建/删除的 Bot、团队、记忆、SQLite 都只落在
# ~/.pi-bot-dev，不会碰 ~/.pi-bot。可随时重置：
#     rm -rf ~/.pi-bot-dev
#
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
DEV_PORT=3211
DEV_DATA="$HOME/.pi-bot-dev"

die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

[ -d "$REPO_ROOT/node_modules" ] || die "node_modules missing in $REPO_ROOT; run npm install first"
[ -x "$REPO_ROOT/node_modules/.bin/tsx" ] || die "tsx missing in $REPO_ROOT; run npm install first"

# Port guard: refuse to start if 3211 is already taken (a second dev instance, or something else).
occupants="$(lsof -nP -iTCP:"$DEV_PORT" -sTCP:LISTEN 2>/dev/null || true)"
if [ -n "$occupants" ]; then
  printf '%s\n' "$occupants" >&2
  die "port $DEV_PORT is already in use (see the lsof output above); stop that process or edit DEV_PORT"
fi

export PI_BOT_PORT="$DEV_PORT"
export PI_BOT_DATA="$DEV_DATA"

printf 'dev instance\n'
printf '  port : %s\n' "$PI_BOT_PORT"
printf '  data : %s (isolated; rm -rf %s to reset)\n' "$PI_BOT_DATA" "$PI_BOT_DATA"
printf '  mode : watch — src/ edits restart this process only\n\n'

cd "$REPO_ROOT"
exec npm run dev
