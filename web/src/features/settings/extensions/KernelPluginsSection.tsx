import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, AlertTriangle, Cpu, RefreshCw } from 'lucide-react';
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
  createKeyedLatestGuard,
  isConfigDraftDirty,
  isScopeDraftDirty,
  mergeDraftSection,
  type DraftSection,
  type KeyedLatestGuard,
} from './kernelPluginDrafts';
import { KernelServicesDrawer } from './KernelServicesDrawer';
import { KernelPluginUploadButton } from './KernelPluginPackageActions';
import { KernelPluginCard } from './KernelPluginCard';
import { KernelPluginUninstallDialog } from './KernelPluginUninstallDialog';
import { kernelClientPluginLoader } from '../../../plugins/clientLoader';
import type {
  BotConfig,
  ExtensionScope,
  KernelPluginView,
  KernelServiceSummary,
} from '../../../types';

interface KernelPluginsSectionProps {
  bots?: BotConfig[];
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
  const [loadFailed, setLoadFailed] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const expandedIdsRef = useRef<Record<string, boolean>>({});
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
  const [backupsLoadingById, setBackupsLoadingById] = useState<Record<string, boolean>>({});
  const [backupsStaleById, setBackupsStaleById] = useState<Record<string, boolean>>({});
  const backupGuardRef = useRef<KeyedLatestGuard | null>(null);
  const getBackupGuard = useCallback(() => {
    if (!backupGuardRef.current) backupGuardRef.current = createKeyedLatestGuard();
    return backupGuardRef.current;
  }, []);
  const [uninstallTargetId, setUninstallTargetId] = useState<string | null>(null);
  const uninstallTarget = plugins.find((p) => p.id === uninstallTargetId && !p.builtin) ?? null;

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

  const filterLatestBackupIds = useCallback((ids: readonly string[], tokens?: Map<string, number>) => {
    const guard = getBackupGuard();
    return ids.filter((id) => {
      if (!tokens) return true;
      const token = tokens.get(id);
      return token !== undefined && guard.isLatest(id, token);
    });
  }, [getBackupGuard]);

  const clearBackupsLoading = useCallback((ids: readonly string[], tokens?: Map<string, number>) => {
    const toClear = filterLatestBackupIds(ids, tokens);
    if (toClear.length === 0) return;
    setBackupsLoadingById((prev) => {
      let next: Record<string, boolean> | null = null;
      for (const id of toClear) {
        if (prev[id]) {
          next ??= { ...prev };
          delete next[id];
        }
      }
      return next ?? prev;
    });
  }, [filterLatestBackupIds]);

  const markBackupsStale = useCallback((ids: readonly string[], tokens?: Map<string, number>) => {
    const toMark = filterLatestBackupIds(ids, tokens);
    if (toMark.length === 0) return;
    setBackupsStaleById((prev) => {
      let next: Record<string, boolean> | null = null;
      for (const id of toMark) {
        if (!prev[id]) {
          next ??= { ...prev };
          next[id] = true;
        }
      }
      return next ?? prev;
    });
  }, [filterLatestBackupIds]);

  const clearBackupsStale = useCallback((ids: readonly string[]) => {
    if (ids.length === 0) return;
    setBackupsStaleById((prev) => {
      let next: Record<string, boolean> | null = null;
      for (const id of ids) {
        if (prev[id]) {
          next ??= { ...prev };
          delete next[id];
        }
      }
      return next ?? prev;
    });
  }, []);

  const invalidateBackups = useCallback((ids: readonly string[]) => {
    if (ids.length === 0) return;
    const guard = getBackupGuard();
    for (const id of ids) guard.invalidate(id);
    clearBackupsLoading(ids);
  }, [clearBackupsLoading, getBackupGuard]);

