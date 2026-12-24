import { BACKGROUND_CONTEXT, withCancel, type Context } from '@earendil-works/chord/context';
import {
  AssistantEntry, Harness, LiveDoc, configure, createRegistry, defineDoc, defineDocFamily,
  type AgentChange, type ConversationId, type Extension,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import type { BotConfig } from '../../domain/types.js';
import { resolvePluginIds } from '../../domain/plugins.js';
import { readSkill } from '../../domain/skills.js';
import { effectiveRules, loadSecurityPolicy } from '../../domain/security.js';
import { skillIndexCache } from '../../domain/skills-cache.js';
import { createLogger } from '../../log.js';
import { PLUGIN_META } from '../../plugins/index.js';
import { channelInput, createChannelExtension } from './agent.js';
import { channelAllows, channelKey, channelText, clipText, sourceOf, validChannelId,
  type ChannelBinding, type ChannelDelivery, type ChannelEvent, type ChannelRoute } from './protocol.js';
import { ChannelStore, type ChannelJob } from './store.js';

const log = createLogger('channels');
const RETRY_MS = 2_000;
const PARALLEL = 8;
const REQUEST_PREFIX = 'external-channel:';
const ChannelSessions = defineDocFamily<{ id: number }, string>({
  kind: 'app.channel-session', family: true, scope: 'session', version: 1,
  initial: () => ({ id: 0 }), checkpointWhen: () => true,
});
const ChannelIdentity = defineDoc<{ session: string }>({
  kind: 'app.channel-identity', scope: 'conversation', history: 'latest', fork: 'initial', version: 1,
  initial: () => ({ session: '' }), checkpointWhen: () => true,
});

export interface ChannelsDeps {
  database: string;
  runtime: string;
  binding(extensionId: string, bindingId: string): ChannelBinding | undefined;
  getBot(id: string): BotConfig | undefined;
  agent(bot: BotConfig, delegated: boolean, useBotSoul: boolean): AgentChange;
  models: NonNullable<Parameters<typeof Harness.open>[1]>['models'];
  assertModel(model: AgentChange['model']): Promise<void>;
  pluginsEnabled?(bot: BotConfig, plugin: string): boolean;
  readSkillBody?(botId: string, name: string): string | undefined;
}

export class Channels {
  readonly extension: Extension = createChannelExtension(this);
  private readonly lifetime = withCancel(BACKGROUND_CONTEXT);
  private store?: ChannelStore;
  private storage?: Awaited<ReturnType<typeof openNodeSqliteStorage>>;
  private harness?: Harness;
  private opening?: Promise<Harness>;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly active = new Map<string, Promise<void>>();
  private readonly retryAt = new Map<string, number>();
  private stopped = false;

  constructor(private readonly deps: ChannelsDeps) {}

  /** Resume accepted work, even if the adapter has not delivered a fresh event since restart. */
  start(): void {
    if (this.stopped || this.store) return;
    this.store = new ChannelStore(this.deps.database);
    this.wake();
  }

  private open(): Promise<Harness> {
    if (this.opening) return this.opening;
    this.opening = (async () => {
      const registry = createRegistry();
      registry.install(this.extension);
      this.storage = await openNodeSqliteStorage(this.deps.runtime);
      const harness = await Harness.open(this.storage, {
        registry, models: this.deps.models,
        settings: { toolExecution: 'sequential', followUpMode: 'one-at-a-time' },
      }, this.lifetime.context);
      this.harness = harness;
      return harness;
    })().catch(async error => {
      try { await this.storage?.close(BACKGROUND_CONTEXT); }
      finally { this.storage = undefined; this.opening = undefined; }
      throw error;
    });
    return this.opening;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    this.lifetime.cancel();
    await Promise.allSettled(this.active.values());
    await this.opening?.catch(() => {});
    await this.harness?.close(BACKGROUND_CONTEXT);
    await this.storage?.close(BACKGROUND_CONTEXT);
    this.store?.close();
  }

  private bot(id: string): BotConfig | undefined {
    const bot = this.deps.getBot(id);
    return bot?.acpAgentId ? undefined : bot;
  }

  private authorized(route: ChannelRoute): ChannelBinding | undefined {
    const binding = this.deps.binding(route.extensionId, route.bindingId);
    if (!binding || binding.botId !== route.botId || !channelAllows(binding, route) ||
      this.bot(route.botId)?.createdAt !== route.botCreatedAt) return undefined;
    return binding;
  }

  accept(extensionId: string, event: ChannelEvent): 'accepted' | 'duplicate' | 'forbidden' | 'unavailable' {
    if (!this.store || this.stopped) return 'unavailable';
    const binding = this.deps.binding(extensionId, event.bindingId);
    const bot = binding && this.bot(binding.botId);
    if (!binding || !bot || !channelAllows(binding, event)) return 'forbidden';
    const scope = [extensionId, event.bindingId, event.appId, event.tenantId];
    const id = channelKey('event', ...scope, event.eventId);
    const route: ChannelRoute = { ...sourceOf(event),
      extensionId, bindingId: event.bindingId, botId: bot.id, botCreatedAt: bot.createdAt, messageId: event.messageId };
    const session = channelKey('session', ...scope, bot.id, String(bot.createdAt), event.chatType, event.chatId, event.senderId);
    const inserted = this.store.enqueue({ id, session, route, kind: 'reply', botId: binding.botId, text: event.text },
      channelKey('message', ...scope, event.messageId));
    if (inserted) this.wake();
    return inserted ? 'accepted' : 'duplicate';
  }

  deliveries(extensionId: string): ChannelDelivery[] {
    if (!this.store || this.stopped) return [];
    const deliveries: ChannelDelivery[] = [];
    for (const { route, botId, delivery } of this.store.outbox(extensionId)) {
      const binding = this.authorized(route);
      if (!binding || (delivery.kind === 'proactive' && !binding.allowProactive) ||
        (delivery.kind === 'collaboration' && !this.canDeliverCollaboration(route, botId, binding))) continue;
      deliveries.push(delivery);
      if (deliveries.length === 40) break;
    }
    return deliveries;
  }

  acknowledge(extensionId: string, id: string): boolean {
    return !this.stopped && this.store?.acknowledge(extensionId, id) === true;
  }

  proactive(extensionId: string, bindingId: string, messageId: string, sendId: string, text: string):
    'accepted' | 'duplicate' | 'forbidden' | 'unavailable' {
    if (!this.store || this.stopped) return 'unavailable';
    const binding = this.deps.binding(extensionId, bindingId);
    if (!binding?.allowProactive) return 'forbidden';
    const job = this.store.byMessage(channelKey('message', extensionId, bindingId, binding.appId, binding.tenantId, messageId));
    if (!job || !this.authorized(job.route)) return 'forbidden';
    const id = channelKey('proactive', extensionId, bindingId, binding.appId, binding.tenantId, sendId);
    return this.store.queueDelivery(job.route, job.botId, this.delivery(job, id, text, 'proactive')) ? 'accepted' : 'duplicate';
  }

  private delivery(job: ChannelJob, id: string, text: string, kind: ChannelDelivery['kind'] = job.kind): ChannelDelivery {
    return {
      ...sourceOf(job.route),
      bindingId: job.route.bindingId,
      deliveryId: id,
      kind,
      replyTo: job.route.messageId,
      text,
    };
  }

  private wake(delay = 0): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.pump(), delay);
    this.timer.unref();
  }

  private pump(): void {
    if (!this.store || this.stopped) return;
    // Keep one in-flight turn per source session. Do not merge submissions into one answer.
    const now = Date.now();
    for (const [id, at] of this.retryAt) if (at <= now) this.retryAt.delete(id);
    for (const job of this.store.pending(new Set([...this.active.keys(), ...this.retryAt.keys()]), PARALLEL - this.active.size)) {
      const run = this.run(job).catch(() => {
        if (!this.stopped) {
          log.warn('External channel processing interrupted; will retry');
          this.retryAt.set(job.id, Date.now() + RETRY_MS);
        }
      }).finally(() => {
        this.active.delete(job.id);
        this.wake();
      });
      this.active.set(job.id, run);
    }
    if (this.retryAt.size) this.wake(Math.min(...this.retryAt.values()) - now);
  }

  private async run(job: ChannelJob): Promise<void> {
    const ctx = this.lifetime.context;
    const bot = this.bot(job.botId);
    const binding = this.authorized(job.route);
    if (!bot || !binding || (job.kind === 'collaboration' && !this.canDeliverCollaboration(job.route, job.botId, binding))) {
      this.store!.finish(job);
      return;
    }

    const harness = await this.open();
    const agent = this.deps.agent(bot, job.kind === 'collaboration', binding.useBotSoul);
    const tools = this.extension.tools!.filter(tool =>
      (tool.name === 'channel_skill' && job.kind === 'reply' && binding.skills.length > 0 && this.pluginEnabled(bot, 'skills')) ||
      (tool.name === 'channel_delegate' && job.kind === 'reply' && binding.collaborators.length > 0 && this.canDelegate(bot)));
    const config: AgentChange = { ...agent, extensions: [this.extension], tools, modelTools: null, cwd: null };
    const cid = await harness.commit(async tx => {
      const session = await tx.doc(ChannelSessions, job.session, job.session);
      if (session.id) return session.id as ConversationId;
      const created = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      await configure(tx, created.id, config);
      (await tx.doc(ChannelIdentity, created.id)).session = job.session;
      session.id = Number(created.id);
      return created.id;
    }, ctx);
    const conv = await harness.conversation(cid, ctx);
    if (!conv) throw new Error('Missing persisted channel conversation');
    const key = REQUEST_PREFIX + job.id;
    const previous = await harness.commit(tx => tx.submissionByRequest(conv.id, key), ctx);
    if (!previous) {
      if (!agent.model) throw new Error('Channel Bot has no configured model');
      await this.deps.assertModel(agent.model);
      await conv.configure(config, ctx);
    }
    // Repeating a request id returns the existing submission, even after a crash during the turn.
    const submission = previous ? await harness.submission(previous.id, ctx) : await conv.submit({
      type: 'input', whenBusy: 'followUp', requestId: key,
      content: channelInput(job.text, job.kind === 'collaboration'),
      entry: { kind: 'app.channel-input', data: { source: job.kind } },
    }, ctx);
    if (!submission) throw new Error('Missing persisted channel submission');
    const result = await submission.wait(ctx);
    const answer = result.status === 'done' && result.type === 'input' ? await harness.commit(tx => tx.entry(result.answer), ctx) : undefined;
    const text = answer?.conversationId === conv.id && AssistantEntry.is(answer)
      ? answer.model?.flatMap(msg => msg.role === 'assistant'
        ? msg.content.flatMap(block => block.type === 'text' ? [block.text] : []) : []).join('\n').trim() : undefined;
    const visible = text ? clipText(text) : 'The Bot could not complete this request.';
    const current = this.authorized(job.route);
    if (this.stopped) return;
    this.store!.finish(job, current && (job.kind === 'reply' || this.canDeliverCollaboration(job.route, job.botId, current))
      ? this.delivery(job, channelKey('delivery', job.id), visible) : undefined);
  }

  private canDeliverCollaboration(route: ChannelRoute, botId: string, binding: ChannelBinding): boolean {
    const origin = this.bot(route.botId);
    return !!origin && this.canDelegate(origin) && binding.collaborators.includes(botId) && !!this.bot(botId);
  }

  private canDelegate(bot: BotConfig): boolean {
    return this.pluginEnabled(bot, 'bot-comm') && effectiveRules(loadSecurityPolicy(), bot.security).rules['bot.message'] === 'allow';
  }

  private pluginEnabled(bot: BotConfig, plugin: string): boolean {
    return this.deps.pluginsEnabled?.(bot, plugin) ?? resolvePluginIds({ bot, known: PLUGIN_META }).includes(plugin);
  }

  private async origin(conversationId: ConversationId, ctx: Context): Promise<ChannelJob | undefined> {
    const harness = this.harness;
    if (!harness || this.stopped) return undefined;
    const live = await harness.snapshot(LiveDoc, conversationId, ctx);
    const inputs = live?.run?.inputs;
    if (inputs?.length !== 1) return undefined;
    const request = await harness.commit(tx => tx.submission(inputs[0]!), ctx);
    const key = request?.requestId;
    if (!key?.startsWith(REQUEST_PREFIX)) return undefined;
    const job = this.store?.byId(key.slice(REQUEST_PREFIX.length));
    const identity = await harness.snapshot(ChannelIdentity, conversationId, ctx);
    return job?.kind === 'reply' && job.session === identity?.session ? job : undefined;
  }

  async readApprovedSkill(cid: ConversationId, name: string, ctx: Context): Promise<string | undefined> {
    const job = await this.origin(cid, ctx);
    if (!job || !validChannelId(name) || !this.authorized(job.route)?.skills.includes(name)) return undefined;
    const bot = this.bot(job.botId);
    if (!bot || !this.pluginEnabled(bot, 'skills')) return undefined;
    if (this.deps.readSkillBody) return this.deps.readSkillBody(bot.id, name);
    const skill = readSkill(skillIndexCache.indexFor(bot.id), name);
    return skill.ok ? clipText(skill.text) : undefined;
  }

  async delegate(cid: ConversationId, call: string, botId: string, task: string, ctx: Context): Promise<boolean> {
    const origin = await this.origin(cid, ctx);
    if (!origin || !validChannelId(botId) || !this.authorized(origin.route)?.collaborators.includes(botId)) return false;
    const bot = this.bot(origin.botId);
    const text = channelText(task);
    if (!bot || !this.canDelegate(bot) || !this.bot(botId) || botId === bot.id || !text || this.stopped) return false;
    const id = channelKey('collaboration', origin.id, call);
    this.store!.enqueue({ id, session: id, route: origin.route, kind: 'collaboration', botId, text, parentId: origin.id });
    this.wake();
    return true;
  }
}
