#!/usr/bin/env bash
#
# release-prepare.sh — 发版「准备」阶段，一条命令跑完：
#   建临时 worktree → npm ci → bump 版本 → 插 CHANGELOG 段落 → 全量门禁 →
#   回填门禁真实数字 → commit → 建 release-vX.Y.Z 分支
#
# 用法：
#   bash scripts/release-prepare.sh --version 0.40.25 --notes /tmp/notes-0.40.25.md
#   bash scripts/release-prepare.sh --version 0.40.25 --notes /tmp/notes-0.40.25.md --dry-run
#
# 准备阶段跑完后，在另一台机器上用 scripts/release-publish.sh 推送 / 打 tag / 发 Release。
# 完整说明见 `bash scripts/release-prepare.sh --help`。
#
# 约定：
#   * --notes 只含三段正文（### 更新内容 / ### 升级须知 / ### 技术细节），不含 `## vX — 日期` 标题行，标题由本脚本加。
#   * notes 里「发版门禁」那一行写成占位：`- 发版门禁（{{COMMIT}}）：{{GATE}}`，
#     {{COMMIT}} 换成门禁所跑的基线提交短 sha，{{GATE}} 换成门禁真实数字那一句。
#   * 除 {{COMMIT}} / {{GATE}} 外不允许出现任何占位符；回填后仍残留就报错退出。
#
set -euo pipefail

PROG=release-prepare

say() { printf '==> %s\n' "$*"; }
warn() { printf '%s: %s\n' "$PROG" "$*" >&2; }
die() { warn "✗ $*"; exit 1; }

usage() {
  cat <<'EOF'
用法：
  bash scripts/release-prepare.sh --version <X.Y.Z> --notes <notes.md> [选项]

必填：
  --version X.Y.Z     目标版本号，必须严格大于当前 package.json 里的版本
  --notes <file>      只含三段正文的 markdown（### 更新内容 / ### 升级须知 / ### 技术细节）

选项：
  --slug <name>       临时 worktree 目录名，默认 release-v<version>
  --base <ref>        基线 ref，默认 origin/master
  --no-fetch          不自动 fetch origin master（默认会 fetch）
  --dry-run           只打印将执行的每一步与将写入的内容，不建 worktree、不改文件、不跑门禁
  --skip-gate         跳过三条门禁（仅演练用，必须同时给 --gate-numbers）
  --gate-numbers STR  演练用假数字，格式 "tests/pass/fail/skipped[/scenes]"，默认 scenes=5
  -h, --help          显示本帮助

成功时打印一行：PREPARE_OK version=… sha=… branch=… gate=…
EOF
}

VERSION=""
NOTES=""
SLUG=""
BASE_REF="origin/master"
DO_FETCH=1
DRY_RUN=0
SKIP_GATE=0
GATE_NUMBERS=""

while [ $# -gt 0 ]; do
  case "$1" in
    --version) VERSION="${2:-}"; shift 2 || die "--version 缺少参数" ;;
    --notes) NOTES="${2:-}"; shift 2 || die "--notes 缺少参数" ;;
    --slug) SLUG="${2:-}"; shift 2 || die "--slug 缺少参数" ;;
    --base) BASE_REF="${2:-}"; shift 2 || die "--base 缺少参数" ;;
    --gate-numbers) GATE_NUMBERS="${2:-}"; shift 2 || die "--gate-numbers 缺少参数" ;;
    --no-fetch) DO_FETCH=0; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --skip-gate) SKIP_GATE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数：$1（--help 看用法）" ;;
  esac
done

[ -n "$VERSION" ] || { usage >&2; die "缺少 --version"; }
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "--version 必须是 X.Y.Z 形式，收到：$VERSION"
[ -n "$NOTES" ] || { usage >&2; die "缺少 --notes"; }
[ -f "$NOTES" ] || die "--notes 文件不存在：$NOTES"
if [ "$SKIP_GATE" -eq 1 ] && [ -z "$GATE_NUMBERS" ]; then
  die "--skip-gate 仅演练用，必须同时用 --gate-numbers 给假数字（不允许退化成 0 或空）"
fi
if [ "$SKIP_GATE" -eq 0 ] && [ -n "$GATE_NUMBERS" ]; then
  die "--gate-numbers 只能和 --skip-gate 一起用"
fi

