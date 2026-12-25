import type { Extension, Registry } from '@earendil-works/pi-durable';
import type { BotConfig, ThreadKind } from '../domain/types.js';
import { neutralizeProtocolTags, neutralizeSkillTags } from '../security/external-content.js';

export interface KernelExtensionRegistration {
  pluginId: string;
  extension: Extension;
  /** Per-tool risk classification. Any tool not explicitly `'read'` fails closed to `'write'`. */
  toolRisks?: Record<string, 'read' | 'write'>;
  /** Install globally in `Registry` (e.g. durable task definitions) rather than selecting per bot. */
  global?: boolean;
  /** Optional filter restricting which thread kinds receive this extension (defaults to all). */
  threadKinds?: readonly ThreadKind[];
  /** Optional fine-grained predicate deciding whether a specific bot + thread receives this extension. */
  matchThread?: (bot: BotConfig, thread: { kind: ThreadKind; taskId?: string }) => boolean;
  /** Optional summary text included in `ThreadDoc.frozenExtensions` at freeze points. */
  frozenPrompt?: (bot: BotConfig) => string;
}

interface StoredRegistration extends KernelExtensionRegistration {
  installed: boolean;
}

/**
 * Dynamic `pi-durable` extension registry for Cordis Kernel Plugins.
 *
 * Supports tools, prompt sections, hooks, wraps, durable tasks, and codemode namespaces —
 * the full 6-slot `pi-durable` `Extension` contract, with reversible install/uninstall.
 */
export class KernelHarnessService {
  private registry?: Registry;
  private isEnabledForBot: (pluginId: string, botId: string) => boolean = () => true;
  private readonly registrations = new Map<string, StoredRegistration[]>();
  private readonly toolIndex = new Map<string, { pluginId: string; risk: 'read' | 'write' }>();

  bindRuntime(deps: {
    registry: Registry;
    isEnabledForBot: (pluginId: string, botId: string) => boolean;
  }): void {
    this.registry = deps.registry;
    this.isEnabledForBot = deps.isEnabledForBot;
    for (const list of this.registrations.values()) {
      for (const rec of list) {
        if (!rec.installed) {
          this.registry.install(rec.extension);
          rec.installed = true;
        }
      }
    }
  }

  registerExtension(input: KernelExtensionRegistration): () => void {
    const rec: StoredRegistration = {
      ...input,
      installed: false,
    };

    const toolNames = (input.extension.tools ?? []).map((t) => t.name);
    for (const toolName of toolNames) {
      const existing = this.toolIndex.get(toolName);
      if (existing && existing.pluginId !== input.pluginId) {
        throw new Error(
          `Kernel plugin '${input.pluginId}' cannot register tool '${toolName}': already registered by '${existing.pluginId}'`,
        );
      }
    }

    let list = this.registrations.get(input.pluginId);
    if (!list) {
      list = [];
      this.registrations.set(input.pluginId, list);
    }
    list.push(rec);

    for (const toolName of toolNames) {
      const risk = input.toolRisks?.[toolName] === 'read' ? 'read' : 'write';
      this.toolIndex.set(toolName, { pluginId: input.pluginId, risk });
    }

    if (this.registry) {
      this.registry.install(rec.extension);
      rec.installed = true;
    }

    return () => {
      this.removeRecord(rec);
    };
  }

  removePlugin(pluginId: string): void {
    const list = this.registrations.get(pluginId);
    if (!list) return;
    for (const rec of list.slice()) {
      this.removeRecord(rec);
    }
    this.registrations.delete(pluginId);
  }

  private removeRecord(rec: StoredRegistration): void {
    if (rec.installed && this.registry) {
      try {
        this.registry.uninstall(rec.extension);
      } catch {
        // Ignore if already removed or registry torn down.
      }
      rec.installed = false;
    }
    const list = this.registrations.get(rec.pluginId);
    if (list) {
      const idx = list.indexOf(rec);
      if (idx >= 0) list.splice(idx, 1);
      if (list.length === 0) this.registrations.delete(rec.pluginId);
    }
    for (const tool of rec.extension.tools ?? []) {
      const entry = this.toolIndex.get(tool.name);
      if (entry && entry.pluginId === rec.pluginId) {
        this.toolIndex.delete(tool.name);
      }
    }
  }

  runtimeExtensionsForBot(botId: string): Extension[] {
    const out: Extension[] = [];
    for (const pluginId of [...this.registrations.keys()].sort()) {
      if (!this.isEnabledForBot(pluginId, botId)) continue;
      for (const rec of this.registrations.get(pluginId) ?? []) {
        if (rec.global || rec.matchThread || (rec.threadKinds && rec.threadKinds.length > 0)) continue;
        out.push(rec.extension);
      }
    }
    return out;
  }

  runtimeExtensionsForThread(bot: BotConfig, thread: { kind: ThreadKind; taskId?: string }): Extension[] {
    const out: Extension[] = [];
    for (const pluginId of [...this.registrations.keys()].sort()) {
      if (!this.isEnabledForBot(pluginId, bot.id)) continue;
      for (const rec of this.registrations.get(pluginId) ?? []) {
        if (rec.global) continue;
        const hasThreadFilter = Boolean(rec.matchThread || (rec.threadKinds && rec.threadKinds.length > 0));
        if (!hasThreadFilter) continue;
        if (rec.threadKinds && rec.threadKinds.length > 0 && !rec.threadKinds.includes(thread.kind)) continue;
        if (rec.matchThread && !rec.matchThread(bot, thread)) continue;
        out.push(rec.extension);
      }
    }
    return out;
  }

  renderFrozenPromptForBot(botId: string, bot?: BotConfig): string {
    const parts: string[] = [];
    for (const pluginId of [...this.registrations.keys()].sort()) {
      if (!this.isEnabledForBot(pluginId, botId)) continue;
      for (const rec of this.registrations.get(pluginId) ?? []) {
        if (!rec.frozenPrompt || !bot) continue;
        const text = rec.frozenPrompt(bot).trim();
        if (!text) continue;
        parts.push(neutralizeSkillTags(neutralizeProtocolTags(text)));
      }
    }
    return parts.join('\n');
  }

  hasTool(toolName: string): boolean {
    return this.toolIndex.has(toolName);
  }

  toolRiskOf(toolName: string): 'read' | 'write' | undefined {
    return this.toolIndex.get(toolName)?.risk;
  }

  toolsOf(pluginId: string): Array<{ name: string; risk: 'read' | 'write' }> {
    const out: Array<{ name: string; risk: 'read' | 'write' }> = [];
    for (const [name, entry] of this.toolIndex.entries()) {
      if (entry.pluginId === pluginId) out.push({ name, risk: entry.risk });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }
}
