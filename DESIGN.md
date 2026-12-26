---
version: alpha
name: Pi-bot Theme Pack System
description: >
  Pi-bot 主题注册中心设计系统规范（平台基础兜底色板 base）：以语义化 CSS 自定义属性为基础底座，
  通过运行时主题包注册中心（Theme Pack Registry）统一接纳内置主题包插件与第三方主题插件，
  同时声明浅/深双模式 Token、圆角 radii、Bot 头像 iconPack、结构 CSS 与首屏防闪烁快照，适配桌面与移动端界面。
---

# Pi-bot Design System (Theme Pack Registry & Neutral Base)

## Overview

Pi-bot 是一个面向个人与多智能体协作的对话式工作台（`React 18` + `Tailwind CSS v3` + `Radix UI` 无头原语 + `web/src/ui/` 自建基础组件）。平台内核只保留一套中性基础兜底色板（`base`），所有可选外观主题统一由**平台主题注册中心（Theme Pack Registry）**接纳的内置主题包插件与第三方主题插件提供：

- **克制、低眩光的基础底座**：未加载主题插件或未注册所选主题 id 时，平台回落到 `BASE_THEME_PACK`（`id: 'base'`）：浅米灰画布（`#f5f3ee` / `#fcfbf8`）与暖炭黑（`#111110` / `#181816`）搭配翡翠绿强调，定义在 `@web/src/index.css` 的 `:root` 与 `:root.dark` 中，保证主题插件异步加载前后界面始终完整可读、不白屏不炸样式。
- **信息分层优先**：左侧智能体导航（`--bg-sidebar`）、中间流式对话与卡片时间线（`--bg-surface`）、右侧可调宽工作台（`--bg-sidebar`）在桌面端通过 1px 发丝分割线与专属表面色阶齐边分栏（Flat Split-View Chrome），内部采用分割线分区而非多层盒子嵌套；代码块（`--bg-code`）与实体消息卡各自成层。
- **单一品牌交互色**：以 `--accent-brand`（图标/边框/轻强调）与 `--accent-brand-fill` / `--accent-brand-fg`（实心主按钮与胶囊交互）聚焦主动作与激活态；主题包必须为文字与按钮组合满足 WCAG AA `>= 4.5:1`。状态反馈严格区分运行（`sky`）、完成（`emerald`）、警告/等待（`amber`）与错误/未读（`rose`）。
- **开放的主题包架构**：主题选择持久化在 `localStorage` 键 `pibot:theme-preset`（值为任意非空主题 id 字符串，允许先写入、后由异步插件注册），并写入 `<html data-theme-preset="...">`；主题包通过 `registerThemePack(pack)` 注册，平台以 `<html>` **内联 CSS 变量**与单个 `<style data-theme-pack-css="<id>">` 应用，天然压过样式表默认规则且切换无残留。

## Colors

色彩体系分为两层：
1. **语义化 CSS 变量层**（基础兜底定义于 `@web/src/index.css` 的 `:root` / `:root.dark`、映射至 `@web/tailwind.config.js` 并同步到沙盒微件 `@web/src/lib/sandboxedIframe.ts`；主题包覆盖值通过 `<html>` 内联 `style.setProperty` 写入）：按 `data-theme`（`light`/`dark`/`auto`）与 `.dark` 类决定明暗，由当前激活 `ThemePack` 的 `light` / `dark` 字典覆盖画布/侧边栏/表面/代码块层级、文本墨水层级、品牌描边与实心填充色、危险操作填充色、气泡、提示框、边框阴影、圆角、滚动条及 Tailwind/Radix HSL 桥接变量（`--background` 等，未显式提供时平台自动从语义色生成 HSL 三元组）。
2. **功能语义色与主题化代码域**：状态徽标、错误告警（`--danger-fill`）在浅/深主题下分别保证清晰辨识；代码块与工具输出（`--bg-code` / `--bg-code-header` / `--text-code` / `--text-code-muted` / `--border-code`）随预设联动切换专属暗色域；Bot 头像采用 10 色高饱和调色板（`@web/src/lib/botIcons.ts`），双色调/柔卡渲染时图标墨色一律混向主题 `--text-primary`，保持 >= 3:1（WCAG 1.4.11 非文本对比）。

> **说明（命名与半透明色合成）：**
> 1. 为同时兼容 `@google/design.md` 的 `lint` 与 `export --format css-tailwind`（v0.4.0 要求扁平标识符，不支持嵌套分组路径中的 `.`），下方 YAML 记录平台基础兜底 `base` 的颜色 Token（与 `@web/src/index.css` `:root` / `:root.dark` 一致），使用 `light-*` / `dark-*` 扁平命名。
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