# ---------- 定位仓库 ----------
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ "$(basename "$script_dir")" = "scripts" ] || die "脚本必须放在仓库的 scripts/ 目录下（当前：$script_dir）"
repo_root="$(cd "$script_dir/.." && pwd)"
git -C "$repo_root" rev-parse --git-dir >/dev/null 2>&1 || die "$repo_root 不是 git 仓库"

[ -n "$SLUG" ] || SLUG="release-v$VERSION"
wt_path="$repo_root/.worktrees/$SLUG"

log_prefix="/tmp/release-gate-$VERSION"
log_check="$log_prefix-check.log"
log_empty="$log_prefix-empty-home.log"
log_prompt="$log_prefix-prompt.log"
gate_runner="$log_prefix-runner.sh"

on_exit() {
  local code="${1:-0}"
  [ "$code" -eq 0 ] && return 0
  warn "✗ 发版准备失败（exit $code），现场保留供排查："
  if [ -d "${wt_path:-}" ]; then warn "  worktree：$wt_path"; fi
  warn "  门禁日志：$log_check / $log_empty / $log_prompt（存在则看）"
  if [ -d "${wt_path:-}" ]; then
    warn "  确认不再需要后清理：git -C '$repo_root' worktree remove --force '$wt_path'"
  fi
  warn "  本脚本不会自动删 worktree / 分支，避免把日志一起删掉。"
}
trap 'on_exit "$?"' EXIT

# ---------- 1. 校验工作区 ----------
say "校验工作区（$repo_root）"
dirty="$(git -C "$repo_root" status --porcelain --untracked-files=no)"
[ -z "$dirty" ] || die "工作区有未提交改动，先收尾再发版：
$dirty"
if [ -d "$wt_path" ]; then
  die "worktree 目录已存在：$wt_path（上一次失败留下？确认后用 git worktree remove --force 清掉，或换 --slug）"
fi

# ---------- 2. 取基线 ----------
if [ "$DO_FETCH" -eq 1 ]; then
  say "fetch origin master（只读；--dry-run 下也会 fetch，保证版本比较基于最新 master）"
  git -C "$repo_root" fetch --quiet origin master
fi
base_sha="$(git -C "$repo_root" rev-parse --verify "$BASE_REF^{commit}")" || die "取不到基线 $BASE_REF"
base_short="$(git -C "$repo_root" rev-parse --short=8 "$base_sha")"

