# Cordis 内核插件可运行骨架

仓库内两份现成范本：
- **纯 UI 内核插件**：`kernel-plugins/perf-metrics/`（`runtime.metrics` + `message.footer` + 三语文案 + `configSchema`）
- **全栈服务联动插件**：`examples/kernel-plugins/feishu-swarm-bridge/`（`ctx.channels` + `ctx.swarms` + `ctx.feishu` + `ctx.http` + `inspector.section` + `bot.settings.tab`）

## 骨架 1：纯 UI 内核插件（`runtime.metrics` + `message.footer`）

### `plugin.json`

```json
{
  "id": "turn-latency-badge",
  "name": "回合耗时标签",
  "version": "1.0.0",
  "description": "在工作台运行状态与回复底栏展示当前回合 TTFT 与 TPS。",
  "entry": "index.ts",
  "clientEntry": "client.tsx",
  "configSchema": [
    { "key": "showFooter", "label": "显示消息底栏标签", "type": "boolean", "default": true }
  ]
}
```

### `index.ts`

```ts
import { defineKernelPlugin } from 'pi-bot/kernel';

export default defineKernelPlugin({
  name: 'turn-latency-badge',
  apply() {},
});
```

### `client.tsx`

```tsx
import React from 'react';
import { defineClientPlugin } from 'pi-bot/client';

export default defineClientPlugin({
  apply(ctx) {
    const showFooter = ctx.config.showFooter !== false;

    const RuntimeCard = ({ liveState, isAcpBot }: { liveState: { ttftMs?: number } | null; botId: string | null; isAcpBot: boolean }) => {
      if (isAcpBot) return null;
      return (
        <div className="rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)]">
          TTFT: {liveState?.ttftMs ? `${Math.round(liveState.ttftMs)}ms` : '—'}
        </div>
      );
    };

    const FooterTag = ({ telemetry }: { entry: unknown; botId: string | null; telemetry?: { tokensPerSecond?: number } }) => {
      if (!showFooter || !telemetry?.tokensPerSecond) return null;
      return (
        <span
          data-ext-footer-badge={ctx.pluginId}
          className="inline-flex items-center rounded-md border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_60%,transparent)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)]"
        >
          {telemetry.tokensPerSecond.toFixed(1)} tok/s
        </span>
      );
    };

    const offRuntime = ctx.slots.registerList('runtime.metrics', RuntimeCard, {
      order: 20,
      meta: {
        summarize: (live: { ttftMs?: number } | null) =>
          live?.ttftMs ? [`TTFT ${Math.round(live.ttftMs)}ms`] : [],
        hasContent: () => true,
      },
    });
    const offFooter = ctx.slots.registerList('message.footer', FooterTag, {
      order: 20,
      meta: {
        hasContent: (telemetry?: { tokensPerSecond?: number }) =>
          showFooter && Boolean(telemetry?.tokensPerSecond),
      },
    });

    // 务必传返回清理函数的箭头函数，不要直接传 ctx.effect(offRuntime)
    ctx.effect(() => offRuntime);
    ctx.effect(() => offFooter);
  },
});
```

## 骨架 2：全栈插件（工具 + API/Webhook + 渠道 + UI）

### `plugin.json`

```json
{
  "id": "demo-bridge",
  "name": "Demo Bridge",
  "version": "1.0.0",
  "description": "演示双栖工具、鉴权 API、公开 Webhook、隔离存储/凭据与前端插槽。",
  "entry": "index.ts",
  "clientEntry": "client.tsx",
  "inject": ["http", "harness", "acp", "channels", "storage", "secrets", "events"]
}
```

### `index.ts`

