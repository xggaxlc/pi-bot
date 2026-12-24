import path from 'node:path';
import type {
  ExtensionCommandManifest,
  ExtensionConfigField,
  ExtensionFooterRule,
  ExtensionInspectorPanelManifest,
  ExtensionManifest,
  ExtensionRuntimeMetricItem,
  ExtensionRuntimeMetricsRule,
  ExtensionScope,
  ExtensionToolManifest,
  UiBlock,
} from '../contracts/extensions.js';
import { validateSafeExpr, validateSafeTemplate } from './extensions-expr.js';

export const EXTENSION_ID_RE = /^[a-z][a-z0-9-]{1,47}$/;
export const EXTENSION_TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,47}$/;
export const EXTENSION_TOOL_PREFIX = 'ext__';
export const EXTENSION_RUNTIME_PREFIX = 'ext:';

/** Repository-shipped built-in extensions directory (read-only). */
export const REPO_BUILTIN_EXTENSIONS_DIR = path.resolve(import.meta.dirname, '..', '..', 'extensions');

/** Built-in extensions directory shipped with pi-bot (overridable via `PI_BOT_BUILTIN_EXTENSIONS_DIR` for isolated tests). */
export function builtinExtensionsDir(): string {
  const raw = process.env.PI_BOT_BUILTIN_EXTENSIONS_DIR?.trim();
  return raw ? path.resolve(raw) : REPO_BUILTIN_EXTENSIONS_DIR;
}

export const MAX_TOOLS_PER_EXTENSION = 24;
export const MAX_RESIDENT_TOOLS_PER_EXTENSION = 6;
/**
 * 单个工具 `parameters`（JSON Schema）的序列化体积上限（#453）。参数表会整份进模型上下文，不设上限等于把
 * 「prompt 占多大」的决定权交给扩展作者：一张几十 KiB 的参数表就能顶掉一个 Bot 的预算。
 */
export const MAX_TOOL_PARAMETERS_BYTES = 8 * 1024;
/**
 * 同一扩展里**常驻**工具（`deferred: false`，参数整天挂在上下文里）的 `parameters` 体积总和上限（#453）。
 * 7 张 8 KiB 的表能一起通过逐条校验，叠起来就吃掉一整块预算。
 */
export const MAX_RESIDENT_PARAMETERS_BYTES = 24 * 1024;
export const MAX_FOOTER_ITEMS = 8;
export const MAX_RUNTIME_METRIC_ITEMS = 8;
export const MAX_CONFIG_FIELDS = 24;
export const MAX_COMMANDS = 16;
export const MAX_IFRAME_HTML_BYTES = 128 * 1024;
/** Upper bound on `UiBlock[]` length for one card / state panel payload. */
export const MAX_UI_BLOCKS = 50;
/** Upper bound on `type: 'iframe'` blocks per card / state panel payload. */
export const MAX_IFRAME_BLOCKS = 2;

/**
 * Canonical LLM tool name for a user extension tool: `ext__<extId>__<toolName>`.
 * Because `extId` has no underscores and `toolName` forbids `__`, the mapping is strictly bijective.
 */
export function extensionToolName(extId: string, toolName: string): string {
  return `${EXTENSION_TOOL_PREFIX}${extId}__${toolName}`;
}

export function isExtensionToolName(name: string): boolean {
  return name.startsWith(EXTENSION_TOOL_PREFIX);
}

export function parseExtensionToolName(fullName: string): { extId: string; toolName: string } | null {
  if (!fullName.startsWith(EXTENSION_TOOL_PREFIX)) return null;
  const rest = fullName.slice(EXTENSION_TOOL_PREFIX.length);
  const sep = rest.indexOf('__');
  if (sep <= 0) return null;
  const extId = rest.slice(0, sep);
  const toolName = rest.slice(sep + 2);
  if (!EXTENSION_ID_RE.test(extId)) return null;
  if (!EXTENSION_TOOL_NAME_RE.test(toolName) || toolName.includes('__')) return null;
  return { extId, toolName };
}

export function extensionRuntimeName(extId: string): string {
  return `${EXTENSION_RUNTIME_PREFIX}${extId}`;
}

export function isExtensionRuntimeName(name: string): boolean {
  return name.startsWith(EXTENSION_RUNTIME_PREFIX);
}

