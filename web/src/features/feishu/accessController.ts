import * as feishuApi from '../../lib/api/feishu';
import type { FeishuAccessUpdate, FeishuMemberList, FeishuState } from '../../types';

export interface FeishuAccessApi {
  listMembers: (botId: string, options?: { signal?: AbortSignal }) => Promise<FeishuMemberList>;
  save: (botId: string, access: FeishuAccessUpdate) => Promise<FeishuState>;
}

export interface FeishuAccessControllerOptions {
  api?: FeishuAccessApi;
  /** Hands the state the server returned to `FeishuController.acceptState`, which ignores it for another bot. */
  onSaved: (botId: string, state: FeishuState) => void;
}

export const defaultFeishuAccessApi: FeishuAccessApi = {
  listMembers: feishuApi.listFeishuMembers,
  save: feishuApi.setFeishuAccess,
};

/** Who may mention the bot: loads the members, keeps the unsaved choice and saves it. Nothing shows it yet. */
export class FeishuAccessController {
  readonly api: FeishuAccessApi;

  constructor(readonly options: FeishuAccessControllerOptions) {
    this.api = options.api ?? defaultFeishuAccessApi;
  }
}
