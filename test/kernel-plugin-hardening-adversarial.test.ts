/**
 * 对抗性验证：内核插件写门禁（per-plugin 锁契约）与 applyDraft / rollback 失败回滚边界。
 *
 * 设计原则：
 * - 用插件 entry 里的可控 deferred（globalThis 探针）+ creator.backupLiveDirectory gate 精确停在临界区，
 *   不靠长固定 sleep 碰运气；每一步都有超时兜底（within），超时即判「疑似死锁/挂起」。
 * - 用真实临时 DB（PluginKernel 的 KernelPluginsDb）与原始 SQL 行断言，不只查内存缓存。
 * - 断言尽量打在旧实现（未加固 master）真会失败的地方，避免「怎么写都绿」的假测试。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach } from 'node:test';
import { Hono } from 'hono';
import type { NpmInstallRunner } from '../src/kernel/creator/deps.js';
import { KernelPluginCreatorService, PluginKernel } from '../src/kernel/index.js';
import { registerKernelPlugins } from '../src/routes/kernel-plugins.js';
import { createZip, readZip } from '../src/util/zip.js';

const PROBE_KEY = '__piBotKernelHardeningAdversarialProbe';
const tempDirs: string[] = [];

interface ApplyEvent {
  id: string;
  version: string;
}

interface AdvProbe {
  applies: ApplyEvent[];
  disposes?: ApplyEvent[];
  onApply?: (id: string, version: string) => Promise<void> | void;
  onDispose?: (id: string, version: string) => void;
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: (reason?: unknown) => void;
}

interface AdvEnv {
  root: string;
  pluginsDir: string;
  draftsDir: string;
  backupsDir: string;
  trashDir: string;
  kernel: PluginKernel;
  creator: KernelPluginCreatorService;
  app: Hono;
}

interface RawRegistryRow {
  plugin_id: string;
  enabled: number;
  scope_json: string;
  config_json: string;
  installed_at: number;
  updated_at: number;
}

interface RawBotConfigRow {
  plugin_id: string;
  bot_id: string;
  config_json: string;
}

function makeDeferred(): Deferred {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = () => res();
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 给 Promise 加超时兜底：超时抛错（用于判死锁），并保证迟到的 rejection 不会变成 unhandledRejection。 */
async function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  promise.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} 未在 ${ms}ms 内完成（疑似死锁或挂起）`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 在 ms 观察窗内是否有任一 Promise 已经 settle（用于确认并发入口在临界区内确实被阻塞）。 */
async function anySettledWithin(promises: Array<Promise<unknown>>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const racers = promises.map((p) => p.then(() => 'settled' as const, () => 'settled' as const));
    const outcome = await Promise.race([
      Promise.race(racers),
      new Promise<'blocked'>((resolve) => {
        timer = setTimeout(() => resolve('blocked'), ms);
      }),
    ]);
    return outcome === 'settled';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(baseDir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(baseDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function setProbe(probe: AdvProbe): void {
  (globalThis as Record<string, unknown>)[PROBE_KEY] = probe;
}

/** 生成插件 entry：apply 时通过 globalThis 探针上报 (id, version)，便于断言加载顺序/版本。 */
function entrySource(id: string, version: string): string {
  return [
    'export default {',
    '  async apply() {',
    `    const probe = globalThis[${JSON.stringify(PROBE_KEY)}];`,
    '    if (!probe) return;',
    '    if (typeof probe.onApply === "function") {',
    `      await probe.onApply(${JSON.stringify(id)}, ${JSON.stringify(version)});`,
    '    }',
    '    if (typeof probe.onDispose === "function") {',
    `      return () => probe.onDispose(${JSON.stringify(id)}, ${JSON.stringify(version)});`,
    '    }',
    '    return;',
    '  },',
    '};',
    '',
  ].join('\n');
}

function baseFiles(id: string, version: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    'plugin.json': JSON.stringify({
      id,
      name: `Adv ${id}`,
      version,
      description: `adversarial fixture ${id} ${version}`,
      entry: 'index.ts',
    }),
    'index.ts': entrySource(id, version),
    ...extra,
  };
}

function makeEnv(options: { runNpm?: NpmInstallRunner; loadTimeoutMs?: number } = {}): AdvEnv {
  const root = makeTempDir('pi-bot-kph-adv-');
  const pluginsDir = path.join(root, 'plugins');
  const draftsDir = path.join(root, 'drafts');
  const backupsDir = path.join(root, 'backups');
  const trashDir = path.join(root, 'trash');
  fs.mkdirSync(pluginsDir, { recursive: true });
  let tick = Date.UTC(2026, 11, 27, 8, 0, 0);
  const kernel = new PluginKernel({
    pluginsDir,
    dataDir: path.join(root, 'data'),
    dbFile: path.join(root, 'kernel-plugins.db'),
    loadTimeoutMs: options.loadTimeoutMs ?? 20_000,
    disposeTimeoutMs: 1500,
  });
  const creator = new KernelPluginCreatorService({
    kernel,
    pluginsDir,
    draftsDir,
    backupsDir,
    trashDir,
    now: () => (tick += 1000),
    ...(options.runNpm ? { runNpm: options.runNpm } : {}),
  });
  const app = new Hono();
  registerKernelPlugins(app, { kernel, kernelCreator: creator });
  return { root, pluginsDir, draftsDir, backupsDir, trashDir, kernel, creator, app };
}

async function publish(
  creator: KernelPluginCreatorService,
  id: string,
  version: string,
  extra: Record<string, string> = {},
): Promise<void> {
  const saved = await creator.saveDraft({ id, files: baseFiles(id, version, extra), replaceAll: true });
  assert.equal(saved.ok, true, `saveDraft ${id}@${version} 失败: ${saved.errors.join('; ')}`);
  const applied = await creator.applyDraft({ id });
  assert.equal(applied.ok, true, `applyDraft ${id}@${version} 失败: ${(applied.errors ?? []).join('; ')}`);
}

function rawRegistryRow(kernel: PluginKernel, id: string): RawRegistryRow | undefined {
  const rows = kernel.db.db
    .prepare('SELECT plugin_id, enabled, scope_json, config_json, installed_at, updated_at FROM kernel_plugin_registry WHERE plugin_id = ?')
    .all(id) as unknown as RawRegistryRow[];
  return rows[0];
}

function rawBotConfigRows(kernel: PluginKernel, id: string): RawBotConfigRow[] {
  return kernel.db.db
    .prepare('SELECT plugin_id, bot_id, config_json FROM kernel_plugin_bot_config WHERE plugin_id = ? ORDER BY bot_id ASC')
    .all(id) as unknown as RawBotConfigRow[];
}

type AsyncMethod = (...args: unknown[]) => Promise<unknown>;

/** 收集对象自身与原型链上名字以 prefix 开头的方法名（覆盖公开方法与 *Unlocked/*Internal 变体）。 */
function collectMethodNames(target: object, prefix: string): string[] {
  const names = new Set<string>();
  let cursor: object | null = target;
  while (cursor && cursor !== Object.prototype) {
    for (const name of Object.getOwnPropertyNames(cursor)) {
      if (name.startsWith(prefix) && typeof (target as Record<string, unknown>)[name] === 'function') {
        names.add(name);
      }
    }
    cursor = Object.getPrototypeOf(cursor) as object | null;
  }
  return [...names];
}

/**
 * 给 kernel 上所有以 prefix 开头的方法套一层外壳：
 * - 只有最外层调用走 handler（内部 this.xxx() 的嵌套委托直接放行到原方法），
 *   这样无论公开方法内部再委托给 *Unlocked 变体、还是 creator 直接调 *Unlocked 变体，都只触发一次。
 */
function patchKernelMethods(
  kernel: PluginKernel,
  prefix: string,
  handler: (real: AsyncMethod, args: unknown[], state: { count: number }) => Promise<unknown>,
): () => void {
  const record = kernel as unknown as Record<string, unknown>;
  const names = collectMethodNames(kernel, prefix);
  assert.ok(names.length > 0, `未找到前缀为 ${prefix} 的 kernel 方法，无法注入故障`);
  const originals = new Map<string, { own: boolean; value: unknown }>();
  const state = { count: 0 };
  let depth = 0;
  for (const name of names) {
    const own = Object.prototype.hasOwnProperty.call(kernel, name);
    const original = record[name] as AsyncMethod;
    originals.set(name, { own, value: original });
    const real = original.bind(kernel) as AsyncMethod;
    record[name] = async (...args: unknown[]): Promise<unknown> => {
      if (depth > 0) return await real(...args);
      depth += 1;
      try {
        return await handler(real, args, state);
      } finally {
        depth -= 1;
      }
    };
  }
  return () => {
    for (const [name, entry] of originals) {
      if (entry.own) record[name] = entry.value;
      else delete record[name];
    }
  };
}

/** 在 creator.backupLiveDirectory（swap 期间、creator 锁内）前面插一个可控 gate。 */
function gateCreatorBackup(creator: KernelPluginCreatorService, before: () => Promise<void>): () => void {
  const record = creator as unknown as Record<string, unknown>;
  const protoNames = Object.getOwnPropertyNames(Object.getPrototypeOf(creator) as object);
  const candidates = ['backupLiveDirectory', ...protoNames.filter((n) => /backup/i.test(n))];
  const name = candidates.find((n) => typeof record[n] === 'function');
  assert.ok(name, '未找到 creator.backupLiveDirectory 方法，无法注入临界区 gate');
  const original = record[name] as (...args: unknown[]) => unknown;
  record[name] = async (...args: unknown[]): Promise<unknown> => {
    await before();
    return await original.apply(creator, args);
  };
  return () => {
    delete record[name];
  };
}

function listTempLeftovers(pluginsDir: string): string[] {
  return fs.readdirSync(pluginsDir).filter((n) => n.startsWith('.'));
}

afterEach(() => {
  delete (globalThis as Record<string, unknown>)[PROBE_KEY];
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

// ── 场景 1：同 id 并发多入口互斥 + 不死锁 ────────────────────────────────────────────

test('对抗1: 同 id 的 applyDraft 与 host/路由并发入口互斥且不死锁', { timeout: 90_000 }, async (t) => {
  const env = makeEnv();
  let release: (() => void) | undefined;
  t.after(async () => {
    release?.();
    await within(env.kernel.stop(), 5000, 'kernel.stop').catch(() => undefined);
  });
  await env.kernel.start();
  const id = 'adv-mutex-one';
  await publish(env.creator, id, '1.0.0');
  assert.equal(env.kernel.getPlugin(id)?.status, 'active');

  const probe: AdvProbe = { applies: [], onApply: (pid, version) => { probe.applies.push({ id: pid, version }); } };
  setProbe(probe);
  const savedV2 = await env.creator.saveDraft({ id, files: baseFiles(id, '2.0.0'), replaceAll: true });
  assert.equal(savedV2.ok, true, savedV2.errors.join('; '));

  const gate = makeDeferred();
  const entered = makeDeferred();
  release = gate.resolve;
  const restoreBackupGate = gateCreatorBackup(env.creator, async () => {
    entered.resolve();
    await gate.promise;
  });

  let earlySettled = false;
  const applyPromise = env.creator.applyDraft({ id, config: { tier: 'v2' } });
  applyPromise.catch(() => undefined);
  try {
    await within(entered.promise, 10_000, 'applyDraft 进入 backup 临界区');
    const mark = probe.applies.length;

    const reloadPromise = env.kernel.reloadPlugin(id);
    const statePromise = env.kernel.updatePluginState(id, { config: { concurrent: true } });
    const routeReloadPromise = Promise.resolve(
      env.app.request(`http://127.0.0.1:3210/api/kernel-plugins/${id}/reload`, { method: 'POST' }),
    );
    const routeStatePromise = Promise.resolve(
      env.app.request(`http://127.0.0.1:3210/api/kernel-plugins/${id}/state`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ config: { route: 'r1' } }),
      }),
    );
    for (const p of [reloadPromise, statePromise, routeReloadPromise, routeStatePromise]) p.catch(() => undefined);

    // applyDraft 仍卡在临界区（creator 持锁）时，并发入口不应抢先完成（旧实现会立刻跑完）。
    earlySettled = await anySettledWithin(
      [reloadPromise, statePromise, routeReloadPromise, routeStatePromise],
      800,
    );

    restoreBackupGate();
    gate.resolve();

    const [applied, reloaded, updated, routeReload, routeState] = await within(
      Promise.all([applyPromise, reloadPromise, statePromise, routeReloadPromise, routeStatePromise]),
      15_000,
      '同 id 并发入口全部完成',
    );

    assert.equal(earlySettled, false, 'applyDraft 临界区内并发 reload/state 抢先完成 → 同 id 入口未与 creator 互斥');
    assert.equal(applied.ok, true, (applied.errors ?? []).join('; '));
    assert.equal(reloaded?.version, '2.0.0');
    assert.equal(updated?.config.concurrent, true);
    assert.equal(routeReload.status, 200);
    assert.equal(routeState.status, 200);
    const routeStateJson = (await routeState.json()) as { ok?: boolean };
    assert.equal(routeStateJson.ok, true);

    const strayOldVersion = probe.applies.slice(mark).filter((e) => e.version === '1.0.0');
    assert.deepEqual(
      strayOldVersion,
      [],
      'applyDraft 持锁期间并发 reload 加载到了旧版 v1 → creator 与 host 未共用同一把按插件锁',
    );
  } finally {
    restoreBackupGate();
    gate.resolve();
  }

  const finalView = env.kernel.getPlugin(id);
  assert.equal(finalView?.version, '2.0.0');
  assert.equal(finalView?.status, 'active');
  assert.equal(finalView?.config.tier, 'v2');
  assert.equal(finalView?.config.concurrent, true);
  assert.equal(finalView?.config.route, 'r1');
  assert.equal(JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'plugin.json'), 'utf8')).version, '2.0.0');
  assert.deepEqual(listTempLeftovers(env.pluginsDir), []);
});

