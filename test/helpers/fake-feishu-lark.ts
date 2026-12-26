/**
 * Local fake Feishu HTTP + WebSocket server and `pbbp2.Frame` wire codec for testing `lark-platform.ts` against the
 * real `@larksuiteoapi/node-sdk` without any network access.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';
import type * as LarkSdk from '@larksuiteoapi/node-sdk';
import { WebSocketServer, type WebSocket } from 'ws';
import type { FeishuCredentials } from '../../kernel-plugins/feishu/server/platform.js';

export const APP_ID = 'cli_0123456789abcdef';
export const BOT_OPEN_ID = 'ou_bot_self';
export const SECRET_CANARY = 'sec_canary_9f8e7d6c';
export const TOKEN_CANARY = 't-canary_token_5a4b3c';
export const OPEN_ID_CANARY = 'ou_canary_open_id_7788';
export const CHAT_ID_CANARY = 'oc_canary_chat_id_9900';
export const BODY_CANARY = 'BODY_CANARY_SENSITIVE_TEXT';
export const AUTH_URL_CANARY = 'https://accounts.example.invalid/oauth/secret-canary?device_code=dev_canary';

export const CREDS: FeishuCredentials = { appId: APP_ID, appSecret: SECRET_CANARY };
export const credsLookup = (appId: string) => (appId === APP_ID ? CREDS : undefined);

const CANARIES = [SECRET_CANARY, TOKEN_CANARY, OPEN_ID_CANARY, CHAT_ID_CANARY, BODY_CANARY, AUTH_URL_CANARY, 'dev_canary'];

export function assertNoCanaries(value: unknown, label: string): void {
  const text =
    value instanceof Error
      ? `${value.name}\n${value.message}\n${value.stack ?? ''}`
      : typeof value === 'string'
        ? value
        : JSON.stringify(value) ?? '';
  for (const canary of CANARIES) {
    assert.equal(text.includes(canary), false, `${label} leaked canary "${canary}": ${text}`);
  }
  if (value instanceof Error) {
    assert.equal(value.cause, undefined, `${label} must not attach raw cause`);
  }
}

export function captureConsole(): { entries: string[]; restore: () => void } {
  const entries: string[] = [];
  const methods = ['log', 'warn', 'error', 'info', 'debug', 'trace'] as const;
  const originals = methods.map((m) => [m, console[m]] as const);
  for (const m of methods) {
    console[m] = (...args: unknown[]) => {
      entries.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack ?? ''}` : String(a))).join(' '));
    };
  }
  return {
    entries,
    restore: () => {
      for (const [m, fn] of originals) console[m] = fn;
    },
  };
}

export function decodeAddonsParam(raw: string): Record<string, unknown> {
  const padded = raw.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(raw.length / 4) * 4, '=');
  return JSON.parse(zlib.gunzipSync(Buffer.from(padded, 'base64')).toString('utf8')) as Record<string, unknown>;
}

/**
 * Intercepts `sdk.defaultHttpInstance` in-process so the real `sdk.registerApp` runs without touching the network.
 * Non-network RFC 8628 responses (e.g. `authorization_pending`) are resolved directly because `registerApp`
 * hardcodes `defaultHttpInstance` and unwraps `AxiosError.response.data`.
 */
export async function withSdkAdapter(
  handler: (params: URLSearchParams, url: string) => Promise<{ status: number; data: unknown }>,
  fn: (sdk: typeof LarkSdk) => Promise<void>,
): Promise<void> {
  const sdk = await import('@larksuiteoapi/node-sdk');
  const httpInst = sdk.defaultHttpInstance as unknown as { defaults: { adapter: unknown } };
  const prevAdapter = httpInst.defaults.adapter;
  httpInst.defaults.adapter = async (config: { url?: string; data?: string }) => {
    const params = new URLSearchParams(String(config.data ?? ''));
    const result = await handler(params, String(config.url ?? ''));
    return { data: result.data, status: 200, statusText: 'OK', headers: {}, config };
  };
  try {
    await fn(sdk);
  } finally {
    httpInst.defaults.adapter = prevAdapter;
  }
}

interface WireHeader { key: string; value: string; }
interface WireFrame {
  seqId: number;
  logId: number;
  service: number;
  method: number;
  headers: WireHeader[];
  payload?: Uint8Array;
}

