import React, { useCallback, useEffect, useRef, useState } from 'react';
import { setExtensions as setStoreExtensions } from '../../app/appStore';
import {
  deleteExtension,
  fetchExtensionBackups,
  fetchExtensionLogs,
  fetchExtensions,
  importExtensionGit,
  importExtensionZip,
  reloadExtensions,
  rollbackExtension,
  updateExtensionState,
  type ExtensionBackupEntry,
} from '../../lib/api';
import type { ExtensionScope, ExtensionView } from '../../types';
import type { ExtensionsTabProps } from './extensions/types';
import { ExtensionsTabView } from './extensions/ExtensionsTabView';

export type { ExtensionsTabProps, ExtensionsTabViewProps } from './extensions/types';
export { ExtensionsTabView } from './extensions/ExtensionsTabView';

export const ExtensionsTab: React.FC<ExtensionsTabProps> = ({ bots = [] }) => {
  const [extensions, setExtensionsState] = useState<ExtensionView[]>([]);
  const [safeMode, setSafeMode] = useState(false);
  const [loading, setLoading] = useState(true);
  const [reloading, setReloading] = useState(false);
  const [importingSource, setImportingSource] = useState<'zip' | 'git' | null>(null);
  const [gitImportOpen, setGitImportOpen] = useState(false);
  const [gitImportError, setGitImportError] = useState<string | null>(null);
  const [busyExtId, setBusyExtId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [logsByExtId, setLogsByExtId] = useState<Record<string, string[] | undefined>>({});
  const [logsLoadingId, setLogsLoadingId] = useState<string | null>(null);
  const [backupsByExtId, setBackupsByExtId] = useState<Record<string, ExtensionBackupEntry[] | undefined>>({});
  const [backupsLoadingId, setBackupsLoadingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const syncList = useCallback((list: ExtensionView[]) => {
    setExtensionsState(list);
    setStoreExtensions(list);
  }, []);

  const load = useCallback(async () => {
    setError(null);
    try {
      const data = await fetchExtensions();
      syncList(data.extensions ?? []);
      setSafeMode(Boolean(data.safeMode));
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取功能扩展失败');
    } finally {
      setLoading(false);
    }
  }, [syncList]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleReload = useCallback(async () => {
    setReloading(true);
    setError(null);
    setNotice(null);
    try {
      const data = await reloadExtensions();
      syncList(data.extensions ?? []);
      setNotice('已重新扫描并同步功能扩展。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '重载扩展失败');
    } finally {
      setReloading(false);
    }
  }, [syncList]);

  const handleFileChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      setImportingSource('zip');
      setError(null);
      setNotice(null);
      try {
        const res = await importExtensionZip(file);
        const latest = await fetchExtensions();
        syncList(latest.extensions ?? []);
        setNotice(
          res.backupId
            ? `扩展「${res.id}」已更新安装（原版本已备份为 ${res.backupId}）。`
            : `扩展「${res.id}」已导入安装。`,
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : '导入扩展失败');
      } finally {
        setImportingSource(null);
      }
    },
    [syncList],
  );

  const handleImportGit = useCallback(
    async (input: { url: string; ref?: string; subpath?: string }) => {
      setImportingSource('git');
      setGitImportError(null);
      setNotice(null);
      try {
        const res = await importExtensionGit(input);
        const latest = await fetchExtensions();
        syncList(latest.extensions ?? []);
        setGitImportOpen(false);
        setNotice(
          res.backupId
            ? `扩展「${res.id}」已从 Git 更新安装（原版本已备份为 ${res.backupId}）。`
            : `扩展「${res.id}」已从 Git 仓库导入安装。`,
        );
      } catch (err) {
        setGitImportError(err instanceof Error ? err.message : '从 Git 导入扩展失败');
      } finally {
        setImportingSource(null);
      }
    },
    [syncList],
  );

  const handleToggleEnabled = useCallback(
    async (ext: ExtensionView) => {
      setBusyExtId(ext.id);
      setError(null);
      setNotice(null);
      try {
        const res = await updateExtensionState(ext.id, { enabled: !ext.enabled });
        setExtensionsState((prev) => {
          const next = prev.map((item) => (item.id === ext.id ? res.extension : item));
          setStoreExtensions(next);
          return next;
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : '切换扩展状态失败');
      } finally {
        setBusyExtId(null);
      }
    },
    [],
  );

  const handleSaveScope = useCallback(async (extId: string, scope: ExtensionScope) => {
    setBusyExtId(extId);
    setError(null);
    setNotice(null);
    try {
      const res = await updateExtensionState(extId, { scope });
      setExtensionsState((prev) => {
        const next = prev.map((item) => (item.id === extId ? res.extension : item));
        setStoreExtensions(next);
        return next;
      });
      setNotice(`已更新扩展「${extId}」的生效范围。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存生效范围失败');
    } finally {
      setBusyExtId(null);
    }
  }, []);

  const handleSaveConfig = useCallback(async (extId: string, config: Record<string, unknown>) => {
    setBusyExtId(extId);
    setError(null);
    setNotice(null);
    try {
      const res = await updateExtensionState(extId, { config });
      setExtensionsState((prev) => {
        const next = prev.map((item) => (item.id === extId ? res.extension : item));
        setStoreExtensions(next);
        return next;
      });
      setNotice(`已保存扩展「${extId}」的配置。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存扩展配置失败');
    } finally {
      setBusyExtId(null);
    }
  }, []);

  const handleLoadLogs = useCallback(async (extId: string) => {
    setLogsLoadingId(extId);
    try {
      const res = await fetchExtensionLogs(extId);
      setLogsByExtId((prev) => ({ ...prev, [extId]: res.logs ?? [] }));
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取扩展日志失败');
    } finally {
      setLogsLoadingId(null);
    }
  }, []);

  const handleLoadBackups = useCallback(async (extId: string) => {
    setBackupsLoadingId(extId);
    try {
      const res = await fetchExtensionBackups(extId);
      setBackupsByExtId((prev) => ({ ...prev, [extId]: res.backups ?? [] }));
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取扩展备份失败');
    } finally {
      setBackupsLoadingId(null);
    }
  }, []);

  const handleRollback = useCallback(
    async (extId: string, stamp?: string) => {
      setBusyExtId(extId);
      setError(null);
      setNotice(null);
      try {
        const res = await rollbackExtension(extId, stamp);
        const latest = await fetchExtensions();
        syncList(latest.extensions ?? []);
        const bRes = await fetchExtensionBackups(extId).catch(() => null);
        if (bRes) setBackupsByExtId((prev) => ({ ...prev, [extId]: bRes.backups ?? [] }));
        setNotice(`扩展「${extId}」已回滚至备份 ${res.restoredFrom ?? stamp ?? '最近版本'}。`);
      } catch (err) {
        setError(err instanceof Error ? err.message : '回滚扩展失败');
      } finally {
        setBusyExtId(null);
      }
    },
    [syncList],
  );

  const handleConfirmDelete = useCallback(
    async (extId: string) => {
      setBusyExtId(extId);
      setError(null);
      setNotice(null);
      try {
        await deleteExtension(extId);
        setConfirmDeleteId(null);
        setExtensionsState((prev) => {
          const next = prev.filter((item) => item.id !== extId);
          setStoreExtensions(next);
          return next;
        });
        setNotice(`扩展「${extId}」已移入回收站（保留 7 天）。`);
      } catch (err) {
        setError(err instanceof Error ? err.message : '移除扩展失败');
      } finally {
        setBusyExtId(null);
      }
    },
    [],
  );

  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        accept=".zip,application/zip"
        className="hidden"
        onChange={(e) => void handleFileChange(e)}
      />
      <ExtensionsTabView
        extensions={extensions}
        bots={bots}
        safeMode={safeMode}
        loading={loading}
        reloading={reloading}
        importing={importingSource !== null}
        importingSource={importingSource}
        gitImportOpen={gitImportOpen}
        gitImportError={gitImportError}
        busyExtId={busyExtId}
        error={error}
        notice={notice}
        expandedIds={expandedIds}
        logsByExtId={logsByExtId}
        logsLoadingId={logsLoadingId}
        backupsByExtId={backupsByExtId}
        backupsLoadingId={backupsLoadingId}
        confirmDeleteId={confirmDeleteId}
        onReload={() => void handleReload()}
        onTriggerImport={() => fileInputRef.current?.click()}
        onToggleGitImport={() => {
          setGitImportOpen((prev) => !prev);
          setGitImportError(null);
        }}
        onImportGit={(input) => void handleImportGit(input)}
        onDismissGitError={() => setGitImportError(null)}
        onToggleExpand={(extId) => setExpandedIds((prev) => ({ ...prev, [extId]: !prev[extId] }))}
        onToggleEnabled={(ext) => void handleToggleEnabled(ext)}
        onSaveScope={(extId, scope) => void handleSaveScope(extId, scope)}
        onSaveConfig={(extId, config) => void handleSaveConfig(extId, config)}
        onLoadLogs={(extId) => void handleLoadLogs(extId)}
        onLoadBackups={(extId) => void handleLoadBackups(extId)}
        onRollback={(extId, stamp) => void handleRollback(extId, stamp)}
        onRequestDelete={setConfirmDeleteId}
        onConfirmDelete={(extId) => void handleConfirmDelete(extId)}
      />
    </>
  );
};
