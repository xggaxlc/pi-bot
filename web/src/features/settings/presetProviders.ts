import { useEffect, useState } from 'react';
import { listProviderPresets } from '../../lib/api';
import { getActiveLocale, t, type MessageKey, type UiLocale } from '../../lib/i18n';
import type { BuiltinProviderPreset } from '../../types';

export interface PresetModelDefinition {
  id: string;
  name?: string;
  contextWindow?: number;
  reasoning?: boolean;
}

export interface PresetProviderMeta {
  id: string;
  name: string;
  tag: string;
  description: string;
  defaultBaseUrl?: string;
  envKeyHint?: string;
  apiProtocol?: string;
  searchKeywords: string[];
  defaultModels?: PresetModelDefinition[];
  isCustom?: boolean;
  supportsApiKey?: boolean;
  supportsOAuth?: boolean;
  isSubscription?: boolean;
}

interface PresetDef extends Omit<PresetProviderMeta, 'name' | 'tag' | 'description'> {
  name?: string;
  nameKey?: MessageKey;
  tagKey: MessageKey;
  descKey: MessageKey;
  kwKey?: MessageKey;
}

const PRESET_DEFS: readonly PresetDef[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    tagKey: 'prov.preset.deepseek.tag',
    descKey: 'prov.preset.deepseek.desc',
    kwKey: 'prov.preset.deepseek.kw',
    defaultBaseUrl: 'https://api.deepseek.com',
    envKeyHint: 'DEEPSEEK_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['deepseek', 'r1', 'v3', 'v4', 'deep seek'],
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    tagKey: 'prov.preset.anthropic.tag',
    descKey: 'prov.preset.anthropic.desc',
    kwKey: 'prov.preset.anthropic.kw',
    defaultBaseUrl: 'https://api.anthropic.com',
    envKeyHint: 'ANTHROPIC_API_KEY',
    apiProtocol: 'anthropic-messages',
    searchKeywords: ['anthropic', 'claude', 'sonnet', 'haiku', 'opus', 'thinking'],
    supportsApiKey: true,
    supportsOAuth: true,
    isSubscription: true,
  },
  {
    id: 'openai',
    name: 'OpenAI',
    tagKey: 'prov.preset.openai.tag',
    descKey: 'prov.preset.openai.desc',
    defaultBaseUrl: 'https://api.openai.com/v1',
    envKeyHint: 'OPENAI_API_KEY',
    apiProtocol: 'openai-responses',
    searchKeywords: ['openai', 'chatgpt', 'gpt', 'gpt-4o', 'gpt-5', 'gpt-6', 'o1', 'o3', 'responses'],
    supportsApiKey: true,
    supportsOAuth: true,
    isSubscription: true,
  },
  {
    id: 'openai-codex',
    name: 'OpenAI Codex',
    tagKey: 'prov.preset.openaiCodex.tag',
    descKey: 'prov.preset.openaiCodex.desc',
    defaultBaseUrl: 'https://chatgpt.com/backend-api',
    apiProtocol: 'openai-codex-responses',
    searchKeywords: ['openai-codex', 'codex', 'chatgpt', 'openai'],
    supportsApiKey: false,
    supportsOAuth: true,
    isSubscription: true,
  },
  {
    id: 'google',
    name: 'Google Gemini',
    tagKey: 'prov.preset.google.tag',
    descKey: 'prov.preset.google.desc',
    kwKey: 'prov.preset.google.kw',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    envKeyHint: 'GEMINI_API_KEY',
    apiProtocol: 'google-generative-ai',
    searchKeywords: ['google', 'gemini', 'alphabet'],
  },
  {
    id: 'google-vertex',
    name: 'Google Vertex AI',
    tagKey: 'prov.preset.googleVertex.tag',
    descKey: 'prov.preset.googleVertex.desc',
    kwKey: 'prov.preset.googleVertex.kw',
    envKeyHint: 'GOOGLE_CLOUD_API_KEY',
    apiProtocol: 'google-vertex',
    searchKeywords: ['google-vertex', 'vertex', 'gcp', 'google cloud'],
  },
  {
    id: 'azure',
    name: 'Azure OpenAI',
    tagKey: 'prov.preset.azure.tag',
    descKey: 'prov.preset.azure.desc',
    kwKey: 'prov.preset.azure.kw',
    defaultBaseUrl: 'https://<your-resource>.openai.azure.com',
    envKeyHint: 'AZURE_OPENAI_API_KEY',
    apiProtocol: 'azure-openai-responses',
    searchKeywords: ['azure', 'microsoft', 'azure openai'],
  },
  {
    id: 'amazon-bedrock',
    name: 'Amazon Bedrock',
    tagKey: 'prov.preset.bedrock.tag',
    descKey: 'prov.preset.bedrock.desc',
    defaultBaseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
    envKeyHint: 'AWS_BEARER_TOKEN_BEDROCK',
    apiProtocol: 'bedrock-converse-stream',
    searchKeywords: ['amazon', 'bedrock', 'aws', 'amazon-bedrock', 'claude'],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    tagKey: 'prov.preset.openrouter.tag',
    descKey: 'prov.preset.openrouter.desc',
    kwKey: 'prov.preset.openrouter.kw',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    envKeyHint: 'OPENROUTER_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['openrouter', 'router'],
  },
  {
    id: 'opencode',
    name: 'OpenCode Zen',
    tagKey: 'prov.preset.opencode.tag',
    descKey: 'prov.preset.opencode.desc',
    kwKey: 'prov.preset.opencode.kw',
    defaultBaseUrl: 'https://opencode.ai/inference/anthropic',
    envKeyHint: 'OPENCODE_API_KEY',
    apiProtocol: 'anthropic-messages',
    searchKeywords: ['opencode', 'zen'],
  },
  {
    id: 'opencode-go',
    name: 'OpenCode Go',
    tagKey: 'prov.preset.opencodeGo.tag',
    descKey: 'prov.preset.opencodeGo.desc',
    defaultBaseUrl: 'https://opencode.ai/inference/go/openai/v1',
    envKeyHint: 'OPENCODE_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['opencode-go', 'opencode', 'go', 'deepseek', 'glm', 'kimi'],
  },
  {
    id: 'github-copilot',
    name: 'GitHub Copilot',
    tagKey: 'prov.preset.copilot.tag',
    descKey: 'prov.preset.copilot.desc',
    kwKey: 'prov.preset.copilot.kw',
    defaultBaseUrl: 'https://api.individual.githubcopilot.com',
    apiProtocol: 'anthropic-messages',
    searchKeywords: ['github', 'copilot', 'github-copilot'],
  },
  {
    id: 'vercel-ai-gateway',
    name: 'Vercel AI Gateway',
    tagKey: 'prov.preset.vercel.tag',
    descKey: 'prov.preset.vercel.desc',
    kwKey: 'prov.preset.vercel.kw',
    defaultBaseUrl: 'https://ai-gateway.vercel.sh',
    envKeyHint: 'AI_GATEWAY_API_KEY',
    apiProtocol: 'anthropic-messages',
    searchKeywords: ['vercel', 'ai-gateway', 'vercel-ai-gateway'],
  },
  {
    id: 'xai',
    name: 'xAI (Grok)',
    tagKey: 'prov.preset.xai.tag',
    descKey: 'prov.preset.xai.desc',
    kwKey: 'prov.preset.xai.kw',
    defaultBaseUrl: 'https://api.x.ai/v1',
    envKeyHint: 'XAI_API_KEY',
    apiProtocol: 'openai-responses',
    searchKeywords: ['xai', 'grok', 'elon', 'x.ai'],
  },
  {
    id: 'groq',
    name: 'Groq',
    tagKey: 'prov.preset.groq.tag',
    descKey: 'prov.preset.groq.desc',
    kwKey: 'prov.preset.groq.kw',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    envKeyHint: 'GROQ_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['groq', 'lpu'],
  },
  {
    id: 'mistral',
    name: 'Mistral AI',
    tagKey: 'prov.preset.mistral.tag',
    descKey: 'prov.preset.mistral.desc',
    kwKey: 'prov.preset.mistral.kw',
    defaultBaseUrl: 'https://api.mistral.ai/v1',
    envKeyHint: 'MISTRAL_API_KEY',
    apiProtocol: 'mistral-conversations',
    searchKeywords: ['mistral', 'codestral', 'mixtral'],
  },
  {
    id: 'cerebras',
    name: 'Cerebras',
    tagKey: 'prov.preset.cerebras.tag',
    descKey: 'prov.preset.cerebras.desc',
    kwKey: 'prov.preset.cerebras.kw',
    defaultBaseUrl: 'https://api.cerebras.ai/v1',
    envKeyHint: 'CEREBRAS_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['cerebras', 'wafer'],
  },
  {
    id: 'together',
    name: 'Together AI',
    tagKey: 'prov.preset.together.tag',
    descKey: 'prov.preset.together.desc',
    kwKey: 'prov.preset.together.kw',
    defaultBaseUrl: 'https://api.together.xyz/v1',
    envKeyHint: 'TOGETHER_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['together', 'together ai', 'together.ai'],
  },
  {
    id: 'fireworks',
    name: 'Fireworks AI',
    tagKey: 'prov.preset.fireworks.tag',
    descKey: 'prov.preset.fireworks.desc',
    kwKey: 'prov.preset.fireworks.kw',
    defaultBaseUrl: 'https://api.fireworks.ai/inference',
    envKeyHint: 'FIREWORKS_API_KEY',
    apiProtocol: 'anthropic-messages',
    searchKeywords: ['fireworks', 'fireworks ai'],
  },
  {
    id: 'baseten',
    name: 'Baseten',
    tagKey: 'prov.preset.baseten.tag',
    descKey: 'prov.preset.baseten.desc',
    kwKey: 'prov.preset.baseten.kw',
    defaultBaseUrl: 'https://inference.baseten.co/v1',
    envKeyHint: 'BASETEN_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['baseten'],
  },
  {
    id: 'nvidia',
    name: 'NVIDIA NIM',
    tagKey: 'prov.preset.nvidia.tag',
    descKey: 'prov.preset.nvidia.desc',
    kwKey: 'prov.preset.nvidia.kw',
    defaultBaseUrl: 'https://integrate.api.nvidia.com/v1',
    envKeyHint: 'NVIDIA_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['nvidia', 'nim', 'gpu'],
  },
  {
    id: 'huggingface',
    name: 'Hugging Face',
    tagKey: 'prov.preset.hf.tag',
    descKey: 'prov.preset.hf.desc',
    kwKey: 'prov.preset.hf.kw',
    defaultBaseUrl: 'https://router.huggingface.co/v1',
    envKeyHint: 'HF_TOKEN',
    apiProtocol: 'openai-completions',
    searchKeywords: ['huggingface', 'hf', 'hugging face'],
  },
  {
    id: 'meta',
    name: 'Meta AI',
    tagKey: 'prov.preset.meta.tag',
    descKey: 'prov.preset.meta.desc',
    defaultBaseUrl: 'https://api.meta.ai/v1',
    envKeyHint: 'META_API_KEY',
    apiProtocol: 'openai-responses',
    searchKeywords: ['meta', 'llama', 'facebook'],
  },
  {
    id: 'moonshotai-cn',
    nameKey: 'prov.preset.moonshotCn.name',
    tagKey: 'prov.preset.moonshotCn.tag',
    descKey: 'prov.preset.moonshotCn.desc',
    kwKey: 'prov.preset.moonshotCn.kw',
    defaultBaseUrl: 'https://api.moonshot.cn/v1',
    envKeyHint: 'MOONSHOT_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['moonshot', 'moonshotai-cn', 'kimi'],
  },
  {
    id: 'moonshotai',
    nameKey: 'prov.preset.moonshotGlobal.name',
    tagKey: 'prov.preset.moonshotGlobal.tag',
    descKey: 'prov.preset.moonshotGlobal.desc',
    kwKey: 'prov.preset.moonshotGlobal.kw',
    defaultBaseUrl: 'https://api.moonshot.ai/v1',
    envKeyHint: 'MOONSHOT_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['moonshot', 'moonshotai', 'kimi'],
  },
  {
    id: 'kimi-coding',
    name: 'Kimi Coding',
    tagKey: 'prov.preset.kimiCoding.tag',
    descKey: 'prov.preset.kimiCoding.desc',
    kwKey: 'prov.preset.kimiCoding.kw',
    defaultBaseUrl: 'https://api.kimi.com/coding/v1',
    envKeyHint: 'KIMI_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['kimi', 'kimi-coding', 'coding'],
  },
  {
    id: 'zai-coding-cn',
    nameKey: 'prov.preset.zaiCn.name',
    tagKey: 'prov.preset.zaiCn.tag',
    descKey: 'prov.preset.zaiCn.desc',
    kwKey: 'prov.preset.zaiCn.kw',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    envKeyHint: 'ZAI_CODING_CN_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['zai', 'zai-coding-cn', 'zhipu', 'glm', 'bigmodel'],
  },
  {
    id: 'zai',
    nameKey: 'prov.preset.zaiGlobal.name',
    tagKey: 'prov.preset.zaiGlobal.tag',
    descKey: 'prov.preset.zaiGlobal.desc',
    kwKey: 'prov.preset.zaiGlobal.kw',
    defaultBaseUrl: 'https://api.z.ai/api/coding/paas/v4',
    envKeyHint: 'ZAI_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['zai', 'zhipu', 'glm'],
  },
  {
    id: 'minimax-cn',
    nameKey: 'prov.preset.minimaxCn.name',
    tagKey: 'prov.preset.minimaxCn.tag',
    descKey: 'prov.preset.minimaxCn.desc',
    kwKey: 'prov.preset.minimaxCn.kw',
    defaultBaseUrl: 'https://api.minimaxi.com/anthropic',
    envKeyHint: 'MINIMAX_CN_API_KEY',
    apiProtocol: 'anthropic-messages',
    searchKeywords: ['minimax', 'minimax-cn'],
  },
  {
    id: 'minimax',
    nameKey: 'prov.preset.minimaxGlobal.name',
    tagKey: 'prov.preset.minimaxGlobal.tag',
    descKey: 'prov.preset.minimaxGlobal.desc',
    kwKey: 'prov.preset.minimaxGlobal.kw',
    defaultBaseUrl: 'https://api.minimax.io/anthropic',
    envKeyHint: 'MINIMAX_API_KEY',
    apiProtocol: 'anthropic-messages',
    searchKeywords: ['minimax'],
  },
  {
    id: 'xiaomi',
    name: 'Xiaomi MiMo',
    tagKey: 'prov.preset.xiaomi.tag',
    descKey: 'prov.preset.xiaomi.desc',
    kwKey: 'prov.preset.xiaomi.kw',
    defaultBaseUrl: 'https://api.xiaomimimo.com/v1',
    envKeyHint: 'XIAOMI_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['xiaomi', 'mimo'],
  },
  {
    id: 'xiaomi-token-plan-cn',
    nameKey: 'prov.preset.xiaomiCn.name',
    tagKey: 'prov.preset.xiaomiPlan.tag',
    descKey: 'prov.preset.xiaomiCn.desc',
    kwKey: 'prov.preset.xiaomi.kw',
    defaultBaseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
    envKeyHint: 'XIAOMI_TOKEN_PLAN_CN_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['xiaomi', 'xiaomi-token-plan-cn', 'mimo'],
  },
  {
    id: 'xiaomi-token-plan-sgp',
    nameKey: 'prov.preset.xiaomiSgp.name',
    tagKey: 'prov.preset.xiaomiPlan.tag',
    descKey: 'prov.preset.xiaomiSgp.desc',
    kwKey: 'prov.preset.xiaomi.kw',
    defaultBaseUrl: 'https://token-plan-sgp.xiaomimimo.com/v1',
    envKeyHint: 'XIAOMI_TOKEN_PLAN_SGP_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['xiaomi', 'xiaomi-token-plan-sgp', 'mimo'],
  },
  {
    id: 'xiaomi-token-plan-ams',
    nameKey: 'prov.preset.xiaomiAms.name',
    tagKey: 'prov.preset.xiaomiPlan.tag',
    descKey: 'prov.preset.xiaomiAms.desc',
    kwKey: 'prov.preset.xiaomi.kw',
    defaultBaseUrl: 'https://token-plan-ams.xiaomimimo.com/v1',
    envKeyHint: 'XIAOMI_TOKEN_PLAN_AMS_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['xiaomi', 'xiaomi-token-plan-ams', 'mimo'],
  },
  {
    id: 'qwen-token-plan-cn',
    nameKey: 'prov.preset.qwenPlanCn.name',
    tagKey: 'prov.preset.qwenPlan.tag',
    descKey: 'prov.preset.qwenPlanCn.desc',
    kwKey: 'prov.preset.qwenPlan.kw',
    defaultBaseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    envKeyHint: 'QWEN_TOKEN_PLAN_CN_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['qwen', 'qwen-token-plan-cn', 'dashscope'],
  },
  {
    id: 'qwen-token-plan',
    nameKey: 'prov.preset.qwenPlanGlobal.name',
    tagKey: 'prov.preset.qwenPlan.tag',
    descKey: 'prov.preset.qwenPlanGlobal.desc',
    kwKey: 'prov.preset.qwenPlan.kw',
    defaultBaseUrl: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
    envKeyHint: 'QWEN_TOKEN_PLAN_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['qwen', 'qwen-token-plan'],
  },
  {
    id: 'qwen-token-plan-individual',
    nameKey: 'prov.preset.qwenPlanIndiv.name',
    tagKey: 'prov.preset.qwenPlan.tag',
    descKey: 'prov.preset.qwenPlanIndiv.desc',
    kwKey: 'prov.preset.qwenPlan.kw',
    defaultBaseUrl: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
    envKeyHint: 'QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['qwen', 'qwen-token-plan-individual'],
  },
  {
    id: 'qwen',
    nameKey: 'prov.preset.qwen.name',
    tagKey: 'prov.preset.qwen.tag',
    descKey: 'prov.preset.qwen.desc',
    kwKey: 'prov.preset.qwen.kw',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    envKeyHint: 'DASHSCOPE_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['qwen', 'alibaba', 'dashscope'],
    defaultModels: [
      { id: 'qwen-plus', contextWindow: 131072, reasoning: false },
      { id: 'qwen-max', contextWindow: 32768, reasoning: false },
      { id: 'qwen-turbo', contextWindow: 131072, reasoning: false },
    ],
  },
  {
    id: 'ant-ling',
    nameKey: 'prov.preset.antLing.name',
    tagKey: 'prov.preset.antLing.tag',
    descKey: 'prov.preset.antLing.desc',
    kwKey: 'prov.preset.antLing.kw',
    defaultBaseUrl: 'https://api.ant-ling.com/v1',
    apiProtocol: 'openai-completions',
    searchKeywords: ['ant-ling', 'ling'],
  },
  {
    id: 'cloudflare-workers-ai',
    name: 'Cloudflare Workers AI',
    tagKey: 'prov.preset.cfWorkers.tag',
    descKey: 'prov.preset.cfWorkers.desc',
    kwKey: 'prov.preset.cfWorkers.kw',
    defaultBaseUrl: 'https://api.cloudflare.com/client/v4/accounts/<account_id>/ai/v1',
    envKeyHint: 'CLOUDFLARE_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['cloudflare', 'cloudflare-workers-ai', 'cf', 'workers ai'],
  },
  {
    id: 'cloudflare-ai-gateway',
    name: 'Cloudflare AI Gateway',
    tagKey: 'prov.preset.cfGateway.tag',
    descKey: 'prov.preset.cfGateway.desc',
    envKeyHint: 'CLOUDFLARE_API_KEY',
    apiProtocol: 'anthropic-messages',
    searchKeywords: ['cloudflare', 'cloudflare-ai-gateway', 'ai-gateway', 'cf'],
  },
  {
    id: 'radius',
    name: 'Pi Radius',
    tagKey: 'prov.preset.radius.tag',
    descKey: 'prov.preset.radius.desc',
    defaultBaseUrl: 'https://radius.pi.dev/v1',
    envKeyHint: 'RADIUS_API_KEY',
    apiProtocol: 'pi-messages',
    searchKeywords: ['radius', 'pi', 'pi-messages'],
  },
  {
    id: 'perplexity',
    name: 'Perplexity',
    tagKey: 'prov.preset.perplexity.tag',
    descKey: 'prov.preset.perplexity.desc',
    kwKey: 'prov.preset.perplexity.kw',
    defaultBaseUrl: 'https://api.perplexity.ai',
    envKeyHint: 'PERPLEXITY_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['perplexity', 'pplx', 'sonar'],
    defaultModels: [
      { id: 'sonar-pro', contextWindow: 127072, reasoning: false },
      { id: 'sonar', contextWindow: 127072, reasoning: false },
      { id: 'sonar-reasoning', contextWindow: 127072, reasoning: true },
    ],
  },
  {
    id: 'cohere',
    name: 'Cohere',
    tagKey: 'prov.preset.cohere.tag',
    descKey: 'prov.preset.cohere.desc',
    kwKey: 'prov.preset.cohere.kw',
    defaultBaseUrl: 'https://api.cohere.com/v1',
    envKeyHint: 'COHERE_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['cohere', 'command-r', 'command', 'rag'],
    defaultModels: [
      { id: 'command-r-plus', contextWindow: 128000, reasoning: false },
      { id: 'command-r', contextWindow: 128000, reasoning: false },
    ],
  },
  {
    id: 'custom',
    nameKey: 'prov.preset.custom.name',
    tagKey: 'prov.preset.custom.tag',
    descKey: 'prov.preset.custom.desc',
    kwKey: 'prov.preset.custom.kw',
    isCustom: true,
    searchKeywords: ['custom', 'ollama', 'vllm', 'oneapi', 'newapi'],
  },
];

