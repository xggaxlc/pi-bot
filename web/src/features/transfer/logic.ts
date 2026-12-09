/**
 * Bot 批量导出 / 导入（跨实例迁移 v1）的纯逻辑。
 *
 * 组件只负责画，**判定与文案都在这里**（沿用 `lib/usage.ts` / `lib/scheduleTab.ts` 的口径）：
 * - 按钮禁不禁用、禁用时 `title` 写什么：`exportDisabledReason()` 一个来源；
 * - 错误码 → 「怎么办」：`TRANSFER_ERROR_HINT` 查表，**不在组件里再判一遍 status**；
 * - 预览 / 结果的数字与列表：`previewCountsText()` / `resultSummaryText()`。
 *
 * 规格：API 合同见 `src/contracts/bot-transfer.ts`；前端行为见本目录与 `TransferTab.tsx`。
 *
 * 错误码 / 上限 / 「必须重新选包」集合**全部 import `src/contracts/bot-transfer.ts`**（单一事实来源，
 * 与 `lib/continue.ts`、`lib/memoryMeta.ts` 同一条通路）；本文件只留文案与派生计算，不再抄第二份数字 / 码表。
 */
import {
  BOT_TRANSFER_LIMITS,
  BOT_TRANSFER_RESELECT_CODES,
  type BotTransferErrorCode,
} from '../../../../src/contracts/bot-transfer.js';
import type {
  ConversationRangePreset,
  ExportPanelState,
  ImportPanelState,
  TransferCommitResult,
  TransferErrorView,
  TransferInclude,
  TransferPreview,
  TransferPreviewBot,
} from './types';
import { t } from '../../lib/i18n';

// --------------------------------------------------------------------------- 导出三件套

export type TransferIncludeToggleKey = 'memory' | 'skills' | 'conversations';

/**
 * 「记忆 / 技能 / 会话」三项可选项（默认全开）。`hint` 同时写清**不导**什么：会话只导 DM 主对话，
 * 工单 / 分身 / 定时会话不导（规格 §0.1）。
 */
export const EXPORT_INCLUDE_OPTIONS: ReadonlyArray<{
  key: TransferIncludeToggleKey;
  label: string;
  hint: string;
}> = [
  { key: 'memory', label: '记忆', hint: 'MEMORY.md、主题文件与 journal' },
  { key: 'skills', label: '技能', hint: 'Bot 的私有技能目录' },
  { key: 'conversations', label: '会话', hint: '只导 DM 主对话；任务 / 分身 / 定时会话不导' },
];

export const CONVERSATION_RANGE_OPTIONS: ReadonlyArray<{
  value: ConversationRangePreset;
  label: string;
}> = [
  { value: 'all', label: '全部历史（默认）' },
  { value: 'topics_10', label: '最近 10 个话题' },
  { value: 'topics_30', label: '最近 30 个话题' },
  { value: 'days_7', label: '最近 7 天' },
  { value: 'days_30', label: '最近 30 天' },
];

export function conversationRangeOf(include: TransferInclude): ConversationRangePreset {
  if (include.recentTopics === 10) return 'topics_10';
  if (include.recentTopics === 30) return 'topics_30';
  if (include.recentDays === 7) return 'days_7';
  if (include.recentDays === 30) return 'days_30';
  return 'all';
}

export function applyConversationRange(include: TransferInclude, range: ConversationRangePreset): TransferInclude {
  const base: TransferInclude = {
    memory: include.memory,
    skills: include.skills,
    conversations: include.conversations,
  };
  switch (range) {
    case 'topics_10':
      return { ...base, recentTopics: 10 };
    case 'topics_30':
      return { ...base, recentTopics: 30 };
    case 'days_7':
      return { ...base, recentDays: 7 };
    case 'days_30':
      return { ...base, recentDays: 30 };
    case 'all':
    default:
      return base;
  }
}

/** 默认全开（规格 §5）。每次新建状态都展开一份，避免共享可变对象。 */
export const DEFAULT_INCLUDE: TransferInclude = { memory: true, skills: true, conversations: true };

export function freshInclude(): TransferInclude {
  return { ...DEFAULT_INCLUDE };
}

