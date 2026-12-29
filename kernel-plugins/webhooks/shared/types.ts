export type WebhookEventStatus = 'pending' | 'processing' | 'processed' | 'failed';

export type WebhookSource = 'github' | 'generic' | (string & {});

export const GITHUB_COMMON_EVENTS = [
  'pull_request',
  'issues',
  'issue_comment',
  'pull_request_review',
  'pull_request_review_comment',
  'push',
] as const;

export interface WebhookEndpointRecord {
  id: string;
  botId: string;
  name: string;
  source: string;
  events: string[];
  secretHash: string;
  secretPrefix: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  lastEventAt: number | null;
}

export interface WebhookEndpointView {
  id: string;
  botId: string;
  name: string;
  source: string;
  events: string[];
  secretPrefix: string;
  enabled: boolean;
  url: string;
  createdAt: number;
  updatedAt: number;
  lastEventAt: number | null;
}

export interface WebhookEventRecord {
  id: string;
  botId: string;
  endpointId: string;
  source: string;
  externalEventId: string | null;
  eventType: string;
  summary: string;
  headersJson: string;
  payloadJson: string;
  status: WebhookEventStatus;
  batchId: string | null;
  attempts: number;
  createdAt: number;
  processedAt: number | null;
  error: string;
}

export interface WebhookEventView {
  id: string;
  botId: string;
  endpointId: string;
  source: string;
  externalEventId: string | null;
  eventType: string;
  summary: string;
  status: WebhookEventStatus;
  batchId: string | null;
  attempts: number;
  createdAt: number;
  processedAt: number | null;
  error: string;
}
