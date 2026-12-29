import { bool, obj, opt, str, type Schema } from '@earendil-works/pi-schema';

/** `routine_create` 与 `routine_update`（原生侧）共用的 `deliver` 参数描述。 */
export const ROUTINE_DELIVER_DESCRIPTION =
  '送达方式：if_needed（默认，有问题才通知：没事主对话零消息，有事送卡片并叫醒你跟进）/ wake（每次有结果都送卡片并叫醒）/ card（只送卡片，不叫醒）';

const ROUTINE_MODEL_CREATE_DESC =
  '可选：仅覆写本定时任务后台执行模型，不传则跟随 Bot 当前模型。原生 Bot 传 provider/modelId 或唯一模型 id；ACP Bot 传 <modelId> 或 acp:<agentId>/<modelId>（不可跨引擎）';

const ROUTINE_MODEL_UPDATE_DESC =
  '可选：新的后台执行模型（原生 provider/modelId 或唯一 id；ACP <modelId> 或 acp:<agentId>/<modelId>）。传空串 "" 可清除覆写、恢复跟随 Bot 当前模型';

const ROUTINE_THINKING_CREATE_DESC =
  '可选：仅覆写本定时任务后台执行思考等级（off / minimal / low / medium / high / xhigh / max），不传则跟随 Bot 当前等级';

const ROUTINE_THINKING_UPDATE_DESC =
  '可选：新的思考等级（off / minimal / low / medium / high / xhigh / max）。传空串 "" 可清除覆写、恢复跟随 Bot 当前等级';

export function routineListParameters(): Schema {
  return obj({});
}

export function routineCreateParameters(): Schema {
  return obj({
    title: str({ description: '定时任务的标题，一句话说明要做什么' }),
    prompt: str({ description: '每次触发时发给执行会话的完整指令' }),
    kind: opt(str({ description: 'cron / every / at / watch；不传时按给的时间字段推断' })),
    cronExpr: opt(str({ description: 'kind=cron：5 段 cron 表达式，如 "0 9 * * 1-5"' })),
    every: opt(str({ description: 'kind=every / watch：固定间隔，如 "30m"、"2h"' })),
    at: opt(str({ description: 'kind=at：一次性触发时间，ISO 时间或 "in 30m"' })),
    timezone: opt(str({ description: 'IANA 时区，默认取平台设置的时区' })),
    enabled: opt(bool({ description: '创建后是否立即启用，默认启用' })),
    deleteAfterRun: opt(bool({ description: 'kind=at：跑完自动删除这个定时任务' })),
    context: opt(str({ description: '运行上下文：fresh（默认，每次新会话）/ continue（复用上一次的执行会话）' })),
    deliver: opt(str({ description: ROUTINE_DELIVER_DESCRIPTION })),
    model: opt(str({ description: ROUTINE_MODEL_CREATE_DESC })),
    thinkingLevel: opt(str({ description: ROUTINE_THINKING_CREATE_DESC })),
  });
}

export interface RoutineUpdateParameterOptions {
  /**
   * `deliver` 的参数描述覆盖：原生工具沿用默认长文案，ACP 桥对外一直是短文案，
   * 由调用方显式传入，不在共享模块里按调用方分支。
   */
  deliverDescription?: string;
}

export function routineUpdateParameters(options: RoutineUpdateParameterOptions = {}): Schema {
  return obj({
    id: str({ description: '定时任务 id（routine_list 可以查）' }),
    title: opt(str({ description: '新的标题' })),
    prompt: opt(str({ description: '新的触发指令' })),
    kind: opt(str({ description: '新的调度类型：cron / every / at / watch' })),
    cronExpr: opt(str({ description: 'kind=cron：新的 5 段 cron 表达式' })),
    every: opt(str({ description: 'kind=every / watch：新的固定间隔，如 "30m"' })),
    at: opt(str({ description: 'kind=at：新的一次性触发时间' })),
    timezone: opt(str({ description: '新的 IANA 时区' })),
    enabled: opt(bool({ description: 'true 启用 / false 暂停' })),
    deleteAfterRun: opt(bool({ description: 'kind=at：跑完是否自动删除' })),
    deliver: opt(str({ description: options.deliverDescription ?? ROUTINE_DELIVER_DESCRIPTION })),
    model: opt(str({ description: ROUTINE_MODEL_UPDATE_DESC })),
    thinkingLevel: opt(str({ description: ROUTINE_THINKING_UPDATE_DESC })),
  });
}

/** `routine_pause` / `routine_resume` / `routine_delete` / `routine_run_now` / `routine_cancel_run` / `routine_history` 共用。 */
export function routineIdParameters(): Schema {
  return obj({ id: str({ description: '定时任务 id（routine_list 可以查）' }) });
}

export function routineCompleteParameters(): Schema {
  return obj({
    notify: bool({ description: 'true = 有需要用户知道或处理的问题，送到主对话由主对话处理；false = 没事，不找人。' }),
    summary: str({ description: '一两句结论，写进执行记录；notify 为 true 时也是送到主对话的正文。' }),
  });
}
