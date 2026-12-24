/**
 * The edge between the Feishu service and Feishu itself. Step 1c implements it over the official SDK
 * (`Client` for chat info, member names, reply and create; `WSClient` + `EventDispatcher` for events), loaded with
 * `await import()` only while some bot has a binding. Tests pass a fake. Nothing in the service imports the SDK.
 */

/** `GET /im/v1/chats/:chat_id`, the fields the bind check needs. Missing fields stay `undefined`. */
export interface FeishuChatInfo {
  name?: string;
  external?: boolean;
  chatStatus?: string;
}

export interface FeishuMember {
  openId: string;
  name: string;
}

/** Markdown is rendered as a `post` with a single `md` node; an image has to be uploaded first. */
export type FeishuContent = { kind: 'markdown'; markdown: string } | { kind: 'image'; imageKey: string };

/**
 * One message, or one part of a longer one. With `replyTo` it goes through the reply API
 * (`reply_in_thread: false`) and hangs on that message; without it, it is an ordinary message to `chatId`.
 * `uuid` is Feishu's one-hour de-duplication key: a retry of the same part reuses it.
 */
export interface FeishuOutgoing {
  appId: string;
  chatId: string;
  replyTo?: string;
  uuid: string;
  content: FeishuContent;
}

/**
 * Feishu answered and refused: the part was certainly not delivered.
 * - `retry`: rate limit or a server error; the same uuid is tried again later.
 * - `withdrawn`: the message being replied to was recalled (230011); the part goes out as an ordinary message.
 * - `permanent`: anything else.
 * Any other error (socket closed, timeout) means the result is unknown.
 */
export class FeishuSendRejected extends Error {
  constructor(
    readonly kind: 'retry' | 'withdrawn' | 'permanent',
    message: string,
  ) {
    super(message);
    this.name = 'FeishuSendRejected';
  }
}

/** The app lacks a permission. The settings page tells the user which one (`setFeishuWarning`). */
export class FeishuScopeMissing extends Error {
  constructor(readonly scope: string) {
    super(`feishu app lacks the scope ${scope}`);
    this.name = 'FeishuScopeMissing';
  }
}

export interface FeishuTransport {
  /** Throws when the group cannot be read; the bind check then refuses. */
  chatInfo(appId: string, chatId: string): Promise<FeishuChatInfo>;
  /** The member's display name in that group, `''` when unknown. Display only. */
  memberName(appId: string, chatId: string, openId: string): Promise<string>;
  /** Resolves once Feishu accepted the message. `messageId` is `''` when Feishu did not name one. */
  send(message: FeishuOutgoing): Promise<{ messageId: string }>;
  /** The people in the group, without bots. `truncated`: there are more than were read. Throws when it cannot be read. */
  members(appId: string, chatId: string): Promise<{ members: FeishuMember[]; truncated: boolean }>;
  /** Stops reading and throws as soon as the image is larger than `maxBytes`. Throws {@link FeishuScopeMissing}. */
  downloadImage(input: { appId: string; messageId: string; fileKey: string; maxBytes: number }): Promise<Buffer>;
  /** Returns the `imageKey` to send. Nothing is visible in the group yet. Throws {@link FeishuScopeMissing}. */
  uploadImage(input: { appId: string; data: Buffer }): Promise<string>;
}

/**
 * One `im.message.receive_v1` after the transport normalized it. Only ids decide anything; `text` is what the bot
 * reads (its own @ removed, other @ as `@name`), `attachments` counts what is not text.
 */
export interface FeishuInboundMessage {
  messageId: string;
  chatId: string;
  chatType: string;
  senderType: string;
  senderOpenId: string;
  /** This bot's open_id is among the mentions. `@all` alone does not count. */
  mentionedBot: boolean;
  text: string;
  /** All images and files, `imageKeys` included. */
  attachments: number;
  /** Images in the text of the message, in order; missing when there are none. */
  imageKeys?: string[];
  /** The message this one quotes, as Feishu names it in the event. */
  parentId?: string;
  /** A message type step 1 does not read at all (audio, card, forwarded bundle, ...). */
  unsupported: boolean;
}
