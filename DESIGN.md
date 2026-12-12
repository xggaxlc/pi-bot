---
version: alpha
name: Pi-bot Warm Neutral
description: >
  Pi-bot 多主题设计系统规范（默认主题 Warm Neutral「暖调纸墨」）：以暖调中性色为画布基底、翡翠绿为克制的品牌强调色，
  配合极简纯白（cool-slate）、深海蔚蓝（ocean-indigo）、暮光紫韵（plum-violet）、轻盈叙事（air-editorial）五套浅/深协调预设，
  统一驱动画布、侧边栏、主表面、代码块、圆角轮廓与主题包图标风格，适配桌面三栏工作台与移动端安全区的聊天、任务编排与设置界面。
---

# Pi-bot Design System (Multi-Theme & Warm Neutral Default)

## Overview

Pi-bot 是一个面向个人与多智能体协作的对话式工作台（`React 18` + `Tailwind CSS v3` + `Radix UI` 无头原语 + `web/src/ui/` 自建基础组件）。界面默认视觉定位为 **Warm Neutral（暖调纸墨 / `warm-neutral`）**，并在同一语义 Token 体系上提供五套在色相、表面层阶、边框阴影对比度、圆角锐度与图标包风格上鲜明区分的浅/深双模式主题预设：

- **克制、低眩光的阅读底座**：默认预设 `warm-neutral` 舍弃冷峻的纯白与纯黑，采用暖米灰（`#f5f3ee` / `#fcfbf8`）与暖炭黑（`#111110` / `#181816`）分层承托长对话流与密集任务信息；其余预设分别呈现类似 Antigravity 的纯净雪白与炭黑单色极简风（`cool-slate`）、深海蔚蓝（`ocean-indigo`）、暮光紫韵（`plum-violet`）以及空气感浅底配套双色调图标包的轻盈叙事风（`air-editorial`）。
- **信息分层优先**：左侧智能体导航（`--bg-sidebar`）、中间流式对话与卡片时间线（`--bg-surface`）、右侧可调宽工作台（`--bg-sidebar`）在桌面端通过 1px 发丝分割线与专属表面色阶齐边分栏（Flat Split-View Chrome），内部采用分割线分区而非多层盒子嵌套；代码块（`--bg-code`）与实体消息卡各自成层。
- **单一品牌交互色**：以 `--accent-brand`（图标/边框/轻强调）与 `--accent-brand-fill` / `--accent-brand-fg`（实心主按钮与胶囊交互，确保全预设 WCAG AA `>= 4.5:1`）聚焦主动作与激活态；状态反馈严格区分运行（`sky`）、完成（`emerald`）、警告/等待（`amber`）与错误/未读（`rose`）。
- **多主题预设架构**：通过 `localStorage` 键 `pibot:theme-preset` 持久化当前风格，并将 `data-theme-preset` 属性写入 `<html>` 根节点（支持 `warm-neutral`、`cool-slate`、`ocean-indigo`、`plum-violet`、`air-editorial`），由 `@web/index.html` 首屏防闪烁脚本、`@web/src/lib/theme.ts`、`@web/src/index.css`、设置面板 `ThemePresetPicker`（含迷你工作台双栏预览色卡 `data-theme-swatch`）与 `Cmd+K` 命令面板共同驱动。

## Colors

色彩体系分为两层：
1. **语义化 CSS 变量层**（定义于 `@web/src/index.css`、映射至 `@web/tailwind.config.js` 并同步到沙盒微件 `@web/src/lib/sandboxedIframe.ts`）：按 `data-theme-preset` × `.dark` 切换画布/侧边栏/表面/代码块层级、文本墨水层级、品牌描边与实心填充色、危险操作填充色、气泡、提示框、边框阴影、圆角与滚动条样式。
2. **功能语义色与主题化代码域**：状态徽标、错误告警（`--danger-fill`）在浅/深主题下分别保证清晰辨识；代码块与工具输出（`--bg-code` / `--bg-code-header` / `--text-code` / `--text-code-muted` / `--border-code`）随预设联动切换专属暗色域；Bot 头像采用 10 色高饱和调色板（`@web/src/lib/botIcons.ts`），双色调渲染时颜色一律混向主题墨色，10 色在浅/深底上的图标与描边都保持 >= 3:1（WCAG 1.4.11 非文本对比）。

