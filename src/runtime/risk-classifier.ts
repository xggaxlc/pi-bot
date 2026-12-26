import type { Message } from '@earendil-works/pi-ai';
import type { SecurityPreset } from '../contracts/settings.js';
import {
  PROBLEMATIC,
  analyzeShellRisk,
  normalizeShellForRisk,
} from '../domain/security.js';
import type { DomainStore } from '../domain/store.js';
import { resolveMemoryConfig } from '../memory/config.js';
import {
  invokeDistillModel,
  parseJsonObjectRecord,
  resolveReviewChatModel,
  type DistillModelUsageReport,
} from '../memory/distill-trace.js';
import { renderPrompt } from '../prompts/render.js';
import type { Decision } from './approvals.js';
import type { ModelManager } from './models.js';

export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';

export interface RiskAnalysis {
  level: RiskLevel;
  dangerous: boolean;
  sensitiveTarget: boolean;
  reasons: string[];
}

export interface AsyncClassifierInput {
  botId: string;
  tool: string;
  args: unknown;
  capability: string;
  preset: SecurityPreset;
  baseDecision: Decision;
  analysis: RiskAnalysis;
  cwd?: string;
}

export interface AsyncClassifierVerdict {
  verdict: 'allow' | 'ask' | 'deny';
  reason: string;
}

export type AsyncRiskClassifier = (
  input: AsyncClassifierInput,
  signal?: AbortSignal,
) => Promise<AsyncClassifierVerdict | undefined>;

export interface RiskClassifyInput {
  botId: string;
  preset: SecurityPreset;
  autoMode: boolean;
  tool: string;
  args: unknown;
  cwd?: string;
  base: Decision;
}

export interface RiskClassifyResult {
  decision: Decision;
  source: 'base' | 'rule-elevated' | 'auto-classifier';
  analysis: RiskAnalysis;
}

export const DEFAULT_CLASSIFIER_TIMEOUT_MS = 8_000;

const SENSITIVE_PATH_RULES: Array<{ label: string; re: RegExp }> = [
  { label: 'SSH private key or config', re: /(?:^|[\\/])\.ssh(?:[\\/]|$)|\bid_(?:rsa|ed25519|ecdsa|dsa)\b/i },
  { label: 'system shadow/sudoers file', re: /^\/etc\/(?:shadow|gshadow|sudoers(?:\.d\/.*)?)$/i },
  { label: 'cloud credentials (.aws/.kube/.gnupg)', re: /(?:^|[\\/])\.(?:aws|gnupg|kube)(?:[\\/]|$)/i },
  { label: 'package/net credentials (.netrc/.npmrc)', re: /(?:^|[\\/])\.(?:netrc|npmrc|pypirc|docker\/config\.json)$/i },
  {
    label: 'environment secret file (.env)',
    re: /(?:^|[\\/])\.env(?:\.(?!example$|sample$|template$)[a-z0-9._-]+)?$/i,
  },
  { label: 'private key/certificate material', re: /\.(?:pem|key|p12|pfx)$/i },
];

const SHELL_SENSITIVE_READ_RE =
  /(?:~\/\.ssh|\/\.ssh\/|\/etc\/shadow\b|\/etc\/sudoers(?:\.d)?\b|~\/\.aws\/credentials|\/\.aws\/credentials|~\/\.gnupg|\/\.gnupg\/|~\/\.kube\/config|\/\.kube\/config|\/\.netrc\b|\/\.npmrc\b|\bid_rsa\b|\bid_ed25519\b|(?:^|[\s/'"])\.env(?:\.(?!example\b|sample\b|template\b)[a-z0-9._-]+)?(?:\s|$|['";|&>]))/i;

const METADATA_OR_LOCAL_URL_RE =
  /^https?:\/\/(?:169\.254\.169\.254|metadata\.google\.internal|100\.100\.100\.200|localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\])(?:[:/]|$)/i;

function extractCandidatePaths(args: unknown): string[] {
  if (!args || typeof args !== 'object') return [];
  const rec = args as Record<string, unknown>;
  const keys = ['path', 'file_path', 'filePath', 'target', 'file', 'destination', 'src', 'image'];
  const out: string[] = [];
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === 'string' && v.trim()) out.push(v.trim());
  }
  if (Array.isArray(rec.paths)) {
    for (const p of rec.paths) {
      if (typeof p === 'string' && p.trim()) out.push(p.trim());
    }
  }
  return out;
}

function extractPathsForKeys(args: unknown, keys: readonly string[]): string[] {
  if (!args || typeof args !== 'object') return [];
  const rec = args as Record<string, unknown>;
  const out: string[] = [];
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === 'string' && v.trim()) {
      out.push(v.trim());
    } else if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === 'string' && item.trim()) out.push(item.trim());
      }
    }
  }
  return out;
}

function scanSensitivePaths(candidates: readonly string[], reasons: string[]): boolean {
  let matched = false;
  for (const candidate of candidates) {
    const cleaned = candidate.replace(/^~(?=\/|$)/, '/HOME');
    for (const rule of SENSITIVE_PATH_RULES) {
      if (rule.re.test(cleaned)) {
        matched = true;
        reasons.push(`${rule.label}: ${candidate}`);
        break;
      }
    }
  }
  return matched;
}

