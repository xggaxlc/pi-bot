#!/usr/bin/env bash
#
# release-publish.sh — 发版「发布」阶段，一条命令跑完：
#   relay 取 release 分支 → 校验前置条件 → 校验纯快进 → push master →
#   打 annotated tag → push tag → 抽 CHANGELOG 三段当 Release notes → gh release create → 清理 relay 临时 ref
#
# 用法（在能访问 GitHub 与来源机器的机器上跑）：
#   bash scripts/release-publish.sh --version 0.40.25 --source mac
#   bash scripts/release-publish.sh --version 0.40.25 --source mac --dry-run
#
# 约定：
#   * 中转 bare 仓（relay）里先 fetch 来源的 release-v<version> 分支，再校验「快进」才 push。
#   * 绝不 --force：非快进一律报错退出，不推任何东西。
#   * Release notes 直接从 release commit 里的 CHANGELOG 抽，不手写。
# 完整说明见 `bash scripts/release-publish.sh --help`。
#
set -euo pipefail

PROG=release-publish

say() { printf '==> %s\n' "$*"; }
warn() { printf '%s: %s\n' "$PROG" "$*" >&2; }
die() { warn "✗ $*"; exit 1; }

usage() {
  cat <<'EOF'
用法：
  bash scripts/release-publish.sh --version <X.Y.Z> [选项]

必填：
  --version X.Y.Z     要发布的版本（对应 release-v<version> 分支与 v<version> tag）

选项：
  --source <名|路径>  从哪里取 release 分支：relay 里的 remote 名（如 mac / jparm），
                      或任意 git URL / 路径。默认 mac
  --relay <路径>      中转 bare 仓。默认 $PI_BOT_RELEASE_RELAY，否则 ~/pi-bot-relay.git
  --remote <路径|URL> 推送目标（origin）。默认用 relay 里配置的 origin remote
  --title <一句话>    Release 标题，默认从 CHANGELOG 首个要点自动生成
  --no-release        只 push master + tag，不创建 GitHub Release
  --dry-run           只做只读校验并打印将执行的命令，不 push、不打 tag、不发 Release
  -h, --help          显示本帮助

成功时打印：RELEASE_URL=…
EOF
}

VERSION=""
SOURCE="mac"
RELAY="${PI_BOT_RELEASE_RELAY:-$HOME/pi-bot-relay.git}"
REMOTE=""
TITLE=""
DRY_RUN=0
DO_RELEASE=1

while [ $# -gt 0 ]; do
  case "$1" in
    --version) VERSION="${2:-}"; shift 2 || die "--version 缺少参数" ;;
    --source) SOURCE="${2:-}"; shift 2 || die "--source 缺少参数" ;;
    --relay) RELAY="${2:-}"; shift 2 || die "--relay 缺少参数" ;;
    --remote) REMOTE="${2:-}"; shift 2 || die "--remote 缺少参数" ;;
    --title) TITLE="${2:-}"; shift 2 || die "--title 缺少参数" ;;
    --no-release) DO_RELEASE=0; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -f|--force) die "不支持 --force：发版只允许纯快进推送" ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数：$1（--help 看用法）" ;;
  esac
done

[ -n "$VERSION" ] || { usage >&2; die "缺少 --version"; }
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "--version 必须是 X.Y.Z 形式，收到：$VERSION"

branch="release-v$VERSION"
tag="v$VERSION"
tmp_base_ref="refs/release-publish/base-master"

on_exit() {
  local code="${1:-0}"
  [ "$code" -eq 0 ] && return 0
  warn "✗ 发布失败（exit $code）。relay 里可能留下 $branch / $tmp_base_ref / 本地 tag $tag，按需清理："
  warn "  git -C '$RELAY' branch -D '$branch' ; git -C '$RELAY' update-ref -d '$tmp_base_ref' ; git -C '$RELAY' tag -d '$tag'"
}

trap 'on_exit "$?"' EXIT

# ---------- relay ----------
[ -e "$RELAY" ] || die "relay 不存在：$RELAY（用 --relay 指定，或先 clone --bare 一个中转仓）"
git -C "$RELAY" rev-parse --git-dir >/dev/null 2>&1 || die "relay 不是 git 仓库：$RELAY"

