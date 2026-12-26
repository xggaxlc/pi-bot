export type FeishuBindingStatus = 'waiting_group' | 'active' | 'suspended';

export interface FeishuCandidate {
  messageId: string;
  senderName: string;
  senderIdTail: string;
  chatName: string;
  preview: string;
  createdAt: number;
  /** 不能确认的原因；为空才可确认。 */
  refusal?: 'external_group' | 'chat_unreadable';
}

/** Who may mention the bot: the owner alone, or everybody in the group. */
export type FeishuAccessMode = 'owner' | 'everyone';

/** `PUT /api/p/feishu/bots/:id/access`, answered with the new `FeishuState`. */
export interface FeishuAccessUpdate {
  mode: FeishuAccessMode;
}

export interface FeishuBindingView {
  status: FeishuBindingStatus;
  /** 扫码是否已认出主人。 */
  ownerKnown: boolean;
  ownerName?: string;
  chatName?: string;
  connection: 'connecting' | 'connected' | 'disconnected' | 'blocked_other_instance';
  /** 给用户看的原因文案。 */
  lastError?: string;
  candidates: FeishuCandidate[];
  /** 绑定群之后才有。 */
  accessMode?: FeishuAccessMode;
}

/** GET 状态；未接入时 binding 为 null。 */
export interface FeishuState {
  binding: FeishuBindingView | null;
  /** 进行中的扫码会话；没有或已结束时省略。 */
  registerSession?: FeishuRegisterStart;
}

export interface FeishuRegisterStart {
  sessionId: string;
  url: string;
  expiresAt: number;
}

export interface FeishuRegisterStatus {
  status: 'pending' | 'success' | 'expired' | 'denied' | 'error';
  message?: string;
}

/** Structured projection stored in `entry.pluginData` for `app.feishu-message`. */
export interface FeishuMessagePluginData {
  sender: string;
  role?: 'owner' | 'member';
  text: string;
}
