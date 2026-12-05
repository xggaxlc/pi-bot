/**
 * `scripts/check-arch.mjs` 的回归测试（T7）。
 *
 * 守卫本身也需要守卫：一个「永远绿」的检查脚本比没有检查更糟 —— 它把「守住了」写进了报告，然后什么也没守。
 * 所以这里不测「脚本能不能跑」，而是**每条规则各造一个反例**，断言它真的退出 1、而且说的是那条规则的话。
 *
 * 做法：每个用例在临时目录里搭一棵最小源码树（`src/…` + `../../scripts/check-arch.mjs` 的副本），跑真脚本、
 * 看真退出码。不 mock 解析器、不 import 脚本内部的规则表 —— 那样测的是「我的实现对不对」，不是「门禁会不会
 * 拦住」。
 *
 * 五个用例对应五件事：
 * 1. 干净的小树 → 绿（证明红不是因为脚本永远红）；
 * 2. `src/db → src/runtime` 新边 → 红（跨层规则）；
 * 3. 非基线文件长到 801 行 → 红（棘轮下界）；
 * 4. 基线文件比登记值多 1 行 → 红（棘轮不许再长）；
 * 5. 注入一个真值循环 → 红（SCC），且 `import type` 造的同一条边**不**算循环。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const repoRoot = path.resolve(import.meta.dirname, '..');
const scriptPath = path.join(repoRoot, 'scripts', 'check-arch.mjs');

/**
 * 在临时根目录搭一棵源码树并跑**真脚本**（`--root` 指过去）。
 *
 * 不复制脚本到夹具里：脚本 import `oxc-parser`，复制出去就找不到 `node_modules` —— 那样测到的是
 * 「夹具能不能解析依赖」，不是门禁。`--root` 本来就是脚本的公开参数，用它才测得到真实行为。
 *
 * 返回 `{ status, output }`：不抛异常，因为「退出 1」正是要断言的东西。
 */
