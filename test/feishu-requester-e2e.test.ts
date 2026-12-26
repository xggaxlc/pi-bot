/**
 * The requester shown on approval cards, through a real platform process with the local fake model and fake Feishu.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bot,
  host,
  kinds,
  of,
  queueItem,
  say,
  sleep,
  until,
  world,
  type Host,
} from './helpers/feishu-e2e.js';

const OWNER = 'ou_owner';
const MEMBER = 'ou_member';
const NAMES = JSON.stringify([
  [OWNER, '甲'],
  [MEMBER, '乙'],
]);

function ask(kind: 'native' | 'acp'): string {
  return kind === 'native' ? 'NEED_APPROVAL' : 'ASK_PERMISSION_BASH';
}

/** Task A's real route: everybody in the bound group may mention the bot. */
async function allowMembers(h: Host, botId: string): Promise<void> {
  const res = await h.call('api', {
    method: 'PUT',
    url: `/api/p/feishu/bots/${botId}/access`,
    body: { mode: 'everyone' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data?.binding?.accessMode, 'everyone');
}

async function pending(h: Host, except?: string): Promise<any> {
  let found: any;
  await until(async () => {
    const res = await h.call('api', { method: 'GET', url: '/api/approvals?status=pending' });
    found = (res.data as any[]).find((item) => item.id !== except);
    return found !== undefined;
  }, `pending approval${except ? ` after ${except}` : ''}`);
  return found;
}

async function decide(h: Host, id: string, decision: 'allow' | 'deny'): Promise<any> {
  const res = await h.call('api', {
    method: 'POST',
    url: `/api/approvals/${id}/decide`,
    body: { decision },
  });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  return res.data;
}

async function replied(h: Host, id: string): Promise<void> {
  await until(async () => {
    const rows = await h.call('rows');
    return (rows as Array<{ message_id: string; status: string }>).some(
      (row) => row.message_id === `om_${id}` && row.status === 'sent',
    );
  }, `reply for ${id}`);
  assert.ok(of(id).length > 0, `reply call for ${id}`);
}

for (const kind of kinds) {
  test(`${kind}: owner, queued member and web approvals keep their own requester`, async () => {
    const w = world();
    const h = await host(w, { NAMES });
    const botId = await bot(h, w, kind, { permissionMode: 'follow_policy' });
    await allowMembers(h, botId);

    await say(h, botId, 'owner-1', ask(kind));
    const ownerCard = await pending(h);
    assert.deepEqual(ownerCard.requestedBy, {
      source: 'feishu',
      sourceLabel: '飞书群',
      name: '甲',
      role: 'owner',
    });

    await say(h, botId, 'member-1', ask(kind), MEMBER);
    await queueItem(h, botId, 'member-1');

    await h.call('rename', { openId: OWNER, name: '新甲' });
    const unchanged = await pending(h);
    assert.equal(unchanged.id, ownerCard.id);
    assert.equal(unchanged.requestedBy.name, '甲', 'renaming does not rewrite an existing card');

    assert.equal((await decide(h, ownerCard.id, 'allow')).status, 'allowed');
    const memberCard = await pending(h, ownerCard.id);
    assert.deepEqual(memberCard.requestedBy, {
      source: 'feishu',
      sourceLabel: '飞书群',
      name: '乙',
      role: 'member',
    });
    assert.equal((await decide(h, memberCard.id, 'allow')).status, 'allowed');
    await replied(h, 'owner-1');
    await replied(h, 'member-1');

    await h.call('webSend', { botId, text: `web ${ask(kind)} MSG-web-1` });
    const webCard = await pending(h, ownerCard.id);
    assert.equal(webCard.requestedBy, undefined);
    assert.equal((await decide(h, webCard.id, 'deny')).status, 'denied');
    await sleep(200);
    await h.stop();
  });

  test(`${kind}: requester survives SIGKILL and restart`, async () => {
    const w = world();
    let h = await host(w, { NAMES });
    const botId = await bot(h, w, kind, { permissionMode: 'follow_policy' });
    await say(h, botId, 'restart-1', ask(kind));
    const before = await pending(h);
    assert.equal(before.requestedBy?.name, '甲');

    await h.call('rename', { openId: OWNER, name: '新甲' });
    await sleep(100);
    const stillOld = await pending(h);
    assert.equal(stillOld.id, before.id);
    assert.equal(stillOld.requestedBy?.name, '甲');

    await h.kill();
    h = await host(w, { NAMES: JSON.stringify([[OWNER, '新甲'], [MEMBER, '乙']]) });
    const after = await pending(h);
    assert.equal(after.id, before.id);
    assert.deepEqual(after.requestedBy, {
      source: 'feishu',
      sourceLabel: '飞书群',
      name: '甲',
      role: 'owner',
    });
    await h.stop();
  });
}