base_version="$(git -C "$repo_root" show "$base_sha:package.json" | sed -n 's/^  "version": "\([^"]*\)".*$/\1/p' | head -1)"
base_version_web="$(git -C "$repo_root" show "$base_sha:web/package.json" | sed -n 's/^  "version": "\([^"]*\)".*$/\1/p' | head -1)"
[ -n "$base_version" ] || die "读不出基线 package.json 的 version"
[ "$base_version" = "$base_version_web" ] || die "基线里 package.json（$base_version）与 web/package.json（$base_version_web）版本不一致"
if [ "$(printf '%s\n%s\n' "$base_version" "$VERSION" | sort -V | tail -1)" != "$VERSION" ] || [ "$base_version" = "$VERSION" ]; then
  die "--version $VERSION 必须严格大于当前版本 $base_version"
fi
say "基线 $BASE_REF = $base_short（当前版本 $base_version → 目标 $VERSION）"

# ---------- 3. 校验 notes ----------
say "校验 notes（$NOTES）"
grep -q '^### 更新内容' "$NOTES" || die "notes 缺少「### 更新内容」段"
grep -q '^### 升级须知' "$NOTES" || die "notes 缺少「### 升级须知」段"
grep -q '^### 技术细节' "$NOTES" || die "notes 缺少「### 技术细节」段"
if grep -qE '^##[[:space:]]+v[0-9]' "$NOTES"; then
  die "notes 里不要写 \`## vX — 日期\` 标题行，脚本会自己加"
fi
grep -q '发版门禁' "$NOTES" || die "notes 缺少「发版门禁」那一行，请写：- 发版门禁（{{COMMIT}}）：{{GATE}}"
grep -q '{{COMMIT}}' "$NOTES" || die "notes 的「发版门禁」行缺少 {{COMMIT}} 占位符"
grep -q '{{GATE}}' "$NOTES" || die "notes 的「发版门禁」行缺少 {{GATE}} 占位符"
bad_tokens="$(grep -oE '\{\{[A-Za-z_]+\}\}' "$NOTES" | grep -vE '^\{\{(COMMIT|GATE)\}\}$' || true)"
[ -z "$bad_tokens" ] || die "notes 里有不认识的占位符：$(printf '%s' "$bad_tokens" | tr '\n' ' ')（只支持 {{COMMIT}} / {{GATE}}）"

rel_date="$(TZ=Asia/Shanghai date +%F)"
heading="## v$VERSION — $rel_date"

# ---------- 4. dry-run ----------
if [ "$DRY_RUN" -eq 1 ]; then
  cat <<EOF

[dry-run] 将执行的步骤：
  1) git -C $repo_root worktree add --detach $wt_path $base_short
  2) cd $wt_path && npm ci && cd web && npm ci
  3) 把 package.json / web/package.json 的 version 改成 $VERSION
  4) 在 $wt_path/CHANGELOG.md 顶部（第一条 \`## v\` 之前）插入下面这一段：

----- BEGIN CHANGELOG SECTION -----
$heading

$(sed -e 's/{{COMMIT}}/'"$base_short"'/g' -e 's/{{GATE}}/<门禁真实数字>/g' "$NOTES")
----- END CHANGELOG SECTION -----

  5) flock /tmp/pi-gate.lock 串行跑（日志落 $log_check 等）：
       npm run check
       npm run test:empty-home:all
       npm run prompt:snapshot
  6) 从日志抽取 tests / pass / fail / skipped 与 prompt:snapshot 场景数，
     把 {{COMMIT}} → $base_short、{{GATE}} → 真实数字回填进 CHANGELOG
  7) 校验 CHANGELOG 无残留 \`{{...}}\` 占位符
  8) git -c user.name=<作者> -c user.email=<邮箱> commit --no-verify -am "chore(release): v$VERSION"
  9) git -C $repo_root branch release-v$VERSION <新 commit>
 10) 打印 PREPARE_OK …

[dry-run] 没有建 worktree、没有改任何文件、没有跑门禁。
EOF
  exit 0
fi

# ---------- 5. 建 worktree ----------
say "建 detached worktree：$wt_path（基线 $base_short）"
git -C "$repo_root" worktree add --quiet --detach "$wt_path" "$base_sha"
say "worktree 就绪：$(git -C "$wt_path" rev-parse --short=8 HEAD)"

# ---------- 6. 依赖 ----------
if [ "$SKIP_GATE" -eq 1 ]; then
  warn "⏭  --skip-gate 演练模式：跳过 npm ci（门禁也不会跑），只验证 bump / CHANGELOG / commit 链路"
else
  say "npm ci（根 + web，日志 /tmp/release-deps-$VERSION-*.log）"
  ( cd "$wt_path" && npm ci >"/tmp/release-deps-$VERSION-root.log" 2>&1 ) \
    || die "根目录 npm ci 失败：/tmp/release-deps-$VERSION-root.log"
  ( cd "$wt_path/web" && npm ci >"/tmp/release-deps-$VERSION-web.log" 2>&1 ) \
    || die "web/ npm ci 失败：/tmp/release-deps-$VERSION-web.log"
fi

# ---------- 7. bump 版本 ----------
say "bump package.json / web/package.json → $VERSION"
node - "$wt_path" "$VERSION" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const [root, version] = process.argv.slice(2);
for (const rel of ['package.json', 'web/package.json']) {
  const file = path.join(root, rel);
  const raw = fs.readFileSync(file, 'utf8');
  const out = raw.replace(/("version"\s*:\s*")[^"]+(")/, `$1${version}$2`);
  if (out === raw) {
    console.error(`${rel}: 没找到可替换的 "version" 字段`);
    process.exit(1);
  }
  fs.writeFileSync(file, out);
}
NODE
[ "$(node -p "require('$wt_path/package.json').version")" = "$VERSION" ] || die "package.json bump 后版本不对"
[ "$(node -p "require('$wt_path/web/package.json').version")" = "$VERSION" ] || die "web/package.json bump 后版本不对"

# ---------- 8. 插 CHANGELOG ----------
# 先清空上一轮遗留的「未发布」段：本步骤只往第一个 `## v` 前插新段落，
# 若「未发布」里还留着已经发布过的内容，会原样再复制一份进历史
# （v0.40.28 起逐版累积，v0.40.30 时已有 23 条逐字重复，用户读 CHANGELOG 会看到同一件事写两遍）。
say "清空 CHANGELOG 的「未发布」段（避免与新版段落重复）"
node "$wt_path/scripts/changelog-reset-unreleased.mjs" "$wt_path/CHANGELOG.md" \
  || die "清理 CHANGELOG 未发布段失败"