> **说明（命名与半透明色合成）：**
> 1. 为同时兼容 `@google/design.md` 的 `lint` 与 `export --format css-tailwind`（v0.4.0 要求扁平标识符，不支持嵌套分组路径中的 `.`），下方 YAML 记录默认预设 `warm-neutral` 的颜色 Token，使用 `light-*` / `dark-*` 扁平命名。
> 2. `contrast-ratio` 规则会将颜色转为不透明 Hex 后计算对比度，因此下方为 `brand-soft-surface` 与 `status-*-bg` 记录了压在 `--bg-elevated` / `--bg-surface` 上的实际合成色值（对应源码中的 `*/10` / `*/15` 与 `rgba(...)`），原始半透明 CSS 变量定义列于下方对照表。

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
  light-sidebar: "#edeae2"
  light-surface: "#fcfbf8"
  light-surface-2: "#efece6"
  light-elevated: "#ffffff"
  light-user-bubble: "#e3f2eb"
  light-text-primary: "#181715"
  light-text-secondary: "#57534e"
  light-text-muted: "#6c665e"
  light-brand: "#059669"
  light-brand-fill: "#047857"
  light-brand-fg: "#ffffff"
  light-brand-soft-surface: "#e4f2eb"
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
  dark-sidebar: "#141311"
  dark-surface: "#181816"
  dark-surface-2: "#21201d"
  dark-elevated: "#252421"
  dark-user-bubble: "#162e24"
  dark-text-primary: "#f2f0ec"
  dark-text-secondary: "#b5b0a8"
  dark-text-muted: "#958f86"
  dark-brand: "#10b981"
  dark-brand-fill: "#10b981"
  dark-brand-fg: "#051b11"
  dark-brand-soft-surface: "#223a2f"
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
| `--bg-sidebar` | `#edeae2` | `#141311` | 左侧智能体导航栏、右侧任务工作台背景（Tailwind `bg-sidebar`） |
| `--bg-surface` | `#fcfbf8` | `#181816` | 主聊天区背景、基础卡片底面 |
| `--bg-surface-2` | `#efece6` | `#21201d` | 次级按钮底色、标签槽位、表头、行内代码底色 |
| `--bg-elevated` | `#ffffff` | `#252421` | 弹窗、输入框、工作卡、附件卡、检查器卡片、选中侧栏行 |
| `--bg-subtle` | `rgba(24, 23, 21, 0.05)` | `rgba(242, 240, 236, 0.07)` | 轻量衬底、分组与徽标微弱底色 |
| `--bg-user-bubble` | `#e3f2eb` | `#162e24` | 用户发送消息气泡背景 |
| `--border-user-bubble` | `rgba(5, 150, 105, 0.22)` | `rgba(16, 185, 129, 0.26)` | 用户消息气泡与胶囊描边 |
| `--text-user-bubble` | `#181715` | `#f2f0ec` | 用户消息气泡前景色 |
| `--bg-hover` | `rgba(24, 23, 21, 0.045)` | `rgba(242, 240, 236, 0.06)` | 列表项与幽灵按钮 Hover 叠加 |
| `--bg-active` | `rgba(24, 23, 21, 0.08)` | `rgba(242, 240, 236, 0.11)` | 按压与设置页侧栏当前项底色 |
| `--bg-code` / `--bg-code-header` | `#191816` / `#22201d` | `#191816` / `#22201d` | 代码块、工具输出与审批命令面板主底色及顶栏底色 |
| `--text-code` / `--text-code-muted` | `#e7e5e4` / `#a8a29e` | `#e7e5e4` / `#a8a29e` | 代码区正文与语言标签/行号辅助文字 |
| `--border-code` | `rgba(242, 240, 236, 0.12)` | `rgba(242, 240, 236, 0.12)` | 代码块与工具输出暗色域边框 |
| `--border-subtle` | `rgba(24, 23, 21, 0.085)` | `rgba(242, 240, 236, 0.09)` | 常规分割线、卡片与栏位发丝边框 |
| `--border-strong` | `rgba(24, 23, 21, 0.17)` | `rgba(242, 240, 236, 0.18)` | 描边按钮、聚焦边框、键盘按键与悬停强化边框 |
| `--text-primary` | `#181715` | `#f2f0ec` | 主标题、正文、输入框文本 |
| `--text-secondary` | `#57534e` | `#b5b0a8` | 次要文案、未选中导航、按钮常规文字 |
| `--text-muted` | `#6c665e` | `#958f86` | 时间戳、占位符、辅助说明（压 `--bg-surface` / `--bg-canvas` / `--bg-sidebar` / `--bg-surface-2` / `--bg-elevated` 全场景满足 AA `>= 4.5:1`） |
| `--accent-brand` | `#059669` | `#10b981` | 品牌强调色（图标、激活线、进度条、边框） |
| `--accent-brand-fill` | `#047857` | `#10b981` | 实心主动作按钮与下载胶囊填充底色/前景色（Tailwind `bg-brand-fill`） |
| `--accent-brand-fg` | `#ffffff` | `#051b11` | 品牌实心填充上的前景色 |
| `--accent-brand-soft` | `rgba(5, 150, 105, 0.11)` | `rgba(16, 185, 129, 0.15)` | 轻强调胶囊底色、激活微光圈、拖拽上传提示层 |
| `--danger-fill` | `#e11d48` | `#e11d48` | 危险按钮实心填充（与 `#ffffff` 对比度 `4.70:1`） |
| `--danger-fill-hover` | `#be123c` | `#be123c` | 危险按钮悬停填充（与 `#ffffff` 对比度 `6.29:1`；`Button` 的 `danger` 变体悬停即用它） |
| `--bg-tooltip` / `--text-tooltip` | `#1f1e1b` / `#f5f3ee` | `#2a2925` / `#f5f3ee` | 全局 `Hint` 悬浮提示底色与文字色 |
| `--scrollbar-thumb` / `-hover` | `rgba(24, 23, 21, 0.14)` / `0.28` | `rgba(242, 240, 236, 0.16)` / `0.28` | 自定义细滚动条滑块及悬停态 |
| `StatusBadge` 胶囊底色 | `bg-{sky,emerald,rose,amber}-500/10` | `dark:bg-{sky,emerald,rose,amber}-500/15` | 工作状态徽标浅底（叠加于表面色之上） |

