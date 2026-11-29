---
version: alpha
name: Pi-bot Warm Neutral
description: >
  Pi-bot 多主题设计系统规范（默认主题 Warm Neutral「暖调纸墨」）：以暖调中性色为画布基底、翡翠绿为克制的品牌强调色，
  配合极简冷灰（cool-slate）、深海靛蓝（ocean-indigo）、松烟鼠尾（botanical-sage）四套浅/深协调预设，
  适配桌面三栏工作台与移动端安全区的聊天、任务编排与设置界面。
---

# Pi-bot Design System (Multi-Theme & Warm Neutral Default)

## Overview

Pi-bot 是一个面向个人与多智能体协作的对话式工作台（`React 18` + `Tailwind CSS v3` + `Radix UI` 无头原语 + `web/src/ui/` 自建基础组件）。界面默认视觉定位为 **Warm Neutral（暖调纸墨 / `warm-neutral`）**，并在同一语义 Token 体系上提供多套内置浅/深双模式主题预设：

- **克制、低眩光的阅读底座**：默认预设 `warm-neutral` 舍弃冷峻的纯白与纯黑，采用暖米灰（`#f5f3ee` / `#fcfbf8`）与暖炭黑（`#111110` / `#181816`）分层承托长对话流与密集任务信息。
- **信息分层优先**：左侧智能体导航、中间流式对话与卡片时间线、右侧可调宽工作台通过圆角浮层卡片与微弱发丝边框分隔，减少厚重阴影与视觉噪音。
- **单一品牌交互色**：以 `--accent-brand`（图标/边框/轻强调）与 `--accent-brand-fill`（实心主按钮，确保 WCAG AA `>= 4.5:1`）聚焦主动作与激活态；状态反馈严格区分运行（`sky`）、完成（`emerald`）、警告/等待（`amber`）与错误/未读（`rose`）。
- **多主题预设架构**：通过 `localStorage` 键 `pibot:theme-preset` 持久化当前风格，并将 `data-theme-preset` 属性写入 `<html>` 根节点（支持 `warm-neutral`、`cool-slate`、`ocean-indigo`、`botanical-sage`），由 `@web/index.html` 首屏防闪烁脚本、`@web/src/lib/theme.ts`、`@web/src/index.css`、设置面板 `ThemePresetPicker` 与 `Cmd+K` 命令面板共同驱动。

## Colors

色彩体系分为两层：
1. **语义化 CSS 变量层**（定义于 `@web/src/index.css`、映射至 `@web/tailwind.config.js` 并同步到沙盒微件 `@web/src/lib/sandboxedIframe.ts`）：按 `data-theme-preset` × `.dark` 切换画布/表面层级、文本墨水层级、品牌描边与实心填充色、危险操作填充色、气泡、提示框与滚动条样式。
2. **功能语义色与固定暗色域**：状态徽标、错误告警与代码块（`#191816`）在浅/深主题下分别保证清晰辨识；Bot 头像采用 10 色高饱和调色板（`@web/src/lib/botIcons.ts`）。

> **说明（命名与半透明色合成）：**
> 1. 为同时兼容 `@google/design.md` 的 `lint` 与 `export --format css-tailwind`（v0.4.0 要求扁平标识符，不支持嵌套分组路径中的 `.`），下方 YAML 记录默认预设 `warm-neutral` 的颜色 Token，使用 `light-*` / `dark-*` 扁平命名。
> 2. `contrast-ratio` 规则会将颜色转为不透明 Hex 后计算对比度，因此下方为 `brand-soft-surface` 与 `status-*-bg` 记录了压在 `--bg-surface` 上的实际合成色值（对应源码中的 `*/10` / `*/15` 与 `rgba(...)`），原始半透明 CSS 变量定义列于下方对照表。

