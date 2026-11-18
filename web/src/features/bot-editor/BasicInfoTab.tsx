import React from 'react';
import { Palette } from 'lucide-react';
import { AvatarColorPicker } from '../../components/AvatarColorPicker';
import { CopyPath } from '../settings/SkillRow';
import type { WorkspaceConfig } from '../../types';

interface BasicInfoTabProps {
  active: boolean;
  botId: string;
  name: string;
  onNameChange: (name: string) => void;
  icon: string;
  onChangeIcon: (icon: string) => void;
  color: string;
  onChangeColor: (color: string) => void;
  effectiveCwd: string;
  workspaces: WorkspaceConfig[];
  workspaceDraft: string;
  onWorkspaceDraftChange: (value: string) => void;
}

export const BasicInfoTab: React.FC<BasicInfoTabProps> = ({
  active,
  botId,
  name,
  onNameChange,
  icon,
  onChangeIcon,
  color,
  onChangeColor,
  effectiveCwd,
  workspaces,
  workspaceDraft,
  onWorkspaceDraftChange,
}) => (
  <div
    role="tabpanel"
    id="edit-bot-panel-basic"
    aria-labelledby="edit-bot-tab-basic"
    hidden={!active}
    className={active ? 'space-y-4' : 'hidden'}
  >
    <div className="grid grid-cols-1 sm:grid-cols-[1fr_11.5rem] gap-3">
      <div>
        <label htmlFor="edit-bot-name" className="block font-medium text-[var(--text-primary)] mb-1">
          名称
        </label>
        <input
          id="edit-bot-name"
          name="name"
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
          maxLength={80}
          aria-required="true"
          autoFocus
          autoComplete="off"
          className="w-full px-3 py-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] transition-colors"
        />
      </div>

      <div>
        <label htmlFor="edit-bot-id" className="block font-medium text-[var(--text-primary)] mb-1">
          ID
        </label>
        <input
          id="edit-bot-id"
          name="id"
          value={botId}
          readOnly
          spellCheck={false}
          autoCapitalize="off"
          className="w-full px-3 py-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-xs font-mono text-[var(--text-muted)]"
        />
      </div>
    </div>

    {/* 头像与主题色 */}
    <div>
      <label className="block font-medium text-[var(--text-primary)] mb-1 flex items-center gap-1.5">
        <Palette className="w-3.5 h-3.5 text-[var(--text-muted)]" />
        <span>头像与主题色</span>
      </label>
      <AvatarColorPicker
        icon={icon}
        color={color}
        botName={name}
        onChangeIcon={onChangeIcon}
        onChangeColor={onChangeColor}
      />
    </div>

    <div>
      <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
        <label htmlFor="edit-bot-workspace" className="font-medium text-[var(--text-primary)]">
          工作区目录（Workspace）
        </label>
        {workspaceDraft.trim() !== '' && (
          <button
            type="button"
            onClick={() => onWorkspaceDraftChange('')}
            className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline cursor-pointer"
          >
            恢复默认私有目录
          </button>
        )}
      </div>
      {effectiveCwd && (
        <div className="mb-1.5 flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface-2)] border border-[var(--border-subtle)] px-2.5 py-1.5 text-[11px] min-w-0">
          <span className="min-w-0 flex-1 truncate text-[var(--text-secondary)]">
            当前生效：<code className="font-mono text-[var(--text-primary)]">{effectiveCwd}</code>
          </span>
          <CopyPath value={effectiveCwd} className="max-w-[45%] shrink-0" />
        </div>
      )}
      <input
        id="edit-bot-workspace"
        name="workspace"
        value={workspaceDraft}
        onChange={(e) => onWorkspaceDraftChange(e.target.value)}
        placeholder={`留空使用默认私有目录（bots/${botId || 'id'}/home），或填本机目录路径`}
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        className="w-full px-3 py-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] placeholder:font-sans placeholder:text-[var(--text-muted)] transition-colors"
      />
      {workspaces.length > 0 && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <span className="text-[10.5px] text-[var(--text-muted)]">已有工作区：</span>
          {workspaces.map((ws) => {
            const activeWs = workspaceDraft.trim() === ws.path || workspaceDraft.trim() === ws.id;
            return (
              <button
                key={ws.id}
                type="button"
                onClick={() => onWorkspaceDraftChange(ws.path)}
                title={ws.path}
                className={`min-h-7 sm:min-h-6 px-2 py-0.5 rounded-md border text-[10.5px] font-mono cursor-pointer transition-colors ${
                  activeWs
                    ? 'border-[var(--accent-brand)] bg-[var(--accent-brand-soft)] text-[var(--text-primary)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                }`}
              >
                {ws.name}
              </button>
            );
          })}
        </div>
      )}
      <p className="mt-1 text-[11px] text-[var(--text-muted)] leading-relaxed">
        Bot 执行命令、相对路径读写文件与 send_file 发送文件的默认目录；若目录下有 AGENTS.md 会自动加载。留空则使用该 Bot 独立的私有目录。
      </p>
    </div>
  </div>
);
