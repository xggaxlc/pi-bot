import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';

/**
 * Secrets guard *scope* regression (win-compat B1).
 *
 * The platform puts every Bot workspace at `<data>/bots/<bot>/home`, i.e. **below** `PATHS.data`, and the
 * `auth.<…>` file sitting in `<data>` normally does not exist. Answering "is this under a protected target?" by
 * walking a missing leaf up to its nearest existing ancestor promoted `PATHS.data` itself to a protected root, so
 * `list_dir` silently answered `(empty)` and `grep`/`glob` answered `permission_denied` for the whole production
 * layout. Every earlier fixture put its workspace in `os.tmpdir()`, i.e. outside the data directory, which is why
 * nothing caught it — so this case must run in the production layout: workspace under `PI_BOT_DATA`, no `auth.<…>`.
 *
 * Both directions are asserted: the data directory's own subtree is *not* protected (the parent of an absent file is
 * not a secret), and every spelling of the secrets file *still is* (the protection must not be weakened to fix it).
 */
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-guard-scope-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const workspace = path.join(data, 'bots', 'demo', 'home');
fs.mkdirSync(path.join(workspace, 'sub'), { recursive: true });
fs.writeFileSync(path.join(workspace, 'surface.txt'), 'surface-needle 中文检索\n', 'utf8');
fs.writeFileSync(path.join(workspace, 'sub', 'nested.txt'), 'nested-needle\n', 'utf8');
const secretsDir = path.join(data, 'secrets');
fs.mkdirSync(secretsDir, { recursive: true });
fs.writeFileSync(path.join(secretsDir, 'demo-bot.json'), '{"token":"dummy"}', 'utf8');
// Deliberately never created: `<data>/auth.<…>`. Its absence is what the scope bug fed on.
const authFile = path.join(data, 'auth.password');

const { PATHS } = await import('../src/config.js');
const { samePath } = await import('../src/domain/path-normalize.js');
const { createSecretsGuard, tryRealpath } = await import('../src/plugins/coding/secrets-guard.js');
const { listDir } = await import('../src/plugins/coding/file-tools.js');
const { grepTool } = await import('../src/plugins/coding/grep-tool.js');
const { globTool } = await import('../src/plugins/coding/glob-tool.js');

const ctx = BACKGROUND_CONTEXT as never;
const caseInsensitiveFs = process.platform === 'win32' || process.platform === 'darwin';
/** `\\?\`, built from char codes so the escape count cannot be misread. */
const LONG_PATH_PREFIX = String.fromCharCode(92, 92, 63, 92);

const realData = fs.realpathSync.native(data);

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

function textOf(result: { output: Array<{ type: string; text?: string }> }): string {
  return result.output.map((part) => part.text ?? '').join('\n');
}

/** The 8.3 short spelling of an existing directory, or `undefined` when the volume has 8.3 names disabled. */
function shortPathOf(target: string): string | undefined {
  if (process.platform !== 'win32') return undefined;
  try {
    const out = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${target}').ShortPath`,
      ],
      { encoding: 'utf8', windowsHide: true },
    ).trim();
    return out && out.toLowerCase() !== target.toLowerCase() ? out : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The *other* spelling of an existing directory: this fixture is created from `os.tmpdir()`, which on Windows may
 * already be the 8.3 short form (`<NAME>~1`), in which case the long form is the variant worth testing, and vice
 * versa. `undefined` when the volume has only one spelling.
 */
function alternateSpellingOf(dir: string): string | undefined {
  const native = fs.realpathSync.native(dir);
  if (native.toLowerCase() !== dir.toLowerCase()) return native;
  return shortPathOf(dir);
}

