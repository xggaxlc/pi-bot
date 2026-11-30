import React, { useEffect, useState } from 'react';
import { CalendarClock, Clock, Repeat, Timer } from 'lucide-react';
import type { BotConfig, ScheduleKind, ScheduledTask } from '../../types';
import type { ScheduleDraftPayload } from '../../lib/api';
import {
  DEFAULT_SCHEDULE_DELIVER,
  SCHEDULE_DELIVER_OPTIONS,
  normalizeScheduleDeliver,
  type ScheduleDeliver,
} from '../../lib/scheduleDeliver';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { DialogShell } from '../../ui/DialogShell';
import { Button } from '../../ui/Button';

interface ScheduleTaskModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bot: BotConfig | null;
  editingSchedule?: ScheduledTask | null;
  defaultTimezone?: string;
  onSave: (payload: ScheduleDraftPayload, existingId?: string) => Promise<void>;
}

const CRON_PRESETS: Array<{ label: string; expr: string }> = [
  { label: '每天 09:00', expr: '0 9 * * *' },
  { label: '工作日 09:30', expr: '30 9 * * 1-5' },
  { label: '每天 18:00', expr: '0 18 * * *' },
  { label: '每周一 09:00', expr: '0 9 * * 1' },
  { label: '每整点', expr: '0 * * * *' },
];

const EVERY_PRESETS: Array<{ label: string; value: string }> = [
  { label: '每 15 分钟', value: '15m' },
  { label: '每 30 分钟', value: '30m' },
  { label: '每 1 小时', value: '1h' },
  { label: '每 4 小时', value: '4h' },
  { label: '每 12 小时', value: '12h' },
];

function browserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
}