### 多主题预设体系（Multi-Theme Presets）

应用通过 `data-theme-preset`（`<html data-theme-preset="...">`）与 `.dark` 组合选择器切换整套主题变量，并通过 **主题包（`ThemePack`）** 同步声明 Bot 头像图标渲染风格（`iconPack`）与可选卡片细条装饰（`chrome`）；本地持久化键为 `pibot:theme-preset`（外观明暗键为 `pibot:theme`），默认值 `DEFAULT_THEME_PRESET = 'warm-neutral'`。10 个主题块全部定义完全一致的 62 个 CSS 变量（含侧栏、代码块与圆角几何 Token），声明在 `@web/src/styles/theme-packs.css`（从 `index.css` 抽出，避免把单文件行数棘轮一路顶高）。

| 预设 ID（`ThemePresetId`） | 中文名称 | 浅色画布 / 侧栏 / 表面 / 强调 / 实心 / 气泡 / 代码 | 深色画布 / 侧栏 / 表面 / 强调 / 实心 / 气泡 / 代码 | 圆角尺度（`xs..2xl`）、图标包与边框阴影性格 |
| --- | --- | --- | --- | --- |
| `warm-neutral`（默认） | 暖调纸墨 | `#f5f3ee` / `#edeae2` / `#fcfbf8` / `#059669` / `#047857` / `#e3f2eb` / `#191816` | `#111110` / `#141311` / `#181816` / `#10b981` / `#10b981` / `#162e24` / `#191816` | `4/6/8/10/12/12px`；`solid` 实底头像；暖米灰纸感画布、柔纸边框与温润阴影 |
| `cool-slate` | 极简纯白 | `#fafafa` / `#f6f7f9` / `#ffffff` / `#272b33` / `#181a20` / `#f1f3f6` / `#13151a` | `#0a0b0e` / `#111318` / `#17191e` / `#d8dbe0` / `#ebedf0` / `#21252d` / `#08090b` | `2/4/6/8/10/10px`；`solid` 实底头像；Antigravity 式纯净雪白画布与极浅灰侧栏、炭黑单色高对比交互 |
| `ocean-indigo` | 深海蔚蓝 | `#d8e6f8` / `#e4eefb` / `#f4f8fe` / `#1d4ed8` / `#1e40af` / `#cde0fc` / `#081429` | `#060f21` / `#0a1730` / `#0e1e3d` / `#38bdf8` / `#38bdf8` / `#193c7a` / `#050e1f` | `5/7/9/12/14/14px`；`solid` 实底头像；清澈蔚蓝浅底与深海藏蓝夜景、蓝调氛围阴影 |
| `plum-violet` | 暮光紫韵 | `#ece4f8` / `#e5daf6` / `#faf7ff` / `#7c3aed` / `#6d28d9` / `#e7d6ff` / `#160d26` | `#0e0917` / `#140d21` / `#1a112b` / `#a78bfa` / `#a78bfa` / `#36215c` / `#110a1f` | `3/5/7/9/11/11px`；`solid` 实底头像；淡紫雾感浅底与黑曜梅紫夜景、高对比紫韵边框与阴影 |
| `air-editorial` | 轻盈叙事 | `#f3f5fb` / `#f7f8fc` / `#fdfeff` / `#4f46e5` / `#4338ca` / `#eef0ff` / `#141624` | `#0c0e16` / `#121521` / `#161a28` / `#818cf8` / `#a5b4fc` / `#23284a` / `#090b12` | `3/5/6/8/10/10px`；`tinted-duotone` 双色调平直头像包；空气感轻浅底、靛蓝微强调与 2px 决策卡顶条 |

