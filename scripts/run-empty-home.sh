#!/usr/bin/env bash
#
# `npm run test:empty-home` 的实现：用空 HOME 跑「会读 HOME」的测试文件（清单见
# test/empty-home-files.txt），防「测试偷偷依赖本机状态」。
#
# 全量等价命令（夜间 / CI 口径）见 `npm run test:empty-home:all`。
#
# 先跑守卫再跑测试：清单过期就直接退出码 1，不浪费一轮测试时间。
# 同一个空 HOME 既给守卫、也给测试用（只 mkdtemp 一次），保证两侧看到的环境一致。
set -euo pipefail

cd "$(dirname "$0")/.."

tsx_bin="./node_modules/.bin/tsx"
if [ ! -x "$tsx_bin" ]; then
  echo "test:empty-home: 缺 ./node_modules/.bin/tsx，先 npm ci" >&2
  exit 1
fi

home="$(mktemp -d)"
data="${PI_BOT_DATA:-$(mktemp -d)}"
export HOME="$home"
export PI_BOT_DATA="$data"
export PI_BOT_TEST=1

node scripts/check-empty-home-manifest.mjs

files="$(node scripts/check-empty-home-manifest.mjs --print)"
count="$(printf '%s\n' "$files" | grep -c . || true)"
total="$(node --input-type=module -e "import { listTestFiles } from './scripts/select-affected-tests.mjs'; console.log(listTestFiles(process.cwd()).length);")"
echo "test:empty-home: 跑清单里 $count/$total 个文件（HOME=$HOME）"

# shellcheck disable=SC2086  # 清单内均为测试文件路径且不含空白
"$tsx_bin" --test --test-concurrency=8 --import ./test/helpers/tmp-cleanup.ts $files
