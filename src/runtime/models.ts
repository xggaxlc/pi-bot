import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { ModelInfo, ModelRef } from '../domain/types.js';
import { createLogger } from '../log.js';

const log = createLogger('models');

/**
 * Model catalog. `ModelRuntime` implements pi-ai's `Models`, so it plugs straight into the Harness,
 * and it reads the same `~/.pi/agent/models.json` the Pi CLI uses. No provider heuristics: a bot's
 * model comes from `bot.yaml`, and `defaultModelRef()` only picks a fallback when a bot has none.
 */
export class ModelManager {
  private runtime: ModelRuntime | undefined;
  private initialized = false;

  async init(): Promise<void> {
    if (this.initialized) return;
    const modelsPath = path.join(os.homedir(), '.pi', 'agent', 'models.json');
    try {
      this.runtime = await ModelRuntime.create({
        modelsPath: fs.existsSync(modelsPath) ? modelsPath : undefined,
      } as never);
      log.info(`loaded ${this.list().length} models`);
    } catch (error) {
      log.warn('models.json unavailable, falling back to built-in catalog', error);
      try {
        this.runtime = await ModelRuntime.create({} as never);
      } catch (fallbackError) {
        log.error('no model catalog available', fallbackError);
      }
    }
    this.initialized = true;
  }

  get models(): ModelRuntime {
    if (!this.runtime) throw new Error('ModelManager 未初始化');
    return this.runtime;
  }

  list(): ModelInfo[] {
    if (!this.runtime) return [];
    return this.runtime.getAllModels().map((model) => ({
      id: model.id,
      name: model.name ?? model.id,
      provider: model.provider,
      reasoning: 'reasoning' in model ? Boolean(model.reasoning) : false,
      contextWindow: 'contextWindow' in model ? Number(model.contextWindow) : undefined,
    }));
  }

  resolve(ref: ModelRef | string | undefined): ModelRef | undefined {
    if (!ref) return undefined;
    if (typeof ref === 'string') {
      const trimmed = ref.trim();
      if (!trimmed) return undefined;
      const all = this.runtime?.getAllModels() ?? [];
      const exact = all.find((m) => `${m.provider}/${m.id}` === trimmed || m.id === trimmed);
      return exact ? { provider: exact.provider, modelId: exact.id } : undefined;
    }
    const found = this.runtime?.getAllModels().find((model) => model.provider === ref.provider && model.id === ref.modelId);
    return found ? { provider: found.provider, modelId: found.id } : undefined;
  }

  /** Fallback when a bot has no model configured: an explicit env override, then a fast remote model. */
  defaultModelRef(): ModelRef | undefined {
    const fromEnv = process.env.PI_BOT_MODEL;
    if (fromEnv?.includes('/')) {
      const [provider, ...rest] = fromEnv.split('/');
      const resolved = this.resolve({ provider, modelId: rest.join('/') });
      if (resolved) return resolved;
    }
    const all = this.list();
    const preferred =
      all.find((model) => model.provider === 'magpie' && /glm-5\.3/i.test(model.id)) ??
      all.find((model) => model.provider === 'magpie' && /flash/i.test(model.id)) ??
      all.find((model) => model.provider === 'magpie') ??
      all.find((model) => /gpt/i.test(model.id)) ??
      all[0];
    return preferred ? { provider: preferred.provider, modelId: preferred.id } : undefined;
  }
}
