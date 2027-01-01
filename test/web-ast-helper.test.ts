/**
 * `test/helpers/web-ast.ts` 自己的验收（D226）。
 *
 * 这个 helper 是四十多条「拓扑断言」的共同基座：它自己有洞，上面所有断言就都是假绿。所以这一份先钉死四件事，
 * 用的都是**合成源码**（不依赖产品代码现状，产品改了这里也不会碎）：
 *
 * 1. **三个假绿形状**各有一个正控 —— 就是 D225 实测出来的那三个正则覆盖不到的写法：
 *    `{createGroupOpen ? …}`（没人登记）、`{onRenameGroup && groupToRename ? …}`（`LogicalExpression`）、
 *    `fallback={queue.map(…)}`（兜底不是 `JSXElement`）。
 * 2. **负控**：无条件挂载不许被认成有条件；`fallback={null}` 必须被标成「没骨架」。
 * 3. **解析覆盖**：`web/src` 下每个 `.ts` / `.tsx` 都 0 错误 —— 探针不能有盲区。
 * 4. **解析开销**：40 个文件一轮 < 200ms（D225 的预算），实测值打在日志里；同一文件只解析一次。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { webModule } from './helpers/web.js';
import {
  appearsBefore,
  calleePath,
  findAll,
  findEventListenerHandler,
  findFirst,
  findCalls,
  findLazyWirings,
  findMountsIn,
  listWebSources,
  memberPath,
  parseText,
  parseWebSource,
  unwrap,
  webAstStats,
} from './helpers/web-ast.js';

/**
 * 三个洞 + 两个负控全在这一段里。写法刻意照着真实源码抄（多行、括号、注释都在），
 * 因为要证明的正是「排版变了也照样认得出」。
 */
const PROBE = `
import React, { lazy, Suspense } from 'react';
const GroupNameModal = lazy(() =>
  import('./GroupNameModal').then((m) => ({ default: m.GroupNameModal })),
);
const QueuedMessageRow = lazy(() => import('./QueuedMessageRow').then((m) => ({ default: m.QueuedMessageRow })));

export function Probe({ createGroupOpen, onRenameGroup, groupToRename, queue }) {
  return (
    <div>
      {/* 洞 1：谁也没把它登记进手写名单 */}
      {createGroupOpen ? (
        <ErrorBoundary title="分组信息模块加载异常">
          <Suspense fallback={<ModalSkeleton label="正在加载分组信息…" />}>
            <GroupNameModal open mode="create" />
          </Suspense>
        </ErrorBoundary>
      ) : null}
      {/* 洞 2：条件本身是 LogicalExpression，\`cond ?\` 那种正则写不出来 */}
      {onRenameGroup && groupToRename ? (
        <Suspense fallback={<ModalSkeleton label="正在加载分组信息…" />}>
          <GroupNameModal open mode="rename" />
        </Suspense>
      ) : null}
      {/* 洞 3：兜底是 map 出来的行，不是 JSXElement */}
      <Suspense fallback={queue.map((item) => <QueuedRowSkeleton key={item.id} />)}>
        {queue.map((item) => (
          <QueuedMessageRow key={item.id} item={item} />
        ))}
      </Suspense>
      {/* 负控：无条件挂载 + fallback 是 null */}
      <Suspense fallback={null}>
        <UnconditionalThing />
      </Suspense>
    </div>
  );
}

export function wire(es) {
  es.addEventListener('connected', () => {
    void catchUpRef.current('c1');
    if (first) return;
  });
  document.getElementById('inspector-scheduled-tasks')?.scrollIntoView();
}
`;

const probeAst = parseText('__probe__/Probe.tsx', PROBE);

test('洞 1：`{createGroupOpen ? …}` 这种「没人登记」的挂载点也能抓到，并带上条件与骨架', () => {
  const mounts = findMountsIn(probeAst, 'GroupNameModal');
  assert.equal(mounts.length, 2, '两个挂载点都要抓到（少一个就是当年那个洞）');
  const create = mounts.find((mount) => mount.condition === 'createGroupOpen');
  assert.ok(create, `按条件找不到 createGroupOpen：${mounts.map((mount) => mount.condition).join(', ')}`);
  assert.equal(create.skeleton, 'ModalSkeleton');
  assert.deepEqual(create.wrappers.slice(0, 2), ['Suspense', 'ErrorBoundary'], '由内到外：Suspense → ErrorBoundary');
  assert.equal(create.unconditional, false);
});

test('洞 2：条件写成 `onRenameGroup && groupToRename ?` 也认得出（LogicalExpression）', () => {
  const mounts = findMountsIn(probeAst, 'GroupNameModal');
  const rename = mounts.find((mount) => mount.condition === 'onRenameGroup && groupToRename');
  assert.ok(
    rename,
    `改名那处挂载点的条件没认出来（旧正则的 cond ? 写不出这种）：${mounts.map((mount) => mount.condition).join(' | ')}`,
  );
  assert.equal(rename.unconditional, false);
});

test('洞 3：`fallback={queue.map((item) => <Row/>)}` 的骨架是 QueuedRowSkeleton（不是「没有 fallback」）', () => {
  const [mount] = findMountsIn(probeAst, 'QueuedMessageRow');
  assert.ok(mount, 'map 里那个挂载点要抓到');
  assert.equal(mount.unconditional, true, '它确实是无条件挂载（父面板自己会 return null）');
  assert.equal(mount.skeleton, 'QueuedRowSkeleton', '兜底不是 JSXElement 也要能读出骨架标签');
  assert.equal(mount.bareFallback, false);
});

