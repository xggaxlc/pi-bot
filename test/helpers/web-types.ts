/**
 * `web/src` 的**类型**再导出 —— 测试里唯一允许出现的静态 `../web/src/...` 路径（W-f PR1，
 * [07-spec-web-store](../../docs/archive/refactor/07-spec-web-store.md) §4.2）。
 *
 * 为什么单独一个文件：值必须走 `importWeb()`（运行时解析，目录搬家只改 `helpers/web.ts` 一处），但
 * `import type` 是**编译期**的，tsx 需要一个真实存在的路径去解析类型 —— 它不会「先 await 再取类型」。
 * 把这些类型集中在这一个文件里，W-f PR4 搬 `web/src` 时只改这里 + `helpers/web.ts` 两处。
 *
 * 只放**类型**：任何值（函数、常量、组件）都不要从这里导，否则又变成一条静态依赖。
 */

export type { CompactionHintItem } from '../../web/src/lib/compactionHint.js';
export type { ThreadEntry } from '../../web/src/types/index.js';
