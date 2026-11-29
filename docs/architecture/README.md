# architecture/

「现在是什么」，而且要和代码一致。改了对应行为，同 PR 改这里。

| 想知道 | 读 |
| --- | --- |
| 协作不变量（传话、工单、分身、回执、停止、工作卡） | [`collab.md`](collab.md)。状态机全文仍是 [`../bot-collaboration-v2.md`](../bot-collaboration-v2.md) |
| 工单状态谁写、谁推、谁读（徽标与执行状态为什么会对不上） | [`task-status-sync.md`](task-status-sync.md)（D187） |
| 提示词术语表、禁用词门禁数据源与规则归属 | [`prompts.md`](prompts.md)（D228，`test/prompt-terms.test.ts` 动态读取本表） |
| 四库、entry kinds、任务表与分身表 | [`data-model.md`](data-model.md) |
| 路由、设置、插件边界、SSE 事件清单（含 `activity`）、构建命令 | [`backend-structure.md`](backend-structure.md) |
| Feature Extensions 宿主 / 自研的内部模块图（第二刀已把 Host HTTP 与 testDraft 拆到兄弟文件，facade 路径不变） | [`extension-host-modules.md`](extension-host-modules.md) |
| 坑的现象与原因（仓库全表） | [`pitfalls.md`](pitfalls.md) |
| 记忆 | [`../memory-system.md`](../memory-system.md) |
| 定时任务 | [`../scheduled-tasks.md`](../scheduled-tasks.md) |
| 底座授权交互桥（AuthInteraction → 可序列化步骤、隔离启动器） | [`auth-interaction.md`](auth-interaction.md) |
| 其余产品行为 | [`../prd-bot-messaging.md`](../prd-bot-messaging.md)（§7 / §8 / §14.4 已被协作 v2 取代） |
| 路线图与待办状态 | [`../ROADMAP.md`](../ROADMAP.md) |
| 架构降熵与规范化治理方案（目标形状，尚未全部落地） | [`../specs/entropy-governance.md`](../specs/entropy-governance.md) |

[`../archive/`](../archive/README.md) 里的旧架构稿只读，不要当成现状。总目录见 [`../README.md`](../README.md)。
