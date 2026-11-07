import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Cpu,
  Globe,
  Key,
  Layers,
  Loader2,
  Pencil,
  Plus,
  Radio,
  RefreshCw,
  Server,
  Sparkles,
  Trash2,
  Zap,
} from 'lucide-react';
import { deleteProvider, listProviders, probeProvider } from '../../lib/api';
import type { ProviderProbeResult, ProviderSummary } from '../../types';
import { ConfirmDialog } from '../ConfirmDialog';
import { EditProviderModal } from './EditProviderModal';
import { findPresetById } from './presetProviders';

interface ProvidersTabProps {
  onProvidersChanged?: () => void | Promise<void>;
}

export const ProvidersTab: React.FC<ProvidersTabProps> = ({ onProvidersChanged }) => {
  const [providers, setProviders] = useState<ProviderSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Edit / Add modal
  const [modalOpen, setModalOpen] = useState(false);
  const [editingProvider, setEditingProvider] = useState<ProviderSummary | null>(null);

  // Delete confirm dialog
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deletingName, setDeletingName] = useState<string>('');
  const [deletingLoading, setDeletingLoading] = useState(false);

  // Probing states for configured provider rows
  const [probingId, setProbingId] = useState<string | null>(null);
  const [probeResults, setProbeResults] = useState<Record<string, ProviderProbeResult>>({});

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

  const handleProviderSaved = async () => {
    await loadAllProviders(true);
    if (onProvidersChanged) {
      await onProvidersChanged();
    }
  };

  const handleConfirmDelete = async () => {
    if (!deletingId) return;
    setDeletingLoading(true);
    try {
      await deleteProvider(deletingId);
      setDeletingId(null);
      await loadAllProviders(true);
      if (onProvidersChanged) {
        await onProvidersChanged();
      }
    } catch (err) {
      alert(err instanceof Error ? err.message : '删除失败');
    } finally {
      setDeletingLoading(false);
    }
  };

  const handleProbeRow = async (provider: ProviderSummary) => {
    setProbingId(provider.id);
    try {
      const res = await probeProvider(provider.id);
      setProbeResults((prev) => ({ ...prev, [provider.id]: res }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : '探测连接失败';
      setProbeResults((prev) => ({
        ...prev,
        [provider.id]: { ok: false, status: 0, error: msg },
      }));
    } finally {
      setProbingId(null);
    }
  };

  return (
    <div className="space-y-4">
      {/* Tab Header & Quick Action */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-zinc-100">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-zinc-900 tracking-tight flex items-center gap-1.5 whitespace-nowrap shrink-0">
              <Cpu className="w-4 h-4 text-zinc-700 shrink-0" />
              <span>模型厂商 (Model Providers)</span>
            </h3>
            <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-zinc-100 text-zinc-700 whitespace-nowrap shrink-0">
              {providers.length} 个已配置
            </span>
          </div>
          <p className="mt-1 text-xs text-zinc-500 leading-snug">
            管理当前生效的官方大模型凭据与私有推理端点，配置保存后系统会自动重载模型并在对话中生效。
          </p>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-center shrink-0">
          <button
            type="button"
            onClick={() => loadAllProviders(true)}
            disabled={loading || refreshing}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl border border-zinc-200 bg-white text-xs font-medium text-zinc-600 hover:text-zinc-900 hover:bg-zinc-50 transition-colors cursor-pointer disabled:opacity-40 whitespace-nowrap shrink-0"
            title="刷新厂商列表"
          >
            <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${refreshing ? 'animate-spin' : ''}`} />
            <span>刷新</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setEditingProvider(null);
              setModalOpen(true);
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 transition-colors shadow-2xs cursor-pointer whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5 shrink-0" />
            <span>+ 添加厂商</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="flex items-start gap-2 p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs">
          <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
          <div className="flex-1">{error}</div>
        </div>
      )}

      {loading ? (
        <div className="py-14 flex flex-col items-center justify-center text-zinc-400 gap-2">
          <Loader2 className="w-6 h-6 animate-spin" />
          <span className="text-xs">加载厂商配置中...</span>
        </div>
      ) : providers.length === 0 ? (
        /* 空状态卡片：彻底移除未配置的预设大卡片，无配置时友好引导 */
        <div className="rounded-2xl border border-dashed border-zinc-200 bg-zinc-50/70 py-12 px-6 text-center">
          <div className="w-12 h-12 rounded-2xl bg-white border border-zinc-200 shadow-2xs flex items-center justify-center mx-auto mb-3 text-zinc-400">
            <Globe className="w-6 h-6 text-zinc-500" />
          </div>
          <h4 className="text-sm font-semibold text-zinc-800">尚未配置任何模型厂商</h4>
          <p className="text-xs text-zinc-500 mt-1 max-w-md mx-auto leading-relaxed">
            默认仅展示已生效的模型服务。添加官方厂商（如 DeepSeek、Claude、OpenAI、Gemini）或接入私有端点（Ollama、vLLM）后即可直接体验。
          </p>
          <div className="mt-5">
            <button
              type="button"
              onClick={() => {
                setEditingProvider(null);
                setModalOpen(true);
              }}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 transition-all shadow-2xs cursor-pointer whitespace-nowrap shrink-0"
            >
              <Plus className="w-4 h-4 shrink-0" />
              <span>+ 添加第一个模型厂商</span>
            </button>
          </div>
        </div>
      ) : (
        /* 已配置厂商列表：紧凑精致、不吃屏 */
        <div className="space-y-2.5">
          {providers.map((p) => {
            const presetMeta = findPresetById(p.id);
            const probeRes = probeResults[p.id];
            const isProbing = probingId === p.id;
            const modelsCount = p.models?.length || 0;

            return (
              <div
                key={p.id}
                className="rounded-xl border border-zinc-200 bg-white p-3.5 shadow-2xs hover:border-zinc-300 transition-all flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
              >
                {/* 厂商核心信息 */}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-semibold text-zinc-900 text-xs sm:text-sm whitespace-nowrap">
                      {p.name || presetMeta?.name || p.id}
                    </span>
                    <span className="px-1.5 py-0.5 rounded text-[10px] bg-zinc-100 text-zinc-600 font-mono whitespace-nowrap shrink-0">
                      {p.id}
                    </span>
                    {presetMeta ? (
                      <span className="px-1.5 py-0.5 rounded text-[10px] bg-sky-50 text-sky-700 font-medium border border-sky-100 whitespace-nowrap shrink-0">
                        {presetMeta.tag}
                      </span>
                    ) : (
                      <span className="px-1.5 py-0.5 rounded text-[10px] bg-purple-50 text-purple-700 font-medium border border-purple-100 whitespace-nowrap shrink-0">
                        自定义端点
                      </span>
                    )}

                    {/* 协议徽标 */}
                    <span className="px-1.5 py-0.5 rounded text-[10px] bg-zinc-100 text-zinc-600 font-mono whitespace-nowrap shrink-0">
                      {p.api || presetMeta?.apiProtocol || 'openai-completions'}
                    </span>

                    {/* 凭证状态 */}
                    {p.hasKey ? (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200/60 whitespace-nowrap shrink-0">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
                        <span>{p.apiKeyEnv ? `环境变量 $${p.apiKeyEnv}` : `凭据 ${p.apiKeyMask || '已配置'}`}</span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-zinc-100 text-zinc-500 border border-zinc-200/60 whitespace-nowrap shrink-0">
                        免密钥
                      </span>
                    )}
                  </div>

                  {/* 端点地址 */}
                  {p.baseUrl && (
                    <div className="mt-1 text-[11px] text-zinc-500 font-mono truncate">
                      端点: {p.baseUrl}
                    </div>
                  )}

                  {/* 模型标签简览 */}
                  {modelsCount > 0 && (
                    <div className="mt-2 flex items-center gap-1.5 flex-wrap">
                      <span className="text-[10.5px] text-zinc-400 whitespace-nowrap shrink-0">模型 ({modelsCount}):</span>
                      {p.models.slice(0, 4).map((m) => (
                        <span
                          key={m.id}
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-zinc-100 text-zinc-700 text-[10px] font-mono whitespace-nowrap shrink-0"
                          title={`上下文: ${m.contextWindow || '默认'}, 思考: ${m.reasoning ? '支持' : '不支持'}`}
                        >
                          <span>{m.id}</span>
                          {m.reasoning && (
                            <Sparkles className="w-2.5 h-2.5 text-amber-500 shrink-0" />
                          )}
                        </span>
                      ))}
                      {modelsCount > 4 && (
                        <span className="text-[10px] text-zinc-400 font-mono whitespace-nowrap shrink-0">
                          +{modelsCount - 4} 个模型
                        </span>
                      )}
                    </div>
                  )}

                  {/* 握手探测反馈 */}
                  {probeRes && (
                    <div className="mt-1.5 text-[11px]">
                      {probeRes.ok ? (
                        <span className="text-emerald-600 inline-flex items-center gap-1 whitespace-nowrap shrink-0">
                          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                          <span>连通正常 (HTTP {probeRes.status})</span>
                        </span>
                      ) : (
                        <span className="text-red-600 inline-flex items-center gap-1 whitespace-nowrap shrink-0">
                          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                          <span>连接受阻: {probeRes.error || `HTTP ${probeRes.status}`}</span>
                        </span>
                      )}
                    </div>
                  )}
                </div>

                {/* 行操作按钮 */}
                <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-center">
                  <button
                    type="button"
                    onClick={() => handleProbeRow(p)}
                    disabled={isProbing}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-zinc-200 bg-white text-xs font-medium text-zinc-700 hover:bg-zinc-50 cursor-pointer transition-colors disabled:opacity-40 whitespace-nowrap shrink-0"
                    title="测试与厂商端点的连通性"
                  >
                    {isProbing ? (
                      <Loader2 className="w-3 h-3 animate-spin text-zinc-500 shrink-0" />
                    ) : (
                      <Radio className="w-3 h-3 text-zinc-500 shrink-0" />
                    )}
                    <span>测试</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setEditingProvider(p);
                      setModalOpen(true);
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-zinc-200 bg-white text-xs font-medium text-zinc-700 hover:bg-zinc-50 cursor-pointer transition-colors whitespace-nowrap shrink-0"
                    title="编辑此厂商"
                  >
                    <Pencil className="w-3 h-3 text-zinc-500 shrink-0" />
                    <span>编辑</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setDeletingId(p.id);
                      setDeletingName(p.name || p.id);
                    }}
                    className="p-1.5 rounded-lg text-zinc-400 hover:text-red-600 hover:bg-red-50 cursor-pointer transition-colors shrink-0"
                    title="删除厂商配置"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Unified Add / Edit Provider Modal */}
      <EditProviderModal
        open={modalOpen}
        onOpenChange={(open) => {
          setModalOpen(open);
          if (!open) setEditingProvider(null);
        }}
        provider={editingProvider}
        onSaved={handleProviderSaved}
      />

      {/* Delete Confirmation Dialog */}
      <ConfirmDialog
        open={Boolean(deletingId)}
        onOpenChange={(open) => {
          if (!open && !deletingLoading) setDeletingId(null);
        }}
        title={`确定删除厂商配置「${deletingName}」？`}
        description="删除后将移除该厂商的所有凭据与自定义端点，当前依赖该厂商的 Bot 与对话将无法继续调用相应模型。"
        confirmText="确认删除"
        loading={deletingLoading}
        onConfirm={handleConfirmDelete}
      />
    </div>
  );
};