function toDatetimeLocalValue(epochMs: number): string {
  const d = new Date(epochMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function msToEveryShorthand(ms: number | null | undefined): string {
  if (!ms || ms <= 0) return '30m';
  if (ms % 86_400_000 === 0) return `${ms / 86_400_000}d`;
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  return `${Math.max(1, Math.round(ms / 60_000))}m`;
}

export const ScheduleTaskModal: React.FC<ScheduleTaskModalProps> = ({
  open,
  onOpenChange,
  bot,
  editingSchedule = null,
  defaultTimezone,
  onSave,
}) => {
  const fallbackTz = defaultTimezone || browserTimezone();

  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<ScheduleKind>('cron');
  const [cronExpr, setCronExpr] = useState('0 9 * * *');
  const [everyText, setEveryText] = useState('30m');
  const [atLocal, setAtLocal] = useState('');
  const [timezone, setTimezone] = useState(fallbackTz);
  const [prompt, setPrompt] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [deleteAfterRun, setDeleteAfterRun] = useState(false);
  const [deliver, setDeliver] = useState<ScheduleDeliver>(DEFAULT_SCHEDULE_DELIVER);

  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setTouched({});
    setSubmitted(false);
    setError('');

    if (editingSchedule) {
      setTitle(editingSchedule.title);
      setKind(editingSchedule.kind);
      setCronExpr(editingSchedule.cronExpr || '0 9 * * *');
      setEveryText(msToEveryShorthand(editingSchedule.everyMs));
      setAtLocal(
        toDatetimeLocalValue(
          editingSchedule.atMs && editingSchedule.atMs > Date.now()
            ? editingSchedule.atMs
            : Date.now() + 30 * 60_000,
        ),
      );
      setTimezone(editingSchedule.timezone || fallbackTz);
      setPrompt(editingSchedule.prompt);
      setEnabled(editingSchedule.enabled);
      setDeleteAfterRun(editingSchedule.deleteAfterRun);
      // 已有计划显示它自己的送达方式（D220：旧计划不迁移，仍是 `card` / `wake`）。
      setDeliver(normalizeScheduleDeliver(editingSchedule.deliver));
    } else {
      setTitle('');
      setKind('cron');
      setCronExpr('0 9 * * *');
      setEveryText('30m');
      setAtLocal(toDatetimeLocalValue(Date.now() + 30 * 60_000));
      setTimezone(fallbackTz);
      setPrompt('');
      setEnabled(true);
      setDeleteAfterRun(false);
      setDeliver(DEFAULT_SCHEDULE_DELIVER);
    }
  }, [open, editingSchedule, fallbackTz]);

  const showFieldError = (field: string) => submitted || Boolean(touched[field]);
  const titleError = !title.trim() ? '请填写任务名称' : '';
  const promptError = !prompt.trim() ? '请填写定时任务的指令内容' : '';
  const scheduleError =
    kind === 'cron' && !cronExpr.trim()
      ? '请填写 5 段 Cron 表达式'
      : kind === 'every' && !everyText.trim()
        ? '请填写执行间隔（如 30m、2h）'
        : kind === 'at' && !atLocal.trim()
          ? '请选择触发时间'
          : '';

  const applyRelativeAt = (minutesFromNow: number) => {
    setAtLocal(toDatetimeLocalValue(Date.now() + minutesFromNow * 60_000));
    setTouched((prev) => ({ ...prev, schedule: true }));
  };

  const applyTomorrowNine = () => {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    d.setHours(9, 0, 0, 0);
    setAtLocal(toDatetimeLocalValue(d.getTime()));
    setTouched((prev) => ({ ...prev, schedule: true }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    setError('');
    if (!bot) return;
    if (titleError || promptError || scheduleError) return;

    const payload: ScheduleDraftPayload = {
      botId: bot.id,
      title: title.trim(),
      prompt: prompt.trim(),
      kind,
      timezone: timezone.trim() || fallbackTz,
      enabled,
      deleteAfterRun: kind === 'at' ? deleteAfterRun : false,
      deliver,
    };

    if (kind === 'cron') {
      payload.cronExpr = cronExpr.trim();
    } else if (kind === 'every') {
      payload.every = everyText.trim();
    } else {
      const parsedAt = new Date(atLocal).getTime();
      if (!Number.isFinite(parsedAt)) {
        setError('单次触发时间格式无效');
        return;
      }
      payload.atMs = parsedAt;
    }

    setSaving(true);
    try {
      await onSave(payload, editingSchedule?.id);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <DialogShell
      open={open}
      onOpenChange={onOpenChange}
      maxWidthClassName="max-w-lg"
      title={
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-[var(--radius-md)] bg-[var(--accent-brand-fill,var(--accent-brand))] text-[var(--accent-brand-fg)] flex items-center justify-center flex-shrink-0">
            <CalendarClock className="w-4 h-4" />
          </div>
          <span className="truncate">{editingSchedule ? '编辑定时任务' : '新建定时任务'}</span>
        </div>
      }
      description={
        bot ? (
          <span className="flex items-center gap-1.5 mt-0.5 truncate">
            <span>归属智能体：</span>
            <BotAvatarIcon avatar={bot.avatar} name={bot.name} size="xs" />
            <span className="font-medium text-[var(--text-primary)]">{bot.name}</span>
          </span>
        ) : undefined
      }
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        {/* 任务标题 */}
        <div>
          <label htmlFor="sched-title" className="block text-xs font-medium text-[var(--text-secondary)] mb-1">
            任务名称
          </label>
          <input
            id="sched-title"
            type="text"
            value={title}
            maxLength={120}
            onBlur={() => setTouched((prev) => ({ ...prev, title: true }))}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="例如：每日工程日报汇总、每小时服务巡检"
            className="w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-strong)] transition-colors"
          />
          {showFieldError('title') && titleError && (
            <p className="text-[11px] text-rose-600 dark:text-rose-400 mt-1">{titleError}</p>
          )}
        </div>

        {/* 调度类型切换 */}
        <div>
          <span className="block text-xs font-medium text-[var(--text-secondary)] mb-1.5">触发计划类型</span>
          <div className="grid grid-cols-3 gap-1.5 p-1 rounded-[var(--radius-md)] bg-[var(--bg-surface-2)]">
            {(
              [
                { id: 'cron', label: '周期 Cron', icon: CalendarClock },
                { id: 'every', label: '固定间隔', icon: Repeat },
                { id: 'at', label: '单次定时', icon: Timer },
              ] as const
            ).map((tab) => {
              const Icon = tab.icon;
              const active = kind === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setKind(tab.id)}
                  className={`flex items-center justify-center gap-1.5 py-1.5 px-2 rounded-[var(--radius-sm)] text-xs font-medium transition-all cursor-pointer ${
                    active
                      ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-xs'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* 具体计划配置 */}
        {kind === 'cron' && (
          <div className="space-y-2 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
            <div className="flex items-center justify-between">
              <label htmlFor="sched-cron" className="text-xs font-medium text-[var(--text-secondary)]">
                Cron 表达式（分 时 日 月 周）
              </label>
              <span className="text-[10.5px] text-[var(--text-muted)] font-mono tabular-nums">5 段标准语法</span>
            </div>
            <input
              id="sched-cron"
              type="text"
              value={cronExpr}
              onBlur={() => setTouched((prev) => ({ ...prev, schedule: true }))}
              onChange={(e) => setCronExpr(e.target.value)}
              placeholder="0 9 * * 1-5"
              className="w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-mono tabular-nums text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
            />
            <div className="flex flex-wrap gap-1.5">
              {CRON_PRESETS.map((preset) => (
                <button
                  key={preset.expr}
                  type="button"
                  onClick={() => {
                    setCronExpr(preset.expr);
                    setTouched((prev) => ({ ...prev, schedule: true }));
                  }}
                  className={`px-2 py-0.5 rounded-[var(--radius-sm)] text-[11px] border transition-colors cursor-pointer ${
                    cronExpr.trim() === preset.expr
                      ? 'bg-[var(--accent-brand-fill,var(--accent-brand))] text-[var(--accent-brand-fg)] border-[var(--accent-brand-fill,var(--accent-brand))]'
                      : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)] border-[var(--border-subtle)] hover:border-[var(--border-strong)]'
                  }`}
                >
                  {preset.label}
                </button>
              ))}
            </div>
            {showFieldError('schedule') && scheduleError && (
              <p className="text-[11px] text-rose-600 dark:text-rose-400">{scheduleError}</p>
            )}
          </div>
        )}

        {kind === 'every' && (
          <div className="space-y-2 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
            <div className="flex items-center justify-between">
              <label htmlFor="sched-every" className="text-xs font-medium text-[var(--text-secondary)]">
                固定运行间隔
              </label>
              <span className="text-[10.5px] text-[var(--text-muted)]">最短 1 分钟（如 15m、2h、1d）</span>
            </div>
            <input
              id="sched-every"
              type="text"
              value={everyText}
              onBlur={() => setTouched((prev) => ({ ...prev, schedule: true }))}
              onChange={(e) => setEveryText(e.target.value)}
              placeholder="30m"
              className="w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-mono tabular-nums text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
            />
            <div className="flex flex-wrap gap-1.5">
              {EVERY_PRESETS.map((preset) => (
                <button
                  key={preset.value}
                  type="button"
                  onClick={() => {
                    setEveryText(preset.value);
                    setTouched((prev) => ({ ...prev, schedule: true }));
                  }}
                  className={`px-2 py-0.5 rounded-[var(--radius-sm)] text-[11px] border transition-colors cursor-pointer ${
                    everyText.trim().toLowerCase() === preset.value
                      ? 'bg-[var(--accent-brand-fill,var(--accent-brand))] text-[var(--accent-brand-fg)] border-[var(--accent-brand-fill,var(--accent-brand))]'
                      : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)] border-[var(--border-subtle)] hover:border-[var(--border-strong)]'
                  }`}
                >
                  {preset.label}
                </button>
              ))}
            </div>
            {showFieldError('schedule') && scheduleError && (
              <p className="text-[11px] text-rose-600 dark:text-rose-400">{scheduleError}</p>
            )}
          </div>
        )}

        {kind === 'at' && (
          <div className="space-y-2 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
            <div className="flex items-center justify-between">
              <label htmlFor="sched-at" className="text-xs font-medium text-[var(--text-secondary)]">
                单次触发时间
              </label>
              <span className="text-[10.5px] text-[var(--text-muted)]">触发一次后自动停用</span>
            </div>
            <input
              id="sched-at"
              type="datetime-local"
              value={atLocal}
              onBlur={() => setTouched((prev) => ({ ...prev, schedule: true }))}
              onChange={(e) => setAtLocal(e.target.value)}
              className="w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs tabular-nums text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
            />
            <div className="flex flex-wrap gap-1.5">
              {[
                { label: '15 分钟后', mins: 15 },
                { label: '30 分钟后', mins: 30 },
                { label: '1 小时后', mins: 60 },
                { label: '3 小时后', mins: 180 },
              ].map((item) => (
                <button
                  key={item.mins}
                  type="button"
                  onClick={() => applyRelativeAt(item.mins)}
                  className="px-2 py-0.5 rounded-[var(--radius-sm)] text-[11px] border bg-[var(--bg-elevated)] text-[var(--text-secondary)] border-[var(--border-subtle)] hover:border-[var(--border-strong)] transition-colors cursor-pointer"
                >
                  {item.label}
                </button>
              ))}
              <button
                type="button"
                onClick={applyTomorrowNine}
                className="px-2 py-0.5 rounded-[var(--radius-sm)] text-[11px] border bg-[var(--bg-elevated)] text-[var(--text-secondary)] border-[var(--border-subtle)] hover:border-[var(--border-strong)] transition-colors cursor-pointer"
              >
                明天 09:00
              </button>
            </div>
            <label className="flex items-center gap-2 pt-1 text-[11.5px] text-[var(--text-secondary)] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={deleteAfterRun}
                onChange={(e) => setDeleteAfterRun(e.target.checked)}
                className="rounded border-[var(--border-strong)] text-[var(--accent-brand)] focus:ring-0"
              />
              <span>执行成功后自动移除此单次任务</span>
            </label>
            {showFieldError('schedule') && scheduleError && (
              <p className="text-[11px] text-rose-600 dark:text-rose-400">{scheduleError}</p>
            )}
          </div>
        )}

        {/* 时区设置 */}
        {kind !== 'every' && (
          <div>
            <div className="flex items-center justify-between mb-1">
              <label htmlFor="sched-tz" className="text-xs font-medium text-[var(--text-secondary)] flex items-center gap-1">
                <Clock className="w-3 h-3 text-[var(--text-muted)]" />
                <span>IANA 时区</span>
              </label>
              <div className="flex items-center gap-1">
                {['Asia/Shanghai', 'UTC'].map((tz) => (
                  <button
                    key={tz}
                    type="button"
                    onClick={() => setTimezone(tz)}
                    className={`text-[10.5px] px-1.5 py-0.5 rounded-[var(--radius-xs)] border cursor-pointer transition-colors ${
                      timezone.trim() === tz
                        ? 'bg-[var(--accent-brand-fill,var(--accent-brand))] text-[var(--accent-brand-fg)] border-[var(--accent-brand-fill,var(--accent-brand))]'
                        : 'bg-[var(--bg-surface)] text-[var(--text-muted)] border-[var(--border-subtle)] hover:border-[var(--border-strong)]'
                    }`}
                  >
                    {tz}
                  </button>
                ))}
              </div>
            </div>
            <input
              id="sched-tz"
              type="text"
              value={timezone}
              onChange={(e) => setTimezone(e.target.value)}
              placeholder="Asia/Shanghai"
              className="w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-mono text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
            />
          </div>
        )}

        {/* 执行指令 Prompt */}
        <div>
          <label htmlFor="sched-prompt" className="block text-xs font-medium text-[var(--text-secondary)] mb-1">
            执行指令（Prompt）
          </label>
          <textarea
            id="sched-prompt"
            rows={4}
            value={prompt}
            onBlur={() => setTouched((prev) => ({ ...prev, prompt: true }))}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="描述到点时让该 Bot 检查什么。每次触发都在独立后台会话中做一次简短检查，结果按下面的「送达方式」送到主对话；耗时的修复交给主对话处理。"
            className="w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] leading-relaxed focus:outline-none focus:border-[var(--border-strong)] resize-y"
          />
          {showFieldError('prompt') && promptError && (
            <p className="text-[11px] text-rose-600 dark:text-rose-400 mt-1">{promptError}</p>
          )}
        </div>

        {/* 送达方式（D220 三档）：新建缺省「有问题才通知」，已有计划显示它自己的那一档。 */}
        <fieldset>
          <legend className="block text-xs font-medium text-[var(--text-secondary)] mb-1">送达方式</legend>
          <div className="space-y-1.5" role="radiogroup" aria-label="送达方式">
            {SCHEDULE_DELIVER_OPTIONS.map((option) => (
              <label
                key={option.value}
                data-deliver={option.value}
                className={`flex items-start gap-2 rounded-[var(--radius-md)] border px-3 py-2 cursor-pointer transition-colors ${
                  deliver === option.value
                    ? 'border-[var(--accent-brand)] bg-[var(--accent-brand-soft)]'
                    : 'border-[var(--border-subtle)] hover:border-[var(--border-strong)] bg-[var(--bg-surface)]'
                }`}
              >
                <input
                  type="radio"
                  name="sched-deliver"
                  value={option.value}
                  checked={deliver === option.value}
                  onChange={() => setDeliver(option.value)}
                  className="mt-0.5 accent-[var(--accent-brand)]"
                />
                <span>
                  <span className="block text-xs font-medium text-[var(--text-primary)]">{option.label}</span>
                  <span className="block text-[10.5px] text-[var(--text-muted)] mt-0.5">{option.hint}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        {/* 启用开关 */}
        <div className="flex items-center justify-between rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5">
          <div>
            <div className="text-xs font-medium text-[var(--text-primary)]">立即启用调度</div>
            <div className="text-[10.5px] text-[var(--text-muted)] mt-0.5">
              关闭后将暂停自动触发，仍可在侧边栏手动点「立即运行」
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label="立即启用调度"
            onClick={() => setEnabled((prev) => !prev)}
            className={`relative flex-shrink-0 w-9 h-5 rounded-full transition-colors cursor-pointer ${
              enabled ? 'bg-[var(--accent-brand-fill,var(--accent-brand))]' : 'bg-[var(--border-strong)]'
            }`}
          >
            <span
              className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full shadow-xs transition-transform ${
                enabled ? 'translate-x-4 bg-[var(--accent-brand-fg)]' : 'translate-x-0 bg-white'
              }`}
            />
          </button>
        </div>

        {error && (
          <div className="rounded-[var(--radius-md)] border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
            {error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-3 border-t border-[var(--border-subtle)]">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={saving}
            onClick={() => onOpenChange(false)}
          >
            取消
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="sm"
            loading={saving}
          >
            {editingSchedule ? '保存修改' : '创建定时任务'}
          </Button>
        </div>
      </form>
    </DialogShell>
  );
};
