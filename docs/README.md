# 文档地图

先看这份，再按表打开对应文档。部署事实（机器、目录、端口、服务名、谁来升级）不写进仓库，见根目录 `AGENTS.local.md`（模板 [`AGENTS.local.example.md`](../AGENTS.local.example.md)，不入库）。红线以 [`AGENTS.md`](../AGENTS.md) 为准，事实以 `AGENTS.local.md` 为准。

## 现行文档

| 想知道 | 读 | 什么时候改 |
| --- | --- | --- |
| 对外介绍、安装、常用命令 | [`README.md`](../README.md) | 特性、目录结构或命令变化时 |
| 开发红线、协作约定、工作流入口 | [`AGENTS.md`](../AGENTS.md) | 约定变化时 |
| 架构现状（协作、数据、路由、提示词术语、坑） | [`architecture/`](architecture/README.md) | 改了对应行为时同 PR 改 |
| 协作（传话、工单、分身）的状态机与全文 | [`bot-collaboration-v2.md`](bot-collaboration-v2.md)（D131） | 改 `send_message` / `assign_task` / `spawn_subagent` 时 |
| 其余产品行为（消息呈现、entry 契约） | [`prd-bot-messaging.md`](prd-bot-messaging.md)（§7 / §8 / §14.4 已被协作 v2 取代） | 消息呈现、entry 契约变化时 |
| 记忆系统（L1/L2/L3、journal、蒸馏） | [`memory-system.md`](memory-system.md) | 记忆写入、提炼、召回、快照变化时 |
| 定时任务（调度、通知、`routine_*` 工具） | [`scheduled-tasks.md`](scheduled-tasks.md) | 调度、通知、工具或侧边栏变化时 |
| 每日备份与两级回收站 | [`backups.md`](backups.md) | 改保留期 / 备份内容 / 删 Bot 流程时 |
| 运维与开发流程（worktree、门禁、发版） | [`ops/`](ops/README.md)、[`ops/dev-workflow.md`](ops/dev-workflow.md) | 流程或守护配置变化时 |
| 模型运行时凭据/缓存隔离与迁移边界 | [`ops/model-runtime-isolation.md`](ops/model-runtime-isolation.md) | 改模型状态路径或授权可用性语义时 |
| 提示词行为评测（真模型） | [`ops/prompt-eval.md`](ops/prompt-eval.md) | 改夹具 / 脚本 / 判据时 |
| 路线图、阶段状态与待办收口 | [`ROADMAP.md`](ROADMAP.md) | 阶段或版本里程碑变化时 |
| v2 架构模块化重构方案（M1–M4） | [`specs/refactor-v2-plan.md`](specs/refactor-v2-plan.md) | 模块边界或重构里程碑变化时 |
| 架构降熵与规范化治理方案（目标形状与分批路径，尚未全部落地） | [`specs/entropy-governance.md`](specs/entropy-governance.md) | 治理定案或批次范围变化时 |
| 决策索引 | [`decisions/INDEX.md`](decisions/INDEX.md)（原文 [`archive/decisions-history.md`](archive/decisions-history.md)） | 追加原文末尾后跑 `node scripts/decisions-index.mjs` |

## 目录骨架

| 目录 | 定位 | 维护口径 |
| --- | --- | --- |
| [`architecture/`](architecture/README.md) | 现行架构、数据模型、提示词术语与已知坑 | 与代码保持一致，同 PR 更新 |
| [`ops/`](ops/README.md) | 开发工作流、门禁工具链、提示词评测、守护建议 | 通用操作指南，不写真实主机与部署路径 |
| [`decisions/`](decisions/README.md) | 决策索引与状态覆盖表 | 索引由脚本自动生成，禁止手改 |
| [`specs/`](specs/README.md) | 现行重构方案（`refactor-v2-plan.md`）、架构降熵治理方案（`entropy-governance.md`）与历史专项复核/拆单（`G-4…G-6`、`R-01…R-18`） | 现行方案随推进更新；历史单已结项留档 |
| [`release/`](release/README.md) | 历史大版本停机/切换发版交接单（`v0.3` / `v0.4` / `v0.6`） | 只读留档，新发版流程见 [`ops/dev-workflow.md`](ops/dev-workflow.md) |
| [`archive/`](archive/README.md)（含 [`archive/refactor/`](archive/refactor/00-overview.md) 方案原文） | 只读历史归档（早期架构稿、`TODO.md`、`refactor/` 重构方案、决策原文） | 除在 `decisions-history.md` 末尾追加外不改 |

## 维护规则

1. **新增决策**：当天追加到 [`archive/decisions-history.md`](archive/decisions-history.md) 末尾（编号不重排、不补空号），然后运行 `node scripts/decisions-index.mjs` 重新生成 [`decisions/INDEX.md`](decisions/INDEX.md)，不要手改索引。被推翻的旧结论在原文里标注「已被取代」，不静默删除。
2. **一致与去重**：协作以 `bot-collaboration-v2.md` 和 [`architecture/collab.md`](architecture/collab.md) 为准。实现与文档不一致时，改代码或改文档，不要留两套事实。会让用户失联或数据不可逆的规则写 [`AGENTS.md`](../AGENTS.md) 红线；具体现象与原因写 [`architecture/pitfalls.md`](architecture/pitfalls.md)，并在 `AGENTS.md` §5 坑表只留一行索引。
3. **链接检查**：移动文档或改了相对链接，同 PR 运行 `node scripts/check-docs-links.mjs`，必须 0 条失效。
4. **部署事实脱敏**：不要把真实主机名、绝对路径、端口分配写进仓库。`npm run check:deploy-facts`（本地 `npm run check` 与 pre-push 都跑）拦截个人家目录、部署目录、`*.local` / `*.ts.net` 主机名与非示例私网地址；真实值写在 gitignore 的根目录 `AGENTS.local.md`。不要写成「每个 PR 都跑 GitHub CI」：工作流 yaml 仍在，远程开关目前是 `disabled_manually`。
