import type {
  KernelCreatorApplyResult,
  KernelCreatorImportPackageResult,
  KernelCreatorTestResult,
} from '../../../types';

export type PackageModalPhase =
  | 'idle'
  | 'uploading'
  | 'preview'
  | 'testing'
  | 'applying'
  | 'applied_need_deps'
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
  return phase === 'uploading' || phase === 'testing' || phase === 'applying' || phase === 'installing_deps';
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

export function shouldOfferDepsInstall(
  applyResult: KernelCreatorApplyResult | null,
  preview: KernelCreatorImportPackageResult | null,
): boolean {
  if (!applyResult?.ok || !preview?.hasDependencies) return false;
  if (applyResult.plugin && applyResult.plugin.hasNodeModules) return false;
  return true;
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