- **持久化与首屏防闪烁**：`@web/index.html` 内联脚本在首帧渲染前同时读取 `pibot:theme` 与 `pibot:theme-preset`，设置 `html.classList`（`dark`）、`data-theme`、`data-theme-preset` 与 `<meta name="theme-color">`；`@web/src/lib/theme.ts` 提供 `useThemeMode()`、`useThemePreset()` 与 `useThemePack()`（均基于 `useSyncExternalStore` 实现跨组件与跨标签页同步及 SSR 安全回退），`ThemePresetMeta`（别名 `ThemePack`）同时提供 `radii`、`iconPack`、`chrome` 与包含 `sidebar`、`code`、`border` 的完整 `light`/`dark` 色板字段。
- **用户切换入口**：设置 → 通用（`@web/src/features/settings/modal/GeneralTab.tsx`）提供 `ThemeSwitcher` + `ThemePresetPicker`（每个选项内嵌 `data-theme-swatch` 迷你双栏工作台色卡，直观呈现画布、侧栏、表面、用户气泡、代码块、品牌色与圆角锐度）；全局 `Cmd+K` 命令面板（`@web/src/shell/CommandPalette.tsx`）支持直接检索并切换「主题风格：*」。
- **Tailwind / Radix HSL 桥接变量**：`--background`、`--foreground`、`--card`、`--popover`、`--primary`、`--secondary`、`--muted`、`--accent`、`--destructive`、`--border`、`--input`、`--ring` 在 `@web/src/index.css` 中随各预设浅/深规则同步覆盖；`@web/tailwind.config.js` 新增 `colors.sidebar`（`var(--bg-sidebar)`）与 `borderRadius.2xl`（`var(--radius-2xl)`）。
- **沙盒微件同步列表**：`SYNCED_THEME_CSS_VARS`（`@web/src/lib/sandboxedIframe.ts`）会在主题明暗或风格变化时将 **27** 个核心 CSS 变量（含 `--bg-sidebar`、`--bg-code*`、`--text-code*`、`--border-code`、`--accent-brand-fill` 与 `--radius-xs`..`--radius-2xl`）推送至扩展 iframe；`SandboxedIframeBlock` 的 `MutationObserver` 同时监听 `class`、`data-theme`、`data-theme-preset` 与 `style`。
- **WCAG AA 对比度门禁（全 10 组预设/明暗均通过 `>= 4.5:1` 校验）**：
  - `button-primary`（`--accent-brand-fg` on `--accent-brand-fill`）：`warm-neutral` 浅色 `#ffffff` on `#047857` = `5.48:1`（深色 `#051b11` on `#10b981` = `7.07:1`）；`cool-slate` 为 `17.39:1` / `16.35:1`；`ocean-indigo` 为 `8.72:1` / `8.59:1`；`plum-violet` 为 `7.10:1` / `7.09:1`。
  - `attachment-download-pill`（`--accent-brand-fill` on `--accent-brand-soft` 压 `--bg-elevated`）：`warm-neutral` 浅色 `4.80:1`、深色 `4.83:1`（压 `--bg-surface` 为 `4.66:1` / `5.57:1`）；`cool-slate` 为 `15.41:1` / `9.30:1`；`ocean-indigo` 为 `7.37:1` / `4.66:1`；`plum-violet` 为 `6.03:1` / `4.60:1`；悬停态反色使用 `--accent-brand-fg` on `--accent-brand-fill`（全预设 `>= 5.48:1`）。
  - `button-danger` / `button-danger-dark`：浅深两色统一使用 `--danger-fill`（`#e11d48`）+ `#ffffff` = `4.70:1`，悬停 `--danger-fill-hover`（`#be123c`）+ `#ffffff` = `6.29:1`。
  - `caption-muted` / `--text-muted`：`warm-neutral` 浅色 `#6c665e` 压 `--bg-surface`（`#fcfbf8`）= `5.48:1`、压 `--bg-canvas`（`#f5f3ee`）= `5.12:1`、压 `--bg-sidebar`（`#edeae2`）= `4.72:1`、压 `--bg-surface-2`（`#efece6`）= `4.81:1`、压 `--bg-elevated`（`#ffffff`）= `5.68:1`；深色 `#958f86` 压 `--bg-surface`（`#181816`）= `5.55:1`、压 `--bg-canvas`（`#111110`）= `5.89:1`、压 `--bg-sidebar`（`#141311`）= `5.79:1`、压 `--bg-surface-2`（`#21201d`）= `5.08:1`、压 `--bg-elevated`（`#252421`）= `4.84:1`。全 10 块的所有正文、次级、辅助、侧栏、气泡、代码块（`>= 14.13:1` / 次要 `>= 6.44:1`）与 Tooltip 组合均 `>= 4.5:1`。
  - `--accent-brand` 只作图标、激活线、进度条与边框用色，不当正文或按钮文字：在 `warm-neutral` 浅色下压 `--bg-canvas` 为 `3.40:1`（压 `--bg-surface` 为 `3.64:1`；其余组合压 `--bg-canvas` 均 `>= 4.62:1`）。要可读文字请用 `--accent-brand-fill` 或 `--text-*`。
  - 因此「满足 WCAG AA `>= 4.5:1`」的范围覆盖全 10 块的所有正文与次级文字（`--text-primary` / `--text-secondary`）、`--text-muted` 压五类表面（`--bg-surface` / `--bg-canvas` / `--bg-sidebar` / `--bg-surface-2` / `--bg-elevated`）、实心主按钮与下载胶囊（`--accent-brand-fill` + `--accent-brand-fg` / `--accent-brand-soft`）、危险按钮（`--danger-fill` / `--danger-fill-hover` + `#ffffff`）、用户气泡与代码块；只有把 `--accent-brand` 当文字用的场景不在其中。

