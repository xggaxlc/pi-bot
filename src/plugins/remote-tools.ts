import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import type { RemoteExecutionEnv } from '@earendil-works/pi-env';
import { num, obj, opt, str } from '@earendil-works/pi-schema';
import { loadEnvironments, type RemoteEnvironmentConfig } from '../domain/environments.js';
import { conversationKey } from '../runtime/ids.js';
import type { PluginServices } from '../runtime/services.js';
import { wrapExternal } from './external-content.js';
import { defaultBashTimeoutSec, timeoutText } from './tool-timeout.js';
import { renderPrompt } from '../prompts/render.js';

export function resolveRemoteEnvironment(machine: string): RemoteEnvironmentConfig {
  const envs = loadEnvironments();
  const env = envs[machine];
  if (!env) {
    const candidates = Object.keys(envs);
    const candidateList = candidates.length > 0 ? candidates.join(', ') : '（暂无已配置的远程机器）';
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

export interface ExecuteRemoteBashOptions {
  services: PluginServices;
  conversationId: string;
  machine: string;
  command: string;
  timeout?: number;
  onOutput?: (chunk: string) => void;
  window?: NonNullable<Parameters<RemoteExecutionEnv['exec']>[1]>['window'];
  ctx?: Parameters<RemoteExecutionEnv['exec']>[2];
}

export async function executeRemoteBash(
  options: ExecuteRemoteBashOptions,
): Promise<{ text: string; isError?: boolean }> {
  const { services, conversationId, machine, command, timeout, onOutput, window, ctx = BACKGROUND_CONTEXT } = options;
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
    const seconds = timeout ?? defaultBashTimeoutSec(services, conversationId);

    const envConfig = resolveRemoteEnvironment(machine);
    const remoteEnv = services.environmentsPool.getRemoteExecutionEnv(envConfig);

    const outputChunks: string[] = [];
    const execResult = await remoteEnv.exec(
      command,
      {
        timeout: seconds,
        onOutput: (chunk) => {
          outputChunks.push(chunk);
          onOutput?.(chunk);
        },
        ...(window ? { window } : {}),
      },
      ctx,
    );

    const outputText = outputChunks.join('');
    // 远端 stdout / 文件内容是第三方字节（G-4）：包进边界。超时句、退出码句、我们自己的报错留在标签外。
    const rawOutput = (text: string) =>
      wrapExternal(text, { source: 'remote_bash', attrs: { machine, command } });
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
    deferred: true,
    description: renderPrompt('tools/remote_bash'),
    parameters: obj({
      machine: str({ description: '目标远程机器 ID（如 dev-vps）' }),
      command: str({ description: '在远程机器上执行的 Shell 命令' }),
      timeout: opt(num({ description: '超时时间（秒），可选' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { machine: string; command: string; timeout?: number };
      const res = await executeRemoteBash({
        services,
        conversationId: conversationKey(api.conversationId),
        machine: args.machine,
        command: args.command,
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
