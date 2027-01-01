import type { PluginServices } from '../../services.js';
import {
  ASSIGNMENT_ASSIGN_REFUSAL,
  ASSIGNMENT_MESSAGE_TASK_REFUSAL,
  ASSIGNMENT_SEND_MESSAGE_REFUSAL,
  ASSIGNMENT_SPAWN_REFUSAL,
  SUBAGENT_ASSIGN_REFUSAL,
  SUBAGENT_MESSAGE_TASK_REFUSAL,
  SUBAGENT_SEND_MESSAGE_REFUSAL,
  SUBAGENT_SPAWN_REFUSAL,
  SWARM_ASSIGN_REFUSAL,
  SWARM_CANCEL_REFUSAL,
  SWARM_COORDINATOR_ASSIGN_REFUSAL,
  SWARM_COORDINATOR_CANCEL_REFUSAL,
  SWARM_COORDINATOR_FOLLOWUP_REFUSAL,
  SWARM_COORDINATOR_MESSAGE_TASK_REFUSAL,
  SWARM_COORDINATOR_PLATFORM_REFUSAL,
  SWARM_COORDINATOR_ROUTINE_REFUSAL,
  SWARM_COORDINATOR_SEND_MESSAGE_REFUSAL,
  SWARM_COORDINATOR_SPAWN_REFUSAL,
  SWARM_EXT_REFUSAL,
  SWARM_FOLLOWUP_REFUSAL,
  SWARM_MESSAGE_TASK_REFUSAL,
  SWARM_PLATFORM_REFUSAL,
  SWARM_REPORT_TO_USER_REFUSAL,
  SWARM_ROUTINE_REFUSAL,
  SWARM_SEND_MESSAGE_REFUSAL,
  SWARM_SKILL_PROMOTE_REFUSAL,
  SWARM_SPAWN_REFUSAL,
} from '../../session-kind.js';
import { allowedToolsForKind, ROUTINE_WRITE_TOOL_NAMES } from '../formatting.js';
import type {
  AcpBridgeSessionContext,
  AcpBridgeSessionKind,
  AcpPlatformBridgeOptions,
  BridgeToolResult,
} from '../types.js';
import { awaitBridgeToolApproval } from '../bridge-approval.js';
import { isBackgroundJobBridgeTool, runBackgroundJobBridgeTool } from './background-jobs.js';
import { isBrowserBridgeTool, runBrowserBridgeTool } from './browser.js';
import { isFollowUpBridgeTool, runFollowUpBridgeTool } from './followups.js';
import {
  isPlatformMcpBridgeTool,
  runPlatformMcpCallTool,
  runPlatformMcpListTool,
} from './mcp.js';
import { runMemoryFilesTool, runMemorySearchTool, runMemoryTool } from './memory.js';
import { resolveAcpWorkspaceRoot, runReportToUserTool, runSendFileTool, runSendMessageTool } from './messaging.js';
import { runPlatformAdminBridgeTool } from './platform-admin.js';
import { RemoteBashHost, runEnvListTool, runListBotsTool } from './platform.js';
import { isRemoteFileBridgeTool, runRemoteFileBridgeTool } from './remote-files.js';
import {
  runListSecretsTool,
  runRequestSecretTool,
  runSecretBashTool,
} from './secrets.js';
import { isSkillBridgeTool, runSkillBridgeTool } from './skills.js';
import { isTodoBridgeTool, runTodoBridgeTool } from './todos.js';
import {
  runRoutineCancelRunTool,
  runRoutineCompleteTool,
  runRoutineCreateTool,
  runRoutineDeleteTool,
  runRoutineHistoryTool,
  runRoutineListTool,
  runRoutinePauseTool,
  runRoutineResumeTool,
  runRoutineRunNowTool,
  runRoutineUpdateTool,
} from './routines.js';
import {
  runAssignTaskTool,
  runCancelSubagentTool,
  runCancelTaskTool,
  runListTasksTool,
  runMessageTaskTool,
  runSpawnSubagentTool,
} from './tasks.js';
import {
  runSwarmManagementBridgeTool,
  runSwarmPostBridgeTool,
  runSwarmReadBridgeTool,
  runSwarmStatusBridgeTool,
  SWARM_BOARD_TOOL_REFUSAL,
  SWARM_MANAGEMENT_DM_ONLY_REFUSAL,
} from './swarm.js';

const ROUTINE_WORKER_REFUSAL =
  '不能在定时任务执行会话内部新建、修改、触发或删除定时任务（防止递归衍生）。把建议怎么调整写进 routine_complete 的 summary（notify: true），交给主对话决定。';
const ROUTINE_ASSIGN_REFUSAL_TEXT =
  '定时任务的执行会话里不能派任务。执行类的活在这一轮做完能做的；做不完的、要修的、需要别的 Bot 接手的，写进 routine_complete 的 summary（notify: true）交给主对话。';
