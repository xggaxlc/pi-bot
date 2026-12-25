/**
 * `share_workspace` 的落库逻辑：校验 → 写一条**只显示**的 `app.workspace-share` entry 到 Bot 的主对话。
 *
 * 为什么单独一个模块而不是塞进 `collab-service.ts`：它跟派任务、传话、进度无关，唯一的共同点是
 * 「往某个会话里写一条不进模型上下文的 entry」。放在这里，校验规则（路径 / 环境 / 会话类型）可以脱离整个平台
 * 单测，`test/workspace-share.test.ts` 用一个假 harness 就能跑。
 *
 * 边界（与产品口径一致，不要放宽）：
 *   1. **只在 Bot 的主对话**可用。任务会话、分身会话、定时任务的执行会话里调用直接拒 —— 那些会话属于某一次
 *      执行，卡片属于用户的聊天记录，写进去用户也看不见（`report_to_user` 在那些会话里是折进上一级卡片的，
 *      工作区卡片没有那样的折叠位置）。群聊入口还没有，先按「非主对话一律拒」处理。
 *   2. 路径必须在**目标机器**上的绝对路径。本机（`isLocalEnvId`）额外 stat 存在性；远程只校验环境存在且启用，
 *      **绝不在本机 stat 远程路径**（那会把「远程有、本机没有」判成失败）。
 *   3. 路径可以在 Bot 私有目录（`bots/<id>/home`）之外：用户会让 Bot 去别的项目改代码，这里只记字符串，
 *      不移动、不复制、不读目录内容、不参与 `resolveCwd`。
 *
 * 判定「这是不是主对话」**只读会话文档**（`thread.kind === 'dm'`），不 `ensureDmThread`：后者会顺手把 DM 建出来，
 * 于是「在别处被拒的一次调用」会凭空给这个 Bot 造一个空主对话（review 实测 threads 0 → 1）。
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { Harness } from '@earendil-works/pi-durable';
import type { BotConfig } from '../domain/types.js';
import { getEnvironment } from '../domain/environments.js';
import { WORKSPACE_NOTE_MAX, checkSharePath, clipShareNote, inspectLocalDirectory } from '../domain/workspace-path.js';
import type { WorkspaceShareEntryData } from '../contracts/workspace-share.js';
import { isLocalEnvId, resolveConversationEnvId } from './conversation-env.js';
import { AppThread } from '../domain/docs.js';
import type { ThreadDoc } from '../domain/docs.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import { isAssignmentSession, isRoutineWorkerSession, isSubagentSession, isSwarmMemberSession } from './session-kind.js';

const ctx: Context = BACKGROUND_CONTEXT;

/** 这张卡写没写成；`code` 只给测试与日志看，模型看到的是 `message`。 */
export type WorkspaceShareCode =
  | 'written'
  | 'bad_args'
  | 'no_bot'
  | 'bad_session'
  | 'no_dir'
  | 'no_env'
  | 'write_failed';

export interface WorkspaceShareInput {
  /** 谁在分享：卡片只会写进它的主对话。 */
  fromBotId: string;
  /** 调用发生的会话（主对话才放行）。 */
  conversationId: string;
  /** 目标机器上的绝对路径，原样（未校验）。 */
  path: string;
  /** 一句备注，可选。 */
  note?: string;
}

export interface WorkspaceShareResult {
  ok: boolean;
  code: WorkspaceShareCode;
  message: string;
  /** 写成功时那条 entry 的 id。 */
  entryId?: string;
}

/** 只读会话文档，不建会话（见文件头第 3 段）。 */
export interface WorkspaceShareDeps {
  store: { getBot(botId: string): BotConfig | undefined };
  harness: () => Harness;
}

const NO_BOT_MESSAGE = '无法确定当前 Bot。这次没有写出。';
const WRITE_FAILED_MESSAGE = '工作区卡片没有写出：会话写入失败。请稍后重试，或直接把路径写在回复里。';

/** 不是主对话时的拒绝文案：说清是哪种会话，并给出下一步（模型只会在那里读到这句话）。 */
export function workspaceShareSessionRefusal(thread: Pick<ThreadDoc, 'taskId' | 'kind'> | undefined): string {
  const tail = '这次没有写出。';
  if (isRoutineWorkerSession(thread)) {
    return `定时任务的执行会话里不能发工作区卡片：它只会出现在这次执行里，用户看不到。需要让用户看某个目录，把路径写进 routine_complete 的 summary。${tail}`;
  }
  if (isSubagentSession(thread)) {
    return `分身会话里不能发工作区卡片：它属于主对话，不属于这次执行。把路径和结论写在最后一条回复里。${tail}`;
  }
  if (isSwarmMemberSession(thread)) {
    return `Swarm成员会话里不能发工作区卡片：它属于主对话。请用 swarm_post 把路径贴到共享消息板并直接 @下一棒成员（最终结果、卡住或需协调时 @coordinator；不确定成员名先调 swarm_status）。${tail}`;
  }
  if (isAssignmentSession(thread)) {
    return `任务会话里不能发工作区卡片：它属于主对话，不属于这次执行。把路径和结论写在最后一条回复里，要用户拍板或看进度用 report_to_user。${tail}`;
  }
  return `工作区卡片只能在 Bot 的主对话里发（这次调用来自其他会话）。${tail}`;
}

