#!/usr/bin/env node
// Source-level guards introduced by the entropy-governance plan (batch 1).
//
// 1. Library code (`src/**`, excluding `src/cli/**` and `src/log.ts`) must not call `console.*`.
//    Baseline at introduction was zero hits, so this rule blocks.
// 2. Tests must not hard-code a runtime path into `web/src` (type-only imports are allowed;
//    runtime reads/imports should go through `test/helpers/web.ts` or `web-types.ts`).
//    Baseline at introduction was not zero, so this rule is report-only until the hits are gone.
// 3. `type="password"` / `'password'` as a JSX input type is only allowed on the login page
//    and in the SecretInput fallback (`web/src/lib/secretInput.ts`). This rule blocks.
// 4. Code-surface hex `#191816` / `#22201d` / `#181816` must use `--bg-code` / `--text-code` tokens.
//    Allowed only in the token definition (`web/src/index.css`) and the iframe theme map.
//    This rule blocks.
//
// Usage: node scripts/check-source-guards.mjs

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "oxc-parser";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const PASSWORD_ALLOW = new Set([
  "features/auth/PasswordLoginScreen.tsx",
  "components/SecretInput.tsx",
  "lib/secretInput.ts",
]);

function walk(dir, acc, predicate) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === ".git") continue;
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, acc, predicate);
    else if (predicate(full, name)) acc.push(full);
  }
  return acc;
}

function rel(file, from = root) {
  return path.relative(from, file).split(path.sep).join("/");
}

function parseFile(file) {
  const text = readFileSync(file, "utf8");
  const parsed = parseSync(file, text);
  return { text, program: parsed.program, errors: parsed.errors ?? [] };
}

function walkAst(node, visit) {
  if (!node || typeof node !== "object") return;
  visit(node);
  for (const value of Object.values(node)) {
    if (!value || typeof value !== "object") continue;
    if (Array.isArray(value)) {
      for (const item of value) walkAst(item, visit);
    } else if (typeof value.type === "string") {
      walkAst(value, visit);
    }
  }
}

function lineOf(text, index) {
  return text.slice(0, index).split(/\n/).length;
}

// ---------------------------------------------------------------------------
// 1. console.* in library src
// ---------------------------------------------------------------------------
const consoleHits = [];
const srcFiles = walk(path.join(root, "src"), [], (full, name) => /\.(ts|tsx|js|mjs)$/.test(name));
for (const file of srcFiles) {
  const relative = rel(file);
  if (relative.startsWith("src/cli/") || relative === "src/log.ts") continue;
  const { text, program } = parseFile(file);
  walkAst(program, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = node.callee;
    if (!callee || callee.type !== "MemberExpression") return;
    const obj = callee.object;
    if (!obj || obj.type !== "Identifier" || obj.name !== "console") return;
    const prop = callee.property;
    const method =
      prop?.type === "Identifier" && !callee.computed
        ? prop.name
        : prop?.type === "Literal"
          ? String(prop.value)
          : "?";
    consoleHits.push(`${relative}:${lineOf(text, node.start)}: console.${method}(...)`);
  });
}

// ---------------------------------------------------------------------------
// 2. runtime ../web/src paths in tests
// ---------------------------------------------------------------------------
const WEB_SRC_PATH = /^(?:(?:\.\.\/)+)?web\/src(?:\/[\w./-]*)?$/;
const webSrcHits = [];
const testFiles = walk(path.join(root, "test"), [], (full, name) => /\.(ts|tsx|js|mjs)$/.test(name));
for (const file of testFiles) {
  const relative = rel(file);
  if (relative === "test/helpers/web.ts" || relative === "test/helpers/web-types.ts") continue;
  const { text, program } = parseFile(file);
  const typeOnlyRanges = [];
  walkAst(program, (node) => {
    if (node.type === "ImportDeclaration" && node.importKind === "type") {
      typeOnlyRanges.push([node.start, node.end]);
    }
    if (node.type === "TSImportType") {
      typeOnlyRanges.push([node.start, node.end]);
    }
  });
  const inTypeOnly = (start) => typeOnlyRanges.some(([a, b]) => start >= a && start <= b);

  walkAst(program, (node) => {
    let value;
    if (node.type === "Literal" && typeof node.value === "string") value = node.value;
    else if (node.type === "TemplateElement" && typeof node.value?.cooked === "string") {
      value = node.value.cooked;
    } else {
      return;
    }
    if (!WEB_SRC_PATH.test(value)) return;
    if (inTypeOnly(node.start)) return;
    webSrcHits.push(`${relative}:${lineOf(text, node.start)}: ${JSON.stringify(value)}`);
  });
}