```ts
import { Hono, defineExtension, defineKernelPlugin, defineTool, obj, opt, str } from 'pi-bot/kernel';

const PLUGIN_ID = 'demo-bridge';

export default defineKernelPlugin({
  name: PLUGIN_ID,
  inject: ['http', 'harness', 'acp', 'channels', 'storage', 'secrets', 'events'],
  apply(ctx) {
    const db = ctx.storage.openDb(PLUGIN_ID);
    const secrets = ctx.secrets.scoped(PLUGIN_ID);
    db.exec('CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT NOT NULL, at INTEGER NOT NULL)');

    // 1. 鉴权 API：/api/p/demo-bridge/status
    const api = new Hono();
    api.get('/status', (c) => {
      const count = (db.prepare('SELECT COUNT(*) AS n FROM logs').get() as { n: number }).n;
      return c.json({ ok: true, count, secretCount: secrets.list().length });
    });
    ctx.effect(() => ctx.http.mountApi(PLUGIN_ID, api));

    // 2. 公开 Webhook：/api/webhooks/p/demo-bridge/event（真实业务必须先验签）
    const webhook = new Hono();
    webhook.post('/event', async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { botId?: string; text?: string; eventId?: string };
      if (!body.botId || !body.text) return c.json({ error: 'botId and text required' }, 400);
      const res = await ctx.channels.ingest({
        pluginId: PLUGIN_ID,
        channelId: 'demo',
        botId: body.botId,
        text: body.text,
        externalMessageId: body.eventId,
      });
      return c.json(res);
    });
    ctx.effect(() => ctx.http.mountWebhook(PLUGIN_ID, webhook));

    // 3. 原生 pi-durable 扩展（name 必须为 kernel:<id> 或 kernel:<id>:*）
    const ext = defineExtension({
      name: `kernel:${PLUGIN_ID}`,
      tools: [
        defineTool({
          name: 'demo_bridge_note',
          description: '记录一条桥接备注',
          parameters: obj({ note: opt(str({ description: '备注内容' })) }),
          execute: async (args) => {
            const note = (args.note ?? '').trim() || 'ping';
            db.prepare('INSERT INTO logs (note, at) VALUES (?, ?)').run(note, Date.now());
            return { output: [{ type: 'text', text: `saved: ${note}` }] };
          },
        }),
      ],
    });
    ctx.effect(() =>
      ctx.harness.registerExtension({
        pluginId: PLUGIN_ID,
        extension: ext,
        toolRisks: { demo_bridge_note: 'write' },
      }),
    );

    // 4. ACP 外部智能体双栖工具
    ctx.effect(() =>
      ctx.acp.registerTool({
        pluginId: PLUGIN_ID,
        name: 'demo_bridge_note',
        description: '记录一条桥接备注',
        inputSchema: { type: 'object', properties: { note: { type: 'string' } } },
        risk: 'write',
        sessionKinds: ['dm', 'assignment', 'swarm'],
        execute: async (args) => {
          const note = typeof args.note === 'string' && args.note.trim() ? args.note.trim() : 'ping';
          db.prepare('INSERT INTO logs (note, at) VALUES (?, ?)').run(note, Date.now());
          return { text: `saved: ${note}` };
        },
      }),
    );

    // 5. 订阅事件（卸载时自动退订）
    const offEvents = ctx.events.subscribe((ev) => {
      if (ev.type === 'swarm') db.prepare('INSERT INTO logs (note, at) VALUES (?, ?)').run(`swarm:${ev.data.type}`, Date.now());
    });
    ctx.effect(() => offEvents);
  },
});
```

### `client.tsx`

```tsx
import React, { useEffect, useState } from 'react';
import { defineClientPlugin } from 'pi-bot/client';

export default defineClientPlugin({
  apply(ctx) {
    const Panel = ({ activeBot }: { activeBot: { id: string } | null }) => {
      const [status, setStatus] = useState<{ count?: number; secretCount?: number } | null>(null);
      useEffect(() => {
        void ctx.api<{ count: number; secretCount: number }>(`/api/p/${ctx.pluginId}/status`).then(setStatus).catch(() => {});
      }, [activeBot?.id]);
      return (
        <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 text-[11px] text-[var(--text-secondary)]">
          logs: {status?.count ?? '—'} · secrets: {status?.secretCount ?? '—'}
        </div>
      );
    };

    const offPanel = ctx.slots.registerList('inspector.section', Panel, { order: 40 });
    ctx.effect(() => offPanel);
  },
});
```

---

> 如需维护既有 **v1 子进程扩展**（`~/.pi-bot/extensions/`、`runtime: "none" | "node"`），请参阅兼容协议文档 [host-protocol.md](host-protocol.md)。
