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
