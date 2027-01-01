---
version: alpha
name: Pi-bot Design System
description: Design principles, token usage rules, accessibility, motion, and cross-component constraints.
---

# Pi-bot Design System

Pi-bot 是对话式多智能体工作台（React 18 + Tailwind CSS v3 + Radix UI + `web/src/ui/`）。本文只保留设计取向、变量使用规则、无障碍/动效/响应式原则与跨组件约束；色值、字号、圆角、阴影与动效时长一律以源码为准，不在此抄表。

## 设计取向与信息分层

- **克制、低眩光底座**：内核只保留中性兜底色板 `base`，可选主题统一由主题包注册中心接纳的插件提供，保证加载前后完整可读、不白屏。
- **平铺分栏（Flat Split-View Chrome）**：桌面端左导航（`--bg-sidebar`）、中对话（`--bg-surface`）、右工作台（`--bg-sidebar`）以独立满高底色、对齐顶栏与 1px `--border-subtle` 分割线衔接；内部用发丝线分区，避免卡片套卡片。
- **单一品牌交互色**：`--accent-brand` 用于图标、链接、细进度条与边框；`--accent-brand-fill` / `--accent-brand-fg` 用于实心主按钮与胶囊。状态严格区分运行（`sky`）、完成（`emerald`）、警告/等待（`amber`）与错误/未读（`rose`）。
- **主题隔离**：主题 id 存于 `localStorage['pibot:theme-preset']` 并写入 `<html data-theme-preset="<id>">`；变量以 `<html>` 内联 style 写入，结构 CSS 挂单个 `<style data-theme-pack-css="<id>">`，切换与注销无残留。

## 令牌来源

| 文件 | 职责 |
| --- | --- |
| `web/src/index.css` | `:root` / `:root.dark, .dark` 兜底变量、字体/滚动条/安全区/表单字号、`.inspector-pane` 紧凑圆角、动画与 `prefers-reduced-motion` |
| `web/tailwind.config.js` | Tailwind 语义类（`canvas`/`sidebar`/`surface*`/`ink*`/`hairline*`/`brand*`/`shadow-*`/圆角/字体族） |
| `web/src/lib/theme/base-pack.ts` | `BASE_THEME_PACK`（与 `index.css` 一致的 JS 兜底副本） |
| `web/src/lib/theme/{types,runtime,boot}.ts` | `ThemePack` 类型、注册中心、首屏快照与异步宽限保护 |
| `web/src/features/chat/lib/sandboxedIframe.ts` | `SYNCED_THEME_CSS_VARS`：同步 27 个核心变量至沙盒 iframe |
| `web/src/lib/botIcons.ts`、`web/src/components/BotAvatarIcon.tsx` | 头像图标集、10 色调色板与 `.pb-avatar-box` / `data-avatar-*` 钩子 |
| `web/index.html` | 首帧防闪烁内联脚本与启动 splash |
| `docs/theme-presets-legacy-tokens.json` | 旧 5 套预设留档（仅测试与主题移植参考，运行时不加载；`web/src/styles/theme-packs.css` 仅留占位注释） |

## 颜色、对比度与变量规则