export function defaultExtensionScope(): ExtensionScope {
  return { scope: 'global' };
}

export function normalizeExtensionScope(raw: unknown): ExtensionScope {
  if (!raw || typeof raw !== 'object') return defaultExtensionScope();
  const obj = raw as Record<string, unknown>;
  const scope = obj.scope === 'selected' || obj.scope === 'off' ? obj.scope : 'global';
  const bots = Array.isArray(obj.bots) ? obj.bots.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : undefined;
  const deny = Array.isArray(obj.deny) ? obj.deny.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : undefined;
  return {
    scope,
    ...(bots && bots.length > 0 ? { bots: [...new Set(bots)] } : {}),
    ...(deny && deny.length > 0 ? { deny: [...new Set(deny)] } : {}),
  };
}

export function isExtensionEnabledForBot(enabled: boolean, scope: ExtensionScope, botId: string): boolean {
  if (!enabled) return false;
  if (scope.scope === 'off') return false;
  if (scope.deny?.includes(botId)) return false;
  if (scope.scope === 'selected') return Boolean(scope.bots?.includes(botId));
  return true;
}

/**
 * Extracts all `type: 'secret'` form field names from server-stored card `UiBlock[]` schema.
 * Used by the main-process card action route to intercept plaintext secrets before forwarding to any plugin subprocess.
 */
export function extractSecretFieldNames(blocks: readonly UiBlock[]): Set<string> {
  const names = new Set<string>();
  if (!Array.isArray(blocks)) return names;
  for (const block of blocks) {
    if (!block || typeof block !== 'object' || block.type !== 'form' || !Array.isArray(block.fields)) continue;
    for (const field of block.fields) {
      if (field && typeof field === 'object' && field.type === 'secret' && typeof field.name === 'string' && field.name.length > 0) {
        names.add(field.name);
      }
    }
  }
  return names;
}

/**
 * Validates `UiBlock[]` payload limits: total block count (<= MAX_UI_BLOCKS), iframe block count
 * (<= MAX_IFRAME_BLOCKS), and per-iframe UTF-8 HTML size (<= MAX_IFRAME_HTML_BYTES).
 */
