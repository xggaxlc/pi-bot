#!/usr/bin/env bash
#
# release-prepare.sh — 发版「准备」阶段，一条命令跑完：
#   默认先查/等基线 master CI（ci.yml 的 push 全量运行）成功 → 建临时 worktree → npm ci →
#   bump 版本 → 插 CHANGELOG 段落 → 本地增量门禁（或 --full-gate 本机三条全量门禁）→
#   校验只改 3 个发版文件 → commit → 建 release-vX.Y.Z 分支
#
# 用法：
#   bash scripts/release-prepare.sh --version 0.40.25 --notes /tmp/notes-0.40.25.md
#   bash scripts/release-prepare.sh --version 0.40.25 --notes /tmp/notes-0.40.25.md --full-gate
#   bash scripts/release-prepare.sh --version 0.40.25 --notes /tmp/notes-0.40.25.md --dry-run
#
# 准备阶段跑完后，在另一台机器上用 scripts/release-publish.sh 推送 / 打 tag / 发 Release。
# 完整说明见 `bash scripts/release-prepare.sh --help`。
#
# 约定：
#   * --notes 只含「### 更新内容」一段正文，不含 `## vX — 日期` 标题行，标题由本脚本加。
#   * notes 里不要出现任何占位符，也不要写「发版门禁」行（出现占位符即报错退出）；
#     门禁结果不再回填进 CHANGELOG，只体现在门禁日志与 PREPARE_OK 输出里。
#
set -euo pipefail

PROG=release-prepare

say() { printf '==> %s\n' "$*"; }
warn() { printf '%s: %s\n' "$PROG" "$*" >&2; }
die() { warn "✗ $*"; exit 1; }

redact_secrets() {
  printf '%s' "$1" | sed -E 's/(gh[pousr]_|github_pat_)[A-Za-z0-9_]+/<redacted>/g'
}

# CI 门禁失败统一出口：说明原因、给出 --full-gate 手动选项，绝不自动放行或悄悄改跑其它命令。
die_ci() {
  die "复用 CI 门禁未通过：$*
处理办法：确认基线 $base_sha 在 master 上的 ci.yml（event=push）运行 success 后重跑本脚本；如需改在本机跑三条全量门禁，请显式传 --full-gate（--full-gate 不查 CI）。
本脚本不会自动放行，也不会悄悄改跑别的命令。"
}

usage() {
  cat <<'EOF'
用法：
  bash scripts/release-prepare.sh --version <X.Y.Z> --notes <notes.md> [选项]

必填：
  --version X.Y.Z     目标版本号，必须严格大于当前 package.json 里的版本
  --notes <file>      只含「### 更新内容」一段正文的 markdown

门禁模式（三选一）：
  （默认）            复用基线 CI：在 npm ci / 建 worktree 之前查 ci.yml 在基线完整 sha 上的运行，
                      只认 event=push、head_branch=master、head_sha 完全一致的那次；整个 run
                      conclusion=success 才放行。queued / in_progress 会等待（有上限、定期打印进度）；
                      failure / cancelled / 找不到 / 超时 / GitHub 或网络不可用一律非零停下（提示可用
                      --full-gate），绝不自动放行或改跑其它命令。放行后本地补跑：
                        npm run check:static
                        npm run prompt:snapshot
                        node scripts/run-test-tier.mjs --files=<CHANGELOG/版本一致性测试 5 个文件>
  --full-gate         本机手动全量门禁（不查 CI）：与旧行为完全一致，串行跑
                      npm run check、npm run test:empty-home:all、npm run prompt:snapshot
  --skip-gate         跳过 npm ci 与门禁（仅本地演练 bump / CHANGELOG / commit 链路用）；
                      仍会校验只改 3 个发版文件

其它选项：
  --slug <name>       临时 worktree 目录名，默认 release-v<version>
  --base <ref>        基线 ref，默认 origin/master
  --no-fetch          不自动 fetch origin master（默认会 fetch）
  --dry-run           只打印将执行的每一步与将写入的内容，不建 worktree、不改文件、不查 CI、不跑门禁
  -h, --help          显示本帮助

复用 CI 模式的环境变量（一般不用改）：
  PI_BOT_RELEASE_GH_REPO              GitHub owner/repo（默认从 origin URL 解析，非 GitHub 则 xggaxlc/pi-bot）
  PI_BOT_RELEASE_CI_TIMEOUT_SECONDS   等待运行中 CI 的超秒数（默认 1800 秒，正整数）
  PI_BOT_RELEASE_CI_POLL_SECONDS      轮询间隔秒数（默认：gh 鉴权可用时 20s；匿名 curl 时 65s 以避开 60 次/时限流）
  查询方式：gh 在且 gh api rate_limit --silent 通过时用 gh api（走 gh 自身鉴权）；否则用 curl 匿名查公开仓库
  API（仓库是公开的，不发送也不打印任何令牌）。任何查询失败都会中止，不会自动切换成放行。

提交前硬校验：
  git add -A 后相对基线的暂存改动必须恰好是 CHANGELOG.md、package.json、web/package.json 三个文件，
  多一个、少一个、或改了别的文件都非零退出且不 commit、不建分支（所有门禁模式都校验）。

成功时打印一行：PREPARE_OK version=… sha=… branch=… gate=…
  gate 取值（空格分隔的单 token，release-publish.sh 不解析该字段）：
    gate=ci-<runId>           复用了哪次基线 master CI（run id；stdout 同时打印该 run 的 URL）
    gate=full-<t>/<p>/<f>/<s> 本机 --full-gate 跑过全量（tests/pass/fail/skipped）
    gate=skipped              --skip-gate 演练未跑门禁
EOF
}

