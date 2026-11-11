import path from 'node:path';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { arr, num, obj, opt, str } from '@earendil-works/pi-schema';
import { loadEnvironments, type RemoteEnvironmentConfig } from '../domain/environments.js';
import { conversationKey } from '../runtime/ids.js';
import type { PluginServices } from '../runtime/services.js';
import { wrapExternal } from './external-content.js';
import { defaultBashTimeoutSec, timeoutText } from './tool-timeout.js';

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

export function resolveRemotePath(cwd: string, inputPath: string): string {
  if (!inputPath || typeof inputPath !== 'string') {
    throw new Error('文件路径不能为空');
  }
  const trimmed = inputPath.trim();
  if (!trimmed) {
    throw new Error('文件路径不能为空');
  }
  if (trimmed.includes('\0')) {
    throw new Error('路径包含非法字符');
  }
  const normalizedCwd = path.posix.normalize(cwd);
  // 统一转换为正斜杠，防止 Windows 风格反斜杠在 POSIX 解析中被当作普通文件名字符导致沙箱绕过
  const sanitizedInput = trimmed.replace(/\\/g, '/');

  // 如果输入带有 Windows 盘符（如 C: 或 D:/）
  if (/^[a-zA-Z]:/.test(sanitizedInput)) {
    const cwdDriveMatch = normalizedCwd.match(/^([a-zA-Z]:)/);
    const inputDriveMatch = sanitizedInput.match(/^([a-zA-Z]:)/);
    if (!cwdDriveMatch || cwdDriveMatch[1].toLowerCase() !== inputDriveMatch![1].toLowerCase()) {
      throw new Error(`路径越权逃逸：路径 "${inputPath}" 超出远程机器限定的工作目录 "${cwd}"`);
    }
  }

  const isAbs = path.posix.isAbsolute(sanitizedInput) || /^[a-zA-Z]:/.test(sanitizedInput);
  const normalized = isAbs
    ? path.posix.normalize(sanitizedInput)
    : path.posix.resolve(normalizedCwd, sanitizedInput);

  // 严格安全边界：任何路径（相对或绝对，解析后）必须严格落在该机器配置的 cwd 目录之下
  const rel = path.posix.relative(normalizedCwd, normalized);
  if (rel.startsWith('..') || path.posix.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) {
    throw new Error(`路径越权逃逸：路径 "${inputPath}" 超出远程机器限定的工作目录 "${cwd}"`);
  }

  return normalized;
}

