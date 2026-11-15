/**
 * 决定卡的共享应答状态（D148 / G-27 / G-28）。
 *
 * 由 `ChatArea` 持有并同时传给 `ChatMessageList`（卡片渲染）与 `ActiveDecisionBar`（输入区上方悬浮条），
 * 确保两处共享同一份 `decisionGate`（同一 tick 连点只发一次）、`pending`、`patches` 与 `notices`。
 * 当 `ChatMessageList` 单独渲染（例如测试里）时，内部回退到同一份 hook 实例。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ThreadEntry } from '../../types';
import { answerWorkDecision } from '../../lib/api';
import {
  createDecisionGate,
  submitDecisionAnswer,
  type DecisionAnswerInput,
  type DecisionPatch,
} from '../../lib/decisionAnswer';
import { toDecisionView, type WorkDecisionView } from '../../lib/workDecision';

export interface DecisionAnswersController {
  pending: Record<string, boolean>;
  patches: Record<string, DecisionPatch>;
  notices: Record<string, string>;
  answer: (workId: string, progressId: string, input: DecisionAnswerInput) => void;
}

export function useDecisionAnswers(
  entries: readonly ThreadEntry[],
  conversationId?: string | null,
): DecisionAnswersController {
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const [decisionGate] = useState(() => createDecisionGate());
  const [patches, setPatches] = useState<Record<string, DecisionPatch>>({});
  const [notices, setNotices] = useState<Record<string, string>>({});

  useEffect(() => {
    setNotices({});
  }, [conversationId]);

  const decisionViews = useMemo(() => {
    const map = new Map<string, WorkDecisionView>();
    for (const item of entries) {
      const view = toDecisionView(item);
      if (view) map.set(view.progressId, view);
    }
    return map;
  }, [entries]);

  const decisionViewsRef = useRef(decisionViews);
  useEffect(() => {
    decisionViewsRef.current = decisionViews;
  }, [decisionViews]);

  const answer = useCallback(
    (workId: string, progressId: string, input: DecisionAnswerInput) => {
      void submitDecisionAnswer({
        progressId,
        decision: decisionViewsRef.current.get(progressId),
        answer: input,
        gate: decisionGate,
        post: (body) => answerWorkDecision(workId, progressId, body),
        onStart: () => setPending((prev) => ({ ...prev, [progressId]: true })),
        onOutcome: (outcome) => {
          setPending((prev) => {
            const next = { ...prev };
            delete next[progressId];
            return next;
          });
          if ('patch' in outcome && outcome.patch) {
            const patch = outcome.patch;
            setPatches((prev) => ({ ...prev, [progressId]: patch }));
          }
          setNotices((prev) => {
            const next = { ...prev };
            const notice = 'notice' in outcome ? outcome.notice : '';
            if (notice) next[progressId] = notice;
            else delete next[progressId];
            return next;
          });
        },
      });
    },
    [decisionGate],
  );

  return useMemo(
    () => ({ pending, patches, notices, answer }),
    [pending, patches, notices, answer],
  );
}
