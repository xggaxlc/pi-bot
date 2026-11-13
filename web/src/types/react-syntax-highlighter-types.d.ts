/**
 * `react-syntax-highlighter/dist/esm/**` 深路径的类型 shim（D224，web 升 TypeScript 7 时加的）。
 *
 * 现象：升到 TS 7 后，`dist/esm/prism-light`、`dist/esm/languages/prism/*`、`dist/esm/styles/prism/*`
 * 这些深路径一共报 15 处 `TS7016`（"Could not find a declaration file"，`strict` 下 `noImplicitAny` 触发）。
 *
 * 原因：这些深路径**没有** `.d.ts`，类型全部由 `@types/react-syntax-highlighter` 里的 ambient
 * `declare module "react-syntax-highlighter/dist/esm/…"`（1100+ 条）提供。TS 5.x 即使把 specifier 解析到
 * 了真实的 `dist/esm/*.js`，仍会回落到那些 ambient 声明取类型；TS 7 不回落了。
 *
 * 办法：这里显式引用一次包名桶文件，让 `@types/react-syntax-highlighter` 的声明文件进入 program，
 * 深路径就又能从 ambient 声明拿到类型 —— 与 TS 5.x 完全同一份类型来源，**不需要**
 * `declare module … : any` 这类兜底，**也不需要**关掉 `noImplicitAny`。
 *
 * 自查（改这里之后跑）：`cd web && npx tsc --noEmit` 应为 0 错；再把 `style` prop 传成数字应当仍报 TS2322。
 */
import 'react-syntax-highlighter';
