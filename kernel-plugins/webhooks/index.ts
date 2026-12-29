import path from 'node:path';
import { defineKernelPlugin, type Context } from 'pi-bot/kernel';
import { migrateLegacyWebhooksState } from './server/migrate.js';
import { createWebhooksApi, createWebhooksIngress } from './server/routes.js';
import { createWebhooksSchema } from './server/schema.js';
import {
  WEBHOOK_ENTRY_KIND,
  WEBHOOK_WAKE_SOURCE_KIND,
  WEBHOOKS_PLUGIN_ID,
  WebhookInboxService,
} from './server/service.js';

export interface WebhooksPluginService {
  service: WebhookInboxService;
}

export default defineKernelPlugin({
  name: WEBHOOKS_PLUGIN_ID,
  inject: [
    'store',
    'db',
    'conversations',
    'http',
    'channels',
    'secrets',
    'storage',
    'lifecycle',
    'plugins',
    'logger',
  ],
  apply(ctx: Context) {
    const log = ctx.logger(WEBHOOKS_PLUGIN_ID);
    const db = ctx.storage.openDb(WEBHOOKS_PLUGIN_ID, 'webhooks.db');
    createWebhooksSchema(db);

    const scopedSecrets = ctx.secrets.scoped(WEBHOOKS_PLUGIN_ID);
    try {
      const migration = migrateLegacyWebhooksState({
        webhooksDb: db,
        legacyBotDb: ctx.db.db,
        secrets: scopedSecrets,
        legacySecretsFile: path.join(ctx.lifecycle.dataDir, 'webhook-secrets.json'),
        log,
      });
      if (
        !migration.skipped &&
        (migration.migratedEndpoints > 0 ||
          migration.migratedPendingEvents > 0 ||
          migration.migratedSecrets > 0 ||
          migration.warnings > 0 ||
          migration.retryPending)
      ) {
        log.info(
          migration.retryPending
            ? `webhooks legacy migration incomplete (will retry on next start): endpoints=${migration.migratedEndpoints} pendingEvents=${migration.migratedPendingEvents} secrets=${migration.migratedSecrets} warnings=${migration.warnings}`
            : `webhooks legacy migration completed: endpoints=${migration.migratedEndpoints} pendingEvents=${migration.migratedPendingEvents} secrets=${migration.migratedSecrets} warnings=${migration.warnings}`,
        );
      }
    } catch (error) {
      log.warn(`webhooks legacy migration failed (continuing startup): ${error instanceof Error ? error.message : String(error)}`);
    }

    const service = new WebhookInboxService({
      db,
      secrets: scopedSecrets,
      getBot: (botId) => ctx.store.getBot(botId),
      isEnabledForBot: (botId) => ctx.plugins.isEnabledForBot(WEBHOOKS_PLUGIN_ID, botId),
      ensureDmThread: (botId) => ctx.conversations.ensureDmThread(botId),
      subscribe: (conversationId) => ctx.lifecycle.subscribeConversation(conversationId),
      refreshBeforeDispatch: (conversationId) => ctx.lifecycle.refreshBeforeDispatch(conversationId),
      submitNativeInput: (input) => ctx.channels.submitNativeInput(input, WEBHOOKS_PLUGIN_ID),
      inspectSubmission: (conversationId, requestId) => ctx.channels.inspectSubmission(conversationId, requestId),
      enqueuePersistedAcpWake: (input) => ctx.channels.enqueuePersistedAcpWake(WEBHOOKS_PLUGIN_ID, input),
      hasPersistedAcpWake: (sourceKind, sourceId) => ctx.channels.hasPersistedAcpWake(sourceKind, sourceId),
      log,
    });

    const disposers: Array<() => void> = [];

    disposers.push(
      ctx.http.mountApi(
        WEBHOOKS_PLUGIN_ID,
        createWebhooksApi({
          service,
          botExists: (botId) => ctx.store.getBot(botId) !== undefined,
        }),
      ),
    );
    disposers.push(
      ctx.http.mountWebhook(
        WEBHOOKS_PLUGIN_ID,
        createWebhooksIngress({ service }),
      ),
    );

    disposers.push(
      ctx.channels.registerEntryKind(WEBHOOKS_PLUGIN_ID, WEBHOOK_ENTRY_KIND, {
        immutable: false,
        standalone: false,
        project: (record) => {
          const data = (record.data ?? {}) as { summary?: unknown; count?: unknown };
          const summary =
            typeof data.summary === 'string' && data.summary.trim()
              ? data.summary.trim()
              : `收到 ${typeof data.count === 'number' ? data.count : 1} 条 Webhook 事件`;
          return { text: summary, standalone: false };
        },
      }),
    );

    disposers.push(
      ctx.channels.registerWakeSource(WEBHOOKS_PLUGIN_ID, WEBHOOK_WAKE_SOURCE_KIND, {
        isActionable: (batchId) => service.isBatchActionable(batchId),
        onComplete: (batchId, at) => service.completeBatch(batchId, at),
        onSettle: (batchId, disposition, at) => service.settleBatch(batchId, disposition, at),
        onSwitchToNative: (batchId) => service.switchBatchToNative(batchId),
        defaultDiscardDisposition: 'fail',
      }),
    );

    disposers.push(ctx.lifecycle.onReady(WEBHOOKS_PLUGIN_ID, () => service.start()));
    disposers.push(ctx.lifecycle.onBeforeStop(WEBHOOKS_PLUGIN_ID, () => service.stop()));
    disposers.push(
      ctx.lifecycle.onBotPurged(WEBHOOKS_PLUGIN_ID, (botId, reason) => {
        if (reason === 'deleted' || !ctx.store.getBot(botId)) {
          service.forgetBot(botId);
        }
      }),
    );
    disposers.push(ctx.lifecycle.onRetention(WEBHOOKS_PLUGIN_ID, () => service.prune()));

    ctx.provide('webhooks', { service } satisfies WebhooksPluginService);

    ctx.effect(() => async () => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose();
        } catch {
          // ignore cascading disposal errors
        }
      }
      await service.stop();
    });
  },
});
