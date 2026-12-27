export type AllowedRootMode = 'ro' | 'rw';

export interface AllowedRootEntry {
  id: string;
  path: string;
  mode: AllowedRootMode;
  label?: string;
}

export interface ExternalMcpToolsSettings {
  masterEnabled: boolean;
  allowedRoots: AllowedRootEntry[];
  enabledTools: Record<string, boolean>;
  bashTimeoutSec: number;
}

export type ExternalMcpToolGroupId =
  | 'fs_read'
  | 'fs_write'
  | 'shell'
  | 'remote'
  | 'browser_read'
  | 'browser_write'
  | 'platform';

export interface ExternalMcpToolCatalogItem {
  name: string;
  group: ExternalMcpToolGroupId;
  risk: 'read' | 'write';
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
  requiresRoot?: 'ro' | 'rw';
  annotations: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

export interface ExternalMcpToolGroupMeta {
  id: ExternalMcpToolGroupId;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
}

export interface ExternalMcpToolsStats {
  enabledToolCount: number;
  totalToolCount: number;
  rootCount: number;
  rwRootCount: number;
  active: boolean;
}

export interface ExternalMcpToolsSettingsResponse {
  settings: ExternalMcpToolsSettings;
  groups: ExternalMcpToolGroupMeta[];
  tools: ExternalMcpToolCatalogItem[];
  stats: ExternalMcpToolsStats;
}
