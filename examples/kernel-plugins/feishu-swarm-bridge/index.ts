/**
 * Feishu-Swarm Bridge — Full-stack Cordis Kernel Plugin reference implementation.
 *
 * Demonstrates every core microkernel primitive working together:
 * 1. `ctx.storage.openDb`  — isolated WAL SQLite database under `${PI_BOT_DATA}/plugin-data/feishu-swarm-bridge/`
 * 2. `ctx.secrets.scoped`  — isolated secret vault under `${PI_BOT_DATA}/secrets/plugins/feishu-swarm-bridge.json` (0600)
 * 3. `ctx.events`          — live Swarm event subscription with automatic teardown
 * 4. `ctx.channels`        — unified channel adapter + Native/ACP message ingestion
 * 5. `ctx.http.mountApi`   — protected REST endpoint `/api/p/feishu-swarm-bridge/overview`
 * 6. `ctx.harness` + `ctx.acp` — dual Native & ACP tool registration (read-only, zero extra approval friction)
 * 7. `ctx.effect`          — deterministic cleanup on disable / hot reload
 */
import {
  Hono,
  defineExtension,
  defineKernelPlugin,
  defineTool,
  obj,
  opt,
  str,
} from 'pi-bot/kernel';

const PLUGIN_ID = 'feishu-swarm-bridge';
const TOOL_NAME = 'feishu_swarm_overview';
const TOKEN_SECRET_KEY = 'BRIDGE_TOKEN';

interface BridgeConfig {
  channelId?: string;
  notifyPrefix?: string;
  syncEnabled?: boolean;
}

interface BridgeEventRow {
  id: number;
  kind: string;
  bot_id: string | null;
  summary: string;
  created_at: number;
}

function asString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function asBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

