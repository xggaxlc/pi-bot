import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildStructureCss,
  minifySkinCss,
} from '../kernel-plugins/app-skins/skins/structureCss.js';
import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const BARE_RADIOGROUP_RE = /\[role=['"]?radiogroup['"]?\]/;

test('app-skins CSS scopes segmented styles to [data-ui="segmented-control"] instead of bare [role="radiogroup"]', () => {
  const fullCss = buildStructureCss('html[data-theme-preset="imessage"]');
  const minifiedCss = minifySkinCss(fullCss);

  assert.equal(
    BARE_RADIOGROUP_RE.test(fullCss),
    false,
    'buildStructureCss must not emit bare [role="radiogroup"] selectors',
  );
  assert.equal(
    BARE_RADIOGROUP_RE.test(minifiedCss),
    false,
    'minifySkinCss(buildStructureCss) must not emit bare [role="radiogroup"] selectors',
  );

  assert.match(
    fullCss,
    /html\[data-theme-preset="imessage"\] \[data-ui='segmented-control'\]\s*\{[^}]*background-color:\s*var\(--bg-surface-2\)\s*!important/,
  );
  assert.match(
    fullCss,
    /html\[data-theme-preset="imessage"\] \[data-ui='segmented-control'\]\s*>\s*button\[role='radio'\]\s*\{[^}]*border-radius:\s*calc\(var\(--radius-md\) - 2px\)\s*!important/,
  );
  assert.match(
    fullCss,
    /html\[data-theme-preset="imessage"\] \[data-ui='segmented-control'\]\s*>\s*button\[role='radio'\]\[aria-checked='true'\]\s*\{[^}]*background-color:\s*var\(--bg-elevated\)\s*!important[^}]*box-shadow:\s*var\(--shadow-xs\)\s*!important/,
  );
});

test('SegmentedControl marks its radiogroup root with data-ui="segmented-control"', async () => {
  const { SegmentedControl } = await importWeb<{ SegmentedControl: any }>('ui/SegmentedControl');
  const html = await renderUi(
    h(SegmentedControl, {
      value: 'a',
      onChange: () => {},
      options: [
        { value: 'a', label: 'Alpha' },
        { value: 'b', label: 'Beta' },
      ],
      className: 'w-full flex-wrap',
      'aria-label': 'Sample switch',
    }),
  );

  const rootTag = html.match(/<div[^>]*>/);
  assert.ok(rootTag, 'SegmentedControl must render a root <div>');
  assert.match(rootTag[0], /role="radiogroup"/);
  assert.match(rootTag[0], /data-ui="segmented-control"/);
  assert.match(html, /role="radio"[^>]*aria-checked="true"/);
  assert.match(html, /role="radio"[^>]*aria-checked="false"/);
});

test('DecisionOptionList radiogroup container is not tagged as segmented-control', () => {
  const source = readWebSource('features/board/decision/DecisionOptionList.tsx');
  assert.match(source, /role=\{multiSelect \? 'group' : 'radiogroup'\}/);
  assert.equal(
    source.includes('data-ui="segmented-control"'),
    false,
    'DecisionOptionList must not carry data-ui="segmented-control"',
  );
});