### CSS 变量与交互叠加层对照（平台基础兜底 `base`）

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

### 主题注册中心与主题包体系（Theme Pack Registry）

平台不再在 `web/src/lib/theme.ts` 写死内置主题列表，也不再使用 `web/src/styles/theme-packs.css` 维护 `:root[data-theme-preset=...]` 预设块（该文件仅留占位注释并已从 `main.tsx` 移除引用；旧五套预设的完整 Token 原样留档在 `@docs/theme-presets-legacy-tokens.json`，供主题包插件打磨复用）。所有外观主题统一实现 `ThemePack` 并通过 `registerThemePack` 注册：

```ts
interface ThemePack {
  id: string;                        // 主题 id，如 'imessage' | 'linear' | 'warm-neutral'
  label: string;                     // 中文显示名
  description: string;
  swatch?: { light: string; dark: string; accent: string };
  light: Record<string, string>;     // 浅色模式写入 <html> 的 CSS 变量（键名以 -- 开头）
  dark: Record<string, string>;      // 深色模式写入 <html> 的 CSS 变量
  radii?: { xs?: string; sm?: string; md?: string; lg?: string; xl?: string; '2xl'?: string };
  iconPack?: ThemeIconPackConfig;     // Bot 头像图标与容器风格（见 Shapes）
  chrome?: { cardTopAccent?: boolean };
  css?: string;                      // 结构覆盖 CSS，建议用 [data-theme-preset="<id>"] 作作用域前缀
  bootCss?: string;                  // 首屏关键结构 CSS（<= 24KB），随快照内联防首帧闪烁
}
```

