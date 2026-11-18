import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Cpu,
  Globe,
  Loader2,
  Pencil,
  Plus,
  Radio,
  RefreshCw,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { deleteProvider, listProviders, probeProvider, refreshProviderModels } from '../../lib/api';
import type { ProviderProbeResult, ProviderSummary } from '../../types';
import { ConfirmDialog } from '../dialogs/ConfirmDialog';
import { EditProviderModal } from './EditProviderModal';
import { findPresetById, useBuiltinPresetsLoaded } from './presetProviders';
import { ModelVisibilitySettings } from './provider/ModelVisibilitySettings';
import { ProviderAccounts } from './provider/ProviderAccounts';

interface ProvidersTabProps {
  onProvidersChanged?: () => void | Promise<void>;
}

export function RefreshModelsButton({ busy, onRefresh }: { busy: boolean; onRefresh: () => void }) {
  return (
    <button
      type="button"
      onClick={onRefresh}
      disabled={busy}
      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[var(--border-subtle)] text-xs disabled:opacity-40 cursor-pointer"
      title="用已保存的凭据请求此厂商远端模型目录；不删除旧模型或覆盖自定义能力"
    >
      <RefreshCw className={`w-3 h-3 ${busy ? 'animate-spin' : ''}`} />
      <span>{busy ? '刷新中…' : '刷新模型'}</span>
    </button>
  );
}

