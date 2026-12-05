/**
 * 远程执行环境凭据：`bash` 把 Bot 的 vault 凭据随 SSH 连接注入会话绑定的那台机器，远程 spill 文件在**远端**脱敏。
 *
 * 只碰本文件的假 `ExecutionEnv` 与临时 `PI_BOT_DATA`：不开服务、不连 SSH、不碰本机 `fs` 上的远端路径。
 * 弹卡侧的远程机器校验在 `test/secrets.test.ts`（那里有完整 platform）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-remote-secret-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { ensureLayout } = await import('../src/config.js');
const { REDACTED_MARKER, setBotSecret } = await import('../src/domain/secrets.js');
const { createShellBashTool } = await import('../src/plugins/shell.js');
const { SecretRequests } = await import('../src/runtime/secret-requests.js');
const { AppThread } = await import('../src/domain/docs.js');

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

const ctx = { abortSignal: new AbortController().signal } as never;
const BOT_ID = 'vpsbot';
const SECRET_VALUE = 'RemoteVault_Secret_554433';
const SPILL_PATH = '/srv/app/bash-out.log';
const EIGHT_MIB = 8 * 1024 * 1024;

/** 一个能记账的假远程环境：`exec` 的 options 就是「到底注入了什么」的唯一证据。 */
function fakeRemoteEnv(
  options: {
    id?: string;
    spillPath?: string;
    content?: string;
    size?: number;
    kind?: string;
    fileInfoFails?: boolean;
    readFails?: boolean;
    writeFails?: boolean;
    renameFails?: boolean;
    removeFails?: boolean;
    abortOnExec?: AbortController;
    honorAbort?: boolean;
    /** exec 在 abort 之后再等这么久才返回（模拟 CANCEL 应答落在 1s～5s grace 内）。 */
    execDelayMsAfterAbort?: number;
    /** exec 最终以 aborted 拒绝，且不带 spillPath（grace 内无应答）。 */
    execRejectAborted?: boolean;
    /**
     * exec 直接抛带 spillPath 的 aborted（绕过 bash 的 full_output diagnostic）。
     * 用来锁「仅错误对象上有路径」的收割洞。
     */
    execThrowAbortedWithSpill?: boolean;
    /** 抛错时把路径挂在 fields.spillPath（RemoteError 形态）而不是顶层 spillPath。 */
    execSpillOnFields?: boolean;
  } = {},
) {
  const calls = {
    exec: [] as Array<{ command: string; options?: { env?: Record<string, string>; inheritEnv?: boolean } }>,
    fileInfo: [] as string[],
    readTextFile: [] as string[],
    writeFile: [] as Array<{ path: string; content: string }>,
    renameFile: [] as Array<{ from: string; to: string }>,
    remove: [] as string[],
    removeContexts: [] as Array<{ path: string; aborted: boolean }>,
  };
  const fileError = (target: string) => ({ ok: false as const, error: { code: 'unknown', message: 'remote failure', path: target } });
  const abortedError = (target: string) => ({ ok: false as const, error: { code: 'aborted', message: 'aborted', path: target } });
  const isAborted = (context: { abortSignal?: AbortSignal } | undefined) =>
    options.honorAbort === true && context?.abortSignal?.aborted === true;
  const env = {
    id: options.id ?? 'pi-env:dev-vps',
    cwd: '/srv/app',
    exec: async (command: string, execOptions?: { env?: Record<string, string>; inheritEnv?: boolean }) => {
      calls.exec.push({ command, options: execOptions });
      options.abortOnExec?.abort();
      const delayMs = options.execDelayMsAfterAbort ?? 0;
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      if (options.execThrowAbortedWithSpill) {
        const path = options.spillPath ?? SPILL_PATH;
        const err = new Error('aborted') as Error & {
          code?: string;
          spillPath?: string;
          fields?: { spillPath?: string };
        };
        err.code = 'aborted';
        if (options.execSpillOnFields) {
          err.fields = { spillPath: path };
        } else {
          err.spillPath = path;
        }
        throw err;
      }
      if (options.execRejectAborted) {
        return { ok: false as const, error: { code: 'aborted', message: 'aborted' } };
      }
      return { ok: true as const, value: { exitCode: 0, ...(options.spillPath ? { spillPath: options.spillPath } : {}) } };
    },
    fileInfo: async (target: string, context?: { abortSignal?: AbortSignal }) => {
      calls.fileInfo.push(target);
      if (isAborted(context)) return abortedError(target);
      if (options.fileInfoFails) return fileError(target);
      return {
        ok: true as const,
        value: { name: path.posix.basename(target), path: target, kind: options.kind ?? 'file', size: options.size ?? 128, mtimeMs: 1 },
      };
    },
    readTextFile: async (target: string, context?: { abortSignal?: AbortSignal }) => {
      calls.readTextFile.push(target);
      if (isAborted(context)) return abortedError(target);
      if (options.readFails) return fileError(target);
      return { ok: true as const, value: options.content ?? '' };
    },
    writeFile: async (target: string, content: string, context?: { abortSignal?: AbortSignal }) => {
      calls.writeFile.push({ path: target, content });
      if (isAborted(context)) return abortedError(target);
      if (options.writeFails) return fileError(target);
      return { ok: true as const, value: undefined };
    },
    renameFile: async (sourcePath: string, destinationPath: string, context?: { abortSignal?: AbortSignal }) => {
      calls.renameFile.push({ from: sourcePath, to: destinationPath });
      if (isAborted(context)) return abortedError(sourcePath);
      if (options.renameFails) return fileError(sourcePath);
      return { ok: true as const, value: undefined };
    },
    remove: async (target: string, _options?: unknown, context?: { abortSignal?: AbortSignal }) => {
      calls.remove.push(target);
      calls.removeContexts.push({ path: target, aborted: context?.abortSignal?.aborted === true });
      if (isAborted(context)) return abortedError(target);
      if (options.removeFails) return fileError(target);
      return { ok: true as const, value: undefined };
    },
  };
  return { env, calls };
}

