/**
 * 一个手写的 store（W-f，`docs/archive/refactor/07-spec-web-store.md` §2.2）。
 *
 * 为什么不引 zustand / immer / react-router：首屏 gzip 预算 260 KiB、W-f 的验收是 **< 240 KiB**，
 * 改造前实测 224.7 KiB，余量全给第三方状态库就没了；React 18.3.1 自带 `useSyncExternalStore`，
 * 订阅这一层不需要库（决策 D170）。
 *
 * 三条写法纪律（不是文档，是这一份实现的前提）：
 * 1. `set` 只换一片：recipe 返回 `{ ...state, <片>: 新片 }`，其它片保持原引用 —— 订阅者靠引用判断自己要不要重渲染。
 * 2. recipe 返回同一个引用 = 这次没有改动，不通知。StrictMode 下 effect 会跑两遍，靠这条去重。
 * 3. 本文件**不 import React、不 import 任何组件**：node 单测能直接 import，懒加载的弹窗也不会被倒灌进入口 chunk。
 */

export type Listener = () => void;

export interface StoreApi<T> {
  get(): T;
  set(recipe: (state: T) => T): void;
  subscribe(listener: Listener): () => void;
}

export function createStore<T>(initial: T): StoreApi<T> {
  let state = initial;
  const listeners = new Set<Listener>();

  return {
    get: () => state,
    set(recipe) {
      const next = recipe(state);
      if (next === state) return;
      state = next;
      // 复制一份再遍历：订阅者在通知里退订（组件卸载）不会打乱这一轮。
      for (const listener of Array.from(listeners)) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
