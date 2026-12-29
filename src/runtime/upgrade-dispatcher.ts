import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

export interface UpgradeServerLike {
  on(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
  off?(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
  removeListener?(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
}

export type UpgradeRouteHandler = (
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  url: URL,
  onEstablished: () => void,
) => boolean;

export interface UpgradeDispatcherOptions {
  /** Close claimed upgrade sockets that never complete handshake within this timeout (default 10s). */
  handshakeTimeoutMs?: number;
}

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const REJECT_DESTROY_GRACE_MS = 500;

function writeUpgradeStatusAndClose(socket: Duplex, status: number, statusText: string): void {
  const response =
    `HTTP/1.1 ${status} ${statusText}\r\n` +
    'Connection: close\r\n' +
    'Content-Length: 0\r\n' +
    '\r\n';
  if (socket.destroyed || socket.writableEnded) return;
  try {
    socket.end(response);
  } catch {
    socket.destroy();
    return;
  }
  const timer = setTimeout(() => {
    if (!socket.destroyed) socket.destroy();
  }, REJECT_DESTROY_GRACE_MS);
  timer.unref?.();
  socket.once('close', () => clearTimeout(timer));
}

/**
 * Installs a single central `upgrade` listener on an HTTP server.
 * Dispatches to registered handlers in order; any request not claimed by a handler is
 * immediately rejected with `404 Not Found` and closed so anonymous sockets cannot hang open.
 */
export function attachUpgradeDispatcher(
  server: UpgradeServerLike,
  handlers: readonly UpgradeRouteHandler[],
  options: UpgradeDispatcherOptions = {},
): () => void {
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Prevent client resets (EPIPE / ECONNRESET) on raw upgrade sockets from crashing the process.
    socket.on('error', () => {});

    let url: URL;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      writeUpgradeStatusAndClose(socket, 400, 'Bad Request');
      return;
    }

    let established = false;
    let timer: NodeJS.Timeout | undefined;
    const clearTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const onEstablished = () => {
      established = true;
      clearTimer();
    };

    let claimed = false;
    for (const handler of handlers) {
      try {
        if (handler(req, socket, head, url, onEstablished)) {
          claimed = true;
          break;
        }
      } catch {
        writeUpgradeStatusAndClose(socket, 500, 'Internal Server Error');
        return;
      }
    }

    if (!claimed) {
      writeUpgradeStatusAndClose(socket, 404, 'Not Found');
      return;
    }

    if (!established && !socket.destroyed && handshakeTimeoutMs > 0) {
      socket.once('close', clearTimer);
      timer = setTimeout(() => {
        if (!established && !socket.destroyed) socket.destroy();
      }, handshakeTimeoutMs);
      timer.unref?.();
    }
  };

  server.on('upgrade', onUpgrade);

  return () => {
    if (typeof server.off === 'function') server.off('upgrade', onUpgrade);
    else if (typeof server.removeListener === 'function') server.removeListener('upgrade', onUpgrade);
  };
}
