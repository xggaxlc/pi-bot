# specs/

阶段拆单与专项复核的**历史依据**（由 `docs/archive/refactor/` 与 `docs/archive/decisions-history.md` 引用；其中行号为当年核实快照，不要直接当最新行号）。现行实现见 [`../architecture/`](../architecture/README.md)，整体进度见 [`../ROADMAP.md`](../ROADMAP.md)。

| 文件 | 内容 | 截至 v0.21.2 状态 |
| --- | --- | --- |
| [`g4-g6-review.md`](g4-g6-review.md) | G-4（外部内容隔离）/ G-5（每日备份与回收站）/ G-6（进程崩溃与 `/health`）现状复核（D184） | 已结项：三项原缺口均已有实现，维持不做新增 |
| [`remaining-work-plan.md`](remaining-work-plan.md) | R-01…R-18 拆单与实证（含 §11 / §12 收口） | 已收口：除 R-04 不做、R-11（`W-m` 技能页）暂缓（D195）外，其余包括 R-14 `fallbackModel` 设置 UI 均已落地 |