// ── 场景 2：creator 锁内调用 host 不自死锁（含 installDeps） ─────────────────────────

test('对抗2: creator applyDraft / rollback / installDeps 持锁内不重入自死锁', { timeout: 90_000 }, async (t) => {
  const runNpm: NpmInstallRunner = async ({ cwd }) => {
    writeFiles(path.join(cwd, 'node_modules', 'adv-dep'), {
      'package.json': JSON.stringify({ name: 'adv-dep', version: '2.0.0' }),
      'index.js': 'module.exports = { v: 2 };',
    });
    fs.writeFileSync(path.join(cwd, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }));
    return { code: 0, output: 'stub npm install ok' };
  };
  const env = makeEnv({ runNpm });
  t.after(async () => {
    await within(env.kernel.stop(), 5000, 'kernel.stop').catch(() => undefined);
  });
  await env.kernel.start();

  const id = 'adv-no-reenter';
  const saved1 = await env.creator.saveDraft({ id, files: baseFiles(id, '1.0.0'), replaceAll: true });
  assert.equal(saved1.ok, true, saved1.errors.join('; '));
  const applied1 = await within(env.creator.applyDraft({ id }), 10_000, 'applyDraft(1.0.0) 持锁内不得自死锁');
  assert.equal(applied1.ok, true, (applied1.errors ?? []).join('; '));

  const saved2 = await env.creator.saveDraft({ id, files: baseFiles(id, '2.0.0'), replaceAll: true });
  assert.equal(saved2.ok, true, saved2.errors.join('; '));
  const applied2 = await within(env.creator.applyDraft({ id }), 10_000, 'applyDraft(2.0.0) 覆写不得自死锁');
  assert.equal(applied2.ok, true, (applied2.errors ?? []).join('; '));

  const rolled = await within(env.creator.rollback(id), 10_000, 'rollback 持锁内不得自死锁');
  assert.equal(rolled.ok, true, rolled.error);
  assert.equal(env.kernel.getPlugin(id)?.version, '1.0.0');
  assert.equal(env.kernel.getPlugin(id)?.status, 'active');

  // installDeps：持锁后必须调 host *Unlocked 版 reload，否则同 id 重入自锁。
  const id2 = 'adv-install-deps';
  writeFiles(path.join(env.pluginsDir, id2), {
    'plugin.json': JSON.stringify({ id: id2, name: 'Adv Deps', version: '1.0.0', description: 'deps fixture', entry: 'index.ts' }),
    'package.json': JSON.stringify({ name: id2, private: true, dependencies: { 'adv-dep': '1.0.0' } }),
    'index.ts': entrySource(id2, '1.0.0'),
    'node_modules/adv-dep/package.json': JSON.stringify({ name: 'adv-dep', version: '1.0.0' }),
    'node_modules/adv-dep/index.js': 'module.exports = { v: 1 };',
  });
  await env.kernel.presetPluginState(id2, { enabled: true });
  await env.kernel.reloadPlugin(id2);
  assert.equal(env.kernel.getPlugin(id2)?.status, 'active');

  const installed = await within(env.creator.installDeps(id2), 20_000, 'installDeps 持锁内不得自死锁');
  assert.equal(installed.ok, true, installed.error);
  assert.equal(env.kernel.getPlugin(id2)?.status, 'active');
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id2, 'node_modules/adv-dep/package.json'), 'utf8')).version,
    '2.0.0',
  );
  assert.deepEqual(listTempLeftovers(env.pluginsDir), []);
});