function extractCommand(args: unknown): string {
  if (!args || typeof args !== 'object') return '';
  const rec = args as Record<string, unknown>;
  return typeof rec.command === 'string' ? rec.command : typeof rec.cmd === 'string' ? rec.cmd : '';
}

function extractUrl(args: unknown): string {
  if (!args || typeof args !== 'object') return '';
  const rec = args as Record<string, unknown>;
  return typeof rec.url === 'string' ? rec.url.trim() : '';
}

/**
 * Synchronous structured risk analysis for shell commands, sensitive paths, and network targets.
 */
export function analyzeToolCallRisk(input: {
  tool: string;
  args: unknown;
  cwd?: string;
  capability?: string;
  isKernelTool?: (tool: string) => boolean;
  toolPathArgs?: (tool: string) => readonly string[] | undefined;
  isBuiltinKernelTool?: (tool: string) => boolean;
}): RiskAnalysis {
  const reasons: string[] = [];
  let dangerous = false;
  let sensitiveTarget = false;

  if (input.tool === 'bash' || input.tool === 'remote_bash') {
    const command = extractCommand(input.args);
    if (command) {
      const shellRisk = analyzeShellRisk(command, PROBLEMATIC);
      if (shellRisk.dangerous) {
        dangerous = true;
        reasons.push(...shellRisk.reasons);
      }
      const norm = normalizeShellForRisk(command);
      if (SHELL_SENSITIVE_READ_RE.test(norm)) {
        sensitiveTarget = true;
        reasons.push('shell accesses credential or sensitive system file');
      }
    }
  } else if (
    input.tool === 'read' ||
    input.tool === 'list_dir' ||
    input.tool === 'grep' ||
    input.tool === 'glob' ||
    input.tool === 'write' ||
    input.tool === 'edit' ||
    input.tool === 'send_file'
  ) {
    if (scanSensitivePaths(extractCandidatePaths(input.args), reasons)) {
      sensitiveTarget = true;
    }
  } else if (input.tool === 'web_fetch') {
    const url = extractUrl(input.args);
    if (url) {
      if (METADATA_OR_LOCAL_URL_RE.test(url)) {
        sensitiveTarget = true;
        reasons.push('local or cloud-metadata HTTP endpoint');
      }
      if (/^https?:\/\/[^/\s]+:[^/\s]+@/i.test(url)) {
        sensitiveTarget = true;
        reasons.push('URL contains embedded credentials');
      }
    }
  } else if (input.tool === 'ext_test' || input.tool === 'ext_apply' || input.tool === 'ext_manage') {
    sensitiveTarget = true;
    reasons.push('extension management modifies or executes extension code');
  } else if (
    input.isKernelTool?.(input.tool) &&
    !input.isBuiltinKernelTool?.(input.tool) &&
    input.capability !== 'extension.tool.read'
  ) {
    sensitiveTarget = true;
    reasons.push('kernel plugin tool executes in-process plugin code with server privileges');
  }

  const dynamicPathArgs = input.toolPathArgs?.(input.tool);
  if (dynamicPathArgs && dynamicPathArgs.length > 0) {
    if (scanSensitivePaths(extractPathsForKeys(input.args, dynamicPathArgs), reasons)) {
      sensitiveTarget = true;
    }
  }

  const level: RiskLevel =
    dangerous && sensitiveTarget
      ? 'critical'
      : dangerous || sensitiveTarget
        ? 'high'
        : reasons.length > 0
          ? 'medium'
          : 'low';

  return { level, dangerous, sensitiveTarget, reasons };
}

function summarizeArgsForPrompt(args: unknown): string {
  try {
    const raw = JSON.stringify(args ?? {}, null, 2);
    return raw.length > 1200 ? `${raw.slice(0, 1200)}\n...(truncated)` : raw;
  } catch {
    return String(args ?? '');
  }
}

/**
 * Builds an LLM-backed async classifier for `security.autoMode` using the bot's configured chat model.
 */
