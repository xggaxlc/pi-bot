/**
 * `pi-bot/client` 共享模块的具名导出清单（单一事实来源）。
 *
 * 以下位置必须与这里保持一致：
 * - `src/kernel/client-bundler.ts`：`buildSharedShim('pi-bot/client', ...)` 生成共享 shim 的导出；
 * - `web/src/plugins/platformModules.ts`：`PiBotClientSdk` 与 `createPlatformModules()` 的运行时对象；
 * - `kernel-plugins/types/pi-bot-client.d.ts`：内核插件客户端类型桥的 ambient 声明；
 * - `skills/plugin-author/references/kernel-plugins.md` 第 3 节的导出名单。
 *
 * 纯常量契约模块（无 import、无运行时依赖），可同时被服务端与 `web/src` 引用。
 */
export const PI_BOT_CLIENT_EXPORTS = [
  'slots',
  'panels',
  'commands',
  'api',
  'useSlice',
  'useI18n',
  'createPluginI18n',
  'Button',
  'Switch',
  'Select',
  'ErrorBoundary',
  'Hint',
  'SegmentedControl',
  'cn',
  'copyText',
  'usePresence',
  'defineClientPlugin',
  'Surface',
  'ConfirmDialog',
  'AttachmentList',
  'CollapsibleTextBubble',
  'EntryTimestamp',
  'resolveSafeHttpUrl',
  'QrCode',
  'ExternalMcpSection',
  'toolLabels',
  'theme',
  'motion',
  'AnimatePresence',
  'useReducedMotion',
  'LayoutGroup',
] as const;

export type PiBotClientExport = (typeof PI_BOT_CLIENT_EXPORTS)[number];

/**
 * Error identity thrown by generated shared-module shims when the open host page
 * is older than a newly bundled plugin and lacks `globalThis.__PI_BOT_MODULES__`
 * entries or required named exports (e.g. after an upgrade before page refresh).
 */
export const STALE_HOST_SHARED_MODULE_ERROR_CODE = 'STALE_HOST_SHARED_MODULE';
export const STALE_HOST_SHARED_MODULE_ERROR_NAME = 'StaleHostSharedModuleError';