const ROUTINE_MESSAGE_TASK_REFUSAL_TEXT =
  '定时任务的执行会话里不能给已有任务补话，也不能让停住的任务继续。这一轮做完能做的；要追加要求或要它接着跑的，写进 routine_complete 的 summary（notify: true）交给主对话。';
const ROUTINE_SEND_MESSAGE_REFUSAL_TEXT =
  '定时任务的执行会话里不能给其他 Bot 发消息。把需要处理的结论写进 routine_complete 的 summary（notify: true），交给主对话决定。';
const ROUTINE_SPAWN_REFUSAL_TEXT =
  '定时任务的执行会话里不能开分身。执行类的活在这一轮做完能做的；做不完的、要修的，写进 routine_complete 的 summary（notify: true）交给主对话。';
const NON_ROUTINE_COMPLETE_REFUSAL = 'routine_complete 只能在定时任务的执行会话里用。';

/** 原生跟进提醒工具（`src/plugins/followup.ts`）：Swarm 成员会话拿到与原生会话同一条拒绝文案。 */
const FOLLOWUP_TOOL_NAMES = new Set(['followup_set', 'followup_cancel', 'followup_list']);

/** 后台命令管理工具：仅主对话与任务会话开放，其余会话拒绝并说明原因。 */
const BACKGROUND_JOB_TOOL_NAMES = new Set(['bg_job_start', 'bg_job_list', 'bg_job_logs', 'bg_job_stop']);

/** 功能扩展管理工具（`src/plugins/extensions-mgmt.ts` 的 5 个）：同上。 */
const EXT_MANAGEMENT_TOOL_NAMES = new Set(['ext_inspect', 'ext_save', 'ext_test', 'ext_apply', 'ext_manage']);

