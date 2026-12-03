/**
 * 工具适配层的两个小工具函数：判 park、给结果加诊断。
 *
 * ## 为什么需要判 park
 *
 * `@earendil-works/pi-durable` 1.6 起允许工具的 `execute()` 返回 `ToolPark`（`{ kind: 'sleep' | 'wait' }`）把
 * 这次调用挂起，醒来后用**同一份参数再跑一次** `execute()`。上游为此提供 `isPark()`，但它只从
 * `./harness/parks.ts` 内部导出、没进包的主入口（`package.json` 的 `exports` 里也没有对应子路径），所以这里照
 * 它的判据写一份。
 *
 * 判据是 `kind !== undefined` 而不是 `'kind' in result`：上游注释写明「any `kind` makes a park」，且
 * `parkError()` 会拒绝一个 `kind` 不是 `sleep`/`wait` 的 park。用 `in` 会把「恰好带了个值为 `undefined` 的
 * `kind` 键」当成 park 直接透传出去，那是一个既非结果也非合法 park 的东西。
 *
 * ## 为什么加诊断前必须判 park
 *
 * 仓库里两个适配层会在上游工具外面加一条诊断：`file-tools.ts`（`write` 的大小写提醒）与 `legacy-text.ts`
 * （非 UTF-8 文件的解码 / 写回提示）。直接 `{ ...result, diagnostics }` 会把 park 变成一个带结果字段的怪物 ——
 * `parkError()` 的 `RESULT_FIELDS` 检查（`output` / `structuredOutput` / `isError` / `details` / `diagnostics` /
 * `usage` / `control`）当场拒绝，调用以「a park has no result field, but this one has diagnostics」失败。
 * 一个本该睡一会儿再继续的工具，变成一次硬错误。
 */
export function isToolPark(value: unknown): boolean {
  return typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind !== undefined;
}

/** 一条工具诊断，与上游 `ToolDiagnostic` 同形（这里只用到这三个字段）。 */
export type ToolDiagnosticNote = { severity: 'info' | 'warn'; code?: string; message: string };

/**
 * 给工具结果追加一条诊断。park 原样返回（理由见文件头）；非对象原样返回。
 *
 * 两处适配层共用这一份，而不是各抄一遍：以前的写法是两段结构相同、只有 `file-tools.ts` 那份补了 park 判别，
 * `legacy-text.ts` 那份漏了——同一类 bug 在一个文件里修好、在另一个文件里留着，靠人眼比对是发现不了的。
 */
export function withToolDiagnostic<T>(result: T, diagnostic: ToolDiagnosticNote): T {
  if (!result || typeof result !== 'object' || isToolPark(result)) return result;
  const current = (result as { diagnostics?: unknown }).diagnostics;
  const diagnostics = Array.isArray(current) ? [...current, diagnostic] : [diagnostic];
  return { ...(result as object), diagnostics } as T;
}
