import type { Harness } from '@earendil-works/pi-durable';
import { conversationIdOf } from '../../../domain/conversation-id.js';
import { AppThread } from '../../../domain/docs.js';
import type { KernelAcpPromptSectionDescriptor } from '../../../kernel/acp-registry.js';
import type { AcpBridgeSessionContext } from '../../acp-platform-bridge/types.js';
import { ctx, log } from './shared.js';

export interface AcpPromptSectionEntry {
  readonly tag: string;
  readonly text: string;
}

export interface AcpPromptSectionsSyncResult {
  /** Active rendered sections for `systemPromptAppend` when creating a new ACP session. */
  readonly extraSections: AcpPromptSectionEntry[];
  /** `<platform-update>` diff prefix prepended on existing ACP sessions; empty when unchanged. */
  readonly prefix: string;
  /** Commit updated `acpPromptSnapshots` to `AppThread` once delivery succeeds. */
  delivered(): Promise<void>;
}

export interface SyncAcpPromptSectionsInput {
  harness: () => Harness;
  conversationId: string;
  context: AcpBridgeSessionContext;
  sections: readonly KernelAcpPromptSectionDescriptor[];
  seenSnapshots?: Readonly<Record<string, string>>;
  /** Optional read-only fallback snapshot values (e.g. migrating legacy single-field thread docs). */
  legacyFallback?: Readonly<Record<string, string>>;
}

function defaultClearedNotice(tag: string): string {
  return `${tag} 的相关说明已解除，此前内容不再适用。`;
}

/**
 * Generic live-session prompt section synchronizer for kernel ACP prompt sections.
 *
 * ACP only accepts a system prompt at `session/new`, so active sessions receive one
 * `<platform-update>` diff whenever a registered section is added, updated, cleared,
 * or removed. Snapshots are committed only after `delivered()` runs.
 */
export async function syncAcpPromptSections(
  input: SyncAcpPromptSectionsInput,
): Promise<AcpPromptSectionsSyncResult> {
  const seen = input.seenSnapshots ?? {};
  const legacy = input.legacyFallback ?? {};
  const hasSeen = Object.keys(seen).length > 0;
  if (input.sections.length === 0 && !hasSeen) {
    return { extraSections: [], prefix: '', delivered: async () => {} };
  }

  const extraSections: AcpPromptSectionEntry[] = [];
  const updateChunks: string[] = [];
  const updates = new Map<string, string | undefined>();
  const activeIds = new Set<string>();

  for (const section of input.sections) {
    activeIds.add(section.id);
    let raw: string | undefined;
    try {
      raw = await section.render(input.context);
    } catch (error) {
      log.warn(`kernel ACP prompt section '${section.pluginId}/${section.id}' render threw; keeping previous snapshot`, error);
      continue;
    }
    const text = typeof raw === 'string' ? raw.trim() : '';
    const hasExplicitSeen = Object.prototype.hasOwnProperty.call(seen, section.id);
    const prev = hasExplicitSeen ? seen[section.id] ?? '' : legacy[section.id] ?? '';

    if (text) {
      extraSections.push({ tag: section.tag, text });
    }
    if (text === prev) continue;

    if (text) {
      updates.set(section.id, text);
      updateChunks.push(text);
    } else {
      updates.set(section.id, undefined);
      updateChunks.push(section.onClearedNotice ?? defaultClearedNotice(section.tag));
    }
  }

  for (const [staleId, prevValue] of Object.entries(seen)) {
    if (activeIds.has(staleId)) continue;
    updates.set(staleId, undefined);
    if (prevValue) {
      const safeTag = staleId.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '') || staleId;
      updateChunks.push(defaultClearedNotice(safeTag));
    }
  }

  const changed = updates.size > 0;
  const prefix = updateChunks.length > 0 ? `<platform-update>\n${updateChunks.join('\n\n')}\n</platform-update>\n\n` : '';
  const cid = conversationIdOf(input.conversationId);

  return {
    extraSections,
    prefix,
    delivered: async () => {
      if (!changed) return;
      await input.harness().commit(async (tx) => {
        const doc = await tx.doc(AppThread, cid);
        const next: Record<string, string> = doc.acpPromptSnapshots ? { ...doc.acpPromptSnapshots } : {};
        for (const [id, value] of updates.entries()) {
          if (value) next[id] = value;
          else delete next[id];
        }
        if (Object.keys(next).length > 0) doc.acpPromptSnapshots = next;
        else delete doc.acpPromptSnapshots;
      }, ctx);
    },
  };
}

export async function syncRunnerAcpPromptSections(input: {
  harness: () => Harness;
  conversationId: string;
  context: AcpBridgeSessionContext;
  listSections?: (context: AcpBridgeSessionContext) => readonly KernelAcpPromptSectionDescriptor[];
  fallbackListSections?: (context: AcpBridgeSessionContext) => readonly KernelAcpPromptSectionDescriptor[];
  seenSnapshots?: Readonly<Record<string, string>>;
}): Promise<AcpPromptSectionsSyncResult> {
  const sections = input.listSections
    ? input.listSections(input.context)
    : (input.fallbackListSections?.(input.context) ?? []);
  return await syncAcpPromptSections({
    harness: input.harness,
    conversationId: input.conversationId,
    context: input.context,
    sections,
    seenSnapshots: input.seenSnapshots,
  });
}