```yaml
colors:
  primary: "#047857"
  on-primary: "#ffffff"
  secondary: "#57534e"
  on-secondary: "#fcfbf8"
  tertiary: "#10b981"
  on-tertiary: "#051b11"
  background: "#f5f3ee"
  code-surface: "#191816"
  code-header: "#22201d"
  code-text: "#e7e5e4"
  code-muted: "#a8a29e"
  light-canvas: "#f5f3ee"
  light-surface: "#fcfbf8"
  light-surface-2: "#efece6"
  light-elevated: "#ffffff"
  light-user-bubble: "#e3f2eb"
  light-text-primary: "#181715"
  light-text-secondary: "#57534e"
  light-text-muted: "#736d65"
  light-brand: "#059669"
  light-brand-fill: "#047857"
  light-brand-fg: "#ffffff"
  light-brand-soft-surface: "#e1f0e8"
  light-tooltip-bg: "#1f1e1b"
  light-tooltip-fg: "#f5f3ee"
  light-danger: "#e11d48"
  light-danger-hover: "#be123c"
  light-danger-fg: "#ffffff"
  light-danger-text: "#be123c"
  light-status-running-bg: "#e4f2f7"
  light-info-text: "#0369a1"
  light-status-completed-bg: "#e4f4ec"
  light-success-text: "#047857"
  light-status-failed-bg: "#fbe8e9"
  light-status-timeout-bg: "#fbf2e0"
  light-warning-text: "#b45309"
  light-guide-amber-bg: "#fffbeb"
  light-guide-amber-text: "#78350f"
  dark-canvas: "#111110"
  dark-surface: "#181816"
  dark-surface-2: "#21201d"
  dark-elevated: "#252421"
  dark-user-bubble: "#162e24"
  dark-text-primary: "#f2f0ec"
  dark-text-secondary: "#b5b0a8"
  dark-text-muted: "#8d877f"
  dark-brand: "#10b981"
  dark-brand-fill: "#10b981"
  dark-brand-fg: "#051b11"
  dark-brand-soft-surface: "#173026"
  dark-tooltip-bg: "#2a2925"
  dark-tooltip-fg: "#f5f3ee"
  dark-danger: "#e11d48"
  dark-danger-hover: "#be123c"
  dark-danger-fg: "#ffffff"
  dark-danger-text: "#fda4af"
  dark-status-running-bg: "#172d36"
  dark-info-text: "#7dd3fc"
  dark-status-completed-bg: "#173026"
  dark-success-text: "#6ee7b7"
  dark-status-failed-bg: "#391e21"
  dark-status-timeout-bg: "#392c14"
  dark-warning-text: "#fcd34d"
  dark-guide-amber-bg: "#451a03"
  dark-guide-amber-text: "#fef3c7"
```

### CSS 变量与交互叠加层对照（默认主题 `warm-neutral`）

| CSS 变量 / Tailwind 表达 | 浅色模式值（`:root`） | 深色模式值（`.dark`） | 用途 |
| --- | --- | --- | --- |
| `--bg-canvas` | `#f5f3ee` | `#111110` | 全局底层画布、移动端状态栏 `theme-color` |
| `--bg-surface` | `#fcfbf8` | `#181816` | 侧边栏卡片、主聊天区背景 |
| `--bg-surface-2` | `#efece6` | `#21201d` | 次级按钮底色、标签槽位、表头、行内代码底色 |
| `--bg-elevated` | `#ffffff` | `#252421` | 弹窗、输入框、工作卡、检查器卡片、选中侧栏行 |
| `--bg-subtle` | `rgba(24, 23, 21, 0.05)` | `rgba(242, 240, 236, 0.07)` | 轻量衬底、分组与徽标微弱底色 |
| `--bg-user-bubble` | `#e3f2eb` | `#162e24` | 用户发送消息气泡背景 |
| `--border-user-bubble` | `rgba(5, 150, 105, 0.22)` | `rgba(16, 185, 129, 0.26)` | 用户消息气泡与胶囊描边 |
| `--text-user-bubble` | `#181715` | `#f2f0ec` | 用户消息气泡前景色 |
| `--bg-hover` | `rgba(24, 23, 21, 0.045)` | `rgba(242, 240, 236, 0.06)` | 列表项与幽灵按钮 Hover 叠加 |
| `--bg-active` | `rgba(24, 23, 21, 0.08)` | `rgba(242, 240, 236, 0.11)` | 按压与设置页侧栏当前项底色 |
| `--border-subtle` | `rgba(24, 23, 21, 0.085)` | `rgba(242, 240, 236, 0.09)` | 常规分割线、卡片与栏位发丝边框 |
| `--border-strong` | `rgba(24, 23, 21, 0.17)` | `rgba(242, 240, 236, 0.18)` | 描边按钮、聚焦边框、键盘按键边框 |
| `--text-primary` | `#181715` | `#f2f0ec` | 主标题、正文、输入框文本 |
| `--text-secondary` | `#57534e` | `#b5b0a8` | 次要文案、未选中导航、按钮常规文字 |
| `--text-muted` | `#736d65` | `#8d877f` | 时间戳、占位符、辅助说明（压 `--bg-surface` / `--bg-canvas` 满足 AA `>= 4.5:1`；压 `--bg-surface-2` 时 `warm-neutral` 浅色为 `4.34:1`，只用于这类非正文辅助信息） |
| `--accent-brand` | `#059669` | `#10b981` | 品牌强调色（图标、激活线、进度条、链接） |
| `--accent-brand-fill` | `#047857` | `#10b981` | 实心主动作按钮填充底色（Tailwind `bg-brand-fill`） |
| `--accent-brand-fg` | `#ffffff` | `#051b11` | 品牌填充上的前景色 |
| `--accent-brand-soft` | `rgba(5, 150, 105, 0.11)` | `rgba(16, 185, 129, 0.15)` | 轻强调胶囊底色、激活微光圈、拖拽上传提示层 |
| `--danger-fill` | `#e11d48` | `#e11d48` | 危险按钮实心填充（与 `#ffffff` 对比度 `4.70:1`） |
| `--danger-fill-hover` | `#be123c` | `#be123c` | 危险按钮悬停填充（与 `#ffffff` 对比度 `6.29:1`；`Button` 的 `danger` 变体悬停即用它） |
| `--bg-tooltip` / `--text-tooltip` | `#1f1e1b` / `#f5f3ee` | `#2a2925` / `#f5f3ee` | 全局 `Hint` 悬浮提示底色与文字色 |
| `--scrollbar-thumb` / `-hover` | `rgba(24, 23, 21, 0.14)` / `0.28` | `rgba(242, 240, 236, 0.16)` / `0.28` | 自定义细滚动条滑块及悬停态 |
| `StatusBadge` 胶囊底色 | `bg-{sky,emerald,rose,amber}-500/10` | `dark:bg-{sky,emerald,rose,amber}-500/15` | 工作状态徽标浅底（叠加于表面色之上） |

