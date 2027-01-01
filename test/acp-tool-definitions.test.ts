/**
 * ACP 桥 `buildToolDefinitions` 契约黄金快照与结构不变量。
 *
 * `prompt:snapshot` 只覆盖原生插件下发给模型的工具列表，不覆盖外部 ACP 客户端通过 `tools/list` 看到的
 * `buildToolDefinitions`。这里锁定全部 6 种 `sessionKind` × `includeBrowserEval` 两档（共 12 组）的
 * 工具顺序、逐字描述与 `inputSchema`（含 `additionalProperties`），防描述/schema 再次悄悄漂移。
 *
 * 有意的契约变更同步更新快照：
 *   ACP_TOOL_DEFS_SNAPSHOT_UPDATE=1 node --import tsx --test test/acp-tool-definitions.test.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { AcpBridgeSessionKind, McpToolDef } from '../src/runtime/acp-platform-bridge/types.js';
import { buildToolDefinitions } from '../src/runtime/acp-platform-bridge/tool-definitions/index.js';

const SESSION_KINDS: readonly AcpBridgeSessionKind[] = [
  'dm',
  'assignment',
  'subagent',
  'routine',
  'swarm',
  'swarm_coordinator',
];

const SNAPSHOT_PATH = path.join(import.meta.dirname, '__snapshots__', 'acp-tool-definitions.json');

type CanonicalToolDef = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonical((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function canonicalTool(def: McpToolDef): CanonicalToolDef {
  return canonical(def) as CanonicalToolDef;
}

interface SnapshotFixture {
  namesNoEval: string[];
  namesWithEval: string[];
  base: CanonicalToolDef[];
  browserEval: CanonicalToolDef[];
  swarmReplacements: CanonicalToolDef[];
  swarmCoordinatorReplacements: CanonicalToolDef[];
}

/** Build a compact lossless fixture: full `dm` baseline plus only what varies by kind / eval flag. */
export function buildToolDefsSnapshotFixture(
  build: (sessionKind: AcpBridgeSessionKind, options?: { includeBrowserEval?: boolean }) => McpToolDef[],
): SnapshotFixture {
  const baseRaw = build('dm', { includeBrowserEval: false });
  const base = baseRaw.map(canonicalTool);
  const baseMap = new Map(base.map((t) => [t.name, t]));
  const withEval = build('dm', { includeBrowserEval: true });

  const replacementsFor = (kind: AcpBridgeSessionKind): CanonicalToolDef[] =>
    build(kind, { includeBrowserEval: false })
      .map(canonicalTool)
      .filter((t) => JSON.stringify(t) !== JSON.stringify(baseMap.get(t.name)));

  return {
    namesNoEval: baseRaw.map((t) => t.name),
    namesWithEval: withEval.map((t) => t.name),
    base,
    browserEval: withEval.filter((t) => !baseMap.has(t.name)).map(canonicalTool),
    swarmReplacements: replacementsFor('swarm'),
    swarmCoordinatorReplacements: replacementsFor('swarm_coordinator'),
  };
}

function formatArray(items: readonly unknown[], indent: string): string {
  if (items.length === 0) return '[]';
  const body = items.map((item) => `${indent}  ${JSON.stringify(item)}`).join(',\n');
  return `[\n${body}\n${indent}]`;
}

export function serializeToolDefsSnapshotFixture(fixture: SnapshotFixture): string {
  return [
    '{',
    `  "namesNoEval": ${JSON.stringify(fixture.namesNoEval)},`,
    `  "namesWithEval": ${JSON.stringify(fixture.namesWithEval)},`,
    `  "base": ${formatArray(fixture.base, '  ')},`,
    `  "browserEval": ${formatArray(fixture.browserEval, '  ')},`,
    `  "swarmReplacements": ${formatArray(fixture.swarmReplacements, '  ')},`,
    `  "swarmCoordinatorReplacements": ${formatArray(fixture.swarmCoordinatorReplacements, '  ')}`,
    '}',
    '',
  ].join('\n');
}

