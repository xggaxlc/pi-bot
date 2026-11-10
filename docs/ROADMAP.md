# ROADMAP

要做什么。方案原文和完整 PR 表在 [`refactor/00-overview.md`](refactor/00-overview.md)。这里只记**状态**和**下一步**，不把没核对过的项标成已完成。日期口径：2026-11，基线 `4be0d90`。

回滚：本文件和 `architecture/`、`AGENTS.md` 的这一轮都是文档，revert 对应 PR 即可。没有数据迁移。

## 为什么 D-d / D-e 提前

T-k 的注入上限是 8,000 字符（红线全文 + 其余标题 + 导语）。改写前这三项合计 **10,009**，超预算；而且 `identity` 今天仍把 AGENTS **整份**注入，挂在本仓库的 Bot 每轮多付约 7.2k token。先把 AGENTS 压短，T-k 一落地预算就够用，不必再等 Phase 3。

D-d 本轮只做了承接 AGENTS 细节的四份加本文件，**没有**把 `memory-system.md`、`scheduled-tasks.md`、`prd-bot-messaging.md`、`bot-collaboration-v2.md` 合并进 `architecture/`。那几份仍是各自主题的事实来源。见 [`architecture/README.md`](architecture/README.md)。

## Phase 0 · 稳

已在 master 上、能对上提交或决策的：

| 项 | 落地 |
|---|---|
| D-a / D-b 部署信息分离 + 文档骨架 | PR #99 |
| D-c 决策索引（不重编号） | PR #102 |
| T-a 提示词快照与预算 | PR #100 |
| T-b / G-2 提示词小修；没挂工作目录的 Bot 用自己的 home | PR #108，D141 |
| R-b / W-r1 主机密钥人工确认 | PR #101，D139 |
| P-h / G-3 / G-10a 升级保险（在途拒绝、备份、`npm ci`、探活失败回滚） | PR #98，D138 |
| G-1 写请求闸门 | PR #92，D132 |
| W-a 静态资源预压缩 | PR #104 |
| W-c0 前端渲染测试基座 | PR #103 |
| W-h0 一项工作一张卡（按 `entry.taskId`） | PR #110 |
| D142 `workspace` 存 id 不存路径 | PR #112 |
| AGENTS 红线标记 + D-e 草稿 | PR #115 |
| P-a 本地门禁（`check` / `check:web` / pre-push） | PR #93 |
| M-a 统一 `openDb()`（WAL + busy_timeout + foreign_keys） | PR #94，D135 |
| R-a `tools.bashTimeoutSec` 默认 600s | PR #95，D136 |
| C1-a 热路径查询下推 + 9 条索引 | PR #97，D137 |
| K-a 技能索引缓存 | PR #96 |
| D-d / D-e（提前）AGENTS 压到 4,974 字符 + `docs/architecture/` 承接细节 | PR #116 |

还没进 master 或没有 PR 可对的：T-c（提示词段预算核对）、W-b / W-c / W-d / W-e / W-w（前端）。**不要凭缺席当成没做，也不要凭表里没写当成没做**——去 `refactor/00-overview.md` 和 `git log` 核对。

## Phase 1 · 顺

本轮提前做完的文档：

- **D-d（部分）**：[`architecture/collab.md`](architecture/collab.md)、[`data-model.md`](architecture/data-model.md)、[`backend-structure.md`](architecture/backend-structure.md)、[`pitfalls.md`](architecture/pitfalls.md)、本文件。
- **D-e**：仓库根 `AGENTS.md` 按 `docs/refactor/06-agents-draft.md` 落地，红线不缩水，细节改链接。
- **T-k（= P-g，D144）**：`workspace-rules` 从「整份 AGENTS」改成「导语 + `【必读】` 章节全文 + 其余标题」，`AGENTS.local.md` 共用 8,000 字符上限，降级不抛错、按 `mtime` 缓存。本仓库注入 3,190 字符（全文 5,022）。实现 `src/domain/agents-md.ts`，验收 `test/agents-sections.test.ts`，PR #123。

还没做、而且被本轮解锁的：

1. **提示词其余**：T-d 只有施工清单（PR #114），T-e / T-f / T-g / T-h 未落地。T-g 必须排在 T-k 之后——T-k（D144）已交付，可以开工。
2. 体验主线 C1-c / C1-d / C1-e、S-a / S-b、M-\*、W-g…W-n。有的已有实施规格或交互稿（`docs/refactor/`），代码多数还没进 master。

## Phase 2 · 整

未开始：`work_items` 停机迁移（C1-f / C1-f2）、拆 `platform.ts`、前端 store + 路由（W-f，从 Phase 0 降到这里）、用量与备用模型。D-d 余下的「把长文合并进 architecture/`memory.md` 等」跟改到那块的代码 PR 走，不要再开一个纯搬家的大文档 PR。

## Phase 3 · 快

未开始：提示词稳定化（P-c / T-j，按 D134 把近期工作摘要搬出 DM 提示词）、远程机器变成会话执行环境、D-f（`docs/refactor/` 归档）。D-e 原来排在这里，本轮已提前。

## 下一步

1. PM 按 PR 里的「删节对照」复核后合并。不要和 T-k 的代码揉在同一个 PR。
2. **T-k 已交付**（D144，PR #123）：`workspace-rules` 现在是「导语 + 红线全文 + 其余标题 + `AGENTS.local.md`」，上限 8,000 字符；本仓库实测注入 3,190 字符（全文 5,022）。合入后开 T-g。
3. T-g 在本仓库 `AGENTS.md` 上加新红线时要重新算一次上面的三个数字（快照 + `prompts/budget.json` 会一起变）。
