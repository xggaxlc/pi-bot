import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Cpu,
  Package,
  RefreshCw,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { Switch } from '../../../ui/Switch';
import {
  fetchKernelPluginBackups,
  fetchKernelPlugins,
  installKernelPluginDeps,
  reloadKernelPlugin,
  reloadKernelPlugins,
  rollbackKernelPlugin,
  uninstallKernelPlugin,
  updateKernelPluginState,
  type KernelPluginBackupItem,
} from '../../../lib/api';
import { useI18n } from '../../../lib/i18n';
import {
  applySavedSection,
  isConfigDraftDirty,
  isScopeDraftDirty,
  mergeDraftSection,
  type DraftSection,
} from './kernelPluginDrafts';
import { kernelClientPluginLoader } from '../../../plugins/clientLoader';
import type {
  BotConfig,
  ExtensionScope,
  KernelPluginStatus,
  KernelPluginView,
  KernelServiceSummary,
} from '../../../types';

interface KernelPluginsSectionProps {
  bots?: BotConfig[];
}

function statusPillClass(status: KernelPluginStatus): string {
  switch (status) {
    case 'active':
      return 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/25';
    case 'pending':
      return 'bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/25';
    case 'error':
      return 'bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/25';
    case 'disabled':
    default:
      return 'bg-[var(--bg-subtle)] text-[var(--text-muted)] border-[var(--border-subtle)]';
  }
}