/**
 * 压缩包上限的 MiB 读数，只用于文案（`zipRejectView` 与导入面板的「最大 100 MiB」同源）：
 * 由契约 `BOT_TRANSFER_LIMITS.zipMaxBytes` 推导，不写第二份 100。
 */
export const ZIP_LIMIT_MIB = BOT_TRANSFER_LIMITS.zipMaxBytes / 1024 / 1024;

// --------------------------------------------------------------------------- 选择

export function toggleSelectedId(selected: readonly string[], id: string): string[] {
  return selected.includes(id) ? selected.filter((item) => item !== id) : [...selected, id];
}

/** 全选 = 按列表顺序取当前所有 Bot（顺手丢掉已被删掉的旧 id）。 */
export function selectAllIds(botIds: readonly string[]): string[] {
  return [...botIds];
}

/** 反选：只认当前列表里的 id，顺序跟列表走（不因为点一下就把顺序打乱）。 */
export function invertSelected(selected: readonly string[], botIds: readonly string[]): string[] {
  const chosen = new Set(selected);
  return botIds.filter((id) => !chosen.has(id));
}

/** 已选数量的说法：「已选 2 / 3 只」。 */
export function getExportIncludeOptions() {
  return [
    { key: 'memory' as const, label: t('transfer.opt.memory'), hint: t('transfer.opt.memoryHint') },
    { key: 'skills' as const, label: t('transfer.opt.skills'), hint: t('transfer.opt.skillsHint') },
    { key: 'conversations' as const, label: t('transfer.opt.conversations'), hint: t('transfer.opt.conversationsHint') },
  ];
}

export function getConversationRangeOptions(): ReadonlyArray<{ value: ConversationRangePreset; label: string }> {
  return [
    { value: 'all', label: t('transfer.range.all') },
    { value: 'topics_10', label: t('transfer.range.topics10') },
    { value: 'topics_30', label: t('transfer.range.topics30') },
    { value: 'days_7', label: t('transfer.range.days7') },
    { value: 'days_30', label: t('transfer.range.days30') },
  ];
}

export function selectedCountText(selectedCount: number, total: number): string {
  return t('transfer.selectedCount', { selected: selectedCount, total });
}

// --------------------------------------------------------------------------- 导出按钮

export interface ExportDisabledInput {
  selectedCount: number;
  botCount: number;
  pending: boolean;
}

/**
 * 导出按钮的禁用原因（`null` = 可以点）。**按钮文案、禁用态、`title` 全部从这里取**，
 * 组件里不再写第二套判断。
 */
export function exportDisabledReason({ selectedCount, botCount, pending }: ExportDisabledInput): string | null {
  if (pending) return t('transfer.exportDisabledPending');
  if (botCount === 0) return t('transfer.exportDisabledEmpty');
  if (selectedCount === 0) return t('transfer.exportDisabledNone');
  if (selectedCount > BOT_TRANSFER_LIMITS.maxBots) {
    return t('transfer.exportDisabledTooMany', { max: BOT_TRANSFER_LIMITS.maxBots });
  }
  return null;
}

/** 导出按钮文案：忙时是进度，其余是动作。 */
export function exportButtonLabel(pending: boolean): string {
  return pending ? t('transfer.exportBtnPending') : t('transfer.exportBtnIdle');
}

/** 底部操作条左侧那句提示：能点时说明限制，不能点时说明原因。 */
export function exportBarHint(reason: string | null): string {
  return reason ?? t('transfer.exportHintDefault', { max: BOT_TRANSFER_LIMITS.maxBots });
}

/** `POST /api/bots/export` 的请求体（规格 §3.1）。 */
export function exportRequestBody(ids: readonly string[], include: TransferInclude): {
  ids: string[];
  include: TransferInclude;
} {
  const normalized: TransferInclude = {
    memory: include.memory,
    skills: include.skills,
    conversations: include.conversations,
  };
  if (include.conversations) {
    if (typeof include.recentTopics === 'number' && include.recentTopics >= 1) {
      normalized.recentTopics = Math.floor(include.recentTopics);
    }
    if (typeof include.recentDays === 'number' && include.recentDays >= 1) {
      normalized.recentDays = Math.floor(include.recentDays);
    }
  }
  return { ids: [...ids], include: normalized };
}

