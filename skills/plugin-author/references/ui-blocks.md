# 声明式 UiBlock 组件白名单

所有交互卡片（`app.ext-card`）与右侧检查器面板（`inspectorPanel`）均由受限 JSON `UiBlock[]` 数组描述，由平台前端统一安全渲染（无第三方 JS/HTML 注入）。

## 支持的 Block 类型

### 1. `markdown` — 文本 / Markdown 段落
```json
{ "type": "markdown", "content": "请选择要部署的目标环境。" }
```

### 2. `badge_row` — 标签组
```json
{
  "type": "badge_row",
  "items": [
    { "label": "状态", "value": "进行中", "tone": "info" }
  ]
}
```
`tone`: `"neutral"` | `"info"` | `"success"` | `"warning"` | `"danger"`。

### 3. `kv` — 键值对列表
```json
{
  "type": "kv",
  "items": [
    { "key": "分支", "value": "main", "monospace": true },
    { "key": "状态", "value": "就绪" }
  ]
}
```

### 4. `list` — 列表项（可选按钮动作）
```json
{
  "type": "list",
  "title": "关联条目",
  "items": [
    { "id": "item-1", "text": "部署脚本", "secondary": "scripts/deploy.sh", "badge": "v2", "actionId": "open:item-1" }
  ]
}
```

### 5. `checklist` — 待办清单（支持交互勾选）
```json
{
  "type": "checklist",
  "title": "待办进度",
  "items": [
    { "id": "t1", "text": "编写清单", "status": "completed", "actionId": "toggle:t1" },
    { "id": "t2", "text": "跑通测试", "status": "in_progress", "actionId": "toggle:t2" }
  ]
}
```
`status`: `"pending"` | `"in_progress"` | `"completed"` | `"blocked"`。若条目含 `actionId`，用户点击时会向扩展触发 `POST /action`（`actionId` 即该条目的 `actionId`）。

### 6. `table` — 表格
```json
{
  "type": "table",
  "columns": [{ "key": "name", "label": "名称" }, { "key": "ms", "label": "耗时" }],
  "rows": [{ "name": "构建", "ms": 1200 }]
}
```

### 7. `progress` — 进度条
```json
{ "type": "progress", "label": "任务进度", "value": 2, "max": 5, "tone": "info", "detail": "2 / 5" }
```

### 8. `callout` — 提示框
```json
{ "type": "callout", "tone": "warning", "title": "注意", "content": "将覆盖目标环境配置。" }
```

### 9. `actions` — 操作按钮组
```json
{
  "type": "actions",
  "items": [
    { "id": "approve", "label": "确认执行", "variant": "primary" },
    { "id": "cancel", "label": "取消", "variant": "ghost" }
  ]
}
```
`variant`: `"primary"` | `"secondary"` | `"danger"` | `"ghost"`。

### 10. `choice` — 单选 / 多选交互卡
```json
{
  "type": "choice",
  "id": "pick_env",
  "prompt": "请选择发布环境",
  "multiSelect": false,
  "allowCustom": true,
  "customPlaceholder": "或输入其他说明",
  "options": [
    { "id": "staging", "label": "预发环境", "description": "先验证再上线" },
    { "id": "prod", "label": "生产环境", "description": "直接发布" }
  ]
}
```
提交时载荷包含 `actionId: block.id`、`selectedIds: string[]`、可选 `customText`。

### 11. `form` — 结构化表单（含安全凭据输入）
```json
{
  "type": "form",
  "id": "save_cred",
  "submitLabel": "安全保存",
  "cancelLabel": "取消",
  "fields": [
    { "name": "env", "label": "环境", "type": "select", "required": true, "options": [{ "value": "prod", "label": "生产" }] },
    { "name": "token", "label": "API Token", "type": "secret", "required": true, "secretKeyHint": "MY_API_TOKEN", "placeholder": "输入后将直接存入凭据库" }
  ]
}
```
字段 `type` 支持：`"text"` | `"textarea"` | `"number"` | `"select"` | `"toggle"` | `"secret"`。
- **重要**：敏感凭据必须使用 `"type": "secret"`。宿主主进程会自动拦截 `"secret"` 字段，将其替换为 `{ secretRef: "sec_..." }` 后再发给子进程。

### 12. `iframe` — 沙盒单文件 `srcdoc` 自定义视图（兜底插槽）
当声明式 Block 不足以表达图表、自定义画布等交互界面时，可使用单文件自包含 HTML（≤ 128 KiB）：
```json
{
  "type": "iframe",
  "id": "chart_view",
  "title": "趋势视图",
  "html": "<div id=\"root\"></div><script>window.piBot.onMessage(m => { if (m.type === 'pi-bot:init' || m.type === 'pi-bot:update') root.textContent = JSON.stringify(m.data); });</script>",
  "height": 260,
  "data": { "series": [10, 24, 18] }
}
```
安全约束：
- 以 `<iframe sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer">` 渲染，**不开放 `allow-same-origin`**，无法访问宿主 DOM、Cookie 或 `localStorage`。
- 宿主自动注入严格内联 CSP（禁止外链脚本、外链样式与 `fetch`/`XHR` 网络请求），高度限制在 `80`–`640` px。
- 宿主自动注入主题 CSS 变量（`--bg-app`、`--bg-surface`、`--bg-elevated`、`--text-primary`、`--text-secondary`、`--border-subtle`、`--accent-brand` 等）并在切换浅/深色主题时实时同步。
- 沙盒内可通过 `window.piBot` 与宿主通信：
  - `window.piBot.data` / `window.piBot.theme` / `window.piBot.disabled`：读取当前数据、主题（`"light"` | `"dark"`）与禁用状态。
  - `window.piBot.onMessage(fn)`：订阅宿主推送消息（`pi-bot:init`、`pi-bot:update`、`pi-bot:theme`），返回取消订阅函数。
  - `window.piBot.resize(heightPx)`：请求调整 iframe 高度（自动夹紧在 `80`–`640` px）。
  - `window.piBot.postAction(actionId, { values?, selectedIds?, customText? })`：触发宿主动作（路由到扩展的 `POST /action`）。

## 右侧检查器面板（`inspectorPanel`）约定

在 `manifest.json` 中声明：
```json
"ui": {
  "inspectorPanel": {
    "title": "待办清单",
    "stateKey": "todos",
    "scope": "conversation",
    "emptyText": "暂无待办"
  }
}
```
- **声明式模式（默认）**：扩展通过 `POST /host/state` 写入 `scopeType: "conversation"`、键为 `stateKey` 的值（`{ blocks: UiBlock[] }` 或直接 `UiBlock[]`），前端右侧栏自动订阅实时刷新。
- **沙盒 HTML 模式（可选）**：在 `inspectorPanel` 中补充 `"htmlFile": "panel.html"`（及可选 `"height": 260`），平台将加载该单文件并在沙盒 `<iframe>` 中渲染，同时把 `stateKey` 的最新状态经 `pi-bot:init` / `pi-bot:update` 实时推送给 `window.piBot.onMessage`。
