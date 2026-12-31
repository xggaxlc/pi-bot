import React from 'react';
import { ChevronDown, ChevronRight, Package, RotateCcw, Trash2 } from 'lucide-react';
import { Select } from '../../../ui/Select';
import { Switch } from '../../../ui/Switch';
import { useI18n } from '../../../lib/i18n';
import type { KernelPluginBackupItem, KernelPluginUpdateCheck } from '../../../lib/api';
import { KernelPluginExportButton } from './KernelPluginPackageActions';
import { KernelPluginScopeEditor } from './KernelPluginScopeEditor';
import type {
  BotConfig,
  ExtensionScope,
  KernelPluginStatus,
  KernelPluginView,
} from '../../../types';

interface KernelPluginCardProps {
  plugin: KernelPluginView;
  expanded: boolean;
  busy: boolean;
  scopeDraft: ExtensionScope;
  configDraft: Record<string, unknown>;
  backups: KernelPluginBackupItem[];
  backupsLoading?: boolean;
  backupsStale?: boolean;
  bots: BotConfig[];
  /** GitHub 新版本检查结果（仅当插件有 GitHub 来源且 hasUpdate 时有意义）。 */
  updateInfo?: KernelPluginUpdateCheck;
  /** 正在从 GitHub 更新（pending：显示「更新中…」并禁用按钮）。 */
  updating?: boolean;
  onUpdateFromGithub?: (id: string) => void;
  onToggleExpand: (plugin: KernelPluginView) => void;
  onReload: (id: string) => void;
  onUpdate: (
    id: string,
    patch: { enabled?: boolean; scope?: ExtensionScope; config?: Record<string, unknown> },
  ) => void;
  onInstallDeps: (id: string) => void;
  onRollback: (id: string, stamp?: string) => void;
  onRetryBackups?: (id: string) => void;
  onRequestUninstall: (plugin: KernelPluginView) => void;
  onScopeDraftChange: (id: string, next: ExtensionScope) => void;
  onConfigDraftChange: (id: string, next: Record<string, unknown>) => void;
}

const configInputClass =
  'w-full h-9 px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[13px] text-[var(--text-primary)] outline-none hover:border-[var(--border-strong)] focus:border-[var(--accent-brand)] focus:ring-2 focus:ring-[color-mix(in_srgb,var(--accent-brand)_18%,transparent)] transition-colors duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] disabled:opacity-60 disabled:cursor-not-allowed';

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