function encodeVarint(num: number): Buffer {
  const out: number[] = [];
  let n = BigInt(num);
  while (n >= 0x80n) {
    out.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  out.push(Number(n));
  return Buffer.from(out);
}

const encodeBytes = (tag: number, buf: Uint8Array): Buffer =>
  Buffer.concat([encodeVarint((tag << 3) | 2), encodeVarint(buf.length), Buffer.from(buf)]);

const encodeHeader = (h: WireHeader): Buffer =>
  Buffer.concat([encodeBytes(1, Buffer.from(h.key, 'utf8')), encodeBytes(2, Buffer.from(h.value, 'utf8'))]);

function encodeFrame(f: WireFrame): Buffer {
  const chunks: Buffer[] = [
    encodeVarint(1 << 3), encodeVarint(f.seqId),
    encodeVarint(2 << 3), encodeVarint(f.logId),
    encodeVarint(3 << 3), encodeVarint(f.service),
    encodeVarint(4 << 3), encodeVarint(f.method),
  ];
  for (const h of f.headers) chunks.push(encodeBytes(5, encodeHeader(h)));
  if (f.payload) chunks.push(encodeBytes(8, f.payload));
  return Buffer.concat(chunks);
}

function readVarint(buf: Buffer, pos: number): [number, number] {
  let result = 0n;
  let shift = 0n;
  while (pos < buf.length) {
    const b = BigInt(buf[pos++]!);
    result |= (b & 0x7fn) << shift;
    if ((b & 0x80n) === 0n) return [Number(result), pos];
    shift += 7n;
  }
  throw new Error('truncated varint');
}

function decodeHeader(buf: Buffer): WireHeader {
  let pos = 0;
  let key = '';
  let value = '';
  while (pos < buf.length) {
    const [tagWire, p1] = readVarint(buf, pos);
    const field = tagWire >> 3;
    const [len, p2] = readVarint(buf, p1);
    const str = buf.subarray(p2, p2 + len).toString('utf8');
    if (field === 1) key = str;
    if (field === 2) value = str;
    pos = p2 + len;
  }
  return { key, value };
}

function decodeFrame(buf: Buffer): WireFrame {
  const frame: WireFrame = { seqId: 0, logId: 0, service: 0, method: 0, headers: [] };
  let pos = 0;
  while (pos < buf.length) {
    const [tagWire, p1] = readVarint(buf, pos);
    const field = tagWire >> 3;
    const wire = tagWire & 7;
    if (wire === 0) {
      const [val, p2] = readVarint(buf, p1);
      if (field === 1) frame.seqId = val;
      if (field === 2) frame.logId = val;
      if (field === 3) frame.service = val;
      if (field === 4) frame.method = val;
      pos = p2;
    } else if (wire === 2) {
      const [len, p2] = readVarint(buf, p1);
      const slice = buf.subarray(p2, p2 + len);
      if (field === 5) frame.headers.push(decodeHeader(slice));
      if (field === 8) frame.payload = slice;
      pos = p2 + len;
    } else {
      throw new Error(`unexpected wire type ${wire}`);
    }
  }
  return frame;
}

export interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

export type HttpHandler = (req: http.IncomingMessage, res: http.ServerResponse, body: unknown) => void | Promise<void>;

export interface FakeFeishuOptions {
  onTokenRequest?: HttpHandler;
}

export async function startFakeFeishu(handler: HttpHandler, fakeOptions: FakeFeishuOptions = {}) {
  const requests: RecordedRequest[] = [];
  const tokenRequests: RecordedRequest[] = [];
  const sockets: WebSocket[] = [];
  const acks: Array<{ messageId: string; code: number }> = [];
  let tokenHandler: HttpHandler =
    fakeOptions.onTokenRequest ??
    ((_req, res) => sendJson(res, 200, { code: 0, tenant_access_token: TOKEN_CANARY, expire: 7200 }));

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsed: unknown = rawBody;
      try {
        parsed = rawBody ? JSON.parse(rawBody) : undefined;
      } catch {
        // leave raw string
      }
      const recorded: RecordedRequest = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: parsed };
      if (req.url === '/open-apis/auth/v3/tenant_access_token/internal') {
        tokenRequests.push(recorded);
        void Promise.resolve(tokenHandler(req, res, parsed));
        return;
      }
      requests.push(recorded);
      void Promise.resolve(handler(req, res, parsed));
    });
  });

  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws) => {
    sockets.push(ws);
    ws.on('message', (buf: Buffer) => {
      const frame = decodeFrame(Buffer.from(buf));
      if (frame.headers.find((h) => h.key === 'type')?.value === 'ping') {
        ws.send(encodeFrame({
          seqId: frame.seqId,
          logId: frame.logId,
          service: frame.service,
          method: 0,
          headers: [{ key: 'type', value: 'pong' }],
          payload: Buffer.from(JSON.stringify({ PingInterval: 120, ReconnectCount: -1, ReconnectInterval: 1, ReconnectNonce: 0 })),
        }));
        return;
      }
      if (frame.method === 1 && frame.payload) {
        const messageId = frame.headers.find((h) => h.key === 'message_id')?.value ?? '';
        const parsed = JSON.parse(Buffer.from(frame.payload).toString('utf8')) as { code: number };
        acks.push({ messageId, code: parsed.code });
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws?device_id=dev1&service_id=42`;

  return {
    baseUrl,
    wsUrl,
    requests,
    tokenRequests,
    setTokenHandler: (next: HttpHandler) => { tokenHandler = next; },
    sockets,
    acks,
    sendEvent: (ws: WebSocket, messageId: string, eventBody: unknown) => {
      ws.send(encodeFrame({
        seqId: 1,
        logId: 1,
        service: 42,
        method: 1,
        headers: [
          { key: 'type', value: 'event' },
          { key: 'message_id', value: messageId },
          { key: 'sum', value: '1' },
          { key: 'seq', value: '0' },
          { key: 'trace_id', value: `tr_${messageId}` },
        ],
        payload: Buffer.from(JSON.stringify(eventBody), 'utf8'),
      }));
    },
    close: async () => {
      for (const ws of sockets) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export async function waitFor(cond: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

export function messageEvent(over: {
  messageId: string;
  chatId?: string;
  chatType?: string;
  senderType?: string;
  senderOpenId?: string;
  omitSenderId?: boolean;
  messageType?: string;
  content: string;
  mentions?: Array<{ key: string; id: { open_id?: string }; name?: string }>;
}) {
  return {
    schema: '2.0',
    header: { event_id: `ev_${over.messageId}`, event_type: 'im.message.receive_v1' },
    event: {
      sender: over.omitSenderId
        ? { sender_type: over.senderType ?? 'user' }
        : { sender_type: over.senderType ?? 'user', sender_id: { open_id: over.senderOpenId ?? OPEN_ID_CANARY } },
      message: {
        message_id: over.messageId,
        chat_id: over.chatId ?? CHAT_ID_CANARY,
        chat_type: over.chatType ?? 'group',
        message_type: over.messageType ?? 'text',
        content: over.content,
        ...(over.mentions ? { mentions: over.mentions } : {}),
      },
    },
  };
}
