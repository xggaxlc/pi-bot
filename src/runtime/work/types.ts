import type { JsonValue } from '@earendil-works/chord/json';
import type { Conversation, Harness } from '@earendil-works/pi-durable';
import type { BotDb } from '../../db.js';
import type { DomainStore } from '../../domain/store.js';
import type { BoardTask, BotConfig } from '../../domain/types.js';
import type { ThreadDoc } from '../../domain/docs.js';
import type { EventBus } from '../events.js';
import type { ModelManager } from '../models.js';
import type { ThreadService } from '../threads.js';
import type { WorkTask } from '../work-task.js';
import type { StopAllBackgroundJob } from '../work-stop-all.js';

/** `assign_task` from a routine worker session (D230): model-visible, so glossary terms only (D228). */
export const ROUTINE_ASSIGN_REFUSAL =
  '定时任务的执行会话里不能派任务。执行类的活在这一轮做完能做的；做不完的、要修的、需要别的 Bot 接手的，写进 routine_complete 的 summary（notify: true）交给主对话。';

/**
 * `message_task` from a routine worker session (D231, supplements D230): steering a task or resuming one stopped at
 * the tool-round cap would start work that outlives the run, the same reason `assign_task` is refused.
 */
export const ROUTINE_MESSAGE_TASK_REFUSAL =
  '定时任务的执行会话里不能给已有任务补话，也不能让停住的任务继续。这一轮做完能做的；要追加要求或要它接着跑的，写进 routine_complete 的 summary（notify: true）交给主对话。';

export const TERMINAL_TASK_STATUSES: readonly BoardTask['status'][] = ['completed', 'failed', 'cancelled', 'timeout'];

/**
 * Everything one **board task** needs: dispatch it, steer it, cancel it, and keep the row honest about what the
 * harness is doing (D48, narrowed by D131).
 *
 * Private subagents live here too (`spawnSubagent` / `cancelSubagent`) because they share the harness, but they
 * are not board rows and they are not published as `type: 'task'` events.
 */
export interface WorkDeps {
  db: BotDb;
  store: DomainStore;
  events: EventBus;
  models?: ModelManager;
  threads: ThreadService;
  /** Late-bound: the harness only exists after `Platform.start()`. */
  harness(): Harness;
  /**
   * `app.work`（G4b-wire 起工单首轮 / 续跑 / 分身都跑在它上面）。同样是 `start()` 里建出来的，晚绑定。
   */
  workTask(): WorkTask;
  whoIs(conversationId: string): Promise<{ bot: BotConfig; thread: ThreadDoc | undefined }>;
  ensureDmThread(botId: string): Promise<Conversation>;
  /** D37's re-freeze hook, owned by `Platform` (it also serves bot messages). */
  refreshBeforeDispatch(conversationId: string): Promise<void>;
  /** Abort a busy conversation's current turn and run this queued submission next (`conversations.interruptQueueItem`). */
  interruptQueueItem(conversationId: string, submissionId: string): Promise<boolean>;
  /**
   * R-07（D198）：状态变了，让侧栏知道。同步签名、平台侧 fire-and-forget —— 这里的状态写手很多是同步的，
   * 一个「只是提示」的事件不该把它们变成 async。
   */
  noteActivity(botIds: string[]): void;
  deliverAcpTaskMessage?: (input: {
    conversation: Conversation;
    conversationId: string;
    bot: BotConfig;
    modelPrompt: string;
    displayText: string;
    mode: 'steer' | 'followUp' | 'interrupt';
    fromBotId: string;
    origin?: 'user' | 'bot';
    deferredEntry?: { kind: string; data: JsonValue; requestId?: string };
  }) => Promise<'steered' | 'queued' | 'interrupted' | 'cancelled' | void> | void;
  abortAcpConversation?: (conversationId: string) => Promise<void>;
  stopBackgroundJobsForConversation?: (conversationId: string, reason?: string) => Promise<StopAllBackgroundJob[]>;
  hasActiveAcpRun?: (conversationId: string) => boolean;
  deliverAcpSubagentMessage?: (input: {
    conversation: Conversation;
    conversationId: string;
    bot: BotConfig;
    modelPrompt: string;
    displayText: string;
    mode: 'steer' | 'followUp' | 'interrupt';
    fromBotId: string;
    origin?: 'user' | 'bot';
    deferredEntry?: { kind: string; data: JsonValue; requestId?: string };
  }) => Promise<'steered' | 'queued' | 'interrupted' | 'cancelled' | void> | void;
}
