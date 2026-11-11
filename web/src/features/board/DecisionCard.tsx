/**
 * 决定卡（C1-d / D148，交互稿 §3）。
 *
 * 一张卡只在**没有回答、也没有关闭**时有按钮；回答之后自己变成一行留痕，时间线不另插气泡
 * （D140：回执行派生不入库，所以这里也没有「抵消」这一步）。平台另加「其他…」，最多 4 个选项按钮 +
 * 「其他…」，每个选项最多 40 字（平台写入时已截断）。
 *
 * 幂等：后端用 `BEGIN IMMEDIATE` + 表主键保证一张卡只答一次，重放同一答案是 200；这里用
 * `shouldSubmitDecision` 保证**同一个请求不会发两遍**（连点第二下直接返回）。
 *
 * `notice` 是回答这一步的一条结果话（G-27）：409「已经回答过（你选了…）」落到已回答态、网络失败时卡片
 * 恢复可点并显示原因。文案由 `lib/decisionAnswer` 拼，组件不自己造。
 */
import React, { useState } from 'react';
import { Check, HelpCircle, Sparkles } from 'lucide-react';
import type { WorkDecisionView } from '../../lib/workDecision';
import { CLOSED_TEXT, answerText, shouldSubmitDecision } from '../../lib/workDecision';

export interface DecisionCardProps {
  decision: WorkDecisionView;
  /** 回答一张卡：`text` 是「其他…」里写的那句（1–200 字）。 */
  onAnswer?: (progressId: string, answer: { optionId?: string; text?: string }) => void;
  /** 这张卡的回答请求在飞：按钮置灰，连点不会发第二个请求。 */
  pending?: boolean;
  /** 回答这一步的结果话（409 冲突 / 没送出）：一行小字，卡片落到哪个态由 `decision` 决定。 */
  notice?: string;
  /** 开发者视图：显示 entry id。 */
  showId?: boolean;
}

function clock(at: number): string {
  if (!at || at <= 0) return '';
  const date = new Date(at);
  return `${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`;
}

export const DecisionCard: React.FC<DecisionCardProps> = ({ decision, onAnswer, pending = false, notice, showId = false }) => {
  const [custom, setCustom] = useState(false);
  const [text, setText] = useState('');
  const answered = Boolean(decision.answer);
  const closed = Boolean(decision.closedReason);
  const open = shouldSubmitDecision(decision, pending);
  const submit = (answer: { optionId?: string; text?: string }) => {
    if (!open) return;
    onAnswer?.(decision.progressId, answer);
  };

  if (answered) {
    return (
      <div className="my-1.5 pl-10 flex justify-start max-w-full min-w-0" data-decision-card="" data-decision-closed="">
        <div className="min-w-0">
          <p className="inline-flex items-center gap-1 text-[11.5px] text-zinc-500">
            <Check className="w-3 h-3 text-emerald-600 shrink-0" />
            <span>
              {answerText(decision)}
              {clock(decision.answer?.at ?? 0) ? ` · ${clock(decision.answer?.at ?? 0)}` : ''}
            </span>
            {showId ? <span className="text-zinc-400">#{decision.progressId}</span> : null}
          </p>
          {notice ? (
            <p data-decision-notice="" className="mt-0.5 text-[11px] text-zinc-400 break-words">
              {notice}
            </p>
          ) : null}
        </div>
      </div>
    );
  }

  if (closed) {
    return (
      <div className="my-1.5 pl-10 flex justify-start max-w-full min-w-0" data-decision-card="" data-decision-closed="">
        <div className="min-w-0">
          <p className="inline-flex items-center gap-1 text-[11.5px] text-zinc-500">
            <HelpCircle className="w-3 h-3 text-zinc-400 shrink-0" />
            <span>已关闭 · {CLOSED_TEXT[decision.closedReason!] ?? '这项工作已经结束'}</span>
          </p>
          {notice ? (
            <p data-decision-notice="" className="mt-0.5 text-[11px] text-zinc-400 break-words">
              {notice}
            </p>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="my-1.5 pl-10 flex justify-start max-w-full min-w-0" data-decision-card="">
      <div className="border border-amber-200 bg-amber-50/40 overflow-hidden max-w-xl max-w-full min-w-0 rounded-2xl w-full">
        <div className="p-3">
          <div className="flex items-center gap-1 text-[11px] font-medium text-amber-700 mb-1.5">
            <HelpCircle className="w-3 h-3" />
            <span>需要你决定</span>
          </div>
          <p className="text-[12.5px] text-zinc-800 whitespace-pre-wrap break-words mb-2">{decision.prompt}</p>
          <div className="flex flex-wrap gap-1.5">
            {decision.options.slice(0, 4).map((option) => (
              <button
                key={option.id}
                type="button"
                disabled={!open}
                onClick={() => submit({ optionId: option.id })}
                data-decision-option={option.id}
                className={
                  option.recommended
                    ? 'inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-zinc-800 bg-zinc-900 text-white text-[11.5px] cursor-pointer hover:bg-zinc-800 disabled:opacity-50 disabled:cursor-default'
                    : 'inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-zinc-300 bg-white text-zinc-700 text-[11.5px] cursor-pointer hover:bg-zinc-50 disabled:opacity-50 disabled:cursor-default'
                }
              >
                <span className="truncate max-w-[16rem]">{option.label}</span>
                {option.recommended ? (
                  <span className="inline-flex items-center gap-0.5 text-[10px] opacity-90">
                    <Sparkles className="w-2.5 h-2.5" />
                    推荐
                  </span>
                ) : null}
              </button>
            ))}
            {decision.allowCustom ? (
              <button
                type="button"
                disabled={!open}
                onClick={() => setCustom((value) => !value)}
                data-decision-custom=""
                aria-expanded={custom}
                className="inline-flex items-center px-2.5 py-1 rounded-full border border-dashed border-zinc-400 bg-white text-zinc-600 text-[11.5px] cursor-pointer hover:bg-zinc-50 disabled:opacity-50 disabled:cursor-default"
              >
                其他…
              </button>
            ) : null}
          </div>
          {custom && decision.allowCustom ? (
            <div className="mt-2 flex items-center gap-1.5">
              <input
                value={text}
                maxLength={200}
                onChange={(event) => setText(event.target.value)}
                placeholder="写一句（最多 200 字）"
                data-decision-input=""
                className="flex-1 min-w-0 text-[11.5px] px-2 py-1 rounded-lg border border-zinc-300 bg-white focus:outline-none focus:border-zinc-500"
              />
              <button
                type="button"
                disabled={!open || !text.trim()}
                onClick={() => submit({ text: text.trim() })}
                data-decision-send=""
                className="px-2 py-1 rounded-lg bg-zinc-900 text-white text-[11.5px] cursor-pointer disabled:opacity-50 disabled:cursor-default"
              >
                发送
              </button>
            </div>
          ) : null}
          {pending ? <p className="mt-1.5 text-[11px] text-zinc-500">正在送出…</p> : null}
          {notice ? (
            <p role="alert" data-decision-notice="" className="mt-1.5 text-[11px] text-rose-600 break-words">
              {notice}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
};
