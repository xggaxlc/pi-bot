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
