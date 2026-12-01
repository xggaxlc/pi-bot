// 「在 VS Code 中打开项目」路由：只读地算出「这台 Bot 的项目在哪、用哪个 SSH 目标打开」。
// 契约在 `src/contracts/editor.ts`，解析逻辑（纯函数）在 `src/domain/editor-target.ts`，这里只做
// bot / 会话环境 / 设置的拼装与错误码。只读 GET，无写闸门；不 import `server.ts`。
//
// 两个可选参数（V-1，聊天里的工作区卡片用）：
//   - `path`：目标机器上的绝对路径。给了就用它当要打开的目录（`pathSource: 'shared-path'`）；没有它时行为
//     **完全不变**（工作台 / 命令面板照旧打开 Bot 私有工作区或环境默认目录）；
//   - `envId`：分享时捕获的运行环境。给了就用它，不再按会话 / Bot 默认环境推 —— 用户之后改了 Bot 默认环境，
//     旧卡片也该打开当时那台机器。只校验「存在且启用」，不借它读任何配置。
import fs from 'node:fs';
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
import { checkSharePath } from '../domain/workspace-path.js';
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

/**
 * 本机分享路径的检查：不存在（404）与「是文件不是目录」（400）给不同的码。
 * 其它读盘错误（权限、`ENOTDIR` 之类）也按 400 把原话带回去，不吞成「目录不存在」。
 */
function checkLocalDirectory(absPath: string): { status: 400 | 404; message: string } | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absPath);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'ENOENT') return { status: 404, message: `目录不存在：${absPath}` };
    const detail = error instanceof Error ? error.message : String(error);
    return { status: 400, message: `读不到这个目录：${absPath}（${detail}）` };
  }
  if (!stat.isDirectory()) return { status: 400, message: `不是目录：${absPath}` };
  return undefined;
}

export function registerEditor(app: Hono, platform: Platform): void {
  app.get('/api/editor/target', async (c) => {
    const botId = c.req.query('botId')?.trim() ?? '';
    if (!botId) return c.json({ error: 'botId 必填' }, 400);
    const bot = platform.store.getBot(botId);
    if (!bot) return c.json({ error: 'Bot 不存在' }, 404);

    // `path` 出现就按分享路径处理：空串也算「给了但没给对」，不悄悄回落到 Bot 私有工作区（那样用户点开的是
    // 一个毫不相干的目录，却看不出哪里错了）。
    const rawPath = c.req.query('path');
    let sharedPath = '';
    if (rawPath !== undefined) {
      const checked = checkSharePath(rawPath);
      if (!checked.ok) return c.json({ error: checked.message }, 400);
      sharedPath = checked.path;
    }

    // `envId` 出现就用它，不再按会话 / Bot 默认环境推（卡片要打开分享那一刻的机器）。
    const requestedEnvId = (c.req.query('envId') ?? '').trim();
    let envId: string;
    if (requestedEnvId) {
      if (!isLocalEnvId(requestedEnvId) && !getEnvironment(requestedEnvId)) {
        return c.json({ error: '运行环境不存在或已停用' }, 404);
      }
      envId = requestedEnvId;
    } else {
      const conversationId = c.req.query('conversationId')?.trim() ?? '';
      const threadEnv = conversationId ? await conversationEnvId(platform, conversationId, bot.id) : undefined;
      envId = resolveConversationEnvId(threadEnv, bot.defaultEnv);
    }

    if (isLocalEnvId(envId)) {
      // 本机路径由这台服务器负责验：存在且是目录。远程路径**绝不**在这里 stat（那会把「远程有、本机没有」
      // 判成失败，等于把用户挡在正确的目录外面）。
      if (sharedPath) {
        const failure = checkLocalDirectory(sharedPath);
        if (failure) return c.json({ error: failure.message }, failure.status);
      }
      const settingTarget = stringSetting('editor.localSshTarget');
      // 只用已经过 `host-guard` 白名单校验的 `Host` 头：`x-forwarded-host` 是客户端可伪造的，
      // 反代场景若需要别的名字，用户可在 `editor.localSshTarget` 里显式填。
      const host = resolveRequestHostname(undefined, c.req.header('host'));
      return c.json(
        localEditorTarget({
          envId,
          // 标题里显示机器名、徽标另写「本机」：比把「本机」写两遍有用（远程分支同理显示环境名）。
          name: os.hostname(),
          // 没给分享路径时，本机只有一种目录来源：Bot 自己的私有工作区（`resolveCwd` 恒为 `bots/<id>/home`）。
          cwd: platform.store.resolveCwd(bot),
          sshTarget: resolveLocalSshTarget(settingTarget, currentUsername(), host),
          loopbackHost: isLoopbackHost(host),
          explicitSshTarget: settingTarget.trim() !== '',
          ...(sharedPath ? { sharedPath } : {}),
        }),
      );
    }

    const env = getEnvironment(envId);
    if (!env || env.enabled === false) return c.json({ error: '运行环境不存在或已停用' }, 404);
    const aliases = parseSshAliases(stringSetting('editor.sshAliases'));
    return c.json(remoteEditorTarget({ env, alias: aliases[env.id], ...(sharedPath ? { sharedPath } : {}) }));
  });
}