VERSION=""
NOTES=""
SLUG=""
BASE_REF="origin/master"
DO_FETCH=1
DRY_RUN=0
FULL_GATE=0
SKIP_GATE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --version) VERSION="${2:-}"; shift 2 || die "--version 缺少参数" ;;
    --notes) NOTES="${2:-}"; shift 2 || die "--notes 缺少参数" ;;
    --slug) SLUG="${2:-}"; shift 2 || die "--slug 缺少参数" ;;
    --base) BASE_REF="${2:-}"; shift 2 || die "--base 缺少参数" ;;
    --no-fetch) DO_FETCH=0; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --full-gate) FULL_GATE=1; shift ;;
    --skip-gate) SKIP_GATE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数：$1（--help 看用法）" ;;
  esac
done

[ -n "$VERSION" ] || { usage >&2; die "缺少 --version"; }
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "--version 必须是 X.Y.Z 形式，收到：$VERSION"
[ -n "$NOTES" ] || { usage >&2; die "缺少 --notes"; }
[ -f "$NOTES" ] || die "--notes 文件不存在：$NOTES"
if [ "$FULL_GATE" -eq 1 ] && [ "$SKIP_GATE" -eq 1 ]; then
  die "--full-gate 与 --skip-gate 不能同时使用"
fi
if [ -n "${PI_BOT_RELEASE_CI_TIMEOUT_SECONDS:-}" ]; then
  [[ "$PI_BOT_RELEASE_CI_TIMEOUT_SECONDS" =~ ^[0-9]+$ ]] && [ "$PI_BOT_RELEASE_CI_TIMEOUT_SECONDS" -gt 0 ] \
    || die "PI_BOT_RELEASE_CI_TIMEOUT_SECONDS 必须是正整数，收到：$PI_BOT_RELEASE_CI_TIMEOUT_SECONDS"
fi
if [ -n "${PI_BOT_RELEASE_CI_POLL_SECONDS:-}" ]; then
  [[ "$PI_BOT_RELEASE_CI_POLL_SECONDS" =~ ^[0-9]+(\.[0-9]+)?$ ]] \
    && awk -v v="$PI_BOT_RELEASE_CI_POLL_SECONDS" 'BEGIN { exit !(v + 0 > 0) }' \
    || die "PI_BOT_RELEASE_CI_POLL_SECONDS 必须是正数，收到：$PI_BOT_RELEASE_CI_POLL_SECONDS"
fi

# ---------- 定位仓库 ----------
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ "$(basename "$script_dir")" = "scripts" ] || die "脚本必须放在仓库的 scripts/ 目录下（当前：$script_dir）"
repo_root="$(cd "$script_dir/.." && pwd)"
git -C "$repo_root" rev-parse --git-dir >/dev/null 2>&1 || die "$repo_root 不是 git 仓库"