# ---------- source ----------
resolve_source() {
  local src="$1"
  case "$src" in
    *:*|*/*) printf '%s' "$src"; return 0 ;;
  esac
  if git -C "$RELAY" remote | grep -qx "$src"; then
    printf '%s' "$src"
    return 0
  fi
  die "relay 里没有叫 $src 的 remote（现有：$(git -C "$RELAY" remote | tr '\n' ' ')）。
  先加一次：git -C '$RELAY' remote add $src <来源仓库地址>，或者 --source 直接给路径 / URL。"
}
source_ref="$(resolve_source "$SOURCE")"

# ---------- 取 release 分支 ----------
say "从 $source_ref 取 $branch（relay：$RELAY）"
git -C "$RELAY" fetch --quiet --no-tags "$source_ref" "+refs/heads/$branch:refs/heads/$branch" \
  || die "取不到 $branch（prepare 阶段没跑完？分支名对不对？来源：$source_ref）"
sha="$(git -C "$RELAY" rev-parse --verify "refs/heads/$branch^{commit}")" || die "解析 $branch 失败"
short="$(git -C "$RELAY" rev-parse --short=8 "$sha")"
say "release commit：$sha（$short）"

# ---------- 前置校验 ----------
say "校验 release commit 的内容"
relay_show() { git -C "$RELAY" show "$sha:$1"; }
pkg_version="$(relay_show package.json | sed -n 's/^  "version": "\([^"]*\)".*$/\1/p' | head -1)"
pkg_version_web="$(relay_show web/package.json | sed -n 's/^  "version": "\([^"]*\)".*$/\1/p' | head -1)"
[ "$pkg_version" = "$VERSION" ] || die "release commit 的 package.json 版本是 ${pkg_version:-空}，不是 $VERSION（prepare 没 bump 或分支拿错了）"
[ "$pkg_version_web" = "$VERSION" ] || die "release commit 的 web/package.json 版本是 ${pkg_version_web:-空}，不是 $VERSION"

changelog_tmp="$(mktemp /tmp/release-changelog-"$VERSION".XXXXXX)"
notes_file="/tmp/release-notes-$tag.md"
cleanup_tmp() { rm -f "$changelog_tmp"; }
trap 'rc=$?; cleanup_tmp; on_exit "$rc"' EXIT
relay_show CHANGELOG.md > "$changelog_tmp" || die "release commit 里没有 CHANGELOG.md"

CHANGELOG_FILE="$changelog_tmp" VERSION="$VERSION" NOTES_FILE="$notes_file" \
  REL_TITLE="${TITLE:-}" node <<'NODE'
const fs = require('node:fs');
const { CHANGELOG_FILE, VERSION, NOTES_FILE, REL_TITLE } = process.env;
const text = fs.readFileSync(CHANGELOG_FILE, 'utf8');
const lines = text.split('\n');
const start = lines.findIndex((line) => line.startsWith(`## v${VERSION} —`) || line.startsWith(`## v${VERSION} -`) || line.trim() === `## v${VERSION}`);
if (start < 0) {
  console.error(`CHANGELOG.md 里没有 \`## v${VERSION}\` 段落`);
  process.exit(1);
}
let end = lines.length;
for (let i = start + 1; i < lines.length; i += 1) {
  if (/^## v[0-9]/.test(lines[i])) { end = i; break; }
}
const section = lines.slice(start + 1, end).join('\n').replace(/^\s*\n/, '').replace(/\s+$/, '');
for (const heading of ['### 更新内容', '### 升级须知', '### 技术细节']) {
  if (!section.includes(heading)) {
    console.error(`\`## v${VERSION}\` 段落缺 ${heading}`);
    process.exit(1);
  }
}
const leftover = section.match(/\{\{[A-Za-z_]+\}\}/g);
if (leftover) {
  console.error(`CHANGELOG 里还有残留占位符：${[...new Set(leftover)].join(' ')}（门禁数字没回填就 commit 了？）`);
  process.exit(1);
}
fs.writeFileSync(NOTES_FILE, `${section}\n`);

// 标题：优先 --title，其次从「更新内容」首条要点里取 **粗体** 标题
let title = REL_TITLE;
if (!title) {
  const updateBody = section.slice(section.indexOf('### 更新内容') + '### 更新内容'.length);
  const firstLine = updateBody.split('\n').map((line) => line.trim()).find((line) => line.startsWith('- ')) ?? '';
  const bold = firstLine.match(/\*\*(.+?)\*\*/);
  title = bold ? bold[1].replace(/[：:]\s*$/, '') : (firstLine.replace(/^-\s*/, '').slice(0, 40) || `${VERSION} 发布`);
}
fs.writeFileSync(`${NOTES_FILE}.title`, title);
console.log(`notes: ${NOTES_FILE}（${section.split('\n').length} 行），title: v${VERSION} — ${title}`);
NODE
title="$(cat "$notes_file.title")"; rm -f "$notes_file.title"

# tag 必须还不存在（本地 + 远端）
if git -C "$RELAY" rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
  die "relay 里已经有 tag $tag（上次失败留下的？确认后 git -C '$RELAY' tag -d $tag）"
fi

# ---------- 推送目标 ----------
if [ -n "$REMOTE" ]; then
  dest="$REMOTE"
