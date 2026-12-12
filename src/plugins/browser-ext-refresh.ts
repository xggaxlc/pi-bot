/**
 * `browser-ext` 扩展的热替换：给「决定工具要不要注册」的开关（`browser.allowEval`）用。
 *
 * 为什么需要它：工具列表只在进程启动时 `buildExtensions()` 构建一次，`browser_eval` 默认不注册；
 * 设置页写的是「改完立刻生效」，旧实现却要重启进程工具才出现——模型按能力清单去调一个不存在的工具。
 *
 * 判定方式：比较**当前注册表里的实际情况**（browser-ext 有没有 browser_eval）与设置口径，不一致才重建。
 * 所以写入没变设置时不会重建（不是每次写设置都重建），手改 settings.yaml 之后再存一次设置也能自愈。
 *
 * 只换这一个扩展：`ThreadService` 拿到的是平台那个扩展 Map 的**引用**，原地 `set` 之后下一次
 * `extensionsFor()` / `agentChangeFor()` 就是新实例；注册表的 `install` 也是同名覆盖语义。
 */
import type { Extension, createRegistry } from '@earendil-works/pi-durable';
import { isBrowserEvalEnabled } from '../domain/browser-capability.js';
import type { PluginServices } from '../runtime/services.js';
import { createBrowserExtPlugin } from './browser-ext.js';

/** 决定「要不要注册 browser_eval」的那个扩展名与工具名（单点定义，别处别手打）。 */
const BROWSER_EXT_EXTENSION = 'browser-ext';
const BROWSER_EVAL_TOOL = 'browser_eval';

export interface BrowserExtToolsInput {
  /** 平台持有的扩展表：原地替换，别换新 Map —— ThreadService 持的是这个引用。 */
  extensions?: Map<string, Extension>;
  /** 插件注册表（未启动时是 undefined）。 */
  registry?: ReturnType<typeof createRegistry>;
  services?: PluginServices;
}

/**
 * 按当前设置把 `browser-ext` 的工具列表对齐（只在「注册现状 ≠ 设置口径」时重建）。
 * 返回现在是否注册了 `browser_eval`；未启动 / 缺 services 时返回 null（什么都不做）。
 */
export function refreshBrowserExtToolsIfStale(input: BrowserExtToolsInput): boolean | null {
  const { extensions, registry, services } = input;
  if (!extensions || !registry || !services) return null;
  const registered = (extensions.get(BROWSER_EXT_EXTENSION)?.tools ?? []).some((tool) => tool.name === BROWSER_EVAL_TOOL);
  const wanted = isBrowserEvalEnabled();
  if (registered === wanted) return registered;
  const next = createBrowserExtPlugin(services);
  extensions.set(next.name, next);
  registry.install(next);
  return (next.tools ?? []).some((tool) => tool.name === BROWSER_EVAL_TOOL);
}
