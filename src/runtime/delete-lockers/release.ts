/**
 * 删 Bot 之前先松手：把 cwd 落在这个目录里的 ACP 会话关掉并等进程退出（规格 §3.2）。
 *
 * 没有文件句柄的占用（进程的工作目录就在 `bots/<id>` 里）Restart Manager 查不到，唯一能治的就是平台自己
 * 记着的那些会话进程。先 graceful（`session/close`），再 `taskkill /T /F`，否则 `npx` 包装器 fork 出来的
 * 真正 CLI 会留下，目录照样 rename 不动。
 *
 * 用动态 import 取 `globalAcpManager`：ACP 那一层是重模块，`delete-lockers` 在删除路径之外（比如扫描占用
 * 进程）不该把它拉起来，静态 import 还会让这份「工具层」反向依赖业务层。
 */
import { botDir } from '../../config.js';
import { createLogger } from '../../log.js';
import type { PlatformSessionLocker } from './types.js';

const log = createLogger('bot-dir-lockers');

/**
 * 当前活着的、cwd 在这个目录里的平台会话。
 *
 * 失败一律回空数组：列举会话失败不该让「列占用者」整个变成 500，用户至少还能看到系统层的那份列表。
 */
export async function listPlatformSessionsUnderDir(dir: string): Promise<PlatformSessionLocker[]> {
  try {
    const { globalAcpManager } = await import('../acp/manager.js');
    return globalAcpManager.sessionsUnderDir(dir).map((session) => ({
      pid: session.pid,
      cwd: session.cwd,
      agentId: session.agentId,
      sessionId: session.sessionId,
    }));
  } catch (error) {
    log.warn(`读取 ACP 会话失败：${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

/** 关掉 cwd 在这个目录里的 ACP 会话，返回关闭的数量。失败只记日志：rename 那一步会自己报真实原因。 */
export async function closeBotSessionsUnderDir(dir: string): Promise<number> {
  try {
    const { globalAcpManager } = await import('../acp/manager.js');
    return await globalAcpManager.closeSessionsUnderDir(dir);
  } catch (error) {
    log.warn(`关闭 ACP 会话失败：${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
}

/** 删除流程里的那一步：`bots/<id>` 下的会话全部关掉。 */
export async function prepareBotDirForDelete(botId: string): Promise<number> {
  return await closeBotSessionsUnderDir(botDir(botId));
}
