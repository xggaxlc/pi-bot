# 文档地图

先看这份，再按表打开对应文档。部署事实（机器、目录、端口、服务名、谁来升级）不写进仓库，见根目录 `AGENTS.local.md`（模板 [`AGENTS.local.example.md`](../AGENTS.local.example.md)，不入库）。红线以 [`AGENTS.md`](../AGENTS.md) 为准，事实以 `AGENTS.local.md` 为准。

## 现在读什么

| 想知道 | 读 | 什么时候改 |
| --- | --- | --- |
| 红线、命令、工作流 | [`AGENTS.md`](../AGENTS.md) | 约定变化时 |
| 开发、worktree、门禁、发布的通用步骤 | [`ops/dev-workflow.md`](ops/dev-workflow.md) | 流程变化时 |
| 对外介绍、安装、命令 | [`README.md`](../README.md) | 特性或命令变化时 |
| 协作（传话、工单、分身）的现行事实 | [`bot-collaboration-v2.md`](bot-collaboration-v2.md)（D131） | 改 `send_message` / `assign_task` / `spawn_subagent` 时 |
| 其余产品行为 | [`prd-bot-messaging.md`](prd-bot-messaging.md)。其中 §7 / §8 / §14.4 已被协作 v2 取代 | 消息呈现、entry 契约变化时 |
| 记忆现状 | [`memory-system.md`](memory-system.md) | 记忆写入、提炼、召回、快照变化时 |
| 定时任务 | [`scheduled-tasks.md`](scheduled-tasks.md) | 调度、通知、`schedule_task` 或侧边栏变化时 |
| 决策 | [`decisions/INDEX.md`](decisions/INDEX.md)。原文 [`archive/decisions-history.md`](archive/decisions-history.md)，编号不重排 | 追加到原文末尾，再跑 `node scripts/decisions-index.mjs` |
| 待办 | [`TODO.md`](TODO.md) | 未完成项变化时 |
| 进行中的重构方案（Phase 0–3） | [`refactor/`](refactor/00-overview.md) | 方案本身变更时。落地后由 D-f 归档，本轮不移动 |

## 目录骨架

| 目录 | 角色 | 本轮 |
| --- | --- | --- |
| [`architecture/`](architecture/README.md) | 现在是什么，且与代码一致 | 只建目录。正文在 D-d 合并迁入；此前以上表为准，不要把归档稿当现状 |
| [`decisions/`](decisions/README.md) | 为什么：索引。单文件 ADR 还没启用 | 索引已生成，原文已归档，编号不重排（C6-2） |
| [`ops/`](ops/dev-workflow.md) | 怎么干活、怎么发布（通用规则） | 已放入开发流程。具体值仍见 `AGENTS.local.md` |
| [`archive/`](archive/README.md) | 只读原文 | 已迁入早期调研与旧架构稿 |
| [`refactor/`](refactor/00-overview.md) | 进行中的重构方案（Phase 0–3） | 不归档 |

## 本轮旧路径 → 新路径

内容未改，只换位置。`refactor/` 不在此列。

| 旧路径 | 新路径 |
| --- | --- |
| `docs/dev-workflow.md` | [`docs/ops/dev-workflow.md`](ops/dev-workflow.md) |
| `docs/session-model-design.md` | [`docs/archive/session-model-design.md`](archive/session-model-design.md) |
| `docs/architecture_review.md` | [`docs/archive/architecture_review.md`](archive/architecture_review.md) |
| `docs/architecture-roadmap.md` | [`docs/archive/architecture-roadmap.md`](archive/architecture-roadmap.md) |
| `docs/architecture-v0.1-review.md` | [`docs/archive/architecture-v0.1-review.md`](archive/architecture-v0.1-review.md) |
| `docs/memory_design.md` | [`docs/archive/memory_design.md`](archive/memory_design.md) |
| `docs/memory_implementation_notes.md` | [`docs/archive/memory_implementation_notes.md`](archive/memory_implementation_notes.md) |
| `docs/research/arch-review-raw.md` | [`docs/archive/research/arch-review-raw.md`](archive/research/arch-review-raw.md) |
| `docs/research/d41-report-input-vs-write.md` | [`docs/archive/research/d41-report-input-vs-write.md`](archive/research/d41-report-input-vs-write.md) |
| `docs/DECISIONS.md` | [`docs/archive/decisions-history.md`](archive/decisions-history.md) |

## 还留在 `docs/` 根目录的（故意不在本轮移动）

- `memory-system.md`、`scheduled-tasks.md`、`bot-collaboration-v2.md`、`prd-bot-messaging.md`：D-d 才合并、精简后写入 `architecture/`
- `TODO.md`：D-d 才把未完成项拆进 `ROADMAP.md`
- `refactor/`：D-f 才归档

## 维护

1. 在对话里定下的方案，当天追加到 [`archive/decisions-history.md`](archive/decisions-history.md) 末尾（编号不重排、不补空号），并运行 `node scripts/decisions-index.mjs`。不要手改 [`decisions/INDEX.md`](decisions/INDEX.md)。被推翻的旧结论在原文里标注，不静默删除。单文件 ADR 还没启用。
2. 协作以 `bot-collaboration-v2.md` 和 D131 为准。实现与文档不一致时，改代码或改文档，不要留两套事实。
3. 改了 Markdown 的相对链接或移动了文档，同 PR 运行 `node scripts/check-docs-links.mjs`，必须是 0 条失效。
4. 不要把本部署的主机名、绝对路径、端口分配写进仓库。
