// 完整历史更新说明：`GET /api/system/changelog`。
//
// 读取当前运行目录下的 `CHANGELOG.md` 全部版本段落（跳过文件头贡献者说明），不走 `git fetch`：
// 无论是否联网、是否有新版本、或是非 Git 离线包部署，设置 → 关于页都能立即展示完整历史版本说明。
import type { Context, Hono } from 'hono';
import { readAllChangelog } from '../ops/changelog-notes.js';
import { findRepoRoot } from '../ops/update-git/index.js';
import type { SystemChangelogResponse } from '../contracts/system.js';

export type ChangelogProvider = () => Promise<string> | string;

/**
 * `GET /api/system/changelog`
 */
export function createChangelogHandler(
  provider: ChangelogProvider = () => readAllChangelog(findRepoRoot()),
) {
  return async (c: Context) => {
    try {
      const changelogText = await provider();
      const body: SystemChangelogResponse = { changelogText };
      return c.json(body);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message }, 500);
    }
  };
}

export function registerSystemChangelog(
  app: Hono,
  options: { provider?: ChangelogProvider } = {},
): void {
  app.get('/api/system/changelog', createChangelogHandler(options.provider));
}
