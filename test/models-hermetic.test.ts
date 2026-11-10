/**
 * 「模型目录测试自给」的守门用例（修 CI 红：`#149` / D152 之后一批用例隐式依赖开发机的 `~/.pi/agent/models.json`）。
 *
 * 背景：`resolveModelsJsonPath()` 缺省读运行机器的 `~/.pi/agent/models.json`，所以「目录非空」在开发机上恒成立、
 * 在 CI（干净 HOME）上恒不成立 —— 测试靠机器状态才绿。修法是 `test/helpers/hermetic-models.ts` + `test/fixtures/
 * models.json`，由测试自己声明目录。这个文件负责三件事：
 *
 * 1. **前提**：本文件把自己的 `HOME` 换成一个空目录（= CI runner 的状态），再断言模型目录仍然解析到夹具，
 *    而不是 `$HOME/.pi/agent/models.json`。也就是说：任何测试一旦又去读用户 HOME，这条在**任何机器上**都会红。
 * 2. **不越界**：夹具必须仍然是「纯本地、不可达、假 key」，不往仓库里写东西（`models-store.json` 落在临时目录）。
 * 3. **产品行为不变**：没有 `PI_MODELS_PATH` 时仍然读用户 HOME，没配模型就是空目录（G-14 / D152 一个字没改）。
 *
 * 另外守一条静态规则：凡是「启动 app 又要看模型目录」的测试文件都必须显式给出目录（`PI_MODELS_PATH` 或夹具
 * import）。新写的用例忘了带目录时，在开发机上会直接红，不用等 CI。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { modelsFixturePath, modelsPath } from './helpers/hermetic-models.js';

// 1. 空 HOME（CI runner 的状态）+ 独立数据目录（`PI_BOT_TEST=1` 时 config 要求显式数据目录）。
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-hermetic-models-'));
const emptyHome = path.join(scratch, 'empty-home');
fs.mkdirSync(emptyHome, { recursive: true });
process.env.PI_BOT_DATA = path.join(scratch, 'data');
process.env.HOME = emptyHome;

// 夹具的 import 在模块体之前跑（静态 import 提升），所以这里 `PI_MODELS_PATH` 已经指向仓库夹具的副本。
const { resolveModelsJsonPath, readModelsJson } = await import('../src/domain/providers.js');
const { ModelManager } = await import('../src/runtime/models.js');

const userModelsPath = path.join(emptyHome, '.pi', 'agent', 'models.json');

after(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

type Fixture = {
  providers: Record<string, { baseUrl?: string; apiKey?: string; models?: Array<{ id: string }> }>;
};

const fixture = (): Fixture => JSON.parse(fs.readFileSync(modelsFixturePath, 'utf8')) as Fixture;

test('空 HOME 下模型目录解析到仓库夹具的副本，而不是 $HOME/.pi/agent/models.json', () => {
  assert.equal(fs.existsSync(modelsFixturePath), true, `fixture 必须在仓库里：${modelsFixturePath}`);
  assert.equal(process.env.HOME, emptyHome, 'fixture：本进程的 HOME 是空目录（= CI runner 的状态）');
  assert.equal(fs.existsSync(userModelsPath), false, 'fixture：空 HOME 里确实没有 models.json');

  assert.equal(process.env.PI_MODELS_PATH, modelsPath, '夹具 import 把 PI_MODELS_PATH 钉住了');
  assert.equal(resolveModelsJsonPath(), modelsPath, '解析结果必须是夹具');
  assert.notEqual(resolveModelsJsonPath(), userModelsPath, '绝不能回落到用户 HOME');

  // 副本放在进程私有的临时目录里：`models-store.json` 会写到它旁边，不能写进仓库（见 helpers 注释）。
  assert.equal(path.dirname(modelsPath).startsWith(os.tmpdir()), true, '夹具副本在 os.tmpdir() 下');
  assert.notEqual(path.dirname(modelsPath), path.dirname(modelsFixturePath), '夹具副本不在仓库里');
  assert.deepEqual(
    JSON.parse(fs.readFileSync(modelsPath, 'utf8')),
    JSON.parse(fs.readFileSync(modelsFixturePath, 'utf8')),
    '副本内容与仓库夹具一致',
  );

  const providers = Object.keys(readModelsJson().providers ?? {});
  assert.equal(providers.length > 0, true, '夹具里至少有一个厂商，目录才不会「空」');
});

test('夹具是纯本地假厂商：不可达 baseUrl、假 key、每个模型都有 id', () => {
  const providers = fixture().providers;
  const entries = Object.entries(providers);
  assert.equal(entries.length > 0, true, 'providers 不能为空');

  for (const [id, provider] of entries) {
    assert.equal((provider.models ?? []).length > 0, true, `${id} 至少声明一个模型`);
    for (const model of provider.models ?? []) assert.equal(typeof model.id, 'string', `${id}: 模型要有 id`);
    // 这条是防止有人把真厂商 / 真 key 粘进夹具（一次 PR 之后门禁就会开始按量付费）。
    const host = new URL(String(provider.baseUrl ?? '')).hostname;
    assert.equal(host, '127.0.0.1', `${id}: baseUrl 必须指向本机不可达端口，测试不打外部厂商`);
    assert.equal(String(provider.apiKey ?? '').length > 0, true, `${id}: 需要占位 key（不是真 key）`);
  }
});

test('产品的默认行为没变：没有 PI_MODELS_PATH 时仍然读用户 HOME，且「没配模型」就是空目录', async () => {
  const savedModelsPath = process.env.PI_MODELS_PATH;
  const savedDefaultModel = process.env.PI_BOT_MODEL;
  delete process.env.PI_MODELS_PATH;
  delete process.env.PI_BOT_MODEL;
  try {
    assert.equal(resolveModelsJsonPath(), userModelsPath, '默认路径仍是 $HOME/.pi/agent/models.json');
    assert.deepEqual(readModelsJson(), { providers: {} }, '文件不存在 → 没有配置任何厂商');

    // G-14 / D152：没有可用模型时 `list()` 为空、`defaultModelRef()` 为 undefined（`sendUserMessage` 据此抛
    // `NoModelConfiguredError`）—— 产品行为一个字都没改，改的只是测试从哪儿拿目录。
    const manager = new ModelManager();
    await manager.init();
    assert.deepEqual(manager.list(), [], '没有 models.json 时目录为空，不再拿内置目录凑数');
    assert.equal(manager.defaultModelRef(), undefined, '没有可用的默认模型');
  } finally {
    if (savedModelsPath === undefined) delete process.env.PI_MODELS_PATH;
    else process.env.PI_MODELS_PATH = savedModelsPath;
    if (savedDefaultModel !== undefined) process.env.PI_BOT_MODEL = savedDefaultModel;
  }
});

test('夹具真的能撑起目录，且不往仓库里写文件（models-store.json 落在临时目录）', async () => {
  process.env.PI_MODELS_PATH = modelsPath;
  const manager = new ModelManager();
  await manager.init();
  const ids = manager.list().map((model) => model.id).sort();
  assert.deepEqual(ids, ['test-catalog-levels', 'test-plain', 'test-reasoning'], '夹具的三个模型都在目录里');
  assert.equal(manager.list().every((model) => (model.thinkingLevels ?? []).length > 0), true);

  assert.equal(
    fs.existsSync(path.join(path.dirname(modelsFixturePath), 'models-store.json')),
    false,
    '仓库 test/fixtures/ 里不能出现 models-store.json（夹具必须复制到临时目录）',
  );
});

test('凡是启动 app 又看模型目录的测试文件，都必须显式给出目录', () => {
  // 口径：`npm test` 的 glob 是 `test/*.test.ts`。启动 app（`src/server.js`）又要断言模型目录的文件，如果没带
  // `PI_MODELS_PATH`（或夹具 import），在开发机上会因为机器自己的 models.json 而绿、在 CI 上红 —— 这就是这次的病。
  const testDir = path.resolve(path.dirname(modelsFixturePath), '..');
  const offenders: string[] = [];

  for (const name of fs.readdirSync(testDir).filter((entry) => entry.endsWith('.test.ts')).sort()) {
    const source = fs.readFileSync(path.join(testDir, name), 'utf8');
    const bootsPlatform = source.includes('../src/server.js');
    const readsCatalog = /\/api\/models|platform\.models|models\.list|supportedThinkingLevels|ModelManager/.test(source);
    if (!bootsPlatform || !readsCatalog) continue;
    if (/PI_MODELS_PATH|hermetic-models/.test(source)) continue;
    offenders.push(`test/${name}`);
  }

  assert.deepEqual(offenders, [], '这些文件靠机器上的 ~/.pi/agent/models.json 才绿，请 import ./helpers/hermetic-models.js');
});
