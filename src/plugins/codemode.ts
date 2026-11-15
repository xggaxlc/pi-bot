import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { createCodemodeExtension, type CodemodeNamespace } from '@earendil-works/pi-durable/codemode';
import type { Extension } from '@earendil-works/pi-durable';

const CODEMODE_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_WORKERS = 2;

const activeSandboxes = new Set<CodemodeSandbox>();
const extensionSandboxes = new WeakMap<Extension, CodemodeSandbox>();

function maxCodemodeWorkers(): number {
  const raw = process.env.PI_CODEMODE_MAX_WORKERS;
  if (!raw) return DEFAULT_MAX_WORKERS;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_WORKERS;
}

function createWorkerLimiter(): () => () => void {
  let activeWorkers = 0;
  return () => {
    const limit = maxCodemodeWorkers();
    if (activeWorkers >= limit) {
      throw new Error(`Too many codemode scripts running at once (limit ${limit}); try again shortly.`);
    }
    activeWorkers += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeWorkers = Math.max(0, activeWorkers - 1);
    };
  };
}

export function createCodemodePlugin(options?: { namespaces?: readonly CodemodeNamespace[] }): Extension {
  const sandbox = new CodemodeSandbox({
    memoryLimitBytes: CODEMODE_MEMORY_LIMIT_BYTES,
    acquireWorker: createWorkerLimiter(),
  });
  activeSandboxes.add(sandbox);
  const extension = createCodemodeExtension({
    sandbox,
    namespaces: options?.namespaces,
    models: true,
  });
  extensionSandboxes.set(extension, sandbox);
  return extension;
}

export async function closeCodemodeSandbox(extension?: Extension): Promise<void> {
  if (!extension) return;
  const sandbox = extensionSandboxes.get(extension);
  if (!sandbox) return;
  extensionSandboxes.delete(extension);
  activeSandboxes.delete(sandbox);
  await sandbox.close();
}

export async function closeAllCodemodeSandboxes(): Promise<void> {
  const list = [...activeSandboxes];
  activeSandboxes.clear();
  await Promise.allSettled(list.map((sandbox) => sandbox.close()));
}
