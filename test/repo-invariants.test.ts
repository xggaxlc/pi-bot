/**
 * Repository-wide mechanical invariants converted from AGENTS.md / docs/architecture prose into AST + static gates.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parseSync } from 'oxc-parser';
import { repoRoot } from './helpers/web.js';
import { listWebSources, textOf, walk, webAst, type AstNode } from './helpers/web-ast.js';

function walkFiles(dir: string, exts: readonly string[]): string[] {
  const abs = path.join(repoRoot, dir);
  if (!fs.existsSync(abs)) return [];
  const out: string[] = [];
  const visit = (cur: string): void => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (exts.some((ext) => entry.name.endsWith(ext))) {
        out.push(path.relative(repoRoot, full).split(path.sep).join('/'));
      }
    }
  };
  visit(abs);
  return out.sort();
}

function parseFile(relPath: string): { text: string; program: unknown } {
  const text = fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
  const { program, errors } = parseSync(relPath, text);
  const fatal = (errors ?? []).filter((e: { severity?: string }) => (e?.severity ?? 'Error') === 'Error');
  assert.equal(fatal.length, 0, `${relPath} failed to parse: ${fatal.map((e: { message: string }) => e.message).join('; ')}`);
  return { text, program };
}

function parseSnippet(name: string, code: string): unknown {
  const { program, errors } = parseSync(name, code);
  assert.equal((errors ?? []).length, 0);
  return program;
}

function findNewDatabaseSync(program: unknown): AstNode[] {
  const found: AstNode[] = [];
  walk(program, (node) => {
    if (node.type === 'NewExpression' && node.callee?.type === 'Identifier' && node.callee.name === 'DatabaseSync') {
      found.push(node);
    }
  });
  return found;
}

function findPasswordTypeAttrs(program: unknown, sourceText: string): string[] {
  const hits: string[] = [];
  walk(program, (node) => {
    if (node.type !== 'JSXAttribute') return;
    if (node.name?.name !== 'type') return;
    const raw = node.value ? sourceText.slice(node.value.start, node.value.end) : '';
    if (/['"]password['"]/.test(raw)) hits.push(raw);
  });
  return hits;
}

function findRawSelectTags(program: unknown): number {
  let count = 0;
  walk(program, (node) => {
    if (node.type === 'JSXOpeningElement' && node.name?.type === 'JSXIdentifier' && node.name.name === 'select') {
      count += 1;
    }
  });
  return count;
}

/**
 * 一条 `import` 是不是**纯类型**导入。
 *
 * 两种写法等价：`import type { A } from '…'` 的 `importKind` 在声明上，
 * `import { type A } from '…'` 的 `importKind` 在每个 specifier 上。只看声明会把后者误报成 runtime import。
 * 空 specifier（`import {} from '…'` 与 `import '…'` 在 AST 上无法区分）会真实执行目标模块，按 runtime 处理。
 */
function isTypeOnlyImport(node: AstNode): boolean {
  if (node.importKind === 'type') return true;
  const specifiers: AstNode[] = Array.isArray(node.specifiers) ? node.specifiers : [];
  return specifiers.length > 0 && specifiers.every((specifier) => specifier.importKind === 'type');
}

/** 扫描一个测试文件对 `../web/src` 的直接引用（import / 动态 import / 裸字面量），返回违规描述。 */
function findDirectWebSrcImports(rel: string, text: string, program: unknown): string[] {
  const violations: string[] = [];
  walk(program, (node, ancestors) => {
    if (node.type === 'ImportDeclaration' && !isTypeOnlyImport(node)) {
      const src = node.source?.value;
      if (typeof src === 'string' && src.includes('../web/src')) violations.push(`${rel}: runtime import ${src}`);
    }
    if (node.type === 'ImportExpression') {
      const inTypeQuery = ancestors.some((a) => a.type === 'TSTypeQuery' || a.type === 'TSImportType');
      const src = node.source?.value;
      if (!inTypeQuery && typeof src === 'string' && src.includes('../web/src')) {
        violations.push(`${rel}: runtime dynamic import ${src}`);
      }
    }
    if (node.type === 'Literal' && typeof node.value === 'string' && node.value.includes('../web/src')) {
      const inImport = ancestors.some(
        (a) => a.type === 'ImportDeclaration' || a.type === 'ExportNamedDeclaration' || a.type === 'ImportExpression' || a.type === 'TSImportType',
      );
      if (!inImport) {
        violations.push(`${rel}: literal ${node.value} (${text.slice(Math.max(0, node.start - 20), node.end + 10).trim()})`);
      }
    }
  });
  return violations;
}

