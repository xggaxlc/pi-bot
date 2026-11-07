import assert from 'node:assert/strict';
import test from 'node:test';

// The template panel's grouping/prefill logic is a pure module in `web/src/lib/templateGroups.ts`; the React
// components call it as-is, so this covers the part of the UI that can be covered without a browser.
const { groupTemplates, draftFromTemplate, avatarDiffers, templateBadge } = await import(
  '../web/src/lib/templateGroups.js'
);

const template = (id: string, source: 'builtin' | 'user', name = id) => ({
  id: `${source}:${id}`,
  source,
  name,
  title: `${name} 的标题`,
  description: '',
  avatar: { shape: 'squircle', color: '#10b981' },
});

test('the seven seeded built-ins land in the builtin list', () => {
  // Mirrors what `/api/bootstrap` sends after the seed (D49/D50): seven built-ins, composite ids.
  const listed = [
    template('assistant', 'builtin'),
    template('dev', 'builtin'),
    template('ops', 'builtin'),
    template('pm', 'builtin'),
    template('researcher', 'builtin'),
    template('reviewer', 'builtin'),
    template('tester', 'builtin'),
  ];
  const { builtin, user } = groupTemplates(listed);
  assert.equal(builtin.filter((entry) => entry.source === 'builtin').length, 7);
  assert.equal(user.length, 0);
  assert.deepEqual(
    builtin.map((entry) => entry.id),
    ['builtin:assistant', 'builtin:dev', 'builtin:ops', 'builtin:pm', 'builtin:researcher', 'builtin:reviewer', 'builtin:tester'],
    'order is preserved (the server already sorts)',
  );
});

test('the same name in both namespaces stays two rows, one per list', () => {
  // The whole point of composite ids (D50): `dev` may exist as builtin:dev *and* user:dev, and the panel shows
  // one in each section instead of two identical-looking rows.
  const { builtin, user } = groupTemplates([template('dev', 'builtin', 'Dev'), template('dev', 'user', 'My Dev')]);
  assert.deepEqual(builtin.map((entry) => entry.id), ['builtin:dev']);
  assert.deepEqual(user.map((entry) => entry.id), ['user:dev']);
  assert.equal(new Set([...builtin, ...user].map((entry) => entry.id)).size, 2, 'no id collision');
});

test('groupTemplates on an empty or partial list', () => {
  assert.deepEqual(groupTemplates([]), { builtin: [], user: [] });
  const onlyUser = groupTemplates([template('a', 'user')]);
  assert.equal(onlyUser.builtin.length, 0);
  assert.equal(onlyUser.user.length, 1);
});

test('draftFromTemplate prefills name and avatar, and blank means blank', () => {
  const fallback = { shape: 'squircle' as const, color: '#10b981' };
  const dev = template('dev', 'builtin', 'Dev');
  dev.avatar = { shape: 'triangle', color: '#f59e0b' };

  assert.deepEqual(draftFromTemplate(dev, fallback), {
    name: 'Dev',
    avatar: { shape: 'triangle', color: '#f59e0b' },
  });
  assert.deepEqual(draftFromTemplate(null, fallback), { name: '', avatar: fallback });
  // The avatar is copied, not shared: editing the form must not mutate the bootstrap payload.
  const draft = draftFromTemplate(dev, fallback);
  draft.avatar.color = '#000000';
  assert.equal(dev.avatar.color, '#f59e0b');
});

test('avatarDiffers only when the user actually changed something', () => {
  assert.equal(avatarDiffers({ shape: 'circle', color: '#111111' }, { shape: 'circle', color: '#111111' }), false);
  assert.equal(avatarDiffers({ shape: 'circle', color: '#111111' }, { shape: 'circle', color: '#222222' }), true);
  assert.equal(avatarDiffers({ shape: 'circle', color: '#111111' }, { shape: 'star', color: '#111111' }), true);
});

test('the row badge is one value: customized wins over stale, neither means nothing to show', () => {
  // D49: the two flags are mutually exclusive by construction, but the UI still resolves them to one badge.
  assert.equal(templateBadge({ customized: true }), 'customized');
  assert.equal(templateBadge({ stale: true }), 'stale');
  assert.equal(templateBadge({}), null);
  assert.equal(templateBadge({ stale: true, customized: true }), 'customized', 'an edited copy is never nagged as stale');
  // A user template has neither flag and therefore no badge.
  assert.equal(templateBadge({ id: 'user:dev', source: 'user' } as never), null);
});
