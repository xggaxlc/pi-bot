import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { importWeb, repoRoot } from './helpers/web.js';

/**
 * W-l 段 1 / R-10：记忆条目注释（`<!-- m:2026-11-10 src:tool pin -->`）的解析与剥离。
 *
 * 本文件守的是**一条硬约束**：前端剥完注释剩下的正文，长度必须与后端 `bodyLength` 一模一样。前端的比较是
 * 跨层 import（`src/memory/store.ts` 只读、同进程跑），所以这里既比规则字面量，也逐条比长度。
 */

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-memory-meta-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { ENTRY_META_SOURCE: CONTRACT_META_SOURCE } = await import('../src/contracts/memory.js');
const { bodyLength, ENTRY_META_SOURCE: STORE_META_SOURCE, stripEntryMeta } = await import('../src/memory/store.js');
const { MEMORY_META_SOURCE, memoryBodyLength, parseMemoryMeta, stripMemoryMeta } = await importWeb<{
  MEMORY_META_SOURCE: string;
  memoryBodyLength: (text: string) => number;
  parseMemoryMeta: (text: string) => { meta?: Record<string, unknown>; body: string };
  stripMemoryMeta: (text: string) => string;
}>('lib/memoryMeta');

// --------------------------------------------------------------------- 夹具

/** 完整注释：day + src + pin。 */
const FULL = '偏好中文回复，时间用 UTC+8。 <!-- m:2026-11-10 src:tool pin -->';
/** 注释单独一行夹在正文中间 + 行尾一个无 pin 的注释。 */
const MIDDLE = '甲甲甲\n<!-- m:2026-11-08 src:dm -->\n乙乙\n§\n丙丙 <!-- m:2026-11-09 src:task/t-1 -->';
/** 一整份记忆文件：条目区 + 末尾的 `<!-- topics -->` 索引段（后者不占配额）。 */
const WHOLE_FILE = '第一条记忆 <!-- m:2026-11-07 src:ui pin -->\n§\n第二条记忆\n\n<!-- topics -->\n- [a.md](topics/a.md): 主题索引不占配额';
/** 没有任何注释。 */
const PLAIN = '没有注释的正文，两行\n第二行';
/** 反控：像注释但不是元数据（用户手写的 HTML 注释 / 空的 `m:`）。 */
const CONTROL =
  '这段正文里出现 <!-- note --> 和一个空的 <!-- m: --> 标记，都是手写的，不许当成元数据，也不许吞掉前面的字。';

test('规则指纹：前后端共用 src/contracts/memory.ts 的 ENTRY_META_SOURCE 单一来源', () => {
  assert.strictEqual(STORE_META_SOURCE, CONTRACT_META_SOURCE);
  assert.strictEqual(MEMORY_META_SOURCE, CONTRACT_META_SOURCE);

  const backend = fs.readFileSync(path.join(repoRoot, 'src/memory/store.ts'), 'utf8');
  const frontend = fs.readFileSync(path.join(repoRoot, 'web/src/lib/memoryMeta.ts'), 'utf8');
  assert.equal(/ENTRY_META_SOURCE\s*=\s*String\.raw`/.test(backend), false);
  assert.equal(/MEMORY_META_SOURCE\s*=\s*String\.raw`/.test(frontend), false);
});

test('完整注释：三项都解析出来，正文不含注释，且与 bodyLength 等长', () => {
  const parsed = parseMemoryMeta(FULL);
  assert.deepEqual(parsed.meta, { day: '2026-11-10', src: 'tool', pinned: true });
  assert.equal(parsed.body, '偏好中文回复，时间用 UTC+8。');
  assert.equal(parsed.body.includes('<!--'), false);
  assert.equal(parsed.body.length, bodyLength(FULL));
});

test('没有 pin 时 meta 里没有 pinned 这个键（存在即真，不是 false）', () => {
  const parsed = parseMemoryMeta('部署机是 dev-vps，端口 3211。 <!-- m:2026-11-06 src:review -->');
  assert.deepEqual(parsed.meta, { day: '2026-11-06', src: 'review' });
  assert.equal('pinned' in (parsed.meta ?? {}), false);
  assert.equal(parsed.body, '部署机是 dev-vps，端口 3211。');
});