function localizePreset(def: PresetDef, locale?: UiLocale): PresetProviderMeta {
  const extraKw = def.kwKey
    ? t(def.kwKey, undefined, locale)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  return {
    id: def.id,
    name: def.nameKey ? t(def.nameKey, undefined, locale) : (def.name ?? def.id),
    tag: t(def.tagKey, undefined, locale),
    description: t(def.descKey, undefined, locale),
    defaultBaseUrl: def.defaultBaseUrl,
    envKeyHint: def.envKeyHint,
    apiProtocol: def.apiProtocol,
    searchKeywords: Array.from(new Set([...def.searchKeywords, ...extraKw])),
    defaultModels: def.defaultModels,
    isCustom: def.isCustom,
    supportsApiKey: def.supportsApiKey,
    supportsOAuth: def.supportsOAuth,
    isSubscription: def.isSubscription,
  };
}

export const PRESET_PROVIDERS: PresetProviderMeta[] = PRESET_DEFS.map((d) => localizePreset(d));

function formatBuiltinProviderName(id: string): string {
  return id
    .split('-')
    .map((seg) => (seg.length <= 3 ? seg.toUpperCase() : seg.charAt(0).toUpperCase() + seg.slice(1)))
    .join(' ');
}

function buildPresetMap(list: PresetProviderMeta[]): Map<string, PresetProviderMeta> {
  const map = new Map<string, PresetProviderMeta>();
  for (const p of list) {
    map.set(p.id, p);
    if (p.id === 'moonshotai-cn') map.set('moonshot', p);
    if (p.id === 'cloudflare-workers-ai') map.set('cloudflare', p);
  }
  return map;
}

