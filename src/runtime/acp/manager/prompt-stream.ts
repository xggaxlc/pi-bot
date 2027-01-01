import type { PromptResponse, SessionNotification } from '@agentclientprotocol/sdk/unstable';
import type { WarmSessionEntry } from '../process-pool.js';
import {
  extractAcpToolMetaName,
  extractAcpUsageUpdateTokenUsage,
  extractToolUpdateOutput,
  isPerTurnPromptUsageInit,
  parseConfigOptions,
} from '../protocol-options.js';
import { aggregateAcpTurnTokenUsage, normalizeAcpPromptTokenUsage } from '../prompt-token-usage.js';
import { createToolResultFidelityTracker } from '../tool-result-fidelity.js';
import {
  noteIgnoredChunkContent,
  noteUnconsumedSessionUpdate,
  type UnconsumedUpdateTally,
} from '../unconsumed-update.js';
import {
  classifyAcpUsage,
  enforceAcpUsageInvariants,
  worseAcpUsageStatus,
  type AcpUsageStatus,
} from '../usage-normalize.js';
import type { AcpClientManagerState } from './internal.js';
import type { AcpRunPromptInput, AcpTokenUsageSource, AcpTurnTokenUsage } from './types.js';

export interface PromptStreamTracker {
  textChunks: string[];
  thinkingChunks: string[];
  toolCalls: string[];
  listener: (notification: SessionNotification) => void;
  finalizeUsage: (response: PromptResponse) => {
    lastUsage?: { used: number; size: number };
    tokenUsage?: AcpTurnTokenUsage;
    tokenUsageSource?: AcpTokenUsageSource;
    tokenUsageStatus?: AcpUsageStatus;
    tokenUsageIssues?: string[];
  };
}

