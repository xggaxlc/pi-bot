export type FollowUpStatus = 'pending' | 'fired' | 'cancelled' | 'failed';

export interface FollowUpRecord {
  id: string;
  botId: string;
  conversationId: string;
  reason: string;
  fireAt: number;
  status: FollowUpStatus;
  runtimeTaskId: string | null;
  createdAt: number;
  firedAt: number | null;
  cancelledAt: number | null;
  error: string;
}

/** UI-facing projection of a session follow-up timer (`follow_ups`). */
export interface FollowUpView {
  id: string;
  botId: string;
  conversationId: string;
  reason: string;
  fireAt: number;
  status: FollowUpStatus;
  createdAt: number;
}

/** SSE `followup` event payload carrying the latest pending follow-ups for one conversation. */
export interface FollowUpEventPayload {
  botId: string;
  conversationId: string;
  followUps: FollowUpView[];
}

/** Structured payload projected onto `app.followup-wake` `ThreadEntry` objects. */
export interface FollowUpNoticeEntryData {
  reason: string;
  followUpId?: string;
  at?: number;
}
