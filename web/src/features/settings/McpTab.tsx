import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Boxes,
  Loader2,
  Plus,
  RefreshCw,
} from 'lucide-react';
import {
  deleteMcpSecret,
  deleteMcpServer,
  listMcpSecrets,
  listMcpServers,
  logoutMcpOAuth,
  setMcpServerEnabled,
  testMcpServer,
  upsertMcpSecret,
} from '../../lib/api';
import { useI18n } from '../../lib/i18n';
import { useKeyedSlotEntries } from '../../plugins';
import { isSettingsSectionHosted } from './modal/settingsNavigation';
import type { McpServerStatus, SecretMeta } from '../../types';
import { ConfirmDialog } from '../dialogs/ConfirmDialog';
import { EditMcpModal } from './EditMcpModal';
import { McpOAuthModal } from './McpOAuthModal';
import { McpSecretsSection } from './mcp/McpSecretsPanel';
import { McpServerCard, type McpTestResult } from './mcp/McpServerCard';
import { ExternalMcpSection } from './ExternalMcpSection';

export type { McpTestResult };

export interface McpTabViewProps {
  servers: McpServerStatus[];
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  testingName: string | null;
  togglingName?: string | null;
  testResultMsg: Record<string, McpTestResult | undefined>;
  expandedTools: Record<string, boolean>;
  onRefresh: () => void;
  onAdd: () => void;
  onEdit: (server: McpServerStatus) => void;
  onDelete: (server: McpServerStatus) => void;
  onTest: (server: McpServerStatus) => void;
  onToggleTools: (name: string) => void;
  onToggleEnabled?: (server: McpServerStatus) => void;
  onOAuthLogin?: (server: McpServerStatus) => void;
  onOAuthLogout?: (server: McpServerStatus) => void;
  oauthLogoutName?: string | null;
  secrets?: SecretMeta[];
  secretsLoading?: boolean;
  onSaveSecret?: (input: { name: string; value: string; label?: string }) => Promise<void>;
  onDeleteSecret?: (name: string) => Promise<void>;
  /** 当活跃的插件设置页已声明承载 external-mcp 区块时置为 false，避免两处重复显示。 */
  showExternalMcpSection?: boolean;
}

export const McpTabView: React.FC<McpTabViewProps> = ({
  servers,
  loading,
  refreshing,
  error,
  testingName,
  togglingName,
  testResultMsg,
  expandedTools,
  onRefresh,
  onAdd,
  onEdit,
  onDelete,
  onTest,
  onToggleTools,
  onToggleEnabled,
  onOAuthLogin,
  onOAuthLogout,
  oauthLogoutName,
  secrets = [],
  secretsLoading = false,
  onSaveSecret,
  onDeleteSecret,
  showExternalMcpSection = true,
}) => {
  const { t } = useI18n();
  return (
  <div className="space-y-4">
    {/* Top Description & Action Header */}
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-2.5 border-b border-[var(--border-subtle)]">
      <div>
        <h2 className="text-sm font-semibold text-[var(--text-primary)] tracking-tight flex items-center gap-1.5">
          <Boxes className="w-4 h-4 text-[var(--text-secondary)]" />
          <span>{t('mcp.tab.title')}</span>
        </h2>
        <p className="text-[11.5px] text-[var(--text-muted)] mt-0.5 leading-relaxed">
          {t('mcp.tab.subtitle')}
        </p>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={onRefresh}
          disabled={refreshing || loading}
          className="p-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          title={t('mcp.tab.refresh')}
          aria-label={t('mcp.tab.refresh')}
        >
          <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
        </button>
        <button
          type="button"
          onClick={onAdd}
          className="px-3 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] hover:opacity-90 text-[var(--accent-brand-fg)] text-xs font-medium flex items-center gap-1.5 shadow-[var(--shadow-xs)] transition-opacity whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>{t('mcp.tab.add')}</span>
        </button>
      </div>
    </div>

    {/* Error alert */}
    {error && (
      <div
        role="alert"
        className="p-2.5 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-[var(--radius-lg)] flex items-center justify-between gap-2 text-red-700 dark:text-red-300 text-xs"
      >
        <div className="flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-red-500 dark:text-red-400 shrink-0" />
          <span>{error}</span>
        </div>
        <button
          type="button"
          onClick={onRefresh}
          className="underline hover:no-underline font-medium text-xs shrink-0 cursor-pointer"
        >
          {t('common.retry')}
        </button>
      </div>
    )}

    {/* Loading state */}
    {loading ? (
      <div className="py-10 flex flex-col items-center justify-center gap-2 text-[var(--text-muted)]">
        <Loader2 className="w-5 h-5 animate-spin" />
        <span className="text-xs">{t('mcp.tab.loading')}</span>
      </div>
    ) : servers.length === 0 ? (
      /* Empty State */
      <div className="py-8 px-4 border border-dashed border-[var(--border-subtle)] rounded-[var(--radius-lg)] flex flex-col items-center justify-center text-center bg-[var(--bg-surface-2)]">
        <div className="w-9 h-9 rounded-[var(--radius-md)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] flex items-center justify-center text-[var(--text-muted)] mb-2.5">
          <Boxes className="w-4 h-4" />
        </div>
        <h3 className="text-xs font-medium text-[var(--text-primary)]">{t('mcp.tab.emptyTitle')}</h3>
        <p className="text-[11px] text-[var(--text-muted)] max-w-sm mt-1 mb-3 leading-relaxed">
          {t('mcp.tab.emptyDesc1')}
          <code className="bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-1 py-0.5 rounded text-[var(--text-primary)]">
            ~/.pi-bot/mcp.json
          </code>
          {t('mcp.tab.emptyDesc2')}
        </p>
        <button
          type="button"
          onClick={onAdd}
          className="px-3.5 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium hover:opacity-90 transition-opacity shadow-[var(--shadow-xs)] cursor-pointer"
        >
          {t('mcp.tab.addNow')}
        </button>
      </div>
    ) : (
      /* Server Compact List */
      <div className="space-y-2.5">
        {servers.map((s) => (
          <McpServerCard
            key={s.name}
            server={s}
            isToolsExpanded={Boolean(expandedTools[s.name])}
            testMsg={testResultMsg[s.name]}
            isTesting={testingName === s.name}
            // 队列是按名字串行的（后端 withMcpServerLock），但**这一张**卡片在等待时不能看起来没反应：
            // 旧写法 `togglingName === s.name` 只让被点的那张亮，另一张的开关就成了静默失效。
            isToggling={Boolean(togglingName)}
            oauthLogoutName={oauthLogoutName}
            onEdit={onEdit}
            onDelete={onDelete}
            onTest={onTest}
            onToggleTools={onToggleTools}
            onToggleEnabled={onToggleEnabled}
            onOAuthLogin={onOAuthLogin}
            onOAuthLogout={onOAuthLogout}
          />
        ))}
      </div>
    )}

    <McpSecretsSection
      secrets={secrets}
      loading={secretsLoading}
      onSaveSecret={onSaveSecret}
      onDeleteSecret={onDeleteSecret}
    />

    {showExternalMcpSection && <ExternalMcpSection />}
  </div>
  );
};

