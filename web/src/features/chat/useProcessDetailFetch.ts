import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { patchEntryText, patchEntryThinking } from '../../app/appStore';
import { api } from '../../lib/api';
import { entryContentPath, thinkingPath } from '../../lib/entryThinking';
import type { ProcessGroupItem } from '../../lib/processGroup';
import { toolArgsNeedFetch } from '../../lib/toolDisplay';
import { t } from '../../lib/i18n';

/**
 * 放大弹窗里「延迟正文 / 延迟入参」的补拉逻辑（#567 P1）。
 *
 * 背景：这一小段以前写在 `ProcessStepDetailDialog` 的 `useEffect` 里，依赖数组带着
 * `fetchedTextByKey` / `fetchedArgsByKey` 两个 **map 对象**。于是只要响应里没有 `toolArgs`
 * （延迟入参被投影掉了、后端只回了 `text`），`.then` 里 `setFetchedTextByKey(prev => ({...prev}))`
 * 就换出一个新对象 → effect 重跑 → `fetchedArgsByKey[key]` 仍是 undefined → 判定「还要拉入参」→
 * 再发一次请求……自激成无限请求（reviewer 模拟 12 轮 12 次仍在循环）。
 *
 * 修法的三条纪律，改这段代码时不要破：
 * 1. **「这条 item 请求过没有」用 ref 记**（`attemptedRef`），不进依赖、不引起重渲染；
 * 2. **缓存另存 ref**（`cacheRef`），effect 只读它判断「拿过没有」——两个 map 对象彻底离开依赖数组，
 *    请求改由标量（`retryNonce` / `itemsSignature`）驱动；
 * 3. **失败 / miss 都不自动重试**，只有用户点「重试」（`retry()` 清掉该 key 的记录）才再发一次。
 */

/** 「这一次该不该发请求」的纯判据：抽出来单独测，避免再靠手验。 */
export interface DetailFetchPlanInput {
  kind: 'thinking' | 'tool';
  status?: ProcessGroupItem['status'];
  /** 条目与会话定位都在，`/content` 才有意义。 */
  entryId?: string;
  conversationId?: string;
  text?: string;
  textChars?: number;
  toolArgs?: Record<string, unknown>;
  toolArgsChars?: number;
  /** 手里这份 `toolArgs` 只是截断预览（实时行）：有值但**不完整**，同样要补拉。 */
  toolArgsTruncated?: boolean;
  /** 已经拿到的正文 / 入参（来自缓存 ref）。 */
  fetchedText?: string;
  fetchedArgs?: Record<string, unknown>;
  /** 这条 item 已经请求过（或在途）。 */
  attempted: boolean;
}

export interface DetailFetchPlan {
  needText: boolean;
  needArgs: boolean;
  request: boolean;
}

export function planDetailFetch(input: DetailFetchPlanInput): DetailFetchPlan {
  const settled = input.status !== 'running' && input.status !== 'pending';
  const located = Boolean(input.entryId && input.conversationId);
  const textMissing =
    input.kind === 'thinking'
      ? !input.text?.trim()
      : !input.text?.trim() && typeof input.textChars === 'number' && input.textChars > 0;
  // 入参缺失有两种形态：投影里只剩长度（没值），或实时行给的是截断预览（有值但不完整）。
  // 两种都必须补拉；截断预览绝不能当完整值展示/复制（#567 P2）。
  const argsMissing =
    input.kind === 'tool' &&
    toolArgsNeedFetch(input.toolArgs, input.toolArgsChars, input.toolArgsTruncated);

  // 一次请求同时带正文与入参：只要有一项缺，就发一次（且同一条 item 只发一次）。
  const allowed = settled && located && !input.attempted;
  const needText = allowed && textMissing && input.fetchedText === undefined;
  const needArgs = allowed && argsMissing && input.fetchedArgs === undefined;
  return { needText, needArgs, request: needText || needArgs };
}

interface DetailContentResponse {
  thinking?: string;
  text?: string;
  toolArgs?: Record<string, unknown>;
}

export interface ProcessDetailFetchState {
  /** 解析后的正文（优先条目自带，其次补拉结果）。 */
  text: string;
  /** 解析后的入参（补拉结果优先；补不到时回落到截断预览）。 */
  args?: Record<string, unknown>;
  /** 入参仍不完整（截断预览或只有长度）：面板要标注、且不得提供复制。 */
  argsIncomplete: boolean;
  /** 补拉过但没拿到入参：要给「参数暂不可用 + 重试」，不能静默留空。 */
  argsUnavailable: boolean;
  loading: boolean;
  error: string | null;
  /** 用户点「重试」：清掉该条目的已尝试记录，允许再发一次。 */
  retry: () => void;
}

export interface UseProcessDetailFetchParams {
  open: boolean;
  /** 弹窗当前这一组步骤（只用来算签名，换组时重置已尝试记录）。 */
  items: readonly ProcessGroupItem[];
  item: ProcessGroupItem | undefined;
  /** 当前会话；未定（首屏还没拿到）时传 null，判据会自己拦住。 */
  conversationId: string | null;
}