### 多主题预设体系（Multi-Theme Presets）

应用通过 `data-theme-preset`（`<html data-theme-preset="...">`）与 `.dark` 组合选择器切换整套主题变量；本地持久化键为 `pibot:theme-preset`（外观明暗键为 `pibot:theme`），默认值 `DEFAULT_THEME_PRESET = 'warm-neutral'`。

| 预设 ID（`ThemePresetId`） | 中文名称 | 浅色画布 / 表面 / 强调 / 实心填充 / 气泡 | 深色画布 / 表面 / 强调 / 实心填充 / 气泡 | 定位说明 |
| --- | --- | --- | --- | --- |
| `warm-neutral`（默认） | 暖调纸墨 | `#f5f3ee` / `#fcfbf8` / `#059669` / `#047857` / `#e3f2eb` | `#111110` / `#181816` / `#10b981` / `#10b981` / `#162e24` | 暖米灰纸感画布与克制翡翠绿强调 |
| `cool-slate` | 极简冷灰 | `#f1f5f9` / `#ffffff` / `#2563eb` / `#1d4ed8` / `#e0ecff` | `#0b0f14` / `#12171f` / `#60a5fa` / `#60a5fa` / `#172740` | 冷峻利落的石板灰层阶与钴蓝主色 |
| `ocean-indigo` | 深海靛蓝 | `#eef2f9` / `#f8faff` / `#4f46e5` / `#4338ca` / `#e2e7ff` | `#090d1a` / `#101629` / `#818cf8` / `#939dfd` / `#1b254b` | 澄净冰蓝浅底与深邃夜海靛蓝配色 |
| `botanical-sage` | 松烟鼠尾 | `#eff3ef` / `#f8faf7` / `#2f7d5c` / `#276a4d` / `#dcebe0` | `#0d1310` / `#141c18` / `#5ec28f` / `#5ec28f` / `#193025` | 松烟青灰与鼠尾草绿的静谧自然色调 |

