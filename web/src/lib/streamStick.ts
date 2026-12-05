/**
 * 「流式内容刚提交到 DOM」的信号（T4）。
 *
 * 为什么需要它：`ChatArea` 已经不为 token 重画（见 `LiveStreamBubble` / `lib/liveBanner.ts`），于是
 * 「父组件重画 → effect 再跑一次 → 贴底」这条老路没了。流式正文长高以后必须有人把滚动条推到底，
 * 而且要在**这一帧绘制之前**推 —— 晚一帧就是用户能看见的一次跳动。
 *
 * 三个时间点，只有中间那个是对的：
 * 1. `store.subscribe` 的回调：发生在 React 提交**之前**，那一刻读到的还是旧高度（照着它滚会少滚一截）；
 * 2. 子组件的 `useLayoutEffect`：DOM 已经更新、浏览器还没绘制 —— 在这里滚，用户第一次看到的就已经是贴底；
 * 3. `requestAnimationFrame`：回调顺序不确定（和同一帧里别人的 rAF 谁先谁后是注册顺序），
 *    实测会有一帧先被画出来再被修正。
 *
 * 所以 `LiveStreamBubble` 在自己的 `useLayoutEffect` 里 {@link notifyStreamContentChanged}，
 * `useChatScrollFollow` 用 {@link subscribeStreamContentChanged} 收到就贴底（`followingRef` 为假时不动）。
 *
 * 模块级单例 + 纯回调，不碰 React、不引依赖；订阅者 0 个时通知是空操作（历史话题之类没有滚动 hook 的场景）。
 */

type Listener = () => void;

const listeners = new Set<Listener>();

/** 订阅「流式内容已提交」。返回退订函数。 */
export function subscribeStreamContentChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 通知「流式内容刚提交到 DOM」。必须在 `useLayoutEffect` 里调（见文件头）。 */
export function notifyStreamContentChanged(): void {
  // 复制一份再遍历：订阅者在通知里退订（组件卸载）不会打乱这一轮。
  for (const listener of Array.from(listeners)) listener();
}