function refuseDisallowedTool(sessionKind: AcpBridgeSessionKind, toolName: string): BridgeToolResult {
  if (toolName === 'routine_complete') {
    return {
      text: NON_ROUTINE_COMPLETE_REFUSAL,
      isError: true,
    };
  }
  if (toolName === 'skill_promote' && (sessionKind === 'swarm' || sessionKind === 'swarm_coordinator')) {
    return { text: SWARM_SKILL_PROMOTE_REFUSAL, isError: true };
  }
  if (FOLLOWUP_TOOL_NAMES.has(toolName)) {
    if (sessionKind === 'swarm') return { text: SWARM_FOLLOWUP_REFUSAL, isError: true };
    if (sessionKind === 'swarm_coordinator') return { text: SWARM_COORDINATOR_FOLLOWUP_REFUSAL, isError: true };
    if (sessionKind === 'subagent' || sessionKind === 'routine') {
      return { text: '分身或定时任务会话不支持设置跟进提醒，请在主对话或任务会话中使用。', isError: true };
    }
  }
  if (BACKGROUND_JOB_TOOL_NAMES.has(toolName)) {
    return {
      text: '分身、Swarm 或定时任务会话不支持使用平台后台命令（避免错位唤醒），仅主对话与任务会话开放；请改用同步命令执行。',
      isError: true,
    };
  }
  if (sessionKind === 'swarm_coordinator') {
    if (toolName === 'assign_task') return { text: SWARM_COORDINATOR_ASSIGN_REFUSAL, isError: true };
    if (toolName === 'message_task') return { text: SWARM_COORDINATOR_MESSAGE_TASK_REFUSAL, isError: true };
    if (toolName === 'send_message') return { text: SWARM_COORDINATOR_SEND_MESSAGE_REFUSAL, isError: true };
    if (toolName === 'spawn_subagent') return { text: SWARM_COORDINATOR_SPAWN_REFUSAL, isError: true };
    if (toolName === 'cancel_task' || toolName === 'cancel_subagent') {
      return { text: SWARM_COORDINATOR_CANCEL_REFUSAL, isError: true };
    }
    if (ROUTINE_WRITE_TOOL_NAMES.has(toolName)) {
      return { text: SWARM_COORDINATOR_ROUTINE_REFUSAL, isError: true };
    }
    if (toolName === 'platform') return { text: SWARM_COORDINATOR_PLATFORM_REFUSAL, isError: true };
    return {
      text: `Error: 协调者工作会话不支持调用工具 ${toolName}。`,
      isError: true,
    };
  }
  if (toolName === 'request_secret') {
    if (sessionKind === 'routine') {
      return {
        text: '定时任务的一次执行不支持等待交互式凭据输入，请在 Bot 设置的凭据库中提前配置该凭据。',
        isError: true,
      };
    }
    return {
      text: '分身、子任务或后台执行会话不支持弹出凭据输入卡片，请在返回结果中说明缺少的环境变量名，或请用户在 Bot 设置的隔离凭据库中提前配置。',
      isError: true,
    };
  }
  if (toolName === 'assign_task') {
    return {
      text:
        sessionKind === 'subagent'
          ? SUBAGENT_ASSIGN_REFUSAL
          : sessionKind === 'swarm'
            ? SWARM_ASSIGN_REFUSAL
            : sessionKind === 'routine'
              ? ROUTINE_ASSIGN_REFUSAL_TEXT
              : ASSIGNMENT_ASSIGN_REFUSAL,
      isError: true,
    };
  }
  if (toolName === 'message_task') {
    return {
      text:
        sessionKind === 'subagent'
          ? SUBAGENT_MESSAGE_TASK_REFUSAL
          : sessionKind === 'swarm'
            ? SWARM_MESSAGE_TASK_REFUSAL
            : sessionKind === 'routine'
              ? ROUTINE_MESSAGE_TASK_REFUSAL_TEXT
              : ASSIGNMENT_MESSAGE_TASK_REFUSAL,
      isError: true,
    };
  }
  if (toolName === 'send_message') {
    return {
      text:
        sessionKind === 'subagent'
          ? SUBAGENT_SEND_MESSAGE_REFUSAL
          : sessionKind === 'swarm'
            ? SWARM_SEND_MESSAGE_REFUSAL
            : sessionKind === 'routine'
              ? ROUTINE_SEND_MESSAGE_REFUSAL_TEXT
              : ASSIGNMENT_SEND_MESSAGE_REFUSAL,
      isError: true,
    };
  }
  if (toolName === 'spawn_subagent') {
    return {
      text:
        sessionKind === 'subagent'
          ? SUBAGENT_SPAWN_REFUSAL
          : sessionKind === 'swarm'
            ? SWARM_SPAWN_REFUSAL
            : sessionKind === 'routine'
              ? ROUTINE_SPAWN_REFUSAL_TEXT
              : ASSIGNMENT_SPAWN_REFUSAL,
      isError: true,
    };
  }
  if (ROUTINE_WRITE_TOOL_NAMES.has(toolName)) {
    return {
      text:
        sessionKind === 'swarm'
          ? SWARM_ROUTINE_REFUSAL
          : sessionKind === 'routine'
            ? ROUTINE_WORKER_REFUSAL
            : '当前会话不能修改或触发定时任务，请在主对话中操作。',
      isError: true,
    };
  }
  if (toolName === 'report_to_user' && sessionKind === 'swarm') {
    return { text: SWARM_REPORT_TO_USER_REFUSAL, isError: true };
  }
  if ((toolName === 'cancel_task' || toolName === 'cancel_subagent') && sessionKind === 'swarm') {
    return { text: SWARM_CANCEL_REFUSAL, isError: true };
  }
  if (toolName === 'swarm') {
    return { text: SWARM_MANAGEMENT_DM_ONLY_REFUSAL, isError: true };
  }
  if (toolName === 'swarm_post' || toolName === 'swarm_read' || toolName === 'swarm_status') {
    return { text: SWARM_BOARD_TOOL_REFUSAL, isError: true };
  }
  if (sessionKind === 'swarm') {
    if (toolName === 'platform') return { text: SWARM_PLATFORM_REFUSAL, isError: true };
    if (EXT_MANAGEMENT_TOOL_NAMES.has(toolName)) return { text: SWARM_EXT_REFUSAL, isError: true };
  }
  return {
    text: `Error: 当前会话（${sessionKind}）不支持调用工具 ${toolName}`,
    isError: true,
  };
}

import type { OneShotApprovalScope } from '../approval-ticket.js';

export interface DispatchBridgeToolDeps {
  getServices: () => PluginServices | undefined;
  options: AcpPlatformBridgeOptions;
  remoteBash: RemoteBashHost;
  getTurnAbort?: (conversationId: string) => AbortSignal | undefined;
  isTurnAborted?: (conversationId: string) => boolean;
  consumeOneShotApproval?: (scope: OneShotApprovalScope, tool: string, args: Record<string, unknown>) => boolean;
}

