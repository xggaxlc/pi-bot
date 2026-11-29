import { GenerationTask, hook } from '@earendil-works/pi-durable';
import type { PluginServices } from '../runtime/services.js';
import { conversationKey } from '../runtime/ids.js';

/**
 * G-7 用量采集（R-01 段 2）的「一轮正常结束」挂点。
 *
 * `generation` 的 `afterRun` 在**答案已经提交、输入已经 `done`** 之后触发（pi-durable `GenerationHooks`），
 * 那一刻 `pi.usage` 一定是这一轮的最新值——差量账本要的就是这个时机。它也是 DM 唯一看得见的收口：DM 的
 * run 循环在 pi-durable 里，平台没有自己的「DM 轮末」回调。
 *
 * 三条：
 *
 * 1. **挂在这个扩展里、不新开一个插件 id**：`afterRun` 是按 agent 文档里存的**扩展名**、在当前注册表里解析的
 *    （`agentHooks`），而 `platform` 是 `alwaysOn`、每个会话的 agent 文档里都已经有它。新开一个插件 id 的话，
 *    已经存在的会话要等下一次重冻（reset / 压缩 / 改设置）才会选上它，于是「上线当天一条都没记上」。
 * 2. **不请求 run-end task**：返回 `undefined`。返回任务会让这一轮一直「忙」到那些任务终态，那是别的语义。
 * 3. **失败吞掉**：钩子抛错会被 harness 记成 `extension_error`，但记账失败不该在日志里冒充成扩展坏了——
 *    `services.recordUsage` 自己已经 `warn` 过，这里只等它。
 */
export function createUsageHook(services: Pick<PluginServices, 'recordUsage'>) {
  return hook(GenerationTask, {
    afterRun: async (_run, api) => {
      await services.recordUsage?.(conversationKey(api.conversationId));
      return undefined;
    },
  });
}
