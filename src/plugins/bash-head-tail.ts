/**
 * `bash` head+tail retention for outputs that exceed 16KB / 400 lines (used by `src/plugins/shell.ts`).
 *
 * Spill file redaction stays in `shell.ts` (`redactOneSpillFile` / `redactRemoteSpillFile` / `finalizeSpills` /
 * `stripFailedSpillPaths`). This module only:
 *   1. wraps `api.env.exec` to spill at 16KB / 400 lines (strictly greater-than, so exact limits never create files);
 *   2. after `finalizeSpills()` has redacted a spill file, reads head (~4KB) and tail (~12KB) via `env`
 *      (`openBinaryReader` on both `NodeExecutionEnv` and `RemoteExecutionEnv`; text fallback for simple fakes);
 *   3. composes `head + omission note (bytes/lines omitted + path) + tail` within 16KB and 400 lines on UTF-8
 *      character boundaries (never introducing U+FFFD from our own cuts);
 *   4. provides `createShellAfterToolHook()` to attach head+tail+path to `bash` results that `execute()` never returned
 *      normally (timeout throws; abort settles from slot after `execute` threw).
 */
import { boundOutput } from '@earendil-works/chord/output';
import { withoutAbortSignal, type Context } from '@earendil-works/chord/context';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { LiveDoc, ToolTask, hook, type HookRegistration } from '@earendil-works/pi-durable';

const HEAD_BUDGET_BYTES = 4 * 1024;
const TAIL_BUDGET_BYTES = 12 * 1024;
const READ_OVERSCAN = 4;

export interface BashMeterSnapshot {
  bytes: number;
  newlines: number;
  lines: number;
  endedWithNewline: boolean;
}

export interface BashCallState {
  env: ExecutionEnv;
  context: Context;
  needles: () => readonly string[];
  spillPaths: Set<string>;
  /** Incremental & idempotent: redacts only not-yet-processed paths; returns cumulative failed spill paths. */
  finalizeSpills: () => Promise<Set<string>>;
  flushRedactor: () => void;
  getRedactedHead: () => string;
  getRedactedTail: () => string;
  /** Remote spill redaction already reads the full text on remote: reuse it (already redacted) instead of re-reading. */
  preRedactedTexts?: ReadonlyMap<string, string>;
  preAssembled?: { body: string; fullOutputPath?: string };
  meter: { snapshot(): BashMeterSnapshot };
  redactValue: <T>(value: T, needles: readonly string[]) => T;
}

/** Live states for `bash` calls currently inside `execute()` (keyed by `api.taskId`). */
const liveCallStates = new Map<string, BashCallState>();

export function registerBashCall(taskId: string | undefined, state: BashCallState): void {
  if (!taskId) return;
  liveCallStates.set(taskId, state);
  // Safety net: direct `execute()` timeouts intentionally keep state for `afterTool` within the same tick, and
  // `afterTool` / non-abort returns delete it. If no `afterTool` runs, drop it after a short grace period.
  const timer = setTimeout(() => {
    if (liveCallStates.get(taskId) === state) liveCallStates.delete(taskId);
  }, 5_000);
  timer.unref?.();
}

export function forgetBashCall(taskId: string | undefined): void {
  if (taskId) liveCallStates.delete(taskId);
}

export function createStreamMeter() {
  let bytes = 0;
  let newlines = 0;
  let sawAny = false;
  let endedWithNewline = true;
  return {
    push(text: string) {
      if (!text) return;
      sawAny = true;
      bytes += Buffer.byteLength(text, 'utf8');
      for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) newlines += 1;
      endedWithNewline = text.endsWith('\n');
    },
    snapshot(): BashMeterSnapshot {
      return {
        bytes,
        newlines,
        lines: sawAny ? newlines + (endedWithNewline ? 0 : 1) : 0,
        endedWithNewline,
      };
    },
  };
}

export function exceedsBashLimits(snap: BashMeterSnapshot): boolean {
  return snap.bytes > 16 * 1024 || snap.lines > 400;
}

