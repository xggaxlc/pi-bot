import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  Cpu,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  Key,
  Layers,
  Loader2,
  Pencil,
  Plus,
  Radio,
  RefreshCw,
  Sparkles,
  Trash2,
  Zap,
} from 'lucide-react';
import { deleteProvider, listProviders, probeProvider, updateProvider } from '../../lib/api';
import type { ProviderProbeResult, ProviderSummary } from '../../types';
import { ConfirmDialog } from '../ConfirmDialog';
import { EditProviderModal } from './EditProviderModal';

interface ProvidersTabProps {
  onProvidersChanged?: () => void | Promise<void>;
}

interface PresetMeta {
  id: string;
  name: string;
  description: string;
  tag: string;
  defaultBaseUrl?: string;
  envKeyHint?: string;
}

const PRESET_DEFINITIONS: PresetMeta[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    description: '深度求索超高性价比模型，含 DeepSeek-V3 与推理模型 R1',
    tag: '推理 & 代码',
    defaultBaseUrl: 'https://api.deepseek.com',
    envKeyHint: 'DEEPSEEK_API_KEY',
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    description: 'Claude 3.5 Sonnet / Haiku / Opus 业界前沿思考与编程旗舰',
    tag: '官方前沿',
    defaultBaseUrl: 'https://api.anthropic.com',
    envKeyHint: 'ANTHROPIC_API_KEY',
  },
  {
    id: 'openai',
    name: 'OpenAI',
    description: 'GPT-4o、o1、o3-mini 全能与前沿推理系列',
    tag: '通用标杆',
    defaultBaseUrl: 'https://api.openai.com/v1',
    envKeyHint: 'OPENAI_API_KEY',
  },
  {
    id: 'google',
    name: 'Google Gemini',
    description: 'Gemini 1.5 Pro / 2.0 Flash 超长百万级上下文原生多模态',
    tag: '百万上下文',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    envKeyHint: 'GEMINI_API_KEY',
  },
  {
    id: 'groq',
    name: 'Groq',
    description: 'LPU 硬件加速超低延迟极速推理端点',
    tag: '极速推理',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    envKeyHint: 'GROQ_API_KEY',
  },
  {
    id: 'mistral',
    name: 'Mistral AI',
    description: '开源前沿 Mistral Large / Codestral 欧洲 AI 先锋',
    tag: '欧洲开源',
    defaultBaseUrl: 'https://api.mistral.ai/v1',
    envKeyHint: 'MISTRAL_API_KEY',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    description: '聚合上百款大语言模型的 AI 统一网关与路由器',
    tag: '聚合网关',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    envKeyHint: 'OPENROUTER_API_KEY',
  },
];

const PRESET_ID_SET = new Set(PRESET_DEFINITIONS.map((p) => p.id));

interface PresetCardProps {
  meta: PresetMeta;
  summary?: ProviderSummary;
  onSaved: () => Promise<void> | void;
  onClear: () => Promise<void> | void;
}

