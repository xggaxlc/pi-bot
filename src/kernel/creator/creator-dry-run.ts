import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import * as esbuild from 'esbuild';
import type { KernelCreatorTestResult, KernelPluginManifest } from '../../contracts/kernel-plugins.js';
import { realpathIfExists } from '../../domain/path-normalize.js';
import { errorText, isInsidePluginDir } from '../host/loader-utils.js';

export const DRY_RUN_TIMEOUT_MS = 10_000;

function formatEsbuildError(error: unknown): string {
  const errs = (
    error as { errors?: Array<{ text: string; location?: { file?: string; line?: number; column?: number } | null }> }
  )?.errors;
  if (Array.isArray(errs) && errs.length > 0) {
    return errs
      .slice(0, 5)
      .map((e) =>
        `${e.location ? `${e.location.file ?? ''}:${e.location.line ?? 0}:${e.location.column ?? 0} ` : ''}${e.text}`.trim(),
      )
      .join('; ');
  }
  return errorText(error);
}

function buildWorkerExecArgv(): string[] {
  const out: string[] = [];
  const seenValues = new Set<string>();
  const pushFlag = (flag: string, val: string | undefined) => {
    if (!val || !val.includes('tsx') || seenValues.has(val)) return;
    seenValues.add(val);
    out.push(flag, val);
  };
  const argv = process.execArgv;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--require' || arg === '-r' || arg === '--import') {
      pushFlag(arg === '-r' ? '--require' : arg, argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--require=')) {
      pushFlag('--require', arg.slice('--require='.length));
    } else if (arg.startsWith('--import=')) {
      pushFlag('--import', arg.slice('--import='.length));
    }
  }
  return out;
}

/**
 * Statically verifies that a draft kernel plugin entry exports `default` or `apply`
 * via esbuild metafile analysis — ZERO user code execution.
 */
export async function checkStaticDraftEntryExports(input: {
  id: string;
  draftDir: string;
  manifest: KernelPluginManifest;
  liveServices: ReadonlySet<string>;
  warnings: readonly string[];
  clientBundleBytes?: number;
  clientBundleHash?: string;
}): Promise<KernelCreatorTestResult> {
  const realDir = realpathIfExists(input.draftDir);
  const realEntry = realpathIfExists(path.resolve(input.draftDir, input.manifest.entry));
  if (!realDir || !realEntry || !isInsidePluginDir(realDir, realEntry)) {
    return {
      ok: false,
      id: input.id,
      errors: [`Entry file escapes draft directory: ${input.manifest.entry}`],
      warnings: [...input.warnings],
      manifest: input.manifest,
    };
  }
  try {
    const res = await esbuild.build({
      entryPoints: [realEntry],
      bundle: false,
      write: false,
      format: 'esm',
      metafile: true,
      logLevel: 'silent',
      tsconfigRaw: '{}',
    });
    const outputs = Object.values(res.metafile?.outputs ?? {});
    const exportsList = outputs[0]?.exports ?? [];
    if (!exportsList.includes('default') && !exportsList.includes('apply')) {
      return {
        ok: false,
        id: input.id,
        errors: ['Plugin entry must export an apply(ctx, config) function or default export'],
        warnings: [...input.warnings],
        manifest: input.manifest,
        ...(input.clientBundleBytes !== undefined ? { clientBundleBytes: input.clientBundleBytes } : {}),
        ...(input.clientBundleHash !== undefined ? { clientBundleHash: input.clientBundleHash } : {}),
      };
    }
  } catch (error) {
    return {
      ok: false,
      id: input.id,
      errors: [`Failed to inspect draft entry exports: ${formatEsbuildError(error)}`],
      warnings: [...input.warnings],
      manifest: input.manifest,
      ...(input.clientBundleBytes !== undefined ? { clientBundleBytes: input.clientBundleBytes } : {}),
      ...(input.clientBundleHash !== undefined ? { clientBundleHash: input.clientBundleHash } : {}),
    };
  }

  const inject = [...(input.manifest.inject ?? [])];
  return {
    ok: true,
    id: input.id,
    errors: [],
    warnings: [...input.warnings],
    manifest: input.manifest,
    inject,
    missingServices: inject.filter((dep) => !input.liveServices.has(dep)),
    ...(input.clientBundleBytes !== undefined ? { clientBundleBytes: input.clientBundleBytes } : {}),
    ...(input.clientBundleHash !== undefined ? { clientBundleHash: input.clientBundleHash } : {}),
  };
}

/**
 * Executes a draft plugin dry-run mount inside an isolated `node:worker_threads` Worker
 * with a hard timeout and guaranteed `tmpRoot` cleanup so `process.exit()`, infinite loops,
 * or leaked timers cannot crash or hang the live server.
 */
export async function runDryRunInWorker(input: {
  id: string;
  draftDir: string;
  manifest: KernelPluginManifest;
  overrideConfig?: Record<string, unknown>;
  liveServices: string[];
  warnings: string[];
  timeoutMs: number;
  clientBundleBytes?: number;
  clientBundleHash?: string;
}): Promise<KernelCreatorTestResult> {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `pibot-kernel-dryrun-${input.id}-`));
  const workerUrl = new URL('./dry-run-worker.ts', import.meta.url);
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await new Promise<KernelCreatorTestResult>((resolve) => {
      let settled = false;
      const finish = (res: KernelCreatorTestResult) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(res);
      };

      worker = new Worker(workerUrl, {
        execArgv: buildWorkerExecArgv(),
        workerData: {
          id: input.id,
          draftDir: input.draftDir,
          manifest: input.manifest,
          overrideConfig: input.overrideConfig,
          liveServices: input.liveServices,
          tmpRoot,
        },
      });

      timer = setTimeout(() => {
        finish({
          ok: false,
          id: input.id,
          dryRunStatus: 'failed',
          errors: [`Dry-run worker timed out after ${input.timeoutMs}ms`],
          warnings: [...input.warnings],
          manifest: input.manifest,
        });
        void worker?.terminate().catch(() => {});
      }, input.timeoutMs);
      timer.unref?.();

      worker.once('message', (msg: KernelCreatorTestResult) => {
        finish({
          ...msg,
          warnings: [...input.warnings, ...(msg.warnings ?? [])],
          ...(input.clientBundleBytes !== undefined ? { clientBundleBytes: input.clientBundleBytes } : {}),
          ...(input.clientBundleHash !== undefined ? { clientBundleHash: input.clientBundleHash } : {}),
        });
      });

      worker.once('error', (err) => {
        finish({
          ok: false,
          id: input.id,
          dryRunStatus: 'failed',
          errors: [`Dry-run worker error: ${errorText(err)}`],
          warnings: [...input.warnings],
          manifest: input.manifest,
        });
      });

      worker.once('exit', (code) => {
        finish({
          ok: false,
          id: input.id,
          dryRunStatus: 'failed',
          errors: [`Dry-run worker exited prematurely (code ${code})`],
          warnings: [...input.warnings],
          manifest: input.manifest,
        });
      });
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (worker) {
      await worker.terminate().catch(() => {});
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}
