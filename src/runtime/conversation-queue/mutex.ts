/** 同一会话上的撤队重交串行执行，避免并发 snapshot / abort / 重交丢 inbox。 */

/** 同一会话上的撤队重交串行执行，避免并发 snapshot / abort / 重交打乱或丢掉 inbox。 */
export class ConversationMutex {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(conversationId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tails.set(conversationId, current);
    try {
      await prev;
    } catch {
      // 上一段自己的错误由它的调用方处理，不堵住后续。
    }
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(conversationId) === current) this.tails.delete(conversationId);
    }
  }
}
