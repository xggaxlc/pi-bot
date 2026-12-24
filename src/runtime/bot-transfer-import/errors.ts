import type { BotTransferErrorCode } from '../../contracts/bot-transfer.js';

/** 路由直接照 `code` / `status` 回包。413 只有一处：上传的包体在读完之前就被体积上限拦住（B2）。 */
export class BotTransferError extends Error {
  constructor(
    readonly code: BotTransferErrorCode,
    message: string,
    readonly status: 400 | 409 | 413 | 500 | 503 = 400,
  ) {
    super(message);
    this.name = 'BotTransferError';
  }
}
