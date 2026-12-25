import type { KernelPluginSlotCatalogEntry } from '../contracts/kernel-plugins.js';

/**
 * Authoritative catalog of the 8 core frontend UI slots exported by `web/src/plugins/slotRegistry.ts`.
 */
export const KERNEL_UI_SLOT_CATALOG: readonly KernelPluginSlotCatalogEntry[] = Object.freeze([
  {
    name: 'entry.renderer',
    shape: 'keyed',
    description: 'Mounted in ChatEntryRow to render custom chat transcript entry kinds (keyed by entry.kind).',
    props: '{ entry: ThreadEntry; activeBot: BotConfig | null; allBots: BotConfig[] }',
  },
  {
    name: 'inspector.section',
    shape: 'list',
    description: 'Mounted in RightTaskPanel inspector sidebar as ordered collapsible/panel sections.',
    props: '{ activeBot: BotConfig | null; conversationId?: string | null }',
  },
  {
    name: 'sidebar.section',
    shape: 'list',
    description: 'Mounted in Sidebar navigation area as ordered custom sections.',
    props: '{ activeBot: BotConfig | null; bots: BotConfig[] }',
  },
  {
    name: 'chat.overlay',
    shape: 'list',
    description: 'Mounted in App main chat workspace for floating overlays, banners, or toolbars.',
    props: '{ activeBot: BotConfig | null; conversationId?: string | null }',
  },
  {
    name: 'bot.settings.tab',
    shape: 'keyed',
    description: 'Mounted in EditBotModal as extra bot configuration tabs (keyed by tab id; meta: { id, label, shortLabel? }).',
    props: '{ bot: BotConfig | null }',
  },
  {
    name: 'app.settings.tab',
    shape: 'keyed',
    description: 'Mounted in SettingsModal as extra app-wide settings tabs (keyed by tab id; meta: { id, label }).',
    props: '{ activeBot: BotConfig | null; bots: BotConfig[] }',
  },
  {
    name: 'runtime.metrics',
    shape: 'list',
    description: 'Mounted in RuntimeSection for live performance/runtime metric cards (meta: { summarize?, hasContent? }).',
    props: '{ liveState: LiveStateView | null; botId: string | null; isAcpBot: boolean }',
  },
  {
    name: 'message.footer',
    shape: 'list',
    description: 'Mounted in MessageBubbleRow below assistant replies for per-turn badges/metadata (meta: { hasContent? }).',
    props: '{ entry: ThreadEntry; botId: string | null; telemetry?: EntryTelemetry }',
  },
]);
