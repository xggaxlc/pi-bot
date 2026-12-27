import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb, readWebSource } from './helpers/web.js';

interface DisplayItem {
  key: string;
  id: string;
  label: string;
  meta?: string;
}

const { disambiguateModelItems, modelKey, modelLabel, modelTag } = await importWeb<{
  disambiguateModelItems: <T extends { key: string; label: string; meta?: string }>(
    items: readonly T[],
    getId: (item: T) => string,
  ) => T[];
  modelKey: (model: { provider: string; id: string }) => string;
  modelLabel: (model: { id: string; name?: string }) => string;
  modelTag: (model: { id: string; name?: string }) => string | undefined;
}>('lib/modelIdentity');

function toItems(models: ReadonlyArray<{ provider: string; id: string; name: string }>): DisplayItem[] {
  return models.map((m) => ({
    key: modelKey(m),
    id: m.id,
    label: modelLabel(m),
    meta: modelTag(m),
  }));
}

function displayPairs(items: readonly DisplayItem[]): string[] {
  return items.map((item) => `${item.label}\0${item.meta ?? ''}`);
}

test('#1097: disambiguates grok/grok-4.7, grok-4.7, and cpa/grok-4.7 sharing the same display name', () => {
  const models = [
    { provider: 'magpie-local', id: 'grok/grok-4.7', name: 'Grok 4.7' },
    { provider: 'magpie-local', id: 'grok-4.7', name: 'Grok 4.7' },
    { provider: 'magpie-local', id: 'cpa/grok-4.7', name: 'Grok 4.7' },
  ];
  const resolved = disambiguateModelItems(toItems(models), (item) => item.id);

  assert.equal(new Set(displayPairs(resolved)).size, 3);
  assert.deepEqual(
    resolved.map((item) => ({ id: item.id, label: item.label, meta: item.meta })),
    [
      { id: 'grok/grok-4.7', label: 'Grok 4.7', meta: 'grok' },
      { id: 'grok-4.7', label: 'Grok 4.7', meta: undefined },
      { id: 'cpa/grok-4.7', label: 'Grok 4.7', meta: 'cpa' },
    ],
  );
});

test('#1097: falls back to full id in meta when prefix promotion still collides or ids are bare', () => {
  const samePrefix = [
    { provider: 'p', id: 'grok/grok-4.7', name: 'Grok 4.7' },
    { provider: 'p', id: 'grok/grok-4.7-alt', name: 'Grok 4.7' },
    { provider: 'p', id: 'grok-4.7', name: 'Grok 4.7' },
  ];
  const resolvedSamePrefix = disambiguateModelItems(toItems(samePrefix), (item) => item.id);
  assert.equal(new Set(displayPairs(resolvedSamePrefix)).size, 3);
  assert.deepEqual(
    resolvedSamePrefix.map((item) => item.meta),
    ['grok/grok-4.7', 'grok/grok-4.7-alt', undefined],
  );

  const alreadyTagged = [
    { provider: 'p', id: 'cpa/grok-4.7', name: 'Grok 4.7' },
    { provider: 'p', id: 'cpa/grok-4.7-beta', name: 'Grok 4.7' },
  ];
  const resolvedTagged = disambiguateModelItems(toItems(alreadyTagged), (item) => item.id);
  assert.deepEqual(
    resolvedTagged.map((item) => item.meta),
    ['cpa/grok-4.7', 'cpa/grok-4.7-beta'],
  );

  const bareIds = [
    { provider: 'p', id: 'grok-4.7', name: 'Grok 4.7' },
    { provider: 'p', id: 'grok-4.7-exp', name: 'Grok 4.7' },
  ];
  const resolvedBare = disambiguateModelItems(toItems(bareIds), (item) => item.id);
  assert.deepEqual(
    resolvedBare.map((item) => item.meta),
    ['grok-4.7', 'grok-4.7-exp'],
  );
});

test('#1097: preserves short labels and tags verbatim when there is no collision', () => {
  const models = [
    { provider: 'magpie-local', id: 'grok/grok-4.7', name: 'Grok 4.7' },
    { provider: 'magpie-local', id: 'cpa/grok-4.7', name: 'Grok 4.7' },
    { provider: 'magpie-local', id: 'workbuddy/kimi-k3.2-flash', name: 'Kimi K3.2 Flash' },
  ];
  const before = toItems(models);
  const after = disambiguateModelItems(before, (item) => item.id);
  assert.deepEqual(after, before);
});

test('#1097: ModelSelector runs disambiguateModelItems per group', () => {
  const source = readWebSource('components/ModelSelector.tsx');
  assert.match(source, /import \{[^}]*\bdisambiguateModelItems\b[^}]*\} from ['"]\.\.\/lib\/modelIdentity['"]/);
  assert.match(source, /items:\s*disambiguateModelItems\(/);
  assert.match(source, /title:\s*model\.id/);
});

test('#1105: iterates full-id promotion to resolve chained meta collisions (x/y, x/w, x/y/z)', () => {
  const models = [
    { provider: 'p', id: 'x/y', name: 'Foo' },
    { provider: 'p', id: 'x/w', name: 'Foo' },
    { provider: 'p', id: 'x/y/z', name: 'Foo' },
  ];
  const resolved = disambiguateModelItems(toItems(models), (item) => item.id);
  assert.equal(new Set(displayPairs(resolved)).size, 3);
  assert.deepEqual(
    resolved.map((item) => ({ id: item.id, label: item.label, meta: item.meta })),
    [
      { id: 'x/y', label: 'Foo', meta: 'x/y' },
      { id: 'x/w', label: 'Foo', meta: 'x/w' },
      { id: 'x/y/z', label: 'Foo', meta: 'x/y/z' },
    ],
  );
});