let cachedBuiltins: BuiltinProviderPreset[] = [];
let cachedLocale: UiLocale | null = null;
let cachedMergedBuiltins: BuiltinProviderPreset[] | null = null;
let activePresets: PresetProviderMeta[] = PRESET_PROVIDERS;
let activePresetMap: Map<string, PresetProviderMeta> = buildPresetMap(activePresets);
let builtinPresetsPromise: Promise<void> | null = null;
let builtinPresetsLoaded = false;
const listeners = new Set<() => void>();

function resolvePresets(builtins: BuiltinProviderPreset[], locale: UiLocale): PresetProviderMeta[] {
  const builtinById = new Map(builtins.map((b) => [b.id, b]));
  const seen = new Set<string>();
  const customDef = PRESET_DEFS.find((d) => d.isCustom);

  const merged: PresetProviderMeta[] = [];
  for (const def of PRESET_DEFS) {
    if (def.isCustom) continue;
    const base = localizePreset(def, locale);
    const live = builtinById.get(def.id);
    merged.push({
      ...base,
      apiProtocol: base.apiProtocol || live?.apiProtocol,
      defaultBaseUrl: base.defaultBaseUrl || live?.defaultBaseUrl,
      envKeyHint: live?.envKeyHint || base.envKeyHint,
      supportsApiKey: live?.supportsApiKey ?? base.supportsApiKey,
      supportsOAuth: live?.supportsOAuth ?? base.supportsOAuth,
      isSubscription: live?.isSubscription ?? base.isSubscription,
    });
    seen.add(def.id);
  }

  for (const b of builtins) {
    if (seen.has(b.id)) continue;
    merged.push({
      id: b.id,
      name: b.name || formatBuiltinProviderName(b.id),
      tag: t('prov.preset.builtinTag', { count: b.modelCount }, locale),
      description: t('prov.preset.builtinDesc', { api: b.apiProtocol }, locale),
      defaultBaseUrl: b.defaultBaseUrl,
      envKeyHint: b.envKeyHint,
      apiProtocol: b.apiProtocol,
      searchKeywords: [b.id, b.apiProtocol],
      supportsApiKey: b.supportsApiKey,
      supportsOAuth: b.supportsOAuth,
      isSubscription: b.isSubscription,
    });
    seen.add(b.id);
  }

  if (customDef) {
    merged.push(localizePreset(customDef, locale));
  }

  return merged;
}

