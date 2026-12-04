import React, { useEffect, useMemo, useState } from 'react';
import { fetchProviderModels, probeProvider, updateProvider } from '../../../lib/api';
import type { ProviderProbeResult, ProviderSummary } from '../../../types';
import {
  PRESET_PROVIDERS,
  type PresetProviderMeta,
  findPresetById,
  searchPresets,
  useBuiltinPresetsLoaded,
} from '../presetProviders';
import {
  type ModelDraftRow,
  createEmptyModelRow,
  modelDraftsFromFetched,
  modelDraftsFromSummary,
  validateAndBuildProviderPayload,
} from './providerFormHelpers';

interface UseProviderFormParams {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  provider?: ProviderSummary | null;
  onSaved: (savedProvider: ProviderSummary) => void | Promise<void>;
}

export function useProviderForm({
  open,
  onOpenChange,
  provider,
  onSaved,
}: UseProviderFormParams) {
  const isCreate = !provider;
  const presetsRev = useBuiltinPresetsLoaded();

  const [mode, setMode] = useState<'preset' | 'custom'>('preset');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedPreset, setSelectedPreset] = useState<PresetProviderMeta | null>(
    () => findPresetById('deepseek') || PRESET_PROVIDERS[0],
  );

  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [apiProtocol, setApiProtocol] = useState('openai-completions');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [showApiKey, setShowApiKey] = useState(false);
  const [showAdvancedUrl, setShowAdvancedUrl] = useState(false);
  const [models, setModels] = useState<ModelDraftRow[]>([]);

  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<ProviderProbeResult | null>(null);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [fetchSuccess, setFetchSuccess] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setError(null);
      setProbeResult(null);
      setProbing(false);
      setSearchQuery('');
      setShowApiKey(false);
      setShowAdvancedUrl(false);
      setFetchingModels(false);
      setFetchError(null);
      setFetchSuccess(null);
      return;
    }

    if (provider) {
      const preset = findPresetById(provider.id);
      if (preset && !preset.isCustom) {
        setMode('preset');
        setSelectedPreset(preset);
      } else {
        setMode('custom');
        setSelectedPreset(null);
      }

      setId(provider.id);
      setName(provider.name || '');
      setApiProtocol(provider.api || preset?.apiProtocol || 'openai-completions');
      setBaseUrl(provider.baseUrl || '');
      setApiKey('');
      setShowApiKey(false);
      setShowAdvancedUrl(Boolean(provider.baseUrl));
      setError(null);
      setProbeResult(null);
      setFetchingModels(false);
      setFetchError(null);
      setFetchSuccess(null);
      setModels(provider.models?.length ? modelDraftsFromSummary(provider.models) : []);
    } else {
      setMode('preset');
      const defaultPreset = findPresetById('deepseek') || PRESET_PROVIDERS[0];
      setSelectedPreset(defaultPreset);
      setId(defaultPreset.id);
      setName(defaultPreset.name);
      setApiProtocol(defaultPreset.apiProtocol || 'openai-completions');
      setBaseUrl('');
      setApiKey('');
      setShowApiKey(false);
      setShowAdvancedUrl(false);
      setSearchQuery('');
      setError(null);
      setProbeResult(null);
      setFetchingModels(false);
      setFetchError(null);
      setFetchSuccess(null);
      setModels([]);
    }
  }, [open, provider]);

  useEffect(() => {
    if (!open || !provider || presetsRev === 0) return;
    const preset = findPresetById(provider.id);
    if (preset && !preset.isCustom) {
      setMode('preset');
      setSelectedPreset(preset);
    }
  }, [open, provider, presetsRev]);

  const handleSelectPreset = (preset: PresetProviderMeta) => {
    if (preset.isCustom) {
      setMode('custom');
      setId('');
      setName('自定义端点');
      setApiProtocol('openai-completions');
      setBaseUrl('');
      setApiKey('');
      setProbeResult(null);
      setError(null);
      setModels([createEmptyModelRow('default-1')]);
      return;
    }

    setSelectedPreset(preset);
    setId(preset.id);
    setName(preset.name);
    setApiProtocol(preset.apiProtocol || 'openai-completions');
    setBaseUrl('');
    setApiKey('');
    setShowAdvancedUrl(false);
    setModels([]);
    setProbeResult(null);
    setError(null);
  };

  const handleSwitchToPreset = () => {
    setMode('preset');
    const target = selectedPreset ?? findPresetById('deepseek') ?? PRESET_PROVIDERS[0];
    handleSelectPreset(target);
  };

  const handleSwitchToCustom = (initialName?: string) => {
    setMode('custom');
    const safeName = (initialName || searchQuery || '').trim();
    const generatedId = safeName
      ? safeName.toLowerCase().replace(/[^a-z0-9_-]/g, '')
      : '';
    setId(generatedId);
    setName(safeName || '自定义端点');
    setApiProtocol('openai-completions');
    setBaseUrl('');
    setApiKey('');
    setProbeResult(null);
    setError(null);
    setModels([createEmptyModelRow('default-1')]);
  };

  const filteredPresets = useMemo(
    () => searchPresets(searchQuery, { apiKeyOnly: true }),
    [searchQuery, presetsRev],
  );

  const handleQuickTemplate = (tpl: { id: string; name: string; api: string; baseUrl: string }) => {
    setId(tpl.id);
    setName(tpl.name);
    setApiProtocol(tpl.api);
    setBaseUrl(tpl.baseUrl);
    setProbeResult(null);
    setError(null);
  };

  const handleAddModel = () => {
    setModels((prev) => [...prev, createEmptyModelRow()]);
  };

  const handleRemoveModel = (index: number) => {
    setModels((prev) => {
      if (prev.length <= 1) return prev;
      return prev.filter((_, i) => i !== index);
    });
  };

  const handleModelChange = <K extends keyof ModelDraftRow>(
    index: number,
    field: K,
    value: ModelDraftRow[K],
  ) => {
    setModels((prev) => {
      const copy = [...prev];
      const next = { ...copy[index], [field]: value };
      if (field === 'contextWindow' || field === 'maxTokens' || field === 'reasoning' || field === 'vision') {
        next.unknownMetadata = false;
      }
      copy[index] = next;
      return copy;
    });
  };

  const handleFetchModelsFromApi = async () => {
    const targetBase = baseUrl.trim();
    if (!targetBase && !id.trim()) {
      setFetchError('请先填写 Base URL 端点地址');
      return;
    }
    setFetchingModels(true);
    setFetchError(null);
    setFetchSuccess(null);
    try {
      const res = await fetchProviderModels({
        providerId: id.trim() || undefined,
        baseUrl: targetBase || undefined,
        apiKey: apiKey.trim() || undefined,
        api: apiProtocol || undefined,
      });

      if (!res.ok) {
        setFetchError(res.error || '从接口拉取模型失败');
        return;
      }

      if (!res.models || res.models.length === 0) {
        setFetchError('接口响应成功，但未解析到可用模型');
        return;
      }

      const imported = modelDraftsFromFetched(res.models);
      setModels(imported);
      setFetchSuccess(`已成功从接口同步导入 ${imported.length} 个模型`);
      setTimeout(() => setFetchSuccess(null), 4000);
    } catch (err) {
      setFetchError(err instanceof Error ? err.message : '拉取模型异常');
    } finally {
      setFetchingModels(false);
    }
  };

  const handleProbe = async () => {
    const targetId = id.trim();
    if (!targetId) {
      setError('请先选择或输入厂商 ID 再测试连接');
      return;
    }

    setProbing(true);
    setProbeResult(null);
    setError(null);

    try {
      const draftPayload: { api?: string; apiKey?: string; baseUrl?: string } = {};
      if (apiProtocol.trim()) {
        draftPayload.api = apiProtocol.trim();
      }
      if (apiKey.trim()) {
        draftPayload.apiKey = apiKey.trim();
      }
      if (baseUrl.trim()) {
        draftPayload.baseUrl = baseUrl.trim();
      }

      const res = await probeProvider(targetId, draftPayload);
      setProbeResult(res);
      if (!res.ok) {
        setError(res.error || `连接失败 (HTTP ${res.status})`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg || '测试连接失败');
      setProbeResult({ ok: false, status: 0, error: msg });
    } finally {
      setProbing(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;

    const built = validateAndBuildProviderPayload({
      id,
      name,
      apiProtocol,
      baseUrl,
      apiKey,
      mode,
      models,
      provider,
      selectedPreset,
    });
    if (!built.ok) {
      setError(built.error);
      return;
    }

    setSaving(true);
    setError(null);

    try {
      const updated = await updateProvider(built.id, built.payload);
      await onSaved(updated);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存厂商配置失败');
    } finally {
      setSaving(false);
    }
  };

  return {
    isCreate,
    mode,
    searchQuery,
    setSearchQuery,
    selectedPreset,
    filteredPresets,
    id,
    setId,
    name,
    setName,
    apiProtocol,
    setApiProtocol,
    baseUrl,
    setBaseUrl,
    apiKey,
    setApiKey,
    showApiKey,
    setShowApiKey,
    showAdvancedUrl,
    setShowAdvancedUrl,
    models,
    error,
    saving,
    probing,
    probeResult,
    fetchingModels,
    fetchError,
    fetchSuccess,
    handleSelectPreset,
    handleSwitchToPreset,
    handleSwitchToCustom,
    handleQuickTemplate,
    handleAddModel,
    handleRemoveModel,
    handleModelChange,
    handleFetchModelsFromApi,
    handleProbe,
    handleSubmit,
  };
}
