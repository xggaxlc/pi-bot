#!/usr/bin/env bash
#
# pre-commit 快检：只兜「我改的这坨没炸」（typecheck + lint + 直接相关测试子集）。
#
# 全量测试门禁由 CI 跑（master push 在全新空 HOME 下跑全量）；正式发版默认复用基线 master CI（release-prepare.sh），
# 仅 `--full-gate` 才在发版本机跑三条全量门禁；
# 日常开发与本地提交默认**绝不**因热点文件静默回退到 490+ 文件的全量测试。
# 如确需在本地强制全量，可设环境变量 `PI_CHECK_FULL=1`。
# 逃生口：`git commit --no-verify`。
#
# 选测规则在 scripts/select-affected-tests.mjs；本脚本负责环境清理、并发锁，
# 以及按模式跑 typecheck / lint / test。
set -euo pipefail

# git 会把 GIT_DIR / GIT_INDEX_FILE 等导出给钩子；测试里那些真跑 git 的夹具
# （cli-update / upgrade-guard：git init + add + commit）会继承它们，把提交打进
# 当前 worktree 的分支，甚至把 core.bare 设成 true。必须先清掉这几个变量。
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES

repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"

# 多个 worktree 并发提交时串行化，避免互相踩端口 / 临时目录 / 门禁锁。
# mac 上 flock 是 brew 装的（/opt/homebrew/bin/flock），不一定在 PATH 里。
if [ -z "${PI_PRECOMMIT_LOCKED:-}" ]; then
  flock_bin="$(command -v flock || true)"
  if [ -n "$flock_bin" ]; then
    export PI_PRECOMMIT_LOCKED=1
    exec "$flock_bin" /tmp/pi-gate.lock bash "$repo_root/scripts/precommit-check.sh"
  fi
  echo "precommit: 未找到 flock，跳过并发锁（并行提交时可能互相踩）" >&2
fi

tsx_bin="./node_modules/.bin/tsx"
if [ ! -x "$tsx_bin" ]; then
  echo "precommit: 缺 ./node_modules/.bin/tsx，先 npm ci（逃生口：git commit --no-verify）" >&2
  exit 1
fi

total="$(node --input-type=module -e "import { listTestFiles } from './scripts/select-affected-tests.mjs'; console.log(listTestFiles(process.cwd()).length);")"

select_out="$(node scripts/select-affected-tests.mjs)"
mode="$(printf '%s\n' "$select_out" | head -n 1)"
tests="$(printf '%s\n' "$select_out" | tail -n +2)"

run_typecheck() {
  echo "precommit: typecheck…"
  npm run --silent typecheck
}

run_lint() {
  echo "precommit: lint…"
  npm run --silent lint
}

run_tests() {
  PI_BOT_DATA="${PI_BOT_DATA:-$(mktemp -d)}" PI_BOT_TEST=1 \
    "$tsx_bin" --test --test-concurrency=8 --import ./test/helpers/tmp-cleanup.ts "$@"
}

case "$mode" in
  mode=docs)
    run_lint
    echo "precommit: lint ✓ tests 跳过（纯文档改动 / 无改动）"
    ;;
  mode=none)
    run_typecheck
    run_lint
    echo "precommit: typecheck ✓ lint ✓ tests 跳过（无直接匹配测试，全量留给 CI / 发版）"
    ;;
  mode=subset)
    count="$(printf '%s\n' "${tests}" | grep -c . || true)"
    run_typecheck
    run_lint
    echo "precommit: 跑 ${count} 个相关测试文件（全量 ${total}）…"
    # shellcheck disable=SC2086  # 选测结果均为测试文件路径且不含空白
    run_tests ${tests}
    echo "precommit: typecheck ✓ lint ✓ tests: ${count} 个文件（全量 ${total}）"
    ;;
  mode=full)
    run_typecheck
    run_lint
    echo "precommit: 跑全量测试（PI_CHECK_FULL=1，${total} 个文件）…"
    # 与 total 同源走 listTestFiles，由 node 分批把文件列表传给 tsx --test，跳过 fixtures/helpers 等目录且不经 shell 展开。
    node scripts/run-full-tests.mjs
    echo "precommit: typecheck ✓ lint ✓ tests: 全量 ${total} 个文件"
    ;;
  *)
    echo "precommit: 选择器输出异常（$mode），仅跑 typecheck + lint" >&2
    run_typecheck
    run_lint
    ;;
esac
