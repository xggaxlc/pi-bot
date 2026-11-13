import React, { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { CalendarClock, Clock, Repeat, Timer, X } from 'lucide-react';
import type { BotConfig, ScheduleKind, ScheduledTask } from '../../types';
import type { ScheduleDraftPayload } from '../../lib/api';
import {
  DEFAULT_SCHEDULE_DELIVER,
  SCHEDULE_DELIVER_OPTIONS,
  normalizeScheduleDeliver,
  type ScheduleDeliver,
} from '../../lib/scheduleDeliver';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';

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
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 animate-in fade-in duration-150" />
        <Dialog.Content className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[94vw] max-w-lg max-h-[90dvh] flex flex-col bg-white rounded-2xl shadow-2xl border border-zinc-200/90 z-50 animate-in zoom-in-95 duration-150 focus:outline-none overflow-hidden">
          <div className="flex items-center justify-between px-5 py-4 border-b border-zinc-100 flex-shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-xl bg-zinc-900 text-white flex items-center justify-center flex-shrink-0">
                <CalendarClock className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <Dialog.Title className="text-sm font-semibold text-zinc-900 truncate">
                  {editingSchedule ? '编辑定时任务' : '新建定时任务'}
                </Dialog.Title>
                <Dialog.Description className="text-[11px] text-zinc-500 flex items-center gap-1.5 mt-0.5 truncate">
                  {bot && (
                    <>
                      <span>归属智能体：</span>
                      <BotAvatarIcon avatar={bot.avatar} name={bot.name} size="xs" />
                      <span className="font-medium text-zinc-700">{bot.name}</span>
                    </>
                  )}
                </Dialog.Description>
              </div>
            </div>

            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="关闭"
                className="w-7 h-7 rounded-lg flex items-center justify-center text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
            {/* 任务标题 */}
            <div>
              <label htmlFor="sched-title" className="block text-xs font-medium text-zinc-700 mb-1">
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
                className="w-full rounded-xl border border-zinc-200 px-3 py-2 text-xs text-zinc-900 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 transition-colors"
              />
              {showFieldError('title') && titleError && (
                <p className="text-[11px] text-rose-600 mt-1">{titleError}</p>
              )}
            </div>

            {/* 调度类型切换 */}
            <div>
              <span className="block text-xs font-medium text-zinc-700 mb-1.5">触发计划类型</span>
              <div className="grid grid-cols-3 gap-1.5 p-1 rounded-xl bg-zinc-100">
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
                      className={`flex items-center justify-center gap-1.5 py-1.5 px-2 rounded-lg text-xs font-medium transition-all cursor-pointer ${
                        active
                          ? 'bg-white text-zinc-900 shadow-2xs'
                          : 'text-zinc-500 hover:text-zinc-800'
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
              <div className="space-y-2 rounded-xl border border-zinc-200/80 bg-zinc-50/50 p-3">
                <div className="flex items-center justify-between">
                  <label htmlFor="sched-cron" className="text-xs font-medium text-zinc-700">
                    Cron 表达式（分 时 日 月 周）
                  </label>
                  <span className="text-[10.5px] text-zinc-400 font-mono tabular-nums">5 段标准语法</span>
                </div>
                <input
                  id="sched-cron"
                  type="text"
                  value={cronExpr}
                  onBlur={() => setTouched((prev) => ({ ...prev, schedule: true }))}
                  onChange={(e) => setCronExpr(e.target.value)}
                  placeholder="0 9 * * 1-5"
                  className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-mono tabular-nums text-zinc-900 focus:outline-none focus:border-zinc-400"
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
                      className={`px-2 py-0.5 rounded-md text-[11px] border transition-colors cursor-pointer ${
                        cronExpr.trim() === preset.expr
                          ? 'bg-zinc-900 text-white border-zinc-900'
                          : 'bg-white text-zinc-600 border-zinc-200 hover:border-zinc-300'
                      }`}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
                {showFieldError('schedule') && scheduleError && (
                  <p className="text-[11px] text-rose-600">{scheduleError}</p>
                )}
              </div>
            )}

            {kind === 'every' && (
              <div className="space-y-2 rounded-xl border border-zinc-200/80 bg-zinc-50/50 p-3">
                <div className="flex items-center justify-between">
                  <label htmlFor="sched-every" className="text-xs font-medium text-zinc-700">
                    固定运行间隔
                  </label>
                  <span className="text-[10.5px] text-zinc-400">最短 1 分钟（如 15m、2h、1d）</span>
                </div>
                <input
                  id="sched-every"
                  type="text"
                  value={everyText}
                  onBlur={() => setTouched((prev) => ({ ...prev, schedule: true }))}
                  onChange={(e) => setEveryText(e.target.value)}
                  placeholder="30m"
                  className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-mono tabular-nums text-zinc-900 focus:outline-none focus:border-zinc-400"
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
                      className={`px-2 py-0.5 rounded-md text-[11px] border transition-colors cursor-pointer ${
                        everyText.trim().toLowerCase() === preset.value
                          ? 'bg-zinc-900 text-white border-zinc-900'
                          : 'bg-white text-zinc-600 border-zinc-200 hover:border-zinc-300'
                      }`}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
                {showFieldError('schedule') && scheduleError && (
                  <p className="text-[11px] text-rose-600">{scheduleError}</p>
                )}
              </div>
            )}

            {kind === 'at' && (
              <div className="space-y-2 rounded-xl border border-zinc-200/80 bg-zinc-50/50 p-3">
                <div className="flex items-center justify-between">
                  <label htmlFor="sched-at" className="text-xs font-medium text-zinc-700">
                    单次触发时间
                  </label>
                  <span className="text-[10.5px] text-zinc-400">触发一次后自动停用</span>
                </div>
                <input
                  id="sched-at"
                  type="datetime-local"
                  value={atLocal}
                  onBlur={() => setTouched((prev) => ({ ...prev, schedule: true }))}
                  onChange={(e) => setAtLocal(e.target.value)}
                  className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs tabular-nums text-zinc-900 focus:outline-none focus:border-zinc-400"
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
                      className="px-2 py-0.5 rounded-md text-[11px] border bg-white text-zinc-600 border-zinc-200 hover:border-zinc-300 transition-colors cursor-pointer"
                    >
                      {item.label}
                    </button>
                  ))}
                  <button
                    type="button"
                    onClick={applyTomorrowNine}
                    className="px-2 py-0.5 rounded-md text-[11px] border bg-white text-zinc-600 border-zinc-200 hover:border-zinc-300 transition-colors cursor-pointer"
                  >
                    明天 09:00
                  </button>
                </div>
                <label className="flex items-center gap-2 pt-1 text-[11.5px] text-zinc-600 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={deleteAfterRun}
                    onChange={(e) => setDeleteAfterRun(e.target.checked)}
                    className="rounded border-zinc-300 text-zinc-900 focus:ring-0"
                  />
                  <span>执行成功后自动移除此单次任务</span>
                </label>
                {showFieldError('schedule') && scheduleError && (
                  <p className="text-[11px] text-rose-600">{scheduleError}</p>
                )}
              </div>
            )}

            {/* 时区设置 */}
            {kind !== 'every' && (
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label htmlFor="sched-tz" className="text-xs font-medium text-zinc-700 flex items-center gap-1">
                    <Clock className="w-3 h-3 text-zinc-400" />
                    <span>IANA 时区</span>
                  </label>
                  <div className="flex items-center gap-1">
                    {['Asia/Shanghai', 'UTC'].map((tz) => (
                      <button
                        key={tz}
                        type="button"
                        onClick={() => setTimezone(tz)}
                        className={`text-[10.5px] px-1.5 py-0.5 rounded border cursor-pointer ${
                          timezone.trim() === tz
                            ? 'bg-zinc-900 text-white border-zinc-900'
                            : 'bg-zinc-50 text-zinc-500 border-zinc-200 hover:border-zinc-300'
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
                  className="w-full rounded-xl border border-zinc-200 px-3 py-1.5 text-xs font-mono text-zinc-900 focus:outline-none focus:border-zinc-400"
                />
              </div>
            )}

            {/* 执行指令 Prompt */}
            <div>
              <label htmlFor="sched-prompt" className="block text-xs font-medium text-zinc-700 mb-1">
                执行指令（Prompt）
              </label>
              <textarea
                id="sched-prompt"
                rows={4}
                value={prompt}
                onBlur={() => setTouched((prev) => ({ ...prev, prompt: true }))}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="描述到点时让该 Bot 检查什么。每次触发都在独立后台会话中做一次简短检查，结果按下面的「送达方式」送到主对话；耗时的修复交给主对话处理。"
                className="w-full rounded-xl border border-zinc-200 px-3 py-2 text-xs text-zinc-900 placeholder:text-zinc-400 leading-relaxed focus:outline-none focus:border-zinc-400 resize-y"
              />
              {showFieldError('prompt') && promptError && (
                <p className="text-[11px] text-rose-600 mt-1">{promptError}</p>
              )}
            </div>

            {/* 送达方式（D220 三档）：新建缺省「有问题才通知」，已有计划显示它自己的那一档。 */}
            <fieldset>
              <legend className="block text-xs font-medium text-zinc-700 mb-1">送达方式</legend>
              <div className="space-y-1" role="radiogroup" aria-label="送达方式">
                {SCHEDULE_DELIVER_OPTIONS.map((option) => (
                  <label
                    key={option.value}
                    data-deliver={option.value}
                    className={`flex items-start gap-2 rounded-xl border px-3 py-2 cursor-pointer transition-colors ${
                      deliver === option.value ? 'border-zinc-900 bg-zinc-50' : 'border-zinc-200 hover:border-zinc-300'
                    }`}
                  >
                    <input
                      type="radio"
                      name="sched-deliver"
                      value={option.value}
                      checked={deliver === option.value}
                      onChange={() => setDeliver(option.value)}
                      className="mt-0.5 border-zinc-300 text-zinc-900 focus:ring-0"
                    />
                    <span>
                      <span className="block text-xs font-medium text-zinc-800">{option.label}</span>
                      <span className="block text-[10.5px] text-zinc-500 mt-0.5">{option.hint}</span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>

            {/* 启用开关 */}
            <div className="flex items-center justify-between rounded-xl border border-zinc-200/80 bg-zinc-50/60 px-3 py-2.5">
              <div>
                <div className="text-xs font-medium text-zinc-800">立即启用调度</div>
                <div className="text-[10.5px] text-zinc-500 mt-0.5">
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
                  enabled ? 'bg-emerald-600' : 'bg-zinc-300'
                }`}
              >
                <span
                  className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow-2xs transition-transform ${
                    enabled ? 'translate-x-4' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>

            {error && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                {error}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-zinc-100">
              <button
                type="button"
                disabled={saving}
                onClick={() => onOpenChange(false)}
                className="px-3.5 py-1.5 rounded-xl text-xs font-medium text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100 border border-zinc-200 transition-colors cursor-pointer"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={saving}
                className={`px-4 py-1.5 rounded-xl text-xs font-medium text-white bg-zinc-900 hover:bg-zinc-800 transition-colors shadow-xs flex items-center gap-1.5 cursor-pointer ${
                  saving ? 'opacity-70 cursor-not-allowed' : ''
                }`}
              >
                {saving && (
                  <span className="w-3 h-3 border-2 border-white/40 border-t-white rounded-full animate-spin" />
                )}
                <span>{editingSchedule ? '保存修改' : '创建定时任务'}</span>
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
