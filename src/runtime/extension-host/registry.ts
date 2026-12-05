import {
  GenerationTask,
  defineExtension,
  defineTool,
  hook,
  type Extension,
  type ToolExecutionResult,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import { EXT_REMINDER_MAX_TOTAL } from '../../db/extensions.js';
import {
  extensionRuntimeName,
  extensionToolName,
  isExtensionEnabledForBot,
} from '../../domain/extensions-manifest.js';
import { sanitizeXmlAttr } from '../../security/external-content.js';
import { USER_EXTENSIONS_REMINDER_EXTENSION } from './constants.js';
import type { ExtensionHostInternal } from './internal.js';
import { appendReminderToMessage, sanitizeReminderText } from './runtime-adapter.js';
import type { LoadedExtensionRecord } from './types.js';

// ── Internal Registry & Reminder Extension ───────────────────────────────

export function syncRegistryForExtension(this: ExtensionHostInternal, record: LoadedExtensionRecord): void {
  const manifest = record.manifest;
  if (!manifest || manifest.runtime !== 'node' || !manifest.tools || manifest.tools.length === 0) {
    this.uninstallFromRegistry(record.id);
    record.runtimeExt = undefined;
    return;
  }

  const tools: ToolRegistration[] = manifest.tools.map((tool) => {
    const fullName = extensionToolName(manifest.id, tool.name);
    return defineTool({
      name: fullName,
      description: tool.description,
      parameters: tool.parameters,
      ...(tool.deferred !== false ? { deferred: true as const } : {}),
      execute: async (rawArgs, api): Promise<ToolExecutionResult> => {
        const conversationId = String(api.conversationId);
        const botId =
          this.bindings?.botIdOf(conversationId) ?? (await this.resolveBotIdFallback(conversationId)) ?? '';
        const args = rawArgs && typeof rawArgs === 'object' ? (rawArgs as Record<string, unknown>) : {};
        return await this.invokeTool(manifest.id, tool.name, args, { botId, conversationId });
      },
    }) as ToolRegistration;
  });

  const ext = defineExtension({
    name: extensionRuntimeName(manifest.id),
    tools,
  });
  if (record.runtimeExt) {
    this.uninstallFromRegistry(record.id, record.runtimeExt);
  }
  record.runtimeExt = ext;
  this.bindings?.registry.install(ext);
}

export function uninstallFromRegistry(this: ExtensionHostInternal, extId: string, ext?: Extension): void {
  const target = ext ?? this.records.get(extId)?.runtimeExt;
  if (!target) return;
  try {
    this.bindings?.registry.uninstall(target);
  } catch {
    // Ignore if not installed
  }
  const rec = this.records.get(extId);
  if (rec && rec.runtimeExt === target) {
    rec.runtimeExt = undefined;
  }
}

export function buildReminderExtension(this: ExtensionHostInternal): Extension {
  const reminderHook = hook(GenerationTask, {
    beforeRequest: ({ messages }, api) => {
      if (this.safeMode) return undefined;
      const conversationId = String(api.conversationId);
      // Hot path: pure in-memory lookup (zero SQLite IO)
      const cached = this.db.getCachedReminders(conversationId);
      if (!cached || cached.size === 0) return undefined;

      const botId = this.bindings?.botIdOf(conversationId);
      if (!botId) return undefined;

      const parts: string[] = [];
      let totalLen = 0;
      for (const [extId, rawText] of cached) {
        const reg = this.db.getRegistry(extId);
        if (!reg || !isExtensionEnabledForBot(reg.enabled, reg.scope, botId)) continue;
        const clean = sanitizeReminderText(rawText).trim();
        if (!clean) continue;
        const block = `<extension-reminder ext="${sanitizeXmlAttr(extId)}">\n${clean}\n</extension-reminder>`;
        if (totalLen + block.length > EXT_REMINDER_MAX_TOTAL) break;
        parts.push(block);
        totalLen += block.length;
      }
      if (parts.length === 0) return undefined;

      let targetIndex = -1;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const role = messages[i]?.role;
        if (role === 'user' || role === 'toolResult') {
          targetIndex = i;
          break;
        }
      }
      if (targetIndex < 0) return undefined;

      const next = messages.slice();
      next[targetIndex] = appendReminderToMessage(next[targetIndex]!, parts.join('\n'));
      return { messages: next };
    },
  });

  return defineExtension({
    name: USER_EXTENSIONS_REMINDER_EXTENSION,
    hooks: [reminderHook],
  });
}