// ---------------------------------------------------------------------------
// 3. type="password" AST whitelist in web/src
// ---------------------------------------------------------------------------
const passwordHits = [];
const webSrcRoot = path.join(root, "web/src");
const webFiles = walk(webSrcRoot, [], (full, name) => /\.(ts|tsx)$/.test(name));
for (const file of webFiles) {
  const relative = rel(file, webSrcRoot);
  if (PASSWORD_ALLOW.has(relative)) continue;
  const { text, program } = parseFile(file);
  walkAst(program, (node) => {
    if (node.type !== "JSXAttribute") return;
    const name = node.name;
    const attrName = name?.type === "JSXIdentifier" ? name.name : "";
    if (attrName !== "type") return;
    let mentionsPassword = false;
    walkAst(node.value ?? {}, (child) => {
      if (child.type === "Literal" && child.value === "password") mentionsPassword = true;
      if (child.type === "TemplateElement" && child.value?.cooked === "password") mentionsPassword = true;
    });
    if (!mentionsPassword) return;
    passwordHits.push(`${rel(file)}:${lineOf(text, node.start)}: JSX type attribute mentions "password"`);
  });
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
let failed = false;

console.log(`check:source-guards: console.* in library src: ${consoleHits.length}`);
for (const hit of consoleHits) console.error(`  ${hit}`);
if (consoleHits.length) {
  console.error("check:source-guards: library code must not call console.* (use src/log.ts). This rule blocks.");
  failed = true;
} else {
  console.log("check:source-guards: console.* ok (0 hits, blocking)");
}

console.log(`check:source-guards: runtime web/src paths in tests: ${webSrcHits.length}`);
for (const hit of webSrcHits) console.log(`  ${hit}`);
if (webSrcHits.length) {
  console.log(
    "check:source-guards: report-only (baseline is not zero). Type-only imports are allowed; runtime paths should go through test/helpers/web.ts.",
  );
} else {
  console.log("check:source-guards: web/src runtime paths ok (0 hits; would block if this stays zero)");
}

console.log(`check:source-guards: type="password" outside whitelist: ${passwordHits.length}`);
for (const hit of passwordHits) console.error(`  ${hit}`);
if (passwordHits.length) {
  console.error(
    `check:source-guards: type="password" is only allowed in: ${[...PASSWORD_ALLOW].join(", ")}. This rule blocks.`,
  );
  failed = true;
} else {
  console.log("check:source-guards: SecretInput / password whitelist ok (0 hits, blocking)");
}

const CODE_HEX_RE = /#191816|#22201d|#181816/gi;
const CODE_HEX_ALLOW = new Set(["web/src/index.css", "web/src/lib/sandboxedIframe.ts"]);
const codeHexHits = [];
const webSrcFiles = walk(path.join(root, "web/src"), [], (full, name) =>
  /\.(?:ts|tsx|js|jsx|css)$/.test(name),
);
for (const file of webSrcFiles) {
  const relFile = rel(file);
  if (CODE_HEX_ALLOW.has(relFile)) continue;
  const text = readFileSync(file, "utf8");
  for (const match of text.matchAll(CODE_HEX_RE)) {
    const index = match.index ?? 0;
    const line = text.slice(0, index).split("\n").length;
    codeHexHits.push(`${relFile}:${line}: ${match[0]}`);
  }
}
console.log(`check:source-guards: code-surface hex literals outside token files: ${codeHexHits.length}`);
for (const hit of codeHexHits) console.error(`  ${hit}`);
if (codeHexHits.length) {
  console.error(
    "check:source-guards: #191816 / #22201d / #181816 must use --bg-code / --bg-code-header / --bg-code-deep / --text-code. This rule blocks.",
  );
  failed = true;
} else {
  console.log("check:source-guards: code-surface tokens ok (0 hits, blocking)");
}

process.exit(failed ? 1 : 0);
