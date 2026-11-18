import { useEffect, useState } from 'react';
import { listProviderPresets } from '../../lib/api';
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

export const PRESET_PROVIDERS: PresetProviderMeta[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    tag: '推理 & 代码',
    description: '深度求索高性价比模型，含 DeepSeek Flash 与 V4 Pro',
    defaultBaseUrl: 'https://api.deepseek.com',
    envKeyHint: 'DEEPSEEK_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['deepseek', '深度求索', 'r1', 'v3', 'v4', 'deep seek', '代码', '推理'],
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    tag: '官方旗舰',
    description: 'Claude Sonnet / Haiku / Opus 前沿深度思考与编程旗舰',
    defaultBaseUrl: 'https://api.anthropic.com',
    envKeyHint: 'ANTHROPIC_API_KEY',
    apiProtocol: 'anthropic-messages',
    searchKeywords: ['anthropic', 'claude', 'sonnet', 'haiku', 'opus', '克劳德', 'thinking'],
    supportsApiKey: true,
    supportsOAuth: true,
    isSubscription: true,
  },
  {
    id: 'openai',
    name: 'OpenAI',
    tag: '通用标杆',
    description: 'GPT-6 / GPT-5 / GPT-4o / o 系列前沿全能与推理模型',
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
    tag: '订阅专属',
    description: 'OpenAI Codex 专属订阅端点（设备码登录，无需 API Key）',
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
    tag: '百万上下文',
    description: 'Gemini Flash / Pro 超长百万级上下文原生多模态',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    envKeyHint: 'GEMINI_API_KEY',
    apiProtocol: 'google-generative-ai',
    searchKeywords: ['google', 'gemini', '谷歌', '双子座', 'alphabet'],
  },
  {
    id: 'google-vertex',
    name: 'Google Vertex AI',
    tag: '企业级云',
    description: 'Google Cloud 企业级 Vertex AI 托管模型服务',
    envKeyHint: 'GOOGLE_CLOUD_API_KEY',
    apiProtocol: 'google-vertex',
    searchKeywords: ['google-vertex', 'vertex', 'gcp', 'google cloud', '谷歌云'],
  },
  {
    id: 'azure',
    name: 'Azure OpenAI',
    tag: '微软企业云',
    description: '微软 Azure 企业合规托管的 OpenAI 与 DeepSeek 模型端点',
    defaultBaseUrl: 'https://<your-resource>.openai.azure.com',
    envKeyHint: 'AZURE_OPENAI_API_KEY',
    apiProtocol: 'azure-openai-responses',
    searchKeywords: ['azure', 'microsoft', '微软', 'azure openai'],
  },
  {
    id: 'amazon-bedrock',
    name: 'Amazon Bedrock',
    tag: 'AWS 企业云',
    description: 'AWS Bedrock 托管的 Claude、Nova、Llama、DeepSeek 等模型',
    defaultBaseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
    envKeyHint: 'AWS_BEARER_TOKEN_BEDROCK',
    apiProtocol: 'bedrock-converse-stream',
    searchKeywords: ['amazon', 'bedrock', 'aws', 'amazon-bedrock', 'claude'],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    tag: '聚合网关',
    description: '聚合全球数百款主流与开源大语言模型的统一路由',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    envKeyHint: 'OPENROUTER_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['openrouter', 'router', '聚合', '网关', '开放路由'],
  },
  {
    id: 'opencode',
    name: 'OpenCode Zen',
    tag: '聚合网关',
    description: 'OpenCode 官方托管多模型统一推理网关',
    defaultBaseUrl: 'https://opencode.ai/inference/anthropic',
    envKeyHint: 'OPENCODE_API_KEY',
    apiProtocol: 'anthropic-messages',
    searchKeywords: ['opencode', 'zen', '聚合', '网关'],
  },
  {
    id: 'opencode-go',
    name: 'OpenCode Go',
    tag: '订阅套餐',
    description: 'OpenCode Go 订阅服务，内置 Claude、Gemini、DeepSeek、GLM、Kimi 等',
    defaultBaseUrl: 'https://opencode.ai/inference/go/openai/v1',
    envKeyHint: 'OPENCODE_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['opencode-go', 'opencode', 'go', 'deepseek', 'glm', 'kimi'],
  },
  {
    id: 'github-copilot',
    name: 'GitHub Copilot',
    tag: '开发者订阅',
    description: 'GitHub Copilot 托管的 Claude、GPT、Gemini 等多模型接口',
    defaultBaseUrl: 'https://api.individual.githubcopilot.com',
    apiProtocol: 'anthropic-messages',
    searchKeywords: ['github', 'copilot', 'github-copilot', '微软'],
  },
  {
    id: 'vercel-ai-gateway',
    name: 'Vercel AI Gateway',
    tag: '聚合网关',
    description: 'Vercel 统一 AI 网关，聚合数百家官方与开源模型',
    defaultBaseUrl: 'https://ai-gateway.vercel.sh',
    envKeyHint: 'AI_GATEWAY_API_KEY',
    apiProtocol: 'anthropic-messages',
    searchKeywords: ['vercel', 'ai-gateway', 'vercel-ai-gateway', '网关'],
  },
  {
    id: 'xai',
    name: 'xAI (Grok)',
    tag: '前沿探索',
    description: 'xAI 旗下的 Grok 系列前沿多模态推理大模型',
    defaultBaseUrl: 'https://api.x.ai/v1',
    envKeyHint: 'XAI_API_KEY',
    apiProtocol: 'openai-responses',
    searchKeywords: ['xai', 'grok', '马斯克', 'elon', 'x.ai'],
  },
  {
    id: 'groq',
    name: 'Groq',
    tag: '极速推理',
    description: 'LPU 硬件加速超低延迟极速推理端点，数百 tokens/s',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    envKeyHint: 'GROQ_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['groq', 'lpu', '极速', '格洛克', '超低延迟'],
  },
  {
    id: 'mistral',
    name: 'Mistral AI',
    tag: '欧洲开源',
    description: '开源先锋 Mistral Large / Codestral 欧洲前沿大模型',
    defaultBaseUrl: 'https://api.mistral.ai/v1',
    envKeyHint: 'MISTRAL_API_KEY',
    apiProtocol: 'mistral-conversations',
    searchKeywords: ['mistral', 'codestral', 'mixtral', '欧洲开源', '米斯特拉尔'],
  },
  {
    id: 'cerebras',
    name: 'Cerebras',
    tag: '晶圆级加速',
    description: '基于 Wafer-Scale 芯片的超极速开源模型推理服务',
    defaultBaseUrl: 'https://api.cerebras.ai/v1',
    envKeyHint: 'CEREBRAS_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['cerebras', '晶圆', '超快推理', 'wafer'],
  },
  {
    id: 'together',
    name: 'Together AI',
    tag: '开源算力',
    description: '领先的开源模型托管云，汇集 Llama、DeepSeek、Qwen',
    defaultBaseUrl: 'https://api.together.xyz/v1',
    envKeyHint: 'TOGETHER_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['together', 'together ai', '开源模型云', 'together.ai'],
  },
  {
    id: 'fireworks',
    name: 'Fireworks AI',
    tag: '超低延迟',
    description: '针对生产级开源大模型优化的超快推理 API',
    defaultBaseUrl: 'https://api.fireworks.ai/inference',
    envKeyHint: 'FIREWORKS_API_KEY',
    apiProtocol: 'anthropic-messages',
    searchKeywords: ['fireworks', '烟火', 'fireworks ai', '低延迟'],
  },
  {
    id: 'baseten',
    name: 'Baseten',
    tag: '推理云',
    description: '高性能无服务器开源大模型推理云平台',
    defaultBaseUrl: 'https://inference.baseten.co/v1',
    envKeyHint: 'BASETEN_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['baseten', '推理云'],
  },
  {
    id: 'nvidia',
    name: 'NVIDIA NIM',
    tag: 'GPU 推理',
    description: 'NVIDIA 官方 NIM 推理微服务，托管多款开源与多模态模型',
    defaultBaseUrl: 'https://integrate.api.nvidia.com/v1',
    envKeyHint: 'NVIDIA_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['nvidia', 'nim', '英伟达', 'gpu'],
  },
  {
    id: 'huggingface',
    name: 'Hugging Face',
    tag: '开源生态',
    description: 'Hugging Face Inference Providers 统一开源模型路由',
    defaultBaseUrl: 'https://router.huggingface.co/v1',
    envKeyHint: 'HF_TOKEN',
    apiProtocol: 'openai-completions',
    searchKeywords: ['huggingface', 'hf', 'hugging face', '开源'],
  },
  {
    id: 'meta',
    name: 'Meta AI',
    tag: 'Llama 官方',
    description: 'Meta 官方 Llama 系列推理 API 端点',
    defaultBaseUrl: 'https://api.meta.ai/v1',
    envKeyHint: 'META_API_KEY',
    apiProtocol: 'openai-responses',
    searchKeywords: ['meta', 'llama', 'facebook'],
  },
  {
    id: 'moonshotai-cn',
    name: 'Moonshot AI (国内)',
    tag: 'Kimi 官方',
    description: '月之暗面国内端点，Kimi K2 / K3 系列原生大模型',
    defaultBaseUrl: 'https://api.moonshot.cn/v1',
    envKeyHint: 'MOONSHOT_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['moonshot', 'moonshotai-cn', 'kimi', '月之暗面', '国内'],
  },
  {
    id: 'moonshotai',
    name: 'Moonshot AI (国际)',
    tag: 'Kimi 国际版',
    description: '月之暗面国际端点 (api.moonshot.ai)',
    defaultBaseUrl: 'https://api.moonshot.ai/v1',
    envKeyHint: 'MOONSHOT_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['moonshot', 'moonshotai', 'kimi', '月之暗面'],
  },
  {
    id: 'kimi-coding',
    name: 'Kimi Coding',
    tag: '编程套餐',
    description: 'Kimi Coding 专属编程订阅端点',
    defaultBaseUrl: 'https://api.kimi.com/coding/v1',
    envKeyHint: 'KIMI_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['kimi', 'kimi-coding', '月之暗面', 'coding', '编程'],
  },
  {
    id: 'zai-coding-cn',
    name: '智谱 Z.AI (国内 Coding)',
    tag: 'GLM 国内版',
    description: '智谱开放平台国内 Coding 订阅端点，含 GLM-5.3 等模型',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    envKeyHint: 'ZAI_CODING_CN_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['zai', 'zai-coding-cn', 'zhipu', '智谱', 'glm', 'bigmodel'],
  },
  {
    id: 'zai',
    name: 'Z.AI (国际)',
    tag: 'GLM 国际版',
    description: 'Z.AI 国际 Coding 端点，含 GLM 系列模型',
    defaultBaseUrl: 'https://api.z.ai/api/coding/paas/v4',
    envKeyHint: 'ZAI_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['zai', 'zhipu', '智谱', 'glm'],
  },
  {
    id: 'minimax-cn',
    name: 'MiniMax (国内)',
    tag: '稀宇国内版',
    description: 'MiniMax 国内官方 Anthropic 兼容端点 (api.minimaxi.com)',
    defaultBaseUrl: 'https://api.minimaxi.com/anthropic',
    envKeyHint: 'MINIMAX_CN_API_KEY',
    apiProtocol: 'anthropic-messages',
    searchKeywords: ['minimax', 'minimax-cn', '稀宇', '名之梦', '国内'],
  },
  {
    id: 'minimax',
    name: 'MiniMax (国际)',
    tag: '稀宇国际版',
    description: 'MiniMax 国际官方 Anthropic 兼容端点 (api.minimax.io)',
    defaultBaseUrl: 'https://api.minimax.io/anthropic',
    envKeyHint: 'MINIMAX_API_KEY',
    apiProtocol: 'anthropic-messages',
    searchKeywords: ['minimax', '稀宇', '名之梦'],
  },
  {
    id: 'xiaomi',
    name: 'Xiaomi MiMo',
    tag: '小米大模型',
    description: '小米 MiMo 官方推理服务 (api.xiaomimimo.com)',
    defaultBaseUrl: 'https://api.xiaomimimo.com/v1',
    envKeyHint: 'XIAOMI_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['xiaomi', 'mimo', '小米'],
  },
  {
    id: 'xiaomi-token-plan-cn',
    name: 'Xiaomi Token Plan (国内)',
    tag: '小米套餐',
    description: '小米 Token Plan 国内节点',
    defaultBaseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
    envKeyHint: 'XIAOMI_TOKEN_PLAN_CN_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['xiaomi', 'xiaomi-token-plan-cn', '小米', 'mimo'],
  },
  {
    id: 'xiaomi-token-plan-sgp',
    name: 'Xiaomi Token Plan (新加坡)',
    tag: '小米套餐',
    description: '小米 Token Plan 新加坡节点',
    defaultBaseUrl: 'https://token-plan-sgp.xiaomimimo.com/v1',
    envKeyHint: 'XIAOMI_TOKEN_PLAN_SGP_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['xiaomi', 'xiaomi-token-plan-sgp', '小米', 'mimo'],
  },
  {
    id: 'xiaomi-token-plan-ams',
    name: 'Xiaomi Token Plan (欧洲)',
    tag: '小米套餐',
    description: '小米 Token Plan 阿姆斯特丹节点',
    defaultBaseUrl: 'https://token-plan-ams.xiaomimimo.com/v1',
    envKeyHint: 'XIAOMI_TOKEN_PLAN_AMS_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['xiaomi', 'xiaomi-token-plan-ams', '小米', 'mimo'],
  },
  {
    id: 'qwen-token-plan-cn',
    name: '阿里云百炼 Token Plan (国内)',
    tag: '通义套餐',
    description: '阿里云百炼北京节点 Token Plan，支持 Qwen、GLM、DeepSeek、Kimi',
    defaultBaseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    envKeyHint: 'QWEN_TOKEN_PLAN_CN_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['qwen', 'qwen-token-plan-cn', '通义千问', '百炼', '阿里', 'dashscope'],
  },
  {
    id: 'qwen-token-plan',
    name: '阿里云百炼 Token Plan (国际)',
    tag: '通义套餐',
    description: '阿里云百炼新加坡节点 Token Plan',
    defaultBaseUrl: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
    envKeyHint: 'QWEN_TOKEN_PLAN_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['qwen', 'qwen-token-plan', '通义千问', '百炼', '阿里'],
  },
  {
    id: 'qwen-token-plan-individual',
    name: '阿里云百炼 Token Plan (个人版)',
    tag: '通义套餐',
    description: '阿里云百炼个人版 Token Plan',
    defaultBaseUrl: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
    envKeyHint: 'QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['qwen', 'qwen-token-plan-individual', '通义千问', '百炼'],
  },
  {
    id: 'qwen',
    name: 'Qwen (通义千问 DashScope)',
    tag: '全能旗舰',
    description: '阿里通义千问兼容模式端点，中文理解与代码能力出色',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    envKeyHint: 'DASHSCOPE_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['qwen', '通义千问', '阿里', 'alibaba', 'dashscope', '千问'],
    defaultModels: [
      { id: 'qwen-plus', contextWindow: 131072, reasoning: false },
      { id: 'qwen-max', contextWindow: 32768, reasoning: false },
      { id: 'qwen-turbo', contextWindow: 131072, reasoning: false },
    ],
  },
  {
    id: 'ant-ling',
    name: 'Ant Ling (百灵)',
    tag: '蚂蚁大模型',
    description: '蚂蚁集团百灵大模型官方推理接口',
    defaultBaseUrl: 'https://api.ant-ling.com/v1',
    apiProtocol: 'openai-completions',
    searchKeywords: ['ant-ling', '百灵', '蚂蚁', 'ling'],
  },
  {
    id: 'cloudflare-workers-ai',
    name: 'Cloudflare Workers AI',
    tag: '边缘推理',
    description: 'Cloudflare 全球边缘网络托管的开源大模型推理',
    defaultBaseUrl: 'https://api.cloudflare.com/client/v4/accounts/<account_id>/ai/v1',
    envKeyHint: 'CLOUDFLARE_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['cloudflare', 'cloudflare-workers-ai', 'cf', 'workers ai', '边缘计算'],
  },
  {
    id: 'cloudflare-ai-gateway',
    name: 'Cloudflare AI Gateway',
    tag: '边缘网关',
    description: 'Cloudflare 统一 AI Gateway 路由网关',
    envKeyHint: 'CLOUDFLARE_API_KEY',
    apiProtocol: 'anthropic-messages',
    searchKeywords: ['cloudflare', 'cloudflare-ai-gateway', 'ai-gateway', 'cf'],
  },
  {
    id: 'radius',
    name: 'Pi Radius',
    tag: 'Pi 托管',
    description: 'Pi 官方 Radius 托管推理服务',
    defaultBaseUrl: 'https://radius.pi.dev/v1',
    envKeyHint: 'RADIUS_API_KEY',
    apiProtocol: 'pi-messages',
    searchKeywords: ['radius', 'pi', 'pi-messages'],
  },
  {
    id: 'perplexity',
    name: 'Perplexity',
    tag: '实时搜索',
    description: 'Sonar 联网搜索与实时事实推理大模型',
    defaultBaseUrl: 'https://api.perplexity.ai',
    envKeyHint: 'PERPLEXITY_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['perplexity', 'pplx', 'sonar', '搜索大模型', '实时联网'],
    defaultModels: [
      { id: 'sonar-pro', contextWindow: 127072, reasoning: false },
      { id: 'sonar', contextWindow: 127072, reasoning: false },
      { id: 'sonar-reasoning', contextWindow: 127072, reasoning: true },
    ],
  },
  {
    id: 'cohere',
    name: 'Cohere',
    tag: '企业检索',
    description: 'Command R / R+ 系列模型，擅长 RAG 检索与企业工作流',
    defaultBaseUrl: 'https://api.cohere.com/v1',
    envKeyHint: 'COHERE_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['cohere', 'command-r', 'command', '企业检索', 'rag'],
    defaultModels: [
      { id: 'command-r-plus', contextWindow: 128000, reasoning: false },
      { id: 'command-r', contextWindow: 128000, reasoning: false },
    ],
  },
  {
    id: 'custom',
    name: '自定义端点 / Ollama',
    tag: '私有部署',
    description: '自建 vLLM、本地 Ollama、OneAPI / NewAPI 或任何 OpenAI 兼容端点',
    isCustom: true,
    searchKeywords: ['custom', 'ollama', 'vllm', 'oneapi', 'newapi', '本地', '私有', '自建', '代理', '兼容', '私有端点'],
  },
];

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

