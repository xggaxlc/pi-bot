import React, { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  Bot,
  ChevronRight,
  Loader2,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { SecretInput } from '../../components/SecretInput';
import { upsertAcpAgent } from '../../lib/api';
import { usePresence } from '../../lib/usePresence';
import type { AcpAgentStatus, AcpPermissionMode } from '../../types';
import { ACP_PRESETS, type AcpPreset } from './acp/presets';

const ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

interface EnvDraftRow {
  key: string;
  value: string;
}

export interface EditAcpModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agent?: AcpAgentStatus | null;
  initialPreset?: AcpPreset | null;
  configuredIds?: ReadonlySet<string>;
  onSaved: (agentId?: string) => void | Promise<void>;
}

function splitArgsText(raw: string): string[] {
  return raw
    .split(/\s+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export const EditAcpModal: React.FC<EditAcpModalProps> = ({
  open,
  onOpenChange,
  agent,
  initialPreset,
  configuredIds,
  onSaved,
}) => {
  const isCreate = !agent;

  const [mode, setMode] = useState<'preset' | 'custom'>(() => {
    if (!isCreate) return 'custom';
    if (initialPreset) return 'preset';
    const firstAvailable = ACP_PRESETS.find((preset) => !configuredIds?.has(preset.id));
    return firstAvailable ? 'preset' : 'custom';
  });
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [id, setId] = useState(agent?.id ?? initialPreset?.id ?? '');
  const [name, setName] = useState(agent?.name ?? initialPreset?.name ?? '');
  const [description, setDescription] = useState(
    agent?.description ?? initialPreset?.description ?? '',
  );
  const [command, setCommand] = useState(agent?.command ?? initialPreset?.command ?? '');
  const [argsText, setArgsText] = useState(
    (agent?.args ?? initialPreset?.args ?? []).join(' '),
  );
  const [cwd, setCwd] = useState(agent?.cwd ?? '');
  const [permissionMode, setPermissionMode] = useState<AcpPermissionMode>(
    agent?.permissionMode ?? initialPreset?.permissionMode ?? 'auto_allow',
  );
  const [defaultModel, setDefaultModel] = useState(agent?.defaultModel ?? '');
  const [defaultThinkingLevel, setDefaultThinkingLevel] = useState(
    agent?.defaultThinkingLevel ?? '',
  );
  const [timeoutSec, setTimeoutSec] = useState(String(agent?.timeoutSec ?? 600));
  const [existingEnvKeys, setExistingEnvKeys] = useState<string[]>(agent?.envKeys ?? []);
  const [removedEnvKeys, setRemovedEnvKeys] = useState<string[]>([]);
  const [envRows, setEnvRows] = useState<EnvDraftRow[]>([]);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const applyPreset = (preset: AcpPreset) => {
    setMode('preset');
    if (isCreate) setId(preset.id);
    setName(preset.name);
    setDescription(preset.description);
    setCommand(preset.command);
    setArgsText(preset.args.join(' '));
    setPermissionMode(preset.permissionMode);
    setAdvancedOpen(false);
    setError(null);
  };

  const switchToCustom = () => {
    if (mode === 'preset') {
      setId('');
      setName('');
      setDescription('');
      setCommand('');
      setArgsText('');
      setPermissionMode('auto_allow');
    }
    setMode('custom');
    setAdvancedOpen(false);
    setError(null);
  };

  useEffect(() => {
    if (!open) return;
    setError(null);
    setAdvancedOpen(false);
    if (agent) {
      setId(agent.id);
      setName(agent.name);
      setDescription(agent.description ?? '');
      setCommand(agent.command);
      setArgsText((agent.args ?? []).join(' '));
      setCwd(agent.cwd ?? '');
      setPermissionMode(agent.permissionMode);
      setDefaultModel(agent.defaultModel ?? '');
      setDefaultThinkingLevel(agent.defaultThinkingLevel ?? '');
      setTimeoutSec(String(agent.timeoutSec ?? 600));
      setExistingEnvKeys(agent.envKeys ?? []);
      setRemovedEnvKeys([]);
      setEnvRows([]);
    } else if (initialPreset) {
      setMode('preset');
      setId(initialPreset.id);
      setName(initialPreset.name);
      setDescription(initialPreset.description);
      setCommand(initialPreset.command);
      setArgsText(initialPreset.args.join(' '));
      setCwd('');
      setPermissionMode(initialPreset.permissionMode);
      setDefaultModel('');
      setDefaultThinkingLevel('');
      setTimeoutSec('600');
      setExistingEnvKeys([]);
      setRemovedEnvKeys([]);
      setEnvRows([]);
    } else {
      const firstAvailable = ACP_PRESETS.find((preset) => !configuredIds?.has(preset.id));
      if (firstAvailable) {
        setMode('preset');
        setId(firstAvailable.id);
        setName(firstAvailable.name);
        setDescription(firstAvailable.description);
        setCommand(firstAvailable.command);
        setArgsText(firstAvailable.args.join(' '));
        setPermissionMode(firstAvailable.permissionMode);
      } else {
        setMode('custom');
        setId('');
        setName('');
        setDescription('');
        setCommand('');
        setArgsText('');
        setPermissionMode('auto_allow');
      }
      setCwd('');
      setDefaultModel('');
      setDefaultThinkingLevel('');
      setTimeoutSec('600');
      setExistingEnvKeys([]);
      setRemovedEnvKeys([]);
      setEnvRows([]);
    }
  }, [open, agent, initialPreset, configuredIds]);

  const handleToggleRemoveEnvKey = (key: string) => {
    setRemovedEnvKeys((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key],
    );
  };

  const handleAddEnvRow = () => {
    setEnvRows((prev) => [...prev, { key: '', value: '' }]);
  };

  const handleUpdateEnvRow = (index: number, patch: Partial<EnvDraftRow>) => {
    setEnvRows((prev) => prev.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  const handleRemoveEnvRow = (index: number) => {
    setEnvRows((prev) => prev.filter((_, i) => i !== index));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetId = id.trim();
    if (!targetId) {
      if (isCreate && mode === 'preset') setAdvancedOpen(true);
      setError('智能体 ID 不能为空');
      return;
    }
    if (!ID_REGEX.test(targetId)) {
      if (isCreate && mode === 'preset') setAdvancedOpen(true);
      setError('智能体 ID 只能包含英文字母、数字、点、下划线与连字符（最多 64 位）');
      return;
    }
    const trimmedCmd = command.trim();
    if (!trimmedCmd) {
      if (!isCreate || mode === 'preset') setAdvancedOpen(true);
      setError('启动命令 (command) 不能为空');
      return;
    }

    const parsedTimeout = Number(timeoutSec);
    if (!Number.isFinite(parsedTimeout) || parsedTimeout < 10 || parsedTimeout > 3600) {
      setAdvancedOpen(true);
      setError('超时时间需在 10 到 3600 秒之间');
      return;
    }

    const envPatch: Record<string, string> = {};
    for (const row of envRows) {
      const k = row.key.trim();
      if (!k) continue;
      envPatch[k] = row.value;
    }

    setSubmitting(true);
    setError(null);
    try {
      await upsertAcpAgent(targetId, {
        name: name.trim() || undefined,
        description: description.trim() || undefined,
        command: trimmedCmd,
        args: splitArgsText(argsText),
        cwd: cwd.trim(),
        defaultModel: defaultModel.trim(),
        defaultThinkingLevel: defaultThinkingLevel.trim(),
        permissionMode,
        timeoutSec: Math.floor(parsedTimeout),
        ...(Object.keys(envPatch).length > 0 ? { env: envPatch } : {}),
        ...(removedEnvKeys.length > 0 ? { unsetEnvKeys: removedEnvKeys } : {}),
      });
      await onSaved(targetId);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存 ACP 智能体失败');
    } finally {
      setSubmitting(false);
    }
  };

  const selectedPreset =
    isCreate && mode === 'preset'
      ? (ACP_PRESETS.find((preset) => preset.id === id) ?? null)
      : null;

  const hasCustomAdvanced = Boolean(
    cwd.trim() ||
      defaultModel.trim() ||
      defaultThinkingLevel.trim() ||
      timeoutSec !== '600' ||
      permissionMode !== 'auto_allow' ||
      existingEnvKeys.length > 0 ||
      envRows.length > 0,
  );

  const cmdPreview = [command.trim(), argsText.trim()].filter(Boolean).join(' ');

  const { present, visible } = usePresence(open, 150);
  if (!present) return null;

  const renderTuningFields = () => (
    <>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label htmlFor="acp-cwd" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
            默认工作目录（可选，留空沿用当前 Bot 工作区）
          </label>
          <input
            id="acp-cwd"
            type="text"
            value={cwd}
            disabled={submitting}
            onChange={(e) => setCwd(e.target.value)}
            placeholder="/path/to/repo"
            className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
          />
        </div>
        <div>
          <label htmlFor="acp-perm" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
            内部工具权限策略
          </label>
          <select
            id="acp-perm"
            value={permissionMode}
            disabled={submitting}
            onChange={(e) => setPermissionMode(e.target.value as AcpPermissionMode)}
            className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
          >
            <option value="auto_allow">自动允许（auto_allow）</option>
            <option value="read_only">仅允许只读操作（read_only）</option>
            <option value="deny_all">全部拒绝（deny_all）</option>
          </select>
          {permissionMode === 'auto_allow' && (
            <p className="mt-1 text-[10.5px] text-amber-700 dark:text-amber-300 leading-relaxed">
              自动允许 = 外部智能体的每次工具调用（包括写文件、执行命令、联网）都直接放行，它以
              <strong className="font-semibold">当前用户身份</strong>
              在本机运行，不经过平台沙箱。只在完全信任这个 CLI 时使用。
            </p>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div>
          <label htmlFor="acp-model" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
            默认模型（可选）
          </label>
          {agent && agent.models.length > 0 ? (
            <select
              id="acp-model"
              value={defaultModel}
              disabled={submitting}
              onChange={(e) => setDefaultModel(e.target.value)}
              className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
            >
              <option value="">留空用账号默认</option>
              {defaultModel && !agent.models.some((m) => m.id === defaultModel) && (
                <option value={defaultModel}>{defaultModel}（当前已填）</option>
              )}
              {agent.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name || m.id}
                </option>
              ))}
            </select>
          ) : (
            <input
              id="acp-model"
              type="text"
              value={defaultModel}
              disabled={submitting}
              onChange={(e) => setDefaultModel(e.target.value)}
              placeholder="留空用账号默认"
              className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
            />
          )}
        </div>
        <div>
          <label htmlFor="acp-thinking" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
            默认思考等级（可选）
          </label>
          {agent && agent.thinkingLevels.length > 0 ? (
            <select
              id="acp-thinking"
              value={defaultThinkingLevel}
              disabled={submitting}
              onChange={(e) => setDefaultThinkingLevel(e.target.value)}
              className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
            >
              <option value="">留空用默认</option>
              {defaultThinkingLevel &&
                !agent.thinkingLevels.some((t) => t.id === defaultThinkingLevel) && (
                  <option value={defaultThinkingLevel}>
                    {defaultThinkingLevel}（当前已填）
                  </option>
                )}
              {agent.thinkingLevels.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name || t.id}
                </option>
              ))}
            </select>
          ) : (
            <input
              id="acp-thinking"
              type="text"
              value={defaultThinkingLevel}
              disabled={submitting}
              onChange={(e) => setDefaultThinkingLevel(e.target.value)}
              placeholder="high / medium"
              className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
            />
          )}
        </div>
        <div>
          <label htmlFor="acp-timeout" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
            无活动超时（秒）
          </label>
          <input
            id="acp-timeout"
            type="number"
            min={10}
            max={3600}
            value={timeoutSec}
            disabled={submitting}
            onChange={(e) => setTimeoutSec(e.target.value)}
            className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
          />
          <p className="mt-1 text-[10px] text-[var(--text-secondary)]">
            连续无输出或工具进展时触发超时；单轮总耗时上限 4 小时
          </p>
        </div>
      </div>

      <div className="space-y-2 pt-2 border-t border-[var(--border-subtle)]">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-medium text-[var(--text-secondary)]">
            环境变量（可选，值仅写入服务端且不回传明文）
          </span>
          <button
            type="button"
            onClick={handleAddEnvRow}
            disabled={submitting}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <Plus className="w-3 h-3" />
            <span>新增变量</span>
          </button>
        </div>

        {existingEnvKeys.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {existingEnvKeys.map((key) => {
              const markedDelete = removedEnvKeys.includes(key);
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => handleToggleRemoveEnvKey(key)}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-mono cursor-pointer ${
                    markedDelete
                      ? 'border-rose-300 bg-rose-50 text-rose-700 line-through dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-300'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
                  }`}
                  title={markedDelete ? '点击恢复保留该变量' : '点击标记删除该变量'}
                >
                  <span>{key}=••••</span>
                  <Trash2 className="w-3 h-3" />
                </button>
              );
            })}
          </div>
        )}

        {envRows.map((row, index) => (
          <div key={index} className="flex items-center gap-2">
            <input
              type="text"
              value={row.key}
              disabled={submitting}
              onChange={(e) => handleUpdateEnvRow(index, { key: e.target.value })}
              placeholder="变量名（如 API_KEY）"
              className="w-2/5 h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
            />
            <SecretInput
              value={row.value}
              disabled={submitting}
              onChange={(val) => handleUpdateEnvRow(index, { value: val })}
              placeholder="变量值"
              ariaLabel={`环境变量值 ${row.key || index + 1}`}
              toggleLabel="环境变量值"
              wrapperClassName="relative flex-1 flex items-center min-w-0"
              toggleClassName="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              className="w-full h-8 pl-2.5 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
            />
            <button
              type="button"
              onClick={() => handleRemoveEnvRow(index)}
              aria-label="删除行"
              className="p-1.5 rounded-[var(--radius-sm)] text-[var(--text-muted)] hover:text-rose-600 hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </div>
        ))}
      </div>
    </>
  );

  return (
    <Dialog.Root open={visible} onOpenChange={onOpenChange}>
      <Dialog.Portal forceMount>
        <Dialog.Overlay
          forceMount
          className="fixed inset-0 bg-black/45 backdrop-blur-xs z-50 data-[state=open]:animate-in data-[state=open]:fade-in data-[state=closed]:animate-out data-[state=closed]:fade-out data-[state=closed]:!pointer-events-none"
        />
        <Dialog.Content
          forceMount
          className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[calc(100vw-2rem)] sm:w-full max-w-lg bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-[var(--radius-xl)] shadow-[var(--shadow-lg)] border border-[var(--border-subtle)] z-50 flex flex-col max-h-[85vh] sm:max-h-[90vh] overflow-hidden outline-none data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out data-[state=closed]:pointer-events-none"
        >
          <div className="p-4 sm:p-5 border-b border-[var(--border-subtle)] flex items-center justify-between shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-[var(--radius-md)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] flex items-center justify-center shrink-0 shadow-[var(--shadow-xs)]">
                <Bot className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <Dialog.Title className="text-sm font-semibold text-[var(--text-primary)] tracking-tight truncate leading-tight">
                  {isCreate ? '添加 ACP 外部智能体' : `编辑 ACP 智能体 · ${agent.name}`}
                </Dialog.Title>
                <Dialog.Description className="text-[11px] text-[var(--text-muted)] mt-0.5 truncate leading-none">
                  通过 Agent Client Protocol 接入官方完整智能体进程
                </Dialog.Description>
              </div>
            </div>

            <Dialog.Close asChild>
              <button
                type="button"
                className="rounded-full p-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                aria-label="关闭"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto overscroll-contain p-4 sm:p-5 space-y-3.5 text-xs">
            {isCreate && (
              <div className="space-y-1.5">
                <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
                  选择智能体
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {ACP_PRESETS.map((preset) => {
                    const alreadyAdded = Boolean(configuredIds?.has(preset.id));
                    const active = mode === 'preset' && id === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        disabled={alreadyAdded || submitting}
                        onClick={() => applyPreset(preset)}
                        className={`px-2.5 py-1 rounded-[var(--radius-sm)] border text-[11px] font-medium transition-colors ${
                          alreadyAdded
                            ? 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-muted)] opacity-60 cursor-not-allowed'
                            : active
                              ? 'border-[var(--accent-brand)] bg-[color-mix(in_srgb,var(--accent-brand)_10%,transparent)] text-[var(--text-primary)] cursor-pointer'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer'
                        }`}
                      >
                        <span>{preset.name}</span>
                        {alreadyAdded && <span className="ml-1 text-[10px]">(已添加)</span>}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={switchToCustom}
                    className={`px-2.5 py-1 rounded-[var(--radius-sm)] border text-[11px] font-medium transition-colors cursor-pointer ${
                      mode === 'custom'
                        ? 'border-[var(--accent-brand)] bg-[color-mix(in_srgb,var(--accent-brand)_10%,transparent)] text-[var(--text-primary)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    自定义
                  </button>
                </div>
              </div>
            )}

            {error && (
              <div
                role="alert"
                className="p-2.5 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-[var(--radius-md)] flex items-start gap-2 text-red-700 dark:text-red-300"
              >
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-500" />
                <span className="text-[11px] leading-relaxed break-all">{error}</span>
              </div>
            )}

            {isCreate && mode === 'preset' && selectedPreset && (
              <>
                <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3 space-y-1.5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="font-semibold text-xs text-[var(--text-primary)]">
                      {selectedPreset.name}
                    </span>
                    <span className="px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[10px] font-mono text-[var(--text-secondary)]">
                      {cmdPreview || `${selectedPreset.command} ${selectedPreset.args.join(' ')}`}
                    </span>
                  </div>
                  {selectedPreset.hint && (
                    <p className="text-[11px] text-[var(--text-secondary)] leading-relaxed">
                      {selectedPreset.hint}
                    </p>
                  )}
                </div>

                <div>
                  <label htmlFor="acp-name" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                    显示名称
                  </label>
                  <input
                    id="acp-name"
                    type="text"
                    value={name}
                    disabled={submitting}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Google Antigravity"
                    className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
                  />
                </div>
              </>
            )}

            {isCreate && mode === 'custom' && (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="acp-id" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                      智能体 ID *
                    </label>
                    <input
                      id="acp-id"
                      type="text"
                      value={id}
                      disabled={submitting}
                      onChange={(e) => setId(e.target.value)}
                      placeholder="my-agent"
                      className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
                    />
                  </div>
                  <div>
                    <label htmlFor="acp-name" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                      显示名称
                    </label>
                    <input
                      id="acp-name"
                      type="text"
                      value={name}
                      disabled={submitting}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="例如：我的编码智能体"
                      className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="acp-cmd" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                      启动命令 (command) *
                    </label>
                    <input
                      id="acp-cmd"
                      type="text"
                      value={command}
                      disabled={submitting}
                      onChange={(e) => setCommand(e.target.value)}
                      placeholder="agy"
                      className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
                    />
                  </div>
                  <div>
                    <label htmlFor="acp-args" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                      命令参数 (args，可选)
                    </label>
                    <input
                      id="acp-args"
                      type="text"
                      value={argsText}
                      disabled={submitting}
                      onChange={(e) => setArgsText(e.target.value)}
                      placeholder="acp"
                      className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
                    />
                  </div>
                </div>

                <div>
                  <label htmlFor="acp-desc" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                    用途说明（可选，帮助 Bot 判断何时委派）
                  </label>
                  <textarea
                    id="acp-desc"
                    rows={2}
                    value={description}
                    disabled={submitting}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="例如：擅长复杂代码库排查、多文件重构与端到端编程任务"
                    className="w-full px-2.5 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
                  />
                </div>
              </>
            )}

            {!isCreate && (
              <>
                <div className="flex items-center justify-between gap-2 flex-wrap px-2.5 py-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[11px]">
                  <span className="font-mono text-[var(--text-secondary)]">ID: {agent.id}</span>
                  <span className="font-mono text-[var(--text-muted)] truncate">{cmdPreview}</span>
                </div>

                <div>
                  <label htmlFor="acp-name" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                    显示名称
                  </label>
                  <input
                    id="acp-name"
                    type="text"
                    value={name}
                    disabled={submitting}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Google Antigravity"
                    className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
                  />
                </div>

                <div>
                  <label htmlFor="acp-desc" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                    用途说明（写入系统提示词，帮助 Bot 判断何时委派）
                  </label>
                  <textarea
                    id="acp-desc"
                    rows={2}
                    value={description}
                    disabled={submitting}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="例如：擅长复杂代码库排查、多文件重构与端到端编程任务"
                    className="w-full px-2.5 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
                  />
                </div>
              </>
            )}

            <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
              <button
                type="button"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((v) => !v)}
                className="w-full flex items-center justify-between gap-2 text-left cursor-pointer"
              >
                <div className="flex items-center gap-1.5 min-w-0">
                  <ChevronRight
                    className={`w-3.5 h-3.5 text-[var(--text-muted)] shrink-0 transition-transform ${
                      advancedOpen ? 'rotate-90' : ''
                    }`}
                  />
                  <span className="text-[11px] font-medium text-[var(--text-primary)]">高级设置</span>
                  <span className="text-[11px] text-[var(--text-muted)] truncate">
                    {isCreate && mode === 'preset' ? '通常无需修改' : '可选，留空均使用默认'}
                  </span>
                </div>
                {hasCustomAdvanced && (
                  <span className="px-1.5 py-0.5 rounded bg-[var(--bg-surface-2)] text-[10px] text-[var(--text-secondary)] shrink-0">
                    已配置
                  </span>
                )}
              </button>

              <div className={advancedOpen ? 'pt-3 space-y-3 border-t border-[var(--border-subtle)] mt-2.5' : 'hidden'}>
                {isCreate && mode === 'preset' && (
                  <>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label htmlFor="acp-id" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                          智能体 ID *
                        </label>
                        <input
                          id="acp-id"
                          type="text"
                          value={id}
                          disabled={submitting}
                          onChange={(e) => setId(e.target.value)}
                          placeholder="antigravity"
                          className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
                        />
                      </div>
                      <div className="hidden sm:block" />
                    </div>

                    <div>
                      <label htmlFor="acp-desc" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                        用途说明（写入系统提示词，帮助 Bot 判断何时委派）
                      </label>
                      <textarea
                        id="acp-desc"
                        rows={2}
                        value={description}
                        disabled={submitting}
                        onChange={(e) => setDescription(e.target.value)}
                        placeholder="例如：擅长复杂代码库排查、多文件重构与端到端编程任务"
                        className="w-full px-2.5 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
                      />
                    </div>
                  </>
                )}

                {(mode === 'preset' || !isCreate) && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label htmlFor="acp-cmd" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                        启动命令 (command) *
                      </label>
                      <input
                        id="acp-cmd"
                        type="text"
                        value={command}
                        disabled={submitting}
                        onChange={(e) => setCommand(e.target.value)}
                        placeholder="agy"
                        className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
                      />
                    </div>
                    <div>
                      <label htmlFor="acp-args" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
                        命令参数 (args，空格分隔)
                      </label>
                      <input
                        id="acp-args"
                        type="text"
                        value={argsText}
                        disabled={submitting}
                        onChange={(e) => setArgsText(e.target.value)}
                        placeholder="acp"
                        className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
                      />
                    </div>
                  </div>
                )}

                {renderTuningFields()}
              </div>
            </div>

            <div className="pt-3 border-t border-[var(--border-subtle)] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                disabled={submitting}
                className="px-3.5 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium hover:opacity-90 disabled:opacity-50 cursor-pointer"
              >
                {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{submitting ? '保存中…' : isCreate ? '保存并接入' : '保存'}</span>
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
