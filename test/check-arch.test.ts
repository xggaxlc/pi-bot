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
 * 用例分三组：
 * 1. 干净的小树 → 绿（证明红不是因为脚本永远红）；
 * 2. `src/db → src/runtime` 新边 → 红（跨层规则）；非基线文件长到 801 行 → 红（棘轮下界）；基线文件比登记值
 *    多 1 行 → 红（棘轮不许再长）；
 * 3. 值循环与它的**前条件**：注入一个真值循环 → 红（SCC），`import type` 造的同一条边**不**算循环；单文件
 *    import 自己（自环）→ 红；同名目录不许遮蔽同名文件（`lib/api.ts` 与 `lib/api/` 并存时 `../lib/api`
 *    必须落到 `.ts` 文件，否则边消失、环跟着消失）；解析不出来的相对 import → 红（不静默丢边）。
 *
 *    最后三条守的是「图里少了一整类边」的另外几种形态：`@/…` 别名写的 import（vite 的 `resolve.alias` /
 *    tsconfig 的 `paths`）必须进图，否则 `@/` 写法一普及，值循环与跨层规则会同时瞎掉；`.d.ts` 是合法模块，
 *    `import type … from './types'` 命中 `types.d.ts` 不该被当成悬空边；两者并存时按 TS 的优先级取 `.ts`。
 *
 * 这几条是补上的洞：守卫曾经用 `existsSync` 解析、按 `length > 1` 取 SCC，于是 `web/src` 上所有
 * `../lib/api` / `../types` 这类无扩展名 import 都被解析成目录，边整个消失 —— 于是「0 个值循环」在
 * 1339 条 import 里有一半根本没进图。守卫本身有洞时，它给出的「通过」比不检查更糟。
 *
 * 最后一条守 `--update`：它是唯一会写文件的路径，图不闭合时写下去的基线比真相小，必须拒绝。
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

test('src/server.ts 根文件依赖 src/cli → 红（server 也纳入禁引 cli 守卫）', () => {
  const tree = {
    ...cleanTree(),
    'src/cli/upgrade.ts': ['export const upgrade = 1;'],
  };
  const baseline = writeBaselineFor(tree);
  const withServer = {
    ...tree,
    'src/server.ts': ["import { upgrade } from './cli/upgrade.js';", 'export const server = upgrade;'],
  };

  const result = runGuard({ ...withServer, 'scripts/check-arch-baseline.json': `${JSON.stringify(baseline, null, 2)}\n` });
  assert.equal(result.status, 1, `src/server.ts 的 cli 依赖必须红：\n${result.output}`);
  assert.match(result.output, /src\/server\.ts -> src\/cli\/upgrade\.ts/);
  assert.match(result.output, /src\/routes \/ src\/runtime \/ src\/server 不得依赖 src\/cli/);
});

test('src/server.ts 依赖 src/cli/git-executable.ts 仍绿（allow 白名单保留）', () => {
  const tree = {
    ...cleanTree(),
    'src/cli/git-executable.ts': ['export function resolveGitExecutable() { return "git"; }'],
  };
  const baseline = writeBaselineFor(tree);
  const withServer = {
    ...tree,
    'src/server.ts': [
      "import { resolveGitExecutable } from './cli/git-executable.js';",
      'export const server = resolveGitExecutable;',
    ],
  };

  const result = runGuard({ ...withServer, 'scripts/check-arch-baseline.json': `${JSON.stringify(baseline, null, 2)}\n` });
  assert.equal(result.status, 0, `git-executable 白名单应放行：\n${result.output}`);
});

/**
 * 同名目录遮蔽：`lib/api.ts` 与 `lib/api/`（里面还有 `index.ts`）并存时，`import '../lib/api'` 必须落到
 * `lib/api.ts`。
 *
 * 断言方式是把两个失败模式都变成**看得见的红**：只要边被解析成目录（旧 `existsSync` 的行为），它就从图里
 * 消失，`api.ts ↔ api/client.ts` 这个真环会报 0 个循环、守卫还绿。所以这里必须红，且报的是「值循环」。
 */
test('同名目录不遮蔽同名文件：`../lib/api` 落到 lib/api.ts，由它构成的环必须红', () => {
  const clean = {
    ...cleanTree(),
    'web/src/lib/api.ts': ["import { client } from './api/client';", 'export const api = 1;', 'void client;'],
    // 目录里也有一份 `index.ts`：它让「裸路径 → 目录」和「index 解析」两条老路都看起来像个合法答案。
    'web/src/lib/api/index.ts': ['export const fromIndex = 1;'],
    'web/src/lib/api/client.ts': ['export const client = 1;'],
  };
  const baseline = writeBaselineFor(clean);

  const cyclic = {
    ...clean,
    'web/src/lib/api/client.ts': ["import { api } from '../api';", 'export const client = api;'],
  };
  const red = runGuard({ ...cyclic, 'scripts/check-arch-baseline.json': `${JSON.stringify(baseline, null, 2)}\n` });

  assert.equal(red.status, 1, `../lib/api 指向 lib/api.ts 时这里是个真环，必须红：\n${red.output}`);
  assert.match(red.output, /运行期值循环/);
  assert.match(red.output, /web\/src\/lib\/api\.ts/);
  assert.match(red.output, /web\/src\/lib\/api\/client\.ts/);
  // 环里只能是那两个文件：`api/index.ts` 借道出现说明解析又滑回目录了。
  assert.doesNotMatch(red.output, /api\/index\.ts/, `解析不该落到目录里的 index.ts：\n${red.output}`);
  // 也不是靠「悬空边」这条借口红的 —— 那条边必须真的落在文件上。
  assert.doesNotMatch(red.output, /解析不到模块文件/, `边必须解析成功：\n${red.output}`);
});

/**
 * 自环：一个文件 import 自己。Tarjan 给它的也是一个单点分量，和「没有环的孤立节点」长得一样 —— 所以旧代码
 * 那句 `filter(component => component.length > 1)` 把它连同注释里的承诺一起丢了。
 */
test('单文件 import 自己 → 红（自环也是值循环）', () => {
  const baseline = writeBaselineFor(cleanTree());
  const tree = {
    ...cleanTree(),
    'web/src/lib/selfish.ts': ["import { me } from './selfish';", 'export const me = 1;'],
  };
  const red = runGuard({ ...tree, 'scripts/check-arch-baseline.json': `${JSON.stringify(baseline, null, 2)}\n` });

  assert.equal(red.status, 1, `自环必须红：\n${red.output}`);
  assert.match(red.output, /运行期值循环/);
  assert.match(red.output, /web\/src\/lib\/selfish\.ts（import 自己）/);
});

/**
 * 图必须闭合。解析不出来的相对 import 一旦被静默丢弃，环就从那条边上漏掉 —— 这正是上面两个 bug 能潜伏这么久的
 * 原因。所以它本身必须是红，而且要指名道姓。
 */
test('解析不出来的相对 import → 红（不许静默丢边）', () => {
  const baseline = writeBaselineFor(cleanTree());
  const tree = {
    ...cleanTree(),
    'web/src/lib/ghost.ts': ["import { missing } from './does-not-exist';", 'export const ghost = missing;'],
  };
  const red = runGuard({ ...tree, 'scripts/check-arch-baseline.json': `${JSON.stringify(baseline, null, 2)}\n` });

  assert.equal(red.status, 1, `悬空边必须红：\n${red.output}`);
  assert.match(red.output, /解析不到模块文件/);
  assert.match(red.output, /web\/src\/lib\/ghost\.ts → \.\/does-not-exist/);
});

test('样式表不是模块：`import "./index.css"` 不算悬空边', () => {
  const baseline = writeBaselineFor(cleanTree());
  const tree = {
    ...cleanTree(),
    'web/src/index.css': ['body {}'],
    'web/src/main.tsx': ["import './index.css';", 'export const main = 1;'],
  };
  const ok = runGuard({ ...tree, 'scripts/check-arch-baseline.json': `${JSON.stringify(baseline, null, 2)}\n` });
  assert.equal(ok.status, 0, `样式表 import 不该被当成解析失败：\n${ok.output}`);
});

