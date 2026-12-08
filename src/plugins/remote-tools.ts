import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import type { RemoteExecutionEnv } from '@earendil-works/pi-env';
import { bool, num, obj, opt, str } from '@earendil-works/pi-schema';
import { AppThread } from '../domain/docs.js';
import { loadEnvironments, type RemoteEnvironmentConfig } from '../domain/environments.js';
import { conversationKey } from '../domain/conversation-id.js';
import type { PluginServices } from '../runtime/services.js';
import { isRoutineWorkerSession, isSubagentSession } from '../runtime/session-kind.js';
import { wrapExternal } from '../security/external-content.js';
import { defaultBashTimeoutSec, timeoutText } from './tool-timeout.js';
import { renderPrompt } from '../prompts/render.js';

function formatMachineCandidates(envs: Record<string, RemoteEnvironmentConfig>): {
  candidateList: string;
  first: string;
} {
  const candidates = Object.keys(envs);
  return {
    candidateList: candidates.length > 0 ? candidates.join(', ') : '（暂无已配置的远程机器）',
    first: candidates[0] ?? 'dev-vps',
  };
}

function looksLikeShellCommand(value: string): boolean {
  return /[\s/\\;\n|]|&&/.test(value);
}

export function resolveRemoteEnvironment(machine: string): RemoteEnvironmentConfig {
  const envs = loadEnvironments();
  if (!machine || !machine.trim()) {
    const { candidateList, first } = formatMachineCandidates(envs);
    throw new Error(
      `参数错误：machine 不能为空，请指定远程机器 ID。当前可用机器：${candidateList}（示例：remote_bash(machine="${first}", command="...")）。`,
    );
  }
  const env = envs[machine];
  if (!env) {
    const { candidateList, first } = formatMachineCandidates(envs);
    if (looksLikeShellCommand(machine)) {
      const normalized = machine.trim().replace(/\s+/g, ' ');
      const preview = normalized.length > 60 ? `${normalized.slice(0, 57)}...` : normalized;
      throw new Error(
        `参数错误：machine="${preview}" 看起来像 Shell 命令，而不是远程机器 ID。请把机器 ID 填在 machine，命令填在 command。当前可用机器：${candidateList}（示例：remote_bash(machine="${first}", command="...")）。`,
      );
    }
    throw new Error(`未找到远程机器环境 "${machine}"。当前已配置的可用候选机器：${candidateList}`);
  }
  if (env.enabled === false) {
    throw new Error(`远程机器环境 "${machine}" 已停用`);
  }
  return env;
}

export function formatEnvListText(): string {
  const envs = Object.values(loadEnvironments());
  if (envs.length === 0) {
    return '没有远程机器';
  }
  const lines = envs.map(
    (env) =>
      `- ${env.id}（${env.name}）${env.enabled === false ? '（已停用）' : ''}: ${env.cwd}${env.description ? ` — ${env.description.trim()}` : ''}`,
  );
  return lines.join('\n');
}

/**
 * 一条远程命令进模型上下文的最多字节数（32–64KB 区间取上限）。
 *
 * 远端输出是不可信的第三方字节，而且没有上限：`journalctl -f` 一分钟后就是几十 MB，既进不了 prompt 也不该
 * 留在内存里。ACP 桥没有流式窗口可以`api.output()`，原生工具虽然有窗口、最终结果仍是整段正文，两边共用这一刀。
 */
export const REMOTE_OUTPUT_MAX_BYTES = 20 * 1024;

/** 头尾各留多少：头多留一点（报错与命令回显一般在开头），尾巴留最近的几行。 */
const REMOTE_HEAD_RATIO = 0.75;

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** 按字节取前缀，不切开多字节字符（切在码点中间的替换字符会被去掉）。 */
function takeHeadBytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  const cut = buf.subarray(0, maxBytes).toString('utf8');
  return cut.endsWith('\uFFFD') ? cut.slice(0, -1) : cut;
}

/** 按字节取后缀，同样不切开多字节字符。 */
function takeTailBytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  const cut = buf.subarray(buf.length - maxBytes).toString('utf8');
  return cut.startsWith('\uFFFD') ? cut.slice(1) : cut;
}