// ── 场景 3：全量 reload() 与单插件写入口并发交错（不死锁 + 逐 id 互斥 + 探针计数） ─────
// 按协调者 #29/#33 裁决：opChain 保持全局范围（跨 id 走有界等待，不是缺陷）；此处验证
// gate 在 reload() 第一个 id 的 apply 时：applyDraft(A) 排队等 per-plugin 锁不与 reload 交错、
// reloadPlugin(B) 走有界等待；放行后全部完成，最终 registry/getPlugin 一致，探针 dispose+load 次数正确。

test('对抗3: 全量 kernel.reload() 与 applyDraft(A)/reloadPlugin(B) 并发逐 id 互斥、不死锁、dispose/load 次数正确', { timeout: 90_000 }, async (t) => {
  const env = makeEnv();
  let release: (() => void) | undefined;
  t.after(async () => {
    release?.();
    await within(env.kernel.stop(), 5000, 'kernel.stop').catch(() => undefined);
  });
  const probe: AdvProbe = { applies: [], disposes: [] };
  probe.onDispose = (id, version) => {
    probe.disposes?.push({ id, version });
  };
  setProbe(probe);
  await env.kernel.start();
  await publish(env.creator, 'adv-a', '1.0.0');
  await publish(env.creator, 'adv-b', '1.0.0');
  assert.equal(env.kernel.getPlugin('adv-a')?.status, 'active');
  assert.equal(env.kernel.getPlugin('adv-b')?.status, 'active');

  const saved = await env.creator.saveDraft({ id: 'adv-a', files: baseFiles('adv-a', '2.0.0'), replaceAll: true });
  assert.equal(saved.ok, true, saved.errors.join('; '));

  // 只统计本轮（publish 之后）的 apply/dispose 事件
  probe.applies.length = 0;
  probe.disposes!.length = 0;

  const gate = makeDeferred();
  const entered = makeDeferred();
  release = gate.resolve;
  let gatedOnce = false;
  probe.onApply = async (id, version) => {
    probe.applies.push({ id, version });
    if (id === 'adv-a' && !gatedOnce) {
      gatedOnce = true;
      entered.resolve();
      await gate.promise;
    }
  };

  const fullReload = env.kernel.reload();
  fullReload.catch(() => undefined);
  let applyPromise: Promise<unknown> = Promise.resolve();
  let reloadB: Promise<unknown> = Promise.resolve();
  try {
    await within(entered.promise, 10_000, 'kernel.reload() 进入 adv-a 的 apply 临界区（持有 adv-a 的 per-plugin 锁 + opChain）');
    // reload() 正卡在 adv-a 的 apply：对同 id 发起 applyDraft(A)（须排队等 per-plugin 锁），对异 id 发起 reloadPlugin(B)
    applyPromise = env.creator.applyDraft({ id: 'adv-a', config: { after: true } });
    reloadB = env.kernel.reloadPlugin('adv-b');
    for (const p of [applyPromise, reloadB]) p.catch(() => undefined);
    const early = await anySettledWithin([applyPromise, reloadB], 200);
    assert.equal(early, false, 'reload() 持 adv-a 的 per-plugin 锁 + opChain 期间，applyDraft(A)/reloadPlugin(B) 不应提前完成');
  } finally {
    gate.resolve();
  }
  const [applyResult, reloadBView] = (await within(
    Promise.all([applyPromise, reloadB]),
    15_000,
    '放行 gate 后 applyDraft(A) 与 reloadPlugin(B) 必须全部完成（不得死锁）',
  )) as [Awaited<ReturnType<KernelPluginCreatorService['applyDraft']>>, Awaited<ReturnType<PluginKernel['reloadPlugin']>>];
  await within(fullReload, 15_000, '放行 gate 后全量 kernel.reload() 必须完成');

  assert.equal(applyResult.ok, true, `applyDraft 失败: ${(applyResult.errors ?? []).join('; ')}`);
  assert.equal(reloadBView?.status, 'active');

  // 最终 registry / getPlugin / listPlugins 一致
  assert.equal(env.kernel.getPlugin('adv-a')?.version, '2.0.0');
  assert.equal(env.kernel.getPlugin('adv-a')?.status, 'active');
  assert.equal(env.kernel.getPlugin('adv-a')?.config.after, true);
  assert.equal(env.kernel.db.getRegistry('adv-a')?.config.after, true);
  assert.equal(env.kernel.getPlugin('adv-b')?.version, '1.0.0');
  assert.equal(env.kernel.getPlugin('adv-b')?.status, 'active');
  assert.deepEqual(env.kernel.listPlugins().map((p) => p.id), ['adv-a', 'adv-b']);
  for (const id of ['adv-a', 'adv-b']) {
    assert.deepEqual(env.kernel.getPlugin(id), env.kernel.listPlugins().find((p) => p.id === id));
  }

  // 探针计数：每个 id 均 2 次 load、2 次 dispose
  // - adv-a：reload() 先 dispose+load v1；放行后 applyDraft 把 live 换 v2 并 reload（dispose v1 + load v2）
  // - adv-b：reloadPlugin(B)（持 per-plugin 锁，先于 reload 的 B 段）dispose+load 一次；随后 reload() 的 B 段再 dispose+load 一次
  const appliesA = probe.applies.filter((e) => e.id === 'adv-a').map((e) => e.version);
  const appliesB = probe.applies.filter((e) => e.id === 'adv-b').map((e) => e.version);
  const disposesA = probe.disposes!.filter((e) => e.id === 'adv-a').map((e) => e.version);
  const disposesB = probe.disposes!.filter((e) => e.id === 'adv-b').map((e) => e.version);
  assert.deepEqual(appliesA, ['1.0.0', '2.0.0'], 'adv-a 应依次加载 v1（reload）与 v2（applyDraft）');
  assert.deepEqual(disposesA, ['1.0.0', '1.0.0'], 'adv-a 应卸载 v1 两次（reload 与 applyDraft 各一次）');
  assert.equal(appliesB.length, 2, `adv-b 应被加载 2 次，实际 ${JSON.stringify(appliesB)}`);
  assert.deepEqual(appliesB, ['1.0.0', '1.0.0'], 'adv-b 两次加载均应为 v1（reloadPlugin 与全量 reload 各一次）');
  assert.equal(disposesB.length, 2, `adv-b 应被卸载 2 次，实际 ${JSON.stringify(disposesB)}`);
  assert.deepEqual(disposesB, ['1.0.0', '1.0.0'], 'adv-b 两次卸载均应为 v1（reloadPlugin 与全量 reload 各一次）');
});