test('负控：无条件挂载不许被说成有条件；`fallback={null}` 必须标成没有骨架', () => {
  const [mount] = findMountsIn(probeAst, 'UnconditionalThing');
  assert.ok(mount);
  assert.equal(mount.unconditional, true);
  assert.equal(mount.condition, undefined);
  assert.equal(mount.skeleton, undefined);
  assert.equal(mount.bareFallback, true, 'fallback={null} 等于 chunk 没到时白屏，必须被标出来');
});

test('接线抽取：lazy 的模块路径与具名导出都从 AST 读（不靠正则拼）', () => {
  // 合成源码里那两条接线：specifier 与 `.then` 里取的具名导出都要读得出来。
  const declarations = findAll(probeAst.program, 'VariableDeclarator', (node) => node.id?.type === 'Identifier');
  assert.deepEqual(
    declarations.map((node) => node.id.name),
    ['GroupNameModal', 'QueuedMessageRow'],
  );

  // 真实文件上验一遍（`findLazyWirings` 按路径读盘）：模块路径要按源码文件所在目录归一化。
  const settings = findLazyWirings('app/AppModalsHost.tsx').find((wiring) => wiring.tag === 'SettingsModal');
  assert.ok(settings !== undefined, 'AppModalsHost.tsx 里找不到 SettingsModal 的 lazy 接线');
  assert.equal(settings.module, 'features/settings/SettingsModal', '相对路径要按接线所在文件归一化');
  assert.equal(settings.exportName, 'SettingsModal');
  assert.ok(settings.line > 0, '行号要有（失败信息靠它定位）');
});

test('unwrap / memberPath / calleePath / appearsBefore / findEventListenerHandler', () => {
  // `unwrap`：`preserveParens` 默认 true，`( … )` 那一层必须能剥掉（D225 的坑）。
  const parenthesized = findFirst(probeAst.program, 'ParenthesizedExpression');
  assert.ok(parenthesized, '这段源码里应当有括号表达式');
  assert.notEqual(unwrap(parenthesized)?.type, 'ParenthesizedExpression');
  assert.equal(unwrap(parenthesized), parenthesized.expression);

  // `memberPath` / `calleePath`：`es.addEventListener(...)` 认成 `es.addEventListener`。
  const addEventListener = findAll(probeAst.program, 'CallExpression', (node) => memberPath(node.callee) === 'es.addEventListener')[0];
  assert.ok(addEventListener, '找不到 es.addEventListener(...)');
  assert.equal(calleePath(addEventListener), 'es.addEventListener');

  // `appearsBefore`：回调里补拉排在 `if (first) return;` 之前（就是 web-lost-reply 那条断言的形状）。
  const catchUp = findCalls(addEventListener, 'catchUpRef.current')[0];
  const guard = findFirst(
    addEventListener,
    'IfStatement',
    (node) => node.test?.type === 'Identifier' && node.test.name === 'first',
  );
  assert.ok(catchUp, '找不到补拉调用');
  assert.ok(guard, '找不到 if (first) return');
  assert.equal(appearsBefore(catchUp, guard), true);

  // `findEventListenerHandler`：真实文件上按事件名取回调（web-lost-reply 就靠它定位 connected）。
  const connected = findEventListenerHandler('app/useAppEvents.ts', 'connected');
  assert.equal(connected?.handler?.type, 'ArrowFunctionExpression', 'connected 的回调应当是箭头函数');
  assert.equal(connected?.receiver, 'es', '要从 es.addEventListener 上取');
  assert.equal(findEventListenerHandler('app/useAppEvents.ts', 'no-such-event'), undefined, '不认识的事件返回 undefined');
});

test('web/src 全量解析 0 错误（探针不能有盲区）', () => {
  const files = listWebSources();
  assert.ok(files.length >= 150, `web/src 下应当有 150 个以上 ts/tsx 文件，实际 ${files.length} 个`);
  const failed: string[] = [];
  for (const file of files) {
    try {
      parseWebSource(file);
    } catch (error) {
      failed.push(`${file}: ${(error as Error).message}`);
    }
  }
  assert.deepEqual(failed, [], '这些文件解析不了，所有基于它们的拓扑断言都是空的');
});

test('缓存：同一个文件只解析一次', () => {
  const first = webAstStats();
  parseWebSource('lib/api');
  parseWebSource('lib/api');
  parseWebSource('lib/api');
  const after = webAstStats();
  assert.equal(after.parses, first.parses + 1, '第二次、第三次应当直接命中缓存');
});

test('解析开销：40 个 web 文件一轮 < 200ms（D225 的预算）', () => {
  // 取排序后的前 40 个，和具体机器 / 具体改动无关；`parseText` 不走缓存，量的就是纯解析。
  const files = listWebSources().slice(0, 40);
  const sources = files.map((file) => ({ relPath: file, text: fs.readFileSync(webModule(file), 'utf8') }));
  const kb = sources.reduce((sum, source) => sum + source.text.length, 0) / 1024;

  const round = (): number => {
    const begin = performance.now();
    for (const source of sources) parseText(source.relPath, source.text);
    return performance.now() - begin;
  };

  round(); // 热身：第一次会加载 napi 的原生 binding，不该算进预算
  const walls = Array.from({ length: 5 }, () => round());
  const best = Math.min(...walls);
  const sorted = [...walls].sort((a, b) => a - b);
  console.log(
    `[web-ast] ${files.length} 个文件（${kb.toFixed(0)} KB）解析耗时：最快 ${best.toFixed(1)} ms，` +
      `中位 ${sorted[2].toFixed(1)} ms，最慢 ${sorted[4].toFixed(1)} ms`,
  );

  assert.ok(
    best < 200,
    `${files.length} 个文件最快一轮 ${best.toFixed(1)} ms，超了 D225 的 200ms 预算：先看机器负载（uptime），再看是不是退化成反复解析`,
  );
});