export interface RemoteOutputCapture {
  push(chunk: string): void;
  /** 收口后的正文、总字节数与是否截断；`omittedBytes` 只在截断时大于 0。 */
  result(): { text: string; totalBytes: number; truncated: boolean; keptBytes: number; omittedBytes: number };
}

/**
 * 有界累积远端输出：未超限时原样保留，超限后只留开头 `headLimit` 与结尾 `tailLimit` 字节，
 * 中间被省掉的字节数在 `result()` 里明写出来（总量永远按真实收到的字节算）。
 */
export function createRemoteOutputCapture(maxBytes = REMOTE_OUTPUT_MAX_BYTES): RemoteOutputCapture {
  const limit = Math.max(1024, Math.floor(maxBytes));
  const headLimit = Math.floor(limit * REMOTE_HEAD_RATIO);
  const tailLimit = limit - headLimit;
  let head = '';
  let headBytes = 0;
  let tail = '';
  let totalBytes = 0;
  let truncated = false;

  return {
    push(chunk: string): void {
      if (!chunk) return;
      const bytes = byteLength(chunk);
      totalBytes += bytes;
      if (!truncated && headBytes + bytes <= limit) {
        head += chunk;
        headBytes += bytes;
        return;
      }
      if (!truncated) {
        // 第一次超限：把头压实到 headLimit，之后只滚动尾巴。
        truncated = true;
        head = takeHeadBytes(head, headLimit);
        headBytes = byteLength(head);
      }
      tail = takeTailBytes(tail + chunk, tailLimit);
    },
    result() {
      if (!truncated) {
        return { text: head, totalBytes, truncated: false, keptBytes: totalBytes, omittedBytes: 0 };
      }
      const keptBytes = headBytes + byteLength(tail);
      const omittedBytes = Math.max(0, totalBytes - keptBytes);
      return {
        text: `${head}\n…（中间省略 ${omittedBytes} 字节）…\n${tail}`,
        totalBytes,
        truncated: true,
        keptBytes,
        omittedBytes,
      };
    },
  };
}

export interface ExecuteRemoteBashOptions {
  services: PluginServices;
  conversationId: string;
  machine: string;
  command: string;
  timeout?: number;
  onOutput?: (chunk: string) => void;
  window?: NonNullable<Parameters<RemoteExecutionEnv['exec']>[1]>['window'];
  ctx?: Parameters<RemoteExecutionEnv['exec']>[2];
  /** 进正文的字节上限，默认 `REMOTE_OUTPUT_MAX_BYTES`。 */
  maxOutputBytes?: number;
}

