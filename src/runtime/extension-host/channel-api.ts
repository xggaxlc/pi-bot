import type { IncomingMessage, ServerResponse } from 'node:http';
import { channelText, readChannelEvent, validChannelId } from '../channels/protocol.js';
import type { Channels } from '../channels/service.js';
import { readJsonBody, sendJson } from './host-ipc-server.js';

/** Only invoked for the authenticated process token of an extension declaring channelAdapter. */
export async function handleChannelRequest(
  service: Channels | undefined, extId: string, method: string, path: string,
  req: IncomingMessage, res: ServerResponse,
): Promise<void> {
  if (!service) return sendJson(res, 503, { error: 'Channels unavailable' });
  try {
    if (method === 'GET' && path === '/host/channels/outbox') {
      return sendJson(res, 200, { deliveries: service.deliveries(extId) });
    }
    if (method === 'POST' && path.startsWith('/host/channels/')) {
      const body = await readJsonBody(req).catch(() => undefined);
      if (!body) return sendJson(res, 400, { error: 'Invalid body' });
      if (path === '/host/channels/inbound') {
        const event = readChannelEvent(body);
        if (!event) return sendJson(res, 400, { error: 'Invalid channel event' });
        const status = service.accept(extId, event);
        return sendJson(res, statusCode(status), { status });
      }
      if (path === '/host/channels/ack') {
        if (typeof body.deliveryId !== 'string' || !/^[a-f0-9]{64}$/.test(body.deliveryId)) {
          return sendJson(res, 400, { error: 'Invalid delivery id' });
        }
        const ok = service.acknowledge(extId, body.deliveryId);
        return sendJson(res, ok ? 200 : 404, { ok });
      }
      if (path === '/host/channels/send') {
        const text = channelText(body.text);
        if (!validChannelId(body.bindingId) || !validChannelId(body.messageId) || !validChannelId(body.sendId) || !text) {
          return sendJson(res, 400, { error: 'Invalid channel send' });
        }
        const status = service.proactive(extId, body.bindingId, body.messageId, body.sendId, text);
        return sendJson(res, statusCode(status), { status });
      }
    }
    sendJson(res, 404, { error: 'Not found' });
  } catch {
    // Do not expose platform errors, configuration or provider details to an adapter.
    sendJson(res, 503, { error: 'Channel operation unavailable' });
  }
}

function statusCode(status: ReturnType<Channels['accept']>): number {
  switch (status) {
    case 'accepted': return 202;
    case 'duplicate': return 200;
    case 'forbidden': return 403;
    case 'unavailable': return 503;
  }
}
