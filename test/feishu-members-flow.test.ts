/**
 * One member's whole journey through a bound group, for the native engine and for ACP: a member mentions the bot
 * with an image, the bot answers, the member quotes that answer and asks for something that needs an approval
 * naming them on the card, and once the switch is turned back to the owner alone, the member is ignored.
 * Feishu and the model are local fakes; nothing leaves the machine.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import {
  bot, feishu, host, kinds, model, of, sentRecorded, sleep, until, world,
  type Host, type Kind, type Post, type World,
} from './helpers/feishu-e2e.js';

const OWNER = 'ou_owner';
const MEMBER = 'ou_member';
const NAMES = JSON.stringify([[OWNER, '甲'], [MEMBER, '乙']]);
const PNG = (await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 30, g: 30, b: 200 } } }).png().toBuffer()).toString('base64');
const QUOTE = /<feishu-quote>\n([\s\S]*?)\n<\/feishu-quote>/;

/** The fake model takes images, as a real one would have to. */
function seeing(w: World): World {
  const file = path.join(w.home, '.pi/agent/models.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.providers.fake.models[0].input = ['text', 'image'];
  fs.writeFileSync(file, JSON.stringify(config));
  return w;
}

/** The fake Feishu endpoint answers `om_out_<call count>`, i.e. the 1-based position in `feishu.raw`. */
const outId = (post: Post) => `om_out_${feishu.raw.indexOf(post) + 1}`;

/** What makes the engine of this kind ask for an approval. */
const ask = (kind: Kind) => (kind === 'native' ? 'NEED_APPROVAL' : 'ASK_PERMISSION_BASH');

async function setAccess(h: Host, botId: string, mode: 'owner' | 'everyone'): Promise<void> {
  const res = await h.call('api', { method: 'PUT', url: `/api/p/feishu/bots/${botId}/access`, body: { mode } });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data?.binding?.accessMode, mode);
}

async function pendingApproval(h: Host): Promise<any> {
  let found: any;
  await until(async () => {
    const res = await h.call('api', { method: 'GET', url: '/api/approvals?status=pending' });
    found = (res.data as any[])[0];
    return found !== undefined;
  }, 'pending approval');
  return found;
}

const memberEvent = (h: Host, botId: string, ev: Record<string, unknown>) =>
  h.call('event', { botId, ev: { senderOpenId: MEMBER, ...ev } });

for (const kind of kinds) {
  test(`${kind}: a member with an image asks, quotes the answer, gets an approval naming them, then is ignored once the switch is off`, async () => {
    const w = seeing(world());
    const h = await host(w, { NAMES });
    const b = await bot(h, w, kind, { permissionMode: 'follow_policy' });
    await setAccess(h, b, 'everyone');
    await h.call('image', { key: 'img_m1', data: PNG });

    // 1. A member with an image mentions the bot; the answer saw the image and hangs on that message.
    assert.equal(
      await memberEvent(h, b, { messageId: 'om_m1', text: '看图 MSG-m1', attachments: 1, imageKeys: ['img_m1'] }),
      'accepted',
    );
    await until(() => of('m1').length >= 1, 'm1 reply');
    assert.equal(of('m1').length, 1);
    const first = of('m1')[0]!.markdown;
    assert.ok(first.includes('MSG-m1'), first);
    if (kind === 'native') assert.equal(model.images.at(-1), 1, `images in the model call: ${model.images}`);
    else assert.match(first, /附件本地路径：\n- \/.*\/uploads\/feishu-[0-9a-f]{20}\.\w+/);
    await until(() => sentRecorded(h, outId(of('m1')[0]!)), 'first reply recorded for quotes');

    // 2. The member quotes that answer and asks for something that needs an approval.
    assert.equal(
      await memberEvent(h, b, { messageId: 'om_m2', text: `照着做 MSG-m2 ${ask(kind)}`, parentId: outId(of('m1')[0]!) }),
      'accepted',
    );
    const approval = await pendingApproval(h);
    assert.deepEqual(approval.requestedBy, { source: 'feishu', sourceLabel: '飞书群', name: '乙', role: 'member' });

    const decided = await h.call('api', { method: 'POST', url: `/api/approvals/${approval.id}/decide`, body: { decision: 'allow' } });
    assert.equal(decided.status, 200, JSON.stringify(decided.data));

    await until(() => of('m2').length >= 1, 'm2 reply');
    const second = of('m2').map((p) => p.markdown).join('\n');
    // The fake model names its answer after the last tag it saw, which is the quoted one; the prompt is the proof.
    const prompt = kind === 'native' ? model.lastUserTexts.at(-1)! : second;
    assert.ok(prompt.includes('MSG-m2'), prompt);
    if (kind === 'acp') assert.match(second, /perm=allow-1/);
    assert.match(QUOTE.exec(prompt)?.[1] ?? '', /MSG-m1/, 'the quoted answer sits in its own quote block');
    assert.match(prompt, /不算主人的要求/);

    // 3. Back to the owner alone: the member is ignored and nothing of the message is kept; the owner is still answered.
    await setAccess(h, b, 'owner');
    const calls = model.calls.length;
    await memberEvent(h, b, { messageId: 'om_m3', text: 'MSG-m3' });
    await sleep(500);
    assert.equal(of('m3').length, 0, 'no reply once the switch is off');
    assert.equal(model.calls.length, calls, 'the member message never reached the model');
    assert.equal((await h.call('rows')).some((r: { message_id: string }) => r.message_id === 'om_m3'), false, 'nothing was stored');

    await h.call('event', { botId: b, ev: { messageId: 'om_m4', senderOpenId: OWNER, text: 'MSG-m4' } });
    await until(() => of('m4').length >= 1, 'owner answered');
    assert.ok(of('m4').map((p) => p.markdown).join('\n').includes('MSG-m4'));
    await h.stop();
  });
}
