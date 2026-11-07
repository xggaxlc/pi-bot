import React, { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertCircle, CheckCircle2, Key, Pencil, RefreshCw, Server, ShieldCheck, Terminal, X } from 'lucide-react';
import { api } from '../lib/api';
import type { ApprovalMode, BotConfig, BotExecutionConfig, BotSettingsPayload, CompactionPolicy, SettingsPayload, SkillCatalog } from '../types';
import { CopyPath, SkillRow } from './settings/SkillRow';

interface BotEditorPayload extends BotConfig {
  soul?: string;
  memory?: { text: string; used: number; limit: number };
  effectiveCompaction?: CompactionPolicy;
}

interface EditBotModalProps {
  bot: BotConfig | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 过渡期保留：压缩已没有 Bot 级（DECISIONS D14），`App` 仍在传，等它一起清理。 */
  globalCompaction?: CompactionPolicy;
  onSaved: () => Promise<void> | void;
}

export const EditBotModal: React.FC<EditBotModalProps> = ({
  bot,
  open,
  onOpenChange,
  onSaved,
}) => {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [soul, setSoul] = useState('');
  const [memory, setMemory] = useState('');
  const [memoryLimit, setMemoryLimit] = useState(0);
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>('default');
  /** 当前 Bot 的并发任务上限（输入框草稿：数字字符串，留空表示跟随全局）。 */
  const [concurrencyDraft, setConcurrencyDraft] = useState('');
  /** 全局并发上限（用于提示文本与 placeholder）。 */
  const [globalConcurrency, setGlobalConcurrency] = useState(2);
  /** 全局思考过程展示设置（用于 placeholder 提示）。 */
  const [globalShowThinking, setGlobalShowThinking] = useState(true);
  /** 当前 Bot 的思考过程展示覆盖草稿：'inherit' | 'show' | 'hide'。 */
  const [showThinkingDraft, setShowThinkingDraft] = useState<'inherit' | 'show' | 'hide'>('inherit');
  /** 全局工具调用展示设置（用于 placeholder 提示）。 */
  const [globalShowTools, setGlobalShowTools] = useState(false);
  /** 当前 Bot 的工具调用展示覆盖草稿：'inherit' | 'show' | 'hide'。 */
  const [showToolsDraft, setShowToolsDraft] = useState<'inherit' | 'show' | 'hide'>('inherit');
  /** 全局默认模型（`values['model.default']`）；空串表示自动挑选。模型不再在 Bot 里选。 */
  const [globalModel, setGlobalModel] = useState('');
  /** 只读技能清单：本 Bot 私有那一半。共享的一半在设置面板里看。 */
  const [skills, setSkills] = useState<SkillCatalog | null>(null);
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [skillsError, setSkillsError] = useState('');
  const [skillsReload, setSkillsReload] = useState(0);

  // 运行环境 (Execution: local vs ssh)
  const [transport, setTransport] = useState<'local' | 'ssh'>('local');
  const [sshHost, setSshHost] = useState('');
  const [sshPort, setSshPort] = useState('22');
  const [sshUser, setSshUser] = useState('');
  const [sshIdentityFile, setSshIdentityFile] = useState('');
  const [sshCwd, setSshCwd] = useState('');

  // 远端 SSH 扫描与探针状态
  const [scanLoading, setScanLoading] = useState(false);
  const [scannedKeys, setScannedKeys] = useState<{ lines: string[]; fingerprints: string[] } | null>(null);
  const [acceptingKey, setAcceptingKey] = useState(false);
  const [probeLoading, setProbeLoading] = useState(false);
  const [probeResult, setProbeResult] = useState<{
    ok: boolean;
    platform?: string;
    arch?: string;
    home?: string;
    warnings?: string[];
    error?: string;
  } | null>(null);
  const [sshOpMessage, setSshOpMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    if (!open || !bot) return;
    let cancelled = false;
    setLoading(true);
    setError('');
    setConcurrencyDraft('');
    setGlobalConcurrency(2);

    // 只读提示用：全局默认模型。读不到就只说「跟随全局」，不影响保存。
    api<SettingsPayload>('/api/settings')
      .then((settings) => {
        if (!cancelled) setGlobalModel(String(settings.values['model.default'] ?? ''));
      })
      .catch(() => {
        if (!cancelled) setGlobalModel('');
      });

    const loadDetail = api<BotEditorPayload>(`/api/bots/${encodeURIComponent(bot.id)}`)
      .then((detail) => {
        if (cancelled) return;
        setName(detail.name ?? '');
        setSoul(detail.soul ?? '');
        setMemory(detail.memory?.text ?? '');
        setMemoryLimit(detail.memory?.limit ?? 0);
        setApprovalMode(detail.approvalMode === 'off' ? 'off' : 'default');
        const exec = detail.execution;
        setTransport(exec?.transport === 'ssh' ? 'ssh' : 'local');
        setSshHost(exec?.ssh?.host ?? '');
        setSshPort(exec?.ssh?.port ? String(exec.ssh.port) : '22');
        setSshUser(exec?.ssh?.user ?? '');
        setSshIdentityFile(exec?.ssh?.identityFile ?? '');
        setSshCwd(exec?.ssh?.cwd ?? '');
        setScannedKeys(null);
        setProbeResult(null);
        setSshOpMessage(null);
      });

    const loadBotSettings = api<BotSettingsPayload>(`/api/bots/${encodeURIComponent(bot.id)}/settings`)
      .then((settings) => {
        if (cancelled) return;
        const fallbackDefault = Number(
          settings.schema?.find((s) => s.key === 'runtime.concurrency')?.default ?? 2,
        );
        const globalVal = Number(settings.defaults?.['runtime.concurrency'] ?? fallbackDefault);
        setGlobalConcurrency(Number.isFinite(globalVal) ? globalVal : 2);
        const override = settings.overrides?.['runtime.concurrency'];
        if (override !== undefined && override !== null) {
          setConcurrencyDraft(String(override));
        } else {
          setConcurrencyDraft('');
        }

        const fallbackThinking = settings.schema?.find((s) => s.key === 'ui.showThinking')?.default !== false;
        const globalThinking = (settings.defaults?.['ui.showThinking'] ?? fallbackThinking) !== false;
        setGlobalShowThinking(globalThinking);
        const thinkingOverride = settings.overrides?.['ui.showThinking'];
        if (typeof thinkingOverride === 'boolean') {
          setShowThinkingDraft(thinkingOverride ? 'show' : 'hide');
        } else {
          setShowThinkingDraft('inherit');
        }

        const fallbackTools = settings.schema?.find((s) => s.key === 'ui.showTools')?.default === true;
        const globalTools = (settings.defaults?.['ui.showTools'] ?? fallbackTools) === true;
        setGlobalShowTools(globalTools);
        const toolsOverride = settings.overrides?.['ui.showTools'];
        if (typeof toolsOverride === 'boolean') {
          setShowToolsDraft(toolsOverride ? 'show' : 'hide');
        } else {
          setShowToolsDraft('inherit');
        }
      })
      .catch(() => {
        if (!cancelled) {
          setGlobalConcurrency(2);
          setConcurrencyDraft('');
          setGlobalShowThinking(true);
          setShowThinkingDraft('inherit');
          setGlobalShowTools(false);
          setShowToolsDraft('inherit');
        }
      });

    Promise.all([loadDetail, loadBotSettings])
      .catch((err: Error) => {
        if (!cancelled) setError(err.message || '读取失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, bot]);

  // 单独取技能：`bot` 对象每次列表轮询都可能换引用，技能清单没必要跟着重读。
  useEffect(() => {
    if (!open || !bot?.id) return;
    let cancelled = false;
    setSkillsLoading(true);
    setSkillsError('');
    api<SkillCatalog>(`/api/skills/${encodeURIComponent(bot.id)}`)
      .then((catalog) => {
        if (!cancelled) setSkills(catalog);
      })
      .catch((err: Error) => {
        if (cancelled) return;
        setSkills(null);
        setSkillsError(err.message || '读取技能失败');
      })
      .finally(() => {
        if (!cancelled) setSkillsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, bot?.id, skillsReload]);

  const handleScanHostKey = async () => {
    if (!bot?.id) return;
    setScanLoading(true);
    setSshOpMessage(null);
    try {
      const res = await api<{ lines: string[]; fingerprints: string[] }>(
        `/api/bots/${encodeURIComponent(bot.id)}/execution/scan`,
        { method: 'POST' },
      );
      setScannedKeys(res);
      setSshOpMessage({ type: 'success', text: `成功获取到 ${res.fingerprints.length} 个主机密钥指纹` });
    } catch (err) {
      setSshOpMessage({ type: 'error', text: err instanceof Error ? err.message : '扫描失败' });
    } finally {
      setScanLoading(false);
    }
  };

  const handleAcceptHostKey = async () => {
    if (!bot?.id || !scannedKeys) return;
    setAcceptingKey(true);
    setSshOpMessage(null);
    try {
      await api(`/api/bots/${encodeURIComponent(bot.id)}/execution/accept`, {
        method: 'POST',
        body: { lines: scannedKeys.lines },
      });
      setSshOpMessage({ type: 'success', text: '主机公钥指纹已成功受信任！' });
      setScannedKeys(null);
    } catch (err) {
      setSshOpMessage({ type: 'error', text: err instanceof Error ? err.message : '信任保存失败' });
    } finally {
      setAcceptingKey(false);
    }
  };

  const handleForgetHostKey = async () => {
    if (!bot?.id) return;
    setSshOpMessage(null);
    try {
      await api(`/api/bots/${encodeURIComponent(bot.id)}/execution/forget`, { method: 'POST' });
      setScannedKeys(null);
      setProbeResult(null);
      setSshOpMessage({ type: 'success', text: '已清除该主机的已知指纹并重置连接' });
    } catch (err) {
      setSshOpMessage({ type: 'error', text: err instanceof Error ? err.message : '清除失败' });
    }
  };

  const handleProbe = async () => {
    if (!bot?.id) return;
    setProbeLoading(true);
    setSshOpMessage(null);
    try {
      const res = await api<{
        ok: boolean;
        platform: string;
        arch: string;
        home: string;
        warnings?: string[];
      }>(`/api/bots/${encodeURIComponent(bot.id)}/execution/probe`, { method: 'POST' });
      setProbeResult(res);
      setSshOpMessage({
        type: 'success',
        text: `握手成功：远端系统 ${res.platform} (${res.arch}) · 家目录 ${res.home}`,
      });
    } catch (err) {
      setProbeResult({ ok: false, error: err instanceof Error ? err.message : '握手失败' });
      setSshOpMessage({ type: 'error', text: err instanceof Error ? err.message : '握手测试失败' });
    } finally {
      setProbeLoading(false);
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!bot || saving || loading) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('名称不能为空');
      return;
    }

    const concurrencyTrimmed = concurrencyDraft.trim();
    let concurrencyValue: number | null = null;
    if (concurrencyTrimmed !== '') {
      const parsed = Number(concurrencyTrimmed);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10) {
        setError('并发任务上限必须是 1 到 10 之间的整数，或留空跟随全局');
        return;
      }
      concurrencyValue = parsed;
    }

    if (transport === 'ssh') {
      if (!sshHost.trim()) {
        setError('SSH 主机地址不能为空');
        return;
      }
      if (!sshCwd.trim()) {
        setError('远端工作目录 (cwd) 不能为空');
        return;
      }
      const isAbsolute = sshCwd.trim().startsWith('/') || /^[a-zA-Z]:[/\\]/.test(sshCwd.trim());
      if (!isAbsolute) {
        setError(`远端工作目录必须是绝对路径，当前为: ${sshCwd.trim()}`);
        return;
      }
      if (sshPort.trim()) {
        const p = Number(sshPort.trim());
        if (!Number.isInteger(p) || p < 1 || p > 65535) {
          setError(`SSH 端口号必须是 1 到 65535 之间的整数`);
          return;
        }
      }
    }

    const executionPayload: BotExecutionConfig =
      transport === 'ssh'
        ? {
            transport: 'ssh',
            ssh: {
              host: sshHost.trim(),
              port: sshPort.trim() ? Number(sshPort.trim()) : 22,
              user: sshUser.trim() || undefined,
              identityFile: sshIdentityFile.trim() || undefined,
              cwd: sshCwd.trim(),
            },
          }
        : { transport: 'local' };

    setSaving(true);
    setError('');
    try {
      await Promise.all([
        api(`/api/bots/${encodeURIComponent(bot.id)}`, {
          method: 'PATCH',
          body: {
            name: trimmedName,
            soul,
            memory,
            approvalMode,
            execution: executionPayload,
          },
        }),
        api(`/api/bots/${encodeURIComponent(bot.id)}/settings`, {
          method: 'PUT',
          body: {
            overrides: {
              'runtime.concurrency': concurrencyValue,
              'ui.showThinking':
                showThinkingDraft === 'inherit'
                  ? null
                  : showThinkingDraft === 'show',
              'ui.showTools':
                showToolsDraft === 'inherit'
                  ? null
                  : showToolsDraft === 'show',
            },
          },
        }),
      ]);
      await onSaved();
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 animate-in fade-in" />
        <Dialog.Content
          className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[94vw] sm:w-[90vw] max-w-[560px] max-h-[90vh] max-h-[90dvh] bg-white rounded-2xl shadow-2xl z-50 flex flex-col overflow-hidden border border-zinc-200/90 outline-none overscroll-contain"
          aria-describedby="edit-bot-description"
        >
          <div className="flex items-center justify-between px-4 sm:px-6 pt-4 sm:pt-5 pb-3 sm:pb-4 border-b border-zinc-100">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-zinc-100 flex items-center justify-center text-zinc-700">
                <Pencil className="w-4 h-4" />
              </div>
              <div>
                <Dialog.Title className="text-sm font-semibold text-zinc-900 tracking-tight leading-none">
                  编辑智能体
                </Dialog.Title>
                <Dialog.Description id="edit-bot-description" className="text-[11px] text-zinc-400 mt-1">
                  名称、人设和记忆。ID 不能改。
                </Dialog.Description>
              </div>
            </div>
            <Dialog.Close asChild>
              <button type="button" className="rounded-full p-1.5 text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 transition-colors" aria-label="关闭">
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          <form onSubmit={handleSubmit} className="flex flex-col min-h-0">
            <div className="px-4 sm:px-6 py-4 space-y-4 text-xs overflow-y-auto overscroll-contain">
              {loading ? (
                <p className="py-8 text-center text-zinc-400">正在读取…</p>
              ) : (
                <>
                  <div>
                    <label htmlFor="edit-bot-name" className="block font-medium text-zinc-700 mb-1">名称</label>
                    <input
                      id="edit-bot-name"
                      name="name"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      maxLength={80}
                      required
                      autoFocus
                      autoComplete="off"
                      className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50/60 text-xs outline-none focus-visible:border-zinc-400 focus-visible:ring-2 focus-visible:ring-zinc-100"
                    />
                  </div>

                  <div>
                    <label htmlFor="edit-bot-id" className="block font-medium text-zinc-700 mb-1">ID</label>
                    <input
                      id="edit-bot-id"
                      name="id"
                      value={bot?.id ?? ''}
                      readOnly
                      spellCheck={false}
                      autoCapitalize="off"
                      className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-100 text-xs font-mono text-zinc-500"
                    />
                  </div>

                  <p className="rounded-xl border border-zinc-200 bg-zinc-50/60 px-3 py-2 text-[11px] text-zinc-500 leading-relaxed">
                    模型：跟随全局（{globalModel || '自动'}） · 可在对话窗口临时切换
                    {bot?.model ? (
                      <span className="block text-[10.5px] text-zinc-400">
                        当前会话模型：{bot.model.provider}/{bot.model.modelId}（在对话窗口切换）
                      </span>
                    ) : (
                      <span className="block text-[10.5px] text-zinc-400">当前会话还没有指定模型，走全局默认。</span>
                    )}
                  </p>

                  <div>
                    <label htmlFor="edit-bot-soul" className="block font-medium text-zinc-700 mb-1">人设（SOUL）</label>
                    <textarea
                      id="edit-bot-soul"
                      name="soul"
                      value={soul}
                      onChange={(e) => setSoul(e.target.value)}
                      rows={5}
                      className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50/60 text-xs leading-relaxed outline-none resize-y min-h-[96px] max-h-60 focus-visible:border-zinc-400 focus-visible:ring-2 focus-visible:ring-zinc-100"
                    />
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label htmlFor="edit-bot-memory" className="font-medium text-zinc-700">记忆</label>
                      {memoryLimit > 0 && (
                        <span className="text-[11px] text-zinc-400 font-mono">{memory.length}/{memoryLimit}</span>
                      )}
                    </div>
                    <textarea
                      id="edit-bot-memory"
                      name="memory"
                      value={memory}
                      onChange={(e) => setMemory(e.target.value)}
                      rows={6}
                      aria-describedby="edit-bot-memory-hint"
                      className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50/60 text-xs leading-relaxed outline-none resize-y min-h-[120px] max-h-72 focus-visible:border-zinc-400 focus-visible:ring-2 focus-visible:ring-zinc-100"
                    />
                    <p id="edit-bot-memory-hint" className="mt-1 text-[11px] text-zinc-400 leading-relaxed">
                      这是这个 Bot 的记忆文件。保存会按你写的内容整份替换。清空再保存，等于删掉这些记忆。新话题和压缩不会删记忆。
                    </p>
                  </div>

                  <fieldset className="rounded-2xl border border-zinc-200 p-3 space-y-2">
                    <legend className="px-1 font-medium text-zinc-700">审批</legend>
                    <label className="flex items-start gap-2">
                      <input
                        type="radio"
                        name="approvalMode"
                        value="default"
                        className="mt-0.5 accent-emerald-600"
                        checked={approvalMode === 'default'}
                        onChange={() => setApprovalMode('default')}
                      />
                      <span>
                        <span className="block font-medium text-zinc-800">默认审批</span>
                        <span className="block text-[11px] text-zinc-400">按安全策略询问。明确拒绝的操作仍然拒绝。</span>
                      </span>
                    </label>
                    <label className="flex items-start gap-2">
                      <input
                        type="radio"
                        name="approvalMode"
                        value="off"
                        className="mt-0.5 accent-emerald-600"
                        checked={approvalMode === 'off'}
                        onChange={() => setApprovalMode('off')}
                      />
                      <span>
                        <span className="block font-medium text-zinc-800">不审批</span>
                        <span className="block text-[11px] text-zinc-400">需要询问的操作直接放行。明确拒绝的仍然拒绝。</span>
                      </span>
                    </label>
                  </fieldset>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label htmlFor="edit-bot-concurrency" className="font-medium text-zinc-700">
                        并发任务上限
                      </label>
                      {concurrencyDraft !== '' && (
                        <button
                          type="button"
                          onClick={() => setConcurrencyDraft('')}
                          className="text-[11px] text-zinc-500 hover:text-zinc-700 hover:underline cursor-pointer"
                        >
                          重置为跟随全局（默认 {globalConcurrency}）
                        </button>
                      )}
                    </div>
                    <input
                      id="edit-bot-concurrency"
                      name="concurrency"
                      type="number"
                      min={1}
                      max={10}
                      step={1}
                      value={concurrencyDraft}
                      onChange={(e) => setConcurrencyDraft(e.target.value)}
                      placeholder={`跟随全局（默认 ${globalConcurrency}）`}
                      className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50/60 text-xs outline-none focus-visible:border-zinc-400 focus-visible:ring-2 focus-visible:ring-zinc-100 placeholder:text-zinc-400"
                    />
                    <p className="mt-1 text-[11px] text-zinc-400 leading-relaxed">
                      该 Bot 同时执行的任务上限（范围 1–10）。留空则跟随全局设置（当前：{globalConcurrency}）。
                    </p>
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label htmlFor="edit-bot-show-thinking" className="font-medium text-zinc-700">
                        思考过程展示
                      </label>
                      {showThinkingDraft !== 'inherit' && (
                        <button
                          type="button"
                          onClick={() => setShowThinkingDraft('inherit')}
                          className="text-[11px] text-zinc-500 hover:text-zinc-700 hover:underline cursor-pointer"
                        >
                          重置为跟随全局（默认 {globalShowThinking ? '展示' : '隐藏'}）
                        </button>
                      )}
                    </div>
                    <select
                      id="edit-bot-show-thinking"
                      value={showThinkingDraft}
                      onChange={(e) => setShowThinkingDraft(e.target.value as 'inherit' | 'show' | 'hide')}
                      className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50/60 text-xs outline-none focus-visible:border-zinc-400 focus-visible:ring-2 focus-visible:ring-zinc-100 cursor-pointer"
                    >
                      <option value="inherit">跟随全局设置（当前默认：{globalShowThinking ? '展示' : '隐藏'}）</option>
                      <option value="show">强制展示思考过程</option>
                      <option value="hide">强制隐藏思考过程</option>
                    </select>
                    <p className="mt-1 text-[11px] text-zinc-400 leading-relaxed">
                      是否在聊天中展示该 Bot 的深度思考折叠卡片。
                    </p>
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label htmlFor="edit-bot-show-tools" className="font-medium text-zinc-700">
                        工具调用展示
                      </label>
                      {showToolsDraft !== 'inherit' && (
                        <button
                          type="button"
                          onClick={() => setShowToolsDraft('inherit')}
                          className="text-[11px] text-zinc-500 hover:text-zinc-700 hover:underline cursor-pointer"
                        >
                          重置为跟随全局（默认 {globalShowTools ? '展示' : '隐藏'}）
                        </button>
                      )}
                    </div>
                    <select
                      id="edit-bot-show-tools"
                      value={showToolsDraft}
                      onChange={(e) => setShowToolsDraft(e.target.value as 'inherit' | 'show' | 'hide')}
                      className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50/60 text-xs outline-none focus-visible:border-zinc-400 focus-visible:ring-2 focus-visible:ring-zinc-100 cursor-pointer"
                    >
                      <option value="inherit">跟随全局设置（当前默认：{globalShowTools ? '展示' : '隐藏'}）</option>
                      <option value="show">强制展示工具调用</option>
                      <option value="hide">强制隐藏工具调用</option>
                    </select>
                    <p className="mt-1 text-[11px] text-zinc-400 leading-relaxed">
                      是否在聊天中展示该 Bot 的工具调用卡片（如 bash、get_task 等）。
                    </p>
                  </div>

                  {/* 运行环境 (Execution) */}
                  <div className="space-y-3 border-t border-zinc-100 pt-4">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5">
                        <Server className="w-4 h-4 text-zinc-600" />
                        <label className="font-medium text-zinc-700">运行环境 (Execution)</label>
                      </div>
                      <span className="text-[11px] text-zinc-400 font-mono">pi-env</span>
                    </div>

                    <div className="grid grid-cols-2 gap-2 text-xs">
                      <button
                        type="button"
                        onClick={() => setTransport('local')}
                        className={`flex flex-col items-start gap-1 p-3 rounded-xl border text-left transition-colors cursor-pointer ${
                          transport === 'local'
                            ? 'border-zinc-900 bg-zinc-900 text-white shadow-xs'
                            : 'border-zinc-200 bg-white hover:bg-zinc-50 text-zinc-700'
                        }`}
                      >
                        <div className="flex items-center gap-1.5 font-medium">
                          <Terminal className="w-3.5 h-3.5" />
                          <span>本机环境 (Local)</span>
                        </div>
                        <p
                          className={`text-[10.5px] leading-relaxed ${
                            transport === 'local' ? 'text-zinc-300' : 'text-zinc-400'
                          }`}
                        >
                          默认模式，直接在本机环境运行工具与 Shell。
                        </p>
                      </button>

                      <button
                        type="button"
                        onClick={() => setTransport('ssh')}
                        className={`flex flex-col items-start gap-1 p-3 rounded-xl border text-left transition-colors cursor-pointer ${
                          transport === 'ssh'
                            ? 'border-zinc-900 bg-zinc-900 text-white shadow-xs'
                            : 'border-zinc-200 bg-white hover:bg-zinc-50 text-zinc-700'
                        }`}
                      >
                        <div className="flex items-center gap-1.5 font-medium">
                          <Server className="w-3.5 h-3.5" />
                          <span>SSH 远端主机</span>
                        </div>
                        <p
                          className={`text-[10.5px] leading-relaxed ${
                            transport === 'ssh' ? 'text-zinc-300' : 'text-zinc-400'
                          }`}
                        >
                          透明分流到远程机器，无需在远端安装 Node。
                        </p>
                      </button>
                    </div>

                    {transport === 'ssh' && (
                      <div className="rounded-xl border border-zinc-200/90 bg-zinc-50/50 p-3.5 space-y-3 animate-in fade-in">
                        <div className="grid grid-cols-3 gap-2">
                          <div className="col-span-2">
                            <label className="block text-[11px] font-medium text-zinc-600 mb-1">
                              主机地址 (Host) *
                            </label>
                            <input
                              type="text"
                              value={sshHost}
                              onChange={(e) => setSshHost(e.target.value)}
                              placeholder="192.168.1.100 或 example.com"
                              className="w-full px-2.5 py-1.5 rounded-lg border border-zinc-200 bg-white text-xs outline-none focus-visible:border-zinc-400"
                            />
                          </div>
                          <div>
                            <label className="block text-[11px] font-medium text-zinc-600 mb-1">
                              端口 (Port)
                            </label>
                            <input
                              type="number"
                              value={sshPort}
                              onChange={(e) => setSshPort(e.target.value)}
                              placeholder="22"
                              className="w-full px-2.5 py-1.5 rounded-lg border border-zinc-200 bg-white text-xs outline-none focus-visible:border-zinc-400"
                            />
                          </div>
                        </div>

                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <label className="block text-[11px] font-medium text-zinc-600 mb-1">
                              用户名 (User，可选)
                            </label>
                            <input
                              type="text"
                              value={sshUser}
                              onChange={(e) => setSshUser(e.target.value)}
                              placeholder="例如 root 或 ubuntu"
                              className="w-full px-2.5 py-1.5 rounded-lg border border-zinc-200 bg-white text-xs outline-none focus-visible:border-zinc-400"
                            />
                          </div>
                          <div>
                            <label className="block text-[11px] font-medium text-zinc-600 mb-1">
                              私钥路径 (Identity File，可选)
                            </label>
                            <input
                              type="text"
                              value={sshIdentityFile}
                              onChange={(e) => setSshIdentityFile(e.target.value)}
                              placeholder="~/.ssh/id_rsa 或绝对路径"
                              className="w-full px-2.5 py-1.5 rounded-lg border border-zinc-200 bg-white text-xs outline-none focus-visible:border-zinc-400 font-mono text-[11px]"
                            />
                          </div>
                        </div>

                        <div>
                          <label className="block text-[11px] font-medium text-zinc-600 mb-1">
                            远端工作目录 (Remote CWD) *
                          </label>
                          <input
                            type="text"
                            value={sshCwd}
                            onChange={(e) => setSshCwd(e.target.value)}
                            placeholder="必填远端绝对路径，例如 /root/project"
                            className="w-full px-2.5 py-1.5 rounded-lg border border-zinc-200 bg-white text-xs outline-none focus-visible:border-zinc-400 font-mono text-[11px]"
                          />
                          <p className="mt-1 text-[10.5px] text-zinc-400">
                            Bot 在远端主机执行文件读写、命令运行等操作时的根工作目录。
                          </p>
                        </div>

                        {/* SSH 认证与探针操作区 */}
                        <div className="border-t border-zinc-200/60 pt-2.5 space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-[11px] font-medium text-zinc-600">远端主机认证与连接</span>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={scanLoading || !sshHost.trim()}
                                onClick={handleScanHostKey}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-zinc-200 bg-white text-[11px] text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 cursor-pointer"
                              >
                                {scanLoading ? (
                                  <RefreshCw className="w-3 h-3 animate-spin" />
                                ) : (
                                  <Key className="w-3 h-3 text-zinc-500" />
                                )}
                                <span>扫描主机指纹</span>
                              </button>
                              <button
                                type="button"
                                disabled={probeLoading || !sshHost.trim()}
                                onClick={handleProbe}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-zinc-200 bg-white text-[11px] text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 cursor-pointer"
                              >
                                {probeLoading ? (
                                  <RefreshCw className="w-3 h-3 animate-spin" />
                                ) : (
                                  <Terminal className="w-3 h-3 text-zinc-500" />
                                )}
                                <span>测试连接 (Probe)</span>
                              </button>
                              <button
                                type="button"
                                onClick={handleForgetHostKey}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] text-zinc-400 hover:text-red-600 cursor-pointer"
                                title="清除已知主机记录"
                              >
                                清除指纹
                              </button>
                            </div>
                          </div>

                          {/* 操作反馈消息 */}
                          {sshOpMessage && (
                            <div
                              className={`p-2 rounded-lg text-[11px] flex items-start gap-1.5 leading-snug ${
                                sshOpMessage.type === 'success'
                                  ? 'bg-emerald-50 text-emerald-700 border border-emerald-200/80'
                                  : 'bg-red-50 text-red-700 border border-red-200/80'
                              }`}
                            >
                              {sshOpMessage.type === 'success' ? (
                                <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                              ) : (
                                <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                              )}
                              <span>{sshOpMessage.text}</span>
                            </div>
                          )}

                          {/* 扫描到的指纹卡片 */}
                          {scannedKeys && (
                            <div className="p-2.5 rounded-lg border border-amber-200/80 bg-amber-50/60 space-y-2">
                              <div className="flex items-center justify-between">
                                <span className="text-[11px] font-medium text-amber-800">
                                  检测到远端主机公钥指纹：
                                </span>
                                <button
                                  type="button"
                                  disabled={acceptingKey}
                                  onClick={handleAcceptHostKey}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-amber-700 text-white text-[10.5px] font-medium hover:bg-amber-800 disabled:opacity-50 cursor-pointer"
                                >
                                  {acceptingKey ? (
                                    <RefreshCw className="w-3 h-3 animate-spin" />
                                  ) : (
                                    <ShieldCheck className="w-3 h-3" />
                                  )}
                                  <span>信任并接受此指纹</span>
                                </button>
                              </div>
                              <ul className="space-y-1">
                                {scannedKeys.fingerprints.map((fp, i) => (
                                  <li
                                    key={i}
                                    className="font-mono text-[10px] text-amber-900 bg-white/70 px-2 py-0.5 rounded border border-amber-100 break-all select-all"
                                  >
                                    {fp}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}

                          {/* 探针详细返回 */}
                          {probeResult && probeResult.ok && (
                            <div className="p-2.5 rounded-lg border border-emerald-200/80 bg-emerald-50/50 space-y-1 text-[11px] text-emerald-800">
                              <div className="flex items-center gap-1.5 font-medium">
                                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                                <span>握手探针成功</span>
                              </div>
                              <div className="grid grid-cols-2 gap-x-2 gap-y-0.5 text-[10.5px] text-emerald-700 font-mono">
                                <div>平台: {probeResult.platform} ({probeResult.arch})</div>
                                <div>家目录: {probeResult.home}</div>
                              </div>
                              {probeResult.warnings && probeResult.warnings.length > 0 && (
                                <p className="text-[10px] text-amber-600">
                                  警告: {probeResult.warnings.join('; ')}
                                </p>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  <section className="space-y-2 border-t border-zinc-100 pt-4" aria-labelledby="edit-bot-skills">
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <h3 id="edit-bot-skills" className="font-medium text-zinc-700">技能</h3>
                        {skills && (
                          <span className="rounded-full bg-zinc-100 px-1.5 py-0.5 text-[10px] text-zinc-500">
                            私有 {skills.counts.private}
                          </span>
                        )}
                      </div>
                      {skills && <CopyPath value={skills.roots.private} />}
                    </div>

                    {skillsLoading && !skills ? (
                      <div className="space-y-1.5">
                        {[0, 1].map((row) => (
                          <div key={row} className="h-8 rounded-xl bg-zinc-50 animate-pulse" />
                        ))}
                      </div>
                    ) : skillsError ? (
                      <p className="flex flex-wrap items-center gap-2 text-[11px] text-red-600">
                        {skillsError}
                        <button
                          type="button"
                          onClick={() => setSkillsReload((n) => n + 1)}
                          className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2 py-0.5 text-[10.5px] text-zinc-700 hover:bg-zinc-50"
                        >
                          <RefreshCw className="w-3 h-3" />
                          重试
                        </button>
                      </p>
                    ) : (skills?.private.length ?? 0) === 0 ? (
                      <p className="rounded-xl border border-dashed border-zinc-200 px-3 py-4 text-center text-[10.5px] leading-relaxed text-zinc-400">
                        这个 Bot 还没有私有技能。把{' '}
                        <span className="font-mono break-all">{skills?.roots.private ?? '~/.pi-bot/bots/<id>/skills'}/&lt;name&gt;/SKILL.md</span>{' '}
                        放进去即可，下次对话自动生效。
                      </p>
                    ) : (
                      <div className="divide-y divide-zinc-100 overflow-hidden rounded-xl border border-zinc-200/90">
                        {skills?.private.map((skill) => (
                          <SkillRow key={skill.name} skill={skill} />
                        ))}
                      </div>
                    )}
                    <p className="text-[10.5px] leading-relaxed text-zinc-400">
                      只读展示：技能是磁盘上的目录，这里不新建也不删除。同名的会覆盖共享技能。
                    </p>
                  </section>

                </>
              )}

              {error && (
                <p role="alert" className="text-[12px] text-red-600">
                  {error}
                </p>
              )}
            </div>

            <div className="px-4 sm:px-6 py-3 sm:py-3.5 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))] border-t border-zinc-100 bg-[#fafafa] flex items-center justify-end gap-2">
              <Dialog.Close asChild>
                <button type="button" className="px-3 py-1.5 rounded-xl text-xs text-zinc-600 hover:bg-zinc-100 cursor-pointer">
                  取消
                </button>
              </Dialog.Close>
              <button
                type="submit"
                disabled={loading || saving}
                className="px-4 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 disabled:bg-zinc-300 text-white text-xs font-medium cursor-pointer"
              >
                {saving ? '保存中…' : '保存'}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
