export interface ProviderModelInput {
  id: string;
  name?: string | null;
  contextWindow?: number;
  maxTokens?: number | null;
  reasoning?: boolean;
  input?: ('text' | 'image')[];
  cost?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
  compat?: Record<string, unknown>;
  thinkingLevels?: string[];
  thinkingLevelMap?: Record<string, string | null>;
  [key: string]: unknown;
}

export interface ProviderInput {
  name?: string;
  api?: string;
  baseUrl?: string;
  apiKey?: string | null;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  models?: ProviderModelInput[];
  [key: string]: unknown;
}

export interface ModelCostConfig {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ProviderSummaryModel {
  catalogMetadata?: 'unknown';
  id: string;
  name: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: ('text' | 'image')[];
  cost?: ModelCostConfig;
  thinkingLevels?: string[];
  thinkingLevelMap?: Record<string, string | null>;
}

export interface ProviderSummary {
  id: string;
  name: string;
  api?: string;
  baseUrl?: string;
  hasKey: boolean;
  apiKeyEnv?: string;
  apiKeyMask?: string;
  headers?: Record<string, string>;
  models: ProviderSummaryModel[];
}

export interface ModelsJsonFile {
  $schema?: string;
  providers?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

export interface ProviderProbeInput {
  baseUrl?: string;
  apiKey?: string;
  api?: string;
  headers?: Record<string, string>;
}

export interface ProbeResult {
  ok: boolean;
  status: number;
  error?: string;
}

export type ProviderProbeResult = ProbeResult;

export interface FetchedModel {
  id: string;
  name: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning: boolean;
  input?: ('text' | 'image')[];
  cost?: ModelCostConfig;
  thinkingLevels?: string[];
  thinkingLevelMap?: Record<string, string | null>;
}

export interface FetchModelsInput extends ProviderProbeInput {
  providerId?: string;
  api?: string;
}

export interface FetchModelsResult {
  ok: boolean;
  models?: FetchedModel[];
  error?: string;
}

export interface BuiltinProviderPreset {
  id: string;
  name?: string;
  apiProtocol: string;
  defaultBaseUrl?: string;
  envKeyHint?: string;
  modelCount: number;
  supportsApiKey?: boolean;
  supportsOAuth?: boolean;
  isSubscription?: boolean;
}

export interface SyncCatalogResult {
  ok: boolean;
  modelCount: number;
}
