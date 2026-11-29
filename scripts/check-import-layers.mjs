#!/usr/bin/env node
// Baseline scan of import directions under `src/`. Report-only (always exits 0 unless the
// scanner itself fails). Complete enforceable layer rules land in entropy-governance batch 9;
// this script records the current graph so later batches can tighten from a known snapshot.
//
// Layer map (target shape from docs/specs/entropy-governance.md §2.2, plus existing dirs):
//   contracts → domain / db / media / memory / prompts / util / config / log
//     → runtime → routes | plugins | cli → server
// Known issues the later batches will address are called out explicitly:
//   runtime must not value-import plugins; routes must not import server.ts;
//   db must not import runtime; memory must not import plugins.

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "oxc-parser";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcRoot = path.join(root, "src");
const verbose = process.argv.includes("--verbose");

const TOP_LAYERS = new Set([
  "contracts",
  "domain",
  "db",
  "media",
  "memory",
  "prompts",
  "util",
  "runtime",
  "routes",
  "plugins",
  "cli",
]);

function walk(dir, acc) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules") continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, acc);
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith(".d.ts")) acc.push(full);
  }
  return acc;
}

function relSrc(file) {
  return path.relative(srcRoot, file).split(path.sep).join("/");
}

function layerOf(rel) {
  if (rel === "server.ts") return "server";
  if (rel === "config.ts") return "config";
  if (rel === "log.ts") return "log";
  if (rel === "db.ts") return "db";
  const top = rel.split("/")[0];
  return TOP_LAYERS.has(top) ? top : `other:${top}`;
}

function resolveImport(fromFile, specifier) {
  if (!specifier.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    base,
    base + ".ts",
    base + ".tsx",
    base + ".js",
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ];
  // specifier often ends in .js for ESM; strip and retry
  if (base.endsWith(".js")) {
    const stem = base.slice(0, -3);
    candidates.push(stem + ".ts", stem + ".tsx", stem);
  }
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) {
        const resolved = path.resolve(candidate);
        if (resolved.startsWith(srcRoot + path.sep) || resolved === path.join(srcRoot, path.basename(resolved))) {
          if (resolved.startsWith(srcRoot + path.sep)) return resolved;
        }
        if (resolved.startsWith(srcRoot + path.sep)) return resolved;
      }
    } catch {
      // try next
    }
  }
  // Last resort: classify by the relative specifier without existing-file check
  const approx = path.resolve(path.dirname(fromFile), specifier.replace(/\.js$/, ".ts"));
  if (approx.startsWith(srcRoot + path.sep)) return approx;
  return null;
}

function walkAst(node, visit) {
  if (!node || typeof node !== "object") return;
  visit(node);
  for (const value of Object.values(node)) {
    if (!value || typeof value !== "object") continue;
    if (Array.isArray(value)) for (const item of value) walkAst(item, visit);
    else if (typeof value.type === "string") walkAst(value, visit);
  }
}

const files = walk(srcRoot, []);
const matrix = new Map(); // fromLayer -> toLayer -> { value: n, type: n }
const edges = [];

function bump(from, to, kind) {
  if (!matrix.has(from)) matrix.set(from, new Map());
  const row = matrix.get(from);
  if (!row.has(to)) row.set(to, { value: 0, type: 0 });
  row.get(to)[kind] += 1;
}

function addEdge(fromFile, specifier, kind) {
  const resolved = resolveImport(fromFile, specifier);
  if (!resolved) return;
  const fromRel = relSrc(fromFile);
  const toRel = relSrc(resolved);
  const from = layerOf(fromRel);
  const to = layerOf(toRel);
  if (from === to) return;
  bump(from, to, kind);
  edges.push({ from, to, kind, fromRel, toRel });
}

for (const file of files) {
  const text = readFileSync(file, "utf8");
  const parsed = parseSync(file, text);
  walkAst(parsed.program, (node) => {
    if (node.type === "ImportDeclaration" && typeof node.source?.value === "string") {
      const kind = node.importKind === "type" || (node.specifiers ?? []).every((s) => s.importKind === "type")
        ? "type"
        : "value";
      addEdge(file, node.source.value, kind);
    }
    if (node.type === "ExportNamedDeclaration" && node.source && typeof node.source.value === "string") {
      const kind = node.exportKind === "type" ? "type" : "value";
      addEdge(file, node.source.value, kind);
    }
    if (node.type === "ExportAllDeclaration" && typeof node.source?.value === "string") {
      const kind = node.exportKind === "type" ? "type" : "value";
      addEdge(file, node.source.value, kind);
    }
  });
}

const layers = [
  "contracts",
  "domain",
  "db",
  "media",
  "memory",
  "prompts",
  "util",
  "config",
  "log",
  "runtime",
  "routes",
  "plugins",
  "cli",
  "server",
];

console.log("check:import-layers: baseline scan (report-only; full rules land in batch 9)");
if (verbose) {
console.log("");
console.log("Cross-layer import counts (value / type):");
const header = ["from\\to", ...layers].map((s) => s.padEnd(10)).join(" ");
console.log(header);
for (const from of layers) {
  const row = [from.padEnd(10)];
  const data = matrix.get(from) ?? new Map();
  for (const to of layers) {
    const cell = data.get(to);
    row.push(cell ? `${cell.value}/${cell.type}`.padEnd(10) : "-".padEnd(10));
  }
  console.log(row.join(" "));
}
}

function list(label, pred) {
  const hits = edges.filter(pred).sort((a, b) => a.fromRel.localeCompare(b.fromRel) || a.toRel.localeCompare(b.toRel));
  console.log(`${label}: ${hits.length}`);
  if (verbose) {
    for (const hit of hits) console.log(`  ${hit.kind} ${hit.fromRel} → ${hit.toRel}`);
  }
  return hits.length;
}

const runtimePluginsValue = list(
  "runtime value-import plugins (target: forbidden)",
  (e) => e.from === "runtime" && e.to === "plugins" && e.kind === "value",
);
const routesServer = list(
  "routes import server (target: forbidden)",
  (e) => e.from === "routes" && (e.to === "server" || e.toRel === "server.ts"),
);
const dbRuntime = list(
  "db import runtime (target: forbidden)",
  (e) => e.from === "db" && e.to === "runtime",
);
const memoryPlugins = list(
  "memory import plugins (target: forbidden)",
  (e) => e.from === "memory" && e.to === "plugins",
);
const contractsUp = list(
  "contracts import a higher layer (target: forbidden)",
  (e) =>
    e.from === "contracts" &&
    !["contracts"].includes(e.to) &&
    !String(e.to).startsWith("other:"),
);

console.log("");
console.log(
  `check:import-layers: flagged ${runtimePluginsValue + routesServer + dbRuntime + memoryPlugins + contractsUp} edges on known target rules (report-only, not blocking). Full matrix: node scripts/check-import-layers.mjs --verbose`,
);
process.exit(0);
