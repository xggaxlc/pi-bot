/** 队列模块共用的上下文和日志。 */

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import { createLogger } from '../../log.js';

export const ctx: Context = BACKGROUND_CONTEXT;

export const log = createLogger('conversation-queue');
