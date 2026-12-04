# specs/

专项复核、历史拆单依据与现行架构重构规格。其中历史文件（`g4-g6-review.md`、`remaining-work-plan.md`）里的行号为当年核实快照，不要直接当最新行号；现行实现见 [`../architecture/`](../architecture/README.md)，整体进度见 [`../ROADMAP.md`](../ROADMAP.md)。

| 文件 | 内容 | 状态 |
| --- | --- | --- |
| [`pi-durable-upgrade.md`](pi-durable-upgrade.md) | `@earendil-works/pi-durable` 1.5.2 → 1.8.0 升级方案（两阶段解耦、Windows 补丁重做、API 适配与 Phase 2 按需特性接入） | 现行方案（Phase 1 已合入；Phase 2 #1/#2 待 Review，#3 按需评估） |
| [`feature-extensions.md`](feature-extensions.md) | 应用内功能插件系统（Feature Extensions）架构规格 V2.1（5 原语、零进程/子进程双模式、UiBlock 声明式引擎、安全对齐与三期路线） | 设计规格（开发中） |
| [`refactor-v2-plan.md`](refactor-v2-plan.md) | v2 架构模块化重构方案（M1–M4：运行时清理、域/库/媒体整合、插件模块化、前端与 API 模块化） | 现行方案 |
| [`g4-g6-review.md`](g4-g6-review.md) | G-4（外部内容隔离）/ G-5（每日备份与回收站）/ G-6（进程崩溃与 `/health`）现状复核（D184） | 已结项（截至 v0.21.2）：三项原缺口均已有实现，维持不做新增 |
| [`remaining-work-plan.md`](remaining-work-plan.md) | R-01…R-18 拆单与实证（含 §11 / §12 收口） | 已收口（截至 v0.21.2）：除 R-04 不做、R-11（`W-m` 技能页）暂缓（D195）外，其余包括 R-14 `fallbackModel` 设置 UI 均已落地 |
