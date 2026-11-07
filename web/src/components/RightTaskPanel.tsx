import React, { useState } from 'react';
import { BoardTask, BotConfig } from '../types';
import { BotAvatarIcon } from './BotAvatarIcon';
import {
  CheckCircle2,
  Clock,
  AlertCircle,
  X,
  ExternalLink,
  Layers,
  ArrowRight,
} from 'lucide-react';
import { Hint } from './Tooltip';
import { TopicList } from './TopicList';
import type { TopicsPanelData } from './TopicList';

interface RightTaskPanelProps {
  open: boolean;
  onClose: () => void;
  tasks: BoardTask[];
  allBots: BotConfig[];
  activeBot: BotConfig | null;
  onSelectTask: (task: BoardTask) => void;
  /** 「历史话题」区块的数据与回调（App 拉一次，查看器共用同一份对象）。 */
  topicsPanel?: TopicsPanelData;
}

export const RightTaskPanel: React.FC<RightTaskPanelProps> = ({
  open,
  onClose,
  tasks,
  allBots,
  activeBot,
  onSelectTask,
  topicsPanel,
}) => {
  const [filter, setFilter] = useState<'all' | 'current' | 'running'>('all');

  if (!open) return null;

  const filteredTasks = tasks.filter((t) => {
    if (filter === 'current' && activeBot) {
      return t.fromBotId === activeBot.id || t.toBotId === activeBot.id;
    }
    if (filter === 'running') {
      return t.status === 'running' || t.status === 'queued';
    }
    return true;
  });

  const getStatusBadge = (status: BoardTask['status']) => {
    switch (status) {
      case 'completed':
        return (
          <span className="flex items-center gap-1 text-[11px] text-emerald-600 bg-emerald-50 border border-emerald-200/60 px-2 py-0.5 rounded-full font-medium">
            <CheckCircle2 className="w-3 h-3" />
            <span>已完成</span>
          </span>
        );
      case 'running':
        return (
          <span className="flex items-center gap-1 text-[11px] text-blue-600 bg-blue-50 border border-blue-200/60 px-2 py-0.5 rounded-full font-medium">
            <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-pulse" />
            <span>执行中</span>
          </span>
        );
      case 'failed':
      case 'timeout':
        return (
          <span className="flex items-center gap-1 text-[11px] text-rose-600 bg-rose-50 border border-rose-200/60 px-2 py-0.5 rounded-full font-medium">
            <AlertCircle className="w-3 h-3" />
            <span>失败</span>
          </span>
        );
      case 'queued':
      default:
        return (
          <span className="flex items-center gap-1 text-[11px] text-amber-600 bg-amber-50 border border-amber-200/60 px-2 py-0.5 rounded-full font-medium">
            <Clock className="w-3 h-3" />
            <span>排队中</span>
          </span>
        );
    }
  };

  return (
    <>
      {/* 移动端遮罩层 */}
      <div
        className="fixed inset-0 bg-black/40 backdrop-blur-xs z-40 md:hidden animate-in fade-in duration-200"
        onClick={onClose}
        aria-hidden="true"
      />

      <aside className="fixed inset-y-0 right-0 z-50 w-full sm:w-92 max-w-[92vw] h-full h-[100dvh] flex flex-col bg-[#fcfcfd] border-l border-zinc-200/80 shadow-2xl animate-in slide-in-from-right duration-200 md:static md:w-80 md:max-w-none md:shadow-xs md:z-20 md:flex-shrink-0 select-none">
        {/* 顶部标题与关闭按钮 */}
        <div className="flex items-center justify-between px-4 py-3.5 pt-[calc(0.875rem_+_env(safe-area-inset-top,0px))] border-b border-zinc-200/70 bg-white">
          <div className="flex items-center gap-2">
            <div className="w-6 h-6 rounded-lg bg-zinc-100 flex items-center justify-center text-zinc-600">
              <Layers className="w-3.5 h-3.5" />
            </div>
            <div>
              <h3 className="text-[13px] font-semibold text-zinc-900 leading-none">协作任务</h3>
              <span className="text-[10.5px] text-zinc-400 mt-0.5 block">跨智能体派工与对话流</span>
            </div>
          </div>

          <Hint label="折叠面板">
            <button
              aria-label="折叠面板"
              type="button"
              onClick={onClose}
              className="w-7 h-7 rounded-lg flex items-center justify-center text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </Hint>
        </div>

      {/* 快捷筛选器 */}
      <div className="flex items-center gap-1.5 px-4 py-2 border-b border-zinc-100 bg-white text-[11px]">
        <button
          type="button"
          onClick={() => setFilter('all')}
          className={`px-2.5 py-1 rounded-lg transition-colors font-medium ${
            filter === 'all'
              ? 'bg-zinc-900 text-white shadow-2xs'
              : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-700'
          }`}
        >
          全部 ({tasks.length})
        </button>
        {activeBot && (
          <button
            type="button"
            onClick={() => setFilter('current')}
            className={`px-2.5 py-1 rounded-lg transition-colors font-medium ${
              filter === 'current'
                ? 'bg-zinc-900 text-white shadow-2xs'
                : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-700'
            }`}
          >
            与 {activeBot.name} 相关
          </button>
        )}
        <button
          type="button"
          onClick={() => setFilter('running')}
          className={`px-2.5 py-1 rounded-lg transition-colors font-medium ${
            filter === 'running'
              ? 'bg-zinc-900 text-white shadow-2xs'
              : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-700'
          }`}
        >
          进行中
        </button>
      </div>

      {/* 任务列表区域（历史话题放在同一滚动容器顶部：话题多时和任务一起滚，不会挤压任务区） */}
      <div className="flex-1 overflow-y-auto overflow-x-hidden p-3 space-y-2.5 pb-[calc(0.75rem_+_env(safe-area-inset-bottom,0px))]">
        {topicsPanel && (
          <TopicList
            {...topicsPanel}
            defaultOpen
            onOpenTopic={(topic) => {
              // 移动端这块是抽屉：先关面板再开查看器，避免两层覆盖叠在一起。
              onClose();
              topicsPanel.onOpenTopic(topic);
            }}
          />
        )}
        {filteredTasks.length === 0 ? (
          <div className="h-48 flex flex-col items-center justify-center text-center p-4">
            <Clock className="w-7 h-7 text-zinc-300 mb-2 stroke-[1.5]" />
            <p className="text-xs text-zinc-500 font-medium">暂无协作任务</p>
            <p className="text-[11px] text-zinc-400 mt-1 max-w-[200px]">
              当智能体之间互相派发子任务或协作传话时，任务流将展示在这里。
            </p>
          </div>
        ) : (
          filteredTasks.map((task) => {
            const fromBot = allBots.find((b) => b.id === task.fromBotId);
            const toBot = allBots.find((b) => b.id === task.toBotId);

            return (
              <div
                key={task.id}
                onClick={() => onSelectTask(task)}
                className="group p-3.5 bg-white rounded-2xl border border-zinc-200/80 hover:border-zinc-300 shadow-2xs hover:shadow-xs transition-all cursor-pointer space-y-2.5"
              >
                {/* 任务标题与状态 */}
                <div className="flex items-start justify-between gap-2">
                  <h4 className="text-xs font-semibold text-zinc-900 leading-snug line-clamp-2 group-hover:text-emerald-700 transition-colors">
                    {task.title}
                  </h4>
                  <div className="flex-shrink-0">{getStatusBadge(task.status)}</div>
                </div>

                {/* 智能体流向关系 */}
                <div className="flex items-center gap-2 text-[11px] text-zinc-500">
                  <div className="flex items-center gap-1 font-medium text-zinc-700">
                    <BotAvatarIcon avatar={fromBot?.avatar} name={fromBot?.name || task.fromBotId} size="xs" />
                    <span>{fromBot?.name || task.fromBotId}</span>
                  </div>

                  <ArrowRight className="w-3 h-3 text-zinc-400" />

                  <div className="flex items-center gap-1 font-medium text-zinc-700">
                    <BotAvatarIcon avatar={toBot?.avatar} name={toBot?.name || task.toBotId} size="xs" />
                    <span>{toBot?.name || task.toBotId}</span>
                  </div>

                  <span className="text-zinc-300 ml-auto">#{task.id.slice(-6)}</span>
                </div>

                {/* 任务简介或进展 */}
                {task.progress && (
                  <div className="text-[11px] text-zinc-500 line-clamp-1 bg-zinc-50 px-2 py-1 rounded-md border border-zinc-100">
                    {task.progress}
                  </div>
                )}

                {/* 查看对话流提示 */}
                <div className="flex items-center justify-end text-[10.5px] text-zinc-400 group-hover:text-emerald-600 transition-colors pt-0.5">
                  <span className="flex items-center gap-1 font-medium">
                    查看完整对话流 <ExternalLink className="w-2.5 h-2.5" />
                  </span>
                </div>
              </div>
            );
          })
        )}
      </div>
    </aside>
    </>
  );
};