// ── 场景 4：跨插件隔离性（按 #29 裁决拆成两层判据） ────────────────────────────────

test('对抗4a: per-plugin 锁层隔离——A 持 per-plugin 锁且 opChain 空闲时，异 id B 的 reload/state 5s 内完成', { timeout: 90_000 }, async (t) => {
  const env = makeEnv();
  let release: (() => void) | undefined;
  t.after(async () => {
    release?.();
    await within(env.kernel.stop(), 5000, 'kernel.stop').catch(() => undefined);
  });
  await env.kernel.start();
  await publish(env.creator, 'adv-iso-a', '1.0.0');
  await publish(env.creator, 'adv-iso-b', '1.0.0');

  const saved = await env.creator.saveDraft({ id: 'adv-iso-a', files: baseFiles('adv-iso-a', '2.0.0'), replaceAll: true });
  assert.equal(saved.ok, true, saved.errors.join('; '));

  const gate = makeDeferred();
  const entered = makeDeferred();
  release = gate.resolve;
  // 缝：优先 *Unlocked 变体（新契约），否则退回旧公开方法；都在真正进入 host opChain 之前拦截，
  // 所以 gate 期间只持 per-plugin 锁，opChain 仍空闲。
  const record = env.kernel as unknown as Record<string, unknown>;
  const seamName = ['presetPluginStateUnlocked', 'presetPluginState'].find((n) => typeof record[n] === 'function');
  assert.ok(seamName, '未找到 presetPluginState(Unlocked) 方法用于注入 gate');
  const originalSeam = record[seamName] as (...args: unknown[]) => Promise<unknown>;
  record[seamName] = async (...args: unknown[]): Promise<unknown> => {
    entered.resolve();
    await gate.promise;
    return await originalSeam.apply(env.kernel, args);
  };
  const restoreSeam = () => {
    delete record[seamName];
  };

  const applyPromise = env.creator.applyDraft({ id: 'adv-iso-a', config: { v: 2 } });
  applyPromise.catch(() => undefined);
  let viewB: unknown;
  let updatedB: unknown;
  try {
    await within(entered.promise, 10_000, 'applyDraft 进入 preset 临界区（creator 已持 adv-iso-a 的 per-plugin 锁，opChain 空闲）');
    viewB = await within(
      env.kernel.reloadPlugin('adv-iso-b'),
      5_000,
      "reloadPlugin('adv-iso-b') 被 adv-iso-a 的 per-plugin 锁阻塞",
    );
    updatedB = await within(
      env.kernel.updatePluginState('adv-iso-b', { config: { iso: 1 } }),
      5_000,
      "updatePluginState('adv-iso-b') 被 adv-iso-a 的 per-plugin 锁阻塞",
    );
  } finally {
    restoreSeam();
    gate.resolve();
  }
  await within(applyPromise, 15_000, '放行后 applyDraft 完成');
  assert.equal((viewB as { status?: string } | undefined)?.status, 'active');
  assert.equal((updatedB as { config?: Record<string, unknown> } | undefined)?.config?.iso, 1);
  assert.equal(env.kernel.getPlugin('adv-iso-a')?.version, '2.0.0');
  assert.equal(env.kernel.getPlugin('adv-iso-a')?.status, 'active');
  assert.equal(env.kernel.getPlugin('adv-iso-b')?.config.iso, 1);
});

