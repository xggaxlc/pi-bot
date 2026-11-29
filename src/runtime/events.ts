import { EventEmitter } from 'node:events';
import type { PlatformEvent } from '../contracts/platform-events.js';

export type {
  ActivityEvent,
  ActivityReason,
  DmActivity,
  PlatformEvent,
  PlatformEventType,
  ReadWatermarkEvent,
  SessionStreamEventType,
} from '../contracts/platform-events.js';
export {
  PLATFORM_EVENT_TYPE_FLAGS,
  PLATFORM_EVENT_TYPES,
  SESSION_STREAM_EVENT_TYPE_FLAGS,
  SESSION_STREAM_EVENT_TYPES,
} from '../contracts/platform-events.js';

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
