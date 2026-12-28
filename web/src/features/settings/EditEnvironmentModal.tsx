import React, { useEffect, useMemo, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  CheckCircle2,
  ChevronRight,
  Folder,
  Key,
  Loader2,
  Search,
  Server,
  Sparkles,
  Terminal,
  User,
  X,
} from 'lucide-react';
import { getSshConfig, upsertEnvironment } from '../../lib/api';
import { resolveLocalizedText, useI18n, type LocalizedText } from '../../lib/i18n';
import { usePresence } from '../../lib/usePresence';
import { Switch } from '../../ui/Switch';
import type {
  RemoteEnvironment,
  RemoteEnvironmentInput,
  SshConfigHost,
} from '../../types';

interface EditEnvironmentModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  environment?: RemoteEnvironment | null;
  onSaved: (envId?: string) => void | Promise<void>;
}

const ID_REGEX = /^[a-z0-9][a-z0-9-]{0,62}$/;

function toSlugId(alias: string): string {
  const slug = alias
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
  return slug || 'remote-node';
}

function deriveCwd(user: string): string {
  const u = user.trim();
  if (!u || u === 'root') return '/root';
  return `/home/${u}`;
}

export const EditEnvironmentModal: React.FC<EditEnvironmentModalProps> = ({
  open,
  onOpenChange,
  environment,
  onSaved,
}) => {
  const { t } = useI18n();
  const isCreate = !environment;

  // 模式：'ssh-config'（从本机配置选择）或 'manual'（完全手动填写/表单核对）
  const [activeTab, setActiveTab] = useState<'ssh-config' | 'manual'>('manual');
  const [sshHosts, setSshHosts] = useState<SshConfigHost[]>([]);
  const [defaultIdentityFile, setDefaultIdentityFile] = useState<string | undefined>(undefined);
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [importedNotice, setImportedNotice] = useState<LocalizedText | null>(null);

  // 表单状态
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [host, setHost] = useState('');
  const [port, setPort] = useState(22);
  const [user, setUser] = useState('');
  const [identityFile, setIdentityFile] = useState('');
  const [cwd, setCwd] = useState('');
  const [allowFileWrite, setAllowFileWrite] = useState(true);

  const [error, setError] = useState<LocalizedText | null>(null);
  const [saving, setSaving] = useState(false);

  const { present, visible } = usePresence(open, 150);

  // 打开弹窗重置与加载逻辑
  useEffect(() => {
    if (!open) {
      if (!present) {
        setError(null);
        setImportedNotice(null);
        setSearchQuery('');
      }
      return;
    }

    if (environment) {
      setActiveTab('manual');
      setId(environment.id);
      setName(environment.name || '');
      setDescription(environment.description || '');
      setHost(environment.host || '');
      setPort(environment.port || 22);
      setUser(environment.user || '');
      setIdentityFile('');
      setCwd(environment.cwd || '');
      setAllowFileWrite(environment.allowFileWrite !== false);
    } else {
      setId('');
      setName('');
      setDescription('');
      setHost('');
      setPort(22);
      setUser('root');
      setIdentityFile('');
      setCwd('/root');
      setAllowFileWrite(true);
      setImportedNotice(null);

      // 新增模式下拉取本机 SSH Config
      setLoadingConfig(true);
      getSshConfig()
        .then((res) => {
          setSshHosts(res.hosts || []);
          setDefaultIdentityFile(res.defaultIdentityFile);
          if (res.hosts && res.hosts.length > 0) {
            setActiveTab('ssh-config');
          } else {
            setActiveTab('manual');
          }
        })
        .catch(() => {
          setSshHosts([]);
          setActiveTab('manual');
        })
        .finally(() => {
          setLoadingConfig(false);
        });
    }
    setError(null);
  }, [open, present, environment]);

  // 即时过滤候选列表
  const filteredHosts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return sshHosts;
    return sshHosts.filter(
      (h) =>
        h.alias.toLowerCase().includes(q) ||
        h.host.toLowerCase().includes(q) ||
        h.user.toLowerCase().includes(q),
    );
  }, [sshHosts, searchQuery]);

  // 从候选卡片一键导入
  const handleSelectHost = (h: SshConfigHost) => {
    const slug = toSlugId(h.alias);
    const key = h.identityFile || defaultIdentityFile || '';
    const suggestedCwd = deriveCwd(h.user);

    setId(slug);
    setName(h.alias);
    setHost(h.host);
    setPort(h.port || 22);
    setUser(h.user || 'root');
    setIdentityFile(key);
    setCwd(suggestedCwd);
    setError(null);
    setImportedNotice({ key: 'env.edit.importedNotice', params: { alias: h.alias } });

    setActiveTab('manual');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;

    const trimmedId = id.trim();
    const trimmedName = name.trim();
    const trimmedHost = host.trim();
    const trimmedUser = user.trim();
    const trimmedCwd = cwd.trim();
    const trimmedIdentityFile = identityFile.trim();

    if (!trimmedId) {
      setError({ key: 'env.edit.errIdReq' });
      return;
    }

    if (!ID_REGEX.test(trimmedId)) {
      setError({ key: 'env.edit.errIdFmt' });
      return;
    }

    if (!trimmedName) {
      setError({ key: 'env.edit.errNameReq' });
      return;
    }

    if (!trimmedHost) {
      setError({ key: 'env.edit.errHostReq' });
      return;
    }

    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setError({ key: 'env.edit.errPortRange' });
      return;
    }

    if (!trimmedUser) {
      setError({ key: 'env.edit.errUserReq' });
      return;
    }

    if (!trimmedCwd) {
      setError({ key: 'env.edit.errCwdReq' });
      return;
    }

    // 绝对路径校验（POSIX 或 Windows 盘符路径）
    const isPosixAbsolute = trimmedCwd.startsWith('/');
    const isWinAbsolute = /^[a-zA-Z]:[/\\]/.test(trimmedCwd);
    if (!isPosixAbsolute && !isWinAbsolute) {
      setError({ key: 'env.edit.errCwdAbs' });
      return;
    }

    const payload: RemoteEnvironmentInput = {
      name: trimmedName,
      description: description.trim(),
      host: trimmedHost,
      port,
      user: trimmedUser,
      cwd: trimmedCwd,
      enabled: isCreate ? true : (environment?.enabled ?? true),
      allowFileWrite,
    };

    if (trimmedIdentityFile) {
      payload.identityFile = trimmedIdentityFile;
    } else if (isCreate) {
      // 新建时留空不配置
    } else if (environment?.hasIdentityFile) {
      // 编辑时留空代表保持原私钥不变（服务端会合并 existing.identityFile）
    }

    setSaving(true);
    setError(null);

    try {
      await upsertEnvironment(trimmedId, payload);
      await onSaved(trimmedId);
      onOpenChange(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg || { key: 'env.edit.saveFail' });
    } finally {
      setSaving(false);
    }
  };

  if (!present) return null;

  return (
    <Dialog.Root open={visible} onOpenChange={onOpenChange}>
      <Dialog.Portal forceMount>
        <Dialog.Overlay
          forceMount
          className="fixed inset-0 bg-black/45 backdrop-blur-xs z-50 data-[state=open]:animate-in data-[state=open]:fade-in data-[state=closed]:animate-out data-[state=closed]:fade-out data-[state=closed]:!pointer-events-none"
        />
        <Dialog.Content
          forceMount
          className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[94vw] sm:w-[560px] max-h-[88vh] bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-[var(--radius-xl)] shadow-[var(--shadow-lg)] z-50 flex flex-col border border-[var(--border-subtle)] outline-none overscroll-contain p-4 sm:p-5 data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out data-[state=closed]:pointer-events-none"
        >
          {/* Header */}
          <div className="flex items-start justify-between pb-3 border-b border-[var(--border-subtle)] shrink-0">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-[var(--radius-md)] bg-[var(--bg-surface-2)] flex items-center justify-center text-[var(--text-secondary)] shrink-0">
                <Server className="w-4 h-4" />
              </div>
              <div>
                <Dialog.Title className="text-sm font-semibold text-[var(--text-primary)] tracking-tight leading-none">
                  {isCreate ? t('env.edit.titleCreate') : t('env.edit.titleEdit')}
                </Dialog.Title>
                <Dialog.Description className="text-[11px] text-[var(--text-muted)] mt-1">
                  {isCreate
                    ? t('env.edit.descCreate')
                    : t('env.edit.descEdit', { id: environment?.id ?? '' })}
                </Dialog.Description>
              </div>
            </div>

            <Dialog.Close asChild>
              <button
                type="button"
                className="rounded-full p-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                aria-label={t('settings.closeAria')}
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          {/* 新增模式下的顶部 Tab 切换（仅当本机有配置时展示） */}
          {isCreate && sshHosts.length > 0 && (
            <div className="pt-3 shrink-0">
              <div className="p-1 bg-[var(--bg-surface-2)] border border-[var(--border-subtle)] rounded-[var(--radius-md)] flex items-center gap-1 text-xs">
                <button
                  type="button"
                  onClick={() => setActiveTab('ssh-config')}
                  className={`flex-1 py-1.5 px-3 rounded-[var(--radius-sm)] font-medium transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
                    activeTab === 'ssh-config'
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-xs)] font-semibold'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Sparkles className="w-3.5 h-3.5 text-amber-500" />
                  <span>{t('env.edit.tabSsh')}</span>
                  <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border border-amber-200/60 dark:border-amber-800/60 font-mono">
                    {sshHosts.length}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('manual')}
                  className={`flex-1 py-1.5 px-3 rounded-[var(--radius-sm)] font-medium transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
                    activeTab === 'manual'
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-xs)] font-semibold'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <span>{t('env.edit.tabManual')}</span>
                </button>
              </div>
            </div>
          )}

          {/* 内容区：从 SSH 配置选择 vs 手动表单 */}
          {isCreate && activeTab === 'ssh-config' ? (
            /* --- SSH Config 快速导入视图 --- */
            <div className="flex-1 flex flex-col min-h-0 pt-3 overflow-hidden text-xs">
              {/* 搜索框 */}
              <div className="relative mb-3 shrink-0">
                <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={t('env.edit.searchPh')}
                  className="w-full h-8 pl-8 pr-7 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-strong)] transition-all"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] p-0.5 rounded cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>

              {/* 候选列表 */}
              <div className="flex-1 overflow-y-auto min-h-0 space-y-2 pr-1">
                {loadingConfig ? (
                  <div className="py-12 flex flex-col items-center justify-center text-[var(--text-muted)] gap-2">
                    <Loader2 className="w-5 h-5 animate-spin text-[var(--text-secondary)]" />
                    <span>{t('env.edit.readingSshConfig')}</span>
                  </div>
                ) : filteredHosts.length === 0 ? (
                  <div className="py-10 text-center text-[var(--text-muted)] border border-dashed border-[var(--border-subtle)] rounded-[var(--radius-md)] bg-[var(--bg-surface-2)]">
                    <p className="text-xs">{t('env.edit.noMatchingHost')}</p>
                    <button
                      type="button"
                      onClick={() => setActiveTab('manual')}
                      className="mt-2 text-xs text-[var(--text-secondary)] underline hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      {t('env.edit.switchManual')}
                    </button>
                  </div>
                ) : (
                  filteredHosts.map((h) => {
                    const keyHint = h.identityFile
                      ? t('env.edit.keySpecified', { path: h.identityFile })
                      : defaultIdentityFile
                        ? t('env.edit.keyDefault', { path: defaultIdentityFile })
                        : t('env.edit.keyNone');

                    return (
                      <div
                        key={h.alias}
                        onClick={() => handleSelectHost(h)}
                        className="group p-3 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] transition-all cursor-pointer flex items-center justify-between gap-3 shadow-[var(--shadow-xs)]"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-semibold text-[var(--text-primary)] font-mono text-xs">
                              {h.alias}
                            </span>
                            <span className="inline-flex items-center gap-1 text-[11px] font-mono text-[var(--text-secondary)] bg-[var(--bg-surface-2)] px-1.5 py-0.5 rounded">
                              <Terminal className="w-3 h-3 text-[var(--text-muted)]" />
                              <span>
                                {h.user}@{h.host}:{h.port}
                              </span>
                            </span>
                          </div>

                          <div className="flex items-center gap-1 text-[10.5px] text-[var(--text-muted)]">
                            <Key className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                            <span className="font-mono truncate max-w-[280px] sm:max-w-[340px]">
                              {keyHint}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center gap-1 text-[var(--text-muted)] group-hover:text-[var(--text-primary)] transition-colors shrink-0">
                          <span className="text-[11px] font-medium hidden sm:inline">{t('env.edit.oneClickImport')}</span>
                          <ChevronRight className="w-4 h-4" />
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              {/* 底部取消 */}
              <div className="pt-3 border-t border-[var(--border-subtle)] flex items-center justify-between shrink-0">
                <span className="text-[11px] text-[var(--text-muted)]">
                  {t('env.edit.candidateHint')}
                </span>
                <button
                  type="button"
                  onClick={() => onOpenChange(false)}
                  className="px-3 py-1.5 rounded-[var(--radius-sm)] text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
                >
                  {t('common.cancel')}
                </button>
              </div>
            </div>
          ) : (
            /* --- 手动填写/核对表单视图 --- */
            <form onSubmit={handleSubmit} className="flex-1 flex flex-col min-h-0 overflow-hidden">
              <div className="flex-1 overflow-y-auto min-h-0 space-y-3.5 py-3 pr-1 text-xs">
                {/* 导入成功提示 */}
                {importedNotice && (
                  <div className="flex items-center gap-2 p-2.5 rounded-[var(--radius-md)] bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-300 text-xs animate-in fade-in">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    <div className="flex-1">{resolveLocalizedText(importedNotice, t)}</div>
                    <button
                      type="button"
                      onClick={() => setImportedNotice(null)}
                      className="text-emerald-700 dark:text-emerald-300 hover:opacity-80 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}

                {/* Error notice */}
                {error && (
                  <div className="flex items-start gap-2 p-2.5 rounded-[var(--radius-md)] bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-red-700 dark:text-red-300 text-xs animate-in fade-in">
                    <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
                    <div className="flex-1 leading-snug">{resolveLocalizedText(error, t)}</div>
                  </div>
                )}

                {/* 机器标识 & 显示名称 */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                      {t('env.edit.idLabel')}<span className="text-red-500">*</span>
                    </label>
                    <input
                      type="text"
                      value={id}
                      onChange={(e) => setId(e.target.value.toLowerCase())}
                      disabled={!isCreate}
                      placeholder="dev-vps / build-node"
                      className={`w-full h-8 px-2.5 rounded-[var(--radius-md)] border text-xs font-mono transition-all ${
                        isCreate
                          ? 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-strong)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-muted)] cursor-not-allowed select-none'
                      }`}
                    />
                    <span className="text-[10px] text-[var(--text-muted)] mt-0.5 block">
                      {isCreate ? t('env.edit.idHint') : t('env.edit.idHintLocked')}
                    </span>
                  </div>

                  <div>
                    <label className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                      {t('env.edit.nameLabel')}<span className="text-red-500">*</span>
                    </label>
                    <input
                      type="text"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder={t('env.edit.namePh')}
                      className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-strong)] transition-all"
                    />
                    <span className="text-[10px] text-[var(--text-muted)] mt-0.5 block">{t('env.edit.nameHint')}</span>
                  </div>
                </div>

                {/* 用途描述 (给模型看的提示) */}
                <div>
                  <label className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                    {t('env.edit.descLabel')}
                  </label>
                  <textarea
                    rows={2}
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder={t('env.edit.descPh')}
                    className="w-full p-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-strong)] transition-all resize-none leading-relaxed"
                  />
                </div>

                {/* 主机地址与端口 */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="sm:col-span-2">
                    <label className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                      {t('env.edit.hostLabel')}<span className="text-red-500">*</span>
                    </label>
                    <input
                      type="text"
                      value={host}
                      onChange={(e) => setHost(e.target.value)}
                      placeholder={t('env.edit.hostPh')}
                      className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-strong)] transition-all"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                      {t('env.edit.portLabel')}<span className="text-red-500">*</span>
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      value={port}
                      onChange={(e) => setPort(Number(e.target.value))}
                      placeholder="22"
                      className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-strong)] transition-all"
                    />
                  </div>
                </div>

                {/* 用户名与工作目录 */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                      {t('env.edit.userLabel')}<span className="text-red-500">*</span>
                    </label>
                    <div className="relative">
                      <User className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        type="text"
                        value={user}
                        onChange={(e) => setUser(e.target.value)}
                        placeholder={t('env.edit.userPh')}
                        className="w-full h-8 pl-8 pr-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-strong)] transition-all"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                      {t('env.edit.cwdLabel')}<span className="text-red-500">*</span>
                    </label>
                    <div className="relative">
                      <Folder className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        type="text"
                        value={cwd}
                        onChange={(e) => setCwd(e.target.value)}
                        placeholder={t('env.edit.cwdPh')}
                        className="w-full h-8 pl-8 pr-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-strong)] transition-all"
                      />
                    </div>
                  </div>
                </div>

                {/* 本地私钥路径 (Identity File) */}
                <div>
                  <label className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                    {t('env.edit.keyLabel')}
                  </label>
                  <div className="relative">
                    <Key className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={identityFile}
                      onChange={(e) => setIdentityFile(e.target.value)}
                      placeholder={
                        !isCreate && environment?.hasIdentityFile
                          ? t('env.edit.keySetPh')
                          : t('env.edit.keyEmptyPh')
                      }
                      className="w-full h-8 pl-8 pr-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-strong)] transition-all"
                    />
                  </div>
                  <span className="text-[10px] text-[var(--text-muted)] mt-1 block">
                    {t('env.edit.keyHint')}
                  </span>
                </div>

                {/* 允许远程文件写入开关 */}
                <div className="flex items-start justify-between gap-3 pt-2 border-t border-[var(--border-subtle)]">
                  <div className="min-w-0 space-y-0.5">
                    <label
                      htmlFor="env-allow-file-write"
                      className="block text-[11px] font-medium text-[var(--text-secondary)] cursor-pointer"
                    >
                      {t('env.edit.allowFileWriteLabel')}
                    </label>
                    <p className="text-[10px] text-[var(--text-muted)] leading-relaxed">
                      {t('env.edit.allowFileWriteHint')}
                    </p>
                  </div>
                  <Switch
                    id="env-allow-file-write"
                    checked={allowFileWrite}
                    onCheckedChange={setAllowFileWrite}
                  />
                </div>
              </div>

              {/* Footer */}
              <div className="pt-3 border-t border-[var(--border-subtle)] flex items-center justify-end gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => onOpenChange(false)}
                  className="px-3 py-1.5 rounded-[var(--radius-sm)] text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium hover:opacity-90 disabled:opacity-50 transition-opacity shadow-[var(--shadow-xs)] whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {saving && <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />}
                  <span>{isCreate ? t('env.edit.saveAdd') : t('env.edit.saveEdit')}</span>
                </button>
              </div>
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