function apiFor(
  env: unknown,
  conversationId = 424242,
  snapshot?: (doc: unknown, id: unknown, context: unknown) => Promise<unknown>,
) {
  const chunks: string[] = [];
  const diagnostics: Array<Record<string, unknown>> = [];
  return {
    chunks,
    diagnostics,
    api: {
      conversationId,
      env,
      outputWindow: undefined,
      output: (chunk: string) => chunks.push(chunk),
      retainedOutput: () => ({ text: chunks.join(''), truncated: false }),
      diagnostic: (diag: Record<string, unknown>) => diagnostics.push(diag),
      ...(snapshot ? { snapshot } : {}),
    } as never,
  };
}

/** 只回答「这个 Bot 的默认执行环境是 dev-vps」，不构造 DomainStore。 */
const services = {
  botIdOf: () => BOT_ID,
  store: { getBot: () => ({ id: BOT_ID, defaultEnv: 'dev-vps' }) },
} as never;

/** 默认执行环境和会话 snapshot 故意不一致，用来证明走的是哪一条路径。 */
function servicesWithDefault(defaultEnv: string) {
  return {
    botIdOf: () => BOT_ID,
    store: { getBot: () => ({ id: BOT_ID, defaultEnv }) },
  } as never;
}

ensureLayout();
setBotSecret({ botId: BOT_ID, name: 'REMOTE_TOKEN', value: SECRET_VALUE });

test('远程会话绑定 dev-vps：凭据随 exec 的 env 下发，inheritEnv 不被关掉', async () => {
  const { env, calls } = fakeRemoteEnv();
  const bash = createShellBashTool(services);
  const { api } = apiFor(env);

  const result = await bash.execute({ command: 'echo "$REMOTE_TOKEN" | wc -c' }, api, ctx);

  assert.equal(result.isError, undefined);
  assert.equal(calls.exec.length, 1, '命令应该落在那台远程机器上');
  assert.equal(calls.exec[0]?.command, 'echo "$REMOTE_TOKEN" | wc -c');
  assert.equal(calls.exec[0]?.options?.env?.REMOTE_TOKEN, SECRET_VALUE, '远程 bash 必须收到该 Bot 的凭据');
  assert.ok(!calls.exec[0]?.command.includes(SECRET_VALUE), '凭据不能拼进命令串（会进远端 ps / history）');
  assert.notEqual(calls.exec[0]?.options?.inheritEnv, false, '远端默认继承环境（inheritEnv 不能被关掉）');
  // 远程 spill 相关操作不该在没 spill 时发生
  assert.deepEqual(calls.fileInfo, []);
  assert.deepEqual(calls.remove, []);
});

