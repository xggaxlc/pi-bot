/** 一只 Bot / 一条会话要挂上的扩展，fit-images 保持在最后。 */

import type { Extension } from '@earendil-works/pi-durable';
import { FEISHU_SEND_EXTENSION, feishuSendVisible } from '../../domain/feishu-send.js';
import { resolvePluginIds } from '../../domain/plugins.js';
import type { BotConfig, ThreadKind } from '../../domain/types.js';
import { FIT_IMAGES_EXTENSION } from '../../plugins/fit-images.js';
import { ROUTINE_WORKER_EXTENSION } from '../routine-outcome.js';
import { isRoutineWorkerSession, isSwarmCoordinatorSession, isSwarmMemberSession } from '../session-kind.js';
import type { ThreadServiceInternal } from './internal.js';

export const SWARM_WORKER_EXTENSION = 'swarm-worker';
export const SWARM_COORDINATOR_EXTENSION = 'swarm-coordinator';

function appendBeforeFitImages(extensions: Extension[], extra: Extension | undefined): Extension[] {
  if (!extra) return extensions;
  const fitIdx = extensions.findIndex((ext) => ext.name === FIT_IMAGES_EXTENSION);
  if (fitIdx === -1) return [...extensions, extra];
  return [...extensions.slice(0, fitIdx), extra, ...extensions.slice(fitIdx)];
}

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
 * 某一只会话的扩展（D220）：Bot 的插件选择。
 *
 * - 主对话（DM）：保留全部扩展（含 Swarm 协调者管理工具 `swarm`）；
 * - `sched:` 会话（定时运行 / 检查）：去掉 `swarm`，再加上 `routine-worker`（`routine_complete`，结构化收尾）；
 * - `sw:` Swarm 成员会话：去掉主对话版 `swarm`，只挂 `swarm-worker`（受控 `swarm` 的 status/models/add/kill + 消息板三件套）；
 * - `swc:` Swarm 协调者工作会话：去掉主对话版 `swarm`，挂 `swarm-coordinator`（完整协调者能力，swarm 三件套常驻非 deferred）；
 * - 工单 / 分身等其他非 DM 会话：同样去掉 `swarm`，拿不到 Swarm 管理工具。
 *
 * 主对话与 `sched:` 会话另加 `feishu-send`（只在这只 Bot 绑定着飞书群时）；绑定变化后，下一次运行前会自动重配。
 */
export function extensionsForThread(
  this: ThreadServiceInternal,
  bot: BotConfig,
  thread: { kind: ThreadKind; taskId?: string },
): Extension[] {
    const extensions = this.extensionsFor(bot);
    const kernelThreadExts = this.userExtensions?.runtimeExtensionsForThread?.(bot, thread) ?? [];
    const appendKernel = (list: Extension[]) => {
      let next = list;
      for (const extra of kernelThreadExts) {
        if (!next.includes(extra)) next = appendBeforeFitImages(next, extra);
      }
      return next;
    };
    const feishuSend = feishuSendVisible(this.db, bot.id) ? this.extensions.get(FEISHU_SEND_EXTENSION) : undefined;
    if (thread.kind === 'dm') return appendKernel(appendBeforeFitImages(extensions, feishuSend));
    const withoutSwarm = extensions.filter((ext) => ext.name !== 'swarm');
    if (thread.kind !== 'task') return appendKernel(withoutSwarm);
    if (isRoutineWorkerSession(thread)) {
      return appendKernel(
        appendBeforeFitImages(
          appendBeforeFitImages(withoutSwarm, this.extensions.get(ROUTINE_WORKER_EXTENSION)),
          feishuSend,
        ),
      );
    }
    if (isSwarmMemberSession(thread)) {
      return appendKernel(appendBeforeFitImages(withoutSwarm, this.extensions.get(SWARM_WORKER_EXTENSION)));
    }
    if (isSwarmCoordinatorSession(thread)) {
      return appendKernel(appendBeforeFitImages(withoutSwarm, this.extensions.get(SWARM_COORDINATOR_EXTENSION)));
    }
    return appendKernel(withoutSwarm);
  }
