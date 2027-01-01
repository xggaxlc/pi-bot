// 分组路由（D129 Step 2）：原 src/server.ts 的 groups 段整段搬来，行为不变。
// 约定：这里只做路由注册，不含业务逻辑；路径、方法、状态码、query 名、请求/响应形状与搬家前逐字一致。
import type { Hono } from 'hono';
import { arr, bool, obj, opt, str, unknown } from '@earendil-works/pi-schema';
import type { DomainStore } from '../domain/store.js';
import { parseJsonBody, reorderFailure } from './http.js';

export interface GroupsRouteDeps {
  readonly store: Pick<DomainStore, 'listGroups' | 'reorderGroups' | 'createGroup' | 'updateGroup' | 'deleteGroup'>;
}

const createGroupSchema = obj({
  name: opt(str()),
});

const updateGroupSchema = obj({
  name: opt(str()),
  pinned: opt(unknown()),
});

const reorderGroupsSchema = obj({
  pinned: opt(bool()),
  groupIds: arr(str(), { minItems: 1, uniqueItems: true }),
});

export function registerGroups(app: Hono, platform: GroupsRouteDeps): void {
  app.get('/api/groups', (c) => c.json(platform.store.listGroups()));

  app.put('/api/groups/reorder', async (c) => {
    const body = await parseJsonBody(c, reorderGroupsSchema);
    try {
      const groups = platform.store.reorderGroups({
        pinned: body.pinned,
        groupIds: body.groupIds,
      });
      return c.json({ ok: true, groups });
    } catch (error) {
      return reorderFailure(c, error);
    }
  });

  app.post('/api/groups', async (c) => {
    const body = await parseJsonBody(c, createGroupSchema);
    try {
      return c.json(platform.store.createGroup(body.name ?? ''));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.patch('/api/groups/:id', async (c) => {
    const body = await parseJsonBody(c, updateGroupSchema);
    if (!('name' in body) && !('pinned' in body)) {
      return c.json({ error: '必须提供 name 或 pinned' }, 400);
    }
    const id = c.req.param('id');
    try {
      const patch: { name?: string; pinned?: boolean } = {};
      if ('name' in body) {
        if (typeof body.name !== 'string' || !body.name.trim()) {
          return c.json({ error: '组名不能为空' }, 400);
        }
        patch.name = body.name.trim().slice(0, 40);
      }
      if ('pinned' in body) {
        patch.pinned = body.pinned === true;
      }
      return c.json(platform.store.updateGroup(id, patch));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message }, message === '组不存在' ? 404 : 400);
    }
  });

  app.delete('/api/groups/:id', (c) => {
    try {
      const kept = platform.store.deleteGroup(c.req.param('id'));
      return c.json({ ok: true, kept });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message }, message === '组不存在' ? 404 : 400);
    }
  });
}
