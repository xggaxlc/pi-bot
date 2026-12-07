import type {
  ProviderInput,
  ProviderModelInput,
  ProviderSummary,
  ProviderSummaryModel,
} from '../../../types';
import { isPresetProvider, type PresetProviderMeta } from '../presetProviders';

export interface ModelDraftRow {
  key: string;
  id: string;
  contextWindow: string;
  maxTokens?: string;
  reasoning: boolean;
  vision: boolean;
  cost?: ProviderModelInput['cost'];
  thinkingLevels?: string[];
  thinkingLevelMap?: Record<string, string | null>;
  unknownMetadata?: boolean;
  wasUnknown?: boolean;
}

export const COMMON_APIS = [
  { value: 'openai-completions', label: 'OpenAI Completions (openai-completions)' },
  { value: 'openai-responses', label: 'OpenAI Responses (openai-responses)' },
  { value: 'anthropic-messages', label: 'Anthropic 兼容 (anthropic-messages)' },
  { value: 'google-generative-ai', label: 'Google Gemini 兼容 (google-generative-ai)' },
  { value: 'mistral-conversations', label: 'Mistral 兼容 (mistral-conversations)' },
  { value: 'azure-openai-responses', label: 'Azure OpenAI 兼容 (azure-openai-responses)' },
  { value: 'openai-codex-responses', label: 'OpenAI Codex (openai-codex-responses)' },
  { value: 'google-vertex', label: 'Google Vertex 兼容 (google-vertex)' },
  { value: 'bedrock-converse-stream', label: 'AWS Bedrock (bedrock-converse-stream)' },
  { value: 'pi-messages', label: 'Pi Messages (pi-messages)' },
] as const;

export const CONTEXT_PILLS = [32768, 65536, 131072, 1048576] as const;

export function formatContextPillLabel(tokens: number): string {
  if (tokens >= 1048576) {
    return `${Math.round(tokens / 1048576)}M`;
  }
  if (tokens >= 1000000) {
    return `${Math.round(tokens / 1000000)}M`;
  }
  if (tokens >= 1024) {
    return `${Math.round(tokens / 1024)}k`;
  }
  return `${tokens}`;
}

