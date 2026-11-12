/**
 * `useSlice`：把 store 接到 React 上（W-f，`docs/archive/refactor/07-spec-web-store.md` §2.2）。
 *
 * 规格给的签名是 `useSlice(select, eq?)`，默认 `Object.is`。用 `useSyncExternalStore` 而不是
 * `useContext` + reducer：Context 一变，所有消费者都重渲染，等于把 store 做成了一个大 useState。
 *
 * **selector 必须返回片上已有的引用或标量**（`s => s.board.tasks`、`s => s.ui.workId`）。
 * 禁止 `s => s.board.tasks.filter(...)`：每次调用新数组 → `useSyncExternalStore` 认为快照一直在变，
 * React 会报 "The result of getSnapshot should be cached" 并无限重渲染。过滤放进组件的 `useMemo`。
 *
 * `eq` 是为数不多需要的宽容：订阅者想按字段比较（例如 `{ a, b }` 两个标量）时传一个浅比较，
 * 否则每次 store 一变都拿不到同一个引用。实现方式是「缓存上一次的选中值」——`useSyncExternalStore`
 * 只认 `Object.is`，宽容比较只能在这一层做。
 */

import { useCallback, useRef, useSyncExternalStore } from 'react';
import { store, type AppState } from './state';

export function useSlice<T>(
  select: (state: AppState) => T,
  eq: (a: T, b: T) => boolean = Object.is,
): T {
  // selector 每次渲染都是一个新闭包：放进 ref，`getSnapshot` 才能保持稳定引用（不然每次渲染都重订阅）。
  const selectRef = useRef(select);
  selectRef.current = select;
  const eqRef = useRef(eq);
  eqRef.current = eq;
  const box = useRef<{ has: boolean; value: T }>({ has: false, value: undefined as unknown as T });

  const getSnapshot = useCallback(() => {
    const next = selectRef.current(store.get());
    const cached = box.current;
    if (cached.has && eqRef.current(cached.value, next)) return cached.value;
    box.current = { has: true, value: next };
    return next;
  }, []);

  // 第三参是服务端快照：`renderUi`（react-dom/server）会走到它。store 是模块级单例，两边取的是同一份。
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}

/** `eq` 的常用实现：两个对象的字段逐个 `Object.is`（浅比较，只比第一层）。 */
export function shallowEqual<T extends object>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => Object.is(left[key], right[key]));
}
