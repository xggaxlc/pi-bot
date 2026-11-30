// 「在 VS Code 中打开项目」路由：只读地算出「这台 Bot 的项目在哪、用哪个 SSH 目标打开」。
// 契约在 `src/contracts/editor.ts`，解析逻辑（纯函数）在 `src/domain/editor-target.ts`，这里只做
// bot / 会话环境 / 设置的拼装与错误码。只读 GET，无写闸门；不 import `server.ts`。
import os from 'node:os';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Hono } from 'hono';
import {
  isLoopbackHost,
  localEditorTarget,
  parseSshAliases,
  remoteEditorTarget,
  resolveLocalSshTarget,
  resolveRequestHostname,
} from '../domain/editor-target.js';
import { getEnvironment } from '../domain/environments.js';
import { resolveSettings } from '../domain/settings.js';
import { resolveBotWorkspace } from '../domain/workspaces.js';
import { isLocalEnvId, resolveConversationEnvId } from '../runtime/conversation-env.js';
import { AppThread } from '../runtime/docs.js';
import { conversationIdOf } from '../runtime/ids.js';
import type { Platform } from '../runtime/platform.js';

/** 设置值只可能是 string | number | boolean；不是字符串就当没填。 */
function stringSetting(key: string): string {
  const value = resolveSettings().values[key];
  return typeof value === 'string' ? value : '';
}

/** 当前系统用户；容器里 uid 没有 passwd 条目时 `os.userInfo()` 会抛，回退到 `$USER` / `root`（与 ssh config 解析器的默认一致）。 */
function currentUsername(): string {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USER || process.env.LOGNAME || 'root';
  }
}

/**
 * 会话文档里的 `env`（R-d / D169）：会话级选择优先于 Bot 的 `defaultEnv`。
 * 会话不存在、读不出来、文档没有这个键，都当「没选环境」—— 这条接口是只读的，不该因此报错。
 * `botId` 对不上（会话 id 属于别的 Bot）同样当没选环境：会话 id 由前端传入，不能让 B 的 `env` 改掉 A 的项目路径。
 */
async function conversationEnvId(
  platform: Platform,
  conversationId: string,
  botId: string,
): Promise<string | undefined> {
  try {
    const doc = await platform.harnessInstance.snapshot(AppThread, conversationIdOf(conversationId), BACKGROUND_CONTEXT);
    if (doc?.botId && doc.botId !== botId) return undefined;
    return doc?.env;
  } catch {
    return undefined;
  }
}

export function registerEditor(app: Hono, platform: Platform): void {
  app.get('/api/editor/target', async (c) => {
    const botId = c.req.query('botId')?.trim() ?? '';
    if (!botId) return c.json({ error: 'botId 必填' }, 400);
    const bot = platform.store.getBot(botId);
    if (!bot) return c.json({ error: 'Bot 不存在' }, 404);

    const conversationId = c.req.query('conversationId')?.trim() ?? '';
    const threadEnv = conversationId ? await conversationEnvId(platform, conversationId, bot.id) : undefined;
    const envId = resolveConversationEnvId(threadEnv, bot.defaultEnv);

    if (isLocalEnvId(envId)) {
      const settingTarget = stringSetting('editor.localSshTarget');
      // 只用已经过 `host-guard` 白名单校验的 `Host` 头：`x-forwarded-host` 是客户端可伪造的，
      // 反代场景若需要别的名字，用户可在 `editor.localSshTarget` 里显式填。
      const host = resolveRequestHostname(undefined, c.req.header('host'));
      return c.json(
        localEditorTarget({
          envId,
          // 标题里显示机器名、徽标另写「本机」：比把「本机」写两遍有用（远程分支同理显示环境名）。
          name: os.hostname(),
          workspace: bot.workspace,
          // `resolveBotWorkspace` 与 `resolveCwd` 同一口径（id → 登记路径），避免 bot.yaml 里是失效 id 时误标 workspace。
          workspacePath: resolveBotWorkspace(platform.store, bot)?.path ?? null,
          cwd: platform.store.resolveCwd(bot),
          sshTarget: resolveLocalSshTarget(settingTarget, currentUsername(), host),
          loopbackHost: isLoopbackHost(host),
          explicitSshTarget: settingTarget.trim() !== '',
        }),
      );
    }

    const env = getEnvironment(envId);
    if (!env || env.enabled === false) return c.json({ error: '运行环境不存在或已停用' }, 404);
    const aliases = parseSshAliases(stringSetting('editor.sshAliases'));
    return c.json(remoteEditorTarget({ env, alias: aliases[env.id] }));
  });
}
