/**
 * 订阅流式字段的叶子节点（T4）：`ChatArea` 不再为每个 token 重画。
 *
 * W-c 第一刀把这个气泡从 `ChatMessageList` **里面**搬成了列表的**兄弟**，于是 token 只重画气泡、
 * 不重画整张时间线。但那时气泡的 `partial` / `partialThinking` / `tools` 还是由 `ChatArea` 传下来的 ——
 * 也就是 `ChatArea` 自己仍然订阅着整份 `threads.live`，SSE 每推一帧 token，这个 1081 行、36 个依赖的
 * 组件就整片重跑一次：`useChatScrollFollow` / `useChatAreaController` / `useDecisionAnswers` /
 * `ChatHeaderBar` / `ChatInputBar` / `QueuedMessagesPanel` 全部跟着走一遍 diff。
 *
 * 这一层把那四个字段的订阅**下沉到叶子**：
 * - `ChatArea` 只按控制面订阅（`lib/liveBanner.ts` 的 `liveControlEqual`），token 帧连它的渲染函数都进不去；
 * - 这里用 `useSlice(selectLiveStream, shallowEqual)` 自己订阅，高频更新只重画 `LiveBubble` 与它里面的
 *   markdown。
 *
 * 为什么还要 `shallowEqual`：`useSlice` 的 selector 每次调用都返回新对象（`useSyncExternalStore` 只认
 * `Object.is`，直接返回新对象会被判成「快照一直在变」），`eq` 那一层负责把它压回上一次的引用 ——
 * 复用 `store/useStore.ts` 里现成的那份，不新造比较函数。
 *
 * `liveState` prop 是给「调用方本来就持有状态」的场景（SSR 组件测试、以后想把状态提到外面）留的口子：
 * 给了就用它，没给就订阅 store。生产路径由 `App` 渲染，永远不传。
 *
 * 还有一件事也归这里：**贴底的时机**。正文长高以后必须在本帧绘制前把滚动条推到底，而这个「本帧」
 * 只有子组件的 `useLayoutEffect` 能准确知道（`lib/streamStick.ts` 的注释讲了为什么不是 store 回调、
 * 也不是 `requestAnimationFrame`）。所以这里在 DOM 更新后发一次信号，`useChatScrollFollow` 收到就滚。
 */
import React, { useEffect, useLayoutEffect, useRef } from 'react';
import type { BotConfig, LiveStateView } from '../../types';
import type { AppState } from '../../store/state';
import { shallowEqual, useSlice } from '../../store/useStore';
import { notifyStreamContentChanged } from '../../lib/streamStick';
import { LiveBubble } from './LiveBubble';
import type { ProcessGroupView } from '../../lib/processGroup';

/**
 * SSR 下 `useLayoutEffect` 没有意义（服务端不布局，React 会打印告警）。仓库里
 * `features/extensions/SandboxedIframeBlock.tsx` 已经是这个写法，沿用同一份约定。
 */
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export interface LiveStreamBubbleProps {
  /** 这一轮是否在跑（控制面：由 `ChatArea` 从窄化后的 `running` 传下来）。 */
  running: boolean;
  waitingForUser?: boolean;
  /** 有阻塞压缩时气泡不画（这一轮在等压缩，提示条会说明）。 */
  blockingCompaction?: boolean;
  /** 时间线末尾已落库但尚未出正文的过程组，与当前流式思考/工具合并进同一折叠组。 */
  trailingProcessGroup?: ProcessGroupView | null;
  activeBot: BotConfig | null;
  allBots: BotConfig[];
  showThinking: boolean;
  showTools: boolean;
  /** 本轮前面已经有带头像的非过程气泡（正文 / 附件）时隐藏重复头像与名字。 */
  hideHeader?: boolean;
  onSelectBot: (botId: string) => void;
  /**
   * 显式提供的 live 状态：省略（`undefined`）才订阅 store；传 `null` 表示「这一轮没有 live 状态」。
   */
  liveState?: LiveStateView | null;
}

/** 这一层只关心这四个 token 级字段；`running` 等控制面由父组件传，避免重复订阅同一份数据。 */
interface LiveStreamFields {
  partial: string;
  partialThinking: string | undefined;
  statusHint: string | undefined;
  tools: LiveStateView['tools'] | undefined;
  nestedTools: LiveStateView['nestedTools'];
}

const EMPTY_STREAM: LiveStreamFields = {
  partial: '',
  partialThinking: undefined,
  statusHint: undefined,
  tools: undefined,
  nestedTools: undefined,
};

function selectLiveStream(state: AppState): LiveStreamFields {
  const live = state.threads.live;
  if (!live) return EMPTY_STREAM;
  return {
    partial: live.partial ?? '',
    partialThinking: live.partialThinking,
    statusHint: live.statusHint,
    tools: live.tools,
    nestedTools: live.nestedTools,
  };
}

function streamOf(live: LiveStateView | null | undefined): LiveStreamFields {
  if (!live) return EMPTY_STREAM;
  return {
    partial: live.partial ?? '',
    partialThinking: live.partialThinking,
    statusHint: live.statusHint,
    tools: live.tools,
    nestedTools: live.nestedTools,
  };
}

export const LiveStreamBubble: React.FC<LiveStreamBubbleProps> = ({
  running,
  waitingForUser,
  blockingCompaction = false,
  trailingProcessGroup = null,
  activeBot,
  allBots,
  showThinking,
  showTools,
  hideHeader = false,
  onSelectBot,
  liveState,
}) => {
  // hooks 不能有条件：显式传了 `liveState` 也照常订阅一次，只是不用它的结果。
  const subscribed = useSlice(selectLiveStream, shallowEqual);
  const stream = liveState === undefined ? subscribed : streamOf(liveState);

  // 正文/思考/工具变了 = 这一轮的高度可能变了：告诉滚动 hook「现在滚才是本帧内滚」。
  // layout effect 里拿到的是**已经提交**的 DOM（`scrollHeight` 是新的），但浏览器还没画。
  const streamRef = useRef(stream);
  streamRef.current = stream;
  const lastNotifiedRef = useRef<LiveStreamFields | null>(null);
  const wasRunningRef = useRef(running);
  useIsomorphicLayoutEffect(() => {
    const previous = lastNotifiedRef.current;
    const wasRunning = wasRunningRef.current;
    lastNotifiedRef.current = streamRef.current;
    wasRunningRef.current = running;
    if (previous === null) return; // 首次挂载由主 effect 负责初始定位，这里不抢
    if (!running && !wasRunning) return; // 空闲帧重建 tools: [] 等空引用时不再虚触贴底
    if (
      previous.partial === streamRef.current.partial &&
      previous.partialThinking === streamRef.current.partialThinking &&
      previous.statusHint === streamRef.current.statusHint &&
      previous.tools === streamRef.current.tools &&
      previous.nestedTools === streamRef.current.nestedTools
    ) {
      return;
    }
    notifyStreamContentChanged();
  });

  return (
    <LiveBubble
      running={running}
      waitingForUser={waitingForUser}
      partial={stream.partial}
      partialThinking={stream.partialThinking}
      statusHint={stream.statusHint}
      tools={stream.tools}
      nestedTools={stream.nestedTools}
      blockingCompaction={blockingCompaction}
      trailingProcessGroup={trailingProcessGroup}
      activeBot={activeBot}
      allBots={allBots}
      showThinking={showThinking}
      showTools={showTools}
      hideHeader={hideHeader}
      onSelectBot={onSelectBot}
    />
  );
};