test('本机会话行为不变：node:local 仍然注入，且不走远程 spill 路径', async () => {
  const { env, calls } = fakeRemoteEnv({ id: 'node:local' });
  // 本机会话：Bot 没有 defaultEnv，会话 env 缺省 → local
  const localServices = { botIdOf: () => BOT_ID, store: { getBot: () => ({ id: BOT_ID }) } } as never;
  const bash = createShellBashTool(localServices);
  const { api } = apiFor(env);

  await bash.execute({ command: 'echo hi', timeout: 5 }, api, ctx);

  assert.equal(calls.exec[0]?.options?.env?.REMOTE_TOKEN, SECRET_VALUE, '本机会话仍然注入 Bot 凭据');
  assert.deepEqual(calls.readTextFile, [], '本机 spill 不由远端读写');
});

test('远程 spill 文件在远端脱敏：writeFile(tmp)+renameFile 原子写回 [REDACTED]，不把路径交给本机 fs', async () => {
  const { env, calls } = fakeRemoteEnv({ spillPath: SPILL_PATH, content: `before\n${SECRET_VALUE}\nafter\n` });
  const bash = createShellBashTool(services);
  const { api } = apiFor(env);

  const result = (await bash.execute({ command: 'cat big.log', timeout: 5 }, api, ctx)) as {
    structuredOutput?: { fullOutputPath?: string };
  };

  assert.equal(fs.existsSync(SPILL_PATH), false, '远端路径不能被当成同名的本机路径');
  assert.deepEqual(calls.fileInfo, [SPILL_PATH]);
  assert.deepEqual(calls.readTextFile, [SPILL_PATH]);
  assert.equal(calls.writeFile.length, 1, '脱敏后先写到临时文件');
  const tmp = calls.writeFile[0]?.path ?? '';
  assert.ok(tmp.startsWith(`${SPILL_PATH}.redact.`), '临时文件名挂在 spill 旁');
  assert.ok(tmp.endsWith('.tmp'), '临时文件以 .tmp 结尾');
  assert.ok(calls.writeFile[0]?.content.includes(REDACTED_MARKER), '写回内容要带脱敏标记');
  assert.ok(!calls.writeFile[0]?.content.includes(SECRET_VALUE), '写回内容不能有明文');
  assert.deepEqual(calls.renameFile, [{ from: tmp, to: SPILL_PATH }], 'rename 覆盖原 spill');
  assert.deepEqual(calls.remove, [], '脱敏成功就不删文件');
  assert.equal(result.structuredOutput?.fullOutputPath, SPILL_PATH, '脱敏成功时路径照常给出');
});

test('远程 spill 读取失败 / 超大 / 非普通文件 / 写入失败 / rename 失败：逐个 remove 并隐藏 fullOutputPath', async () => {
  const cases = [
    { name: 'readTextFile 失败', options: { content: SECRET_VALUE, readFails: true }, expectRemoveTemp: false },
    { name: '超过 8 MiB', options: { content: SECRET_VALUE, size: EIGHT_MIB + 1 }, expectRemoveTemp: false },
    { name: '不是普通文件', options: { content: SECRET_VALUE, kind: 'symlink' }, expectRemoveTemp: false },
    { name: 'writeFile 失败', options: { content: SECRET_VALUE, writeFails: true }, expectRemoveTemp: false },
    { name: 'renameFile 失败', options: { content: SECRET_VALUE, renameFails: true }, expectRemoveTemp: true },
    { name: 'fileInfo 失败', options: { content: SECRET_VALUE, fileInfoFails: true }, expectRemoveTemp: false },
  ];
  for (const item of cases) {
    const { env, calls } = fakeRemoteEnv({ spillPath: SPILL_PATH, ...item.options });
    const bash = createShellBashTool(services);
    const { api } = apiFor(env);

    const result = (await bash.execute({ command: 'cat big.log', timeout: 5 }, api, ctx)) as {
      structuredOutput?: { fullOutputPath?: string };
    };

    if (item.expectRemoveTemp) {
      assert.equal(calls.writeFile.length, 1, `${item.name}：应已写出临时文件`);
      const tmp = calls.writeFile[0]?.path ?? '';
      assert.deepEqual(calls.renameFile, [{ from: tmp, to: SPILL_PATH }], `${item.name}：应尝试 rename`);
      assert.deepEqual(calls.remove, [tmp, SPILL_PATH], `${item.name}：先清临时文件再删 spill`);
    } else {
      assert.deepEqual(calls.remove, [SPILL_PATH], `${item.name}：必须删掉远端 spill 文件`);
    }
    assert.equal(result.structuredOutput?.fullOutputPath, undefined, `${item.name}：必须隐藏远端路径`);
    assert.equal(fs.existsSync(SPILL_PATH), false, `${item.name}：本机同名路径不能被触碰`);
  }
});

