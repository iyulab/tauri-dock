import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dropUnknownPanels } from '../docs/snippets/drop-unknown-panels.ts';
import { openInNewWindow } from '../docs/snippets/open-in-new-window.ts';
import { resetLayout } from '../docs/snippets/reset-layout.ts';
import { MemoryBroker } from '../guest-js/testing.ts';
import { counter, join, panelsIn, seed, state, tick } from './support/workspaces.ts';

/** The README's recipes are shown as code a reader copies, so they are run here against two windows, not only compiled. */

async function twoWindows() {
  const broker = new MemoryBroker();
  const main = await join(broker.transport('main'), { initial: seed(), root: 'main', newId: counter(), closeWhenEmptied: false });
  broker.roots.set('dock-1', 'r2');
  const second = await join(broker.transport('dock-1'), { newId: counter(), closeWhenEmptied: false });
  return { broker, main, second };
}

test('a restored layout that lists panels the app no longer has is cleaned up in every window', async () => {
  const { main, second } = await twoWindows();
  await dropUnknownPanels(main, new Set(['a', 'x']));
  await tick();
  assert.deepEqual(Object.keys(main.store.getState().panels).sort(), ['a', 'x']);
  assert.deepEqual(panelsIn(main, 'r2'), ['x'], 'the window that held the removed panel keeps the rest');
  assert.equal(state(main), state(second));
});

test('only the primary window cleans up, so the same panels are not removed twice', async () => {
  const { main, second } = await twoWindows();
  await dropUnknownPanels(second, new Set(['a']));
  await tick();
  assert.deepEqual(Object.keys(main.store.getState().panels).sort(), ['a', 'x', 'y']);
});

test('a layout with nothing unknown is left alone', async () => {
  const { main } = await twoWindows();
  const before = state(main);
  await dropUnknownPanels(main, new Set(['a', 'x', 'y']));
  assert.equal(state(main), before);
  assert.equal(main.seq, 0, 'no operation was submitted');
});

test('the README\'s openInNewWindow puts a panel in a window of its own', async () => {
  const { broker, main, second } = await twoWindows();
  await openInNewWindow(main, 'a');
  await tick();
  assert.equal(broker.opened.length, 1);
  assert.deepEqual(panelsIn(main, broker.opened[0]?.root ?? ''), ['a']);
  assert.equal(state(main), state(second));
});

test('the README\'s resetLayout brings back the default layout and removes the other windows\' roots', async () => {
  const { main, second } = await twoWindows();
  const defaults = [
    { type: 'add-root', root: 'main' } as const,
    { type: 'add-panel', panel: { id: 'files', title: 'Files' }, to: { kind: 'root', root: 'main', ids: { group: 'g-files' } } } as const,
  ];
  await resetLayout(main, defaults);
  await tick();
  assert.deepEqual(Object.keys(main.store.getState().panels), ['files']);
  assert.deepEqual(Object.keys(main.store.getState().roots), ['main']);
  assert.equal(state(main), state(second));
});
