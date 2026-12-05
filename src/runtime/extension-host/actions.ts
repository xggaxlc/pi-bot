import fs from 'node:fs';
import path from 'node:path';
import type { ToolExecutionResult } from '@earendil-works/pi-durable';
import type { ExtensionActionPayload, ExtensionCardActionResult, UiBlock } from '../../contracts/extensions.js';
import {
  MAX_IFRAME_HTML_BYTES,
  extractSecretFieldNames,
  isExtensionEnabledForBot,
  validateUiBlockLimits,
} from '../../domain/extensions-manifest.js';
import { wrapExternal, wrapLlmBlocks, type LlmBlock } from '../../security/external-content.js';
import { MAX_TOOL_ERROR_LEN, MAX_TOOL_OUTPUT_BYTES, MAX_TOOL_RESPONSE_BYTES, log } from './constants.js';
import { readLimitedResponseText } from './host-ipc-server.js';
import type { ExtensionHostInternal } from './internal.js';
import {
  extractBlocksFromPanelState,
  isValidCardStatus,
  sanitizeLlmBlocks,
  truncateLlmBlocksToBytes,
} from './runtime-adapter.js';
import type { ExtensionConversationContext } from './types.js';

// ── Tool & Action Execution ──────────────────────────────────────────────

export async function resolveConversationContext(this: ExtensionHostInternal, conversationId: string): Promise<ExtensionConversationContext> {
  if (!this.bindings?.conversationContextOf) return {};
  try {
    return (await this.bindings.conversationContextOf(conversationId)) ?? {};
  } catch {
    return {};
  }
}

export async function invokeTool(
  this: ExtensionHostInternal,
  extId: string,
  toolName: string,
  args: Record<string, unknown>,
  context: { botId: string; conversationId: string },
): Promise<ToolExecutionResult> {
  const record = this.records.get(extId);
  if (!record?.manifest) {
    return { output: [{ type: 'text', text: `Extension '${extId}' is not loaded.` }], isError: true };
  }
  const reg = this.db.getRegistry(extId);
  if (!reg || !isExtensionEnabledForBot(reg.enabled, reg.scope, context.botId)) {
    return { output: [{ type: 'text', text: `Extension '${extId}' is not enabled for this bot.` }], isError: true };
  }

  try {
    const proc = await this.ensureProcess(extId);
    proc.inFlight += 1;
    proc.lastUsedAt = Date.now();
    try {
      const config = this.resolveConfig(record.manifest, reg.config);
      const convMeta = await this.resolveConversationContext(context.conversationId);
      const res = await fetch(`http://127.0.0.1:${proc.port}/tool/${encodeURIComponent(toolName)}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${proc.extToken}`,
        },
        body: JSON.stringify({
          args,
          context: { ...convMeta, botId: context.botId, conversationId: context.conversationId, config },
        }),
        signal: AbortSignal.timeout(this.callTimeoutMs),
      });

      const read = await readLimitedResponseText(res, MAX_TOOL_RESPONSE_BYTES);
      if (!read.ok) {
        const oversizeErr = wrapExternal(`${read.error}（${extId}/${toolName}）`, {
          source: 'extension',
          attrs: { ext: extId, tool: toolName, error: 'true' },
        });
        return { output: [{ type: 'text', text: oversizeErr }], isError: true };
      }
      let body: {
        text?: unknown;
        blocks?: unknown;
        isError?: unknown;
        error?: unknown;
        terminate?: unknown;
        control?: { terminate?: unknown };
        details?: Record<string, unknown>;
      } = {};
      try {
        const parsed: unknown = JSON.parse(read.text);
        if (parsed && typeof parsed === 'object') body = parsed as typeof body;
      } catch {
        /* non-JSON plugin body: fall through to the generic fallback text below */
      }

      if (!res.ok) {
        const rawErr =
          typeof body.error === 'string' && body.error.trim()
            ? body.error.slice(0, MAX_TOOL_ERROR_LEN)
            : `Extension tool returned HTTP ${res.status}`;
        const wrappedErr = wrapExternal(rawErr, {
          source: 'extension',
          attrs: { ext: extId, tool: toolName, error: 'true' },
        });
        return { output: [{ type: 'text', text: wrappedErr }], isError: true };
      }

      const sanitizedBlocks = sanitizeLlmBlocks(body.blocks);
      const rawBlocks: LlmBlock[] =
        sanitizedBlocks.length > 0
          ? sanitizedBlocks
          : [{ type: 'text', text: typeof body.text === 'string' ? body.text : JSON.stringify(body) }];
      const wrapped = wrapLlmBlocks(truncateLlmBlocksToBytes(rawBlocks, MAX_TOOL_OUTPUT_BYTES), {
        source: 'extension',
        attrs: { ext: extId, tool: toolName },
      });
      const isError = body.isError === true;
      const requestedTerminate =
        !isError &&
        (body.terminate === true ||
          (body.control !== null &&
            typeof body.control === 'object' &&
            (body.control as { terminate?: unknown }).terminate === true));
      // Only DM threads may terminate the turn at a tool boundary; non-DM task/subagent/routine sessions
      // would prematurely fail or close out with an empty assistant answer if terminated mid-run.
      const canTerminate = !this.bindings?.conversationContextOf || convMeta.threadKind === 'dm';
      const shouldTerminate = requestedTerminate && canTerminate;

      return {
        output: wrapped,
        isError,
        details: { extId, tool: toolName, ...(body.details && typeof body.details === 'object' ? body.details : {}) },
        ...(shouldTerminate ? { control: { terminate: true } } : {}),
      };
    } finally {
      proc.inFlight = Math.max(0, proc.inFlight - 1);
      proc.lastUsedAt = Date.now();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn(`extension tool ${extId}/${toolName} failed: ${message}`);
    return {
      output: [{ type: 'text', text: `Extension tool error (${extId}/${toolName}): ${message}` }],
      isError: true,
    };
  }
}