test('SQLite boundary: new DatabaseSync(...) is restricted to approved opening modules', () => {
  const allowed = new Set([
    'src/util/db.ts',
    'src/db/health-probe.ts',
    'src/ops/backup/sqlite-child.ts',
    'src/runtime/delete-cascade.ts',
  ]);
  const violations: string[] = [];
  for (const rel of walkFiles('src', ['.ts', '.mts', '.js', '.mjs'])) {
    if (allowed.has(rel)) continue;
    const { program } = parseFile(rel);
    if (findNewDatabaseSync(program).length > 0) violations.push(rel);
  }
  assert.deepEqual(violations, [], `Use openDb() from src/util/db.ts instead of raw new DatabaseSync(): ${violations.join(', ')}`);

  // Negative self-check
  assert.equal(findNewDatabaseSync(parseSnippet('bad.ts', 'const db = new DatabaseSync("x.db");')).length, 1);
});

test('SQLite backup safety: copyFileSync never copies database files in src/ or scripts/', () => {
  const dbHint = /(\.db\b|sqlite|botDb|memoryDb|runtimeDb|entryTelemetryDb|telemetryDb)/i;
  const violations: string[] = [];
  for (const rel of [...walkFiles('src', ['.ts', '.mts', '.js', '.mjs']), ...walkFiles('scripts', ['.ts', '.mts', '.js', '.mjs'])]) {
    const { text, program } = parseFile(rel);
    walk(program, (node) => {
      if (node.type !== 'CallExpression') return;
      const callee = node.callee;
      const name = callee?.type === 'Identifier' ? callee.name : callee?.property?.name;
      if (name !== 'copyFileSync') return;
      const callSrc = text.slice(node.start, node.end);
      if (dbHint.test(callSrc)) violations.push(`${rel}: ${callSrc}`);
    });
  }
  assert.deepEqual(violations, [], `Use VACUUM INTO instead of copyFileSync on SQLite files:\n${violations.join('\n')}`);
});

test('Process safety: pkill is never called in src/, scripts/, or test/', () => {
  const violations: string[] = [];
  for (const rel of [
    ...walkFiles('src', ['.ts', '.mts', '.js', '.mjs', '.sh']),
    ...walkFiles('scripts', ['.ts', '.mts', '.js', '.mjs', '.sh']),
    ...walkFiles('test', ['.ts', '.mts', '.js', '.mjs', '.sh']),
  ]) {
    if (rel === 'test/repo-invariants.test.ts') continue;
    const text = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    if (/\bpkill\b/.test(text)) violations.push(rel);
  }
  assert.deepEqual(violations, [], `Never use pkill (only kill specific PIDs): ${violations.join(', ')}`);
});

test('No team regression: TeamConfig / teamId / team-comm never reintroduced outside legacy cleanup', () => {
  const legacyAllowed = new Set(['src/memory/db.ts', 'src/runtime/migrations.ts']);
  const pattern = /\b(TeamConfig|teamId|team_id)\b|team-comm/;
  const violations: string[] = [];
  for (const rel of [...walkFiles('src', ['.ts', '.tsx', '.mts']), ...walkFiles('web/src', ['.ts', '.tsx'])]) {
    if (legacyAllowed.has(rel)) continue;
    const text = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    if (pattern.test(text)) violations.push(rel);
  }
  assert.deepEqual(violations, [], `team concept was removed (D22-D24): ${violations.join(', ')}`);
});

test('Scheduler timer discipline: no setTimeout/clearTimeout in scheduler.ts or routine-*.ts', () => {
  const targets = [
    'src/runtime/scheduler.ts',
    ...walkFiles('src/runtime', ['.ts']).filter((f) => path.basename(f).startsWith('routine-')),
  ];
  const violations: string[] = [];
  for (const rel of targets) {
    if (!fs.existsSync(path.join(repoRoot, rel))) continue;
    const { program } = parseFile(rel);
    walk(program, (node) => {
      if (node.type !== 'CallExpression') return;
      const name = node.callee?.type === 'Identifier' ? node.callee.name : node.callee?.property?.name;
      if (name === 'setTimeout' || name === 'clearTimeout') violations.push(`${rel}: ${name}`);
    });
  }
  assert.deepEqual(violations, [], `Routine scheduling uses durable sleepUntil, not process timers: ${violations.join(', ')}`);
});

