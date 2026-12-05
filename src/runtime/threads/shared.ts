/** 线程模块共用的日志，以及扫描助手消息的页数上限。 */

import { createLogger } from '../../log.js';

export const log = createLogger('threads');

/** 翻多少页找「这个会话聊起来过没有」：一页 100 条，两页还全是失败的会话基本不存在。 */
export const ASSISTANT_SCAN_PAGES = 2;

export const ASSISTANT_SCAN_PAGE = 100;