export function useProcessDetailFetch({
  open,
  items,
  item,
  conversationId,
}: UseProcessDetailFetchParams): ProcessDetailFetchState {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  // 两份 map 只服务渲染；判重走 cacheRef，所以它们不进 effect 依赖。
  const [fetchedTextByKey, setFetchedTextByKey] = useState<Record<string, string>>({});
  const [fetchedArgsByKey, setFetchedArgsByKey] = useState<Record<string, Record<string, unknown>>>({});
  // 补拉成功但响应里没有入参（后端也没存）：「试过了、拿不到」，用来给重试入口而不是静默留空。
  const [argsMissedByKey, setArgsMissedByKey] = useState<Record<string, boolean>>({});
  const cacheRef = useRef<{ text: Record<string, string>; args: Record<string, Record<string, unknown>> }>({
    text: {},
    args: {},
  });
  const attemptedRef = useRef<Set<string>>(new Set());
  const inFlightRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);

  // 换一组步骤（`items` 每次渲染都可能是新数组，所以只认 key 签名这个标量）或关窗时，
  // 把「已尝试」清掉：同一个 key 在新一组里不该被永久锁死。
  const itemsSignature = useMemo(() => items.map((entry) => entry.key).join('|'), [items]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    attemptedRef.current = new Set();
    setError(null);
    setLoading(false);
    setArgsMissedByKey({});
  }, [open, itemsSignature]);

  // 换步骤（上一步 / 下一步）时清掉上一条的失败态：旧实现在按钮里 setError(null)，搬进 hook 后要等价保留。
  const activeKey = item?.key ?? '';
  useEffect(() => {
    setError(null);
  }, [activeKey]);

  useEffect(() => {
    if (!open || !item) return;
    const key = item.key;
    const entryId = item.entryId;
    const cid = conversationId ?? undefined;
    const plan = planDetailFetch({
      kind: item.kind,
      status: item.status,
      entryId,
      conversationId: cid,
      text: item.text,
      textChars: item.textChars,
      toolArgs: item.toolArgs,
      toolArgsChars: item.toolArgsChars,
      toolArgsTruncated: item.toolArgsTruncated,
      fetchedText: cacheRef.current.text[key],
      fetchedArgs: cacheRef.current.args[key],
      attempted: attemptedRef.current.has(key) || inFlightRef.current.has(key),
    });
    if (!plan.request || !entryId || !cid) return;

    const isThinking = item.kind === 'thinking';
    inFlightRef.current.add(key);
    setLoading(true);
    setError(null);

    const path = isThinking ? thinkingPath(cid, entryId) : entryContentPath(cid, entryId);
    void api<DetailContentResponse>(path)
      .then((res) => {
        const text = isThinking ? (res?.thinking ?? '') : (res?.text ?? '');
        const nextArgs =
          !isThinking && res?.toolArgs && typeof res.toolArgs === 'object' && !Array.isArray(res.toolArgs)
            ? res.toolArgs
            : undefined;
        // 缓存与 store 补丁不依赖组件是否还在：切走再切回来能直接命中。
        cacheRef.current.text[key] = text;
        if (nextArgs) cacheRef.current.args[key] = nextArgs;
        if (isThinking) patchEntryThinking(entryId, text, cid);
        else patchEntryText(entryId, text, cid, nextArgs);
        if (!mountedRef.current) return;
        setFetchedTextByKey((prev) => ({ ...prev, [key]: text }));
        if (nextArgs) setFetchedArgsByKey((prev) => ({ ...prev, [key]: nextArgs }));
        else if (plan.needArgs) setArgsMissedByKey((prev) => ({ ...prev, [key]: true }));
      })
      .catch(() => {
        if (mountedRef.current) {
          setError(t(isThinking ? 'chat.md.thinkingFailed' : 'chat.toolCard.detailFailed'));
        }
      })
      .finally(() => {
        inFlightRef.current.delete(key);
        // 成功、失败、miss 都算「试过了」：同一个 item 绝不自动重发，只有 `retry()` 能解锁。
        attemptedRef.current.add(key);
        if (mountedRef.current) setLoading(false);
      });
  }, [open, item, conversationId, itemsSignature, retryNonce]);

  const retry = useCallback(() => {
    if (item) {
      attemptedRef.current.delete(item.key);
      inFlightRef.current.delete(item.key);
      setArgsMissedByKey((prev) => {
        if (!prev[item.key]) return prev;
        const next = { ...prev };
        delete next[item.key];
        return next;
      });
    }
    setError(null);
    setRetryNonce((nonce) => nonce + 1);
  }, [item]);

  const key = item?.key ?? '';
  const text = item
    ? item.text?.trim()
      ? item.text
      : (fetchedTextByKey[key] ?? item.text ?? '')
    : '';
  const inlineArgsComplete = Boolean(
    item?.toolArgs && item.toolArgsTruncated !== true && Object.keys(item.toolArgs).length > 0,
  );
  const fetchedArgs = fetchedArgsByKey[key];
  const args = inlineArgsComplete
    ? item?.toolArgs
    : (fetchedArgs ?? (item?.toolArgsTruncated ? item?.toolArgs : undefined));
  const argsIncomplete =
    Boolean(item) &&
    !inlineArgsComplete &&
    !fetchedArgs &&
    toolArgsNeedFetch(item?.toolArgs, item?.toolArgsChars, item?.toolArgsTruncated);
  const argsUnavailable = argsIncomplete && Boolean(argsMissedByKey[key]);

  return { text, args, argsIncomplete, argsUnavailable, loading, error, retry };
}