say "在 CHANGELOG.md 顶部插入 $heading 三段（顺序硬约束：先 bump + 写 CHANGELOG，再跑门禁）"
REL_VERSION="$VERSION" REL_DATE="$rel_date" REL_NOTES="$NOTES" REL_CHANGELOG="$wt_path/CHANGELOG.md" node <<'NODE'
const fs = require('node:fs');
const { REL_VERSION, REL_DATE, REL_NOTES, REL_CHANGELOG } = process.env;
const notes = fs.readFileSync(REL_NOTES, 'utf8').replace(/\r\n/g, '\n').trim();
const changelog = fs.readFileSync(REL_CHANGELOG, 'utf8');
const idx = changelog.search(/^## v[0-9]/m);
if (idx < 0) throw new Error('CHANGELOG.md 里找不到 `## v<版本>` 段落起点');
const head = `${changelog.slice(0, idx).replace(/\s+$/, '')}\n\n`;
const rest = changelog.slice(idx).replace(/\s+$/, '');
const heading = `## v${REL_VERSION} — ${REL_DATE}`;
fs.writeFileSync(REL_CHANGELOG, `${head}${heading}\n\n${notes}\n\n${rest}\n`);
NODE
grep -q "^## v$VERSION — $rel_date$" "$wt_path/CHANGELOG.md" || die "CHANGELOG 里没写进 $heading"
say "CHANGELOG 版本段落已就位（$(grep -c '^## v' "$wt_path/CHANGELOG.md") 个版本）"
node "$wt_path/scripts/changelog-reset-unreleased.mjs" --check "$wt_path/CHANGELOG.md" \
  || die "CHANGELOG「未发布」段仍有条目，发版后会重复"

# ---------- 9. 门禁 ----------
build_gate_string() {
  # $1..$4 = check 的 tests/pass/fail/skipped；$5..$8 = empty-home 同序；$9 = 场景数
  local same
  if [ "$1" = "$5" ] && [ "$2" = "$6" ] && [ "$3" = "$7" ] && [ "$4" = "$8" ]; then
    same='同数'
  else
    same="$5 tests / $6 pass / $7 fail / $8 skipped"
  fi
  printf '`npm run check` %s tests / %s pass / %s fail / %s skipped；`test:empty-home:all` %s；`prompt:snapshot` %s 个场景与快照一致。' \
    "$1" "$2" "$3" "$4" "$same" "$9"
}

gate_num() {
  awk -v k="$2" '$2 == k && $3 ~ /^[0-9]+$/ { v = $3 } END { if (v != "") print v }' "$1"
}

if [ "$SKIP_GATE" -eq 1 ]; then
  warn "⏭  --skip-gate 演练模式：不跑门禁，门禁数字用 --gate-numbers 给的假值 $GATE_NUMBERS"
  IFS='/' read -r gt gp gf gs gscenes <<< "$GATE_NUMBERS"
  for v in "$gt" "$gp" "$gf" "$gs"; do
    [[ "${v:-}" =~ ^[0-9]+$ ]] || die "--gate-numbers 格式应为 tests/pass/fail/skipped[/scenes]，收到：$GATE_NUMBERS"
  done
  gscenes="${gscenes:-5}"
  [[ "$gscenes" =~ ^[0-9]+$ ]] || die "--gate-numbers 的场景数不是数字：$gscenes"
  gate_str="$(build_gate_string "$gt" "$gp" "$gf" "$gs" "$gt" "$gp" "$gf" "$gs" "$gscenes")"
else
  say "跑门禁（flock /tmp/pi-gate.lock 串行，日志 $log_prefix-*.log）"
  {
    echo '#!/usr/bin/env bash'
    echo 'set -uo pipefail'
    printf 'cd %q\n' "$wt_path"
    printf 'npm run check > %q 2>&1 || exit 10\n' "$log_check"
    printf 'npm run test:empty-home:all > %q 2>&1 || exit 11\n' "$log_empty"
    printf 'npm run prompt:snapshot > %q 2>&1 || exit 12\n' "$log_prompt"
  } > "$gate_runner"

  gate_status=0
  flock /tmp/pi-gate.lock bash "$gate_runner" || gate_status=$?
  case "$gate_status" in
    0) : ;;
    10) die "门禁 npm run check 失败：$log_check" ;;
    11) die "门禁 npm run test:empty-home:all 失败：$log_empty" ;;
    12) die "门禁 npm run prompt:snapshot 失败：$log_prompt" ;;
    *) die "门禁异常退出（exit $gate_status），日志见 $log_prefix-*.log" ;;
  esac

  gt="$(gate_num "$log_check" tests)"; gp="$(gate_num "$log_check" pass)"
  gf="$(gate_num "$log_check" fail)";  gs="$(gate_num "$log_check" skipped)"
  et="$(gate_num "$log_empty" tests)"; ep="$(gate_num "$log_empty" pass)"
  ef="$(gate_num "$log_empty" fail)";  es="$(gate_num "$log_empty" skipped)"
  for pair in "check.tests=$gt" "check.pass=$gp" "check.fail=$gf" "check.skipped=$gs" \
              "empty-home.tests=$et" "empty-home.pass=$ep" "empty-home.fail=$ef" "empty-home.skipped=$es"; do
    [[ "${pair#*=}" =~ ^[0-9]+$ ]] || die "门禁日志里抽不到 ${pair%%=*} 数字（不允许退化成 0/空）：$log_check / $log_empty"
  done
  gscenes="$(sed -n 's/.*✓ \([0-9][0-9]*\) 个场景与快照一致.*/\1/p' "$log_prompt" | tail -1)"
  [[ "${gscenes:-}" =~ ^[0-9]+$ ]] || die "prompt:snapshot 日志里找不到「N 个场景与快照一致」：$log_prompt"
  [ "$gf" = "0" ] || die "npm run check 有 $gf 条失败（$log_check）"
  [ "$ef" = "0" ] || die "npm run test:empty-home:all 有 $ef 条失败（$log_empty）"
  gate_str="$(build_gate_string "$gt" "$gp" "$gf" "$gs" "$et" "$ep" "$ef" "$es" "$gscenes")"
  say "门禁数字：$gate_str"
