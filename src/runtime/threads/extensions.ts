/** 一只 Bot / 一条会话要挂上的扩展，fit-images 保持在最后。 */

import type { Extension } from '@earendil-works/pi-durable';
import { resolvePluginIds } from '../../domain/plugins.js';
import type { BotConfig, ThreadKind } from '../../domain/types.js';
import { FIT_IMAGES_EXTENSION } from '../../plugins/fit-images.js';
import { ROUTINE_WORKER_EXTENSION } from '../routine-outcome.js';
import { isRoutineWorkerSession, isSwarmMemberSession } from '../session-kind.js';
import type { ThreadServiceInternal } from './internal.js';

export const SWARM_WORKER_EXTENSION = 'swarm-worker';

/**
 * Plugins for this bot, resolved through global → bot, plus enabled user feature extensions.
 *
 * 顺序有意义：`fit-images` 必须排在**所有**其他扩展之后。它的 `afterTool` 在图片落库前按模型上限压缩 / 转码 / 剔除坏图，
 * 靠的就是 `runtime.hooks.each` 按 `agent.extensions` 数组顺序执行；排在它前面的扩展仍能看到原始图片。
 * 用户功能扩展（`ext_*`）的 `afterTool` 也会追加 / 改写图片，所以它不能只排在内置插件末尾。
 */
export function extensionsFor(this: ThreadServiceInternal, bot: BotConfig): Extension[] {
    const ids = resolvePluginIds({ bot, known: this.known });
    const builtIn = ids
      .map((id) => this.extensions.get(id))
      .filter((extension): extension is Extension => extension !== undefined);
    const userExts = this.userExtensions?.runtimeExtensionsForBot(bot.id) ?? [];
    const all = userExts.length > 0 ? [...builtIn, ...userExts] : builtIn;
    const fitImages = this.extensions.get(FIT_IMAGES_EXTENSION);
    if (!fitImages) return all;
    // 已在末尾就原样返回（避免每次都重建数组）。
    return all[all.length - 1] === fitImages ? all : [...all.filter((ext) => ext !== fitImages), fitImages];
  }

/**
 * 某一只会话的扩展（D220）：Bot 的插件选择，`sched:` 会话（定时运行 / 检查）再加上 `routine-worker`
 * （`routine_complete`，结构化收尾）。别的会话没有它：DM / 工单 / 分身的请求体与快照一个字不变。
 */
export function extensionsForThread(
  this: ThreadServiceInternal,
  bot: BotConfig,
  thread: { kind: ThreadKind; taskId?: string },
): Extension[] {
    const extensions = this.extensionsFor(bot);
    if (thread.kind !== 'task') return extensions;
    if (isRoutineWorkerSession(thread)) {
      const routineWorker = this.extensions.get(ROUTINE_WORKER_EXTENSION);
      return routineWorker ? [...extensions, routineWorker] : extensions;
    }
    if (isSwarmMemberSession(thread)) {
      const swarmWorker = this.extensions.get(SWARM_WORKER_EXTENSION);
      const filtered = extensions.filter((ext) => ext.name !== 'swarm');
      return swarmWorker ? [...filtered, swarmWorker] : filtered;
    }
    return extensions;
  }
