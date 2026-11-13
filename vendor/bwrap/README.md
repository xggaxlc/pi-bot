# 自带的 bubblewrap（D233 补充）

pi-bot 的本机命令沙箱在 Linux 上用 [bubblewrap](https://github.com/containers/bubblewrap)（`bwrap`）。系统 PATH 里有能用的
`bwrap` 时用系统的；没有（或起不来）时用这里自带的静态版。

| 文件 | 说明 |
| --- | --- |
| `linux-x64/bwrap` | x86_64，musl 静态链接 |
| `linux-arm64/bwrap` | aarch64，musl 静态链接 |
| `SHA256SUMS` | 两个二进制的 SHA256；`src/runtime/bundled-bwrap.ts` 里另有一份同样的常量，执行前逐次校验 |
| `COPYING.bubblewrap` | bubblewrap 的许可证：源码声明 LGPL-2.0-or-later，上游随附的全文是 LGPL 2.1（原样拷贝自源码包的 `COPYING`） |
| `COPYING.libcap` | libcap 的许可证：BSD-3-Clause 或 GPL-2.0-only 二选一（原样拷贝自源码包的 `License`） |

## 来源与构建

- bubblewrap **v0.13.1**：<https://github.com/containers/bubblewrap/releases/tag/v0.13.1>
  （`bubblewrap-0.13.1.tar.xz`，SHA256 `0e85c8702248b8dd64144f594147553650cdd0e4c951690345faace79c217c4d`，与发布页一致）
- libcap **2.78**（bwrap 唯一的库依赖，静态链接进去）：<https://mirrors.edge.kernel.org/pub/linux/libs/security/linux-privs/libcap2/>
  （`libcap-2.78.tar.xz`，SHA256 `0d621e562fd932ccf67b9660fb018e468a683d7b827541df27813228c996bb11`，与 kernel.org 的签名清单一致）
- 工具链：zig **0.15.2**（`zig cc`，目标 `x86_64-linux-musl` / `aarch64-linux-musl`，`-O2 -static -s`）

源码未做任何修改。重新编译、或核对入库的二进制是不是这么编出来的：

```bash
scripts/build-bwrap.sh            # 重新编译并覆盖本目录
scripts/build-bwrap.sh --check    # 编到临时目录，和 SHA256SUMS 对比，不改文件
```

脚本只需要 bash、curl、tar、xz、sha256sum、grep、sed，x86_64 和 aarch64 宿主都能跑，所有下载都校验 SHA256。

按 LGPL 的要求：上面给出了对应源码的出处与校验值，以及完整的构建方法；你可以用修改过的 bubblewrap 源码按同样步骤编出
自己的版本替换这里的文件（同时更新 `SHA256SUMS` 和 `src/runtime/bundled-bwrap.ts` 里的常量）。

## 为什么入库而不是安装时下载

网页上的「升级」只做 `git fetch` + `git merge --ff-only`，lockfile 没变就不跑 `npm ci`，所以 `postinstall` 下载在升级时
根本不会执行；也不依赖 GitHub CI。两个文件合计约 290KB，随代码一起到达，离线也能用。

## Ubuntu 23.10+ 的 AppArmor

Ubuntu 给 `/usr/bin/bwrap` 的 AppArmor 例外按路径生效，管不到这里的文件。用自带版又被 AppArmor 拦住时，网页「设置 → 安全」
和 `pi-bot doctor` 会给出只针对这个路径的 profile（只加 `userns,` 权限）和加载命令。