test('对抗4b: A 的插件 entry 挂起时靠 loadTimeoutMs 有界超时，异 id B 在有界时间内完成不死锁', { timeout: 90_000 }, async (t) => {
  const env = makeEnv({ loadTimeoutMs: 1000 });
  const hangGate = makeDeferred();
  t.after(async () => {
    hangGate.resolve();
    await within(env.kernel.stop(), 5000, 'kernel.stop').catch(() => undefined);
  });
  await env.kernel.start();
  await publish(env.creator, 'adv-hang-a', '1.0.0');
  await publish(env.creator, 'adv-ok-b', '1.0.0');

  const probe: AdvProbe = { applies: [] };
  const entered = makeDeferred();
  probe.onApply = async (id) => {
    probe.applies.push({ id, version: '1.0.0' });
    if (id === 'adv-hang-a') {
      entered.resolve();
      await hangGate.promise; // 不释放：只能靠 host loadTimeoutMs 脱困
    }
  };
  setProbe(probe);

  const hangPromise = env.kernel.reloadPlugin('adv-hang-a');
  hangPromise.catch(() => undefined);
  await within(entered.promise, 10_000, 'adv-hang-a 进入挂起的 apply');
  const okPromise = env.kernel.reloadPlugin('adv-ok-b');
  okPromise.catch(() => undefined);
  const [hangView, okView] = (await within(
    Promise.all([hangPromise, okPromise]),
    5_000,
    '挂起插件超时后 B 必须有界完成（不得无限挂起或死锁）',
  )) as [Awaited<ReturnType<PluginKernel['reloadPlugin']>>, Awaited<ReturnType<PluginKernel['reloadPlugin']>>];
  assert.equal(hangView?.status, 'error');
  assert.match(hangView?.error ?? '', /超时|timeout/i);
  assert.equal(okView?.status, 'active');

  // 最终 registry / getPlugin / listPlugins 一致
  assert.equal(env.kernel.getPlugin('adv-hang-a')?.status, 'error');
  assert.equal(env.kernel.getPlugin('adv-ok-b')?.status, 'active');
  assert.equal(env.kernel.db.getRegistry('adv-hang-a')?.enabled, true, '超时失败不应删掉 registry 行');
  assert.equal(env.kernel.db.getRegistry('adv-ok-b')?.enabled, true);
  assert.deepEqual(env.kernel.listPlugins().map((p) => p.id), ['adv-hang-a', 'adv-ok-b']);
  for (const id of ['adv-hang-a', 'adv-ok-b']) {
    assert.deepEqual(env.kernel.getPlugin(id), env.kernel.listPlugins().find((p) => p.id === id));
  }
});

// ── 场景 5：首装 applyDraft 异常回滚精确性（bot_config 不得被连带删除） ───────────────

test('对抗5: 首装 applyDraft reload 抛错时保留 bot_config、只清 registry 单行与 live 目录', { timeout: 60_000 }, async (t) => {
  const env = makeEnv();
  t.after(async () => {
    await within(env.kernel.stop(), 5000, 'kernel.stop').catch(() => undefined);
  });
  await env.kernel.start();
  const id = 'adv-first-fail';
  env.kernel.db.setBotConfig(id, 'bot-a', { theme: 'dark' });
  env.kernel.db.setBotConfig(id, 'bot-b', { theme: 'light' });

  const saved = await env.creator.saveDraft({ id, files: baseFiles(id, '1.0.0'), replaceAll: true });
  assert.equal(saved.ok, true, saved.errors.join('; '));

  const restore = patchKernelMethods(env.kernel, 'reloadPlugin', async () => {
    throw new Error('simulated reload failure on first install');
  });
  let caught: unknown;
  try {
    await within(env.creator.applyDraft({ id, config: { flag: true } }), 15_000, 'applyDraft 首装失败回滚');
  } catch (error) {
    caught = error;
  } finally {
    restore();
  }
  assert.ok(caught instanceof Error, 'applyDraft 必须原样抛出异常');
  assert.match((caught as Error).message, /simulated reload failure on first install/);

  assert.equal(env.kernel.db.getRegistry(id), undefined, '首装失败后 registry 缓存不得残留');
  assert.equal(rawRegistryRow(env.kernel, id), undefined, '真实 DB 中 kernel_plugin_registry 不得残留该行');
  assert.deepEqual(
    rawBotConfigRows(env.kernel, id).map((r) => ({ bot: r.bot_id, config: JSON.parse(r.config_json) as unknown })),
    [
      { bot: 'bot-a', config: { theme: 'dark' } },
      { bot: 'bot-b', config: { theme: 'light' } },
    ],
    '首装失败绝不能连带删除 kernel_plugin_bot_config（禁止 call deletePluginData）',
  );
  assert.equal(env.kernel.db.getBotConfig(id, 'bot-a')?.theme, 'dark');
  assert.equal(fs.existsSync(path.join(env.pluginsDir, id)), false, '首装失败后 live 目录必须被清理');
  assert.equal(env.kernel.getPlugin(id), undefined, '首装失败后内存不得残留 record');
  assert.deepEqual(listTempLeftovers(env.pluginsDir), [], '不得残留临时目录');
});

// ── 场景 6：非首装 applyDraft 异常回滚精确性（registry + 内存视图 + 目录） ────────────

test('对抗6: 非首装 applyDraft reload 抛错时 registry/内存视图/live 目录全部恢复旧值', { timeout: 60_000 }, async (t) => {
  const env = makeEnv();
  t.after(async () => {
    await within(env.kernel.stop(), 5000, 'kernel.stop').catch(() => undefined);
  });
  await env.kernel.start();
  const id = 'adv-overwrite-fail';

  const saved1 = await env.creator.saveDraft({ id, files: baseFiles(id, '1.0.0'), replaceAll: true });
  assert.equal(saved1.ok, true, saved1.errors.join('; '));
  const applied1 = await env.creator.applyDraft({
    id,
    enable: true,
    scope: { scope: 'selected', bots: ['bot-a'] },
    config: { tier: 'basic' },
  });
  assert.equal(applied1.ok, true, (applied1.errors ?? []).join('; '));
  assert.equal(env.kernel.getPlugin(id)?.status, 'active');
  env.kernel.db.setBotConfig(id, 'bot-a', { note: 'keep-me' });
  const prevReg = structuredClone(env.kernel.db.getRegistry(id));
  assert.ok(prevReg, '前置条件：v1 安装后应有 registry 行');

  const saved2 = await env.creator.saveDraft({
    id,
    files: baseFiles(id, '2.0.0', { 'marker.txt': 'v2-only-marker' }),
    replaceAll: true,
  });
  assert.equal(saved2.ok, true, saved2.errors.join('; '));

  // 注入了「真实加载 v2 之后再抛错」：若实现只恢复了磁盘/DB 而没把内存 record 同步回 v1，
  // getPlugin(id).version 会残留 2.0.0（status 也会是脏的）。
  const restore = patchKernelMethods(env.kernel, 'reloadPlugin', async (real, args, state) => {
    state.count += 1;
    const result = await real(...args);
    if (state.count === 1) throw new Error('simulated reload failure after v2 load');
    return result;
  });
  let caught: unknown;
  try {
    await within(
      env.creator.applyDraft({ id, enable: false, scope: { scope: 'global' }, config: { tier: 'pro' } }),
      15_000,
      'applyDraft 覆写失败回滚',
    );
  } catch (error) {
    caught = error;
  } finally {
    restore();
  }
  assert.ok(caught instanceof Error, 'applyDraft 必须原样抛出异常');
  assert.match((caught as Error).message, /simulated reload failure after v2 load/);

  // 1) 磁盘目录恢复 v1
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'plugin.json'), 'utf8')).version,
    '1.0.0',
    '失败后 live 目录必须恢复回 v1',
  );
  assert.equal(fs.existsSync(path.join(env.pluginsDir, id, 'marker.txt')), false, 'v2 专属文件不得残留在 live');

  // 2) registry 快照精确恢复（含 enabled/scope/config/时间戳）
  assert.deepEqual(
    env.kernel.db.getRegistry(id),
    prevReg,
    'registry 行必须精确恢复为 applyDraft 之前的快照（enabled/scope/config 及时间戳）',
  );
  const rawRow = rawRegistryRow(env.kernel, id);
  assert.ok(rawRow, '真实 DB 中 registry 行应存在');
  assert.equal(rawRow.enabled, 1);
  assert.deepEqual(JSON.parse(rawRow.scope_json), prevReg.scope);
  assert.deepEqual(JSON.parse(rawRow.config_json), prevReg.config);

  // 3) 内存视图（getPlugin 读到的 record.manifest/status + registry 投影）也必须回到 v1
  const view = env.kernel.getPlugin(id);
  assert.equal(view?.version, '1.0.0', 'host 内存 record 不得残留 v2 manifest（只恢复 DB 忘恢复内存）');
  assert.equal(view?.status, 'active');
  assert.equal(view?.enabled, true);
  assert.deepEqual(view?.scope, { scope: 'selected', bots: ['bot-a'] });
  assert.equal(view?.config.tier, 'basic');

  // 4) bot_config 未被触碰、draft 保留、无临时目录残留
  assert.deepEqual(env.kernel.db.getBotConfig(id, 'bot-a'), { note: 'keep-me' });
  assert.equal(fs.existsSync(path.join(env.draftsDir, id, 'plugin.json')), true, '失败后 draft 必须保留');
  assert.deepEqual(listTempLeftovers(env.pluginsDir), []);

  // 5) 恢复后还能正常 reload 使用
  const reloaded = await within(env.kernel.reloadPlugin(id), 10_000, '回滚后 reloadPlugin');
  assert.equal(reloaded?.version, '1.0.0');
  assert.equal(reloaded?.status, 'active');
});