export const McpTab: React.FC = () => {
  const { t } = useI18n();
  const appSettingsTabs = useKeyedSlotEntries('app.settings.tab');
  const showExternalMcpSection = !isSettingsSectionHosted(appSettingsTabs, 'external-mcp');
  const [servers, setServers] = useState<McpServerStatus[]>([]);
  const [secrets, setSecrets] = useState<SecretMeta[]>([]);
  const [loading, setLoading] = useState(true);
  const [secretsLoading, setSecretsLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Edit/Add modal
  const [modalOpen, setModalOpen] = useState(false);
  const [editingServer, setEditingServer] = useState<McpServerStatus | null>(null);

  // OAuth sign-in modal
  const [oauthModalOpen, setOauthModalOpen] = useState(false);
  const [oauthServer, setOauthServer] = useState<McpServerStatus | null>(null);
  const [oauthLogoutName, setOauthLogoutName] = useState<string | null>(null);

  // Delete confirm dialog
  const [confirmDeleteState, setConfirmDeleteState] = useState<{
    open: boolean;
    server: McpServerStatus | null;
    loading: boolean;
  }>({
    open: false,
    server: null,
    loading: false,
  });

  // Re-testing state
  const [testingName, setTestingName] = useState<string | null>(null);
  const [togglingName, setTogglingName] = useState<string | null>(null);
  const [testResultMsg, setTestResultMsg] = useState<Record<string, McpTestResult | undefined>>({});

  // Expanded tool list state for cards
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});

  const loadList = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else {
      setLoading(true);
      setSecretsLoading(true);
    }
    setError(null);
    try {
      const [data, secRes] = await Promise.all([
        listMcpServers(),
        listMcpSecrets().catch(() => ({ secrets: [] as SecretMeta[] })),
      ]);
      setServers(Array.isArray(data) ? data : []);
      setSecrets(Array.isArray(secRes?.secrets) ? secRes.secrets : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('mcp.tab.loadFail'));
    } finally {
      setLoading(false);
      setSecretsLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadList();
  }, [loadList]);

  const handleTest = async (server: McpServerStatus) => {
    setTestingName(server.name);
    setTestResultMsg((prev) => ({ ...prev, [server.name]: undefined }));
    try {
      const res = await testMcpServer(server.name);
      if (res.ok) {
        const toolCount = res.status?.tools?.length ?? 0;
        setTestResultMsg((prev) => ({
          ...prev,
          [server.name]: { ok: true, msg: t('mcp.tab.testOk', { count: toolCount }) },
        }));
        await loadList(true);
      } else {
        setTestResultMsg((prev) => ({
          ...prev,
          [server.name]: { ok: false, msg: res.error || t('mcp.tab.connFail') },
        }));
        await loadList(true);
      }
    } catch (err) {
      setTestResultMsg((prev) => ({
        ...prev,
        [server.name]: {
          ok: false,
          msg: err instanceof Error ? err.message : t('mcp.tab.reqErr'),
        },
      }));
    } finally {
      setTestingName(null);
    }
  };

  const handleOAuthLogout = async (server: McpServerStatus) => {
    setOauthLogoutName(server.name);
    setError(null);
    try {
      await logoutMcpOAuth(server.name);
      setTestResultMsg((prev) => ({ ...prev, [server.name]: undefined }));
      await loadList(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('mcp.tab.logoutFail'));
    } finally {
      setOauthLogoutName(null);
    }
  };

  const handleOAuthAuthorized = useCallback(async () => {
    await loadList(true);
  }, [loadList]);

  const handleSaveSecret = async (input: { name: string; value: string; label?: string }) => {
    await upsertMcpSecret(input.name, { value: input.value, label: input.label });
    await loadList(true);
  };

  const handleDeleteSecret = async (name: string) => {
    await deleteMcpSecret(name);
    await loadList(true);
  };

  const handleDeleteConfirm = async () => {
    const s = confirmDeleteState.server;
    if (!s) return;
    setConfirmDeleteState((prev) => ({ ...prev, loading: true }));
    setError(null);
    try {
      await deleteMcpServer(s.name);
      setConfirmDeleteState({ open: false, server: null, loading: false });
      await loadList(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('mcp.tab.delFail'));
      setConfirmDeleteState((prev) => ({ ...prev, loading: false }));
    }
  };

  const toggleToolsExpand = (name: string) => {
    setExpandedTools((prev) => ({ ...prev, [name]: !prev[name] }));
  };

  const handleToggleEnabled = async (server: McpServerStatus) => {
    if (togglingName) return;
    const nextEnabled = server.enabled === false;
    setTogglingName(server.name);
    setError(null);
    setTestResultMsg((prev) => ({ ...prev, [server.name]: undefined }));
    try {
      const updated = await setMcpServerEnabled(server.name, nextEnabled);
      setServers((prev) => prev.map((item) => (item.name === server.name ? updated : item)));
      if (!nextEnabled) {
        setExpandedTools((prev) => ({ ...prev, [server.name]: false }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('mcp.tab.toggleFail', { action: t(nextEnabled ? 'mcp.tab.enableAction' : 'mcp.tab.disableAction') }));
    } finally {
      setTogglingName(null);
    }
  };

  return (
    <>
      <McpTabView
        servers={servers}
        loading={loading}
        refreshing={refreshing}
        error={error}
        testingName={testingName}
        togglingName={togglingName}
        testResultMsg={testResultMsg}
        expandedTools={expandedTools}
        onRefresh={() => loadList(true)}
        onAdd={() => {
          setEditingServer(null);
          setModalOpen(true);
        }}
        onEdit={(s) => {
          setEditingServer(s);
          setModalOpen(true);
        }}
        onDelete={(s) => {
          setConfirmDeleteState({
            open: true,
            server: s,
            loading: false,
          });
        }}
        onTest={handleTest}
        onToggleTools={toggleToolsExpand}
        onToggleEnabled={handleToggleEnabled}
        onOAuthLogin={(s) => {
          setOauthServer(s);
          setOauthModalOpen(true);
        }}
        onOAuthLogout={handleOAuthLogout}
        oauthLogoutName={oauthLogoutName}
        secrets={secrets}
        secretsLoading={secretsLoading}
        onSaveSecret={handleSaveSecret}
        onDeleteSecret={handleDeleteSecret}
        showExternalMcpSection={showExternalMcpSection}
      />

      {/* Edit/Create Modal */}
      <EditMcpModal
        open={modalOpen}
        onOpenChange={setModalOpen}
        server={editingServer}
        onSaved={async () => {
          await loadList(true);
        }}
      />

      {/* OAuth Login Modal */}
      <McpOAuthModal
        open={oauthModalOpen}
        onOpenChange={setOauthModalOpen}
        server={oauthServer}
        onAuthorized={handleOAuthAuthorized}
      />

      {/* Delete Confirmation Dialog */}
      <ConfirmDialog
        open={confirmDeleteState.open}
        onOpenChange={(open) => {
          if (!open) {
            setConfirmDeleteState({ open: false, server: null, loading: false });
          }
        }}
        title={t('mcp.tab.delTitle', { name: confirmDeleteState.server?.name ?? '' })}
        description={t('mcp.tab.delDesc')}
        confirmText={t('common.confirmDelete')}
        variant="danger"
        loading={confirmDeleteState.loading}
        onConfirm={handleDeleteConfirm}
      />
    </>
  );
};
