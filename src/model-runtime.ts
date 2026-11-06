import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { AgentRole, ModelInfo } from './types.js';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

export class ModelManager {
  private runtime: any = null;
  private initialized = false;

  public async init() {
    if (this.initialized) return;

    const agentDir = path.join(os.homedir(), '.pi', 'agent');
    const modelsPath = path.join(agentDir, 'models.json');

    try {
      this.runtime = await ModelRuntime.create({
        modelsPath: fs.existsSync(modelsPath) ? modelsPath : undefined,
      } as any);
      console.log('✓ ModelRuntime initialized successfully.');
    } catch (err: any) {
      console.warn('⚠️ Failed to initialize ModelRuntime with models.json, fallback to default:', err.message);
      try {
        this.runtime = await ModelRuntime.create();
      } catch (fallbackErr: any) {
        console.error('❌ ModelRuntime creation failed:', fallbackErr.message);
      }
    }
    this.initialized = true;
  }

  public getRuntime() {
    return this.runtime;
  }

  public getAvailableModels(): ModelInfo[] {
    if (!this.runtime) return [];
    try {
      const all = this.runtime.getAllModels();
      return all.map((m: any) => ({
        id: m.id,
        name: m.name || m.id,
        provider: m.provider,
        reasoning: !!m.reasoning,
      }));
    } catch {
      return [];
    }
  }

  public getModelById(modelId?: string) {
    if (!this.runtime || !modelId) return null;
    const all = this.runtime.getAllModels();
    return all.find((m: any) => m.id === modelId) || null;
  }

  public selectModelForRole(role: AgentRole, customModelId?: string) {
    if (!this.runtime) return null;

    if (customModelId) {
      const found = this.getModelById(customModelId);
      if (found) return found;
    }

    // Prefer magpie models from user's setup if available
    const magpieModels = this.runtime.getAllModels().filter((m: any) => m.provider === 'magpie');

    if (magpieModels.length > 0) {
      if (role === 'pm') {
        const preferred =
          magpieModels.find((m: any) => m.id.includes('deepseek-v4.1-flash')) ||
          magpieModels.find((m: any) => m.id.includes('gemini')) ||
          magpieModels[0];
        return preferred;
      }
      if (role === 'dev') {
        const preferred =
          magpieModels.find((m: any) => m.id.includes('deepseek-v4.1-flash')) ||
          magpieModels.find((m: any) => m.id.includes('GLM-5.3')) ||
          magpieModels[0];
        return preferred;
      }
      if (role === 'tester') {
        const preferred =
          magpieModels.find((m: any) => m.id.includes('GLM-5.3-Flash')) ||
          magpieModels.find((m: any) => m.id.includes('deepseek-v4.1-flash')) ||
          magpieModels[0];
        return preferred;
      }
    }

    const all = this.runtime.getAllModels();
    return all.length > 0 ? all[0] : null;
  }
}
