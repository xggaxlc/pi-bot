import { zhHansDialogsWork } from './dialogsWork';
import { zhHansDialogsSystem } from './dialogsSystem';
import { zhHansDialogsBot } from './dialogsBot';

export const zhHansDialogs = {
  ...zhHansDialogsWork,
  ...zhHansDialogsSystem,
  ...zhHansDialogsBot,
};