/**
 * Executes a user interaction on an `app.ext-card`.
 * Intercepts all `type: 'secret'` form fields in the main process using the server-stored card schema
 * so plaintext secrets NEVER cross HTTP to the plugin subprocess.
 */
export async function invokeCardAction(
  this: ExtensionHostInternal,
  extId: string,
  cardId: string,
  payload: ExtensionActionPayload,
): Promise<ExtensionCardActionResult & { statusCode?: number }> {
  const card = this.db.getCard(cardId);
  if (!card || card.extId !== extId) {
    return { ok: false, statusCode: 404, error: '卡片不存在' };
  }
  if (card.status !== 'active') {
    return { ok: false, statusCode: 409, error: '该卡片已结束交互', card };
  }
  const record = this.records.get(extId);
  const reg = this.db.getRegistry(extId);
  if (!record?.manifest || !reg?.enabled) {
    return { ok: false, statusCode: 403, error: '扩展未启用' };
  }

  const botId = this.bindings?.botIdOf(card.conversationId) ?? (await this.resolveBotIdFallback(card.conversationId));
  if (!botId) {
    return { ok: false, statusCode: 404, error: '无法解析对话所属智能体' };
  }
  if (!isExtensionEnabledForBot(reg.enabled, reg.scope, botId)) {
    return { ok: false, statusCode: 403, error: '该智能体未启用此扩展' };
  }

  if (this.inFlightCardActions.has(cardId)) {
    return { ok: false, statusCode: 409, error: '操作正在处理中，请稍候', card };
  }
  this.inFlightCardActions.add(cardId);
  const createdRefs: string[] = [];

  try {
    // Intercept `type: 'secret'` fields using server-stored `card.blocks` (never trust client-reported field types)
    const secretFields = extractSecretFieldNames(card.blocks);
    const sanitizedValues = payload.values ? { ...payload.values } : undefined;
    if (sanitizedValues && secretFields.size > 0) {
      for (const fieldName of secretFields) {
        const rawVal = sanitizedValues[fieldName];
        if (typeof rawVal === 'string' && rawVal.length > 0) {
          const secretRef = this.secretRefs.create({
            value: rawVal,
            botId,
            extId,
            cardId,
          });
          createdRefs.push(secretRef);
          sanitizedValues[fieldName] = { secretRef };
        } else {
          delete sanitizedValues[fieldName];
        }
      }
    }

    const proc = await this.ensureProcess(extId);
    proc.inFlight += 1;
    proc.lastUsedAt = Date.now();
    try {
      const config = this.resolveConfig(record.manifest, reg.config);
      const convMeta = await this.resolveConversationContext(card.conversationId);
      const res = await fetch(`http://127.0.0.1:${proc.port}/action`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${proc.extToken}`,
        },
        body: JSON.stringify({
          kind: 'card',
          cardId,
          actionId: payload.actionId,
          values: sanitizedValues,
          selectedIds: payload.selectedIds,
          customText: payload.customText,
          context: { ...convMeta, botId, conversationId: card.conversationId, config },
        }),
        signal: AbortSignal.timeout(this.callTimeoutMs),
      });

      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        card?: {
          status?: unknown;
          title?: unknown;
          blocks?: unknown;
          closedReason?: unknown;
          resolvedText?: unknown;
        };
      };

      if (!res.ok || body.ok === false) {
        return { ok: false, statusCode: 400, error: body.error || `扩展处理失败（HTTP ${res.status}）` };
      }

      if (body.card && typeof body.card === 'object') {
        if (body.card.status !== undefined && !isValidCardStatus(body.card.status)) {
          return { ok: false, statusCode: 400, error: '扩展返回了无效的卡片状态' };
        }
        if (body.card.blocks !== undefined && !Array.isArray(body.card.blocks)) {
          return { ok: false, statusCode: 400, error: '扩展返回了无效的卡片块结构' };
        }
        if (Array.isArray(body.card.blocks)) {
          const iframeErr = validateUiBlockLimits(body.card.blocks);
          if (iframeErr) {
            return { ok: false, statusCode: 400, error: iframeErr };
          }
        }
        const updated = this.db.updateCard(cardId, {
          status: body.card.status,
          title: typeof body.card.title === 'string' ? body.card.title : undefined,
          blocks: Array.isArray(body.card.blocks) ? (body.card.blocks as UiBlock[]) : undefined,
          closedReason: typeof body.card.closedReason === 'string' ? body.card.closedReason : undefined,
          resolvedText: typeof body.card.resolvedText === 'string' ? body.card.resolvedText : undefined,
        });
        if (updated) {
          this.events.publish({ type: 'ext_card', data: { card: updated } });
          return { ok: true, card: updated };
        }
      }

      return { ok: true, card: this.db.getCard(cardId) ?? card };
    } finally {
      proc.inFlight = Math.max(0, proc.inFlight - 1);
      proc.lastUsedAt = Date.now();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn(`extension card action ${extId}/${cardId} failed: ${message}`);
    return { ok: false, statusCode: 500, error: message };
  } finally {
    this.inFlightCardActions.delete(cardId);
    for (const ref of createdRefs) {
      this.secretRefs.revoke(ref);
    }
  }
}

/** Executes a user interaction from an extension's right-panel inspector UI. */
export async function invokePanelAction(
  this: ExtensionHostInternal,
  extId: string,
  conversationId: string,
  payload: ExtensionActionPayload,
): Promise<{ ok: boolean; error?: string; result?: unknown; statusCode?: number }> {
  const record = this.records.get(extId);
  const reg = this.db.getRegistry(extId);
  if (!record?.manifest || !reg?.enabled) {
    return { ok: false, statusCode: 403, error: '扩展未启用' };
  }
  const panelSpec = record.manifest.ui?.inspectorPanel;
  if (!panelSpec) {
    return { ok: false, statusCode: 404, error: '该扩展未声明检查器面板' };
  }
  if (record.manifest.runtime !== 'node') {
    return { ok: false, statusCode: 400, error: '该扩展不支持面板后端动作' };
  }
  const botId = this.bindings?.botIdOf(conversationId) ?? (await this.resolveBotIdFallback(conversationId));
  if (!botId) return { ok: false, statusCode: 404, error: '无法解析对话所属智能体' };
  if (!isExtensionEnabledForBot(reg.enabled, reg.scope, botId)) {
    return { ok: false, statusCode: 403, error: '该智能体未启用此扩展' };
  }

  // Never allow plaintext `type: 'secret'` fields to bypass `SecretRefStore` via inspector panels.
  const scopeType = panelSpec.scope ?? 'conversation';
  const scopeId = scopeType === 'global' ? 'global' : scopeType === 'bot' ? botId : conversationId;
  const stateKey = panelSpec.stateKey ?? 'panel';
  const panelState = this.db.getState(extId, scopeType, scopeId, stateKey);
  const panelBlocks = extractBlocksFromPanelState(panelState?.value);
  if (extractSecretFieldNames(panelBlocks).size > 0) {
    return { ok: false, statusCode: 400, error: '面板表单不支持凭据字段，请改用对话交互卡' };
  }

  try {
    const proc = await this.ensureProcess(extId);
    proc.inFlight += 1;
    proc.lastUsedAt = Date.now();
    try {
      const config = this.resolveConfig(record.manifest, reg.config);
      const convMeta = await this.resolveConversationContext(conversationId);
      const res = await fetch(`http://127.0.0.1:${proc.port}/action`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${proc.extToken}`,
        },
        body: JSON.stringify({
          kind: 'panel',
          actionId: payload.actionId,
          values: payload.values,
          selectedIds: payload.selectedIds,
          customText: payload.customText,
          context: { ...convMeta, botId, conversationId, config },
        }),
        signal: AbortSignal.timeout(this.callTimeoutMs),
      });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; result?: unknown };
      if (!res.ok || body.ok === false) {
        return { ok: false, statusCode: 400, error: body.error || `扩展处理失败（HTTP ${res.status}）` };
      }
      return { ok: true, result: body.result };
    } finally {
      proc.inFlight = Math.max(0, proc.inFlight - 1);
      proc.lastUsedAt = Date.now();
    }
  } catch (error) {
    return { ok: false, statusCode: 500, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Executes a manifest-declared `commands[].actionId` triggered from CommandPalette or `/` slash menu. */
export async function invokeCommandAction(
  this: ExtensionHostInternal,
  extId: string,
  conversationId: string,
  commandName: string,
  args?: string,
): Promise<{ ok: boolean; error?: string; result?: unknown; statusCode?: number }> {
  const record = this.records.get(extId);
  const reg = this.db.getRegistry(extId);
  if (!record?.manifest || !reg?.enabled) {
    return { ok: false, statusCode: 403, error: '扩展未启用' };
  }
  const cmd = record.manifest.commands?.find((item) => item.name === commandName);
  if (!cmd) {
    return { ok: false, statusCode: 404, error: `扩展未声明命令：${commandName}` };
  }
  if (!cmd.actionId || record.manifest.runtime !== 'node') {
    return { ok: false, statusCode: 400, error: `命令 '${commandName}' 未配置可执行的后端动作` };
  }
  const botId = this.bindings?.botIdOf(conversationId) ?? (await this.resolveBotIdFallback(conversationId));
  if (!botId) return { ok: false, statusCode: 404, error: '无法解析对话所属智能体' };
  if (!isExtensionEnabledForBot(reg.enabled, reg.scope, botId)) {
    return { ok: false, statusCode: 403, error: '该智能体未启用此扩展' };
  }

  try {
    const proc = await this.ensureProcess(extId);
    proc.inFlight += 1;
    proc.lastUsedAt = Date.now();
    try {
      const config = this.resolveConfig(record.manifest, reg.config);
      const convMeta = await this.resolveConversationContext(conversationId);
      const trimmedArgs = typeof args === 'string' && args.trim().length > 0 ? args.trim() : undefined;
      const res = await fetch(`http://127.0.0.1:${proc.port}/action`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${proc.extToken}`,
        },
        body: JSON.stringify({
          kind: 'command',
          commandName: cmd.name,
          actionId: cmd.actionId,
          ...(trimmedArgs ? { customText: trimmedArgs } : {}),
          context: { ...convMeta, botId, conversationId, config },
        }),
        signal: AbortSignal.timeout(this.callTimeoutMs),
      });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; result?: unknown };
      if (!res.ok || body.ok === false) {
        return { ok: false, statusCode: 400, error: body.error || `扩展命令执行失败（HTTP ${res.status}）` };
      }
      return { ok: true, result: body.result };
    } finally {
      proc.inFlight = Math.max(0, proc.inFlight - 1);
      proc.lastUsedAt = Date.now();
    }
  } catch (error) {
    return { ok: false, statusCode: 500, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Reads a manifest-declared `ui.inspectorPanel.htmlFile` from disk with strict path containment
 * and size capping (<= 128 KiB) for sandboxed `srcdoc` iframe rendering.
 */
export function readInspectorPanelHtml(
  this: ExtensionHostInternal,
  extId: string,
): { ok: true; html: string; height?: number } | { ok: false; statusCode: number; error: string } {
  const record = this.records.get(extId);
  const reg = this.db.getRegistry(extId);
  if (!record?.manifest) {
    return { ok: false, statusCode: 404, error: `扩展不存在: ${extId}` };
  }
  if (!reg?.enabled || reg.scope.scope === 'off') {
    return { ok: false, statusCode: 403, error: '扩展未启用' };
  }
  const panel = record.manifest.ui?.inspectorPanel;
  if (!panel?.htmlFile) {
    return { ok: false, statusCode: 404, error: '该扩展未配置自定义 HTML 面板' };
  }
  try {
    const realRoot = fs.realpathSync(record.dir);
    const candidate = path.resolve(realRoot, panel.htmlFile);
    if (!fs.existsSync(candidate)) {
      return { ok: false, statusCode: 404, error: `自定义面板 HTML 文件不存在：${panel.htmlFile}` };
    }
    const realHtml = fs.realpathSync(candidate);
    const rel = path.relative(realRoot, realHtml);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return { ok: false, statusCode: 403, error: '自定义面板 HTML 路径越界' };
    }
    const st = fs.statSync(realHtml);
    if (!st.isFile()) {
      return { ok: false, statusCode: 400, error: '自定义面板 HTML 路径不是文件' };
    }
    if (st.size > MAX_IFRAME_HTML_BYTES) {
      return { ok: false, statusCode: 400, error: '自定义面板 HTML 文件超过 128 KiB 上限' };
    }
    return {
      ok: true,
      html: fs.readFileSync(realHtml, 'utf8'),
      ...(panel.height !== undefined ? { height: panel.height } : {}),
    };
  } catch (error) {
    return {
      ok: false,
      statusCode: 500,
      error: error instanceof Error ? error.message : '读取自定义面板 HTML 失败',
    };
  }
}

export async function resolveBotIdFallback(this: ExtensionHostInternal, conversationId: string): Promise<string | undefined> {
  try {
    const res = await this.bindings?.whoIs(conversationId);
    return res?.bot.id;
  } catch {
    return undefined;
  }
}