- **注册与生命周期**：`registerThemePack(pack)` 返回注销函数 `() => void`；同一 id 后注册覆盖先注册，注销后自动恢复前一个有效注册。配套查询与订阅接口：`getRegisteredThemePacks()`、`getThemePack(id?)`、`subscribeThemePacks(listener)`、`useThemePacks()`（已注册列表）、`useActiveThemePack()`（注册表中当前激活包，未注册 / `base` 时返回 `undefined` 供组件判断无自定义配置）、`useThemePack()`（始终返回非空 `ThemePack`，未注册时返回 `BASE_FALLBACK_THEME_PACK`）。
- **应用机制（内联优先，无特异性战争）**：平台在 `applyThemeToDocument(mode, systemDark?)` / `setStoredThemePreset(preset)` 时把当前明暗对应的 `pack.light` 或 `pack.dark`（含 `radii` 补齐与 HSL 桥接变量）逐个写入 `document.documentElement.style.setProperty`，并清理上一个主题包写过而新包没有的变量（`appliedVarNames` 集合），不会串色。同时写入 `root.dataset.themePreset = preset`、维护 `root.classList`（`dark`）与 `root.dataset.theme`（`light`/`dark`/`auto`），同步 `<meta name="theme-color">` 为 `--bg-canvas`。`getThemePack(id)`（传参）只查注册表、未找到返回 `undefined`；当前持久化的 id 未注册时仍原样写在 `data-theme-preset` 上（允许异步插件后注册自动生效），但颜色回落 `base` 兜底（此时平台主动 `removeProperty` 清理自身写入的内联变量，不压过第三方纯 CSS 皮肤插件；`data-theme-preset` 仍原样保留供 CSS 选择器使用），`useThemePack()` 返回 `BASE_FALLBACK_THEME_PACK`。
- **结构 CSS 注入**：`ThemePack.css`（若 `chrome.cardTopAccent: true` 且 `css` 未声明 `data-decision-surface`，平台自动生成 `border-top: 2px solid var(--accent-brand)` 顶条规则；两者皆无时以 `bootCss` 兜底）通过单个 `<style data-theme-pack-css="<id>">` 挂在 `<head>`；切换主题或注销时自动移除非激活主题的 `<style>`。主题包作者请直接用 `[data-theme-preset="<id>"]`（或同时叠加 `:root.dark[data-theme-preset="<id>"]`）作为 CSS 选择器前缀，不要依赖外部全局 class 猜测覆盖；覆盖阴影/边框类属性时注意不要覆盖掉键盘焦点 `box-shadow`。
- **首屏零闪烁**：每次 `setStoredThemePreset` / `applyThemeToDocument` / `registerThemePack`（含注销）都会自动调用 `persistThemeBootSnapshot()`，把 `{ v: 1, skin, light, dark, dataAttrs, bootCss? }` 写入 `localStorage['pibot:skin-boot']`（并镜像 `pibot:theme-tokens`；独立 `bootCss` 同步存 `pibot:skin-boot.css`；快照上限 40KB、`bootCss` 上限 24KB，超限自动裁剪或跳过并 `try/catch` 防 `QuotaExceededError`）。**主题插件异步加载保护**：当持久化的 `preset` 非 `base` 且尚未注册时，只要 `pibot:skin-boot` 中存在属于该 `preset` 的非空 token，平台就保留首屏写入的内联变量与 `<style id="pibot-theme-boot-css">`（明暗切换按快照 `light`/`dark` 字典同步切换），绝不覆盖为空字典；同时启动 `UNREGISTERED_THEME_PACK_GRACE_MS`（默认 **2500ms**）兜底计时器——宽限期内插件 `registerThemePack` 成功即取消计时并挂载正式 `<style data-theme-pack-css>` 后移除 boot `<style>`，超时仍未注册才清理孤儿内联变量与 boot `<style>` 并把快照重置为空 token 回落 `base`（插件被显式停用注销时亦立即清理）。`data-skin-motion`、`data-skin` 与 `data-pb-*` 属性均纳入快照 `dataAttrs` 并在首帧恢复。外部皮肤插件也可主动调用 `persistThemeBootSnapshot(extraAttrs, extraCss)`（如写入 `data-skin` 等 `data-*` 属性）。`@web/index.html` 的内联 `<script>` 在首帧渲染前同步读取快照：先确定 `dark` class 与 `data-theme`，再把对应 `light`/`dark` 字典安全写入 `root.style`、恢复 `dataAttrs` 并创建 `<style id="pibot-theme-boot-css">` 放入 `bootCss`；`main.tsx` 启动与 `applyThemeToDocument` 注入正式 `<style data-theme-pack-css>` 后移除该临时节点。
- **用户切换入口**：选择器/列表通过 `useThemePacks()` 动态读取已注册主题包渲染卡片（`swatch` 提供缩略色，`light`/`dark` 字典提供画布、侧栏、强调与气泡色），`setStoredThemePreset(id)` 立即生效并跨组件、跨标签页（`storage` 事件）同步；插件亦可将主题切换入口挂到 `app.settings.tab`（`meta: { id, label, group?: 'appearance' | 'extensions', icon? }`）。
- **沙盒微件同步**：`SYNCED_THEME_CSS_VARS`（`@web/src/lib/sandboxedIframe.ts`）读取计算样式同步 **27** 个核心 CSS 变量（含 `--bg-sidebar`、`--bg-code*`、`--text-code*`、`--border-code`、`--accent-brand-fill` 与 `--radius-xs`..`--radius-2xl`）至扩展 iframe；由于主题包写入 `<html>` 内联变量，沙盒快照天然拿到最终生效值。
- **WCAG AA 对比度门禁**：平台对兜底 `base` 浅/深两组 token 做 WCAG AA（`>= 4.5:1`）测试；主题包作者应同样保证正文/次级/辅助文本压各类表面、`--accent-brand-fg` on `--accent-brand-fill`、危险按钮与代码块满足 `>= 4.5:1`（`--accent-brand` 仅作图标、进度条与边框强调色，不直接当正文色）。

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

界面采用「主题化边框对比度 + 分级阴影」的层次体系，平台基础兜底提供中性发丝边框与柔和阴影，主题包可通过 `--border-subtle` / `--border-strong` 与 `--shadow-xs..lg` 变量自由调校：

- **平台基础兜底（`base`）浅色模式**：边框 `--border-subtle: rgba(24, 23, 21, 0.085)`、`--border-strong: rgba(24, 23, 21, 0.17)`，阴影克制柔和：
  - `--shadow-xs`: `0 1px 2px rgba(24, 23, 21, 0.04)`（按钮、选中态侧栏项、工具卡片）
  - `--shadow-sm`: `0 1px 3px rgba(24, 23, 21, 0.06), 0 1px 2px rgba(24, 23, 21, 0.04)`（输入框静止态、Elevated 卡片）
  - `--shadow-md`: `0 8px 24px -4px rgba(24, 23, 21, 0.08), 0 2px 6px rgba(24, 23, 21, 0.04)`（输入框聚焦态、Tooltip、悬浮胶囊）
  - `--shadow-lg`: `0 20px 48px -12px rgba(24, 23, 21, 0.16), 0 4px 12px rgba(24, 23, 21, 0.06)`（模态弹窗、移动端抽屉）