export function createModelRiskClassifier(
  models: ModelManager,
  store: DomainStore,
  onModelUsage?: (report: DistillModelUsageReport) => void,
): AsyncRiskClassifier {
  return async (input, signal) => {
    const bot = store.getBot(input.botId);
    if (!bot) return undefined;
    const model = resolveReviewChatModel(models, bot, resolveMemoryConfig(bot).reviewModel);
    if (!model) return undefined;

    const systemPrompt = renderPrompt('security/risk-classifier', {});
    const userPrompt = [
      `Bot: ${input.botId}`,
      `Tool: ${input.tool}`,
      `Capability: ${input.capability}`,
      `Preset: ${input.preset}`,
      `Rule analysis: level=${input.analysis.level}, dangerous=${input.analysis.dangerous}, sensitiveTarget=${input.analysis.sensitiveTarget}, reasons=${input.analysis.reasons.join('; ') || 'none'}`,
      `Workspace cwd: ${input.cwd ?? '(unknown)'}`,
      `Arguments:\n${summarizeArgsForPrompt(input.args)}`,
    ].join('\n');

    const now = Date.now();
    const messages: Message[] = [
      { role: 'system', content: systemPrompt, timestamp: now },
      { role: 'user', content: [{ type: 'text', text: userPrompt }], timestamp: now },
    ];

    const response = await invokeDistillModel({
      models,
      model,
      messages,
      signal,
      logContext: `risk-classifier:${input.botId}:${input.tool}`,
      onUsage: (usage, usedModel) =>
        onModelUsage?.({ botId: input.botId, provider: usedModel.provider, modelId: usedModel.id, usage }),
    });
    if (!('rawText' in response)) return undefined;

    const parsed = parseJsonObjectRecord(response.rawText, {
      stripFences: true,
      malformedReason: 'malformed_json',
    });
    if ('errorReason' in parsed) return undefined;

    const record = parsed.record;
    const verdict = typeof record.verdict === 'string' ? record.verdict.trim().toLowerCase() : '';
    const reason =
      typeof record.reason === 'string' && record.reason.trim()
        ? record.reason.trim().slice(0, 120)
        : 'auto-mode classifier';

    if (verdict === 'allow' || verdict === 'ask' || verdict === 'deny') {
      return { verdict, reason };
    }
    return undefined;
  };
}

/**
 * Layers structured rule risk analysis and optional `security.autoMode` LLM evaluation on top of
 * deterministic `SECURITY_PRESETS` base decisions without mutating presets.
 */
export class RiskClassifier {
  private readonly autoClassifier?: AsyncRiskClassifier;
  private readonly timeoutMs: number;
  private readonly isKernelTool?: (tool: string) => boolean;
  private readonly toolPathArgs?: (tool: string) => readonly string[] | undefined;
  private readonly isBuiltinKernelTool?: (tool: string) => boolean;

  constructor(options?: {
    autoClassifier?: AsyncRiskClassifier;
    timeoutMs?: number;
    isKernelTool?: (tool: string) => boolean;
    toolPathArgs?: (tool: string) => readonly string[] | undefined;
    isBuiltinKernelTool?: (tool: string) => boolean;
  }) {
    this.autoClassifier = options?.autoClassifier;
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_CLASSIFIER_TIMEOUT_MS;
    this.isKernelTool = options?.isKernelTool;
    this.toolPathArgs = options?.toolPathArgs;
    this.isBuiltinKernelTool = options?.isBuiltinKernelTool;
  }

  async classify(input: RiskClassifyInput): Promise<RiskClassifyResult> {
    const analysis = analyzeToolCallRisk({
      tool: input.tool,
      args: input.args,
      cwd: input.cwd,
      capability: input.base.capability,
      isKernelTool: this.isKernelTool,
      toolPathArgs: this.toolPathArgs,
      isBuiltinKernelTool: this.isBuiltinKernelTool,
    });

    // Respect `open` and explicit `deny` invariants.
    if (input.preset === 'open' || input.base.decision === 'deny') {
      return { decision: input.base, source: 'base', analysis };
    }

    let current: Decision = input.base;
    let source: RiskClassifyResult['source'] = 'base';

    if (current.decision === 'allow' && (analysis.dangerous || analysis.sensitiveTarget)) {
      const reasonText = `风险拦截：${analysis.reasons.join('；') || '高危或敏感资源访问'}`;
      if (analysis.dangerous && input.preset === 'strict') {
        return {
          decision: {
            decision: 'deny',
            capability: analysis.dangerous ? 'shell.dangerous' : current.capability,
            reason: reasonText,
            refused: reasonText,
          },
          source: 'rule-elevated',
          analysis,
        };
      }
      current = {
        decision: 'ask',
        capability: analysis.dangerous ? 'shell.dangerous' : current.capability,
        reason: reasonText,
      };
      source = 'rule-elevated';
    }

    if (input.autoMode && input.preset === 'standard' && current.decision === 'ask' && this.autoClassifier) {
      try {
        const verdict = await this.autoClassifier(
          {
            botId: input.botId,
            tool: input.tool,
            args: input.args,
            capability: current.capability,
            preset: input.preset,
            baseDecision: current,
            analysis,
            cwd: input.cwd,
          },
          AbortSignal.timeout(this.timeoutMs),
        );

        if (verdict) {
          if (verdict.verdict === 'deny') {
            return {
              decision: {
                decision: 'deny',
                capability: current.capability,
                reason: `自动风险分类拒绝：${verdict.reason}`,
                refused: `自动风险分类拒绝：${verdict.reason}`,
              },
              source: 'auto-classifier',
              analysis,
            };
          }
          // Defense in depth: never let auto mode silently approve rule-flagged dangerous or sensitive targets.
          if (verdict.verdict === 'allow' && !analysis.dangerous && !analysis.sensitiveTarget) {
            return {
              decision: {
                decision: 'allow',
                capability: current.capability,
                reason: `自动风险分类放行：${verdict.reason}`,
              },
              source: 'auto-classifier',
              analysis,
            };
          }
        }
      } catch {
        // Classifier failure or timeout falls back cleanly to `ask`.
      }
    }

    return { decision: current, source, analysis };
  }
}
