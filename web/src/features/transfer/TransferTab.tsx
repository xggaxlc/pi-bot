import React from 'react';
import { ArrowLeftRight } from 'lucide-react';
import type { BotConfig } from '../../types';
import { ExportPanel } from './ExportPanel';
import { ImportPanel } from './ImportPanel';

/**
 * 设置 → 迁移（`docs/bot-transfer.md` §5）：导出 + 导入两块，各自的状态都活在组件里（不进 store）。
 *
 * 为什么是独立 chunk：它只在这一页签打开时加载（`SettingsTabContent` 里 `lazy`），设置弹窗本体不因为
 * 多一个页签变大。见 `test/helpers/settings-tabs.ts` 的四条接线断言。
 */
export const TransferTab: React.FC<{ bots: BotConfig[]; onImported?: () => void }> = ({ bots, onImported }) => (
  <div className="space-y-4" data-transfer-tab>
    <div className="flex items-start gap-2 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-elevated)_60%,transparent)] px-3 py-2 text-[11px] leading-relaxed text-[var(--text-muted)]">
      <ArrowLeftRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
      <span className="min-w-0">
        换机器或换实例时，用导出 / 导入搬 Bot：包里有 SOUL、记忆、私有技能与 DM 主对话。
        <span className="text-[var(--text-secondary)]">
          附件文件、权限设置（security / approvalMode / plugins / maxDepth）与目标实例的 USER.md 不会跟着走
        </span>
        ，导入前的预览会逐只列出这些差异。
      </span>
    </div>

    <ExportPanel bots={bots} />
    <ImportPanel onImported={onImported} />
  </div>
);
