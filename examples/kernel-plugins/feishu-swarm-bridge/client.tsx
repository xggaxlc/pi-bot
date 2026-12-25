/**
 * Feishu-Swarm Bridge — Frontend UI plugin entry (`client.tsx`).
 *
 * Compiled on-demand by `KernelClientBundler` (esbuild) with `react`, `react/jsx-runtime`,
 * `react-dom`, and `pi-bot/client` resolved from the host's `globalThis.__PI_BOT_MODULES__`.
 *
 * Mounts two typed UI slots:
 * - `inspector.section` — live Swarm / Feishu bridge status panel in the right task inspector
 * - `bot.settings.tab`  — per-bot bridge configuration & binding status tab in Edit Bot modal
 */
import { useCallback, useEffect, useState } from 'react';
import { Button, defineClientPlugin } from 'pi-bot/client';

interface BridgeOverview {
  pluginId: string;
  channelId: string;
  notifyPrefix: string;
  syncEnabled: boolean;
  hasToken: boolean;
  adapters: Array<{ pluginId: string; channelId: string; hasOnDeliver: boolean }>;
  swarms: {
    total: number;
    active: number;
    items: Array<{
      id: string;
      botId: string;
      title: string;
      status: string;
      members: number;
      working: number;
      boardSeq: number;
    }>;
  };
  feishu: {
    bound: boolean;
    status: string | null;
    connection: string | null;
    chatName: string | null;
  } | null;
  botConfig: {
    muted: boolean;
    defaultSwarmTitlePrefix: string;
  } | null;
  recentEvents: Array<{
    id: number;
    kind: string;
    botId?: string;
    summary: string;
    createdAt: number;
  }>;
}

interface ClientApi {
  get?<T>(url: string): Promise<T>;
}

async function fetchOverview(api: ClientApi | undefined, botId?: string): Promise<BridgeOverview> {
  const qs = botId ? `?botId=${encodeURIComponent(botId)}` : '';
  const url = `/api/p/feishu-swarm-bridge/overview${qs}`;
  if (api && typeof api.get === 'function') {
    return await api.get<BridgeOverview>(url);
  }
  const res = await fetch(url, { credentials: 'include' });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return (await res.json()) as BridgeOverview;
}

export default defineClientPlugin({
  apply(ctx) {
    const api = ctx.api as ClientApi | undefined;

    function BridgeInspectorSection(props: { activeBot?: { id: string; name?: string } | null; conversationId?: string | null }) {
      const botId = props.activeBot?.id;
      const [overview, setOverview] = useState<BridgeOverview | null>(null);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState<string | null>(null);

      const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
          const data = await fetchOverview(api, botId);
          setOverview(data);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setLoading(false);
        }
      }, [botId]);

      useEffect(() => {
        void load();
      }, [load]);

      return (
        <section className="rounded-lg border border-border bg-card p-3 text-xs space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="font-medium text-foreground">Feishu × Swarm Bridge</div>
            <Button size="sm" variant="ghost" onClick={() => void load()} disabled={loading}>
              {loading ? 'Loading…' : 'Refresh'}
            </Button>
          </div>

          {error ? (
            <div className="text-destructive">Failed to load bridge overview: {error}</div>
          ) : !overview ? (
            <div className="text-muted-foreground">Loading bridge status…</div>
          ) : (
            <div className="space-y-1.5 text-muted-foreground">
              <div className="flex items-center justify-between">
                <span>Channel</span>
                <span className="font-mono text-foreground">{overview.channelId}</span>
              </div>
              <div className="flex items-center justify-between">
                <span>Active Swarms</span>
                <span className="text-foreground">
                  {overview.swarms.active} / {overview.swarms.total}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span>Feishu Link</span>
                <span className="text-foreground">
                  {overview.feishu?.bound
                    ? `${overview.feishu.connection ?? overview.feishu.status}${overview.feishu.chatName ? ` (${overview.feishu.chatName})` : ''}`
                    : 'Not bound'}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span>Outbound Sync</span>
                <span className="text-foreground">{overview.syncEnabled ? 'Enabled' : 'Disabled'}</span>
              </div>
              <div className="flex items-center justify-between">
                <span>Bridge Token</span>
                <span className="text-foreground">{overview.hasToken ? 'Configured' : 'Not set'}</span>
              </div>
              {overview.recentEvents.length > 0 && (
                <div className="pt-1 border-t border-border space-y-1">
                  <div className="font-medium text-foreground">Recent Events</div>
                  {overview.recentEvents.slice(0, 3).map((ev) => (
                    <div key={ev.id} className="truncate" title={ev.summary}>
                      <span className="font-mono text-[10px] mr-1">[{ev.kind}]</span>
                      {ev.summary}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>
      );
    }

    function BridgeBotSettingsTab(props: { bot: { id: string; name?: string } }) {
      const botId = props.bot.id;
      const localCfg = (ctx.botConfigs?.[botId] ?? {}) as Record<string, unknown>;
      const [overview, setOverview] = useState<BridgeOverview | null>(null);
      const [error, setError] = useState<string | null>(null);

      useEffect(() => {
        let cancelled = false;
        fetchOverview(api, botId)
          .then((data) => {
            if (!cancelled) setOverview(data);
          })
          .catch((err) => {
            if (!cancelled) setError(err instanceof Error ? err.message : String(err));
          });
        return () => {
          cancelled = true;
        };
      }, [botId]);

      const muted = overview?.botConfig?.muted ?? Boolean(localCfg.muted);
      const titlePrefix =
        overview?.botConfig?.defaultSwarmTitlePrefix ??
        (typeof localCfg.defaultSwarmTitlePrefix === 'string' ? localCfg.defaultSwarmTitlePrefix : 'Feishu');

      return (
        <div className="space-y-3 text-sm">
          <div>
            <h3 className="font-medium text-foreground">Feishu Swarm Bridge</h3>
            <p className="text-xs text-muted-foreground">
              Per-bot status for the reference full-stack kernel plugin ({ctx.pluginId}).
            </p>
          </div>
          <div className="rounded-lg border border-border p-3 space-y-2 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">Bot</span>
              <span className="font-mono">{props.bot.name ?? botId}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">Muted Notifications</span>
              <span>{muted ? 'Yes' : 'No'}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">Swarm Title Prefix</span>
              <span className="font-mono">{titlePrefix}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">Feishu Status</span>
              <span>{overview?.feishu?.status ?? (error ? `Error: ${error}` : 'Loading…')}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">Registered Adapters</span>
              <span>{overview?.adapters.length ?? 0}</span>
            </div>
          </div>
        </div>
      );
    }

    const offInspector = ctx.slots.register('inspector.section', {
      id: 'feishu-swarm-bridge-overview',
      pluginId: ctx.pluginId,
      order: 40,
      component: BridgeInspectorSection,
    });
    const offBotTab = ctx.slots.register('bot.settings.tab', {
      id: 'feishu-swarm-bridge',
      pluginId: ctx.pluginId,
      label: 'Feishu Swarm',
      shortLabel: 'Swarm',
      component: BridgeBotSettingsTab,
    });

    ctx.effect(offInspector);
    ctx.effect(offBotTab);
  },
});
