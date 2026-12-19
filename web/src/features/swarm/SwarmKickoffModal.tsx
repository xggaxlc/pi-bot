import React, { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ChevronDown, ChevronRight, Network, X } from 'lucide-react';
import type { BotConfig, BotSettingsPayload, RemoteEnvironment } from '../../types';
import { api } from '../../lib/api';
import { listEnvironments } from '../../lib/api/environments-ssh';
import { createSwarm } from '../../lib/api/swarms';
import { closeSwarmKickoff, fetchSwarmDetail, fetchSwarmsForConversation, openSwarmDrawer } from '../../store/swarmStore';
import { useSlice } from '../../store/useStore';
import { useI18n } from '../../lib/i18n';

function readPositiveSetting(values: Record<string, unknown>, key: string, fallback: number): number {
  const num = Number(values[key]);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : fallback;
}

export const SwarmKickoffModal: React.FC<{
  open: boolean;
  activeBot: BotConfig | null;
  conversationId: string | null;
}> = ({ open, activeBot, conversationId }) => {
  const { t } = useI18n();
  const globalSettings = useSlice((s) => s.session.globalSettings);
  const [goal, setGoal] = useState('');
  const [title, setTitle] = useState('');
  const [envId, setEnvId] = useState('local');
  const [repoPath, setRepoPath] = useState('');
  const [environments, setEnvironments] = useState<RemoteEnvironment[]>([]);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [maxMembers, setMaxMembers] = useState(32);
  const [maxConcurrent, setMaxConcurrent] = useState(6);
  const [maxAutoWakes, setMaxAutoWakes] = useState(80);
  const [maxBoardMessages, setMaxBoardMessages] = useState(240);
  const [deadlineMin, setDeadlineMin] = useState(180);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const isAcpBot = Boolean(activeBot?.acpAgentId?.trim());

  useEffect(() => {
    if (!open) return;
    setMaxMembers(readPositiveSetting(globalSettings, 'swarm.maxMembers', 32));
    setMaxConcurrent(readPositiveSetting(globalSettings, 'swarm.maxConcurrent', 6));
    setMaxAutoWakes(readPositiveSetting(globalSettings, 'swarm.maxAutoWakes', 80));
    setMaxBoardMessages(readPositiveSetting(globalSettings, 'swarm.maxBoardMessages', 240));
    setDeadlineMin(readPositiveSetting(globalSettings, 'swarm.deadlineMin', 180));

    if (!activeBot || isAcpBot) return;
    let cancelled = false;
    setEnvId(activeBot.defaultEnv || 'local');
    listEnvironments()
      .then((list) => {
        if (!cancelled && Array.isArray(list)) {
          const enabled = list.filter((e) => e.enabled !== false);
          setEnvironments(enabled);
          setEnvId((prev) => (enabled.find((e) => e.id === prev)?.readOnly ? 'local' : prev));
        }
      })
      .catch(() => {});
    api<BotSettingsPayload>(`/api/bots/${encodeURIComponent(activeBot.id)}/settings`, { cache: 'no-store' })
      .then((res) => {
        if (cancelled || !res?.values) return;
        setMaxMembers(readPositiveSetting(res.values, 'swarm.maxMembers', 32));
        setMaxConcurrent(readPositiveSetting(res.values, 'swarm.maxConcurrent', 6));
        setMaxAutoWakes(readPositiveSetting(res.values, 'swarm.maxAutoWakes', 80));
        setMaxBoardMessages(readPositiveSetting(res.values, 'swarm.maxBoardMessages', 240));
        setDeadlineMin(readPositiveSetting(res.values, 'swarm.deadlineMin', 180));
      })
      .catch(() => {
        // 读取单 Bot 覆写失败时保持全局默认值
      });
    return () => {
      cancelled = true;
    };
  }, [open, activeBot, isAcpBot, globalSettings]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeBot || !conversationId || isAcpBot || submitting) return;
    const trimmedGoal = goal.trim();
    if (!trimmedGoal) {
      setError(t('swarm.kickoff.goalRequired'));
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      const created = await createSwarm({
        botId: activeBot.id,
        conversationId,
        goal: trimmedGoal,
        title: title.trim() || undefined,
        envId: envId || undefined,
        repoPath: repoPath.trim() || undefined,
        maxMembers,
        maxConcurrent,
        maxAutoWakes,
        maxBoardMessages,
        deadlineMin,
      });
      await fetchSwarmsForConversation(conversationId);
      await fetchSwarmDetail(created.id);
      setGoal('');
      setTitle('');
      setRepoPath('');
      closeSwarmKickoff();
      openSwarmDrawer(created.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) closeSwarmKickoff(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/45 backdrop-blur-xs z-50" />
        <Dialog.Content className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[92vw] max-w-lg rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-primary)] p-5 shadow-lg z-50 focus:outline-none">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-[var(--radius-md)] bg-[var(--bg-hover)] text-[var(--accent-brand)] flex items-center justify-center shrink-0">
                <Network className="w-4 h-4" />
              </div>
              <div>
                <Dialog.Title className="text-[14px] font-semibold">{t('swarm.kickoff.title')}</Dialog.Title>
                <Dialog.Description className="text-[11.5px] text-[var(--text-muted)] mt-0.5">
                  {t('swarm.kickoff.desc')}
                </Dialog.Description>
              </div>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label={t('chat.preview.close')}
                className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          {isAcpBot ? (
            <div className="mt-4 rounded-[var(--radius-md)] border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-[12px] text-amber-800 dark:text-amber-200">
              {t('swarm.kickoff.acpUnsupported')}
            </div>
          ) : (
            <form onSubmit={(e) => void handleSubmit(e)} className="mt-4 space-y-3">
              <div>
                <label className="block text-[11.5px] font-medium text-[var(--text-secondary)] mb-1">
                  {t('swarm.kickoff.goalLabel')}
                </label>
                <textarea
                  rows={3}
                  value={goal}
                  onChange={(e) => setGoal(e.target.value)}
                  placeholder={t('swarm.kickoff.goalPlaceholder')}
                  className="w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-brand)]"
                />
              </div>

              <div>
                <label className="block text-[11.5px] font-medium text-[var(--text-secondary)] mb-1">
                  {t('swarm.kickoff.titleLabel')}
                </label>
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder={t('swarm.kickoff.titlePlaceholder')}
                  className="w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-brand)]"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-[140px_1fr] gap-2">
                <div>
                  <label className="block text-[11.5px] font-medium text-[var(--text-secondary)] mb-1">
                    {t('swarm.kickoff.envLabel')}
                  </label>
                  <select
                    value={envId}
                    onChange={(e) => setEnvId(e.target.value)}
                    className="w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
                  >
                    <option value="local">{t('swarm.kickoff.envLocal')}</option>
                    {environments.map((env) => (
                      <option key={env.id} value={env.id} disabled={env.readOnly === true}>
                        {env.name}{env.readOnly ? ` (${t('swarm.kickoff.envReadOnly')})` : ''}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[11.5px] font-medium text-[var(--text-secondary)] mb-1">
                    {t('swarm.kickoff.repoLabel')}
                  </label>
                  <input
                    type="text"
                    value={repoPath}
                    onChange={(e) => setRepoPath(e.target.value)}
                    placeholder={t('swarm.kickoff.repoPlaceholder')}
                    className="w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-mono text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-brand)]"
                  />
                </div>
              </div>

              <div>
                <button
                  type="button"
                  onClick={() => setShowAdvanced((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  {showAdvanced ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                  <span>{t('swarm.kickoff.budgetToggle')}</span>
                </button>
                {showAdvanced && (
                  <div className="mt-2 grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                    <label className="text-[11px] text-[var(--text-muted)]">
                      {t('swarm.kickoff.maxMembers')}
                      <input
                        type="number"
                        min={1}
                        max={100}
                        value={maxMembers}
                        onChange={(e) => setMaxMembers(Number(e.target.value) || 32)}
                        className="mt-1 w-full rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[12px] text-[var(--text-primary)] tabular-nums"
                      />
                    </label>
                    <label className="text-[11px] text-[var(--text-muted)]">
                      {t('swarm.kickoff.maxConcurrent')}
                      <input
                        type="number"
                        min={1}
                        max={24}
                        value={maxConcurrent}
                        onChange={(e) => setMaxConcurrent(Number(e.target.value) || 6)}
                        className="mt-1 w-full rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[12px] text-[var(--text-primary)] tabular-nums"
                      />
                    </label>
                    <label className="text-[11px] text-[var(--text-muted)]">
                      {t('swarm.kickoff.maxAutoWakes')}
                      <input
                        type="number"
                        min={4}
                        max={500}
                        value={maxAutoWakes}
                        onChange={(e) => setMaxAutoWakes(Number(e.target.value) || 80)}
                        className="mt-1 w-full rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[12px] text-[var(--text-primary)] tabular-nums"
                      />
                    </label>
                    <label className="text-[11px] text-[var(--text-muted)]">
                      {t('swarm.kickoff.maxBoardMessages')}
                      <input
                        type="number"
                        min={10}
                        max={2000}
                        value={maxBoardMessages}
                        onChange={(e) => setMaxBoardMessages(Number(e.target.value) || 240)}
                        className="mt-1 w-full rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[12px] text-[var(--text-primary)] tabular-nums"
                      />
                    </label>
                    <label className="text-[11px] text-[var(--text-muted)]">
                      {t('swarm.kickoff.deadlineMin')}
                      <input
                        type="number"
                        min={5}
                        max={1440}
                        value={deadlineMin}
                        onChange={(e) => setDeadlineMin(Number(e.target.value) || 180)}
                        className="mt-1 w-full rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[12px] text-[var(--text-primary)] tabular-nums"
                      />
                    </label>
                  </div>
                )}
              </div>

              {error && <p className="text-[11.5px] text-rose-600 dark:text-rose-400">{error}</p>}

              <div className="flex items-center justify-end gap-2 pt-1">
                <Dialog.Close asChild>
                  <button
                    type="button"
                    className="px-3 py-1.5 rounded-[var(--radius-sm)] text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                  >
                    {t('chat.queue.cancelBtn')}
                  </button>
                </Dialog.Close>
                <button
                  type="submit"
                  disabled={submitting || !conversationId}
                  className="px-3.5 py-1.5 rounded-[var(--radius-sm)] text-[12px] font-medium bg-[var(--accent-brand)] text-white hover:opacity-90 disabled:opacity-50 cursor-pointer"
                >
                  {submitting ? t('swarm.kickoff.creating') : t('swarm.kickoff.start')}
                </button>
              </div>
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
