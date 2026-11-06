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

  /**
   * Chat models the user actually configured in `~/.pi/agent/models.json`.
   * The built-in catalog (Claude, Gemini, GPT, …) stays available to the runtime for resolution,
   * but the picker only lists providers declared in that file.
   */
  list(): ModelInfo[] {
    if (!this.runtime) return [];
    const allowed = this.configuredProviderIds();
    const chat = this.runtime.getModels();
    const source = allowed ? chat.filter((model) => allowed.has(model.provider)) : chat;
    return (source.length > 0 ? source : chat).map((model) => ({
      id: model.id,
      name: model.name ?? model.id,
      provider: model.provider,
      reasoning: 'reasoning' in model ? Boolean(model.reasoning) : false,
      contextWindow: 'contextWindow' in model ? Number(model.contextWindow) : undefined,
    }));
  }

  /** Context window of a configured model, when the catalog knows it. */
  contextWindow(ref: ModelRef | undefined): number | undefined {
    if (!this.runtime || !ref) return undefined;
    const model = this.runtime.getModel(ref.provider, ref.modelId);
    const size = model && 'contextWindow' in model ? Number(model.contextWindow) : 0;
    return size > 0 ? size : undefined;
  }

  /** Provider ids declared in models.json. `null` when that file is absent: the caller shows the full chat catalog. */
  private configuredProviderIds(): Set<string> | null {
    const modelsPath = path.join(os.homedir(), '.pi', 'agent', 'models.json');
    if (!fs.existsSync(modelsPath)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(modelsPath, 'utf8')) as { providers?: Record<string, unknown> };
      const ids = Object.keys(raw.providers ?? {});
      return ids.length > 0 ? new Set(ids) : null;
    } catch (error) {
      log.warn('could not read models.json providers', error);
      return null;
    }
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