test('Credential UI invariant: type="password" JSX attribute is forbidden outside login/password/SecretInput', () => {
  const allowed = new Set([
    'features/auth/PasswordLoginScreen.tsx',
    'features/settings/PasswordSettingsCard.tsx',
    'components/SecretInput.tsx',
  ]);
  const violations: string[] = [];
  for (const rel of listWebSources()) {
    if (!rel.endsWith('.tsx') || allowed.has(rel)) continue;
    const ast = webAst(rel);
    const hits = findPasswordTypeAttrs(ast.program, ast.text);
    if (hits.length > 0) violations.push(`${rel}: ${hits.join(', ')}`);
  }
  assert.deepEqual(violations, [], `Use <SecretInput> for credential fields instead of type="password":\n${violations.join('\n')}`);

  const badJsx = '<input type="password" />';
  assert.equal(findPasswordTypeAttrs(parseSnippet('bad.tsx', badJsx), badJsx).length, 1);
});

test('Select UI invariant: raw <select> JSX element is forbidden outside ui/Select.tsx (including kernel plugins)', () => {
  const allowed = new Set(['ui/Select.tsx']);
  const violations: string[] = [];
  for (const rel of listWebSources()) {
    if (!rel.endsWith('.tsx') || allowed.has(rel)) continue;
    const ast = webAst(rel);
    const hits = findRawSelectTags(ast.program);
    if (hits > 0) violations.push(`web/src/${rel}: ${hits}`);
  }
  for (const rel of [...walkFiles('kernel-plugins', ['.tsx']), ...walkFiles('examples/kernel-plugins', ['.tsx'])]) {
    const { program } = parseFile(rel);
    const hits = findRawSelectTags(program);
    if (hits > 0) violations.push(`${rel}: ${hits}`);
  }
  assert.deepEqual(
    violations,
    [],
    `Use <Select> from web/src/ui/Select.tsx (or 'pi-bot/client' in kernel plugins) instead of raw <select>:\n${violations.join('\n')}`,
  );

  // Negative self-check
  assert.equal(findRawSelectTags(parseSnippet('bad.tsx', '<select><option /></select>')), 1);
  assert.equal(findRawSelectTags(parseSnippet('good.tsx', '<Select><option /></Select>')), 0);
});

test('Dispatch collapse invariant: web/src/lib/dispatchCollapse.ts contains no hardcoded tool-name literals', () => {
  const forbiddenTools = new Set(['assign_task', 'delegate_task', 'spawn_subagent', 'send_message', 'message_task']);
  const ast = webAst('lib/dispatchCollapse.ts');
  const found: string[] = [];
  walk(ast.program, (node) => {
    if (node.type === 'Literal' && typeof node.value === 'string' && forbiddenTools.has(node.value)) {
      found.push(node.value);
    }
  });
  assert.deepEqual(found, [], `Tool name matching belongs only in src/runtime/live-view/constants.ts: ${found.join(', ')}`);
});

test('Header responsive invariant: ChatHeaderBar/ChatHeaderMoreMenu never use innerWidth or matchMedia', () => {
  for (const rel of ['features/chat/area/ChatHeaderBar.tsx', 'features/chat/area/ChatHeaderMoreMenu.tsx']) {
    const ast = webAst(rel);
    const hits: string[] = [];
    walk(ast.program, (node) => {
      if (node.type === 'Identifier' && (node.name === 'innerWidth' || node.name === 'matchMedia')) {
        hits.push(textOf(rel, node));
      }
    });
    assert.deepEqual(hits, [], `${rel} must use CSS breakpoints (hidden sm:flex), not JS viewport checks`);
  }
});

test('Frontend test helper invariant: test/*.test.ts never reads or runtime-imports ../web/src directly', () => {
  const violations: string[] = [];
  for (const rel of walkFiles('test', ['.ts'])) {
    if (rel === 'test/repo-invariants.test.ts' || rel.startsWith('test/helpers/')) continue;
    const { text, program } = parseFile(rel);
    violations.push(...findDirectWebSrcImports(rel, text, program));
  }
  assert.deepEqual(violations, [], `Use importWeb() / readWebSource() from ./helpers/web.js:\n${violations.join('\n')}`);
});