else
  dest="$(git -C "$RELAY" config --get remote.origin.url || true)"
  [ -n "$dest" ] || die "relay 没有 origin remote，用 --remote 指定推送目标"
fi
say "推送目标：$dest"

if git -C "$RELAY" ls-remote --tags "$dest" "refs/tags/$tag" 2>/dev/null | grep -q .; then
  die "远端已经有 tag $tag（版本发过或 tag 冲突），不覆盖、不 --force"
fi

# ---------- 快进校验 ----------
say "校验纯快进（release commit 必须是目标 master 的后代）"
has_master=0
if git -C "$RELAY" ls-remote --heads "$dest" master 2>/dev/null | grep -q .; then
  git -C "$RELAY" fetch --quiet --no-tags "$dest" "+refs/heads/master:$tmp_base_ref" || die "取目标 master 失败：$dest"
  has_master=1
  base_short="$(git -C "$RELAY" rev-parse --short=8 "$tmp_base_ref")"
  if ! git -C "$RELAY" merge-base --is-ancestor "$tmp_base_ref" "$sha"; then
    die "非快进：$short 不是 $dest master（$base_short）的后代。先把 master 合进来重新 prepare，脚本不会 --force 覆盖。"
  fi
  say "快进校验通过：master $base_short → $short"
else
  warn "目标 $dest 还没有 master 分支 → 视为首次推送"
fi

# ---------- dry-run ----------
if [ "$DRY_RUN" -eq 1 ]; then
  cat <<EOF

[dry-run] 将执行的步骤（一个都没执行）：
  git -C $RELAY push $dest $sha:refs/heads/master
  git -C $RELAY tag -a $tag -m "$tag" $sha
  git -C $RELAY push $dest refs/tags/$tag
  gh release create $tag --latest --repo <github owner/repo> --verify-tag --title "v$VERSION — $title" --notes-file $notes_file
  git -C $RELAY branch -D $branch ; git -C $RELAY update-ref -d $tmp_base_ref ; git -C $RELAY tag -d $tag

[dry-run] 将推送的 commit：$sha（$short），分支 $branch，tag $tag（annotated）
[dry-run] Release notes 已抽好：$notes_file
EOF
  exit 0
fi

# ---------- push master ----------
say "push master（$short → $dest）"
git -C "$RELAY" push --quiet "$dest" "$sha:refs/heads/master" || die "push master 失败（被拒就是非快进/受保护分支），中止"

# ---------- tag ----------
say "打 annotated tag $tag 并推送"
git -C "$RELAY" tag -a "$tag" -m "$tag" "$sha" || die "建 tag $tag 失败"
git -C "$RELAY" push --quiet "$dest" "refs/tags/$tag" || die "push tag $tag 失败"

# ---------- GitHub Release ----------
github_repo=""
case "$dest" in
  git@github.com:*|https://github.com/*|ssh://git@github.com/*) github_repo="$dest" ;;
esac
if [ -n "$github_repo" ]; then
  github_repo="$(printf '%s' "$github_repo" | sed -e 's#^git@github.com:##' -e 's#^https://github.com/##' -e 's#^ssh://git@github.com/##' -e 's#\.git$##' -e 's#/$##')"
fi

release_url=""
if [ "$DO_RELEASE" -eq 0 ]; then
  say "--no-release：跳过 GitHub Release"
elif [ -z "$github_repo" ]; then
  warn "推送目标不是 GitHub（$dest），跳过 gh release create；notes 留在 $notes_file"
else
  command -v gh >/dev/null 2>&1 || die "找不到 gh 命令，无法创建 Release（可加 --no-release 只推代码）"
  say "创建 Release：$tag（repo=$github_repo）"
  release_url="$(gh release create "$tag" --repo "$github_repo" --latest --verify-tag \
    --title "v$VERSION — $title" --notes-file "$notes_file")" || die "gh release create 失败（tag 已推上去，可手动补 Release）"
fi

# ---------- 清理 ----------
say "清理 relay 临时 ref"
git -C "$RELAY" branch -q -D "$branch" || warn "删 relay 分支 $branch 失败（手动清理）"
if [ "$has_master" -eq 1 ]; then
  git -C "$RELAY" update-ref -d "$tmp_base_ref" || warn "删 $tmp_base_ref 失败"
fi
git -C "$RELAY" tag -d "$tag" >/dev/null || warn "删 relay 本地 tag $tag 失败"

echo
if [ -n "$release_url" ]; then
  echo "RELEASE_URL=$release_url"
else
  echo "RELEASE_URL=（未创建 Release）"
fi
echo "PUBLISH_OK version=$VERSION sha=$sha tag=$tag notes=$notes_file"