## Typography

全局采用中英混排优先的系统原生无衬线字体族（含 `PingFang SC` / `Hiragino Sans GB` / `Microsoft YaHei` / `Noto Sans SC`）保证零加载延迟与清晰排版；代码、键盘快捷键与数值指标采用等宽字体并配合 `tabular-nums` 防抖动。

```yaml
typography:
  headline-md:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", "Helvetica Neue", Arial, sans-serif
    fontSize: 15px
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: -0.015em
  headline-sm:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", "Helvetica Neue", Arial, sans-serif
    fontSize: 14px
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: -0.015em
  title-compact:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", "Helvetica Neue", Arial, sans-serif
    fontSize: 13px
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: -0.01em
  body-lg:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", "Helvetica Neue", Arial, sans-serif
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.6
  body-md:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", "Helvetica Neue", Arial, sans-serif
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.6
  body-sm:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", "Helvetica Neue", Arial, sans-serif
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.45
  label-md:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", "Helvetica Neue", Arial, sans-serif
    fontSize: 12px
    fontWeight: 500
    lineHeight: 1.4
  label-sm:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", "Helvetica Neue", Arial, sans-serif
    fontSize: 11px
    fontWeight: 500
    lineHeight: 1.4
  label-xs:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", "Helvetica Neue", Arial, sans-serif
    fontSize: 11px
    fontWeight: 500
    lineHeight: 1.2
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

整体采用 `100dvh` + `overscroll-behavior: none` 视口锁定的三栏自适应桌面壳层（`@web/src/app/App.tsx`），桌面端左栏（`Sidebar`）、中栏对话区（`ChatHeaderBar`）、远程桌面栏（`DesktopToolbar`）与右侧工作台（`RightTaskPanel`）各自保持独立满高底色并用对齐的 `h-12`（`48px`）顶栏与 1px `--border-subtle` 分割线衔接；设置弹窗（`SettingsModal`）同步采用左 `--bg-sidebar`（`224px` 满高导航列）、右 `--bg-surface` 的分栏顶栏对齐设计。右侧工作台启用 `.inspector-pane` 紧凑圆角（`3–6px`）与 `py-2.5` 对称展开留白，精简定时任务空态行与长指令详情；工作台与设置弹窗内部统一采用发丝分割线层级（避免卡片套卡片）。移动端通过抽屉（`Sheet` / 滑动侧栏）与 `env(safe-area-inset-*)` 安全区适配全屏操作；正文消息滚动区使用 `.chat-scroll-pane`（`scrollbar-gutter: stable`）与 CSS 标准细滚动条（`scrollbar-width: thin` + `scrollbar-color`，带 `@supports not` WebKit 兜底）。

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

界面采用「主题化边框对比度 + 分级阴影」的层次体系，各套预设在边线锐度与阴影氛围上各自独立调校：

- **默认主题 `warm-neutral` 浅色模式阴影与边框**：边框采用轻柔暖纸发丝线（`--border-subtle: rgba(24, 23, 21, 0.085)`、`--border-strong: rgba(24, 23, 21, 0.17)`），阴影克制柔和：
  - `--shadow-xs`: `0 1px 2px rgba(24, 23, 21, 0.04)`（按钮、选中态侧栏项、工具卡片）
  - `--shadow-sm`: `0 1px 3px rgba(24, 23, 21, 0.06), 0 1px 2px rgba(24, 23, 21, 0.04)`（输入框静止态、Elevated 卡片）
  - `--shadow-md`: `0 8px 24px -4px rgba(24, 23, 21, 0.08), 0 2px 6px rgba(24, 23, 21, 0.04)`（输入框聚焦态、Tooltip、回到底部悬浮胶囊）
  - `--shadow-lg`: `0 20px 48px -12px rgba(24, 23, 21, 0.16), 0 4px 12px rgba(24, 23, 21, 0.06)`（模态弹窗、移动端抽屉）
- **其他预设的边框与阴影性格**：
  - `cool-slate`（极简纯白）：Antigravity 式轻量 1px 发丝边框（`--border-subtle` / `--border-strong` 不透明度 `0.095/0.19` 浅、`0.11/0.22` 深），搭配平直克制的阴影（`--shadow-xs: 0 1px 0 ...`、`--shadow-sm: 0 1px 2px ...`）。
  - `ocean-indigo`：中等对比海蓝边框（浅 `0.13/0.24`、深 `0.15/0.28`），搭配带蔚蓝冷调的环境光阴影（深色带 `rgba(56, 189, 248, 0.06..0.1)` 微光边缘）。
  - `plum-violet`：高对比紫韵边框（浅 `0.16/0.29`、深 `0.18/0.32`），搭配浓郁梅紫调纵深阴影。
  - `air-editorial`（轻盈叙事）：空气感冷灰白基底配轻量靛蓝微光阴影与 2px 决策卡顶部细条（不改动三栏布局结构）。
- **深色模式层级**：除阴影加深至 `0.4–0.8` 维持浮层分离感外，表面明度随 `--bg-canvas` → `--bg-sidebar` → `--bg-surface` → `--bg-surface-2` → `--bg-elevated` 逐级抬升。
- **毛玻璃与遮罩**：顶部聊天栏采用 `bg-[var(--bg-surface)]/85 backdrop-blur-md`；弹窗遮罩统一使用 `bg-black/45 backdrop-blur-xs`（或轻量抽屉 `bg-black/40 backdrop-blur-xs`）。

## Shapes

圆角尺度遵循「外大内小」的嵌套原则，10 个主题块全部显式定义 `--radius`、`--radius-xs`、`--radius-sm`、`--radius-md`、`--radius-lg`、`--radius-xl`、`--radius-2xl` 与 `--radius-pill`（Tailwind `rounded-2xl` 映射 `--radius-2xl`），让卡片与气泡轮廓随主题同步切换锐利度。下方 YAML 记录默认预设 `warm-neutral` 的基准圆角：

```yaml
rounded:
  xs: 4px
  sm: 6px
  md: 8px
  lg: 10px
  xl: 12px
  full: 9999px