function runGuard(files: Record<string, string | string[]>): { status: number; output: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-arch-'));
  try {
    for (const [relative, content] of Object.entries(files)) {
      const absolute = path.join(root, relative);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, Array.isArray(content) ? `${content.join('\n')}\n` : content);
    }
    try {
      const stdout = execFileSync(process.execPath, [scriptPath, '--root', root], {
        cwd: root,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: 0, output: stdout };
    } catch (error) {
      const failure = error as { status?: number; stdout?: string; stderr?: string };
      return { status: failure.status ?? -1, output: `${failure.stdout ?? ''}${failure.stderr ?? ''}` };
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** 跑 `--update` 生成基线，再返回最新内容（用它给「基线已登记」的用例铺底）。 */
function writeBaselineFor(files: Record<string, string | string[]>): Record<string, unknown> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-arch-baseline-'));
  try {
    for (const [relative, content] of Object.entries(files)) {
      const absolute = path.join(root, relative);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, Array.isArray(content) ? `${content.join('\n')}\n` : content);
    }
    execFileSync(process.execPath, [scriptPath, '--root', root, '--update'], {
      cwd: root,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'check-arch-baseline.json'), 'utf-8'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** 一个模块：line 行注释 + 一条 import。行数正好等于 `lines`。 */
const moduleOf = (source: string, lines: number): string[] => {
  const padding = Math.max(0, lines - 1);
  return [source, ...Array.from({ length: padding }, (_, index) => `// padding ${index}`)];
};

/**
 * 干净的小树：两棵树都在，**没有任何跨层依赖**，行数都很小。基线跑出来是空的。
 *
 * 这条用例是整套测试的地基：如果连它都是红的，后面每条「必须红」的断言都失去了意义（红不代表规则生效）。
 */
const cleanTree = (): Record<string, string[]> => ({
  'src/runtime/thing.ts': ['export const thing = 1;'],
  'src/db/thing.ts': ["import { tableName } from '../domain/thing.js';", 'export const fromDb = tableName;'],
  'src/domain/thing.ts': ["export const tableName = 'thing';"],
  'web/src/lib/thing.ts': ['export const webThing = 1;'],
});

/** 带一条 db → runtime 违规的小树：给「基线登记 / 划掉」的用例铺底。 */
const treeWithViolation = (): Record<string, string[]> => ({
  ...cleanTree(),
  'src/db/legacy.ts': ["import { thing } from '../runtime/thing.js';", 'export const legacy = thing;'],
});

test('干净的小树是绿的（先证明红不是因为它永远红）', () => {
  const result = runGuard(cleanTree());
  assert.equal(result.status, 0, `期望通过，实际退出 ${result.status}：\n${result.output}`);
  assert.match(result.output, /0 个值循环/);
});

test('src/db 新增一条 import ../runtime 的值依赖 → 红', () => {
  const tree = cleanTree();
  // 铺底基线是空的，所以夹具里那唯一一条边就是「新增违规」。
  const baseline = writeBaselineFor(tree);
  const withExtraEdge = {
    ...tree,
    'src/db/extra.ts': ["import { thing } from '../runtime/thing.js';", 'export const extra = thing + 1;'],
  };

  const result = runGuard({ ...withExtraEdge, 'scripts/check-arch-baseline.json': `${JSON.stringify(baseline, null, 2)}\n` });
  assert.equal(result.status, 1, `新跨层边必须红：\n${result.output}`);
  assert.match(result.output, /新的跨层导入/);
  assert.match(result.output, /src\/db\/extra\.ts -> src\/runtime\/thing\.ts/);
  assert.match(result.output, /src\/db 不得依赖 src\/runtime/);
});

test('src/runtime 新增 import plugins/net-guard → 红（第二条跨层规则）', () => {
  const tree = cleanTree();
  const baseline = writeBaselineFor(tree);
  // 规则盯的是 `plugins/`。`src/security/` 是 T8 之后的正规位置，runtime 依赖它**不**该红 ——
  // 下一段用例把这一点也钉住，否则「搬家」和「规则放宽到不生效」看起来是一样的。
  const withPluginEdge = {
    ...tree,
    'src/plugins/net-guard.ts': ['export const guardedFetch = 1;'],
    'src/runtime/fetcher.ts': ["import { guardedFetch } from '../plugins/net-guard.js';", 'export const f = guardedFetch;'],
  };

  const result = runGuard({ ...withPluginEdge, 'scripts/check-arch-baseline.json': `${JSON.stringify(baseline, null, 2)}\n` });
  assert.equal(result.status, 1, `runtime → plugins/net-guard 必须红：\n${result.output}`);
  assert.match(result.output, /src\/runtime\/fetcher\.ts -> src\/plugins\/net-guard\.ts/);
  assert.match(result.output, /src\/runtime 不得依赖 plugins/);

  // 同样的依赖指向 `src/security/` → 绿。这一条是 T8 的核心断言：搬家的意义就是让它变合法。
  const moved = {
    ...tree,
    'src/security/net-guard.ts': ['export const guardedFetch = 1;'],
    'src/runtime/fetcher.ts': ["import { guardedFetch } from '../security/net-guard.js';", 'export const f = guardedFetch;'],
  };
  const ok = runGuard({ ...moved, 'scripts/check-arch-baseline.json': `${JSON.stringify(baseline, null, 2)}\n` });
  assert.equal(ok.status, 0, `runtime → security 不该红（那是搬家后的正规位置）：\n${ok.output}`);
});

test('不在基线里的文件长到 801 行 → 红；800 行整 → 绿', () => {
  const baseline = writeBaselineFor(cleanTree());
  const at800 = { ...cleanTree(), 'src/runtime/big.ts': moduleOf('export const big = 1;', 800) };
  const at801 = { ...cleanTree(), 'src/runtime/big.ts': moduleOf('export const big = 1;', 801) };

  const ok = runGuard({ ...at800, 'scripts/check-arch-baseline.json': `${JSON.stringify(baseline, null, 2)}\n` });
  assert.equal(ok.status, 0, `800 行是允许的（阈值是「超过 800」）：\n${ok.output}`);

  const red = runGuard({ ...at801, 'scripts/check-arch-baseline.json': `${JSON.stringify(baseline, null, 2)}\n` });
  assert.equal(red.status, 1, `801 行必须红：\n${red.output}`);
  assert.match(red.output, /超过 800 行且不在基线里/);
  assert.match(red.output, /src\/runtime\/big\.ts {2}801 行/);
});

test('基线文件比登记值多 1 行 → 红（棘轮不许再长）', () => {
  const withBig = { ...cleanTree(), 'src/runtime/big.ts': moduleOf('export const big = 1;', 900) };
  const baseline = writeBaselineFor(withBig) as { fileLines: Record<string, number> };
  assert.equal(baseline.fileLines['src/runtime/big.ts'], 900, '基线应当记下 900 这个当时值');

  const unchanged = runGuard({ ...withBig, 'scripts/check-arch-baseline.json': `${JSON.stringify(baseline, null, 2)}\n` });
  assert.equal(unchanged.status, 0, `和基线一样长应当通过：\n${unchanged.output}`);

  // 关键：901 仍然超过 800，所以它**不是**「新超长文件」，只能被「基线文件不许再长」抓住。
  const grown = { ...withBig, 'src/runtime/big.ts': moduleOf('export const big = 1;', 901) };
  const red = runGuard({ ...grown, 'scripts/check-arch-baseline.json': `${JSON.stringify(baseline, null, 2)}\n` });
  assert.equal(red.status, 1, `基线文件 +1 行必须红：\n${red.output}`);
  assert.match(red.output, /基线文件又长了/);
  assert.match(red.output, /901 行（基线 900，多了 1）/);
});

test('修掉一条违规但没划掉基线条目 → 同样红（洞不许留着）', () => {
  const tree = treeWithViolation();
  const baseline = writeBaselineFor(tree) as { imports: Record<string, string[]> };
  assert.ok(Object.keys(baseline.imports).length > 0, '铺底的树里应当有一条 db → runtime 违规');

  // 把那条 import 删掉，但基线原样留着。
  const cleaned = { ...tree, 'src/db/legacy.ts': ['export const legacy = 1;'] };
  const red = runGuard({ ...cleaned, 'scripts/check-arch-baseline.json': `${JSON.stringify(baseline, null, 2)}\n` });
  assert.equal(red.status, 1, `过时的基线条目必须红：\n${red.output}`);
  assert.match(red.output, /基线里的跨层违规已经不存在了/);
});

test('注入一个真值循环 → 红；同一条边写成 import type → 不红', () => {
  const baseline = writeBaselineFor(cleanTree());

  // a → b → a，两条都是值边：初始化会转圈。
  const cyclic = {
    ...cleanTree(),
    'src/runtime/a.ts': ["import { b } from './b.js';", 'export const a = b + 1;'],
    'src/runtime/b.ts': ["import { a } from './a.js';", 'export const b = 1;', 'void a;'],
  };
  const red = runGuard({ ...cyclic, 'scripts/check-arch-baseline.json': `${JSON.stringify(baseline, null, 2)}\n` });
  assert.equal(red.status, 1, `值循环必须红：\n${red.output}`);
  assert.match(red.output, /运行期值循环/);

  // 同一条回归边改成 import type：编译后擦除，运行期没有环。
  const typeOnly = {
    ...cleanTree(),
    'src/runtime/a.ts': ["import type { B } from './b.js';", 'export const a = 1;', 'export type A = B;'],
    'src/runtime/b.ts': ["import type { A } from './a.js';", 'export const b = 1;', 'export type BB = A;'],
  };
  const ok = runGuard({ ...typeOnly, 'scripts/check-arch-baseline.json': `${JSON.stringify(baseline, null, 2)}\n` });
  assert.equal(ok.status, 0, `import type 构成的「环」不算值循环：\n${ok.output}`);
});

test('空树不给合格证（扫不到源码时退出 2，不是 0）', () => {
  const result = runGuard({ 'scripts/placeholder.ts': ['export const x = 1;'] });
  assert.equal(result.status, 2, `空树必须拒绝：\n${result.output}`);
  assert.match(result.output, /没有扫到源码/);
});

test('src/db.ts 根文件新增一条 runtime 依赖 → 红（规则不能只盖住 src/db/ 目录）', () => {
  const tree = cleanTree();
  const baseline = writeBaselineFor(tree);
  const withRoot = {
    ...tree,
    'src/db.ts': ["import { thing } from './runtime/thing.js';", 'export const root = thing;'],
  };

  const result = runGuard({ ...withRoot, 'scripts/check-arch-baseline.json': `${JSON.stringify(baseline, null, 2)}\n` });
  assert.equal(result.status, 1, `src/db.ts 的跨层边必须红：\n${result.output}`);
  assert.match(result.output, /src\/db\.ts -> src\/runtime\/thing\.ts/);
  assert.match(result.output, /src\/db 不得依赖 src\/runtime/);
});

test('src/db/ 目录下的 runtime 依赖仍然红', () => {
  const tree = cleanTree();
  const baseline = writeBaselineFor(tree);
  const withDir = {
    ...tree,
    'src/db/nested.ts': ["import { thing } from '../runtime/thing.js';", 'export const nested = thing;'],
  };

  const result = runGuard({ ...withDir, 'scripts/check-arch-baseline.json': `${JSON.stringify(baseline, null, 2)}\n` });
  assert.equal(result.status, 1, `src/db/ 的跨层边必须仍然红：\n${result.output}`);
  assert.match(result.output, /src\/db\/nested\.ts -> src\/runtime\/thing\.ts/);
});

test('src/routes.ts 与 src/runtime.ts 根文件依赖 src/cli → 红（现在还没有这两个文件，规则要面向未来）', () => {
  const tree = {
    ...cleanTree(),
    'src/cli/upgrade.ts': ['export const upgrade = 1;'],
  };
  const baseline = writeBaselineFor(tree);
  const withRoots = {
    ...tree,
    'src/routes.ts': ["import { upgrade } from './cli/upgrade.js';", 'export const route = upgrade;'],
    'src/runtime.ts': ["import { upgrade } from './cli/upgrade.js';", 'export const entry = upgrade;'],
  };

  const result = runGuard({ ...withRoots, 'scripts/check-arch-baseline.json': `${JSON.stringify(baseline, null, 2)}\n` });
  assert.equal(result.status, 1, `根文件的 cli 依赖必须红：\n${result.output}`);
  assert.match(result.output, /src\/routes\.ts -> src\/cli\/upgrade\.ts/);
  assert.match(result.output, /src\/runtime\.ts -> src\/cli\/upgrade\.ts/);
});
