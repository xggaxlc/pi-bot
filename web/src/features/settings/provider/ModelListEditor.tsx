import React from 'react';
import { AlertCircle, CheckCircle2, Plus, Sparkles, Trash2 } from 'lucide-react';
import {
  CONTEXT_PILLS,
  formatContextPillLabel,
  type ModelDraftRow,
} from './providerFormHelpers';

interface ModelListEditorProps {
  models: ModelDraftRow[];
  fetchingModels: boolean;
  fetchSuccess: string | null;
  fetchError: string | null;
  onFetchModels: () => void;
  onAddModel: () => void;
  onRemoveModel: (index: number) => void;
  onModelChange: <K extends keyof ModelDraftRow>(
    index: number,
    field: K,
    value: ModelDraftRow[K],
  ) => void;
}

export const ModelListEditor: React.FC<ModelListEditorProps> = ({
  models,
  fetchingModels,
  fetchSuccess,
  fetchError,
  onFetchModels,
  onAddModel,
  onRemoveModel,
  onModelChange,
}) => (
  <div className="pt-1">
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-2">
      <div>
        <h4 className="text-xs font-semibold text-zinc-800">模型列表配置</h4>
        <p className="text-[11px] text-zinc-400">
          自定义厂商需至少提供一个可用模型定义，支持从端点一键同步
        </p>
      </div>
      <div className="flex items-center gap-1.5 shrink-0 self-start sm:self-auto">
        <button
          type="button"
          disabled={fetchingModels}
          onClick={onFetchModels}
          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200/60 rounded-lg transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
          title="向上游 Base URL 请求 /models 自动提取模型、上下文与深度思考能力"
        >
          <Sparkles className={`w-3 h-3 ${fetchingModels ? 'animate-spin' : ''} shrink-0`} />
          <span>{fetchingModels ? '拉取中...' : '从接口拉取模型'}</span>
        </button>
        <button
          type="button"
          onClick={onAddModel}
          className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-zinc-700 bg-zinc-100 hover:bg-zinc-200 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
        >
          <Plus className="w-3 h-3 shrink-0" />
          <span>添加模型</span>
        </button>
      </div>
    </div>

    {fetchSuccess && (
      <div className="mb-2 p-2 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs flex items-center gap-1.5 animate-in fade-in">
        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
        <span>{fetchSuccess}</span>
      </div>
    )}

    {fetchError && (
      <div className="mb-2 p-2 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-xs flex items-center gap-1.5 animate-in fade-in">
        <AlertCircle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
        <span className="break-all">{fetchError}</span>
      </div>
    )}

    <div className="space-y-2">
      {models.map((model, idx) => (
        <div
          key={model.key}
          className="p-2.5 rounded-lg border border-zinc-200 bg-zinc-50/50 space-y-2"
        >
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-zinc-500">模型 #{idx + 1}</span>
            {models.length > 1 && (
              <button
                type="button"
                onClick={() => onRemoveModel(idx)}
                className="text-zinc-400 hover:text-red-600 p-0.5 rounded transition-colors cursor-pointer"
                title="删除此模型"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <input
              type="text"
              value={model.id}
              onChange={(e) => onModelChange(idx, 'id', e.target.value)}
              placeholder="模型 ID (如 qwen2.5-72b)"
              className="w-full h-8 px-2.5 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 placeholder:font-sans focus:outline-none focus:border-zinc-400 font-mono"
            />
            <input
              type="text"
              value={model.name}
              onChange={(e) => onModelChange(idx, 'name', e.target.value)}
              placeholder="显示名称 (如 Qwen 2.5 72B)"
              className="w-full h-8 px-2.5 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="text-xs font-medium text-zinc-500 whitespace-nowrap shrink-0">
                上下文:
              </span>
              <input
                type="number"
                value={model.contextWindow}
                onChange={(e) => onModelChange(idx, 'contextWindow', e.target.value)}
                placeholder="131072"
                className="w-20 h-7 px-2 rounded border border-zinc-200 bg-white text-xs text-zinc-800 font-mono focus:outline-none focus:border-zinc-400"
              />
              <div className="flex items-center gap-1">
                {CONTEXT_PILLS.map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => onModelChange(idx, 'contextWindow', String(t))}
                    className="px-1.5 py-0.5 text-[10px] font-mono bg-zinc-200/70 hover:bg-zinc-200 text-zinc-700 rounded transition-colors cursor-pointer"
                    title={`${t} tokens`}
                  >
                    {formatContextPillLabel(t)}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-center gap-3">
              <label className="flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0 select-none">
                <input
                  type="checkbox"
                  checked={model.vision}
                  onChange={(e) => onModelChange(idx, 'vision', e.target.checked)}
                  className="rounded border-zinc-300 text-zinc-900 focus:ring-zinc-400 h-3.5 w-3.5 cursor-pointer"
                />
                <span className="text-xs font-medium text-zinc-700">支持图片/视觉 (Vision)</span>
              </label>

              <label className="flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0 select-none">
                <input
                  type="checkbox"
                  checked={model.reasoning}
                  onChange={(e) => onModelChange(idx, 'reasoning', e.target.checked)}
                  className="rounded border-zinc-300 text-zinc-900 focus:ring-zinc-400 h-3.5 w-3.5 cursor-pointer"
                />
                <span className="text-xs font-medium text-zinc-700">深度思考模型</span>
              </label>
            </div>
          </div>

          {model.thinkingLevels && model.thinkingLevels.length > 0 && (
            <div className="flex items-center gap-1.5 pt-0.5">
              <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-medium bg-zinc-100 text-zinc-600 border border-zinc-200">
                支持档位: {model.thinkingLevels.join(', ')}
              </span>
            </div>
          )}
        </div>
      ))}
    </div>
  </div>
);