// ── 场景 7：bundleError（缺前端依赖）留 live 语义未被破坏 ───────────────────────────

test('对抗7: 缺前端依赖的 client_bundle_failed 仍留在 live，installDeps 后恢复', { timeout: 90_000 }, async (t) => {
  const runNpm: NpmInstallRunner = async ({ cwd }) => {
    writeFiles(path.join(cwd, 'node_modules', 'dayjs'), {
      'package.json': JSON.stringify({ name: 'dayjs', main: 'index.js', type: 'module' }),
      'index.js': 'export default function dayjs() { return "ok"; }\n',
      'plugin/utc/index.js': 'export default {};\n',
    });
    return { code: 0, output: 'stub installed dayjs' };
  };
  const env = makeEnv({ runNpm });
  t.after(async () => {
    await within(env.kernel.stop(), 5000, 'kernel.stop').catch(() => undefined);
  });
  const id = 'adv-bundle-live';
  const depsPkg = JSON.stringify({ name: id, type: 'module', dependencies: { dayjs: '^1.11.0' } });
  writeFiles(path.join(env.pluginsDir, id), {
    'plugin.json': JSON.stringify({ id, name: 'Adv Bundle', version: '1.0.0', description: 'v1', entry: 'index.ts', clientEntry: 'client.tsx' }),
    'package.json': depsPkg,
    'index.ts': 'export default { apply() {} };',
    'client.tsx': 'export default { apply() {} };',
    'node_modules/unrelated-pkg/package.json': JSON.stringify({ name: 'unrelated-pkg', main: 'index.js' }),
    'node_modules/unrelated-pkg/index.js': 'export default 1;\n',
  });
  await env.kernel.presetPluginState(id, { enabled: true });
  await env.kernel.start();
  assert.equal(env.kernel.getPlugin(id)?.status, 'active');

  const v2Zip = createZip([
    { path: 'plugin.json', data: JSON.stringify({ id, name: 'Adv Bundle', version: '2.0.0', description: 'v2', entry: 'index.ts', clientEntry: 'client.tsx' }) },
    { path: 'package.json', data: depsPkg },
    { path: 'index.ts', data: 'export default { apply() {} };' },
    {
      path: 'client.tsx',
      data: "import dayjs from 'dayjs';\nimport utc from 'dayjs/plugin/utc';\nexport default { apply() { void dayjs; void utc; } };\n",
    },
  ]);
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(v2Zip)], { type: 'application/zip' }), 'plugin.zip');
  const imported = await env.app.request('http://127.0.0.1:3210/api/kernel-plugins/import', { method: 'POST', body: form });
  assert.equal(imported.status, 200);
  const importJson = (await imported.json()) as {
    ok: boolean;
    draftHash?: string;
    pendingDepsClientBundle?: boolean;
    errors?: string[];
  };
  assert.equal(importJson.ok, true, JSON.stringify(importJson.errors));
  assert.equal(importJson.pendingDepsClientBundle, true);
  assert.ok(importJson.draftHash);

  const applyResp = await env.app.request('http://127.0.0.1:3210/api/kernel-plugins/creator/apply', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id, enable: true, discardDraft: true, draftHash: importJson.draftHash }),
  });
  assert.equal(applyResp.status, 400);
  const applyJson = (await applyResp.json()) as {
    ok: boolean;
    code?: string;
    errors?: string[];
    plugin?: { hasNodeModules?: boolean; version?: string };
  };
  assert.equal(applyJson.ok, false);
  assert.equal(applyJson.code, 'client_bundle_failed');
  assert.equal(applyJson.plugin?.hasNodeModules, true);
  assert.ok((applyJson.errors ?? []).some((e) => e.includes('dayjs')), JSON.stringify(applyJson.errors));

  // bundle 失败的新版本必须仍留在 live 且可见（用户可点「安装依赖」原地恢复）
  assert.equal(JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'plugin.json'), 'utf8')).version, '2.0.0');
  assert.equal(env.kernel.getPlugin(id)?.version, '2.0.0');
  assert.equal(fs.existsSync(path.join(env.draftsDir, id, 'plugin.json')), true, 'bundleError 时 draft 不得被丢弃');

  const recovered = await within(env.creator.installDeps(id), 20_000, 'installDeps 恢复缺依赖插件');
  assert.equal(recovered.ok, true, recovered.error);
  const bundle = await env.kernel.getClientBundle(id);
  assert.ok(bundle && bundle.code.length > 0, 'installDeps 后客户端 bundle 必须可生成');
});

// ── 场景 8：rollback 到「reload 后 status:'error'」的坏备份 ─────────────────────────

