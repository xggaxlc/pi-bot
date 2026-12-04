import React from 'react';
import { ChevronDown } from 'lucide-react';
import { FallbackModelField } from '../../components/FallbackModelField';
import type { BotConfig } from '../../types';
import { Surface } from '../../ui/Surface';
import type { BotCodemodeChoice } from './useEditBotForm';

interface RuntimeModelTabProps {
  active: boolean;
  bot: BotConfig | null;
  globalModel: string;
  fallbackDraft: string;
  fallbackError: string;
  onFallbackChange: (next: string) => void;
  concurrencyDraft: string;
  onConcurrencyChange: (next: string) => void;
  globalConcurrency: number;
  globalShowThinking: boolean;
  showThinkingDraft: 'inherit' | 'show' | 'hide';
  onShowThinkingChange: (next: 'inherit' | 'show' | 'hide') => void;
  globalShowTools: boolean;
  showToolsDraft: 'inherit' | 'show' | 'hide';
  onShowToolsChange: (next: 'inherit' | 'show' | 'hide') => void;
  globalCodemodeEnabled: boolean;
  codemodeDraft: BotCodemodeChoice;
  onCodemodeChange: (next: BotCodemodeChoice) => void;
}

export const RuntimeModelTab: React.FC<RuntimeModelTabProps> = ({
  active,
  bot,
  globalModel,
  fallbackDraft,
  fallbackError,
  onFallbackChange,
  concurrencyDraft,
  onConcurrencyChange,
  globalConcurrency,
  globalShowThinking,
  showThinkingDraft,
  onShowThinkingChange,
  globalShowTools,
  showToolsDraft,
  onShowToolsChange,
  globalCodemodeEnabled,
  codemodeDraft,
  onCodemodeChange,
}) => (
  <div
    role="tabpanel"
    id="edit-bot-panel-runtime"
    aria-labelledby="edit-bot-tab-runtime"
    hidden={!active}
    className={active ? 'space-y-4' : 'hidden'}
  >
    {bot?.acpAgentId ? (
      <Surface variant="inset" className="px-3 py-2.5 text-[11px] text-[var(--text-secondary)] leading-relaxed space-y-1">
        <p className="font-medium text-[var(--text-primary)]">
          当前智能体直连外部 ACP 智能体（{bot.acpAgentId}）
        </p>
        <p className="text-[10.5px] text-[var(--text-muted)]">
          直接由外部官方进程执行并返回流式过程，不经过底座大模型循环、不消耗其他模型厂商额度。模型与思考等级可在对话窗口底部切换。
        </p>
      </Surface>
    ) : (
      <>
        <Surface variant="inset" className="px-3 py-2 text-[11px] text-[var(--text-secondary)] leading-relaxed">
          <p>
            模型：跟随全局（{globalModel || '自动'}） · 可在对话窗口临时切换
            {bot?.model ? (
              <span className="block text-[10.5px] text-[var(--text-muted)]">
                当前会话模型：{bot.model.provider}/{bot.model.modelId}（在对话窗口切换）
              </span>
            ) : (
              <span className="block text-[10.5px] text-[var(--text-muted)]">当前会话还没有指定模型，走全局默认。</span>
            )}
          </p>
        </Surface>

        <FallbackModelField
          value={fallbackDraft}
          error={fallbackError}
          onChange={onFallbackChange}
        />
      </>
    )}

    <div className="border-t border-[var(--border-subtle)] pt-3.5 space-y-3.5">
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
          <label htmlFor="edit-bot-concurrency" className="font-medium text-[var(--text-primary)]">
            并发任务上限
          </label>
          {concurrencyDraft !== '' && (
            <button
              type="button"
              onClick={() => onConcurrencyChange('')}
              className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline cursor-pointer"
            >
              重置为跟随全局（默认 {globalConcurrency}）
            </button>
          )}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-[11rem_1fr] sm:items-center gap-1.5 sm:gap-3">
          <input
            id="edit-bot-concurrency"
            name="concurrency"
            type="number"
            min={1}
            max={10}
            step={1}
            value={concurrencyDraft}
            onChange={(e) => onConcurrencyChange(e.target.value)}
            placeholder={`跟随全局（默认 ${globalConcurrency}）`}
            className="w-full px-3 py-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] placeholder:text-[var(--text-muted)] transition-colors"
          />
          <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">
            该 Bot 同时执行的任务上限（1–10），留空跟随全局（当前：{globalConcurrency}）。
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 mb-1">
            <label htmlFor="edit-bot-show-thinking" className="font-medium text-[var(--text-primary)]">
              思考过程展示
            </label>
            {showThinkingDraft !== 'inherit' && (
              <button
                type="button"
                onClick={() => onShowThinkingChange('inherit')}
                className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline cursor-pointer"
              >
                重置（默认{globalShowThinking ? '展示' : '隐藏'}）
              </button>
            )}
          </div>
          <div className="relative">
            <select
              id="edit-bot-show-thinking"
              value={showThinkingDraft}
              onChange={(e) => onShowThinkingChange(e.target.value as 'inherit' | 'show' | 'hide')}
              className="w-full min-h-9 appearance-none px-3 py-1.5 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] cursor-pointer hover:border-[var(--border-strong)] transition-colors"
            >
              <option value="inherit">跟随全局（默认：{globalShowThinking ? '展示' : '隐藏'}）</option>
              <option value="show">强制展示思考过程</option>
              <option value="hide">强制隐藏思考过程</option>
            </select>
            <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          </div>
          <p className="mt-1 text-[11px] text-[var(--text-muted)] leading-relaxed">
            是否在聊天中展示深度思考折叠卡片。
          </p>
        </div>

        <div>
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 mb-1">
            <label htmlFor="edit-bot-show-tools" className="font-medium text-[var(--text-primary)]">
              工具调用展示
            </label>
            {showToolsDraft !== 'inherit' && (
              <button
                type="button"
                onClick={() => onShowToolsChange('inherit')}
                className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline cursor-pointer"
              >
                重置（默认{globalShowTools ? '展示' : '隐藏'}）
              </button>
            )}
          </div>
          <div className="relative">
            <select
              id="edit-bot-show-tools"
              value={showToolsDraft}
              onChange={(e) => onShowToolsChange(e.target.value as 'inherit' | 'show' | 'hide')}
              className="w-full min-h-9 appearance-none px-3 py-1.5 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] cursor-pointer hover:border-[var(--border-strong)] transition-colors"
            >
              <option value="inherit">跟随全局（默认：{globalShowTools ? '展示' : '隐藏'}）</option>
              <option value="show">强制展示工具调用</option>
              <option value="hide">强制隐藏工具调用</option>
            </select>
            <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          </div>
          <p className="mt-1 text-[11px] text-[var(--text-muted)] leading-relaxed">
            是否在聊天中展示工具调用卡片。
          </p>
        </div>
      </div>

      <div>
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 mb-1">
          <label htmlFor="edit-bot-codemode" className="font-medium text-[var(--text-primary)]">
            脚本编排插件（Codemode）
          </label>
          {codemodeDraft !== 'inherit' && (
            <button
              type="button"
              onClick={() => onCodemodeChange('inherit')}
              className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline cursor-pointer"
            >
              重置（默认{globalCodemodeEnabled ? '开启' : '关闭'}）
            </button>
          )}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-[15rem_1fr] sm:items-center gap-1.5 sm:gap-3">
          <div className="relative">
            <select
              id="edit-bot-codemode"
              value={codemodeDraft}
              onChange={(e) => onCodemodeChange(e.target.value as BotCodemodeChoice)}
              className="w-full min-h-9 appearance-none px-3 py-1.5 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] cursor-pointer hover:border-[var(--border-strong)] transition-colors"
            >
              <option value="inherit">跟随全局（默认：{globalCodemodeEnabled ? '开启' : '关闭'}）</option>
              <option value="enable">强制开启</option>
              <option value="disable">强制关闭</option>
            </select>
            <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          </div>
          <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">
            允许该 Bot 在沙盒内编写一次性脚本并发/顺序编排工具调用，适合多步骤数据处理。
          </p>
        </div>
      </div>
    </div>
  </div>
);