export function createRemoteTools(services: PluginServices) {
  // 延迟载入（P-d）：机器清单仍写在提示词里（冻结点渲染），但「现在有哪几台可用」只能现场问——
  // 提示词里的那份可能是建会话那一刻的。它自己也延迟：一个参数为空的工具对象在请求体里仍占 200+ 字符。
  const envList = defineTool({
    name: 'env_list',
    description:
      'List the remote machines configured for this deployment: id, name, working directory, and whether it is enabled. Use it before a remote_* call when you are not sure which machines exist.',
    parameters: obj({}),
    deferred: true,
    execute: async () => {
      const envs = Object.values(loadEnvironments());
      if (envs.length === 0) {
        return { output: [{ type: 'text' as const, text: '没有远程机器' }] };
      }
      const lines = envs.map(
        (env) =>
          `- ${env.id}（${env.name}）${env.enabled === false ? '（已停用）' : ''}: ${env.cwd}${env.description ? ` — ${env.description.trim()}` : ''}`,
      );
      return { output: [{ type: 'text' as const, text: lines.join('\n') }] };
    },
  });

  const remoteBash = defineTool({
    name: 'remote_bash',
    deferred: true,
    description:
      'Execute a shell command on a specified remote machine. Returns combined stdout and stderr. Dangerous commands are gated by security. Output never falls back to host macOS.',
    parameters: obj({
      machine: str({ description: '目标远程机器 ID（如 dev-vps）' }),
      command: str({ description: '在远程机器上执行的 Shell 命令' }),
      timeout: opt(num({ description: '超时时间（秒），可选' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { machine: string; command: string; timeout?: number };
      try {
        // Same default as `bash` (`tools.bashTimeoutSec`): a remote command that never returns strands the turn just
        // as badly. An explicit `timeout` wins, and a nonsensical one is refused here instead of being reported back
        // as a timeout that killed a process group (`resolveTimeoutMs` answers `code:'timeout'` for those too).
        const requested = args.timeout;
        if (requested !== undefined && (!Number.isFinite(requested) || requested <= 0)) {
          return {
            output: [{ type: 'text' as const, text: `timeout 需要是正的秒数，收到 ${requested}` }],
            isError: true,
          };
        }
        const seconds = requested ?? defaultBashTimeoutSec(services, conversationKey(api.conversationId));

        const envConfig = resolveRemoteEnvironment(args.machine);
        const remoteEnv = services.environmentsPool.getRemoteExecutionEnv(envConfig);

        const outputChunks: string[] = [];
        const execResult = await remoteEnv.exec(
          args.command,
          {
            timeout: seconds,
            onOutput: (chunk) => {
              outputChunks.push(chunk);
              api.output(chunk);
            },
            window: api.outputWindow,
          },
          ctx,
        );

        const outputText = outputChunks.join('');
        // 远端 stdout / 文件内容是第三方字节（G-4）：包进边界。超时句、退出码句、我们自己的报错留在标签外。
        const rawOutput = (text: string) =>
          wrapExternal(text, { source: 'remote_bash', attrs: { machine: args.machine, command: args.command } });
        if (execResult.ok === false) {
          // The daemon already killed the remote process group; say which limit hit and on which machine.
          if (execResult.error.code === 'timeout') {
            const text = timeoutText(seconds, `ssh:${args.machine}`);
            return {
              output: [{ type: 'text' as const, text: outputText ? `${rawOutput(outputText)}\n\n${text}` : text }],
              isError: true,
            };
          }
          return {
            output: [
              {
                type: 'text' as const,
                text: outputText ? rawOutput(outputText) : `Remote execution error: ${execResult.error.message}`,
              },
            ],
            isError: true,
          };
        }

        if (execResult.value.exitCode !== 0) {
          return {
            output: [
              {
                type: 'text' as const,
                text: outputText
                  ? `${rawOutput(outputText)}\n\n[Remote command exited with code ${execResult.value.exitCode}]`
                  : `Command exited with code ${execResult.value.exitCode}`,
              },
            ],
            isError: true,
          };
        }

        return {
          output: [{ type: 'text' as const, text: outputText ? rawOutput(outputText) : outputText }],
        };
      } catch (error) {
        return {
          output: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        };
      }
    },
  });

  const remoteRead = defineTool({
    name: 'remote_read',
    deferred: true,
    description:
      'Read the contents of a text file on a specified remote machine. Supports offset and limit for pagination. Never falls back to host macOS.',
    parameters: obj({
      machine: str({ description: '目标远程机器 ID' }),
      path: str({ description: '远程文件路径（相对路径基于机器工作目录 cwd 解析，或绝对路径）' }),
      offset: opt(num({ description: '起始行号（从 1 开始）' })),
      limit: opt(num({ description: '最大读取行数' })),
    }),
    execute: async (rawArgs, _api, ctx) => {
      const args = rawArgs as { machine: string; path: string; offset?: number; limit?: number };
      try {
        const envConfig = resolveRemoteEnvironment(args.machine);
        const resolvedPath = resolveRemotePath(envConfig.cwd, args.path);
        const remoteEnv = services.environmentsPool.getRemoteExecutionEnv(envConfig);

        const result = await remoteEnv.readTextFile(resolvedPath, ctx);
        if (result.ok === false) {
          return {
            output: [{ type: 'text' as const, text: `Remote read failed on "${resolvedPath}": ${result.error.message || result.error.code}` }],
            isError: true,
          };
        }

        const allLines = result.value.split(/\r?\n/);
        const offset = typeof args.offset === 'number' && args.offset > 0 ? args.offset : 1;
        const startIndex = offset - 1;

        let selectedLines = allLines.slice(startIndex);
        let truncated = false;
        if (typeof args.limit === 'number' && args.limit >= 0) {
          selectedLines = selectedLines.slice(0, args.limit);
        } else if (selectedLines.length > 2000) {
          selectedLines = selectedLines.slice(0, 2000);
          truncated = true;
        }

        const content = selectedLines.join('\n');
        const truncationNote = truncated ? '\n\n[Output truncated at 2000 lines. Use offset to read further.]' : '';

        return {
          output: [
            {
              type: 'text' as const,
              // 文件内容是第三方字节（G-4）：包裹后交给模型，截断说明留在标签外。
              text: `${wrapExternal(content, { source: 'remote_read', attrs: { machine: args.machine, path: resolvedPath } })}${truncationNote}`,
            },
          ],
        };
      } catch (error) {
        return {
          output: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        };
      }
    },
  });

  const remoteWrite = defineTool({
    name: 'remote_write',
    deferred: true,
    description:
      'Write content to a file on a specified remote machine. Automatically creates parent directories. Overwrites if it exists. Never falls back to host macOS.',
    parameters: obj({
      machine: str({ description: '目标远程机器 ID' }),
      path: str({ description: '远程文件路径（相对路径基于机器工作目录 cwd 解析，或绝对路径）' }),
      content: str({ description: '写入文件的内容' }),
    }),
    execute: async (rawArgs, _api, ctx) => {
      const args = rawArgs as { machine: string; path: string; content: string };
      try {
        const envConfig = resolveRemoteEnvironment(args.machine);
        const resolvedPath = resolveRemotePath(envConfig.cwd, args.path);
        const remoteEnv = services.environmentsPool.getRemoteExecutionEnv(envConfig);

        const parentDir = path.posix.dirname(resolvedPath);
        await remoteEnv.createDir(parentDir, { recursive: true }, ctx);

        const result = await remoteEnv.writeFile(resolvedPath, args.content, ctx);
        if (result.ok === false) {
          return {
            output: [{ type: 'text' as const, text: `Remote write failed on "${resolvedPath}": ${result.error.message || result.error.code}` }],
            isError: true,
          };
        }

        const bytes = Buffer.byteLength(args.content, 'utf-8');
        return {
          output: [{ type: 'text' as const, text: `Successfully wrote ${bytes} bytes to ${resolvedPath} on ${args.machine}` }],
        };
      } catch (error) {
        return {
          output: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        };
      }
    },
  });

  const remoteEdit = defineTool({
    name: 'remote_edit',
    deferred: true,
    description:
      'Edit a text file on a specified remote machine using exact text replacement. Every edit must match uniquely. Never falls back to host macOS.',
    parameters: obj({
      machine: str({ description: '目标远程机器 ID' }),
      path: str({ description: '远程文件路径（相对路径基于机器工作目录 cwd 解析，或绝对路径）' }),
      edits: arr(
        obj({
          oldText: str({ description: '被替换的唯一匹配原文本' }),
          newText: str({ description: '替换后的新文本' }),
        }),
      ),
    }),
    execute: async (rawArgs, _api, ctx) => {
      const args = rawArgs as { machine: string; path: string; edits: Array<{ oldText: string; newText: string }> };
      try {
        if (!Array.isArray(args.edits) || args.edits.length === 0) {
          return {
            output: [{ type: 'text' as const, text: 'edits 必须包含至少一个替换项' }],
            isError: true,
          };
        }

        const envConfig = resolveRemoteEnvironment(args.machine);
        const resolvedPath = resolveRemotePath(envConfig.cwd, args.path);
        const remoteEnv = services.environmentsPool.getRemoteExecutionEnv(envConfig);

        const readResult = await remoteEnv.readTextFile(resolvedPath, ctx);
        if (readResult.ok === false) {
          return {
            output: [{ type: 'text' as const, text: `Remote read before edit failed on "${resolvedPath}": ${readResult.error.message || readResult.error.code}` }],
            isError: true,
          };
        }

        let content = readResult.value;
        for (let i = 0; i < args.edits.length; i++) {
          const { oldText, newText } = args.edits[i];
          if (!oldText) {
            return {
              output: [{ type: 'text' as const, text: `Edit at index ${i}: oldText cannot be empty` }],
              isError: true,
            };
          }
          const firstIdx = content.indexOf(oldText);
          if (firstIdx === -1) {
            return {
              output: [{ type: 'text' as const, text: `Edit failed: oldText not found in ${resolvedPath} (edit #${i + 1})` }],
              isError: true,
            };
          }
          const secondIdx = content.indexOf(oldText, firstIdx + oldText.length);
          if (secondIdx !== -1) {
            return {
              output: [{ type: 'text' as const, text: `Edit failed: oldText matches multiple locations in ${resolvedPath} (edit #${i + 1})` }],
              isError: true,
            };
          }
          content = content.slice(0, firstIdx) + newText + content.slice(firstIdx + oldText.length);
        }

        const writeResult = await remoteEnv.writeFile(resolvedPath, content, ctx);
        if (writeResult.ok === false) {
          return {
            output: [{ type: 'text' as const, text: `Remote write after edit failed on "${resolvedPath}": ${writeResult.error.message || writeResult.error.code}` }],
            isError: true,
          };
        }

        return {
          output: [{ type: 'text' as const, text: `Successfully applied ${args.edits.length} edit(s) to ${resolvedPath} on ${args.machine}` }],
        };
      } catch (error) {
        return {
          output: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        };
      }
    },
  });

  const remoteListDir = defineTool({
    name: 'remote_list_dir',
    deferred: true,
    description:
      'List files and directories at a path on a specified remote machine, skipping node_modules and .git. depth 1-3 controls recursion. Never falls back to host macOS.',
    parameters: obj({
      machine: str({ description: '目标远程机器 ID' }),
      path: opt(str({ description: '远程目录路径，默认为机器的工作目录 (cwd)' })),
      depth: opt(str({ description: '遍历深度 1-3，默认为 1' })),
    }),
    execute: async (rawArgs, _api, ctx) => {
      const args = rawArgs as { machine: string; path?: string; depth?: string };
      try {
        const envConfig = resolveRemoteEnvironment(args.machine);
        const target = args.path ? resolveRemotePath(envConfig.cwd, args.path) : envConfig.cwd;
        const wanted = Math.min(Math.max(Number(args.depth ?? '1') || 1, 1), 3);
        const remoteEnv = services.environmentsPool.getRemoteExecutionEnv(envConfig);

        const info = await remoteEnv.fileInfo(target, ctx);
        if (info.ok === false) {
          return {
            output: [{ type: 'text' as const, text: `Error on "${target}": ${info.error.code || info.error.message}` }],
            isError: true,
          };
        }
        if (info.value.kind !== 'directory') {
          return {
            output: [{ type: 'text' as const, text: `Error: "${target}" is not a directory` }],
            isError: true,
          };
        }

        const skip = new Set(['node_modules', '.git', 'dist', '.cache', '.next', 'target', '.pi']);
        const lines: string[] = [];
        const walk = async (dir: string, prefix: string, level: number): Promise<void> => {
          const listing = await remoteEnv.listDir(dir, ctx);
          if (listing.ok === false) return;
          const entries = [...listing.value]
            .filter((entry) => !skip.has(entry.name))
            .sort(
              (a, b) =>
                Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name),
            );
          for (const entry of entries.slice(0, 200)) {
            lines.push(`${prefix}${entry.name}${entry.kind === 'directory' ? '/' : ''}`);
            if (entry.kind === 'directory' && level < wanted) {
              await walk(path.posix.join(dir, entry.name), `${prefix}  `, level + 1);
            }
          }
        };
        await walk(target, '', 1);

        return {
          output: [
            {
              type: 'text' as const,
              // 标题行是我们的句子，目录树是远端内容（G-4）。
              text: `Remote directory ${target} on ${args.machine}:\n${
                lines.length > 0
                  ? wrapExternal(lines.join('\n'), { source: 'remote_list_dir', attrs: { machine: args.machine, path: target } })
                  : '(empty)'
              }`,
            },
          ],
          details: { count: lines.length },
        };
      } catch (error) {
        return {
          output: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        };
      }
    },
  });

  return {
    envList,
    remoteBash,
    remoteRead,
    remoteWrite,
    remoteEdit,
    remoteListDir,
  };
}

export function createRemoteToolsPlugin(services: PluginServices) {
  const tools = createRemoteTools(services);
  return defineExtension({
    name: 'remote-tools',
    tools: [
      tools.envList,
      tools.remoteBash,
      tools.remoteRead,
      tools.remoteWrite,
      tools.remoteEdit,
      tools.remoteListDir,
    ],
  });
}