export const KernelPluginsSection: React.FC<KernelPluginsSectionProps> = ({ bots = [] }) => {
  const { t } = useI18n();
  const [plugins, setPlugins] = useState<KernelPluginView[]>([]);
  const [services, setServices] = useState<KernelServiceSummary[]>([]);
  const [safeMode, setSafeMode] = useState(false);
  const [loading, setLoading] = useState(true);
  const [reloading, setReloading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [servicesOpen, setServicesOpen] = useState(false);
  const [scopeState, setScopeState] = useState<DraftSection<ExtensionScope>>({ drafts: {}, bases: {} });
  const [configState, setConfigState] = useState<DraftSection<Record<string, unknown>>>({ drafts: {}, bases: {} });
  const scopeDrafts = scopeState.drafts;
  const configDrafts = configState.drafts;
  const setScopeDrafts = useCallback(
    (action: React.SetStateAction<Record<string, ExtensionScope>>) => {
      setScopeState((prev) => ({
        ...prev,
        drafts: typeof action === 'function' ? action(prev.drafts) : action,
      }));
    },
    [],
  );
  const setConfigDrafts = useCallback(
    (action: React.SetStateAction<Record<string, Record<string, unknown>>>) => {
      setConfigState((prev) => ({
        ...prev,
        drafts: typeof action === 'function' ? action(prev.drafts) : action,
      }));
    },
    [],
  );
  const [backupsById, setBackupsById] = useState<Record<string, KernelPluginBackupItem[]>>({});
  const [confirmUninstallId, setConfirmUninstallId] = useState<string | null>(null);

  const applySnapshot = useCallback(
    (nextPlugins: KernelPluginView[], nextServices: KernelServiceSummary[], nextSafe?: boolean) => {
      setPlugins(nextPlugins);
      setServices(nextServices);
      if (nextSafe !== undefined) setSafeMode(nextSafe);
      setScopeState((prev) =>
        mergeDraftSection(prev, nextPlugins, (p) => p.scope, (v) => ({ ...v }), isScopeDraftDirty),
      );
      setConfigState((prev) =>
        mergeDraftSection(prev, nextPlugins, (p) => p.config, (v) => ({ ...v }), isConfigDraftDirty),
      );
    },
    [],
  );

  const applySavedPatch = useCallback(
    (
      id: string,
      patch: { scope?: ExtensionScope; config?: Record<string, unknown> },
      submittedDrafts: { scope?: ExtensionScope; config?: Record<string, unknown> },
      plugin: KernelPluginView | undefined,
    ) => {
      if (!plugin) return;
      if (patch.scope && submittedDrafts.scope) {
        const confirmed = plugin.scope;
        setScopeState((prev) =>
          applySavedSection(prev, id, submittedDrafts.scope!, confirmed, (v) => ({ ...v })),
        );
      }
      if (patch.config && submittedDrafts.config) {
        const confirmed = plugin.config;
        setConfigState((prev) =>
          applySavedSection(prev, id, submittedDrafts.config!, confirmed, (v) => ({ ...v })),
        );
      }
    },
    [],
  );

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await fetchKernelPlugins();
      applySnapshot(res.plugins ?? [], res.services ?? [], Boolean(res.safeMode));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('kplug.loadFail'));
    } finally {
      setLoading(false);
    }
  }, [applySnapshot, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadBackups = useCallback(async (id: string) => {
    try {
      const res = await fetchKernelPluginBackups(id);
      const list = Array.isArray(res) ? res : (res?.backups ?? []);
      setBackupsById((prev) => ({ ...prev, [id]: list }));
    } catch {
      setBackupsById((prev) => ({ ...prev, [id]: [] }));
    }
  }, []);

  const handleReloadAll = useCallback(async () => {
    setReloading(true);
    setError(null);
    setNotice(null);
    try {
      const res = await reloadKernelPlugins();
      applySnapshot(res.plugins ?? [], res.services ?? [], Boolean(res.safeMode));
      void kernelClientPluginLoader.sync();
      setNotice(t('kplug.reloaded'));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('kplug.loadFail'));
    } finally {
      setReloading(false);
    }
  }, [applySnapshot, t]);

  const handleReloadOne = useCallback(
    async (id: string) => {
      setBusyId(id);
      setError(null);
      setNotice(null);
      try {
        const res = await reloadKernelPlugin(id);
        if (res.plugins) {
          applySnapshot(res.plugins, res.services ?? services);
        } else {
          await load();
        }
        void kernelClientPluginLoader.sync();
        setNotice(t('kplug.reloadedOne', { id }));
      } catch (err) {
        setError(err instanceof Error ? err.message : t('kplug.saveFail'));
      } finally {
        setBusyId(null);
      }
    },
    [applySnapshot, load, services, t],
  );

  const handleUpdate = useCallback(
    async (id: string, patch: { enabled?: boolean; scope?: ExtensionScope; config?: Record<string, unknown> }) => {
      setBusyId(id);
      setError(null);
      setNotice(null);
      try {
        const res = await updateKernelPluginState(id, patch);
        if (res.plugins) {
          applySnapshot(res.plugins, res.services ?? services);
        } else {
          await load();
        }
        if (patch.scope || patch.config) {
          applySavedPatch(
            id,
            patch,
            { scope: scopeDrafts[id], config: configDrafts[id] },
            res.plugins?.find((p) => p.id === id) ?? res.plugin,
          );
        }
        void kernelClientPluginLoader.sync();
        if (patch.scope || patch.config) {
          setNotice(t('kplug.stateSaved', { id }));
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : t('kplug.saveFail'));
      } finally {
        setBusyId(null);
      }
    },
    [applySavedPatch, applySnapshot, configDrafts, load, scopeDrafts, services, t],
  );

  const handleRollback = useCallback(
    async (id: string, stamp?: string) => {
      setBusyId(id);
      setError(null);
      setNotice(null);
      try {
        const res = await rollbackKernelPlugin(id, stamp);
        if (!res.ok) {
          throw new Error(res.error ?? t('kplug.saveFail'));
        }
        if (res.plugins) {
          applySnapshot(res.plugins, res.services ?? services);
        } else {
          await load();
        }
        void kernelClientPluginLoader.sync();
        void loadBackups(id);
        setNotice(t('kplug.rolledBack', { id, stamp: res.restoredFrom ?? stamp ?? '' }));
      } catch (err) {
        setError(err instanceof Error ? err.message : t('kplug.saveFail'));
      } finally {
        setBusyId(null);
      }
    },
    [applySnapshot, load, loadBackups, services, t],
  );

  const handleInstallDeps = useCallback(
    async (id: string) => {
      setBusyId(id);
      setError(null);
      setNotice(null);
      try {
        const res = await installKernelPluginDeps(id);
        if (!res.ok) throw new Error(res.error ?? t('kplug.depsInstallFail'));
        if (res.plugins) applySnapshot(res.plugins, res.services ?? services);
        else await load();
        void kernelClientPluginLoader.sync();
        setNotice(t('kplug.depsInstalled', { id }));
      } catch (err) {
        setError(err instanceof Error ? err.message : t('kplug.depsInstallFail'));
      } finally {
        setBusyId(null);
      }
    },
    [applySnapshot, load, services, t],
  );

  const handleUninstall = useCallback(
    async (id: string) => {
      setBusyId(id);
      setError(null);
      setNotice(null);
      try {
        const res = await uninstallKernelPlugin(id);
        if (!res.ok) {
          throw new Error(res.error ?? t('kplug.saveFail'));
        }
        if (res.plugins) {
          applySnapshot(res.plugins, res.services ?? services);
        } else {
          await load();
        }
        setExpandedIds((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
        setScopeState((prev) => {
          const drafts = { ...prev.drafts };
          const bases = { ...prev.bases };
          delete drafts[id];
          delete bases[id];
          return { drafts, bases };
        });
        setConfigState((prev) => {
          const drafts = { ...prev.drafts };
          const bases = { ...prev.bases };
          delete drafts[id];
          delete bases[id];
          return { drafts, bases };
        });
        setBackupsById((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
        setConfirmUninstallId((prev) => (prev === id ? null : prev));
        void kernelClientPluginLoader.sync();
        setNotice(t('kplug.uninstalled', { id }));
      } catch (err) {
        setError(err instanceof Error ? err.message : t('kplug.saveFail'));
      } finally {
        setBusyId(null);
      }
    },
    [applySnapshot, load, services, t],
  );

  const toggleExpand = (plugin: KernelPluginView) => {
    const nextOpen = !expandedIds[plugin.id];
    setExpandedIds((prev) => ({ ...prev, [plugin.id]: nextOpen }));
    if (nextOpen) {
      setScopeState((prev) =>
        isScopeDraftDirty(prev.drafts, prev.bases, plugin.id)
          ? prev
          : {
              drafts: { ...prev.drafts, [plugin.id]: plugin.scope },
              bases: { ...prev.bases, [plugin.id]: plugin.scope },
            },
      );
      setConfigState((prev) =>
        isConfigDraftDirty(prev.drafts, prev.bases, plugin.id)
          ? prev
          : {
              drafts: { ...prev.drafts, [plugin.id]: { ...plugin.config } },
              bases: { ...prev.bases, [plugin.id]: { ...plugin.config } },
            },
      );
      if (!plugin.builtin) {
        void loadBackups(plugin.id);
      }
    } else if (confirmUninstallId === plugin.id) {
      setConfirmUninstallId(null);
    }
  };

  return (
    <section className="space-y-3 pt-4 mt-4 border-t border-[var(--border-subtle)]" data-kernel-plugins-section>
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b border-[var(--border-subtle)]">
        <div>
          <h3 className="text-sm font-semibold text-[var(--text-primary)] tracking-tight flex items-center gap-1.5">
            <Cpu className="w-4 h-4 text-[var(--text-secondary)]" />
            <span>{t('kplug.title')}</span>
          </h3>
          <p className="text-[11.5px] text-[var(--text-muted)] mt-0.5 leading-relaxed">{t('kplug.desc')}</p>
        </div>

        <button
          type="button"
          onClick={() => void handleReloadAll()}
          disabled={reloading || loading}
          className="p-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 transition-colors shrink-0 self-start sm:self-auto cursor-pointer"
          title={reloading ? t('kplug.reloading') : t('kplug.rescan')}
          aria-label={reloading ? t('kplug.reloading') : t('kplug.rescan')}
        >
          <RefreshCw className={`w-3.5 h-3.5 ${reloading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {safeMode && (
        <div
          role="status"
          className="rounded-[var(--radius-md)] border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200 flex items-center gap-2"
        >
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>{t('kplug.safeMode')}</span>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-[var(--radius-md)] border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300 flex items-center gap-2"
        >
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          <span className="break-words">{error}</span>
        </div>
      )}

      {notice && (
        <div
          role="status"
          className="rounded-[var(--radius-md)] border border-emerald-500/25 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300"
        >
          {notice}
        </div>
      )}

      {!loading && plugins.length === 0 && (
        <div className="rounded-[var(--radius-md)] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-4 text-center text-xs text-[var(--text-muted)]">
          {t('kplug.empty')}
        </div>
      )}

      <div className="space-y-2">
        {plugins.map((plugin) => {
          const expanded = Boolean(expandedIds[plugin.id]);
          const busy = busyId === plugin.id;
          const scopeDraft = scopeDrafts[plugin.id] ?? plugin.scope;
          const cfgDraft = configDrafts[plugin.id] ?? plugin.config;
          const statusLabel = t(`kplug.status.${plugin.status}` as 'kplug.status.active');

          return (
            <div
              key={plugin.id}
              data-kernel-plugin-card={plugin.id}
              className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden"
            >
              <div className="flex items-start justify-between gap-3 px-3 py-2.5">
                <button
                  type="button"
                  onClick={() => toggleExpand(plugin)}
                  className="flex items-start gap-2 text-left min-w-0 flex-1 cursor-pointer"
                >
                  {expanded ? (
                    <ChevronDown className="w-3.5 h-3.5 mt-0.5 text-[var(--text-muted)] shrink-0" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5 mt-0.5 text-[var(--text-muted)] shrink-0" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-semibold text-[var(--text-primary)]">{plugin.name}</span>
                      <span className="text-[10.5px] font-mono text-[var(--text-muted)]">
                        {plugin.id}@{plugin.version}
                      </span>
                      {plugin.builtin && (
                        <span
                          className="text-[10px] px-1.5 py-0.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] font-medium"
                          data-kernel-plugin-builtin=""
                        >
                          {t('kplug.builtin')}
                        </span>
                      )}
                      <span
                        className={`text-[10px] px-1.5 py-0.5 rounded-full border font-medium ${statusPillClass(plugin.status)}`}
                      >
                        {statusLabel}
                      </span>
                      {plugin.clientEntry && (
                        <span
                          className="text-[10px] px-1.5 py-0.5 rounded-full border border-sky-500/25 bg-sky-500/12 text-sky-700 dark:text-sky-300 font-mono font-medium"
                          title={plugin.clientEntry}
                        >
                          {t('kplug.uiBundle')}
                          {plugin.clientBundleHash ? ` · ${plugin.clientBundleHash.slice(0, 7)}` : ''}
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-[var(--text-muted)] mt-0.5 leading-snug">{plugin.description}</p>
                    {plugin.missingServices.length > 0 && (
                      <p className="text-[10.5px] text-amber-700 dark:text-amber-300 mt-1">
                        {t('kplug.missing')}: {plugin.missingServices.join(', ')}
                      </p>
                    )}
                    {plugin.error && (
                      <p className="text-[10.5px] text-rose-700 dark:text-rose-300 mt-1 break-words font-mono">
                        {plugin.error}
                      </p>
                    )}
                  </div>
                </button>

                <div className="flex items-center gap-2 shrink-0 pt-0.5">
                  <button
                    type="button"
                    onClick={() => void handleReloadOne(plugin.id)}
                    disabled={busy}
                    className="px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
                    title={t('kplug.reloadOne')}
                  >
                    {busy ? '…' : t('kplug.reloadOne')}
                  </button>
                  <Switch
                    checked={plugin.enabled}
                    disabled={busy}
                    onCheckedChange={(checked) => void handleUpdate(plugin.id, { enabled: checked })}
                    aria-label={plugin.name}
                  />
                </div>
              </div>

              {expanded && (
                <div className="px-3 pb-3 pt-2 border-t border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_50%,transparent)] space-y-2.5 text-[11px]">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <div>
                      <span className="text-[var(--text-muted)]">{t('kplug.inject')}: </span>
                      <span className="font-mono text-[var(--text-primary)]">
                        {plugin.inject.length > 0 ? plugin.inject.join(', ') : '—'}
                      </span>
                    </div>
                    <div>
                      <span className="text-[var(--text-muted)]">{t('kplug.provides')}: </span>
                      <span className="font-mono text-[var(--text-primary)]">
                        {plugin.provides.length > 0 ? plugin.provides.join(', ') : '—'}
                      </span>
                    </div>
                  </div>

                  {plugin.registeredTools.length > 0 && (
                    <div>
                      <div className="text-[var(--text-muted)] mb-1">{t('kplug.tools')}</div>
                      <div className="flex flex-wrap gap-1">
                        {plugin.registeredTools.map((tool) => (
                          <span
                            key={tool.name}
                            className="px-1.5 py-0.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] font-mono text-[10.5px] text-[var(--text-secondary)]"
                          >
                            {tool.name} ({tool.risk}
                            {tool.native ? ' · native' : ''}
                            {tool.acp ? ' · acp' : ''})
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  {plugin.registeredRoutes.length > 0 && (
                    <div>
                      <div className="text-[var(--text-muted)] mb-1">{t('kplug.routes')}</div>
                      <div className="flex flex-wrap gap-1">
                        {plugin.registeredRoutes.map((route) => (
                          <span
                            key={`${route.kind}:${route.prefix}`}
                            className="px-1.5 py-0.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] font-mono text-[10.5px] text-[var(--text-secondary)]"
                          >
                            {route.kind}: {route.prefix}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="space-y-1.5 pt-2 border-t border-[var(--border-subtle)]">
                    <div className="flex items-center gap-1.5">
                      {(['global', 'selected', 'off'] as const).map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          onClick={() =>
                            setScopeDrafts((s) => ({
                              ...s,
                              [plugin.id]:
                                mode === 'selected'
                                  ? { scope: mode, bots: scopeDraft.bots ?? [] }
                                  : mode === 'off'
                                    ? { scope: mode }
                                    : { ...scopeDraft, scope: mode },
                            }))
                          }
                          className={`px-2 py-0.5 rounded-[var(--radius-sm)] border text-[11px] cursor-pointer ${
                            scopeDraft.scope === mode
                              ? 'border-[var(--accent-brand)] bg-[color-mix(in_srgb,var(--accent-brand)_10%,transparent)] text-[var(--text-primary)] font-medium'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)]'
                          }`}
                        >
                          {t(`kplug.scope.${mode}` as 'kplug.scope.global')}
                        </button>
                      ))}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleUpdate(plugin.id, { scope: scopeDraft })}
                        className="ml-auto px-2.5 py-0.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-[11px] font-medium disabled:opacity-50 cursor-pointer"
                      >
                        {t('kplug.scope.save')}
                      </button>
                    </div>
                    {scopeDraft.scope === 'selected' && bots.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {bots.map((bot) => {
                          const checked = Boolean(scopeDraft.bots?.includes(bot.id));
                          return (
                            <label
                              key={bot.id}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] cursor-pointer"
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => {
                                  const next = new Set(scopeDraft.bots ?? []);
                                  if (checked) next.delete(bot.id);
                                  else next.add(bot.id);
                                  setScopeDrafts((s) => ({
                                    ...s,
                                    [plugin.id]: { ...scopeDraft, bots: [...next] },
                                  }));
                                }}
                              />
                              <span>{bot.name}</span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {plugin.configSchema && plugin.configSchema.length > 0 && (
                    <div className="space-y-2 pt-2 border-t border-[var(--border-subtle)]">
                      <div className="font-medium text-[var(--text-secondary)]">{t('kplug.cfg.title')}</div>
                      {plugin.configSchema.map((field) => {
                        const val = cfgDraft[field.key];
                        return (
                          <div key={field.key} className="space-y-1">
                            <label className="block text-[11px] text-[var(--text-primary)]">{field.label}</label>
                            {field.description && (
                              <p className="text-[10.5px] text-[var(--text-muted)] leading-snug">{field.description}</p>
                            )}
                            {field.type === 'boolean' ? (
                              <Switch
                                checked={Boolean(val)}
                                onCheckedChange={(checked) =>
                                  setConfigDrafts((c) => ({
                                    ...c,
                                    [plugin.id]: { ...cfgDraft, [field.key]: checked },
                                  }))
                                }
                              />
                            ) : field.type === 'select' ? (
                              <select
                                value={String(val ?? '')}
                                onChange={(e) =>
                                  setConfigDrafts((c) => ({
                                    ...c,
                                    [plugin.id]: { ...cfgDraft, [field.key]: e.target.value },
                                  }))
                                }
                                className="w-full rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px]"
                              >
                                {(field.options ?? []).map((opt) => (
                                  <option key={opt.value} value={opt.value}>
                                    {opt.label}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <input
                                type={field.type === 'number' ? 'number' : 'text'}
                                value={val === undefined || val === null ? '' : String(val)}
                                onChange={(e) =>
                                  setConfigDrafts((c) => ({
                                    ...c,
                                    [plugin.id]: {
                                      ...cfgDraft,
                                      [field.key]: e.target.value,
                                    },
                                  }))
                                }
                                className="w-full rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px]"
                              />
                            )}
                          </div>
                        );
                      })}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          const nextConfig: Record<string, unknown> = { ...cfgDraft };
                          for (const field of plugin.configSchema ?? []) {
                            if (field.type !== 'number') continue;
                            const raw = nextConfig[field.key];
                            if (typeof raw === 'number') {
                              if (!Number.isFinite(raw)) {
                                if (typeof field.default === 'number') nextConfig[field.key] = field.default;
                                else delete nextConfig[field.key];
                              }
                              continue;
                            }
                            const trimmed = typeof raw === 'string' ? raw.trim() : '';
                            if (!trimmed) {
                              if (typeof field.default === 'number') nextConfig[field.key] = field.default;
                              else delete nextConfig[field.key];
                              continue;
                            }
                            const parsed = Number(trimmed);
                            if (Number.isFinite(parsed)) {
                              nextConfig[field.key] = parsed;
                            } else if (typeof field.default === 'number') {
                              nextConfig[field.key] = field.default;
                            } else {
                              delete nextConfig[field.key];
                            }
                          }
                          void handleUpdate(plugin.id, { config: nextConfig });
                        }}
                        className="px-2.5 py-1 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-[11px] font-medium disabled:opacity-50 cursor-pointer"
                      >
                        {t('kplug.cfg.save')}
                      </button>
                    </div>
                  )}

                  {plugin.builtin ? (
                    <div className="pt-2 border-t border-[var(--border-subtle)] text-[10.5px] text-[var(--text-muted)]">
                      {t('kplug.builtinHint')}
                    </div>
                  ) : (
                    <div className="pt-2 border-t border-[var(--border-subtle)] flex items-center justify-end gap-2 flex-wrap">
                      {plugin.hasPackageJson && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleInstallDeps(plugin.id)}
                          data-kernel-plugin-install-deps={plugin.id}
                          className="mr-auto inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 cursor-pointer"
                          title={plugin.hasNodeModules ? t('kplug.depsReady') : t('kplug.depsMissing')}
                        >
                          <Package className="w-3 h-3" />
                          <span>{busy ? t('kplug.installingDeps') : t('kplug.installDeps')}</span>
                        </button>
                      )}
                      {(backupsById[plugin.id]?.length ?? 0) > 0 && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleRollback(plugin.id, backupsById[plugin.id]?.[0]?.stamp)}
                          title={backupsById[plugin.id]?.[0]?.stamp}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 cursor-pointer"
                        >
                          <RotateCcw className="w-3 h-3" />
                          <span>{t('kplug.rollback')}</span>
                        </button>
                      )}

                      {confirmUninstallId === plugin.id ? (
                        <>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setConfirmUninstallId(null)}
                            className="px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
                          >
                            {t('kplug.cancel')}
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleUninstall(plugin.id)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border border-rose-500/40 bg-rose-500/15 text-[11px] font-medium text-rose-700 dark:text-rose-300 hover:bg-rose-500/25 disabled:opacity-50 cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                            <span>{t('kplug.uninstallConfirm')}</span>
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setConfirmUninstallId(plugin.id)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border border-rose-500/25 bg-[var(--bg-surface)] text-[11px] text-rose-700 dark:text-rose-300 hover:bg-rose-500/10 disabled:opacity-50 cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                          <span>{t('kplug.uninstall')}</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Collapsible Active Kernel Services Drawer */}
      <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <button
          type="button"
          onClick={() => setServicesOpen((prev) => !prev)}
          className="w-full flex items-center gap-1.5 px-3 py-2 text-[11.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
        >
          {servicesOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
          <span>{t('kplug.servicesTitle', { count: services.length })}</span>
        </button>
        {servicesOpen && (
          <div className="px-3 pb-2.5 pt-1 border-t border-[var(--border-subtle)] flex flex-wrap gap-1.5">
            {services.map((svc) => (
              <span
                key={svc.name}
                className="px-2 py-0.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] font-mono text-[10.5px] text-[var(--text-secondary)]"
              >
                {svc.name}{' '}
                <span className="text-[var(--text-muted)]">
                  ({svc.providerPluginId === 'core' ? t('kplug.core') : svc.providerPluginId})
                </span>
              </span>
            ))}
          </div>
        )}
      </div>
    </section>
  );
};
