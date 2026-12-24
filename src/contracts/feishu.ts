export type FeishuBindingStatus = 'waiting_group' | 'active' | 'suspended';
export interface FeishuCandidate {
  messageId: string; senderName: string; senderIdTail: string; chatName: string;
  preview: string; createdAt: number;
  /** 不能确认的原因；为空才可确认。 */
  refusal?: 'external_group' | 'chat_unreadable';
}
/** Who may mention the bot; the owner always may. */
export type FeishuAccessMode = 'owner' | 'members' | 'everyone';
/** `key` stands for a member. It cannot be turned back into an open_id, which the web never gets. */
export interface FeishuAccessView {
  mode: FeishuAccessMode;
  /** The members let in by name, whatever the mode; the owner is not listed. */
  members: { key: string; name: string }[];
}
/** `GET /api/bots/:id/feishu/members`: the people of the bound group to choose from. */
export interface FeishuMemberList {
  members: { key: string; name: string; idTail: string }[];
  /** The group has more members than were read. */
  truncated: boolean;
}
/** `PUT /api/bots/:id/feishu/access`, answered with the new `FeishuState`. */
export interface FeishuAccessUpdate { mode: FeishuAccessMode; memberKeys: string[] }
export interface FeishuBindingView {
  status: FeishuBindingStatus;
  /** 扫码是否已认出主人。 */
  ownerKnown: boolean;
  ownerName?: string; chatName?: string;
  connection: 'connecting' | 'connected' | 'disconnected' | 'blocked_other_instance';
  /** 给用户看的原因文案。 */
  lastError?: string;
  candidates: FeishuCandidate[];
  /** 绑定群之后才有。 */
  access?: FeishuAccessView;
}
/** GET 状态；未接入时 binding 为 null。 */
export interface FeishuState {
  binding: FeishuBindingView | null;
  /** 进行中的扫码会话；没有或已结束时省略。 */
  registerSession?: FeishuRegisterStart;
}
export interface FeishuRegisterStart { sessionId: string; url: string; expiresAt: number }
export interface FeishuRegisterStatus { status: 'pending' | 'success' | 'expired' | 'denied' | 'error'; message?: string }
