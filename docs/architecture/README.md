# architecture/

「现在是什么」，而且要和代码一致。改了对应行为，同 PR 改这里。

本轮（D-d，提前到 Phase 1，和 AGENTS 重写一起做）从 `AGENTS.md` 迁出细节。记忆、定时任务、产品 PRD、协作长文**还没**合并进来，仍读原来的文件。

| 想知道 | 读 |
|---|---|
| 协作不变量（传话、工单、分身、回执、停止、工作卡） | [`collab.md`](collab.md)。状态机全文仍是 [`../bot-collaboration-v2.md`](../bot-collaboration-v2.md) |
| 工单状态谁写、谁推、谁读（徽标与执行状态为什么会对不上） | [`task-status-sync.md`](task-status-sync.md)（D187） |
| 三库、entry kinds、任务表与分身表 | [`data-model.md`](data-model.md) |
| 路由、设置、插件边界、SSE 事件清单（含 `activity`）、构建命令 | [`backend-structure.md`](backend-structure.md) |
| 坑的现象与原因（原 AGENTS 已知坑全表） | [`pitfalls.md`](pitfalls.md) |
| 记忆 | [`../memory-system.md`](../memory-system.md)（未迁） |
| 定时任务 | [`../scheduled-tasks.md`](../scheduled-tasks.md)（未迁） |
| 其余产品行为 | [`../prd-bot-messaging.md`](../prd-bot-messaging.md)。§7 / §8 / §14.4 已被协作 v2 取代 |
| 要做的事 | [`../ROADMAP.md`](../ROADMAP.md) |

[`../archive/`](../archive/README.md) 里的旧架构稿只读，不要当成现状。总表见 [`../README.md`](../README.md)。

还没建、也不要在没改对应代码时单独补的空文件：`overview.md`、`memory.md`、`scheduler.md`、`skills.md`、`remote-env.md`。06 的目标结构里有它们；内容现在分别在 archive/refactor/00、`memory-system.md`、`scheduled-tasks.md`、技能缓存段（`pitfalls.md` / `backend-structure.md`）、D139（红线 + `pitfalls.md`）。合并进这些文件名留给改到那块代码的 PR，避免两份「现状」。