export function createEmptyModelRow(keyPrefix = 'model'): ModelDraftRow {
  return {
    key:
      keyPrefix === 'default-1'
        ? 'default-1'
        : `${keyPrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    id: '',
    contextWindow: '131072',
    maxTokens: '',
    reasoning: false,
    vision: false,
  };
}

export function modelDraftsFromSummary(models: ProviderSummaryModel[]): ModelDraftRow[] {
  return models.map((m, idx) => ({
    key: `${m.id}-${idx}`,
    id: m.id,
    contextWindow: m.contextWindow ? String(m.contextWindow) : '',
    maxTokens: m.maxTokens ? String(m.maxTokens) : '',
    reasoning: Boolean(m.reasoning),
    vision: Array.isArray(m.input) ? m.input.includes('image') : false,
    ...(m.cost ? { cost: m.cost } : {}),
    thinkingLevels: m.thinkingLevels,
    thinkingLevelMap: m.thinkingLevelMap,
    unknownMetadata: m.catalogMetadata === 'unknown',
    wasUnknown: m.catalogMetadata === 'unknown',
  }));
}

export function modelDraftsFromFetched(
  models: readonly Pick<
    ProviderModelInput,
    'id' | 'contextWindow' | 'maxTokens' | 'reasoning' | 'input' | 'cost' | 'thinkingLevels' | 'thinkingLevelMap'
  >[],
): ModelDraftRow[] {
  const now = Date.now();
  return models.map((m, idx) => ({
    key: `fetched-${m.id}-${idx}-${now}`,
    id: m.id,
    contextWindow: m.contextWindow ? String(m.contextWindow) : '131072',
    maxTokens: m.maxTokens ? String(m.maxTokens) : '',
    reasoning: Boolean(m.reasoning),
    vision: Array.isArray(m.input) ? m.input.includes('image') : false,
    ...(m.cost ? { cost: m.cost } : {}),
    thinkingLevels: m.thinkingLevels,
    thinkingLevelMap: m.thinkingLevelMap,
  }));
}

export type BuildProviderResult =
  | { ok: true; id: string; payload: ProviderInput }
  | { ok: false; error: string };

export function validateAndBuildProviderPayload(params: {
  id: string;
  name: string;
  apiProtocol: string;
  baseUrl: string;
  apiKey: string;
  mode: 'preset' | 'custom';
  models: ModelDraftRow[];
  provider?: ProviderSummary | null;
  selectedPreset: PresetProviderMeta | null;
}): BuildProviderResult {
  const trimmedId = params.id.trim();
  if (!trimmedId) {
    return { ok: false, error: '厂商 ID 不能为空' };
  }

  if (!/^[a-zA-Z0-9_-]+$/.test(trimmedId)) {
    return { ok: false, error: '厂商 ID 只能包含英文字母、数字、下划线与连字符' };
  }

  const isPresetWithoutCustomModels =
    (params.mode === 'preset' && params.models.length === 0) ||
    (isPresetProvider(trimmedId) && (!params.provider || !params.provider.models?.length) && params.models.length === 0);

  let validModels: ProviderModelInput[] | undefined;
  if (!isPresetWithoutCustomModels) {
    validModels = [];
    for (let i = 0; i < params.models.length; i++) {
      const m = params.models[i];
      const modelId = m.id.trim();
      if (!modelId) {
        return { ok: false, error: `第 ${i + 1} 个模型的模型 ID 不能为空` };
      }

      let parsedContext: number | undefined;
      if (m.contextWindow.trim()) {
        const val = Number(m.contextWindow.trim());
        if (!Number.isFinite(val) || val <= 0) {
          return { ok: false, error: `模型「${modelId}」的上下文长度必须为正整数` };
        }
        parsedContext = Math.floor(val);
      }

      const rawMaxTokens = (m.maxTokens ?? '').trim();
      let parsedMaxTokens: number | undefined;
      if (rawMaxTokens) {
        const val = Number(rawMaxTokens);
        if (!Number.isFinite(val) || val <= 0) {
          return { ok: false, error: `模型「${modelId}」的最大输出长度必须为正整数` };
        }
        parsedMaxTokens = Math.floor(val);
      }
      const existingModel = params.provider?.models?.find((pm) => pm.id === modelId);
      const maxTokensPatch =
        parsedMaxTokens !== undefined
          ? { maxTokens: parsedMaxTokens }
          : existingModel?.maxTokens !== undefined
          ? { maxTokens: null }
          : {};

      validModels.push({
        id: modelId,
        name: '',
        contextWindow: parsedContext,
        ...maxTokensPatch,
        reasoning: m.reasoning || undefined,
        input: m.vision ? ['text', 'image'] : ['text'],
        ...(m.cost ? { cost: m.cost } : {}),
        thinkingLevels: m.thinkingLevels && m.thinkingLevels.length > 0 ? m.thinkingLevels : undefined,
        thinkingLevelMap:
          m.thinkingLevelMap && Object.keys(m.thinkingLevelMap).length > 0
            ? m.thinkingLevelMap
            : undefined,
        ...(m.wasUnknown && !m.unknownMetadata ? { catalogMetadata: null } : {}),
      });
    }

    if (params.mode === 'custom' && validModels.length === 0) {
      return { ok: false, error: '自定义厂商必须至少提供一个模型配置' };
    }
  } else if (params.selectedPreset?.defaultModels && params.selectedPreset.defaultModels.length > 0) {
    validModels = params.selectedPreset.defaultModels.map((dm) => ({
      id: dm.id,
      name: dm.name,
      contextWindow: dm.contextWindow,
      reasoning: dm.reasoning,
    }));
  }

  const payload: ProviderInput = {
    name: params.name.trim() || trimmedId,
    api: params.apiProtocol.trim() || params.selectedPreset?.apiProtocol || 'openai-completions',
    baseUrl: params.baseUrl.trim() || undefined,
    models: validModels,
  };

  if (params.apiKey.trim()) {
    payload.apiKey = params.apiKey.trim();
  } else if (params.provider && !params.provider.hasKey) {
    payload.apiKey = null;
  }

  return { ok: true, id: trimmedId, payload };
}