export async function dispatchBridgeTool(
  deps: DispatchBridgeToolDeps,
  context: AcpBridgeSessionContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const services = deps.getServices();
  if (!services) {
    return { text: 'Error: 平台服务尚未就绪', isError: true };
  }
  const bot = services.store.getBot(context.botId);
  if (!bot) {
    return { text: `Error: Bot ${context.botId} 不存在`, isError: true };
  }

  const allowed = allowedToolsForKind(context.sessionKind);
  if (!allowed.has(toolName)) {
    if (services.kernelAcpTools?.hasTool(toolName)) {
      const dispatchContext: AcpBridgeSessionContext = context.resolveWorkspaceRoot
        ? context
        : {
            ...context,
            resolveWorkspaceRoot: () =>
              resolveAcpWorkspaceRoot(services, bot, context.conversationId, deps.options.acpConfigPath),
          };
      return await services.kernelAcpTools.dispatchTool({
        context: dispatchContext,
        toolName,
        args,
        approve: async (label) => {
          const outcome = await awaitBridgeToolApproval({ deps, services, context: dispatchContext, toolName, args, label });
          if (!outcome.ok) return outcome;
          return {
            ok: true,
            approvalSource: outcome.approvalSource,
            capability: outcome.verdict.capability,
          };
        },
        audit: (entry) => services.db?.audit?.(entry),
      });
    }
    return refuseDisallowedTool(context.sessionKind, toolName);
  }

  if (isRemoteFileBridgeTool(toolName)) {
    return await runRemoteFileBridgeTool(deps, context, bot, toolName, args);
  }
  if (isBrowserBridgeTool(toolName)) {
    return await runBrowserBridgeTool(deps, context, bot, toolName, args);
  }
  if (isSkillBridgeTool(toolName)) {
    return await runSkillBridgeTool(deps, context, bot, toolName, args);
  }
  if (isFollowUpBridgeTool(toolName)) {
    return await runFollowUpBridgeTool(services, context, toolName, args);
  }
  if (isBackgroundJobBridgeTool(toolName)) {
    return await runBackgroundJobBridgeTool(deps, services, context, bot, toolName, args);
  }
  if (isTodoBridgeTool(toolName)) {
    return await runTodoBridgeTool(services, context, toolName, args);
  }
  if (isPlatformMcpBridgeTool(toolName)) {
    return toolName === 'platform_mcp_list'
      ? await runPlatformMcpListTool(deps, args)
      : await runPlatformMcpCallTool(deps, context, bot, args);
  }

  switch (toolName) {
    case 'request_secret':
      return await runRequestSecretTool(services, bot, context.conversationId, args);
    case 'list_secrets':
      return runListSecretsTool(bot.id);
    case 'secret_bash':
      return await runSecretBashTool(deps, context, bot, args);
    case 'memory':
      return await runMemoryTool(services, bot, context.conversationId, args);
    case 'memory_files':
      return await runMemoryFilesTool(services, bot, context.conversationId, args);
    case 'memory_search':
      return await runMemorySearchTool(services, context.conversationId, args);
    case 'send_file':
      return await runSendFileTool(services, bot, context.conversationId, args, deps.options.acpConfigPath);
    case 'env_list':
      return runEnvListTool();
    case 'remote_bash':
      return await deps.remoteBash.runTool(services, context, args);
    case 'list_bots':
      return runListBotsTool(services, bot.id);
    case 'platform':
      return await runPlatformAdminBridgeTool(deps, services, context, args);
    case 'list_tasks':
      return await runListTasksTool(services, bot.id, args, context.conversationId);
    case 'send_message':
      return await runSendMessageTool(services, bot.id, context.conversationId, args);
    case 'assign_task':
      return await runAssignTaskTool(services, context.conversationId, args);
    case 'message_task':
      return await runMessageTaskTool(services, bot.id, context.conversationId, args);
    case 'cancel_task':
      return await runCancelTaskTool(services, bot.id, args, context);
    case 'report_to_user':
      return await runReportToUserTool(services, bot.id, context.conversationId, args);
    case 'spawn_subagent':
      return await runSpawnSubagentTool(services, context.conversationId, args);
    case 'cancel_subagent':
      return await runCancelSubagentTool(services, bot.id, args, context);
    case 'routine_list':
      return runRoutineListTool(services, bot);
    case 'routine_create':
      return await runRoutineCreateTool(services, bot, args);
    case 'routine_update':
      return await runRoutineUpdateTool(services, bot, args);
    case 'routine_pause':
      return await runRoutinePauseTool(services, bot, args);
    case 'routine_resume':
      return await runRoutineResumeTool(services, bot, args);
    case 'routine_delete':
      return await runRoutineDeleteTool(services, bot, args);
    case 'routine_run_now':
      return await runRoutineRunNowTool(services, bot, args);
    case 'routine_cancel_run':
      return await runRoutineCancelRunTool(services, bot, args);
    case 'routine_history':
      return await runRoutineHistoryTool(services, bot, args);
    case 'routine_complete':
      return await runRoutineCompleteTool(context.conversationId, args, deps.options.onRoutineComplete);
    case 'swarm':
      return await runSwarmManagementBridgeTool(services, context, args);
    case 'swarm_post':
      return await runSwarmPostBridgeTool(services, context, args);
    case 'swarm_read':
      return await runSwarmReadBridgeTool(services, context, args);
    case 'swarm_status':
      return await runSwarmStatusBridgeTool(services, context, args);
    default:
      return { text: `Error: 未知工具 ${toolName}`, isError: true };
  }
}
