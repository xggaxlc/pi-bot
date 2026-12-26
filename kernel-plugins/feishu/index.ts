import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  AppThread,
  conversationKey,
  defineExtension,
  defineKernelPlugin,
  defineTool,
  isLocalEnvId,
  isRoutineWorkerSession,
  obj,
  opt,
  resolveConversationEnvId,
  section,
  str,
  type Context,
  type KernelWakeSourceHandler,
} from 'pi-bot/kernel';
import {
  getFeishuBinding,
  isFeishuSourceSubmitted,
  releaseFeishuSource,
  settleFeishuSource,
} from './server/db.js';
import {
  FEISHU_SEND_GROUP_EXTENSION,
  FEISHU_SEND_INPUT_SCHEMA,
  FEISHU_SEND_TOOL,
  FEISHU_SEND_TOOL_META,
  feishuSendVisible,
} from './server/feishu-send-meta.js';
import { FeishuLink } from './server/link.js';
import { migrateLegacyFeishuState } from './server/migrate.js';
import { FEISHU_SEND_TEXT } from './server/outbox.js';
import {
  FEISHU_GROUP_CLEARED_NOTICE,
  FEISHU_SEND_TOOL_DESCRIPTION,
  feishuGroupPrompt,
} from './server/prompt.js';
import { FeishuRegistrations } from './server/registration.js';
import { isFeishuRequestId } from './server/request-id.js';
import { requesterOf } from './server/requester.js';
import { createFeishuApi } from './server/routes.js';
import { createFeishuSchema } from './server/schema.js';
import { createFeishuSecretStore } from './server/secrets.js';
import { FeishuService } from './server/service.js';
import {
  FEISHU_ENTRY_KIND,
  FEISHU_LEGACY_WAKE_SOURCE_KIND,
  FEISHU_PLUGIN_ID,
  FEISHU_WAKE_SOURCE_KIND,
} from './server/types.js';

export interface FeishuPluginService {
  service: FeishuService;
  link: FeishuLink;
  registrations: FeishuRegistrations;
}

const failed = (text: string) => ({ output: [{ type: 'text' as const, text }], isError: true });