- **表面与叠加**：画布/移动端 `theme-color` 用 `--bg-canvas`；侧栏/工作台/设置导航列用 `--bg-sidebar`；对话主区与基础卡用 `--bg-surface`；次级按钮/槽位/表头/行内代码用 `--bg-surface-2`；弹窗/输入框/工作卡/选中侧栏行用 `--bg-elevated`。交互叠加用 `--bg-subtle` / `--bg-hover` / `--bg-active`。
- **气泡与代码域**：用户气泡用 `--bg-user-bubble` / `--border-user-bubble` / `--text-user-bubble`；代码块与工具输出独立走暗色域 `--bg-code` / `--bg-code-header` / `--text-code` / `--text-code-muted` / `--border-code`。
- **文本与边框**：`--text-primary` / `--text-secondary` / `--text-muted` 对应主/次/辅文本；`--border-subtle` 作分割线与栏位发丝边，`--border-strong` 作描边按钮与强化边界。
- **品牌、危险与提示**：`--accent-brand` 仅作图标/边框/细进度条/链接，**不得直接当正文色**；实心品牌按钮用 `bg-[var(--accent-brand-fill,var(--accent-brand))]` + `text-[var(--accent-brand-fg)]`；附件下载胶囊静置用 `--accent-brand-soft` + `--accent-brand-fill`、悬停反色；危险按钮用 `bg-[var(--danger-fill,#e11d48)]` + `text-white`（悬停 `--danger-fill-hover`）；提示用 `--bg-tooltip` / `--text-tooltip`；滚动条用 `--scrollbar-thumb*`。
- **禁止硬编码颜色**：业务组件不得散落 `bg-[#...]` 或把非状态语义的 Tailwind 色板（如 `emerald-*`、`stone-*`）当不可覆盖底色/边框。
- **对比度（WCAG）**：浅/深模式下三级文本压各表面（canvas/sidebar/surface/surface-2/elevated）、用户气泡、代码块、`--accent-brand-fg` on `--accent-brand-fill`、`--accent-brand-fill` on `--bg-surface`、tooltip、白字 on `--danger-fill` 须 **`>= 4.5:1`**（AA，`test/web-theme.test.ts` 守卫）。头像 `frameless`（平台默认主题无边框纯色剪影，深色模式自动提亮极深色）与 `solid`（Bot 实底 + `solidFg` 默认白前景，镂空眼露出底色）独立区分；`tinted-duotone` / `soft-card` 墨色一律 `color-mix` 混向 `--text-primary`（不写死黑白），非文本对比须 **`>= 3:1`**（WCAG 1.4.11）。

## 排版、圆角与层级

- **字体与数字**：原生中英混排无衬线字体族与等宽字体（见 `web/tailwind.config.js`）；未读角标、计数、容量、耗时、时间戳统一 `tabular-nums`。
- **表单字号**：桌面与 Android 统一档位；仅 iOS（`@supports (-webkit-touch-callout: none)`）将输入提至 `16px !important` 防 Safari 聚焦放大（见 `web/src/index.css`）。
- **圆角**：外大内小，主题包须保持 `--radius-xs < sm < md < lg <= xl`（`.inspector-pane` 紧凑覆盖见 `web/src/index.css`）。业务组件显式用 `rounded-[var(--radius-sm|md|lg|xl)]`，避免新代码裸写 `rounded-xl` / `rounded-2xl`。用户气泡右上角收紧为 `--radius-xs`。
- **层级与遮罩**：主题包须同时提供双模式 `--shadow-*` / `--border-*`；深色模式靠表面明度抬升与加深阴影分层。弹窗与抽屉遮罩统一 `bg-black/40 backdrop-blur-sm`（`web/src/ui/DialogShell.tsx`、`Sheet.tsx`）。
- **主题 CSS 边界**：选择器一律限定 `[data-theme-preset="<id>"]`（深色叠 `:root.dark[data-theme-preset="<id>"]`）。顶条或高光优先用 `border-top`/伪元素，**禁止**高特异性覆写整段 `box-shadow` 盖掉 `ring-*` / `focus-visible:ring-*`。

主题包插件接口（`registerThemePack`、`ThemePack`、快照上限与作用域前缀）见 [skills/plugin-author/references/kernel-plugins.md](skills/plugin-author/references/kernel-plugins.md) 第 3 节。

## 布局与响应式

- **视口锁定**：`100dvh` + `overscroll-behavior: none` 三栏壳层（`web/src/app/App.tsx`）；设置弹窗（`web/src/features/settings/SettingsModal.tsx`）保持左 `--bg-sidebar` 导航列、右 `--bg-surface` 顶栏对齐。
- **纯 CSS 响应式**：用断点（如 `hidden sm:flex` 收纳进 `web/src/features/chat/area/ChatHeaderMoreMenu.tsx`）与 `@container runtime-metrics`；**禁止**读取 `window.innerWidth` 或 `matchMedia` 切换 DOM（防 SSR 与首帧抖动）。
- **安全区叠加**：`.pt-safe`/`.pb-safe`/`.pl-safe`/`.pr-safe` 位于 `@tailwind utilities` 之后；已有 `p-*`/`py-*`/`pt-*`/`pb-*` 的元素必须用 `calc(<base> + env(safe-area-inset-*, 0px))`，不得直接叠 `pt-safe`。
- **滚动与触控**：消息滚动区用 `.chat-scroll-pane`（`scrollbar-gutter: stable`）；`hover: none` 设备保持消息操作按钮在流内，`hover: hover` 再浮动显隐。

