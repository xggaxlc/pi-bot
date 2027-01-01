import { enDialogsWork } from './dialogsWork';
import { enDialogsSystem } from './dialogsSystem';
import { enDialogsBot } from './dialogsBot';

export const enDialogs = {
  ...enDialogsWork,
  ...enDialogsSystem,
  ...enDialogsBot,
} as const;
