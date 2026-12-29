import { api } from 'pi-bot/client';
import type { WebhookEndpointView, WebhookEventView } from '../shared/types.js';

export interface WebhooksApiClient {
  listEndpoints(botId: string): Promise<WebhookEndpointView[]>;
  createEndpoint(
    botId: string,
    input: { name: string; source: string; events?: string[]; secret?: string },
  ): Promise<{ endpoint: WebhookEndpointView; secret: string }>;
  updateEndpoint(
    botId: string,
    endpointId: string,
    patch: { name?: string; source?: string; events?: string[]; enabled?: boolean },
  ): Promise<WebhookEndpointView>;
  rotateSecret(
    botId: string,
    endpointId: string,
  ): Promise<{ endpoint: WebhookEndpointView; secret: string }>;
  deleteEndpoint(botId: string, endpointId: string): Promise<void>;
  listEvents(botId: string, limit?: number): Promise<WebhookEventView[]>;
}

type ApiFn = <T>(endpoint: string, options?: { method?: string; body?: unknown }) => Promise<T>;

export function createWebhooksApiClient(apiFn: ApiFn = api): WebhooksApiClient {
  const base = '/api/p/webhooks';
  return {
    async listEndpoints(botId) {
      const data = await apiFn<{ endpoints?: WebhookEndpointView[] }>(
        `${base}/bots/${encodeURIComponent(botId)}/endpoints`,
      );
      return Array.isArray(data.endpoints) ? data.endpoints : [];
    },
    async createEndpoint(botId, input) {
      return await apiFn<{ endpoint: WebhookEndpointView; secret: string }>(
        `${base}/bots/${encodeURIComponent(botId)}/endpoints`,
        { method: 'POST', body: input },
      );
    },
    async updateEndpoint(botId, endpointId, patch) {
      const data = await apiFn<{ endpoint: WebhookEndpointView }>(
        `${base}/bots/${encodeURIComponent(botId)}/endpoints/${encodeURIComponent(endpointId)}`,
        { method: 'PATCH', body: patch },
      );
      return data.endpoint;
    },
    async rotateSecret(botId, endpointId) {
      return await apiFn<{ endpoint: WebhookEndpointView; secret: string }>(
        `${base}/bots/${encodeURIComponent(botId)}/endpoints/${encodeURIComponent(endpointId)}/rotate-secret`,
        { method: 'POST', body: {} },
      );
    },
    async deleteEndpoint(botId, endpointId) {
      await apiFn<{ ok?: boolean }>(
        `${base}/bots/${encodeURIComponent(botId)}/endpoints/${encodeURIComponent(endpointId)}`,
        { method: 'DELETE' },
      );
    },
    async listEvents(botId, limit = 20) {
      const data = await apiFn<{ events?: WebhookEventView[] }>(
        `${base}/bots/${encodeURIComponent(botId)}/events?limit=${encodeURIComponent(String(limit))}`,
      );
      return Array.isArray(data.events) ? data.events : [];
    },
  };
}
