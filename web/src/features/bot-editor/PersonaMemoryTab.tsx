import React from 'react';
import { Brain } from 'lucide-react';
import type { BotConfig } from '../../types';
import { Button } from '../../ui/Button';

interface PersonaMemoryTabProps {
  active: boolean;
  bot: BotConfig | null;
  soul: string;
  onSoulChange: (soul: string) => void;
  memoryUsed: number;
  memoryLimit: number;
  openingMemory: boolean;
  setOpeningMemory: (opening: boolean) => void;
  onOpenMemory?: (bot: BotConfig) => Promise<void> | void;
  onError: (msg: string) => void;
}

export const PersonaMemoryTab: React.FC<PersonaMemoryTabProps> = ({
  active,
  bot,
  soul,
  onSoulChange,
  memoryUsed,
  memoryLimit,
  openingMemory,
  setOpeningMemory,
  onOpenMemory,
  onError,
}) => (
  <div
    role="tabpanel"
    id="edit-bot-panel-persona"
    aria-labelledby="edit-bot-tab-persona"
    hidden={!active}
    className={active ? 'space-y-4' : 'hidden'}
  >
    <div>
      <label htmlFor="edit-bot-soul" className="block font-medium text-[var(--text-primary)] mb-1">
        人设（SOUL）
      </label>
      <textarea
        id="edit-bot-soul"
        name="soul"
        value={soul}
        onChange={(e) => onSoulChange(e.target.value)}
        rows={7}
        className="box-border w-full p-3 pb-5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] leading-relaxed outline-none min-h-[10rem] h-48 sm:h-56 resize-y focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] transition-colors"
      />
    </div>

    <div
      id="edit-bot-memory-summary"
      className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_60%,transparent)] p-3.5 space-y-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="w-6 h-6 rounded-[var(--radius-sm)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)] flex items-center justify-center text-[var(--text-secondary)] shrink-0">
            <Brain className="w-3.5 h-3.5" />
          </span>
          <div className="min-w-0">
            <div className="font-medium text-[var(--text-primary)]">记忆摘要</div>
            <div className="text-[11px] text-[var(--text-muted)] font-mono tabular-nums">
              {memoryLimit > 0
                ? `核心记忆：${memoryUsed} / ${memoryLimit} 字符`
                : `核心记忆：${memoryUsed} 字符`}
            </div>
          </div>
        </div>
        {onOpenMemory && bot && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            loading={openingMemory}
            onClick={async () => {
              if (openingMemory) return;
              setOpeningMemory(true);
              try {
                await onOpenMemory(bot);
              } catch (err) {
                onError(err instanceof Error ? err.message : '打开记忆管理失败');
              } finally {
                setOpeningMemory(false);
              }
            }}
          >
            <span>打开记忆管理</span>
          </Button>
        )}
      </div>

      {memoryLimit > 0 && (
        <div className="h-1.5 w-full rounded-full bg-[var(--bg-surface)] overflow-hidden">
          <div
            className={`h-full rounded-full transition-all ${
              Math.round((memoryUsed / Math.max(1, memoryLimit)) * 100) >= 80
                ? 'bg-amber-500'
                : 'bg-[var(--accent-brand)]'
            }`}
            style={{
              width: `${Math.max(
                Math.min(100, Math.round((memoryUsed / Math.max(1, memoryLimit)) * 100)),
                memoryUsed > 0 ? 2 : 0,
              )}%`,
            }}
          />
        </div>
      )}

      <p id="edit-bot-memory-hint" className="text-[11px] text-[var(--text-muted)] leading-relaxed">
        Bot 的记忆会在对话中自动积累与整理，新话题和上下文压缩不会清除记忆。
        {onOpenMemory
          ? '如需查看、增删条目或整理专题笔记，请点击「打开记忆管理」。'
          : '如需查看、增删条目或整理专题笔记，请前往对话右侧「工作台 → 运行与记忆 → 核心记忆」查看与管理。'}
      </p>
    </div>
  </div>
);
