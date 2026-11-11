import React, { useEffect, useMemo, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  Eye,
  EyeOff,
  Loader2,
  Pencil,
  Plus,
  Radio,
  Search,
  Server,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { fetchProviderModels, probeProvider, updateProvider } from '../../lib/api';
import type {
  ProviderInput,
  ProviderModelInput,
  ProviderProbeResult,
  ProviderSummary,
} from '../../types';
import {
  PRESET_PROVIDERS,
  PresetProviderMeta,
  findPresetById,
  isPresetProvider,
  searchPresets,
} from './presetProviders';

interface EditProviderModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  provider?: ProviderSummary | null;
  onSaved: (savedProvider: ProviderSummary) => void | Promise<void>;
}

interface ModelDraftRow {
  key: string;
  id: string;
  name: string;
  contextWindow: string;
  reasoning: boolean;
  vision: boolean;
  thinkingLevels?: string[];
  thinkingLevelMap?: Record<string, string | null>;
}

const COMMON_APIS = [
  { value: 'openai-completions', label: 'OpenAI 兼容 (openai-completions)' },
  { value: 'anthropic-messages', label: 'Anthropic 兼容 (anthropic-messages)' },
  { value: 'google-generative-ai', label: 'Google Gemini 兼容 (google-generative-ai)' },
  { value: 'mistral-conversations', label: 'Mistral 兼容 (mistral-conversations)' },
  { value: 'azure-openai-responses', label: 'Azure OpenAI 兼容 (azure-openai-responses)' },
  { value: 'google-vertex', label: 'Google Vertex 兼容 (google-vertex)' },
];

const CONTEXT_PILLS = [32768, 65536, 131072, 1048576];

function formatContextPillLabel(tokens: number): string {
  if (tokens >= 1048576) {
    const m = Math.round(tokens / 1048576);
    return `${m}M`;
  }
  if (tokens >= 1000000) {
    return `${Math.round(tokens / 1000000)}M`;
  }
  if (tokens >= 1024) {
    const k = Math.round(tokens / 1024);
    return `${k}k`;
  }
  return `${tokens}`;
}

