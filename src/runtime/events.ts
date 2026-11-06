import { EventEmitter } from 'node:events';
import type { ApprovalRequest } from '../db.js';
import type { BoardTask } from '../domain/types.js';

export type PlatformEvent =
  | { type: 'thread'; data: { conversationId: string; botId: string; kind: string } }
  | { type: 'entry'; data: { conversationId: string; entryId: string; kind: string; text: string; role: string; ts: number } }
  | { type: 'live'; data: { conversationId: string; running: boolean; partial: string; tool: string | null } }
  | { type: 'task'; data: BoardTask }
  | { type: 'approval'; data: ApprovalRequest }
  | { type: 'approval_resolved'; data: { id: string; status: string } }
  | { type: 'bot_status'; data: { botId: string; status: 'idle' | 'busy' } }
  | { type: 'notice'; data: { level: 'info' | 'warn' | 'error'; message: string } };

/** Fan-out for SSE. Nothing here is durable: the transcript is, events are just the fast path. */
export class EventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  publish(event: PlatformEvent): void {
    this.emitter.emit('event', event);
  }

  subscribe(listener: (event: PlatformEvent) => void): () => void {
    this.emitter.on('event', listener);
    return () => this.emitter.off('event', listener);
  }
}