test('拿不到任何一项时 meta 是 undefined，不是 {}', () => {
  const cases = [
    // 只有 src：后端正则要求 `m:<day>` 在前，单独一个 src 不构成注释。
    '正文 <!-- src:tool -->',
    // 只有 day：同样不构成注释 —— 后端的 `ENTRY_META_SOURCE` 里 `src:` 不是可选项。
    '正文 <!-- m:2026-11-10 pin -->',
    // 空注释。
    '正文 <!---->',
    // 没有注释。
    PLAIN,
  ];
  for (const text of cases) {
    const parsed = parseMemoryMeta(text);
    assert.equal(parsed.meta, undefined, `meta 必须是 undefined：${JSON.stringify(text)}`);
    assert.deepEqual(Object.keys(parsed), ['body'], '不要返回 { meta: {}, body }');
    assert.equal(parsed.body, text, `没被认作注释的字符一个都不能少：${JSON.stringify(text)}`);
    // 长度仍然与后端一致：后端也不剥这些半截注释，它们照样计数。
    assert.equal(parsed.body.length, bodyLength(text));
  }
});

test('注释在行首 / 行尾 / 正文中间 / 跨行：全部剥掉，正文其余部分逐字保留（不 trim）', () => {
  assert.equal(parseMemoryMeta(MIDDLE).body, '甲甲甲\n\n乙乙\n§\n丙丙');
  // 行尾注释：注释与它前面的空白一起剥（后端正则带 `[ \t]*`），正文里的换行不受影响。
  assert.equal(parseMemoryMeta('甲\n乙 <!-- m:2026-11-10 src:ui -->').body, '甲\n乙');
  // 正文中间：只剩两侧原有的一个空格。
  assert.equal(parseMemoryMeta('甲 <!-- m:2026-11-10 src:ui --> 乙').body, '甲 乙');
  // 注释本身跨行写（`\s*` 吃换行）。
  assert.equal(parseMemoryMeta('甲 <!--\n  m:2026-11-10 src:ui\n--> 乙').body, '甲 乙');
  // 多个注释：全剥，meta 取第一个。
  const two = parseMemoryMeta('甲 <!-- m:2026-11-10 src:ui --> 乙 <!-- m:2026-11-11 src:tool pin -->');
  assert.equal(two.body, '甲 乙');
  assert.deepEqual(two.meta, { day: '2026-11-10', src: 'ui' });
  // 不 trim：首尾换行与空格都是正文（跟着后端 `bodyLength`，它也不 trim）。
  assert.equal(parseMemoryMeta('\n甲 <!-- m:2026-11-10 src:ui -->\n').body, '\n甲\n');
  assert.equal(parseMemoryMeta(PLAIN).body, '没有注释的正文，两行\n第二行');
  // 夹在中间的那个带注释用例逐字对一遍。
  assert.equal(parseMemoryMeta(MIDDLE).body.length, bodyLength(MIDDLE));
});

test('反控：像注释但不是注释的，不当成 meta，也不吞掉它前面的字', () => {
  const parsed = parseMemoryMeta(CONTROL);
  assert.equal(parsed.meta, undefined);
  assert.equal(parsed.body, CONTROL, '正文必须逐字原样返回');
  assert.equal(parsed.body.slice(0, parsed.body.indexOf('<!--')), '这段正文里出现 ');
  assert.equal(parsed.body.includes('<!-- note -->'), true);
  assert.equal(parsed.body.length, bodyLength(CONTROL));
});

test('对拍：4 条夹具，前端正文长度 === 后端 bodyLength(text)', () => {
  const fixtures: Array<[string, string]> = [
    ['完整注释', FULL],
    ['中间 + 行尾', MIDDLE],
    ['整份文件（含 topics 索引段）', WHOLE_FILE],
    ['没有注释', PLAIN],
  ];
  const rows = fixtures.map(([name, text]) => {
    const front = parseMemoryMeta(text).body.length;
    const backend = bodyLength(text);
    const counted = memoryBodyLength(text);
    assert.equal(front, counted, `memoryBodyLength 与 parseMemoryMeta().body 不一致：${name}`);
    assert.equal(front, backend, `前端正文长度 ${front} ≠ 后端 bodyLength ${backend}：${name}`);
    return { name, front, backend };
  });
  console.log('对拍（前端 body 长度 vs 后端 bodyLength）：');
  for (const row of rows) console.log(`  ${row.name}: ${row.front} vs ${row.backend}`);

  // 整份文件那条：剥注释 + 切掉 topics 索引段，条目区两行都在。
  assert.equal(parseMemoryMeta(WHOLE_FILE).body, '第一条记忆\n§\n第二条记忆');
});

test('stripMemoryMeta 与后端 stripEntryMeta 逐条等值（同一条规则的两个实现）', () => {
  for (const text of [FULL, MIDDLE, PLAIN, CONTROL]) {
    assert.equal(stripMemoryMeta(text), stripEntryMeta(text), `剥注释结果不一致：${JSON.stringify(text)}`);
  }
});

test('同一个字符串解析两次结果一致（/g 正则的 lastIndex 不能串场）', () => {
  const first = parseMemoryMeta(MIDDLE);
  const second = parseMemoryMeta(MIDDLE);
  assert.deepEqual(second, first);
});
