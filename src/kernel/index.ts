export { PluginKernel } from './host.js';
export {
  DEFAULT_KERNEL_DISPOSE_TIMEOUT_MS,
  DEFAULT_KERNEL_LOAD_TIMEOUT_MS,
} from './lifecycle-guard.js';
export {
  KernelAcpService,
  type KernelAcpAgentRuntimeBinding,
  type KernelAcpAgentView,
  type KernelAcpRemoveAgentInput,
  type KernelAcpRemoveAgentResult,
  type KernelAcpRunAgentCommandEnvPatch,
  type KernelAcpRunAgentCommandInput,
  type KernelAcpRunAgentCommandResult,
  type KernelAcpToolRegistration,
  type KernelAcpUpsertAgentInput,
} from './acp-registry.js';
export {
  KernelExternalMcpService,
  type ExternalMcpCallOutcome,
  type ExternalMcpContentBlock,
  type ExternalMcpToolAnnotations,
  type ExternalMcpToolCallContext,
  type ExternalMcpToolDefinition,
  type ExternalMcpToolResult,
  type KernelExternalMcpToolRegistration,
} from './external-mcp-registry.js';
export {
  KERNEL_CHANNEL_ENTRY_KIND,
  KernelChannelService,
  type KernelChannelAdapter,
  type KernelChannelAdapterInfo,
  type KernelChannelAcpSendInput,
  type KernelChannelDelivery,
  type KernelChannelDeliveryResult,
  type KernelChannelIngestInput,
  type KernelChannelIngestResult,
  type KernelChannelMessageEntryData,
  type KernelChannelNativeSendInput,
  type KernelChannelRuntimeDeps,
} from './channel-service.js';
export {
  KernelClientBundler,
  MAX_CLIENT_BUNDLE_BYTES,
  type CompiledClientBundle,
} from './client-bundler.js';
export {
  KERNEL_UI_SLOT_CATALOG,
  KernelPluginCreatorService,
  type KernelPluginCreatorOptions,
} from './creator.js';
export { KernelHarnessService, type KernelExtensionRegistration } from './harness-registry.js';
export {
  KernelHttpService,
  type KernelWsAttachOptions,
  type KernelWsConnectionContext,
  type KernelWsGuardResult,
  type KernelWsHandler,
  type KernelWsMountOptions,
  type KernelWsUpgradeServerLike,
  type KernelWsUpgradeVerifier,
} from './http-registry.js';
export {
  KernelMediaService,
  type KernelMediaMetadata,
  type KernelMediaRawEncodeOptions,
  type KernelMediaTranscodeOptions,
  type KernelMediaTranscodeResult,
} from './media-service.js';
export { KernelSecretsService, type ScopedPluginSecrets } from './secrets-vault.js';
export { KernelStorageService } from './storage-service.js';
export { builtinKernelPluginsDir, validateKernelPluginManifest } from './manifest.js';
export { getKernelSingletonSpecifiers, installKernelModuleHooks } from './module-hooks.js';
export type {
  CoreServicesBinding,
  KernelPluginHostApi,
  KernelPluginOptions,
  PiBotCoreServices,
} from './types.js';
