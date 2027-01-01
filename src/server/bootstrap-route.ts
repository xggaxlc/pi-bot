import type { Hono } from 'hono';
import { loadCompactionSettings } from '../domain/compaction.js';
import { resolveDefaultTimezone } from '../domain/cron.js';
import { loadSecurityPolicy } from '../domain/security.js';
import { resolveSettings } from '../domain/settings.js';
import { getHealthStatus } from '../health.js';
import { isAuthEnabled } from '../routes/auth.js';
import { listAcpAgentsStatus } from '../runtime/acp-manager.js';
import type { Platform } from '../runtime/platform.js';

export type BootstrapRouteDeps = Pick<
  Platform,
  'store' | 'models' | 'listThreads' | 'botStatuses' | 'listScheduledTasks'
>;

export function registerBootstrapRoute(app: Hono, platform: BootstrapRouteDeps): void {
  app.get('/api/bootstrap', async (c) => {
    const [bots, dmThreads] = await Promise.all([
      Promise.resolve(platform.store.listBots()),
      platform.listThreads(),
    ]);
    const dmConversationIds: Record<string, string> = {};
    for (const thread of dmThreads) {
      if (!thread.archived && thread.botId && thread.conversationId && !dmConversationIds[thread.botId]) {
        dmConversationIds[thread.botId] = thread.conversationId;
      }
    }
    return c.json({
      version: getHealthStatus().version,
      auth: {
        enabled: isAuthEnabled(),
      },
      bots,
      groups: platform.store.listGroups(),
      templates: platform.store.listTemplates().map((template) => ({
        id: template.id,
        name: template.name,
        title: template.title,
        description: template.description,
        avatar: template.avatar,
      })),
      models: platform.models.list(),
      settings: {
        compaction: loadCompactionSettings(),
        values: resolveSettings().values,
        security: loadSecurityPolicy(),
      },
      statuses: platform.botStatuses(),
      dmConversationIds,
      schedules: platform.listScheduledTasks(),
      acpAgents: listAcpAgentsStatus(),
      defaultTimezone: resolveDefaultTimezone(),
    });
  });
}
