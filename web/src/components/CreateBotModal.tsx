import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Bot, Palette, ChevronDown } from 'lucide-react';
import { AcpAgentStatus, BotAvatar, BotTemplateSummary, BotTemplateDetail } from '../types';
import { api } from '../lib/api';
import { AvatarColorPicker } from './AvatarColorPicker';
import { DEFAULT_BOT_COLOR, DEFAULT_BOT_ICON } from '../lib/botIcons';
import { DialogShell } from '../ui/DialogShell';
import { Button } from '../ui/Button';
import { resolveLocalizedText, useI18n, type LocalizedText } from '../lib/i18n';

interface CreateBotModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  groups: Array<{ id: string; name: string }>;
  /** 模板列表（`bootstrap.templates`）；空则只有「空白 Bot」一个选项。 */
  templates?: BotTemplateSummary[];
  /** 已接入的外部 ACP 智能体（支持创建直连对话 Bot）。 */
  acpAgents?: readonly AcpAgentStatus[];
  /** 打开时预选的模板 id（从设置里的模板面板点「建 Bot」进来）。 */
  initialTemplateId?: string | null;
  onCreate: (params: {
    name: string;
    avatar: BotAvatar;
    group?: string;
    soul?: string;
    template?: string;
    acpAgentId?: string;
  }) => Promise<void>;
}