let activePresets: PresetProviderMeta[] = PRESET_PROVIDERS;
let activePresetMap: Map<string, PresetProviderMeta> = buildPresetMap(activePresets);
let builtinPresetsPromise: Promise<void> | null = null;
let builtinPresetsLoaded = false;
const listeners = new Set<() => void>();

/**
 * Merges live built-in providers reported by `@earendil-works/pi-ai` into the frontend preset catalog.
 * Curated entries retain their localized Chinese names/tags/descriptions while automatically exposing
 * any additional or newly upgraded `pi-ai` providers right before the `custom` entry.
 */
export function mergeBuiltinProviderPresets(builtins: BuiltinProviderPreset[]): PresetProviderMeta[] {
  const builtinById = new Map(builtins.map((b) => [b.id, b]));
  const seen = new Set<string>();
  const customItem = PRESET_PROVIDERS.find((p) => p.isCustom);

  const merged: PresetProviderMeta[] = [];
  for (const preset of PRESET_PROVIDERS) {
    if (preset.isCustom) continue;
    const live = builtinById.get(preset.id);
    merged.push({
      ...preset,
      apiProtocol: preset.apiProtocol || live?.apiProtocol,
      defaultBaseUrl: preset.defaultBaseUrl || live?.defaultBaseUrl,
      envKeyHint: live?.envKeyHint || preset.envKeyHint,
      supportsApiKey: live?.supportsApiKey ?? preset.supportsApiKey,
      supportsOAuth: live?.supportsOAuth ?? preset.supportsOAuth,
      isSubscription: live?.isSubscription ?? preset.isSubscription,
    });
    seen.add(preset.id);
  }

  for (const b of builtins) {
    if (seen.has(b.id)) continue;
    merged.push({
      id: b.id,
      name: b.name || formatBuiltinProviderName(b.id),
      tag: `${b.modelCount} 个内置模型`,
      description: `Pi 内置官方厂商（默认协议：${b.apiProtocol}）`,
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

  if (customItem) {
    merged.push(customItem);
  }

  activePresets = merged;
  activePresetMap = buildPresetMap(activePresets);
  return activePresets;
}

export function getPresetProviders(): PresetProviderMeta[] {
  return activePresets;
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
  return activePresetMap.get(id);
}

export function isPresetProvider(id: string): boolean {
  return activePresetMap.has(id);
}

export function getApiKeyPresetProviders(): PresetProviderMeta[] {
  return activePresets.filter((item) => item.supportsApiKey !== false);
}

/** 模糊过滤预设厂商列表 */
export function searchPresets(query: string, options?: { apiKeyOnly?: boolean }): PresetProviderMeta[] {
  const pool = options?.apiKeyOnly ? getApiKeyPresetProviders() : activePresets;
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
