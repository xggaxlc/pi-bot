/**
 * 输入框提交决策与失败回填纯逻辑。
 *
 * 发送时乐观清空输入框与草稿，避免网络慢时文字一直残留让用户误以为没发出去。
 * 发送失败时回填原输入内容，但必须防覆盖：
 * - 只有用户当前仍在该 Bot（未切走）且输入框此刻仍为空（未输入新内容）时，才回填原文字与草稿；
 * - 若用户已在输入新内容，或已切换到其他 Bot，绝不覆盖当前输入框。
 */

export interface SubmitClearParams {
  currentKey?: string;
  submittedKey?: string;
  currentText?: string;
}

export interface SubmitClearDecision {
  shouldClearDraft: boolean;
  shouldClearInput: boolean;
}

/** 决定提交瞬间是否清空草稿与当前输入框。 */
export function decideSubmitClear(params: SubmitClearParams): SubmitClearDecision {
  return {
    shouldClearDraft: Boolean(params.submittedKey),
    shouldClearInput: params.currentKey === params.submittedKey,
  };
}

export interface RestoreParams {
  currentKey?: string;
  submittedKey?: string;
  currentText: string;
  submittedText: string;
}

export interface RestoreDecision {
  shouldRestore: boolean;
  textToRestore?: string;
}

/** 决定发送失败时是否回填原文字。 */
export function decideRestore(params: RestoreParams): RestoreDecision {
  const sameBot = Boolean(params.submittedKey && params.currentKey === params.submittedKey);
  const inputEmpty = params.currentText.trim() === '';
  const hasContentToRestore = params.submittedText.trim().length > 0;

  if (sameBot && inputEmpty && hasContentToRestore) {
    return {
      shouldRestore: true,
      textToRestore: params.submittedText,
    };
  }

  return {
    shouldRestore: false,
  };
}
