import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// `config.ts` reads `PI_BOT_DATA` when it is first imported, and `approvals.ts` pulls it in for the secrets paths, so
// the throwaway data dir has to exist before the dynamic imports below.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-pathnorm-data-'));
process.env.PI_BOT_DATA = data;
const secretsDir = path.join(data, 'secrets');
fs.mkdirSync(secretsDir, { recursive: true });
fs.writeFileSync(path.join(secretsDir, 'probe-bot.json'), '{"token":"dummy"}');

const { isInside, isPathInside, realpathIfExists, realpathOf, samePath, stripLongPathPrefix } = await import(
  '../src/domain/path-normalize.js'
);
const { isProtectedSecretsTarget } = await import('../src/runtime/approvals.js');
const { OutboundFileError, resolveOutboundSource } = await import('../src/media/outbound-files.js');

const caseInsensitiveFs = process.platform === 'win32' || process.platform === 'darwin';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-pathnorm-root-'));
fs.mkdirSync(path.join(root, 'scratch'), { recursive: true });
fs.writeFileSync(path.join(root, 'probe.txt'), 'x');
fs.writeFileSync(path.join(root, 'scratch', 'nested.txt'), 'x');
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-pathnorm-outside-'));
fs.writeFileSync(path.join(outside, 'other.txt'), 'x');

after(() => {
  for (const dir of [root, outside, data]) fs.rmSync(dir, { recursive: true, force: true });
});

/** The 8.3 short spelling of an existing directory, or `undefined` when the volume has 8.3 names disabled. */
function shortPathOf(target: string): string | undefined {
  if (process.platform !== 'win32') return undefined;
  try {
    const out = execFileSync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${target}').ShortPath`],
      { encoding: 'utf8', windowsHide: true },
    ).trim();
    return out && out.toLowerCase() !== target.toLowerCase() ? out : undefined;
  } catch {
    return undefined;
  }
}

test('isInside: root, existing child, subdirectory file and a missing leaf are all inside (review T1)', () => {
  const cases = [
    ['root itself', root],
    ['existing direct child', path.join(root, 'probe.txt')],
    ['subdirectory file', path.join(root, 'scratch', 'nested.txt')],
    ['missing leaf', path.join(root, 'missing.txt')],
    ['missing file in a subdirectory', path.join(root, 'scratch', 'will-be-created.txt')],
  ] as const;
  for (const [name, target] of cases) {
    assert.equal(isInside(root, target, realpathOf), true, `${name}: ${target}`);
  }
});

test('isInside: forward-slash, upper-case and 8.3 short-name spellings of the same file are inside (review T1)', () => {
  const target = path.join(root, 'scratch', 'nested.txt');
  assert.equal(isInside(root, target.replaceAll(path.sep, '/'), realpathOf), true, 'forward slashes');
  if (caseInsensitiveFs) assert.equal(isInside(root.toUpperCase(), target.toUpperCase(), realpathOf), true, 'upper case on both sides');
  const shortRoot = shortPathOf(root);
  if (shortRoot) {
    assert.equal(isInside(shortRoot, target, realpathOf), true, `8.3 short root: ${shortRoot}`);
  }
});

test('isInside: `..` and another directory are outside; a sibling named `..foo` is not an escape', () => {
  assert.equal(isInside(root, path.join(root, '..'), realpathOf), false, 'parent');
  assert.equal(isInside(root, path.join(outside, 'other.txt'), realpathOf), false, 'another directory');
  // A missing leaf below `..foo` is *inside* (a not-yet-created path is judged by its nearest existing ancestor); what
  // matters is that `..foo` is not read as a `..` escape, which the line below proves.
  assert.equal(isInside(root, path.join(root, '..foo', 'x.txt'), realpathOf), true, 'missing leaf below `..foo`');
  assert.equal(isPathInside(root, path.join(root, '..foo')), true, 'a child named `..foo` is under root');
  assert.equal(isPathInside(root, path.join(root, '..', '..foo')), false, 'a sibling named `..foo` is not under root');
});

