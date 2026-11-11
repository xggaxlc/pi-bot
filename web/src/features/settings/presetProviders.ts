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
}

export const PRESET_PROVIDERS: PresetProviderMeta[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    tag: '推理 & 代码',
    description: '深度求索超高性价比模型，含 DeepSeek-V3 与 R1 深度思考',
    defaultBaseUrl: 'https://api.deepseek.com',
    envKeyHint: 'DEEPSEEK_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['deepseek', '深度求索', 'r1', 'v3', 'deep seek', '代码', '推理'],
    defaultModels: [
      { id: 'deepseek-chat', name: 'DeepSeek-V3', contextWindow: 65536, reasoning: false },
      { id: 'deepseek-reasoner', name: 'DeepSeek-R1', contextWindow: 65536, reasoning: true },
    ],
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    tag: '官方旗舰',
    description: 'Claude 3.5 Sonnet / Haiku / Opus 业界前沿深度思考与编程旗舰',
    defaultBaseUrl: 'https://api.anthropic.com',
    envKeyHint: 'ANTHROPIC_API_KEY',
    apiProtocol: 'anthropic-messages',
    searchKeywords: ['anthropic', 'claude', 'sonnet', 'haiku', 'opus', '克劳德', 'thinking'],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    tag: '通用标杆',
    description: 'GPT-4o、o1、o3-mini 全能与前沿推理系列',
    defaultBaseUrl: 'https://api.openai.com/v1',
    envKeyHint: 'OPENAI_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['openai', 'chatgpt', 'gpt', 'gpt-4o', 'o1', 'o3', '开放ai'],
  },
  {
    id: 'google',
    name: 'Google Gemini',
    tag: '百万上下文',
    description: 'Gemini 1.5 Pro / 2.0 Flash 超长百万级上下文原生多模态',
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
    envKeyHint: 'VERTEX_API_KEY',
    apiProtocol: 'google-vertex',
    searchKeywords: ['google-vertex', 'vertex', 'gcp', 'google cloud', '谷歌云'],
  },
  {
    id: 'azure',
    name: 'Azure OpenAI',
    tag: '微软企业云',
    description: '微软 Azure 企业合规托管的 GPT-4o / o1 系列模型端点',
    defaultBaseUrl: 'https://<your-resource>.openai.azure.com',
    envKeyHint: 'AZURE_OPENAI_API_KEY',
    apiProtocol: 'azure-openai-responses',
    searchKeywords: ['azure', 'microsoft', '微软', 'azure openai'],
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
    id: 'xai',
    name: 'xAI (Grok)',
    tag: '前沿探索',
    description: '马斯克旗下的 Grok 2 / Grok 3 前沿多模态大模型',
    defaultBaseUrl: 'https://api.x.ai/v1',
    envKeyHint: 'XAI_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['xai', 'grok', '马斯克', 'elon', 'x.ai'],
  },
  {
    id: 'cerebras',
    name: 'Cerebras',
    tag: '晶圆级加速',
    description: '基于 Wafer-Scale 芯片的超极速 Llama 3 推理服务',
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
    defaultBaseUrl: 'https://api.fireworks.ai/inference/v1',
    envKeyHint: 'FIREWORKS_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['fireworks', '烟火', 'fireworks ai', '低延迟'],
  },
  {
    id: 'moonshotai',
    name: 'Moonshot AI (月之暗面)',
    tag: '长文本 & 搜索',
    description: 'Kimi 原生大模型，擅长超长上下文长文本解析与联网检索',
    defaultBaseUrl: 'https://api.moonshot.cn/v1',
    envKeyHint: 'MOONSHOT_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['moonshot', 'moonshotai', 'kimi', '月之暗面', '暗面', '长文本'],
    defaultModels: [
      { id: 'moonshot-v1-128k', name: 'Moonshot V1 128K', contextWindow: 131072, reasoning: false },
      { id: 'moonshot-v1-32k', name: 'Moonshot V1 32K', contextWindow: 32768, reasoning: false },
    ],
  },
  {
    id: 'minimax',
    name: 'MiniMax (名之梦)',
    tag: '多模态 & 语音',
    description: 'MiniMax 领先的文本与语音大模型，擅长长文本处理',
    defaultBaseUrl: 'https://api.minimax.chat/v1',
    envKeyHint: 'MINIMAX_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['minimax', 'minimax-cn', '名之梦', 'abab', '迷你麦克斯'],
    defaultModels: [
      { id: 'abab6.5s-chat', name: 'MiniMax abab 6.5s', contextWindow: 245760, reasoning: false },
    ],
  },
  {
    id: 'qwen',
    name: 'Qwen (通义千问)',
    tag: '全能旗舰',
    description: '阿里通义千问开源与商业化系列，中文理解与代码能力出色',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    envKeyHint: 'DASHSCOPE_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['qwen', '通义千问', '阿里', 'alibaba', 'dashscope', '千问', '千问2.5'],
    defaultModels: [
      { id: 'qwen-plus', name: 'Qwen Plus', contextWindow: 131072, reasoning: false },
      { id: 'qwen-max', name: 'Qwen Max', contextWindow: 32768, reasoning: false },
      { id: 'qwen-turbo', name: 'Qwen Turbo', contextWindow: 131072, reasoning: false },
    ],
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
    id: 'perplexity',
    name: 'Perplexity',
    tag: '实时搜索',
    description: 'Sonar 联网搜索与实时事实推理大模型',
    defaultBaseUrl: 'https://api.perplexity.ai',
    envKeyHint: 'PERPLEXITY_API_KEY',
    apiProtocol: 'openai-completions',
    searchKeywords: ['perplexity', 'pplx', 'sonar', '搜索大模型', '实时联网'],
    defaultModels: [
      { id: 'sonar-pro', name: 'Sonar Pro', contextWindow: 127072, reasoning: false },
      { id: 'sonar', name: 'Sonar', contextWindow: 127072, reasoning: false },
      { id: 'sonar-reasoning', name: 'Sonar Reasoning', contextWindow: 127072, reasoning: true },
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
      { id: 'command-r-plus', name: 'Command R+', contextWindow: 128000, reasoning: false },
      { id: 'command-r', name: 'Command R', contextWindow: 128000, reasoning: false },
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

const PRESET_MAP = new Map<string, PresetProviderMeta>();
for (const p of PRESET_PROVIDERS) {
  PRESET_MAP.set(p.id, p);
  // 兼容别名
  if (p.id === 'moonshotai') PRESET_MAP.set('moonshot', p);
  if (p.id === 'cloudflare-workers-ai') PRESET_MAP.set('cloudflare', p);
}

export function findPresetById(id: string): PresetProviderMeta | undefined {
  return PRESET_MAP.get(id);
}

export function isPresetProvider(id: string): boolean {
  return PRESET_MAP.has(id);
}

/** 模糊过滤预设厂商列表 */
export function searchPresets(query: string): PresetProviderMeta[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return PRESET_PROVIDERS;
  }

  return PRESET_PROVIDERS.filter((item) => {
    if (item.id.toLowerCase().includes(q)) return true;
    if (item.name.toLowerCase().includes(q)) return true;
    if (item.tag.toLowerCase().includes(q)) return true;
    if (item.description.toLowerCase().includes(q)) return true;
    return item.searchKeywords.some((kw) => kw.toLowerCase().includes(q));
  });
}
