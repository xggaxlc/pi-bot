import type {
  KernelCreatorApplyResult,
  KernelCreatorImportPackageResult,
  KernelCreatorTestResult,
} from '../../../types';

export type PackageModalPhase =
  | 'idle'
  | 'uploading'
  | 'fetching'
  | 'preview'
  | 'testing'
  | 'applying'
  | 'applied_need_deps'
  | 'apply_failed_deps'
  | 'installing_deps';

/** Extract user-facing messages and field-level `errors` from any failed API call. */
export function describePackageError(err: unknown, fallback: string): string[] {
  const body = (err as { body?: unknown; errors?: unknown } | null)?.body;
  const fromBody = (body as { errors?: unknown; error?: unknown } | undefined)?.errors;
  if (Array.isArray(fromBody) && fromBody.length > 0) {
    return fromBody.map((item) => (typeof item === 'string' ? item : String(item)));
  }
  const fromErr = (err as { errors?: unknown } | null)?.errors;
  if (Array.isArray(fromErr) && fromErr.length > 0) {
    return fromErr.map((item) => (typeof item === 'string' ? item : String(item)));
  }
  const fromBodyError = (body as { error?: unknown } | undefined)?.error;
  if (typeof fromBodyError === 'string' && fromBodyError.trim()) return [fromBodyError];
  if (err instanceof Error && err.message.trim()) return [err.message];
  return [fallback];
}

export function isPackageBusy(phase: PackageModalPhase): boolean {
  return (
    phase === 'uploading'
    || phase === 'fetching'
    || phase === 'testing'
    || phase === 'applying'
    || phase === 'installing_deps'
  );
}

export function formatPackageSource(
  source: KernelCreatorImportPackageResult['source'],
): { repo: string; ref: string; shortCommit: string; subdir?: string } | null {
  if (!source || !source.repo || !source.commit) return null;
  return {
    repo: source.repo,
    ref: source.ref,
    shortCommit: source.commit.slice(0, 7),
    ...(source.subdir ? { subdir: source.subdir } : {}),
  };
}

/** Static validation `ok === false` hard-disables install. Safe mode does NOT block applyDraft (files can be installed). */
export function canApplyPackage(
  preview: KernelCreatorImportPackageResult | null,
  phase: PackageModalPhase,
): boolean {
  return Boolean(preview && preview.draftSaved && preview.ok && phase === 'preview');
}

/** Dry-run mount executes plugin code in an isolated worker, so it is unavailable in safe mode. */
export function canDryRunPackage(
  preview: KernelCreatorImportPackageResult | null,
  phase: PackageModalPhase,
  safeMode: boolean,
): boolean {
  return Boolean(preview?.ok && phase === 'preview' && !safeMode);
}

export function testResultSummary(result: KernelCreatorTestResult): { ok: boolean; detail: string } {
  if (result.ok) {
    return { ok: true, detail: result.dryRunStatus ?? (result.dryRunSkippedReason ?? 'ok') };
  }
  const detail = result.errors.length > 0 ? result.errors.join('; ') : (result.dryRunSkippedReason ?? 'failed');
  return { ok: false, detail };
}

export function dependencyEntries(preview: KernelCreatorImportPackageResult): Array<[string, string]> {
  return Object.entries(preview.dependencies ?? {}).sort(([a], [b]) => a.localeCompare(b));
}

function extractApplyPayload(input: unknown): Partial<KernelCreatorApplyResult> | null {
  if (!input || typeof input !== 'object') return null;
  const record = input as { body?: unknown; plugin?: unknown; backupId?: unknown; ok?: unknown };
  if (record.body && typeof record.body === 'object') {
    return record.body as Partial<KernelCreatorApplyResult>;
  }
  return record as Partial<KernelCreatorApplyResult>;
}

/** True when applyDraft already swapped files into the live directory and failed during load/reload. */
export function isApplyLiveLoadFailure(errOrResult: unknown): boolean {
  const payload = extractApplyPayload(errOrResult);
  return Boolean(payload && payload.ok !== true && payload.plugin && typeof payload.plugin === 'object');
}

/** True only when applyDraft returned a non-empty backupId that can actually be rolled back in the list. */
export function hasApplyBackup(errOrResult: unknown): boolean {
  const payload = extractApplyPayload(errOrResult);
  return typeof payload?.backupId === 'string' && payload.backupId.trim().length > 0;
}

export function formatInstallDepsOutputTail(output: unknown, maxChars = 600): string | null {
  if (typeof output !== 'string') return null;
  const trimmed = output.trim();
  if (!trimmed) return null;
  if (trimmed.length <= maxChars) return trimmed;
  return `…${trimmed.slice(trimmed.length - maxChars).trimStart()}`;
}

