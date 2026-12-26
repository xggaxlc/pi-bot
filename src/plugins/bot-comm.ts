import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import type { JsonValue } from '@earendil-works/chord/json';
import { arr, bool, obj, opt, str } from '@earendil-works/pi-schema';
import { AppThread } from '../domain/docs.js';
import { conversationKey } from '../domain/conversation-id.js';
import { isLocalEnvId, resolveConversationEnvId } from '../runtime/conversation-env.js';
import {
  SWARM_CANCEL_REFUSAL,
  SWARM_COORDINATOR_CANCEL_REFUSAL,
  SWARM_COORDINATOR_SEND_MESSAGE_REFUSAL,
  isSwarmCoordinatorSession,
  isSwarmMemberSession,
} from '../runtime/session-kind.js';
import { listBotSecrets } from '../domain/secrets.js';
import type { PluginServices } from '../runtime/services.js';
import { stopAllMessage } from '../runtime/work.js';
import { renderPrompt } from '../prompts/render.js';
import { externalSourceDisplayName } from '../contracts/external-mcp.js';

/**
 * The replacement for `delegate_task`: tasks are created immediately and report back through the
 * delegator's inbox. Nothing here blocks on another bot.
 */
export function createBotCommPlugin(services: PluginServices) {
  const assignTask = defineTool({
    name: 'assign_task',
    description: renderPrompt('tools/assign_task'),
    parameters: obj({
      to: str({ description: '目标 Bot id，先 tool_search 查 Bot 列表。' }),
      title: str({ description: '一句话标题。' }),
      spec: str({ description: '任务书，必须自包含：要什么、验收标准、相关路径；对方看不到当前会话。' }),
      priority: opt(str({ description: 'low / normal / high，默认 normal。' })),
    }),
    execute: async (rawArgs, api, _ctx) => {
      const args = rawArgs as { to?: string; title?: string; spec?: string; priority?: string };
      const result = await services.assignTask({
        fromConversationId: conversationKey(api.conversationId),
        toBotId: (args.to ?? '').trim(),
        title: (args.title ?? '').trim(),
        spec: (args.spec ?? '').trim(),
        priority: args.priority === 'low' || args.priority === 'high' ? args.priority : 'normal',
        fromTool: true,
      });
      return {
        output: [{ type: 'text' as const, text: result.message }],
        isError: !result.ok,
        // Structured fields for the UI: without `to`/`title` the hand-off banner has to wait for the board row
        // to arrive and falls back to a neutral label until then (D44).
        details: {
          taskId: result.task?.id ?? null,
          to: result.task?.toBotId ?? null,
          title: result.task?.title ?? null,
        },
      };
    },
  });

  const messageTask = defineTool({
    name: 'message_task',
    deferred: true,
    description: renderPrompt('tools/message_task'),
    parameters: obj({
      taskId: str({ description: '任务 id。' }),
      text: str({ description: '要追加的话，可以借此改需求。' }),
      mode: opt(
        str({
          description:
            '默认 interrupt：任务未开跑时撤回派单，在跑时打断当前轮并立即处理；steer 在下一个工具边界改计划；followUp 等这一轮结束再说。',
        }),
      ),
    }),
    execute: async (rawArgs, api, _ctx) => {
      const args = rawArgs as { taskId?: string; text?: string; mode?: string };
      const mode =
        args.mode === 'steer' || args.mode === 'followUp' || args.mode === 'interrupt' ? args.mode : 'interrupt';
      const conversationId = conversationKey(api.conversationId);
      const thread = await services.whoIs(conversationId);
      const result = await services.messageTask({
        taskId: (args.taskId ?? '').trim(),
        text: (args.text ?? '').trim(),
        mode,
        fromBotId: thread.bot.id,
        // The calling session: a routine worker (`sched:`) is refused in `work.ts` (D231);
        // a work-order or subagent session is refused there too (D260).
        fromConversationId: conversationId,
      });
      return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
    },
  });

  const cancelTask = defineTool({
    name: 'cancel_task',
    deferred: true,
    // 说清它到底做了什么：撤得掉的是「排队中的派发」，撤不掉的是已经开跑的那一轮（实测过：以前界面说
    // 已取消，执行方照样跑完并产出结果）。
    description: renderPrompt('tools/cancel_task'),
    parameters: obj({
      taskId: str({ description: '任务 id。' }),
      reason: opt(str({ description: '可选，撤销的原因。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { taskId?: string; reason?: string };
      const doc = typeof api?.snapshot === 'function' ? await api.snapshot(AppThread, api.conversationId, ctx) : undefined;
      if (doc?.kind === 'task' && isSwarmMemberSession(doc)) {
        return { output: [{ type: 'text' as const, text: SWARM_CANCEL_REFUSAL }], isError: true };
      }
      if (doc?.kind === 'task' && isSwarmCoordinatorSession(doc)) {
        return { output: [{ type: 'text' as const, text: SWARM_COORDINATOR_CANCEL_REFUSAL }], isError: true };
      }
      const thread = await services.whoIs(conversationKey(api.conversationId));
      const result = await services.cancelTask({
        taskId: (args.taskId ?? '').trim(),
        reason: (args.reason ?? '').trim(),
        fromBotId: thread.bot.id,
      });
      return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
    },
  });

  const stopAllWork = defineTool({
    name: 'stop_all_work',
    // 中文比英文紧凑：五条边界（含下游 / 只在主会话 / 不停定时 / 不停别人的 / 不可撤销）都留在这 90 字里。
    description: renderPrompt('tools/stop_all_work'),
    parameters: obj({ reason: opt(str({ description: '可选，记下来的停止原因。' })) }),
    execute: async (rawArgs, api, _ctx) => {
      const args = rawArgs as { reason?: string };
      const conversationId = conversationKey(api.conversationId);
      const { bot } = await services.whoIs(conversationId);
      // 工单会话、分身会话、`sched:` 定时会话里没有「这个 Bot 的全部工作」这个概念：那里停一项用 cancel_task /
      // cancel_subagent。不执行，也不偷偷降级成停一项。
      if (!(await services.isBotDm(bot.id, conversationId))) {
        return {
          output: [
            {
              type: 'text' as const,
              text: '全部停止只能从主对话调用。要停当前任务用 cancel_task，要停一个分身用 cancel_subagent。',
            },
          ],
          isError: true,
        };
      }
      const result = await services.stopAllWork({
        botId: bot.id,
        conversationId,
        reason: (args.reason ?? '').trim() || undefined,
        // 调用者就是这一轮自己的工具（G-60）：平台不能在这里 `await conversation.abort()`——它等的是「本会话 idle」，
        // 而正在跑这个工具的 tool task 就是它要等的那批 work 之一，自己等自己（实测 4 分钟不返回）。
        fromOwnRun: true,
      });
      const text =
        stopAllMessage({
          tasks: result.stopped.tasks.length,
          subagents: result.stopped.subagents.length,
          // 平台在动手前读的那一位，不是「一项都没停所以肯定停了这一轮」的反推（G-25）。
          turn: result.turn,
          truncated: result.truncated,
          backgroundJobs: result.stopped.backgroundJobs?.length ?? 0,
        }) || '没有在跑的工作。';
      return {
        output: [{ type: 'text' as const, text }],
        details: JSON.parse(JSON.stringify(result)) as JsonValue,
        // 这一轮就停在这个边界上：工具结果交付给模型之后**不再要第二次请求**。没有它，模型会自己接一句收尾，
        // 「已经停掉了，但你还在等这一轮」——G-60 的另一半（这一轮必须真的结束）。
        control: { terminate: true },
      };
    },
  });

  const spawnSubagent = defineTool({
    name: 'spawn_subagent',
    description: renderPrompt('tools/spawn_subagent'),
    parameters: obj({
      spec: str({ description: '自包含的任务说明或追加要求：目标、现状、相关文件；分身看不到当前会话。' }),
      title: opt(str({ description: '一句话标题，显示在工作卡上。' })),
      done: opt(str({ description: '做完的判据，写给分身看。' })),
      continueId: opt(
        str({ description: '向运行中分身插话（默认打断当前轮立即处理，可配 mode 选 steer/followUp），或把已结束（完成/失败/超时/取消）的分身在原分身会话里重新拉起接着做下一轮；填该分身最新一轮的 runId（sa…），优先续用而非重开。' }),
      ),
      mode: opt(
        str({
          description:
            '仅运行中插话生效：interrupt 打断当前轮并立即处理（默认）；steer 在下一个工具边界改计划；followUp 等这一轮结束再说。',
        }),
      ),
      model: opt(str({ description: '可选，指定分身使用的模型（如 provider/modelId 或模型 id）；省略则继承当前 Bot 的模型。' })),
      thinkingLevel: opt(
        str({ description: '可选，思考等级：off / minimal / low / medium / high / xhigh / max；省略则继承当前 Bot 的思考等级。' }),
      ),
    }),
    execute: async (rawArgs, api, _ctx) => {
      const args = rawArgs as {
        spec?: string;
        title?: string;
        done?: string;
        continueId?: string;
        mode?: string;
        model?: string;
        thinkingLevel?: string;
      };
      const mode =
        args.mode === 'steer' || args.mode === 'followUp' || args.mode === 'interrupt' ? args.mode : 'interrupt';
      const result = await services.spawnSubagent({
        conversationId: conversationKey(api.conversationId),
        spec: (args.spec ?? '').trim(),
        title: args.title,
        done: args.done,
        continueId: args.continueId,
        mode,
        model: args.model,
        thinkingLevel: args.thinkingLevel,
      });
      return {
        output: [{ type: 'text' as const, text: result.message }],
        isError: !result.ok,
        details: { runId: result.runId ?? null },
      };
    },
  });

  const cancelSubagent = defineTool({
    name: 'cancel_subagent',
    deferred: true,
    description: renderPrompt('tools/cancel_subagent'),
    parameters: obj({
      runId: str({ description: '分身 id，spawn_subagent 返回的 sa… 那一串。' }),
      reason: opt(str({ description: '可选，停掉的原因。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { runId?: string; reason?: string };
      const doc = typeof api?.snapshot === 'function' ? await api.snapshot(AppThread, api.conversationId, ctx) : undefined;
      if (doc?.kind === 'task' && isSwarmMemberSession(doc)) {
        return { output: [{ type: 'text' as const, text: SWARM_CANCEL_REFUSAL }], isError: true };
      }
      if (doc?.kind === 'task' && isSwarmCoordinatorSession(doc)) {
        return { output: [{ type: 'text' as const, text: SWARM_COORDINATOR_CANCEL_REFUSAL }], isError: true };
      }
      const thread = await services.whoIs(conversationKey(api.conversationId));
      const result = await services.cancelSubagent({
        runId: (args.runId ?? '').trim(),
        reason: (args.reason ?? '').trim() || undefined,
        fromBotId: thread.bot.id,
      });
      return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
    },
  });

  const listTasks = defineTool({
    name: 'list_tasks',
    description: renderPrompt('tools/list_tasks'),
    parameters: obj({
      status: opt(str({ description: 'queued / running / completed / failed / cancelled / timeout；省略列全部。' })),
      botId: opt(
        str({
          description: '要查哪个 Bot 的任务 id；省略就是你自己。填别人的 id 是跨 Bot 查询，只在确实需要时用。',
        }),
      ),
    }),
    execute: async (rawArgs, api, _ctx) => {
      // 旧签名的 `scope: 'all'` 已被 `botId` 取代：那是「任意 Bot 一个词看全平台标题 / 进度 / 错误」的入口
      // （#536）。这里**显式拒绝**而不是静默降级成「只列自己」—— 静默降级会让模型以为看全了，还在旧的猜测上
      // 继续推理；报错能把「改用 botId」这句话送回模型。返回值里不带任何别的 Bot 的数据。
      const args = rawArgs as { status?: string; botId?: string; scope?: string };
      if (args.scope !== undefined) {
        return {
          output: [
            {
              type: 'text' as const,
              text: 'scope 参数已移除：要查别人的任务请用 botId 显式指定 Bot id；省略 botId 只列自己的。',
            },
          ],
          isError: true,
        };
      }
      const { bot } = await services.whoIs(conversationKey(api.conversationId));
      // 默认仍只列自己；`botId` 是唯一放开跨 Bot 的入口（显式即允许，不做额外权限校验）。
      const targetBotId = (args.botId ?? '').trim() || bot.id;
      const tasks = services.listTasks({
        botId: targetBotId,
        status: (args.status as never) ?? undefined,
      });
      if (tasks.length === 0) return { output: [{ type: 'text' as const, text: '(没有任务)' }] };
      const text = tasks
        .slice(0, 30)
        .map(
          (task) =>
            `#${task.id} [${task.status}] ${task.title}\n  ${externalSourceDisplayName(task.fromBotId)} → ${task.toBotId} · ${new Date(task.createdAt).toLocaleString()}${
              task.progress ? `\n  进度: ${task.progress}` : ''
            }${task.error ? `\n  错误: ${task.error}` : ''}`,
        )
        .join('\n');
      return { output: [{ type: 'text' as const, text }], details: { count: tasks.length } };
    },
  });

  const getTask = defineTool({
    name: 'get_task',
    description: renderPrompt('tools/get_task'),
    parameters: obj({ taskId: str({ description: '任务 id。' }) }),
    execute: async (rawArgs, api, _ctx) => {
      const args = rawArgs as { taskId?: string };
      const task = services.getTask((args.taskId ?? '').trim());
      if (!task) return { output: [{ type: 'text' as const, text: `没有任务 ${args.taskId}` }], isError: true };
      const callerConversationId = api?.conversationId !== undefined ? conversationKey(api.conversationId) : undefined;
      let callerBotId: string | undefined;
      if (callerConversationId !== undefined) {
        callerBotId = services.botIdOf?.(callerConversationId);
        if (!callerBotId && services.whoIs) {
          callerBotId = (await services.whoIs(callerConversationId).catch(() => undefined))?.bot?.id;
        }
      }
      // 任务书（spec）里常有路径、凭据名、验收口径，而 `list_tasks` 的 `botId` 允许显式查任意 Bot 的任务，
      // 知道 Bot id（`list_bots` 就给）就能枚举出 taskId：spec 再不设门就是全平台可读（#500 审稿）。
      // 只对「参与者」和「用户 DM」放行 —— 后者的记录归用户本人，不进其他 Bot 的上下文，所以主对话里排障
      // 照旧看得到全文；身份解析不出来时 fail-closed。
      const isParticipant =
        callerBotId !== undefined && (callerBotId === task.toBotId || callerBotId === task.fromBotId);
      let isUserDm = false;
      if (!isParticipant && callerBotId !== undefined && callerConversationId !== undefined) {
        try {
          isUserDm = await services.isBotDm(callerBotId, callerConversationId);
        } catch {
          isUserDm = false;
        }
      }
      const specVisible = isParticipant || isUserDm;
      const SPEC_MAX = 2000;
      const trimmedSpec = (task.spec ?? '').trim();
      const clippedSpec =
        trimmedSpec.length > SPEC_MAX
          ? `${trimmedSpec.slice(0, SPEC_MAX)}…（已截断，完整内容在执行会话中）`
          : trimmedSpec;
      const text = [
        `#${task.id} ${task.title} [${task.status}]`,
        `发起: ${externalSourceDisplayName(task.fromBotId)} → 执行: ${task.toBotId}`,
        `优先级: ${task.priority} · 深度: ${task.depth}`,
        specVisible && clippedSpec ? `说明:\n${clippedSpec}` : '',
        !specVisible && clippedSpec ? '说明仅参与者可见' : '',
        task.progress ? `进度: ${task.progress}` : '',
        task.result ? `结果:\n${task.result}` : '',
        task.error ? `错误: ${task.error}` : '',
        task.taskConversationId && callerBotId === task.toBotId
          ? `执行会话: ${task.taskConversationId}（仅在需要查看具体执行过程时再用 session_read 读取）`
          : '',
        `创建: ${new Date(task.createdAt).toLocaleString()}`,
      ]
        .filter(Boolean)
        .join('\n');
      return { output: [{ type: 'text' as const, text }] };
    },
  });

  const sendMessage = defineTool({
    name: 'send_message',
    description: renderPrompt('tools/send_message'),
    parameters: obj({
      to: str({ description: '目标 Bot id。' }),
      text: str({ description: '消息正文。' }),
      mode: opt(str({ description: 'steer 立刻改计划，followUp 等这一轮结束；默认 steer。' })),
    }),
    execute: async (rawArgs, api, _ctx) => {
      const args = rawArgs as { to?: string; text?: string; mode?: string };
      const conversationId = conversationKey(api.conversationId);
      const thread = await services.whoIs(conversationId);
      if (isSwarmCoordinatorSession(thread.thread)) {
        return { output: [{ type: 'text' as const, text: SWARM_COORDINATOR_SEND_MESSAGE_REFUSAL }], isError: true };
      }
      const result = await services.sendBotMessage({
        fromBotId: thread.bot.id,
        toBotId: (args.to ?? '').trim(),
        text: (args.text ?? '').trim(),
        mode: args.mode === 'followUp' ? 'followUp' : 'steer',
        fromConversationId: conversationId,
      });
      return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
    },
  });

  const sendFile = defineTool({
    name: 'send_file',
    description: renderPrompt('tools/send_file'),
    parameters: obj({
      // 段 1 从描述里删掉的大小与类型限制，在这里说全（D212 风险 ①，规格 §2.2 第 2 条）。
      path: str({
        description:
          '相对工作目录的路径；支持图片、视频、文本/源码、pdf/office/压缩包；软链、目录、空文件、密钥、可执行文件与脚本会被拒；单文件上限由全局设置控制（默认 1GB），单轮 ≤8 个。',
      }),
      caption: opt(str({ description: '可选的说明文字，显示在文件上方，最多 500 字。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { path?: string; caption?: string };
      // The tool writes into the conversation it is running in — never into the user dm on behalf of a worker
      // thread, and never into another bot's thread (D53: a task's worker conversation is where its work happens).
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      if (!thread?.botId) {
        return { output: [{ type: 'text' as const, text: '无法确定当前 Bot，投递失败。' }], isError: true };
      }
      const conversationId = conversationKey(api.conversationId);
      const rawPath = (args.path ?? '').trim();
      // R-f：会话绑在远程机器上时，把该机器的执行环境直接交给 sendFile 流式读取（先校验归档与轮次配额，再分块拉取）。
      // **不**回头读本机同一路径 —— 那样会“投递成功”，而用户收到的是另一台机器上的同名文件，事后看不出来。
      const envId = resolveConversationEnvId(thread.env, services.store.getBot(thread.botId)?.defaultEnv);
      let remote: { env: NonNullable<typeof api.env>; root: string; context: typeof ctx } | undefined;
      if (!isLocalEnvId(envId)) {
        if (!api.env) {
          return {
            output: [
              {
                type: 'text' as const,
                text: `会话绑定在远程机器 "${envId}" 上，但没有可用的执行环境，投递失败（没有读取本机文件）。`,
              },
            ],
            isError: true,
          };
        }
        remote = { env: api.env, root: api.env.cwd, context: ctx };
      }
      const result = await services.sendFile({
        botId: thread.botId,
        conversationId,
        rawPath,
        caption: args.caption,
        remote,
      });
      return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
    },
  });

  const reportToUser = defineTool({
    name: 'report_to_user',
    description: renderPrompt('tools/report_to_user'),
    parameters: obj({
      text: str({ description: '进展概要或决定卡问题概要，最多 500 字（长背景先发在普通回复里）。' }),
      kind: opt(str({ description: 'progress（任务/分身默认）/ result / decision（主对话与协调者工作会话只用此项）/ blocked / plan_change。' })),
      options: opt(
        arr(
          obj({
            id: opt(str({ description: '可选选项 id。' })),
            label: str({ description: '选项标题，最多 40 字。' }),
            description: opt(str({ description: '可选的简短补充说明，最多 120 字。' })),
            recommended: opt(bool({ description: '是否推荐，最多一个 true。' })),
          }),
          {
            description: 'decision 用的 2–4 个选项，每项 { label, description?, recommended? }，最多一个 recommended。',
          },
        ),
      ),
      multiSelect: opt(bool({ description: '仅 kind 为 decision 时可用；为 true 时允许用户多选。' })),
      questions: opt(
        arr(
          obj({
            id: opt(str({ description: '可选问题 id（如 q1）。' })),
            prompt: str({ description: '这一题的问题正文，最多 500 字。' }),
            options: arr(
              obj({
                id: opt(str({ description: '可选选项 id。' })),
                label: str({ description: '选项标题，最多 40 字。' }),
                description: opt(str({ description: '可选的简短补充说明，最多 120 字。' })),
                recommended: opt(bool({ description: '是否推荐，最多一个 true。' })),
              }),
              { description: '该题的 2–4 个选项。' },
            ),
            multiSelect: opt(bool({ description: '该题是否允许用户多选。' })),
          }),
          { description: 'decision 一次提 1–4 个相关问题；传入 questions 时不要再传顶层 options 或 multiSelect。' },
        ),
      ),
      level: opt(str({ description: '已废弃，传了也会被忽略。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as {
        text?: string;
        kind?: string;
        options?: Array<{ id?: string; label: string; description?: string; recommended?: boolean }>;
        multiSelect?: boolean;
        questions?: Array<{
          id?: string;
          prompt: string;
          options: Array<{ id?: string; label: string; description?: string; recommended?: boolean }>;
          multiSelect?: boolean;
        }>;
        level?: string;
      };
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      const result = await services.reportToUser({
        fromBotId: thread?.botId ?? '',
        conversationId: conversationKey(api.conversationId),
        text: args.text ?? '',
        kind: (args.kind ?? 'progress') as never,
        options: Array.isArray(args.options) ? args.options : undefined,
        multiSelect: args.multiSelect,
        questions: Array.isArray(args.questions) ? args.questions : undefined,
      });
      return {
        output: [{ type: 'text' as const, text: result.message }],
        isError: !result.ok,
        ...(result.ok && result.terminate ? { control: { terminate: true } } : {}),
      };
    },
  });

  const requestSecret = defineTool({
    name: 'request_secret',
    description: renderPrompt('tools/request_secret'),
    parameters: obj({
      name: str({
        description:
          '注入本对话 bash 的环境变量名（跟随会话执行环境：本机或远程机器；大写字母开头，仅含大写字母/数字/下划线，长度 2–64，如 GITHUB_TOKEN）。',
      }),
      label: str({ description: '卡片展示的凭据标题（最多 120 字符，例如「GitHub Personal Access Token」）。' }),
      reason: str({ description: '向用户说清为什么需要该凭据、用途及落盘等必要影响（≤ 500 字，直接在卡片内展示）。' }),
    }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { name?: string; label?: string; reason?: string };
      if (!services.requestSecret) {
        return { output: [{ type: 'text' as const, text: '凭据服务未就绪' }], isError: true };
      }
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      const botId = thread?.botId || services.botIdOf(conversationKey(api.conversationId)) || '';
      const envId = resolveConversationEnvId(thread?.env, botId ? services.store.getBot(botId)?.defaultEnv : undefined);
      const result = await services.requestSecret({
        botId,
        conversationId: conversationKey(api.conversationId),
        name: args.name ?? '',
        label: args.label ?? '',
        reason: args.reason ?? '',
        envId,
        threadKind: thread?.kind,
        taskId: thread?.taskId,
      });
      if (!result.ok) {
        return { output: [{ type: 'text' as const, text: result.error }], isError: true };
      }
      return {
        output: [{ type: 'text' as const, text: result.message }],
        // 弹卡即停在工具边界（与主对话 decision 卡 / 审批挂起相同）：免掉第二次请求，模型也不会在卡片下方多补一句。
        control: { terminate: true },
      };
    },
  });

  const listSecrets = defineTool({
    name: 'list_secrets',
    deferred: true,
    description: renderPrompt('tools/list_secrets'),
    parameters: obj({}),
    execute: async (_rawArgs, api, _ctx) => {
      try {
        const { bot } = await services.whoIs(conversationKey(api.conversationId));
        const secrets = listBotSecrets(bot.id).map((secret) => ({
          name: secret.name,
          ...(secret.label ? { label: secret.label } : {}),
          updatedAt: secret.updatedAt,
        }));
        if (secrets.length === 0) {
          return {
            output: [{ type: 'text' as const, text: '（当前 Bot 尚未保存任何凭据）' }],
            details: { secrets: [] },
          };
        }
        const lines = secrets.map((secret) => {
          const updated = secret.updatedAt ? new Date(secret.updatedAt).toISOString() : '未知';
          return `- ${secret.name}${secret.label ? `（${secret.label}）` : ''} · 更新于 ${updated}`;
        });
        return {
          output: [
            {
              type: 'text' as const,
              text: `当前 Bot 已保存的凭据（仅元数据，不含明文；本对话的 bash（本机或远程机器）可直接引用 $KEY_NAME）：\n${lines.join('\n')}`,
            },
          ],
          details: { secrets },
        };
      } catch (error) {
        return {
          output: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        };
      }
    },
  });

  const roster = defineTool({
    name: 'list_bots',
    deferred: true,
    description: renderPrompt('tools/list_bots'),
    parameters: obj({}),
    execute: async (_args, api, _ctx) => {
      const { bot } = await services.whoIs(conversationKey(api.conversationId));
      // 名单是全部 Bot：平级协作，任何 Bot 都能给任何 Bot 派活或发消息。
      const peers = services.store.listBots().filter((member) => member.id !== bot.id);
      if (peers.length === 0) return { output: [{ type: 'text' as const, text: '(没有其他 Bot)' }] };
      const text = peers.map((peer) => `- ${peer.id}（${peer.name}）`).join('\n');
      return { output: [{ type: 'text' as const, text }] };
    },
  });

  /**
   * `share_workspace`（V-1）：在聊天里发一张工作区卡片。
   *
   * 校验与落库都在 `runtime/workspace-share.ts`（平台层决定写进哪个会话），这里只负责取当前会话的 Bot。
   * `path` / `note` 原样交给服务：拒绝文案要由同一处产生，模型看到的是同一句话。
   */
  const shareWorkspace = defineTool({
    name: 'share_workspace',
    deferred: true,
    description: renderPrompt('tools/share_workspace'),
    parameters: obj({
      path: str({
        description: '目标机器上的绝对路径（远程机器也接受 Windows `C:\\…`）。不认相对路径和 ~。',
      }),
      note: opt(str({ description: '可选备注，最多 200 字。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { path?: string; note?: string };
      if (!services.shareWorkspace) {
        return { output: [{ type: 'text' as const, text: '工作区卡片服务未就绪' }], isError: true };
      }
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      const result = await services.shareWorkspace({
        fromBotId: thread?.botId ?? '',
        conversationId: conversationKey(api.conversationId),
        path: args.path ?? '',
        note: args.note,
      });
      return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
    },
  });

  return defineExtension({
    name: 'bot-comm',
    tools: [
      assignTask,
      messageTask,
      cancelTask,
      stopAllWork,
      spawnSubagent,
      cancelSubagent,
      listTasks,
      getTask,
      sendMessage,
      sendFile,
      reportToUser,
      shareWorkspace,
      requestSecret,
      listSecrets,
      roster,
    ],
  });
}
