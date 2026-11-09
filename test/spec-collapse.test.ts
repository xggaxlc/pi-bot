import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const { SPEC_COLLAPSED_MAX_PX, specToggleVisible } = await import('../web/src/lib/specCollapse.js');

const dialogSource = fs.readFileSync(path.join(process.cwd(), 'web/src/components/BotHandoffDialog.tsx'), 'utf8');

test('specToggleVisible: the toggle follows measured overflow, and never a character count', () => {
  // Nothing is hidden → a toggle would only change its own label (the reported bug).
  assert.equal(specToggleVisible(false), false);
  // Something is hidden → offer the reveal.
  assert.equal(specToggleVisible(true), true);
  // Not measured yet (first paint, no layout, no ResizeObserver): show it. A missing control that hides content is
  // worse than one extra click.
  assert.equal(specToggleVisible(null), true);
});

test('the collapsed Spec is a real height limit, not `line-clamp`', () => {
  // A positive, finite budget — and one that is smaller than a typical long spec so the clamp can be measured.
  assert.equal(Number.isFinite(SPEC_COLLAPSED_MAX_PX), true);
  assert.ok(SPEC_COLLAPSED_MAX_PX > 0);

  // `line-clamp-6` never applied here: markdown renders block elements, so Chromium blockifies the clamp box and the
  // collapsed body came out as tall as the expanded one (541.3px vs 541.3px — D124). The utility is gone from the
  // class names (it survives only in the comment explaining why it must not come back).
  assert.doesNotMatch(dialogSource, /className=[^\n]*line-clamp/, 'line-clamp must not come back for the spec body');

  // The limit is applied as an inline `maxHeight` while collapsed and dropped when expanded.
  assert.match(dialogSource, /style=\{specExpanded \? undefined : \{ maxHeight: SPEC_COLLAPSED_MAX_PX \}\}/);
  assert.match(dialogSource, /overflow-hidden/, 'the clamped body still needs overflow-hidden to actually cut');

  // The toggle no longer keys on `spec.length > 280`; it keys on the measured flag.
  assert.doesNotMatch(dialogSource, /view\.spec\.length\s*>/, 'a character count is not a height');
  assert.match(dialogSource, /specToggleVisible\(specOverflows\)/);

  // Overflow is measured from the DOM (scrollHeight vs the clamped clientHeight), and only while collapsed.
  assert.match(dialogSource, /element\.scrollHeight > element\.clientHeight \+ 1/);
  assert.match(dialogSource, /if \(specExpanded\) return;/, 'once expanded the body is unclamped — measuring there would hide the collapse button');

  // The measurement hook must sit above the `if (!task || !current) return null;` guard: a hook after an early return
  // changes the hook count between renders (React #310, caught in the browser pass).
  const hookIndex = dialogSource.indexOf('useLayoutEffect(');
  const guardIndex = dialogSource.indexOf('if (!task || !current) return null;');
  assert.ok(hookIndex > 0 && guardIndex > 0);
  assert.ok(hookIndex < guardIndex, 'the measuring hook must be declared before the early return');
});

test('the collapsed body has a visible "there is more" affordance', () => {
  // A gradient that does not swallow clicks: without pointer-events-none it would cover the last visible line.
  assert.match(dialogSource, /pointer-events-none absolute inset-x-0 bottom-0/);
  assert.match(dialogSource, /!specExpanded && specOverflows/);
});