// --------------------------------------------------------------------------- 导入：选文件

export function formatTransferBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`;
}

/**
 * 选文件时的**同步**预判：只收 `.zip`、先量大小（规格 §6）。返回 `null` = 可以上传。
 *
 * 与服务端的 `bad_zip` / `zip_too_large` 不冲突：这里是省一次上传的体验优化，真正的判定仍在后端。
 */
export function zipRejectView(file: { name: string; size: number }): TransferErrorView | null {
  const name = (file.name || '').trim();
  if (!/\.zip$/i.test(name)) {
    return {
      message: name ? t('transfer.zipOnlyNamed', { name }) : t('transfer.zipOnlyAnon'),
      hint: t('transfer.zipOnlyHint'),
      reselect: true,
    };
  }
  if (file.size > BOT_TRANSFER_LIMITS.zipMaxBytes) {
    return {
      message: t('transfer.zipTooBig', { size: formatTransferBytes(file.size), max: ZIP_LIMIT_MIB }),
      hint: t('transfer.zipTooBigHint'),
      reselect: true,
    };
  }
  return null;
}

// --------------------------------------------------------------------------- 导入：预览

/** 每只的计数一行：「记忆 3 个文件 · 技能 2 个 · 会话 1 个（共 123 条消息）」。 */
export function previewCountsText(counts: TransferPreviewBot['counts'] | undefined): string {
  const safe = counts ?? { memoryFiles: 0, skills: 0, conversations: 0, entries: 0 };
  const memory = Number.isFinite(safe.memoryFiles) ? safe.memoryFiles : 0;
  const skills = Number.isFinite(safe.skills) ? safe.skills : 0;
  const conversations = Number.isFinite(safe.conversations) ? safe.conversations : 0;
  const entries = Number.isFinite(safe.entries) ? safe.entries : 0;
  const conversationText =
    conversations > 0 ? t('transfer.previewConvCount', { chats: conversations, msgs: entries }) : t('transfer.previewConvZero');
  return t('transfer.previewCounts', { memory, skills, convs: conversationText });
}

/** 同名冲突的行标记（没改名就不是空徽章，而是不渲染 —— 由组件判 `renamed`）。 */
export const RENAMED_BADGE_TEXT = '同名冲突，已改名';

/** 预览头一行：「包来自 pi-bot 0.40.1（导出于 2026-12-01 16:00），共 3 只 Bot」。 */
export function previewSourceText(preview: TransferPreview | null): string {
  if (!preview) return '';
  const version = preview.source?.piBotVersion || t('transfer.unknownVersion');
  const exportedAt = formatTransferTime(preview.source?.exportedAt);
  const count = preview.bots.length;
  return t('transfer.previewSource', { ver: version, at: exportedAt, count });
}

/** 预览有效期：「预览有效至 16:10（10 分钟内提交）」。 */
export function previewExpiryText(expiresAt: number | undefined): string {
  if (!expiresAt || !Number.isFinite(expiresAt)) return t('transfer.previewExpiryNoTime');
  return t('transfer.previewExpiryAt', { clock: formatClock(expiresAt) });
}

/** 包级提示（后端 `warnings`）——没有就不画这一块。 */
export function hasGlobalWarnings(preview: TransferPreview | null): boolean {
  return Boolean(preview && preview.warnings.length > 0);
}

/** 预览里总共会被改名几只（确认按钮上给个数，避免「怎么多了个 -2」的惊吓）。 */
export function renamedCount(preview: TransferPreview | null): number {
  if (!preview) return 0;
  return preview.bots.filter((bot) => bot.renamed).length;
}

/** 确认导入按钮文案：预览态带上「几只、其中几只改名」。 */
export function confirmButtonLabel(preview: TransferPreview | null, committing: boolean): string {
  if (committing) return t('transfer.confirmImporting');
  const total = preview?.bots.length ?? 0;
  const renamed = renamedCount(preview);
  return renamed > 0 ? t('transfer.confirmRenamed', { total, renamed }) : t('transfer.confirmNormal', { total });
}

/** 导入中顶部那句（规格 §5「逐只进度」：接口一次返回全部，界面上给确定的总数与等待说明）。 */
export function commitProgressText(preview: TransferPreview | null): string {
  const total = preview?.bots.length ?? 0;
  return t('transfer.commitProgress', { total });
}

// --------------------------------------------------------------------------- 导入：结果

/** 结果摘要：「已创建 2 只 · 失败 1 只 · 跳过 0 只」。 */
export function resultSummaryText(result: TransferCommitResult | null): string {
  if (!result) return '';
  return t('transfer.resultSummary', { created: result.created.length, failed: result.failed.length, skipped: result.skipped.length });
}

/** 备份路径那一行；后端没给就明说，不画空壳。 */
export function resultBackupText(result: TransferCommitResult | null): string {
  const backup = result?.backup?.trim();
  return backup ? t('transfer.resultBackupAt', { path: backup }) : t('transfer.resultBackupNone');
}

/** 部分失败时的一句处置建议（规格 §3.3：已创建的保留，报告里给出处置入口）。 */
export function resultFailureHint(result: TransferCommitResult | null): string {
  if (!result || result.failed.length === 0) return '';
  return result.created.length > 0
    ? t('transfer.failureHintPartial')
    : t('transfer.failureHintAll');
}

/** 「导入前备份」是否存在可复制的路径（SSR 与浏览器都只做字符串判断）。 */
export function hasBackupPath(result: TransferCommitResult | null): boolean {
  return Boolean(result?.backup?.trim());
}

// --------------------------------------------------------------------------- 错误

/**
 * 错误码 → 「怎么办」。**只按 `code` 查表，不解析正文**（正文是服务端那句中文，原样显示）。
 * 键受契约 `BotTransferErrorCode` 约束（少一个编译期红），表里没有的码走 `TRANSFER_ERROR_FALLBACK`。
 */
export const TRANSFER_ERROR_HINT: Record<BotTransferErrorCode, string> = {
  invalid_ids: `至少选择 1 只 Bot，且一次最多 ${BOT_TRANSFER_LIMITS.maxBots} 只。`,
  bot_not_found: '列表里有 Bot 已经被删除，刷新页面后重新勾选。',
  export_too_large: '包体超过 4 GiB 上限。去掉「会话」或减少 Bot 再导出。',
  bad_zip: '这不是有效的 zip 包，或文件在传输中损坏。请重新导出后再选一次。',
  bad_schema: '包结构不符合要求（bundle.json 缺失或字段不对）。请选择本平台导出的 zip。',
  bundle_contains_secret: '包里出现了 apiKey / token / secret 这类字段名，整包被拒。请只导出本平台生成、没被手工改过的 zip。',
  export_failed: '导出过程中出错了，稍后重试；反复失败请查看服务日志。',
  version_mismatch: '包里的 schemaVersion 或 pi-bot 版本与当前实例不一致，平台不做转换。请用同版本实例重新导出。',
  zip_too_large: `压缩包超过 ${ZIP_LIMIT_MIB} MiB 上限。请去掉「会话」或分批导出后再导入。`,
  too_many_files: `包内文件超过 ${BOT_TRANSFER_LIMITS.maxFiles} 个上限。请去掉「会话」或「技能」后重新导出。`,
  confirm_required: '提交需要带 confirm: true，界面已经自动带上；再点一次确认即可。',
  token_expired: '预览已过期（10 分钟有效）。请重新选择 zip 上传。',
  token_not_found: '这份预览已经用过，或服务重启过。请重新选择 zip 上传。',
  already_committed: '这个 token 已经提交过（或正在提交）。同一个包不要重复提交，请重新选择 zip 再导入。',
  backup_failed: '导入前的备份没成功，一只都没建，这一份预览也已经作废。检查数据目录的磁盘空间 / 权限后重新选择 zip 再导入。',
  import_failed: '导入过程中服务端出错了。已创建的 Bot 会列在结果里；需要恢复时按备份路径处理，然后重新选择 zip 再试。',
};

export const TRANSFER_ERROR_FALLBACK = '操作没有完成，可以重新选择 zip 再试一次。';

/**
 * 这些码必须重新选包：旧的预览 / token 已经没意义了（规格 §5「重新选择」）。
 * 集合在契约里（`BOT_TRANSFER_RESELECT_CODES`），这里只做查询。
 */
export function isReselectRequired(code: string | undefined): boolean {
  return code !== undefined && (BOT_TRANSFER_RESELECT_CODES as readonly string[]).includes(code);
}

/**
 * 未知码（服务端比前端新）/ 没有码：给兜底句，不猜、不崩。
 * 查表只认契约里的码，但运行时仍可能收到任意字符串，所以这里先宽后窄。
 */
export function transferErrorHint(code: string | undefined): string {
  if (!code) return t('transfer.err.fallback');
  if (code === 'invalid_ids') return t('transfer.err.invalid_ids', { max: BOT_TRANSFER_LIMITS.maxBots });
  if (code === 'zip_too_large') return t('transfer.err.zip_too_large', { max: ZIP_LIMIT_MIB });
  if (code === 'too_many_files') return t('transfer.err.too_many_files', { max: BOT_TRANSFER_LIMITS.maxFiles });
  if (Object.prototype.hasOwnProperty.call(TRANSFER_ERROR_HINT, code)) {
    return t(`transfer.err.${code}` as Parameters<typeof t>[0]);
  }
  return t('transfer.err.fallback');
}

/** 网络层的失败（`fetch` 抛 TypeError / AbortError）说人话，别把英文原文丢给用户。 */
function networkErrorView(): TransferErrorView {
  return {
    message: t('transfer.networkErrTitle'),
    hint: t('transfer.networkErrHint'),
    reselect: false,
  };
}

/**
 * 把 `api()` / `fetch` 抛出的错误翻成一行可照做的中文。
 *
 * `message` 永远是**服务端原话**（`api()` 已把 `error` 塞进 `Error.message`），前端只补 `hint`。
 * 服务端没给 code 时按「不知道原因」处理：给一句重试提示，不猜。
 */
export function transferErrorView(error: unknown): TransferErrorView {
  if (!error || typeof error !== 'object') return networkErrorView();
  const err = error as Error & { code?: string; status?: number };
  if (err instanceof TypeError) return networkErrorView();
  const message = typeof err.message === 'string' && err.message.trim() ? err.message.trim() : t('transfer.opFailed');
  const code = typeof err.code === 'string' ? err.code : undefined;
  return {
    message,
    hint: transferErrorHint(code),
    reselect: isReselectRequired(code),
  };
}

// --------------------------------------------------------------------------- 宽松归一

/**
 * 预览响应的兜底：数组字段缺了就当空数组，计数缺了当 0。
 *
 * 只做**形状兜底**，不改语义；后端字段名对不上时不会在客户端炸成白屏，而是显示一张空表 + 包级提示。
 */
export function normalizePreview(raw: unknown): TransferPreview {
  const value = (raw ?? {}) as Partial<TransferPreview>;
  const bots = Array.isArray(value.bots) ? value.bots : [];
  return {
    token: typeof value.token === 'string' ? value.token : '',
    expiresAt: typeof value.expiresAt === 'number' ? value.expiresAt : 0,
    source: {
      piBotVersion: typeof value.source?.piBotVersion === 'string' ? value.source.piBotVersion : '',
      exportedAt: typeof value.source?.exportedAt === 'string' ? value.source.exportedAt : '',
    },
    bots: bots.map((bot) => {
      const item = (bot ?? {}) as Partial<TransferPreviewBot>;
      const counts = item.counts ?? ({} as TransferPreviewBot['counts']);
      return {
        sourceId: typeof item.sourceId === 'string' ? item.sourceId : '',
        targetId: typeof item.targetId === 'string' ? item.targetId : '',
        renamed: item.renamed === true,
        name: typeof item.name === 'string' ? item.name : '',
        counts: {
          memoryFiles: Number(counts.memoryFiles) || 0,
          skills: Number(counts.skills) || 0,
          conversations: Number(counts.conversations) || 0,
          entries: Number(counts.entries) || 0,
        },
        warnings: Array.isArray(item.warnings) ? item.warnings.filter((line) => typeof line === 'string') : [],
      };
    }),
    warnings: Array.isArray(value.warnings) ? value.warnings.filter((line) => typeof line === 'string') : [],
  };
}

/** 提交结果的兜底（同上：数组缺了当空，`backup` 缺了当空串）。 */
export function normalizeCommitResult(raw: unknown): TransferCommitResult {
  const value = (raw ?? {}) as Partial<TransferCommitResult>;
  const created = Array.isArray(value.created) ? value.created : [];
  const failed = Array.isArray(value.failed) ? value.failed : [];
  const skipped = Array.isArray(value.skipped) ? value.skipped : [];
  return {
    created: created.map((item) => ({
      sourceId: String(item?.sourceId ?? ''),
      targetId: String(item?.targetId ?? ''),
    })),
    failed: failed.map((item) => ({
      sourceId: String(item?.sourceId ?? ''),
      error: typeof item?.error === 'string' ? item.error : t('transfer.unknownError'),
    })),
    skipped: skipped.map((item) => ({
      sourceId: String(item?.sourceId ?? ''),
      // 契约里 `reason` 必填；缺了补空串，`skippedText` 只给 id、不编理由。
      reason: typeof item?.reason === 'string' ? item.reason : '',
    })),
    backup: typeof value.backup === 'string' ? value.backup : '',
    warnings: Array.isArray(value.warnings) ? value.warnings.filter((line) => typeof line === 'string') : [],
  };
}

/** 跳过项的一行：「pi-bot（原因）」；没有原因就只给 id，不编理由。 */
export function skippedText(item: TransferCommitResult['skipped'][number]): string {
  const reason = item.reason?.trim();
  return reason ? `${item.sourceId}：${reason}` : item.sourceId;
}

// --------------------------------------------------------------------------- 时间 / 文件名

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** 本地时区的 `HH:MM`（预览有效期只用它）。 */
export function formatClock(at: number): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '—';
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** 本地时区的 `YYYY-MM-DD HH:MM`；ISO 解析失败给「时间未知」，不显示 `Invalid Date`。 */
export function formatTransferTime(iso: string | undefined): string {
  if (!iso) return t('transfer.unknownTime');
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return t('transfer.unknownTime');
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(
    date.getHours(),
  )}:${pad2(date.getMinutes())}`;
}

