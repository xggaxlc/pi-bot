#!/usr/bin/env node
// Import-direction lint for `src/` (entropy-governance batch 9).
//
// Layer map (target shape from docs/specs/entropy-governance.md §2.2, plus existing dirs):
//   contracts → domain / db / media / memory / prompts / util / config / log
//     → runtime → routes | plugins | cli → server
//
// Blocking rules currently have zero hits and fail the check on any new edge.
// Historical violations that are not yet zero stay report + allowlist: listed
// edges are tolerated, any *new* edge (or a stale allowlist entry) fails.
// This batch does not move code to clear those baselines.
//
// contracts must not import runtime layers (runtime / routes / plugins / cli /
// server). That is not extended to “contracts cannot import domain / util / db”.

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
const matrix = new Map();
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
      const kind =
        node.importKind === "type" || (node.specifiers ?? []).every((s) => s.importKind === "type")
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

console.log("check:import-layers: enforceable rules (batch 9); historical leftovers are allowlisted");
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

function edgeKey(edge) {
  return `${edge.kind} ${edge.fromRel} → ${edge.toRel}`;
}

function sortEdges(hits) {
  return hits.sort((a, b) => a.fromRel.localeCompare(b.fromRel) || a.toRel.localeCompare(b.toRel) || a.kind.localeCompare(b.kind));
}

/** Frozen at batch 9 head; new edges fail, stale entries fail. Do not grow this by moving code in this batch. */
const ALLOWLISTS = {
  "runtime-plugins-value": [
    "value runtime/collab-service.ts → plugins/external-content.ts",
    "value runtime/conversation-service.ts → plugins/external-content.ts",
    "value runtime/direct-models.ts → plugins/net-guard.ts",
    "value runtime/extension-authoring.ts → plugins/net-guard.ts",
    "value runtime/extension-host.ts → plugins/external-content.ts",
    "value runtime/followups.ts → plugins/external-content.ts",
    "value runtime/mcp-manager.ts → plugins/external-content.ts",
    "value runtime/message-reply.ts → plugins/external-content.ts",
    "value runtime/platform-boot.ts → plugins/index.ts",
    "value runtime/platform.ts → plugins/codemode.ts",
    "value runtime/platform.ts → plugins/index.ts",
    "value runtime/routine-delivery.ts → plugins/external-content.ts",
    "value runtime/task-card-context.ts → plugins/external-content.ts",
    "value runtime/webhooks.ts → plugins/external-content.ts",
    "value runtime/work-delivery.ts → plugins/external-content.ts",
    "value runtime/work-phase-routine.ts → plugins/external-content.ts",
    "value runtime/work-reconcile.ts → plugins/external-content.ts",
    "value runtime/work-subagent.ts → plugins/external-content.ts",
    "value runtime/work-task-phases.ts → plugins/external-content.ts",
    "value runtime/work.ts → plugins/external-content.ts",
  ],
  "db-runtime": [
    "value db.ts → runtime/thread-index.ts",
    "value db/schedules.ts → runtime/work-items-mutate.ts",
    "value db/schedules.ts → runtime/work-items-read.ts",
    "value db/schema.ts → runtime/receipt-outbox-store.ts",
    "value db/schema.ts → runtime/retention-trash.ts",
    "value db/schema.ts → runtime/thread-index.ts",
    "value db/schema.ts → runtime/usage-ledger.ts",
    "value db/work-board.ts → runtime/work-items-mutate.ts",
    "value db/work-board.ts → runtime/work-items-read.ts",
  ],
  "memory-plugins": ["value memory/distill-trace.ts → plugins/index.ts"],
  "domain-plugins-value": ["value domain/provider-refresh.ts → plugins/net-guard.ts"],
};

const RUNTIME_LAYERS = new Set(["runtime", "routes", "plugins", "cli", "server"]);

const RULES = [
  {
    id: "routes-server",
    mode: "block",
    label: "routes must not import server.ts",
    pred: (e) => e.from === "routes" && (e.to === "server" || e.toRel === "server.ts"),
  },
  {
    id: "contracts-runtime-layers",
    mode: "block",
    label: "contracts must not import runtime layers (runtime / routes / plugins / cli / server)",
    pred: (e) => e.from === "contracts" && RUNTIME_LAYERS.has(e.to),
  },
  {
    id: "domain-routes-runtime-value",
    mode: "block",
    label: "domain must not value-import routes or runtime",
    pred: (e) => e.from === "domain" && e.kind === "value" && (e.to === "routes" || e.to === "runtime"),
  },
  {
    id: "runtime-plugins-value",
    mode: "allowlist",
    label: "runtime must not value-import plugins (allowlisted historical edges)",
    pred: (e) => e.from === "runtime" && e.to === "plugins" && e.kind === "value",
  },
  {
    id: "db-runtime",
    mode: "allowlist",
    label: "db must not import runtime (allowlisted historical edges)",
    pred: (e) => e.from === "db" && e.to === "runtime",
  },
  {
    id: "memory-plugins",
    mode: "allowlist",
    label: "memory must not import plugins (allowlisted historical edges)",
    pred: (e) => e.from === "memory" && e.to === "plugins",
  },
  {
    id: "domain-plugins-value",
    mode: "allowlist",
    label: "domain must not value-import plugins (allowlisted historical edges)",
    pred: (e) => e.from === "domain" && e.to === "plugins" && e.kind === "value",
  },
];

let failed = false;

for (const rule of RULES) {
  const hits = sortEdges(edges.filter(rule.pred));
  if (rule.mode === "block") {
    console.log(`check:import-layers: ${rule.label}: ${hits.length} (blocking)`);
    for (const hit of hits) console.error(`  ${edgeKey(hit)}`);
    if (hits.length) {
      console.error(`check:import-layers: ${rule.id} is blocking; remove the new edge or move it in a later batch.`);
      failed = true;
    }
    continue;
  }

  const allowed = new Set(ALLOWLISTS[rule.id] ?? []);
  const unexpected = hits.filter((hit) => !allowed.has(edgeKey(hit)));
  const present = new Set(hits.map(edgeKey));
  const stale = [...allowed].filter((key) => !present.has(key)).sort();
  console.log(
    `check:import-layers: ${rule.label}: ${hits.length} baseline, ${unexpected.length} new, ${stale.length} stale (report + allowlist)`,
  );
  if (verbose) {
    for (const hit of hits) console.log(`  ${edgeKey(hit)}`);
  }
  if (unexpected.length) {
    console.error(`check:import-layers: ${rule.id} has new edges not on the allowlist:`);
    for (const hit of unexpected) console.error(`  ${edgeKey(hit)}`);
    failed = true;
  }
  if (stale.length) {
    console.error(`check:import-layers: ${rule.id} allowlist has stale entries (edge is gone; delete it from the list):`);
    for (const key of stale) console.error(`  ${key}`);
    failed = true;
  }
}

if (verbose) {
  console.log("");
  console.log("Full matrix also available via: node scripts/check-import-layers.mjs --verbose");
}

if (failed) {
  console.error("check:import-layers: failed");
  process.exit(1);
}

console.log("check:import-layers: ok (blocking rules green; allowlists unchanged)");
process.exit(0);