test('secrets guard: a workspace under the data directory is not a secret (B1)', async () => {
  const guard = await createSecretsGuard('node:local');
  assert.ok(samePath(PATHS.data, data), 'fixture must be the configured data directory');

  const visible = [
    ['the data directory itself', data],
    ['the bots directory', path.join(data, 'bots')],
    ['the workspace root', workspace],
    ['a workspace file', path.join(workspace, 'surface.txt')],
    ['a workspace subdirectory', path.join(workspace, 'sub')],
    ['a file that does not exist yet', path.join(workspace, 'sub', 'new.txt')],
    ['a sibling of the auth file', `${authFile}.bak`],
  ] as const;
  for (const [name, target] of visible) {
    assert.equal(guard.isHiddenAbs(target), false, `${name} must stay visible: ${target}`);
  }
  const alternate = alternateSpellingOf(data);
  if (alternate) {
    assert.equal(
      guard.isHiddenAbs(path.join(alternate, 'bots', 'demo', 'home', 'surface.txt')),
      false,
      `the other spelling of a workspace file must stay visible: ${alternate}`,
    );
  }
  assert.equal(guard.isHiddenEntry(workspace, 'surface.txt'), false, 'list_dir entry filter');
  assert.equal(guard.isHiddenRel(workspace, path.join('sub', 'nested.txt')), false, 'grep/glob relative filter');

  // `tryRealpath` must not promote a missing leaf to its parent: that promotion is the whole bug.
  assert.equal(tryRealpath(authFile), path.join(realData, 'auth.password'), 'missing leaf keeps its own name');
  assert.equal(tryRealpath(workspace), fs.realpathSync.native(workspace), 'existing directory still resolves');
});

test('secrets guard: the secrets tree stays protected in every spelling (B1 must not weaken it)', async () => {
  const guard = await createSecretsGuard('node:local');
  const secretsFile = path.join(PATHS.secrets, 'demo-bot.json');
  assert.ok(fs.existsSync(secretsFile), 'fixture: the secrets file exists');

  const hidden = [
    ['the secrets directory itself', PATHS.secrets],
    ['an existing secrets file', secretsFile],
    ['a secrets file that does not exist yet', path.join(PATHS.secrets, 'future-bot.json')],
    ['a nested oauth vault', path.join(PATHS.secrets, '_mcp-oauth', 'colab.json')],
    ['forward slashes', secretsFile.replaceAll(path.sep, '/')],
    ['a `..` climb that lands inside', path.join(PATHS.secrets, '..', 'secrets', 'demo-bot.json')],
  ] as const;
  // The `\\?\` (extended-length) spelling is deliberately *not* in this list: on POSIX a backslash is an ordinary
  // file-name character, so `path.resolve` keeps the prefix as part of the first segment and the string names a
  // different (non-existent) path by construction — asserting it there would only pin a meaningless result. Windows
  // gets its own case below (review §B1).
  const withVariants: Array<readonly [string, string]> = [...hidden];
  if (caseInsensitiveFs) withVariants.push(['upper case', secretsFile.toUpperCase()] as const);
  const alternate = alternateSpellingOf(data);
  if (alternate) {
    withVariants.push(['the other spelling of the data directory', path.join(alternate, 'secrets', 'demo-bot.json')]);
    withVariants.push([
      'the other spelling, file that does not exist yet',
      path.join(alternate, 'secrets', 'future.json'),
    ]);
  }

  for (const [name, target] of withVariants) {
    assert.equal(guard.isHiddenAbs(target), true, `${name} must be hidden: ${target}`);
    assert.equal(guard.isHiddenEntry(path.dirname(target), path.basename(target)), true, `${name} via list_dir entry`);
  }

  // The auth file is one file, not a tree: it is hidden, its parent directory is not (asserted in the case above).
  assert.equal(guard.isHiddenAbs(authFile), true, 'the auth file itself stays hidden');
  if (caseInsensitiveFs) assert.equal(guard.isHiddenAbs(authFile.toUpperCase()), true, 'auth file, upper case');
});

