import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error the example's page code is plain JavaScript without declarations
import { isOutside, pendingText, restoreNoticeText } from '../examples/basic/ui/helpers.js';

/** The example's page logic that needs no window: what it says and when. The rest of the page is exercised by the end-to-end run. */

const viewport = { width: 960, height: 640 };

test('a drag is outside the window once the pointer leaves the viewport on any side', () => {
  assert.equal(isOutside({ x: 100, y: 100 }, viewport), false);
  assert.equal(isOutside({ x: 0, y: 0 }, viewport), false, 'the edge itself is inside');
  assert.equal(isOutside({ x: 960, y: 640 }, viewport), false);
  for (const point of [{ x: -1, y: 10 }, { x: 10, y: -1 }, { x: 961, y: 10 }, { x: 10, y: 641 }]) assert.equal(isOutside(point, viewport), true, JSON.stringify(point));
});

test('the notice for a layout that could not be used says what was shown instead and where the original went', () => {
  const text = restoreNoticeText(['the stored workspace is not valid JSON: it was kept as workspace.json.rejected']);
  assert.match(text, /default layout/);
  assert.match(text, /workspace\.json\.rejected/, 'the plugin\'s own message is kept');
  assert.match(text, /\.rejected/);
  assert.equal(restoreNoticeText([]), null, 'nothing to say when nothing went wrong');
});

test('the wait for a new window is described for each step', () => {
  assert.match(pendingText({ phase: 'start', panel: 'a', root: 'r' }) ?? '', /Opening/);
  assert.equal(pendingText({ phase: 'done', panel: 'a', root: 'r' }), null);
  assert.match(pendingText({ phase: 'failed', panel: 'a', root: 'r', message: 'no window' }) ?? '', /no window/);
});
