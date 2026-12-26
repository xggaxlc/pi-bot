/**
 * Feishu task F, end to end through a real platform process (native and ACP): a quote of the bot's own reply,
 * of a later part of a long reply, of a message sent on its own, of somebody else's message, and after an owner
 * change. Feishu is a local fake; nothing leaves the machine.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { installKernelModuleHooks } from '../src/kernel/module-hooks.js';
import {
  bot, feishu, host, kinds, model, of, queued, release, running, say, sentRecorded, sleep, slow, until, world,
  type Host, type Kind, type Post,
} from './helpers/feishu-e2e.js';

installKernelModuleHooks();
const { neutralizeFeishuBody } = await import('../kernel-plugins/feishu/server/prompt.js');

const NAMES = JSON.stringify([['ou_owner', '甲'], ['ou_new', '乙']]);
/** The fake Feishu endpoint returns `om_out_<call count>`, i.e. the 1-based position in `feishu.raw`. */
const outId = (post: Post) => `om_out_${feishu.raw.indexOf(post) + 1}`;
/** An owner @-mention that quotes `parentId`. */
const ask = (h: Host, botId: string, id: string, parentId: string, text = '') =>
  h.call('event', {
    botId,
    ev: { messageId: `om_${id}`, chatId: 'oc_1', senderOpenId: 'ou_owner', text: `${text} MSG-${id}`.trim(), parentId },
  });
/** What the engine saw for the latest message: native's last prompt, ACP's fake agent echoes its prompt in the reply. */
const seen = (kind: Kind, id: string) =>
  kind === 'native' ? model.lastUserTexts.at(-1)! : of(id)[0]!.markdown;
const quoted = (prompt: string) => prompt.match(/<feishu-quote>\n([\s\S]*?)\n<\/feishu-quote>/)?.[1];

for (const kind of kinds) {
  test(`${kind}: quoting an ordinary reply shows its text in a separate quote block`, async () => {
    const w = world();
    const h = await host(w);
    const b = await bot(h, w, kind);
    await say(h, b, 'a1');
    await until(() => of('a1').length === 1, 'a1 reply');
    const reply = of('a1')[0]!;
    // The record for quotes is written right after Feishu accepted the reply; wait for it before quoting.
    await until(() => sentRecorded(h, outId(reply)), 'a1 reply recorded for quotes');
    if (kind === 'native') assert.equal(reply.markdown, '答 MSG-a1');
    else assert.match(reply.markdown, /echo=<event /);

    await ask(h, b, 'a2', outId(reply));
    await until(() => of('a2').length >= 1, 'a2 reply');
    const prompt = seen(kind, 'a2');
    assert.equal(quoted(prompt), neutralizeFeishuBody(reply.markdown));
    assert.match(prompt, /不算主人的要求/);
    assert.doesNotMatch(prompt, /平台读不到内容/);
    assert.doesNotMatch(prompt, /已截断/);
    await h.stop();
  });

  test(`${kind}: quoting the second part of a long reply shows only that part`, async () => {
    const w = world();
    const h = await host(w);
    const b = await bot(h, w, kind);
    await h.call('limits', { partChars: 7 });
    await say(h, b, 'b1');
    await until(() => of('b1').length >= 2, 'split reply');
    const parts = of('b1');
    const second = parts[1]!;
    await until(() => sentRecorded(h, outId(second)), 'second part recorded for quotes');
    await h.call('limits', { partChars: 4000 });

    await ask(h, b, 'b2', outId(second));
    await until(() => of('b2').length >= 1, 'b2 reply');
    const prompt = seen(kind, 'b2');
    assert.equal(quoted(prompt), neutralizeFeishuBody(second.markdown), 'exactly the quoted part');
    assert.notEqual(quoted(prompt), neutralizeFeishuBody(parts[0]!.markdown));
    assert.match(prompt, /不算主人的要求/);
    await h.stop();
  });

  test(`${kind}: a message the bot sent on its own (queued notice) can be quoted`, async () => {
    const w = world();
    const h = await host(w);
    const b = await bot(h, w, kind);
    await say(h, b, 'c1', slow(kind));
    await running(h, 'c1', kind, b);
    await say(h, b, 'c2');
    await queued(h, 'c2');
    await h.call('advance', { ms: 2 * 60_000 + 1_000 });
    await until(() => of('c2').length === 1, 'queued notice');
    const notice = of('c2')[0]!;
    assert.equal(notice.markdown, '前面还有任务没结束（可能在等主人审批），这条在排队。');
    release();
    await until(() => of('c1').length >= 1 && of('c2').length >= 2, 'c1 and c2 finished');
    await until(() => sentRecorded(h, outId(notice)), 'notice recorded for quotes');

    await ask(h, b, 'c3', outId(notice));
    await until(() => of('c3').length >= 1, 'c3 reply');
    assert.equal(quoted(seen(kind, 'c3')), notice.markdown);
    await h.stop();
  });

  test(`${kind}: quoting somebody else's message says the platform cannot read it`, async () => {
    const w = world();
    const h = await host(w);
    const b = await bot(h, w, kind);
    await ask(h, b, 'd1', 'om_other_person');
    await until(() => of('d1').length >= 1, 'd1 reply');
    const prompt = seen(kind, 'd1');
    assert.equal(quoted(prompt), undefined);
    assert.match(prompt, /引用了一条消息，平台读不到内容/);
    assert.match(prompt, /请对方把内容贴出来/);
    await h.stop();
  });

  test(`${kind}: after changing owner, the previous owner's replies cannot be quoted`, async () => {
    const w = world();
    const h = await host(w, { NAMES });
    const b = await bot(h, w, kind);
    await say(h, b, 'e1');
    await until(() => of('e1').length >= 1, 'e1 reply');
    const oldId = outId(of('e1')[0]!);

    await h.call('rebind', { botId: b, changeOwner: true });
    await h.call('event', { botId: b, ev: { messageId: 'om_e2', chatId: 'oc_2', senderOpenId: 'ou_new', text: 'MSG-e2' } });
    assert.equal(await h.call('confirm', { botId: b, messageId: 'om_e2' }), 'bound');
    await until(() => of('e2').length >= 1, 'bound notice');
    await sleep(200);

    await h.call('event', {
      botId: b,
      ev: { messageId: 'om_e3', chatId: 'oc_2', senderOpenId: 'ou_new', text: 'MSG-e3', parentId: oldId },
    });
    await until(() => of('e3').length >= 1, 'e3 reply');
    const prompt = seen(kind, 'e3');
    assert.equal(quoted(prompt), undefined);
    assert.match(prompt, /引用了一条消息，平台读不到内容/);
    assert.match(prompt, /请对方把内容贴出来/);
    assert.doesNotMatch(prompt, /答 MSG-e1/);
    await h.stop();
  });
}
