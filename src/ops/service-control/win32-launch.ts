import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isPathInside } from '../../domain/path-normalize.js';
import { resolveSpawnCommand } from '../spawn-command.js';
import type { SelfProcessInfo } from './types.js';

// ------------------------------------------------------------ win32 launch inference

/** Runtime flags worth carrying over to the replacement process; `--eval`, `--watch`, `--inspect` are not. */
const FORWARDED_EXEC_FLAGS = new Set(['--require', '-r', '--import', '--loader', '--experimental-loader']);

/** Flags that consume the *next* argv entry, so dropping a flag also has to drop its value. */
const EXEC_FLAGS_WITH_VALUE = new Set([
  '--require',
  '-r',
  '--import',
  '--loader',
  '--experimental-loader',
  '--eval',
  '-e',
  '--print',
  '-p',
  '--watch-path',
  '--inspect-port',
  '--title',
]);

/**
 * The loader/flags this process was started with, minus the ones that must not be inherited
 * (`--eval` would replace the script, `--watch` would re-exec forever, `--inspect` would squat a port).
 *
 * `tsx src/server.ts` runs node with absolute `--require …/tsx/dist/preflight.cjs --import file://…/tsx/dist/loader.mjs`;
 * copying those verbatim is what makes the replacement use the same tsx — and it still works when the repository path
 * contains spaces, because the loader reference is a percent-encoded file URL.
 */
export function forwardedExecArgv(execArgv: readonly string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < execArgv.length; i += 1) {
    const token = execArgv[i];
    if (!token.startsWith('-')) continue;
    const eq = token.indexOf('=');
    const flag = eq >= 0 ? token.slice(0, eq) : token;
    if (FORWARDED_EXEC_FLAGS.has(flag)) {
      kept.push(token);
      if (eq < 0 && EXEC_FLAGS_WITH_VALUE.has(flag) && i + 1 < execArgv.length) {
        kept.push(execArgv[i + 1]);
        i += 1;
      }
      continue;
    }
    // Not forwarded: skip a separate value so it does not end up as a bare argument.
    if (eq < 0 && EXEC_FLAGS_WITH_VALUE.has(flag)) i += 1;
  }
  return kept;
}

export type Win32LaunchKind = 'tsx' | 'node' | 'npm' | 'cmd';

export interface Win32LaunchCommand {
  command: string;
  args: string[];
  /**
   * `true` → also pass `windowsVerbatimArguments: true`: `args` already hold a cmd.exe command line (only the
   * `cmd` fallback, whose last argument is the quoted `"npm start"`).
   */
  verbatim: boolean;
  /**
   * `false` only for the `cmd` fallback.
   *
   * A **detached** process that needs a console gets a brand-new one, and `windowsHide` does not reach a console
   * the child allocates for itself: that is the black `cmd` window with the `> pi-bot@0.40.19 start` banner users
   * saw on upgrade, produced by `detached: true` plus `shell: true`. A non-detached `cmd.exe` inherits the
   * parent's console — or, when the parent has none, gets a hidden one — so the fallback gives up detaching (on
   * Windows a child outlives its parent anyway) to stay invisible. Everything launched through `node.exe` keeps
   * `detached: true`: a detached node has no console to show.
   */
  detached: boolean;
  kind: Win32LaunchKind;
  /** One-line description for the start/stop messages and the upgrade report. */
  description: string;
  /** Directory the child runs in (the repository root). */
  cwd: string;
}

/** `src/server.ts`, `dist/server.js`, … — the only entries the inference trusts. */
const SERVER_ENTRY_RE = /(^|[\\/])server\.(?:ts|mts|cts|js|mjs|cjs)$/i;

/**
 * How to start the service again on Windows, inferred from how *this* process was started.
 *
 * Order of preference (the point is to reproduce the running instance, not to invent a way to start it):
 *
 *   1. `node <tsx loader args…> <script>` — `npm start` / `tsx src/server.ts`: the execArgv carries absolute paths
 *      into `node_modules/tsx`, so the replacement needs no PATH or package-specifier resolution.
 *   2. `node <script>` — a build artefact (dist) started as `node dist/server.js`.
 *   3. `node --require tsx/preflight.cjs --import tsx/loader.mjs <scripts.start file>` — an entry we cannot
 *      identify (`node bin/pi-bot.mjs upgrade`, which is how the upgrade runner starts): the repository's own start
 *      script, run without npm (the flags are the ones the `tsx` CLI itself would use, minus the extra process).
 *   4. `node <node dir>/node_modules/npm/bin/npm-cli.js start` — npm's JS entry, i.e. what `npm.cmd` runs.
 *   5. `cmd.exe /d /s /c "npm start"` — npm is installed somewhere we cannot see.
 *
 * Steps 3 and 4 are not sugar: `npm start` runs its script *through a shell*, and a shell spawned detached
 * allocates a console window. Every step from 1 to 4 is a direct `node.exe` spawn, which never shows one.
 *
 * A script that is not `server.*`, or lives outside the repository, is deliberately *not* used: `pi-bot start` run
 * from the CLI has `bin/pi-bot.mjs` in `argv[1]`, and spawning that would start the CLI (which prints help and exits).
 */
