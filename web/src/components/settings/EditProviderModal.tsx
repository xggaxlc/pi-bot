import React, { useEffect, useState } from 'react';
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
  Server,
  Trash2,
  X,
} from 'lucide-react';
import { probeProvider, updateProvider } from '../../lib/api';
import type {
  ProviderInput,
  ProviderModelInput,
  ProviderProbeResult,
  ProviderSummary,
} from '../../types';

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
}

const COMMON_APIS = [
  { value: 'openai-completions', label: 'OpenAI 兼容 (openai-completions)' },
  { value: 'anthropic-messages', label: 'Anthropic 兼容 (anthropic-messages)' },
  { value: 'google-generative-ai', label: 'Google Gemini 兼容 (google-generative-ai)' },
  { value: 'mistral-conversations', label: 'Mistral 兼容 (mistral-conversations)' },
];

export const EditProviderModal: React.FC<EditProviderModalProps> = ({
  open,
  onOpenChange,
  provider,
  onSaved,
}) => {
  const isCreate = !provider;

  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [apiProtocol, setApiProtocol] = useState('openai-completions');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [showApiKey, setShowApiKey] = useState(false);
  const [models, setModels] = useState<ModelDraftRow[]>([]);

  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Probe testing state
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<ProviderProbeResult | null>(null);

  useEffect(() => {
    if (!open) {
      setError(null);
      setProbeResult(null);
      setProbing(false);
      return;
    }

    if (provider) {
      setId(provider.id);
      setName(provider.name || '');
      setApiProtocol(provider.api || 'openai-completions');
      setBaseUrl(provider.baseUrl || '');
      setApiKey('');
      setShowApiKey(false);
      setError(null);
      setProbeResult(null);

      if (provider.models && provider.models.length > 0) {
        setModels(
          provider.models.map((m, idx) => ({
            key: `${m.id}-${idx}`,
            id: m.id,
            name: m.name || '',
            contextWindow: m.contextWindow ? String(m.contextWindow) : '',
            reasoning: Boolean(m.reasoning),
          })),
        );
      } else {
        setModels([
          {
            key: 'default-1',
            id: '',
            name: '',
            contextWindow: '131072',
            reasoning: false,
          },
        ]);
      }
    } else {
      // Create mode default
      setId('');
      setName('');
      setApiProtocol('openai-completions');
      setBaseUrl('');
      setApiKey('');
      setShowApiKey(false);
      setError(null);
      setProbeResult(null);
      setModels([
        {
          key: 'default-1',
          id: '',
          name: '',
          contextWindow: '131072',
          reasoning: false,
        },
      ]);
    }
  }, [open, provider]);

  const handleAddModel = () => {
    setModels((prev) => [
      ...prev,
      {
        key: `model-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        id: '',
        name: '',
        contextWindow: '131072',
        reasoning: false,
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

  const handleProbe = async () => {
    const targetId = id.trim();
    if (!targetId) {
      setError('请先填写厂商 ID 再测试连接');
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

    // Validate models
    const validModels: ProviderModelInput[] = [];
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
      });
    }

    if (validModels.length === 0) {
      setError('自定义厂商必须至少提供一个模型配置');
      return;
    }

    setSaving(true);
    setError(null);

    const payload: ProviderInput = {
      name: name.trim() || trimmedId,
      api: apiProtocol.trim() || 'openai-completions',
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
          className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[95vw] sm:w-[90vw] max-w-[640px] max-h-[92vh] max-h-[92dvh] bg-white rounded-2xl shadow-2xl z-50 flex flex-col overflow-hidden border border-zinc-200/90 outline-none overscroll-contain"
          aria-describedby="edit-provider-description"
        >
          {/* Header */}
          <div className="flex items-center justify-between px-5 sm:px-6 pt-5 pb-4 border-b border-zinc-100 flex-shrink-0">
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl bg-zinc-100 flex items-center justify-center text-zinc-700">
                {isCreate ? <Plus className="w-5 h-5" /> : <Pencil className="w-4 h-4" />}
              </div>
              <div>
                <Dialog.Title className="text-base font-semibold text-zinc-900 tracking-tight leading-none">
                  {isCreate ? '添加自定义厂商' : `编辑厂商：${provider?.name || provider?.id}`}
                </Dialog.Title>
                <p id="edit-provider-description" className="text-xs text-zinc-500 mt-1">
                  配置兼容主流协议的私有或第三方模型端点与凭据
                </p>
              </div>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                className="w-8 h-8 rounded-lg flex items-center justify-center text-zinc-400 hover:text-zinc-600 hover:bg-zinc-100 transition-colors"
                aria-label="关闭"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          {/* Form body */}
          <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto px-5 sm:px-6 py-4 space-y-4">
            {error && (
              <div className="flex items-start gap-2.5 p-3 rounded-xl bg-red-50 border border-red-200/80 text-red-700 text-xs leading-relaxed animate-in fade-in">
                <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
                <div className="flex-1">{error}</div>
              </div>
            )}

            {/* Basic Provider Info */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div>
                <label className="block text-xs font-medium text-zinc-700 mb-1.5">
                  厂商 ID <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  value={id}
                  disabled={!isCreate}
                  onChange={(e) => setId(e.target.value.toLowerCase().replace(/[^a-z0-9_\-]/g, ''))}
                  placeholder="例如：my-vllm、ollama"
                  className="w-full h-9 px-3 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 focus:ring-2 focus:ring-zinc-100 transition-all disabled:bg-zinc-50 disabled:text-zinc-500 disabled:cursor-not-allowed"
                />
                <p className="text-[11px] text-zinc-400 mt-1">唯一标识符，只允许小写英文字母、数字、下划线及破折号</p>
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-700 mb-1.5">
                  显示名称
                </label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如：自建 vLLM 高性能集群"
                  className="w-full h-9 px-3 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 focus:ring-2 focus:ring-zinc-100 transition-all"
                />
                <p className="text-[11px] text-zinc-400 mt-1">在界面列表中显示的别名</p>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div>
                <label className="block text-xs font-medium text-zinc-700 mb-1.5">
                  API 协议类型 <span className="text-red-500">*</span>
                </label>
                <div className="relative">
                  <select
                    value={apiProtocol}
                    onChange={(e) => setApiProtocol(e.target.value)}
                    className="w-full h-9 px-3 pr-8 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 focus:outline-none focus:border-zinc-400 focus:ring-2 focus:ring-zinc-100 transition-all appearance-none cursor-pointer"
                  >
                    {COMMON_APIS.map((item) => (
                      <option key={item.value} value={item.value}>
                        {item.label}
                      </option>
                    ))}
                  </select>
                  <ChevronDown className="w-3.5 h-3.5 text-zinc-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                </div>
                <p className="text-[11px] text-zinc-400 mt-1">与上游端点交互的 Wire Protocol</p>
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-700 mb-1.5">
                  Base URL 端点
                </label>
                <input
                  type="text"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="例如：http://localhost:8000/v1"
                  className="w-full h-9 px-3 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 focus:ring-2 focus:ring-zinc-100 transition-all"
                />
                <p className="text-[11px] text-zinc-400 mt-1">服务基础地址（末尾不必带斜杠）</p>
              </div>
            </div>

            {/* API Key */}
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="text-xs font-medium text-zinc-700">
                  API Key 密钥
                </label>
                {provider?.hasKey && (
                  <span className="text-[11px] text-emerald-600 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200/60 font-medium">
                    {provider.apiKeyEnv ? `来自环境变量 ${provider.apiKeyEnv}` : `已配置凭证: ${provider.apiKeyMask}`}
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
                      ? '留空保持原有密钥不变，输入新值以覆盖'
                      : '例如：sk-xxx，自建服务无密钥可留空'
                  }
                  className="w-full h-9 pl-3 pr-10 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 focus:ring-2 focus:ring-zinc-100 transition-all font-mono"
                />
                <button
                  type="button"
                  onClick={() => setShowApiKey(!showApiKey)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-600 transition-colors p-1"
                  tabIndex={-1}
                >
                  {showApiKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
            </div>

            {/* Models section */}
            <div className="pt-2">
              <div className="flex items-center justify-between mb-2">
                <div>
                  <h4 className="text-xs font-semibold text-zinc-900">模型列表配置</h4>
                  <p className="text-[11px] text-zinc-500">
                    自定义厂商至少需要提供一个模型定义，添加后可在平台选择使用
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleAddModel}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-zinc-700 bg-zinc-100 hover:bg-zinc-200 rounded-lg transition-colors cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  添加模型
                </button>
              </div>

              <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                {models.map((model, idx) => (
                  <div
                    key={model.key}
                    className="p-3 rounded-xl border border-zinc-200/90 bg-zinc-50/50 space-y-2"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-semibold text-zinc-500">
                        模型 #{idx + 1}
                      </span>
                      {models.length > 1 && (
                        <button
                          type="button"
                          onClick={() => handleRemoveModel(idx)}
                          className="text-zinc-400 hover:text-red-600 p-1 rounded transition-colors"
                          title="删除此模型"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <div>
                        <input
                          type="text"
                          value={model.id}
                          onChange={(e) => handleModelChange(idx, 'id', e.target.value)}
                          placeholder="模型 ID (如 qwen2.5-72b)"
                          className="w-full h-8 px-2.5 rounded-md border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 font-mono"
                        />
                      </div>
                      <div>
                        <input
                          type="text"
                          value={model.name}
                          onChange={(e) => handleModelChange(idx, 'name', e.target.value)}
                          placeholder="显示名称 (如 Qwen 2.5 72B)"
                          className="w-full h-8 px-2.5 rounded-md border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400"
                        />
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-3 pt-1">
                      <div className="flex items-center gap-2">
                        <span className="text-[11px] text-zinc-500">上下文窗口:</span>
                        <input
                          type="number"
                          value={model.contextWindow}
                          onChange={(e) => handleModelChange(idx, 'contextWindow', e.target.value)}
                          placeholder="131072"
                          className="w-24 h-7 px-2 rounded border border-zinc-200 bg-white text-xs text-zinc-800 font-mono focus:outline-none focus:border-zinc-400"
                        />
                        <div className="flex items-center gap-1">
                          {[32768, 131072, 200000].map((t) => (
                            <button
                              key={t}
                              type="button"
                              onClick={() => handleModelChange(idx, 'contextWindow', String(t))}
                              className="px-1.5 py-0.5 text-[10px] bg-zinc-200/70 hover:bg-zinc-200 text-zinc-600 rounded transition-colors"
                            >
                              {t >= 1000 ? `${t / 1000}k` : t}
                            </button>
                          ))}
                        </div>
                      </div>

                      <label className="flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={model.reasoning}
                          onChange={(e) => handleModelChange(idx, 'reasoning', e.target.checked)}
                          className="rounded border-zinc-300 text-zinc-900 focus:ring-zinc-400 h-3.5 w-3.5"
                        />
                        <span className="text-[11px] text-zinc-600 font-medium">思考/推理模型</span>
                      </label>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Probe Feedback status if any */}
            {probeResult && (
              <div
                className={`flex items-center justify-between px-3 py-2 rounded-lg text-xs font-medium ${
                  probeResult.ok
                    ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                    : 'bg-red-50 text-red-800 border border-red-200'
                }`}
              >
                <div className="flex items-center gap-2">
                  {probeResult.ok ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                  ) : (
                    <AlertCircle className="w-4 h-4 text-red-600" />
                  )}
                  <span>
                    {probeResult.ok
                      ? `连接成功 (HTTP ${probeResult.status})`
                      : `连接失败: ${probeResult.error || `HTTP ${probeResult.status}`}`}
                  </span>
                </div>
              </div>
            )}

            {/* Footer */}
            <div className="pt-3 border-t border-zinc-100 flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={handleProbe}
                disabled={probing || saving || !id.trim()}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-zinc-200 bg-white text-xs font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                {probing ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-zinc-500" />
                    <span>测试中...</span>
                  </>
                ) : (
                  <>
                    <Radio className="w-3.5 h-3.5 text-zinc-500" />
                    <span>测试连接</span>
                  </>
                )}
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => onOpenChange(false)}
                  className="px-4 py-2 rounded-xl text-xs font-medium text-zinc-600 hover:bg-zinc-100 transition-colors"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={saving || probing}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 disabled:opacity-50 transition-colors shadow-xs"
                >
                  {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{isCreate ? '创建厂商' : '保存设置'}</span>
                </button>
              </div>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