export default defineKernelPlugin<BridgeConfig>({
  name: PLUGIN_ID,
  inject: ['feishu', 'swarms', 'http', 'harness', 'acp', 'channels', 'secrets', 'storage', 'events'],
  apply(ctx, config) {
    const channelId = asString(config?.channelId, 'feishu-swarm');
    const notifyPrefix = asString(config?.notifyPrefix, '[Swarm]');
    const syncEnabled = asBool(config?.syncEnabled, true);
    const log = ctx.logger(PLUGIN_ID);

    // 1. Isolated SQLite storage for recent Swarm / delivery events.
    const db = ctx.storage.openDb(PLUGIN_ID);
    db.exec(`
      CREATE TABLE IF NOT EXISTS bridge_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        bot_id TEXT,
        summary TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
    const insertEvent = db.prepare(
      'INSERT INTO bridge_events (kind, bot_id, summary, created_at) VALUES (?, ?, ?, ?)',
    );
    const listRecentEvents = db.prepare(
      'SELECT id, kind, bot_id, summary, created_at FROM bridge_events ORDER BY id DESC LIMIT 20',
    );
    const pruneEvents = db.prepare(
      'DELETE FROM bridge_events WHERE id NOT IN (SELECT id FROM bridge_events ORDER BY id DESC LIMIT 200)',
    );

    const recordEvent = (kind: string, botId: string | null, summary: string) => {
      insertEvent.run(kind, botId, summary.slice(0, 300), Date.now());
      pruneEvents.run();
    };

    // 2. Scoped secrets vault (never expose raw secret values via HTTP or tool outputs).
    const secrets = ctx.secrets.scoped(PLUGIN_ID);

    const buildOverview = (botId?: string) => {
      const allSwarms = ctx.swarms.listSwarms({});
      const activeSwarms = allSwarms.filter((s) => s.status === 'active');
      const botSwarms = botId ? allSwarms.filter((s) => s.botId === botId) : allSwarms;

      const feishuState = botId ? ctx.feishu.link.state(botId) : undefined;
      const botCfg = botId ? ctx.plugins.getBotConfig(PLUGIN_ID, botId) : {};
      const recentEvents = (listRecentEvents.all() as unknown as BridgeEventRow[]).map((row) => ({
        id: row.id,
        kind: row.kind,
        botId: row.bot_id ?? undefined,
        summary: row.summary,
        createdAt: row.created_at,
      }));

      return {
        pluginId: PLUGIN_ID,
        channelId,
        notifyPrefix,
        syncEnabled,
        hasToken: Boolean(secrets.get(TOKEN_SECRET_KEY)),
        secretKeys: secrets.list().map((meta) => meta.name),
        adapters: ctx.channels.listAdapters(),
        swarms: {
          total: allSwarms.length,
          active: activeSwarms.length,
          items: botSwarms.slice(0, 10).map((s) => ({
            id: s.id,
            botId: s.botId,
            title: s.title,
            status: s.status,
            members: s.memberCounts.total,
            working: s.memberCounts.working,
            boardSeq: s.boardSeq,
          })),
        },
        feishu: feishuState
          ? {
              bound: Boolean(feishuState.binding),
              status: feishuState.binding?.status ?? null,
              connection: feishuState.binding?.connection ?? null,
              chatName: feishuState.binding?.chatName ?? null,
            }
          : null,
        botConfig: botId
          ? {
              muted: asBool(botCfg.muted, false),
              defaultSwarmTitlePrefix: asString(botCfg.defaultSwarmTitlePrefix, 'Feishu'),
            }
          : null,
        recentEvents,
      };
    };

    // 3. Subscribe to global Swarm events and record transitions.
    const offEvents = ctx.events.subscribe((event) => {
      if (event.type !== 'swarm') return;
      const swarmId = event.data.swarm?.id ?? event.data.swarmId;
      const summary = `${event.data.type}: ${swarmId}`;
      recordEvent('swarm', event.data.swarm?.botId ?? null, summary);
      log.info(summary);
    });
    ctx.effect(() => offEvents);

    // 4. Register unified channel adapter for outbound deliveries.
    const offAdapter = ctx.channels.registerAdapter(PLUGIN_ID, {
      channelId,
      onDeliver: async (reply) => {
        const botCfg = ctx.plugins.getBotConfig(PLUGIN_ID, reply.botId);
        const muted = asBool(botCfg.muted, false);
        if (!syncEnabled || muted) {
          recordEvent('delivery_skipped', reply.botId, `skipped (${muted ? 'muted' : 'sync_disabled'})`);
          return;
        }
        const feishuState = ctx.feishu.link.state(reply.botId);
        if (!feishuState.binding || feishuState.binding.status !== 'active') {
          recordEvent('delivery_skipped', reply.botId, 'skipped (feishu_not_active)');
          return;
        }
        const outboundText = `${notifyPrefix} ${reply.text}`.trim();
        const result = await ctx.feishu.service.sendToGroup({
          botId: reply.botId,
          conversationId: reply.conversationId,
          session: 'dm',
          requestId: `fsb:${reply.externalMessageId ?? Date.now()}`,
          text: outboundText,
        });
        recordEvent(result.ok ? 'delivery_sent' : 'delivery_failed', reply.botId, result.message);
      },
    });
    ctx.effect(() => offAdapter);

    // 5. Protected HTTP API mounted at /api/p/feishu-swarm-bridge/*
    const api = new Hono();

    api.get('/overview', (c) => {
      const botId = c.req.query('botId')?.trim() || undefined;
      return c.json(buildOverview(botId));
    });

    api.post('/ingest', async (c) => {
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body.botId !== 'string' || typeof body.text !== 'string') {
        return c.json({ ok: false, error: 'botId and text are required' }, 400);
      }
      const res = await ctx.channels.ingest({
        pluginId: PLUGIN_ID,
        channelId: typeof body.channelId === 'string' && body.channelId.trim() ? body.channelId : channelId,
        botId: body.botId,
        text: body.text,
        senderName: typeof body.senderName === 'string' ? body.senderName : undefined,
        senderId: typeof body.senderId === 'string' ? body.senderId : undefined,
        externalMessageId: typeof body.externalMessageId === 'string' ? body.externalMessageId : undefined,
        summary: typeof body.summary === 'string' ? body.summary : undefined,
      });
      if (!res.ok) return c.json(res, 400);
      recordEvent('ingest', body.botId, `route=${res.route ?? 'dedup'} dedup=${Boolean(res.deduplicated)}`);
      return c.json(res);
    });

    api.put('/token', async (c) => {
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      const token = typeof body?.token === 'string' ? body.token.trim() : '';
      if (!token) {
        return c.json({ ok: false, error: 'token must be a non-empty string' }, 400);
      }
      const meta = secrets.set(TOKEN_SECRET_KEY, token, 'Feishu Swarm Bridge token');
      recordEvent('secret_updated', null, `updated ${meta.name}`);
      return c.json({ ok: true, secret: meta });
    });

    ctx.effect(() => ctx.http.mountApi(PLUGIN_ID, api));

    // 6. Dual Native + ACP read-only tool (`feishu_swarm_overview`).
    const formatOverviewText = (botId?: string) => JSON.stringify(buildOverview(botId), null, 2);

    const ext = defineExtension({
      name: `kernel:${PLUGIN_ID}`,
      tools: [
        defineTool({
          name: TOOL_NAME,
          description: 'Read live Feishu binding state, active Swarm rooms, and bridge event history.',
          parameters: obj({
            botId: opt(str({ description: 'Optional bot id to inspect its Feishu binding and bridge config.' })),
          }),
          execute: async (args) => ({
            output: [{ type: 'text', text: formatOverviewText(args.botId) }],
          }),
        }),
      ],
    });

    ctx.effect(() =>
      ctx.harness.registerExtension({
        pluginId: PLUGIN_ID,
        extension: ext,
        toolRisks: { [TOOL_NAME]: 'read' },
      }),
    );

    ctx.effect(() =>
      ctx.acp.registerTool({
        pluginId: PLUGIN_ID,
        name: TOOL_NAME,
        description: 'Read live Feishu binding state, active Swarm rooms, and bridge event history.',
        inputSchema: {
          type: 'object',
          properties: {
            botId: { type: 'string', description: 'Optional bot id to inspect.' },
          },
        },
        risk: 'read',
        sessionKinds: ['dm', 'assignment', 'swarm'],
        execute: async (args, context) => ({
          text: formatOverviewText(typeof args.botId === 'string' && args.botId.trim() ? args.botId : context.botId),
        }),
      }),
    );

    log.info(`ready (channelId=${channelId}, syncEnabled=${syncEnabled})`);
  },
});