export function resolveWin32LaunchCommand(
  self: SelfProcessInfo,
  options: { repoRoot: string; exists?: (file: string) => boolean },
): Win32LaunchCommand {
  const exists = options.exists ?? ((file: string) => fs.existsSync(file));
  const repoRoot = path.resolve(options.repoRoot);
  const entry = self.argv[1] ? path.resolve(self.cwd, self.argv[1]) : undefined;

  if (entry && SERVER_ENTRY_RE.test(entry) && exists(entry) && isPathInside(repoRoot, entry)) {
    const execArgv = forwardedExecArgv(self.execArgv);
    const isTypeScript = /\.(?:ts|mts|cts)$/i.test(entry);
    if (!isTypeScript || execArgv.length > 0) {
      const relative = path.relative(repoRoot, entry) || entry;
      return {
        command: self.execPath,
        args: [...execArgv, entry],
        verbatim: false,
        detached: true,
        kind: isTypeScript ? 'tsx' : 'node',
        description: isTypeScript
          ? `tsx 运行时（node ${relative}）`
          : `node 入口（node ${relative}）`,
        cwd: repoRoot,
      };
    }
  }

  const startScript = resolveStartScript(self.execPath, repoRoot, exists);
  if (startScript) return { ...startScript, verbatim: false, detached: true, cwd: repoRoot };

  const npmCli = npmCliPath(self.execPath, exists);
  if (npmCli) {
    return {
      command: self.execPath,
      args: [npmCli, 'start'],
      verbatim: false,
      detached: true,
      kind: 'npm',
      description: 'npm start（node 直起 npm-cli.js，不经 shell）',
      cwd: repoRoot,
    };
  }

  // Last resort: only this one has to go through a shell, and only this one must not be detached (see `detached`).
  const wrapped = resolveSpawnCommand('npm', ['start'], { platform: 'win32', env: self.env, exists });
  return {
    command: wrapped.command,
    args: wrapped.args,
    verbatim: wrapped.verbatim === true,
    detached: false,
    kind: 'cmd',
    description: 'npm start（经 cmd.exe 回退）',
    cwd: repoRoot,
  };
}

/**
 * The repository's own `scripts.start`, when it is a plain `<tsx|node> <file>`.
 *
 * `tsx` comes from the repository itself (`node_modules/tsx/dist` holds the preflight/loader pair the `tsx`
 * CLI registers), so the replacement needs neither PATH nor npm on it. Anything fancier (`a && b`, flags, a file that is not
 * there) is left to npm: guessing wrong here starts something else than the service.
 */
function resolveStartScript(
  execPath: string,
  repoRoot: string,
  exists: (file: string) => boolean,
): { command: string; args: string[]; kind: Win32LaunchKind; description: string } | undefined {
  let start = '';
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      scripts?: Record<string, unknown>;
    };
    start = typeof manifest.scripts?.start === 'string' ? manifest.scripts.start.trim() : '';
  } catch {
    return undefined;
  }
  const parsed = /^(tsx|node)\s+(\S+)$/.exec(start);
  if (!parsed) return undefined;
  const runner = parsed[1]!;
  const relative = parsed[2]!;
  const file = path.resolve(repoRoot, relative);
  if (!isPathInside(repoRoot, file) || !exists(file)) return undefined;
  if (runner === 'node') {
    return {
      command: execPath,
      args: [file],
      kind: 'node',
      description: `node 入口（npm start 里的 node ${relative}）`,
    };
  }
  const tsxDist = path.join(repoRoot, 'node_modules', 'tsx', 'dist');
  const preflight = path.join(tsxDist, 'preflight.cjs');
  const loader = path.join(tsxDist, 'loader.mjs');
  if (!exists(preflight) || !exists(loader)) return undefined;
  return {
    command: execPath,
    // The flags the `tsx` CLI would run the script with — but as *our* child. Spawning the CLI instead makes it
    // start a second node process, and that child allocates a console window of its own (measured: the window the
    // upgrade used to pop up).
    args: ['--require', preflight, '--import', pathToFileURL(loader).href, file],
    kind: 'tsx',
    description: `tsx 运行时（node ${relative}）`,
  };
}

/**
 * `<node dir>/node_modules/npm/bin/npm-cli.js` — what `npm.cmd` invokes (a `node.exe` next to
 * `node_modules/npm/bin/npm-cli.js`), minus the batch shim and its console window. Absent when npm lives elsewhere
 * (volta, a corepack-only install), hence the `cmd.exe` fallback above.
 */
function npmCliPath(execPath: string, exists: (file: string) => boolean): string | undefined {
  const candidate = path.join(path.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  return exists(candidate) ? candidate : undefined;
}