- **持久化与首屏防闪烁**：`@web/index.html` 内联脚本在首帧渲染前同时读取 `pibot:theme` 与 `pibot:theme-preset`，设置 `html.classList`（`dark`）、`data-theme`、`data-theme-preset` 与 `<meta name="theme-color">`；`@web/src/lib/theme.ts` 提供 `useThemeMode()` 与 `useThemePreset()`（均基于 `useSyncExternalStore` 实现跨组件与跨标签页同步及 SSR 安全回退）。
- **用户切换入口**：设置 → 通用（`@web/src/features/settings/modal/GeneralTab.tsx`）提供 `ThemeSwitcher` + `ThemePresetPicker` 色卡网格；全局 `Cmd+K` 命令面板（`@web/src/shell/CommandPalette.tsx`）支持直接检索并切换「主题风格：*」。
- **Tailwind / Radix HSL 桥接变量**：`--background`、`--foreground`、`--card`、`--popover`、`--primary`、`--secondary`、`--muted`、`--accent`、`--destructive`、`--border`、`--input`、`--ring` 在 `@web/src/index.css` 中随各预设浅/深规则同步覆盖。
- **沙盒微件同步列表**：`SYNCED_THEME_CSS_VARS`（`@web/src/lib/sandboxedIframe.ts`）会在主题明暗或风格变化时将 17 个核心 CSS 变量（含 `--accent-brand-fill`）推送至扩展 iframe；`SandboxedIframeBlock` 的 `MutationObserver` 同时监听 `class`、`data-theme`、`data-theme-preset` 与 `style`。
- **WCAG AA 对比度门禁（已全预设修复并通过 `design:lint`）**：
  - `button-primary`（`warm-neutral` 浅色）：`--accent-brand-fg`（`#ffffff`）on `--accent-brand-fill`（`#047857`）= `5.48:1`（取代原 `#059669` 的 `3.77:1`）；深色 `#051b11` on `#10b981` = `7.07:1`。
  - `button-danger` / `button-danger-dark`：浅深两色统一使用 `--danger-fill`（`#e11d48`）+ `#ffffff` = `4.70:1`（取代原深色 `dark:bg-rose-500` 的 `3.67:1`）。
  - `caption-muted` / `--text-muted`：`warm-neutral` 浅色 `#736d65` on `#fcfbf8` = `4.94:1`（on `#f5f3ee` = `4.61:1`），深色 `#8d877f` on `#181816` = `5.00:1`（on `#111110` = `5.31:1`）；压 `--bg-surface-2` 时 `warm-neutral` 浅色为 `4.34:1`（8 个浅/深组合里唯一低于 4.5 的一处，只用于时间戳、占位符这类非正文辅助信息），其余组合 `>= 4.58:1`。
  - `--accent-brand` 只作图标、激活线、进度条与边框用色，不当正文或按钮文字：它压画布时 `warm-neutral` 浅色 `3.40:1`、`botanical-sage` 浅色 `4.45:1`（其余 6 个组合 `>= 4.72:1`）。要可读文字请用 `--accent-brand-fill` 或 `--text-*`。
  - 因此「满足 WCAG AA `>= 4.5:1`」的准确范围是：正文与次级文字（`--text-primary` / `--text-secondary`）、`--text-muted` 压 `--bg-surface` 与 `--bg-canvas`、实心主按钮（`--accent-brand-fill` + `--accent-brand-fg`）、危险按钮（`--danger-fill` / `--danger-fill-hover` + `#ffffff`）；`--text-muted` 压 `--bg-surface-2`、以及把 `--accent-brand` 当文字用的场景不在其中。

## Typography

全局采用系统原生无衬线字体族保证中英文混排清晰度与零字体加载延迟；代码、键盘快捷键与数值指标采用等宽字体并配合 `tabular-nums` 防抖动。`body` 启用 OpenType 上下文特性 `font-feature-settings: "cv02", "cv03", "cv04", "cv11"`。

```yaml
typography:
  headline-md:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif
    fontSize: 15px
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: -0.015em
  headline-sm:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif
    fontSize: 14px
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: -0.015em
  title-compact:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif
    fontSize: 13px
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: -0.01em
  body-lg:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif
    fontSize: 14.5px
    fontWeight: 400
    lineHeight: 1.65
  body-md:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.6
  body-sm:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.45
  label-md:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif
    fontSize: 12px
    fontWeight: 500
    lineHeight: 1.4
  label-sm:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif
    fontSize: 11px
    fontWeight: 500
    lineHeight: 1.4
  label-xs:
    fontFamily: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif
    fontSize: 10px
    fontWeight: 500
    lineHeight: 1
  code-block:
    fontFamily: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace
    fontSize: 12.5px
    fontWeight: 400
    lineHeight: 1.55
  code-sm:
    fontFamily: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace
    fontSize: 11px
    fontWeight: 400
    lineHeight: 1.55
  kbd:
    fontFamily: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace
    fontSize: 10px
    fontWeight: 500
    lineHeight: 1
```

### 平台排版守则

- **表单控件统一字号**：桌面与 Android 下 `input`、`textarea`、`select` 统一为 `13px`，`placeholder` 为 `12px`；仅在 iOS 触摸环境（`@supports (-webkit-touch-callout: none)`）将表单输入提升到 `16px !important` 以阻止 Safari 聚焦放大。
- **数字对齐**：未读角标、轮次计数、上下文容量、耗时与时间戳统一附加 `tabular-nums`。
- **Markdown 正文（`.prose`）**：标题 `font-weight: 600`、`letter-spacing: -0.015em`；行内代码采用 `0.875em` 与 `--bg-surface-2` 胶囊底色。

