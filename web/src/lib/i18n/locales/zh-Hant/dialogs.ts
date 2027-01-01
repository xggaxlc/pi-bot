import { zhHantDialogsWork } from './dialogsWork';
import { zhHantDialogsSystem } from './dialogsSystem';
import { zhHantDialogsBot } from './dialogsBot';

export const zhHantDialogs = {
  ...zhHantDialogsWork,
  ...zhHantDialogsSystem,
  ...zhHantDialogsBot,
};