export async function executeRemoteBash(
  options: ExecuteRemoteBashOptions,
): Promise<{ text: string; isError?: boolean }> {
  const {
    services,
    conversationId,
    machine,
    command,
    timeout,
    onOutput,
    window,
    ctx = BACKGROUND_CONTEXT,
    maxOutputBytes,
  } = options;
  try {
    // Same default as `bash` (`tools.bashTimeoutSec`): a remote command that never returns strands the turn just
    // as badly. An explicit `timeout` wins, and a nonsensical one is refused here instead of being reported back
    // as a timeout that killed a process group (`resolveTimeoutMs` answers `code:'timeout'` for those too).
    if (timeout !== undefined && (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0)) {
      return {
        text: `timeout 需要是正的秒数，收到 ${timeout}`,
        isError: true,
      };
    }

    const envConfig = resolveRemoteEnvironment(machine);
    if (!command || !command.trim()) {
      return {
        text: '参数错误：command 不能为空，请填写要在远程机器上执行的 Shell 命令。',
        isError: true,
      };
    }
    const seconds = timeout ?? defaultBashTimeoutSec(services, conversationId);
    const remoteEnv = services.environmentsPool.getRemoteExecutionEnv(envConfig);

    const capture = createRemoteOutputCapture(maxOutputBytes);
    const execResult = await remoteEnv.exec(
      command,
      {
        timeout: seconds,
        onOutput: (chunk) => {
          capture.push(chunk);
          onOutput?.(chunk);
        },
        ...(window ? { window } : {}),
      },
      ctx,
    );

    const captured = capture.result();
    const outputText = captured.text;
    // 截断说明是我们自己的句子，和超时句、退出码句一样留在 `<untrusted_data>` 外面（G-4 第 2 条）。
    const truncationNote = captured.truncated
      ? `[远端输出已截断：共 ${captured.totalBytes} 字节，正文只保留 ${captured.keptBytes} 字节（开头与结尾），省略 ${captured.omittedBytes} 字节]`
      : '';
    // 远端 stdout / 文件内容是第三方字节（G-4）：包进边界。超时句、退出码句、我们自己的报错留在标签外。
    const rawOutput = (text: string) =>
      `${wrapExternal(text, { source: 'remote_bash', attrs: { machine, command } })}${
        truncationNote ? `\n\n${truncationNote}` : ''
      }`;
    if (execResult.ok === false) {
      // The daemon already killed the remote process group; say which limit hit and on which machine.
      if (execResult.error.code === 'timeout') {
        const text = timeoutText(seconds, `ssh:${machine}`);
        return {
          text: outputText ? `${rawOutput(outputText)}\n\n${text}` : text,
          isError: true,
        };
      }
      return {
        text: outputText ? rawOutput(outputText) : `Remote execution error: ${execResult.error.message}`,
        isError: true,
      };
    }

    if (execResult.value.exitCode !== 0) {
      return {
        text: outputText
          ? `${rawOutput(outputText)}\n\n[Remote command exited with code ${execResult.value.exitCode}]`
          : `Command exited with code ${execResult.value.exitCode}`,
        isError: true,
      };
    }

    return {
      text: outputText ? rawOutput(outputText) : outputText,
    };
  } catch (error) {
    return {
      text: error instanceof Error ? error.message : String(error),
      isError: true,
    };
  }
}