## Layout

整体采用 `100dvh` 视口锁定的三栏自适应壳层（`@web/src/app/App.tsx`），在桌面端呈现为铺于 `--bg-canvas` 上的圆角表面面板；移动端通过抽屉（`Sheet` / 滑动侧栏）与 `env(safe-area-inset-*)` 安全区适配全屏操作。

```yaml
spacing:
  2xs: 2px
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 20px
  2xl: 24px
  3xl: 32px
  gutter-desktop: 40px
  sidebar-width: 258px
  sidebar-collapsed: 68px
  sidebar-mobile: 272px
  inspector-default: 360px
  inspector-min: 320px
  inspector-max: 520px
  header-height: 48px
  chat-max-width: 780px
  prose-max-width: 760px
  bubble-max-width: 600px
  work-card-max-width: 576px
  settings-rail-width: 224px
```

### 响应式与断点策略

- **纯 CSS 响应式收纳**：顶部工具栏次要控件通过 `hidden sm:flex` 收纳进右侧「更多」菜单（`@web/src/features/chat/area/ChatHeaderMoreMenu.tsx`），禁止在组件内读取 `window.innerWidth` 或 `matchMedia` 切换结构，确保 SSR 与首帧零布局抖动。
- **安全区叠加**：使用 `.pt-safe` / `.pb-safe` / `.pl-safe` / `.pr-safe`；若元素已有上下 `padding`，必须用 `calc(<base> + env(safe-area-inset-*, 0px))` 显式相加，避免覆盖掉基础留白。
- **容器查询**：扩展运行指标网格（`.runtime-metrics-grid`）在右侧窄抽屉与宽工作台间通过 `@container runtime-metrics` 自适应 `1 -> 2 -> 3` 列。

## Elevation & Depth

界面采用「发丝边框为主、轻柔暖调阴影为辅」的层次体系，不依靠强对比纯黑投影：

- **浅色模式阴影**：
  - `--shadow-xs`: `0 1px 2px rgba(24, 23, 21, 0.04)`（按钮、选中态侧栏项、工具卡片）
  - `--shadow-sm`: `0 1px 3px rgba(24, 23, 21, 0.06), 0 1px 2px rgba(24, 23, 21, 0.04)`（输入框静止态、Elevated 卡片）
  - `--shadow-md`: `0 8px 24px -4px rgba(24, 23, 21, 0.08), 0 2px 6px rgba(24, 23, 21, 0.04)`（输入框聚焦态、Tooltip、回到底部悬浮胶囊）
  - `--shadow-lg`: `0 20px 48px -12px rgba(24, 23, 21, 0.16), 0 4px 12px rgba(24, 23, 21, 0.06)`（模态弹窗、移动端抽屉）
- **深色模式阴影**：改用阶梯式暖炭色亮度区分层级（`#111110` → `#181816` → `#21201d` → `#252421`），同时将阴影不透明度加深至 `0.25–0.65` 以维持浮层分离感。
- **毛玻璃与遮罩**：顶部聊天栏采用 `bg-[var(--bg-surface)]/85 backdrop-blur-md`；弹窗遮罩统一使用 `bg-black/45 backdrop-blur-xs`（或轻量抽屉 `bg-black/40 backdrop-blur-xs`）。

## Shapes

圆角尺度遵循「外大内小」的嵌套原则，使用统一 CSS 圆角 Token，除状态点、切换开关、发送按钮与徽标胶囊使用全圆角外，其余容器避免尖锐直角。

```yaml
rounded:
  xs: 6px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 20px
  full: 9999px
```

### 形状规则

- **Token 对应关系**：`--radius-xs: 0.375rem`（`6px`）、`--radius-sm: 0.5rem`（`8px`）、`--radius-md: 0.75rem`（`12px`）、`--radius-lg: 1rem`（`16px`）、`--radius-xl: 1.25rem`（`20px`）、`--radius-pill: 9999px`。
- **智能体头像（Squircle）**：所有 Bot 统一采用圆角方形容器（`xs: 5px`、`sm: 6px`、`md: 8px`、`lg: 12px`、`xl: 16px`），只通过图标与背景色区分职能，不做圆形/方形混用。
- **用户消息气泡**：左下/左上/右下使用 `--radius-xl`（`20px`），右上角收紧为 `--radius-xs`（`6px`），形成清晰的右对齐对话方向感。
- **工作卡与代码块**：外框使用 `rounded-2xl`（`16px`）或 `--radius-lg`，工作卡左侧附加 `3px` 状态色强调条。

