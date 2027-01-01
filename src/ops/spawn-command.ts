import fs from 'node:fs';
import path from 'node:path';

/**
 * Turn `(command, args)` into something `child_process.spawn` can actually execute.
 *
 * The bug this exists for: on Windows `npm` is `npm.cmd`, a batch file that the CreateProcess API cannot execute
 * directly. `spawn('npm', …)` fails with `ENOENT` (there is no `npm.exe`), and `spawn('npm.cmd', …)` fails with
 * `EINVAL` — since the CVE-2024-27980 fix Node refuses to run a `.bat`/`.cmd` without `shell: true`. That is why
 * the upgrade pipeline died at `npm run typecheck` on a machine where the same command works in a terminal: the
 * terminal has cmd.exe doing the resolution, `spawn` does not.
 *
 * The shim is deliberately in one place: `update-runner.runCommand` (npm ci / npm run typecheck / npm run build:web)
 * and `daemon`'s npm fallback both go through it, and neither call site carries a `platform === 'win32'` branch.
 *
 * On POSIX nothing changes at all: `resolveSpawnCommand` returns the input untouched, byte for byte.
 */

export interface SpawnTarget {
  /** Executable to hand to `spawn()`. */
  command: string;
  /** Arguments for that executable. */
  args: string[];
  /**
   * `true` → also pass `windowsVerbatimArguments: true` to `spawn()`: `args[3]` is already a cmd.exe command line
   * and must not be quoted a second time by Node.
   */
  verbatim?: boolean;
  /** What the child really runs (`npm.cmd run build:web`), for messages and logs. */
  display: string;
}

export interface ResolveSpawnOptions {
  /** Defaults to `process.platform`; injected by tests so the win32 rules run on any host. */
  platform?: NodeJS.Platform;
  /** Source of `PATH` / `PATHEXT` / `ComSpec`. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** File probe. Defaults to `fs.existsSync`; injected by tests. */
  exists?: (file: string) => boolean;
}

/** `PATHEXT` order matters: `node` must find `node.exe` before any `node.cmd` someone left on PATH. */
const DEFAULT_PATHEXT = ['.com', '.exe', '.bat', '.cmd'];

/** `cmd.exe /d /s /c` wrappers are limited to the two shim kinds; everything else is executed directly. */
const CMD_SHIM_EXTENSIONS = new Set(['.cmd', '.bat']);

export function resolveSpawnCommand(
  command: string,
  args: readonly string[],
  options: ResolveSpawnOptions = {},
): SpawnTarget {
  const platform = options.platform ?? process.platform;
  const plain: SpawnTarget = { command, args: [...args], display: [command, ...args].join(' ') };
  if (platform !== 'win32') return plain;

  const env = options.env ?? process.env;
  const exists = options.exists ?? ((file: string) => fs.existsSync(file));
  const explicitExtension = path.win32.extname(command).toLowerCase();

  if (CMD_SHIM_EXTENSIONS.has(explicitExtension)) return cmdShimTarget(command, args, env);
  // `node.exe`, `git.exe`, `C:\tools\thing.vbs`: an explicit extension means the caller already decided.
  if (explicitExtension !== '') return plain;

  const found = findExecutableOnPath(command, env, exists);
  if (!found) {
    // Not on PATH: let spawn() report the familiar `spawn npm ENOENT` instead of inventing a path.
    return plain;
  }
  if (CMD_SHIM_EXTENSIONS.has(found.extension)) return cmdShimTarget(found.file, args, env);
  return { command: found.file, args: [...args], display: [found.file, ...args].join(' ') };
}

export interface FoundExecutable {
  file: string;
  extension: string;
}

/**
 * The executable Windows' own loader would pick for `name`, resolved against `PATH` + `PATHEXT`.
 *
 * A name containing a separator is a path, not a search: only extensions are appended to it.
 *
 * Exported because the Windows git lookup (`cli/git-executable.ts`) needs the same rules before it
 * falls back to the registry PATH; two implementations would drift.
 */
export function findExecutableOnPath(
  name: string,
  env: NodeJS.ProcessEnv,
  exists: (file: string) => boolean,
): FoundExecutable | undefined {
  const extensions = pathExtensions(env);
  if (name.includes('/') || name.includes('\\')) {
    for (const extension of extensions) {
      if (exists(name + extension)) return { file: name + extension, extension };
    }
    return exists(name) ? { file: name, extension: '' } : undefined;
  }
  for (const rawDirectory of (env.PATH ?? env.Path ?? env.path ?? '').split(path.win32.delimiter)) {
    const directory = rawDirectory.trim().replace(/^"(.*)"$/, '$1');
    if (!directory) continue;
    for (const extension of extensions) {
      const candidate = path.win32.join(directory, name + extension);
      if (exists(candidate)) return { file: candidate, extension };
    }
    // A no-extension file in a PATH directory is executed as-is by cmd.exe; keep that last.
    const bare = path.win32.join(directory, name);
    if (exists(bare)) return { file: bare, extension: '' };
  }
  return undefined;
}

function pathExtensions(env: NodeJS.ProcessEnv): string[] {
  const fromEnv = (env.PATHEXT ?? '')
    .split(';')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.startsWith('.') && entry.length > 1);
  const list = fromEnv.length > 0 ? fromEnv : DEFAULT_PATHEXT;
  return [...new Set(list)];
}

/**
 * Run a batch shim through `cmd.exe`.
 *
 * `/d` skips the AutoRun commands, `/s` makes cmd strip the outer pair of quotes from the line, `/c` runs it and
 * exits — the same ceremony Node itself performs for `shell: true`. The difference that matters for us: the child is
 * spawned by us, not detached by us, so `windowsHide` reaches it (a *detached* console process allocates its own
 * console window and `windowsHide` does not apply — that is the black box the daemon used to pop up).
 */
function cmdShimTarget(shim: string, args: readonly string[], env: NodeJS.ProcessEnv): SpawnTarget {
  const comspec = env.ComSpec ?? env.comspec ?? 'cmd.exe';
  const line = [shim, ...args].map(quoteCmdArgument).join(' ');
  return {
    command: comspec,
    args: ['/d', '/s', '/c', `"${line}"`],
    verbatim: true,
    display: line,
  };
}

/**
 * Quote one token for a `cmd.exe` command line.
 *
 * Plain tokens go through untouched so the command line stays readable in error messages and logs. Anything cmd
 * itself would interpret (`& | < > ^ ( ) % !`, spaces) forces double quotes; inside them those are literal, except
 * `%` (always expanded) and `!` (with delayed expansion) — the same limitation Node's own `shell: true` has, and
 * neither `npm ci` nor `npm run <script>` produces such an argument.
 */
function quoteCmdArgument(token: string): string {
  if (token.length === 0) return '""';
  if (/^[A-Za-z0-9_@+.,:/\\=~-]+$/.test(token)) return token;
  return `"${token.replace(/"/g, '""')}"`;
}