export const CreateBotModal: React.FC<CreateBotModalProps> = ({
  open,
  onOpenChange,
  groups,
  templates = [],
  acpAgents = [],
  initialTemplateId,
  onCreate,
}) => {
  const enabledAcpAgents = useMemo(
    () => acpAgents.filter((agent) => agent.enabled !== false),
    [acpAgents],
  );
  const { t } = useI18n();
  const [mode, setMode] = useState<'standard' | 'acp'>('standard');
  const [selectedAcpId, setSelectedAcpId] = useState('');
  const [templateId, setTemplateId] = useState('');
  const [name, setName] = useState('');
  const [group, setGroup] = useState(groups[0]?.id || '');
  const [icon, setIcon] = useState(DEFAULT_BOT_ICON);
  const [color, setColor] = useState(DEFAULT_BOT_COLOR);
  const [soul, setSoul] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<LocalizedText | null>(null);

  /** 记录上一次由模板预填的名字，用于判断用户是否修改过名字 */
  const lastFilledTemplateName = useRef('');
  const appliedKey = useRef<string | null>(null);

  const handleSelectTemplate = async (selectedId: string) => {
    setTemplateId(selectedId);
    if (!selectedId) {
      if (name === lastFilledTemplateName.current) {
        setName('');
      }
      lastFilledTemplateName.current = '';
      setSoul('');
      setIcon(DEFAULT_BOT_ICON);
      setColor(DEFAULT_BOT_COLOR);
      return;
    }

    try {
      const detail = await api<BotTemplateDetail>(`/api/templates/${encodeURIComponent(selectedId)}`);
      if (!name.trim() || name === lastFilledTemplateName.current) {
        setName(detail.name);
        lastFilledTemplateName.current = detail.name;
      }
      if (detail.avatar?.icon) setIcon(detail.avatar.icon);
      if (detail.avatar?.color) setColor(detail.avatar.color);
      setSoul(detail.soul ?? '');
    } catch {
      const summary = templates.find((t) => t.id === selectedId);
      if (summary) {
        if (!name.trim() || name === lastFilledTemplateName.current) {
          setName(summary.name);
          lastFilledTemplateName.current = summary.name;
        }
        if (summary.avatar?.icon) setIcon(summary.avatar.icon);
        if (summary.avatar?.color) setColor(summary.avatar.color);
      }
    }
  };

  useEffect(() => {
    if (!open) {
      appliedKey.current = null;
      return;
    }
    const key = initialTemplateId ?? '';
    if (appliedKey.current === key) return;
    appliedKey.current = key;
    setMode('standard');
    setSelectedAcpId(enabledAcpAgents[0]?.id ?? '');
    void handleSelectTemplate(key);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialTemplateId]);

  const handleSelectAcpAgent = (acpId: string) => {
    setSelectedAcpId(acpId);
    const chosen = enabledAcpAgents.find((a) => a.id === acpId);
    if (chosen && (!name.trim() || name === lastFilledTemplateName.current)) {
      setName(chosen.name);
      lastFilledTemplateName.current = chosen.name;
    }
  };

  const handleSwitchMode = (nextMode: 'standard' | 'acp') => {
    setMode(nextMode);
    if (nextMode === 'acp') {
      const targetId = selectedAcpId || enabledAcpAgents[0]?.id || '';
      if (targetId) handleSelectAcpAgent(targetId);
    } else if (name === lastFilledTemplateName.current) {
      setName('');
      lastFilledTemplateName.current = '';
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || loading) return;
    if (mode === 'acp' && !selectedAcpId) {
      setError({ key: 'dialogs.createBot.selectAcpError' });
      return;
    }

    setLoading(true);
    setError(null);
    try {
      await onCreate({
        name: name.trim(),
        avatar: { icon, color, shape: 'squircle' },
        group: group || undefined,
        soul: soul.trim() || undefined,
        template: templateId || undefined,
        ...(mode === 'acp' ? { acpAgentId: selectedAcpId } : {}),
      });
      onOpenChange(false);
      setName('');
      setSoul('');
      setTemplateId('');
      setMode('standard');
      lastFilledTemplateName.current = '';
    } catch (err) {
      setError(err instanceof Error ? err.message : { key: 'dialogs.createBot.failed' });
    } finally {
      setLoading(false);
    }
  };

  return (
    <DialogShell
      open={open}
      onOpenChange={onOpenChange}
      maxWidthClassName="max-w-[480px]"
      contentClassName="max-h-[90dvh] flex flex-col overflow-hidden overscroll-contain max-sm:top-auto max-sm:bottom-0 max-sm:left-0 max-sm:right-0 max-sm:translate-x-0 max-sm:translate-y-0 max-sm:w-full max-sm:max-w-none max-sm:rounded-t-[var(--radius-xl)] max-sm:rounded-b-none max-sm:animate-sheet-bottom"
      title={
        <span className="flex items-center gap-2">
          <Bot className="w-5 h-5 text-[var(--accent-brand)]" />
          <span>{t('dialogs.createBot.title')}</span>
        </span>
      }
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onOpenChange(false)}
          >
            {t('common.cancel')}
          </Button>
          <Button
            type="submit"
            form="create-bot-form"
            variant="primary"
            size="sm"
            loading={loading}
            disabled={!name.trim()}
          >
            {loading ? t('dialogs.createBot.creating') : t('dialogs.createBot.submit')}
          </Button>
        </>
      }
    >
      <form id="create-bot-form" onSubmit={handleSubmit} className="space-y-4 text-xs pb-4">
        {enabledAcpAgents.length > 0 && (
          <div className="grid grid-cols-2 gap-1 p-1 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)]">
            <button
              type="button"
              onClick={() => handleSwitchMode('standard')}
              className={`py-1.5 px-2.5 rounded-[var(--radius-sm)] text-[11.5px] font-medium transition-colors cursor-pointer ${
                mode === 'standard'
                  ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-xs border border-[var(--border-subtle)]'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {t('dialogs.createBot.modeStandard')}
            </button>
            <button
              type="button"
              onClick={() => handleSwitchMode('acp')}
              className={`py-1.5 px-2.5 rounded-[var(--radius-sm)] text-[11.5px] font-medium transition-colors cursor-pointer ${
                mode === 'acp'
                  ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-xs border border-[var(--border-subtle)]'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {t('dialogs.createBot.modeAcp')}
            </button>
          </div>
        )}

        {mode === 'acp' && enabledAcpAgents.length > 0 && (
          <div>
            <label htmlFor="create-bot-acp-select" className="block font-semibold text-[var(--text-primary)] mb-1">
              {t('dialogs.createBot.acpLabel')}
            </label>
            <div className="relative">
              <select
                id="create-bot-acp-select"
                value={selectedAcpId}
                onChange={(e) => handleSelectAcpAgent(e.target.value)}
                className="w-full h-9 appearance-none px-3 py-1.5 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus:border-[var(--border-strong)] cursor-pointer hover:border-[var(--border-strong)] transition-colors"
              >
                {enabledAcpAgents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name}（{agent.id}）
                  </option>
                ))}
              </select>
              <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>
            <p className="mt-1 text-[10.5px] leading-relaxed text-[var(--text-muted)]">
              {t('dialogs.createBot.acpDesc')}
            </p>
          </div>
        )}

        <div>
          <label className="block font-semibold text-[var(--text-primary)] mb-1">{t('dialogs.createBot.fromTemplate')}</label>
          <div className="relative">
            <select
              value={templateId}
              onChange={(e) => void handleSelectTemplate(e.target.value)}
              className="w-full h-9 appearance-none px-3 py-1.5 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus:border-[var(--border-strong)] cursor-pointer hover:border-[var(--border-strong)] transition-colors"
            >
              <option value="">{t('dialogs.createBot.blank')}</option>
              {templates.map((template) => (
                <option key={template.id} value={template.id}>
                  {template.name}（{template.title || template.id}）
                </option>
              ))}
            </select>
            <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          </div>
          <p className="mt-1 text-[10.5px] leading-relaxed text-[var(--text-muted)]">
            {t('dialogs.createBot.templateHint')}
          </p>
        </div>

        <div>
          <label className="block font-semibold text-[var(--text-primary)] mb-1">{t('dialogs.createBot.nameLabel')}</label>
          <input
            type="text"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('dialogs.createBot.namePlaceholder')}
            className="w-full px-3 py-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] focus:border-[var(--border-strong)] focus:ring-2 focus:ring-[var(--border-subtle)] outline-none text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors"
          />
        </div>

        <div>
          <label className="block font-semibold text-[var(--text-primary)] mb-1">{t('dialogs.createBot.groupLabel')}</label>
          <div className="relative">
            <select
              value={group}
              onChange={(e) => setGroup(e.target.value)}
              className="w-full h-9 appearance-none px-3 py-1.5 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus:border-[var(--border-strong)] cursor-pointer hover:border-[var(--border-strong)] transition-colors"
            >
              <option value="">{t('dialogs.createBot.ungrouped')}</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
            <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          </div>
        </div>

        {/* 头像与主题色 */}
        <div>
          <label className="block font-semibold text-[var(--text-primary)] mb-1.5 flex items-center gap-1.5">
            <Palette className="w-3.5 h-3.5 text-[var(--text-muted)]" />
            <span>{t('dialogs.createBot.avatarLabel')}</span>
          </label>
          <AvatarColorPicker
            icon={icon}
            color={color}
            botName={name}
            onChangeIcon={setIcon}
            onChangeColor={setColor}
          />
        </div>

        {/* 人设编辑 */}
        <div>
          <label className="block font-semibold text-[var(--text-primary)] mb-1">{t('dialogs.createBot.soulLabel')}</label>
          <textarea
            value={soul}
            onChange={(e) => setSoul(e.target.value)}
            rows={5}
            placeholder={t('dialogs.createBot.soulPlaceholder')}
            className="box-border w-full p-3 pb-6 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] focus:border-[var(--border-strong)] focus:ring-2 focus:ring-[var(--border-subtle)] outline-none text-[var(--text-primary)] placeholder:text-[var(--text-muted)] text-xs leading-relaxed h-44 sm:h-52 resize-none transition-colors"
          />
        </div>

        {error && (
          <p role="alert" className="flex items-start gap-1.5 rounded-[var(--radius-md)] bg-rose-500/10 border border-rose-500/20 px-3 py-2 text-[11.5px] text-rose-600 dark:text-rose-400">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
            <span>{resolveLocalizedText(error, t)}</span>
          </p>
        )}
      </form>
    </DialogShell>
  );
};
