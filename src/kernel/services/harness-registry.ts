import type { Extension, Registry } from '@earendil-works/pi-durable';
import type { BotConfig, ThreadKind } from '../../domain/types.js';
import { createLogger } from '../../log.js';
import { neutralizeProtocolTags, neutralizeSkillTags } from '../../security/external-content.js';
import { assertValidKernelToolName } from '../host/loader-utils.js';
import {
  cloneToolMeta,
  effectiveToolMeta,
  resolveToolRisk,
  type KernelToolActivityCategory,
  type KernelToolMeta,
} from '../tool-meta.js';

const log = createLogger('kernel-harness');

export interface KernelExtensionRegistration {
  pluginId: string;
  extension: Extension;
  /** Per-tool risk classification. Any tool not explicitly `'read'` fails closed to `'write'`. */
  toolRisks?: Record<string, 'read' | 'write'>;
  /** Optional declarative per-tool metadata (`capability` is only honored for built-in plugins). */
  toolMeta?: Record<string, KernelToolMeta>;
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

interface IndexedTool {
  pluginId: string;
  risk: 'read' | 'write';
  meta?: KernelToolMeta;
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
  private reservedToolNames: ReadonlySet<string> = new Set();
  private readonly registrations = new Map<string, StoredRegistration[]>();
  private readonly extensionNames = new Map<string, string>();
  private readonly toolIndex = new Map<string, IndexedTool>();
  private readonly builtinPlugins = new Set<string>();

  bindRuntime(deps: {
    registry: Registry;
    isEnabledForBot: (pluginId: string, botId: string) => boolean;
    reservedToolNames?: Iterable<string>;
  }): void {
    this.registry = deps.registry;
    this.isEnabledForBot = deps.isEnabledForBot;
    if (deps.reservedToolNames) {
      this.reservedToolNames = new Set(deps.reservedToolNames);
    }
    for (const list of this.registrations.values()) {
      for (const rec of list) {
        if (!rec.installed) {
          try {
            this.registry.install(rec.extension);
            rec.installed = true;
          } catch (error) {
            log.warn(`kernel plugin '${rec.pluginId}' failed deferred extension install '${rec.extension.name}'`, error);
          }
        }
      }
    }
  }

  registerExtension(input: KernelExtensionRegistration): () => void {
    const extName = input.extension.name;
    if (extName !== `kernel:${input.pluginId}` && !extName.startsWith(`kernel:${input.pluginId}:`)) {
      throw new Error(
        `Kernel plugin '${input.pluginId}' extension name '${extName}' must be 'kernel:${input.pluginId}' or start with 'kernel:${input.pluginId}:'`,
      );
    }
    const existingOwner = this.extensionNames.get(extName);
    if (existingOwner) {
      throw new Error(
        `Kernel plugin '${input.pluginId}' cannot register extension '${extName}': already registered by '${existingOwner}'`,
      );
    }

    const seenInExt = new Set<string>();
    const toolNames: string[] = [];
    for (const t of input.extension.tools ?? []) {
      const toolName = assertValidKernelToolName(input.pluginId, t.name, this.reservedToolNames);
      if (seenInExt.has(toolName)) {
        throw new Error(
          `Kernel plugin '${input.pluginId}' cannot register duplicate tool '${toolName}' in extension '${extName}'`,
        );
      }
      seenInExt.add(toolName);
      const existing = this.toolIndex.get(toolName);
      if (existing) {
        throw new Error(
          `Kernel plugin '${input.pluginId}' cannot register tool '${toolName}': already registered by '${existing.pluginId}'`,
        );
      }
      toolNames.push(toolName);
    }

    const rec: StoredRegistration = {
      ...input,
      installed: false,
    };

    if (this.registry) {
      this.registry.install(rec.extension);
      rec.installed = true;
    }

    try {
      let list = this.registrations.get(input.pluginId);
      if (!list) {
        list = [];
        this.registrations.set(input.pluginId, list);
      }
      list.push(rec);
      this.extensionNames.set(extName, input.pluginId);

      for (const toolName of toolNames) {
        const meta = cloneToolMeta(input.toolMeta?.[toolName]);
        const risk = resolveToolRisk(input.toolRisks?.[toolName], meta?.risk);
        this.toolIndex.set(toolName, { pluginId: input.pluginId, risk, meta });
      }
    } catch (error) {
      this.removeRecord(rec);
      throw error;
    }

    return () => {
      this.removeRecord(rec);
    };
  }

  /**
   * Mark whether a plugin is built-in. Only built-in plugins may map `toolMeta.capability` to a
   * non-extension capability; third-party plugins remain fail-closed.
   */
  setPluginBuiltin(pluginId: string, builtin: boolean): void {
    if (builtin) this.builtinPlugins.add(pluginId);
    else this.builtinPlugins.delete(pluginId);
  }

  removePlugin(pluginId: string): void {
    const list = this.registrations.get(pluginId);
    if (list) {
      for (const rec of list.slice()) {
        this.removeRecord(rec);
      }
      this.registrations.delete(pluginId);
    }
    this.builtinPlugins.delete(pluginId);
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
    if (this.extensionNames.get(rec.extension.name) === rec.pluginId) {
      this.extensionNames.delete(rec.extension.name);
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
        if (rec.matchThread) {
          try {
            if (!rec.matchThread(bot, thread)) continue;
          } catch (error) {
            log.warn(`kernel plugin '${pluginId}' matchThread threw; skipping extension '${rec.extension.name}'`, error);
            continue;
          }
        }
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
        let text: string;
        try {
          text = rec.frozenPrompt(bot).trim();
        } catch (error) {
          log.warn(`kernel plugin '${pluginId}' frozenPrompt threw; skipping extension '${rec.extension.name}'`, error);
          continue;
        }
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

  isBuiltinTool(toolName: string): boolean {
    const entry = this.toolIndex.get(toolName);
    return entry ? this.builtinPlugins.has(entry.pluginId) : false;
  }

  toolMetaOf(toolName: string): KernelToolMeta | undefined {
    const entry = this.toolIndex.get(toolName);
    if (!entry) return undefined;
    return effectiveToolMeta(entry.meta, this.builtinPlugins.has(entry.pluginId));
  }

  toolPathArgsOf(toolName: string): readonly string[] | undefined {
    const pathArgs = this.toolIndex.get(toolName)?.meta?.pathArgs;
    return pathArgs && pathArgs.length > 0 ? pathArgs : undefined;
  }

  toolActivityCategoryOf(toolName: string): KernelToolActivityCategory | undefined {
    return this.toolIndex.get(toolName)?.meta?.activityCategory;
  }

  toolsOf(pluginId: string): Array<{ name: string; risk: 'read' | 'write' }> {
    const out: Array<{ name: string; risk: 'read' | 'write' }> = [];
    for (const [name, entry] of this.toolIndex.entries()) {
      if (entry.pluginId === pluginId) out.push({ name, risk: entry.risk });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }
}
