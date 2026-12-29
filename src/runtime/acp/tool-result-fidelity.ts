import { sanitizeToolOutputString } from './output-sanitize.js';
import { extractToolUpdateOutput } from './protocol-options.js';

type ToolStreamEvent =
  | {
      type: 'tool_call';
      callId: string;
      title: string;
      name?: string;
      kind?: string;
      status?: string;
      rawInput?: unknown;
    }
  | {
      type: 'tool_call_update';
      callId: string;
      title?: string;
      name?: string;
      kind?: string;
      status?: string;
      rawInput?: unknown;
      output?: string;
      isError?: boolean;
    };

type ToolCallUpdateStreamEvent = Extract<ToolStreamEvent, { type: 'tool_call_update' }>;

interface RawToolUpdate {
  sessionUpdate?: string;
  toolCallId: string;
  title?: string | null;
  kind?: string | null;
  name?: string | null;
  status?: string | null;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown;
  _meta?: unknown;
}

/**
 * Antigravity shell 固定包装头的退出码行（tools.(*RunCommandTool).buildResultWithCwd）：
 * [可选截断说明两行] [可选 Created At / Completed At / Duration 行] `Command exited with code N.` + 空行 + 正文引导。
 * 只锚定 `^`（不加 m 标志）：正文中间、`cat` 日志或 `grep` 源码里的同一句话一律不匹配。
 */
const ANTIGRAVITY_EXIT_HEADER_RE =
  /^(?:The tool's output was truncated[^\n]*\n\nHere is a preview with the middle of the output truncated:\n)?(?:(?:Created At|Completed At|Duration): [^\n]*\n)*Command exited with code (-?\d+)\.\n\n(?:Command output:\n|No output from the command\.(?:\n|$)|$)/;

const EXIT_CODE_ONLY_JSON_RE = /^\{\s*"exit_code"\s*:\s*(-?\d+)\s*\}$/;

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'shell',
  'exec_command',
  'run_command',
  'execute_command',
  'local_shell',
  'shell_command',
  'write_stdin',
  'command_status',
]);

