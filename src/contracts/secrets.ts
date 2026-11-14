/**
 * Shared secret vault and secret-request DTOs (zero plaintext — never carry raw secret values in GET/SSE/thread entries).
 */

export interface SecretMeta {
  name: string;
  label?: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
}

export type SecretRequestStatus = 'pending' | 'provided' | 'declined';

export interface SecretRequestRecord {
  id: string;
  botId: string;
  conversationId: string;
  keyName: string;
  label: string;
  reason: string;
  status: SecretRequestStatus;
  createdAt: number;
  resolvedAt?: number;
}

export interface SecretRequestView {
  id: string;
  keyName: string;
  label: string;
  reason: string;
  status: SecretRequestStatus;
  createdAt: number;
  resolvedAt?: number;
}