/**
 * `--update` 是唯一会写文件的操作，它的危险在于「把当前状态当成真相」。图不闭合时少算的边会少算违规，
 * 写下去的基线于是比真相小 —— 所以有悬空边时必须拒绝重写，而不是边报警边把话记进基线。
 */
test('--update 遇到悬空边 → 拒绝重写基线（退出 1，文件不落盘）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-arch-update-'));
  try {
    fs.mkdirSync(path.join(root, 'src', 'runtime'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'runtime', 'a.ts'), "import { x } from './nope';\nexport const y = x;\n");

    let status = 0;
    let output = '';
    try {
      output = execFileSync(process.execPath, [scriptPath, '--root', root, '--update'], {
        cwd: root,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      const failure = error as { status?: number; stdout?: string; stderr?: string };
      status = failure.status ?? -1;
      output = `${failure.stdout ?? ''}${failure.stderr ?? ''}`;
    }

    assert.equal(status, 1, `有悬空边时 --update 必须拒绝：\n${output}`);
    assert.match(output, /拒绝重写基线/);
    assert.equal(
      fs.existsSync(path.join(root, 'scripts', 'check-arch-baseline.json')),
      false,
      '拒绝之后不该留下半份基线',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/**
 * `@/…` 别名必须先变成图里的边，否则「值循环」和跨层规则都对它免疫 —— 而它正是官方配置推荐的写法
 * （`web/vite.config.ts` 的 `resolve.alias`、`web/tsconfig.json` 的 `paths` 都指向 `web/src`）。
 *
 * 抓法是造一个**只由别名边构成**的真环：解析器若把 `@/` 当裸包名丢掉，两条边一起消失，环也消失，守卫还绿。
 */
test('`@/` 别名构成的值循环 → 红（别名边必须进图）', () => {
  const baseline = writeBaselineFor(cleanTree());
  const tree = {
    ...cleanTree(),
    'web/src/lib/aliasA.ts': ["import { b } from '@/lib/aliasB';", 'export const a = b;'],
    'web/src/lib/aliasB.ts': ["import { a } from '@/lib/aliasA';", 'export const b = 1;', 'void a;'],
  };
  const red = runGuard({ ...tree, 'scripts/check-arch-baseline.json': `${JSON.stringify(baseline, null, 2)}\n` });

  assert.equal(red.status, 1, `@/ 造的值循环必须红：\n${red.output}`);
  assert.match(red.output, /运行期值循环/);
  assert.match(red.output, /web\/src\/lib\/aliasA\.ts/);
  assert.match(red.output, /web\/src\/lib\/aliasB\.ts/);
});

/**
 * 反方向：别名**不是**裸包名。`@/lib/target` 必须解析成 `web/src/lib/target.ts` 这条边进图；
 * 同时 `@radix-ui/react-dialog`、`react`、`node:fs` 这类 npm scope / 裸包名仍然一条边都不进。
 *
 * 断言方式用**边的条数**：SQL 式的「没有报错」两件事都满足（丢边不报错，丢包名也不报错），只有数出来才算。
 */
test('别名边进图、npm scope 与裸包名不进图（按边数断言，别名读配置不硬编码）', () => {
  const tree = {
    ...cleanTree(),
    // 别名表从配置里读：这里给一个和真实仓库同形状的 `paths`，顺便证明解析器不是把 `@/` 写死在代码里。
    'web/tsconfig.json': [
      '{',
      '  "compilerOptions": { "paths": { "@/*": ["./src/*"], "~/*": ["./src/*"] } },',
      '  "include": ["src"]',
      '}',
    ],
    'web/src/lib/usesAlias.ts': ["import { target } from '@/lib/target';", 'export const uses = target;'],
    'web/src/lib/usesTilde.ts': ["import { target } from '~/lib/target';", 'export const tilde = target;'],
    'web/src/lib/target.ts': ['export const target = 1;'],
    // 这些在语法上都以 `@` 开头（`@radix-ui` 还带斜杠），但它们是 npm 包，不该变成仓库内的边。
    'web/src/lib/usesPackages.ts': [
      "import { Dialog } from '@radix-ui/react-dialog';",
      "import { useState } from 'react';",
      "import fs from 'node:fs';",
      'export const packages = [Dialog, useState, fs];',
    ],
  };
  const ok = runGuard(tree);
  assert.equal(ok.status, 0, `别名与包名都不该红：\n${ok.output}`);
  // 别名是项目内的：`src/` 里写 `@/x` 不该被凭空解析成 `web/src/x`（tsc 那边本来就是 TS2307）。
  const wrongProject = runGuard({
    ...tree,
    'src/db/usesWebAlias.ts': ["import { target } from '@/lib/target';", 'export const wrong = target;'],
  });
  assert.equal(wrongProject.status, 0, `src/ 里的 @/ 不该被当成 web 的边：\n${wrongProject.output}`);
  assert.match(wrongProject.output, /3 条依赖边/, `src/ 里的 @/ 不该多出边：\n${wrongProject.output}`);

  // cleanTree 自己有一条边（src/db/thing.ts → src/domain/thing.ts），加上两条别名边，正好 3 条。
  // 多了说明 npm 包名被当成边，少了说明别名边被丢掉（或没读配置里的第二个前缀）。
  const edges = /(\d+) 条依赖边/.exec(ok.output)?.[1];
  assert.equal(edges, '3', `边数必须是 3（1 条相对 + 2 条别名）：\n${ok.output}`);

  // 别名边同样受「图必须闭合」约束：指向不存在模块的 `@/…` 必须红，不能因为「不是相对路径」被静默丢掉。
  const missing = {
    ...cleanTree(),
    'web/src/lib/brokenAlias.ts': ["import { nope } from '@/lib/does-not-exist';", 'export const broken = nope;'],
  };
  const red = runGuard(missing);
  assert.equal(red.status, 1, `解析不到的别名 import 必须红：\n${red.output}`);
  assert.match(red.output, /解析不到模块文件/);
  assert.match(red.output, /web\/src\/lib\/brokenAlias\.ts → @\/lib\/does-not-exist/);
});

/**
 * 分层的 `to` 侧也要照顾目录根文件。`from` 侧早就写了 `(?:\\.ts$|\\/)`，`to` 侧只写了尾斜杠 —— 于是将来
 * 有人建一个 `src/runtime.ts` 当 barrel，`src/db/x.ts → ../runtime.js` 这条违规在规则里根本匹配不到。
 *
 * 夹具先把 `src/runtime.ts` 造出来：不造的话这条 import 会以「悬空边」变红，红的理由就不是规则了。
 */
test('跨层规则的 to 侧覆盖目录根文件：src/db/ → src/runtime.ts → 红', () => {
  const tree = {
    ...cleanTree(),
    'src/runtime.ts': ['export const entry = 1;'],
  };
  const baseline = writeBaselineFor(tree);
  const withRoot = {
    ...tree,
    'src/db/probe.ts': ["import { entry } from '../runtime.js';", 'export const probe = entry;'],
  };

  const red = runGuard({ ...withRoot, 'scripts/check-arch-baseline.json': `${JSON.stringify(baseline, null, 2)}\n` });
  assert.equal(red.status, 1, `指向 src/runtime.ts 的跨层边必须红：\n${red.output}`);
  assert.match(red.output, /src\/db\/probe\.ts -> src\/runtime\.ts/);
  assert.match(red.output, /src\/db 不得依赖 src\/runtime/);
  // 不能靠悬空边红：那条边必须真的解析到了文件。
  assert.doesNotMatch(red.output, /解析不到模块文件/);
});

/**
 * `.d.ts` 是合法模块。一个纯类型的边界文件（`decls.d.ts` + `import type … from './decls'`）以前会让解析器
 * 落到裸路径 `web/src/decls`（不是文件）→ 报「悬空边」→ 门禁变红。那不是发现了问题，是假阳性。
 */
test('`./decls` 命中 `decls.d.ts` → 不算悬空边', () => {
  const baseline = writeBaselineFor(cleanTree());
  const tree = {
    ...cleanTree(),
    'web/src/decls.d.ts': ['export type A = number;'],
    'web/src/usesDecls.ts': ["import type { A } from './decls';", 'export const a = 1 as A;'],
  };
  const ok = runGuard({ ...tree, 'scripts/check-arch-baseline.json': `${JSON.stringify(baseline, null, 2)}\n` });
  assert.equal(ok.status, 0, `.d.ts 不该被当成悬空边：\n${ok.output}`);
  assert.doesNotMatch(ok.output, /解析不到模块文件/);
});

/**
 * 实现文件优先于声明文件（TS 的解析顺序）。断言方式：让 `pick/b.ts` 与 `pick/a.ts` 构成真环，再放一份
 * `pick/b.d.ts`。解析到 `.ts` 就还是环（红）；解析到 `.d.ts` 环就断了（绿）—— 「绿」才是错的那个。
 */
test('同名 `.ts` 与 `.d.ts` 并存 → 解析到 `.ts`', () => {
  const baseline = writeBaselineFor(cleanTree());
  const tree = {
    ...cleanTree(),
    'web/src/pick/a.ts': ["import { b } from './b';", 'export const a = b;'],
    'web/src/pick/b.ts': ["import { a } from './a';", 'export const b = 1;', 'void a;'],
    'web/src/pick/b.d.ts': ['export type B = number;'],
  };
  const red = runGuard({ ...tree, 'scripts/check-arch-baseline.json': `${JSON.stringify(baseline, null, 2)}\n` });

  assert.equal(red.status, 1, `解析到 .ts 时这里是个真环，必须红：\n${red.output}`);
  assert.match(red.output, /web\/src\/pick\/b\.ts/);
  assert.doesNotMatch(red.output, /pick\/b\.d\.ts/, `边不该落到声明文件上：\n${red.output}`);
});

test('src/routes 不得依赖 src/server → 红', () => {
  const tree = {
    ...cleanTree(),
    'src/server.ts': ['export const app = {};'],
    'src/routes/demo.ts': ["import type { app } from '../server.js';", 'export type AppRef = typeof app;'],
  };
  const red = runGuard({ ...tree, 'scripts/check-arch-baseline.json': JSON.stringify({ imports: {}, fileLines: {} }) });
  assert.equal(red.status, 1, red.output);
  assert.match(red.output, /src\/routes 不得依赖 src\/server/);
});

test('src/routes 不得依赖 src/runtime/platform.ts（value 与 type 均红）', () => {
  for (const [label, line] of [
    ['type', "import type { Platform } from '../runtime/platform.js';"],
    ['value', "import { TRANSCRIPT_WINDOW_DEFAULT } from '../runtime/platform.js';"],
  ] as const) {
    const tree = {
      ...cleanTree(),
      'src/runtime/platform.ts': ['export class Platform {}', 'export const TRANSCRIPT_WINDOW_DEFAULT = 200;'],
      'src/routes/demo.ts': [line, 'export const ok = true;'],
    };
    const red = runGuard({ ...tree, 'scripts/check-arch-baseline.json': JSON.stringify({ imports: {}, fileLines: {} }) });
    assert.equal(red.status, 1, `routes -> platform (${label}) 必须红：\n${red.output}`);
    assert.match(red.output, /src\/routes 不得依赖 src\/runtime\/platform\.ts/);
  }
});

test('src/contracts 不得引入 node:* / hono / @earendil-works/* 或域实现 → 红', () => {
  const tree1 = {
    ...cleanTree(),
    'src/contracts/bad-ext.ts': ["import fs from 'node:fs';", 'export const x = typeof fs;'],
  };
  const red1 = runGuard({ ...tree1, 'scripts/check-arch-baseline.json': JSON.stringify({ imports: {}, fileLines: {} }) });
  assert.equal(red1.status, 1, red1.output);
  assert.match(red1.output, /src\/contracts 禁止的外部运行时依赖/);

  const tree2 = {
    ...cleanTree(),
    'src/contracts/bad-int.ts': ["import type { tableName } from '../domain/thing.js';", 'export type T = typeof tableName;'],
  };
  const red2 = runGuard({ ...tree2, 'scripts/check-arch-baseline.json': JSON.stringify({ imports: {}, fileLines: {} }) });
  assert.equal(red2.status, 1, red2.output);
  assert.match(red2.output, /src\/contracts 不得依赖契约目录外的仓库模块/);
});

test('src/ops 不得依赖 src/cli / src/routes / src/runtime / src/server / src/config.ts → 红', () => {
  const cases: Array<[string, string, Record<string, string[]>]> = [
    ['config', '../config.js', { 'src/config.ts': ['export const PATHS = {};'] }],
    ['cli', '../cli/foo.js', { 'src/cli/foo.ts': ['export const foo = 1;'] }],
    ['routes', '../routes/bar.js', { 'src/routes/bar.ts': ['export const bar = 1;'] }],
    ['runtime', '../runtime/baz.js', { 'src/runtime/baz.ts': ['export const baz = 1;'] }],
    ['server', '../server.js', { 'src/server.ts': ['export const app = {};'] }],
  ];
  for (const [label, specifier, extra] of cases) {
    const tree = {
      ...cleanTree(),
      ...extra,
      'src/ops/probe.ts': [`import '${specifier}';`, 'export const x = 1;'],
    };
    const red = runGuard({ ...tree, 'scripts/check-arch-baseline.json': JSON.stringify({ imports: {}, fileLines: {} }) });
    assert.equal(red.status, 1, `ops -> ${label} 必须红：\n${red.output}`);
    assert.match(red.output, /src\/ops 不得依赖 src\/cli \/ src\/routes \/ src\/runtime \/ src\/server \/ src\/config\.ts/);
  }
});

test('kernel-plugins 不得直接依赖宿主内部实现；允许 pi-bot/kernel、pi-bot/client 与 src/contracts', () => {
  const forbidden: Array<[string, string, Record<string, string[]>]> = [
    ['runtime', '../../src/runtime/baz.js', { 'src/runtime/baz.ts': ['export const baz = 1;'] }],
    ['routes', '../../src/routes/bar.js', { 'src/routes/bar.ts': ['export const bar = 1;'] }],
    ['db', '../../src/db/store.js', { 'src/db/store.ts': ['export const store = 1;'] }],
    ['server', '../../src/server.js', { 'src/server.ts': ['export const app = {};'] }],
    ['cli', '../../src/cli/foo.js', { 'src/cli/foo.ts': ['export const foo = 1;'] }],
    ['ops', '../../src/ops/bak.js', { 'src/ops/bak.ts': ['export const bak = 1;'] }],
    ['web', '../../' + 'web/src/util.js', { 'web/src/util.ts': ['export const util = 1;'] }],
  ];
  for (const [label, specifier, extra] of forbidden) {
    const tree = {
      ...cleanTree(),
      ...extra,
      'kernel-plugins/demo/index.ts': [`import '${specifier}';`, 'export const x = 1;'],
    };
    const red = runGuard({ ...tree, 'scripts/check-arch-baseline.json': JSON.stringify({ imports: {}, fileLines: {} }) });
    assert.equal(red.status, 1, `kernel-plugins -> ${label} 必须红：\n${red.output}`);
    assert.match(red.output, /kernel-plugins 不得直接依赖宿主内部实现/);
  }

  const allowedTree = {
    ...cleanTree(),
    'src/contracts/shared.ts': ['export type Shared = string;'],
    'src/kernel/public.ts': ['export const k = 1;'],
    'kernel-plugins/tsconfig.json': [
      JSON.stringify({
        compilerOptions: {
          paths: {
            'pi-bot/kernel': ['../src/kernel/public.ts'],
            'pi-bot/client': ['./types/pi-bot-client.d.ts'],
          },
        },
      }),
    ],
    'kernel-plugins/types/pi-bot-client.d.ts': ["declare module 'pi-bot/client' { export const a: number; }"],
    'kernel-plugins/demo/index.ts': [
      "import { k } from 'pi-bot/kernel';",
      "import type { Shared } from '../../src/contracts/shared.js';",
      'export const x: Shared = String(k);',
    ],
    'kernel-plugins/demo/client.ts': ["import { a } from 'pi-bot/client';", 'export const c = a;'],
  };
  const ok = runGuard({ ...allowedTree, 'scripts/check-arch-baseline.json': JSON.stringify({ imports: {}, fileLines: {} }) });
  assert.equal(ok.status, 0, `kernel-plugins 合法边界导入必须绿：\n${ok.output}`);
});

test('TSImportType（import(...).Type）被识别为 type 边：跨层规则拦红、合法路径绿、不构成值循环', () => {
  const redTree = {
    ...cleanTree(),
    'src/runtime/platform.ts': ['export interface Platform { ok: boolean }'],
    'src/routes/demo.ts': [
      "export type Dep = import('../runtime/platform.js').Platform;",
    ],
  };
  const red = runGuard({ ...redTree, 'scripts/check-arch-baseline.json': JSON.stringify({ imports: {}, fileLines: {} }) });
  assert.equal(red.status, 1, `TSImportType 指向 platform.ts 必须红：\n${red.output}`);
  assert.match(red.output, /src\/routes\/demo\.ts -> src\/runtime\/platform\.ts/);
  assert.match(red.output, /\[type\]/);
  assert.match(red.output, /src\/routes 不得依赖 src\/runtime\/platform\.ts/);

  const greenTree = {
    ...cleanTree(),
    'src/contracts/shared.ts': ['export interface Shared { ok: boolean }'],
    'src/routes/demo.ts': [
      "export type Dep = import('../contracts/shared.js').Shared;",
    ],
  };
  const ok = runGuard({ ...greenTree, 'scripts/check-arch-baseline.json': JSON.stringify({ imports: {}, fileLines: {} }) });
  assert.equal(ok.status, 0, `TSImportType 指向合法 contracts 必须绿：\n${ok.output}`);

  // 互相用 TSImportType 引用不构成运行期值循环
  const typeCycle = {
    ...cleanTree(),
    'src/runtime/a.ts': ["export type A = import('./b.js').B;", 'export const a = 1;'],
    'src/runtime/b.ts': ["export type B = import('./a.js').A;", 'export const b = 1;'],
  };
  const okCycle = runGuard({ ...typeCycle, 'scripts/check-arch-baseline.json': JSON.stringify({ imports: {}, fileLines: {} }) });
  assert.equal(okCycle.status, 0, `TSImportType 不得计为值循环：\n${okCycle.output}`);
});

test('TSImportEqualsDeclaration 与字面量 require() 被识别为依赖边；非字面量或属性方法 require 不误报', () => {
  const cases: Array<[string, string, string]> = [
    ['import-equals', "import rt = require('../runtime/thing.js'); export const x = rt;", '[value]'],
    ['import-type-equals', "import type rt = require('../runtime/thing.js'); export type X = typeof rt;", '[type]'],
    ['export-import-equals', "export import rt = require('../runtime/thing.js');", '[value]'],
    ['require-literal', "const rt = require('../runtime/thing.js'); export const x = rt;", '[value]'],
    ['require-template', 'const rt = require(`../runtime/thing.js`); export const x = rt;', '[value]'],
  ];
  for (const [label, line, expectedKind] of cases) {
    const tree = {
      ...cleanTree(),
      'src/db/leak.ts': [line],
    };
    const red = runGuard({ ...tree, 'scripts/check-arch-baseline.json': JSON.stringify({ imports: {}, fileLines: {} }) });
    assert.equal(red.status, 1, `${label} 跨层依赖必须红：\n${red.output}`);
    assert.match(red.output, /src\/db\/leak\.ts -> src\/runtime\/thing\.ts/);
    assert.ok(red.output.includes(expectedKind), `${label} 期望标记 ${expectedKind}，实际：\n${red.output}`);
    assert.match(red.output, /src\/db 不得依赖 src\/runtime/);
  }

  // `obj.require(...)` 与变量参数 `require(name)` 不是静态模块边，不应误报
  const cleanRequire = {
    ...cleanTree(),
    'src/db/safe.ts': [
      "const obj = { require: (s: string) => s };",
      "export const a = obj.require('../runtime/thing.js');",
      "declare const req: (s: string) => unknown;",
      "const name = '../runtime/thing.js';",
      'export const b = req(name);',
    ],
  };
  const ok = runGuard({ ...cleanRequire, 'scripts/check-arch-baseline.json': JSON.stringify({ imports: {}, fileLines: {} }) });
  assert.equal(ok.status, 0, `obj.require 或动态参数不应误报：\n${ok.output}`);

  // 词法绑定遮蔽 `require`（#1266）：参数/局部变量/导入/catch 等同名回调不是模块依赖
  const shadowedTree = {
    ...cleanTree(),
    'src/routes/helper.ts': ['export const a = (label: string) => label;'],
    'src/routes/a.ts': [
      "import { a as require } from './helper.js';",
      'export const viaImport = require("./from-import");',
    ],
    'src/routes/shadowed.ts': [
      'export function param(require: (label: string) => void) {',
      '  require("./label");',
      '  return () => require("./nested");',
      '}',
      'export const arrow = (require: (label: string) => void) => require("./arrow");',
      'export const destructured = ({ require }: { require: (label: string) => void }) => require("./obj");',
      'export const renamed = ({ fn: require }: { fn: (label: string) => void }) => require("./renamed");',
      'export const defaulted = (require = (label: string) => label) => require("./default");',
      'export function localConst(fn: (label: string) => void) {',
      '  const require = fn;',
      '  require("./const");',
      '}',
      'export function hoistedVar(fn: (label: string) => void) {',
      '  require("./before-var");',
      '  if (Math.random() > 0.5) {',
      '    var require = fn;',
      '  }',
      '}',
      'export function localLet(fn: (label: string) => void) {',
      '  let require = fn;',
      '  require("./let");',
      '}',
      'export function localFn() {',
      '  function require(_label: string) {}',
      '  require("./fn");',
      '}',
      'export const namedFnExpr = function require(_label: string) { require("./fn-expr"); };',
      'export class CtorParam {',
      '  constructor(private require: (label: string) => void) {',
      '    require("./ctor");',
      '  }',
      '}',
      'export function inCatch() {',
      '  try {} catch (require) {',
      '    require("./catch");',
      '  }',
      '}',
      'export function inForOf(fns: Array<(label: string) => void>) {',
      '  for (const require of fns) require("./for-of");',
      '}',
      'export function inSwitch(x: number, fn: (label: string) => void) {',
      '  switch (x) {',
      '    case 1: {',
      '      const require = fn;',
      '      require("./switch-block");',
      '      break;',
      '    }',
      '    case 2: {',
      '      break;',
      '    }',
      '  }',
      '}',
      'export function inSwitchShared(x: number, fn: (label: string) => void) {',
      '  switch (x) {',
      '    case 1:',
      '      const require = fn;',
      '      void require;',
      '      break;',
      '    case 2:',
      '      require("./switch-shared");',
      '      break;',
      '  }',
      '}',
    ],
  };
  const shadowedOk = runGuard({ ...shadowedTree, 'scripts/check-arch-baseline.json': JSON.stringify({ imports: {}, fileLines: {} }) });
  assert.equal(shadowedOk.status, 0, `同名 require 局部绑定不应误报：\n${shadowedOk.output}`);
  // 边数仅包含 cleanTree 的 1 条边 + src/routes/a.ts → src/routes/helper.ts 的 1 条 import 边
  assert.match(shadowedOk.output, /2 条依赖边/, `局部 require 调用不应计入依赖边：\n${shadowedOk.output}`);

  // 作用域之外、属性键同名、纯类型导入、类型注解参数与 declare 环境声明仍按真实 require 检查
  const stillCheckedCases: Array<[string, string[]]> = [
    [
      'sibling-function',
      [
        'export function f(require: (label: string) => void) { require("./label"); }',
        "export function g() { return require('../runtime/thing.js'); }",
      ],
    ],
    [
      'object-pattern-key-only',
      [
        'export function f({ require: req }: { require: (label: string) => void }) {',
        '  void req;',
        "  return require('../runtime/thing.js');",
        '}',
      ],
    ],
    [
      'type-only-import-named-require',
      [
        "import type { tableName as require } from '../domain/thing.js';",
        'export type T = typeof require;',
        "export const real = require('../runtime/thing.js');",
      ],
    ],
    [
      'inline-type-import-named-require',
      [
        "import { type tableName as require } from '../domain/thing.js';",
        "export const real = require('../runtime/thing.js');",
      ],
    ],
    [
      'type-annotation-param',
      [
        'export function f(cb: (require: string) => void) {',
        '  void cb;',
        "  return require('../runtime/thing.js');",
        '}',
      ],
    ],
    [
      'after-catch-param',
      [
        'export function f() {',
        '  try {} catch (require) {}',
        "  return require('../runtime/thing.js');",
        '}',
      ],
    ],
    [
      'try-block-before-catch-param',
      [
        'export function f() {',
        "  try { return require('../runtime/thing.js'); } catch (require) { return null; }",
        '}',
      ],
    ],
    [
      'ambient-declare-const',
      [
        'declare const require: (id: string) => unknown;',
        "export const real = require('../runtime/thing.js');",
      ],
    ],
    [
      'ambient-declare-function',
      [
        'declare function require(id: string): unknown;',
        "export const real = require('../runtime/thing.js');",
      ],
    ],
    [
      'after-inner-block',
      [
        'export function f(fn: (label: string) => void) {',
        '  { const require = fn; require("./label"); }',
        "  return require('../runtime/thing.js');",
        '}',
      ],
    ],
  ];
  for (const [label, lines] of stillCheckedCases) {
    const tree = {
      ...cleanTree(),
      'src/db/leak.ts': lines,
    };
    const red = runGuard({ ...tree, 'scripts/check-arch-baseline.json': JSON.stringify({ imports: {}, fileLines: {} }) });
    assert.equal(red.status, 1, `${label} 中的真实 require 必须继续被拦截：\n${red.output}`);
    assert.match(red.output, /src\/db\/leak\.ts -> src\/runtime\/thing\.ts/);
    assert.match(red.output, /src\/db 不得依赖 src\/runtime/);
  }
});

test('createRequire 真实加载器与 switch 判别式依赖不得被误当成 require 遮蔽（#1270）', () => {
  const baseTree = {
    'src/runtime/thing.js': ['export const thing = 1;'],
    'scripts/check-arch-baseline.json': JSON.stringify({ imports: {}, fileLines: {} }),
  };

  const mustReportCases: Array<[string, string, string[]]> = [
    [
      'createRequire-const-js',
      'src/db/a.js',
      [
        'import { createRequire } from "node:module";',
        'const require = createRequire(import.meta.url);',
        'export const value = require("../runtime/thing.js");',
      ],
    ],
    [
      'createRequire-let-js',
      'src/db/a.js',
      [
        "import { createRequire } from 'node:module';",
        'let require = createRequire(import.meta.url);',
        'export const value = require("../runtime/thing.js");',
      ],
    ],
    [
      'createRequire-var-module-specifier',
      'src/db/a.js',
      [
        "import { createRequire } from 'module';",
        'var require = createRequire(import.meta.url);',
        'export const value = require("../runtime/thing.js");',
      ],
    ],
    [
      'createRequire-aliased-import',
      'src/db/a.js',
      [
        "import { createRequire as makeRequire } from 'node:module';",
        'const require = makeRequire(import.meta.url);',
        'export const value = require("../runtime/thing.js");',
      ],
    ],
    [
      'createRequire-default-module',
      'src/db/a.js',
      [
        "import module from 'node:module';",
        'const require = module.createRequire(import.meta.url);',
        'export const value = require("../runtime/thing.js");',
      ],
    ],
    [
      'createRequire-namespace-module',
      'src/db/a.js',
      [
        "import * as module from 'node:module';",
        'const require = module.createRequire(import.meta.url);',
        'export const value = require("../runtime/thing.js");',
      ],
    ],
    [
      'createRequire-ts-assertion',
      'src/db/a.ts',
      [
        "import { createRequire } from 'node:module';",
        'export const require = createRequire(import.meta.url) as (id: string) => unknown;',
        'export const value = require("../runtime/thing.js");',
      ],
    ],
    [
      'switch-discriminant-before-case-const',
      'src/db/a.js',
      [
        'switch (require("../runtime/thing.js")) { case 0: const require = id => id; void require; }',
      ],
    ],
    [
      'switch-discriminant-with-createRequire-and-shadowed-cases',
      'src/db/a.js',
      [
        'import { createRequire } from "node:module";',
        'const require = createRequire(import.meta.url);',
        'switch (require("../runtime/thing.js")) {',
        '  case 0:',
        '    const require = id => id;',
        '    require("./case-shadowed");',
        '    break;',
        '  case 1:',
        '    require("./shared-case-shadowed");',
        '    break;',
        '}',
      ],
    ],
    [
      'switch-discriminant-with-var-createRequire',
      'src/db/a.js',
      [
        'import { createRequire } from "node:module";',
        'switch (require("../runtime/thing.js")) {',
        '  case 0:',
        '    var require = createRequire(import.meta.url);',
        '    void require;',
        '}',
      ],
    ],
  ];

  for (const [label, filePath, lines] of mustReportCases) {
    const red = runGuard({ ...baseTree, [filePath]: lines });
    assert.equal(red.status, 1, `${label} 必须报跨层违规：\n${red.output}`);
    assert.match(red.output, new RegExp(`${filePath.replace('.', '\\.')} -> src/runtime/thing\\.js`));
    assert.match(red.output, /src\/db 不得依赖 src\/runtime/);
    assert.match(red.output, /1 条依赖边/, `${label} 仅应计入 1 条真实依赖边：\n${red.output}`);
  }

  // 非 node:module 来源、纯类型导入与外层已遮蔽的 switch 判别式仍按普通遮蔽处理，不计为依赖
  const stillShadowedCases: Array<[string, Record<string, string | string[]>]> = [
    [
      'fake-createRequire-import',
      {
        'src/db/fake.js': ['export const createRequire = () => (id) => id;'],
        'src/db/a.js': [
          "import { createRequire } from './fake.js';",
          'const require = createRequire(import.meta.url);',
          'export const value = require("../runtime/thing.js");',
        ],
      },
    ],
    [
      'type-only-createRequire-import',
      {
        'src/db/a.ts': [
          "import type { createRequire } from 'node:module';",
          'declare const createRequire: (url: string) => (id: string) => string;',
          'const require = createRequire(import.meta.url);',
          'export const value = require("../runtime/thing.js");',
        ],
      },
    ],
    [
      'createRequire-overridden-by-inner-param',
      {
        'src/db/a.ts': [
          "import { createRequire } from 'node:module';",
          'const require = createRequire(import.meta.url);',
          'export function f(require: (id: string) => string) {',
          '  return require("../runtime/thing.js");',
          '}',
          'void require;',
        ],
      },
    ],
    [
      'outer-shadowed-switch-discriminant',
      {
        'src/db/a.js': [
          'export function f(require) {',
          '  switch (require("../runtime/thing.js")) {',
          '    case 0: break;',
          '  }',
          '}',
        ],
      },
    ],
  ];
  for (const [label, extraFiles] of stillShadowedCases) {
    const ok = runGuard({ ...baseTree, ...extraFiles });
    assert.equal(ok.status, 0, `${label} 不应误报：\n${ok.output}`);
  }
});

test('createRequire 工厂名与 module 命名空间被局部绑定遮蔽后不计为依赖（#1274）', () => {
  const baseTree = {
    'src/runtime/thing.js': ['export const thing = 1;'],
    'scripts/check-arch-baseline.json': JSON.stringify({ imports: {}, fileLines: {} }),
  };

  // 被遮蔽的工厂名/命名空间：不应提取 ./label（否则既多记边，也会触发悬空边误报）
  const shadowedCases: Array<[string, string, string[]]> = [
    [
      'aliased-factory-param',
      'src/db/a.js',
      [
        'import { createRequire as make } from "node:module";',
        'export const loader = make(import.meta.url);',
        'export function f(make) {',
        '  const require = make(import.meta.url);',
        '  return require("./label");',
        '}',
      ],
    ],
    [
      'namespace-param',
      'src/db/a.js',
      [
        'import * as m from "node:module";',
        'export function f(m) {',
        '  const require = m.createRequire(import.meta.url);',
        '  return require("./label");',
        '}',
      ],
    ],
    [
      'default-module-param',
      'src/db/a.js',
      [
        'import m from "node:module";',
        'export function f(m) {',
        '  const require = m.createRequire(import.meta.url);',
        '  return require("./label");',
        '}',
      ],
    ],
    [
      'factory-local-bindings',
      'src/db/a.js',
      [
        'import { createRequire as make } from "node:module";',
        'import * as m from "node:module";',
        'export function localConst(cb) {',
        '  const make = cb;',
        '  const require = make(import.meta.url);',
        '  return require("./const-make");',
        '}',
        'export function localLet(cb) {',
        '  let m = cb;',
        '  const require = m.createRequire(import.meta.url);',
        '  return require("./let-ns");',
        '}',
        'export function hoistedVar(cb) {',
        '  const require = make(import.meta.url);',
        '  if (Math.random() > 0.5) { var make = cb; }',
        '  return require("./hoisted-var-make");',
        '}',
        'export function nestedBlockVarRequire(cb) {',
        '  if (cb) {',
        '    const make = cb;',
        '    var require = make(import.meta.url);',
        '    return require("./block-var-require");',
        '  }',
        '  return null;',
        '}',
        'export function localFn() {',
        '  function make() { return (x) => x; }',
        '  const require = make(import.meta.url);',
        '  return require("./fn-make");',
        '}',
        'export function localClass() {',
        '  class m { static createRequire() { return (x) => x; } }',
        '  const require = m.createRequire(import.meta.url);',
        '  return require("./class-ns");',
        '}',
        'export const namedFnExpr = function make() {',
        '  const require = make(import.meta.url);',
        '  return require("./fn-expr-make");',
        '};',
        'export const namedClassExpr = class m {',
        '  run() {',
        '    const require = m.createRequire(import.meta.url);',
        '    return require("./class-expr-ns");',
        '  }',
        '};',
        'export function inCatch() {',
        '  try {} catch (make) {',
        '    const require = make(import.meta.url);',
        '    return require("./catch-make");',
        '  }',
        '}',
        'export function inForOf(fns) {',
        '  for (const make of fns) {',
        '    const require = make(import.meta.url);',
        '    return require("./for-of-make");',
        '  }',
        '}',
        'export function inSwitchShared(x, cb) {',
        '  switch (x) {',
        '    case 1:',
        '      const make = cb;',
        '      void make;',
        '      break;',
        '    case 2:',
        '      const require = make(import.meta.url);',
        '      return require("./switch-make");',
        '  }',
        '}',
        'export const destructuredParam = ({ make }) => {',
        '  const require = make(import.meta.url);',
        '  return require("./destructured-make");',
        '};',
      ],
    ],
  ];

  for (const [label, filePath, lines] of shadowedCases) {
    const ok = runGuard({ ...baseTree, [filePath]: lines });
    assert.equal(ok.status, 0, `${label} 不应误报：\n${ok.output}`);
    assert.match(ok.output, /0 条依赖边/, `${label} 不应计入依赖边：\n${ok.output}`);
  }

  // 对照：去掉遮蔽参数、只重命名属性键或遮蔽仅在兄弟/内层函数内时，真实加载器仍须提取依赖边
  const mustReportCases: Array<[string, string, string[]]> = [
    [
      'aliased-factory-unshadowed',
      'src/db/a.js',
      [
        'import { createRequire as make } from "node:module";',
        'export const loader = make(import.meta.url);',
        'export function f() {',
        '  const require = make(import.meta.url);',
        '  return require("../runtime/thing.js");',
        '}',
      ],
    ],
    [
      'namespace-unshadowed',
      'src/db/a.js',
      [
        'import * as m from "node:module";',
        'export function f() {',
        '  const require = m.createRequire(import.meta.url);',
        '  return require("../runtime/thing.js");',
        '}',
      ],
    ],
    [
      'aliased-factory-sibling-and-inner-var',
      'src/db/a.js',
      [
        'import { createRequire as make } from "node:module";',
        'export function shadowed(make) {',
        '  const require = make(import.meta.url);',
        '  return require("./label");',
        '}',
        'export function real({ make: renamed }) {',
        '  void renamed;',
        '  const inner = (cb) => { var make = cb; void make; };',
        '  void inner;',
        '  const require = make(import.meta.url);',
        '  return require("../runtime/thing.js");',
        '}',
      ],
    ],
    [
      'switch-discriminant-before-case-factory-shadow',
      'src/db/a.js',
      [
        'import { createRequire as make } from "node:module";',
        'const require = make(import.meta.url);',
        'export function f(x, cb) {',
        '  switch (require("../runtime/thing.js")) {',
        '    case 0: {',
        '      const make = cb;',
        '      const require = make(import.meta.url);',
        '      return require("./case-shadowed");',
        '    }',
        '    default:',
        '      return null;',
        '  }',
        '}',
      ],
    ],
  ];

  for (const [label, filePath, lines] of mustReportCases) {
    const red = runGuard({ ...baseTree, [filePath]: lines });
    assert.equal(red.status, 1, `${label} 必须报跨层违规：\n${red.output}`);
    assert.match(red.output, new RegExp(`${filePath.replace('.', '\\.')} -> src/runtime/thing\\.js`));
    assert.match(red.output, /src\/db 不得依赖 src\/runtime/);
    assert.match(red.output, /1 条依赖边/, `${label} 仅应计入 1 条真实依赖边：\n${red.output}`);
  }
});

test('外层遮蔽后内层用未遮蔽工厂/命名空间重新声明真实 createRequire 加载器必须恢复计边（#1278）', () => {
  const baseTree = {
    'src/runtime/thing.js': ['export const thing = 1;'],
    'scripts/check-arch-baseline.json': JSON.stringify({ imports: {}, fileLines: {} }),
  };

  // 必须报红且仅计 1 条真实边（外层普通回调若被误计会多出悬空边或 2 条边）
  const mustReportCases: Array<[string, string, string[]]> = [
    [
      'issue-1278-nested-mod-createRequire',
      'src/db/a.js',
      [
        'import { createRequire as make } from "node:module";',
        'import * as mod from "node:module";',
        'export function f(make) {',
        '  const require = make(import.meta.url);',
        '  return function load() {',
        '    const require = mod.createRequire(import.meta.url);',
        '    return require("../runtime/thing.js");',
        '  };',
        '}',
      ],
    ],
    [
      'outer-make-callback-with-inner-real-loader',
      'src/db/a.js',
      [
        'import { createRequire as make } from "node:module";',
        'import * as mod from "node:module";',
        'export function f(make) {',
        '  const require = make(import.meta.url);',
        '  require("./outer-cb");',
        '  return function load() {',
        '    const require = mod.createRequire(import.meta.url);',
        '    return require("../runtime/thing.js");',
        '  };',
        '}',
      ],
    ],
    [
      'outer-require-param-inner-aliased-factory',
      'src/db/a.js',
      [
        'import { createRequire as make } from "node:module";',
        'export function f(require) {',
        '  require("./outer-cb");',
        '  return () => {',
        '    const require = make(import.meta.url);',
        '    return require("../runtime/thing.js");',
        '  };',
        '}',
      ],
    ],
    [
      'inner-block-redecl-and-re-shadow-after-block',
      'src/db/a.js',
      [
        'import * as mod from "node:module";',
        'export function f(require) {',
        '  {',
        '    const require = mod.createRequire(import.meta.url);',
        '    const v = require("../runtime/thing.js");',
        '    void v;',
        '  }',
        '  return require("./after-block-still-shadowed");',
        '}',
      ],
    ],
    [
      'inner-switch-case-redecl-with-shadowed-discriminant',
      'src/db/a.js',
      [
        'import * as mod from "node:module";',
        'export function f(require) {',
        '  switch (require("./discriminant-still-shadowed")) {',
        '    case 0:',
        '      const require = mod.createRequire(import.meta.url);',
        '      return require("../runtime/thing.js");',
        '    default:',
        '      return null;',
        '  }',
        '}',
      ],
    ],
    [
      'inner-if-var-redecl-and-after-if-still-shadowed',
      'src/db/a.js',
      [
        'import * as mod from "node:module";',
        'export function f(require, cond) {',
        '  if (cond) {',
        '    var require = mod.createRequire(import.meta.url);',
        '    return require("../runtime/thing.js");',
        '  }',
        '  return require("./after-if-still-shadowed");',
        '}',
      ],
    ],
    [
      'restored-loader-inherited-then-reshadowed',
      'src/db/a.js',
      [
        'import { createRequire as make } from "node:module";',
        'import * as mod from "node:module";',
        'export function f(make) {',
        '  const require = make(import.meta.url);',
        '  return function load() {',
        '    const require = mod.createRequire(import.meta.url);',
        '    const cb = (require) => require("./reshadowed");',
        '    void cb;',
        '    return () => require("../runtime/thing.js");',
        '  };',
        '}',
      ],
    ],
    [
      'hoisted-shadowed-var-does-not-suppress-sibling-loader',
      'src/db/a.js',
      [
        'import { createRequire as make } from "node:module";',
        'import * as mod from "node:module";',
        'export function f(cb) {',
        '  if (cb) {',
        '    const make = cb;',
        '    var require = make(import.meta.url);',
        '    require("./block-var-shadowed");',
        '  }',
        '  return function load() {',
        '    const require = mod.createRequire(import.meta.url);',
        '    return require("../runtime/thing.js");',
        '  };',
        '}',
      ],
    ],
    [
      'default-param-stays-shadowed-while-body-restores',
      'src/db/a.js',
      [
        'import { createRequire as make } from "node:module";',
        'import * as mod from "node:module";',
        'export function f(make) {',
        '  const require = make(import.meta.url);',
        '  return function load(x = require("./default-param-shadowed")) {',
        '    void x;',
        '    const require = mod.createRequire(import.meta.url);',
        '    return require("../runtime/thing.js");',
        '  };',
        '}',
      ],
    ],
  ];

  for (const [label, filePath, lines] of mustReportCases) {
    const red = runGuard({ ...baseTree, [filePath]: lines });
    assert.equal(red.status, 1, `${label} 必须报跨层违规：\n${red.output}`);
    assert.match(red.output, new RegExp(`${filePath.replace('.', '\\.')} -> src/runtime/thing\\.js`));
    assert.match(red.output, /src\/db 不得依赖 src\/runtime/);
    assert.match(red.output, /1 条依赖边/, `${label} 仅应计入 1 条真实依赖边：\n${red.output}`);
    assert.doesNotMatch(red.output, /解析不到模块文件/, `${label} 不应把被遮蔽回调计为悬空边：\n${red.output}`);
  }

  // 对照：外层普通回调、内层同时遮蔽工厂/命名空间、未重新声明、或同作用域被 var 覆盖时仍不得计边
  const stillShadowedCases: Array<[string, string, string[]]> = [
    [
      'outer-callback-only',
      'src/db/a.js',
      [
        'import { createRequire as make } from "node:module";',
        'import * as mod from "node:module";',
        'export function f(make) {',
        '  const require = make(import.meta.url);',
        '  void mod;',
        '  return require("./outer-cb");',
        '}',
      ],
    ],
    [
      'inner-shadows-mod-too',
      'src/db/a.js',
      [
        'import { createRequire as make } from "node:module";',
        'import * as mod from "node:module";',
        'export function f(make) {',
        '  const require = make(import.meta.url);',
        '  return function load(mod) {',
        '    const require = mod.createRequire(import.meta.url);',
        '    return require("./shadowed-mod");',
        '  };',
        '}',
      ],
    ],
    [
      'inner-reuses-shadowed-make',
      'src/db/a.js',
      [
        'import { createRequire as make } from "node:module";',
        'import * as mod from "node:module";',
        'export function f(make) {',
        '  const require = make(import.meta.url);',
        '  void mod;',
        '  return function load() {',
        '    const require = make(import.meta.url);',
        '    return require("./still-shadowed-make");',
        '  };',
        '}',
      ],
    ],
    [
      'inner-without-redeclaration',
      'src/db/a.js',
      [
        'import { createRequire as make } from "node:module";',
        'import * as mod from "node:module";',
        'export function f(make) {',
        '  const require = make(import.meta.url);',
        '  void mod;',
        '  return function load() {',
        '    return require("./no-redecl");',
        '  };',
        '}',
      ],
    ],
    [
      'inner-if-same-block-var-overwrite',
      'src/db/a.js',
      [
        'import * as mod from "node:module";',
        'export function f(require, cond, cb) {',
        '  if (cond) {',
        '    var require = mod.createRequire(import.meta.url);',
        '    var require = cb;',
        '    return require("./same-block-var-shadowed");',
        '  }',
        '  return null;',
        '}',
      ],
    ],
    [
      'inner-if-nested-var-overwrite',
      'src/db/a.js',
      [
        'import * as mod from "node:module";',
        'export function f(require, cond, cond2, cb) {',
        '  if (cond) {',
        '    var require = mod.createRequire(import.meta.url);',
        '    if (cond2) {',
        '      var require = cb;',
        '    }',
        '    return require("./nested-var-shadowed");',
        '  }',
        '  return null;',
        '}',
      ],
    ],
    [
      'inner-switch-var-overwrite',
      'src/db/a.js',
      [
        'import * as mod from "node:module";',
        'export function f(require, x, cb) {',
        '  switch (x) {',
        '    case 0:',
        '      var require = mod.createRequire(import.meta.url);',
        '      break;',
        '    case 1:',
        '      var require = cb;',
        '      return require("./switch-var-shadowed");',
        '  }',
        '  return null;',
        '}',
      ],
    ],
  ];

  for (const [label, filePath, lines] of stillShadowedCases) {
    const ok = runGuard({ ...baseTree, [filePath]: lines });
    assert.equal(ok.status, 0, `${label} 不应误报：\n${ok.output}`);
    assert.match(ok.output, /0 条依赖边/, `${label} 不应计入依赖边：\n${ok.output}`);
  }
});

test('kernel-plugins-no-host-internals 默认拒绝：非白名单宿主目录与 kernel 内部文件均红，仅放行自身/contracts/public.ts', () => {
  const forbidden: Array<[string, string, Record<string, string[]>]> = [
    ['domain', '../../src/domain/thing.js', {}],
    ['config', '../../src/config.js', { 'src/config.ts': ['export const C = 1;'] }],
    ['security', '../../src/security/net-guard.js', { 'src/security/net-guard.ts': ['export const g = 1;'] }],
    ['kernel-host', '../../src/kernel/host/host.js', { 'src/kernel/host/host.ts': ['export const h = 1;'] }],
    ['kernel-types', '../../src/kernel/types.js', { 'src/kernel/types.ts': ['export type T = string;'] }],
  ];
  for (const [label, specifier, extra] of forbidden) {
    const tree = {
      ...cleanTree(),
      ...extra,
      'kernel-plugins/demo/index.ts': [`import type { } from '${specifier}';`, 'export const x = 1;'],
    };
    const red = runGuard({ ...tree, 'scripts/check-arch-baseline.json': JSON.stringify({ imports: {}, fileLines: {} }) });
    assert.equal(red.status, 1, `kernel-plugins -> ${label} 必须被默认拒绝：\n${red.output}`);
    assert.match(red.output, /kernel-plugins 不得直接依赖宿主内部实现/);
  }

  // 允许 kernel-plugins 自身、src/contracts.ts、src/contracts/*、src/kernel/public.ts
  const allowed = {
    ...cleanTree(),
    'src/contracts.ts': ['export type RootContract = string;'],
    'src/contracts/shared.ts': ['export type Shared = number;'],
    'src/kernel/public.ts': ['export const k = 1;'],
    'kernel-plugins/demo/helper.ts': ['export const helper = 2;'],
    'kernel-plugins/demo/index.ts': [
      "import { helper } from './helper.js';",
      "import { k } from '../../src/kernel/public.js';",
      "import type { RootContract } from '../../src/contracts.js';",
      "import type { Shared } from '../../src/contracts/shared.js';",
      'export const x: Shared = helper + k;',
      'export type R = RootContract;',
    ],
  };
  const ok = runGuard({ ...allowed, 'scripts/check-arch-baseline.json': JSON.stringify({ imports: {}, fileLines: {} }) });
  assert.equal(ok.status, 0, `kernel-plugins 白名单边界必须绿：\n${ok.output}`);
});

test('kernel-plugins/tsconfig.json 通配 paths（*）与多 target 解析：阻止别名绕过', () => {
  const base = {
    ...cleanTree(),
    'src/kernel/public.ts': ['export const k = 1;'],
    'src/runtime/secret.ts': ['export const secret = 1;'],
    'kernel-plugins/local/ok.ts': ['export const ok = 1;'],
    'kernel-plugins/local/both.ts': ['export const both = 1;'],
    'src/runtime/both.ts': ['export const bothSecret = 2;'],
    'kernel-plugins/tsconfig.json': [
      JSON.stringify({
        compilerOptions: {
          paths: {
            'pi-bot/kernel': ['../src/kernel/public.ts'],
            'pi-bot/*': ['../src/runtime/*'],
            '@mix/*': ['./missing/*', '../src/runtime/*'],
            '@mixnm/*': ['../web/node_modules/pkg/*', '../src/runtime/*'],
            '@both/*': ['./local/*', '../src/runtime/*'],
            '@trav/*': ['../web/node_modules/../../src/runtime/*'],
            '@dyn/*': ['../web/*'],
            '*': ['../src/domain/*'],
          },
        },
      }),
    ],
  };

  // 1. 精确别名优先于通配：pi-bot/kernel → public.ts 绿；* 兜底遇到不存在的 npm 包名不报悬空
  const exactOk = runGuard({
    ...base,
    'kernel-plugins/demo/index.ts': [
      "import { k } from 'pi-bot/kernel';",
      "import React from 'react';",
      'export const x = [k, React];',
    ],
    'scripts/check-arch-baseline.json': JSON.stringify({ imports: {}, fileLines: {} }),
  });
  assert.equal(exactOk.status, 0, `精确别名与 npm 包名必须绿：\n${exactOk.output}`);

  // 2. 各类通配、多 target 与路径穿越绕过都必须红
  const bypassCases: Array<[string, string, string]> = [
    ['wildcard-prefix', "import { secret } from 'pi-bot/secret';", 'src/runtime/secret.ts'],
    ['multi-target-fallback', "import { secret } from '@mix/secret';", 'src/runtime/secret.ts'],
    ['multi-target-after-node-modules', "import { secret } from '@mixnm/secret';", 'src/runtime/secret.ts'],
    ['multi-target-both-exist', "import { both } from '@both/both';", 'src/runtime/both.ts'],
    ['node-modules-traversal', "import { secret } from '@trav/secret';", 'src/runtime/secret.ts'],
    ['substitution-traversal', "import { secret } from '@dyn/node_modules/../../src/runtime/secret';", 'src/runtime/secret.ts'],
    ['bare-star-hits-domain', "import { tableName } from 'thing';", 'src/domain/thing.ts'],
    ['ts-import-type-via-alias', "export type S = typeof import('pi-bot/secret').secret;", 'src/runtime/secret.ts'],
  ];
  for (const [label, line, expectedTarget] of bypassCases) {
    const red = runGuard({
      ...base,
      'kernel-plugins/demo/index.ts': [line, 'export const mark = 1;'],
      'scripts/check-arch-baseline.json': JSON.stringify({ imports: {}, fileLines: {} }),
    });
    assert.equal(red.status, 1, `${label} 必须红：\n${red.output}`);
    assert.ok(red.output.includes(expectedTarget), `${label} 期望命中 ${expectedTarget}，实际：\n${red.output}`);
    assert.match(red.output, /kernel-plugins 不得直接依赖宿主内部实现/);
  }
});

test('tsconfig.json 含合法 JSONC（//、/* */、尾逗号、BOM 与含 // 或 /* 的字符串）时依赖图一致（#1267）', () => {
  const shared = {
    ...cleanTree(),
    'src/kernel/public.ts': ['export const k = 1;'],
    'src/runtime/secret.ts': ['export const secret = 1;'],
    'kernel-plugins/local/ok.ts': ['export const ok = 1;'],
    'kernel-plugins/demo/index.ts': [
      "import { k } from 'pi-bot/kernel';",
      "import { ok } from '@local/ok';",
      'export const x = k + ok;',
    ],
    'web/src/custom/item.ts': ['export const item = 1;'],
    'web/src/main.ts': ["import { item } from '@custom/item';", 'export const m = item;'],
    'scripts/check-arch-baseline.json': JSON.stringify({ imports: {}, fileLines: {} }),
  };

  const strictKernelTsconfig = JSON.stringify({
    compilerOptions: {
      paths: {
        'pi-bot/kernel': ['../src/kernel/public.ts'],
        '@local/*': ['./local/*'],
        '@host/*': ['../src/runtime/*'],
        'https://example.com/*': ['./local/*'],
      },
    },
  }, null, 2);

  const jsoncKernelTsconfig = `\uFEFF// leading line comment
{
  /* block comment before compilerOptions */
  "compilerOptions": {
    "paths": {
      // exact alias with trailing comma below
      "pi-bot/kernel": ["../src/kernel/public.ts", /* inline */ ],
      "@local/*": ["./local/*", // comment after comma
      ],
      "@host/*": ["../src/runtime/*",],
      "https://example.com/*": ["./local/*",],
      "tricky, }/*keep*/": ["./local/*"],
    },
  },
}
// trailing comment without newline`;

  const strictWebTsconfig = JSON.stringify({
    compilerOptions: {
      paths: {
        '@/*': ['./src/*'],
        '@custom/*': ['./src/custom/*'],
      },
    },
  }, null, 2);

  const jsoncWebTsconfig = [
    '// web tsconfig comment',
    '{',
    '  /* bundler mode */',
    '  "compilerOptions": {',
    '    "paths": {',
    '      "@/*": ["./src/*",],',
    '      "@custom/*": ["./src/custom/*", /* keep */ ],',
    '    },',
    '  },',
    '}',
  ].join('\n');

  const strictOk = runGuard({
    ...shared,
    'kernel-plugins/tsconfig.json': strictKernelTsconfig,
    'web/tsconfig.json': strictWebTsconfig,
  });
  const jsoncOk = runGuard({
    ...shared,
    'kernel-plugins/tsconfig.json': jsoncKernelTsconfig,
    'web/tsconfig.json': jsoncWebTsconfig,
  });

  assert.equal(strictOk.status, 0, strictOk.output);
  assert.equal(jsoncOk.status, 0, jsoncOk.output);
  const strictEdges = /(\d+) 条依赖边/.exec(strictOk.output)?.[1];
  const jsoncEdges = /(\d+) 条依赖边/.exec(jsoncOk.output)?.[1];
  assert.equal(strictEdges, '4', `预期 4 条依赖边（1 相对 + 2 插件别名 + 1 web 别名）：\n${strictOk.output}`);
  assert.equal(jsoncEdges, strictEdges, `加注释/尾逗号后边数必须一致：\nstrict=${strictOk.output}\njsonc=${jsoncOk.output}`);

  // 指向 ../src/runtime/* 的 @host/* 别名在加注释/尾逗号后仍必须拦截跨层类型导入
  const violation = {
    ...shared,
    'kernel-plugins/demo/leak.ts': ["import type { secret } from '@host/secret';", 'export type S = typeof secret;'],
  };
  const strictRed = runGuard({
    ...violation,
    'kernel-plugins/tsconfig.json': strictKernelTsconfig,
    'web/tsconfig.json': strictWebTsconfig,
  });
  const jsoncRed = runGuard({
    ...violation,
    'kernel-plugins/tsconfig.json': jsoncKernelTsconfig,
    'web/tsconfig.json': jsoncWebTsconfig,
  });
  assert.equal(strictRed.status, 1, strictRed.output);
  assert.equal(jsoncRed.status, 1, `JSONC tsconfig 下 @host/* 跨层类型导入必须仍报红：\n${jsoncRed.output}`);
  assert.match(jsoncRed.output, /kernel-plugins\/demo\/leak\.ts -> src\/runtime\/secret\.ts/);
  assert.match(jsoncRed.output, /kernel-plugins 不得直接依赖宿主内部实现/);
});