/** Single kernel plugin card (extracted from KernelPluginsSection to stay under 800 lines). */
export const KernelPluginCard: React.FC<KernelPluginCardProps> = ({
  plugin,
  expanded,
  busy,
  scopeDraft,
  configDraft,
  backups,
  backupsLoading = false,
  backupsStale = false,
  bots,
  updateInfo,
  updating = false,
  onToggleExpand,
  onReload,
  onUpdate,
  onInstallDeps,
  onRollback,
  onRetryBackups,
  onRequestUninstall,
  onScopeDraftChange,
  onConfigDraftChange,
  onUpdateFromGithub,
}) => {
  const { t } = useI18n();
  const statusLabel = t(`kplug.status.${plugin.status}` as 'kplug.status.active');
  const normalizeVersion = (raw: string | null | undefined) =>
    typeof raw === 'string' ? raw.trim().replace(/^v/i, '') : '';
  const latestMatchesCurrent = Boolean(
    updateInfo?.latestVersion
    && normalizeVersion(updateInfo.latestVersion) === normalizeVersion(plugin.version),
  );
  // 只有 GitHub 安装的非内置插件、检查成功、确实有新版且目标版本不同于当前版本时才显示更新入口。
  const updateAvailable = Boolean(
    !plugin.builtin
    && plugin.sourceUrl
    && updateInfo
    && updateInfo.hasUpdate
    && !updateInfo.error
    && !latestMatchesCurrent,
  );

  return (
    <div
      data-kernel-plugin-card={plugin.id}
      data-kernel-plugin-expanded={expanded ? "true" : "false"}
      className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] overflow-hidden shadow-[var(--shadow-xs)]"
    >
      <div className="flex items-start justify-between gap-2 sm:gap-3 px-3 py-2.5">
        <button
          type="button"
          onClick={() => onToggleExpand(plugin)}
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
              {updateAvailable && (
                <span
                  data-kernel-plugin-update-badge={plugin.id}
                  className="text-[10px] px-1.5 py-0.5 rounded-full border border-emerald-500/25 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 font-medium"
                >
                  {t('kplug.updateAvailable', { version: updateInfo?.latestVersion ?? '' })}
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

        <div className="flex items-center justify-end flex-wrap gap-1.5 sm:gap-2 shrink-0 max-w-[46%] sm:max-w-none pt-0.5">
          {updateAvailable && (
            <button
              type="button"
              disabled={busy || updating}
              onClick={() => onUpdateFromGithub?.(plugin.id)}
              aria-busy={updating ? 'true' : undefined}
              data-kernel-plugin-update={plugin.id}
              title={updateInfo?.sourceUrl}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border border-emerald-500/30 bg-emerald-500/12 text-[11px] font-medium text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50 cursor-pointer"
            >
              {updating ? t('kplug.updatingFromGithub') : t('kplug.updateFromGithub')}
            </button>
          )}
          <button
            type="button"
            onClick={() => onReload(plugin.id)}
            disabled={busy}
            className="px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
            title={t('kplug.reloadOne')}
          >
            {busy ? '…' : t('kplug.reloadOne')}
          </button>
          {!plugin.builtin && (
            <button
              type="button"
              disabled={busy}
              onClick={(e) => {
                e.stopPropagation();
                onRequestUninstall(plugin);
              }}
              data-kernel-plugin-uninstall={plugin.id}
              title={t('kplug.uninstall')}
              aria-label={t('kplug.uninstall')}
              className="inline-flex items-center justify-center p-1.5 rounded-[var(--radius-sm)] text-[var(--text-muted)] hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 focus-visible:text-rose-600 dark:focus-visible:text-rose-400 focus-visible:bg-rose-500/10 focus-visible:outline-none disabled:opacity-50 transition-colors cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
          <Switch
            checked={plugin.enabled}
            disabled={busy}
            onCheckedChange={(checked) => onUpdate(plugin.id, { enabled: checked })}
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
                    {tool.acp ? ' · acp' : ''}
                    {tool.externalMcp ? ' · mcp' : ''})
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

          {!plugin.platformWide && (
            <KernelPluginScopeEditor
              scopeDraft={scopeDraft}
              bots={bots}
              busy={busy}
              onChangeDraft={(next) => onScopeDraftChange(plugin.id, next)}
              onSave={(next) => onUpdate(plugin.id, { scope: next })}
            />
          )}

          {plugin.configSchema && plugin.configSchema.length > 0 && (
            <div className="space-y-2 pt-2 border-t border-[var(--border-subtle)]">
              <div className="font-medium text-[var(--text-secondary)]">{t('kplug.cfg.title')}</div>
              {plugin.configSchema.map((field) => {
                const val = configDraft[field.key];
                const fieldId = `kplug-${plugin.id}-cfg-${field.key}`;
                const descId = field.description ? `${fieldId}-desc` : undefined;
                return (
                  <div key={field.key} className="space-y-1">
                    <label htmlFor={fieldId} className="block text-[11px] text-[var(--text-primary)]">
                      {field.label}
                    </label>
                    {field.description && (
                      <p id={descId} className="text-[10.5px] text-[var(--text-muted)] leading-snug">
                        {field.description}
                      </p>
                    )}
                    {field.type === 'boolean' ? (
                      <Switch
                        id={fieldId}
                        checked={Boolean(val)}
                        onCheckedChange={(checked) =>
                          onConfigDraftChange(plugin.id, { ...configDraft, [field.key]: checked })
                        }
                      />
                    ) : field.type === 'select' ? (
                      <Select
                        id={fieldId}
                        value={String(val ?? '')}
                        aria-describedby={descId}
                        onChange={(e) =>
                          onConfigDraftChange(plugin.id, { ...configDraft, [field.key]: e.target.value })
                        }
                      >
                        {(field.options ?? []).map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </Select>
                    ) : (
                      <input
                        id={fieldId}
                        type={field.type === 'number' ? 'number' : 'text'}
                        value={val === undefined || val === null ? '' : String(val)}
                        aria-describedby={descId}
                        onChange={(e) =>
                          onConfigDraftChange(plugin.id, { ...configDraft, [field.key]: e.target.value })
                        }
                        className={configInputClass}
                      />
                    )}
                  </div>
                );
              })}
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  const nextConfig: Record<string, unknown> = { ...configDraft };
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
                  onUpdate(plugin.id, { config: nextConfig });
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
              <KernelPluginExportButton id={plugin.id} disabled={busy} />
              {plugin.hasPackageJson && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onInstallDeps(plugin.id)}
                  data-kernel-plugin-install-deps={plugin.id}
                  className="mr-auto inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 cursor-pointer"
                  title={plugin.hasNodeModules ? t('kplug.depsReady') : t('kplug.depsMissing')}
                >
                  <Package className="w-3 h-3" />
                  <span>{busy ? t('kplug.installingDeps') : t('kplug.installDeps')}</span>
                </button>
              )}
              {backups.length > 0 && (
                <>
                  <button
                    type="button"
                    disabled={busy || backupsLoading || backupsStale}
                    onClick={() => {
                      if (backupsLoading || backupsStale) return;
                      onRollback(plugin.id, backups[0]?.stamp);
                    }}
                    title={
                      backupsLoading
                        ? undefined
                        : backupsStale
                          ? t('kplug.rollbackStaleHint')
                          : backups[0]?.stamp
                    }
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 cursor-pointer"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>{t('kplug.rollback')}</span>
                  </button>
                  {backupsStale && !backupsLoading && onRetryBackups && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onRetryBackups(plugin.id)}
                      data-kernel-plugin-retry-backups={plugin.id}
                      title={t('kplug.rollbackStaleHint')}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border border-amber-500/30 bg-amber-500/10 text-[11px] text-amber-800 dark:text-amber-200 hover:bg-amber-500/20 disabled:opacity-50 cursor-pointer"
                    >
                      <span>{t('kplug.retryBackups')}</span>
                    </button>
                  )}
                </>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => onRequestUninstall(plugin)}
                data-kernel-plugin-footer-uninstall={plugin.id}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border border-rose-500/25 bg-[var(--bg-surface)] text-[11px] text-rose-700 dark:text-rose-300 hover:bg-rose-500/10 disabled:opacity-50 cursor-pointer"
              >
                <Trash2 className="w-3 h-3" />
                <span>{t('kplug.uninstall')}</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
