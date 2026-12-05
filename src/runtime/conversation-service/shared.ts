import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import { createLogger } from '../../log.js';

export const log = createLogger('conversation');
export const ctx: Context = BACKGROUND_CONTEXT;
