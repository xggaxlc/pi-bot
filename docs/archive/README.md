# archive/

早期调研、旧架构稿与已结项的历史清单，均为只读记录，不是现行事实。要改现状，改 [文档地图](../README.md) 点名的现行文件。决策原文 [`decisions-history.md`](decisions-history.md) 是唯一例外：单文件 ADR 启用前，新决策追加在它末尾，然后重跑索引。

| 文件 | 旧路径 | 现行看哪里 |
| --- | --- | --- |
| [`decisions-history.md`](decisions-history.md) | `docs/DECISIONS.md` | 现行条目看 [`../decisions/INDEX.md`](../decisions/INDEX.md)。编号不重排 |
| [`TODO.md`](TODO.md) | `docs/TODO.md` | 早期（2026-11-06/07）待办清单；现行路线见 [`../ROADMAP.md`](../ROADMAP.md) 与 [`../bot-collaboration-v2.md`](../bot-collaboration-v2.md) |
| [`cleanup-audit-2026-11-12.md`](cleanup-audit-2026-11-12.md) | `docs/ops/cleanup-audit-2026-11-12.md` | `migrate:work-items --cleanup` 一次性复核快照；相关旧迁移 CLI 已在 D232 移除 |
| [`refactor/`](refactor/00-overview.md) | `docs/refactor/` | Phase 0–3 历史方案原文；阶段状态以 [`../ROADMAP.md`](../ROADMAP.md) 为准 |
| [`session-model-design.md`](session-model-design.md) | `docs/session-model-design.md` | [`../prd-bot-messaging.md`](../prd-bot-messaging.md)、[`../bot-collaboration-v2.md`](../bot-collaboration-v2.md) |
| [`architecture_review.md`](architecture_review.md) | `docs/architecture_review.md` | [`../bot-collaboration-v2.md`](../bot-collaboration-v2.md)、[`../architecture/README.md`](../architecture/README.md) |
| [`architecture-roadmap.md`](architecture-roadmap.md) | `docs/architecture-roadmap.md` | [`../ROADMAP.md`](../ROADMAP.md) 与 [`refactor/`](refactor/00-overview.md) |
| [`architecture-v0.1-review.md`](architecture-v0.1-review.md) | `docs/architecture-v0.1-review.md` | 历史评审，无单独的现行替代 |
| [`memory_design.md`](memory_design.md) | `docs/memory_design.md` | [`../memory-system.md`](../memory-system.md) |
| [`memory_implementation_notes.md`](memory_implementation_notes.md) | `docs/memory_implementation_notes.md` | [`../memory-system.md`](../memory-system.md) |
| [`research/`](research/arch-review-raw.md) | `docs/research/` | 证据原文，被决策原文 D40 / D41 引用 |

除了决策原文允许在末尾追加，不要改这里的内容。