test('执行环境与会话绑定的机器不一致：fail closed，一份凭据也不下发', async () => {
  const { env, calls } = fakeRemoteEnv({ id: 'pi-env:other-machine' });
  const bash = createShellBashTool(services);
  const { api } = apiFor(env);

  await bash.execute({ command: 'echo hi', timeout: 5 }, api, ctx);

  assert.equal(calls.exec.length, 1);
  assert.deepEqual(calls.exec[0]?.options?.env ?? {}, {}, 'env id 不匹配时不能注入');
});

test('任务 / 分身 / 定时任务会话仍然拒绝弹卡（回归）', async () => {
  const sr = new SecretRequests({
    db: {} as never,
    store: { getBot: () => ({ id: BOT_ID }) } as never,
    events: {} as never,
    harness: () => {
      throw new Error('拒绝路径不应碰 harness');
    },
  });

  const base = { botId: BOT_ID, conversationId: '1', name: 'REMOTE_TOKEN', label: 'x', reason: 'y', envId: 'dev-vps' };
  const assignment = await sr.requestSecret({ ...base, taskId: 'tmx9ts9rr46b' });
  const subagent = await sr.requestSecret({ ...base, threadKind: 'task', taskId: 'sa123456' });
  const routine = await sr.requestSecret({ ...base, taskId: 'sched:run-1' });
  const taskThread = await sr.requestSecret({ ...base, threadKind: 'task' });

  for (const [name, rejected] of Object.entries({ assignment, subagent, routine, taskThread })) {
    assert.equal(rejected.ok, false, `${name} 必须被拒`);
  }
});

test('中止后远端 spill 仍用独立 context 清理：只删不读，清理失败只告警不泄漏路径', async () => {
  for (const removeFails of [false, true]) {
    const ctrl = new AbortController();
    const { env, calls } = fakeRemoteEnv({
      spillPath: SPILL_PATH,
      content: SECRET_VALUE,
      abortOnExec: ctrl,
      honorAbort: true,
      removeFails,
    });
    const bash = createShellBashTool(services);
    const { api, diagnostics } = apiFor(env);

    const result = (await bash.execute({ command: 'cat big.log', timeout: 5 }, api, {
      abortSignal: ctrl.signal,
    } as never)) as { structuredOutput?: { fullOutputPath?: string } };

    assert.deepEqual(calls.fileInfo, [], '中止后只删不读');
    assert.deepEqual(calls.readTextFile, [], '中止后不再读远端文件');
    assert.deepEqual(calls.writeFile, [], '中止后不再写回远端文件');
    assert.deepEqual(calls.renameFile, [], '中止后不 rename');
    assert.equal(calls.removeContexts.length, 1, '必须尝试删除远端 spill');
    assert.equal(calls.removeContexts[0]?.aborted, false, 'remove 必须拿到未中止的独立 context');
    assert.equal(result.structuredOutput?.fullOutputPath, undefined, '失败时路径必须隐藏');
    const warning = diagnostics.find((diag) => diag.code === 'remote_spill_cleanup_failed');
    assert.equal(Boolean(warning), removeFails, '只有 remove 失败才需要告警');
    if (warning) assert.ok(!JSON.stringify(warning).includes(SPILL_PATH), '告警不能带远端路径');
  }
});