```

### 形状规则

- **五套预设圆角尺度对照（`xs / sm / md / lg / xl / 2xl`）**：
  - `warm-neutral`（均衡纸墨）：`4px / 6px / 8px / 10px / 12px / 12px`（`--radius: 8px`，与 `.inspector-pane` 锐利度协调统一）
  - `cool-slate`（极简纯白）：`2px / 4px / 6px / 8px / 10px / 10px`（`--radius: 6px`，利落平直轮廓）
  - `ocean-indigo`（深海蔚蓝）：`5px / 7px / 9px / 12px / 14px / 14px`（`--radius: 9px`，柔和海湾圆角）
  - `plum-violet`（暮光紫韵）：`3px / 5px / 7px / 9px / 11px / 11px`（`--radius: 7px`，克制匀称曲线）
  - `air-editorial`（轻盈叙事）：`3px / 5px / 6px / 8px / 10px / 10px`（`--radius: 6px`，轻盈平直编排轮廓）
- **智能体头像（Squircle + 主题包图标风格）**：所有 Bot 统一采用比例锁定的圆角方形容器（`xs: 4px`、`sm: 5px`、`md: 7px`、`lg: 9px`、`xl: 14px`），持久化结构仍为 `{ icon, color }`；`BotAvatarIcon` 通过 `useThemePack()` 响应当前主题包的 `iconPack.surface`（默认 `solid` 实底反白，`air-editorial` 启用 `tinted-duotone` 轻浅色底双色调平直渲染，另支持 `mono-hairline`），`iconPack` 缺字段时回落 `solid` 而不是抛错；`tinted-duotone` 的底色是「色相 12%（深色 22%）混 `--bg-surface`」，描边与图标是「色相 58% 混 `--text-primary`」的墨色——不写死 `#0f172a` / `#ffffff`，否则浅底翡翠绿/琥珀只有 2.76:1 / 2.42:1、深底暮夜黑只有 2.00:1。
- **用户消息气泡**：左下/左上/右下使用 `--radius-xl`，右上角收紧为 `--radius-xs`，形成清晰的右对齐对话方向感。
- **工作卡、输入框与弹窗**：按钮/标签用 `--radius-sm`，表单控件/列表行用 `--radius-md`，对话输入框、浮层菜单、工作卡与代码块外框统一使用 `rounded-[var(--radius-lg)]`（工作卡左侧附加 `3px` 状态色强调条），附件卡使用 `--radius-lg`（Bot 交付）/ `--radius-md`（普通附件），所有弹窗与抽屉壳层统一使用 `rounded-[var(--radius-xl)]`。