/**
 * `\\?\` (extended-length) spelling, Windows only.
 *
 * POSIX has no such prefix: a backslash is an ordinary file-name byte, so `path.resolve` keeps `\\?\` as the first
 * segment of a *relative-looking* name and the string denotes a path that cannot exist. Asserting it on Linux/macOS
 * would pin the answer to a question that has no meaning there, so the case lives here and the platform gate is the
 * assertion (review §B1).
 */
test(
  'secrets guard: the extended-length (`\\\\?\\`) spelling stays protected (win32)',
  { skip: process.platform === 'win32' ? false : '`\\\\?\\` paths only exist on Windows' },
  async () => {
    const guard = await createSecretsGuard('node:local');
    const secretsFile = path.join(PATHS.secrets, 'demo-bot.json');
    const prefixed = `${LONG_PATH_PREFIX}${secretsFile}`;
    assert.equal(guard.isHiddenAbs(prefixed), true, `must be hidden: ${prefixed}`);
    assert.equal(
      guard.isHiddenAbs(`${LONG_PATH_PREFIX}${path.join(PATHS.secrets, 'future.json')}`),
      true,
      'a prefixed secrets file that does not exist yet must be hidden too',
    );
  },
);

test('list_dir / grep / glob work in the production layout (B1, real tools)', async () => {
  const env = new NodeExecutionEnv({ cwd: workspace });
  const api = { env, diagnostic: () => {}, output: () => {} } as never;

  // list_dir used to answer `(empty)` here — a silent wrong answer, not an error.
  const listing = await listDir.execute({ path: '.', depth: '1' }, api, ctx);
  assert.equal(listing.isError, undefined);
  const listingText = textOf(listing);
  assert.ok(listingText.includes('surface.txt'), `list_dir must list workspace files: ${listingText}`);
  assert.ok(listingText.includes('sub'), `list_dir must list workspace subdirectories: ${listingText}`);
  assert.ok(!listingText.includes('(empty)'), 'the silent empty listing is the regression');

  const nested = await listDir.execute({ path: 'sub', depth: '1' }, api, ctx);
  assert.ok(textOf(nested).includes('nested.txt'), `list_dir must descend: ${textOf(nested)}`);

  const grepResult = await grepTool.execute({ pattern: 'surface-needle', path: '.' }, api, ctx);
  assert.equal(grepResult.isError, undefined);
  assert.ok(textOf(grepResult).includes('surface.txt:1: surface-needle'), `grep must hit: ${textOf(grepResult)}`);

  const globResult = await globTool.execute({ pattern: '*.txt', path: '.' }, api, ctx);
  assert.equal(globResult.isError, undefined);
  assert.ok(textOf(globResult).includes('surface.txt'), `glob must match: ${textOf(globResult)}`);
  const globSub = await globTool.execute({ pattern: '*.txt', path: 'sub' }, api, ctx);
  assert.ok(textOf(globSub).includes('nested.txt'), `glob must match in a subdirectory: ${textOf(globSub)}`);
});

test('grep / glob / list_dir still refuse to reach the secrets directory (B1 must not weaken it)', async () => {
  const env = new NodeExecutionEnv({ cwd: workspace });
  const api = { env, diagnostic: () => {}, output: () => {} } as never;

  const grepResult = await grepTool.execute({ pattern: 'token', path: PATHS.secrets }, api, ctx);
  assert.equal(grepResult.isError, true, 'grep into the secrets directory must be refused');
  assert.match(textOf(grepResult), /permission_denied/);

  const globResult = await globTool.execute({ pattern: '*.json', path: PATHS.secrets }, api, ctx);
  assert.equal(globResult.isError, true, 'glob into the secrets directory must be refused');
  assert.match(textOf(globResult), /permission_denied/);

  const listing = await listDir.execute({ path: PATHS.secrets, depth: '1' }, api, ctx);
  assert.ok(!textOf(listing).includes('demo-bot.json'), `list_dir must not reveal secrets files: ${textOf(listing)}`);
});
