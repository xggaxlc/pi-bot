import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import {
  buildRedactionNeedles,
  collectAllSecretValuesForRedaction,
  resolveBotSecretsForExecution,
} from '../../domain/secrets.js';
import { buildConversationEnv, isLocalEnvId } from '../conversation-env.js';
import type { EnvironmentsPool } from '../environments-pool.js';
import { errorMessage } from '../errors.js';
import { applyShellIsolation } from '../shell-isolation.js';

function cloneCleanProcessEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) out[k] = v;
  }
  delete out.PI_BOT_PASSWORD;
  return out;
}

export interface PreparedBackgroundJobExec {
  ok: true;
  execEnv: ExecutionEnv;
  resolvedCwd: string;
  execEnvVars: Record<string, string> | undefined;
  inheritEnv: boolean;
  needles: string[];
}

/** Only the redaction needles an ACP job needs — no ExecutionEnv, no shell isolation writes. */
export function collectBackgroundJobNeedles(input: { botId: string; nowMs: number }): string[] {
  const adminPassword = process.env.PI_BOT_ADMIN_PASSWORD?.trim();
  const globalSecrets = adminPassword
    ? [...collectAllSecretValuesForRedaction(), adminPassword]
    : collectAllSecretValuesForRedaction();
  const botSecrets = resolveBotSecretsForExecution(input.botId, input.nowMs);
  const allSecretValues =
    botSecrets.values.length > 0 ? [...globalSecrets, ...botSecrets.values] : globalSecrets;
  return buildRedactionNeedles(allSecretValues);
}

export function prepareBackgroundJobExecution(input: {
  botId: string;
  envId: string;
  cwd?: string;
  isRemoteTool: boolean;
  nowMs: number;
  environmentsPool: EnvironmentsPool;
  envFactory?: (input: { envId: string; cwd: string; isRemoteTool: boolean }) => ExecutionEnv;
}): PreparedBackgroundJobExec | { ok: false; code: 'env_error'; message: string } {
  const { botId, envId, isRemoteTool, nowMs } = input;
  let execEnv: ExecutionEnv;
  let resolvedCwd = input.cwd || process.cwd();
  try {
    execEnv = input.envFactory
      ? input.envFactory({ envId, cwd: resolvedCwd, isRemoteTool })
      : buildConversationEnv(envId, resolvedCwd, { pool: input.environmentsPool });
    if (!isLocalEnvId(envId) && execEnv.cwd) {
      resolvedCwd = execEnv.cwd;
    }
  } catch (error) {
    return { ok: false, code: 'env_error', message: errorMessage(error) };
  }

  const adminPassword = process.env.PI_BOT_PASSWORD?.trim();
  const globalSecrets = adminPassword
    ? [...collectAllSecretValuesForRedaction(), adminPassword]
    : collectAllSecretValuesForRedaction();

  let execEnvVars: Record<string, string> | undefined;
  let inheritEnv = true;
  let allSecretValues = globalSecrets;
  if (!isRemoteTool) {
    const botSecrets = resolveBotSecretsForExecution(botId, nowMs);
    if (botSecrets.values.length > 0) {
      allSecretValues = [...globalSecrets, ...botSecrets.values];
    }
    if (isLocalEnvId(envId)) {
      const cleanEnv = cloneCleanProcessEnv();
      const isolatedDelta: NodeJS.ProcessEnv = {};
      applyShellIsolation(isolatedDelta, resolvedCwd);
      for (const [k, v] of Object.entries(isolatedDelta)) {
        if (v !== undefined) cleanEnv[k] = v;
      }
      Object.assign(cleanEnv, botSecrets.env);
      execEnvVars = cleanEnv;
      inheritEnv = false;
    } else {
      execEnvVars = botSecrets.env;
      inheritEnv = true;
    }
  }

  return {
    ok: true,
    execEnv,
    resolvedCwd,
    execEnvVars,
    inheritEnv,
    needles: buildRedactionNeedles(allSecretValues),
  };
}