export function validateUiBlockLimits(blocks: readonly unknown[]): string | null {
  if (!Array.isArray(blocks)) return null;
  if (blocks.length > MAX_UI_BLOCKS) {
    return `UI block count exceeds limit (max ${MAX_UI_BLOCKS}, got ${blocks.length})`;
  }
  let iframes = 0;
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    const b = block as { type?: unknown; html?: unknown };
    if (b.type !== 'iframe') continue;
    iframes += 1;
    if (iframes > MAX_IFRAME_BLOCKS) {
      return `iframe block count exceeds limit (max ${MAX_IFRAME_BLOCKS})`;
    }
    if (typeof b.html !== 'string') {
      return 'iframe block html must be a string';
    }
    if (Buffer.byteLength(b.html, 'utf8') > MAX_IFRAME_HTML_BYTES) {
      return `iframe block html exceeds ${Math.round(MAX_IFRAME_HTML_BYTES / 1024)} KiB limit`;
    }
  }
  return null;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function validateExtensionManifest(
  raw: unknown,
): { ok: true; manifest: ExtensionManifest } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ['manifest must be a JSON object'] };
  }

  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!EXTENSION_ID_RE.test(id)) {
    errors.push('id must match /^[a-z][a-z0-9-]{1,47}$/ (lowercase letters, digits, hyphens; no underscores)');
  }

  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name || name.length > 80) {
    errors.push('name must be a non-empty string (<= 80 chars)');
  }

  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  if (!version || version.length > 32) {
    errors.push('version must be a non-empty string (<= 32 chars)');
  }

  const description = typeof raw.description === 'string' ? raw.description.trim() : '';
  if (!description || description.length > 300) {
    errors.push('description must be a non-empty string (<= 300 chars)');
  }

  const runtime = raw.runtime;
  if (runtime !== 'none' && runtime !== 'node') {
    errors.push("runtime must be 'none' or 'node'");
  }

  let entry: string | undefined;
  if (runtime === 'node') {
    entry = typeof raw.entry === 'string' ? raw.entry.trim() : '';
    if (!entry) {
      errors.push("entry is required when runtime is 'node'");
    } else if (entry.includes('\0') || path.isAbsolute(entry) || entry.includes('..') || entry.includes('\\')) {
      errors.push('entry must be a safe relative POSIX path inside the extension directory');
    }
  } else if (raw.entry !== undefined) {
    errors.push("entry must be omitted when runtime is 'none'");
  }

  const daemon = raw.daemon === true;
  if (daemon && runtime !== 'node') {
    errors.push("daemon can only be true when runtime is 'node'");
  }

  const channelAdapter = raw.channelAdapter === true;
  if (raw.channelAdapter !== undefined && typeof raw.channelAdapter !== 'boolean') {
    errors.push('channelAdapter must be a boolean');
  }
  if (channelAdapter && (runtime !== 'node' || !daemon || raw.tools !== undefined || raw.ui !== undefined || raw.commands !== undefined)) {
    errors.push('channelAdapter requires a node daemon without tools, ui or commands');
  }

  // Validate tools
  let tools: ExtensionToolManifest[] | undefined;
  if (raw.tools !== undefined) {
    if (!Array.isArray(raw.tools)) {
      errors.push('tools must be an array');
    } else {
      if (runtime === 'none' && raw.tools.length > 0) {
        errors.push("runtime 'none' extensions cannot declare tools");
      }
      if (raw.tools.length > MAX_TOOLS_PER_EXTENSION) {
        errors.push(`tools cannot exceed ${MAX_TOOLS_PER_EXTENSION} entries`);
      }
      const seenTools = new Set<string>();
      let residentToolsCount = 0;
      let residentParametersBytes = 0;
      tools = [];
      for (let i = 0; i < raw.tools.length; i += 1) {
        const t = raw.tools[i];
        if (!isPlainObject(t)) {
          errors.push(`tools[${i}] must be an object`);
          continue;
        }
        const tName = typeof t.name === 'string' ? t.name.trim() : '';
        if (!EXTENSION_TOOL_NAME_RE.test(tName) || tName.includes('__')) {
          errors.push(`tools[${i}].name '${tName}' must match /^[a-z][a-z0-9_]{0,47}$/ and must not contain '__'`);
        } else if (seenTools.has(tName)) {
          errors.push(`duplicate tool name '${tName}'`);
        } else {
          seenTools.add(tName);
        }
        const tDesc = typeof t.description === 'string' ? t.description.trim() : '';
        if (!tDesc || tDesc.length > 400) {
          errors.push(`tools[${i}].description must be a non-empty string (<= 400 chars)`);
        }
        const risk = t.risk === undefined ? 'write' : t.risk;
        if (risk !== 'read' && risk !== 'write') {
          errors.push(`tools[${i}].risk must be 'read' or 'write'`);
        }
        if (t.deferred !== undefined && typeof t.deferred !== 'boolean') {
          errors.push(`tools[${i}].deferred must be a boolean`);
        } else if (t.deferred === false) {
          residentToolsCount += 1;
        }
        if (!isPlainObject(t.parameters)) {
          errors.push(`tools[${i}].parameters must be a JSON Schema object`);
        } else {
          const parametersBytes = Buffer.byteLength(JSON.stringify(t.parameters), 'utf8');
          if (parametersBytes > MAX_TOOL_PARAMETERS_BYTES) {
            errors.push(
              `tools[${i}].parameters is ${parametersBytes} bytes; the limit is ${MAX_TOOL_PARAMETERS_BYTES} bytes`,
            );
          }
          if (t.deferred === false) residentParametersBytes += parametersBytes;
        }
        tools.push({
          name: tName,
          description: tDesc,
          risk: risk === 'read' ? 'read' : 'write',
          ...(typeof t.deferred === 'boolean' ? { deferred: t.deferred } : {}),
          parameters: isPlainObject(t.parameters) ? t.parameters : { type: 'object', properties: {} },
        });
      }
      if (residentToolsCount > MAX_RESIDENT_TOOLS_PER_EXTENSION) {
        errors.push(`resident tools (deferred: false) cannot exceed ${MAX_RESIDENT_TOOLS_PER_EXTENSION} entries`);
      }
      if (residentParametersBytes > MAX_RESIDENT_PARAMETERS_BYTES) {
        errors.push(
          `resident tools (deferred: false) declare ${residentParametersBytes} bytes of parameters in total; ` +
            `the limit is ${MAX_RESIDENT_PARAMETERS_BYTES} bytes`,
        );
      }
    }
  }

  // Validate UI declarations
  let ui: ExtensionManifest['ui'];
  if (raw.ui !== undefined) {
    if (!isPlainObject(raw.ui)) {
      errors.push('ui must be an object');
    } else {
      let messageFooter: ExtensionFooterRule | undefined;
      if (raw.ui.messageFooter !== undefined) {
        if (!isPlainObject(raw.ui.messageFooter)) {
          errors.push('ui.messageFooter must be an object');
        } else {
          const mf = raw.ui.messageFooter;
          if (mf.when !== undefined) {
            if (typeof mf.when !== 'string') {
              errors.push('ui.messageFooter.when must be a string');
            } else {
              const check = validateSafeExpr(mf.when);
              if (!check.ok) errors.push(`ui.messageFooter.when: ${check.error}`);
            }
          }
          if (!Array.isArray(mf.items) || mf.items.length === 0 || mf.items.length > MAX_FOOTER_ITEMS) {
            errors.push(`ui.messageFooter.items must be an array of 1..${MAX_FOOTER_ITEMS} items`);
          } else {
            const items: ExtensionFooterRule['items'] = [];
            for (let i = 0; i < mf.items.length; i += 1) {
              const item = mf.items[i];
              if (!isPlainObject(item)) {
                errors.push(`ui.messageFooter.items[${i}] must be an object`);
                continue;
              }
              if (typeof item.template !== 'string' || !item.template.trim()) {
                errors.push(`ui.messageFooter.items[${i}].template must be a non-empty string`);
              } else {
                const check = validateSafeTemplate(item.template);
                if (!check.ok) errors.push(`ui.messageFooter.items[${i}].template: ${check.error}`);
              }
              if (item.when !== undefined) {
                if (typeof item.when !== 'string') {
                  errors.push(`ui.messageFooter.items[${i}].when must be a string`);
                } else {
                  const check = validateSafeExpr(item.when);
                  if (!check.ok) errors.push(`ui.messageFooter.items[${i}].when: ${check.error}`);
                }
              }
              if (item.tooltip !== undefined) {
                if (typeof item.tooltip !== 'string') {
                  errors.push(`ui.messageFooter.items[${i}].tooltip must be a string`);
                } else {
                  const check = validateSafeTemplate(item.tooltip);
                  if (!check.ok) errors.push(`ui.messageFooter.items[${i}].tooltip: ${check.error}`);
                }
              }
              items.push({
                label: typeof item.label === 'string' ? item.label : undefined,
                template: typeof item.template === 'string' ? item.template : '',
                tone:
                  item.tone === 'neutral' ||
                  item.tone === 'info' ||
                  item.tone === 'success' ||
                  item.tone === 'warning' ||
                  item.tone === 'danger'
                    ? item.tone
                    : undefined,
                tooltip: typeof item.tooltip === 'string' ? item.tooltip : undefined,
                when: typeof item.when === 'string' ? item.when : undefined,
              });
            }
            messageFooter = {
              when: typeof mf.when === 'string' ? mf.when : undefined,
              items,
            };
          }
        }
      }

      let runtimeMetrics: ExtensionRuntimeMetricsRule | undefined;
      if (raw.ui.runtimeMetrics !== undefined) {
        if (!isPlainObject(raw.ui.runtimeMetrics)) {
          errors.push('ui.runtimeMetrics must be an object');
        } else {
          const rm = raw.ui.runtimeMetrics;
          if (rm.when !== undefined) {
            if (typeof rm.when !== 'string') {
              errors.push('ui.runtimeMetrics.when must be a string');
            } else {
              const check = validateSafeExpr(rm.when);
              if (!check.ok) errors.push(`ui.runtimeMetrics.when: ${check.error}`);
            }
          }
          if (!Array.isArray(rm.items) || rm.items.length === 0 || rm.items.length > MAX_RUNTIME_METRIC_ITEMS) {
            errors.push(`ui.runtimeMetrics.items must be an array of 1..${MAX_RUNTIME_METRIC_ITEMS} items`);
          } else {
            const seenMetricIds = new Set<string>();
            const items: ExtensionRuntimeMetricItem[] = [];
            for (let i = 0; i < rm.items.length; i += 1) {
              const item = rm.items[i];
              if (!isPlainObject(item)) {
                errors.push(`ui.runtimeMetrics.items[${i}] must be an object`);
                continue;
              }
              const mId = typeof item.id === 'string' ? item.id.trim() : '';
              if (!EXTENSION_ID_RE.test(mId)) {
                errors.push(`ui.runtimeMetrics.items[${i}].id '${mId}' must match /^[a-z][a-z0-9-]{1,47}$/`);
              } else if (seenMetricIds.has(mId)) {
                errors.push(`duplicate runtime metric id '${mId}'`);
              } else {
                seenMetricIds.add(mId);
              }
              const mLabel = typeof item.label === 'string' ? item.label.trim() : '';
              if (!mLabel || mLabel.length > 40) {
                errors.push(`ui.runtimeMetrics.items[${i}].label must be a non-empty string (<= 40 chars)`);
              }
              let mShortLabel: string | undefined;
              if (item.shortLabel !== undefined) {
                const rawShort = typeof item.shortLabel === 'string' ? item.shortLabel.trim() : '';
                if (!rawShort || rawShort.length > 20) {
                  errors.push(`ui.runtimeMetrics.items[${i}].shortLabel must be a non-empty string (<= 20 chars)`);
                } else {
                  mShortLabel = rawShort;
                }
              }
              if (typeof item.valueTemplate !== 'string' || !item.valueTemplate.trim()) {
                errors.push(`ui.runtimeMetrics.items[${i}].valueTemplate must be a non-empty string`);
              } else {
                const check = validateSafeTemplate(item.valueTemplate);
                if (!check.ok) errors.push(`ui.runtimeMetrics.items[${i}].valueTemplate: ${check.error}`);
              }
              if (item.metaTemplate !== undefined) {
                if (typeof item.metaTemplate !== 'string') {
                  errors.push(`ui.runtimeMetrics.items[${i}].metaTemplate must be a string`);
                } else {
                  const check = validateSafeTemplate(item.metaTemplate);
                  if (!check.ok) errors.push(`ui.runtimeMetrics.items[${i}].metaTemplate: ${check.error}`);
                }
              }
              if (item.summaryTemplate !== undefined) {
                if (typeof item.summaryTemplate !== 'string') {
                  errors.push(`ui.runtimeMetrics.items[${i}].summaryTemplate must be a string`);
                } else {
                  const check = validateSafeTemplate(item.summaryTemplate);
                  if (!check.ok) errors.push(`ui.runtimeMetrics.items[${i}].summaryTemplate: ${check.error}`);
                }
              }
              if (item.when !== undefined) {
                if (typeof item.when !== 'string') {
                  errors.push(`ui.runtimeMetrics.items[${i}].when must be a string`);
                } else {
                  const check = validateSafeExpr(item.when);
                  if (!check.ok) errors.push(`ui.runtimeMetrics.items[${i}].when: ${check.error}`);
                }
              }
              if (item.toneExpr !== undefined) {
                if (typeof item.toneExpr !== 'string') {
                  errors.push(`ui.runtimeMetrics.items[${i}].toneExpr must be a string`);
                } else {
                  const check = validateSafeExpr(item.toneExpr);
                  if (!check.ok) errors.push(`ui.runtimeMetrics.items[${i}].toneExpr: ${check.error}`);
                }
              }
              items.push({
                id: mId,
                label: mLabel,
                ...(mShortLabel ? { shortLabel: mShortLabel } : {}),
                ...(typeof item.icon === 'string' && item.icon.trim() ? { icon: item.icon.trim().slice(0, 32) } : {}),
                ...(typeof item.metaTemplate === 'string' ? { metaTemplate: item.metaTemplate } : {}),
                valueTemplate: typeof item.valueTemplate === 'string' ? item.valueTemplate : '',
                ...(typeof item.unit === 'string' && item.unit.trim() ? { unit: item.unit.trim().slice(0, 16) } : {}),
                ...(typeof item.emptyText === 'string' ? { emptyText: item.emptyText.slice(0, 16) } : {}),
                tone:
                  item.tone === 'neutral' ||
                  item.tone === 'info' ||
                  item.tone === 'success' ||
                  item.tone === 'warning' ||
                  item.tone === 'danger'
                    ? item.tone
                    : undefined,
                ...(typeof item.toneExpr === 'string' ? { toneExpr: item.toneExpr } : {}),
                ...(typeof item.summaryTemplate === 'string' ? { summaryTemplate: item.summaryTemplate } : {}),
                ...(typeof item.when === 'string' ? { when: item.when } : {}),
                ...(item.spanFullOnTwoCol === true ? { spanFullOnTwoCol: true } : {}),
              });
            }
            runtimeMetrics = {
              when: typeof rm.when === 'string' ? rm.when : undefined,
              items,
            };
          }
        }
      }

      let inspectorPanel: ExtensionInspectorPanelManifest | undefined;
      if (raw.ui.inspectorPanel !== undefined) {
        if (!isPlainObject(raw.ui.inspectorPanel)) {
          errors.push('ui.inspectorPanel must be an object');
        } else {
          const panel = raw.ui.inspectorPanel;
          const title = typeof panel.title === 'string' ? panel.title.trim() : '';
          if (!title || title.length > 60) {
            errors.push('ui.inspectorPanel.title must be a non-empty string (<= 60 chars)');
          }
          const scope = panel.scope === undefined ? 'conversation' : panel.scope;
          if (scope !== 'global' && scope !== 'bot' && scope !== 'conversation') {
            errors.push("ui.inspectorPanel.scope must be 'global', 'bot', or 'conversation'");
          }
          let htmlFile: string | undefined;
          if (panel.htmlFile !== undefined) {
            const hf = typeof panel.htmlFile === 'string' ? panel.htmlFile.trim() : '';
            if (
              !hf ||
              hf.length > 128 ||
              hf.includes('\0') ||
              path.isAbsolute(hf) ||
              hf.includes('..') ||
              hf.includes('\\') ||
              !/\.html?$/i.test(hf)
            ) {
              errors.push('ui.inspectorPanel.htmlFile must be a safe relative POSIX .html path (<= 128 chars)');
            } else {
              htmlFile = hf;
            }
          }
          let height: number | undefined;
          if (panel.height !== undefined) {
            if (
              typeof panel.height !== 'number' ||
              !Number.isFinite(panel.height) ||
              panel.height < 80 ||
              panel.height > 640
            ) {
              errors.push('ui.inspectorPanel.height must be a number between 80 and 640');
            } else {
              height = Math.round(panel.height);
            }
          }
          inspectorPanel = {
            title,
            icon: typeof panel.icon === 'string' ? panel.icon.trim() : undefined,
            stateKey: typeof panel.stateKey === 'string' && panel.stateKey.trim() ? panel.stateKey.trim() : 'panel',
            scope: scope === 'global' || scope === 'bot' ? scope : 'conversation',
            emptyText: typeof panel.emptyText === 'string' ? panel.emptyText : undefined,
            ...(htmlFile ? { htmlFile } : {}),
            ...(height !== undefined ? { height } : {}),
          };
        }
      }

      if (messageFooter || runtimeMetrics || inspectorPanel) {
        ui = {
          ...(messageFooter ? { messageFooter } : {}),
          ...(runtimeMetrics ? { runtimeMetrics } : {}),
          ...(inspectorPanel ? { inspectorPanel } : {}),
        };
      }
    }
  }

  // Validate configSchema
  let configSchema: ExtensionConfigField[] | undefined;
  if (raw.configSchema !== undefined) {
    if (!Array.isArray(raw.configSchema) || raw.configSchema.length > MAX_CONFIG_FIELDS) {
      errors.push(`configSchema must be an array of at most ${MAX_CONFIG_FIELDS} fields`);
    } else {
      configSchema = [];
      for (let i = 0; i < raw.configSchema.length; i += 1) {
        const f = raw.configSchema[i];
        if (!isPlainObject(f)) {
          errors.push(`configSchema[${i}] must be an object`);
          continue;
        }
        const key = typeof f.key === 'string' ? f.key.trim() : '';
        const label = typeof f.label === 'string' ? f.label.trim() : '';
        const type = f.type;
        if (
          !key ||
          !/^[a-zA-Z_][a-zA-Z0-9_.-]{0,47}$/.test(key) ||
          key === '__proto__' ||
          key === 'constructor' ||
          key === 'prototype'
        ) {
          errors.push(`configSchema[${i}].key '${key}' is invalid`);
        }
        if (!label) errors.push(`configSchema[${i}].label must be non-empty`);
        if (type !== 'string' && type !== 'number' && type !== 'boolean' && type !== 'select') {
          errors.push(`configSchema[${i}].type must be string|number|boolean|select`);
        }
        configSchema.push({
          key,
          label,
          type: type === 'number' || type === 'boolean' || type === 'select' ? type : 'string',
          default:
            typeof f.default === 'string' || typeof f.default === 'number' || typeof f.default === 'boolean'
              ? f.default
              : undefined,
          description: typeof f.description === 'string' ? f.description : undefined,
          options: Array.isArray(f.options)
            ? f.options
                .filter((o): o is { value: string; label: string } => isPlainObject(o) && typeof o.value === 'string' && typeof o.label === 'string')
            : undefined,
        });
      }
    }
  }

  // Validate commands
  let commands: ExtensionCommandManifest[] | undefined;
  if (raw.commands !== undefined) {
    if (!Array.isArray(raw.commands) || raw.commands.length > MAX_COMMANDS) {
      errors.push(`commands must be an array of at most ${MAX_COMMANDS} entries`);
    } else {
      const seenCommands = new Set<string>();
      commands = [];
      for (let i = 0; i < raw.commands.length; i += 1) {
        const c = raw.commands[i];
        if (!isPlainObject(c)) {
          errors.push(`commands[${i}] must be an object`);
          continue;
        }
        const cName = typeof c.name === 'string' ? c.name.trim() : '';
        const cTitle = typeof c.title === 'string' ? c.title.trim() : '';
        if (!cName || !/^[a-z][a-z0-9-]{0,31}$/.test(cName)) {
          errors.push(`commands[${i}].name '${cName}' must match /^[a-z][a-z0-9-]{0,31}$/`);
        } else if (seenCommands.has(cName)) {
          errors.push(`duplicate command name '${cName}'`);
        } else {
          seenCommands.add(cName);
        }
        if (!cTitle || cTitle.length > 60) {
          errors.push(`commands[${i}].title must be a non-empty string (<= 60 chars)`);
        }
        const promptTemplate = typeof c.promptTemplate === 'string' ? c.promptTemplate.trim() : '';
        const actionId = typeof c.actionId === 'string' ? c.actionId.trim() : '';
        if (c.promptTemplate !== undefined && (typeof c.promptTemplate !== 'string' || promptTemplate.length > 2000)) {
          errors.push(`commands[${i}].promptTemplate must be a string (<= 2000 chars)`);
        }
        if (c.actionId !== undefined && (typeof c.actionId !== 'string' || actionId.length > 64)) {
          errors.push(`commands[${i}].actionId must be a string (<= 64 chars)`);
        }
        if (!promptTemplate && !actionId) {
          errors.push(`commands[${i}] must declare either promptTemplate or actionId`);
        }
        if (actionId && runtime === 'none') {
          errors.push(`commands[${i}].actionId requires runtime 'node'`);
        }
        commands.push({
          name: cName,
          title: cTitle,
          description: typeof c.description === 'string' ? c.description.trim().slice(0, 160) : undefined,
          promptTemplate: promptTemplate || undefined,
          actionId: actionId || undefined,
        });
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    manifest: {
      id,
      name,
      version,
      description,
      runtime: runtime as 'none' | 'node',
      ...(entry ? { entry } : {}),
      ...(daemon ? { daemon: true } : {}),
      ...(channelAdapter ? { channelAdapter: true } : {}),
      ...(tools && tools.length > 0 ? { tools } : {}),
      ...(ui ? { ui } : {}),
      ...(configSchema && configSchema.length > 0 ? { configSchema } : {}),
      ...(commands && commands.length > 0 ? { commands } : {}),
    },
  };
}