## Motion & Micro-interaction

动效追求干脆利落、无拖尾弹跳，所有入场曲线统一收口为 `cubic-bezier(0.16, 1, 0.3, 1)`，并全面尊重系统减弱动态效果偏好。

| 动效 Token | 时长 | 延迟 | 缓动曲线 | 适用场景 |
| --- | --- | --- | --- | --- |
| `fade-in` | `160ms` | `0ms` | `cubic-bezier(0.16, 1, 0.3, 1)` | 遮罩层、浮层淡入（`.animate-in.fade-in`） |
| `dialog-enter` | `180ms` | `0ms` | `cubic-bezier(0.16, 1, 0.3, 1)` | 居中弹窗缩放淡入（`scale: 0.985 -> 1`） |
| `sheet-enter` | `200ms` | `0ms` | `cubic-bezier(0.16, 1, 0.3, 1)` | 左右/底部抽屉滑入（`10–12px -> 0`） |
| `sidebar-collapse` | `200ms` | `0ms` | `ease-out` | 桌面端侧边栏收起与移动端滑出 |
| `tooltip-open` | `150ms` | `120ms` | `cubic-bezier(0.16, 1, 0.3, 1)` | 全局 `Hint` 悬停提示（连续滑过跳过延迟 `300ms`） |

- **状态动画边界**：仅「正在运行/等待审批」类实时状态点允许 `animate-pulse`；呼吸灯或脉冲动画不得用于静态装饰。
- **可访问性降级**：`@media (prefers-reduced-motion: reduce)` 将 `.animate-in`、`.fade-in`、`.animate-dialog-in`、`.animate-sheet-*` 时长统一压为 `1ms !important`。

## Voice & Content Strategy

- **默认语言与语气**：全站界面使用**简体中文**，语气客观、直接、去技术黑话；面向用户只展示业务语义名称与状态，内部 ID（如 `#taskId`）仅在开启开发者模式时呈现。
- **状态文案单一来源**：工作状态文案统一来自 `@web/src/copy/status.ts`，缺失状态时直接不渲染徽标（不拿「进行中」兜底）。
- **按钮与提示文案**：采用清晰动词短语（「发送」「停止生成」「加入排队」「继续交代」「重试」「打开详情」）；长文本提示通过 `clipHint()` 截断至 200 字以内。
- **占位与空状态**：空列表与加载骨架明确说明正在加载的内容（「正在加载工作台…」「还没有可用的模型」），并提供直达修复动作（「去设置」「重新连接」）。

## Components

基础原语集中在 `web/src/ui/` 与 `web/src/components/`，以下列出核心组件及其默认主题（`warm-neutral`）在浅/深模式下的规范 Token 映射：

- **Buttons** → `@web/src/ui/Button.tsx` — `button-primary` / `button-secondary` / `button-outline` / `button-ghost` / `button-danger`（支持 `xs` `28px` / `sm` `32px` / `md` `36px` / `icon` `32x32`）
- **Dialogs & Sheets** → `@web/src/ui/DialogShell.tsx`、`@web/src/ui/Sheet.tsx` — 基于 `@radix-ui/react-dialog`（模态）与轻量 SSR 安全抽屉（侧滑/底抽屉）
- **Status & Badges** → `@web/src/ui/StatusBadge.tsx` — 圆点 + 中文文案胶囊，支持 `queued` / `running` / `completed` / `failed` / `cancelled` / `timeout`
- **Controls & Surfaces** → `@web/src/ui/SegmentedControl.tsx`、`@web/src/ui/Surface.tsx`、`@web/src/ui/ThemeSwitcher.tsx`（含 `ThemeSwitcher` 与 `ThemePresetPicker`）、`@web/src/ui/Kbd.tsx`
- **Tooltips & Inputs** → `@web/src/components/Tooltip.tsx`、`@web/src/components/SecretInput.tsx`、`@web/src/components/BotAvatarIcon.tsx`
- **Chat & Board** → `@web/src/features/chat/entry/MessageBubbleRow.tsx`、`@web/src/features/chat/MessageRenderer.tsx`、`@web/src/features/chat/Composer.tsx`、`@web/src/features/board/WorkCard.tsx`