/** Format install-deps errors from either a thrown API error or a non-ok JSON result, keeping output tail. */
export function describeInstallDepsError(errOrResult: unknown, fallback: string): string[] {
  const record =
    errOrResult && typeof errOrResult === 'object'
      ? (errOrResult as { body?: unknown; error?: unknown; output?: unknown })
      : null;
  const messages =
    record && !record.body && !(errOrResult instanceof Error) && typeof record.error === 'string' && record.error.trim()
      ? [record.error]
      : describePackageError(errOrResult, fallback);
  const body = record?.body as { output?: unknown } | undefined;
  const tail = formatInstallDepsOutputTail(body?.output ?? record?.output);
  if (tail && !messages.some((m) => m.includes(tail))) {
    messages.push(tail);
  }
  return messages;
}

// Keep a static list here instead of importing node:module into the browser bundle.
const NODE_BUILTIN_MODULES = new Set([
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'constants',
  'crypto', 'dgram', 'diagnostics_channel', 'dns', 'domain', 'events', 'fs', 'http',
  'http2', 'https', 'inspector', 'module', 'net', 'os', 'path', 'perf_hooks', 'process',
  'punycode', 'querystring', 'readline', 'repl', 'stream', 'string_decoder', 'sys',
  'timers', 'tls', 'trace_events', 'tty', 'url', 'util', 'v8', 'vm', 'wasi',
  'worker_threads', 'zlib',
]);

function isBarePackageSpecifier(specifier: string): boolean {
  const trimmed = specifier.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('.') || trimmed.startsWith('/') || trimmed.startsWith('\\')) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return false;
  const root = trimmed.split('/')[0] ?? '';
  if (NODE_BUILTIN_MODULES.has(root)) return false;
  return true;
}

const PACKAGE_EXPORT_ERROR_RE = /ERR_PACKAGE_PATH_NOT_EXPORTED|is not defined by ["']exports["']/i;
const CANNOT_FIND_PACKAGE_RE = /\bCannot find package\b/i;
const SPECIFIER_ERROR_GLOBAL_RE =
  /\b(?:Cannot find package|Cannot find module|Could not resolve|Unsupported bare import|Cannot resolve package|Failed to resolve import)\s+["'`]([^"'`]+)["'`]/gi;
const MISSING_SPECIFIER_PHRASE_RE =
  /\b(?:Cannot find module|Could not resolve|Unsupported bare import|Cannot resolve package|Failed to resolve import)\b/i;
const MODULE_NOT_FOUND_CODE_RE = /\b(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)\b/i;

function isMissingDependencyMessage(message: string): boolean {
  if (PACKAGE_EXPORT_ERROR_RE.test(message)) return true;
  const matches = [...message.matchAll(SPECIFIER_ERROR_GLOBAL_RE)];
  if (matches.length > 0) {
    return matches.some((match) => isBarePackageSpecifier(match[1] ?? ''));
  }
  if (CANNOT_FIND_PACKAGE_RE.test(message)) return true;
  // Ignore generic prose (e.g. "Could not resolve host") or unquoted module errors.
  if (MISSING_SPECIFIER_PHRASE_RE.test(message)) return false;
  return MODULE_NOT_FOUND_CODE_RE.test(message);
}

export function isMissingDependencyError(applyResult: Partial<KernelCreatorApplyResult> | null): boolean {
  if (!applyResult) return false;
  const messages: string[] = [];
  if (Array.isArray(applyResult.errors)) {
    for (const item of applyResult.errors) {
      if (typeof item === 'string' && item.trim()) messages.push(item);
    }
  }
  if (typeof applyResult.plugin?.error === 'string' && applyResult.plugin.error.trim()) {
    messages.push(applyResult.plugin.error);
  }
  return messages.some((msg) => isMissingDependencyMessage(msg));
}

export function shouldOfferDepsInstall(
  applyResult: Partial<KernelCreatorApplyResult> | null,
  preview: KernelCreatorImportPackageResult | null,
): boolean {
  if (!applyResult) return false;
  if (applyResult.ok) {
    if (!preview?.hasDependencies) return false;
    if (applyResult.plugin && applyResult.plugin.hasNodeModules) return false;
    return true;
  }
  const declaresDeps = Boolean(preview?.hasDependencies || applyResult.plugin?.hasDependencies);
  return isApplyLiveLoadFailure(applyResult) && declaresDeps && isMissingDependencyError(applyResult);
}

export function sanitizeZipDownloadName(name: string, fallbackId: string): string {
  const cleaned = name.replace(/[\r\n"]/g, '').trim();
  if (cleaned && cleaned.endsWith('.zip')) return cleaned;
  return `${fallbackId}-plugin.zip`;
}

export function saveBlobAsFile(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