## Motion & Micro-interaction

动效追求干脆利落、无拖尾弹跳，所有入场曲线统一收口为 `cubic-bezier(0.16, 1, 0.3, 1)`，退场曲线统一收口为 `cubic-bezier(0.4, 0, 1, 1)`（更短 `100–160ms`），并全面尊重系统减弱动态效果偏好。

| 动效 Token | 时长 | 延迟 | 缓动曲线 | 适用场景 |
| --- | --- | --- | --- | --- |
| `fade-in` / `fade-out` | `160ms` / `130ms` | `0ms` | `cubic-bezier(0.16, 1, 0.3, 1)` / `(0.4, 0, 1, 1)` | 遮罩层、浮层淡入淡出（`.animate-in.fade-in` / `.animate-out.fade-out`） |
| `dialog-enter` / `dialog-exit` | `200ms` / `130ms` | `0ms` | `cubic-bezier(0.16, 1, 0.3, 1)` / `(0.4, 0, 1, 1)` | 居中弹窗缩放位移（独立 `scale`/`translate`：`0.96, 8px -> 1, 0` / `1, 0 -> 0.97, 4px`） |
| `sheet-enter` / `sheet-exit` | `200ms` / `160ms` | `0ms` | `cubic-bezier(0.16, 1, 0.3, 1)` / `(0.4, 0, 1, 1)` | 左右/底部抽屉滑入滑出（`.animate-sheet-*` / `.animate-sheet-*-out`） |
| `popover-enter` / `popover-exit` | `140ms` / `100ms` | `0ms` | `cubic-bezier(0.16, 1, 0.3, 1)` / `(0.4, 0, 1, 1)` | 方向感知气泡菜单（`[data-side]` `4px` 偏移 + `scale: 0.96 -> 1`） |
| `toast-enter` / `toast-exit` | `180ms` / `130ms` | `0ms` | `cubic-bezier(0.16, 1, 0.3, 1)` / `(0.4, 0, 1, 1)` | 底部轻提示浮层（`translate: 0 8px -> 0 0`） |
| `banner-enter` / `banner-exit` | `160ms` / `120ms` | `0ms` | `cubic-bezier(0.16, 1, 0.3, 1)` / `(0.4, 0, 1, 1)` | 顶部状态横幅（`translate: 0 -4px -> 0 0`） |
| `collapse` | `200ms` | `0ms` | `cubic-bezier(0.16, 1, 0.3, 1)` | 折叠容器展开收起（`.pibot-collapse` `0fr -> 1fr` + `opacity`） |
| `sidebar-collapse` | `200ms` | `0ms` | `ease-out` | 桌面端侧边栏收起与移动端滑出 |
| `tooltip-open` | `150ms` | `120ms` | `cubic-bezier(0.16, 1, 0.3, 1)` | 全局 `Hint` 悬停提示（连续滑过跳过延迟 `300ms`） |
| `press-feedback` | `150ms` | `0ms` | `ease` | `Button` / `SegmentedControl` 按压微缩（`active:scale-[0.98]`） |

