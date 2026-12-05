import { createLogger } from '../../log.js';

/** 全模块共用一份 logger，跟拆分前的模块级 `log` 是同一个实例。 */
export const log = createLogger('bot-transfer-import');
