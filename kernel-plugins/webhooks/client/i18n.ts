import { createPluginI18n } from 'pi-bot/client';

export interface WebhooksCopy {
  tabLabel: string;
  title: string;
  subtitle: string;
  createTitle: string;
  nameLabel: string;
  namePlaceholder: string;
  sourceLabel: string;
  sourceGithub: string;
  sourceGeneric: string;
  eventsLabel: string;
  eventsHint: string;
  secretLabel: string;
  secretPlaceholder: string;
  createBtn: string;
  creatingBtn: string;
  oneTimeTitle: string;
  oneTimeHint: string;
  urlLabel: string;
  secretValueLabel: string;
  copyBtn: string;
  copiedBtn: string;
  dismissBtn: string;
  endpointsTitle: string;
  emptyEndpoints: string;
  allEvents: string;
  prefixLabel: string;
  lastEventLabel: string;
  neverReceived: string;
  editBtn: string;
  saveBtn: string;
  cancelBtn: string;
  rotateBtn: string;
  deleteBtn: string;
  deleteConfirmTitle: string;
  deleteConfirmDesc: string;
  eventsTitle: string;
  refreshBtn: string;
  emptyEvents: string;
  statusPending: string;
  statusProcessing: string;
  statusProcessed: string;
  statusFailed: string;
}

const ZH_HANS: WebhooksCopy = {
  tabLabel: 'Webhook',
  title: 'Webhook 收件箱',
  subtitle: '为当前 Bot 生成外部 HTTP 回调地址。收到事件后按批投递到该 Bot 的主对话（内容以不可信数据隔离）。',
  createTitle: '新建端点',
  nameLabel: '名称',
  namePlaceholder: '例如：GitHub 仓库通知',
  sourceLabel: '来源类型',
  sourceGithub: 'GitHub',
  sourceGeneric: '通用 JSON',
  eventsLabel: '过滤事件（留空接收全部）',
  eventsHint: '仅 GitHub 来源会按 X-Github-Event 过滤，ping 校验会自动返回 202。',
  secretLabel: '自定义密钥（可选）',
  secretPlaceholder: '留空自动生成，至少 16 个字符',
  createBtn: '创建端点',
  creatingBtn: '创建中…',
  oneTimeTitle: '请立即保存密钥',
  oneTimeHint: '明文密钥仅显示这一次，请复制到外部服务（如 GitHub Webhook Secret）。在 GitHub 添加时，Content type 必须选 application/json，默认的表单格式会被拒收。',
  urlLabel: '接入地址',
  secretValueLabel: '签名密钥',
  copyBtn: '复制',
  copiedBtn: '已复制',
  dismissBtn: '我已保存',
  endpointsTitle: '已配置端点',
  emptyEndpoints: '暂无 Webhook 端点',
  allEvents: '全部事件',
  prefixLabel: '密钥前缀',
  lastEventLabel: '最近接收',
  neverReceived: '尚未收到',
  editBtn: '编辑',
  saveBtn: '保存',
  cancelBtn: '取消',
  rotateBtn: '轮换密钥',
  deleteBtn: '删除',
  deleteConfirmTitle: '删除 Webhook 端点？',
  deleteConfirmDesc: '删除后该接入地址与密钥将立即失效，外部推送会收到 404。',
  eventsTitle: '最近事件',
  refreshBtn: '刷新',
  emptyEvents: '暂无事件记录',
  statusPending: '待投递',
  statusProcessing: '投递中',
  statusProcessed: '已投递',
  statusFailed: '失败',
};

