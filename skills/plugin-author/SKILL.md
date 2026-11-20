---
name: plugin-author
description: 功能扩展开发指南：帮助用户从零构建、隔离测试、热重载发布与排查自定义功能扩展（声明式界面与 Node 扩展）。
---

# 功能扩展开发工作流

当用户希望新增、定制或排查平台功能扩展（消息页脚指标、对话交互卡片、右侧检查器面板、尾部提醒、自定义工具或凭据采集等）时，遵循本指南完成全流程。

## 1. 先加载工具与参考文档

扩展管理工具属于延迟载入工具，动手前先用 `tool_search` 搜索 `ext` 加载：
- `ext_inspect`：只读查看已安装扩展、草稿、备份、源码和运行日志
- `ext_save`：在隔离草稿区写入/修改扩展文件并即时做清单与语法校验
- `ext_test`：在独立临时环境中试跑草稿（预渲染页脚，或启动 Node 子进程测试工具与卡片交互）
- `ext_apply`：原子发布草稿并热重载生效（覆盖前自动留备份），或回滚到历史备份
- `ext_manage`：启停、调整智能体生效范围、修改配置项、软删除到扩展回收站

按需用 `skill_read` 读取本技能的附属参考文档：
- `references/manifest-schema.md`：`manifest.json` 完整字段与安全表达式语法
- `references/ui-blocks.md`：声明式 `UiBlock` 组件白名单与卡片/面板规范
- `references/host-protocol.md`：Node 扩展子进程 HTTP 协议与 Host API（状态、卡片、提醒、回投、凭据句柄）
- `references/examples.md`：四类常见扩展的最小可运行范本

## 2. 选择最简运行模式

- **`runtime: "none"`（纯声明式，零进程开销）**：只需在消息页脚展示遥测指标（如缓存命中率、首字耗时、输出速度、Token 消耗）或固定标签时，首选 `none`。只写一个 `manifest.json`，无需任何 JS 代码。
- **`runtime: "node"`（受管本地 Node 子进程）**：需要注册模型工具、持久化状态、推送交互卡片、更新右侧检查器面板、写入会话尾部提醒或对接外部 API 时选用。默认按需拉起、闲置 5 分钟回收；仅在确需常驻监听时设 `"daemon": true`。

## 3. 标准开发闭环

1. **勘察现状**：调用 `ext_inspect()` 查看已安装扩展与草稿，避免 ID 冲突；若基于现有扩展改造，可用 `ext_save({ id, cloneFrom })` 复制到草稿区。
2. **编写草稿**：调用 `ext_save` 写入 `manifest.json`（及 `index.mjs` 等代码文件）。`ext_save` 会立即校验清单结构、表达式 AST 和 JS 语法（`node --check`），有错直接修正直到校验通过。
3. **隔离测试**：调用 `ext_test` 验证草稿：
   - 声明式扩展检查 `renderedFooter` 是否按预期渲染、缺字段时是否安全跳过；
   - Node 扩展若含 `package.json` 第三方依赖传 `installDeps: true`，并通过 `toolCalls` / `cardActions` 实测 `/health`、工具返回、卡片创建、交互回投和状态更新；
   - 优先使用 Node 内置模块（`node:http`、`fetch`、`node:crypto`），尽量零外部依赖。
4. **发布与验证**：测试通过后调用 `ext_apply` 原子发布并热重载。若需限定只在特定智能体生效，传 `scope: { scope: "selected", bots: ["<botId>"] }`。发布后告知用户已生效（延迟工具可在下一轮通过 `tool_search` 使用；声明了 `deferred: false` 的常驻工具会直接出现在模型工具列表中）。
5. **排障与回滚**：出错时用 `ext_inspect({ id, includeLogs: true })` 查看最近日志；若升级引入问题，直接 `ext_apply({ id, rollbackTo: "latest" })` 一键回滚。

## 4. 安全与红线约束

- **绝不触碰凭据明文**：需要收集密码、Token 或 API Key 时，在表单卡片中使用 `type: "secret"` 字段。宿主会在主进程拦截明文并仅向子进程传递一次性 `secretRef` 句柄，子进程调用 `POST /host/secrets/save` 即可安全存入该智能体的凭据库，绝不把明文写入状态或日志。
- **准确声明工具风险**：只读查询工具声明 `"risk": "read"`，任何写入、发请求或发卡片工具声明 `"risk": "write"`（缺省默认按 `write` 处理）。
- **不硬编码敏感信息**：接口地址、开关与阈值放进 `configSchema`，由用户在设置页或 `ext_manage` 中配置。
- **严格校验与容错**：Node 扩展只监听 `127.0.0.1` 和环境变量 `PI_BOT_EXT_PORT`，校验 `Authorization: Bearer <PI_BOT_EXT_TOKEN>`，做好异常捕获防止崩溃熔断。