export function createPromptStreamTracker(
  state: AcpClientManagerState,
  entry: WarmSessionEntry,
  input: AcpRunPromptInput,
  touchWatchdog: () => void,
): PromptStreamTracker {
  const textChunks: string[] = [];
  const thinkingChunks: string[] = [];
  const toolCalls: string[] = [];
  const seenToolIds = new Set<string>();
  const fidelityTracker = createToolResultFidelityTracker();
  let lastUsage: { used: number; size: number } | undefined;
  const streamUsageByMessage = new Map<
    string,
    { usage: AcpTurnTokenUsage; status: AcpUsageStatus; issues: string[] }
  >();
  let streamUsageSeq = 0;
  const unconsumedUpdates: UnconsumedUpdateTally = new Map();

  const listener = (notification: SessionNotification) => {
    if (notification.sessionId !== entry.sessionId) return;
    touchWatchdog();
    input.onActivity?.();
    const update = notification.update;
    if (update.sessionUpdate === 'agent_message_chunk') {
      if (update.content.type === 'text') {
        textChunks.push(update.content.text);
        input.onProgress?.(update.content.text);
        input.onUpdate?.({ type: 'text', text: update.content.text });
      } else {
        noteIgnoredChunkContent(unconsumedUpdates, entry.agentId, 'agent_message_chunk', update.content.type);
      }
    } else if (update.sessionUpdate === 'agent_thought_chunk') {
      if (update.content.type === 'text') {
        thinkingChunks.push(update.content.text);
        input.onUpdate?.({ type: 'thinking', text: update.content.text });
      } else {
        noteIgnoredChunkContent(unconsumedUpdates, entry.agentId, 'agent_thought_chunk', update.content.type);
      }
    } else if (update.sessionUpdate === 'tool_call') {
      const label = update.title || update.toolCallId;
      if (!seenToolIds.has(update.toolCallId)) {
        seenToolIds.add(update.toolCallId);
        toolCalls.push(label);
      }
      const metaName = extractAcpToolMetaName((update as { _meta?: unknown })._meta);
      const toolName =
        (typeof update.name === 'string' && update.name ? update.name : undefined) ?? metaName;
      input.onProgress?.(`\n[ACP 工具] ${label}\n`);
      const toolEvent = {
        type: 'tool_call' as const,
        callId: update.toolCallId,
        title: label,
        name: toolName,
        kind: typeof update.kind === 'string' && update.kind ? update.kind : undefined,
        status: typeof update.status === 'string' && update.status ? update.status : 'running',
        rawInput: update.rawInput,
      };
      for (const ev of fidelityTracker.toolCallEvents(toolEvent, update)) input.onUpdate?.(ev);
    } else if (update.sessionUpdate === 'tool_call_update') {
      const label = typeof update.title === 'string' && update.title ? update.title : undefined;
      if (label && !seenToolIds.has(update.toolCallId)) {
        seenToolIds.add(update.toolCallId);
        toolCalls.push(label);
      }
      const metaName = extractAcpToolMetaName((update as { _meta?: unknown })._meta);
      const toolName =
        (typeof update.name === 'string' && update.name ? update.name : undefined) ?? metaName;
      const output = extractToolUpdateOutput(update);
      const updateEvent = {
        type: 'tool_call_update' as const,
        callId: update.toolCallId,
        title: label,
        name: toolName,
        kind: typeof update.kind === 'string' && update.kind ? update.kind : undefined,
        status: typeof update.status === 'string' && update.status ? update.status : undefined,
        ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
        output,
        isError: update.status === 'failed',
      };
      input.onUpdate?.(fidelityTracker.toolCallUpdateEvent(updateEvent, update));
    } else if (update.sessionUpdate === 'usage_update') {
      const rawUsed = (update as { used?: unknown }).used;
      const rawSize = (update as { size?: unknown }).size;
      if (
        typeof rawUsed === 'number' &&
        Number.isFinite(rawUsed) &&
        rawUsed >= 0 &&
        typeof rawSize === 'number' &&
        Number.isFinite(rawSize) &&
        rawSize > 0
      ) {
        lastUsage = { used: Math.round(rawUsed), size: Math.round(rawSize) };
        input.onUpdate?.({ type: 'usage', ...lastUsage });
      }
      const streamedUsage = extractAcpUsageUpdateTokenUsage(update as { _meta?: unknown });
      if (streamedUsage) {
        const key = streamedUsage.messageId ?? `#${++streamUsageSeq}`;
        streamUsageByMessage.set(key, {
          usage: streamedUsage.usage,
          status: streamedUsage.status,
          issues: streamedUsage.issues,
        });
      }
    } else if (update.sessionUpdate === 'config_option_update') {
      const parsed = parseConfigOptions(update.configOptions);
      entry.modelConfigId = parsed.modelConfigId ?? entry.modelConfigId;
      entry.thinkingConfigId = parsed.thinkingConfigId;
      entry.thinkingLevels = parsed.thinkingLevels;
      if (parsed.models.length > 0) entry.models = parsed.models;
      if (parsed.currentModel) entry.appliedModel = parsed.currentModel;
      if (parsed.currentThinkingLevel !== undefined) {
        entry.appliedThinkingLevel = parsed.currentThinkingLevel;
      }
      state.statusCache.syncFromSession(entry.agentId, entry.init, parsed, undefined, undefined, entry.customPath);
    } else if (update.sessionUpdate === 'current_mode_update' && entry.sessionModeState) {
      // Tracked in spawnOptions.onUpdate for Claude ACP sessions.
    } else {
      noteUnconsumedSessionUpdate(unconsumedUpdates, entry.agentId, update, (notice) => {
        input.onUpdate?.(notice);
      });
    }
  };

  const finalizeUsage = (response: PromptResponse) => {
    const promptResult = normalizeAcpPromptTokenUsage(response);
    const hasPromptUsage = promptResult.usage !== undefined;
    const streamEntries = hasPromptUsage ? [] : [...streamUsageByMessage.values()];
    const rawStreamUsage = hasPromptUsage
      ? undefined
      : aggregateAcpTurnTokenUsage(streamEntries.map((item) => item.usage));
    const checkedStream = rawStreamUsage ? enforceAcpUsageInvariants(rawStreamUsage) : undefined;
    const tokenUsage = promptResult.usage ?? checkedStream?.usage;
    const tokenUsageSource: AcpTokenUsageSource | undefined = hasPromptUsage
      ? isPerTurnPromptUsageInit(entry.init)
        ? 'prompt_response_turn'
        : 'prompt_response'
      : checkedStream
        ? 'usage_update'
        : undefined;
    const tokenUsageIssues = hasPromptUsage
      ? promptResult.issues
      : checkedStream
        ? [...new Set([...streamEntries.flatMap((item) => item.issues), ...checkedStream.issues])]
        : undefined;
    const tokenUsageStatus: AcpUsageStatus | undefined = hasPromptUsage
      ? promptResult.status
      : checkedStream
        ? worseAcpUsageStatus(
            streamEntries.reduce<AcpUsageStatus>((acc, item) => worseAcpUsageStatus(acc, item.status), 'complete'),
            classifyAcpUsage(checkedStream.usage, tokenUsageIssues),
          )
        : undefined;
    return { lastUsage, tokenUsage, tokenUsageSource, tokenUsageStatus, tokenUsageIssues };
  };

  return { textChunks, thinkingChunks, toolCalls, listener, finalizeUsage };
}
