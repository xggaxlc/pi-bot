import * as feishuApi from '../../lib/api/feishu';
import type { FeishuAccessUpdate, FeishuState } from '../../types';

export interface FeishuAccessApi {
  save: (botId: string, access: FeishuAccessUpdate) => Promise<FeishuState>;
}

export interface FeishuAccessControllerOptions {
  api?: FeishuAccessApi;
  /** Hands the state the server returned to `FeishuController.acceptState`, which ignores it for another bot. */
  onSaved: (botId: string, state: FeishuState) => void;
}

export const defaultFeishuAccessApi: FeishuAccessApi = {
  save: feishuApi.setFeishuAccess,
};

/** The switch that lets everybody in the group mention the bot. Nothing shows it yet. */
export class FeishuAccessController {
  readonly api: FeishuAccessApi;

  constructor(readonly options: FeishuAccessControllerOptions) {
    this.api = options.api ?? defaultFeishuAccessApi;
  }
}
