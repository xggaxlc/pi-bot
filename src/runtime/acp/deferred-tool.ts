export const DEFER_EXECUTE_TOOL_NAME = 'DeferExecuteTool';

export interface UnwrappedDeferExecuteToolCall {
  toolName: string;
  params: Record<string, unknown>;
}

export function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * 精确识别 CodeBuddy 的 `DeferExecuteTool` 包装工具名（大小写敏感、不切段、不看 title）。
 */
export function isDeferExecuteToolWrapper(name?: string): boolean {
  return typeof name === 'string' && name.trim() === DEFER_EXECUTE_TOOL_NAME;
}

/**
 * 安全解包 CodeBuddy 的 `DeferExecuteTool` 调用：仅当 `name` 精确为 `DeferExecuteTool`，
 * 且 `rawInput` 为包含非空字符串 `toolName` 与普通对象 `params` 的普通对象时返回解包结果；
 * 其余形态一律返回 `undefined`，交由调用方 fail-closed。
 */
export function unwrapDeferExecuteToolInput(
  name: string | undefined,
  rawInput: unknown,
): UnwrappedDeferExecuteToolCall | undefined {
  if (!isDeferExecuteToolWrapper(name) || !isPlainObjectRecord(rawInput)) return undefined;
  const rawToolName = rawInput.toolName;
  if (typeof rawToolName !== 'string') return undefined;
  const toolName = rawToolName.trim();
  if (!toolName) return undefined;
  const params = rawInput.params;
  if (!isPlainObjectRecord(params)) return undefined;
  return { toolName, params };
}

export interface ShellFieldScan {
  command: string;
  commands: string[];
  hasCommandKey: boolean;
  hasCmdKey: boolean;
  hasNestedShellKey: boolean;
  hasNonStringShellValue: boolean;
  suspicious: boolean;
}

/**
 * 合并内层真实参数与外层包装层的 shell 字段扫描结果：
 * 内层 `command` 优先成为评估与审批展示值，仅当内层无命令时才回退外层可疑命令；
 * 异常标志与多命令冲突判定一律取并集，防止外层假命令遮蔽内层真命令或丢失 `forceAsk`。
 */
export function mergeShellFieldScans(inner: ShellFieldScan, wrapper: ShellFieldScan): ShellFieldScan {
  const commands = [...inner.commands, ...wrapper.commands];
  return {
    command: inner.command || wrapper.command,
    commands,
    hasCommandKey: inner.hasCommandKey || wrapper.hasCommandKey,
    hasCmdKey: inner.hasCmdKey || wrapper.hasCmdKey,
    hasNestedShellKey: inner.hasNestedShellKey || wrapper.hasNestedShellKey,
    hasNonStringShellValue: inner.hasNonStringShellValue || wrapper.hasNonStringShellValue,
    suspicious: inner.suspicious || wrapper.suspicious || new Set(commands).size > 1,
  };
}