- **状态动画边界**：仅「正在运行/等待审批」类实时状态点允许 `animate-pulse`；呼吸灯或脉冲动画不得用于静态装饰。
- **可访问性降级**：`@media (prefers-reduced-motion: reduce)` 将所有 `.animate-*`、`.fade-*`、`.pibot-collapse` 类的 `animation-duration` 与 `transition-duration` 统一压为 `1ms !important`，`usePresence` 退场等待同步归零。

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
  sidebar:
    backgroundColor: "{colors.light-sidebar}"
    textColor: "{colors.light-text-primary}"
    typography: "{typography.body-sm}"
  sidebar-dark:
    backgroundColor: "{colors.dark-sidebar}"
    textColor: "{colors.dark-text-primary}"
    typography: "{typography.body-sm}"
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
    textColor: "{colors.light-brand-fill}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.sm}"
  attachment-download-pill-dark:
    backgroundColor: "{colors.dark-brand-soft-surface}"
    textColor: "{colors.dark-brand-fill}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.sm}"
  attachment-download-pill-hover:
    backgroundColor: "{colors.light-brand-fill}"
    textColor: "{colors.light-brand-fg}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.sm}"
  attachment-download-pill-hover-dark:
    backgroundColor: "{colors.dark-brand-fill}"
    textColor: "{colors.dark-brand-fg}"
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

- **Do** 优先复用 `web/src/ui/` 原语（`Button`、`DialogShell`、`Sheet`、`SegmentedControl`、`StatusBadge`、`Surface`（含 `variant="sidebar"`）、`ThemePresetPicker`）和 CSS 变量 Token，侧边栏/工作台使用 `--bg-sidebar`、代码块与工具输出使用 `--bg-code` / `--bg-code-header` / `--border-code`，控件与卡片轮廓按层级显式使用 `rounded-[var(--radius-sm / md / lg / xl)]`（不在新组件里散落裸写大圆角 `rounded-xl` / `rounded-2xl`），不要在业务组件里散落裸写的 `bg-[#...]` 或重复状态样式。
- **Do** 实心品牌按钮统一使用 `bg-[var(--accent-brand-fill,var(--accent-brand))]` + `text-[var(--accent-brand-fg)]`，交付附件下载胶囊静置用 `bg-[var(--accent-brand-soft)] text-[var(--accent-brand-fill)]`、悬停反色用 `--accent-brand-fill` + `--accent-brand-fg`，实心危险按钮统一使用 `bg-[var(--danger-fill,#e11d48)]` + `text-white`（悬停 `hover:bg-[var(--danger-fill-hover,#be123c)]`），确保全预设浅/深模式下均满足 WCAG AA（`>= 4.5:1`）；图标、边框、细进度条与链接继续使用 `--accent-brand`。
- **Do** 压在半透明品牌底上的文字（`--accent-brand-soft`，或 `color-mix(in_srgb,var(--accent-brand)_N%,transparent)`）用 `text-[var(--text-primary)]`，不要用 `--accent-brand-fill`：后者叠在侧栏底色上时 warm 浅色只有 4.05:1、plum 浅色 4.58:1，过不了 AA；徽标仍保持 `bg-[var(--accent-brand-fill)] text-[var(--accent-brand-fg)]`。同理，落在侧栏里的描边/落点线 ring 用 `ring-[var(--bg-sidebar,var(--bg-surface))]`（侧栏底色已独立于 `--bg-surface`），否则浅色预设会出现表面色描边晕。
- **Do** 新增主题预设时同步维护 `@web/src/styles/theme-packs.css`（全部 `:root[data-theme-preset=...]` / `.dark` 规则须保持完全一致的 Token 键集，含 `--bg-sidebar`、`--bg-code*` 与 `--radius*`；浅色块写在深色块之前）、`@web/src/lib/theme.ts`（`THEME_PRESETS` 与 `themeColorLight` / `themeColorDark`、`iconPack`）、`@web/index.html`（首屏防闪烁映射）与 `@web/src/lib/sandboxedIframe.ts`（`SYNCED_THEME_CSS_VARS`），确保宿主页面、浏览器顶栏与沙盒微件一致切换。
- **Don't** 把纯 Tailwind 色板（如非状态语义的硬编码 `emerald-*`、`stone-*`、`#191816`、`#111110`）当作不可覆盖的底色或边框散落各处；非状态语义区域（进度条、开关轨道、附件下载胶囊、拖拽上传层、代码块、Tooltip）应消费 `--accent-brand*`、`--bg-code*`、`--bg-tooltip` 与 `--border-subtle`/`--border-strong`。
- **Don't** 单独用颜色区分状态；状态徽标必须保留圆点 + 文本标签，凭据输入框必须使用 `@web/src/components/SecretInput.tsx`。
- **Don't** 用 JS 视口判断替代 CSS 断点，也不把流式高频状态塞回消息列表树。
