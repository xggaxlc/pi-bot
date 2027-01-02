import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';
import { pathToFileURL } from 'node:url';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { getOrThrow, type ExecutionEnv } from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { createEditTool, createReadTool } from '@earendil-works/pi-durable/tools';
import { Connection, RemoteExecutionEnv, localDaemon } from '@earendil-works/pi-env';
import './helpers/hermetic-models.js';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-unicode-space-'));
const dataDir = path.join(testDir, 'data');
const localWorkspace = path.join(testDir, 'local-ws');
const siblingRoot = path.join(testDir, 'siblings');
const fullwidthDir = path.join(siblingRoot, '工程\u3000一');
const asciiDir = path.join(siblingRoot, '工程 一');
const nbspDir = path.join(siblingRoot, '工程\u00A0一');
const nbspAsciiDir = path.join(siblingRoot, '工程 一');

fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(localWorkspace, { recursive: true });
fs.mkdirSync(siblingRoot, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { PATHS } = await import('../src/config.js');
const { saveEnvironments } = await import('../src/domain/environments.js');
const { saveSecurityPolicy } = await import('../src/domain/security.js');
const { expandToolPath, resolveCanonicalToolPath, resolveRemoteFsScope } = await import(
  '../src/domain/path-normalize.js'
);
const { createRemoteTools } = await import('../src/plugins/remote-tools.js');
const { readTool, writeTool, editTool } = await import('../src/plugins/coding/file-tools.js');
const { resolveExactToolPath, withExactToolPathEnv } = await import('../src/plugins/coding/tool-path-resolve.js');
const { grepTool } = await import('../src/plugins/coding/grep-tool.js');
const { globTool } = await import('../src/plugins/coding/glob-tool.js');
const { executeEditWithLegacyText, executeReadWithLegacyText } = await import(
  '../src/plugins/coding/legacy-text.js'
);
const { createApprovals, isProtectedSecretsTarget } = await import('../src/runtime/approvals.js');
const { precheckRemoteFileCall, remoteFileCapabilityOf } = await import(
  '../src/runtime/remote-file-approval.js'
);

await platform.ready;

const services = (platform as any).services;
const approvals = createApprovals({
  db: platform.db,
  events: platform.events,
  store: platform.store,
  whoIs: async () => undefined,
});
const originalGetRemoteExecutionEnv = services.environmentsPool.getRemoteExecutionEnv.bind(
  services.environmentsPool,
);

function makeTrapLocalEnv(): ExecutionEnv {
  return new Proxy({ id: 'node:local', cwd: localWorkspace } as unknown as ExecutionEnv, {
    get(_target, prop) {
      if (prop === 'id') return 'node:local';
      if (prop === 'cwd') return localWorkspace;
      return () => {
        throw new Error('local env must never be touched by remote_* tools');
      };
    },
  });
}

function wrapAsRemoteEnv(base: NodeExecutionEnv, envId: string): ExecutionEnv {
  return {
    id: envId,
    cwd: base.cwd,
    absolutePath: base.absolutePath.bind(base),
    joinPath: base.joinPath.bind(base),
    readTextFile: base.readTextFile.bind(base),
    readBinaryFile: base.readBinaryFile.bind(base),
    openBinaryReader: base.openBinaryReader.bind(base),
    openTextLineReader: base.openTextLineReader.bind(base),
    readTextLines: base.readTextLines.bind(base),
    writeFile: base.writeFile.bind(base),
    appendFile: base.appendFile.bind(base),
    truncateFile: base.truncateFile.bind(base),
    flushFile: base.flushFile.bind(base),
    flushDir: base.flushDir.bind(base),
    renameFile: base.renameFile.bind(base),
    fileInfo: base.fileInfo.bind(base),
    listDir: base.listDir.bind(base),
    listFiles: base.listFiles?.bind(base),
    openFileSearch: base.openFileSearch?.bind(base),
    openDirReader: base.openDirReader?.bind(base),
    canonicalPath: base.canonicalPath.bind(base),
    exists: base.exists.bind(base),
    createDir: base.createDir.bind(base),
    remove: base.remove.bind(base),
    createTempDir: base.createTempDir.bind(base),
    createTempFile: base.createTempFile.bind(base),
    watch: base.watch.bind(base),
    exec: base.exec.bind(base),
    cleanup: base.cleanup.bind(base),
  } as unknown as ExecutionEnv;
}

function textOf(res: { output?: Array<{ type: string; text?: string }> }): string {
  return (res.output ?? []).map((p) => p.text ?? '').join('\n');
}

function apiFor(env: ExecutionEnv) {
  return {
    env,
    agent: async () => ({ model: undefined }),
    models: undefined,
    output: () => {},
    retainedOutput: () => ({ text: '', truncated: false }),
    diagnostic: () => {},
  } as never;
}

function resetSiblings() {
  fs.rmSync(siblingRoot, { recursive: true, force: true });
  fs.mkdirSync(fullwidthDir, { recursive: true });
  fs.mkdirSync(asciiDir, { recursive: true });
  fs.mkdirSync(nbspDir, { recursive: true });
  fs.writeFileSync(path.join(fullwidthDir, 'notes.txt'), 'FULLWIDTH\nline two\n', 'utf8');
  fs.writeFileSync(path.join(asciiDir, 'notes.txt'), 'ASCII\nline two\n', 'utf8');
  fs.writeFileSync(path.join(nbspDir, 'notes.txt'), 'NBSP\nline two\n', 'utf8');
}

function seedEnvs() {
  saveEnvironments({
    'box-fw': {
      id: 'box-fw',
      name: 'Fullwidth CWD',
      description: 'U+3000 cwd',
      host: '127.0.0.1',
      port: 2222,
      user: 'ubuntu',
      cwd: fullwidthDir,
      enabled: true,
    },
    'box-ascii': {
      id: 'box-ascii',
      name: 'ASCII CWD',
      description: 'U+0020 cwd',
      host: '127.0.0.1',
      port: 2222,
      user: 'ubuntu',
      cwd: asciiDir,
      enabled: true,
    },
    'box-nbsp': {
      id: 'box-nbsp',
      name: 'NBSP CWD',
      description: 'U+00A0 cwd',
      host: '127.0.0.1',
      port: 2222,
      user: 'ubuntu',
      cwd: nbspDir,
      enabled: true,
    },
    'box-ro': {
      id: 'box-ro',
      name: 'ReadOnly Fullwidth',
      description: 'RO U+3000 cwd',
      host: '127.0.0.1',
      port: 2222,
      user: 'ubuntu',
      cwd: fullwidthDir,
      enabled: true,
      readOnly: true,
    },
  });
}

function gbkBytes(text: string): Buffer {
  const table: Record<string, number[]> = {
    中: [0xd6, 0xd0],
    文: [0xce, 0xc4],
  };
  return Buffer.from(
    [...text].flatMap((char) => table[char] ?? (char.charCodeAt(0) < 0x80 ? [char.charCodeAt(0)] : [0x3f])),
  );
}

beforeEach(() => {
  resetSiblings();
  seedEnvs();
  saveSecurityPolicy({ preset: 'standard' });
  services.environmentsPool.getRemoteExecutionEnv = (cfg: { id: string; cwd: string }) =>
    wrapAsRemoteEnv(new NodeExecutionEnv({ cwd: cfg.cwd }), `pi-env:${cfg.id}`);
});

after(async () => {
  services.environmentsPool.getRemoteExecutionEnv = originalGetRemoteExecutionEnv;
  await platform.stop();
  fs.rmSync(testDir, { recursive: true, force: true });
});

test('path-normalize helpers preserve Unicode spaces and keep local vs remote @ prefix rules', () => {
  const fwScope = resolveRemoteFsScope(fullwidthDir, '子\u3000目录/a.txt');
  assert.equal(fwScope.target, path.posix.join(fullwidthDir, '子\u3000目录/a.txt'));
  assert.equal(fwScope.inWorkspace, true);

  const atScope = resolveRemoteFsScope(fullwidthDir, '@scope.txt');
  assert.equal(atScope.target, path.posix.join(fullwidthDir, '@scope.txt'));
  assert.equal(atScope.inWorkspace, true);

  const atTildeScope = resolveRemoteFsScope(fullwidthDir, '@~/hello.txt');
  assert.equal(atTildeScope.target, path.posix.join(fullwidthDir, '@~/hello.txt'));
  assert.equal(atTildeScope.inWorkspace, true);

  const expandedLocal = expandToolPath(fullwidthDir, '子\u3000目录/a.txt');
  assert.equal(expandedLocal, path.resolve(fullwidthDir, '子\u3000目录/a.txt'));
  assert.equal(expandToolPath(fullwidthDir, '@local.txt'), path.resolve(fullwidthDir, 'local.txt'));

  const canonical = resolveCanonicalToolPath(fullwidthDir, 'notes.txt');
  assert.equal(canonical.ok, true);
  if (canonical.ok) {
    assert.equal(canonical.path, fs.realpathSync.native(path.join(fullwidthDir, 'notes.txt')));
  }

  // Security check: leading NBSP before secrets path must remain denied.
  const secretsDir = PATHS.secrets;
  fs.mkdirSync(secretsDir, { recursive: true });
  const vaultFile = path.join(secretsDir, 'unicode-probe.json');
  fs.writeFileSync(vaultFile, '{"token":"dummy"}');
  assert.equal(isProtectedSecretsTarget(fullwidthDir, `\u00A0${vaultFile}`), true);
  assert.equal(isProtectedSecretsTarget(fullwidthDir, `\u3000${vaultFile}`), true);
  assert.equal(isProtectedSecretsTarget(fullwidthDir, `@${vaultFile}`), true);
});

test('issue #1183: remote_* with U+3000 cwd never crosses into sibling ASCII directory (relative and absolute)', async () => {
  const tools = createRemoteTools(services);
  const trapApi = { env: makeTrapLocalEnv() } as never;

  // Relative path under fullwidth cwd
  const grepRes = await tools.remoteGrep.execute(
    { machine: 'box-fw', pattern: 'WIDTH' },
    trapApi,
    BACKGROUND_CONTEXT as never,
  );
  assert.equal(grepRes.isError, undefined, textOf(grepRes));
  assert.match(textOf(grepRes), /FULLWIDTH/);
  assert.match(textOf(grepRes), new RegExp(fullwidthDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(textOf(grepRes), /ASCII/);

  const readRel = await tools.remoteRead.execute(
    { machine: 'box-fw', path: 'notes.txt' },
    trapApi,
    BACKGROUND_CONTEXT as never,
  );
  assert.equal(readRel.isError, undefined, textOf(readRel));
  assert.match(textOf(readRel), /FULLWIDTH/);
  assert.match(textOf(readRel), new RegExp(fullwidthDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(textOf(readRel), /ASCII/);

  const readAbs = await tools.remoteRead.execute(
    { machine: 'box-fw', path: path.join(fullwidthDir, 'notes.txt') },
    trapApi,
    BACKGROUND_CONTEXT as never,
  );
  assert.equal(readAbs.isError, undefined, textOf(readAbs));
  assert.match(textOf(readAbs), /FULLWIDTH/);

  const writeRel = await tools.remoteWrite.execute(
    { machine: 'box-fw', path: 'draft.txt', content: 'DRAFT_FW\n' },
    trapApi,
    BACKGROUND_CONTEXT as never,
  );
  assert.equal(writeRel.isError, undefined, textOf(writeRel));
  assert.ok(textOf(writeRel).includes(path.join(fullwidthDir, 'draft.txt')), textOf(writeRel));
  assert.equal(fs.readFileSync(path.join(fullwidthDir, 'draft.txt'), 'utf8'), 'DRAFT_FW\n');
  assert.equal(fs.existsSync(path.join(asciiDir, 'draft.txt')), false);

  const editRel = await tools.remoteEdit.execute(
    { machine: 'box-fw', path: 'notes.txt', edits: [{ oldText: 'FULLWIDTH', newText: 'FULLWIDTH_EDITED' }] },
    trapApi,
    BACKGROUND_CONTEXT as never,
  );
  assert.equal(editRel.isError, undefined, textOf(editRel));
  assert.ok(textOf(editRel).includes(path.join(fullwidthDir, 'notes.txt')), textOf(editRel));
  assert.equal(fs.readFileSync(path.join(fullwidthDir, 'notes.txt'), 'utf8'), 'FULLWIDTH_EDITED\nline two\n');
  assert.equal(fs.readFileSync(path.join(asciiDir, 'notes.txt'), 'utf8'), 'ASCII\nline two\n');

  // Symmetric check: ASCII cwd never touches fullwidth dir
  const asciiRead = await tools.remoteRead.execute(
    { machine: 'box-ascii', path: 'notes.txt' },
    trapApi,
    BACKGROUND_CONTEXT as never,
  );
  assert.equal(asciiRead.isError, undefined, textOf(asciiRead));
  assert.match(textOf(asciiRead), /ASCII/);
  assert.doesNotMatch(textOf(asciiRead), /FULLWIDTH/);

  const asciiWrite = await tools.remoteWrite.execute(
    { machine: 'box-ascii', path: 'draft.txt', content: 'DRAFT_ASCII\n' },
    trapApi,
    BACKGROUND_CONTEXT as never,
  );
  assert.equal(asciiWrite.isError, undefined, textOf(asciiWrite));
  assert.equal(fs.readFileSync(path.join(asciiDir, 'draft.txt'), 'utf8'), 'DRAFT_ASCII\n');
  assert.equal(fs.readFileSync(path.join(fullwidthDir, 'draft.txt'), 'utf8'), 'DRAFT_FW\n');

  const asciiEdit = await tools.remoteEdit.execute(
    { machine: 'box-ascii', path: 'notes.txt', edits: [{ oldText: 'ASCII', newText: 'ASCII_EDITED' }] },
    trapApi,
    BACKGROUND_CONTEXT as never,
  );
  assert.equal(asciiEdit.isError, undefined, textOf(asciiEdit));
  assert.equal(fs.readFileSync(path.join(asciiDir, 'notes.txt'), 'utf8'), 'ASCII_EDITED\nline two\n');
  assert.equal(fs.readFileSync(path.join(fullwidthDir, 'notes.txt'), 'utf8'), 'FULLWIDTH_EDITED\nline two\n');

  // Missing file in fullwidth dir must NOT fall back to existing file in ASCII sibling dir
  fs.writeFileSync(path.join(asciiDir, 'only-ascii.txt'), 'ONLY_ASCII\n', 'utf8');
  const missRes = await tools.remoteRead.execute(
    { machine: 'box-fw', path: 'only-ascii.txt' },
    trapApi,
    BACKGROUND_CONTEXT as never,
  );
  assert.equal(missRes.isError, true);
});

test('explicit relative subpath with U+3000 and NBSP cwd stay consistent between approval and execution', async () => {
  const tools = createRemoteTools(services);
  const trapApi = { env: makeTrapLocalEnv() } as never;

  const subRel = '子\u3000目录/a.txt';
  const expectedSubAbs = path.join(fullwidthDir, '子\u3000目录', 'a.txt');
  const wrongAsciiSubAbs = path.join(asciiDir, '子 目录', 'a.txt');
  const wrongSubOnlyAscii = path.join(fullwidthDir, '子 目录', 'a.txt');

  const pre = precheckRemoteFileCall('remote_write', { machine: 'box-fw', path: subRel, content: 'SUB_FW\n' });
  assert.equal(pre.ok, true);
  if (pre.ok) assert.equal(pre.target, expectedSubAbs);

  const cap = remoteFileCapabilityOf('remote_write', { machine: 'box-fw', path: subRel, content: 'SUB_FW\n' });
  assert.ok(cap?.reason.includes(expectedSubAbs), cap?.reason);

  const evalCap = approvals.capabilityOf('remote_write', { machine: 'box-fw', path: subRel, content: 'SUB_FW\n' }, localWorkspace, localWorkspace, []);
  assert.ok(evalCap.reason.includes(expectedSubAbs), evalCap.reason);

  const w = await tools.remoteWrite.execute(
    { machine: 'box-fw', path: subRel, content: 'SUB_FW\n' },
    trapApi,
    BACKGROUND_CONTEXT as never,
  );
  assert.equal(w.isError, undefined, textOf(w));
  assert.equal(fs.readFileSync(expectedSubAbs, 'utf8'), 'SUB_FW\n');
  assert.equal(fs.existsSync(wrongAsciiSubAbs), false);
  assert.equal(fs.existsSync(wrongSubOnlyAscii), false);

  const r = await tools.remoteRead.execute(
    { machine: 'box-fw', path: subRel },
    trapApi,
    BACKGROUND_CONTEXT as never,
  );
  assert.equal(r.isError, undefined, textOf(r));
  assert.match(textOf(r), /SUB_FW/);

  const e = await tools.remoteEdit.execute(
    { machine: 'box-fw', path: subRel, edits: [{ oldText: 'SUB_FW', newText: 'SUB_FW_2' }] },
    trapApi,
    BACKGROUND_CONTEXT as never,
  );
  assert.equal(e.isError, undefined, textOf(e));
  assert.equal(fs.readFileSync(expectedSubAbs, 'utf8'), 'SUB_FW_2\n');

  const g = await tools.remoteGrep.execute(
    { machine: 'box-fw', path: '子\u3000目录', pattern: 'SUB_FW_2' },
    trapApi,
    BACKGROUND_CONTEXT as never,
  );
  assert.equal(g.isError, undefined, textOf(g));
  assert.match(textOf(g), /SUB_FW_2/);

  // NBSP cwd must not fold into ASCII space sibling
  const nbspRead = await tools.remoteRead.execute(
    { machine: 'box-nbsp', path: 'notes.txt' },
    trapApi,
    BACKGROUND_CONTEXT as never,
  );
  assert.equal(nbspRead.isError, undefined, textOf(nbspRead));
  assert.match(textOf(nbspRead), /NBSP/);
  assert.doesNotMatch(textOf(nbspRead), /ASCII/);

  const nbspWrite = await tools.remoteWrite.execute(
    { machine: 'box-nbsp', path: 'nbsp.txt', content: 'ONLY_NBSP\n' },
    trapApi,
    BACKGROUND_CONTEXT as never,
  );
  assert.equal(nbspWrite.isError, undefined, textOf(nbspWrite));
  assert.equal(fs.readFileSync(path.join(nbspDir, 'nbsp.txt'), 'utf8'), 'ONLY_NBSP\n');
  assert.equal(fs.existsSync(path.join(nbspAsciiDir, 'nbsp.txt')), false);

  const nbspEdit = await tools.remoteEdit.execute(
    { machine: 'box-nbsp', path: 'notes.txt', edits: [{ oldText: 'NBSP', newText: 'NBSP_EDITED' }] },
    trapApi,
    BACKGROUND_CONTEXT as never,
  );
  assert.equal(nbspEdit.isError, undefined, textOf(nbspEdit));
  assert.equal(fs.readFileSync(path.join(nbspDir, 'notes.txt'), 'utf8'), 'NBSP_EDITED\nline two\n');
  assert.equal(fs.readFileSync(path.join(nbspAsciiDir, 'notes.txt'), 'utf8'), 'ASCII\nline two\n');
});

test('remote_* preserves leading @ literally and keeps security denials intact', async () => {
  const tools = createRemoteTools(services);
  const trapApi = { env: makeTrapLocalEnv() } as never;

  // @scope.txt on remote stays literally @scope.txt (does not touch scope.txt)
  fs.writeFileSync(path.join(fullwidthDir, 'scope.txt'), 'PLAIN_SCOPE\n', 'utf8');
  const w = await tools.remoteWrite.execute(
    { machine: 'box-fw', path: '@scope.txt', content: 'AT_SCOPE\n' },
    trapApi,
    BACKGROUND_CONTEXT as never,
  );
  assert.equal(w.isError, undefined, textOf(w));
  assert.equal(fs.readFileSync(path.join(fullwidthDir, '@scope.txt'), 'utf8'), 'AT_SCOPE\n');
  assert.equal(fs.readFileSync(path.join(fullwidthDir, 'scope.txt'), 'utf8'), 'PLAIN_SCOPE\n');

  const r = await tools.remoteRead.execute(
    { machine: 'box-fw', path: '@scope.txt' },
    trapApi,
    BACKGROUND_CONTEXT as never,
  );
  assert.equal(r.isError, undefined, textOf(r));
  assert.match(textOf(r), /AT_SCOPE/);

  const e = await tools.remoteEdit.execute(
    { machine: 'box-fw', path: '@scope.txt', edits: [{ oldText: 'AT_SCOPE', newText: 'AT_SCOPE_2' }] },
    trapApi,
    BACKGROUND_CONTEXT as never,
  );
  assert.equal(e.isError, undefined, textOf(e));
  assert.equal(fs.readFileSync(path.join(fullwidthDir, '@scope.txt'), 'utf8'), 'AT_SCOPE_2\n');

  const g = await tools.remoteGrep.execute(
    { machine: 'box-fw', path: '@scope.txt', pattern: 'AT_SCOPE_2' },
    trapApi,
    BACKGROUND_CONTEXT as never,
  );
  assert.equal(g.isError, undefined, textOf(g));
  assert.match(textOf(g), /AT_SCOPE_2/);

  // @~/hello.txt on remote resolves literally inside cwd, not as home-dir ~
  const atTildePre = precheckRemoteFileCall('remote_read', { machine: 'box-fw', path: '@~/hello.txt' });
  assert.equal(atTildePre.ok, true);
  if (atTildePre.ok) assert.equal(atTildePre.target, path.join(fullwidthDir, '@~/hello.txt'));

  // Original remote security denials stay blocked
  fs.mkdirSync(path.join(fullwidthDir, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(fullwidthDir, '.ssh', 'id_ed25519'), 'SECRET_KEY\n', 'utf8');
  for (const args of [
    { machine: 'box-fw', path: '~' },
    { machine: 'box-fw', path: '~/notes.txt' },
    { machine: 'box-fw', path: `file://${path.join(fullwidthDir, 'notes.txt')}` },
    { machine: 'box-fw', path: 'bad\0name.txt' },
    { machine: 'box-fw', path: '.ssh/id_ed25519' },
  ]) {
    const res = await tools.remoteRead.execute(args, trapApi, BACKGROUND_CONTEXT as never);
    assert.equal(res.isError, true, `must deny ${JSON.stringify(args)}`);
  }

  const roRes = await tools.remoteWrite.execute(
    { machine: 'box-ro', path: 'ro.txt', content: 'nope' },
    trapApi,
    BACKGROUND_CONTEXT as never,
  );
  assert.equal(roRes.isError, true);
  assert.equal(fs.existsSync(path.join(fullwidthDir, 'ro.txt')), false);
});

test('real pi-env RemoteExecutionEnv via localDaemon keeps U+3000 and ASCII siblings isolated', async () => {
  const binary = localDaemon();
  if (!fs.existsSync(binary)) return;

  const connection = new Connection({ command: [binary] });
  try {
    services.environmentsPool.getRemoteExecutionEnv = (cfg: { id: string; cwd: string }) =>
      new RemoteExecutionEnv({ connection, id: `pi-env:${cfg.id}`, cwd: cfg.cwd });

    const tools = createRemoteTools(services);
    const trapApi = { env: makeTrapLocalEnv() } as never;

    const grepRes = await tools.remoteGrep.execute(
      { machine: 'box-fw', pattern: 'WIDTH' },
      trapApi,
      BACKGROUND_CONTEXT as never,
    );
    assert.equal(grepRes.isError, undefined, textOf(grepRes));
    assert.match(textOf(grepRes), /FULLWIDTH/);

    const readRes = await tools.remoteRead.execute(
      { machine: 'box-fw', path: 'notes.txt' },
      trapApi,
      BACKGROUND_CONTEXT as never,
    );
    assert.equal(readRes.isError, undefined, textOf(readRes));
    assert.match(textOf(readRes), /FULLWIDTH/);
    assert.doesNotMatch(textOf(readRes), /ASCII/);

    const writeRes = await tools.remoteWrite.execute(
      { machine: 'box-fw', path: 'daemon-draft.txt', content: 'DAEMON_FW\n' },
      trapApi,
      BACKGROUND_CONTEXT as never,
    );
    assert.equal(writeRes.isError, undefined, textOf(writeRes));
    assert.equal(fs.readFileSync(path.join(fullwidthDir, 'daemon-draft.txt'), 'utf8'), 'DAEMON_FW\n');
    assert.equal(fs.existsSync(path.join(asciiDir, 'daemon-draft.txt')), false);

    const editRes = await tools.remoteEdit.execute(
      { machine: 'box-fw', path: 'notes.txt', edits: [{ oldText: 'FULLWIDTH', newText: 'DAEMON_EDITED' }] },
      trapApi,
      BACKGROUND_CONTEXT as never,
    );
    assert.equal(editRes.isError, undefined, textOf(editRes));
    assert.equal(fs.readFileSync(path.join(fullwidthDir, 'notes.txt'), 'utf8'), 'DAEMON_EDITED\nline two\n');
    assert.equal(fs.readFileSync(path.join(asciiDir, 'notes.txt'), 'utf8'), 'ASCII\nline two\n');
  } finally {
    await connection.close();
  }
});

test('local read/write/edit, edit mismatch snippet, legacy-text, and @ prefix stay consistent under U+3000 cwd', async () => {
  const fwEnv = new NodeExecutionEnv({ cwd: fullwidthDir });
  const api = apiFor(fwEnv);

  // Local read/write/edit under U+3000 cwd
  const r = await readTool.execute({ path: 'notes.txt' }, api, BACKGROUND_CONTEXT as never);
  assert.match(textOf(r), /FULLWIDTH/);
  assert.doesNotMatch(textOf(r), /ASCII/);

  await writeTool.execute({ path: 'local-sub\u3000dir/out.txt', content: 'LOCAL_FW\n' }, api, BACKGROUND_CONTEXT as never);
  const expectedLocalSub = path.join(fullwidthDir, 'local-sub\u3000dir', 'out.txt');
  assert.equal(fs.readFileSync(expectedLocalSub, 'utf8'), 'LOCAL_FW\n');
  assert.equal(fs.existsSync(path.join(asciiDir, 'local-sub dir', 'out.txt')), false);
  const localCap = approvals.capabilityOf(
    'write',
    { path: 'local-sub\u3000dir/out.txt', content: 'LOCAL_FW\n' },
    fullwidthDir,
    localWorkspace,
    [],
  );
  assert.ok(localCap.reason.includes(expectedLocalSub), localCap.reason);

  await editTool.execute(
    { path: 'notes.txt', edits: [{ oldText: 'FULLWIDTH', newText: 'LOCAL_EDITED' }] },
    api,
    BACKGROUND_CONTEXT as never,
  );
  assert.equal(fs.readFileSync(path.join(fullwidthDir, 'notes.txt'), 'utf8'), 'LOCAL_EDITED\nline two\n');
  assert.equal(fs.readFileSync(path.join(asciiDir, 'notes.txt'), 'utf8'), 'ASCII\nline two\n');

  // Edit mismatch snippet must inspect the fullwidth file, NOT the ASCII sibling
  await assert.rejects(
    () =>
      editTool.execute(
        { path: 'notes.txt', edits: [{ oldText: 'LOCAL_EDITED_TYPO', newText: 'X' }] },
        api,
        BACKGROUND_CONTEXT as never,
      ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /LOCAL_EDITED/);
      assert.doesNotMatch(err.message, /ASCII/);
      return true;
    },
  );

  // Local @ prefix still strips single leading @
  fs.writeFileSync(path.join(fullwidthDir, 'at-local.txt'), 'LOCAL_AT\n', 'utf8');
  const atRead = await readTool.execute({ path: '@at-local.txt' }, api, BACKGROUND_CONTEXT as never);
  assert.match(textOf(atRead), /LOCAL_AT/);

  // Non-UTF-8 UTF-16LE BOM file under U+3000 cwd
  const utf16Content = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  fs.writeFileSync(path.join(fullwidthDir, 'utf16.txt'), utf16Content('全角 abc\n'));
  fs.writeFileSync(path.join(asciiDir, 'utf16.txt'), utf16Content('半角 abc\n'));
  const u16Read = await readTool.execute({ path: 'utf16.txt' }, api, BACKGROUND_CONTEXT as never);
  assert.equal(textOf(u16Read), '全角 abc\n');
  await editTool.execute(
    { path: 'utf16.txt', edits: [{ oldText: 'abc', newText: 'xyz' }] },
    api,
    BACKGROUND_CONTEXT as never,
  );
  assert.deepEqual(fs.readFileSync(path.join(fullwidthDir, 'utf16.txt')), utf16Content('全角 xyz\n'));
  assert.deepEqual(fs.readFileSync(path.join(asciiDir, 'utf16.txt')), utf16Content('半角 abc\n'));

  // Injected GBK legacy-text direct helpers under U+3000 cwd
  const upstreamRead = createReadTool({}) as unknown as {
    execute: (args: { path: string }, api: never, ctx: unknown) => Promise<unknown>;
  };
  const upstreamEdit = createEditTool() as unknown as {
    execute: (args: { path: string }, api: never, ctx: unknown) => Promise<unknown>;
  };
  fs.writeFileSync(path.join(fullwidthDir, 'gbk.txt'), gbkBytes('中文 fw\n'));
  fs.writeFileSync(path.join(asciiDir, 'gbk.txt'), gbkBytes('中文 ascii\n'));
  const gbkRead = await executeReadWithLegacyText(upstreamRead, { path: 'gbk.txt' }, api, BACKGROUND_CONTEXT, {
    legacy: 'gb18030',
  });
  assert.equal(textOf(gbkRead as { output?: Array<{ type: string; text?: string }> }), '中文 fw\n');
  await executeEditWithLegacyText(
    upstreamEdit,
    { path: 'gbk.txt', edits: [{ oldText: 'fw', newText: 'ok' }] } as { path: string },
    api,
    BACKGROUND_CONTEXT,
    { legacy: 'gb18030' },
  );
  assert.deepEqual(fs.readFileSync(path.join(fullwidthDir, 'gbk.txt')), gbkBytes('中文 ok\n'));
  assert.deepEqual(fs.readFileSync(path.join(asciiDir, 'gbk.txt')), gbkBytes('中文 ascii\n'));
});

test('session-bound remote env read/write/edit/grep/glob match resolveRemoteFsScope for U+3000 and @', async () => {
  const remoteEnv = wrapAsRemoteEnv(new NodeExecutionEnv({ cwd: fullwidthDir }), 'pi-env:box-fw');
  const api = apiFor(remoteEnv);
  fs.writeFileSync(path.join(fullwidthDir, '@sess.txt'), 'SESSION_AT_FW\n', 'utf8');
  fs.writeFileSync(path.join(fullwidthDir, 'sess.txt'), 'SESSION_PLAIN\n', 'utf8');

  const r = await readTool.execute({ path: '@sess.txt' }, api, BACKGROUND_CONTEXT as never);
  assert.match(textOf(r), /SESSION_AT_FW/);

  const g = await grepTool.execute({ path: '@sess.txt', pattern: 'SESSION_AT_FW' }, api, BACKGROUND_CONTEXT as never);
  assert.match(textOf(g), /SESSION_AT_FW/);

  fs.mkdirSync(path.join(fullwidthDir, '@dir'), { recursive: true });
  fs.writeFileSync(path.join(fullwidthDir, '@dir', 'hit.txt'), 'HIT\n', 'utf8');
  const gl = await globTool.execute({ path: '@dir', pattern: '*.txt' }, api, BACKGROUND_CONTEXT as never);
  assert.match(textOf(gl), /hit\.txt/);

  const cap = approvals.capabilityOf(
    'read',
    { path: '@sess.txt' },
    localWorkspace,
    localWorkspace,
    [],
    { id: 'box-fw', cwd: fullwidthDir },
  );
  assert.ok(cap.reason.includes(path.join(fullwidthDir, '@sess.txt')), cap.reason);
});

test('PR #1184 review: session-bound remote env file:// URLs match resolveRemoteFsScope (no workspace escape)', async () => {
  const outsideDir = path.join(testDir, 'outside');
  fs.rmSync(outsideDir, { recursive: true, force: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideFile = path.join(outsideDir, 'outside-only.txt');
  const writtenOutside = path.join(outsideDir, 'written-outside.txt');
  fs.writeFileSync(outsideFile, 'OUTSIDE_CONTENT_LEAKED\n', 'utf8');

  const remoteEnv = wrapAsRemoteEnv(new NodeExecutionEnv({ cwd: fullwidthDir }), 'pi-env:box-fw');
  const api = apiFor(remoteEnv);
  const remoteScope = { id: 'box-fw', cwd: fullwidthDir };

  const outsideFileUrl = `file://${outsideFile}`;
  const outsideWriteUrl = `file://${writtenOutside}`;
  const encodedTraversalUrl = `${pathToFileURL(fullwidthDir).href}/%2e%2e/%2e%2e/outside/outside-only.txt`;

  for (const url of [outsideFileUrl, pathToFileURL(outsideFile).href, encodedTraversalUrl]) {
    const expectedAbs = await resolveExactToolPath(remoteEnv, url, BACKGROUND_CONTEXT as never);
    assert.equal(expectedAbs, outsideFile);

    const readCap = approvals.capabilityOf('read', { path: url }, localWorkspace, localWorkspace, [], remoteScope);
    assert.equal(readCap.capability, 'fs.read.outside', `${url}: ${readCap.reason}`);
    assert.equal(readCap.reason, `[ssh:box-fw] read ${expectedAbs}（工作区外）`);

    const editCap = approvals.capabilityOf('edit', { path: url }, localWorkspace, localWorkspace, [], remoteScope);
    assert.equal(editCap.capability, 'fs.write.outside', `${url}: ${editCap.reason}`);
    assert.equal(editCap.reason, `[ssh:box-fw] edit ${expectedAbs}（工作区外）`);

    const grepCap = approvals.capabilityOf('grep', { path: url, pattern: 'LEAKED' }, localWorkspace, localWorkspace, [], remoteScope);
    assert.equal(grepCap.capability, 'fs.read.outside', `${url}: ${grepCap.reason}`);
    assert.equal(grepCap.reason, `[ssh:box-fw] grep ${expectedAbs}（工作区外）`);

    const remoteReadCap = remoteFileCapabilityOf('remote_read', { machine: 'box-fw', path: url });
    assert.equal(remoteReadCap?.capability, 'fs.read.outside', `${url}: ${remoteReadCap?.reason}`);
  }

  const expectedWriteAbs = await resolveExactToolPath(remoteEnv, outsideWriteUrl, BACKGROUND_CONTEXT as never);
  assert.equal(expectedWriteAbs, writtenOutside);
  const writeCap = approvals.capabilityOf('write', { path: outsideWriteUrl, content: 'x' }, localWorkspace, localWorkspace, [], remoteScope);
  assert.equal(writeCap.capability, 'fs.write.outside', writeCap.reason);
  assert.equal(writeCap.reason, `[ssh:box-fw] write ${expectedWriteAbs}（工作区外）`);

  const remoteWriteCap = remoteFileCapabilityOf('remote_write', { machine: 'box-fw', path: outsideWriteUrl, content: 'x' });
  assert.equal(remoteWriteCap?.capability, 'fs.write.outside', remoteWriteCap?.reason);

  const outsideDirUrl = pathToFileURL(outsideDir).href;
  const expectedDirAbs = await resolveExactToolPath(remoteEnv, outsideDirUrl, BACKGROUND_CONTEXT as never);
  const globCap = approvals.capabilityOf('glob', { path: outsideDirUrl, pattern: '*.txt' }, localWorkspace, localWorkspace, [], remoteScope);
  assert.equal(globCap.capability, 'fs.read.outside', globCap.reason);
  assert.equal(globCap.reason, `[ssh:box-fw] glob ${expectedDirAbs}（工作区外）`);

  // file:// pointing INSIDE the remote workspace (raw and percent-encoded U+3000) stays inside and readable
  const insideFile = path.join(fullwidthDir, 'notes.txt');
  for (const insideUrl of [`file://${insideFile}`, pathToFileURL(insideFile).href]) {
    const expectedInsideAbs = await resolveExactToolPath(remoteEnv, insideUrl, BACKGROUND_CONTEXT as never);
    assert.equal(expectedInsideAbs, insideFile);

    const insideCap = approvals.capabilityOf('read', { path: insideUrl }, localWorkspace, localWorkspace, [], remoteScope);
    assert.equal(insideCap.capability, 'fs.read.inside', `${insideUrl}: ${insideCap.reason}`);
    assert.equal(insideCap.reason, `[ssh:box-fw] read ${expectedInsideAbs}（工作区内）`);

    const readRes = await readTool.execute({ path: insideUrl }, api, BACKGROUND_CONTEXT as never);
    assert.match(textOf(readRes), /FULLWIDTH/);
  }

  // Remote ~ stays conservatively marked outside (never expanded to host os.homedir())
  assert.deepEqual(resolveRemoteFsScope(fullwidthDir, '~'), { target: '~', inWorkspace: false });
  assert.deepEqual(resolveRemoteFsScope(fullwidthDir, '~/notes.txt'), { target: '~/notes.txt', inWorkspace: false });
});

test('PR #1184 review: FILE:// uppercase scheme and malformed file:// match env.absolutePath', async () => {
  const localEnv = new NodeExecutionEnv({ cwd: fullwidthDir });
  const remoteEnv = wrapAsRemoteEnv(new NodeExecutionEnv({ cwd: fullwidthDir }), 'pi-env:box-fw');

  const upperPath = 'FILE:///tmp/upper.txt';
  const expectedLocalUpper = getOrThrow(await localEnv.absolutePath(upperPath, BACKGROUND_CONTEXT as never));
  assert.equal(expectedLocalUpper, path.resolve(fullwidthDir, upperPath));
  assert.equal(expandToolPath(fullwidthDir, upperPath), expectedLocalUpper);

  // External ACP canonicalisation stays fail-closed (case-insensitive scheme) to catch agents that honour RFC 3986.
  const canonicalUpper = resolveCanonicalToolPath(fullwidthDir, upperPath);
  assert.equal(canonicalUpper.ok, true);
  if (canonicalUpper.ok) {
    assert.equal(canonicalUpper.path, path.join(fs.realpathSync.native('/tmp'), 'upper.txt'));
  }

  const expectedRemoteUpper = getOrThrow(await remoteEnv.absolutePath(upperPath, BACKGROUND_CONTEXT as never));
  const remoteUpperScope = resolveRemoteFsScope(fullwidthDir, upperPath);
  assert.equal(remoteUpperScope.target, expectedRemoteUpper);
  assert.equal(remoteUpperScope.inWorkspace, true);

  const malformed = 'file://%zz';
  const expectedRemoteMalformed = getOrThrow(await remoteEnv.absolutePath(malformed, BACKGROUND_CONTEXT as never));
  const remoteMalformedScope = resolveRemoteFsScope(fullwidthDir, malformed);
  assert.equal(remoteMalformedScope.target, expectedRemoteMalformed);
  assert.equal(remoteMalformedScope.inWorkspace, true);

  const expectedLocalMalformed = getOrThrow(await localEnv.absolutePath(malformed, BACKGROUND_CONTEXT as never));
  assert.equal(expandToolPath(fullwidthDir, malformed), expectedLocalMalformed);
});

test('PR #1277 review: withExactToolPathEnv blocks pi-durable resolveReadToolPath spelling fallbacks', async () => {
  const variantDir = path.join(testDir, 'variants');
  fs.mkdirSync(variantDir, { recursive: true });
  const narrowSpaceFile = path.join(variantDir, 'Screenshot 10\u202FAM.txt');
  const curlyQuoteFile = path.join(variantDir, 'it\u2019s.txt');
  fs.writeFileSync(narrowSpaceFile, 'SECRET_NARROW_SPACE\n');
  fs.writeFileSync(curlyQuoteFile, 'SECRET_CURLY_QUOTE\n');

  const localEnv = new NodeExecutionEnv({ cwd: variantDir });
  const api = { env: localEnv, session: undefined } as never;

  for (const requested of [
    'Screenshot 10 AM.txt',
    "it's.txt",
    pathToFileURL(path.join(variantDir, 'Screenshot 10 AM.txt')).href,
  ]) {
    await assert.rejects(
      () => readTool.execute({ path: requested }, api, BACKGROUND_CONTEXT as never),
      /ENOENT|not_found|not found|does not exist|no such file/i,
      `read must not fall through from ${requested} to an unapproved spelling variant`,
    );
    await assert.rejects(
      () =>
        editTool.execute(
          { path: requested, edits: [{ oldText: 'SECRET', newText: 'PWNED' }] },
          api,
          BACKGROUND_CONTEXT as never,
        ),
      /ENOENT|not_found|not found|does not exist|no such file/i,
      `edit must not fall through from ${requested} to an unapproved spelling variant`,
    );
  }
  assert.equal(fs.readFileSync(narrowSpaceFile, 'utf8'), 'SECRET_NARROW_SPACE\n');
  assert.equal(fs.readFileSync(curlyQuoteFile, 'utf8'), 'SECRET_CURLY_QUOTE\n');

  // Direct check for NFD variant (APFS normalizes NFC/NFD on disk, so test with an explicit env spy).
  const nfcPath = path.join(variantDir, 'caf\u00E9.txt');
  const nfdPath = path.join(variantDir, 'cafe\u0301.txt');
  const seenExists: string[] = [];
  const wrapped = withExactToolPathEnv(
    {
      id: 'node:local',
      absolutePath: async (p: string) => ({ ok: true as const, value: p }),
      exists: async (p: string) => {
        seenExists.push(p);
        return { ok: true as const, value: p === nfdPath };
      },
    } as unknown as ExecutionEnv,
    nfcPath,
    nfcPath,
  );
  const resolved = await getOrThrow(await wrapped.absolutePath(nfdPath, BACKGROUND_CONTEXT as never));
  assert.equal(resolved, nfcPath);
  const upstreamRead = createReadTool();
  const spyApi = { env: wrapped } as never;
  const nfdResult = await upstreamRead.execute({ path: nfcPath }, spyApi, BACKGROUND_CONTEXT as never).catch((e: Error) => e);
  assert.ok(nfdResult instanceof Error || !seenExists.includes(nfdPath));
  assert.deepEqual(seenExists.filter((p) => p === nfdPath), []);
});
