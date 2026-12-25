#!/usr/bin/env node
/**
 * Update `scripts/test-timings.json` (per-file CI durations for weighted sharding) and
 * reconcile `scripts/test-tiers.json` membership for added/removed test files.
 *
 * Sources:
 *   node scripts/update-test-timings.mjs --from-ci=<githubRunId>   (fetches `gh run view <id> --log`)
 *   node scripts/update-test-timings.mjs --from-log=<file> [--from-log=<file2> ...]
 *   node scripts/update-test-timings.mjs --from-json=<file>        (output of run-test-tier --timings-out)
 *
 * Membership policy: existing fast/slow assignments stay put (no churn on timing noise);
 * newly added test files join slow if their measured time >= --slow-threshold-ms (default 8000)
 * else fast; deleted files are removed. Pass `--reclassify` to re-apply the threshold to all files.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { listAllTestFiles, readJsonFile } from './test-tier-lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Parse `[run-test-tier]` per-file block headers emitted by test-pool.mjs. */
export function parseLogTimings(text) {
  const result = {};
  const re = /=== (test\/[^\s]+\.test\.ts) PASS \(([0-9.]+)s\) ===/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const file = m[1];
    const ms = Math.round(Number(m[2]) * 1000);
    if (ms > 0) result[file] = ms;
  }
  return result;
}

export function mergeTimings(current, measured, defaultMsFallback = 2000) {
  const files = { ...(current?.files ?? {}) };
  for (const [file, ms] of Object.entries(measured)) {
    if (Number.isFinite(ms) && ms > 0) files[file] = Math.round(ms);
  }
  let defaultMs = current?.defaultMs;
  if (!Number.isFinite(defaultMs) || defaultMs <= 0) {
    const vals = Object.values(files).sort((a, b) => a - b);
    defaultMs = vals.length > 0 ? vals[Math.floor(vals.length / 2)] : defaultMsFallback;
  }
  const sortedFiles = {};
  for (const k of Object.keys(files).sort()) sortedFiles[k] = files[k];
  return { defaultMs: Math.round(defaultMs), files: sortedFiles };
}

export function syncTierManifest(allFiles, current, measured, options = {}) {
  const threshold = options.slowThresholdMs ?? 8000;
  const reclassify = options.reclassify ?? false;
  const allSet = new Set(allFiles);
  const oldSlow = new Set((current?.slow ?? []).filter((f) => allSet.has(f)));
  const oldFast = new Set((current?.fast ?? []).filter((f) => allSet.has(f)));
  const fast = [];
  const slow = [];

  for (const file of [...allFiles].sort()) {
    const ms = measured[file];
    if (reclassify && ms !== undefined) {
      (ms >= threshold ? slow : fast).push(file);
    } else if (oldSlow.has(file)) {
      slow.push(file);
    } else if (oldFast.has(file)) {
      fast.push(file);
    } else {
      (ms !== undefined && ms >= threshold ? slow : fast).push(file);
    }
  }
  return { fast: fast.sort(), slow: slow.sort() };
}

export function serializeTimingsJson(timings) {
  const entries = Object.entries(timings.files);
  const lines = [];
  for (let i = 0; i < entries.length; i += 4) {
    const chunk = entries.slice(i, i + 4).map(([k, v]) => `${JSON.stringify(k)}: ${v}`);
    lines.push('    ' + chunk.join(', '));
  }
  const body = lines.length > 0 ? `{\n${lines.join(',\n')}\n  }` : '{}';
  return `{\n  "defaultMs": ${timings.defaultMs},\n  "files": ${body}\n}\n`;
}

export function serializeManifestJson(manifest) {
  const renderArr = (key, arr) => {
    const lines = [];
    for (let i = 0; i < arr.length; i += 3) {
      lines.push('    ' + arr.slice(i, i + 3).map((x) => JSON.stringify(x)).join(', '));
    }
    return `  ${JSON.stringify(key)}: [\n${lines.join(',\n')}\n  ]`;
  };
  return `{\n${renderArr('fast', manifest.fast)},\n${renderArr('slow', manifest.slow)}\n}\n`;
}

function main() {
  const args = process.argv.slice(2);
  const fromLogs = [];
  const fromJsons = [];
  const fromCi = [];
  let slowThresholdMs = 8000;
  let reclassify = false;

  for (const a of args) {
    if (a.startsWith('--from-log=')) fromLogs.push(a.slice('--from-log='.length));
    else if (a.startsWith('--from-json=')) fromJsons.push(a.slice('--from-json='.length));
    else if (a.startsWith('--from-ci=')) fromCi.push(a.slice('--from-ci='.length));
    else if (a.startsWith('--slow-threshold-ms=')) slowThresholdMs = Number(a.slice('--slow-threshold-ms='.length));
    else if (a === '--reclassify') reclassify = true;
    else throw new Error(`Unknown argument: ${a}`);
  }

  const measured = {};
  for (const p of fromLogs) Object.assign(measured, parseLogTimings(fs.readFileSync(p, 'utf8')));
  for (const p of fromJsons) Object.assign(measured, JSON.parse(fs.readFileSync(p, 'utf8')));
  for (const runId of fromCi) {
    const log = execFileSync('gh', ['run', 'view', String(runId), '--log'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    });
    Object.assign(measured, parseLogTimings(log));
  }

  const timingsPath = path.join(root, 'scripts', 'test-timings.json');
  const manifestPath = path.join(root, 'scripts', 'test-tiers.json');
  const currentTimings = fs.existsSync(timingsPath) ? readJsonFile(timingsPath) : { defaultMs: 2000, files: {} };
  const currentManifest = fs.existsSync(manifestPath) ? readJsonFile(manifestPath) : { fast: [], slow: [] };

  const nextTimings = mergeTimings(currentTimings, measured);
  // Keep only existing test files in timings map.
  const allFiles = listAllTestFiles(root);
  const allSet = new Set(allFiles);
  nextTimings.files = Object.fromEntries(Object.entries(nextTimings.files).filter(([f]) => allSet.has(f)));
  const nextManifest = syncTierManifest(allFiles, currentManifest, nextTimings.files, { slowThresholdMs, reclassify });

  fs.writeFileSync(timingsPath, serializeTimingsJson(nextTimings), 'utf8');
  fs.writeFileSync(manifestPath, serializeManifestJson(nextManifest), 'utf8');
  console.log(`Updated timings (${Object.keys(nextTimings.files).length} files) and manifest (fast=${nextManifest.fast.length}, slow=${nextManifest.slow.length}).`);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  main();
}