const secretsFile = path.join(secretsDir, 'probe-bot.json');

test('isProtectedSecretsTarget: long, upper-case, forward-slash, 8.3 and extended-length spellings are all blocked (review T2)', () => {
  assert.equal(isProtectedSecretsTarget(root, secretsFile), true, 'long name');
  if (caseInsensitiveFs) assert.equal(isProtectedSecretsTarget(root, secretsFile.toUpperCase()), true, 'upper case');
  assert.equal(isProtectedSecretsTarget(root, secretsFile.replaceAll(path.sep, '/')), true, 'forward slashes');
  assert.equal(isProtectedSecretsTarget(root, path.join(secretsDir, '..', 'secrets', 'probe-bot.json')), true, 'via `..`');
  assert.equal(
    isProtectedSecretsTarget(root, path.relative(root, secretsFile)),
    true,
    'relative path that climbs into the secrets directory',
  );
  const shortSecrets = shortPathOf(secretsDir);
  if (shortSecrets) {
    assert.equal(isProtectedSecretsTarget(root, path.join(shortSecrets, 'probe-bot.json')), true, '8.3 short name');
  }
  if (process.platform === 'win32') {
    const longPrefix = String.fromCharCode(92, 92, 63, 92);
    assert.equal(isProtectedSecretsTarget(root, `${longPrefix}${secretsFile}`), true, 'extended-length prefix');
  }
});

test('isProtectedSecretsTarget: a workspace file and a missing file are not blocked', () => {
  assert.equal(isProtectedSecretsTarget(root, path.join(root, 'probe.txt')), false, 'workspace file');
  assert.equal(isProtectedSecretsTarget(root, path.join(root, 'missing.txt')), false, 'missing workspace file');
  assert.equal(isProtectedSecretsTarget(root, path.join(root, '..', path.basename(outside), 'other.txt')), false, 'another dir');
});

test('resolveOutboundSource: a workspace file is accepted under long, upper-case and forward-slash spellings (regression)', () => {
  const target = path.join(root, 'scratch', 'nested.txt');
  const spellings = caseInsensitiveFs ? [target, target.toUpperCase(), target.replaceAll(path.sep, '/')] : [target, target.replaceAll(path.sep, '/')];
  for (const spelling of spellings) {
    const resolved = resolveOutboundSource(root, spelling);
    assert.equal(samePath(resolved.path, target), true, spelling);
  }
});

test('resolveOutboundSource: secrets (any spelling) and `..` escapes are refused', () => {
  const refused = (raw: string, label: string) => {
    assert.throws(
      () => resolveOutboundSource(root, raw),
      (error: unknown) => {
        assert.ok(error instanceof OutboundFileError, label);
        assert.equal(error.code, 'outside_root', label);
        return true;
      },
    );
  };
  refused(secretsFile, 'secrets long name');
  if (caseInsensitiveFs) refused(secretsFile.toUpperCase(), 'secrets upper case');
  refused(secretsFile.replaceAll(path.sep, '/'), 'secrets forward slashes');
  const shortSecrets = shortPathOf(secretsDir);
  if (shortSecrets) refused(path.join(shortSecrets, 'probe-bot.json'), 'secrets 8.3 short name');
  refused(path.join(root, '..', path.basename(outside), 'other.txt'), '`..` escape');
});

test('realpathIfExists / stripLongPathPrefix: strict existence and the extended-length prefix', () => {
  assert.equal(realpathIfExists(path.join(root, 'missing.txt')), undefined);
  const existing = realpathIfExists(root);
  assert.ok(existing);
  assert.equal(existing, realpathOf(root));
  const longPrefix = String.fromCharCode(92, 92, 63, 92);
  assert.equal(stripLongPathPrefix(`${longPrefix}${root}`), root);
  assert.equal(stripLongPathPrefix(root), root);
});