export const EditProviderModal: React.FC<EditProviderModalProps> = ({
  open,
  onOpenChange,
  provider,
  onSaved,
}) => {
  const isCreate = !provider;

  // 模式：'preset'（预设官方厂商）或 'custom'（自定义/Ollama）
  const [mode, setMode] = useState<'preset' | 'custom'>('preset');

  // 搜索关键字
  const [searchQuery, setSearchQuery] = useState('');

  // 预设模式下当前选中的预设元数据（新建时默认选 DeepSeek）
  const [selectedPreset, setSelectedPreset] = useState<PresetProviderMeta | null>(() =>
    findPresetById('deepseek') || PRESET_PROVIDERS[0]
  );

  // 表单状态
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [apiProtocol, setApiProtocol] = useState('openai-completions');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [showApiKey, setShowApiKey] = useState(false);
  const [showAdvancedUrl, setShowAdvancedUrl] = useState(false);
  const [models, setModels] = useState<ModelDraftRow[]>([]);

  // 状态反馈
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<ProviderProbeResult | null>(null);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [fetchSuccess, setFetchSuccess] = useState<string | null>(null);

  // 当弹窗打开或 provider 变化时初始化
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
      // 编辑模式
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
      setApiProtocol(provider.api || (preset?.apiProtocol || 'openai-completions'));
      setBaseUrl(provider.baseUrl || '');
      setApiKey('');
      setShowApiKey(false);
      setShowAdvancedUrl(Boolean(provider.baseUrl));
      setError(null);
      setProbeResult(null);
      setFetchingModels(false);
      setFetchError(null);
      setFetchSuccess(null);

      if (provider.models && provider.models.length > 0) {
        setModels(
          provider.models.map((m, idx) => ({
            key: `${m.id}-${idx}`,
            id: m.id,
            name: m.name || '',
            contextWindow: m.contextWindow ? String(m.contextWindow) : '',
            reasoning: Boolean(m.reasoning),
            vision: Array.isArray(m.input) ? m.input.includes('image') : false,
            thinkingLevels: m.thinkingLevels,
            thinkingLevelMap: m.thinkingLevelMap,
          })),
        );
      } else {
        setModels([]);
      }
    } else {
      // 新建模式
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

  // 当在新建预设模式下切换预设时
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
      setModels([
        {
          key: 'default-1',
          id: '',
          name: '',
          contextWindow: '131072',
          reasoning: false,
          vision: false,
        },
      ]);
      return;
    }

    setSelectedPreset(preset);
    setId(preset.id);
    setName(preset.name);
    setApiProtocol(preset.apiProtocol || 'openai-completions');
    setBaseUrl('');
    setApiKey('');
    setShowAdvancedUrl(false);
    setProbeResult(null);
    setError(null);
  };

  // 切换到自定义端点模式（支持携带搜索内容）
  const handleSwitchToCustom = (initialName?: string) => {
    setMode('custom');
    const safeName = (initialName || searchQuery || '').trim();
    const generatedId = safeName
      ? safeName.toLowerCase().replace(/[^a-z0-9_\-]/g, '')
      : '';
    setId(generatedId);
    setName(safeName ? `${safeName}` : '自定义端点');
    setApiProtocol('openai-completions');
    setBaseUrl('');
    setApiKey('');
    setProbeResult(null);
    setError(null);
    setModels([
      {
        key: 'default-1',
        id: '',
        name: '',
        contextWindow: '131072',
        reasoning: false,
        vision: false,
      },
    ]);
  };

  // 过滤预设厂商列表
  const filteredPresets = useMemo(() => {
    return searchPresets(searchQuery);
  }, [searchQuery]);

  // 动态模型增删改
  const handleAddModel = () => {
    setModels((prev) => [
      ...prev,
      {
        key: `model-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        id: '',
        name: '',
        contextWindow: '131072',
        reasoning: false,
        vision: false,
      },
    ]);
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
      copy[index] = { ...copy[index], [field]: value };
      return copy;
    });
  };

  // 从远端接口拉取模型列表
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

      const imported: ModelDraftRow[] = res.models.map((m, idx) => ({
        key: `fetched-${m.id}-${idx}-${Date.now()}`,
        id: m.id,
        name: m.name || m.id,
        contextWindow: m.contextWindow ? String(m.contextWindow) : '131072',
        reasoning: Boolean(m.reasoning),
        vision: Array.isArray(m.input) ? m.input.includes('image') : false,
        thinkingLevels: m.thinkingLevels,
        thinkingLevelMap: m.thinkingLevelMap,
      }));

      setModels(imported);
      setFetchSuccess(`已成功从接口同步导入 ${imported.length} 个模型`);
      setTimeout(() => setFetchSuccess(null), 4000);
    } catch (err: any) {
      setFetchError(err?.message || '拉取模型异常');
    } finally {
      setFetchingModels(false);
    }
  };

  // 探测连接握手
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
      const draftPayload: { apiKey?: string; baseUrl?: string } = {};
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

  // 表单提交保存
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;

    const trimmedId = id.trim();
    if (!trimmedId) {
      setError('厂商 ID 不能为空');
      return;
    }

    if (!/^[a-zA-Z0-9_\-]+$/.test(trimmedId)) {
      setError('厂商 ID 只能包含英文字母、数字、下划线与连字符');
      return;
    }

    const isPreset = mode === 'preset' || (isPresetProvider(trimmedId) && (!provider || !provider.models?.length));

    // 自定义模式下校验模型配置
    let validModels: ProviderModelInput[] | undefined;
    if (!isPreset) {
      validModels = [];
      for (let i = 0; i < models.length; i++) {
        const m = models[i];
        const modelId = m.id.trim();
        if (!modelId) {
          setError(`第 ${i + 1} 个模型的模型 ID 不能为空`);
          return;
        }

        let parsedContext: number | undefined;
        if (m.contextWindow.trim()) {
          const val = Number(m.contextWindow.trim());
          if (!Number.isFinite(val) || val <= 0) {
            setError(`模型「${modelId}」的上下文长度必须为正整数`);
            return;
          }
          parsedContext = Math.floor(val);
        }

        validModels.push({
          id: modelId,
          name: m.name.trim() || undefined,
          contextWindow: parsedContext,
          reasoning: m.reasoning || undefined,
          input: m.vision ? ['text', 'image'] : ['text'],
          thinkingLevels: m.thinkingLevels && m.thinkingLevels.length > 0 ? m.thinkingLevels : undefined,
          thinkingLevelMap: m.thinkingLevelMap && Object.keys(m.thinkingLevelMap).length > 0 ? m.thinkingLevelMap : undefined,
        });
      }

      if (validModels.length === 0) {
        setError('自定义厂商必须至少提供一个模型配置');
        return;
      }
    } else if (selectedPreset?.defaultModels && selectedPreset.defaultModels.length > 0) {
      // 预设厂商自带常用默认模型时随同保存
      validModels = selectedPreset.defaultModels.map((dm) => ({
        id: dm.id,
        name: dm.name,
        contextWindow: dm.contextWindow,
        reasoning: dm.reasoning,
      }));
    }

    setSaving(true);
    setError(null);

    const payload: ProviderInput = {
      name: name.trim() || trimmedId,
      api: apiProtocol.trim() || (selectedPreset?.apiProtocol || 'openai-completions'),
      baseUrl: baseUrl.trim() || undefined,
      models: validModels,
    };

    if (apiKey.trim()) {
      payload.apiKey = apiKey.trim();
    } else if (provider && !provider.hasKey) {
      payload.apiKey = null;
    }

    try {
      const updated = await updateProvider(trimmedId, payload);
      await onSaved(updated);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存厂商配置失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 animate-in fade-in" />
        <Dialog.Content
          className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[95vw] sm:w-[90vw] max-w-[620px] max-h-[90vh] max-h-[90dvh] bg-white rounded-2xl shadow-2xl z-50 flex flex-col overflow-hidden border border-zinc-200/90 outline-none overscroll-contain text-xs"
          aria-describedby="edit-provider-description"
        >
          {/* Header */}
          <div className="flex items-center justify-between px-4 sm:px-5 py-3.5 border-b border-zinc-100 flex-shrink-0">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-zinc-100 flex items-center justify-center text-zinc-700">
                {isCreate ? <Plus className="w-4 h-4" /> : <Pencil className="w-4 h-4" />}
              </div>
              <div>
                <Dialog.Title className="text-sm font-semibold text-zinc-900 tracking-tight leading-none">
                  {isCreate ? '添加模型厂商' : `编辑厂商：${provider?.name || provider?.id}`}
                </Dialog.Title>
                <p id="edit-provider-description" className="text-[11px] text-zinc-500 mt-1">
                  {isCreate
                    ? '配置主流官方大模型或私有 OpenAI / Ollama 兼容端点'
                    : '修改该厂商的 API 密钥、端点地址与模型定义'}
                </p>
              </div>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                className="w-7 h-7 rounded-lg flex items-center justify-center text-zinc-400 hover:text-zinc-600 hover:bg-zinc-100 transition-colors"
                aria-label="关闭"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          {/* Form */}
          <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto px-4 sm:px-5 py-3.5 space-y-3.5">
            {error && (
              <div className="flex items-start gap-2 p-2.5 rounded-lg bg-red-50 border border-red-200/80 text-red-700 text-xs leading-relaxed animate-in fade-in">
                <AlertCircle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
                <div className="flex-1 break-all">{error}</div>
              </div>
            )}

            {/* 新建模式：模式切换 Tab */}
            {isCreate && (
              <div className="flex items-center p-1 bg-zinc-100 rounded-xl">
                <button
                  type="button"
                  onClick={() => {
                    setMode('preset');
                    if (!selectedPreset) {
                      const def = findPresetById('deepseek') || PRESET_PROVIDERS[0];
                      handleSelectPreset(def);
                    }
                  }}
                  className={`flex-1 py-1.5 px-3 rounded-lg text-xs font-medium transition-all flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer ${
                    mode === 'preset'
                      ? 'bg-white text-zinc-900 shadow-2xs'
                      : 'text-zinc-600 hover:text-zinc-900'
                  }`}
                >
                  <Sparkles className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                  <span>主流官方厂商</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleSwitchToCustom()}
                  className={`flex-1 py-1.5 px-3 rounded-lg text-xs font-medium transition-all flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer ${
                    mode === 'custom'
                      ? 'bg-white text-zinc-900 shadow-2xs'
                      : 'text-zinc-600 hover:text-zinc-900'
                  }`}
                >
                  <Server className="w-3.5 h-3.5 text-purple-500 shrink-0" />
                  <span>自定义端点 / Ollama</span>
                </button>
              </div>
            )}

            {/* 模式一：预设厂商选择与即时搜索 */}
            {isCreate && mode === 'preset' && (
              <div className="space-y-2.5">
                {/* 搜索框 */}
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="即时搜索厂商（如 DeepSeek, Claude, Gemini, 通义千问, Groq）..."
                    className="w-full h-8 pl-8 pr-8 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 focus:ring-1 focus:ring-zinc-200 transition-all"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => setSearchQuery('')}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-600 p-0.5"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                {/* 厂商网格选择区 */}
                {filteredPresets.length > 0 ? (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-48 overflow-y-auto p-0.5 border border-zinc-100 rounded-xl bg-zinc-50/50">
                    {filteredPresets.map((preset) => {
                      const isSelected = selectedPreset?.id === preset.id;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          onClick={() => handleSelectPreset(preset)}
                          className={`text-left p-2 rounded-lg border transition-all flex flex-col justify-between ${
                            isSelected
                              ? 'bg-white border-zinc-900 ring-1 ring-zinc-900 shadow-2xs'
                              : 'bg-white/80 border-zinc-200/80 hover:border-zinc-300 hover:bg-white'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1 w-full">
                            <span className="font-semibold text-zinc-900 text-xs truncate">
                              {preset.name}
                            </span>
                            <span className="px-1 py-0.2 rounded text-[9.5px] bg-zinc-100 text-zinc-600 font-mono shrink-0 whitespace-nowrap">
                              {preset.id}
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-1 mt-1 w-full">
                            <span className="text-[10.5px] text-zinc-500 truncate whitespace-nowrap">
                              {preset.tag}
                            </span>
                            {isSelected && (
                              <span className="w-3.5 h-3.5 rounded-full bg-zinc-900 text-white flex items-center justify-center shrink-0">
                                <Check className="w-2.5 h-2.5" />
                              </span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  /* 搜索无匹配引导 */
                  <div className="p-4 rounded-xl border border-dashed border-zinc-200 bg-zinc-50 text-center space-y-2">
                    <p className="text-zinc-500 text-xs">
                      未找到与「<span className="text-zinc-800 font-medium">{searchQuery}</span>」匹配的预设厂商
                    </p>
                    <button
                      type="button"
                      onClick={() => handleSwitchToCustom(searchQuery)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 transition-colors shadow-2xs whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5 shrink-0" />
                      <span>切换为「自定义端点 / Ollama」接入</span>
                    </button>
                  </div>
                )}

                {/* 选中的厂商提示栏 */}
                {selectedPreset && (
                  <div className="px-3 py-2 rounded-xl bg-zinc-50 border border-zinc-200/80 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="font-semibold text-zinc-900 text-xs whitespace-nowrap">
                          已选厂商：{selectedPreset.name}
                        </span>
                        <span className="px-1.5 py-0.2 rounded text-[10px] bg-sky-50 text-sky-700 border border-sky-100 font-medium whitespace-nowrap shrink-0">
                          {selectedPreset.tag}
                        </span>
                      </div>
                      <p className="text-[11px] text-zinc-500 truncate mt-0.5">
                        {selectedPreset.description}
                      </p>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* 预设模式下的凭据输入 */}
            {(mode === 'preset' || (!isCreate && isPresetProvider(id))) && (
              <div className="space-y-3 pt-1">
                {/* API Key */}
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-1 mb-1">
                    <label className="text-xs font-medium text-zinc-700">
                      API Key 密钥 <span className="text-red-500">*</span>
                    </label>
                    {provider?.hasKey && (
                      <span className="text-[10.5px] text-emerald-600 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200/60 font-medium whitespace-nowrap shrink-0">
                        {provider.apiKeyEnv ? `来自环境变量 $${provider.apiKeyEnv}` : `已配置: ${provider.apiKeyMask}`}
                      </span>
                    )}
                  </div>
                  <div className="relative">
                    <input
                      type={showApiKey ? 'text' : 'password'}
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                      placeholder={
                        provider?.hasKey
                          ? '留空保持原有密钥不变，输入新密钥以覆盖'
                          : `输入 ${selectedPreset?.name || id} 的 API Key 或 $${selectedPreset?.envKeyHint || 'ENV_KEY'}`
                      }
                      className="w-full h-8 pl-2.5 pr-8 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 placeholder:font-sans placeholder:text-[11px] focus:outline-none focus:border-zinc-400 focus:ring-1 focus:ring-zinc-200 transition-all font-mono"
                    />
                    <button
                      type="button"
                      onClick={() => setShowApiKey(!showApiKey)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-600 p-0.5"
                      tabIndex={-1}
                    >
                      {showApiKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                </div>

                {/* Base URL 可选折叠 */}
                <div className="pt-0.5">
                  {!showAdvancedUrl && !baseUrl ? (
                    <button
                      type="button"
                      onClick={() => setShowAdvancedUrl(true)}
                      className="text-[11px] text-zinc-500 hover:text-zinc-800 cursor-pointer inline-flex items-center gap-1 transition-colors"
                    >
                      <span>自定义代理端点 / Base URL (可选)</span>
                      <ChevronDown className="w-3 h-3" />
                    </button>
                  ) : (
                    <div className="space-y-1 animate-in fade-in">
                      <div className="flex items-center justify-between text-[11px] text-zinc-500">
                        <span>Base URL 端点 (可选):</span>
                        <button
                          type="button"
                          onClick={() => {
                            setShowAdvancedUrl(false);
                            setBaseUrl('');
                          }}
                          className="text-zinc-400 hover:text-zinc-600 text-[10.5px]"
                        >
                          收起并恢复默认
                        </button>
                      </div>
                      <input
                        type="text"
                        value={baseUrl}
                        onChange={(e) => setBaseUrl(e.target.value)}
                        placeholder={selectedPreset?.defaultBaseUrl || 'https://...'}
                        className="w-full h-8 px-2.5 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 placeholder:font-sans placeholder:text-[11px] focus:outline-none focus:border-zinc-400 font-mono"
                      />
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* 模式二：自定义端点 / 私有端点详细配置 */}
            {(mode === 'custom' && (!provider || !isPresetProvider(provider.id))) && (
              <div className="space-y-3 pt-1">
                {/* ID & 名称 */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-xs font-medium text-zinc-700 mb-1">
                      厂商 ID <span className="text-red-500">*</span>
                    </label>
                    <input
                      type="text"
                      value={id}
                      disabled={!isCreate}
                      onChange={(e) => setId(e.target.value.toLowerCase().replace(/[^a-z0-9_\-]/g, ''))}
                      placeholder="例如：my-vllm、ollama"
                      className="w-full h-8 px-2.5 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 placeholder:font-sans placeholder:text-[11px] focus:outline-none focus:border-zinc-400 disabled:bg-zinc-50 disabled:text-zinc-500 font-mono"
                    />
                    <p className="text-[10px] text-zinc-400 mt-0.5">小写字母、数字、下划线及连字符</p>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-zinc-700 mb-1">
                      显示名称
                    </label>
                    <input
                      type="text"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="例如：本地 Ollama 服务"
                      className="w-full h-8 px-2.5 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400"
                    />
                    <p className="text-[10px] text-zinc-400 mt-0.5">在界面展示的厂商别名</p>
                  </div>
                </div>

                {/* 协议与 Base URL */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-xs font-medium text-zinc-700 mb-1">
                      API 协议 <span className="text-red-500">*</span>
                    </label>
                    <div className="relative">
                      <select
                        value={apiProtocol}
                        onChange={(e) => setApiProtocol(e.target.value)}
                        className="w-full h-8 appearance-none px-2.5 py-1.5 pr-8 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 outline-none focus:border-zinc-400 cursor-pointer hover:border-zinc-300 transition-colors"
                      >
                        {COMMON_APIS.map((item) => (
                          <option key={item.value} value={item.value}>
                            {item.label}
                          </option>
                        ))}
                      </select>
                      <ChevronDown className="w-3.5 h-3.5 text-zinc-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-zinc-700 mb-1">
                      Base URL 端点
                    </label>
                    <input
                      type="text"
                      value={baseUrl}
                      onChange={(e) => setBaseUrl(e.target.value)}
                      placeholder="例如：http://localhost:11434/v1"
                      className="w-full h-8 px-2.5 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 placeholder:font-sans placeholder:text-[11px] focus:outline-none focus:border-zinc-400 font-mono"
                    />
                  </div>
                </div>

                {/* API Key */}
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs font-medium text-zinc-700">
                      API Key 密钥 (可选)
                    </label>
                    {provider?.hasKey && (
                      <span className="text-[10px] text-emerald-600 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200/60 font-medium whitespace-nowrap shrink-0">
                        {provider.apiKeyEnv ? `来自环境变量 $${provider.apiKeyEnv}` : `已配置: ${provider.apiKeyMask}`}
                      </span>
                    )}
                  </div>
                  <div className="relative">
                    <input
                      type={showApiKey ? 'text' : 'password'}
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                      placeholder={
                        provider?.hasKey
                          ? '留空保持原有密钥不变，输入新密钥覆盖'
                          : '自建免认证端点可留空，或输入认证 Token'
                      }
                      className="w-full h-8 pl-2.5 pr-8 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 placeholder:font-sans placeholder:text-[11px] focus:outline-none focus:border-zinc-400 font-mono"
                    />
                    <button
                      type="button"
                      onClick={() => setShowApiKey(!showApiKey)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-600 p-0.5"
                      tabIndex={-1}
                    >
                      {showApiKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                </div>

                {/* 自定义模型列表 */}
                <div className="pt-1">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-2">
                    <div>
                      <h4 className="text-xs font-semibold text-zinc-800">模型列表配置</h4>
                      <p className="text-[11px] text-zinc-400">
                        自定义厂商需至少提供一个可用模型定义，支持从端点一键同步
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0 self-start sm:self-auto">
                      <button
                        type="button"
                        disabled={fetchingModels}
                        onClick={handleFetchModelsFromApi}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200/60 rounded-lg transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                        title="向上游 Base URL 请求 /models 自动提取模型、上下文与深度思考能力"
                      >
                        <Sparkles className={`w-3 h-3 ${fetchingModels ? 'animate-spin' : ''} shrink-0`} />
                        <span>{fetchingModels ? '拉取中...' : '从接口拉取模型'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={handleAddModel}
                        className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-zinc-700 bg-zinc-100 hover:bg-zinc-200 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
                      >
                        <Plus className="w-3 h-3 shrink-0" />
                        <span>添加模型</span>
                      </button>
                    </div>
                  </div>

                  {fetchSuccess && (
                    <div className="mb-2 p-2 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs flex items-center gap-1.5 animate-in fade-in">
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                      <span>{fetchSuccess}</span>
                    </div>
                  )}

                  {fetchError && (
                    <div className="mb-2 p-2 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-xs flex items-center gap-1.5 animate-in fade-in">
                      <AlertCircle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                      <span className="break-all">{fetchError}</span>
                    </div>
                  )}

                  <div className="space-y-2">
                    {models.map((model, idx) => (
                      <div
                        key={model.key}
                        className="p-2.5 rounded-lg border border-zinc-200 bg-zinc-50/50 space-y-2"
                      >
                        <div className="flex items-center justify-between">
                          <span className="text-[11px] font-semibold text-zinc-500">
                            模型 #{idx + 1}
                          </span>
                          {models.length > 1 && (
                            <button
                              type="button"
                              onClick={() => handleRemoveModel(idx)}
                              className="text-zinc-400 hover:text-red-600 p-0.5 rounded transition-colors cursor-pointer"
                              title="删除此模型"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <input
                            type="text"
                            value={model.id}
                            onChange={(e) => handleModelChange(idx, 'id', e.target.value)}
                            placeholder="模型 ID (如 qwen2.5-72b)"
                            className="w-full h-8 px-2.5 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 placeholder:font-sans focus:outline-none focus:border-zinc-400 font-mono"
                          />
                          <input
                            type="text"
                            value={model.name}
                            onChange={(e) => handleModelChange(idx, 'name', e.target.value)}
                            placeholder="显示名称 (如 Qwen 2.5 72B)"
                            className="w-full h-8 px-2.5 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400"
                          />
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-xs font-medium text-zinc-500 whitespace-nowrap shrink-0">上下文:</span>
                            <input
                              type="number"
                              value={model.contextWindow}
                              onChange={(e) => handleModelChange(idx, 'contextWindow', e.target.value)}
                              placeholder="131072"
                              className="w-20 h-7 px-2 rounded border border-zinc-200 bg-white text-xs text-zinc-800 font-mono focus:outline-none focus:border-zinc-400"
                            />
                            <div className="flex items-center gap-1">
                              {CONTEXT_PILLS.map((t) => (
                                <button
                                  key={t}
                                  type="button"
                                  onClick={() => handleModelChange(idx, 'contextWindow', String(t))}
                                  className="px-1.5 py-0.5 text-[10px] font-mono bg-zinc-200/70 hover:bg-zinc-200 text-zinc-700 rounded transition-colors cursor-pointer"
                                  title={`${t} tokens`}
                                >
                                  {formatContextPillLabel(t)}
                                </button>
                              ))}
                            </div>
                          </div>

                          <div className="flex items-center gap-3">
                            <label className="flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0 select-none">
                              <input
                                type="checkbox"
                                checked={model.vision}
                                onChange={(e) => handleModelChange(idx, 'vision', e.target.checked)}
                                className="rounded border-zinc-300 text-zinc-900 focus:ring-zinc-400 h-3.5 w-3.5 cursor-pointer"
                              />
                              <span className="text-xs font-medium text-zinc-700">支持图片/视觉 (Vision)</span>
                            </label>

                            <label className="flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0 select-none">
                              <input
                                type="checkbox"
                                checked={model.reasoning}
                                onChange={(e) => handleModelChange(idx, 'reasoning', e.target.checked)}
                                className="rounded border-zinc-300 text-zinc-900 focus:ring-zinc-400 h-3.5 w-3.5 cursor-pointer"
                              />
                              <span className="text-xs font-medium text-zinc-700">深度思考模型</span>
                            </label>
                          </div>
                        </div>

                        {model.thinkingLevels && model.thinkingLevels.length > 0 && (
                          <div className="flex items-center gap-1.5 pt-0.5">
                            <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-medium bg-zinc-100 text-zinc-600 border border-zinc-200">
                              支持档位: {model.thinkingLevels.join(', ')}
                            </span>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* Probe Feedback status */}
            {probeResult && (
              <div
                className={`flex items-center justify-between px-2.5 py-2 rounded-lg text-xs font-medium animate-in fade-in ${
                  probeResult.ok
                    ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                    : 'bg-red-50 text-red-800 border border-red-200'
                }`}
              >
                <div className="flex items-center gap-1.5 truncate">
                  {probeResult.ok ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 flex-shrink-0" />
                  ) : (
                    <AlertCircle className="w-3.5 h-3.5 text-red-600 flex-shrink-0" />
                  )}
                  <span className="truncate">
                    {probeResult.ok
                      ? `握手成功 (HTTP ${probeResult.status})`
                      : `连接受阻: ${probeResult.error || `HTTP ${probeResult.status}`}`}
                  </span>
                </div>
                {probeResult.ok && (
                  <div className="flex items-center gap-2 shrink-0 flex-wrap">
                    <span className="text-[11px] text-emerald-700 whitespace-nowrap">探测通过</span>
                    {(mode === 'custom' || !isPresetProvider(id)) && (
                      <button
                        type="button"
                        onClick={handleFetchModelsFromApi}
                        disabled={fetchingModels}
                        className="underline text-[11px] text-emerald-800 hover:text-emerald-950 font-medium cursor-pointer whitespace-nowrap shrink-0"
                      >
                        一键拉取模型列表
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Footer */}
            <div className="pt-2.5 border-t border-zinc-100 flex items-center justify-between gap-2 shrink-0">
              <button
                type="button"
                onClick={handleProbe}
                disabled={probing || saving || !id.trim()}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-zinc-200 bg-white text-xs font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                title="测试与该厂商端点的连通性"
              >
                {probing ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-zinc-500 shrink-0" />
                    <span>握手测试中...</span>
                  </>
                ) : (
                  <>
                    <Radio className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                    <span>测试连接</span>
                  </>
                )}
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => onOpenChange(false)}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium text-zinc-600 hover:bg-zinc-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={saving || probing}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 disabled:opacity-50 transition-colors shadow-2xs whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {saving && <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />}
                  <span>{isCreate ? '添加厂商' : '保存设置'}</span>
                </button>
              </div>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
