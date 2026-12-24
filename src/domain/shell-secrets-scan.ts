/**
 * 从一条 shell 命令行里挑出「可能是文件路径」的 token，供调用方用 `isProtectedSecretsTarget` 判归属。
 *
 * 为什么需要它：文件工具（`read` / `write` / `send_file`）有 `path` 参数，`evaluateCall` 里那条「凭据目录
 * 永不可访问」的硬规则直接看参数就够了。`bash` 没有 `path`，命令是一整条字符串 —— 不扫命令行，
 * `bash: command="cat ~/.pi-bot/secrets/xxx"` 就只按普通 `shell` 能力走策略，策略 allow 时明文凭据直接出来。
 *
 * 这个模块**只做分词与变量展开，不做归属判定**。这是刻意的分工：
 * - 归属判定只有一个实现（`runtime/approval-helpers.ts` 的 `isProtectedSecretsTarget`，走 realpath + 大小写
 *   归一），扫出来的候选原样交给它，两侧不可能给出不同答案；
 * - 因此「命令里出现 secrets 这个词」不会命中：`secrets` 这个词解析成 `<cwd>/secrets`，除非 cwd 真的就是数据
 *   目录，否则不满足归属判定。人话（`echo "不要读 secrets 目录"`）正因为是这条规则才不被误杀，而不是靠一份
 *   中文关键词黑名单。
 *
 * 已知挡不住的形态（我们**不是**沙箱，见 `docs/trust-model.md`）：
 * - 运行时才产生的路径：`$(echo c2VjcmV0cw== | base64 -d)`、`X=secret; cat ~/.pi-bot/$X/...`、从文件里读出来的路径；
 * - 不出现凭据路径的遍历：`find ~ -name '*.token'`、`grep -r xxx ~`（读的是整棵家目录，候选里没有 secrets）；
 * - `cd <data> && cat secrets/x`：相对路径按本命令的 cwd 判，`cd` 之后的隐含 cwd 不建模；
 * - 未知变量的拼接结果（`$FOO/...` 里 FOO 没有值时原样保留，解析成 `<cwd>/$FOO/...`，不算命中）。
 * 这些都是「策略层的早拒」的边界，真正的运行时限界仍然是 `shell-isolation.ts` 与 `secrets-guard.ts`。
 */

/** 命令行里会切开 token 的字符（空白 + shell 元字符 + 引号 + 赋值号）。刻意把 `=` 切开：`P=/x/y` 的右半边是路径。 */
const TOKEN_SPLIT = /[\s|;&()<>`"'=]+/;

/** `$NAME` / `${NAME}`。未知变量原样保留（展开成 `''` 会把「拼不出来的路径」变成一条合法相对路径）。 */
const DOLLAR_VAR = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g;

/** Windows 的 `%NAME%`。POSIX 上 `%` 只是普通字符，展开不到东西就原样留下。 */
const PERCENT_VAR = /%([A-Za-z_][A-Za-z0-9_]*)%/g;

/** 单条命令最多扫多少个去重后的 token（防一条巨大的命令行把一次工具调用拖慢）。 */
const DEFAULT_MAX_TOKENS = 64;

export interface ShellPathCandidateOptions {
  /**
   * 变量表。至少给 `HOME` 与 `PI_BOT_DATA`：
   * `$HOME` / `${HOME}` / `~` 之后的路径要能与数据目录比较，`$PI_BOT_DATA` 是凭据目录的父目录。
   * 不给也行 —— 那么 `$HOME/...` 这类写法解析不出来，`~` 仍由 `expandToolPath` 展开。
   */
  env?: Record<string, string | undefined>;
  /** 见 {@link DEFAULT_MAX_TOKENS}。 */
  maxTokens?: number;
}

/** 展开 `$NAME` / `${NAME}` / `%NAME%`；变量表里没有的名字原样保留。 */
export function expandShellVariables(text: string, env: Record<string, string | undefined> = {}): string {
  const dollars = text.replace(DOLLAR_VAR, (match, braced: string | undefined, bare: string | undefined) => {
    const value = env[braced ?? bare ?? ''];
    return value === undefined ? match : value;
  });
  return dollars.replace(PERCENT_VAR, (match, name: string) => {
    const value = env[name];
    return value === undefined ? match : value;
  });
}

/**
 * 命令行 → 去重后的路径候选。顺序保持出现顺序，便于报错时点到「是哪个 token 撞上了凭据目录」。
 *
 * 不过滤「不像路径」的 token：过滤规则越聪明，漏掉的形态越多。把每个 token 都交给归属判定，
 * 既简单又保守 —— 代价只是多几次 `path.resolve`（每个 token 一次，最多 {@link DEFAULT_MAX_TOKENS} 次）。
 */
export function extractShellPathCandidates(command: string, options: ShellPathCandidateOptions = {}): string[] {
  const max = options.maxTokens ?? DEFAULT_MAX_TOKENS;
  const candidates = new Set<string>();
  for (const piece of command.split(TOKEN_SPLIT)) {
    if (piece === '') continue;
    const token = expandShellVariables(piece, options.env).trim();
    // 空 token（`$UNDEFINED` 展开成空串之后可能是它）没法判归属，也不该被当成 cwd。
    if (token === '') continue;
    candidates.add(token);
    if (candidates.size >= max) break;
  }
  return [...candidates];
}