/**
 * 分享一个工作区目录：写一条 `app.workspace-share`（`type: 'write'`，无 `model`，不进模型上下文）。
 *
 * 顺序是刻意的：先认会话（非主对话直接拒，连路径都不校验 —— 那些会话里写不出卡片，校验通过也没意义），
 * 再校验参数与机器，最后才写。
 */
export async function shareWorkspace(
  deps: WorkspaceShareDeps,
  input: WorkspaceShareInput,
  options: { now?: number } = {},
): Promise<WorkspaceShareResult> {
  const now = options.now ?? Date.now();
  const bot = deps.store.getBot(input.fromBotId);
  if (!bot) return { ok: false, code: 'no_bot', message: NO_BOT_MESSAGE };

  const source = String(input.conversationId ?? '');
  /** 读会话文档；读不出来当「没有文档」（这条链路不该因为读不到文档就 500，也不该顺手建一个会话）。 */
  const snapshot = async (): Promise<ThreadDoc | undefined> => {
    try {
      return await deps.harness().snapshot(AppThread, conversationIdOf(source), ctx);
    } catch {
      return undefined;
    }
  };

  const thread = await snapshot();
  // 会话 id 由调用方给：文档里的 botId 对不上就不能写（否则 B 的卡片会落进 A 的聊天）。
  if (thread?.botId && thread.botId !== bot.id) return { ok: false, code: 'no_bot', message: NO_BOT_MESSAGE };
  if (thread?.kind !== 'dm') {
    return { ok: false, code: 'bad_session', message: workspaceShareSessionRefusal(thread) };
  }

  const checked = checkSharePath(input.path);
  if (!checked.ok) return { ok: false, code: 'bad_args', message: `${checked.message}这次没有写出。` };
  const path = checked.path;

  // 环境与「工作区」区同一条解析链：会话 `env` ?? Bot 的 `defaultEnv` ?? `local`。
  const envId = resolveConversationEnvId(thread.env, bot.defaultEnv);
  /** 卡片上显示的环境名（远程机器名；本机留空，前端按「本机」画）。 */
  let envName = '';
  if (isLocalEnvId(envId)) {
    const problem = inspectLocalDirectory(path);
    if (problem) return { ok: false, code: 'no_dir', message: `${problem.message}。这次没有写出。` };
  } else {
    const env = getEnvironment(envId);
    if (!env || env.enabled === false) {
      return { ok: false, code: 'no_env', message: `运行环境「${envId}」不存在或已停用，这次没有写出。` };
    }
    // 远程路径只做形状校验（上面已经做过），不在本机 stat：那会把「远程有、本机没有」判成失败。
    envName = env.name || envId;
  }

  const note = clipShareNote(input.note);
  const clipped = Array.from(String(input.note ?? '').trim()).length > WORKSPACE_NOTE_MAX;
  const data: WorkspaceShareEntryData = {
    botId: bot.id,
    envId,
    path,
    ...(envName ? { envName } : {}),
    ...(note ? { note } : {}),
    at: now,
  };

  try {
    const conversation = await deps.harness().conversation(conversationIdOf(source), ctx);
    if (!conversation) return { ok: false, code: 'write_failed', message: WRITE_FAILED_MESSAGE };
    const submission = await conversation.submit(
      { type: 'write', entry: { kind: 'app.workspace-share', data: data as unknown as JsonValue } },
      ctx,
    );
    const settled = (await submission.wait(ctx)) as { entry?: unknown };
    const entryId = settled.entry === undefined || settled.entry === null ? undefined : String(settled.entry);
    return {
      ok: true,
      code: 'written',
      message:
        `已在这条聊天发出工作区卡片：${path}（${envName || '本机'}）。` +
        '卡片只展示路径与备注，不贴代码；用户可一键在 VS Code 中打开或复制路径。' +
        (clipped ? `备注超过 ${WORKSPACE_NOTE_MAX} 字，超出部分已省略。` : ''),
      ...(entryId === undefined ? {} : { entryId }),
    };
  } catch {
    return { ok: false, code: 'write_failed', message: WRITE_FAILED_MESSAGE };
  }
}
