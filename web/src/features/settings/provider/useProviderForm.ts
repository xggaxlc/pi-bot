import React, { useEffect, useMemo, useState } from 'react';
import { fetchProviderModels, probeProvider, updateProvider } from '../../../lib/api';
import { useI18n, type LocalizedText } from '../../../lib/i18n';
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
  const { t, locale } = useI18n();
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

  const [error, setError] = useState<LocalizedText | null>(null);
  const [saving, setSaving] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<ProviderProbeResult | null>(null);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchError, setFetchError] = useState<LocalizedText | null>(null);
  const [fetchSuccess, setFetchSuccess] = useState<LocalizedText | null>(null);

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
      setName(t('prov.form.customDefaultName'));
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
    setName(safeName || t('prov.form.customDefaultName'));
    setApiProtocol('openai-completions');
    setBaseUrl('');
    setApiKey('');
    setProbeResult(null);
    setError(null);
    setModels([createEmptyModelRow('default-1')]);
  };

  const filteredPresets = useMemo(
    () => searchPresets(searchQuery, { apiKeyOnly: true }),
    [searchQuery, presetsRev, locale],
  );
  const localizedSelectedPreset = selectedPreset
    ? (findPresetById(selectedPreset.id) ?? selectedPreset)
    : null;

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
      setFetchError({ key: 'prov.form.errNeedBaseUrl' });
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
        setFetchError(res.error || { key: 'prov.form.fetchFail' });
        return;
      }

      if (!res.models || res.models.length === 0) {
        setFetchError({ key: 'prov.form.fetchEmpty' });
        return;
      }

      const imported = modelDraftsFromFetched(res.models);
      setModels(imported);
      setFetchSuccess({ key: 'prov.form.fetchOk', params: { count: imported.length } });
      setTimeout(() => setFetchSuccess(null), 4000);
    } catch (err) {
      setFetchError(err instanceof Error ? err.message : { key: 'prov.form.fetchErr' });
    } finally {
      setFetchingModels(false);
    }
  };

  const handleProbe = async () => {
    const targetId = id.trim();
    if (!targetId) {
      setError({ key: 'prov.form.errNeedIdProbe' });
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
        setError(res.error || t('prov.form.connFailHttp', { status: res.status }));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg || t('prov.form.probeFail'));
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
      setError(err instanceof Error ? err.message : t('prov.form.saveFail'));
    } finally {
      setSaving(false);
    }
  };

  return {
    isCreate,
    mode,
    searchQuery,
    setSearchQuery,
    selectedPreset: localizedSelectedPreset,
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