- **主题包定制边界**：主题包应同时给出 `light` 与 `dark` 两组 `--shadow-*` 与 `--border-*`，使深色下阴影加深、边框亮度与表面层阶匹配；结构 CSS 如需自定义顶条或高光，优先写 `border-top` 或独立伪元素，**不要**在业务组件的高特异性选择器里覆写整段 `box-shadow`（会覆盖 `ring-*` / `focus-visible:ring-*` 焦点环）。
- **深色模式层级**：除阴影加深维持浮层分离感外，表面明度通常随 `--bg-canvas` → `--bg-sidebar` → `--bg-surface` → `--bg-surface-2` → `--bg-elevated` 逐级抬升。
- **毛玻璃与遮罩**：顶部聊天栏采用 `bg-[var(--bg-surface)]/85 backdrop-blur-md`；弹窗遮罩统一使用 `bg-black/45 backdrop-blur-xs`（或轻量抽屉 `bg-black/40 backdrop-blur-xs`）。

## Shapes

圆角尺度遵循「外大内小」的嵌套原则，平台 `base` 与每个主题包显式定义 `--radius`、`--radius-xs`、`--radius-sm`、`--radius-md`、`--radius-lg`、`--radius-xl`、`--radius-2xl` 与 `--radius-pill`（Tailwind `rounded-2xl` 映射 `--radius-2xl`；`ThemePack.radii` 的字符串尺寸如 `'8px'` 也会自动补齐对应 `--radius-*`），让卡片与气泡轮廓随主题同步切换锐利度。下方 YAML 记录平台基础兜底 `base` 的基准圆角：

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

- **主题包圆角尺度**：每个主题包通过 `light` / `dark` 中的 `--radius-xs..2xl`（或 `radii` 字段）声明圆角梯度，建议保持 `xs < sm < md < lg <= xl` 递增关系；按钮/标签用 `--radius-sm`，表单控件用 `--radius-md`，卡片用 `--radius-lg`。
- **智能体头像（iconPack + shape + 容器钩子）**：`BotAvatarIcon` 持久化结构仍为 `{ icon, color }`，通过 `useActiveThemePack()` 读取当前激活主题包的 `iconPack`（未提供时回落 `solid` + `squircle`）：
  - `iconPack.surface`：`'solid'`（实底头像，前景默认 `#ffffff`，可由 `solidFg` 覆盖）、`'tinted-duotone'`（轻浅色底双色调，`duotoneFillOpacity` 控制内部填充透明度，`strokeScale` 控制描边比例）、`'mono-hairline'`（单色发丝描边）、`'soft-card'`（柔和 tinted 底 + 品牌调描边 + 高对比墨色图标）、`'circle'`（圆形浅色底图标，自动将形状置为 `circle`）。`surfaceOverride` 属性仅供显式场景临时覆盖 surface（此时 `strokeScale` 归 1）。
  - `iconPack.shape`：`'squircle'`（默认，沿用 `xs/sm/md/lg/xl` = `4/5/7/9/14px` 或 `--avatar-radius-xs..xl` 变量）、`'rounded'`（更柔和的圆角比例）、`'circle'`（`rounded-full` 正圆）。
  - 头像内层容器统一带 `data-avatar-container=""`、`data-avatar-surface`、`data-avatar-shape` 属性与语义类名 `pb-avatar-box`；主题包可在 `css` 里用 `[data-theme-preset="<id>"] .pb-avatar-box { border-radius: ...; box-shadow: ...; }` 做纯 CSS 微调。
  - `tinted-duotone` / `soft-card` 的墨色一律由品牌色混向 `var(--text-primary)`，不写死白/黑常量，保证 `BOT_COLORS` 10 色在浅/深底上图标与描边对比度 `>= 3:1`。
- **用户消息气泡**：左下/左上/右下使用 `--radius-xl`，右上角收紧为 `--radius-xs`，形成清晰的右对齐对话方向感。
- **工作卡、输入框与弹窗**：按钮/标签用 `--radius-sm`，表单控件/列表行用 `--radius-md`，对话输入框、浮层菜单、工作卡与代码块外框统一使用 `rounded-[var(--radius-lg)]`（工作卡左侧附加 `3px` 状态色强调条），附件卡使用 `--radius-lg`（Bot 交付）/ `--radius-md`（普通附件），所有弹窗与抽屉壳层统一使用 `rounded-[var(--radius-xl)]`。

