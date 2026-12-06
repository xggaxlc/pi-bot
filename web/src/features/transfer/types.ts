/**
 * Bot 批量导出 / 导入（跨实例迁移 v1，字段定义见 `src/contracts/bot-transfer.ts`）的前端类型。
 *
 * DTO（include / 预览 / 提交结果）**就是 `src/contracts/bot-transfer.ts` 的线上契约**（这里只起别名，
 * 仓库里没有第二份形状）：后端加字段、改必填，前端编译期就红，不用等运行时发现对不上。
 * 只有纯 UI 类型（错误行 / 面板状态 / 导入阶段）留在本文件。
 */
import type {
  BotTransferCommitResponse,
  BotTransferInclude,
  BotTransferPreviewBot,
  BotTransferPreviewResponse,
} from '../../../../src/contracts/bot-transfer.js';

/** 导出三件套（`bundle.json.options`），默认全开（规格 §5）。 */
export type TransferInclude = BotTransferInclude;

/** 导出会话时的历史范围预设。 */
export type ConversationRangePreset = 'all' | 'topics_10' | 'topics_30' | 'days_7' | 'days_30';

/** 预览里每只 Bot 的计数（规格 §3.2）。 */
export type TransferCounts = BotTransferPreviewBot['counts'];

/** 预览里的一行：源 id → 目标 id（同名冲突由后端改名，规格 §0.4）。 */
export type TransferPreviewBot = BotTransferPreviewBot;

/** `POST /api/bots/transfer/preview` 的 200。 */
export type TransferPreview = BotTransferPreviewResponse;

export type TransferCreatedItem = BotTransferCommitResponse['created'][number];

export type TransferFailedItem = BotTransferCommitResponse['failed'][number];

/** 跳过项：`reason` 按契约必填（后端每条都写原因）。 */
export type TransferSkippedItem = BotTransferCommitResponse['skipped'][number];

/** `POST /api/bots/transfer/commit` 的 200（规格 §3.3）。 */
export type TransferCommitResult = BotTransferCommitResponse;

/** 错误行：服务端原话 + 前端补的一句「怎么办」（规格 §5「可照做的中文提示」）。 */
export interface TransferErrorView {
  /** 服务端那句中文（或网络失败时的人话），**原样显示**，不改写。 */
  message: string;
  /** 前端补的动作提示：下一步该做什么。 */
  hint: string;
  /** 这个错误必须重新选包才能继续（版本不匹配 / 坏包 / 过期 token…）。 */
  reselect: boolean;
}

/** 导出面板状态：表单状态只活在组件里，不进 store（规格 §5）。 */
export interface ExportPanelState {
  selectedIds: string[];
  include: TransferInclude;
  status: 'idle' | 'pending' | 'error';
  error: TransferErrorView | null;
  /** 最近一次成功导出的文件名（空串 = 还没有成功过）。 */
  downloadedAs: string;
}

/** 导入面板的每一步（一次只有一个，避免「预览还在 + 结果也出来」这种半截态）。 */
export type ImportPhase = 'idle' | 'previewing' | 'preview' | 'committing' | 'done' | 'error';

export interface ImportPanelState {
  phase: ImportPhase;
  /** 选中的文件名，给「你选的是哪个包」用；失败后仍保留，方便对照。 */
  fileName: string;
  preview: TransferPreview | null;
  result: TransferCommitResult | null;
  error: TransferErrorView | null;
}