## 动效与减弱动效

- 时长与缓动以 `web/src/index.css` 为准；干脆无弹性过冲，退场短于入场。
- 共享库 `motion/react`（`web/package.json` 的 `motion`）由 `src/kernel/client-bundler.ts` 提供，插件直接导入或经 `pi-bot/client` 复用，不重复打包。主题 CSS 管静态外观，交互/布局动画优先走 `motion`。
- 仅「正在运行/等待审批」等实时状态点允许 `animate-pulse`，不得用于静态装饰。
- `@media (prefers-reduced-motion: reduce)` 将动画与折叠过渡压为 `1ms !important`（`test/web-motion.test.ts` 守卫）；`usePresence` 退场等待归零，JS 动效配合 `useReducedMotion()` 或 `<MotionConfig reducedMotion="user">`。

## 文案语气与无障碍

- 默认简体中文，客观直接、去技术黑话；内部 ID 仅开发者模式展示。
- 状态文案唯一来源 `web/src/copy/status.ts`；`StatusBadge` 缺失状态（`undefined`）直接返回 `null`，不拿「进行中」兜底（`web/src/ui/StatusBadge.tsx`）。
- 按钮用清晰动词；悬停提示经 `clipHint()`（`web/src/components/Tooltip.tsx`）截断至 200 字以内；空态与骨架说明加载内容并给直达修复动作。
- **禁止单独用颜色区分状态**（徽标保留圆点 + 文本）；保留 `focus-visible` 焦点环；退场遮罩须 `pointer-events: none`；凭据框一律用 `web/src/components/SecretInput.tsx`（业务组件禁止裸写 `type="password"`，登录/改密除外，`test/repo-invariants.test.ts` 守卫）。

## 跨组件约束

- 复用 `web/src/ui/` 与 `web/src/components/` 原语，不造第二套按钮/徽标/弹窗/提示/凭据框（排查见 `docs/primitives.md`）。
- 压在半透明品牌底（`--accent-brand-soft` 或 `color-mix`）上的**普通文本**用 `text-[var(--text-primary)]`，不用 `--accent-brand-fill`（叠侧栏底时部分浅色主题不足 AA）；下载胶囊静置前景例外，徽标保持 `--accent-brand-fill` + `--accent-brand-fg`。
- 侧栏内的 ring 用 `ring-[var(--bg-sidebar,var(--bg-surface))]`，避免浅色主题出现表面色描边晕。
- `.prose` 下 `CodeBlock` 自带 `data-code-block`，避免与 `.prose > pre` 叠加双层边框。
- 高频流式状态不塞回消息列表树。

## Do's and Don'ts

- **Do** 复用原语与语义变量；新控件/卡片显式使用 `rounded-[var(--radius-sm|md|lg|xl)]`。
- **Do** 品牌实心按钮用 `--accent-brand-fill` + `--accent-brand-fg`，危险按钮用 `--danger-fill` + `text-white`。
- **Do** 双模式与 `iconPack` 保证 AA（`>= 4.5:1`）及非文本 `>= 3:1`；主题 CSS 限定 `[data-theme-preset="<id>"]`。
- **Do** 遵守 `prefers-reduced-motion: reduce` 与安全区叠加规则。
- **Don't** 裸写 `bg-[#...]` 或把非状态语义 Tailwind 色板当不可覆盖底色/边框。
- **Don't** 单独用颜色区分状态，或在业务表单另写 `type="password"` 替代 `SecretInput`。
- **Don't** 用 JS 视口判断切结构、覆写整段 `box-shadow` 盖掉焦点环、给静态装饰加 `animate-pulse`、或把流式高频状态塞回消息列表树。