test('pi-env patch：connection.js 的 ABORT_GRACE_MS 必须是 5000（M1）', () => {
  const source = fs.readFileSync(
    path.join(process.cwd(), 'node_modules/@earendil-works/pi-env/dist/connection.js'),
    'utf8',
  );
  assert.match(source, /\bABORT_GRACE_MS\s*=\s*5000\b/, 'ABORT_GRACE_MS 必须为 5000，防止 patch 回退到 1000');
  assert.doesNotMatch(source, /\bABORT_GRACE_MS\s*=\s*1000\b/, '不得残留 1000');
});

test('CANCEL 应答在 1s～5s grace 内带着 spillPath 回来：仍走远端脱敏/删除，不扫目录', async () => {
  const ctrl = new AbortController();
  const { env, calls } = fakeRemoteEnv({
    spillPath: SPILL_PATH,
    content: `before\n${SECRET_VALUE}\nafter\n`,
    abortOnExec: ctrl,
    honorAbort: true,
    // 旧 grace 是 1000ms；落在中间证明放大窗口后仍能处理晚到的 spill。
    execDelayMsAfterAbort: 1500,
  });
  const bash = createShellBashTool(services);
  const { api } = apiFor(env);
  const started = Date.now();
  await bash.execute({ command: 'cat big.log', timeout: 30 }, api, { abortSignal: ctrl.signal } as never);
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 1400, `应真正等到晚到的 CANCEL 应答（elapsed=${elapsed}）`);
  assert.ok(elapsed < 5000, `不应拖到整段 grace（elapsed=${elapsed}）`);
  assert.equal(calls.removeContexts.length >= 1, true, '必须删除远端 spill');
  assert.ok(
    calls.remove.includes(SPILL_PATH) || calls.renameFile.some((item) => item.to === SPILL_PATH),
    '只碰已知 spillPath：脱敏写回或删除',
  );
  assert.equal(
    calls.remove.every((target) => target === SPILL_PATH || target.startsWith(`${SPILL_PATH}.redact.`)),
    true,
    '禁止目录扫描删除：remove 只能是 spill 本身或其临时文件',
  );
  assert.deepEqual(
    calls.remove.filter((target) => target === '/srv/app' || target.endsWith('/')),
    [],
    '不得删除父目录',
  );
});


test('aborted 仅 error.spillPath 带路径（无 diagnostic / 无成功 structured）：仍脱敏删除且不泄漏', async () => {
  for (const onFields of [false, true]) {
    const ctrl = new AbortController();
    const { env, calls } = fakeRemoteEnv({
      spillPath: SPILL_PATH,
      content: `before\n${SECRET_VALUE}\nafter\n`,
      abortOnExec: ctrl,
      honorAbort: true,
      execThrowAbortedWithSpill: true,
      execSpillOnFields: onFields,
    });
    const bash = createShellBashTool(services);
    const { api, diagnostics } = apiFor(env);

    const thrown = await bash
      .execute({ command: 'cat big.log', timeout: 5 }, api, { abortSignal: ctrl.signal } as never)
      .then(
        () => null,
        (error: unknown) => error,
      );
    assert.ok(thrown, `必须抛错（onFields=${onFields}）`);
    assert.equal(
      diagnostics.some((diag) => diag.code === 'full_output'),
      false,
      '本洞不得依赖 full_output diagnostic',
    );
    assert.ok(
      calls.remove.includes(SPILL_PATH) || calls.renameFile.some((item) => item.to === SPILL_PATH),
      `必须删除/脱敏已知 spillPath（onFields=${onFields}）`,
    );
    assert.equal(
      calls.remove.every((target) => target === SPILL_PATH || target.startsWith(`${SPILL_PATH}.redact.`)),
      true,
      '禁止目录扫描删除',
    );
    const dump = JSON.stringify(thrown);
    assert.equal(dump.includes(SPILL_PATH), false, `抛出物不得含原路径（onFields=${onFields}）：${dump}`);
    if (thrown instanceof Error) {
      assert.equal('spillPath' in thrown, false, '重建后不得保留 spillPath 字段');
      assert.equal('fields' in thrown && (thrown as { fields?: unknown }).fields != null, false, '不得保留 fields.spillPath');
      assert.equal(thrown.message.includes(SPILL_PATH), false, 'message 不得含原路径');
    }
  }
});

