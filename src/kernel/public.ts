/**
 * Public SDK surface imported by Cordis Kernel Plugins via `'pi-bot/kernel'`.
 *
 * Node 24's module resolve hook (`src/kernel/module-hooks.ts`) maps `'pi-bot/kernel'`
 * directly to this module so plugins living outside the repo get exact singleton instances
 * and full TypeScript types with zero boilerplate.
 */
import type { Context } from 'cordis';
import type { PiBotCoreServices } from './types.js';

export { Context, Service } from 'cordis';
export type { Disposable, Effect, Fiber, FiberState, Inject } from 'cordis';

export {
  CompactionTask,
  GenerationTask,
  LiveDoc,
  ToolTask,
  defineExtension,
  defineTool,
  hook,
  section,
  wrapSection,
  wrapTool,
} from '@earendil-works/pi-durable';
export type { Extension, ToolExecutionResult, ToolRegistration } from '@earendil-works/pi-durable';

export { arr, bool, map, num, obj, oneOf, opt, str, unknown } from '@earendil-works/pi-schema';
export { Hono } from 'hono';

export {
  neutralizeIdentityPrefixes,
  neutralizeProtocolTags,
  neutralizeSkillTags,
  sanitizeXmlAttr,
  wrapExternal,
} from '../security/external-content.js';
export { AppThread } from '../domain/docs.js';
export { conversationIdOf, conversationKey } from '../domain/conversation-id.js';
export { isLocalEnvId, resolveConversationEnvId } from '../runtime/conversation-env.js';
export { isRoutineWorkerSession } from '../runtime/session-kind.js';
export { KERNEL_CHANNEL_ENTRY_KIND } from './services/channel-service.js';
export { OutboundFileError } from './services/uploads-service.js';

export {
  callPlatformMcpTool,
  executeRemoteBash,
  expandToolPath,
  formatEnvListText,
  getBrowserExtToolDefinitions,
  getCodingToolDefinitions,
  isPathInside,
  isProtectedSecretsTarget,
  listPlatformMcpTools,
  listSkillsForExternalMcp,
  readSkillForExternalMcp,
  realpathIfExists,
  resolveCanonicalPath,
  resolveCanonicalPathChecked,
  resolveCanonicalToolPath,
  runBrowserExtTool,
  runCodingTool,
  runLocalBash,
  samePath,
  scanShellPathCandidates,
  type CanonicalPathCheck,
  type CodingToolName,
} from './services/external-mcp-host-tools.js';

export type { AcpAgentInput, AcpAgentStatus, AcpPermissionMode } from '../contracts/acp.js';
export type {
  KernelAcpAgentRuntimeBinding,
  KernelAcpAgentView,
  KernelAcpPromptSectionDescriptor,
  KernelAcpPromptSectionRegistration,
  KernelAcpRemoveAgentInput,
  KernelAcpRemoveAgentResult,
  KernelAcpRunAgentCommandEnvPatch,
  KernelAcpRunAgentCommandInput,
  KernelAcpRunAgentCommandResult,
  KernelAcpToolRegistration,
  KernelAcpUpsertAgentInput,
} from './services/acp-registry.js';
export type {
  ExternalMcpCallOutcome,
  ExternalMcpContentBlock,
  ExternalMcpToolAnnotations,
  ExternalMcpToolCallContext,
  ExternalMcpToolDefinition,
  ExternalMcpToolResult,
  KernelExternalMcpService,
  KernelExternalMcpToolRegistration,
} from './services/external-mcp-registry.js';
export type {
  KernelChannelAdapter,
  KernelChannelDelivery,
  KernelChannelIngestInput,
  KernelChannelIngestResult,
  KernelChannelService,
  KernelEntryKindProjection,
  KernelEntryKindSpec,
  KernelPendingApprovalLike,
  KernelPersistedAcpWakeInput,
  KernelReceiptHandler,
  KernelSubmitNativeInput,
  KernelTurnOutcome,
  KernelWakeSourceHandler,
} from './services/channel-service.js';
export type {
  KernelExtensionRegistration,
} from './services/harness-registry.js';
export type {
  KernelWsConnectionContext,
  KernelWsHandler,
  KernelWsMountOptions,
} from './services/http-registry.js';
export type {
  KernelBotPurgedReason,
  KernelConversationRunEndedInfo,
  KernelLifecycleService,
  KernelRetentionRunResult,
  KernelTrashBotEntry,
} from './services/lifecycle-service.js';
export type {
  KernelMediaMetadata,
  KernelMediaRawEncodeOptions,
  KernelMediaService,
  KernelMediaTranscodeOptions,
  KernelMediaTranscodeResult,
} from './services/media-service.js';
export type {
  ScopedPluginSecrets,
} from './services/secrets-vault.js';
export type {
  KernelToolActivityCategory,
  KernelToolLocale,
  KernelToolMeta,
  KernelToolRisk,
} from './tool-meta.js';
export type {
  KernelPluginHostApi,
  PiBotCoreServices,
} from './types.js';
export type {
  DetectedImageMime,
  KernelOutboundFileResult,
  KernelReadOutboundFileInput,
  KernelUploadsService,
} from './services/uploads-service.js';
export type { ApprovalRequester } from '../contracts/work.js';
export type {
  KernelPluginManifest,
  KernelPluginRegisteredRoute,
  KernelPluginRegisteredTool,
  KernelPluginsListResponse,
  KernelPluginStatus,
  KernelPluginView,
  KernelServiceSummary,
} from '../contracts/kernel-plugins.js';

declare module 'cordis' {
  interface Context extends PiBotCoreServices {}
}

export interface KernelPluginDefinition<TConfig = Record<string, unknown>> {
  name?: string;
  inject?: readonly string[];
  apply(ctx: Context, config: TConfig): unknown;
}

/** Identity helper providing full type inference for Cordis kernel plugins. */
export function defineKernelPlugin<TConfig = Record<string, unknown>>(
  def: KernelPluginDefinition<TConfig>,
): KernelPluginDefinition<TConfig> {
  return def;
}
