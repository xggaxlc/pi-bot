import type { MemoryScope } from './store.js';

/**
 * The extension point reserved by the design doc (§8). The built-in file memory is always on; at
 * most one external provider may be enabled alongside it, and it can only add to the built-in
 * behaviour: prefetch context for a request, mirror writes, and add search hits.
 *
 * Nothing implements this yet. It exists so an external memory system (mem0 / Honcho / Letta /
 * Zep) can be dropped in without touching the store, the tools or the prompt sections.
 */
export interface MemoryProvider {
  readonly id: string;
  /** Extra context for one model request. Not written to the transcript. */
  prefetch?(input: { botId: string; teamId?: string; query: string }): Promise<string | undefined>;
  /** Mirror one finished turn. Runs in the background, never blocks the conversation. */
  sync?(turn: { botId: string; teamId?: string; messages: readonly unknown[] }): Promise<void>;
  /** Mirror a built-in memory write. */
  onMemoryWrite?(
    event: { scope: MemoryScope; owner: string; before: string; after: string; actor: { botId: string } },
    owner: string,
  ): Promise<void>;
  /** Additional hits for `memory_search`, merged with the FTS results. */
  search?(query: string, options: { limit: number }, owner: string): Promise<{ text: string; ts: number }[]>;
}