  const loadBackups = useCallback(async (id: string) => {
    const guard = getBackupGuard();
    const token = guard.begin(id);
    setBackupsLoadingById((prev) => (prev[id] ? prev : { ...prev, [id]: true }));
    try {
      const res = await fetchKernelPluginBackups(id);
      if (!guard.isLatest(id, token)) return;
      const list = Array.isArray(res) ? res : (res?.backups ?? []);
      setBackupsById((prev) => ({ ...prev, [id]: list }));
      setBackupsStaleById((prev) => {
        if (!prev[id]) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
    } catch {
      if (!guard.isLatest(id, token)) return;
      setBackupsStaleById((prev) => (prev[id] ? prev : { ...prev, [id]: true }));
    } finally {
      if (guard.isLatest(id, token)) {
        setBackupsLoadingById((prev) => {
          if (!prev[id]) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }
    }
  }, [getBackupGuard]);

  const refreshExpandedBackups = useCallback(
    async (targetIds: readonly string[], list: readonly KernelPluginView[]) => {
      const toRefresh = targetIds.filter((id) => {
        if (!expandedIdsRef.current[id]) return false;
        const item = list.find((p) => p.id === id);
        return Boolean(item && !item.builtin);
      });
      await Promise.all(toRefresh.map((id) => loadBackups(id)));
    },
    [loadBackups],
  );

  const load = useCallback(
    async (options?: { refreshExpandedBackups?: boolean; targetId?: string }) => {
      setError(null);
      setLoadFailed(false);
      const candidateBackupIds = options?.refreshExpandedBackups
        ? (options.targetId ? [options.targetId] : Object.keys(expandedIdsRef.current)).filter(
            (id) => Boolean(expandedIdsRef.current[id]),
          )
        : [];
      const pendingBackupTokens = new Map<string, number>();
      if (candidateBackupIds.length > 0) {
        const guard = getBackupGuard();
        for (const id of candidateBackupIds) pendingBackupTokens.set(id, guard.begin(id));
        setBackupsLoadingById((prev) => {
          const next = { ...prev };
          for (const id of candidateBackupIds) next[id] = true;
          return next;
        });
      }
      try {
        const res = await fetchKernelPlugins();
        const nextPlugins = res.plugins ?? [];
        applySnapshot(nextPlugins, res.services ?? [], Boolean(res.safeMode));
        if (candidateBackupIds.length > 0) {
          await refreshExpandedBackups(candidateBackupIds, nextPlugins);
          clearBackupsLoading(candidateBackupIds, pendingBackupTokens);
        }
      } catch (err) {
        if (candidateBackupIds.length > 0) {
          clearBackupsLoading(candidateBackupIds, pendingBackupTokens);
          markBackupsStale(candidateBackupIds, pendingBackupTokens);
        }
        setLoadFailed(true);
        setError(err instanceof Error ? err.message : t('kplug.loadFail'));
      } finally {
        setLoading(false);
      }
    },
    [applySnapshot, clearBackupsLoading, getBackupGuard, markBackupsStale, refreshExpandedBackups, t],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const handleReloadAll = useCallback(async () => {
    setReloading(true);
    setError(null);
    setLoadFailed(false);
    setNotice(null);
    try {
      const res = await reloadKernelPlugins();
      const nextPlugins = res.plugins ?? [];
      applySnapshot(nextPlugins, res.services ?? [], Boolean(res.safeMode));
      await refreshExpandedBackups(Object.keys(expandedIdsRef.current), nextPlugins);
      void kernelClientPluginLoader.sync();
      setNotice(t('kplug.reloaded'));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('kplug.loadFail'));
    } finally {
      setReloading(false);
    }
  }, [applySnapshot, refreshExpandedBackups, t]);

  const handleReloadOne = useCallback(
    async (id: string) => {
      setBusyId(id);
      setError(null);
      setLoadFailed(false);
      setNotice(null);
      try {
        const res = await reloadKernelPlugin(id);
        if (res.plugins) {
          applySnapshot(res.plugins, res.services ?? services);
          await refreshExpandedBackups([id], res.plugins);
        } else {
          await load({ refreshExpandedBackups: true, targetId: id });
        }
        void kernelClientPluginLoader.sync();
        setNotice(t('kplug.reloadedOne', { id }));
      } catch (err) {
        setError(err instanceof Error ? err.message : t('kplug.saveFail'));
      } finally {
        setBusyId(null);
      }
    },
    [applySnapshot, load, refreshExpandedBackups, services, t],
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
      if (backupsLoadingById[id] || backupsStaleById[id]) return;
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
    [applySnapshot, backupsLoadingById, backupsStaleById, load, loadBackups, services, t],
  );

  const handleInstallDeps = useCallback(
    async (id: string) => {
      setBusyId(id);
      setError(null);
      setNotice(null);
      try {
        const res = await installKernelPluginDeps(id);
        if (!res.ok) throw new Error(res.error ?? t('kplug.depsInstallFail'));
        if (res.plugins) {
          applySnapshot(res.plugins, res.services ?? services);
          await refreshExpandedBackups([id], res.plugins);
        } else {
          await load({ refreshExpandedBackups: true, targetId: id });
        }
        void kernelClientPluginLoader.sync();
        const inSafeMode = Boolean(res.safeMode || res.reloaded === false || safeMode);
        setNotice(
          t(
            inSafeMode
              ? 'kplug.pkg.depsInstalledSafeMode'
              : res.restartRequired
                ? 'kplug.depsInstalledRestart'
                : 'kplug.depsInstalled',
            { id },
          ),
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : t('kplug.depsInstallFail'));
      } finally {
        setBusyId(null);
      }
    },
    [applySnapshot, load, refreshExpandedBackups, safeMode, services, t],
  );

  const handleUninstall = useCallback(
    async (id: string): Promise<boolean> => {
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
        const nextExpanded = { ...expandedIdsRef.current };
        delete nextExpanded[id];
        expandedIdsRef.current = nextExpanded;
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
        invalidateBackups([id]);
        clearBackupsStale([id]);
        setBackupsById((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
        setUninstallTargetId((prev) => (prev === id ? null : prev));
        void kernelClientPluginLoader.sync();
        setNotice(t('kplug.uninstalled', { id }));
        return true;
      } catch (err) {
        setError(err instanceof Error ? err.message : t('kplug.saveFail'));
        return false;
      } finally {
        setBusyId(null);
      }
    },
    [applySnapshot, clearBackupsStale, invalidateBackups, load, services, t],
  );

  const toggleExpand = (plugin: KernelPluginView) => {
    const nextOpen = !expandedIds[plugin.id];
    expandedIdsRef.current = { ...expandedIdsRef.current, [plugin.id]: nextOpen };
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
    }
  };

  return (
    <section className="space-y-3" data-kernel-plugins-section>
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b border-[var(--border-subtle)]">
        <div>
          <h3 className="text-sm font-semibold text-[var(--text-primary)] tracking-tight flex items-center gap-1.5">
            <Cpu className="w-4 h-4 text-[var(--text-secondary)]" />
            <span>{t('kplug.title')}</span>
          </h3>
          <p className="text-[11.5px] text-[var(--text-muted)] mt-0.5 leading-relaxed">{t('kplug.desc')}</p>
        </div>

        <div className="flex items-center gap-2 shrink-0 self-start sm:self-auto">
          <KernelPluginUploadButton safeMode={safeMode} onInstalled={(targetId) => load({ refreshExpandedBackups: true, targetId })} />
          <button
            type="button"
            onClick={() => void handleReloadAll()}
            disabled={reloading || loading}
            className="p-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 transition-colors shrink-0 cursor-pointer"
            title={reloading ? t('kplug.reloading') : t('kplug.rescan')}
            aria-label={reloading ? t('kplug.reloading') : t('kplug.rescan')}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${reloading ? 'animate-spin' : ''}`} />
          </button>
        </div>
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
          <span className="break-words flex-1">{error}</span>
          {loadFailed && (
            <button
              type="button"
              disabled={loading || reloading}
              onClick={() => void load({ refreshExpandedBackups: true })}
              data-kernel-plugins-retry=""
              className="shrink-0 rounded-[var(--radius-sm)] border border-rose-500/30 bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-medium text-rose-700 dark:text-rose-200 hover:bg-rose-500/15 disabled:opacity-50 cursor-pointer"
            >
              {t('kplug.retryBackups')}
            </button>
          )}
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

      <div className="space-y-2.5">
        {plugins.map((plugin) => (
          <KernelPluginCard
            key={plugin.id}
            plugin={plugin}
            expanded={Boolean(expandedIds[plugin.id])}
            busy={busyId === plugin.id}
            scopeDraft={scopeDrafts[plugin.id] ?? plugin.scope}
            configDraft={configDrafts[plugin.id] ?? plugin.config}
            backups={backupsById[plugin.id] ?? []}
            backupsLoading={Boolean(backupsLoadingById[plugin.id])}
            backupsStale={Boolean(backupsStaleById[plugin.id])}
            bots={bots}
            onToggleExpand={toggleExpand}
            onReload={(id) => void handleReloadOne(id)}
            onUpdate={(id, patch) => void handleUpdate(id, patch)}
            onInstallDeps={(id) => void handleInstallDeps(id)}
            onRollback={(id, stamp) => void handleRollback(id, stamp)}
            onRetryBackups={(id) => void load({ refreshExpandedBackups: true, targetId: id })}
            onRequestUninstall={(target) => setUninstallTargetId(target.id)}
            onScopeDraftChange={(id, next) => setScopeDrafts((prev) => ({ ...prev, [id]: next }))}
            onConfigDraftChange={(id, next) => setConfigDrafts((prev) => ({ ...prev, [id]: next }))}
          />
        ))}
      </div>

      <KernelPluginUninstallDialog
        plugin={uninstallTarget}
        busy={uninstallTarget ? busyId === uninstallTarget.id : false}
        onOpenChange={(open) => {
          if (!open) setUninstallTargetId(null);
        }}
        onConfirm={async () => {
          if (!uninstallTarget) return;
          const ok = await handleUninstall(uninstallTarget.id);
          if (!ok) throw new Error('uninstall failed');
        }}
      />

      <KernelServicesDrawer services={services} />
    </section>
  );
};