function ensureActivePresets(): PresetProviderMeta[] {
  const locale = getActiveLocale();
  if (cachedLocale !== locale || cachedMergedBuiltins !== cachedBuiltins) {
    activePresets = resolvePresets(cachedBuiltins, locale);
    activePresetMap = buildPresetMap(activePresets);
    cachedLocale = locale;
    cachedMergedBuiltins = cachedBuiltins;
  }
  return activePresets;
}

export function mergeBuiltinProviderPresets(builtins: BuiltinProviderPreset[]): PresetProviderMeta[] {
  cachedBuiltins = builtins;
  cachedLocale = null;
  return ensureActivePresets();
}

export function getPresetProviders(): PresetProviderMeta[] {
  return ensureActivePresets();
}

export function ensureBuiltinPresetsLoaded(): Promise<void> {
  if (builtinPresetsLoaded) return Promise.resolve();
  if (!builtinPresetsPromise) {
    builtinPresetsPromise = listProviderPresets()
      .then((builtins) => {
        if (Array.isArray(builtins) && builtins.length > 0) {
          mergeBuiltinProviderPresets(builtins);
        }
        builtinPresetsLoaded = true;
        for (const fn of listeners) fn();
      })
      .catch(() => {
        // Fall back silently to static PRESET_PROVIDERS when endpoint is unavailable.
      })
      .finally(() => {
        builtinPresetsPromise = null;
      });
  }
  return builtinPresetsPromise;
}

