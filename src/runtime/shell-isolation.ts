import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isolatedShellHome } from '../domain/path-normalize.js';
import { createLogger } from '../log.js';

const log = createLogger('shell-isolation');

/** Workspaces whose seed files have already been laid down (one attempt per process, not one per command). */
const seeded = new Set<string>();

/**
 * P6 (opt-in): the local shell's `HOME` is the conversation's workspace, not the host user profile.
 *
 * The switch is `PI_BOT_SHELL_ISOLATION=1` on Windows, **off by default** (`shellIsolationEnabled` in
 * `domain/path-normalize.ts`). Off, this whole module is a no-op: `HOME` is inherited, nothing is seeded and the
 * outside-workspace shell gate (6C) stays off — i.e. Windows behaves exactly like POSIX, which is the acceptance
 * baseline. On, the trade is real: the host's `~/.ssh` and `~/.gitconfig` stop being reachable from the workspace
 * (see the seeding note below).
 *
 * Why anyone turns it on: `HOME` used to be inherited from the server process, so `cd ~`, `git config --global`,
 * `ssh` and `npm` all read the host user's real profile — `ls ~` listed `NTUSER.DAT`. Pointing `HOME` at the
 * workspace makes every `~/…` spelling land in the workspace.
 *
 * This is a **mitigation, not a sandbox**. `cd /`, absolute paths (`/c/Users/…`), `~user` and a program that reads
 * `%USERPROFILE%` directly still reach the machine. Real isolation needs an OS-level sandbox.
 *
 * The seed step is what makes the moved `HOME` usable instead of merely broken: `npm`'s cache is redirected
 * explicitly (on Windows it comes from `%LocalAppData%`, not `HOME`), `.gitconfig` is copied without its `credential`
 * sections, and `.ssh` is created but never filled with the host's private keys unless the operator opts in with
 * `PI_BOT_SEED_SSH=1`. Seeding runs only when this module is in force; with the switch off it never touches the disk.
 */
export function applyShellIsolation(env: NodeJS.ProcessEnv, cwd: string): void {
  // An explicit HOME from the caller wins: nothing is rewritten, nothing is seeded. Known gap — the approval layer
  // derives `homeIsWorkspace` from the switch + scope root only, so it would still treat `~` as the workspace while
  // HOME is still the host profile (`cat ~/.ssh/id_rsa` would not ask). No caller presets HOME today; a caller
  // that does must also make the approval layer's `homeIsWorkspace` follow the real HOME
  // (`src/runtime/approvals.ts` derives it from the switch + scope root only).
  if (env.HOME) return;
  const home = isolatedShellHome(cwd);
  // `undefined` here covers every "do nothing" case: POSIX, Windows with `PI_BOT_SHELL_ISOLATION` unset / != 1, and a
  // cwd bash cannot address (a UNC share). The caller keeps the inherited HOME and no file is seeded.
  if (!home) return;
  env.HOME = home;
  // `npm config get cache` on Windows answers `%LocalAppData%/npm-cache` whatever HOME says (measured), so the cache
  // has to be redirected by name or "npm is isolated" is simply false.
  env.npm_config_cache ??= path.join(cwd, '.npm-cache');
  seedShellHome(cwd);
}

/** One attempt per workspace: copy `.gitconfig`, create `.ssh`. Failures are logged, never thrown at the caller. */
function seedShellHome(cwd: string): void {
  if (seeded.has(cwd)) return;
  seeded.add(cwd);
  seedGitconfig(cwd);
  seedSshDir(cwd);
  excludeSeedPaths(cwd);
}

/** The files this module lays down in the workspace root; a repository checkout must not list them as untracked. */
const SEED_PATHS: readonly string[] = ['.gitconfig', '.npm-cache/', '.ssh/'];

/**
 * Add the seeded paths to `<workspace>/.git/info/exclude` when the workspace is a git checkout. `.git/info/exclude` is
 * the per-clone ignore file: it keeps `.npm-cache` (tens of thousands of files) out of `git status`, out of the bot's
 * own `grep`/`glob` results and out of a commit, without touching the project's tracked `.gitignore`.
 */
export function excludeSeedPaths(cwd: string): void {
  const info = path.join(cwd, '.git', 'info');
  try {
    if (!fs.statSync(info).isDirectory()) return;
  } catch {
    return; // Not a checkout (or no permission): nothing to do.
  }
  const file = path.join(info, 'exclude');
  let current = '';
  try {
    current = fs.readFileSync(file, 'utf8');
  } catch {
    // No exclude file yet; it is created below.
  }
  const existing = new Set(current.split(/\r?\n/).map((line) => line.trim()));
  const missing = SEED_PATHS.filter((entry) => !existing.has(entry));
  if (missing.length === 0) return;
  const separator = current === '' || current.endsWith('\n') ? '' : '\n';
  try {
    fs.appendFileSync(file, `${separator}# P6 shell isolation seed files\n${missing.map((entry) => `${entry}\n`).join('')}`);
  } catch (error) {
    log.warn(`could not extend .git/info/exclude: ${error instanceof Error ? error.message : String(error)}`, { path: file });
  }
}

