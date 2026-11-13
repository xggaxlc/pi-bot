#!/usr/bin/env bash
# 可复现地编出自带的静态 bwrap（linux-x64 + linux-arm64），写进 vendor/bwrap/。决策 D233 补充。
#
# 为什么不用 CI / 不在 npm 安装时下载：网页升级只做 `git fetch` + `merge --ff-only`，lockfile 不变就不跑
# npm ci，postinstall 下载在升级时根本不会触发；所以二进制直接入库，随 git 一起到用户机器上。
#
# 全部输入钉死版本 + SHA256（下面四个常量），只用一套 zig 工具链交叉编译两个架构（musl 静态链接）。
# 宿主机只需要：bash、curl、tar、xz、sha256sum、grep、sed。x86_64 和 aarch64 宿主都能跑，
# 两边编出来的字节应该一致（`--check` 会对比 vendor/bwrap/SHA256SUMS）。
#
# 用法：
#   scripts/build-bwrap.sh            # 重新编译并覆盖 vendor/bwrap/
#   scripts/build-bwrap.sh --check    # 重新编译到临时目录，和入库的 SHA256SUMS 对比，不改文件
set -euo pipefail

BWRAP_VERSION=0.13.1
BWRAP_SHA256=0e85c8702248b8dd64144f594147553650cdd0e4c951690345faace79c217c4d
LIBCAP_VERSION=2.78
LIBCAP_SHA256=0d621e562fd932ccf67b9660fb018e468a683d7b827541df27813228c996bb11
ZIG_VERSION=0.15.2
ZIG_SHA256_x86_64=02aa270f183da276e5b5920b1dac44a63f1a49e55050ebde3aecc9eb82f93239
ZIG_SHA256_aarch64=958ed7d1e00d0ea76590d27666efbf7a932281b3d7ba0c6b01b0ff26498f667f

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VENDOR="$ROOT/vendor/bwrap"
MODE="${1:-build}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/pi-bot-bwrap-build.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

fetch() { # url sha256 out
  curl -fsSL --retry 3 -o "$3" "$1"
  echo "$2  $3" | sha256sum -c --quiet - || { echo "SHA256 不符：$1" >&2; exit 1; }
}

HOST_ARCH="$(uname -m)"
case "$HOST_ARCH" in
  x86_64) ZIG_SHA256=$ZIG_SHA256_x86_64 ;;
  aarch64|arm64) HOST_ARCH=aarch64; ZIG_SHA256=$ZIG_SHA256_aarch64 ;;
  *) echo "不支持的宿主架构：$HOST_ARCH" >&2; exit 1 ;;
esac

cd "$WORK"
fetch "https://ziglang.org/download/$ZIG_VERSION/zig-$HOST_ARCH-linux-$ZIG_VERSION.tar.xz" "$ZIG_SHA256" zig.tar.xz
fetch "https://github.com/containers/bubblewrap/releases/download/v$BWRAP_VERSION/bubblewrap-$BWRAP_VERSION.tar.xz" "$BWRAP_SHA256" bwrap.tar.xz
fetch "https://mirrors.edge.kernel.org/pub/linux/libs/security/linux-privs/libcap2/libcap-$LIBCAP_VERSION.tar.xz" "$LIBCAP_SHA256" libcap.tar.xz
mkdir zig src
tar -xJf zig.tar.xz -C zig --strip-components=1
tar -xJf bwrap.tar.xz -C src
tar -xJf libcap.tar.xz -C src
ZIG="$WORK/zig/zig"
export ZIG_GLOBAL_CACHE_DIR="$WORK/zig-cache" ZIG_LOCAL_CACHE_DIR="$WORK/zig-cache"
BW="$WORK/src/bubblewrap-$BWRAP_VERSION"
LC="$WORK/src/libcap-$LIBCAP_VERSION/libcap"

# libcap 的 cap_names.h：和上游 Makefile 一样，从内核头生成名字表，再用宿主机程序 _makenames 展开。
grep -E '^#define[[:space:]]+CAP_[A-Z0-9_]+[[:space:]]+[0-9]+[[:space:]]*$' "$LC/include/uapi/linux/capability.h" \
  | sed -e 's/^#define[[:space:]]\+/{"/' -e 's/[[:space:]]*$/},/' -e 's/[[:space:]]\+/",/' \
        -e 'y/ABCDEFGHIJKLMNOPQRSTUVWXYZ/abcdefghijklmnopqrstuvwxyz/' > "$LC/cap_names.list.h"
"$ZIG" cc -target "$HOST_ARCH-linux-musl" -O2 "$LC/_makenames.c" -I"$LC" -o "$WORK/_makenames"
"$WORK/_makenames" > "$LC/cap_names.h"

printf '#define PACKAGE_STRING "bubblewrap %s"\n' "$BWRAP_VERSION" > "$BW/config.h"

OUT="$WORK/out"
for pair in x64:x86_64 arm64:aarch64; do
  name="${pair%%:*}"; arch="${pair##*:}"
  target="$arch-linux-musl"
  objs=()
  for f in cap_alloc cap_proc cap_extint cap_flag cap_text cap_file cap_syscalls; do
    "$ZIG" cc -target "$target" -O2 -fno-sanitize=undefined -ffile-prefix-map="$WORK"=. \
      -D_LIBPSX_PTHREAD_LINKAGE -Dlinux -D_LARGEFILE64_SOURCE -D_FILE_OFFSET_BITS=64 \
      -I"$LC/include/uapi" -I"$LC/include" -I"$LC" -c "$LC/$f.c" -o "$WORK/$name-$f.o"
    objs+=("$WORK/$name-$f.o")
  done
  mkdir -p "$OUT/linux-$name"
  "$ZIG" cc -target "$target" -O2 -static -s -fno-sanitize=undefined -ffile-prefix-map="$WORK"=. \
    -D_GNU_SOURCE -I"$BW" -I"$LC/include" \
    "$BW/bubblewrap.c" "$BW/bind-mount.c" "$BW/network.c" "$BW/utils.c" "$BW/chroot_realpath.c" "$BW/safe_openat.c" \
    "${objs[@]}" -o "$OUT/linux-$name/bwrap"
  chmod 0755 "$OUT/linux-$name/bwrap"
done
( cd "$OUT" && sha256sum linux-x64/bwrap linux-arm64/bwrap > SHA256SUMS )

if [ "$MODE" = "--check" ]; then
  if diff -u "$VENDOR/SHA256SUMS" "$OUT/SHA256SUMS"; then echo "build-bwrap: 重新编译结果与入库一致"; else echo "build-bwrap: 和入库的 SHA256SUMS 不一致" >&2; exit 1; fi
  exit 0
fi

mkdir -p "$VENDOR"
for name in x64 arm64; do
  mkdir -p "$VENDOR/linux-$name"
  install -m 0755 "$OUT/linux-$name/bwrap" "$VENDOR/linux-$name/bwrap"
done
cp "$OUT/SHA256SUMS" "$VENDOR/SHA256SUMS"
cp "$BW/COPYING" "$VENDOR/COPYING.bubblewrap"
cp "$WORK/src/libcap-$LIBCAP_VERSION/License" "$VENDOR/COPYING.libcap"
cat "$VENDOR/SHA256SUMS"
