import { EventEmitter } from 'node:events';
import type { ApprovalRequest } from '../db.js';
import type { BoardTask, GlobalChange, ScheduledTask } from '../domain/types.js';

/**
 * The bus carries **global** facts only. Per-conversation entries / live state do not ride here: they go through
 * `Platform.subscribe(conversationId)` and reach the client on the same SSE stream (D45).
 *
 * Every member must have a publisher — a variant nobody publishes is a promise nobody keeps, so the four dead
 * ones (`thread`, `entry`, `live`, `bot_status`) were removed.
 */
export type PlatformEvent =
  | { type: 'task'; data: BoardTask }
  | { type: 'schedule'; data: { botId: string; schedule?: ScheduledTask; deletedId?: string } }
  | { type: 'approval'; data: ApprovalRequest }
  | { type: 'approval_resolved'; data: { id: string; status: string } }
  | { type: 'notice'; data: { level: 'info' | 'warn' | 'error'; message: string } }
  /** Something a *different* window must refresh; `revision` is monotonic so a client can order/ignore dupes. */
  | { type: 'global'; data: { what: GlobalChange; revision: number } };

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
