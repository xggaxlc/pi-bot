/**
 * Dependencies one board-task / private-subagent path needs from the platform
 * (D48, narrowed by D131). Neutral module: interfaces and type-only imports only.
 * Must not value-import `work.ts` or `work-subagent.ts`.
 *
 * Private subagents share the harness (`spawnSubagent` / `cancelSubagent`) but
 * are not board rows and are not published as `type: 'task'` events.
 */
import type { Conversation, Harness } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import type { DomainStore } from '../domain/store.js';
import type { BotConfig } from '../domain/types.js';
import type { ThreadDoc } from './docs.js';
import type { EventBus } from './events.js';
import type { ModelManager } from './models.js';
import type { ThreadService } from './threads.js';
import type { WorkTask } from './work-task.js';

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
  /**
   * R-07（D198）：状态变了，让侧栏知道。同步签名、平台侧 fire-and-forget —— 这里的状态写手很多是同步的，
   * 一个「只是提示」的事件不该把它们变成 async。
   */
  noteActivity(botIds: string[]): void;
}