/** 浏览器没给 `Content-Disposition` 时的兜底文件名（与服务端同形状：`pi-bot-bots-<yyyymmdd-hhmmss>.zip`）。 */
export function defaultBundleFilename(now: Date = new Date()): string {
  const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(
    now.getHours(),
  )}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
  return `pi-bot-bots-${stamp}.zip`;
}

/**
 * 从 `Content-Disposition` 里取文件名：优先 RFC 5987 的 `filename*=UTF-8''…`，退回 `filename="…"`，
 * 都没有就用兜底名。**只读响应头**，不改下载行为。
 */
export function downloadFilename(disposition: string | null | undefined, fallback: string): string {
  if (!disposition) return fallback;
  const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition);
  if (star?.[1]) {
    try {
      const decoded = decodeURIComponent(star[1].trim());
      if (decoded) return decoded;
    } catch {
      // 坏转义：退回普通 filename
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(disposition);
  const name = plain?.[1]?.trim();
  return name || fallback;
}

// --------------------------------------------------------------------------- 状态初始化 / 迁移

/**
 * 导出面板的初始状态：**一只都不勾**（避免误点一次就把整台实例打成 zip），三项全开。
 * Bot 列表为空的判断在视图里（`transfer-export-empty`），这里不掺进选择状态。
 */
export function initialExportState(): ExportPanelState {
  return {
    selectedIds: [],
    include: freshInclude(),
    status: 'idle',
    error: null,
    downloadedAs: '',
  };
}

export function initialImportState(): ImportPanelState {
  return { phase: 'idle', fileName: '', preview: null, result: null, error: null };
}