test('对抗8: rollback 到坏备份（reload 后 status error）必须恢复旧 live 且保留坏备份', { timeout: 90_000 }, async (t) => {
  const env = makeEnv();
  t.after(async () => {
    await within(env.kernel.stop(), 5000, 'kernel.stop').catch(() => undefined);
  });
  await env.kernel.start();
  const id = 'adv-bad-rollback';
  await publish(env.creator, id, '1.0.0', { 'marker.txt': 'v1-marker' });
  await publish(env.creator, id, '2.0.0', { 'marker.txt': 'v2-marker' });
  await publish(env.creator, id, '3.0.0', { 'marker.txt': 'v3-marker' });
  assert.equal(env.kernel.getPlugin(id)?.version, '3.0.0');
  assert.equal(env.kernel.getPlugin(id)?.status, 'active');

  const backupsBefore = env.creator.listBackups(id);
  const badBackup = backupsBefore.find((b) => b.version === '2.0.0');
  assert.ok(badBackup, `应有 v2 备份，实际: ${backupsBefore.map((b) => `${b.stamp}:${b.version}`).join(',')}`);
  const badStamp = badBackup.stamp;
  const badBackupDir = path.join(env.backupsDir, id, badStamp);
  // 把备份里的 entry 改坏：import 阶段抛错 → reloadPlugin 返回 status 'error'（不抛异常）
  fs.writeFileSync(path.join(badBackupDir, 'index.ts'), "throw new Error('bad backup top-level boom');\n", 'utf8');

  const beforeStamps = backupsBefore.map((b) => b.stamp);
  const rolled = await within(env.creator.rollback(id, badStamp), 20_000, 'rollback 到坏备份');

  assert.equal(rolled.ok, false, 'rollback 到坏备份必须返回失败');
  assert.ok((rolled.error ?? '').length > 0, 'rollback 失败必须给出明确 error 信息');

  // 旧 live（v3）必须被恢复回来且重新加载可用
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'plugin.json'), 'utf8')).version,
    '3.0.0',
    '坏备份不得留在 live，必须恢复 rollback 前的 v3',
  );
  assert.equal(fs.readFileSync(path.join(env.pluginsDir, id, 'marker.txt'), 'utf8'), 'v3-marker');
  const view = env.kernel.getPlugin(id);
  assert.equal(view?.version, '3.0.0');
  assert.equal(view?.status, 'active', '恢复旧 live 后插件必须重新加载为 active');

  // 坏备份目录必须原样保留（不能被删）
  assert.equal(fs.existsSync(path.join(badBackupDir, 'index.ts')), true, '目标坏备份目录不得被删除');
  assert.match(fs.readFileSync(path.join(badBackupDir, 'index.ts'), 'utf8'), /bad backup top-level boom/);

  // 备份列表：原有备份一个不少，坏备份仍在，最多因「备份 rollback 前 live」多 1 个
  const afterStamps = env.creator.listBackups(id).map((b) => b.stamp);
  for (const stamp of beforeStamps) {
    assert.ok(afterStamps.includes(stamp), `原有备份 ${stamp} 不得丢失（实际: ${afterStamps.join(',')}）`);
  }
  assert.ok(afterStamps.includes(badStamp), '坏备份必须仍在备份列表中');
  assert.ok(
    afterStamps.length >= beforeStamps.length && afterStamps.length <= beforeStamps.length + 1,
    `备份数量只允许因备份 rollback 前 live 增加 1（before=${beforeStamps.length}, after=${afterStamps.length}）`,
  );

  // 之后重新 reload 也仍然可用
  const reloaded = await within(env.kernel.reloadPlugin(id), 10_000, 'rollback 失败后 reloadPlugin');
  assert.equal(reloaded?.status, 'active');
  assert.equal(reloaded?.version, '3.0.0');
  assert.deepEqual(listTempLeftovers(env.pluginsDir), []);
});

// ── 场景 9：.nm-hold-* 唯一依赖副本保护 ───────────────────────────────────────────

test('对抗9: .nm-hold-* 中唯一 node_modules 副本在各类清理入口后仍原样保留', { timeout: 90_000 }, async (t) => {
  const runNpmFail: NpmInstallRunner = async () => ({ code: 1, output: 'simulated npm failure' });
  const env = makeEnv({ runNpm: runNpmFail });
  t.after(async () => {
    await within(env.kernel.stop(), 5000, 'kernel.stop').catch(() => undefined);
  });
  const id = 'adv-nmhold';
  const depsPkg = JSON.stringify({ name: id, private: true, dependencies: { 'adv-dep': '1.0.0' } });
  writeFiles(path.join(env.pluginsDir, id), {
    'plugin.json': JSON.stringify({ id, name: 'Adv NM Hold', version: '1.0.0', description: 'v1', entry: 'index.ts' }),
    'package.json': depsPkg,
    'index.ts': entrySource(id, '1.0.0'),
  });
  // 模拟历史恢复失败后遗留的唯一依赖副本：live 无 node_modules，兄弟目录 .nm-hold-* 里是仅存副本。
  const holdDir = path.join(env.pluginsDir, `.nm-hold-${id}-saved`);
  writeFiles(path.join(holdDir, 'node_modules', 'adv-dep'), {
    'package.json': JSON.stringify({ name: 'adv-dep', version: '1.0.0' }),
    'index.js': 'module.exports = { v: 1 };',
  });
  await env.kernel.presetPluginState(id, { enabled: true });
  await env.kernel.start();
  assert.equal(env.kernel.getPlugin(id)?.status, 'active');

  const saved = await env.creator.saveDraft({
    id,
    files: {
      'plugin.json': JSON.stringify({ id, name: 'Adv NM Hold', version: '2.0.0', description: 'v2', entry: 'index.ts' }),
      'package.json': depsPkg,
      'index.ts': entrySource(id, '2.0.0'),
    },
    replaceAll: true,
  });
  assert.equal(saved.ok, true, saved.errors.join('; '));
  const applied = await within(env.creator.applyDraft({ id }), 15_000, 'applyDraft 在 .nm-hold 现场下完成');
  assert.equal(applied.ok, true, (applied.errors ?? []).join('; '));

  const rolled = await within(env.creator.rollback(id), 15_000, 'rollback 在 .nm-hold 现场下完成');
  assert.equal(rolled.ok, true, rolled.error);

  const failedInstall = await within(env.creator.installDeps(id), 15_000, 'installDeps 失败路径');
  assert.equal(failedInstall.ok, false);

  await within(env.kernel.reload(), 15_000, 'kernel.reload()');
  await within(env.kernel.reloadPlugin(id), 15_000, 'kernel.reloadPlugin()');

  assert.equal(
    fs.existsSync(path.join(holdDir, 'node_modules', 'adv-dep', 'index.js')),
    true,
    '.nm-hold-* 里唯一的 node_modules 副本被误删',
  );
  assert.equal(fs.readFileSync(path.join(holdDir, 'node_modules', 'adv-dep', 'index.js'), 'utf8'), 'module.exports = { v: 1 };');
  const stray = fs
    .readdirSync(env.pluginsDir)
    .filter((n) => n.startsWith('.') && n !== path.basename(holdDir));
  assert.deepEqual(stray, [], `除 .nm-hold-* 外的临时目录应清理干净，实际残留: ${stray.join(', ')}`);
});