/**
 * Copy `<hostHome>/.gitconfig` into the workspace when the workspace has none, minus every `[credential …]` section:
 * what a bot needs from it is `user.name` / `user.email` / aliases, while credential helpers point at host-side
 * stores the workspace has no business reaching. Never overwrites an existing file (the user may have edited it).
 */
function seedGitconfig(cwd: string): void {
  const target = path.join(cwd, '.gitconfig');
  if (fs.existsSync(target)) return;
  let source: string;
  try {
    source = fs.readFileSync(path.join(os.homedir(), '.gitconfig'), 'utf8');
  } catch {
    return; // The host has no global git config: nothing to seed, `git` will simply have no identity.
  }
  try {
    fs.writeFileSync(target, stripCredentialSections(source), { mode: 0o600 });
    log.info('seeded .gitconfig from the host profile (credential sections removed)', { path: target });
  } catch (error) {
    log.warn(`could not seed .gitconfig: ${error instanceof Error ? error.message : String(error)}`, { path: target });
  }
}

/** Drops `[credential]`, `[credential "<url>"]` and every `[url …]` / `[http …]` section that carries a token. */
export function stripCredentialSections(text: string): string {
  const kept: string[] = [];
  let skipping = false;
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]*)\]/.exec(line);
    if (header) skipping = isCredentialSection(header[1]!);
    if (!skipping) kept.push(line);
  }
  return kept.join('\n');
}

/**
 * `[credential …]` always. `[url …]` / `[http …]` only when the subsection carries `user:secret@`: that is the shape
 * `[url "https://user:<token>@host/"]` that makes every request to that host authenticated. `[url "ssh://git@host/"]`
 * has a user name but no secret and is kept — dropping it would change how `git` rewrites remote URLs.
 */
function isCredentialSection(section: string): boolean {
  if (/^\s*credential(?:\s|$)/i.test(section)) return true;
  const rewrite = /^\s*(?:url|http)(?:\s|$)/i.exec(section);
  if (!rewrite) return false;
  return /[^/\s@]+:[^/\s@]+@/.test(section.slice(rewrite[0].length));
}

/**
 * `<workspace>/.ssh`: created, never filled with the host's private keys by default.
 *
 * `known_hosts` is public data (host keys, no identity), so copying it avoids a first-connect prompt without handing
 * anything over. Private keys are an explicit decision: `PI_BOT_SEED_SSH=1` copies `id_*` and `config` from the host
 * profile; without it the directory carries a README saying so, and `ssh` fails with "no such identity" instead of
 * silently authenticating as the host user.
 */
function seedSshDir(cwd: string): void {
  const dir = path.join(cwd, '.ssh');
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    log.warn(`could not create .ssh: ${error instanceof Error ? error.message : String(error)}`, { path: dir });
    return;
  }
  const hostSsh = path.join(os.homedir(), '.ssh');
  copyIfMissing(path.join(hostSsh, 'known_hosts'), path.join(dir, 'known_hosts'), 0o600);
  if (process.env.PI_BOT_SEED_SSH === '1') {
    copyHostSshIdentities(hostSsh, dir);
    return;
  }
  const readme = path.join(dir, 'README.shell-isolation');
  if (fs.existsSync(readme)) return;
  fs.writeFileSync(
    readme,
    [
      'This .ssh directory belongs to this workspace, not to the host user profile (P6 shell isolation).',
      '',
      'Host private keys were NOT copied. To let commands in this workspace use a key:',
      '  - generate one here:  ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519',
      '  - or copy an existing one from the host profile and chmod 600 it;',
      '  - or set PI_BOT_SEED_SSH=1 before starting the platform to copy id_* / config from the host profile.',
      '',
      'known_hosts, when the host had one, was copied: it holds host public keys, no identity.',
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
}

/** Copies `id_*` and `config` from the host profile (opt-in via `PI_BOT_SEED_SSH=1`); never overwrites. */
function copyHostSshIdentities(hostSsh: string, dir: string): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(hostSsh);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name !== 'config' && !name.startsWith('id_')) continue;
    if (name.endsWith('.pub')) continue;
    copyIfMissing(path.join(hostSsh, name), path.join(dir, name), 0o600);
  }
  log.info('copied host ssh identities into the workspace (PI_BOT_SEED_SSH=1)', { path: dir });
}

function copyIfMissing(source: string, target: string, mode: number): void {
  if (fs.existsSync(target)) return;
  try {
    fs.copyFileSync(source, target);
    fs.chmodSync(target, mode);
  } catch {
    // No source file, or a permission the platform does not have: the workspace keeps working without it.
  }
}
