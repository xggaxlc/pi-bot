import type { Conversation, Harness } from '@earendil-works/pi-durable';
import type { DatabaseSync } from 'node:sqlite';
import type {
  BotTransferBotMeta,
  BotTransferBundle,
  BotTransferConversationMeta,
  BotTransferEntry,
} from '../../contracts/bot-transfer.js';
import type { DomainStore } from '../../domain/store.js';

/** 导入端需要的平台能力。做成窄接口：单测可以只给这几样，不必起整个 Platform。 */
export interface TransferImportDeps {
  store: DomainStore;
  /** `bot.db` 的连接（`platform.db.db`）。 */
  db: DatabaseSync;
  harness: Harness;
  /** `platform.ensureDmThread`：建空 DM 会话（同时写 thread_index 与文档）。 */
  ensureDmThread: (botId: string) => Promise<Conversation>;
  /** `platform.purgeBotConversations`：失败时删掉这一只新建的 DM 会话（走既有的级联删除路径）。 */
  purgeBotConversations: (botId: string) => Promise<unknown>;
  now?: () => number;
}

export interface ParsedConversation {
  meta: BotTransferConversationMeta;
  entries: BotTransferEntry[];
  /** 引用的 entry 不在包里（或形状不对）而被丢掉的 head / edits 条数：预览与结果里必须说出来。 */
  unresolved: { head: number; edits: number };
  /** 老包（导出端就把 head / edits 丢了）在 `bundle.json` 里声明的丢弃数：不是这次丢的，但同样是损失。 */
  legacyDropped: { head: number; edits: number };
}

export interface ParsedBot {
  meta: BotTransferBotMeta;
  soul: string;
  /** bot 相对路径（`MEMORY.md` / `topics/x.md`）→ 正文。 */
  memory: { rel: string; text: string }[];
  /** 技能目录名 → 目录内文件（相对技能目录）。 */
  skills: { folder: string; files: { rel: string; data: Buffer }[] }[];
  conversations: ParsedConversation[];
  /** 引用缺失之类的**单只**问题：预览里当警告，提交时这一只失败、其它只照建。 */
  problems: string[];
  /** 被丢掉的可点击 URL 数（B1：附件 / 扩展卡片里指向本实例之外的链接）。 */
  removedUrls: number;
}

export interface ParsedPackage {
  bundle: BotTransferBundle;
  bots: ParsedBot[];
}

export interface TransferPreviewInput {
  zip: Buffer;
}
