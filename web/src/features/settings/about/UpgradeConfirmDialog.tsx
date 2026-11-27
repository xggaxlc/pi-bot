import React from 'react';
import { ArrowUpCircle } from 'lucide-react';
import { Button } from '../../../ui/Button';
import { DialogShell } from '../../../ui/DialogShell';
import type { UpdateCheckResult } from '../../../types';
import { ReleaseNotesSections } from './ChangelogCard';

export type UpgradeConfirmTarget = 'latest' | 'master' | `v${string}`;

export interface UpgradeConfirmDialogProps {
  open: boolean;
  target: UpgradeConfirmTarget;
  updateResult: UpdateCheckResult | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}

export const UpgradeConfirmDialog: React.FC<UpgradeConfirmDialogProps> = ({
  open,
  target,
  updateResult,
  onOpenChange,
  onConfirm,
}) => {
  const isMaster = target === 'master';
  const version = isMaster
    ? (updateResult?.unpublishedMaster?.version ?? updateResult?.currentVersion)
    : (updateResult?.latestVersion ?? '');
  const title = isMaster ? '确认更新到 master（未发布）' : `确认更新到 v${version}`;
  const notes = isMaster ? [] : (updateResult?.releaseNotes ?? []);

  return (
    <DialogShell
      open={open}
      onOpenChange={onOpenChange}
      maxWidthClassName="max-w-lg"
      title={
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-[var(--radius-md)] flex items-center justify-center flex-shrink-0 border bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20">
            <ArrowUpCircle className="w-4 h-4" />
          </div>
          <span className="truncate">{title}</span>
        </div>
      }
      footer={
        <div className="flex items-center justify-end gap-2 pb-safe">
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button variant="primary" size="sm" onClick={onConfirm} data-testid="confirm-upgrade">
            确认更新
          </Button>
        </div>
      }
    >
      <div data-testid="upgrade-confirm-dialog" className="space-y-3 text-xs text-[var(--text-secondary)] leading-relaxed">
        {isMaster && (
          <p className="p-3 rounded-[var(--radius-lg)] bg-amber-500/10 border border-amber-500/25 text-amber-900 dark:text-amber-100">
            这些是尚未发版的提交，版本号可能仍是 v{version}，不是一次正式发版。
          </p>
        )}
        {notes.length > 0 ? (
          <ReleaseNotesSections releaseNotes={notes} allowRevealInternal={false} />
        ) : (
          !isMaster && <p>将快进到最新稳定发版 v{version}。</p>
        )}
      </div>
    </DialogShell>
  );
};
