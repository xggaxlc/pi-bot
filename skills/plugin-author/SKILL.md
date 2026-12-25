---
name: plugin-author
description: 功能扩展开发指南：构建、校验与排查 pi-bot 声明式与 Node 扩展（含工具、Host API、卡片交互与 secretRef 凭据采集）。
---

# pi-bot 扩展开发指南

扩展类型、清单校验与 `UiBlock` 白名单唯一真源在 `src/contracts/extensions.ts` 与 `src/domain/extensions-manifest.ts`；声明式页脚与运行指标范本见 `extensions/perf-metrics/manifest.json`。

## 关键决策与约束

1. **运行模式**：仅展示 `messageFooter` / `runtimeMetrics` 时用 `"runtime": "none"`（零子进程）；需注册工具、操作状态/提醒、弹交互卡片、更新 `inspectorPanel` 或调 `Host API` 时用 `"runtime": "node"`（按需拉起则省去 `"daemon": true`，零外部依赖只用 Node 内置模块）。
2. **凭据不触明文**：采集密码或 Token 时，交互表单字段设为 `"type": "secret"`。宿主主进程会拦截明文并仅向 `/action` 传递 `values.<field>.secretRef`，子进程调 `POST /host/secrets/save` 安全写入智能体凭据库，绝不将明文写入日志、状态或回复。
3. **工具风险与终止语义**：只读工具显式写 `"risk": "read"`（省略默认按高危 `"write"` 审批）；常驻工具（`"deferred": false`）参数表计入请求体总预算。工具返回 `"terminate": true` 仅在 DM 会话（`threadKind === "dm"`）且同轮全部工具一致时生效，用于在发交互卡后暂停本轮。

4. **Cordis 内核插件（`kind: "kernel"`）**：需要同进程直连平台服务（`ctx.channels` / `ctx.swarms` / `ctx.feishu` / `ctx.http` / `ctx.storage` / `ctx.secrets`）、注册原生 + ACP 双栖工具或挂载前端 React UI 插槽（`client.tsx`）时，在 `ext_inspect` / `ext_save` / `ext_test` / `ext_apply` / `ext_manage` 中传 `kind: "kernel"`。详见 [references/kernel-plugins.md](references/kernel-plugins.md)。

详细 HTTP 协议与可运行代码骨架见 [references/host-protocol.md](references/host-protocol.md)、[references/examples.md](references/examples.md) 与 [references/kernel-plugins.md](references/kernel-plugins.md)。