```yaml
components:
  app-canvas:
    backgroundColor: "{colors.light-canvas}"
    textColor: "{colors.light-text-primary}"
    typography: "{typography.body-md}"
  app-canvas-dark:
    backgroundColor: "{colors.dark-canvas}"
    textColor: "{colors.dark-text-primary}"
    typography: "{typography.body-md}"
  button-primary:
    backgroundColor: "{colors.light-brand-fill}"
    textColor: "{colors.light-brand-fg}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    height: 32px
  button-primary-dark:
    backgroundColor: "{colors.dark-brand-fill}"
    textColor: "{colors.dark-brand-fg}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    height: 32px
  button-secondary:
    backgroundColor: "{colors.light-surface-2}"
    textColor: "{colors.light-text-primary}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    height: 32px
  button-secondary-dark:
    backgroundColor: "{colors.dark-surface-2}"
    textColor: "{colors.dark-text-primary}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    height: 32px
  button-outline:
    backgroundColor: "{colors.light-surface}"
    textColor: "{colors.light-text-primary}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    height: 32px
  button-outline-dark:
    backgroundColor: "{colors.dark-surface}"
    textColor: "{colors.dark-text-primary}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    height: 32px
  button-ghost:
    backgroundColor: "{colors.light-surface}"
    textColor: "{colors.light-text-secondary}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    height: 32px
  button-ghost-dark:
    backgroundColor: "{colors.dark-surface}"
    textColor: "{colors.dark-text-secondary}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    height: 32px
  button-danger:
    backgroundColor: "{colors.light-danger}"
    textColor: "{colors.light-danger-fg}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    height: 32px
  button-danger-dark:
    backgroundColor: "{colors.dark-danger}"
    textColor: "{colors.dark-danger-fg}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    height: 32px
  button-danger-hover:
    backgroundColor: "{colors.light-danger-hover}"
    textColor: "{colors.light-danger-fg}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    height: 32px
  button-danger-hover-dark:
    backgroundColor: "{colors.dark-danger-hover}"
    textColor: "{colors.dark-danger-fg}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    height: 32px
  progress-bar:
    backgroundColor: "{colors.light-brand}"
    rounded: "{rounded.full}"
    height: 6px
  progress-bar-dark:
    backgroundColor: "{colors.dark-brand}"
    rounded: "{rounded.full}"
    height: 6px
  caption-muted:
    backgroundColor: "{colors.light-surface}"
    textColor: "{colors.light-text-muted}"
    typography: "{typography.label-sm}"
  caption-muted-dark:
    backgroundColor: "{colors.dark-surface}"
    textColor: "{colors.dark-text-muted}"
    typography: "{typography.label-sm}"
  attachment-download-pill:
    backgroundColor: "{colors.light-brand-soft-surface}"
    textColor: "{colors.light-success-text}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.sm}"
  attachment-download-pill-dark:
    backgroundColor: "{colors.dark-brand-soft-surface}"
    textColor: "{colors.dark-success-text}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.sm}"
  user-bubble:
    backgroundColor: "{colors.light-user-bubble}"
    textColor: "{colors.light-text-primary}"
    typography: "{typography.body-md}"
    rounded: "{rounded.xl}"
  user-bubble-dark:
    backgroundColor: "{colors.dark-user-bubble}"
    textColor: "{colors.dark-text-primary}"
    typography: "{typography.body-md}"
    rounded: "{rounded.xl}"
  assistant-surface:
    backgroundColor: "{colors.light-surface}"
    textColor: "{colors.light-text-primary}"
    typography: "{typography.body-lg}"
    rounded: "{rounded.xl}"
  assistant-surface-dark:
    backgroundColor: "{colors.dark-surface}"
    textColor: "{colors.dark-text-primary}"
    typography: "{typography.body-lg}"
    rounded: "{rounded.xl}"
  card-elevated:
    backgroundColor: "{colors.light-elevated}"
    textColor: "{colors.light-text-primary}"
    typography: "{typography.body-sm}"
    rounded: "{rounded.lg}"
    padding: 12px
  card-elevated-dark:
    backgroundColor: "{colors.dark-elevated}"
    textColor: "{colors.dark-text-primary}"
    typography: "{typography.body-sm}"
    rounded: "{rounded.lg}"
    padding: 12px
  code-block:
    backgroundColor: "{colors.code-surface}"
    textColor: "{colors.code-text}"
    typography: "{typography.code-block}"
    rounded: "{rounded.lg}"
    padding: 14px
  code-block-header:
    backgroundColor: "{colors.code-header}"
    textColor: "{colors.code-muted}"
    typography: "{typography.code-sm}"
  tooltip:
    backgroundColor: "{colors.light-tooltip-bg}"
    textColor: "{colors.light-tooltip-fg}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.sm}"
  tooltip-dark:
    backgroundColor: "{colors.dark-tooltip-bg}"
    textColor: "{colors.dark-tooltip-fg}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.sm}"
  status-running:
    backgroundColor: "{colors.light-status-running-bg}"
    textColor: "{colors.light-info-text}"
    typography: "{typography.label-xs}"
    rounded: "{rounded.full}"
  status-running-dark:
    backgroundColor: "{colors.dark-status-running-bg}"
    textColor: "{colors.dark-info-text}"
    typography: "{typography.label-xs}"
    rounded: "{rounded.full}"
  status-completed:
    backgroundColor: "{colors.light-status-completed-bg}"
    textColor: "{colors.light-success-text}"
    typography: "{typography.label-xs}"
    rounded: "{rounded.full}"
  status-completed-dark:
    backgroundColor: "{colors.dark-status-completed-bg}"
    textColor: "{colors.dark-success-text}"
    typography: "{typography.label-xs}"
    rounded: "{rounded.full}"
  status-failed:
    backgroundColor: "{colors.light-status-failed-bg}"
    textColor: "{colors.light-danger-text}"
    typography: "{typography.label-xs}"
    rounded: "{rounded.full}"
  status-failed-dark:
    backgroundColor: "{colors.dark-status-failed-bg}"
    textColor: "{colors.dark-danger-text}"
    typography: "{typography.label-xs}"
    rounded: "{rounded.full}"
  status-timeout:
    backgroundColor: "{colors.light-status-timeout-bg}"
    textColor: "{colors.light-warning-text}"
    typography: "{typography.label-xs}"
    rounded: "{rounded.full}"
  status-timeout-dark:
    backgroundColor: "{colors.dark-status-timeout-bg}"
    textColor: "{colors.dark-warning-text}"
    typography: "{typography.label-xs}"
    rounded: "{rounded.full}"
  guide-banner:
    backgroundColor: "{colors.light-guide-amber-bg}"
    textColor: "{colors.light-guide-amber-text}"
    typography: "{typography.label-md}"
    rounded: "{rounded.lg}"
  guide-banner-dark:
    backgroundColor: "{colors.dark-guide-amber-bg}"
    textColor: "{colors.dark-guide-amber-text}"
    typography: "{typography.label-md}"
    rounded: "{rounded.lg}"
```