[ -n "$SLUG" ] || SLUG="release-v$VERSION"
wt_path="$repo_root/.worktrees/$SLUG"

log_prefix="${TMPDIR:-/tmp}/release-gate-$VERSION"
log_check="$log_prefix-check.log"
log_empty="$log_prefix-empty-home.log"
log_prompt="$log_prefix-prompt.log"
log_static="$log_prefix-static.log"
log_meta_tests="$log_prefix-meta-tests.log"
gate_runner="$log_prefix-runner.sh"

# CHANGELOG / 版本号一致性测试：读仓库真实 CHANGELOG.md / package.json，而不是临时夹具的测试。
# 除四个 changelog 测试外，upgrade-guard 的 G-10a 用例按 package.json 的 version 去 CHANGELOG 找 v<当前版本> 段，
# 只有 bump + 写完 CHANGELOG 之后才验得出来（基线 CI 跑的是 bump 前的提交，覆盖不到这一步）。
release_meta_files="test/about-changelog.test.ts,test/changelog-sections.test.ts,test/changelog-theme-labels.test.ts,test/changelog-unreleased.test.ts,test/upgrade-guard.test.ts"
release_meta_count="$(printf '%s' "$release_meta_files" | awk -F',' '{print NF}')"

CI_REUSED_RUN_ID=""
CI_REUSED_URL=""
GH_REPO=""
CI_CLIENT=""
CI_POLL_SECONDS=0
CI_TIMEOUT_SECONDS=0
CI_API_ERR=""
ci_body_file=""
ci_hdr_file=""
ci_err_file=""
ci_parse_file=""

cleanup_ci_tmp() {
  local f
  for f in "$ci_body_file" "$ci_hdr_file" "$ci_err_file" "$ci_parse_file"; do
    if [ -n "$f" ]; then rm -f "$f"; fi
  done
  ci_body_file=""; ci_hdr_file=""; ci_err_file=""; ci_parse_file=""
  return 0
}

on_exit() {
  local code="${1:-0}"
  cleanup_ci_tmp
  if [ "$code" -eq 0 ]; then return 0; fi
  warn "✗ 发版准备失败（exit $code），现场保留供排查："
  if [ -d "${wt_path:-}" ]; then warn "  worktree：$wt_path"; fi
  warn "  门禁日志：$log_prefix-*.log（存在则看）"
  if [ -d "${wt_path:-}" ]; then
    warn "  确认不再需要后清理：git -C '$repo_root' worktree remove --force '$wt_path'"
  fi
  warn "  本脚本不会自动删 worktree / 分支，避免把日志一起删掉。"
  return 0
}
trap 'on_exit "$?"' EXIT

# ---------- 复用 CI 门禁辅助函数 ----------
resolve_gh_repo() {
  if [ -n "${PI_BOT_RELEASE_GH_REPO:-}" ]; then
    printf '%s' "$PI_BOT_RELEASE_GH_REPO"
    return 0
  fi
  local origin_url parsed
  origin_url="$(git -C "$repo_root" config --get remote.origin.url 2>/dev/null || true)"
  parsed="$(printf '%s' "$origin_url" | sed -nE 's#.*github\.com[:/]([^/]+/[^/.]+)(\.git)?/?$#\1#p' | head -1)"
  printf '%s' "${parsed:-xggaxlc/pi-bot}"
}

