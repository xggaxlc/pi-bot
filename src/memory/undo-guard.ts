import type { MemoryEvent } from '../contracts/memory.js';

/**
 * 撤销前的早拒：只在「这条记录已经不能撤」时返回中文原因（`undefined` = 可以撤）。
 *
 * 为什么需要它：`undo` 做的事是「把这条记录留下的 before 原样写回去」，它本身不记得自己撤过谁 —— 于是同一条
 * `add` 可以撤两次，第二次照样返回「已撤销变更 #N」，而内容其实什么都没变（或者更糟：把之后写的东西顶掉）。
 * 账本里 `undo` 事件的 before / after 正好是被撤销事件的 after / before，所以「有没有更晚的 undo 把它倒回去过」
 * 是可判定的。
 *
 * 已知取舍：这里认的是**内容对**而不是「父子指针」（账本没有这一列，加列要做迁移，与本项的成本不成比例）。
 * 极少数情况下两条内容完全相同的变更会互相认错 —— 那种情况下无论是拦下还是放行，结果都是同一份内容，
 * 所以按「宁可不撤」处理。
 */
export function undoRefusal(event: MemoryEvent, ledger: readonly MemoryEvent[]): string | undefined {
  const earlier = ledger.find(
    (row) => row.id > event.id && row.op === 'undo' && row.before === event.after && row.after === event.before,
  );
  if (earlier) return `#${event.id} 已经撤销过了（撤销记录 #${earlier.id}），不需要再撤一次`;
  return undefined;
}
