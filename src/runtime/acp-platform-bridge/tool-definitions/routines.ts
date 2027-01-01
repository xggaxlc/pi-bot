import { createRoutineWorkerPlugin } from '../../../plugins/routine-worker.js';
import { createSchedulePlugin } from '../../../plugins/schedule.js';
import type { PluginServices } from '../../services.js';
import { projectPluginTools, projectSinglePluginTool } from '../plugin-adapter.js';
import type { McpToolDef } from '../types.js';

/**
 * `routine_update.deliver` 的描述在 ACP 桥历来是短文案（原生侧是长文案）。
 * 显式覆写以保留两边各自的对外文案逐字不变。
 */
const ACP_ROUTINE_UPDATE_DELIVER_DESCRIPTION = '送达方式：if_needed / wake / card';

const SCHEDULE_TOOL_ORDER = [
  'routine_list',
  'routine_create',
  'routine_update',
  'routine_pause',
  'routine_resume',
  'routine_delete',
  'routine_run_now',
  'routine_cancel_run',
  'routine_history',
] as const;

/** 复用原生 `schedule` 与 `routine-worker` 插件的工具定义（单一来源，保留既有固定顺序）。 */
export function buildRoutineToolDefinitions(): McpToolDef[] {
  const scheduleDefs = projectPluginTools(createSchedulePlugin({} as PluginServices), {
    names: SCHEDULE_TOOL_ORDER,
    overrides: {
      routine_update: {
        properties: {
          deliver: {
            type: 'string',
            description: ACP_ROUTINE_UPDATE_DELIVER_DESCRIPTION,
          },
        },
      },
    },
  });
  const completeDef = projectSinglePluginTool(createRoutineWorkerPlugin(), 'routine_complete');
  return [...scheduleDefs, completeDef];
}