/** Wrap `env` in a Proxy overriding only `exec` (lowering `spill` thresholds). Methods bind to raw target. */
export function wrapBashEnvForSpill(env: ExecutionEnv | undefined): ExecutionEnv | undefined {
  if (!env || typeof env.exec !== 'function') return env;
  return new Proxy(env, {
    get(target, prop) {
      if (prop === 'exec') {
        return (command: string | readonly string[], options?: Record<string, unknown>, context?: Context) =>
          target.exec(
            command,
            {
              ...options,
              spill: { afterBytes: 16 * 1024, afterLines: 400 },
            },
            context as Context,
          );
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? (val as (...args: unknown[]) => unknown).bind(target) : val;
    },
  }) as ExecutionEnv;
}

function decodeHead(raw: Uint8Array): string {
  const text = Buffer.from(raw).toString('utf8');
  return text.endsWith('\uFFFD') ? text.slice(0, -1) : text;
}

function decodeTail(raw: Uint8Array): string {
  const text = Buffer.from(raw).toString('utf8');
  return text.startsWith('\uFFFD') ? text.slice(1) : text;
}

type FileParts = {
  headText: string;
  tailText: string;
  totalBytes: number;
  totalNewlines: number;
  endedWithNewline: boolean;
};

/** Read head + tail + exact totals from an ALREADY-REDACTED spill file using `env` (never local `fs`). */
async function readRedactedFileParts(env: ExecutionEnv, spillPath: string, parent: Context): Promise<FileParts | undefined> {
  const ctx = withoutAbortSignal(parent);
  try {
    if (typeof env.openBinaryReader === 'function') {
      const opened = await env.openBinaryReader(spillPath, { noFollow: true }, ctx);
      if (!opened.ok) return undefined;
      const reader = opened.value;
      try {
        const info = await reader.info(ctx);
        if (!info.ok || info.value.kind !== 'file') return undefined;
        const size = info.value.size;
        const headRead = await reader.read(0, Math.min(size, HEAD_BUDGET_BYTES * READ_OVERSCAN), ctx);
        if (!headRead.ok) return undefined;
        const tailOffset = Math.max(0, size - TAIL_BUDGET_BYTES * READ_OVERSCAN);
        const tailRead = await reader.read(tailOffset, size - tailOffset, ctx);
        if (!tailRead.ok) return undefined;
        const scan = await reader.scanLines({ startLine: 0, endLine: 1 }, ctx);
        const tailRaw = tailRead.value;
        return {
          headText: decodeHead(headRead.value),
          tailText: decodeTail(tailRaw),
          totalBytes: size,
          totalNewlines: scan.ok ? scan.value.newlines : 0,
          endedWithNewline: tailRaw.length > 0 && tailRaw.at(-1) === 0x0a,
        };
      } finally {
        try {
          await reader.close(ctx);
        } catch {
          // ignore close failure
        }
      }
    }
    if (typeof env.readTextFile === 'function') {
      const read = await env.readTextFile(spillPath, ctx);
      if (!read.ok) return undefined;
      const raw = Buffer.from(read.value, 'utf8');
      const newlines = read.value.length === 0 ? 0 : read.value.split('\n').length - 1;
      return {
        headText: decodeHead(raw.subarray(0, HEAD_BUDGET_BYTES * READ_OVERSCAN)),
        tailText: decodeTail(raw.subarray(Math.max(0, raw.length - TAIL_BUDGET_BYTES * READ_OVERSCAN))),
        totalBytes: raw.length,
        totalNewlines: newlines,
        endedWithNewline: read.value.endsWith('\n'),
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function formatSize(bytes: number): string {
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${bytes}B`;
}

function lineCountOf(text: string): number {
  if (text.length === 0) return 0;
  let n = 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) n += 1;
  return text.endsWith('\n') ? n : n + 1;
}

/**
 * Compose `head + note + tail` within 16KB / 400 lines. Never cuts through the omission note (only shrinks head or
 * tail budgets if a pathological path makes the note itself large). Uses `boundOutput` (UTF-8-safe line cuts).
 */
export function composeHeadTailBody(input: {
  headText: string;
  tailText: string;
  totalBytes: number;
  totalNewlines: number;
  endedWithNewline: boolean;
  spillPath?: string;
  pathHidden?: boolean;
}): string {
  // Iteratively tighten only the excess bytes/lines (never halving budgets blindly): starts at 4KB head + 12KB tail,
  // then trims just what note + separators overflow so body sits right under 16KB / 400 lines (~4KB + ~11.8KB).
  let headCap = HEAD_BUDGET_BYTES;
  let tailCap = TAIL_BUDGET_BYTES;
  let headLineCap = 400;
  let tailLineCap = 400;

  const buildOnce = (hCap: number, tCap: number, hLines: number, tLines: number) => {
    let head = boundOutput(input.headText, { retain: 'head', maxBytes: hCap, maxLines: hLines }).text;
    let tail = boundOutput(input.tailText, { retain: 'tail', maxBytes: tCap, maxLines: tLines }).text;

    // Avoid overlapping slices when head+tail spans cover the whole file.
    const headRaw = Buffer.byteLength(head, 'utf8');
    if (headRaw + Buffer.byteLength(tail, 'utf8') > input.totalBytes && input.totalBytes > 0) {
      tail = boundOutput(input.tailText, {
        retain: 'tail',
        maxBytes: Math.max(0, input.totalBytes - headRaw),
        maxLines: tLines,
      }).text;
      if (headRaw + Buffer.byteLength(tail, 'utf8') > input.totalBytes) {
        head = boundOutput(input.headText, {
          retain: 'head',
          maxBytes: Math.max(0, input.totalBytes - Buffer.byteLength(tail, 'utf8')),
          maxLines: hLines,
        }).text;
      }
    }

    const headB = Buffer.byteLength(head, 'utf8');
    const tailB = Buffer.byteLength(tail, 'utf8');
    const totalLines = input.totalNewlines + (input.totalBytes > 0 && !input.endedWithNewline ? 1 : 0);
    const omittedBytes = Math.max(0, input.totalBytes - (headB + tailB));
    const omittedLines = Math.max(0, totalLines - lineCountOf(head) - lineCountOf(tail));

    const note = input.spillPath
      ? `…（中间省略 ${formatSize(omittedBytes)} / ${omittedLines} 行；完整输出文件：${input.spillPath}）…`
      : input.pathHidden
        ? `…（中间省略 ${formatSize(omittedBytes)} / ${omittedLines} 行；完整输出文件未能安全保留，路径已隐藏）…`
        : `…（中间省略 ${formatSize(omittedBytes)} / ${omittedLines} 行）…`;

    const sep1 = head.length > 0 && !head.endsWith('\n') ? '\n' : '';
    const sep2 = tail.length > 0 && !tail.startsWith('\n') ? '\n' : '';
    const text = `${head}${sep1}${note}${sep2}${tail}`;
    const bounded = boundOutput(text, { retain: 'tail', maxBytes: 16 * 1024, maxLines: 400 });
    // Count lines the way boundOutput / bounds do (separators and note each contribute newlines / lines).
    const actualLines = text.length === 0 ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
    return {
      text,
      boundedText: bounded.text,
      droppedBytes: bounded.droppedBytes,
      overBytes: Math.max(0, Buffer.byteLength(text, 'utf8') - (16 * 1024 - 16)),
      overLines: Math.max(0, actualLines - 396),
      headBytes: headB,
      tailBytes: tailB,
    };
  };

  for (let iter = 0; iter < 24; iter += 1) {
    const r = buildOnce(headCap, tailCap, headLineCap, tailLineCap);
    if (r.droppedBytes === 0 && r.overLines === 0) return r.text;
    // Trim excess (plus 24B slack for note digit growth / multi-byte cut alignment) from tail first, then head.
    if (r.overBytes > 0) {
      const trim = r.overBytes + 32;
      if (tailCap - trim >= 256) tailCap -= trim;
      else {
        const rest = trim - Math.max(0, tailCap - 256);
        tailCap = Math.max(0, tailCap - trim);
        headCap = Math.max(256, headCap - rest);
      }
    }
    if (r.overLines > 0) {
      const trimL = r.overLines + 4;
      if (tailLineCap - trimL >= 20) tailLineCap -= trimL;
      else {
        const rest = trimL - Math.max(0, tailLineCap - 20);
        tailLineCap = Math.max(20, tailLineCap - trimL);
        headLineCap = Math.max(20, headLineCap - rest);
      }
    }
  }
  return boundOutput(buildOnce(headCap, tailCap, headLineCap, tailLineCap).text, {
    retain: 'tail',
    maxBytes: 16 * 1024,
    maxLines: 400,
  }).text;
}

/** Build head+tail body text and matching `fullOutputPath` from kept (already redacted) spill file or redacted stream. */
export async function assembleHeadTail(
  state: BashCallState,
  options: { keptSpillPath: string | undefined; failedSpillPaths: ReadonlySet<string> },
): Promise<{ body: string; fullOutputPath?: string; failed: boolean }> {
  const redact = (s: string) => state.redactValue(s, state.needles());
  state.flushRedactor();
  const { keptSpillPath, failedSpillPaths } = options;
  const fileFailed = keptSpillPath !== undefined && failedSpillPaths.has(keptSpillPath);

  if (keptSpillPath && !fileFailed) {
    const pre = state.preRedactedTexts?.get(keptSpillPath);
    const parts = pre !== undefined
      ? {
          headText: pre.slice(0, HEAD_BUDGET_BYTES * 2),
          tailText: pre.slice(-TAIL_BUDGET_BYTES * 2),
          totalBytes: Buffer.byteLength(pre, 'utf8'),
          totalNewlines: pre.length === 0 ? 0 : pre.split('\n').length - 1,
          endedWithNewline: pre.endsWith('\n'),
        }
      : await readRedactedFileParts(state.env, keptSpillPath, state.context);
    if (parts) {
      const safePath = redact(keptSpillPath);
      const hasPath = safePath.length > 0 && !safePath.includes('[REDACTED]');
      const body = redact(
        composeHeadTailBody({
          headText: parts.headText,
          tailText: parts.tailText,
          totalBytes: parts.totalBytes,
          totalNewlines: parts.totalNewlines,
          endedWithNewline: parts.endedWithNewline,
          ...(hasPath ? { spillPath: safePath } : { pathHidden: true }),
        }),
      );
      return { body, ...(hasPath ? { fullOutputPath: safePath } : {}), failed: false };
    }
  }

  const meter = state.meter.snapshot();
  const safePath = keptSpillPath && !fileFailed ? redact(keptSpillPath) : undefined;
  const hasPath = Boolean(safePath && !safePath.includes('[REDACTED]'));
  const body = redact(
    composeHeadTailBody({
      headText: state.getRedactedHead(),
      tailText: state.getRedactedTail(),
      totalBytes: meter.bytes,
      totalNewlines: meter.newlines,
      endedWithNewline: meter.endedWithNewline,
      ...(hasPath && safePath ? { spillPath: safePath } : { pathHidden: true }),
    }),
  );
  return {
    body,
    ...(hasPath && safePath ? { fullOutputPath: safePath } : {}),
    failed: fileFailed || failedSpillPaths.size > 0,
  };
}

function stripUndefinedFields(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function stripFailedPaths(value: unknown, failedPaths: ReadonlySet<string>): unknown {
  if (failedPaths.size === 0) return value;
  if (typeof value === 'string') {
    let out = value;
    for (const p of failedPaths) {
      if (out.includes(p)) out = out.split(p).join('[REDACTED]');
    }
    return out;
  }
  if (Array.isArray(value)) return value.map((item) => stripFailedPaths(item, failedPaths));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'fullOutputPath' && typeof v === 'string' && failedPaths.has(v)) continue;
      out[k] = stripFailedPaths(v, failedPaths);
    }
    return out;
  }
  return value;
}

function redactedDiagnostics(
  diags: ReadonlyArray<{ severity: string; code?: string; message: string }>,
  failedSpillPaths: ReadonlySet<string>,
  redact: (s: string) => string,
): Array<{ severity: 'info' | 'warn' | 'error'; code?: string; message: string }> {
  const out: Array<{ severity: 'info' | 'warn' | 'error'; code?: string; message: string }> = [];
  const seen = new Set<string>();
  for (const d of diags) {
    if (d.code === 'truncated') continue;
    if (d.code === 'full_output') {
      const m = /^Full output:\s*(.+)$/.exec(d.message ?? '');
      const p = m?.[1]?.trim();
      if (p && failedSpillPaths.has(p)) continue;
    }
    const message = redact(d.message ?? '');
    let safeMessage = message;
    for (const p of failedSpillPaths) {
      if (safeMessage.includes(p)) safeMessage = safeMessage.split(p).join('[REDACTED]');
    }
    const safe = {
      severity: (d.severity === 'warn' || d.severity === 'error' ? d.severity : 'info') as 'info' | 'warn' | 'error',
      ...(d.code !== undefined ? { code: d.code } : {}),
      message: safeMessage,
    };
    const key = `${safe.code ?? ''}\u0000${safe.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(safe);
  }
  return out;
}

/**
 * Post-process a normal `execute` result (exit 0 or non-zero exit) once spills are finalized and redacted.
 * Returns explicit `output` so Harness shows head+tail (not the retained 16KB tail slot).
 */
export async function attachHeadTailToResult(
  res: Record<string, unknown>,
  state: BashCallState,
  failedSpillPaths: ReadonlySet<string>,
): Promise<Record<string, unknown>> {
  const redact = (s: string) => state.redactValue(s, state.needles());
  const sanitized = redact(stripFailedPaths(res, failedSpillPaths) as never) as unknown as Record<string, unknown>;
  const structuredPath = (sanitized.structuredOutput as { fullOutputPath?: unknown } | undefined)?.fullOutputPath;
  const keptCandidates = [...state.spillPaths].filter((p) => !failedSpillPaths.has(p));
  const keptPath =
    typeof structuredPath === 'string' && structuredPath
      ? keptCandidates.find((p) => redact(p) === structuredPath || p === structuredPath)
      : keptCandidates.at(-1);

  const assembled = await assembleHeadTail(state, {
    keptSpillPath: keptPath,
    failedSpillPaths,
  });

  const diags = redactedDiagnostics(
    Array.isArray(sanitized.diagnostics)
      ? (sanitized.diagnostics as Array<{ severity: string; code?: string; message: string }>)
      : [],
    failedSpillPaths,
    redact,
  );
  diags.push({
    severity: failedSpillPaths.size > 0 && !assembled.fullOutputPath ? 'warn' : 'info',
    code: 'output_truncated',
    message:
      failedSpillPaths.size > 0 && !assembled.fullOutputPath
        ? '[输出已截断（超过 400 行 / 16KB），正文保留首尾；完整输出文件未能安全保留（路径已隐藏），请用管道过滤或重定向到新文件后分段查看]'
        : '[输出已截断（超过 400 行 / 16KB），正文保留首尾与完整输出文件路径]',
  });

  const st = sanitized.structuredOutput as Record<string, unknown> | undefined;
  const nextSt = st
    ? stripUndefinedFields({
        ...st,
        output: assembled.body,
        truncated: true,
        ...(assembled.fullOutputPath ? { fullOutputPath: assembled.fullOutputPath } : {}),
      })
    : undefined;

  return stripUndefinedFields({
    ...sanitized,
    output: [{ type: 'text', text: assembled.body }],
    ...(nextSt ? { structuredOutput: nextSt } : {}),
    diagnostics: diags,
  });
}

/**
 * `afterTool` hook for bash results where `execute()` did not return a normal result:
 * - timeout: `execute()` threw (`UPSTREAM_TIMEOUT`); Harness turns it into `{ isError: true, diagnostics: [tool_error] }`
 *   and then runs `finalResult` (keeps valid `structuredOutput`).
 * - abort / interruption: `execute()` threw on abort; scheduler's abort handler settles from slot with `aborted`
 *   diagnostic and calls `afterHarnessResult` (which drops `structuredOutput` by platform contract).
 * Both `isError` and error/abort diagnostics are left untouched.
 */
export function createShellAfterToolHook(): HookRegistration {
  return hook(ToolTask, {
    afterTool: async (call, result, api, context) => {
      if (call.name !== 'bash') return undefined;
      const taskId = String(api.taskId);
      const state = liveCallStates.get(taskId);
      if (!state) return undefined;
      // A normal `execute` return removes itself in `finally`; reaching here means `execute` threw (timeout/abort)
      // OR settled with `output` omitted (not our path).
      forgetBashCall(taskId);

      const meterSnap = state.meter.snapshot();
      if (state.spillPaths.size === 0 && !exceedsBashLimits(meterSnap)) {
        return undefined;
      }

      const slotDiags: Array<{ severity: string; code?: string; message: string }> = [];
      let slotTail = '';
      try {
        const live = (await api.snapshot(LiveDoc, api.conversationId, context)) as unknown as {
          tools?: Array<{ taskId?: unknown; diagnostics?: Array<{ severity: string; code?: string; message: string }>; output?: string }>;
          nestedTools?: Array<{ taskId?: unknown; diagnostics?: Array<{ severity: string; code?: string; message: string }>; output?: string }>;
        } | undefined;
        const slots = [...(live?.tools ?? []), ...(live?.nestedTools ?? [])];
        const slot = slots.find((s) => String(s.taskId) === String(api.taskId));
        for (const d of slot?.diagnostics ?? []) slotDiags.push(d);
        slotTail = slot?.output ?? '';
      } catch {
        // ignore snapshot errors in restricted contexts
      }

      const failedSpillPaths = await state.finalizeSpills();
      const keptCandidates = [...state.spillPaths].filter((p) => !failedSpillPaths.has(p));
      const assembled = state.preAssembled ?? (await assembleHeadTail(state, {
        keptSpillPath: keptCandidates.at(-1),
        failedSpillPaths,
      }));

      const redact = (s: string) => state.redactValue(s, state.needles());
      const mergedDiags = redactedDiagnostics(
        [...(result.diagnostics ?? []), ...slotDiags],
        failedSpillPaths,
        redact,
      );
      if (assembled.fullOutputPath) {
        const already = mergedDiags.some((d) => d.code === 'full_output' && d.message.includes(assembled.fullOutputPath!));
        if (!already) {
          mergedDiags.push({ severity: 'info', code: 'full_output', message: `Full output: ${assembled.fullOutputPath}` });
        }
        mergedDiags.push({
          severity: 'info',
          code: 'output_truncated',
          message: '[输出已截断（超过 400 行 / 16KB），正文保留首尾与完整输出文件路径]',
        });
      } else {
        mergedDiags.push({
          severity: 'warn',
          code: 'output_truncated',
          message: '[输出已截断（超过 400 行 / 16KB），正文保留首尾；完整输出文件未能安全保留（路径已隐藏），请用管道过滤或重定向到新文件后分段查看]',
        });
      }

      const body = assembled.body || redact(slotTail);
      const isSlotBuilt = (result.diagnostics ?? []).some((d) => d.code === 'aborted' || d.code === 'interrupted' || d.code === 'abandoned');
      // Slot-built results pass through Harness's `afterHarnessResult`, which strips `structuredOutput`. Put the
      // head+tail and path into `details` and the existing error diagnostic's message (without changing its code,
      // severity, count or `isError`) so nested callers / `codemode` still receive the path.
      const diagList = isSlotBuilt && assembled.fullOutputPath
        ? (() => {
            let appended = false;
            return mergedDiags.map((d) => {
              if (!appended && d.severity === 'error') {
                appended = true;
                return { ...d, message: `${d.message}\n完整输出文件：${assembled.fullOutputPath}` };
              }
              return d;
            });
          })()
        : mergedDiags;
      const next: Record<string, unknown> = {
        ...result,
        output: [{ type: 'text', text: body }],
        diagnostics: diagList,
        ...(isSlotBuilt
          ? { details: { output: body, ...(assembled.fullOutputPath ? { fullOutputPath: assembled.fullOutputPath } : {}) } }
          : {}),
      };
      // For slot-built results (`afterHarnessResult`) `structuredOutput` is stripped by Harness anyway; for a thrown
      // timeout (`finalResult` → `nestedResult`), keeping valid `structuredOutput` gives scripts the full head+tail
      // text and `fullOutputPath` (schema fields `output`/`truncated`/`exitCode`/`fullOutputPath` all valid).
      if (!isSlotBuilt) {
        next.structuredOutput = {
          output: body,
          truncated: true,
          ...(assembled.fullOutputPath ? { fullOutputPath: assembled.fullOutputPath } : {}),
          exitCode: 1,
        };
      } else {
        delete next.structuredOutput;
      }
      return next;
    },
  });
}