export default defineKernelPlugin({
  name: FEISHU_PLUGIN_ID,
  inject: [
    'store',
    'db',
    'events',
    'approvals',
    'conversations',
    'http',
    'harness',
    'acp',
    'channels',
    'uploads',
    'media',
    'secrets',
    'storage',
    'lifecycle',
    'logger',
  ],
  apply(ctx: Context) {
    const log = ctx.logger('feishu-plugin');
    const feishuDb = ctx.storage.openDb(FEISHU_PLUGIN_ID, 'feishu.db');
    createFeishuSchema(feishuDb);

    const secretStore = createFeishuSecretStore(feishuDb, ctx.secrets.scoped(FEISHU_PLUGIN_ID), log);
    const migration = migrateLegacyFeishuState({
      feishuDb,
      legacyBotDb: ctx.db.db,
      secretStore,
      legacySecretsDir: path.join(ctx.lifecycle.dataDir, 'secrets', '_feishu'),
      log,
    });
    if (!migration.skipped && (migration.copiedRows > 0 || migration.migratedSecrets > 0 || migration.warnings > 0 || migration.retryPending)) {
      log.info(
        migration.retryPending
          ? `feishu legacy migration incomplete (will retry on next start): rows=${migration.copiedRows} secrets=${migration.migratedSecrets} warnings=${migration.warnings}`
          : `feishu legacy migration completed: rows=${migration.copiedRows} secrets=${migration.migratedSecrets} warnings=${migration.warnings}`,
      );
    }

    const service = new FeishuService({
      db: feishuDb,
      store: ctx.store,
      uploads: ctx.uploads,
      media: ctx.media,
      ensureDmThread: (botId) => ctx.conversations.ensureDmThread(botId),
      subscribe: (conversationId) => ctx.lifecycle.subscribeConversation(conversationId),
      refreshBeforeDispatch: (conversationId) => ctx.lifecycle.refreshBeforeDispatch(conversationId),
      submitNativeInput: (input) => ctx.channels.submitNativeInput(input),
      enqueuePersistedAcpWake: (input) => ctx.channels.enqueuePersistedAcpWake(FEISHU_PLUGIN_ID, input),
      hasPersistedAcpWake: (sourceKind, sourceId) => ctx.channels.hasPersistedAcpWake(sourceKind, sourceId),
      inspectSubmission: (conversationId, requestId) => ctx.channels.inspectSubmission(conversationId, requestId),
      readNativeOutcome: (conversation, rec) => ctx.channels.readNativeOutcome(conversation, rec),
      readAcpTurn: (conversation, inputEntry, requestId) => ctx.channels.readAcpTurn(conversation, inputEntry, requestId),
      abortSubmission: (submissionId) => ctx.channels.abortSubmission(submissionId),
      parkedOnApprovalSince: (conversation, inputEntry, engine) =>
        ctx.channels.parkedOnApprovalSince(conversation, inputEntry, engine),
      hasActiveAcpRun: (conversationId) => ctx.lifecycle.hasActiveAcpRun(conversationId),
      isRecovering: (conversationId) => ctx.lifecycle.isConversationRecovering(conversationId),
      resetThread: (conversationId) => ctx.lifecycle.resetThread(conversationId),
      log,
    });

    const link = new FeishuLink({
      db: feishuDb,
      store: ctx.store,
      secrets: secretStore,
      service,
      dataDir: ctx.lifecycle.dataDir,
      isTestMode: () => ctx.lifecycle.isTestMode(),
      listTrashBots: () => ctx.lifecycle.listTrashBots(),
      log,
    });

    const registrations = new FeishuRegistrations({
      db: feishuDb,
      link,
      botExists: (botId) => ctx.store.getBot(botId) !== undefined,
      log,
    });

    const disposers: Array<() => void> = [];

    disposers.push(
      ctx.http.mountApi(
        FEISHU_PLUGIN_ID,
        createFeishuApi({ db: feishuDb, store: ctx.store, service, link, registrations, log }),
      ),
    );

    const feishuGroupSection = section('feishu-group', async (input, toolCtx) => {
      const thread = await input.read.snapshot(AppThread, input.conversationId, toolCtx);
      if (!thread?.botId || thread.kind !== 'dm') return undefined;
      return feishuGroupPrompt(feishuDb, thread.botId) || undefined;
    });

    disposers.push(
      ctx.harness.registerExtension({
        pluginId: FEISHU_PLUGIN_ID,
        extension: defineExtension({
          name: FEISHU_SEND_GROUP_EXTENSION,
          sections: [feishuGroupSection],
        }),
        threadKinds: ['dm'],
        matchThread: (bot, thread) => thread.kind === 'dm' && getFeishuBinding(feishuDb, bot.id)?.status === 'active',
      }),
    );

    const feishuSendTool = defineTool({
      name: FEISHU_SEND_TOOL,
      description: FEISHU_SEND_TOOL_DESCRIPTION,
      parameters: obj({
        text: opt(str({ description: '消息正文，支持加粗、列表、引用、代码块和链接，不支持表格。text 和 image 至少填一项。' })),
        image: opt(str({ description: '一张图片的路径，相对工作目录；最大 10 MB，路径限制与 send_file 相同。' })),
      }),
      execute: async (rawArgs, api, toolCtx) => {
        const args = rawArgs as { text?: string; image?: string };
        const thread = await api.snapshot(AppThread, api.conversationId, toolCtx);
        if (!thread?.botId) return failed('无法确定当前 Bot，这次没有发送。');
        const envId = resolveConversationEnvId(thread.env, ctx.store.getBot(thread.botId)?.defaultEnv);
        const isRemote = args.image !== undefined && !isLocalEnvId(envId);
        if (isRemote && !api.env) {
          return failed(`会话绑定在远程机器 "${envId}" 上，但没有可用的执行环境，这次没有发送。`);
        }
        const requestId = `native:${conversationKey(api.conversationId)}:${String(api.taskId)}`;
        const result = await service.sendToGroup({
          botId: thread.botId,
          conversationId: conversationKey(api.conversationId),
          session: thread.kind === 'dm' ? 'dm' : isRoutineWorkerSession(thread) ? 'routine' : 'other',
          requestId,
          text: args.text,
          image: args.image,
          ...(isRemote ? { remote: { env: api.env!, root: api.env!.cwd, context: toolCtx } } : {}),
        });
        return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
      },
    });

    disposers.push(
      ctx.harness.registerExtension({
        pluginId: FEISHU_PLUGIN_ID,
        extension: defineExtension({
          name: 'kernel:feishu:send',
          tools: [feishuSendTool],
        }),
        toolRisks: { [FEISHU_SEND_TOOL]: 'write' },
        toolMeta: { [FEISHU_SEND_TOOL]: FEISHU_SEND_TOOL_META },
        matchThread: (bot, thread) =>
          feishuSendVisible(feishuDb, bot.id) && (thread.kind === 'dm' || isRoutineWorkerSession(thread)),
      }),
    );

    disposers.push(
      ctx.acp.registerPromptSection({
        pluginId: FEISHU_PLUGIN_ID,
        id: 'feishu:group',
        tag: 'feishu-group',
        sessionKinds: ['dm'],
        render: (context) => feishuGroupPrompt(feishuDb, context.botId) || undefined,
        onClearedNotice: FEISHU_GROUP_CLEARED_NOTICE,
      }),
    );

    disposers.push(
      ctx.acp.registerTool({
        pluginId: FEISHU_PLUGIN_ID,
        name: FEISHU_SEND_TOOL,
        description: FEISHU_SEND_TOOL_DESCRIPTION,
        inputSchema: FEISHU_SEND_INPUT_SCHEMA,
        risk: 'write',
        sessionKinds: ['dm', 'routine'],
        isVisible: (context) => feishuSendVisible(feishuDb, context.botId),
        disallowedSessionMessage: FEISHU_SEND_TEXT.session,
        approvalLabel: '发送飞书群消息',
        meta: FEISHU_SEND_TOOL_META,
        execute: async (args, context) => {
          const root = context.resolveWorkspaceRoot ? await context.resolveWorkspaceRoot() : undefined;
          const result = await service.sendToGroup({
            botId: context.botId,
            conversationId: context.conversationId,
            session: context.sessionKind === 'dm' || context.sessionKind === 'routine' ? context.sessionKind : 'other',
            requestId: `acp:${randomUUID()}`,
            text: typeof args.text === 'string' ? args.text : undefined,
            image: typeof args.image === 'string' ? args.image : undefined,
            ...(root ? { root } : {}),
          });
          return { text: result.message, isError: !result.ok };
        },
      }),
    );

    const wakeHandler: KernelWakeSourceHandler = {
      isActionable: (sourceId) => isFeishuSourceSubmitted(feishuDb, sourceId),
      onSettle: (sourceId, disposition, at) =>
        settleFeishuSource(feishuDb, sourceId, disposition === 'cancel' ? 'cancelled' : 'error', at),
      onSwitchToNative: (sourceId) => releaseFeishuSource(feishuDb, sourceId),
      defaultDiscardDisposition: 'cancel',
      immutable: true,
    };

    disposers.push(ctx.channels.registerWakeSource(FEISHU_PLUGIN_ID, FEISHU_WAKE_SOURCE_KIND, wakeHandler));
    // Keep legacy 'feishu' wake source registered so pre-upgrade in-flight acp_pending_wakes rows settle safely.
    disposers.push(ctx.channels.registerWakeSource(FEISHU_PLUGIN_ID, FEISHU_LEGACY_WAKE_SOURCE_KIND, wakeHandler));

    disposers.push(
      ctx.channels.registerReceiptHandler(FEISHU_PLUGIN_ID, {
        matchRequestId: isFeishuRequestId,
        markWithdrawn: (requestId) => service.markWithdrawn(requestId),
        clearWithdrawn: (requestId) => service.clearWithdrawn(requestId),
        recoverWithdrawn: (requestId) => service.recoverWithdrawn(requestId),
      }),
    );

    disposers.push(
      ctx.channels.registerEntryKind(FEISHU_PLUGIN_ID, FEISHU_ENTRY_KIND, {
        immutable: true,
        standalone: true,
        project: (record) => {
          const data =
            record.data && typeof record.data === 'object'
              ? (record.data as { sender?: unknown; role?: unknown; text?: unknown; attachments?: unknown })
              : {};
          const sender = typeof data.sender === 'string' ? data.sender.trim() : '';
          const body = typeof data.text === 'string' ? data.text : '';
          const role: 'owner' | 'member' | undefined =
            data.role === 'owner' || data.role === '主人'
              ? 'owner'
              : data.role === 'member' || data.role === '成员'
                ? 'member'
                : undefined;
          return {
            text: `飞书 · ${String(data.sender ?? '')}：${body}`,
            pluginData: { sender, ...(role ? { role } : {}), text: body },
            ...(data.attachments !== undefined ? { attachments: data.attachments } : {}),
            standalone: true,
          };
        },
      }),
    );

    disposers.push(
      ctx.approvals.registerRequesterResolver(FEISHU_PLUGIN_ID, (call) =>
        requesterOf(
          {
            db: feishuDb,
            harness: () => ctx.lifecycle.harness(),
            hasActiveAcpRun: (conversationId) => ctx.lifecycle.hasActiveAcpRun(conversationId),
            inspectSubmission: (conversationId, requestId) => ctx.channels.inspectSubmission(conversationId, requestId),
          },
          call,
        ),
      ),
    );

    disposers.push(ctx.lifecycle.onBeforeResume(FEISHU_PLUGIN_ID, () => service.dropStaleOnBoot()));
    disposers.push(
      ctx.lifecycle.onReady(FEISHU_PLUGIN_ID, async () => {
        await service.start();
        link.start();
      }),
    );
    disposers.push(
      ctx.lifecycle.onBeforeStop(FEISHU_PLUGIN_ID, async () => {
        registrations.stop();
        await link.stop();
        await service.stop();
      }),
    );
    disposers.push(
      ctx.lifecycle.onBotPurged(FEISHU_PLUGIN_ID, (botId, reason) => {
        if (reason === 'deleted' || !ctx.store.getBot(botId)) {
          link.forgetBot(botId);
        }
      }),
    );
    disposers.push(ctx.lifecycle.onRetention(FEISHU_PLUGIN_ID, () => service.prune()));
    disposers.push(
      ctx.lifecycle.onConversationRunEnded(FEISHU_PLUGIN_ID, ({ botId }) => {
        service.onRunEnded(botId);
      }),
    );
    disposers.push(
      ctx.events.subscribe((ev) => {
        if (ev.type === 'global' && ev.data.what === 'bots') {
          link.reconcile();
        }
      }),
    );

    ctx.provide('feishu', { service, link, registrations } satisfies FeishuPluginService);

    ctx.effect(() => async () => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose();
        } catch {
          // Ignore cascading disposal errors.
        }
      }
      registrations.stop();
      await link.stop();
      await service.stop();
    });
  },
});