const PresetCard: React.FC<PresetCardProps> = ({ meta, summary, onSaved, onClear }) => {
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState(summary?.baseUrl || '');
  const [showKey, setShowKey] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(Boolean(summary?.baseUrl));

  const [saving, setSaving] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<ProviderProbeResult | null>(null);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 同步外部 summary 变更
  useEffect(() => {
    setBaseUrl(summary?.baseUrl || '');
    setApiKey('');
    setProbeResult(null);
    setError(null);
  }, [summary]);

  const isConfigured = summary?.hasKey || Boolean(summary?.baseUrl);

  const handleProbe = async () => {
    setProbing(true);
    setProbeResult(null);
    setError(null);
    try {
      const draft: { apiKey?: string; baseUrl?: string } = {};
      if (apiKey.trim()) draft.apiKey = apiKey.trim();
      if (baseUrl.trim()) draft.baseUrl = baseUrl.trim();
      const res = await probeProvider(meta.id, draft);
      setProbeResult(res);
      if (!res.ok) {
        setError(res.error || `连接失败 (HTTP ${res.status})`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '探测连接失败';
      setError(msg);
      setProbeResult({ ok: false, status: 0, error: msg });
    } finally {
      setProbing(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    setSaveSuccess(false);

    try {
      const payload: { apiKey?: string | null; baseUrl?: string } = {};
      if (apiKey.trim()) {
        payload.apiKey = apiKey.trim();
      } else if (!summary?.hasKey) {
        // 未配置且未输入 key
        payload.apiKey = null;
      }

      if (baseUrl.trim()) {
        payload.baseUrl = baseUrl.trim();
      } else {
        payload.baseUrl = undefined;
      }

      await updateProvider(meta.id, payload);
      setApiKey('');
      setSaveSuccess(true);
      setTimeout(() => setSaveSuccess(false), 2500);
      await onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="rounded-xl border border-zinc-200/90 bg-white p-4 shadow-2xs hover:border-zinc-300 transition-all flex flex-col justify-between">
      <div>
        {/* Header row */}
        <div className="flex items-start justify-between gap-2 mb-2">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-semibold text-zinc-900 text-xs sm:text-sm tracking-tight">
                {meta.name}
              </span>
              <span className="px-1.5 py-0.5 rounded text-[10px] bg-zinc-100 text-zinc-600 font-mono">
                {meta.id}
              </span>
              <span className="px-1.5 py-0.5 rounded text-[10px] bg-sky-50 text-sky-700 font-medium border border-sky-100">
                {meta.tag}
              </span>
            </div>
            <p className="text-[11px] text-zinc-500 mt-1 line-clamp-1 leading-snug">
              {meta.description}
            </p>
          </div>

          {/* Status Badge */}
          <div className="flex-shrink-0 flex items-center">
            {summary?.hasKey ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200/60">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                已配置
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-zinc-100 text-zinc-500 border border-zinc-200/60">
                <span className="w-1.5 h-1.5 rounded-full bg-zinc-400" />
                未配置
              </span>
            )}
          </div>
        </div>

        {/* Existing credential hint & models count */}
        {summary?.hasKey && (
          <div className="mb-2.5 px-2.5 py-1.5 rounded-lg bg-zinc-50 border border-zinc-100 text-[11px] flex items-center justify-between gap-2">
            <span className="text-zinc-600 font-mono truncate">
              {summary.apiKeyEnv ? `环境变量: $${summary.apiKeyEnv}` : `凭证: ${summary.apiKeyMask}`}
            </span>
            {summary.models && summary.models.length > 0 && (
              <span className="text-zinc-400 text-[10px] flex-shrink-0">
                {summary.models.length} 个模型就绪
              </span>
            )}
          </div>
        )}

        {/* API Key Input */}
        <div className="space-y-2 mb-3">
          <div className="relative">
            <input
              type={showKey ? 'text' : 'password'}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={
                summary?.hasKey
                  ? '留空保持现有凭据，输入新密钥以覆盖'
                  : `输入 API Key 或 $${meta.envKeyHint || 'ENV_KEY'}`
              }
              className="w-full h-8 pl-2.5 pr-8 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 focus:ring-1 focus:ring-zinc-200 font-mono"
            />
            <button
              type="button"
              onClick={() => setShowKey(!showKey)}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-600 p-0.5"
              tabIndex={-1}
            >
              {showKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
            </button>
          </div>

          {/* Toggle Base URL */}
          <div className="pt-0.5">
            {!showAdvanced && !baseUrl ? (
              <button
                type="button"
                onClick={() => setShowAdvanced(true)}
                className="text-[11px] text-zinc-500 hover:text-zinc-800 cursor-pointer inline-flex items-center gap-1 transition-colors"
              >
                <span>自定义代理 / Base URL</span>
                <ChevronDown className="w-3 h-3" />
              </button>
            ) : (
              <div className="space-y-1 animate-in fade-in">
                <div className="flex items-center justify-between text-[11px] text-zinc-500">
                  <span>Base URL 端点:</span>
                  <button
                    type="button"
                    onClick={() => {
                      setShowAdvanced(false);
                      setBaseUrl('');
                    }}
                    className="text-zinc-400 hover:text-zinc-600 text-[10px]"
                  >
                    重置默认
                  </button>
                </div>
                <input
                  type="text"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder={meta.defaultBaseUrl || 'https://...'}
                  className="w-full h-7 px-2.5 rounded-md border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 font-mono"
                />
              </div>
            )}
          </div>
        </div>

        {/* Feedback / Probe status */}
        {error && (
          <div className="mb-2 p-2 rounded-lg bg-red-50 text-red-700 text-[11px] flex items-start gap-1.5">
            <AlertCircle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
            <span className="flex-1 break-all">{error}</span>
          </div>
        )}

        {probeResult && (
          <div
            className={`mb-2 p-2 rounded-lg text-[11px] flex items-center justify-between ${
              probeResult.ok
                ? 'bg-emerald-50 text-emerald-800 border border-emerald-200/80'
                : 'bg-red-50 text-red-800 border border-red-200/80'
            }`}
          >
            <div className="flex items-center gap-1.5 truncate">
              {probeResult.ok ? (
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 flex-shrink-0" />
              ) : (
                <AlertCircle className="w-3.5 h-3.5 text-red-600 flex-shrink-0" />
              )}
              <span className="truncate">
                {probeResult.ok ? `探测正常 (HTTP ${probeResult.status})` : '连接受阻'}
              </span>
            </div>
            {probeResult.ok && <span className="text-[10px] text-emerald-600">测试通过</span>}
          </div>
        )}
      </div>

      {/* Action buttons */}
      <div className="flex items-center justify-between pt-2 border-t border-zinc-100 gap-2">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleProbe}
            disabled={probing || saving || (!summary?.hasKey && !apiKey.trim())}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-zinc-200 bg-white text-[11px] font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            title="测试与厂商端点的连通性"
          >
            {probing ? (
              <Loader2 className="w-3 h-3 animate-spin text-zinc-500" />
            ) : (
              <Radio className="w-3 h-3 text-zinc-500" />
            )}
            <span>测试</span>
          </button>

          {isConfigured && (
            <button
              type="button"
              onClick={onClear}
              className="px-2 py-1 rounded-lg text-[11px] text-zinc-400 hover:text-red-600 hover:bg-red-50 transition-colors"
              title="清除配置"
            >
              清除
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={handleSave}
          disabled={saving || probing}
          className={`inline-flex items-center gap-1 px-3 py-1 rounded-lg text-[11px] font-medium transition-all shadow-2xs ${
            saveSuccess
              ? 'bg-emerald-600 text-white'
              : 'bg-zinc-900 text-white hover:bg-zinc-800 disabled:opacity-50'
          }`}
        >
          {saving && <Loader2 className="w-3 h-3 animate-spin" />}
          {saveSuccess && <Check className="w-3 h-3" />}
          <span>{saveSuccess ? '已保存' : '保存'}</span>
        </button>
      </div>
    </div>
  );
};

export const ProvidersTab: React.FC<ProvidersTabProps> = ({ onProvidersChanged }) => {
  const [providers, setProviders] = useState<ProviderSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Edit / Create custom modal
  const [modalOpen, setModalOpen] = useState(false);
  const [editingProvider, setEditingProvider] = useState<ProviderSummary | null>(null);

  // Delete confirm dialog
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deletingName, setDeletingName] = useState<string>('');

  // Probing state for custom provider rows
  const [probingCustomId, setProbingCustomId] = useState<string | null>(null);
  const [customProbeResults, setCustomProbeResults] = useState<Record<string, ProviderProbeResult>>({});

  const loadAllProviders = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const data = await listProviders();
      setProviders(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : '获取模型厂商配置失败');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadAllProviders();
  }, [loadAllProviders]);

  const providerMap = useMemo(() => {
    const map = new Map<string, ProviderSummary>();
    for (const p of providers) {
      map.set(p.id, p);
    }
    return map;
  }, [providers]);

  // 自定义厂商列表（除去预设的厂商）
  const customProviders = useMemo(() => {
    return providers.filter((p) => !PRESET_ID_SET.has(p.id));
  }, [providers]);

  const handleProviderSaved = async () => {
    await loadAllProviders(true);
    if (onProvidersChanged) {
      await onProvidersChanged();
    }
  };

  const handleConfirmDelete = async () => {
    if (!deletingId) return;
    try {
      await deleteProvider(deletingId);
      setDeletingId(null);
      await loadAllProviders(true);
      if (onProvidersChanged) {
        await onProvidersChanged();
      }
    } catch (err) {
      alert(err instanceof Error ? err.message : '删除失败');
    }
  };

  const handleProbeCustom = async (provider: ProviderSummary) => {
    setProbingCustomId(provider.id);
    try {
      const res = await probeProvider(provider.id);
      setCustomProbeResults((prev) => ({ ...prev, [provider.id]: res }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : '探测连接失败';
      setCustomProbeResults((prev) => ({
        ...prev,
        [provider.id]: { ok: false, status: 0, error: msg },
      }));
    } finally {
      setProbingCustomId(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Tab Header & Intro */}
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="text-sm font-semibold text-zinc-900 tracking-tight flex items-center gap-2">
            <Cpu className="w-4 h-4 text-zinc-700" />
            <span>模型厂商 (Model Providers)</span>
          </h3>
          <p className="mt-1 text-xs text-zinc-500 leading-relaxed max-w-2xl">
            配置主流大模型 API 凭据或自建兼容推理端点。配置保存后系统会自动热重载模型列表，并在 Bot 配置与对话时直接生效。
          </p>
        </div>

        <button
          type="button"
          onClick={() => loadAllProviders(true)}
          disabled={loading || refreshing}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-zinc-200 bg-white text-xs font-medium text-zinc-600 hover:text-zinc-900 hover:bg-zinc-50 transition-colors cursor-pointer"
          title="刷新厂商列表"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          <span>刷新</span>
        </button>
      </div>

      {error && (
        <div className="flex items-start gap-2.5 p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs">
          <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
          <div className="flex-1">{error}</div>
        </div>
      )}

      {loading ? (
        <div className="py-12 flex flex-col items-center justify-center text-zinc-400 gap-2">
          <Loader2 className="w-6 h-6 animate-spin" />
          <span className="text-xs">加载厂商配置中...</span>
        </div>
      ) : (
        <>
          {/* Section 1: Presets */}
          <div>
            <div className="flex items-center justify-between mb-3">
              <div>
                <h4 className="text-xs font-semibold text-zinc-900 uppercase tracking-wider">
                  主流预设厂商
                </h4>
                <p className="text-[11px] text-zinc-400">
                  一键填写 API Key 即可快速开通
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
              {PRESET_DEFINITIONS.map((preset) => (
                <PresetCard
                  key={preset.id}
                  meta={preset}
                  summary={providerMap.get(preset.id)}
                  onSaved={handleProviderSaved}
                  onClear={() => {
                    setDeletingId(preset.id);
                    setDeletingName(preset.name);
                  }}
                />
              ))}
            </div>
          </div>

          {/* Section 2: Custom Providers */}
          <div className="pt-2 border-t border-zinc-100">
            <div className="flex items-center justify-between mb-3">
              <div>
                <h4 className="text-xs font-semibold text-zinc-900 uppercase tracking-wider">
                  自定义厂商 / 私有推理端点
                </h4>
                <p className="text-[11px] text-zinc-400">
                  支持接入自建 vLLM、Ollama、OneAPI、第三方中转等兼容 OpenAI / Anthropic 协议的服务
                </p>
              </div>

              <button
                type="button"
                onClick={() => {
                  setEditingProvider(null);
                  setModalOpen(true);
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 transition-colors shadow-2xs cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>添加自定义厂商</span>
              </button>
            </div>

            {customProviders.length === 0 ? (
              <div className="rounded-xl border border-dashed border-zinc-200 bg-zinc-50/50 p-6 text-center">
                <Globe className="w-7 h-7 text-zinc-300 mx-auto mb-2" />
                <h5 className="text-xs font-semibold text-zinc-700">暂无自定义厂商</h5>
                <p className="text-[11px] text-zinc-400 mt-1 max-w-sm mx-auto">
                  需要接入私有模型集群、开源 Ollama 或专有代理？点击右上角「添加自定义厂商」快速接入。
                </p>
              </div>
            ) : (
              <div className="space-y-2.5">
                {customProviders.map((cp) => {
                  const probeRes = customProbeResults[cp.id];
                  return (
                    <div
                      key={cp.id}
                      className="rounded-xl border border-zinc-200 bg-white p-3.5 shadow-2xs hover:border-zinc-300 transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-semibold text-xs text-zinc-900">
                            {cp.name || cp.id}
                          </span>
                          <span className="px-1.5 py-0.5 rounded text-[10px] bg-zinc-100 text-zinc-600 font-mono">
                            {cp.id}
                          </span>
                          <span className="px-1.5 py-0.5 rounded text-[10px] bg-purple-50 text-purple-700 border border-purple-100 font-medium">
                            {cp.api || 'openai-completions'}
                          </span>
                          {cp.hasKey ? (
                            <span className="px-1.5 py-0.5 rounded text-[10px] bg-emerald-50 text-emerald-700 border border-emerald-100">
                              已设密钥
                            </span>
                          ) : (
                            <span className="px-1.5 py-0.5 rounded text-[10px] bg-zinc-100 text-zinc-500">
                              免密钥
                            </span>
                          )}
                        </div>

                        {cp.baseUrl && (
                          <div className="mt-1 text-[11px] text-zinc-500 font-mono truncate">
                            端点: {cp.baseUrl}
                          </div>
                        )}

                        {/* Models tags */}
                        {cp.models && cp.models.length > 0 && (
                          <div className="mt-2 flex items-center gap-1.5 flex-wrap">
                            <span className="text-[10px] text-zinc-400">模型:</span>
                            {cp.models.map((m) => (
                              <span
                                key={m.id}
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-zinc-100 text-zinc-700 text-[10px] font-mono"
                                title={`上下文: ${m.contextWindow || '默认'}, 推理: ${m.reasoning ? '支持' : '不支持'}`}
                              >
                                <span>{m.id}</span>
                                {m.reasoning && (
                                  <Sparkles className="w-2.5 h-2.5 text-amber-500" />
                                )}
                              </span>
                            ))}
                          </div>
                        )}

                        {/* Probe status badge */}
                        {probeRes && (
                          <div className="mt-1.5 text-[10px]">
                            {probeRes.ok ? (
                              <span className="text-emerald-600 inline-flex items-center gap-1">
                                <CheckCircle2 className="w-3 h-3" />
                                连通正常 (HTTP {probeRes.status})
                              </span>
                            ) : (
                              <span className="text-red-600 inline-flex items-center gap-1">
                                <AlertCircle className="w-3 h-3" />
                                连接失败: {probeRes.error || `HTTP ${probeRes.status}`}
                              </span>
                            )}
                          </div>
                        )}
                      </div>

                      {/* Row Action Buttons */}
                      <div className="flex items-center gap-1.5 flex-shrink-0 self-end sm:self-center">
                        <button
                          type="button"
                          onClick={() => handleProbeCustom(cp)}
                          disabled={probingCustomId === cp.id}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-zinc-200 bg-white text-[11px] font-medium text-zinc-700 hover:bg-zinc-50 cursor-pointer transition-colors"
                          title="测试连通性"
                        >
                          {probingCustomId === cp.id ? (
                            <Loader2 className="w-3 h-3 animate-spin text-zinc-500" />
                          ) : (
                            <Radio className="w-3 h-3 text-zinc-500" />
                          )}
                          <span>测试</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            setEditingProvider(cp);
                            setModalOpen(true);
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-zinc-200 bg-white text-[11px] font-medium text-zinc-700 hover:bg-zinc-50 cursor-pointer transition-colors"
                          title="编辑厂商"
                        >
                          <Pencil className="w-3 h-3 text-zinc-500" />
                          <span>编辑</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            setDeletingId(cp.id);
                            setDeletingName(cp.name || cp.id);
                          }}
                          className="p-1.5 rounded-lg text-zinc-400 hover:text-red-600 hover:bg-red-50 cursor-pointer transition-colors"
                          title="删除厂商"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}

      {/* Edit / Create Modal */}
      <EditProviderModal
        open={modalOpen}
        onOpenChange={(open) => {
          setModalOpen(open);
          if (!open) setEditingProvider(null);
        }}
        provider={editingProvider}
        onSaved={handleProviderSaved}
      />

      {/* Delete / Clear Confirmation */}
      <ConfirmDialog
        open={Boolean(deletingId)}
        onOpenChange={(open) => {
          if (!open) setDeletingId(null);
        }}
        title={`确定删除厂商配置「${deletingName}」？`}
        description="删除后将移除该厂商的所有凭据与自定义模型定义，已配置使用此模型的主体将无法继续调用。"
        confirmText="确认删除"
        onConfirm={handleConfirmDelete}
      />
    </div>
  );
};
