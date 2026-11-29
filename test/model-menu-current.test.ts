/**
 * P0-1（v0.27.0 打磨）：隐藏当前模型后，聊天菜单里看不到当前模型。
 *
 * 现场：设置里只勾了别的模型 → 触发器还显示着当前模型、会话照常跑，**菜单列表里却没有它** ——
 * 想切回它、或者只是想看它的思考深度，都没有入口。规则抽到 `lib/modelMenu.ts` 的 `buildMenuGroups`，
 * 这里钉的就是那条规则：
 *
 * 1. 当前模型被可见性过滤掉 → 单独成组「当前使用」钉在**列表最上方**，其余分组照旧。
 * 2. 当前模型本来就在可见列表里 → 不重复成组（否则同一个模型出现两次，key 还会打架）。
 * 3. 勾选被清到 0 个（`[]`）→ 菜单里仍然有当前模型可点，不是空列表。
 * 4. 没有可见性设置（`null`）→ 全量目录，不额外加组。
 * 5. 当前模型不在目录里（换过厂商/目录还没刷新）→ 不凭空造一个组。
 *
 * 负对照：把 `buildMenuGroups` 末尾那条 `if (!current || allowed.has(…)) return groups;` 之后的分支注释掉，
 * 1 / 3 立刻变红（2 / 4 / 5 保持绿 —— 它们钉的是“不要多出东西”）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb } from './helpers/web.js';
import { findStaticImports } from './helpers/web-ast.js';
import { modelVisibilityKey } from '../src/contracts/model-visibility.js';

const { buildMenuGroups, CURRENT_MODEL_GROUP, CURRENT_MODEL_LABEL } = await importWeb<{
  buildMenuGroups: (
    models: readonly { id: string; name: string; provider: string }[],
    searchQuery: string,
    allowed: Set<string> | null,
    currentModelKey: string | null | undefined,
  ) => { provider: string; label: string; models: { id: string; name: string; provider: string }[] }[];
  CURRENT_MODEL_GROUP: string;
  CURRENT_MODEL_LABEL: string;
}>('lib/modelMenu');
const { modelKey } = await importWeb<{ modelKey: (model: { provider: string; id: string }) => string }>(
  'lib/modelIdentity',
);

const api = { provider: 'openai', id: 'gpt-5', name: 'GPT 5' };
const deepSeek = { provider: 'deepseek', id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' };
const proxy = { provider: 'team-gateway', id: 'gpt-5', name: 'Team GPT 5' };
const models = [api, deepSeek, proxy];
const keys = (group: { models: { provider: string; id: string }[] }) => group.models.map(modelKey);
/** `allowed` 里存的是设置里的 `provider/id`（`modelVisibilityKey`），当前模型用的是 `modelKey`（`\0` 分隔）——两套 key 别混。 */
const visible = (...picked: { provider: string; id: string }[]) => new Set(picked.map(modelVisibilityKey));

test('当前模型被隐藏时钉在菜单最上方，标注「当前使用」', () => {
  const groups = buildMenuGroups(models, '', visible(deepSeek), modelKey(api));

  assert.equal(groups.length, 2, '当前模型 + 被勾选的 deepseek 两组；隐藏的 team-gateway 不该出现');
  assert.equal(groups[0]!.provider, CURRENT_MODEL_GROUP);
  assert.equal(groups[0]!.label, CURRENT_MODEL_LABEL);
  assert.deepEqual(keys(groups[0]!), [modelKey(api)], '当前模型必须是列表里的第一个');
  assert.deepEqual(groups[1]!.models, [deepSeek], '其余分组照旧');
  assert.ok(!groups.some((group) => group.provider === proxy.provider), '未勾选的非当前模型仍要隐藏');
});

test('当前模型本来可见时不重复成组', () => {
  const groups = buildMenuGroups(models, '', visible(api, deepSeek), modelKey(api));

  assert.deepEqual(groups.map((group) => group.provider), ['deepseek', 'openai']);
  assert.deepEqual(groups.filter((group) => group.provider === CURRENT_MODEL_GROUP), []);
  assert.deepEqual(keys(groups.find((group) => group.provider === 'openai')!), [modelKey(api)]);
});

test('勾选清空到 0 个时，菜单里仍留着当前模型', () => {
  const groups = buildMenuGroups(models, '', new Set(), modelKey(proxy));

  assert.deepEqual(groups, [{ provider: CURRENT_MODEL_GROUP, label: CURRENT_MODEL_LABEL, models: [proxy] }]);
});

test('没有可见性设置（null）时就是全量目录，不额外加组', () => {
  const groups = buildMenuGroups(models, '', null, modelKey(api));

  assert.deepEqual(groups.map((group) => group.provider), ['deepseek', 'openai', 'team-gateway']);
  assert.deepEqual(groups.flatMap(keys), [deepSeek, api, proxy].map(modelKey), '组内按目录顺序、组间按厂商序');
});

test('当前模型不在目录里时不凭空造组', () => {
  const groups = buildMenuGroups(models, '', visible(deepSeek), modelKey({ provider: 'ghost', id: 'v1' }));

  assert.deepEqual(groups, [{ provider: 'deepseek', label: 'DeepSeek', models: [deepSeek] }]);
});

// P1-4：跨目录 import 统一带 `.js`（`web/src/types/index.ts`、`web/src/lib/memoryMeta.ts` 都是这么写的）。
// 少后缀在 bundler 解析下能过，但换解析方式（node 原生 ESM / 别的 bundler）会直接找不到模块。
test('ModelSelector 跨目录 import 带 .js 后缀', () => {
  const imports = findStaticImports('components/ModelSelector.tsx');
  assert.ok(
    imports.some((statement) => statement.source === '../../../src/contracts/model-visibility.js'),
    '跨目录 import 必须带 .js 后缀',
  );
  assert.equal(
    imports.filter((statement) => statement.source === '../../../src/contracts/model-visibility').length,
    0,
    '少后缀的跨目录 import 会在 node 原生 ESM / 别的 bundler 下找不到模块',
  );
});