export const ProvidersTab: React.FC<ProvidersTabProps> = ({ onProvidersChanged }) => {
  useBuiltinPresetsLoaded();
  const [providers, setProviders] = useState<ProviderSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshingIds, setRefreshingIds] = useState<Set<string>>(new Set());
  const [catalogResults, setCatalogResults] = useState<Record<string, { ok: boolean; message: string }>>({});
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
    setError(null);
    try {
      await deleteProvider(deletingId);
      setDeletingId(null);
      await loadAllProviders(true);
      if (onProvidersChanged) {
        await onProvidersChanged();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除失败');
    } finally {
      setDeletingLoading(false);
    }
  };

  const handleCatalogRefresh = async (provider: ProviderSummary) => {
    setRefreshingIds((prev) => new Set(prev).add(provider.id));
    setCatalogResults((prev) => { const next = { ...prev }; delete next[provider.id]; return next; });
    try {
      const result = await refreshProviderModels(provider.id);
      await loadAllProviders(true);
      setCatalogResults((prev) => ({ ...prev, [provider.id]: {
        ok: true,
        message: `远端返回 ${result.discovered} 个模型，新增 ${result.added} 个。原有模型与自定义能力已保留。新增模型能力未经完整核实，请在编辑中配置；订阅可见不代表 API key 可用。`,
      } }));
      await onProvidersChanged?.();
    } catch (err) {
      setCatalogResults((prev) => ({ ...prev, [provider.id]: {
        ok: false, message: err instanceof Error ? err.message : '刷新远端模型失败',
      } }));
    } finally {
      setRefreshingIds((prev) => { const next = new Set(prev); next.delete(provider.id); return next; });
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
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-[var(--border-subtle)]">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-[var(--text-primary)] tracking-tight flex items-center gap-1.5 whitespace-nowrap shrink-0">
              <Cpu className="w-4 h-4 text-[var(--text-secondary)] shrink-0" />
              <span>模型厂商 (Model Providers)</span>
            </h3>
            <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-secondary)] whitespace-nowrap shrink-0">
              {providers.length} 个已配置
            </span>
          </div>
          <p className="mt-1 text-xs text-[var(--text-muted)] leading-snug">
            管理当前生效的官方大模型凭据与私有推理端点，配置保存后系统会自动重载模型并在对话中生效。
          </p>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-center shrink-0">
          <button
            type="button"
            onClick={() => loadAllProviders(true)}
            disabled={loading || refreshing}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:opacity-40 whitespace-nowrap shrink-0"
            title="重新读取已保存的厂商配置（不请求远端模型目录）"
          >
            <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${refreshing ? 'animate-spin' : ''}`} />
            <span>重载配置</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setEditingProvider(null);
              setModalOpen(true);
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium hover:opacity-90 transition-opacity shadow-[var(--shadow-xs)] cursor-pointer whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5 shrink-0" />
            <span>+ 添加厂商</span>
          </button>
        </div>
      </div>

      <ModelVisibilitySettings />
      <ProviderAccounts onChanged={handleProviderSaved} />

      {error && (
        <div className="flex items-start gap-2 p-3 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-red-700 dark:text-red-300 text-xs">
          <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
          <div className="flex-1">{error}</div>
        </div>
      )}

      {loading ? (
        <div className="py-14 flex flex-col items-center justify-center text-[var(--text-muted)] gap-2">
          <Loader2 className="w-6 h-6 animate-spin" />
          <span className="text-xs">加载厂商配置中...</span>
        </div>
      ) : providers.length === 0 ? (
        /* 空状态卡片：彻底移除未配置的预设大卡片，无配置时友好引导 */
        <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface-2)] py-12 px-6 text-center">
          <div className="w-12 h-12 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-[var(--shadow-xs)] flex items-center justify-center mx-auto mb-3 text-[var(--text-muted)]">
            <Globe className="w-6 h-6 text-[var(--text-secondary)]" />
          </div>
          <h4 className="text-sm font-semibold text-[var(--text-primary)]">尚未配置任何模型厂商</h4>
          <p className="text-xs text-[var(--text-muted)] mt-1 max-w-md mx-auto leading-relaxed">
            默认仅展示已生效的模型服务。添加官方厂商（如 DeepSeek、Claude、OpenAI、Gemini）或接入私有端点（Ollama、vLLM）后即可直接体验。
          </p>
          <div className="mt-5">
            <button
              type="button"
              onClick={() => {
                setEditingProvider(null);
                setModalOpen(true);
              }}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium hover:opacity-90 transition-opacity shadow-[var(--shadow-xs)] cursor-pointer whitespace-nowrap shrink-0"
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
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 shadow-[var(--shadow-xs)] hover:border-[var(--border-strong)] transition-all flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
              >
                {/* 厂商核心信息 */}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-semibold text-[var(--text-primary)] text-xs sm:text-sm whitespace-nowrap">
                      {p.name || presetMeta?.name || p.id}
                    </span>
                    <span className="px-1.5 py-0.5 rounded text-[10px] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] font-mono whitespace-nowrap shrink-0">
                      {p.id}
                    </span>
                    {presetMeta ? (
                      <span className="px-1.5 py-0.5 rounded text-[10px] bg-sky-50 text-sky-700 font-medium border border-sky-200/60 dark:bg-sky-950/50 dark:text-sky-300 dark:border-sky-800/60 whitespace-nowrap shrink-0">
                        {presetMeta.tag}
                      </span>
                    ) : (
                      <span className="px-1.5 py-0.5 rounded text-[10px] bg-purple-50 text-purple-700 font-medium border border-purple-200/60 dark:bg-purple-950/50 dark:text-purple-300 dark:border-purple-800/60 whitespace-nowrap shrink-0">
                        自定义端点
                      </span>
                    )}

                    {/* 协议徽标 */}
                    <span className="px-1.5 py-0.5 rounded text-[10px] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] font-mono whitespace-nowrap shrink-0">
                      {p.api || presetMeta?.apiProtocol || 'openai-completions'}
                    </span>

                    {/* 凭证状态 */}
                    {p.hasKey ? (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200/60 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/60 whitespace-nowrap shrink-0">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
                        <span>{p.apiKeyEnv ? `环境变量 $${p.apiKeyEnv}` : `凭据 ${p.apiKeyMask || '已配置'}`}</span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-muted)] border border-[var(--border-subtle)] whitespace-nowrap shrink-0">
                        免密钥
                      </span>
                    )}
                  </div>

                  {/* 端点地址 */}
                  {p.baseUrl && (
                    <div className="mt-1 text-[11px] text-[var(--text-muted)] font-mono truncate">
                      端点: {p.baseUrl}
                    </div>
                  )}

                  {/* 模型标签简览 */}
                  {modelsCount > 0 && (
                    <div className="mt-2 flex items-center gap-1.5 flex-wrap">
                      <span className="text-[10.5px] text-[var(--text-muted)] whitespace-nowrap shrink-0">模型 ({modelsCount}):</span>
                      {p.models.slice(0, 4).map((m) => (
                        <span
                          key={m.id}
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--bg-surface-2)] text-[var(--text-primary)] text-[10px] font-mono whitespace-nowrap shrink-0"
                          title={m.catalogMetadata === 'unknown' ? '新发现模型：能力信息未知，请在编辑中核实配置；运行默认值不是厂商能力声明' : `上下文: ${m.contextWindow || '默认'}, 思考: ${m.reasoning ? '支持' : '不支持'}`}
                        >
                          <span>{m.id}</span>
                          {m.catalogMetadata === 'unknown' && <span>能力待核实</span>}
                          {m.reasoning && (
                            <Sparkles className="w-2.5 h-2.5 text-amber-500 shrink-0" />
                          )}
                        </span>
                      ))}
                      {modelsCount > 4 && (
                        <span className="text-[10px] text-[var(--text-muted)] font-mono whitespace-nowrap shrink-0">
                          +{modelsCount - 4} 个模型
                        </span>
                      )}
                    </div>
                  )}

                  {p.models.some((m) => m.catalogMetadata === 'unknown') && (
                    <p className="mt-2 text-[11px] text-amber-600">含能力待核实的新模型；远端 ID 不代表推理档位、上下文或价格已知。请编辑核实后使用。</p>
                  )}
                  {catalogResults[p.id] && (
                    <div role={catalogResults[p.id].ok ? 'status' : 'alert'} className={`mt-2 text-[11px] ${catalogResults[p.id].ok ? 'text-emerald-600' : 'text-red-600'}`}>
                      {catalogResults[p.id].message}
                    </div>
                  )}

                  {/* 握手探测反馈 */}
                  {probeRes && (
                    <div className="mt-1.5 text-[11px]">
                      {probeRes.ok ? (
                        <span className="text-emerald-600 dark:text-emerald-400 inline-flex items-center gap-1 whitespace-nowrap shrink-0">
                          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                          <span>连通正常 (HTTP {probeRes.status})</span>
                        </span>
                      ) : (
                        <span className="text-red-600 dark:text-red-400 inline-flex items-center gap-1 whitespace-nowrap shrink-0">
                          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                          <span>连接受阻: {probeRes.error || `HTTP ${probeRes.status}`}</span>
                        </span>
                      )}
                    </div>
                  )}
                </div>

                {/* 行操作按钮 */}
                <div className="flex flex-wrap items-center gap-1.5 shrink-0 self-end sm:self-center">
                  <RefreshModelsButton busy={refreshingIds.has(p.id)} onRefresh={() => handleCatalogRefresh(p)} />
                  <button
                    type="button"
                    onClick={() => handleProbeRow(p)}
                    disabled={isProbing}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-colors disabled:opacity-40 whitespace-nowrap shrink-0"
                    title="测试与厂商端点的连通性"
                  >
                    {isProbing ? (
                      <Loader2 className="w-3 h-3 animate-spin text-[var(--text-muted)] shrink-0" />
                    ) : (
                      <Radio className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                    )}
                    <span>测试</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setEditingProvider(p);
                      setModalOpen(true);
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-colors whitespace-nowrap shrink-0"
                    title="编辑此厂商"
                  >
                    <Pencil className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                    <span>编辑</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setDeletingId(p.id);
                      setDeletingName(p.name || p.id);
                    }}
                    className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 cursor-pointer transition-colors shrink-0"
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