function expectedDefsFor(
  fixture: SnapshotFixture,
  sessionKind: AcpBridgeSessionKind,
  includeBrowserEval: boolean,
): CanonicalToolDef[] {
  const byName = new Map<string, CanonicalToolDef>(fixture.base.map((t) => [t.name, t]));
  const replacements =
    sessionKind === 'swarm'
      ? fixture.swarmReplacements
      : sessionKind === 'swarm_coordinator'
        ? fixture.swarmCoordinatorReplacements
        : [];
  for (const def of replacements) byName.set(def.name, def);
  if (includeBrowserEval) {
    for (const def of fixture.browserEval) byName.set(def.name, def);
  }
  const names = includeBrowserEval ? fixture.namesWithEval : fixture.namesNoEval;
  return names.map((name) => {
    const found = byName.get(name);
    assert.ok(found, `快照 names 列表引用了不存在的工具 ${name}`);
    return found;
  });
}

function firstMismatch(actual: CanonicalToolDef[], expected: CanonicalToolDef[]): string {
  const max = Math.max(actual.length, expected.length);
  for (let i = 0; i < max; i += 1) {
    const a = JSON.stringify(actual[i]);
    const e = JSON.stringify(expected[i]);
    if (a !== e) return `index ${i} (${actual[i]?.name ?? '缺失'} / 期望 ${expected[i]?.name ?? '无'}):\n  actual:   ${a}\n  expected: ${e}`;
  }
  return '';
}

test('buildToolDefinitions 全矩阵（6 sessionKind × includeBrowserEval）锁定黄金快照', () => {
  if (process.env.ACP_TOOL_DEFS_SNAPSHOT_UPDATE === '1') {
    fs.writeFileSync(SNAPSHOT_PATH, serializeToolDefsSnapshotFixture(buildToolDefsSnapshotFixture(buildToolDefinitions)), 'utf8');
  }
  const raw = fs.readFileSync(SNAPSHOT_PATH, 'utf8');
  const fixture = JSON.parse(raw) as SnapshotFixture;
  assert.equal(
    raw,
    serializeToolDefsSnapshotFixture(fixture),
    '快照文件须保持规范化单行一工具的格式（运行 ACP_TOOL_DEFS_SNAPSHOT_UPDATE=1 重新生成）',
  );

  assert.deepEqual(fixture.namesWithEval.filter((n) => !fixture.namesNoEval.includes(n)), ['browser_eval']);
  for (const sessionKind of SESSION_KINDS) {
    for (const includeBrowserEval of [false, true]) {
      const label = `${sessionKind} includeBrowserEval=${includeBrowserEval}`;
      const actual = buildToolDefinitions(sessionKind, { includeBrowserEval }).map(canonicalTool);
      const expected = expectedDefsFor(fixture, sessionKind, includeBrowserEval);
      assert.equal(actual.length, expected.length, `${label} 工具数量变化`);
      assert.deepEqual(actual.map((t) => t.name), expected.map((t) => t.name), `${label} 工具名/顺序变化`);
      assert.equal(firstMismatch(actual, expected), '', `${label} 定义漂移`);
    }
  }
});

test('ACP 工具契约不变量：id 唯一、object schema，todo/followup 保留 additionalProperties:false', () => {
  for (const sessionKind of SESSION_KINDS) {
    for (const includeBrowserEval of [false, true]) {
      const defs = buildToolDefinitions(sessionKind, { includeBrowserEval });
      const names = defs.map((d) => d.name);
      assert.equal(new Set(names).size, names.length, `${sessionKind} 工具名不能重复`);
      assert.equal(names.includes('browser_eval'), includeBrowserEval, `${sessionKind} browser_eval 开关不一致`);
      for (const def of defs) {
        assert.ok(def.description.trim().length > 0, `${def.name} description 不能为空`);
        assert.equal(def.inputSchema.type, 'object', `${def.name} inputSchema.type 必须是 object`);
      }
      for (const name of ['todo_write', 'todo_update', 'todo_read', 'followup_set', 'followup_cancel', 'followup_list']) {
        const def = defs.find((d) => d.name === name)!;
        assert.equal(def.inputSchema.additionalProperties, false, `${name} inputSchema 必须封闭`);
      }
      const todoWrite = defs.find((d) => d.name === 'todo_write')!;
      const items = (todoWrite.inputSchema.properties as Record<string, { items: Record<string, unknown> }>).items;
      assert.equal(items.items.additionalProperties, false, 'todo_write items 嵌套对象必须保留 additionalProperties:false');
    }
  }
});