// ── 场景 11：两次并发 kernel.reload() 与 updatePluginState 交错 ─────────────────────

test('对抗11: 两次并发 kernel.reload() 与 updatePluginState 交错不死锁且最终状态一致', { timeout: 90_000 }, async (t) => {
  const env = makeEnv();
  t.after(async () => {
    await within(env.kernel.stop(), 5000, 'kernel.stop').catch(() => undefined);
  });
  await env.kernel.start();
  await publish(env.creator, 'adv-rl-1', '1.0.0');
  await publish(env.creator, 'adv-rl-2', '1.0.0');

  const reloadA = env.kernel.reload();
  const reloadB = env.kernel.reload();
  const update = env.kernel.updatePluginState('adv-rl-2', { config: { concurrentReload: true } });
  for (const p of [reloadA, reloadB, update]) p.catch(() => undefined);
  await within(Promise.all([reloadA, reloadB, update]), 20_000, '并发 reload ×2 + updatePluginState');

  for (const id of ['adv-rl-1', 'adv-rl-2']) {
    const view = env.kernel.getPlugin(id);
    assert.equal(view?.status, 'active', `${id} 最终应为 active`);
    assert.deepEqual(view, env.kernel.listPlugins().find((p) => p.id === id), 'getPlugin 必须与 listPlugins().find 深相等');
  }
  assert.equal(env.kernel.getPlugin('adv-rl-2')?.config.concurrentReload, true);
  assert.equal(env.kernel.db.getRegistry('adv-rl-2')?.config.concurrentReload, true);
  assert.deepEqual(env.kernel.listPlugins().map((p) => p.id), ['adv-rl-1', 'adv-rl-2']);
});

// ── 场景 10：路由 export 与 creator swap/reload 并发 ─────────────────────────────────

test('对抗10: 路由 export 与 applyDraft/reload 并发返回完整可解压 zip 或受控错误', { timeout: 120_000 }, async (t) => {
  const env = makeEnv();
  let release: (() => void) | undefined;
  t.after(async () => {
    release?.();
    await within(env.kernel.stop(), 5000, 'kernel.stop').catch(() => undefined);
  });
  await env.kernel.start();
  const id = 'adv-export-race';
  const notesFor = (version: string): string => `notes-${version}-${'x'.repeat(20_000)}`;
  await publish(env.creator, id, '1.0.0', { 'notes.txt': notesFor('1.0.0') });

  const probe: AdvProbe = { applies: [] };
  setProbe(probe);

  const allowedVersions = new Set(['1.0.0', '2.0.0', '3.0.0', '4.0.0']);
  for (const version of ['2.0.0', '3.0.0', '4.0.0']) {
    probe.applies = [];
    const gate = makeDeferred();
    const entered = makeDeferred();
    release = gate.resolve;
    probe.onApply = async (pid, ver) => {
      probe.applies.push({ id: pid, version: ver });
      if (pid === id && ver === version) {
        entered.resolve();
        await gate.promise;
      }
    };
    const saved = await env.creator.saveDraft({
      id,
      files: baseFiles(id, version, { 'notes.txt': notesFor(version) }),
      replaceAll: true,
    });
    assert.equal(saved.ok, true, saved.errors.join('; '));

    const applyPromise = env.creator.applyDraft({ id });
    applyPromise.catch(() => undefined);
    try {
      await within(entered.promise, 10_000, `round ${version}: applyDraft 进入 reload 临界区`);
      const exportPromise = Promise.resolve(env.app.request(`http://127.0.0.1:3210/api/kernel-plugins/${id}/export`));
      const exportPromise2 = Promise.resolve(env.app.request(`http://127.0.0.1:3210/api/kernel-plugins/${id}/export`));
      const reloadRoute = Promise.resolve(
        env.app.request(`http://127.0.0.1:3210/api/kernel-plugins/${id}/reload`, { method: 'POST' }),
      );
      const stateRoute = Promise.resolve(
        env.app.request(`http://127.0.0.1:3210/api/kernel-plugins/${id}/state`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ config: { round: version } }),
        }),
      );
      for (const p of [exportPromise, exportPromise2, reloadRoute, stateRoute]) p.catch(() => undefined);
      await sleep(30); // 让并发请求真正抵达路由/锁排队点
      gate.resolve();
      const [applied, exportResp, exportResp2, reloadResp, stateResp] = await within(
        Promise.all([applyPromise, exportPromise, exportPromise2, reloadRoute, stateRoute]),
        15_000,
        `round ${version}: 并发 export/reload/state 全部完成`,
      );
      assert.equal(applied.ok, true, (applied.errors ?? []).join('; '));
      assert.equal(reloadResp.status, 200);
      assert.equal(stateResp.status, 200);

      for (const resp of [exportResp, exportResp2]) {
        if (resp.status === 200) {
          const bytes = Buffer.from(await resp.arrayBuffer());
          const entries = readZip(bytes);
          const byPath = new Map(entries.map((e) => [e.path, e.data]));
          const manifestRaw = byPath.get('plugin.json');
          assert.ok(manifestRaw, '导出的 zip 必须包含 plugin.json');
          const manifest = JSON.parse(manifestRaw.toString('utf8')) as { id?: string; version?: string };
          assert.equal(manifest.id, id);
          assert.ok(manifest.version && allowedVersions.has(manifest.version), `导出 manifest 版本异常: ${String(manifest.version)}`);
          assert.equal(
            byPath.get('notes.txt')?.toString('utf8'),
            notesFor(manifest.version),
            '导出 zip 内容与 manifest 版本不一致（半截或混合内容）',
          );
          assert.ok(byPath.get('index.ts')?.toString('utf8').includes(JSON.stringify(manifest.version!)), 'index.ts 与 manifest 版本不一致');
          for (const entryPath of byPath.keys()) {
            assert.equal(entryPath.startsWith('.') || entryPath.includes('node_modules'), false, `导出 zip 不得夹带临时目录/依赖: ${entryPath}`);
          }
        } else {
          // 错误也必须是受控 HTTP 状态码 + JSON { code, error }，绝不能是未捕获异常
          const text = await resp.text();
          assert.ok([400, 404, 409, 503].includes(resp.status), `未受控状态码 ${resp.status}: ${text.slice(0, 200)}`);
          const body = JSON.parse(text) as { code?: string; error?: string };
          assert.equal(typeof body.code, 'string', '错误响应必须带 code 字段');
          assert.equal(typeof body.error, 'string', '错误响应必须带 error 字段');
        }
      }
    } finally {
      gate.resolve();
    }
  }

  assert.equal(env.kernel.getPlugin(id)?.version, '4.0.0');
  assert.equal(env.kernel.getPlugin(id)?.status, 'active');
  assert.deepEqual(listTempLeftovers(env.pluginsDir), [], `并发后残留临时目录: ${listTempLeftovers(env.pluginsDir).join(', ')}`);
});