export function createRemoteTools(services: PluginServices) {
  // 延迟载入（P-d）：机器清单仍写在提示词里（冻结点渲染），但「现在有哪几台可用」只能现场问——
  // 提示词里的那份可能是建会话那一刻的。它自己也延迟：一个参数为空的工具对象在请求体里仍占 200+ 字符。
  const envList = defineTool({
    name: 'env_list',
    description: renderPrompt('tools/env_list'),
    parameters: obj({}),
    deferred: true,
    execute: async () => ({
      output: [{ type: 'text' as const, text: formatEnvListText() }],
    }),
  });

  const remoteBash = defineTool({
    name: 'remote_bash',
    description: renderPrompt('tools/remote_bash'),
    parameters: obj({
      machine: str({ description: '目标远程机器 ID（如 dev-vps）' }),
      command: str({ description: '在远程机器上执行的 Shell 命令' }),
      timeout: opt(num({ description: '超时时间（秒），可选' })),
      background: opt(bool({ description: '是否后台执行（立刻返回 jobId，跑完自动通知）' })),
      waitSec: opt(num({ description: '先同步等待秒数（1-300）；未完则自动转后台' })),
      label: opt(str({ description: '可选，后台命令简短标签' })),
      daemon: opt(bool({ description: '可选，常驻服务模式（仅异常退出或超时通知）' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as {
        machine?: string;
        command?: string;
        timeout?: number;
        background?: boolean;
        waitSec?: number;
        label?: string;
        daemon?: boolean;
      };
      if (args.background === true || args.waitSec !== undefined) {
        if (!services.startBackgroundJob) {
          return { output: [{ type: 'text' as const, text: '当前运行环境未启用后台命令服务。' }], isError: true };
        }
        let envConfig: RemoteEnvironmentConfig;
        try {
          envConfig = resolveRemoteEnvironment(args.machine ?? '');
        } catch (error) {
          return {
            output: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }],
            isError: true,
          };
        }
        const cid = conversationKey(api.conversationId);
        let threadBotId: string | undefined;
        let isWorkerSession = false;
        const maybeSnapshot = (api as { snapshot?: unknown }).snapshot;
        if (typeof maybeSnapshot === 'function') {
          try {
            const doc = await api.snapshot(AppThread, api.conversationId, ctx);
            threadBotId = doc?.botId;
            isWorkerSession = Boolean(
              doc?.kind === 'task' && (isRoutineWorkerSession(doc) || isSubagentSession(doc)),
            );
            if (!args.daemon && isWorkerSession) {
              return {
                output: [
                  {
                    type: 'text' as const,
                    text: '分身或定时任务会话不支持完成后自动唤醒的后台命令（避免错位唤醒）；仅常驻服务可传 daemon: true，或改用同步 remote_bash。',
                  },
                ],
                isError: true,
              };
            }
          } catch {
            return {
              output: [{ type: 'text' as const, text: '无法读取当前会话元信息，拒绝启动后台命令。' }],
              isError: true,
            };
          }
        }
        const botId = threadBotId || services.botIdOf(cid) || (await services.whoIs(cid)).bot.id;
        const bgRes = await services.startBackgroundJob({
          botId,
          conversationId: cid,
          command: args.command ?? '',
          label: args.label,
          cwd: envConfig.cwd,
          envId: envConfig.id,
          isRemoteTool: true,
          daemon: Boolean(args.daemon),
          notifyOnExit: !isWorkerSession,
          timeoutSec: args.timeout,
          waitSec: args.waitSec,
          callerSignal: ctx.abortSignal,
        });
        if (bgRes.ok === false) {
          return { output: [{ type: 'text' as const, text: bgRes.message }], isError: true };
        }
        if (bgRes.mode === 'aborted') {
          return { output: [{ type: 'text' as const, text: '远程后台命令已中止。' }], isError: true };
        }
        if (bgRes.mode === 'completed_sync') {
          const { job, output, truncated } = bgRes;
          const wrapped = output
            ? wrapExternal(output, { source: 'remote_bash', attrs: { machine: envConfig.id, command: job.command } })
            : '';
          const parts: string[] = [];
          if (wrapped) parts.push(wrapped);
          if (truncated) parts.push(`[远端输出已截断至最后 16KB；完整输出见：${job.logPath}]`);
          if (job.status === 'timeout') parts.push(timeoutText(job.timeoutSec, `ssh:${envConfig.id}`));
          else if (job.exitCode !== null && job.exitCode !== 0) parts.push(`[Remote command exited with code ${job.exitCode}]`);
          else if (job.status !== 'completed' && job.error) parts.push(job.error);
          return {
            output: [{ type: 'text' as const, text: parts.join('\n\n') }],
            ...(job.status !== 'completed' ? { isError: true } : {}),
          };
        }
        const { job } = bgRes;
        const tailBlock = job.tailPreview.trim()
          ? `\n\n当前输出尾部：\n${wrapExternal(job.tailPreview.trim(), { source: 'remote_bash', attrs: { machine: envConfig.id, command: job.command } })}`
          : '';
        const wakeHint = job.daemon
          ? '常驻模式已启动（仅异常退出或超时时唤醒通知）。'
          : '完成后会自动唤醒当前对话，请向用户说明已转后台并结束本轮等待通知，切勿写 sleep 循环轮询。';
        const text = [
          `已转入远程后台执行 \`${job.id}\`（${job.label} · ssh:${envConfig.id}）。`,
          `日志文件：${job.logPath}`,
          `${wakeHint}如需查看实时日志或提前终止，请用 tool_search 搜索后台命令工具（bg_job_logs / bg_job_stop）。${tailBlock}`,
        ].join('\n');
        return {
          output: [{ type: 'text' as const, text }],
          details: { backgroundJobId: job.id, status: job.status, label: job.label, envId: job.envId },
        };
      }
      const res = await executeRemoteBash({
        services,
        conversationId: conversationKey(api.conversationId),
        machine: args.machine ?? '',
        command: args.command ?? '',
        timeout: args.timeout,
        onOutput: (chunk) => api.output(chunk),
        window: api.outputWindow,
        ctx,
      });
      return {
        output: [{ type: 'text' as const, text: res.text }],
        ...(res.isError ? { isError: true } : {}),
      };
    },
  });

  return {
    envList,
    remoteBash,
  };
}

export function createRemoteToolsPlugin(services: PluginServices) {
  const tools = createRemoteTools(services);
  return defineExtension({
    name: 'remote-tools',
    tools: [
      tools.envList,
      tools.remoteBash,
    ],
  });
}