test('Frontend test helper invariant: inline `type` specifiers are type-only imports (#738)', () => {
  const scan = (code: string) => {
    const name = 'injected.test.ts';
    return findDirectWebSrcImports(name, code, parseSnippet(name, code));
  };

  assert.deepEqual(
    scan("import { type AppState } from '../web/src/store/state.js';"),
    [],
    'import { type AppState } 是纯类型导入，不能报成 runtime import',
  );
  assert.deepEqual(
    scan("import { type AppState, createApp } from '../web/src/store/state.js';"),
    ['injected.test.ts: runtime import ../web/src/store/state.js'],
    'import { type A, B } 混有值导入，必须报 runtime import',
  );
  // 空 specifier 与 `import '…'` 一样会执行目标模块（副作用），保持修复前语义：仍算 runtime import。
  assert.deepEqual(
    scan("import {} from '../web/src/store/state.js';"),
    ['injected.test.ts: runtime import ../web/src/store/state.js'],
    'import {} 没有 specifier 可证明是类型导入，按 runtime 处理',
  );
});

test('Lint suppression discipline: every oxlint-disable-next-line must carry a -- <reason>', () => {
  const missing: string[] = [];
  for (const rel of [
    ...walkFiles('src', ['.ts', '.tsx', '.mts', '.js', '.mjs']),
    ...walkFiles('web/src', ['.ts', '.tsx']),
    ...walkFiles('scripts', ['.ts', '.mts', '.js', '.mjs']),
    ...walkFiles('test', ['.ts']),
  ]) {
    if (rel === 'test/repo-invariants.test.ts') continue;
    const lines = fs.readFileSync(path.join(repoRoot, rel), 'utf8').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (/oxlint-disable-next-line\b/.test(line) && !/\s--\s+\S/.test(line)) {
        missing.push(`${rel}:${i + 1}: ${line.trim()}`);
      }
    }
  }
  assert.deepEqual(missing, [], `oxlint-disable-next-line must include "-- <reason>":\n${missing.join('\n')}`);
});

test('SSRF boundary: net-guard and web plugin never call global fetch()', () => {
  for (const rel of ['src/security/net-guard.ts', 'src/plugins/web.ts']) {
    const { program } = parseFile(rel);
    const calls: string[] = [];
    walk(program, (node) => {
      if (node.type !== 'CallExpression') return;
      if (node.callee?.type === 'Identifier' && node.callee.name === 'fetch') calls.push('fetch');
      if (
        node.callee?.type === 'MemberExpression' &&
        node.callee.object?.name === 'globalThis' &&
        node.callee.property?.name === 'fetch'
      ) {
        calls.push('globalThis.fetch');
      }
    });
    assert.deepEqual(calls, [], `${rel} must use node:http(s) lookup pinning, not global fetch()`);
  }
});

test('Uploads deletion boundary: unlink/rmSync referencing upload paths only in approved modules', () => {
  const approvedPrefix = ['src/media/', 'src/domain/uploads-trash.ts', 'src/domain/trash.ts'];
  const approvedExact = new Set([
    'src/routes/threads/attachments.ts',
    'src/runtime/uploads-service.ts',
    'src/runtime/conversation-service/send.ts',
    'src/runtime/delete-cascade.ts',
  ]);
  const violations: string[] = [];
  for (const rel of walkFiles('src', ['.ts', '.mts', '.js', '.mjs'])) {
    if (approvedExact.has(rel) || approvedPrefix.some((p) => rel.startsWith(p))) continue;
    const { text, program } = parseFile(rel);
    walk(program, (node) => {
      if (node.type !== 'CallExpression') return;
      const name = node.callee?.type === 'Identifier' ? node.callee.name : node.callee?.property?.name;
      if (name !== 'unlink' && name !== 'unlinkSync' && name !== 'rmSync') return;
      const snippet = text.slice(node.start, node.end);
      if (/upload/i.test(snippet)) violations.push(`${rel}: ${snippet}`);
    });
  }
  assert.deepEqual(violations, [], `Direct upload unlink/rmSync outside approved modules:\n${violations.join('\n')}`);
});

test('Built-in extension invariant: extensions/* must not bundle node_modules or external runtime dependencies', () => {
  const extRoot = path.join(repoRoot, 'extensions');
  if (!fs.existsSync(extRoot)) return;
  for (const entry of fs.readdirSync(extRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(extRoot, entry.name);
    assert.equal(fs.existsSync(path.join(dir, 'node_modules')), false, `extensions/${entry.name}/node_modules must not exist`);
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { dependencies?: Record<string, unknown> };
      assert.deepEqual(Object.keys(pkg.dependencies ?? {}), [], `extensions/${entry.name}/package.json must have zero runtime dependencies`);
    }
  }
});