test('grace 内仍无 CANCEL 应答：exec 以 aborted 结束，不扫目录删除', async () => {
  const ctrl = new AbortController();
  const { env, calls } = fakeRemoteEnv({
    abortOnExec: ctrl,
    honorAbort: true,
    execDelayMsAfterAbort: 20,
    execRejectAborted: true,
  });
  const bash = createShellBashTool(services);
  const { api } = apiFor(env);
  await assert.rejects(
    () => bash.execute({ command: 'sleep 30', timeout: 60 }, api, { abortSignal: ctrl.signal } as never),
    (error: unknown) => {
      if (error instanceof Error) return /abort/i.test(error.message);
      if (error && typeof error === 'object') {
        const record = error as { code?: unknown; message?: unknown };
        return record.code === 'aborted' || /abort/i.test(String(record.message ?? ''));
      }
      return false;
    },
  );
  assert.deepEqual(calls.remove, [], '没有 spillPath 时不得凭空删文件');
  assert.deepEqual(calls.fileInfo, [], '无 spill 不得探测远端文件');
  assert.deepEqual(calls.readTextFile, [], '无 spill 不得读远端文件');
});

test('远端 spill 路径即使在本机真实存在，也绝不碰本机文件', async () => {
  const sentinel = path.join(os.tmpdir(), `pi-remote-spill-sentinel-${process.pid}-${Date.now()}.log`);
  const original = `keep ${SECRET_VALUE}\n`;
  fs.writeFileSync(sentinel, original);
  try {
    const { env, calls } = fakeRemoteEnv({ spillPath: sentinel, content: `before ${SECRET_VALUE} after` });
    const bash = createShellBashTool(services);
    const { api } = apiFor(env);

    await bash.execute({ command: 'cat big.log', timeout: 5 }, api, ctx);

    assert.deepEqual(calls.fileInfo, [sentinel]);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), original, '本机同名文件不能被读 / 写 / 删');
  } finally {
    fs.rmSync(sentinel, { force: true });
  }
});

test('主路径：snapshot 里的会话 env 决定注入，store 的 defaultEnv 对不上也不能挡', async () => {
  // 没有 snapshot 时会退回 defaultEnv。这里 defaultEnv 是另一台机器，退回路径一份凭据也不会注入。
  const { env, calls } = fakeRemoteEnv();
  const bash = createShellBashTool(servicesWithDefault('other-machine'));
  let sawDoc = false;
  const { api } = apiFor(env, 424242, async (doc, id) => {
    sawDoc = doc === AppThread && id === 424242;
    return { botId: BOT_ID, env: 'dev-vps' };
  });

  await bash.execute({ command: 'echo hi', timeout: 5 }, api, ctx);

  assert.equal(sawDoc, true, '主路径必须读 AppThread');
  assert.equal(calls.exec[0]?.options?.env?.REMOTE_TOKEN, SECRET_VALUE, '会话 env 匹配执行环境时要注入');
});

test('主路径 fail closed：snapshot 的 env 与执行环境不一致就不注入，即使 defaultEnv 对得上', async () => {
  // 退回路径会注入（defaultEnv 就是 dev-vps）。主路径必须听 snapshot，不能听 store。
  const { env, calls } = fakeRemoteEnv();
  const bash = createShellBashTool(services);
  const { api } = apiFor(env, 424242, async () => ({ botId: BOT_ID, env: 'other-machine' }));

  await bash.execute({ command: 'echo hi', timeout: 5 }, api, ctx);

  assert.equal(calls.exec.length, 1);
  assert.deepEqual(calls.exec[0]?.options?.env ?? {}, {}, 'snapshot 对不上时不能注入');
});

test('主路径 fail closed：snapshot 抛错时不退回 defaultEnv', async () => {
  const { env, calls } = fakeRemoteEnv();
  const bash = createShellBashTool(services);
  const { api } = apiFor(env, 424242, async () => {
    throw new Error('thread snapshot failed');
  });

  await bash.execute({ command: 'echo hi', timeout: 5 }, api, ctx);

  assert.equal(calls.exec.length, 1);
  assert.deepEqual(calls.exec[0]?.options?.env ?? {}, {}, '读不到会话时必须 fail closed');
});