## Motion & Micro-interaction

动效追求干脆利落、无拖尾弹跳，所有入场曲线统一收口为 `cubic-bezier(0.16, 1, 0.3, 1)`，退场曲线统一收口为 `cubic-bezier(0.4, 0, 1, 1)`（更短 `100–160ms`），并全面尊重系统减弱动态效果偏好。

- **共享动效库 `motion/react`**：平台依赖 `motion`（`^15.0.3`，Framer Motion 后继），已把 `motion/react` 作为宿主共享模块注册进 `PlatformModules` 与 `src/kernel/client-bundler.ts` 的 `SHARED_SHIMS`（与 `react` 同样走 `globalThis.__PI_BOT_MODULES__`，插件打包不重复内联）。插件可直接 `import { motion, AnimatePresence, useReducedMotion, LayoutGroup, MotionConfig } from 'motion/react'`，或从 `'pi-bot/client'` 导入 `motion` / `AnimatePresence` / `useReducedMotion` / `LayoutGroup`。
- **主题包与 UI 动效边界**：主题包的 `css` 负责静态配色、圆角、阴影与结构外观；入场/退场、布局变化与交互动效优先用 `motion`（如 `<motion.div layout>`、`AnimatePresence` 列表增删、`LayoutGroup` 共享布局指示器），并配合 `useReducedMotion()` 或 `<MotionConfig reducedMotion="user">` 降级为淡入淡出或瞬时切换，避免弹性过冲（bounce）破坏工作台利落感。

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

基础原语集中在 `web/src/ui/` 与 `web/src/components/`，以下列出核心组件及其平台基础兜底主题（`base`）在浅/深模式下的规范 Token 映射：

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
- **Do** 实心品牌按钮统一使用 `bg-[var(--accent-brand-fill,var(--accent-brand))]` + `text-[var(--accent-brand-fg)]`，交付附件下载胶囊静置用 `bg-[var(--accent-brand-soft)] text-[var(--accent-brand-fill)]`、悬停反色用 `--accent-brand-fill` + `--accent-brand-fg`，实心危险按钮统一使用 `bg-[var(--danger-fill,#e11d48)]` + `text-white`（悬停 `hover:bg-[var(--danger-fill-hover,#be123c)]`），确保全主题浅/深模式下均满足 WCAG AA（`>= 4.5:1`）；图标、边框、细进度条与链接继续使用 `--accent-brand`。
- **Do** 压在半透明品牌底上的文字（`--accent-brand-soft`，或 `color-mix(in_srgb,var(--accent-brand)_N%,transparent)`）用 `text-[var(--text-primary)]`，不要用 `--accent-brand-fill`：后者叠在侧栏底色上时 部分主题浅色下对比度只有 4.05:1–4.58:1，过不了 AA；徽标仍保持 `bg-[var(--accent-brand-fill)] text-[var(--accent-brand-fg)]`。同理，落在侧栏里的描边/落点线 ring 用 `ring-[var(--bg-sidebar,var(--bg-surface))]`（侧栏底色已独立于 `--bg-surface`），否则在部分浅色主题下会出现表面色描边晕。
- **Do** 新增主题时通过 `registerThemePack` 注册完整 `ThemePack`（`light` 与 `dark` 两组字典须包含一致的基础语义 Token 键集，含 `--bg-canvas`、`--bg-sidebar`、`--bg-surface*`、`--text-*`、`--accent-brand*`、`--border-*`、`--shadow-*` 与 `--radius-*`；同步声明 `iconPack` 与可选 `swatch` / `css` / `bootCss`），CSS 选择器一律以 `[data-theme-preset="<id>"]` 限定作用域；切换与首屏持久化由平台注册中心、`persistThemeBootSnapshot` 与 `@web/index.html` 首屏脚本自动处理。
- **Don't** 把纯 Tailwind 色板（如非状态语义的硬编码 `emerald-*`、`stone-*`、`#191816`、`#111110`）当作不可覆盖的底色或边框散落各处；非状态语义区域（进度条、开关轨道、附件下载胶囊、拖拽上传层、代码块、Tooltip）应消费 `--accent-brand*`、`--bg-code*`、`--bg-tooltip` 与 `--border-subtle`/`--border-strong`。
- **Don't** 单独用颜色区分状态；状态徽标必须保留圆点 + 文本标签，凭据输入框必须使用 `@web/src/components/SecretInput.tsx`。
- **Don't** 用 JS 视口判断替代 CSS 断点，也不把流式高频状态塞回消息列表树。
