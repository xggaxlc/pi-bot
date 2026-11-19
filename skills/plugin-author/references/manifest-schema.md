# manifest.json 规范与安全表达式

## 1. 顶层结构

```json
{
  "id": "my-extension",
  "name": "我的扩展",
  "version": "1.0.0",
  "description": "一句话说明用途",
  "runtime": "none | node",
  "entry": "index.mjs",
  "daemon": false,
  "tools": [],
  "ui": {
    "messageFooter": {
      "when": "telemetry.outputTokens > 0",
      "items": []
    },
    "inspectorPanel": {
      "title": "面板标题",
      "stateKey": "panel",
      "scope": "conversation",
      "emptyText": "暂无内容"
    }
  },
  "configSchema": [
    {
      "key": "showCost",
      "label": "显示详情",
      "type": "boolean",
      "default": true,
      "description": "可选说明"
    }
  ]
}
```

### 字段规则
- `id`：匹配 `^[a-z0-9][a-z0-9-]{1,47}$`，必须与扩展目录名完全一致。
- `name`、`version`、`description`：必填字符串。
- `runtime`：`"none"`（纯声明式）或 `"node"`（Node 子进程）。
- `entry`：`runtime === "node"` 时必填，相对路径，不能含 `..` 或指向目录外。
- `daemon`：仅 `node` 有效，默认 `false`（按需启动、闲置 5 分钟回收）；`true` 表示启动时常驻。
- `tools`（仅 `node`）：
  - `name`：匹配 `^[a-z][a-z0-9_]{0,47}$`（不含 `__`），注册到模型时的全名为 `ext__<extId>__<name>`（均延迟载入）。
  - `description`：工具说明。
  - `risk`：`"read"` 或 `"write"`（缺省按 `"write"`）。
  - `parameters`：JSON Schema 对象（`{ type: "object", properties: {...}, required: [...] }`）。
- `configSchema`：字段数组，每项 `{ key, label, type, default?, description?, options? }`，`type` 支持 `"string"` / `"number"` / `"boolean"` / `"select"`（`select` 配 `options: [{ value, label }]`）。

## 2. `ui.messageFooter` 声明式页脚与安全表达式

```json
"ui": {
  "messageFooter": {
    "items": [
      {
        "label": "缓存",
        "when": "telemetry.cacheHitRatio > 0",
        "template": "{{ pct(telemetry.cacheHitRatio) }}",
        "tooltip": "缓存命中 {{ tok(telemetry.cacheReadTokens) }}",
        "tone": "success"
      }
    ]
  }
}
```

- `tone`：`"neutral"` | `"info"` | `"success"` | `"warning"` | `"danger"`。
- 表达式由无 `eval` 的安全 AST 求值器执行（最大长度 256，最大深度 12），**任意变量缺失、`null`、`NaN` 或除零都会整项静默跳过**，不会报错或显示 `NaN`。

### 可用变量
- `telemetry.inputTokens`：输入 Token 数
- `telemetry.outputTokens`：输出 Token 数
- `telemetry.cacheReadTokens`：缓存命中 Token 数
- `telemetry.cacheHitRatio`：缓存命中比例（0–1）
- `telemetry.ttftMs`：首字耗时（毫秒）
- `telemetry.tokensPerSecond`：输出速度（tokens/s）
- `telemetry.durationMs`：总耗时（毫秒）
- `telemetry.toolCallCount`：本轮工具调用次数
- `telemetry.provider` / `telemetry.model`
- `config.<key>`：`configSchema` 中定义的配置项当前值

## 3. `ui.runtimeMetrics` 运行状态指标卡

在右侧工作台「运行状态」中渲染响应式指标卡，并自动汇总到折叠态摘要中（仓库内置的 `perf-metrics` 即使用此声明槽，零核心硬编码）：

```json
"ui": {
  "runtimeMetrics": {
    "when": "coalesce(config.showRuntimeCards, true)",
    "items": [
      {
        "id": "runtime-cache-hit",
        "icon": "cache",
        "label": "缓存命中率",
        "metaTemplate": "{{ live.cacheReadTokens > 0 ? tok(live.cacheReadTokens) : '' }}",
        "valueTemplate": "{{ live.cacheHitRatio != null ? pct(live.cacheHitRatio, 1) : '' }}",
        "toneExpr": "live.cacheHitRatio >= 0.5 ? 'success' : live.cacheHitRatio > 0 ? 'info' : 'neutral'",
        "summaryTemplate": "{{ live.cacheHitRatio != null ? '缓存 ' + pct(live.cacheHitRatio, 1) : '' }}"
      }
    ]
  }
}
```

- 可用变量：`live.*`（当前会话实时运行态：`contextTokens`、`contextWindow`、`turns`、`maxTurns`、`cacheReadTokens`、`cacheHitRatio`、`ttftMs`、`tokensPerSecond`、`running` 等）与 `config.<key>`。
- 可选字段：`icon`（`cache` / `timer` / `flame` / `gauge` / `activity` / `zap`）、`metaTemplate`、`unit`、`emptyText`（默认 `—`）、`tone` / `toneExpr`、`summaryTemplate`、`when`、`spanFullOnTwoCol`（窄容器两列布局时占满整行）。

### 可用内置函数
- 数学：`round(x)`、`floor(x)`、`ceil(x)`、`abs(x)`、`min(a, b)`、`max(a, b)`
- 格式化：
  - `pct(ratio, digits?)`：将 0–1 比例格式化为百分比字符串（如 `pct(0.8)` → `"80%"`，`pct(0.824, 1)` → `"82.4%"`）
  - `fixed(x, digits)`：固定小数位（如 `fixed(60.123, 1)` → `"60.1"`）
  - `ms(x, digits?)`：毫秒友好格式（`< 1000` 显示 `"620ms"`，否则按 `digits` 显示秒，默认 2 位如 `"1.42s"`，`ms(1420, 1)` → `"1.4s"`）
  - `tok(x)`：Token 友好格式（如 `"12.5k"`）
  - `coalesce(a, b, ...)`：返回第一个非空值