# 先确认发版机上 gh 是否可用（装了但 token 失效时 gh api rate_limit 也会失败），再选实现方式。
# 公开仓库允许匿名访问，所以 gh 凭据失效或未装 gh 时回退 curl 匿名查询（不带 Authorization，不碰也不打印令牌）。
select_ci_client() {
  CI_CLIENT=""
  if command -v gh >/dev/null 2>&1 && gh api rate_limit --silent >/dev/null 2>&1; then
    CI_CLIENT="gh"
  elif command -v curl >/dev/null 2>&1; then
    CI_CLIENT="curl"
    if command -v gh >/dev/null 2>&1; then
      warn "gh 已安装但未通过 gh api rate_limit 校验（凭据失效或不可用），改用 curl 匿名查询公开仓库 API（不发送令牌）"
    else
      say "未找到 gh，改用 curl 匿名查询公开仓库 GitHub API（不发送令牌）"
    fi
  else
    die_ci "gh 不可用且本机没有 curl，无法查询 GitHub Actions CI"
  fi

  if [ -n "${PI_BOT_RELEASE_CI_POLL_SECONDS:-}" ]; then
    CI_POLL_SECONDS="$PI_BOT_RELEASE_CI_POLL_SECONDS"
  elif [ "$CI_CLIENT" = "gh" ]; then
    CI_POLL_SECONDS=20
  else
    # GitHub 匿名 API 限额 60 次/小时/IP：65 秒一轮约 55 次/小时，给其它匿名请求留余量。
    CI_POLL_SECONDS=65
  fi
  CI_TIMEOUT_SECONDS="${PI_BOT_RELEASE_CI_TIMEOUT_SECONDS:-1800}"
}

# 查询结果写入 $ci_body_file；失败设置 CI_API_ERR 并 return 1（不在 $( ) 子 shell 里 die）。
fetch_ci_runs() {
  local endpoint="repos/$GH_REPO/actions/workflows/ci.yml/runs?branch=master&event=push&head_sha=$base_sha&per_page=30"
  CI_API_ERR=""
  if [ "$CI_CLIENT" = "gh" ]; then
    if ! gh api "$endpoint" >"$ci_body_file" 2>"$ci_err_file"; then
      CI_API_ERR="gh api 查询失败：$(redact_secrets "$(head -c 400 "$ci_err_file" | tr '\n' ' ')")"
      return 1
    fi
    return 0
  fi

  local http_code rc
  http_code=0
  rc=0
  http_code="$(curl -sS --max-time 30 \
    -H 'Accept: application/vnd.github+json' \
    -H 'X-GitHub-Api-Version: 2022-11-28' \
    -D "$ci_hdr_file" -o "$ci_body_file" -w '%{http_code}' \
    "https://api.github.com/$endpoint" 2>"$ci_err_file")" || rc=$?
  if [ "$rc" -ne 0 ]; then
    CI_API_ERR="网络请求失败（curl exit $rc，GitHub 不可用或网络异常）：$(redact_secrets "$(head -c 300 "$ci_err_file" | tr '\n' ' ')")"
    return 1
  fi
  if [ "$http_code" != "200" ]; then
    local rl_rem
    rl_rem="$(tr 'A-Z' 'a-z' < "$ci_hdr_file" 2>/dev/null | awk '/^x-ratelimit-remaining:/ {gsub(/\r/, "", $2); print $2; exit}' || true)"
    CI_API_ERR="GitHub API 返回 HTTP $http_code（服务端不可用 / 限流 / workflow 或仓库不可访问）${rl_rem:+（x-ratelimit-remaining=$rl_rem）}"
    return 1
  fi
  return 0
}