export function useBuiltinPresetsLoaded(): number {
  const [rev, setRev] = useState(0);
  useEffect(() => {
    const notify = () => setRev((r) => r + 1);
    listeners.add(notify);
    if (!builtinPresetsLoaded) {
      void ensureBuiltinPresetsLoaded();
    }
    return () => {
      listeners.delete(notify);
    };
  }, []);
  return rev;
}

export function findPresetById(id: string): PresetProviderMeta | undefined {
  ensureActivePresets();
  return activePresetMap.get(id);
}

export function isPresetProvider(id: string): boolean {
  ensureActivePresets();
  return activePresetMap.has(id);
}

export function getApiKeyPresetProviders(): PresetProviderMeta[] {
  return ensureActivePresets().filter((item) => item.supportsApiKey !== false);
}

export function searchPresets(query: string, options?: { apiKeyOnly?: boolean }): PresetProviderMeta[] {
  const pool = options?.apiKeyOnly ? getApiKeyPresetProviders() : ensureActivePresets();
  const q = query.trim().toLowerCase();
  if (!q) {
    return pool;
  }

  return pool.filter((item) => {
    if (item.id.toLowerCase().includes(q)) return true;
    if (item.name.toLowerCase().includes(q)) return true;
    if (item.tag.toLowerCase().includes(q)) return true;
    if (item.description.toLowerCase().includes(q)) return true;
    return item.searchKeywords.some((kw) => kw.toLowerCase().includes(q));
  });
}
