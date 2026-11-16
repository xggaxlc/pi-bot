/**
 * Frontend shared DTO barrel — re-exported from `src/contracts/*` (single source of truth).
 */
export type {
  ApprovalMode,
  ApprovalRequest,
  BackupStatusPayload,
  BoardTask,
  BootstrapData,
  BotAvatar,
  BotConfig,
  BotGroup,
  BotSettingsPayload,
  BotShape,
  BotTemplate,
  BotTemplateDetail,
  BotTemplateSummary,
  BuiltinProviderPreset,
  Capability,
  CompactionFailureView,
  CompactionPolicy,
  CompactionView,
  Decision,
  EnvironmentHostKeyChallenge,
  EnvironmentHostKeyRecord,
  EnvironmentProbeResult,
  EnvironmentScanResult,
  FetchedModel,
  FetchModelsInput,
  FetchModelsResult,
  GlobalChange,
  HistoryPage,
  HostKeyFingerprint,
  InFlightKind,
  LiveNestedToolProgress,
  LiveStateView,
  McpConfigFile,
  McpHttpServerConfig,
  McpServerConfig,
  McpServerInput,
  McpServerStatus,
  McpStdioServerConfig,
  McpToolDetails,
  MemoryEntryMeta,
  ModelInfo,
  ModelRef,
  ModelsJsonFile,
  ParsedMemoryEntry,
  PluginOverride,
  ProbeResult,
  PromptPreviewView,
  ProviderInput,
  ProviderModelInput,
  ProviderProbeInput,
  ProviderProbeResult,
  ProviderSummary,
  ProviderSummaryModel,
  QueuedSubmission,
  RemoteEnvironment,
  RemoteEnvironmentConfig,
  RemoteEnvironmentInput,
  ScheduleDeliver,
  ScheduleDraft,
  ScheduledContext,
  ScheduledDelivery,
  ScheduledRunSkipReason,
  ScheduledRunStatus,
  ScheduledTask,
  ScheduledTaskRun,
  ScheduleKind,
  ScheduleSpec,
  SecretMeta,
  SecretRequestRecord,
  SecretRequestStatus,
  SecretRequestView,
  SecurityOverride,
  SecurityPayload,
  SecurityPolicy,
  SecurityPreset,
  SendMode,
  SettingSource,
  SettingsGroup,
  SettingSpec,
  SettingsPayload,
  SettingValue,
  SkillCatalog,
  SkillEntry,
  SshConfigHost,
  SshConfigResponse,
  StaleRunningItem,
  StaleRunningReason,
  StaleRunningReport,
  StaleWorkItem,
  StaleWorkKind,
  StaleWorkReport,
  SubagentRun,
  SystemVersionInfo,
  TaskStatus,
  ThinkingLevel,
  ThreadAttachment,
  ThreadEntry,
  ThreadNestedCall,
  ThreadKind,
  TodoItemStatus,
  TodoItemView,
  Topic,
  TopicsPayload,
  TrashEntryPayload,
  TrashPayload,
  UpdateCheckResult,
  UpgradeInFlightItem,
  UpgradeResult,
  UpgradeStatusResponse,
  UploadsUsagePayload,
  WorkDecision,
  WorkDecisionAnswer,
  WorkDecisionClosedReason,
  WorkDecisionOption,
  WorkDecisionQuestion,
  WorkDecisionQuestionAnswer,
  WorkProgressKind,
  WorkspaceConfig,
} from '../../../src/contracts/index.js';

export type {
  DesktopDependencyItem,
  DesktopPlatformKind,
  DesktopQualityMode,
  DesktopSetupProgress,
  DesktopStartResult,
  DesktopStatus,
} from '../../../src/contracts/desktop.js';

export interface PluginSelection {
  scope: 'global' | 'selected' | 'off';
  bots?: string[];
  deny?: string[];
  config?: Record<string, unknown>;
}

export type PluginsFile = Record<string, PluginSelection>;

export interface MarkBotReadResult {
  ok: boolean;
  botId: string;
  readSeq: number;
  updatedAt: number;
}

export interface ReadWatermarkEvent {
  botId: string;
  readSeq: number;
  updatedAt: number;
}
