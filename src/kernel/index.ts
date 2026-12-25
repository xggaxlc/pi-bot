export { PluginKernel } from './host.js';
export { KernelAcpService, type KernelAcpToolRegistration } from './acp-registry.js';
export {
  KernelClientBundler,
  MAX_CLIENT_BUNDLE_BYTES,
  type CompiledClientBundle,
} from './client-bundler.js';
export { KernelHarnessService, type KernelExtensionRegistration } from './harness-registry.js';
export { KernelHttpService } from './http-registry.js';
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
