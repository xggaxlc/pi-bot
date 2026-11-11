import React from 'react';
import { Trash2 } from 'lucide-react';
import { formatTokensAsK } from './SettingControl';
import { Hint } from '../../components/Tooltip';

interface ModelCompactionTableProps {
  /** 模型 key，`<provider>/<modelId>`，已去重排序。 */
  models: string[];
  /** 每行输入框草稿：k 值字符串；空串 = 不覆盖。 */
  drafts: Record<string, string>;
  /** 服务端已有的覆盖（token 数），用来标注“覆盖中”并决定清除是否需要提交。 */
  saved: Record<string, number>;
  /** 全局生效阈值（token 数），作为留空时的 placeholder。 */
  globalTokens: number;
  disabled?: boolean;
  onChange: (modelKey: string, next: string) => void;
}

/**
 * 按模型覆盖压缩阈值。表里只放“有覆盖的模型”+“某个 Bot 正在用的模型”，
 * 留空 = 不覆盖（走全局值）；清除按钮把该行清空，保存时提交 `null`。
 */
export const ModelCompactionTable: React.FC<ModelCompactionTableProps> = ({
  models,
  drafts,
  saved,
  globalTokens,
  disabled,
  onChange,
}) => {
  if (models.length === 0) {
    return (
      <p className="text-[11px] text-zinc-400 leading-relaxed">
        还没有 Bot 绑定模型，也没有按模型覆盖的记录。给 Bot 选模型后这里会出现对应行。
      </p>
    );
  }

  return (
    <div className="overflow-hidden rounded-xl border border-zinc-200/90">
      <table className="w-full text-[11.5px]">
        <thead className="bg-zinc-50 text-zinc-500 select-none">
          <tr>
            <th className="px-2.5 py-1.5 text-left font-medium">模型</th>
            <th className="px-2.5 py-1.5 text-right font-medium w-24">阈值(k)</th>
            <th className="px-2.5 py-1.5 w-[84px] text-right" />
          </tr>
        </thead>
        <tbody>
          {models.map((modelKey) => {
            const draft = drafts[modelKey] ?? '';
            const overridden = saved[modelKey] !== undefined;
            return (
              <tr key={modelKey} className="border-t border-zinc-100">
                <td className="px-2.5 py-1.5">
                  <Hint label={modelKey}>
                    <span aria-label={modelKey} className="block truncate max-w-[190px] font-mono text-[11px] text-zinc-700">
                      {modelKey}
                    </span>
                  </Hint>
                  {overridden && <span className="text-[10px] text-emerald-600">已覆盖</span>}
                </td>
                <td className="px-2.5 py-1.5 text-right">
                  <input
                    type="number"
                    inputMode="numeric"
                    step={1}
                    min={1}
                    disabled={disabled}
                    value={draft}
                    placeholder={formatTokensAsK(globalTokens)}
                    onChange={(e) => onChange(modelKey, e.target.value)}
                    className="w-20 px-2 py-1 rounded-lg border border-zinc-200 bg-white text-right text-[11.5px] tabular-nums text-zinc-800 outline-none transition-colors focus:border-zinc-400 disabled:bg-zinc-50"
                  />
                </td>
                <td className="px-2.5 py-1.5 text-right whitespace-nowrap">
                  <Hint label="清除该模型的覆盖">
                    <button
                      type="button"
                      disabled={disabled || (draft === '' && !overridden)}
                      onClick={() => onChange(modelKey, '')}
                      className="inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-[10.5px] text-zinc-500 hover:text-red-600 hover:bg-red-50 disabled:text-zinc-300 disabled:hover:bg-transparent disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0"
                    >
                      <Trash2 className="w-3 h-3" />
                      清除
                    </button>
                  </Hint>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};