## Do's and Don'ts

- **Do** 优先复用 `web/src/ui/` 原语（`Button`、`DialogShell`、`Sheet`、`SegmentedControl`、`StatusBadge`、`Surface`、`ThemePresetPicker`）和 CSS 变量 Token，不要在业务组件里散落裸写的 `bg-[#...]` 或重复状态样式。
- **Do** 实心品牌按钮统一使用 `bg-[var(--accent-brand-fill,var(--accent-brand))]` + `text-[var(--accent-brand-fg)]`，实心危险按钮统一使用 `bg-[var(--danger-fill,#e11d48)]` + `text-white`、悬停用 `hover:bg-[var(--danger-fill-hover,#be123c)]`，确保所有内置主题在浅/深模式下均满足 WCAG AA（`>= 4.5:1`）；图标、边框、细进度条与链接继续使用 `--accent-brand`。
- **Do** 新增主题预设时同步维护 `@web/src/index.css`（`:root[data-theme-preset=...]` 与 `.dark` 规则）、`@web/src/lib/theme.ts`（`THEME_PRESETS` 与 `themeColorLight` / `themeColorDark`）、`@web/index.html`（首屏防闪烁映射）与 `@web/src/lib/sandboxedIframe.ts`（`SYNCED_THEME_CSS_VARS`），确保宿主页面、浏览器顶栏与沙盒微件一致切换。
- **Don't** 把纯 Tailwind 色板（如硬编码 `emerald-500`、`rose-500`、`#111110`）当作不可覆盖的实心底色散落各处；非状态语义区域（进度条、选中话题、拖拽上传层、Tooltip）应优先消费 `--accent-brand*`、`--bg-tooltip` 与 `--bg-canvas`。
- **Don't** 单独用颜色区分状态；状态徽标必须保留圆点 + 文本标签，凭据输入框必须使用 `@web/src/components/SecretInput.tsx`。
- **Don't** 用 JS 视口判断替代 CSS 断点，也不把流式高频状态塞回消息列表树。