fi

# ---------- 10. 回填 ----------
say "回填 CHANGELOG 的「发版门禁」行（{{COMMIT}} → $base_short，{{GATE}} → 真实数字）"
REL_COMMIT="$base_short" REL_GATE="$gate_str" REL_CHANGELOG="$wt_path/CHANGELOG.md" node <<'NODE'
const fs = require('node:fs');
const { REL_COMMIT, REL_GATE, REL_CHANGELOG } = process.env;
const file = REL_CHANGELOG;
let text = fs.readFileSync(file, 'utf8');
for (const [token, value] of [['{{COMMIT}}', REL_COMMIT], ['{{GATE}}', REL_GATE]]) {
  if (!text.includes(token)) throw new Error(`CHANGELOG 里找不到 ${token} 占位符（notes 被改过？）`);
  text = text.split(token).join(value);
}
const leftover = text.match(/\{\{[A-Za-z_]+\}\}/g);
if (leftover) throw new Error(`CHANGELOG 里还有残留占位符：${[...new Set(leftover)].join(' ')}`);
fs.writeFileSync(file, text);
NODE
say "回填完成，无残留占位符"

# ---------- 11. commit + 分支 ----------
say "commit（--no-verify：全量门禁刚跑过）"
author_name="${PI_BOT_RELEASE_AUTHOR_NAME:-xggaxlc}"
author_email="${PI_BOT_RELEASE_AUTHOR_EMAIL:-905571995@qq.com}"
git -C "$wt_path" add -A
git -C "$wt_path" -c user.name="$author_name" -c user.email="$author_email" \
  commit --quiet --no-verify -m "chore(release): v$VERSION"
sha="$(git -C "$wt_path" rev-parse HEAD)"

git -C "$repo_root" branch -q "release-v$VERSION" "$sha" \
  || die "建分支 release-v$VERSION 失败（同名分支已存在？）"

say "分支 release-v$VERSION → $(git -C "$repo_root" rev-parse --short=8 "release-v$VERSION")"
echo
echo "PREPARE_OK version=$VERSION sha=$sha branch=release-v$VERSION gate=$gt/$gp/$gf/$gs"
echo
say "下一步（跑 publish 的机器上）："
echo "    bash scripts/release-publish.sh --version $VERSION --source <mac|jp-arm|来源路径>"
say "发布成功后再清理现场："
echo "    git -C '$repo_root' worktree remove --force '$wt_path' && git -C '$repo_root' branch -d release-v$VERSION"