verify_ci_gate() {
  GH_REPO="$(resolve_gh_repo)"
  [[ "$GH_REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "非法 GitHub 仓库名：$GH_REPO"

  ci_body_file="$(mktemp "${TMPDIR:-/tmp}/release-ci-body-XXXXXX")"
  ci_hdr_file="$(mktemp "${TMPDIR:-/tmp}/release-ci-hdr-XXXXXX")"
  ci_err_file="$(mktemp "${TMPDIR:-/tmp}/release-ci-err-XXXXXX")"
  ci_parse_file="$(mktemp "${TMPDIR:-/tmp}/release-ci-parse-XXXXXX")"
  cat > "$ci_parse_file" <<'NODE'
const fs = require('node:fs');
const [file, expectedSha] = process.argv.slice(2);
let data;
try {
  data = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch (err) {
  console.error(`invalid JSON: ${err.message}`);
  process.exit(2);
}
if (!data || !Array.isArray(data.workflow_runs)) {
  console.error('response missing workflow_runs array');
  process.exit(2);
}
const runs = data.workflow_runs;
const matched = runs
  .filter((r) => r && r.event === 'push' && r.head_branch === 'master' && r.head_sha === expectedSha && r.id != null)
  .sort((a, b) => Number(b.id || 0) - Number(a.id || 0));
if (matched.length === 0) {
  process.stdout.write(`NONE||||0|${runs.length}\n`);
  process.exit(0);
}
const r = matched[0];
const cell = (v, fallback = '-') => {
  const s = String(v == null ? '' : v).replace(/[|\r\n\t ]+/g, '');
  return s || fallback;
};
process.stdout.write([
  cell(r.id),
  cell(r.status, 'unknown'),
  cell(r.conclusion, '-'),
  cell(r.html_url, '-'),
  String(matched.length),
  String(runs.length),
].join('|') + '\n');
NODE

  select_ci_client
  say "复用基线 CI 门禁：repo=$GH_REPO workflow=ci.yml head_sha=$base_sha client=$CI_CLIENT（超时 ${CI_TIMEOUT_SECONDS}s，轮询间隔 ${CI_POLL_SECONDS}s）"

  local start_sec=$SECONDS
  local poll_no=0
  local parsed ci_run_id ci_run_status ci_run_conclusion ci_run_url ci_matched ci_returned
  while true; do
    local elapsed=$(( SECONDS - start_sec ))
    if [ "$poll_no" -gt 0 ] && [ "$elapsed" -ge "$CI_TIMEOUT_SECONDS" ]; then
      die_ci "等待基线 CI 超时（已等 ${elapsed}s，上限 ${CI_TIMEOUT_SECONDS}s）：ci.yml push 运行未在限定时间内成功（最后状态 status=${ci_run_status:-未知}）"
    fi
    if ! fetch_ci_runs; then
      die_ci "GitHub CI 查询失败：$CI_API_ERR"
    fi
    if ! parsed="$(node "$ci_parse_file" "$ci_body_file" "$base_sha" 2>"$ci_err_file")"; then
      die_ci "解析 GitHub Actions 返回 JSON 失败（返回内容格式异常）：$(redact_secrets "$(head -c 200 "$ci_err_file" | tr '\n' ' ')")"
    fi
    IFS='|' read -r ci_run_id ci_run_status ci_run_conclusion ci_run_url ci_matched ci_returned <<< "$parsed"
    poll_no=$((poll_no + 1))

    if [ "$ci_run_id" = "NONE" ]; then
      die_ci "找不到基线 $base_sha 的 ci.yml push 运行（要求 event=push、head_branch=master、head_sha 完全一致；API 返回 ${ci_returned} 条、按条件筛后 0 条）。可能只有 PR CI、head_sha 不一致，或 push CI 尚未创建。"
    fi

    if [ "$ci_run_status" != "completed" ]; then
      say "CI run #$ci_run_id 仍在进行（status=$ci_run_status，已等 ${elapsed}s / 上限 ${CI_TIMEOUT_SECONDS}s，第 $poll_no 次查询）：$ci_run_url"
      sleep "$CI_POLL_SECONDS"
      continue
    fi

    if [ "$ci_run_conclusion" != "success" ]; then
      die_ci "基线 $base_sha 的 ci.yml push 运行 #$ci_run_id 已结束，但 conclusion=$ci_run_conclusion（不是 success）：$ci_run_url"
    fi

    CI_REUSED_RUN_ID="$ci_run_id"
    CI_REUSED_URL="$ci_run_url"
    say "基线 CI 已通过：run #$CI_REUSED_RUN_ID conclusion=success（$CI_REUSED_URL；共查询 $poll_no 次）"
    cleanup_ci_tmp
    return 0
  done
}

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
if grep -qE '^##[[:space:]]+v[0-9]' "$NOTES"; then
  die "notes 里不要写 \`## vX — 日期\` 标题行，脚本会自己加"
fi
bad_tokens="$(grep -oE '\{\{[A-Za-z_]+\}\}' "$NOTES" || true)"
[ -z "$bad_tokens" ] || die "notes 里不要出现任何占位符：$(printf '%s' "$bad_tokens" | tr '\n' ' ')"

rel_date="$(TZ=Asia/Shanghai date +%F)"
heading="## v$VERSION — $rel_date"

# ---------- 4. dry-run ----------
if [ "$DRY_RUN" -eq 1 ]; then
  dry_pre_step=""
  dry_deps_step=""
  dry_gate_step=""
  if [ "$SKIP_GATE" -eq 1 ]; then
    dry_pre_step="  0) --skip-gate 演练模式：跳过 CI 查询、跳过 npm ci 与门禁"
    dry_deps_step="  2) 跳过 npm ci（--skip-gate）"
    dry_gate_step="  5) 跳过门禁（gate=skipped）"
  elif [ "$FULL_GATE" -eq 1 ]; then
    dry_pre_step="  0) --full-gate 模式：不查 CI，改在发版 worktree 本机跑三条全量门禁"
    dry_deps_step="  2) cd $wt_path && npm ci && cd web && npm ci"
    dry_gate_step="  5) flock /tmp/pi-gate.lock 串行跑本机全量门禁（日志落 $log_prefix-*.log，gate=full-…）：
       npm run check
       npm run test:empty-home:all
       npm run prompt:snapshot"
  else
    dry_pre_step="  0) 在 npm ci / 建 worktree 之前查 GitHub CI（ci.yml，event=push、head_branch=master、head_sha=$base_sha）：
     等整个 run conclusion=success（运行中定期打印进度并等待，上限由 PI_BOT_RELEASE_CI_TIMEOUT_SECONDS 控制，默认 1800s）；
     failure / cancelled / 找不到 / 超时 / GitHub 不可用一律非零退出，不自动放行（可显式 --full-gate）。"
    dry_deps_step="  2) cd $wt_path && npm ci && cd web && npm ci"
    dry_gate_step="  5) 复用 CI run <runId> 的全量测试结论（gate=ci-<runId>），并在 worktree 里跑：
       npm run check:static
       npm run prompt:snapshot
       HOME=\$(mktemp -d) PI_BOT_DATA=\$(mktemp -d) PI_BOT_TEST=1 node scripts/run-test-tier.mjs --files=$release_meta_files"
  fi
  cat <<EOF

[dry-run] 将执行的步骤：
$dry_pre_step
  1) git -C $repo_root worktree add --detach $wt_path $base_short
$dry_deps_step
  3) 把 package.json / web/package.json 的 version 改成 $VERSION
  4) 清空 CHANGELOG「未发布」段，并在第一条 \`## v\` 之前插入下面这一段：

----- BEGIN CHANGELOG SECTION -----
$heading

$(cat "$NOTES")
----- END CHANGELOG SECTION -----

$dry_gate_step
  6) git add -A 并校验相对基线 $base_short 的暂存改动恰好只有 CHANGELOG.md、package.json、web/package.json（多一个文件即中止、不 commit）
  7) git -c user.name=<作者> -c user.email=<邮箱> commit --no-verify -m "chore(release): v$VERSION"（仅在此临时 worktree；原因：上述门禁已覆盖）
  8) git -C $repo_root branch release-v$VERSION <新 commit>
  9) 打印 PREPARE_OK … gate=…

[dry-run] 没有查 CI、没有建 worktree、没有改任何文件、没有跑门禁、没有 commit。
EOF
  exit 0
fi

# ---------- 4.5 复用 CI 门禁前置查询（在 npm ci 之前尽早做） ----------
if [ "$SKIP_GATE" -eq 0 ] && [ "$FULL_GATE" -eq 0 ]; then
  verify_ci_gate
fi

# ---------- 5. 建 worktree ----------
say "建 detached worktree：$wt_path（基线 $base_short）"
git -C "$repo_root" worktree add --quiet --detach "$wt_path" "$base_sha"
say "worktree 就绪：$(git -C "$wt_path" rev-parse --short=8 HEAD)"

# ---------- 6. 依赖 ----------
if [ "$SKIP_GATE" -eq 1 ]; then
  warn "⏭  --skip-gate 演练模式：跳过 npm ci（门禁也不会跑），只验证 bump / CHANGELOG / commit 链路"
else
  say "npm ci（根 + web，日志 ${TMPDIR:-/tmp}/release-deps-$VERSION-*.log）"
  ( cd "$wt_path" && npm ci >"${TMPDIR:-/tmp}/release-deps-$VERSION-root.log" 2>&1 ) \
    || die "根目录 npm ci 失败：${TMPDIR:-/tmp}/release-deps-$VERSION-root.log"
  ( cd "$wt_path/web" && npm ci >"${TMPDIR:-/tmp}/release-deps-$VERSION-web.log" 2>&1 ) \
    || die "web/ npm ci 失败：${TMPDIR:-/tmp}/release-deps-$VERSION-web.log"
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

say "在 CHANGELOG.md 顶部插入 $heading 的「### 更新内容」段（顺序硬约束：先 bump + 写 CHANGELOG，再跑门禁）"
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
gate_num() {
  awk -v k="$2" '$2 == k && $3 ~ /^[0-9]+$/ { v = $3 } END { if (v != "") print v }' "$1"
}

# test:empty-home:all runs in multiple argv batches via run-full-tests.mjs, printing one summary block per batch.
gate_sum() {
  awk -v k="$2" '($1 == "#" || $1 == "ℹ") && $2 == k && $3 ~ /^[0-9]+$/ { s += $3; found = 1 } END { if (found) print s }' "$1"
}

if [ "$SKIP_GATE" -eq 1 ]; then
  warn "⏭  --skip-gate 演练模式：不跑门禁，只验证 bump / CHANGELOG / commit 链路"
  gate_field="skipped"
  commit_reason="--skip-gate 演练模式（仅本地演练链路）"
elif [ "$FULL_GATE" -eq 1 ]; then
  say "跑本机全量门禁 --full-gate（不查 CI；flock /tmp/pi-gate.lock 串行，日志 $log_prefix-*.log）"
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
  et="$(gate_sum "$log_empty" tests)"; ep="$(gate_sum "$log_empty" pass)"
  ef="$(gate_sum "$log_empty" fail)";  es="$(gate_sum "$log_empty" skipped)"
  for pair in "check.tests=$gt" "check.pass=$gp" "check.fail=$gf" "check.skipped=$gs" \
              "empty-home.tests=$et" "empty-home.pass=$ep" "empty-home.fail=$ef" "empty-home.skipped=$es"; do
    [[ "${pair#*=}" =~ ^[0-9]+$ ]] || die "门禁日志里抽不到 ${pair%%=*} 数字（不允许退化成 0/空）：$log_check / $log_empty"
  done
  gscenes="$(sed -n 's/.*✓ \([0-9][0-9]*\) 个场景与快照一致.*/\1/p' "$log_prompt" | tail -1)"
  [[ "${gscenes:-}" =~ ^[0-9]+$ ]] || die "prompt:snapshot 日志里找不到「N 个场景与快照一致」：$log_prompt"
  [ "$gf" = "0" ] || die "npm run check 有 $gf 条失败（$log_check）"
  [ "$ef" = "0" ] || die "npm run test:empty-home:all 有 $ef 条失败（$log_empty）"
  say "本机全量门禁数字：check $gt/$gp/$gf/$gs，empty-home $et/$ep/$ef/$es，prompt:snapshot $gscenes 个场景"
  gate_field="full-$gt/$gp/$gf/$gs"
  commit_reason="本机 --full-gate 三条全量门禁刚跑过"
else
  say "复用 CI run #$CI_REUSED_RUN_ID 的全量测试结论；本地补跑 check:static、prompt:snapshot、CHANGELOG/版本一致性测试（flock 串行，日志 $log_prefix-*.log）"
  {
    echo '#!/usr/bin/env bash'
    echo 'set -uo pipefail'
    printf 'cd %q\n' "$wt_path"
    printf 'npm run check:static > %q 2>&1 || exit 20\n' "$log_static"
    printf 'npm run prompt:snapshot > %q 2>&1 || exit 21\n' "$log_prompt"
    printf 'HOME="$(mktemp -d)" PI_BOT_DATA="$(mktemp -d)" PI_BOT_TEST=1 node scripts/run-test-tier.mjs --files=%q > %q 2>&1 || exit 22\n' "$release_meta_files" "$log_meta_tests"
  } > "$gate_runner"

  gate_status=0
  flock /tmp/pi-gate.lock bash "$gate_runner" || gate_status=$?
  case "$gate_status" in
    0) : ;;
    20) die "门禁 npm run check:static 失败：$log_static" ;;
    21) die "门禁 npm run prompt:snapshot 失败：$log_prompt" ;;
    22) die "门禁 CHANGELOG/版本一致性测试失败（run-test-tier.mjs --files）：$log_meta_tests" ;;
    *) die "本地增量门禁异常退出（exit $gate_status），日志见 $log_prefix-*.log" ;;
  esac

  gscenes="$(sed -n 's/.*✓ \([0-9][0-9]*\) 个场景与快照一致.*/\1/p' "$log_prompt" | tail -1)"
  [[ "${gscenes:-}" =~ ^[0-9]+$ ]] || die "prompt:snapshot 日志里找不到「N 个场景与快照一致」：$log_prompt"
  meta_line="$(sed -n '/\[run-test-tier\] Done: [0-9][0-9]*\/[0-9][0-9]* passed/p' "$log_meta_tests" | tail -1)"
  meta_pass="$(printf '%s' "$meta_line" | sed -n 's/.*Done: \([0-9][0-9]*\)\/[0-9][0-9]* passed.*/\1/p')"
  meta_total="$(printf '%s' "$meta_line" | sed -n 's/.*Done: [0-9][0-9]*\/\([0-9][0-9]*\) passed.*/\1/p')"
  if [ "$meta_pass" != "$release_meta_count" ] || [ "$meta_total" != "$release_meta_count" ]; then
    die "CHANGELOG/版本一致性测试通过数不是 $release_meta_count/$release_meta_count（不允许退化成 0 个或漏跑）：$log_meta_tests"
  fi
  say "复用 CI + 本地增量门禁通过：CI run #$CI_REUSED_RUN_ID ✓，check:static ✓，prompt:snapshot $gscenes 个场景 ✓，CHANGELOG/版本测试 $meta_pass/$meta_total ✓"
  gate_field="ci-$CI_REUSED_RUN_ID"
  commit_reason="已复用基线 CI run #$CI_REUSED_RUN_ID（全量测试 success）且本地 check:static / prompt:snapshot / CHANGELOG与版本一致性测试刚跑过"
fi

# ---------- 10. 校验只改 3 个文件 + commit + 分支 ----------
say "校验相对基线 $base_short 的改动只有发版三个文件（CHANGELOG.md、package.json、web/package.json）"
git -C "$wt_path" add -A
actual_changed="$(git -C "$wt_path" diff --cached --name-only "$base_sha" | LC_ALL=C sort)"
expected_changed="$(printf '%s\n' CHANGELOG.md package.json web/package.json | LC_ALL=C sort)"
if [ "$actual_changed" != "$expected_changed" ]; then
  die "相对基线的改动超出允许范围（多一个文件或漏改都拒绝提交）。实际暂存改动：
$(printf '%s' "$actual_changed" | sed 's/^/    /' || true)
要求恰好为：
$(printf '%s' "$expected_changed" | sed 's/^/    /')
未生成发版提交。请检查是否有脚本/测试在 worktree 里写了额外文件：$wt_path"
fi

say "commit（--no-verify：$commit_reason，不重复跑 pre-commit 选测）"
author_name="${PI_BOT_RELEASE_AUTHOR_NAME:-xggaxlc}"
author_email="${PI_BOT_RELEASE_AUTHOR_EMAIL:-905571995@qq.com}"
git -C "$wt_path" -c user.name="$author_name" -c user.email="$author_email" \
  commit --quiet --no-verify -m "chore(release): v$VERSION"
sha="$(git -C "$wt_path" rev-parse HEAD)"

git -C "$repo_root" branch -q "release-v$VERSION" "$sha" \
  || die "建分支 release-v$VERSION 失败（同名分支已存在？）"

say "分支 release-v$VERSION → $(git -C "$repo_root" rev-parse --short=8 "release-v$VERSION")"
echo
echo "PREPARE_OK version=$VERSION sha=$sha branch=release-v$VERSION gate=$gate_field"
echo
say "下一步（跑 publish 的机器上）："
echo "    bash scripts/release-publish.sh --version $VERSION --source <dev-box|dev-vps|来源路径>"
say "发布成功后再清理现场："
echo "    git -C '$repo_root' worktree remove --force '$wt_path' && git -C '$repo_root' branch -d release-v$VERSION"
