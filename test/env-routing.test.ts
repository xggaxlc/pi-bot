import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { Connection, HostKeyUnknownError, RemoteExecutionEnv, localDaemon } from '@earendil-works/pi-env';

// Isolated data directory: `environments.yaml`, `bot.yaml` and the uploads below are written into it, never into a real
// one (`PI_BOT_TEST=1` also blocks that). No test here opens an SSH connection: the remote side is either a fake
// `ExecutionEnv`, a fake `Connection`, or — for the one daemon experiment — the packaged daemon on this machine.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-env-routing-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { NodeExecutionEnv } = await import('@earendil-works/pi-durable/env/node');
const { ExecutionError, FileError } = await import('@earendil-works/pi-durable/env');
const { createShellBashTool } = await import('../src/plugins/shell.js');
const { readTool } = await import('../src/plugins/coding.js');
const { buildConversationEnv, resolveConversationEnvId } = await import('../src/runtime/conversation-env.js');
const { prepareOutboundBytes, readRemoteOutboundSource, prepareOutboundFile } = await import('../src/media/outbound-files.js');
const { saveEnvironments } = await import('../src/domain/environments.js');
const { app, platform } = await import('../src/server.js');
const { AppThread } = await import('../src/domain/docs.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const ctx = { abortSignal: new AbortController().signal } as never;

saveEnvironments({
  'dev-vps': { id: 'dev-vps', name: 'Dev VPS', description: '', host: 'dev.example.com', port: 22, user: 'ubuntu', cwd: '/srv/app' },
  dormant: { id: 'dormant', name: 'Dormant', description: '', host: 'off.example.com', port: 22, user: 'ubuntu', cwd: '/srv/app', enabled: false },
} as never);

// ----------------------------------------------------------------------------- helpers

/**
 * The local factory is a **counting wrapper around the real `NodeExecutionEnv`**: "the local machine was never used"
 * is a number here, not a claim. It is also proved to count (a local conversation must register exactly one call).
 */
function countingLocal() {
  const calls: string[] = [];
  return {
    calls,
    local: (cwd: string) => {
      calls.push(cwd);
      return new NodeExecutionEnv({ cwd });
    },
  };
}

const execFile = (text: string) => Buffer.from(text, 'utf8');

/** A fake remote environment: only the operations these tools use, each one counted. */
function fakeRemoteEnv() {
  const calls = { exec: [] as string[], readTextFile: [] as string[], readBinaryFile: [] as string[], accept: 0 };
  const env = {
    id: 'pi-env:dev-vps',
    cwd: '/srv/app',
    exec: async (command: string) => {
      calls.exec.push(command);
      return { ok: true, value: { exitCode: 0 } };
    },
    readTextFile: async (target: string) => {
      calls.readTextFile.push(target);
      return { ok: true, value: 'remote text\n' };
    },
    absolutePath: async (target: string) => ({ ok: true, value: path.posix.resolve('/srv/app', target) }),
    exists: async () => ({ ok: true, value: true }),
    openBinaryReader: async (target: string) => {
      calls.readTextFile.push(target);
      const bytes = execFile('remote text');
      return {
        ok: true,
        value: {
          info: async () => ({ ok: true, value: { name: path.posix.basename(target), path: target, kind: 'file', size: bytes.length, mtimeMs: 1 } }),
          read: async (position: number, length: number) => ({ ok: true, value: bytes.subarray(position, position + length) }),
          // `read` locates the lines first; one line, no trailing newline.
          scanLines: async () => ({
            ok: true,
            value: {
              newlines: 0,
              start: 0,
              end: bytes.length,
              firstLineEnd: bytes.length,
              lastLineStart: 0,
              selectedBytes: bytes.length,
              firstLineBytes: bytes.length,
            },
          }),
          close: async () => undefined,
        },
      };
    },
  };
  return { env, calls };
}

/** A pool that hands out one fake env and records it; `acceptHostKey` must stay at zero (D139: never on this path). */
function fakePool(env: unknown) {
  const calls = { getRemoteExecutionEnv: [] as Array<{ id: string; cwd: string }>, acceptHostKey: 0 };
  return {
    calls,
    pool: {
      getRemoteExecutionEnv: (config: { id: string; cwd: string }) => {
        calls.getRemoteExecutionEnv.push(config);
        return env;
      },
      acceptHostKey: async () => {
        calls.acceptHostKey += 1;
      },
    },
  };
}

/** The slice of `ToolExecutionApi` these tools touch. */
function fakeApi(env: unknown) {
  const chunks: string[] = [];
  return {
    chunks,
    api: {
      conversationId: 1,
      env,
      outputWindow: undefined,
      output: (chunk: string) => chunks.push(chunk),
      retainedOutput: () => ({ text: chunks.join(''), truncated: false }),
      diagnostic: () => undefined,
    } as never,
  };
}

/** What `send_file` reads from a remote machine: bytes of one file, and nothing from this server. */
function fakeRemoteFile(bytes: Buffer, options: { kind?: string; missing?: boolean; size?: number } = {}) {
  const calls = { canonicalPath: [] as string[], readBinaryFile: [] as string[], fileInfo: 0 };
  const env = {
    id: 'pi-env:dev-vps',
    cwd: '/srv/app',
    canonicalPath: async (target: string) => {
      calls.canonicalPath.push(target);
      if (options.missing) return { ok: false, error: { code: 'not_found', message: 'No such file or directory' } };
      return { ok: true, value: target };
    },
    fileInfo: async (target: string) => {
      calls.fileInfo += 1;
      return {
        ok: true,
        value: { name: path.posix.basename(target), path: target, kind: options.kind ?? 'file', size: options.size ?? bytes.length, mtimeMs: 1 },
      };
    },
    readBinaryFile: async (target: string) => {
      calls.readBinaryFile.push(target);
      return { ok: true, value: new Uint8Array(bytes) };
    },
  };
  return { env, calls };
}

// ----------------------------------------------------------------------------- 顺序

test('顺序：会话 env ?? defaultEnv ?? local，空字符串当缺省', () => {
  assert.equal(resolveConversationEnvId(undefined, undefined), 'local');
  assert.equal(resolveConversationEnvId('', ''), 'local');
  assert.equal(resolveConversationEnvId('  ', '\t'), 'local');
  // 会话覆盖 Bot 默认
  assert.equal(resolveConversationEnvId('dev-vps', 'other-machine'), 'dev-vps');
  // 会话没有选择时落到 Bot 默认
  assert.equal(resolveConversationEnvId('', 'dev-vps'), 'dev-vps');
  assert.equal(resolveConversationEnvId(undefined, ' dev-vps '), 'dev-vps');
  // 显式 local 也是一个选择，能压掉 Bot 的远程默认（UI 把「本机」写进会话时就走这条）
  assert.equal(resolveConversationEnvId('local', 'dev-vps'), 'local');
});

test('老 bot.yaml 没有 defaultEnv：行为与今天一致（本机，且本机只被构造一次）', () => {
  const bot = platform.store.createBot({ name: 'Legacy' } as never);
  const yaml = fs.readFileSync(path.join(data, 'bots', bot.id, 'bot.yaml'), 'utf8');
  assert.ok(!yaml.includes('defaultEnv'), '新建的 bot.yaml 不带 defaultEnv');
  assert.equal(platform.store.getBot(bot.id)?.defaultEnv, undefined);

  const { calls, local } = countingLocal();
  const { pool } = fakePool(fakeRemoteEnv().env);
  // 缺键 → [] → local；这也是「计数器真的会数」的对照：本机的调用被记了 1 次。
  const env = buildConversationEnv(resolveConversationEnvId(undefined, platform.store.getBot(bot.id)?.defaultEnv), '/tmp', {
    pool,
    local,
  });
  assert.ok(env instanceof NodeExecutionEnv);
  assert.deepEqual(calls, ['/tmp']);
});

test('bot.yaml 往返 defaultEnv：写了读得回来，空串等于没写', () => {
  const bot = platform.store.createBot({ name: 'OnArm' } as never);
  platform.store.saveBot({ ...bot, defaultEnv: 'dev-vps' });
  assert.equal(platform.store.getBot(bot.id)?.defaultEnv, 'dev-vps');

  // 空白串会被写到 yaml 里（`saveBot` 原样写），但读回来等于没设 —— 与 `app.thread.env` 同一口径。
  platform.store.saveBot({ ...bot, defaultEnv: '   ' });
  assert.equal(platform.store.getBot(bot.id)?.defaultEnv, undefined);
  // 清空字段（undefined）才把这个键从 yaml 里去掉，老文件因此永远不带它。
  platform.store.saveBot({ ...bot, defaultEnv: undefined });
  assert.ok(!fs.readFileSync(path.join(data, 'bots', bot.id, 'bot.yaml'), 'utf8').includes('defaultEnv'));
});

// ----------------------------------------------------------------------------- 命中远程

test('命中远程：会话绑了 env，bash / read 打到那台机器，本机零调用，且工具没有 machine 参数', async () => {
  const remote = fakeRemoteEnv();
  const { pool } = fakePool(remote.env);
  const { calls: localCalls, local } = countingLocal();
  const env = buildConversationEnv(resolveConversationEnvId('dev-vps', undefined), '/srv/app', { pool, local });

  // 绑定之后 `bash` 就在那台机器上，调用里不出现 `machine`：schema 里根本没有这个参数。
  const bash = createShellBashTool();
  assert.ok(!Object.prototype.hasOwnProperty.call((bash.parameters as { properties?: object }).properties ?? {}, 'machine'));
  assert.ok(!Object.prototype.hasOwnProperty.call((readTool.parameters as { properties?: object }).properties ?? {}, 'machine'));

  const bashResult = await bash.execute({ command: 'uname -a', timeout: 5 }, fakeApi(env).api, ctx);
  assert.equal(bashResult.isError, undefined);
  assert.deepEqual(remote.calls.exec, ['uname -a']);

  const readResult = await readTool.execute({ path: 'notes.txt' }, fakeApi(env).api, ctx);
  assert.deepEqual(remote.calls.readTextFile, ['/srv/app/notes.txt']);
  assert.ok(JSON.stringify(readResult).includes('remote text'));

  // 本机一次都没被构造 / 调用 → 这两条命令的字节没有一条来自这台服务器。
  assert.deepEqual(localCalls, []);
});

// ----------------------------------------------------------------------------- 不可达

test('反向对照：可达时远程被调用 N 次、本机仍 0 次', async () => {
  const remote = fakeRemoteEnv();
  const { pool } = fakePool(remote.env);
  const { calls: localCalls, local } = countingLocal();
  const env = buildConversationEnv('dev-vps', '/srv/app', { pool, local });
  const bash = createShellBashTool();
  for (const command of ['echo 1', 'echo 2', 'echo 3']) {
    await bash.execute({ command, timeout: 5 }, fakeApi(env).api, ctx);
  }
  assert.equal(remote.calls.exec.length, 3, '三次调用都落在远程 env 上');
  assert.equal(localCalls.length, 0, '本机 env 一次都没被构造');
});

test('不可达不落回本机：SSH 断线时报错，本机零调用', async () => {
  // 传输层断掉：`RemoteExecutionEnv` 把任意非 daemon 错误包成 `ExecutionError('unknown', …)`。
  const broken = {
    id: 'pi-env:dev-vps',
    cwd: '/srv/app',
    exec: async () => ({ ok: false, error: new ExecutionError('unknown', 'pi-env connection lost') }),
    readTextFile: async () => ({ ok: false, error: new FileError('unknown', 'pi-env connection lost', '/srv/app') }),
  };
  const { pool } = fakePool(broken);
  const { calls: localCalls, local } = countingLocal();
  const env = buildConversationEnv('dev-vps', '/srv/app', { pool, local });

  const bash = createShellBashTool();
  await assert.rejects(
    () => bash.execute({ command: 'touch /srv/app/pwned', timeout: 5 }, fakeApi(env).api, ctx),
    (error: Error) => error.message.includes('connection lost'),
  );
  await assert.rejects(() => readTool.execute({ path: 'notes.txt' }, fakeApi(env).api, ctx));

  // 这条是核心：一次远程故障不许变成一次本机执行。
  assert.deepEqual(localCalls, []);
});

test('机器 id 不存在 / disabled：报错不执行，本机零调用', async () => {
  const { pool } = fakePool(fakeRemoteEnv().env);
  const { calls: localCalls, local } = countingLocal();

  assert.throws(
    () => buildConversationEnv('no-such-machine', '/srv/app', { pool, local }),
    (error: Error) => error.message.includes('未找到远程机器环境') && error.message.includes('dev-vps'),
  );
  assert.throws(
    () => buildConversationEnv('dormant', '/srv/app', { pool, local }),
    (error: Error) => error.message.includes('已停用'),
  );
  assert.deepEqual(localCalls, []);
});

test('未知主机：host_key_unknown 原样交回、零次 exec、不在这条路径上 accept、本机零调用', async () => {
  // 复刻 pi-env 的连接层：`info()` 就是握手，主机密钥在这一步被拒；`request('exec')` 不该被发出。
  const counts = { connects: 0, execRequests: 0 };
  const connection = {
    info: async () => {
      counts.connects += 1;
      throw new HostKeyUnknownError('The host key of dev.example.com is not trusted yet');
    },
    request: async () => {
      counts.execRequests += 1;
      throw new HostKeyUnknownError('The host key of dev.example.com is not trusted yet');
    },
    close: () => undefined,
  };
  const realEnv = new RemoteExecutionEnv({ connection: connection as never, id: 'pi-env:dev-vps', cwd: '/srv/app' });
  const { pool, calls: poolCalls } = fakePool(realEnv);
  const { calls: localCalls, local } = countingLocal();
  const env = buildConversationEnv('dev-vps', '/srv/app', { pool, local });

  const bash = createShellBashTool();
  await assert.rejects(
    () => bash.execute({ command: 'echo hi', timeout: 5 }, fakeApi(env).api, ctx),
    (error: Error) => error.message.includes('host_key_unknown') && error.message.includes('dev-vps'),
  );
  const read = await readTool.execute({ path: 'notes.txt' }, fakeApi(env).api, ctx).then(
    () => undefined,
    (error: Error) => error,
  );
  assert.ok(read, 'read 也必须失败');
  assert.ok(read.message.includes('host_key_unknown'));

  assert.equal(counts.execRequests, 0, '一个 exec 都没有发给传输层');
  // 每次调用至少要握手一次，所以下界是 2。远端 read 的编码探测会先 `fileInfo()` → `connection.info()`，
  // 多一次 lstat 往返（第 3 次握手），但失败仍发生在握手阶段、同一条路径上：断言写成 ≥2 而不是恰好 2，
  // 保住的仍是三条真契约 —— 零次 exec、不在这条路径上 accept 主机密钥（D139）、本机零调用。
  assert.ok(counts.connects >= 2, `两次失败都应发生在握手（实际握了 ${counts.connects} 次）`);
  assert.equal(poolCalls.acceptHostKey, 0, '这条路径绝不 accept 主机密钥（D139）');
  assert.deepEqual(localCalls, [], '本机零调用');
});

test('密钥变化：host_key_changed 原样交回，同样是零次 exec', async () => {
  const counts = { execRequests: 0 };
  const connection = {
    info: async () => {
      throw new (class HostKeyChanged extends Error {})(
        'The host key of dev.example.com changed; remove the old key to continue',
      );
    },
    request: async () => {
      counts.execRequests += 1;
      throw new Error('unreachable');
    },
    close: () => undefined,
  };
  const realEnv = new RemoteExecutionEnv({ connection: connection as never, id: 'pi-env:dev-vps', cwd: '/srv/app' });
  const { pool } = fakePool(realEnv);
  const { calls: localCalls, local } = countingLocal();
  const env = buildConversationEnv('dev-vps', '/srv/app', { pool, local });
  await assert.rejects(
    () => createShellBashTool().execute({ command: 'echo hi', timeout: 5 }, fakeApi(env).api, ctx),
    (error: Error) => error.message.includes('host_key_changed'),
  );
  assert.equal(counts.execRequests, 0);
  assert.deepEqual(localCalls, []);
});

// ----------------------------------------------------------------------------- send_file

test('send_file：远程会话从执行环境读字节；本机同名文件不参与', async () => {
  const bot = platform.store.createBot({ name: 'Sender' } as never);
  const remoteBytes = execFile('REMOTE: report body');
  const remote = fakeRemoteFile(remoteBytes);
  // 本机（Bot 工作区 = 它的 home）放一份同名、不同内容的文件。
  const root = platform.store.resolveCwd(platform.store.requireBot(bot.id));
  fs.mkdirSync(root, { recursive: true });
  const localPath = path.join(root, 'report.txt');
  fs.writeFileSync(localPath, 'LOCAL: must not be delivered');

  const { pool } = fakePool(remote.env);
  const { calls: localCalls, local } = countingLocal();
  const env = buildConversationEnv('dev-vps', '/srv/app', { pool, local });

  const source = await readRemoteOutboundSource({ env, root: (env as { cwd: string }).cwd, rawPath: 'report.txt', context: ctx });
  assert.deepEqual(remote.calls.readBinaryFile, ['/srv/app/report.txt']);
  assert.equal(source.bytes.toString('utf8'), 'REMOTE: report body');

  const delivery = prepareOutboundBytes({ botId: bot.id, archived: false, round: { count: 0, bytes: 0 }, source });
  const delivered = fs.readFileSync(delivery.path, 'utf8');
  assert.equal(delivered, 'REMOTE: report body', '发出去的是远端那份');
  assert.ok(!delivered.includes('LOCAL'), '本机同名文件的内容从未出现在投递结果里');
  assert.ok(!fs.readFileSync(localPath, 'utf8').includes('REMOTE'), '本机那份也没被写过');
  assert.deepEqual(localCalls, [], '本机 env 零调用');
});

test('send_file：远端读不到就报错，不改读本机同路径', async () => {
  const bot = platform.store.createBot({ name: 'SenderMissing' } as never);
  const root = platform.store.resolveCwd(platform.store.requireBot(bot.id));
  fs.mkdirSync(root, { recursive: true });
  const localPath = path.join(root, 'report.txt');
  fs.writeFileSync(localPath, 'LOCAL: must not be delivered');

  const remote = fakeRemoteFile(execFile(''), { missing: true });
  const { pool } = fakePool(remote.env);
  const { calls: localCalls, local } = countingLocal();
  const env = buildConversationEnv('dev-vps', '/srv/app', { pool, local });

  await assert.rejects(
    () => readRemoteOutboundSource({ env, root: '/srv/app', rawPath: 'report.txt', context: ctx }),
    (error: Error) => /读不到/.test(error.message),
  );
  assert.deepEqual(remote.calls.readBinaryFile, [], '远端没读到就不再读');
  assert.deepEqual(localCalls, [], '本机零调用：没有回头读同路径');
  // 本机那份还在，内容没被当成投递源。
  assert.equal(fs.readFileSync(localPath, 'utf8'), 'LOCAL: must not be delivered');
  assert.equal(fs.existsSync(path.join(data, 'bots', bot.id, 'uploads')), false);

  // 对照：本机会话仍走原来的本机读取（同一个文件名，取到的是本机那份）。
  const delivery = prepareOutboundFile({ botId: bot.id, root, rawPath: 'report.txt', archived: false, round: { count: 0, bytes: 0 } });
  assert.equal(fs.readFileSync(delivery.path, 'utf8'), 'LOCAL: must not be delivered');
});

// ----------------------------------------------------------------------------- AppThread 旧文档

test('旧 app.thread 文档缺 env：读回来不抛，缺的字段读作缺省，会话照常在本机跑', async () => {
  const bot = platform.store.createBot({ name: 'OldThread' } as never);
  const conversation = await platform.ensureDmThread(bot.id);
  const conversationId = conversation.id;

  // 真实 runtime.db 里旧文档的字段集（qa-phase0-backend / qa-phase1-a / refactor-b 三份夹具实测：version 1，
  // 只有 botId/kind/taskId/title/depth/createdAt/archived，连 D168 的 frozen* 都没有）。这里把它们删掉复刻。
  await platform.harness.commit(async (tx) => {
    const doc = (await tx.doc(AppThread, conversationIdOf(String(conversationId)))) as unknown as Record<string, unknown>;
    for (const key of ['env', 'frozenAt', 'frozenPeers', 'frozenRemote', 'frozenMcp']) delete doc[key];
  }, BACKGROUND_CONTEXT);

  const stored = platform.harness.snapshot(AppThread, conversationIdOf(String(conversationId)), BACKGROUND_CONTEXT);
  const doc = await stored;
  assert.ok(doc, '旧文档仍然读得到');
  assert.equal(doc.env, undefined, '缺字段读作 undefined（= 没有选择），不是抛错、也不是某个默认机器');
  assert.equal(doc.frozenAt, undefined);
  assert.equal(resolveConversationEnvId(doc.env, platform.store.requireBot(bot.id).defaultEnv), 'local');

  const env = await platform.harness.buildEnv(conversationId, BACKGROUND_CONTEXT);
  assert.ok(env, '生产 env 回调照常给出环境');
  assert.ok(env instanceof NodeExecutionEnv, '旧会话落在本机，与今天完全一致');
});

test('生产 env 回调：会话 env 生效（下一轮生效的那条路），没有绑定就是本机', async () => {
  const bot = platform.store.createBot({ name: 'BoundThread' } as never);
  const bound = await platform.ensureDmThread(bot.id);
  await platform.harness.commit(async (tx) => {
    const doc = await tx.doc(AppThread, conversationIdOf(String(bound.id)));
    doc.env = 'dev-vps';
  }, BACKGROUND_CONTEXT);

  const remote = await platform.harness.buildEnv(bound.id, BACKGROUND_CONTEXT);
  assert.ok(remote, '绑了机器就有环境');
  assert.ok(!(remote instanceof NodeExecutionEnv), '不是本机环境');
  assert.equal((remote as { id: string }).id, 'pi-env:dev-vps');
  assert.equal((remote as { cwd: string }).cwd, '/srv/app', 'cwd 用那台机器的（同一份 environments.yaml）');

  // 另一个没绑的会话还是本机 —— 同一个 Bot、同一条回调。
  const plain = platform.store.createBot({ name: 'UnboundThread' } as never);
  const unbound = await platform.ensureDmThread(plain.id);
  const local = await platform.harness.buildEnv(unbound.id, BACKGROUND_CONTEXT);
  assert.ok(local instanceof NodeExecutionEnv);
});

test('生产 env 回调：机器 id 不存在时拒绝构造环境（工具报错不执行），不返回本机环境', async () => {
  const bot = platform.store.createBot({ name: 'BrokenThread' } as never);
  const conversation = await platform.ensureDmThread(bot.id);
  await platform.harness.commit(async (tx) => {
    const doc = await tx.doc(AppThread, conversationIdOf(String(conversation.id)));
    doc.env = 'no-such-machine';
  }, BACKGROUND_CONTEXT);

  await assert.rejects(
    () => platform.harness.buildEnv(conversation.id, BACKGROUND_CONTEXT),
    (error: Error) => error.message.includes('未找到远程机器环境'),
  );
});

// ----------------------------------------------------------------------------- 10 并行 exec

test('同一条 SSH 上 10 个并行 exec：不串行、不报错（真 pi-env daemon，本机回环，不走 SSH）', async () => {
  const binary = localDaemon();
  if (!fs.existsSync(binary)) {
    // 平台没有对应 daemon 产物时跳过，而不是假装测过。
    return;
  }
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-parallel-'));
  const connection = new Connection({ command: [binary] });
  try {
    const env = new RemoteExecutionEnv({ connection, id: 'pi-env:local-daemon', cwd });
    const bash = createShellBashTool();
    const started = Date.now();
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, index) => {
        const { chunks, api } = fakeApi(env);
        return bash
          .execute({ command: `sleep 0.6; echo done-${index}`, timeout: 30 }, api, ctx)
          .then((result) => ({ index, result, text: chunks.join('').trim() }));
      }),
    );
    const elapsedMs = Date.now() - started;

    // 10 条各睡 0.6s：并行 ≈ 0.6s，串行 ≥ 6s。留足 CI 抖动余量，仍然只有串行的 1/3。
    assert.ok(elapsedMs < 3000, `10 个 exec 并行完成用了 ${elapsedMs}ms（串行会是 ≥6000ms）`);
    for (const entry of results) {
      assert.equal(entry.result.isError, undefined, `第 ${entry.index} 条报错了：${JSON.stringify(entry.result)}`);
      assert.ok(entry.text.includes(`done-${entry.index}`), `第 ${entry.index} 条拿到了自己的输出：${entry.text}`);
    }
  } finally {
    await connection.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// `app` 只是让 `server.ts` 的导入不是纯副作用；这里不发起任何 HTTP 请求。
test('测试不依赖 HTTP 服务（NO_SERVE）', () => {
  assert.ok(app);
});
