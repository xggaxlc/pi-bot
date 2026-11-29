/**
 * 鉴权失败 / 登出 / 锁定时要清的会话内在途缓存。
 * 中性模块：不得值导入 `auth.ts`、`subagentsFetch.ts` 或 `api/client.ts`。
 */
import { clearDmConversationCache } from './dmThreadCache';
import { clearSubagentInflightCache } from './subagentsInflightCache';
import { clearTranscriptMemoryCache } from './transcriptCache';

export function resetSessionCaches(): void {
  clearTranscriptMemoryCache();
  clearDmConversationCache();
  clearSubagentInflightCache();
}