const GENERIC_TOOL_NAMES = new Set(['bash', 'acp_step', 'mcp_call']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function hasMcpIdentity(input: Record<string, unknown> | undefined, meta?: unknown): boolean {
  if (isPlainObject(meta) && (meta.is_mcp_tool_call === true || meta.mcp === true)) return true;
  if (!input) return false;
  const server = nonEmptyString(input.server) ?? nonEmptyString(input.ServerName);
  const tool = nonEmptyString(input.tool) ?? nonEmptyString(input.ToolName);
  return Boolean(server && tool);
}

function hasShellCommandField(input: Record<string, unknown> | undefined): boolean {
  if (!input) return false;
  return ['command', 'cmd', 'CommandLine'].some((key) => {
    const value = input[key];
    return typeof value === 'string' && Boolean(value.trim());
  });
}

function isShellName(raw: string | undefined): boolean {
  return Boolean(raw && SHELL_TOOL_NAMES.has(raw.trim().toLowerCase()));
}

/**
 * 判断一次工具调用是否属于 shell/execute。
 * 优先采信已知的具体 `toolName`（如 `read`/`swarm_read`/`remote_bash` 直接排除），再回退 `kind` 与入参命令字段。
 */
export function isShellToolCall(signals: {
  kind?: string;
  name?: string;
  toolName?: string;
  rawName?: string;
  rawInput?: unknown;
  inputObj?: Record<string, unknown>;
}): boolean {
  const input = isPlainObject(signals.rawInput) ? signals.rawInput : undefined;
  const mergedInput = isPlainObject(signals.inputObj) ? signals.inputObj : undefined;
  const explicitName = nonEmptyString(signals.name) ?? nonEmptyString(signals.rawName);
  const toolName = nonEmptyString(signals.toolName);
  const name = explicitName ?? toolName;

  if (hasShellCommandField(input)) return true;
  if (hasShellCommandField(mergedInput) && !explicitName) return true;
  if (hasMcpIdentity(input) || hasMcpIdentity(mergedInput)) return false;
  if (toolName && isShellName(toolName)) return true;
  if (name) {
    const lower = name.toLowerCase();
    if (lower.startsWith('mcp_') || lower === 'call_mcp_tool') return false;
    if (isShellName(name)) return true;
    if (toolName && !GENERIC_TOOL_NAMES.has(toolName.toLowerCase())) return false;
  }
  if (hasShellCommandField(mergedInput)) return true;
  if (toolName && !GENERIC_TOOL_NAMES.has(toolName.toLowerCase())) return false;
  return signals.kind === 'execute' && !explicitName;
}

/** Antigravity 固定包装头里的退出码；非固定包装位置返回 undefined。 */
export function parseAntigravityShellExitCode(text: string | undefined): number | undefined {
  if (!text || !text.includes('Command exited with code ')) return undefined;
  const match = ANTIGRAVITY_EXIT_HEADER_RE.exec(text.replace(/\r\n?/g, '\n'));
  return match ? Number(match[1]) : undefined;
}

/** 只含 `{"exit_code": N}` 的包装（兼容 pretty JSON / 首尾空白 / 字符串数字）。 */
export function parseExitCodeOnlyOutput(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const match = EXIT_CODE_ONLY_JSON_RE.exec(text.trim());
  return match ? Number(match[1]) : undefined;
}

/**
 * 已有非空输出时，空串或「只含退出码的包装」不覆盖；正常的新非空输出照旧替换（不拼接）。
 */
export function shouldReplaceToolOutput(
  existing: string | undefined,
  incoming: string | undefined,
  isShell: boolean,
): boolean {
  if (incoming === undefined) return false;
  if (existing !== undefined && existing.length > 0) {
    if (incoming.trim() === '') return false;
    if (isShell && parseExitCodeOnlyOutput(incoming) !== undefined) return false;
  }
  return true;
}

interface TerminalMetaInfo {
  delta?: string;
  snapshot?: string;
  exitCode?: number;
  hasExit: boolean;
}

function extractTerminalMeta(meta: unknown): TerminalMetaInfo {
  if (!isPlainObject(meta)) return { hasExit: false };
  const deltaObj = isPlainObject(meta.terminal_output_delta) ? meta.terminal_output_delta : undefined;
  const snapshotObj = isPlainObject(meta.terminal_output) ? meta.terminal_output : undefined;
  const exitObj = isPlainObject(meta.terminal_exit) ? meta.terminal_exit : undefined;
  const rawExit = exitObj?.exit_code;
  const exitCode =
    typeof rawExit === 'number' && Number.isFinite(rawExit)
      ? rawExit
      : typeof rawExit === 'string' && /^-?\d+$/.test(rawExit.trim())
        ? Number(rawExit.trim())
        : undefined;
  return {
    hasExit: Boolean(exitObj),
    ...(deltaObj && typeof deltaObj.data === 'string' ? { delta: deltaObj.data } : {}),
    ...(snapshotObj && typeof snapshotObj.data === 'string' ? { snapshot: snapshotObj.data } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
  };
}

export function shellTerminalFailure(signals: {
  status?: string;
  output?: string;
  kind?: string;
  name?: string;
  toolName?: string;
  rawName?: string;
  rawInput?: unknown;
  inputObj?: Record<string, unknown>;
}): boolean {
  if (signals.status === 'failed') return true;
  if (signals.status !== 'completed') return false;
  if (!isShellToolCall(signals)) return false;
  const agyCode = parseAntigravityShellExitCode(signals.output);
  const exitCode = parseExitCodeOnlyOutput(signals.output);
  return (agyCode !== undefined && agyCode !== 0) || (exitCode !== undefined && exitCode !== 0);
}

// 仅作用于新增的 terminal_output_delta / terminal_output 累积：开头 4K + 结尾 12K 字符。
const STDOUT_HEAD_LIMIT = 4096;
const STDOUT_TAIL_LIMIT = 12 * 1024;
const STDOUT_KEEP_LIMIT = STDOUT_HEAD_LIMIT + STDOUT_TAIL_LIMIT;

function takeHeadChars(text: string, maxChars: number): string {
  const out = text.slice(0, maxChars);
  if (!out) return out;
  const last = out.charCodeAt(out.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? out.slice(0, -1) : out;
}

function takeTailChars(text: string, maxChars: number): string {
  const out = text.slice(Math.max(0, text.length - maxChars));
  if (!out) return out;
  const first = out.charCodeAt(0);
  return first >= 0xdc00 && first <= 0xdfff ? out.slice(1) : out;
}

/** O(1) 摊销的有界 stdout 累积器：未超出时保留原始分片逐字还原，超出后只留固定大小的头尾。 */
class BoundedStdout {
  private parts: string[] = [];
  private head = '';
  private tail = '';
  private overflowed = false;
  private hasContent = false;
  private totalChars = 0;

  appendDelta(chunk: string): void {
    if (!chunk) return;
    this.totalChars += chunk.length;
    this.hasContent = true;
    if (!this.overflowed) {
      this.parts.push(chunk);
      if (this.totalChars > STDOUT_KEEP_LIMIT) this.compact();
      return;
    }
    this.tail += chunk;
    if (this.tail.length > STDOUT_TAIL_LIMIT * 2) {
      this.tail = takeTailChars(this.tail, STDOUT_TAIL_LIMIT);
    }
  }

  setSnapshot(snapshot: string): void {
    this.parts = [];
    this.totalChars = snapshot.length;
    this.hasContent = true;
    if (snapshot.length <= STDOUT_KEEP_LIMIT) {
      this.head = '';
      this.tail = '';
      this.overflowed = false;
      this.parts.push(snapshot);
    } else {
      this.head = takeHeadChars(snapshot, STDOUT_HEAD_LIMIT);
      this.tail = takeTailChars(snapshot, STDOUT_TAIL_LIMIT);
      this.overflowed = true;
    }
  }

  hasStdout(): boolean {
    return this.hasContent;
  }

  materialize(): string {
    if (!this.overflowed) return this.parts.join('');
    const tail = takeTailChars(this.tail, STDOUT_TAIL_LIMIT);
    const omitted = this.totalChars - this.head.length - tail.length;
    if (omitted <= 0) return `${this.head}${tail}`;
    return `${this.head}\n\n…[中间省略 ${omitted} 个字符]…\n\n${tail}`;
  }

  private compact(): void {
    const full = this.parts.join('');
    this.parts = [];
    this.head = takeHeadChars(full, STDOUT_HEAD_LIMIT);
    this.tail = takeTailChars(full.slice(this.head.length), STDOUT_TAIL_LIMIT);
    this.overflowed = true;
  }
}

interface TrackedShellCall {
  kind?: string;
  name?: string;
  shellishInput: boolean;
  mcpish: boolean;
  stdout: BoundedStdout;
  lastNonEmptyOutput?: string;
}

/**
 * 单次 `runPrompt` 内的工具结果跟踪：
 * - 累积 Codex `_meta.terminal_output_delta` stdout，末帧只给 `{"exit_code"}` / 空串 / `terminal_exit` 时补回 stdout；
 * - 仅对 shell/execute 的终态结果识别 Antigravity 固定包装头非零退出码与退出码包装，标 `isError`。
 */
export function createToolResultFidelityTracker() {
  const calls = new Map<string, TrackedShellCall>();

  const track = (update: RawToolUpdate): TrackedShellCall => {
    const prev = calls.get(update.toolCallId);
    const recInput = isPlainObject(update.rawInput) ? update.rawInput : undefined;
    const kind = nonEmptyString(update.kind) ?? prev?.kind;
    const name = nonEmptyString(update.name) ?? prev?.name;
    const shellishInput = Boolean(prev?.shellishInput) || hasShellCommandField(recInput);
    const mcpish = Boolean(prev?.mcpish) || hasMcpIdentity(recInput, update._meta);
    const next: TrackedShellCall = {
      ...(kind ? { kind } : {}),
      ...(name ? { name } : {}),
      shellishInput,
      mcpish,
      stdout: prev?.stdout ?? new BoundedStdout(),
      ...(prev?.lastNonEmptyOutput !== undefined ? { lastNonEmptyOutput: prev.lastNonEmptyOutput } : {}),
    };
    const meta = extractTerminalMeta(update._meta);
    if (meta.delta !== undefined) {
      // terminal_output_delta 是增量流：按到达顺序追加，不能按字符串相等去重（连续两行相同输出很常见）
      next.stdout.appendDelta(meta.delta);
    } else if (meta.snapshot !== undefined) {
      next.stdout.setSnapshot(meta.snapshot);
    }
    calls.set(update.toolCallId, next);
    return next;
  };

  const evaluate = (
    call: TrackedShellCall,
    update: RawToolUpdate,
    meta: TerminalMetaInfo,
    extracted: string | undefined,
  ): { output: string | undefined; isError: boolean } => {
    const status = nonEmptyString(update.status);
    const isTerminal = status === 'completed' || status === 'failed';
    const canFlushStdout = isTerminal || meta.hasExit;
    const shell = !call.mcpish &&
      isShellToolCall({
        kind: call.kind,
        name: call.name,
        rawInput: call.shellishInput ? { command: 'tracked' } : update.rawInput,
      });

    let nonZeroExit = false;
    if (shell && canFlushStdout) {
      const agyCode = parseAntigravityShellExitCode(extracted);
      const wrapperCode = parseExitCodeOnlyOutput(extracted);
      const rawObj = isPlainObject(update.rawOutput) ? update.rawOutput : undefined;
      const rawObjCode =
        rawObj && Object.keys(rawObj).length === 1 && rawObj.exit_code !== undefined
          ? Number(rawObj.exit_code)
          : undefined;
      nonZeroExit =
        (meta.exitCode !== undefined && meta.exitCode !== 0) ||
        (agyCode !== undefined && agyCode !== 0) ||
        (wrapperCode !== undefined && wrapperCode !== 0) ||
        (rawObjCode !== undefined && Number.isFinite(rawObjCode) && rawObjCode !== 0);
    }

    let output = extracted;
    const exitOnlyCode = output !== undefined ? parseExitCodeOnlyOutput(output) : undefined;
    const isEmptyText = output !== undefined && output.trim() === '';
    // 非终态且不带 terminal_exit 的帧只累积增量，绝不把累积 stdout 拼进 output 下发。
    if (canFlushStdout && (output === undefined || isEmptyText || exitOnlyCode !== undefined)) {
      if (shell && call.stdout.hasStdout()) {
        // 有界（头 4K + 尾 12K）拼完后统一脱敏一次（与 extractToolUpdateOutput 字符串路径一致）。
        output = sanitizeToolOutputString(call.stdout.materialize());
      } else if (shell && exitOnlyCode === 0 && status !== 'failed') {
        output = undefined;
      } else if (shell && (isEmptyText || exitOnlyCode !== undefined) && call.lastNonEmptyOutput) {
        output = call.lastNonEmptyOutput;
      }
    }
    if (canFlushStdout && output !== undefined && output.trim() !== '' && parseExitCodeOnlyOutput(output) === undefined) {
      call.lastNonEmptyOutput = output;
    }

    return { output, isError: status === 'failed' || nonZeroExit };
  };

  return {
    /** 将原始 `tool_call` 转成 `tool_call` 或终态 `tool_call_update`（首帧即终态且带可见正文或需补 output/isError 时走 update 以便落库保留完整结果）。 */
    toolCallEvents(base: ToolStreamEvent, update: RawToolUpdate): ToolStreamEvent[] {
      const call = track(update);
      const meta = extractTerminalMeta(update._meta);
      const status = nonEmptyString(update.status);
      const isTerminal = status === 'completed' || status === 'failed';
      if (!isTerminal && update.rawOutput === undefined && !meta.hasExit) return [base];

      const extracted = extractToolUpdateOutput(update);
      const result = evaluate(call, update, meta, extracted);
      if (isTerminal) calls.delete(update.toolCallId);
      if (base.type !== 'tool_call') return [base];

      const needsUpdateEvent =
        (result.isError && status !== 'failed') ||
        (result.output !== undefined && result.output !== extracted) ||
        (result.output === undefined && extracted !== undefined && isExitCodeWrapperText(extracted) && !call.stdout.hasStdout()) ||
        (isTerminal && result.output !== undefined && result.output.trim() !== '');
      if (!needsUpdateEvent) return [base];
      const updateEvent: ToolCallUpdateStreamEvent = {
        type: 'tool_call_update',
        callId: base.callId,
        ...(base.title !== undefined ? { title: base.title } : {}),
        ...(base.name !== undefined ? { name: base.name } : {}),
        ...(base.kind !== undefined ? { kind: base.kind } : {}),
        ...(base.status !== undefined ? { status: base.status } : {}),
        ...(base.rawInput !== undefined ? { rawInput: base.rawInput } : {}),
        ...(result.output !== undefined ? { output: result.output } : {}),
        isError: result.isError,
      };
      return [updateEvent];
    },

    toolCallUpdateEvent(base: ToolCallUpdateStreamEvent, update: RawToolUpdate): ToolCallUpdateStreamEvent {
      const call = track(update);
      const meta = extractTerminalMeta(update._meta);
      const result = evaluate(call, update, meta, base.output);
      const status = nonEmptyString(update.status);
      if (status === 'completed' || status === 'failed') {
        calls.delete(update.toolCallId);
        return {
          ...base,
          ...(result.output !== undefined ? { output: result.output } : {}),
          isError: result.isError,
        };
      }
      return {
        ...base,
        ...(result.output !== undefined ? { output: result.output } : {}),
        isError: result.isError,
      };
    },
  };
}

function isExitCodeWrapperText(text: string): boolean {
  return parseExitCodeOnlyOutput(text) !== undefined;
}