const ZH_HANT: WebhooksCopy = {
  ...ZH_HANS,
  title: 'Webhook 收件匣',
  subtitle: '為目前 Bot 產生外部 HTTP 回呼位址。收到事件後分批投遞到該 Bot 的主對話（內容以不可信資料隔離）。',
  createTitle: '新增端點',
  nameLabel: '名稱',
  namePlaceholder: '例如：GitHub 儲存庫通知',
  sourceLabel: '來源類型',
  eventsLabel: '過濾事件（留空接收全部）',
  eventsHint: '僅 GitHub 來源會依 X-Github-Event 過濾，ping 驗證會自動回傳 202。',
  secretLabel: '自訂金鑰（選填）',
  secretPlaceholder: '留空自動產生，至少 16 個字元',
  createBtn: '建立端點',
  creatingBtn: '建立中…',
  oneTimeTitle: '請立即儲存金鑰',
  oneTimeHint: '明文金鑰僅顯示這一次，請複製到外部服務（如 GitHub Webhook Secret）。在 GitHub 新增時，Content type 必須選 application/json，預設的表單格式會被拒收。',
  urlLabel: '接入位址',
  secretValueLabel: '簽章金鑰',
  copyBtn: '複製',
  copiedBtn: '已複製',
  dismissBtn: '我已儲存',
  endpointsTitle: '已設定端點',
  emptyEndpoints: '尚無 Webhook 端點',
  allEvents: '全部事件',
  prefixLabel: '金鑰前綴',
  lastEventLabel: '最近接收',
  neverReceived: '尚未收到',
  editBtn: '編輯',
  saveBtn: '儲存',
  cancelBtn: '取消',
  rotateBtn: '輪換金鑰',
  deleteBtn: '刪除',
  deleteConfirmTitle: '刪除 Webhook 端點？',
  deleteConfirmDesc: '刪除後該接入位址與金鑰將立即失效。',
  eventsTitle: '最近事件',
  refreshBtn: '重新整理',
  emptyEvents: '尚無事件紀錄',
  statusPending: '待投遞',
  statusProcessing: '投遞中',
  statusProcessed: '已投遞',
  statusFailed: '失敗',
};

const EN: WebhooksCopy = {
  tabLabel: 'Webhook',
  title: 'Webhook Inbox',
  subtitle: 'Create HTTP webhook endpoints for this bot. Incoming payloads are batched into its DM thread inside untrusted-data isolation.',
  createTitle: 'New Endpoint',
  nameLabel: 'Name',
  namePlaceholder: 'e.g. GitHub repo alerts',
  sourceLabel: 'Source',
  sourceGithub: 'GitHub',
  sourceGeneric: 'Generic JSON',
  eventsLabel: 'Filter events (leave empty for all)',
  eventsHint: 'GitHub endpoints filter by X-Github-Event; ping deliveries return 202 automatically.',
  secretLabel: 'Custom secret (optional)',
  secretPlaceholder: 'Auto-generated if empty (min 16 chars)',
  createBtn: 'Create Endpoint',
  creatingBtn: 'Creating…',
  oneTimeTitle: 'Save this secret now',
  oneTimeHint: 'The plaintext secret is only shown once. Copy it to your webhook provider. On GitHub, set Content type to application/json; the default form encoding is rejected.',
  urlLabel: 'Endpoint URL',
  secretValueLabel: 'Signing Secret',
  copyBtn: 'Copy',
  copiedBtn: 'Copied',
  dismissBtn: 'Done',
  endpointsTitle: 'Endpoints',
  emptyEndpoints: 'No webhook endpoints yet.',
  allEvents: 'All events',
  prefixLabel: 'Secret prefix',
  lastEventLabel: 'Last received',
  neverReceived: 'Never',
  editBtn: 'Edit',
  saveBtn: 'Save',
  cancelBtn: 'Cancel',
  rotateBtn: 'Rotate Secret',
  deleteBtn: 'Delete',
  deleteConfirmTitle: 'Delete webhook endpoint?',
  deleteConfirmDesc: 'The URL and signing secret stop working immediately.',
  eventsTitle: 'Recent Events',
  refreshBtn: 'Refresh',
  emptyEvents: 'No events received yet.',
  statusPending: 'Pending',
  statusProcessing: 'Processing',
  statusProcessed: 'Delivered',
  statusFailed: 'Failed',
};

const webhooksI18n = createPluginI18n<keyof WebhooksCopy>({
  'zh-Hans': ZH_HANS,
  'zh-Hant': ZH_HANT,
  en: EN,
});
const WEBHOOKS_COPY_KEYS = Object.keys(ZH_HANS) as Array<keyof WebhooksCopy>;
function buildWebhooksCopy(locale: 'zh-Hans' | 'zh-Hant' | 'en'): WebhooksCopy {
  const out = {} as WebhooksCopy;
  for (const key of WEBHOOKS_COPY_KEYS) {
    out[key] = webhooksI18n.t(key, undefined, locale);
  }
  return out;
}
const WEBHOOKS_COPY_CACHE: Record<'zh-Hans' | 'zh-Hant' | 'en', WebhooksCopy> = {
  'zh-Hans': buildWebhooksCopy('zh-Hans'),
  'zh-Hant': buildWebhooksCopy('zh-Hant'),
  en: buildWebhooksCopy('en'),
};

export function getWebhooksCopy(locale: string): WebhooksCopy {
  if (locale === 'en') return WEBHOOKS_COPY_CACHE.en;
  if (locale === 'zh-Hant') return WEBHOOKS_COPY_CACHE['zh-Hant'];
  return WEBHOOKS_COPY_CACHE['zh-Hans'];
}
